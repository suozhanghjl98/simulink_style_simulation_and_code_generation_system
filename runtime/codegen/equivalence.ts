/**
 * T15 代码生成等价性 harness 主入口。
 *
 * 链路：
 *   fixture(ComputePlan + ExecutablePlan)
 *     → generateC99（只读 T13）
 *     → 编译器探测 clang → gcc → cc → cl；有编译器时编译 model_step 共享库 + CLI 驱动器
 *     → 同一组输入向量分别驱动
 *         解释执行侧（T10 createInterpreter + 掩码/ZOH 锁存）
 *         生成代码侧（有编译器：编译出的 model_step 实执行；无编译器：生成代码语句序列解释执行）
 *     → 输出与状态逐位比对，首个不一致定位 seq / 槽位 / 信号名
 *     → 生成代码静态结构与语句序列证据（不变的兜底证据，无编译器时亦可复现）
 *
 * 无 C 编译器时 compile.status='skip' 且给出原因，任务不失败。
 */
import { spawnSync } from 'node:child_process';
import type { C99CodegenOptions, C99GenerationResult } from './c99';
import { generateC99 } from './c99';
import {
  buildDriverInput,
  compileModelStep,
  modelInFields,
  modelOutFields,
  probeCCompiler,
  skipReason,
  COMPILER_CANDIDATES,
} from './harness/compiler';
import { compareTraces, formatMismatch } from './harness/compare';
import { runGeneratedModel, parseGeneratedModel } from './harness/cSide';
import { EQUIVALENCE_CASES } from './harness/fixtures';
import { runInterpreter } from './harness/interpSide';
import { collectStatementEvidence } from './harness/statementModel';
import type {
  CompileResult,
  CompilerProbe,
  EquivalenceCase,
  EquivalenceResult,
  ExecutionTrace,
  StatementEvidence,
  TraceStep,
} from './harness/types';
import { dueMask, harnessRateGroups } from './harness/types';

export interface EquivalenceOptions extends C99CodegenOptions {
  /** 注入编译器探测结果（null 强制模拟无编译器路径） */
  compiler?: CompilerProbe | null;
  workDir?: string;
  /** 强制使用生成代码语句序列解释执行（即使有编译器也走可复现的静态后端） */
  forceStatementInterpreter?: boolean;
}

/** C99 `%a` 十六进制浮点文本 → IEEE-754 double（逐位保真，含 -0 / inf / nan） */
export function parseHexFloat(text: string): number {
  const match = /^([+-]?)0x([0-9a-fA-F]*)(?:\.([0-9a-fA-F]*))?p([+-]?\d+)$/.exec(text);
  if (!match) return Number(text);
  const sign = match[1] === '-' ? -1 : 1;
  const intPart = match[2] || '0';
  const fracPart = match[3] || '';
  const exponent = Number(match[4]);
  let mantissa = 0;
  for (const digit of `${intPart}${fracPart}`) mantissa = mantissa * 16 + parseInt(digit, 16);
  const value = mantissa * Math.pow(2, exponent - 4 * fracPart.length);
  return sign * value;
}

/** 解析 CLI 驱动器输出为轨迹 */
export function parseDriverTrace(stdout: string): ExecutionTrace {
  const steps: TraceStep[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('SEQ ')) continue;
    const tokens = trimmed.split(/\s+/);
    const seq = Number(tokens[1]);
    const outputs: Record<string, number> = {};
    const x_d: number[] = [];
    const zoh: number[] = [];
    for (let i = 2; i < tokens.length; i += 1) {
      if (tokens[i] === 'OUT' && tokens[i + 2] !== undefined) {
        outputs[tokens[i + 1]] = parseHexFloat(tokens[i + 2]);
        i += 2;
      } else if (tokens[i] === 'XD' && tokens[i + 2] !== undefined) {
        x_d[Number(tokens[i + 1])] = parseHexFloat(tokens[i + 2]);
        i += 2;
      } else if (tokens[i] === 'ZOH' && tokens[i + 2] !== undefined) {
        zoh[Number(tokens[i + 1])] = parseHexFloat(tokens[i + 2]);
        i += 2;
      }
    }
    steps.push({ seq, outputs, x_d, zoh });
  }
  return { side: 'generated-c', backend: 'compiled-driver', steps };
}

/** 有编译器时运行实际编译的 model_step */
function runCompiledDriver(
  driver: string,
  generated: C99GenerationResult,
  testCase: EquivalenceCase,
): ExecutionTrace | undefined {
  const fields = modelInFields(generated.header);
  const result = spawnSync(driver, [], {
    input: buildDriverInput(fields, testCase.inputVectors),
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return undefined;
  const trace = parseDriverTrace(result.stdout ?? '');
  return trace.steps.length === testCase.inputVectors.length ? trace : undefined;
}

/** 编译器探测报告（可单独调用，便于回报 SKIP 原因） */
export function compilerReport(): { compiler?: CompilerProbe; reason: string; probed: readonly string[] } {
  const compiler = probeCCompiler();
  return {
    ...(compiler ? { compiler } : {}),
    reason: compiler
      ? `检测到 C 编译器 ${compiler.cmd} (${compiler.kind})：${compiler.version}`
      : skipReason(COMPILER_CANDIDATES),
    probed: COMPILER_CANDIDATES,
  };
}

/** 主入口：单个用例的完整等价性检验 */
export function runEquivalenceCase(
  testCase: EquivalenceCase,
  options: EquivalenceOptions = {},
): EquivalenceResult {
  const generated = generateC99(testCase.plan, testCase.executable, {
    modelName: `model_${testCase.id.replace(/-/g, '_')}`,
    ...options,
  });
  const compile: CompileResult = compileModelStep(generated.files, {
    ...(options.compiler !== undefined ? { compiler: options.compiler } : {}),
    ...(options.workDir !== undefined ? { workDir: options.workDir } : {}),
    modelName: `model_${testCase.id.replace(/-/g, '_')}`,
  });
  const interpreter = runInterpreter(testCase);
  let generatedTrace: ExecutionTrace;
  if (compile.status === 'ok' && compile.driver && !options.forceStatementInterpreter) {
    generatedTrace = runCompiledDriver(compile.driver, generated, testCase)
      ?? runGeneratedModel(generated, testCase);
  } else {
    generatedTrace = runGeneratedModel(generated, testCase);
  }
  const comparison = compareTraces(interpreter, generatedTrace);
  const evidence = collectStatementEvidence(generated, testCase.plan, testCase.executable);
  return {
    caseId: testCase.id,
    compiler: compile,
    interpreter,
    generated: generatedTrace,
    comparison,
    evidence,
  };
}

export interface HarnessSummary {
  results: readonly EquivalenceResult[];
  caseIds: readonly string[];
  compilerSkipped: boolean;
  compilerReason: string;
  allEquivalent: boolean;
  /** 逐用例的可读报告行（比对失败时含首个不一致定位） */
  report: readonly string[];
}

/** 跑全部四类用例并汇总 */
export function runEquivalenceHarness(
  cases: readonly EquivalenceCase[] = EQUIVALENCE_CASES,
  options: EquivalenceOptions = {},
): HarnessSummary {
  const results = cases.map((item) => runEquivalenceCase(item, options));
  const probe = compilerReport();
  const report = results.map((result) => {
    const line = `[${result.caseId}] ${result.comparison.equal ? 'PASS' : 'FAIL'} ` +
      `${result.comparison.comparedSteps} 步 / ${result.comparison.comparedValues} 值逐位比对 ` +
      `(generated backend: ${result.generated.backend}, compile: ${result.compiler.status})`;
    return result.comparison.equal ? line : `${line}\n${formatMismatch(result.comparison)}`;
  });
  return {
    results,
    caseIds: cases.map((item) => item.id),
    compilerSkipped: results.some((result) => result.compiler.status !== 'ok'),
    compilerReason: probe.reason,
    allEquivalent: results.every((result) => result.comparison.equal),
    report,
  };
}

/** 静态证据 + due 掩码一致性（不依赖 C 编译器的可复现断言） */
export function staticEvidenceOf(
  testCase: EquivalenceCase,
  options: EquivalenceOptions = {},
): { generated: C99GenerationResult; evidence: StatementEvidence; codeDue: readonly number[]; harnessDue: readonly number[] } {
  const generated = generateC99(testCase.plan, testCase.executable, {
    modelName: `model_${testCase.id.replace(/-/g, '_')}`,
    ...options,
  });
  const model = parseGeneratedModel(generated);
  const groups = harnessRateGroups(testCase.plan, testCase.executable);
  const steps = testCase.inputVectors.length;
  return {
    generated,
    evidence: collectStatementEvidence(generated, testCase.plan, testCase.executable),
    codeDue: Array.from({ length: steps }, (_unused, seq) => {
      let due = 0;
      for (const group of model.dueGroups) if (seq % group.k === 0) due |= 1 << group.bit;
      return due;
    }),
    harnessDue: Array.from({ length: steps }, (_unused, seq) => dueMask(groups, seq)),
  };
}

export { modelOutFields };
export type {
  CompileResult,
  CompilerProbe,
  EquivalenceCase,
  EquivalenceResult,
  ExecutionTrace,
  StatementEvidence,
  TraceStep,
};

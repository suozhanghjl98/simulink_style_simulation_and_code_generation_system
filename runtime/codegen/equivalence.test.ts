/**
 * T15 代码生成等价性 harness 自测。
 *
 * 检验目标（04 号文档 T15 卡）：
 *  1) 四类用例（混合闭环 / 环形 1/z / 多速率 / 不可静态展开流程）输出与状态逐位一致；
 *  2) 编译器缺失时明确回报 SKIP 原因，不使任务失败；
 *  3) 比对失败时打印首个不一致的 seq / 槽位 / 信号名以便定位。
 * 附加：生成代码静态结构与语句序列证据、严格数值编译参数、C 编译器探测顺序。
 */
import { describe, expect, it } from 'vitest';
import {
  compilerReport,
  parseDriverTrace,
  parseHexFloat,
  runEquivalenceCase,
  runEquivalenceHarness,
  staticEvidenceOf,
} from './equivalence';
import {
  COMPILER_CANDIDATES,
  GNU_STRICT_FLAGS,
  buildDriverSource,
  compileModelStep,
  modelInFields,
  modelOutFields,
  probeCCompiler,
} from './harness/compiler';
import { bitwiseEqual, bitsOf, compareTraces, formatMismatch } from './harness/compare';
import { evalCExpression, makeCEnv } from './harness/cExpression';
import { parseGeneratedModel, splitMaskedLines } from './harness/cSide';
import { EQUIVALENCE_CASES, findEquivalenceCase } from './harness/fixtures';
import { orderSummary } from './harness/statementModel';

/* ------------------------- 编译器探测 / SKIP ------------------------- */

describe('T15 编译器自动探测与 model_step 主机编译', () => {
  it('探测顺序固定为 clang → gcc → cc → cl', () => {
    expect([...COMPILER_CANDIDATES]).toEqual(['clang', 'gcc', 'cc', 'cl']);
  });

  it('严格数值口径：-std=c99 -Wall -Werror -ffp-contract=off、禁 fast-math', () => {
    expect(GNU_STRICT_FLAGS).toContain('-std=c99');
    expect(GNU_STRICT_FLAGS).toContain('-Wall');
    expect(GNU_STRICT_FLAGS).toContain('-Werror');
    expect(GNU_STRICT_FLAGS).toContain('-ffp-contract=off');
    expect(GNU_STRICT_FLAGS).toContain('-fno-fast-math');
    expect(GNU_STRICT_FLAGS).toContain('-O0');
    expect(GNU_STRICT_FLAGS.join(' ')).not.toContain('-ffast-math');
  });

  it('CLI 驱动器源码含 model_init/model_step 与 %a 逐位输出（有编译器路径的契约）', () => {
    const { generated } = staticEvidenceOf(EQUIVALENCE_CASES[0]);
    const source = buildDriverSource(generated.files, 'model_hybrid_loop');
    expect(source).toContain('model_init(&s, &in);');
    expect(source).toContain('model_step(&s, &in, &out);');
    expect(source).toContain('%a');
    expect(source).toContain('STEPS');
    expect(source).toContain('in.ref');
    expect(source).toContain('in.sample');
    expect(source).toContain('out.y');
    expect(source).toContain('out.w');
    expect(source).not.toContain('out.ref');
    expect(source).not.toContain('out.sample');
    expect(source).not.toContain('malloc');
    // 合成驱动器输出可解析为逐位保真的轨迹
    const trace = parseDriverTrace(
      'SEQ 0 OUT y 0x1.8p+0 XD 0 0x1p+0 ZOH 0 0x0p+0 N 1\n' +
      'SEQ 1 OUT y -0x1p+2 XD 0 0x1.4p+1 ZOH 0 0x0p+0 N 2\n',
    );
    expect(trace.backend).toBe('compiled-driver');
    expect(trace.steps).toHaveLength(2);
    expect(trace.steps[0].outputs.y).toBe(1.5);
    expect(trace.steps[0].x_d[0]).toBe(1);
    expect(trace.steps[1].outputs.y).toBe(-4);
  });

  it('注入不可用的编译器探测结果时优雅回报 error 且不抛错（上层回退解释执行）', () => {
    const { generated } = staticEvidenceOf(EQUIVALENCE_CASES[0]);
    const compile = compileModelStep(generated.files, {
      compiler: { cmd: '__ode_t15_missing_cc__', kind: 'gnu', version: 'mock' },
      modelName: 'model_hybrid_loop',
    });
    expect(['error', 'ok']).toContain(compile.status);
    expect(compile.reason.length).toBeGreaterThan(0);
    const result = runEquivalenceCase(EQUIVALENCE_CASES[0], {
      compiler: { cmd: '__ode_t15_missing_cc__', kind: 'gnu', version: 'mock' },
    });
    expect(result.comparison.equal).toBe(true);
  });

  it('本机无可用 C 编译器时标记 SKIP 且回报原因，不抛错', () => {
    const compiler = probeCCompiler();
    const report = compilerReport();
    expect(report.probed).toEqual(['clang', 'gcc', 'cc', 'cl']);
    const generated = staticEvidenceOf(EQUIVALENCE_CASES[0]).generated;
    const compile = compileModelStep(generated.files, { compiler: null });
    expect(compile.status).toBe('skip');
    expect(compile.reason).toContain('未检测到可用 C 编译器');
    expect(compile.reason).toContain('SKIP');
    expect(compile.flags).toEqual(GNU_STRICT_FLAGS);
    if (!compiler) {
      expect(report.reason).toContain('clang / gcc / cc / cl');
      expect(report.reason).toContain('SKIP');
      // 本机实测：clang/gcc/cc/cl 均不存在，实编译链路标记 SKIP
      expect(compileModelStep(generated.files).status).toBe('skip');
    } else {
      // 有编译器时只要求探测结果合法，实编译结果由 harness 回报
      expect(['gnu', 'msvc']).toContain(compiler.kind);
    }
  });
});

/* ---------------------- 四类用例逐位一致 ---------------------- */

describe('T15 四类用例：解释执行与生成代码输出/状态逐位一致', () => {
  const summary = runEquivalenceHarness();
  it.each(EQUIVALENCE_CASES.map((item) => [item.id, item.title] as const))(
    '%s %s',
    (id, _title) => {
      const result = summary.results.find((item) => item.caseId === id);
      expect(result).toBeDefined();
      const value = result!;
      expect(value.interpreter.steps.length).toBe(findEquivalenceCase(id)!.inputVectors.length);
      expect(value.generated.steps.length).toBe(value.interpreter.steps.length);
      expect(value.comparison.comparedValues).toBeGreaterThan(0);
      if (!value.comparison.equal) {
        throw new Error(formatMismatch(value.comparison));
      }
      expect(value.comparison.equal).toBe(true);
      expect(value.comparison.firstMismatch).toBeUndefined();
    },
  );

  it('汇总报告覆盖四类用例且全部 PASS', () => {
    expect(summary.caseIds).toEqual(['hybrid-loop', 'ring-delay', 'multirate', 'dynamic-flow']);
    expect(summary.allEquivalent).toBe(true);
    expect(summary.report).toHaveLength(4);
    for (const line of summary.report) expect(line).toContain('PASS');
  });

  it('有 C 编译器时四类用例必须由编译后的 model_step 实执行，不允许静默回退', () => {
    if (!probeCCompiler()) return; // 无编译器时由 SKIP 分支与语句序列证据覆盖
    for (const result of summary.results) {
      expect(result.compiler.status, result.caseId).toBe('ok');
      expect(result.generated.backend, result.caseId).toBe('compiled-driver');
      expect(result.comparison.comparedValues, result.caseId).toBeGreaterThan(0);
    }
    expect(summary.compilerSkipped).toBe(false);
  });

  it('编译器缺失时明确回报 SKIP 原因，改以解释执行两侧给出可复现证据', () => {
    expect(typeof summary.compilerReason).toBe('string');
    expect(summary.compilerReason.length).toBeGreaterThan(0);
    for (const result of summary.results) {
      expect(['ok', 'skip', 'error']).toContain(result.compiler.status);
      if (result.compiler.status !== 'ok') {
        expect(result.compiler.reason.length).toBeGreaterThan(0);
        expect(result.generated.backend).toBe('statement-interpreter');
      }
      // 无论有无编译器，两侧轨迹都来自独立实现
      expect(result.interpreter.side).toBe('interpreter');
      expect(result.generated.side).toBe('generated-c');
    }
  });
});

/* ------------------ 生成代码静态结构与语句序列证据 ------------------ */

describe('T15 生成代码静态结构与语句序列比对', () => {
  it.each(EQUIVALENCE_CASES.map((item) => item.id))('%s 静态证据齐全', (id) => {
    const testCase = findEquivalenceCase(id)!;
    const { generated, evidence, codeDue, harnessDue } = staticEvidenceOf(testCase);
    // 静态数组大小 = plan.slots
    expect(evidence.staticArraySize).toBe(testCase.plan.slots);
    expect(evidence.declaredArraySize).toBe(testCase.plan.slots);
    // 块 ID 序列与 plan.nodes 拓扑序一致
    expect(evidence.blockIdSequence).toEqual(evidence.expectedBlockIdSequence);
    expect(evidence.nodeStatements.length).toBe(testCase.plan.nodes.length);
    // FunctionSpec.codegenTemplate 重算文本与生成代码逐条一致（同序、无重排）
    for (const match of evidence.templateMatches) {
      expect(match.expected.length, `节点 ${match.nodeId} 期望文本为空`).toBeGreaterThan(0);
      expect(match.found, `节点 ${match.nodeId} 期望 ${match.expected}`).toBe(true);
    }
    // 静态不变式与固定执行顺序
    expect(evidence.invariantIssues).toEqual([]);
    expect(evidence.orderIssues).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);
    const order = orderSummary(generated.code);
    // 无 ZOH 锁存源的用例 latch 为 -1；有锁存时必须早于槽位赋值
    const hasZohLatch = testCase.plan.sources.some((source) => source.kind === 'zoh-latch');
    if (hasZohLatch) {
      expect(order.latch).toBeGreaterThan(0);
      expect(order.latch).toBeLessThan(order.slotAssign);
    } else {
      expect(order.latch).toBe(-1);
    }
    expect(order.slotAssign).toBeLessThan(order.writeback);
    expect(order.writeback).toBeLessThan(order.output);
    // due 掩码（生成代码文本 vs 冻结 rateGroups 口径）逐 seq 一致
    expect(codeDue).toEqual(harnessDue);
    expect(codeDue.length).toBe(testCase.inputVectors.length);
    expect(codeDue[0]).toBeGreaterThan(0);
    expect(evidence.entryPoints).toContain('model_step');
    expect(evidence.entryPoints).toEqual(generated.report.entryPoints);
    // 连续侧积分器与探针不出现在生成代码
    expect(generated.code).not.toContain('PROBE_ONLY');
    expect(generated.code).not.toContain('xc');
  });

  it('不可静态展开流程用例带 W_DYNAMIC_FLOW 与通用循环硬上界', () => {
    const { generated, evidence } = staticEvidenceOf(findEquivalenceCase('dynamic-flow')!);
    expect(evidence.warnings).toContain('W_DYNAMIC_FLOW');
    expect(generated.code).toContain('MODEL_MAX_LOOP');
    expect(generated.code).toContain('通用循环');
    expect(generated.report.warnings).toContain('W_DYNAMIC_FLOW');
  });

  it('多速率用例生成分频任务入口与 due 条件，且 due 掩码按 k 变化', () => {
    const { generated, codeDue } = staticEvidenceOf(findEquivalenceCase('multirate')!);
    expect(generated.taskEntryPoints.length).toBe(3);
    expect(generated.code).toContain('if (n % 2u == 0u)');
    expect(generated.code).toContain('if (n % 3u == 0u)');
    expect(codeDue[0]).toBeGreaterThan(codeDue[1]);
    expect(codeDue[6]).toBeGreaterThan(codeDue[1]);
  });

  it('生成代码语句序列按 due 掩码块切分，ModelIn/ModelOut 字段可解析', () => {
    const { generated } = staticEvidenceOf(EQUIVALENCE_CASES[0]);
    const model = parseGeneratedModel(generated);
    expect(modelInFields(generated.header)).toContain('ref');
    expect(modelInFields(generated.header)).toContain('sample');
    expect(modelOutFields(generated.header)).toContain('y');
    // 精确字段集：结构体解析不得跨越右花括号，把 ModelIn 字段误并进 ModelOut
    expect(modelInFields(generated.header)).toEqual(['ref', 'sample']);
    expect(modelOutFields(generated.header)).toEqual(['y', 'w']);
    expect(model.slots).toBe(EQUIVALENCE_CASES[0].plan.slots);
    const lines = splitMaskedLines(generated.code);
    expect(lines.some((line) => line.maskBit !== null)).toBe(true);
    expect(lines.some((line) => /\bv\[\d+\]\s*=/.test(line.text))).toBe(true);
    expect(lines.some((line) => /\bout->\w+\s*=/.test(line.text))).toBe(true);
  });
});

/* ------------------ 语义有效性：两侧不是平凡零解 ------------------ */

describe('T15 等价性证据的语义有效性（独立解析期望）', () => {
  it('环形 1/z：每拍只移一位、N 拍回起点，两侧与解析期望逐位一致', () => {
    const testCase = findEquivalenceCase('ring-delay')!;
    const result = runEquivalenceCase(testCase);
    let state = [1, 2, 3];
    for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
      const seed = testCase.inputVectors[seq].seed;
      const expected = [state[2] + seed, state[0], state[1]];
      for (const trace of [result.interpreter, result.generated]) {
        const step = trace.steps[seq];
        expect(step.outputs.y1).toBe(state[0]);
        expect(step.outputs.y2).toBe(state[1]);
        expect(step.outputs.y3).toBe(expected[0]);
        expect([...step.x_d]).toEqual(expected);
      }
      state = expected;
    }
  });

  it('混合闭环：ZOH 锁存当拍可见，输出非零且状态逐步演化', () => {
    const testCase = findEquivalenceCase('hybrid-loop')!;
    const result = runEquivalenceCase(testCase);
    const values = new Set<number>();
    for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
      const sample = testCase.inputVectors[seq].sample;
      for (const trace of [result.interpreter, result.generated]) {
        const step = trace.steps[seq];
        expect(step.zoh[0]).toBe(sample);
        expect(step.outputs.y).not.toBe(0);
        values.add(step.outputs.y);
      }
    }
    expect(values.size).toBeGreaterThan(3);
  });

  it('多速率：未到期组的节点不执行，到期掩码决定输出', () => {
    const testCase = findEquivalenceCase('multirate')!;
    const result = runEquivalenceCase(testCase);
    for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
      for (const trace of [result.interpreter, result.generated]) {
        const step = trace.steps[seq];
        expect(step.outputs.y_fast).not.toBe(0);
        if (seq % 2 !== 0) expect(step.outputs.y_slow).toBe(0);
        if (seq % 3 !== 0) expect(step.outputs.y_third).toBe(0);
        if (seq % 2 === 0) expect(step.zoh[0]).toBe(testCase.inputVectors[seq].hold);
      }
    }
  });

  it('不可静态展开流程：general-for 语句被执行且两侧输出非零', () => {
    const testCase = findEquivalenceCase('dynamic-flow')!;
    const result = runEquivalenceCase(testCase);
    for (const trace of [result.interpreter, result.generated]) {
      for (const step of trace.steps) expect(step.outputs.y).not.toBe(0);
    }
    expect(result.evidence.warnings).toContain('W_DYNAMIC_FLOW');
  });
});

/* ------------------ 首个不一致定位 / 逐位口径 ------------------ */

describe('T15 比对失败定位与严格逐位口径', () => {
  it('首个不一致返回 seq / 槽位 / 信号名并打印定位信息', () => {
    const result = runEquivalenceCase(EQUIVALENCE_CASES[0]);
    const steps = result.interpreter.steps.map((step) => ({
      ...step,
      outputs: { ...step.outputs },
      x_d: [...step.x_d],
      zoh: [...step.zoh],
    }));
    // 在第 3 步注入一个 ULP 级差异（不是普通浮点相等能发现的差异）
    const target = steps[3];
    const original = target.outputs.y;
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setFloat64(0, original, false);
    buffer.setUint8(7, buffer.getUint8(7) ^ 1);
    target.outputs.y = buffer.getFloat64(0, false);
    const tampered = { ...result.interpreter, steps };
    const comparison = compareTraces(tampered, result.generated);
    expect(comparison.equal).toBe(false);
    const found = comparison.firstMismatch!;
    expect(found.seq).toBe(3);
    expect(found.signal).toBe('y');
    expect(found.category).toBe('output');
    expect(found.interpreterBits).not.toBe(found.generatedBits);
    const text = formatMismatch(comparison);
    expect(text).toContain('seq    : 3');
    expect(text).toContain('signal : y');
    expect(text).toContain('slot   : -');
  });

  it('状态与槽位不一致同样带 seq / slot / 信号名', () => {
    const result = runEquivalenceCase(EQUIVALENCE_CASES[1]);
    const steps = result.interpreter.steps.map((step) => ({ ...step, x_d: [...step.x_d] }));
    steps[2].x_d[1] += 0.25;
    const comparison = compareTraces({ ...result.interpreter, steps }, result.generated);
    expect(comparison.equal).toBe(false);
    expect(comparison.firstMismatch?.seq).toBe(2);
    expect(comparison.firstMismatch?.slot).toBe(1);
    expect(comparison.firstMismatch?.signal).toBe('x_d[1]');
    expect(comparison.firstMismatch?.category).toBe('state');
  });

  it('IEEE-754 位模式比较区分 -0 与 +0，同值位模式相同', () => {
    expect(bitwiseEqual(-0, 0)).toBe(false);
    expect(bitsOf(-0)).not.toBe(bitsOf(0));
    expect(bitwiseEqual(0.1 + 0.2, 0.1 + 0.2)).toBe(true);
    expect(bitsOf(1)).toBe('0x3FF0000000000000');
  });

  it('C 表达式子集与 %a 十六进制浮点可逐位还原', () => {
    const env = makeCEnv({ slots: 3, x_d: 1, zoh: 1, inputs: { u: 2 } });
    env.v[0] = 3;
    expect(evalCExpression('((v[0]) * (2.0))', env)).toBe(6);
    expect(evalCExpression('((v[0]) < (2.0) ? (2.0) : (v[0]))', env)).toBe(3);
    expect(evalCExpression('fmin((v[0]), (1.0))', env)).toBe(1);
    expect(evalCExpression('in->u', env)).toBe(2);
    expect(parseHexFloat('0x1.8p+0')).toBe(1.5);
    expect(parseHexFloat('-0x1p+2')).toBe(-4);
    expect(parseHexFloat('0x0p+0')).toBe(0);
    expect(bitwiseEqual(parseHexFloat('0x1.921fb54442d18p+1'), Math.PI)).toBe(true);
  });
});

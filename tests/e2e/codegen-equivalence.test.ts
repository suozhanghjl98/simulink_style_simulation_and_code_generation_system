/**
 * T24 / 1.1 口径 5、1.4.7「代码生成等价性」——第二条端到端链路：
 * 离散分区 ComputePlan → T13 generateC99 → T15 runEquivalenceCase / runEquivalenceHarness
 * → 解释执行与生成代码逐位比对。
 * 本机若无 C 编译器，实编译共享库分支按 T15 文档口径明确标 SKIP 并给原因。
 */
import { describe, expect, it } from 'vitest';
import { compiled, fixture } from './support';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder, classifyStatements } from '../../runtime/codegen/report';
import {
  compilerReport,
  runEquivalenceCase,
  runEquivalenceHarness,
  staticEvidenceOf,
} from '../../runtime/codegen/equivalence';
import { COMPILER_CANDIDATES, compileModelStep } from '../../runtime/codegen/harness/compiler';
import { formatMismatch } from '../../runtime/codegen/harness/compare';
import { EQUIVALENCE_CASES } from '../../runtime/codegen/harness/fixtures';

const probe = compilerReport();

describe('T24-A05 离散分区 → C99 → 等价性比对（口径 5）', () => {
  it('T24-A05 真实编译产物的离散分区生成 model_step 且通过静态不变式/顺序检查', () => {
    const c = compiled(fixture('unitdelay-ring'));
    expect(c.computePlan.partition).toBe('discrete');
    const gen = generateC99(c.computePlan, c.executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    expect(gen.report.entryPoints).toContain('model_step');
    expect(gen.code).toContain(`real_t v[${c.computePlan.slots}];`);
    expect(gen.report.staticArraySize).toBe(c.computePlan.slots);
    const ordered = classifyStatements(gen.code);
    expect(Math.max(...ordered.slotAssign, 0)).toBeLessThan(Math.min(...ordered.writeback, Number.MAX_SAFE_INTEGER));
    expect(gen.code).not.toMatch(/\bx_c\b|PROBE|Scope|read_probe|malloc/);
  });

  it('T24-A05 四类用例的解释执行侧与生成代码侧逐位一致（T15 harness 全量）', () => {
    const summary = runEquivalenceHarness();
    expect(summary.caseIds).toEqual(['hybrid-loop', 'ring-delay', 'multirate', 'dynamic-flow']);
    expect(summary.allEquivalent).toBe(true);
    for (const result of summary.results) {
      expect(result.comparison.equal, summary.report.join('\n')).toBe(true);
      expect(result.comparison.firstMismatch).toBeUndefined();
      expect(result.comparison.comparedValues).toBeGreaterThan(0);
      expect(result.interpreter.side).toBe('interpreter');
      expect(result.generated.side).toBe('generated-c');
    }
    expect(summary.report.every((line) => line.includes('PASS'))).toBe(true);
  });

  it('T24-C11 逐用例比对并校验 due 掩码、块 ID 顺序、静态数组与严格数值口径', () => {
    for (const testCase of EQUIVALENCE_CASES) {
      const result = runEquivalenceCase(testCase);
      expect(result.comparison.equal, testCase.id).toBe(true);
      expect(result.interpreter.steps.length, testCase.id).toBe(testCase.inputVectors.length);
      expect(result.generated.steps.length, testCase.id).toBe(result.interpreter.steps.length);
      expect(result.evidence.staticArraySize, testCase.id).toBe(testCase.plan.slots);
      expect(result.evidence.invariantIssues, testCase.id).toEqual([]);
      expect(result.evidence.orderIssues, testCase.id).toEqual([]);
      expect(result.evidence.blockIdSequence, testCase.id).toEqual(result.evidence.expectedBlockIdSequence);
      const { codeDue, harnessDue } = staticEvidenceOf(testCase);
      expect(codeDue, testCase.id).toEqual(harnessDue);
    }
    expect(COMPILER_CANDIDATES).toEqual(['clang', 'gcc', 'cc', 'cl']);
  });

  it('T24-C11-SKIP 无 C 编译器时明确回报 SKIP 原因，改以语句序列解释执行给出证据', () => {
    if (probe.compiler === undefined) {
      expect(probe.reason).toContain('clang / gcc / cc / cl');
      expect(probe.reason).toContain('SKIP');
      const { generated } = staticEvidenceOf(EQUIVALENCE_CASES[0]);
      const result = compileModelStep(generated.files, { compiler: null });
      expect(result.status).toBe('skip');
      expect(result.flags).toContain('-ffp-contract=off');
      expect(result.flags.join(' ')).not.toContain('-ffast-math');
    } else {
      expect(['gnu', 'msvc']).toContain(probe.compiler.kind);
    }
  });

  it.skipIf(probe.compiler === undefined)(
    'T24-C11-HOST model_step 主机共享库实编译与 CLI 驱动器逐位比对',
    () => {
      const { generated } = staticEvidenceOf(EQUIVALENCE_CASES[0]);
      const result = compileModelStep(generated.files, { modelName: 'model_hybrid_loop' });
      expect(result.status).toBe('ok');
      expect(result.driver).toBeDefined();
      expect(result.sharedLibrary).toBeDefined();
      // 实执行逐位比对：编译出的 CLI 驱动器必须真正驱动 model_step，而非回退语句序列解释执行
      const eq = runEquivalenceCase(EQUIVALENCE_CASES[0]);
      expect(eq.generated.backend).toBe('compiled-driver');
      expect(eq.comparison.equal, formatMismatch(eq.comparison)).toBe(true);
      expect(eq.comparison.firstMismatch).toBeUndefined();
      expect(eq.comparison.comparedValues).toBeGreaterThan(0);
    },
  );
});

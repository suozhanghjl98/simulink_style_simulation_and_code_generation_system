/**
 * T24 / 1.1 口径 8、1.4.7「受限函数体流程控制」。
 * 链路：T23 夹具 → T09 compile（T04 静态展开分析）→ T11 求解 → T13 generateC99 → T15 等价性。
 */
import type { Semantic } from '@ode/contracts';
import { describe, expect, it } from 'vitest';
import { compileSemantic, compiled, fixture, solverOf } from './support';
import { generateC99 } from '../../runtime/codegen/c99';
import { runEquivalenceCase } from '../../runtime/codegen/equivalence';
import { findEquivalenceCase } from '../../runtime/codegen/harness/fixtures';

/** 派生一份只改 Compute.params.body 的语义 */
function withBody(base: Semantic, body: string): Semantic {
  const semantic: Semantic = JSON.parse(JSON.stringify(base)) as Semantic;
  const compute = semantic.blocks.find((block) => String(block.type) === 'Compute');
  if (!compute) throw new Error('T24: 夹具缺少 Compute 块');
  compute.params = { ...compute.params, body };
  return semantic;
}

describe('T24-A08 流程静态展开与 W_DYNAMIC_FLOW（口径 8）', () => {
  it('T24-A08 可静态展开流程无告警且执行时间上界确定；不可展开流程发警告但可编译/执行', () => {
    const stat = fixture('static-flow-expand');
    const c = compiled(stat);
    expect(c.result.diagnostics).toEqual([]);
    expect(c.computePlan.flow).toMatchObject({ unrolled: true, warnings: [] });
    expect(c.computePlan.nodes.length).toBeGreaterThan(0);
    // 展开后是固定长度直线节点序列 → 单步执行时间上界确定
    const outputs = solverOf(c).run(4).map((s) => s.outputs.y);
    expect(outputs).toEqual([2.5, 5, 7.5, 10]);

    const dyn = fixture('dynamic-flow-expand');
    const d = compiled(dyn);
    expect(d.result.ok).toBe(true);
    expect(d.result.diagnostics.some((x) => x.code === 'W_DYNAMIC_FLOW')).toBe(true);
    expect(d.computePlan.flow.unrolled).toBe(false);
    expect(d.computePlan.flow.warnings).toContain('W_DYNAMIC_FLOW');
    expect(d.computePlan.flow.maxLoopBodySlots).toBeGreaterThan(0);
    expect(solverOf(d).run(4)).toHaveLength(4);
    const gen = generateC99(d.computePlan, d.executable);
    expect(gen.report.warnings).toContain('W_DYNAMIC_FLOW');
    expect(gen.code).toContain('MODEL_MAX_LOOP');
    expect(gen.invariantIssues).toEqual([]);
  });

  it('T24-C05 不可静态展开流程的解释执行与生成代码结果一致；递归/非定界流程被拒绝', () => {
    const testCase = findEquivalenceCase('dynamic-flow')!;
    const result = runEquivalenceCase(testCase);
    expect(result.comparison.equal).toBe(true);
    expect(result.evidence.warnings).toContain('W_DYNAMIC_FLOW');
    for (const trace of [result.interpreter, result.generated]) {
      for (const step of trace.steps) expect(step.outputs.y).not.toBe(0);
    }

    const f = fixture('static-flow-expand');
    for (const body of ['def f(u):\n    return f(u)', 'def f(u):\n    while u > 0:\n        a = u\n    return 0', 'def f(u):\n    return kp_tune']) {
      const r = compileSemantic(withBody(f.document.semantic as Semantic, body), f);
      expect(r.ok, body).toBe(false);
      const error = r.diagnostics.find((d) => d.code === 'E_COMPUTE_STATE');
      expect(error, body).toBeDefined();
      expect(error!.path).toContain('/params/body');
      expect(error!.origin?.blockId).toBe('c1');
    }
  });
});

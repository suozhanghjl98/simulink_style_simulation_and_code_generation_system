/**
 * T24 / 1.1 口径 2、1.4.7「ZOH + 1/z 混合闭环」。
 * 真实链路：T23 夹具与 T26 自建语义 → T09 compile → T10 interp → T11 Euler。
 */
import { describe, expect, it } from 'vitest';
import { bits, compiled, compiledSemantic, fixture, solverOf } from './support';
import { mixedSemantic } from '../verification/models';

function traceOf(semantic: ReturnType<typeof mixedSemantic>): {
  outputs: number[];
  probes: number[];
  state: number[];
  latchAt: number[];
  held: number[];
} {
  const solver = solverOf(compiledSemantic(semantic));
  const outputs: number[] = [];
  const probes: number[] = [];
  const latchAt: number[] = [];
  const held: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    const step = solver.step();
    outputs.push(step.outputs.y ?? step.outputs.feedback ?? 0);
    probes.push(step.probes.p1 ?? 0);
    for (const event of step.trace) if (event.kind === 'zoh-latch') latchAt.push(event.n);
    held.push(solver.snapshot.zoh[0]);
  }
  return {
    outputs,
    probes,
    state: [
      ...solver.snapshot.continuous,
      ...solver.snapshot.discrete,
      ...solver.snapshot.zoh,
    ],
    latchAt,
    held,
  };
}

describe('T24-A02 混合闭环逐位一致（口径 2）', () => {
  it('T24-A02 1/s + ZOH + 1/z + Compute 闭环重复运行逐位一致，节拍顺序固定', () => {
    const c = compiledSemantic(mixedSemantic());
    expect(c.result.ok).toBe(true);
    // 三类状态同时存在，离散分区不得引用连续积分器状态
    expect(c.executable.stateLayout.continuous.length).toBeGreaterThan(0);
    expect(c.executable.stateLayout.discrete.length).toBeGreaterThan(0);
    expect(c.executable.stateLayout.zoh.length).toBeGreaterThan(0);
    expect(c.computePlan.sources.some((s) => s.kind === 'integrator-state')).toBe(false);

    const a = traceOf(mixedSemantic());
    const b = traceOf(mixedSemantic());
    expect(bits(a.outputs)).toBe(bits(b.outputs));
    expect(bits(a.probes)).toBe(bits(b.probes));
    expect(bits(a.state)).toBe(bits(b.state));
    expect(a.latchAt).toEqual(b.latchAt);
    expect(a.latchAt).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // k=1、k=2 两个速率组同时到期时按周期从小到大执行
    const solver = solverOf(compiledSemantic(mixedSemantic()));
    expect(solver.rateGroups.map((g) => g.k)).toEqual([1, 2]);
    expect(solver.step().dueGroups.map((g) => g.k)).toEqual([1, 2]);
    expect(solver.step().dueGroups.map((g) => g.k)).toEqual([1]);
  });

  it('T24-C03 ZOH 节拍锁存/写回顺序正确、区间内输出恒定、重复运行逐位一致', () => {
    const c = compiled(fixture('zoh-unitdelay-hybrid'));
    expect(c.executable.tick).toMatchObject({ h: 0.01, T_min: 0.02, k_min: 2 });
    expect(c.computePlan.rateGroups.map((g) => g.k)).toEqual([2]);
    const solver = solverOf(c);
    const latchAt: number[] = [];
    const held: number[] = [];
    const outputs: number[] = [];
    for (let n = 0; n < 6; n += 1) {
      const step = solver.step();
      for (const event of step.trace) if (event.kind === 'zoh-latch') latchAt.push(event.n);
      held.push(solver.snapshot.zoh[0]);
      outputs.push(step.outputs.y ?? 0);
      const kinds = step.trace.map((e) => e.kind);
      // 固定单步顺序：连续求值 → 到期锁存 → 离散节点 → outputs → integrate → probe
      expect(kinds[0]).toBe('continuous-eval');
      expect(kinds).toContain('integrate');
      if (kinds.includes('zoh-latch')) {
        expect(kinds.indexOf('zoh-latch')).toBeLessThan(kinds.indexOf('group-eval'));
        expect(kinds.indexOf('group-eval')).toBeLessThan(kinds.indexOf('outputs'));
      }
      expect(kinds.indexOf('outputs')).toBeLessThan(kinds.indexOf('integrate'));
    }
    expect(latchAt).toEqual([0, 2, 4]); // k·ts 采样瞬时值在 [k·ts,(k+1)·ts) 内可见
    expect(held[1]).toBe(held[0]);
    expect(held[3]).toBe(held[2]);
    expect(outputs.filter((_, n) => n % 2 === 1)).toEqual([0, 0, 0]);
    const again = solverOf(compiled(fixture('zoh-unitdelay-hybrid')));
    const second: number[] = [];
    for (let n = 0; n < 6; n += 1) second.push(again.step().outputs.y ?? 0);
    expect(bits(second)).toBe(bits(outputs));
  });
});

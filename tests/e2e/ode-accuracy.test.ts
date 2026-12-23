/**
 * T24 / 1.1 口径 1、1.4.7「二阶 ODE」「1/s + Compute 反馈环」。
 * 链路：T23 夹具 → T09 compile → T10 createInterpreter → T11 createEulerSolver，
 * 解析解独立用闭式公式算出（不是把实现结果当期望）。
 */
import { describe, expect, it } from 'vitest';
import { compiled, fixture, solverOf, withStep } from './support';

/** x'' + 0.5x' + 2x = 0, x(0)=1, x'(0)=0 的闭式解 */
const W = Math.sqrt(31) / 4;
function analytic(t: number): number {
  return Math.exp(-t / 4) * (Math.cos(W * t) + (0.25 / W) * Math.sin(W * t));
}

/** 位置状态来自 real solver 的连续状态布局第二项（i2:x） */
function positionAt(h: number, stop: number): number {
  const c = withStep(fixture('second-order-ode'), h);
  const solver = solverOf(c);
  solver.run(Math.round(stop / h));
  return solver.snapshot.continuous[1];
}

describe('T24-A01 二阶 ODE 与解析解（口径 1 / 1.4.7 二阶 ODE）', () => {
  it('T24-A01 Euler 结果与解析解在约定容差内一致，且反馈环必经状态元件', () => {
    const c = compiled(fixture('second-order-ode'));
    expect(c.result.ok).toBe(true);
    expect(c.executable.stateLayout.continuous.map((s) => s.id)).toEqual(['i1:x', 'i2:x']);
    expect(c.executable.initialValues).toEqual({ 'i1:x': 0, 'i2:x': 1 });
    // C2：导数链（Compute）终止于 Integrator 输出，不含无状态组合环
    expect(c.executable.continuousPlan.sources.some((s) => s.kind === 'integrator-state')).toBe(true);
    expect(c.executable.continuousPlan.sinks).toEqual([]);
    const solver = solverOf(c);
    solver.run(200); // h=0.01 → t=2
    expect(Math.abs(solver.snapshot.continuous[1] - analytic(2))).toBeLessThan(0.02);
  });

  it('T24-C01 h 减半后误差按一阶 Euler 预期下降（约 2 倍）', () => {
    const coarse = Math.abs(positionAt(0.01, 2) - analytic(2));
    const fine = Math.abs(positionAt(0.005, 2) - analytic(2));
    expect(coarse).toBeLessThan(0.02);
    expect(fine).toBeLessThan(coarse);
    expect(coarse / fine).toBeGreaterThan(1.7);
    expect(coarse / fine).toBeLessThan(2.4);
  });

  it('T24-C02 1/s + Compute 反馈环 C2 通过、导数 DAG 拓扑序正确、重复运行逐位一致', () => {
    const f = fixture('integrator-compute-feedback');
    const c = compiled(f);
    const nodes = c.executable.continuousPlan.nodes;
    expect(nodes.length).toBeGreaterThan(0);
    // 拓扑序：任一节点的 in 槽位只引用 sources 或更早节点的 out
    const seen = new Set(c.executable.continuousPlan.sources.map((s) => s.slot));
    for (const node of nodes) {
      for (const arg of node.in) {
        if (typeof arg === 'number') expect(seen.has(arg), `${node.id} 依赖 ${arg}`).toBe(true);
      }
      seen.add(node.out);
    }
    // dx = kp*x + bias = 2*0.5 + 0.1 = 1.1（与真实解释器求值一致）
    const first = solverOf(c).step();
    expect(first.dx[0]).toBeCloseTo(1.1, 12);
    const a = solverOf(c).run(20).map((s) => s.dx[0]);
    const b = solverOf(c).run(20).map((s) => s.dx[0]);
    expect(a).toEqual(b);
  });
});

/**
 * T26 第 3 组：真实 createInterpreter + createEulerSolver + compile 串链接线。
 *
 * 全部求值器均来自 `createInterpreter(plan).eval`（不构造 mock 导数/求值器），
 * 状态、节拍、探针、速率组全部来自 compile 产出的 ExecutablePlan。
 */
import { describe, expect, it } from 'vitest';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter, INTERP_EXECUTION_ORDER } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { baseSemantic, mixedSemantic, ringSemantic } from './models';

function compiled(semantic: Parameters<typeof compile>[0]) {
  const result = compile(semantic, { cache: false });
  expect(result.ok).toBe(true);
  return { result, plan: result.computePlan!, executable: result.executable! };
}

function solverOf(semantic: Parameters<typeof compile>[0]) {
  const { result, plan, executable } = compiled(semantic);
  const discreteInterp = createInterpreter(plan);
  const continuousInterp = createInterpreter(executable.continuousPlan);
  const solver = createEulerSolver(executable, {
    continuousEval: continuousInterp.eval,
    discreteEval: discreteInterp.eval,
  });
  return { result, plan, executable, solver, discreteInterp };
}

describe('T26-G3 真实解释器 + Euler 求解器', () => {
  it('G3.1 环形 1/z 每拍只移一位、N=3 拍回起点、无同拍穿透、固定阶段顺序', () => {
    const { plan, executable, solver, discreteInterp } = solverOf(ringSemantic());
    const snap = { continuous: [] as number[], discrete: [1, 2, 3], zoh: [] as number[] };
    const step = discreteInterp.step(snap, 0, {});
    expect(step.phases).toEqual([...INTERP_EXECUTION_ORDER]);
    expect(step.sinkWrites.map((w) => w.value)).toEqual([3, 1, 2]);

    expect(Array.from(solver.snapshot.discrete)).toEqual([1, 2, 3]);
    const states: number[][] = [];
    for (let i = 0; i < 4; i += 1) {
      solver.step();
      states.push(Array.from(solver.snapshot.discrete));
    }
    expect(states).toEqual([
      [3, 1, 2], // 1 拍：整体只移一位；同拍穿透会出现 [3,3,1] 之类
      [2, 3, 1],
      [1, 2, 3], // N=3 拍回起点
      [3, 1, 2],
    ]);
    expect(plan.sinks.every((s) => s.kind === 'unitdelay')).toBe(true);
    expect(executable.tick.k_min).toBe(1);
  });

  it('G3.2 混合闭环连续侧 dx 来自 1/s 的 Compute 输入链（mul(u,-0.5), x0=1）', () => {
    const { solver } = solverOf(mixedSemantic());
    const first = solver.step();
    expect(first.dx).toHaveLength(1);
    // i1.y 初值 1 → cc.y = -0.5*1 = -0.5（dx），Euler 后 x_c = 1 + 0.01*(-0.5)
    expect(first.dx[0]).toBeCloseTo(-0.5, 12);
    expect(solver.snapshot.continuous[0]).toBeCloseTo(0.995, 12);
  });

  it('G3.3 ZOH 当拍锁存、区间内恒定（ts=0.02 时每 2 步到期一次）', () => {
    const { solver } = solverOf(mixedSemantic({ zohPeriod: 0.02, delayPeriod: 0.02 }));
    const latchAt: number[] = [];
    const held: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const step = solver.step();
      for (const event of step.trace) {
        if (event.kind === 'zoh-latch') latchAt.push(event.n);
      }
      held.push(solver.snapshot.zoh[0]);
    }
    expect(latchAt).toEqual([0, 2, 4]);
    // 锁存节拍之间 ZOH 保持值不变；一次锁存当拍即可被离散侧读到
    expect(held[1]).toBe(held[0]);
    expect(held[3]).toBe(held[2]);
    expect(held[5]).toBe(held[4]);
  });

  it('G3.4 ZOH 锁存值来自连续侧输入链（i1.y 初值 1，而非离散状态槽）', () => {
    const { solver } = solverOf(mixedSemantic());
    const first = solver.step();
    const latch = first.trace.find((e) => e.kind === 'zoh-latch');
    expect(latch).toBeDefined();
    expect(latch!.value).toBeCloseTo(1, 12);
    expect(solver.snapshot.zoh[0]).toBeCloseTo(1, 12);
  });

  it('G3.5 多周期组按到期顺序（k 从小到大）执行', () => {
    const { solver } = solverOf(mixedSemantic());
    expect(solver.rateGroups.map((g) => g.k)).toEqual([1, 2]);
    const s0 = solver.step();
    expect(s0.dueGroups.map((g) => g.k)).toEqual([1, 2]);
    expect(s0.trace.filter((e) => e.kind === 'group-eval').map((e) => e.k)).toEqual([1, 2]);
    const s1 = solver.step();
    expect(s1.dueGroups.map((g) => g.k)).toEqual([1]);
    expect(s1.trace.filter((e) => e.kind === 'group-eval').map((e) => e.k)).toEqual([1]);
  });

  it('G3.6 探针绑定 slot 后 readProbe 反映被探测信号（a2 = d3.y 旧状态）', () => {
    const { solver } = solverOf(ringSemantic());
    for (let i = 0; i < 4; i += 1) solver.step();
    expect(solver.readProbe('p')).toEqual([3, 2, 1, 3]);
  });

  it('G3.7 Compute 函数体算子（add/mul）进入 ComputePlan.nodes', () => {
    const { plan } = compiled(baseSemantic());
    expect(plan.nodes.map((n) => n.op)).toContain('add');
    expect(plan.nodes.map((n) => n.op)).toContain('mul');
  });

  it('G3.8 Compute + 1/z 闭环输出随节拍演化（d1.x0=0.5, y=2*(u+2)）', () => {
    const { solver } = solverOf(baseSemantic());
    const outs = solver.run(3).map((s) => s.outputs.y);
    expect(outs).toEqual([5, 14, 32]);
  });
});

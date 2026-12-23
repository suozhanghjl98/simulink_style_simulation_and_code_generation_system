/**
 * 求解器配置与自适应/刚性求解器回归：
 * 所有 SolverConfig.type 可运行；odeN 非自适应阶数生效；
 * 容差与最小/最大步长有效；非法配置被拒绝。
 */
import { describe, expect, it } from 'vitest';
import type { Semantic, SolverConfig } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createEulerSolver } from './euler';
import { createInterpreter } from './interp';
import { createSolverRuntimeCore } from './stdio';

const ODE_BODY = 'def f(u):\n    return neg(u)';

function decaySemantic(solver: SolverConfig): Semantic {
  return {
    blocks: [
      { id: 'i1', type: 'Integrator', params: { x0: 1 } },
      { id: 'c1', type: 'Compute', params: { body: ODE_BODY } },
    ],
    lines: [
      { id: 'L0', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
      { id: 'L1', from: { block: 'i1', port: 'x' }, to: { block: 'c1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {} },
    config: {
      solver,
      probes: [{ id: 'x', signal: 'L1', name: 'x' }],
    },
  };
}

async function runTo(solver: SolverConfig, steps: number): Promise<{ value: number; frameCount: number }> {
  const result = compile(decaySemantic({ ...solver, stop: undefined }), { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const core = createSolverRuntimeCore({ pixelWidth: 64, maxPoints: 10000 });
  const handle = await core.create(result.executable!, solver);
  core.init(handle);
  let value = 0;
  for (let i = 0; i < steps; i += 1) {
    const frame = core.advance(handle, { n_steps: 1 });
    const signal = frame.signals.find((s) => s.id === 'x');
    const column = (signal?.v ?? signal?.min ?? []) as number[];
    if (column.length > 0) value = column[column.length - 1];
  }
  core.close(handle);
  return { value, frameCount: steps };
}

const ALL_SOLVERS = ['fixed-step-euler', 'odeN', 'ode45', 'ode23', 'ode113', 'ode15s', 'ode23s', 'ode23t', 'ode23tb'];

describe('求解器类型与精度', () => {
  it('全部求解器类型均可编译运行且结果有限', async () => {
    for (const type of ALL_SOLVERS) {
      const solver: SolverConfig = {
        type,
        h: 0.05,
        absTol: 1e-6,
        relTol: 1e-5,
        minStep: 1e-7,
        maxStep: 0.05,
        order: 4,
      };
      const { value } = await runTo(solver, 20); // t=1, 解析解 e^-1
      expect(Number.isFinite(value), type).toBe(true);
      expect(value, type).toBeGreaterThan(0.2);
      expect(value, type).toBeLessThan(0.5);
    }
  }, 60000);

  it('odeN 非自适应阶数：高阶 RK 明显优于欧拉', async () => {
    const base: SolverConfig = { type: 'odeN', h: 0.1, absTol: 1e-6, relTol: 1e-6 };
    const exact = Math.exp(-1);
    const euler = await runTo({ ...base, order: 1 }, 10);
    const rk4 = await runTo({ ...base, order: 4 }, 10);
    expect(Math.abs(euler.value - exact)).toBeGreaterThan(1e-3);
    expect(Math.abs(rk4.value - exact)).toBeLessThan(1e-5);
  });

  it('ode45/ode23/ode113/ode15s/ode23t 的容差收紧后误差下降', async () => {
    const exact = Math.exp(-1);
    for (const type of ['ode45', 'ode23', 'ode113', 'ode15s', 'ode23s', 'ode23t', 'ode23tb']) {
      const loose = await runTo({ type, h: 0.1, absTol: 1e-2, relTol: 1e-2, minStep: 1e-8, maxStep: 0.1 }, 10);
      const tight = await runTo({ type, h: 0.1, absTol: 1e-8, relTol: 1e-8, minStep: 1e-8, maxStep: 0.1 }, 10);
      expect(Math.abs(tight.value - exact), type).toBeLessThan(5e-5);
      expect(Math.abs(tight.value - exact), type).toBeLessThanOrEqual(Math.abs(loose.value - exact) + 1e-9);
    }
  }, 60000);

  it('maxStep 限制步内最大步长：maxStep 很小的结果仍满足容差', async () => {
    const exact = Math.exp(-1);
    const { value } = await runTo(
      { type: 'ode45', h: 0.2, absTol: 1e-6, relTol: 1e-6, minStep: 1e-6, maxStep: 0.01 },
      5,
    );
    expect(Math.abs(value - exact)).toBeLessThan(1e-4);
  });

  it('非法求解器配置被 create 拒绝', async () => {
    const result = compile(decaySemantic({ type: 'ode45', h: 0.1 }), { cache: false });
    const core = createSolverRuntimeCore();
    await expect(core.create(result.executable!, { type: 'nope', h: 0.1 })).rejects.toThrow();
    await expect(
      core.create(result.executable!, { type: 'ode45', h: 0.1, minStep: 0.05, maxStep: 0.01 }),
    ).rejects.toThrow();
    await expect(core.create(result.executable!, { type: 'odeN', h: 0.1, order: 9 })).rejects.toThrow();
    await expect(
      core.create(result.executable!, {
        type: 'ode45',
        h: 0.1,
        adaptiveRollback: 'yes' as unknown as boolean,
      }),
    ).rejects.toThrow();
  });

  it('自适应回退可选：启用时拒绝失败试探步，关闭后按 maxStep 定步长推进且不再回退', () => {
    const result = compile(
      decaySemantic({
        type: 'ode45',
        stop: 2,
        absTol: 1e-14,
        relTol: 1e-14,
        minStep: 1e-9,
        maxStep: 1,
        adaptiveRollback: true,
      }),
      { cache: false },
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.solverConfig.adaptiveRollback).toBe(true);
    const run = (
      adaptiveRollback: boolean,
    ): { rejected: number; accepted: number; time: number; x: number } => {
      const executable = {
        ...result.executable!,
        solverConfig: { ...result.executable!.solverConfig, adaptiveRollback },
      };
      const solver = createEulerSolver(executable, {
        continuousEval: createInterpreter(executable.continuousPlan).eval,
        discreteEval: createInterpreter(executable.discretePlan).eval,
      });
      let guard = 0;
      while (solver.state.time < 2 - 1e-12 && guard < 200000) {
        solver.step();
        guard += 1;
      }
      return {
        rejected: solver.solverStats.rejectedSteps,
        accepted: solver.solverStats.acceptedSteps,
        time: solver.state.time,
        x: solver.state.continuous[0]!,
      };
    };
    const enabled = run(true);
    const disabled = run(false);
    expect(enabled.rejected).toBeGreaterThan(0);
    expect(disabled.rejected).toBe(0);
    expect(disabled.accepted).toBe(2);
    expect(disabled.accepted).toBeLessThan(enabled.accepted);
    expect(disabled.time).toBeCloseTo(2, 9);
    expect(Number.isFinite(disabled.x)).toBe(true);
  });
});

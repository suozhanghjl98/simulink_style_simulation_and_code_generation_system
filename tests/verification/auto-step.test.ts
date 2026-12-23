/** 离散步长自动推导：缺省 h 时按离散模块最小采样周期确定，界面不再手工设置 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { deriveDiscreteStep, gcdSampleTimes } from '../../packages/compiler/src/rates';

function discreteSemantic(ts: number, solver: Semantic['config']['solver']): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts, x0: 0 } },
      { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver },
    outputs: [{ name: 'y' }],
  };
}

describe('离散步长自动推导', () => {
  it('缺省 h：按离散模块的最小采样周期自动确定', () => {
    const result = compile(discreteSemantic(0.05, { type: 'fixed-step-euler' }), { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.tick).toMatchObject({ h: 0.05, T_min: 0.05, k_min: 1 });
    expect(result.executable!.solverConfig.h).toBe(0.05);
  });

  it('多离散采样周期取最大公约步长（0.02/0.03 → 0.01）', () => {
    expect(gcdSampleTimes(0.02, 0.03)).toBeCloseTo(0.01, 12);
    expect(gcdSampleTimes(0.01, 0.04)).toBeCloseTo(0.01, 12);
    const nodes = [
      { id: 'a', type: 'ZOH' as const, params: { ts: 0.02 }, inputs: [], outputs: ['y'] },
      { id: 'b', type: 'UnitDelay' as const, params: { ts: 0.03 }, inputs: [], outputs: ['y'] },
      { id: 'c', type: 'UnitDelay' as const, params: { ts: 'default' }, inputs: [], outputs: ['y'] },
    ];
    expect(deriveDiscreteStep(nodes)).toBeCloseTo(0.01, 12);
  });

  it('纯连续模型不产生离散步长（tick.h 与 solverConfig.h 均缺省）', () => {
    const continuous: Semantic = {
      blocks: [
        { id: 'i1', type: 'Integrator', params: { x0: 1 } },
        { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return neg(u)' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
        { id: 'L1', from: { block: 'i1', port: 'x' }, to: { block: 'c1', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'ode45' } },
    };
    const result = compile(continuous, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.tick.h).toBeUndefined();
    expect(result.executable!.tick.rateGroups).toEqual([]);
    expect(result.executable!.solverConfig.h).toBeUndefined();
  });

  it('纯连续 ode45 无 h 可运行，自适应步长按容差推进并记录真实时间', async () => {
    const continuous: Semantic = {
      blocks: [
        { id: 'i1', type: 'Integrator', params: { x0: 1 } },
        { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return neg(u)' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
        { id: 'L1', from: { block: 'i1', port: 'x' }, to: { block: 'c1', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'ode45', absTol: 1e-7, relTol: 1e-7, stop: 1 } },
      outputs: [],
    };
    const result = compile(continuous, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const { createSolverRuntimeCore } = await import('../../runtime/solver/stdio');
    const core = createSolverRuntimeCore({ pixelWidth: 32, maxPoints: 4096 });
    const handle = await core.create(result.executable!, { type: 'ode45', absTol: 1e-7, relTol: 1e-7, stop: 1 });
    core.init(handle);
    let finished = false;
    let tEnd = 0;
    for (let i = 0; i < 1000; i += 1) {
      const frame = core.advance(handle, { n_steps: 1 });
      tEnd = frame.t1;
      if (frame.state === 'finished') { finished = true; break; }
    }
    expect(finished).toBe(true);
    expect(tEnd).toBeCloseTo(1, 9);
    expect(core.info(handle).h).toBeUndefined();
    core.close(handle);
  });

  it('纯连续无 h：运行时 stop 覆盖编译期 stop（不被旧停止时间钳制）', async () => {
    const continuous: Semantic = {
      blocks: [
        { id: 'i1', type: 'Integrator', params: { x0: 1 } },
        { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return neg(u)' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
        { id: 'L1', from: { block: 'i1', port: 'x' }, to: { block: 'c1', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'ode45', stop: 2, absTol: 1e-6, relTol: 1e-6 } },
      outputs: [],
    };
    const result = compile(continuous, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.solverConfig.stop).toBe(2);
    const { createSolverRuntimeCore } = await import('../../runtime/solver/stdio');
    const core = createSolverRuntimeCore({ pixelWidth: 32, maxPoints: 4096 });
    const handle = await core.create(result.executable!, {
      type: 'ode45', stop: 0.3, absTol: 1e-6, relTol: 1e-6,
    });
    core.init(handle);
    let finished = false;
    let tEnd = 0;
    for (let i = 0; i < 1000; i += 1) {
      const frame = core.advance(handle, { n_steps: 1 });
      tEnd = frame.t1;
      if (frame.state === 'finished') { finished = true; break; }
    }
    expect(finished).toBe(true);
    expect(tEnd).toBeCloseTo(0.3, 6);
    core.close(handle);
  });

  it('显式 h 作为兼容覆盖仍可生效', () => {
    const result = compile(discreteSemantic(0.05, { type: 'fixed-step-euler', h: 0.01 }), { cache: false });
    expect(result.ok).toBe(true);
    expect(result.executable!.tick).toMatchObject({ h: 0.01, T_min: 0.05, k_min: 5 });
  });
});

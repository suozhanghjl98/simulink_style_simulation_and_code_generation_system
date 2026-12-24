import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createSolverState, snapshotOf } from '../../runtime/solver/state';
import { createEulerSolver } from '../../runtime/solver/euler';

function baseConfig() {
  return { solver: { type: 'fixed-step-euler' as const, h: 0.01 } };
}

/** read v -> add 1 -> write v；输出 y = read v（第一拍 0，随后 1,2,3...） */
function loopStoreSemantic(): Semantic {
  return {
    blocks: [
      { id: 'r', type: 'SignalRead', params: { name: 'v' } },
      {
        id: 'inc',
        type: 'Compute',
        params: { body: 'def f(v):\n    return add(v, 1)' },
      },
      { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64', x0: 0 } },
      { id: 'obs', type: 'Observer', params: { name: 'read_v' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'inc', port: 'v' } },
      { id: 'l2', from: { block: 'inc', port: 'y' }, to: { block: 'w', port: 'u' } },
      { id: 'l3', from: { block: 'r', port: 'y' }, to: { block: 'obs', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: baseConfig(),
  };
}

describe('Signal Write / Read：编译与语义', () => {
  it('先读后写：每拍读取旧值，拍末提交写回', () => {
    const r = compile(loopStoreSemantic(), { cache: false });
    expect(r.ok).toBe(true);
    const exec = r.executable!;
    expect(exec.signalStores).toHaveLength(1);
    expect(exec.signalStores![0]).toMatchObject({ name: 'v', constantInit: false, dtype: 'float64', init: 0 });
    const plan = r.computePlan!;
    expect(plan.sinks.length).toBe(1);
    const probe = exec.probes.find((p) => p.name === 'read_v');
    expect(probe?.slot).toBeDefined();
    const slot = probe!.slot!;
    const interp = createInterpreter(plan);
    const snap = snapshotOf(createSolverState(exec));
    const t0 = interp.step(snap, 0, {});
    expect(t0.slots[slot]).toBe(0);
    const t1 = interp.step(t0.state, 0.01, {});
    expect(t1.slots[slot]).toBe(1);
    const t2 = interp.step(t1.state, 0.02, {});
    expect(t2.slots[slot]).toBe(2);
  });

  it('常值输入：常值充当初值，仅 init 写一次，之后保持恒定', () => {
    const s: Semantic = {
      blocks: [
        { id: 'k', type: 'Constant', params: { value: 7, dtype: 'int32' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'c', dtype: 'int32' } },
        { id: 'r', type: 'SignalRead', params: { name: 'c' } },
        { id: 'obs', type: 'Observer', params: { name: 'c_out' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'obs', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    const store = r.executable!.signalStores![0]!;
    expect(store.constantInit).toBe(true);
    expect(store.init).toBe(7);
    expect(store.dtype).toBe('int32');
    const plan = r.computePlan!;
    expect(plan.sinks.some((x) => x.blockId === store.blockId)).toBe(false);
    const probe = r.executable!.probes.find((p) => p.name === 'c_out')!;
    const interp = createInterpreter(plan);
    let st = snapshotOf(createSolverState(r.executable!));
    for (let i = 0; i < 3; i += 1) {
      const step = interp.step(st, i * 0.01, {});
      expect(step.slots[probe.slot!]).toBe(7);
      st = step.state;
    }
  });

  it('缺少 Signal Write：Signal Read 输出 0 且给出 W_SIGNAL_READ_NO_WRITE 警告', () => {
    const s: Semantic = {
      blocks: [
        { id: 'r', type: 'SignalRead', params: { name: 'ghost' } },
        { id: 'obs', type: 'Observer', params: { name: 'g_out' } },
      ],
      lines: [{ id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'obs', port: 'u' } }],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    expect(r.diagnostics.some((d) => d.code === 'W_SIGNAL_READ_NO_WRITE')).toBe(true);
    const plan = r.computePlan!;
    const probe = r.executable!.probes.find((p) => p.name === 'g_out')!;
    const interp = createInterpreter(plan);
    const step = interp.step(snapshotOf(createSolverState(r.executable!)), 0, {});
    expect(step.slots[probe.slot!]).toBe(0);
  });

  it('同名多个 Signal Write 报 E_SIGNAL_WRITERS', () => {
    const s = loopStoreSemantic();
    s.blocks.push({ id: 'w2', type: 'SignalWrite', params: { name: 'v', dtype: 'float64' } });
    s.lines.push({ id: 'l4', from: { block: 'inc', port: 'y' }, to: { block: 'w2', port: 'u' } });
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_SIGNAL_WRITERS')).toBe(true);
  });

  it('连续动态输入接入 Signal Write 报 E_SIGNAL_DOMAIN', () => {
    const s: Semantic = {
      blocks: [
        { id: 'i', type: 'Integrator', params: { x0: 1 } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64' } },
      ],
      lines: [{ id: 'l1', from: { block: 'i', port: 'x' }, to: { block: 'w', port: 'u' } }],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'ode45' } },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_SIGNAL_DOMAIN')).toBe(true);
  });

  it('dtype 与输入信号类型不一致报 E_TYPE_CONFLICT', () => {
    const s: Semantic = {
      blocks: [
        { id: 'hold', type: 'UnitDelay', params: { ts: 0.01, x0: 1, dtype: 'float64' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float32', x0: 0 } },
        { id: 'r', type: 'SignalRead', params: { name: 'v' } },
        { id: 'd2', type: 'UnitDelay', params: { ts: 0.01, x0: 0, dtype: 'float32' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'd2', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('跨速率：写入按变量自身节拍更新，未更新时保持上次值；同拍先读后写', () => {
    const s: Semantic = {
      blocks: [
        { id: 'fast', type: 'UnitDelay', params: { ts: 0.01, x0: 0, dtype: 'float64' } },
        { id: 'slow', type: 'UnitDelay', params: { ts: 0.02, x0: 0, dtype: 'float64' } },
        { id: 'incSlow', type: 'Compute', params: { body: 'def f(s):\n    return add(s, 1)' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64', x0: 0 } },
        { id: 'r', type: 'SignalRead', params: { name: 'v' } },
        { id: 'obs', type: 'Observer', params: { name: 'v_obs' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'slow', port: 'y' }, to: { block: 'incSlow', port: 's' } },
        { id: 'l2', from: { block: 'incSlow', port: 'y' }, to: { block: 'slow', port: 'u' } },
        { id: 'l3', from: { block: 'slow', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l4', from: { block: 'r', port: 'y' }, to: { block: 'fast', port: 'u' } },
        { id: 'l5', from: { block: 'r', port: 'y' }, to: { block: 'obs', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    const store = r.executable!.signalStores![0]!;
    expect(store.constantInit).toBe(false);
    // 变量存储（隐藏 1/z）继承写端输入的 2*T_min 周期
    const stateEntry = r.executable!.stateLayout.discrete.find((e) => e.id === store.stateId);
    expect(stateEntry).toBeDefined();
    const rateGroup = r.computePlan!.rateGroups.find((g) => g.k === 2);
    expect(rateGroup).toBeDefined();
    expect(rateGroup!.tasks).toContain(store.blockId);
    const solver = createEulerSolver(r.executable!, {
      continuousEval: createInterpreter(r.executable!.continuousPlan).eval,
      discreteEval: createInterpreter(r.executable!.discretePlan).eval,
    });
    const probes: number[] = [];
    for (let n = 0; n < 6; n += 1) {
      const step = solver.step();
      probes.push(step.probes.obs as number);
    }
    // n=0 写 0；n=2 拍末写入 1；n=4 拍末写入 2；未更新拍保持旧值
    expect(probes).toEqual([0, 0, 0, 1, 1, 2]);
  });

  it('子模块展开后跨层次共享同一变量（子模块内写、根作用域读）', () => {
    const s: Semantic = {
      blocks: [
        { id: 'sub', type: 'Subsystem', params: { definition: 'def_writer' } },
        { id: 'hold', type: 'UnitDelay', params: { ts: 0.01, x0: 9, dtype: 'float64' } },
        { id: 'r', type: 'SignalRead', params: { name: 'shared' } },
        { id: 'cap', type: 'UnitDelay', params: { ts: 0.01, x0: 0, dtype: 'float64' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'sub', port: 'a' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'cap', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
      subsystems: {
        def_writer: {
          blocks: [
            { id: 'in_a', type: 'Inport', params: { name: 'a', dtype: 'float64' } },
            { id: 'w', type: 'SignalWrite', params: { name: 'shared', dtype: 'float64', x0: 0 } },
          ],
          lines: [{ id: 's1', from: { block: 'in_a', port: 'y' }, to: { block: 'w', port: 'u' } }],
        },
      },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    const store = r.executable!.signalStores![0]!;
    expect(store.name).toBe('shared');
    expect(store.dtype).toBe('float64');
    expect(store.constantInit).toBe(false);
    expect(store.readBlockIds).toEqual(['r']);
  });

  it('Signal Write 输入未连接报 E_SIGNAL_UNCONNECTED', () => {
    const s: Semantic = {
      blocks: [{ id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: baseConfig(),
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_SIGNAL_UNCONNECTED')).toBe(true);
  });

  it('Signal Read 输出进入连续侧（Integrator）报 E_SIGNAL_DOMAIN', () => {
    const s: Semantic = {
      blocks: [
        { id: 'k', type: 'Constant', params: { value: 1, dtype: 'float64' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64' } },
        { id: 'r', type: 'SignalRead', params: { name: 'v' } },
        { id: 'i', type: 'Integrator', params: { x0: 0 } },
      ],
      lines: [
        { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'i', port: 'dx/dt' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'ode45' } },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_SIGNAL_DOMAIN')).toBe(true);
  });

  it('采样周期引用的全局参数必须不可调', () => {
    const s: Semantic = {
      blocks: [
        { id: 'd', type: 'UnitDelay', params: { ts: 'Tc', x0: 0 } },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: baseConfig(),
      outputs: [{ name: 'y' }],
      parameters: { Tc: { value: 0.02, type: 'float64', tunable: true } },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_PARAM' && d.message.includes('不可调'))).toBe(true);
    s.parameters!.Tc!.tunable = false;
    const ok = compile(s, { cache: false });
    expect(ok.ok).toBe(true);
    expect(ok.executable!.tick.T_min).toBeCloseTo(0.02, 12);
  });
});

/**
 * T11 自检：紧凑状态布局、固定步长显式 Euler 精度与收敛阶、03 号 2.8 单步顺序、
 * ZOH 节拍锁存与区间恒定、多速率组同时到期按周期从小到大、重复运行逐位一致。
 *
 * 求值器全部以函数参数注入（冻结 ComputePlanEval 签名），单测用解析可算的 mock 导数，
 * 不导入同波次 T10 实现；真实解释执行器集成在 T24。
 */
import { describe, expect, it } from 'vitest';
import { isDue } from '@ode/contracts';
import type {
  ComputePlan,
  ExecutablePlan,
  GuardDecl,
  ProbeBinding,
  RateGroup,
  Sink,
  Source,
  StateLayout,
} from '@ode/contracts';
import {
  EulerSolver,
  createEulerSolver,
  periodSteps,
  sortRateGroups,
  type EulerSolverOptions,
} from './euler';
import {
  buildStateIndex,
  cloneSolverState,
  createSolverState,
  serializeState,
  setStateValueById,
  attachGuardMeta,
  snapshotOf,
  stateEquals,
  stateValueById,
} from './state';

/* ------------------------------- 夹具构造 ------------------------------- */

function computePlan(partition: 'continuous' | 'discrete', patch: Partial<ComputePlan> = {}): ComputePlan {
  return {
    partition,
    period: partition === 'continuous' ? 'continuous' : 'T_min',
    rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
    flow: { unrolled: true, warnings: [] },
    sources: [],
    nodes: [],
    slots: 4,
    outputs: [],
    sinks: [],
    constants: {},
    ...patch,
  };
}

function makePlan(patch: Partial<ExecutablePlan> = {}): ExecutablePlan {
  const h = 0.01;
  return {
    stateLayout: {
      continuous: [{ id: 'x0', index: 0, kind: 'integrator', slot: 0 }],
      discrete: [],
      zoh: [],
    },
    initialValues: { x0: 1 },
    tick: { h, T_min: h, k_min: 1, rateGroups: [{ period: 'T_min', k: 1, m: 1 }], n: 0 },
    discretePlan: computePlan('discrete'),
    continuousPlan: computePlan('continuous', { outputs: [{ name: 'dx.x0', slot: 0 }] }),
    inputSources: {},
    probes: [],
    solverConfig: { type: 'fixed-step-euler', h },
    ...patch,
  };
}

/** 解析可算的 mock 导数：dx/dt = -λx，x(t) = x0·e^{-λt} */
function decayEval(lambda: number): (snap: { continuous: readonly number[] }) => Float64Array {
  return (snap) => new Float64Array([-lambda * snap.continuous[0], 0, 0, 0]);
}

function kinds(trace: { kind: string }[]): string[] {
  return trace.map((e) => e.kind);
}

/* ------------------------------ 1. 状态布局 ------------------------------ */

describe('state.ts 紧凑状态布局', () => {
  it('按声明 index 紧凑化、三段独立、初值取自 initialValues', () => {
    const layout: StateLayout = {
      continuous: [
        { id: 'x1', index: 5, kind: 'integrator', slot: 3 },
        { id: 'x0', index: 2, kind: 'integrator', slot: 1 },
      ],
      discrete: [{ id: 'd0', index: 0, kind: 'unitdelay', slot: 2 }],
      zoh: [{ id: 'z0', index: 0, kind: 'zoh', slot: 0 }],
    };
    const index = buildStateIndex(layout);
    expect(index.continuous.map((e) => [e.id, e.index])).toEqual([['x0', 0], ['x1', 1]]);
    expect(index.byId.get('x1')?.declaredIndex).toBe(5);
    expect(index.bySlot.get(3)?.id).toBe('x1');

    const plan = makePlan({ stateLayout: layout, initialValues: { x1: 3.5, z0: -7 } });
    const state = createSolverState(plan, index);
    expect(Array.from(state.continuous)).toEqual([0, 3.5]); // x0 缺失 → 0
    expect(Array.from(state.discrete)).toEqual([0]);
    expect(Array.from(state.zoh)).toEqual([-7]);
    expect(state.n).toBe(0);
    expect(state.time).toBe(0);
    expect(stateValueById(state, index, 'x1')).toBe(3.5);
    expect(setStateValueById(state, index, 'd0', 9)).toBe(true);
    expect(state.discrete[0]).toBe(9);
    expect(setStateValueById(state, index, 'nope', 1)).toBe(false);
  });

  it('重复状态 id 视为契约错误；tick.n 决定起始步序号', () => {
    expect(() => buildStateIndex({
      continuous: [{ id: 'dup', index: 0 }],
      discrete: [{ id: 'dup', index: 0 }],
      zoh: [],
    })).toThrow(/重复状态 id/);
    const plan = makePlan();
    plan.tick.n = 7;
    const state = createSolverState(plan);
    expect(state.n).toBe(7);
    expect(state.time).toBe(7 * (plan.tick.h ?? 0));
  });

  it('快照是防御性副本、克隆独立、逐位比对可区分 -0', () => {
    const plan = makePlan();
    const state = createSolverState(plan);
    const snap = snapshotOf(state, 0.25);
    expect(snap.time).toBe(0.25);
    (snap.continuous as number[])[0] = 999; // 故意写副本，验证不污染状态
    expect(state.continuous[0]).toBe(1);
    const copy = cloneSolverState(state);
    copy.continuous[0] = -0;
    expect(stateEquals(state, copy)).toBe(false);
    copy.continuous[0] = 1;
    expect(stateEquals(state, copy)).toBe(true);
    expect(serializeState(state)).toEqual({
      continuous: [1], discrete: [], zoh: [], time: 0, n: 0,
    });
  });
});

/* --------------------------- 2. Euler 精度与收敛 -------------------------- */

describe('Euler 精度：与解析解一致且 h 减半误差按预期下降', () => {
  const lambda = 2;
  const x0 = 1;
  const tEnd = 1;

  const solve = (h: number): { final: number; dx: number[]; probes: number[] } => {
    const plan = makePlan();
    plan.tick = { h, T_min: h, k_min: 1, rateGroups: [{ period: 'T_min', k: 1, m: 1 }], n: 0 };
    plan.solverConfig = { type: 'fixed-step-euler', h };
    plan.probes = [{ id: 'p.x', signal: 'x0', name: 'x' }];
    const solver = new EulerSolver(plan, { continuousEval: decayEval(lambda) });
    const results = solver.run(Math.round(tEnd / h));
    return {
      final: stateValueById(solver.state, solver.index, 'x0') as number,
      dx: results.map((r) => r.dx[0]),
      probes: solver.readProbe('p.x'),
    };
  };

  it('Euler 轨迹与闭式 (1-λh)^n 逐位一致，探针在积分之后记录', () => {
    const h = 0.01;
    const { dx, probes } = solve(h);
    let expected = x0;
    for (let n = 0; n < dx.length; n += 1) {
      expect(dx[n]).toBe(-lambda * expected);
      expected = expected + h * (-lambda * expected);
      expect(probes[n]).toBe(expected); // 探针 = 积分后的 x_c
    }
  });

  it('与解析解 e^{-λt} 在 O(h) 容差内一致，h 减半误差约减半', () => {
    const analytic = x0 * Math.exp(-lambda * tEnd);
    const coarse = solve(0.01);
    const fine = solve(0.005);
    const eCoarse = Math.abs(coarse.final - analytic);
    const eFine = Math.abs(fine.final - analytic);
    expect(eCoarse).toBeLessThan(0.01); // 容差 ~ h
    expect(eFine).toBeLessThan(eCoarse);
    expect(eCoarse / eFine).toBeGreaterThan(1.7);
    expect(eCoarse / eFine).toBeLessThan(2.4); // 一阶方法，误差 ~O(h)
  });

  it('线性 ODE dx/dt = a 的 Euler 结果与解析解逐点一致', () => {
    const a = 3;
    const h = 0.01;
    const plan = makePlan({ initialValues: { x0: 0.5 } });
    const solver = createEulerSolver(plan, {
      continuousEval: () => new Float64Array([a, 0, 0, 0]),
    });
    solver.run(100);
    expect(stateValueById(solver.state, solver.index, 'x0') as number).toBeCloseTo(0.5 + a, 12);
  });

  it('derivativeSlots 显式绑定优先于输出名推断；plan.eval 回退路径可用', () => {
    const plan = makePlan({
      continuousPlan: computePlan('continuous', {
        outputs: [{ name: 'dx.x0', slot: 0 }, { name: 'other', slot: 1 }],
        eval: () => new Float64Array([100, -4, 0, 0]),
      }),
    });
    const solver = new EulerSolver(plan, { derivativeSlots: { x0: 1 } });
    const r = solver.step();
    expect(r.dx[0]).toBe(-4);
    expect(solver.state.continuous[0]).toBe(1 + 0.01 * -4);
  });
});

/* --------------------- 3. 单步顺序 / ZOH 节拍锁存 ---------------------- */

interface HybridHarness {
  plan: ExecutablePlan;
  calls: string[];
  continuousZohSeen: number[];
  discreteZohSeen: number[];
  options: EulerSolverOptions;
}

function hybridHarness(groups: RateGroup[] = [
  { period: 'T_min', k: 1, m: 1 },
  { period: '2*T_min', k: 2, m: 2 },
]): HybridHarness {
  const h = 0.01;
  const sources: Source[] = [
    { slot: 0, kind: 'zoh-latch', id: 'z0', period: '2*T_min' },
    { slot: 1, kind: 'unitdelay-state', id: 'd0', period: '2*T_min' },
  ];
  const sinks: Sink[] = [
    { name: 'd0.next', slot: 2, kind: 'unitdelay', blockId: 'd0', period: '2*T_min' },
  ];
  const plan = makePlan({
    stateLayout: {
      continuous: [{ id: 'x0', index: 0, kind: 'integrator', slot: 3 }],
      discrete: [{ id: 'd0', index: 0, kind: 'unitdelay', slot: 1 }],
      zoh: [{ id: 'z0', index: 0, kind: 'zoh', slot: 0 }],
    },
    initialValues: { x0: 1, d0: -5, z0: -99 },
    tick: { h, T_min: h, k_min: 1, rateGroups: groups, n: 0 },
    continuousPlan: computePlan('continuous', {
      sources: [{ slot: 3, kind: 'integrator-state', id: 'x0' }],
      outputs: [
        { name: 'dx.x0', slot: 0 },
        { name: 'u.z0', slot: 2 }, // ZOH 输入链采样值 = 时间斜坡 t
      ],
      slots: 4,
    }),
    discretePlan: computePlan('discrete', {
      sources,
      sinks,
      outputs: [{ name: 'y', slot: 2 }],
      rateGroups: groups,
    }),
    probes: [{ id: 'p.z', signal: 'z0' }, { id: 'p.x', signal: 'x0' }],
  });

  const calls: string[] = [];
  const continuousZohSeen: number[] = [];
  const discreteZohSeen: number[] = [];
  const options: EulerSolverOptions = {
    continuousEval: (snap, time) => {
      calls.push(`continuous@${time.toFixed(2)}`);
      continuousZohSeen.push(snap.zoh[0]);
      return new Float64Array([0, 0, time, snap.continuous[0]]);
    },
    discreteEval: (snap, time) => {
      calls.push(`discrete@${time.toFixed(2)}:z=${snap.zoh[0]}:d=${snap.discrete[0]}`);
      discreteZohSeen.push(snap.zoh[0]);
      // T10 约定：sources 固定槽位先装入状态；nodes 求值结果落在 slot 2
      return new Float64Array([snap.zoh[0], snap.discrete[0], snap.zoh[0] + 1, 0]);
    },
  };
  return { plan, calls, continuousZohSeen, discreteZohSeen, options };
}

describe('03 号 2.8 单步顺序与 ZOH 节拍锁存', () => {
  it('单步顺序：连续求值 → 到期组(锁存/nodes/sinks/outputs) → 积分 → 探针', () => {
    const { plan, options } = hybridHarness();
    const solver = new EulerSolver(plan, options);
    const r = solver.step();
    expect(kinds(r.trace)).toEqual([
      'continuous-eval',
      'group-eval', 'outputs',                        // k=1（无 ZOH、无 sinks）
      'zoh-latch', 'group-eval', 'sinks', 'outputs',  // k=2（ZOH 所属组，节拍开头锁存）
      'integrate', 'probe',
    ]);
    expect(r.trace.filter((e) => e.kind === 'group-eval').map((e) => e.k)).toEqual([1, 2]);
    // 组内固定顺序：锁存早于 nodes，sinks 写回早于 outputs
    const latchAt = r.trace.findIndex((e) => e.kind === 'zoh-latch');
    const evalAt = r.trace.findIndex((e) => e.kind === 'group-eval' && e.k === 2);
    const sinkAt = r.trace.findIndex((e) => e.kind === 'sinks' && e.k === 2);
    const outAt = r.trace.findIndex((e) => e.kind === 'outputs' && e.k === 2);
    expect(latchAt).toBeLessThan(evalAt);
    expect(evalAt).toBeLessThan(sinkAt);
    expect(sinkAt).toBeLessThan(outAt);
    expect(r.trace[r.trace.length - 2].kind).toBe('integrate');
    expect(r.trace[r.trace.length - 1].kind).toBe('probe');
    // 连续求值在锁存之前：看到的是上一拍的保持值 -99
    expect(r.trace.filter((e) => e.kind === 'zoh-latch').map((e) => e.value)).toEqual([0]);
  });

  it('ZOH 节拍开头锁存 u(kT_i) 为 z[k]：当拍可见且区间内恒定', () => {
    const { plan, options, discreteZohSeen, continuousZohSeen } = hybridHarness();
    const solver = new EulerSolver(plan, options);
    const h = 0.01;
    const steps = solver.run(6);
    // n=0 锁存 u(0)=0（覆盖初值 -99），n=2 锁存 u(2h)，n=4 锁存 u(4h)
    const latch = steps.flatMap((r) => r.trace.filter((e) => e.kind === 'zoh-latch'));
    expect(latch.map((e) => [e.n, e.value])).toEqual([[0, 0], [2, 2 * h], [4, 4 * h]]);
    // z[k] 在 [k·ts,(k+1)·ts) 内恒定
    expect(solver.readProbe('p.z')).toEqual([
      0, 0, 2 * h, 2 * h, 4 * h, 4 * h,
    ]);
    // 当拍可见：k=2 到期组 nodes 求值看到的正是刚锁存的值；
    // 同一 n 上更快的 k=1 组先执行，跨组读取只经由上一拍保持值 -99 / 0 / 2h。
    expect(discreteZohSeen).toEqual([-99, 0, 0, 0, 2 * h, 2 * h, 2 * h, 4 * h, 4 * h]);
    // 连续求值发生在锁存之前，看到上一拍保持值
    expect(continuousZohSeen).toEqual([-99, 0, 0, 2 * h, 2 * h, 4 * h]);
    // 每个节拍只有一个 zoh-latch 事件，非节拍步不锁存
    expect(steps[1].trace.some((e) => e.kind === 'zoh-latch')).toBe(false);
    expect(steps[3].trace.some((e) => e.kind === 'zoh-latch')).toBe(false);
  });

  it('1/z sinks 写回在整张 DAG 之后，且只在所属速率组到期时推进', () => {
    const { plan, options, calls } = hybridHarness();
    const solver = new EulerSolver(plan, options);
    solver.run(4);
    // k=1 组到期不写回 d0；k=2 组到期写回 z+1
    expect(solver.state.discrete[0]).toBeCloseTo(2 * 0.01 + 1, 12);
    const k2Sinks = solver.run(0); // 不推进
    expect(k2Sinks).toEqual([]);
    expect(calls.filter((c) => c.startsWith('discrete')).length).toBeGreaterThan(0);
    // 求值时的离散状态是旧值，写回后才变为新值（无同拍穿透）
    expect(calls.some((c) => c.includes('d=-5'))).toBe(true);
  });

  it('zohSampler 与 zohSlots 可显式注入输入链采样', () => {
    const { plan } = hybridHarness();
    const solver = new EulerSolver(plan, {
      continuousEval: () => new Float64Array([0, 0, 42, 1]),
      discreteEval: (snap) => new Float64Array([snap.zoh[0], snap.discrete[0], 0, 0]),
      zohSampler: (_entry, slots) => slots[2] / 2,
    });
    solver.step();
    expect(solver.state.zoh[0]).toBe(21);
    const solver2 = new EulerSolver(plan, {
      continuousEval: () => new Float64Array([0, 0, 42, 7]),
      discreteEval: (snap) => new Float64Array([snap.zoh[0], snap.discrete[0], 0, 0]),
      zohSlots: { z0: 3 },
    });
    solver2.step();
    expect(solver2.state.zoh[0]).toBe(7);
  });
});

/* --------------------- 4. 多速率组到期与排序 --------------------- */

describe('多速率组：n mod k_i == 0 到期、同时到期按周期从小到大', () => {
  it('isDue 与 periodSteps 口径一致', () => {
    expect(isDue(0, 4)).toBe(true);
    expect(isDue(3, 4)).toBe(false);
    expect(isDue(4, 4)).toBe(true);
    expect(isDue(3, 0)).toBe(false);
    expect(periodSteps('T_min', 3)).toBe(3);
    expect(periodSteps('4*T_min', 3)).toBe(12);
    expect(periodSteps('4T_min', 2)).toBe(8);
  });

  it('k=1/2/4 同时到期时按周期从小到大执行，锁存亦随组有序', () => {
    const groups: RateGroup[] = [
      { period: '4*T_min', k: 4, m: 4 },
      { period: 'T_min', k: 1, m: 1 },
      { period: '2*T_min', k: 2, m: 2 },
    ];
    const { plan, options } = hybridHarness(groups);
    plan.stateLayout.zoh = [
      { id: 'z0', index: 0, kind: 'zoh', slot: 0 },
      { id: 'z1', index: 1, kind: 'zoh', slot: 4 },
    ];
    plan.initialValues.z1 = -1;
    plan.discretePlan.sources.push({ slot: 4, kind: 'zoh-latch', id: 'z1', period: '4*T_min' });
    plan.continuousPlan.outputs.push({ name: 'u.z1', slot: 1 });
    const solver = new EulerSolver(plan, {
      ...options,
      continuousEval: (snap, time) => {
        options.continuousEval?.({ ...snap }, time, {});
        return new Float64Array([0, 100 + time, time, snap.continuous[0]]);
      },
      zohPeriods: { z1: '4*T_min' },
    });
    expect(solver.rateGroups.map((g) => g.k)).toEqual([1, 2, 4]);
    expect(sortRateGroups(groups).map((g) => g.k)).toEqual([1, 2, 4]);

    const results = solver.run(5);
    expect(results[3].dueGroups.map((g) => g.k)).toEqual([1]); // n=3
    const at4 = results[4];
    expect(at4.dueGroups.map((g) => g.k)).toEqual([1, 2, 4]); // n=4 全部到期
    expect(at4.trace.filter((e) => e.kind === 'group-eval').map((e) => e.k)).toEqual([1, 2, 4]);
    expect(at4.trace.filter((e) => e.kind === 'zoh-latch').map((e) => `${e.k}:${e.name}`))
      .toEqual(['2:z0', '4:z1']); // 锁存随所属组节拍，按周期从小到大
    expect(results[0].dueGroups.map((g) => g.k)).toEqual([1, 2, 4]);
  });

  it('多组同时到期时离散求值次数等于到期组数，且按周期次序发生', () => {
    const groups: RateGroup[] = [
      { period: 'T_min', k: 1 },
      { period: '2*T_min', k: 2 },
      { period: '4*T_min', k: 4 },
    ];
    const { plan, options, calls } = hybridHarness(groups);
    const solver = new EulerSolver(plan, options);
    calls.length = 0;
    solver.run(1);
    expect(calls.filter((c) => c.startsWith('discrete')).length).toBe(3);
    expect(calls.filter((c) => c.startsWith('continuous')).length).toBe(1);
  });
});

/* ------------------------- 5. 重复运行逐位一致 ------------------------- */

describe('重复运行逐位一致与扩展点', () => {
  it('同一 plan + 同一注入求值器，两次运行的状态/轨迹/探针逐位一致', () => {
    const { plan, options } = hybridHarness();
    const runOnce = () => {
      const solver = new EulerSolver(plan, options);
      const results = solver.run(9);
      return { state: serializeState(solver.state), results, probes: solver.readProbe('p.x') };
    };
    const a = runOnce();
    const b = runOnce();
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('reset 后重跑与首次运行逐位一致', () => {
    const plan = makePlan();
    const solver = new EulerSolver(plan, { continuousEval: decayEval(2) });
    const first = solver.run(20).map((r) => r.dx[0]);
    solver.reset();
    const second = solver.run(20).map((r) => r.dx[0]);
    expect(second).toEqual(first);
    expect(solver.state.n).toBe(20);
  });

  it('SolverConfig.type 为扩展预留：非 fixed-step-euler 明确拒绝', () => {
    const plan = makePlan();
    plan.solverConfig = { type: 'rk4', h: 0.01 };
    expect(() => new EulerSolver(plan, { continuousEval: decayEval(1) })).toThrow(/不支持的 SolverConfig.type/);
    expect(() => new EulerSolver(makePlan())).not.toThrow();
  });

  it('历史缓冲为运行时私有、容量受限；setInput 只接受登记的可调源', () => {
    const plan = makePlan({ inputSources: { gain: { name: 'gain', tunable: true, defaultValue: 1 } } });
    let seen = -1;
    const solver = new EulerSolver(plan, {
      historyCapacity: 2,
      continuousEval: (_snap, _t, inputs) => {
        seen = inputs.gain ?? -1;
        return new Float64Array([0, 0, 0, 0]);
      },
    });
    solver.step();
    expect(seen).toBe(1);
    solver.setInput('gain', 4);
    solver.step();
    expect(seen).toBe(4);
    expect(() => solver.setInput('unknown', 1)).toThrow(/未知可调输入源/);
    expect(solver.history.capacity).toBe(2);
    expect(solver.history.snapshot().continuous).toEqual([1]);
    expect('history' in plan.discretePlan).toBe(false);
    expect('history' in plan.continuousPlan).toBe(false);
  });

  it('探针可绑定常量、状态与槽位；缺省绑定不产生 NaN', () => {
    const probes: ProbeBinding[] = [
      { id: 'p.c', source: 'const.kp' },
      { id: 'p.slot', slot: 2, signal: 'u.z0' },
      { id: 'p.state', signal: 'x0' },
      { id: 'p.unbound' },
    ];
    const { plan, options } = hybridHarness();
    plan.probes = probes;
    plan.continuousPlan.constants = { kp: 0.4 };
    const solver = new EulerSolver(plan, options);
    const r = solver.step();
    expect(r.probes).toEqual({ 'p.c': 0.4, 'p.slot': 0, 'p.state': 1, 'p.unbound': 0 });
  });
});

/* --------------------- 6. R3 探针分区与显式绑定 ---------------------- */

/** 编排层登记分区用的可选扩展元数据（冻结 ProbeBinding 不变） */
type ProbeWithDomain = ProbeBinding & { partition?: string; signalPartition?: string };

describe('R3 探针按分区读槽位、dx/ZOH 显式绑定缺失明确报错', () => {
  it('同一 slot 在两分区取值不同时，离散/连续探针各读各的 SlotVector', () => {
    const { plan, options } = hybridHarness();
    plan.probes = [
      { id: 'p.d', slot: 2, signal: 'y', kind: 'discrete' },
      { id: 'p.c', slot: 2, signal: 'u.z0', kind: 'continuous' },
      { id: 'p.ext', slot: 2, signal: 'y', partition: 'discrete' } as ProbeWithDomain,
      { id: 'p.sp', slot: 2, signal: 'y', signalPartition: 'discrete' } as ProbeWithDomain,
    ];
    const solver = new EulerSolver(plan, options);
    solver.run(2);
    // 连续侧 slot2 = t；离散侧 slot2 = zoh+1（最后到期组的求值槽位）
    expect(solver.readProbe('p.c')).toEqual([0, 0.01]);
    expect(solver.readProbe('p.d')).toEqual([1, 1]);
    expect(solver.readProbe('p.ext')).toEqual([1, 1]);
    expect(solver.readProbe('p.sp')).toEqual([1, 1]);
  });

  it('元数据缺失时按输出名 / 分区 sources 的正向证据回退，不无条件偏向连续侧', () => {
    const { plan, options } = hybridHarness();
    plan.probes = [
      { id: 'p.namedC', slot: 2, signal: 'u.z0' },
      { id: 'p.namedD', slot: 2, signal: 'y' },
      { id: 'p.srcD', slot: 1, signal: 'unknown' },
      { id: 'p.state', slot: 3, signal: 'unknown' },
    ];
    const solver = new EulerSolver(plan, options);
    const r = solver.step();
    expect(r.probes['p.namedC']).toBe(0);       // continuousPlan.outputs: u.z0 → 连续槽
    expect(r.probes['p.namedD']).toBe(1);       // discretePlan.outputs: y → 离散槽
    expect(r.probes['p.srcD']).toBe(-5);        // discretePlan.sources 的 unitdelay-state 槽
    expect(r.probes['p.state']).toBe(1);        // 无证据时按状态槽确定性回退，不串读
  });

  it('槽位归属两分区冲突且无元数据时明确报错，不静默读错分区', () => {
    const { plan, options } = hybridHarness();
    plan.probes = [{ id: 'p.ambiguous', slot: 2, signal: 'unknown' }];
    const solver = new EulerSolver(plan, options);
    expect(() => solver.step()).toThrow(/缺少分区元数据/);
    // 补上分区元数据即正常读取离散侧槽位
    plan.probes = [{ id: 'p.ambiguous', slot: 2, signal: 'unknown', kind: 'discrete' }];
    expect(new EulerSolver(plan, options).step().probes['p.ambiguous']).toBe(1);
  });

  it('dx 绑定缺失时明确报错，不再静默回退到 continuousPlan.outputs[0].slot', () => {
    const plan = makePlan({
      stateLayout: {
        continuous: [{ id: 'x0', index: 0, kind: 'integrator', slot: 1 }],
        discrete: [{ id: 'd0', index: 0, kind: 'unitdelay', slot: 0 }],
        zoh: [],
      },
      initialValues: { x0: 1, d0: 7 },
      continuousPlan: computePlan('continuous', { outputs: [{ name: 'y', slot: 0 }] }),
    });
    const solver = new EulerSolver(plan, { continuousEval: () => new Float64Array([7, 0, 0, 0]) });
    expect(() => solver.step()).toThrow(/缺少导数槽位显式绑定/);
    // 显式 binding 注入后正常运行，且不受 outputs[0].slot 干扰
    const bound = new EulerSolver(plan, {
      continuousEval: () => new Float64Array([7, 0, 0, -4]),
      derivativeSlots: { x0: 3 },
    });
    expect(bound.step().dx).toEqual([-4]);
  });

  it('ZOH 输入链绑定缺失时明确报错，不再串读离散状态槽', () => {
    const { plan, options } = hybridHarness();
    plan.continuousPlan.outputs = [{ name: 'dx.x0', slot: 0 }];
    plan.continuousPlan.sources = [];
    const solver = new EulerSolver(plan, options);
    expect(() => solver.step()).toThrow(/缺少输入链采样槽位显式绑定/);
    const bound = new EulerSolver(plan, { ...options, zohSlots: { z0: 2 } });
    expect(bound.step().trace.find((e) => e.kind === 'zoh-latch')?.value).toBe(0);
  });

  it('u.<id> / derivativeSlots 显式绑定优先于单输出节点推断', () => {
    const { plan } = hybridHarness();
    plan.continuousPlan = computePlan('continuous', {
      sources: [{ slot: 0, kind: 'integrator-state', id: 'x0', period: 'continuous' }],
      nodes: [{ id: 'cc', op: 'mul', in: [0, 'const.k'], out: 1, period: 'continuous' }],
      outputs: [{ name: 'dx.x0', slot: 1 }, { name: 'u.z0', slot: 0 }],
      constants: { k: -0.5 },
    });
    const solver = new EulerSolver(plan, {
      continuousEval: (snap) => new Float64Array([snap.continuous[0], -0.5 * snap.continuous[0], 9, 0]),
      discreteEval: (snap) => new Float64Array([snap.zoh[0], snap.discrete[0], 0, 0]),
    });
    const r = solver.step();
    expect(r.dx).toEqual([-0.5]);
    // u.z0 → slot 0 = 积分前的连续状态 1，而非离散状态槽
    expect(r.trace.find((e) => e.kind === 'zoh-latch')?.value).toBe(1);
    const explicit = new EulerSolver(plan, {
      continuousEval: () => new Float64Array([1, -0.5, 9, 42]),
      discreteEval: (snap) => new Float64Array([snap.zoh[0], snap.discrete[0], 0, 0]),
      derivativeSlots: { x0: 3 },
      zohSlots: { z0: 3 },
    });
    expect(explicit.step().dx).toEqual([42]);
    expect(explicit.state.zoh[0]).toBe(42);
  });
});

describe('使能子系统：Euler 求解器守卫门控', () => {
  it('守卫非活动时跳过 ZOH 锁存、sink 写回与积分，步末提交 guardPrevActive/guardPrevSlots', () => {
    const { plan } = hybridHarness([{ period: 'T_min', k: 1, m: 1 }]);
    const guard = '\u0000sub';
    const decl: GuardDecl = {
      instanceId: 'sub',
      parentGuard: '',
      guard,
      enableSource: { block: 'en', port: 'y' },
      statesWhenEnabling: 'hold',
      disabledOutput: 'hold',
      initialOutput: 0,
      outportSources: [],
    };
    (plan as ExecutablePlan & { guards?: GuardDecl[] }).guards = [decl];
    plan.stateLayout.continuous[0].blockId = 'sub/x0';
    plan.stateLayout.discrete[0].blockId = 'sub/d0';
    plan.stateLayout.zoh[0].blockId = 'sub/z0';
    plan.discretePlan.sinks[0].period = 'T_min';
    plan.discretePlan.sinks[0].blockId = 'sub/d0';
    let enabled = false;
    const guardedOptions: EulerSolverOptions = {
      continuousEval: (snap, time) => attachGuardMeta(
        new Float64Array([2, 0, time, snap.continuous[0]]),
        { guardActive: { [guard]: enabled } },
      ),
      discreteEval: (snap) => attachGuardMeta(
        new Float64Array([snap.zoh[0], snap.discrete[0], snap.zoh[0] + 1, 0]),
        { guardActive: { [guard]: enabled } },
      ),
    };
    const solver = new EulerSolver(plan, guardedOptions);

    const r1 = solver.step();
    expect(r1.trace.some((e) => e.kind === 'zoh-latch')).toBe(false);
    expect(r1.trace.some((e) => e.kind === 'sinks')).toBe(false);
    expect(solver.state.continuous[0]).toBe(1);
    expect(solver.state.discrete[0]).toBe(-5);
    expect(solver.state.zoh[0]).toBe(-99);
    expect(solver.state.guardPrevActive).toEqual({ [guard]: false });

    enabled = true;
    const r2 = solver.step();
    expect(r2.trace.some((e) => e.kind === 'zoh-latch')).toBe(true);
    expect(r2.trace.some((e) => e.kind === 'sinks')).toBe(true);
    expect(solver.state.continuous[0]).toBeCloseTo(1.02, 10);
    expect(solver.state.guardPrevActive).toEqual({ [guard]: true });
    expect(solver.state.guardPrevSlots?.[2]).toBeCloseTo(0.01 + 1, 10);
    expect(serializeState(solver.state).guardPrevActive).toEqual({ [guard]: true });
  });
});

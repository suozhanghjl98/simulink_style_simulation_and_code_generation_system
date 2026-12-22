/**
 * T15 四类等价性用例 fixture（构造的 ComputePlan / ExecutablePlan，不依赖 T23 夹具实现）。
 *
 * 1) hybrid-loop   混合闭环：ZOH 锁存 + 1/z 状态 + 可调输入 + 编译器常量 + sat
 * 2) ring-delay    环形 1/z：3 个 1/z 首尾相接，每拍只移一位、无同拍穿透
 * 3) multirate     多速率：k=1/2/3 三组，due 掩码、分组 ZOH 锁存与分组写回
 * 4) dynamic-flow  不可静态展开流程：general-for + W_DYNAMIC_FLOW + MODEL_MAX_LOOP 截断
 *
 * 两侧语义对齐要点（T13 c99.ts / T10 interp.ts 的冻结口径）：
 *  - sources 固定槽位在每步 compute 开头无条件赋值；nodes / sinks 按各自速率组掩码执行；
 *  - ZOH 锁存值在到期节拍开头由 ModelIn 写入，当拍可见；
 *  - 1/z 统一写回位于整张 DAG 之后，节拍内读旧状态；
 *  - outputs 每步无条件赋值（未到期组的槽位保持 v[] 初值 0）。
 */
import type { ComputePlan, EvalInputs, ExecutablePlan, RateGroup } from '@ode/contracts';
import type { EquivalenceCase } from './types';

/** 连续侧占位计划：仅用于满足 ExecutablePlan 契约，绝不能泄漏进生成代码 */
function continuousPlan(): ComputePlan {
  return {
    partition: 'continuous',
    period: 'continuous',
    rateGroups: [],
    flow: { unrolled: true, warnings: [] },
    sources: [{ slot: 0, kind: 'integrator-state', id: 'xc', name: 'xc' }],
    nodes: [{ id: 'dx', op: 'gain', in: [0, 'lit:1.0'], out: 1, blockId: 'INT' }],
    slots: 2,
    outputs: [{ name: 'PROBE_ONLY', slot: 1 }],
    sinks: [],
    constants: {},
  };
}

interface FixtureOptions {
  rateGroups: RateGroup[];
  plan: ComputePlan;
  initialValues: Record<string, number>;
  stateLayout: ExecutablePlan['stateLayout'];
  inputSources: ExecutablePlan['inputSources'];
  h: number;
}

function executable(options: FixtureOptions): ExecutablePlan {
  return {
    stateLayout: options.stateLayout,
    initialValues: options.initialValues,
    tick: {
      h: options.h,
      T_min: options.h,
      k_min: 1,
      rateGroups: options.rateGroups,
    },
    discretePlan: options.plan,
    continuousPlan: continuousPlan(),
    inputSources: options.inputSources,
    probes: [{ id: 'scope_only', name: 'scope_only', slot: 999 }],
    solverConfig: { type: 'fixed-step-euler', h: options.h },
  };
}

/** 确定性输入向量：无随机、无隐式时间访问，便于复现与逐位比对 */
function vectors(
  count: number,
  make: (seq: number) => EvalInputs,
): EvalInputs[] {
  return Array.from({ length: count }, (_unused, seq) => make(seq));
}

const STEPS = 12;

/* ---------------------------- 1) 混合闭环 ---------------------------- */

const hybridGroups: RateGroup[] = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_gain', 'n_add', 'n_sat', 'n_mix', 'd1'] },
];

const hybridPlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: hybridGroups,
  flow: { unrolled: true, warnings: [] },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'd1', name: 'd1', period: 'T_min' },
    { slot: 1, kind: 'zoh-latch', id: 'z1', name: 'sample', period: 'T_min' },
    { slot: 2, kind: 'input', id: 'ref', name: 'ref' },
    { slot: 3, kind: 'constant', id: 'kp' },
  ],
  nodes: [
    { id: 'n_gain', op: 'gain', in: [0, 'lit:0.5'], out: 4, blockId: 'C1', period: 'T_min' },
    { id: 'n_add', op: 'add', in: [4, 2], out: 5, blockId: 'C2', period: 'T_min' },
    { id: 'n_sat', op: 'sat', in: [5, 'const.lo', 'const.hi'], out: 6, blockId: 'C3', period: 'T_min' },
    { id: 'n_mix', op: 'sub', in: [6, 1], out: 7, blockId: 'C4', period: 'T_min' },
  ],
  slots: 8,
  outputs: [{ name: 'y', slot: 7 }, { name: 'w', slot: 6 }],
  sinks: [{ name: 'd1', slot: 7, kind: 'unitdelay', blockId: 'D1', period: 'T_min' }],
  constants: { kp: 0.5, lo: -2, hi: 2 },
};

const hybridCase: EquivalenceCase = {
  id: 'hybrid-loop',
  title: '混合闭环（ZOH 锁存 + 1/z 反馈 + sat）',
  plan: hybridPlan,
  executable: executable({
    rateGroups: hybridGroups,
    plan: hybridPlan,
    initialValues: { d1: 0.25, z1: 0 },
    stateLayout: {
      continuous: [],
      discrete: [{ id: 'd1', index: 0, blockId: 'D1', slot: 0 }],
      zoh: [{ id: 'z1', index: 0, blockId: 'Z1', slot: 1 }],
    },
    inputSources: {
      ref: { name: 'ref', tunable: true, defaultValue: 0.3 },
      sample: { name: 'sample', tunable: false },
    },
    h: 0.1,
  }),
  inputVectors: vectors(STEPS, (seq) => ({
    ref: 0.3 + 0.2 * Math.sin(seq * 0.7),
    sample: 0.75 * Math.cos(seq * 0.4),
  })),
  h: 0.1,
};

/* ---------------------------- 2) 环形 1/z ---------------------------- */

const ringGroups: RateGroup[] = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_first', 'n_second', 'n_third', 'd1', 'd2', 'd3'] },
];

const ringPlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: ringGroups,
  flow: { unrolled: true, warnings: [] },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'd1', name: 'd1', period: 'T_min' },
    { slot: 1, kind: 'unitdelay-state', id: 'd2', name: 'd2', period: 'T_min' },
    { slot: 2, kind: 'unitdelay-state', id: 'd3', name: 'd3', period: 'T_min' },
    { slot: 3, kind: 'input', id: 'seed', name: 'seed' },
  ],
  nodes: [
    { id: 'n_first', op: 'identity', in: [0], out: 4, blockId: 'R1', period: 'T_min' },
    { id: 'n_second', op: 'identity', in: [1], out: 5, blockId: 'R2', period: 'T_min' },
    { id: 'n_third', op: 'add', in: [2, 3], out: 6, blockId: 'R3', period: 'T_min' },
  ],
  slots: 7,
  outputs: [{ name: 'y1', slot: 4 }, { name: 'y2', slot: 5 }, { name: 'y3', slot: 6 }],
  sinks: [
    { name: 'd1', slot: 6, kind: 'unitdelay', period: 'T_min' },
    { name: 'd2', slot: 4, kind: 'unitdelay', period: 'T_min' },
    { name: 'd3', slot: 5, kind: 'unitdelay', period: 'T_min' },
  ],
  constants: {},
};

const ringCase: EquivalenceCase = {
  id: 'ring-delay',
  title: '环形 1/z（每拍只移一位、无同拍穿透）',
  plan: ringPlan,
  executable: executable({
    rateGroups: ringGroups,
    plan: ringPlan,
    initialValues: { d1: 1, d2: 2, d3: 3 },
    stateLayout: {
      continuous: [],
      discrete: [
        { id: 'd1', index: 0, slot: 0 },
        { id: 'd2', index: 1, slot: 1 },
        { id: 'd3', index: 2, slot: 2 },
      ],
      zoh: [],
    },
    inputSources: { seed: { name: 'seed', tunable: true, defaultValue: 0 } },
    h: 0.1,
  }),
  inputVectors: vectors(STEPS, (seq) => ({ seed: seq === 0 ? 0.5 : seq === 5 ? -1.25 : 0 })),
  h: 0.1,
};

/* ---------------------------- 3) 多速率 ---------------------------- */

const multiGroups: RateGroup[] = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_fast', 'df'] },
  { period: '2T_min', k: 2, m: 2, tasks: ['n_slow', 'ds', 'zs'] },
  { period: '3T_min', k: 3, m: 3, tasks: ['n_third'] },
];

const multiratePlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: multiGroups,
  flow: { unrolled: true, warnings: [] },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'df', name: 'df', period: 'T_min' },
    { slot: 1, kind: 'unitdelay-state', id: 'ds', name: 'ds', period: '2T_min' },
    { slot: 2, kind: 'zoh-latch', id: 'zs', name: 'hold', period: '2T_min' },
    { slot: 3, kind: 'input', id: 'u', name: 'u' },
  ],
  nodes: [
    { id: 'n_fast', op: 'gain', in: [0, 'lit:0.5'], out: 4, blockId: 'F1', period: 'T_min' },
    { id: 'n_slow', op: 'add', in: [1, 2], out: 5, blockId: 'S1', period: '2T_min' },
    { id: 'n_third', op: 'add', in: [4, 3], out: 6, blockId: 'T1', period: '3T_min' },
  ],
  slots: 7,
  outputs: [{ name: 'y_fast', slot: 4 }, { name: 'y_slow', slot: 5 }, { name: 'y_third', slot: 6 }],
  sinks: [
    { name: 'df', slot: 4, kind: 'unitdelay', period: 'T_min' },
    { name: 'ds', slot: 5, kind: 'unitdelay', period: '2T_min' },
  ],
  constants: {},
};

const multirateCase: EquivalenceCase = {
  id: 'multirate',
  title: '多速率（k=1/2/3 与分组 ZOH 锁存）',
  plan: multiratePlan,
  executable: executable({
    rateGroups: multiGroups,
    plan: multiratePlan,
    initialValues: { df: 0.75, ds: -0.25, zs: 0 },
    stateLayout: {
      continuous: [],
      discrete: [
        { id: 'df', index: 0, slot: 0 },
        { id: 'ds', index: 1, slot: 1 },
      ],
      zoh: [{ id: 'zs', index: 0, blockId: 'ZS', slot: 2 }],
    },
    inputSources: {
      u: { name: 'u', tunable: true, defaultValue: 0.4 },
      hold: { name: 'hold', tunable: false },
    },
    h: 0.05,
  }),
  inputVectors: vectors(STEPS, (seq) => ({
    u: 0.4 + 0.1 * seq,
    hold: 1.5 * Math.sin(seq * 0.9),
  })),
  h: 0.05,
};

/* ------------------------ 4) 不可静态展开流程 ------------------------ */

const flowGroups: RateGroup[] = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_scale', 'n_flow', 'n_out', 'd'] },
];

const dynamicPlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: flowGroups,
  flow: { unrolled: false, warnings: ['W_DYNAMIC_FLOW'], maxLoopBodySlots: 0 },
  sources: [
    { slot: 0, kind: 'input', id: 'u', name: 'u' },
    { slot: 1, kind: 'unitdelay-state', id: 'd', name: 'd', period: 'T_min' },
  ],
  nodes: [
    { id: 'n_scale', op: 'gain', in: [0, 'lit:2.0'], out: 2, blockId: 'K1', period: 'T_min' },
    // general-for：C 侧按 MODEL_MAX_LOOP 截断重复同一恒等赋值；解释侧按循环体最坏情况
    // 复用 0 个固定槽位，单次执行取 args[0]，两侧语义同为 v[out] = v[in]。
    { id: 'n_flow', op: 'identity', in: [2], out: 3, kind: 'general-for', blockId: 'F1', period: 'T_min' },
    { id: 'n_out', op: 'add', in: [3, 1], out: 4, blockId: 'A1', period: 'T_min' },
  ],
  slots: 5,
  outputs: [{ name: 'y', slot: 4 }],
  sinks: [{ name: 'd', slot: 4, kind: 'unitdelay', period: 'T_min' }],
  constants: {},
};

const dynamicCase: EquivalenceCase = {
  id: 'dynamic-flow',
  title: '不可静态展开流程（general-for + W_DYNAMIC_FLOW）',
  plan: dynamicPlan,
  executable: executable({
    rateGroups: flowGroups,
    plan: dynamicPlan,
    initialValues: { d: 0.125 },
    stateLayout: {
      continuous: [],
      discrete: [{ id: 'd', index: 0, slot: 1 }],
      zoh: [],
    },
    inputSources: { u: { name: 'u', tunable: true, defaultValue: 0.2 } },
    h: 0.1,
  }),
  inputVectors: vectors(STEPS, (seq) => ({ u: 0.2 + 0.05 * seq * Math.sin(seq) })),
  h: 0.1,
  expectedWarnings: ['W_DYNAMIC_FLOW'],
};

export const EQUIVALENCE_CASES: readonly EquivalenceCase[] = Object.freeze([
  hybridCase,
  ringCase,
  multirateCase,
  dynamicCase,
]);

export function findEquivalenceCase(id: string): EquivalenceCase | undefined {
  return EQUIVALENCE_CASES.find((item) => item.id === id);
}

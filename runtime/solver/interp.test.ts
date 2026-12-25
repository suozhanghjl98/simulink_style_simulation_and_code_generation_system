/**
 * T10 自检：全部用构造的 ComputePlan fixture，不 import 同批其它卡实现。
 * 覆盖：重复求值逐位一致、不同 stage 快照互不污染、槽位复用不改变结果、
 * 3 个 1/z 环形串联每拍只移一位 / N 拍回起点 / 无同拍穿透、固定执行顺序、
 * 直线语句 / 定界循环 / W_DYNAMIC_FLOW 通用循环节点、T07 lit: 字面量。
 */
import { describe, expect, it } from 'vitest';
import type { ComputePlan, GuardDecl, PlanNode, Sink, Source, StateLayout, StateSnapshot } from '@ode/contracts';
import { functionRegistry, getFunctionSpec } from '../../packages/blockspecs/src/index';
import {
  INTERP_EXECUTION_ORDER,
  LITERAL_PREFIX,
  attachEval,
  createEval,
  createInterpreter,
  evalPlan,
  executePlan,
  makeEval,
  type InterpPlanNode,
} from './interp';
import { guardMetaOf } from './state';

function basePlan(): ComputePlan {
  return {
    partition: 'discrete',
    period: 'T_min',
    rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
    flow: { unrolled: true, warnings: [] },
    sources: [
      { slot: 0, kind: 'unitdelay-state', id: 'd0', name: 'y' },
      { slot: 1, kind: 'zoh-latch', id: 'z0', name: 'y' },
      { slot: 2, kind: 'input', id: 'u', name: 'u' },
      { slot: 3, kind: 'constant', id: 'kp', name: 'kp' },
      { slot: 4, kind: 'integrator-state', id: 'x0', name: 'y' },
      { slot: 5, kind: 'boundary', id: 'boundary.k', name: 'boundary.k' },
    ],
    nodes: [
      { id: 'n0', op: 'gain', in: [0, 'const.kp'], out: 6 },
      { id: 'n1', op: 'add', in: [6, 1], out: 7 },
      { id: 'n2', op: 'mul', in: [7, 2], out: 8 },
      { id: 'n3', op: 'sat', in: [8, 'lit:-1', 'const.lim'], out: 6 }, // slot 6 复用
      { id: 'n4', op: 'add', in: [6, 4], out: 7 },                      // slot 7 复用
      { id: 'n5', op: 'max', in: [7, 'lit:0'], out: 8 },                 // slot 8 复用
    ],
    slots: 9,
    outputs: [{ name: 'y', slot: 8 }, { name: 'v', slot: 6 }],
    sinks: [{ name: 'd0.next', slot: 8, kind: 'unitdelay', blockId: 'd0' }],
    constants: { kp: 0.4, lim: 1 },
  };
}

function uniqueSlotPlan(): ComputePlan {
  return {
    ...basePlan(),
    sources: basePlan().sources,
    nodes: [
      { id: 'n0', op: 'gain', in: [0, 'const.kp'], out: 6 },
      { id: 'n1', op: 'add', in: [6, 1], out: 7 },
      { id: 'n2', op: 'mul', in: [7, 2], out: 8 },
      { id: 'n3', op: 'sat', in: [8, 'lit:-1', 'const.lim'], out: 9 },
      { id: 'n4', op: 'add', in: [9, 4], out: 10 },
      { id: 'n5', op: 'max', in: [10, 'lit:0'], out: 11 },
    ],
    slots: 12,
    outputs: [{ name: 'y', slot: 11 }, { name: 'v', slot: 9 }],
    sinks: [{ name: 'd0.next', slot: 11, kind: 'unitdelay', blockId: 'd0' }],
  };
}

function state(discrete: number[] = [1.25], continuous: number[] = [0.5], zoh: number[] = [-0.5]): StateSnapshot {
  return { continuous, discrete, zoh };
}
const INPUTS = { u: 2, 'boundary.k': 3 };

function bytes(v: readonly number[] | Float64Array): string {
  return Buffer.from(new Float64Array(v).buffer).toString('hex');
}

/* ---------------------- 环形 1/z 的 ComputePlan fixture -------------------- */

function ringPlan(): ComputePlan {
  const sources: Source[] = [0, 1, 2].map((i) => ({
    slot: i, kind: 'unitdelay-state' as const, id: `d${i}`, name: 'y',
  }));
  const nodes: PlanNode[] = [
    { id: 'r0', op: 'identity', in: [2], out: 3 }, // d2 -> d0.next
    { id: 'r1', op: 'identity', in: [0], out: 4 }, // d0 -> d1.next
    { id: 'r2', op: 'identity', in: [1], out: 5 }, // d1 -> d2.next
  ];
  const sinks: Sink[] = [
    { name: 'd0.next', slot: 3, kind: 'unitdelay', blockId: 'd0' },
    { name: 'd1.next', slot: 4, kind: 'unitdelay', blockId: 'd1' },
    { name: 'd2.next', slot: 5, kind: 'unitdelay', blockId: 'd2' },
  ];
  return {
    partition: 'discrete',
    period: 'T_min',
    rateGroups: [{ period: 'T_min', k: 1 }],
    flow: { unrolled: true, warnings: [] },
    sources,
    nodes,
    slots: 6,
    outputs: [
      { name: 'o0', slot: 0 }, { name: 'o1', slot: 1 }, { name: 'o2', slot: 2 },
      { name: 'shift', slot: 3 },
    ],
    sinks,
    constants: {},
  };
}

describe('T10 解释执行器：固定顺序与纯函数入口', () => {
  it('按 plan.nodes 顺序用 functionRegistry.eval 求值，sources 固定槽位映射状态/输入/常量/边界', () => {
    const interp = createInterpreter(basePlan());
    const slots = interp.eval(state(), 0, INPUTS) as Float64Array;
    expect(interp.slots).toBe(9);
    // boundary-latch
    expect(slots[0]).toBe(1.25);       // unitdelay-state -> discrete[0]
    expect(slots[1]).toBe(-0.5);       // zoh-latch -> zoh[0]
    expect(slots[2]).toBe(2);           // input -> inputs.u
    expect(slots[3]).toBe(0.4);        // constant -> constants.kp
    expect(slots[4]).toBe(0.5);        // integrator-state -> continuous[0]
    expect(slots[5]).toBe(3);          // boundary -> inputs['boundary.k']
    // nodes（含 lit: 字面量与 const. 编译器常量）
    expect(slots[6]).toBe(0);          // n0: 0.4*1.25=0.5; n3: sat(0,-1,1)=0 -> 复用后为 0
    expect(slots[7]).toBe(0.5);        // n4: 0 + 0.5
    expect(slots[8]).toBe(0.5);        // n5: max(0.5, 0)
    expect(getFunctionSpec('gain')?.eval(1.25, 0.4)).toBe(0.5);
    expect(functionRegistry.has('sat')).toBe(true);
    expect(LITERAL_PREFIX).toBe('lit:');
  });

  it('固定执行顺序为 采样边界锁存 → nodes → sinks 写回 → outputs 赋值', () => {
    expect(INTERP_EXECUTION_ORDER).toEqual(['boundary-latch', 'nodes', 'sinks', 'outputs']);
    const interp = createInterpreter(basePlan());
    const snap = state();
    const step = interp.step(snap, 0, INPUTS);
    expect(step.phases).toEqual([...INTERP_EXECUTION_ORDER]);
    // sinks 在整张 DAG 之后：求值用的槽位仍是旧状态，输入快照不变
    expect((step.slots as Float64Array)[0]).toBe(1.25);
    expect(snap.discrete).toEqual([1.25]);
    expect(step.sinkWrites).toEqual([
      { name: 'd0.next', slot: 8, kind: 'unitdelay', blockId: 'd0', value: 0.5, stateIndex: 0 },
    ]);
    expect(step.state.discrete).toEqual([0.5]);
    expect(step.state.continuous).toBe(snap.continuous);
    expect(step.state.zoh).toBe(snap.zoh);
    expect(step.outputs).toEqual({ y: 0.5, v: 0 });
  });

  it('单个 ComputePlan 重复求值逐位一致（含不同 stage 交错调用）', () => {
    const interp = createInterpreter(basePlan());
    const a = interp.eval(state(), 0, INPUTS);
    const b = interp.eval(state(), 0, INPUTS);
    expect(bytes(a)).toBe(bytes(b));
    const c = makeEval(basePlan())(state(), 0, INPUTS);
    const d = evalPlan(basePlan(), state(), 0, INPUTS);
    const e = createEval(basePlan())(state(), 0, INPUTS);
    expect(bytes(c)).toBe(bytes(a));
    expect(bytes(d)).toBe(bytes(a));
    expect(bytes(e)).toBe(bytes(a));
    expect(bytes(executePlan(basePlan(), state(), 0, INPUTS).slots)).toBe(bytes(a));
    // 显式时间只是参数：不读取隐式时间/全局状态
    expect(bytes(interp.eval(state(), 99, INPUTS))).toBe(bytes(a));
  });

  it('不同 stage 快照互不污染；step 不修改传入快照', () => {
    const interp = createInterpreter(basePlan());
    const a = state([1.25], [0.5], [-0.5]);
    const b = state([4], [1], [2]);
    const frozenA = bytes(interp.eval(a, 0, INPUTS) as Float64Array);
    const resultB = bytes(interp.eval(b, 0, INPUTS) as Float64Array);
    const againA = bytes(interp.eval(a, 0, INPUTS) as Float64Array);
    expect(resultB).not.toBe(frozenA);
    expect(againA).toBe(frozenA);
    expect(a.discrete).toEqual([1.25]);
    expect(b.discrete).toEqual([4]);
    const stepA = interp.step(a, 0, INPUTS);
    const stepB = interp.step(b, 0, INPUTS);
    expect(stepA.state.discrete).toEqual([0.5]);
    expect(stepB.state.discrete).toEqual([2]);
    expect(a.discrete).toEqual([1.25]);
    expect(b.discrete).toEqual([4]);
    expect(bytes(interp.eval(a, 0, INPUTS) as Float64Array)).toBe(frozenA);
  });

  it('attachEval 注入冻结的 eval 字段且不修改传入 plan', () => {
    const plan = basePlan();
    const attached = attachEval(plan);
    expect(plan.eval).toBeUndefined();
    expect(typeof attached.eval).toBe('function');
    expect(bytes(attached.eval?.(state(), 0, INPUTS) as Float64Array))
      .toBe(bytes(createInterpreter(plan).eval(state(), 0, INPUTS) as Float64Array));
  });

  it('槽位复用不改变结果（与每个节点独占槽位的等价计划逐位一致）', () => {
    const reused = createInterpreter(basePlan());
    const unique = createInterpreter(uniqueSlotPlan());
    const r = reused.step(state(), 0, INPUTS);
    const u = unique.step(state(), 0, INPUTS);
    expect(r.outputs).toEqual(u.outputs);
    expect(r.state.discrete).toEqual(u.state.discrete);
    expect(basePlan().slots).toBeLessThan(uniqueSlotPlan().slots);
    expect(bytes(r.slots as Float64Array).length).toBeGreaterThan(0);
  });
});

describe('T10 环形 1/z 时序', () => {
  it('3 个 1/z 环形串联每拍只移一位、N=3 拍回起点', () => {
    const interp = createInterpreter(ringPlan());
    let snap: StateSnapshot = { continuous: [], discrete: [1, 0, 0], zoh: [] };
    const history: number[][] = [];
    for (let tick = 0; tick < 6; tick += 1) {
      const step = interp.step(snap, tick, {});
      expect(step.sinkWrites).toHaveLength(3);
      expect(step.sinkWrites.map((w) => w.stateIndex)).toEqual([0, 1, 2]);
      history.push([...step.state.discrete]);
      snap = step.state;
    }
    expect(history).toEqual([
      [0, 1, 0], [0, 0, 1], [1, 0, 0],
      [0, 1, 0], [0, 0, 1], [1, 0, 0],
    ]);
  });

  it('无同拍穿透：节拍内只读 x_d[k]，sinks 写回只作用于返回的下一拍快照', () => {
    const interp = createInterpreter(ringPlan());
    const old: StateSnapshot = { continuous: [], discrete: [1, 0, 0], zoh: [] };
    const step = interp.step(old, 0, {});
    expect(step.outputs).toEqual({ o0: 1, o1: 0, o2: 0, shift: 0 });
    expect((step.slots as Float64Array)[3]).toBe(0); // d2 的旧值，未被同拍写回污染
    expect((step.slots as Float64Array)[4]).toBe(1);
    expect(step.sinkWrites.map((w) => w.value)).toEqual([0, 1, 0]);
    expect(step.state.discrete).toEqual([0, 1, 0]);
    expect(old.discrete).toEqual([1, 0, 0]);
    // 第二拍才看到移位后的值
    const second = interp.step(step.state, 1, {});
    expect(second.outputs).toEqual({ o0: 0, o1: 1, o2: 0, shift: 0 });
  });
});

describe('T10 语句 / 循环节点与操作数编码', () => {
  it('展开后的直线语句、lit: 字面量、const. 常量、input: 与显式时间', () => {
    const plan: ComputePlan = {
      partition: 'discrete', period: 'T_min', rateGroups: [],
      flow: { unrolled: true, warnings: [] },
      sources: [
        { slot: 0, kind: 'input', id: 'u', name: 'u' },
        { slot: 1, kind: 'constant', id: 'kp', name: 'kp' },
      ],
      nodes: [
        { id: 'a', op: 'local_assign', kind: 'assign', in: ['lit:2.5'], out: 2 },
        { id: 'b', op: 'mul', kind: 'op', in: [2, 'const.kp'], out: 3 },
        { id: 'c', op: 'add', kind: 'op', in: [3, 'input:u'], out: 4 },
        { id: 'd', op: 'general-if', kind: 'if', in: ['lit:0', 3, 4], out: 5 },
        { id: 'e', op: 'return', kind: 'return', in: [5], out: 6 },
        { id: 'f', op: 'add', kind: 'op', in: [6, 't'], out: 7 },
        { id: 'g', op: 'identity', kind: 'op', in: ['@input:u'], out: 8 },
      ],
      slots: 9,
      outputs: [{ name: 'y', slot: 7 }, { name: 'u', slot: 8 }, { name: 'branch', slot: 5 }],
      sinks: [],
      constants: { kp: 0.5, lim: 2 },
    };
    const interp = createInterpreter(plan);
    const step = interp.step({ continuous: [], discrete: [], zoh: [] }, 1.5, { u: 2 });
    expect(step.outputs).toEqual({ y: 4.75, u: 2, branch: 3.25 });
    expect((step.slots as Float64Array)[3]).toBe(1.25);
    expect((step.slots as Float64Array)[1]).toBe(0.5);
  });

  it('定界循环节点按上界迭代显式 body', () => {
    const nodes: InterpPlanNode[] = [
      { id: 'init', op: 'identity', kind: 'op', in: ['lit:1'], out: 4 },
      { id: 'loop', op: 'bounded-for', kind: 'bounded-for', in: ['lit:3'], out: 5, body: ['acc'] },
      { id: 'acc', op: 'add', kind: 'op', in: [4, 'lit:2'], out: 4 },
    ];
    const plan: ComputePlan = {
      partition: 'discrete', period: 'T_min', rateGroups: [],
      flow: { unrolled: false, warnings: [] },
      sources: [],
      nodes,
      slots: 6,
      outputs: [{ name: 'acc', slot: 4 }, { name: 'loop', slot: 5 }],
      sinks: [],
      constants: {},
    };
    const interp = createInterpreter(plan);
    const step = interp.step({ continuous: [], discrete: [], zoh: [] }, 0, {});
    expect(step.outputs).toEqual({ acc: 7, loop: 7 });
    expect(bytes(interp.eval({ continuous: [], discrete: [], zoh: [] }, 0, {}) as Float64Array))
      .toBe(bytes(step.slots as Float64Array));
  });

  it('W_DYNAMIC_FLOW 通用循环节点按"循环体单次执行最坏情况"固定槽位执行', () => {
    const plan: ComputePlan = {
      partition: 'discrete', period: 'T_min', rateGroups: [],
      flow: { unrolled: false, warnings: ['W_DYNAMIC_FLOW'], maxLoopBodySlots: 2 },
      sources: [{ slot: 0, kind: 'input', id: 'a', name: 'a' }],
      nodes: [
        { id: 'loop', op: 'general-for', kind: 'general-for', in: ['lit:10'], out: 6 },
        { id: 'body0', op: 'add', kind: 'op', in: [0, 'lit:1'], out: 1 },
        { id: 'body1', op: 'mul', kind: 'op', in: [1, 'lit:2'], out: 2 },
        { id: 'tail', op: 'identity', kind: 'op', in: [2], out: 5 },
      ],
      slots: 7,
      outputs: [{ name: 'y', slot: 5 }, { name: 'loop', slot: 6 }, { name: 's1', slot: 1 }, { name: 's2', slot: 2 }],
      sinks: [],
      constants: {},
    };
    const interp = createInterpreter(plan);
    const snap: StateSnapshot = { continuous: [], discrete: [], zoh: [] };
    const slots = interp.eval(snap, 0, { a: 3 }) as Float64Array;
    expect(slots[1]).toBe(4);   // 固定槽位 1：3+1，仅执行一次
    expect(slots[2]).toBe(8);   // 固定槽位 2：4*2
    expect(slots[6]).toBe(8);    // 循环节点本身
    expect(interp.outputs(slots)).toEqual({ y: 8, loop: 8, s1: 4, s2: 8 });
    expect(bytes(interp.eval(snap, 0, { a: 3 }) as Float64Array)).toBe(bytes(slots));
    // 运行期投毒式回归：不同 stage 输入互不污染
    expect((interp.eval(snap, 0, { a: 7 }) as Float64Array)[5]).toBe(16);
    expect((interp.eval(snap, 0, { a: 3 }) as Float64Array)[5]).toBe(8);
  });

  it('boundaryLatch / evaluateNodes / sinkWrites / writeBack / outputs 均为可复用纯阶段', () => {
    const interp = createInterpreter(basePlan());
    const snap = state();
    const slots = new Float64Array(interp.slots);
    interp.boundaryLatch(snap, 0, INPUTS, slots);
    expect(slots[0]).toBe(1.25);
    interp.evaluateNodes(snap, 0, INPUTS, slots);
    expect(slots[8]).toBe(0.5);
    const writes = interp.sinkWrites(slots);
    expect(writes[0].value).toBe(0.5);
    expect(interp.outputs(slots)).toEqual({ y: 0.5, v: 0 });
    expect(interp.writeBack(snap, writes).discrete).toEqual([0.5]);
    expect(snap.discrete).toEqual([1.25]);
    expect(bytes(slots)).toBe(bytes(interp.eval(snap, 0, INPUTS) as Float64Array));
  });
});

/* ---------------------------- 向量 / 矩阵状态写回 ---------------------------- */

function vectorPlan(): ComputePlan {
  return {
    partition: 'discrete',
    period: 'T_min',
    rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
    flow: { unrolled: true, warnings: [] },
    sources: [
      { slot: 0, kind: 'unitdelay-state', id: 'ud_a:y', name: 'y', size: 3 } as Source,
      { slot: 3, kind: 'unitdelay-state', id: 'ud_b:y', name: 'y', size: 2 } as Source,
      { slot: 5, kind: 'unitdelay-state', id: 'ud_c:y', name: 'y', size: 4 } as Source,
      { slot: 9, kind: 'zoh-latch', id: 'z:y', name: 'z', size: 2 } as Source,
    ],
    nodes: [
      { id: 'n0', op: 'identity', in: [3], out: 11 },
      { id: 'n1', op: 'identity', in: [4], out: 12 },
      { id: 'n2', op: 'identity', in: [5], out: 13 },
      { id: 'n3', op: 'identity', in: [0], out: 14 },
      { id: 'n4', op: 'identity', in: [1], out: 15 },
      { id: 'n5', op: 'identity', in: [2], out: 16 },
      { id: 'n6', op: 'identity', in: [3], out: 17 },
      { id: 'n7', op: 'identity', in: [4], out: 18 },
      { id: 'n8', op: 'identity', in: [5], out: 19 },
    ],
    slots: 20,
    outputs: [
      { name: 'o_a', slot: 0, size: 3 },
      { name: 'o_z', slot: 9, size: 2 },
    ] as ComputePlan['outputs'],
    sinks: [
      { name: 'ud_a.next', slot: 11, kind: 'unitdelay', blockId: 'ud_a', size: 3 } as Sink,
      { name: 'ud_b.next', slot: 14, kind: 'unitdelay', blockId: 'ud_b', size: 2 } as Sink,
      { name: 'ud_c.next', slot: 16, kind: 'unitdelay', blockId: 'ud_c', size: 4 } as Sink,
    ],
    constants: {},
  };
}

const VECTOR_LAYOUT: StateLayout = {
  continuous: [],
  discrete: [
    { id: 'ud_a:y', blockId: 'ud_a', index: 0, slot: 0, size: 3, shape: 'vec[3]' },
    { id: 'ud_b:y', blockId: 'ud_b', index: 3, slot: 3, size: 2, shape: 'vec[2]' },
    { id: 'ud_c:y', blockId: 'ud_c', index: 5, slot: 5, size: 4, shape: 'mat[2,2]' },
  ],
  zoh: [{ id: 'z:y', blockId: 'z', index: 0, slot: 9, size: 2, shape: 'vec[2]' }],
};

describe('向量 / 矩阵状态：按 span 累加的 stateLayout 下标整段读写', () => {
  it('sourceBindings 与 sinks 写回均按 stateLayout 真实下标逐元素生效', () => {
    const plan = vectorPlan();
    const interp = createInterpreter(plan, { stateLayout: VECTOR_LAYOUT });
    const snap: StateSnapshot = {
      continuous: [],
      discrete: [1, 2, 3, 10, 20, 100, 200, 300, 400],
      zoh: [7, 8],
    };
    const slots = interp.eval(snap, 0, {}) as Float64Array;
    expect(Array.from(slots.slice(0, 3))).toEqual([1, 2, 3]);
    expect(Array.from(slots.slice(3, 5))).toEqual([10, 20]);
    expect(Array.from(slots.slice(5, 9))).toEqual([100, 200, 300, 400]);
    expect(Array.from(slots.slice(9, 11))).toEqual([7, 8]);
    expect(interp.outputs(slots)).toEqual({
      o_a: 1, 'o_a[0]': 1, 'o_a[1]': 2, 'o_a[2]': 3,
      o_z: 7, 'o_z[0]': 7, 'o_z[1]': 8,
    });

    const step = interp.step(snap, 0, {});
    expect(step.sinkWrites.map((w) => [w.stateIndex, w.size, w.values])).toEqual([
      [0, 3, [10, 20, 100]],
      [3, 2, [1, 2]],
      [5, 4, [3, 10, 20, 100]],
    ]);
    expect(step.state.discrete).toEqual([10, 20, 100, 1, 2, 3, 10, 20, 100]);
    expect(snap.discrete).toEqual([1, 2, 3, 10, 20, 100, 200, 300, 400]);
  });

  it('无显式 stateLayout 时按 delay 之前的 span 累加，不退回紧凑 ordinal', () => {
    const interp = createInterpreter(vectorPlan());
    const step = interp.step(
      { continuous: [], discrete: [1, 2, 3, 10, 20, 100, 200, 300, 400], zoh: [7, 8] },
      0,
      {},
    );
    expect(step.sinkWrites.map((w) => w.stateIndex)).toEqual([0, 3, 5]);
  });
});

/* ---------------------------- 使能子系统守卫语义 ---------------------------- */

const GUARD = '\u0000sub';

function guardDecl(overrides: Partial<GuardDecl> = {}): GuardDecl {
  return {
    instanceId: 'sub',
    parentGuard: '',
    guard: GUARD,
    enableSource: { block: 'en', port: 'y' },
    statesWhenEnabling: 'hold',
    disabledOutput: 'hold',
    initialOutput: 0,
    outportSources: [],
    ...overrides,
  };
}

function guardedPlan(): ComputePlan {
  return {
    partition: 'discrete',
    period: 'T_min',
    rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
    flow: { unrolled: true, warnings: [] },
    sources: [
      { slot: 0, kind: 'input', id: 'en', name: 'en' },
      { slot: 1, kind: 'input', id: 'u', name: 'u' },
      { slot: 2, kind: 'unitdelay-state', id: 'sub/d1', name: 'y' },
    ],
    nodes: [
      { id: 'n0', op: 'add', in: [2, 1], out: 3, blockId: 'sub/add', guard: GUARD },
      { id: 'n1', op: 'identity', in: [3], out: 4, blockId: 'sub/out', guard: GUARD },
      { id: 'n2', op: 'identity', in: [1], out: 5 },
    ],
    slots: 6,
    outputs: [{ name: 'sub/y', slot: 4 }, { name: 'u', slot: 5 }],
    sinks: [{ name: 'sub/d1.next', slot: 3, kind: 'unitdelay', blockId: 'sub/d1', guard: GUARD } as Sink & { guard?: string }],
    constants: {},
    guards: [guardDecl()],
  };
}

const GUARD_LAYOUT: StateLayout = {
  continuous: [],
  discrete: [{ id: 'sub/d1', blockId: 'sub/d1', index: 0, slot: 2 }],
  zoh: [],
};

describe('使能子系统：解释执行器守卫语义', () => {
  it('禁用步跳过受控节点与 sink 写回；hold 输出与上拍 v[]；步末提交 prevActive', () => {
    const interp = createInterpreter(guardedPlan(), { stateLayout: GUARD_LAYOUT, initialValues: { 'sub/d1': 7 } });
    let snap: StateSnapshot = { continuous: [], discrete: [9], zoh: [] };

    const s1 = interp.step(snap, 0, { en: 0, u: 1 });
    expect(s1.outputs).toEqual({ 'sub/y': 0, u: 1 });
    expect(s1.sinkWrites).toEqual([]);
    expect(s1.state.discrete).toEqual([9]);
    expect(guardMetaOf(s1.slots)?.guardActive).toEqual({ [GUARD]: false });
    expect((s1.state as { guardPrevActive?: Record<string, boolean> }).guardPrevActive)
      .toEqual({ [GUARD]: false });
    snap = s1.state;

    const s2 = interp.step(snap, 1, { en: 1, u: 2 });
    expect(s2.outputs).toEqual({ 'sub/y': 11, u: 2 });
    expect(s2.sinkWrites.map((w) => w.value)).toEqual([11]);
    expect(s2.state.discrete).toEqual([11]);
    expect(guardMetaOf(s2.slots)?.guardActive).toEqual({ [GUARD]: true });
    snap = s2.state;

    // 再次禁用：跳过 n0/n1 与 sink，sub/y 保持上拍 11
    const s3 = interp.step(snap, 2, { en: 0, u: 100 });
    expect(s3.outputs).toEqual({ 'sub/y': 11, u: 100 });
    expect(s3.sinkWrites).toEqual([]);
    expect(s3.state.discrete).toEqual([11]);
    expect(snap.discrete).toEqual([11]); // 输入快照不被污染
    expect((s3.state as { guardPrevSlots?: readonly number[] }).guardPrevSlots?.[4]).toBe(11);
  });

  it('statesWhenEnabling=reset 在上升沿重置 x0；disabledOutput=reset 在禁用步写 initialOutput', () => {
    const plan = guardedPlan();
    plan.guards = [guardDecl({
      statesWhenEnabling: 'reset',
      disabledOutput: 'reset',
      initialOutput: -5,
      outportSources: [{ name: 'y', source: { block: 'sub/out', port: 'y' }, initialOutput: -5 }],
    })];
    const interp = createInterpreter(plan, { stateLayout: GUARD_LAYOUT, initialValues: { 'sub/d1': 7 } });
    let snap: StateSnapshot = { continuous: [], discrete: [42], zoh: [] };

    // 首次激活：d1 由 42 重置为 x0=7，再计算 7+0=7
    const s1 = interp.step(snap, 0, { en: 1, u: 0 });
    expect(guardMetaOf(s1.slots)?.guardResets).toEqual([
      { group: 'discrete', index: 0, value: 7, slot: 2 },
    ]);
    expect(s1.outputs).toEqual({ 'sub/y': 7, u: 0 });
    expect(s1.state.discrete).toEqual([7]);
    snap = s1.state;

    // 禁用步：受控节点跳过，输出回到 initialOutput=-5，状态保持 7
    const s2 = interp.step(snap, 1, { en: 0, u: 100 });
    expect(s2.outputs).toEqual({ 'sub/y': -5, u: 100 });
    expect(s2.sinkWrites).toEqual([]);
    expect(s2.state.discrete).toEqual([7]);
    expect(guardMetaOf(s2.slots)?.guardActive).toEqual({ [GUARD]: false });
    snap = s2.state;

    // 再次激活：人为改动状态为 99，验证上升沿再次重置为 7
    const s3 = interp.step({ ...snap, discrete: [99] }, 2, { en: 1, u: 0 });
    expect(s3.outputs).toEqual({ 'sub/y': 7, u: 0 });
    expect(s3.state.discrete).toEqual([7]);
  });

  it('父守卫非活动时子守卫自动非活动，并使能依赖受控块时给出 E_ENABLE_DEPENDENCY 诊断', () => {
    const inner = '\u0000sub\u0000inner';
    const other = '\u0000other';
    const plan: ComputePlan & { guardBindings?: Array<{ guard: string; enable?: number }> } = {
      partition: 'discrete',
      period: 'T_min',
      rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
      flow: { unrolled: true, warnings: [] },
      sources: [
        { slot: 0, kind: 'input', id: 'en', name: 'en' },
        { slot: 1, kind: 'input', id: 'otherEn', name: 'otherEn' },
        { slot: 2, kind: 'input', id: 'flag', name: 'flag' },
      ],
      nodes: [
        { id: 'n0', op: 'identity', in: [2], out: 3, blockId: 'other/mid', guard: other },
        { id: 'n1', op: 'identity', in: [3], out: 4, blockId: 'sub/inner/y', guard: inner },
        { id: 'n2', op: 'identity', in: [0], out: 5 },
      ],
      slots: 6,
      outputs: [{ name: 'sub/inner/y', slot: 4 }],
      sinks: [],
      constants: {},
      guards: [
        guardDecl(),
        guardDecl({ instanceId: 'other', guard: other, enableSource: { block: 'otherEn', port: 'y' } }),
        guardDecl({
          instanceId: 'inner', parentGuard: GUARD, guard: inner,
          enableSource: { block: 'other/mid', port: 'y' },
        }),
      ],
      guardBindings: [{ guard: inner, enable: 3 }],
    };
    const interp = createInterpreter(plan, { stateLayout: { continuous: [], discrete: [], zoh: [] } });
    const snap: StateSnapshot = { continuous: [], discrete: [], zoh: [] };
    // en=0 → 父守卫非活动 → 子守卫必然非活动
    const s0 = interp.step(snap, 0, { en: 0, otherEn: 1, flag: 1 });
    expect(guardMetaOf(s0.slots)?.guardActive?.[inner]).toBe(false);

    // en=1、otherEn=0 → n0 被跳过，子守卫的使能源来自受控块 → 诊断 E_ENABLE_DEPENDENCY
    const s1 = interp.step(snap, 1, { en: 1, otherEn: 0, flag: 1 });
    expect(guardMetaOf(s1.slots)?.guardActive).toEqual({ [GUARD]: true, [other]: false, [inner]: false });
    expect(s1.guardDiagnostics?.some((d) => d.includes('E_ENABLE_DEPENDENCY'))).toBe(true);

    // otherEn=1 → n0 产出 1，子守卫随之活动
    const s2 = interp.step(snap, 2, { en: 1, otherEn: 1, flag: 1 });
    expect(guardMetaOf(s2.slots)?.guardActive?.[inner]).toBe(true);
    expect(s2.outputs).toEqual({ 'sub/inner/y': 1 });
  });
});

/**
 * T08 单测：全部输入为构造的分区 / DAG fixture，不依赖 T06 / T07 实现。
 * 覆盖：拓扑序、活跃区间 slot 压缩、sinks 写回保护、固定求值顺序、Schema 字段级校验。
 */
import { describe, expect, it } from 'vitest';
import { createValidator } from '@ode/contracts';
import { FUNCTION_SPEC_IDS } from '../../blockspecs/src/functions';
import type {
  Edge,
  Elaborated,
  GuardDecl,
  OpNode,
  RateInfo,
  Semantic,
  StateNode,
} from '@ode/contracts';
import { compile } from './index';
import {
  computeLastUse,
  executionSequence,
  linearScanSlots,
  makePlan,
  planNodeKind,
  topologicalSort,
  type PlanGraph,
} from './plan';

const RATE: RateInfo = {
  h: 0.01,
  T_min: 0.02,
  k_min: 2,
  rateGroups: [
    { period: 'T_min', k: 2, m: 1, tasks: ['fast'] },
    { period: '2*T_min', k: 4, m: 2, tasks: ['slow'] },
  ],
  assignments: [],
  signalPeriods: {},
  diagnostics: [],
};

const S: StateNode[] = [
  { id: 's_int', kind: 'integrator', blockId: 'b1', port: 'y', period: 'continuous' },
  { id: 's_z1', kind: 'unitdelay', blockId: 'b4', port: 'y', period: 'T_min' },
  { id: 's_zoh', kind: 'zoh', blockId: 'b3', port: 'y', period: 'T_min' },
];

const F: OpNode[] = [
  { id: 'n0', op: 'gain', in: ['s_z1', 'const.kp'], out: 'a', period: 'T_min', kind: 'operator', blockId: 'c0' },
  { id: 'n1', op: 'add', in: ['a', 's_zoh'], out: 'b', period: 'T_min', kind: 'operator', blockId: 'c1' },
  { id: 'n2', op: 'sat', in: ['b', 'const.lim'], out: 'c', period: 'T_min', kind: 'operator', blockId: 'c2' },
  { id: 'n3', op: 'gain', in: ['c', 'const.k2'], out: 'd', period: 'T_min', kind: 'operator', blockId: 'c3' },
  { id: 'n4', op: 'mul', in: ['a', 'd'], out: 'y', period: 'T_min', kind: 'operator', blockId: 'c4' },
  { id: 'cn0', op: 'add', in: ['s_int', 'const.kp'], out: 'dx', period: 'continuous', kind: 'operator', blockId: 'c5' },
];

const E: Edge[] = [
  { id: 'e0', from: { id: 's_z1', port: 'y' }, to: { id: 'n0', port: 'u' }, period: 'T_min' },
  { id: 'e1', from: { id: 'a' }, to: { id: 'n1', port: 'u' }, period: 'T_min', signal: 'a' },
  { id: 'e2', from: { id: 'b' }, to: { id: 'n2', port: 'u' }, period: 'T_min', signal: 'b' },
  { id: 'e3', from: { id: 'c' }, to: { id: 'n3', port: 'u' }, period: 'T_min', signal: 'c' },
  { id: 'e4', from: { id: 'd' }, to: { id: 'b4', port: 'u' }, period: 'T_min', signal: 'd' },
  { id: 'e5', from: { id: 'a' }, to: { id: 'n4', port: 'u' }, period: 'T_min' },
  { id: 'e6', from: { id: 'd' }, to: { id: 'n4', port: 'v' }, period: 'T_min' },
  { id: 'e7', from: { id: 's_zoh', port: 'y' }, to: { id: 'n1', port: 'v' }, period: 'T_min' },
  { id: 'e8', from: { id: 's_int', port: 'y' }, to: { id: 'cn0', port: 'u' }, period: 'continuous' },
];

function fixture(): PlanGraph {
  return {
    S: S.map((s) => ({ ...s })),
    F: F.map((f) => ({ ...f, in: [...f.in] })),
    E: E.map((e) => ({ ...e, from: { ...e.from }, to: { ...e.to } })),
    constants: { kp: 0.4, lim: 1, k2: 0.5 },
    outputs: [{ name: 'y' }, { name: 'ref' }],
    inputs: [{ name: 'ref', type: 'real', default: 1, tunable: true }],
    probes: [{ id: 'p1', name: 'zoh', signal: 's_zoh' }],
    solverConfig: { type: 'fixed-step-euler', h: 0.01 },
    initialValues: { s_z1: 0.25 },
  } as PlanGraph;
}

/** fixture 的显式依赖（node id → 依赖的 node id） */
const DEPS: Record<string, string[]> = {
  n0: [], n1: ['n0'], n2: ['n1'], n3: ['n2'], n4: ['n0', 'n3'], cn0: [],
};

describe('T08 拓扑排序', () => {
  it('稳定 Kahn 排序满足全部依赖且顺序可复现', () => {
    const shuffled = ['n4', 'n2', 'cn0', 'n0', 'n3', 'n1'].map((id) => ({ id }));
    const r = topologicalSort(shuffled, (n) => DEPS[n.id] ?? []);
    expect(r.cyclic).toEqual([]);
    const pos = new Map(r.ordered.map((n, i) => [n.id, i]));
    for (const [id, deps] of Object.entries(DEPS)) {
      for (const d of deps) expect(pos.get(d)!).toBeLessThan(pos.get(id)!);
    }
    expect(topologicalSort(shuffled, (n) => DEPS[n.id] ?? []).ordered.map((n) => n.id))
      .toEqual(r.ordered.map((n) => n.id));
  });

  it('makePlan 的 nodes 线性序满足所有依赖', () => {
    const { plans } = makePlan(fixture() as Elaborated, RATE);
    for (const plan of [plans.continuous, plans.discrete]) {
      const pos = new Map(plan.nodes.map((n, i) => [n.id, i]));
      for (const node of plan.nodes) {
        for (const dep of DEPS[node.id] ?? []) {
          if (pos.has(dep)) expect(pos.get(dep)!).toBeLessThan(pos.get(node.id)!);
        }
      }
    }
    expect(plans.discrete.nodes.map((n) => n.id)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
    expect(plans.continuous.nodes.map((n) => n.id)).toEqual(['cn0']);
  });

  it('组合环报 E_LOOP_NO_STATE 且仍产出可定位诊断', () => {
    const g = fixture();
    g.F.push({ id: 'cyc0', op: 'add', in: ['cyc1'], out: 'q0', period: 'T_min', kind: 'operator' });
    g.F.push({ id: 'cyc1', op: 'add', in: ['q0'], out: 'q1', period: 'T_min', kind: 'operator' });
    const { diagnostics, plans } = makePlan(g as Elaborated, RATE);
    expect(diagnostics.some((d) => d.code === 'E_LOOP_NO_STATE')).toBe(true);
    const loop = diagnostics.find((d) => d.code === 'E_LOOP_NO_STATE');
    expect(loop?.origin?.nodeId).toMatch(/cyc/);
    expect(plans.discrete.nodes.length).toBe(7);
  });
});

describe('T08 活跃区间与 slot 压缩', () => {
  it('last_use 计入 nodes.in / outputs / sinks；线性扫描复用不重叠区间', () => {
    const ordered = [
      { id: 'a', in: [] as (number | string)[] },
      { id: 'b', in: ['a'] },
      { id: 'c', in: ['b'] },
    ];
    const last = computeLastUse(ordered, (t) => ({ kind: 'node', id: String(t) }) as never);
    expect(last.get('a')).toBe(1);
    expect(last.get('b')).toBe(2);
    const tail = computeLastUse(ordered, (t) => ({ kind: 'node', id: String(t) }) as never, ['c']);
    expect(tail.get('c')).toBe(3); // outputs / sinks 在 nodes 之后消费
    const assign = linearScanSlots(ordered, tail, 2);
    expect(assign.slotById.get('a')).toBe(2);
    expect(assign.slotById.get('b')).toBe(3);
    expect(assign.slotById.get('c')).toBe(2); // a 在 i=1 后消亡，槽位 2 复用
    expect(assign.slots).toBe(4);
  });

  it('slots < 连线数，且中间值槽位被实际复用', () => {
    const { plans } = makePlan(fixture() as Elaborated, RATE);
    const d = plans.discrete;
    expect(d.slots).toBeLessThan(E.length);
    const reusable = d.nodes.map((n) => n.out);
    expect(new Set(reusable).size).toBeLessThan(reusable.length);
    expect(d.slots).toBe(Math.max(...reusable) + 1);
    for (const n of d.nodes) expect(n.in.every((o) => typeof o !== 'number' || o < d.slots)).toBe(true);
  });

  it('sources 固定槽位不参与复用；ZOH 锁存值与 1/z 状态各占独立固定槽位', () => {
    const { plans } = makePlan(fixture() as Elaborated, RATE);
    const d = plans.discrete;
    const fixed = d.sources.map((s) => s.slot);
    expect(new Set(fixed).size).toBe(fixed.length);
    for (const n of d.nodes) expect(fixed).not.toContain(n.out);
    const zoh = d.sources.find((s) => s.kind === 'zoh-latch');
    const delay = d.sources.find((s) => s.kind === 'unitdelay-state');
    const integ = d.sources.find((s) => s.kind === 'integrator-state');
    expect(zoh?.slot).not.toBe(delay?.slot);
    expect(delay?.slot).not.toBe(integ?.slot);
    expect(zoh?.id).toBe('s_zoh');
    expect(delay?.id).toBe('s_z1');
  });

  it('写回值在被 sinks 消费前不被复用；sinks 仅 unitdelay', () => {
    const { plans } = makePlan(fixture() as Elaborated, RATE);
    const d = plans.discrete;
    expect(d.sinks.length).toBeGreaterThan(0);
    expect(d.sinks.every((s) => s.kind === 'unitdelay')).toBe(true);
    for (const sink of d.sinks) {
      expect(sink.slot).toBeLessThan(d.slots);
      const producers = d.nodes.map((n, i) => ({ n, i })).filter(({ n }) => n.out === sink.slot);
      expect(producers.length).toBeGreaterThan(0);
      const lastProducer = Math.max(...producers.map(({ i }) => i));
      // sinks 在整张 DAG 求值之后统一写回：生产者之后不得有任何节点复用该槽位
      for (const { n, i } of producers) {
        if (i > lastProducer) expect.fail('unreachable');
      }
      for (let i = lastProducer + 1; i < d.nodes.length; i += 1) {
        expect(d.nodes[i].out).not.toBe(sink.slot);
      }
    }
    expect(d.sinks[0].name).toBe('b4.next');
    expect(d.sinks[0].blockId).toBe('b4');
  });
});

describe('T08 固定求值顺序与字段级契约', () => {
  it('nodes → sinks → outputs 顺序固定（环形 1/z 无同拍穿透）', () => {
    const { plans } = makePlan(fixture() as Elaborated, RATE);
    const phases = executionSequence(plans.discrete);
    expect(phases[0]).toBe('boundary-latch');
    const firstSink = phases.indexOf('sinks');
    const firstOutput = phases.indexOf('outputs');
    const lastNode = phases.lastIndexOf('nodes');
    expect(lastNode).toBeLessThan(firstSink);
    expect(firstSink).toBeLessThan(firstOutput);
    expect(phases.filter((p) => p === 'nodes')).toHaveLength(plans.discrete.nodes.length);
    expect(phases.filter((p) => p === 'sinks')).toHaveLength(plans.discrete.sinks.length);
    expect(phases.filter((p) => p === 'outputs')).toHaveLength(plans.discrete.outputs.length);
    // 状态写回不在 nodes 表中：sinks 与 outputs 是独立阶段
    expect(plans.discrete.nodes.some((n) => n.op === 'unitdelay')).toBe(false);
  });

  it('ComputePlan 通过 03 号 2.6 字段级 Schema 校验', () => {
    const validate = createValidator('ComputePlan');
    const { plans, executable } = makePlan(fixture() as Elaborated, RATE);
    for (const plan of [plans.continuous, plans.discrete]) {
      const report = validate(plan as unknown);
      expect(report.errors).toEqual([]);
      expect(report.valid).toBe(true);
    }
    const execReport = createValidator('ExecutablePlan')(executable as unknown);
    expect(execReport.errors).toEqual([]);
    expect(execReport.valid).toBe(true);
  });

  it('字段齐全：partition/period/rateGroups/flow/sources/nodes/slots/outputs/sinks/constants', () => {
    const { plans, executable } = makePlan(fixture() as Elaborated, RATE);
    const d = plans.discrete;
    expect(d.partition).toBe('discrete');
    expect(plans.continuous.partition).toBe('continuous');
    expect(plans.continuous.period).toBe('continuous');
    expect(d.period).toBe('T_min');
    expect(d.rateGroups.map((r) => r.k)).toEqual([2, 4]);
    expect(d.flow.unrolled).toBe(true);
    expect(d.flow.warnings).toEqual([]);
    expect(d.constants).toEqual({ kp: 0.4, lim: 1, k2: 0.5 });
    expect(d.nodes[0].in).toContain('const.kp');
    expect(d.outputs.map((o) => o.name)).toEqual(['y', 'ref']);
    expect(planNodeKind({ op: 'general-for', kind: 'statement' })).toBe('general-for');

    expect(executable.tick.h).toBe(0.01);
    expect(executable.tick.k_min).toBe(2);
    expect(executable.tick.rateGroups).toHaveLength(2);
    expect(executable.stateLayout.continuous.map((e) => e.id)).toEqual(['s_int']);
    expect(executable.stateLayout.discrete.map((e) => e.id)).toEqual(['s_z1']);
    expect(executable.stateLayout.zoh.map((e) => e.id)).toEqual(['s_zoh']);
    expect(executable.initialValues.s_z1).toBe(0.25);
    expect(executable.initialValues.s_zoh).toBe(0);
    expect(executable.inputSources.ref?.slot).toBeDefined();
    expect(executable.inputSources.ref?.tunable).toBe(true);
    expect(executable.probes[0].slot).toBe(executable.stateLayout.zoh[0].slot);
    expect(executable.solverConfig.type).toBe('fixed-step-euler');
    expect(executable.discretePlan).toBe(d);
    expect(executable.continuousPlan).toBe(plans.continuous);
  });
});

describe('T08 不可展开流程与分区输入', () => {
  it('分支 / 定界循环语句序列按拓扑序进入 nodes', () => {
    expect(planNodeKind({ op: 'if_else', kind: 'statement' })).toBe('if');
    expect(planNodeKind({ op: 'bounded-for', kind: 'statement' })).toBe('bounded-for');
    expect(planNodeKind({ op: 'return', kind: 'statement' })).toBe('return');
    const g = fixture();
    g.F.push({ id: 'br0', op: 'if_else', in: ['d'], out: 'sel', period: 'T_min', kind: 'statement' });
    g.F.push({ id: 'fr0', op: 'bounded-for', in: ['sel'], out: 'acc', period: 'T_min', kind: 'statement' });
    const d = makePlan(g as Elaborated, RATE).plans.discrete;
    const pos = new Map(d.nodes.map((n, i) => [n.id, i]));
    expect(pos.get('n3')!).toBeLessThan(pos.get('br0')!);
    expect(pos.get('br0')!).toBeLessThan(pos.get('fr0')!);
    expect(d.nodes.find((n) => n.id === 'br0')?.kind).toBe('if');
    expect(d.nodes.find((n) => n.id === 'fr0')?.kind).toBe('bounded-for');
    expect(createValidator('ComputePlan')(d as unknown).valid).toBe(true);
  });

  it('W_DYNAMIC_FLOW 按循环体单次最坏情况复用固定槽位', () => {
    const g = fixture();
    g.flowWarnings = ['W_DYNAMIC_FLOW'];
    g.maxLoopBodySlots = 2;
    g.F.push({ id: 'lp0', op: 'general-for', in: ['d'], out: 'lp_a', period: 'T_min', kind: 'statement' });
    g.F.push({ id: 'lp1', op: 'general-for', in: ['lp_a'], out: 'lp_b', period: 'T_min', kind: 'statement' });
    const { plans, diagnostics } = makePlan(g as Elaborated, RATE);
    const d = plans.discrete;
    expect(d.flow.unrolled).toBe(false);
    expect(d.flow.warnings).toContain('W_DYNAMIC_FLOW');
    expect(d.flow.maxLoopBodySlots).toBe(2);
    const loops = d.nodes.filter((n) => n.kind === 'general-for');
    expect(loops).toHaveLength(2);
    const reserved = [d.sources.length, d.sources.length + 1];
    expect(loops.every((n) => reserved.includes(n.out))).toBe(true);
    expect(d.slots).toBeLessThan(g.E.length + g.F.length);
    expect(diagnostics.every((x) => x.severity !== 'error')).toBe(true);
  });

  it('显式 partitions 作为分区输入时仍满足全部不变式', () => {
    const g = fixture();
    g.partitions = [
      {
        id: 'p-c', kind: 'continuous', nodes: [g.F[5]], edges: [g.E[8]], roots: [],
        legalSources: ['s_int'], period: 'continuous', diagnostics: [],
      },
      {
        id: 'p-d', kind: 'discrete', nodes: g.F.slice(0, 5), edges: g.E.slice(0, 8),
        roots: [{ id: 'b4', port: 'u' }], legalSources: ['s_z1', 's_zoh'],
        period: 'T_min', rateGroup: { period: 'T_min', k: 2 }, diagnostics: [],
      },
    ];
    const { plans } = makePlan(g as Elaborated, RATE);
    expect(plans.continuous.nodes.map((n) => n.id)).toEqual(['cn0']);
    expect(plans.discrete.nodes.map((n) => n.id)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
    expect(plans.discrete.slots).toBeLessThan(8);
    expect(plans.discrete.sinks).toHaveLength(1);
    expect(createValidator('ComputePlan')(plans.discrete as unknown).valid).toBe(true);
  });
});

/* ------------------------- R1 编排层修复回归 ------------------------- */

/** 与 T06/T07 产物同型：F 只含伪常量，真实算子与边表都在 partitions 里 */
const edge = (
  id: string,
  from: string,
  fromPort: string | undefined,
  to: string,
  toPort: string | undefined,
  period: string,
  signal?: string,
): Edge => ({
  id,
  from: fromPort === undefined ? { id: from } : { id: from, port: fromPort },
  to: toPort === undefined ? { id: to } : { id: to, port: toPort },
  period,
  ...(signal !== undefined ? { signal } : {}),
});

const op = (id: string, name: string, inputs: string[], period: string, blockId: string): OpNode => ({
  id, op: name, in: inputs, out: id, period, kind: 'operator', blockId,
});
const pseudo = (id: string, name: string): OpNode => ({
  id, op: name, in: [], out: id, period: 'continuous', kind: 'constant',
});

/** 单 1/z + Compute 函数体（add/mul），带显式分区与别名边 */
function computePartitionGraph(): PlanGraph {
  const S: StateNode[] = [
    { id: 'd1:y', kind: 'unitdelay', blockId: 'd1', port: 'y', period: 'T_min' },
  ];
  const k = pseudo('@const:k', 'constant');
  const two = pseudo('@lit:2', 'literal');
  const input = { id: '@input:ref', op: 'input', in: [], out: '@input:ref', period: 'continuous', kind: 'input' } as OpNode;
  const add = op('c1:op0', 'add', ['c1:u', '@const:k'], 'T_min', 'c1');
  const mul = op('c1:op4', 'mul', ['c1:local:t', '@lit:2'], 'T_min', 'c1');
  const E: Edge[] = [
    edge('e0', 'c1', 'y', 'd1', 'u', 'T_min'),
    edge('e1', 'd1', 'y', 'c1', 'u', 'T_min'),
    edge('gen:c1:1', 'c1', 'u', 'c1', 'op0', 'T_min'),
    edge('gen:c1:2', '@const', 'k', 'c1', 'op0', 'T_min'),
    edge('gen:c1:3', 'c1', 'op0', 'c1', 'local:t', 'T_min'),
    edge('gen:c1:5', 'c1', 'local:t', 'c1', 'op4', 'T_min'),
    edge('gen:c1:6', '@lit', '2', 'c1', 'op4', 'T_min'),
    edge('gen:c1:7', 'c1', 'op4', 'c1', 'local:y', 'T_min'),
    edge('gen:c1:8', 'c1', 'local:y', 'c1', 'y', 'T_min'),
  ];
  return {
    S, F: [k, two, input], E,
    constants: { k: 2 },
    outputs: [{ name: 'y' }],
    inputs: [{ name: 'ref', type: 'real', default: 1, tunable: true }],
    probes: [{ id: 'p1', name: 'feedback', signal: 'l1' }],
    solverConfig: { type: 'fixed-step-euler', h: 0.01 },
    partitions: [
      {
        id: 'continuous', kind: 'continuous', nodes: [], edges: [], roots: [],
        legalSources: [], period: 'continuous', diagnostics: [],
      },
      {
        id: 'discrete', kind: 'discrete', nodes: [k, two, add, mul], edges: E,
        roots: [{ id: 'd1', port: 'u' }], legalSources: ['@const:k', '@lit:2', 'd1:y'],
        period: 'T_min', diagnostics: [],
      },
    ],
  } as PlanGraph;
}

/** 1/s + ZOH + 2×1/z + 2×Compute，含连续 roots 与跨分区边 */
function mixedPartitionGraph(): PlanGraph {
  const S: StateNode[] = [
    { id: 'd1:y', kind: 'unitdelay', blockId: 'd1', port: 'y', period: '2*T_min' },
    { id: 'd2:y', kind: 'unitdelay', blockId: 'd2', port: 'y', period: '2*T_min' },
    { id: 'i1:y', kind: 'integrator', blockId: 'i1', port: 'y', period: 'continuous' },
    { id: 'z1:y', kind: 'zoh', blockId: 'z1', port: 'y', period: 'T_min' },
  ];
  const half = pseudo('@lit:0.5', 'literal');
  const one = pseudo('@lit:1', 'literal');
  const neg = op('cc:op0', '-', ['@lit:0.5'], 'continuous', 'cc');
  const mul = op('cc:op2', 'mul', ['cc:u', 'cc:op0'], 'continuous', 'cc');
  const add = op('c1:op0', 'add', ['c1:u', '@lit:1'], 'T_min', 'c1');
  const cEdges: Edge[] = [
    edge('e1', 'cc', 'y', 'i1', 'dx', 'continuous'),
    edge('e4', 'i1', 'y', 'cc', 'u', 'continuous'),
    edge('e5', 'i1', 'y', 'z1', 'u', 'continuous'),
    edge('gen:cc:1', '@lit', '0.5', 'cc', 'op0', 'continuous'),
    edge('gen:cc:3', 'cc', 'u', 'cc', 'op2', 'continuous'),
    edge('gen:cc:4', 'cc', 'op0', 'cc', 'op2', 'continuous'),
    edge('gen:cc:5', 'cc', 'op2', 'cc', 'y', 'continuous'),
  ];
  const dEdges: Edge[] = [
    edge('e0', 'c1', 'y', 'd1', 'u', 'T_min'),
    edge('e2', 'd1', 'y', 'd2', 'u', '2*T_min'),
    edge('e3', 'd2', 'y', 'c1', 'u', '2*T_min', 'feedback'),
    edge('e6', 'z1', 'y', 'c1', 'u', 'T_min'),
    edge('gen:c1:1', 'c1', 'u', 'c1', 'op0', 'T_min'),
    edge('gen:c1:2', '@lit', '1', 'c1', 'op0', 'T_min'),
    edge('gen:c1:3', 'c1', 'op0', 'c1', 'y', 'T_min'),
  ];
  return {
    S, F: [half, one], E: [...cEdges, ...dEdges],
    constants: {}, outputs: [{ name: 'y' }], inputs: [],
    probes: [
      { id: 'p1', name: 'feedback', signal: 'feedback' },
      { id: 'p2', name: 'dx', signal: 'e1' },
    ],
    solverConfig: { type: 'fixed-step-euler', h: 0.01 },
    partitions: [
      {
        id: 'continuous', kind: 'continuous', nodes: [half, neg, mul], edges: cEdges,
        roots: [{ id: 'i1', port: 'dx' }, { id: 'z1', port: 'u' }],
        legalSources: ['@lit:0.5', 'i1:y'], period: 'continuous', diagnostics: [],
      },
      {
        id: 'discrete', kind: 'discrete', nodes: [one, add], edges: dEdges,
        roots: [{ id: 'd1', port: 'u' }, { id: 'd2', port: 'u' }],
        legalSources: ['@lit:1', 'd1:y', 'd2:y', 'z1:y'], period: 'T_min', diagnostics: [],
      },
    ],
  } as PlanGraph;
}

describe('R1 GAP-01 分区源/汇隔离', () => {
  it('continuous 不含 unitdelay-state 与 unitdelay 写回，discrete 不含 integrator-state', () => {
    const { plans, executable } = makePlan(mixedPartitionGraph() as Elaborated, RATE);
    expect(executable.continuousPlan.sources.filter((s) => s.kind === 'unitdelay-state')).toEqual([]);
    expect(executable.continuousPlan.sinks).toEqual([]);
    expect(plans.discrete.sources.filter((s) => s.kind === 'integrator-state')).toEqual([]);
    expect(plans.continuous.sources.map((s) => s.id)).toContain('i1:y');
    expect(plans.discrete.sources.filter((s) => s.kind === 'unitdelay-state').map((s) => s.id))
      .toEqual(['d1:y', 'd2:y']);
    // ZOH 锁存值按契约只作采样边界固定槽位，不是 unitdelay 写回
    expect(plans.discrete.sources.find((s) => s.id === 'z1:y')?.kind).toBe('zoh-latch');
    expect(plans.discrete.sinks.every((s) => s.kind === 'unitdelay')).toBe(true);
  });

  it('连续侧 roots 挂到显式 dx/zoh 命名输出，槽位指向真实节点输出与积分器源', () => {
    const { plans } = makePlan(mixedPartitionGraph() as Elaborated, RATE);
    const c = plans.continuous;
    const mul = c.nodes.find((n) => n.id === 'cc:op2');
    const integ = c.sources.find((s) => s.id === 'i1:y');
    expect(mul).toBeDefined();
    expect(c.outputs.find((o) => o.name === 'dx.i1:y')?.slot).toBe(mul!.out);
    expect(c.outputs.find((o) => o.name === 'dx.i1')?.slot).toBe(mul!.out);
    expect(c.outputs.find((o) => o.name === 'zoh.z1:y')?.slot).toBe(integ!.slot);
    expect(c.outputs.find((o) => o.name === 'y')?.slot).toBe(mul!.out);
  });
});

describe('R1 GAP-02 outputs/sinks 绑定真实节点输出', () => {
  it('output y 与 d1.next 都指向 mul 节点输出槽位，不回退同名状态源', () => {
    const { plans } = makePlan(computePartitionGraph() as Elaborated, RATE);
    const d = plans.discrete;
    const mul = d.nodes.find((n) => n.op === 'mul');
    const state = d.sources.find((s) => s.id === 'd1:y');
    expect(mul).toBeDefined();
    expect(d.outputs.find((o) => o.name === 'y')?.slot).toBe(mul!.out);
    expect(d.sinks.find((s) => s.name === 'd1.next')?.slot).toBe(mul!.out);
    expect(mul!.out).not.toBe(state!.slot);
    expect(d.outputs.find((o) => o.name === 'y')?.slot).not.toBe(0);
  });
});

describe('R1 GAP-03 nodes.op 仅 FunctionSpec.id', () => {
  it('constant/literal 伪节点不发射为 op 节点，操作数全部解析到槽位/字面量', () => {
    const { plans } = makePlan(computePartitionGraph() as Elaborated, RATE);
    const d = plans.discrete;
    expect(d.nodes.map((n) => n.op)).toEqual(['add', 'mul']);
    expect(d.nodes.every((n) => FUNCTION_SPEC_IDS.includes(n.op))).toBe(true);
    expect(d.nodes.some((n) => n.op === 'constant' || n.op === 'literal')).toBe(false);
    expect(d.constants).toEqual({ k: 2 });
    const add = d.nodes[0];
    const mul = d.nodes[1];
    expect(add.in).toEqual([0, 'lit:2']);
    expect(mul.in).toEqual([add.out, 'lit:2']);
    expect(d.nodes.every((n) => n.in.every((o) => typeof o === 'number' || o.startsWith('lit:') || o.startsWith('const.')))).toBe(true);
  });

  it('连续侧符号算子归一化为注册表算子，且节点 in 个数与 arity 一致', () => {
    const { plans } = makePlan(mixedPartitionGraph() as Elaborated, RATE);
    expect(plans.continuous.nodes.map((n) => n.op)).toEqual(['neg', 'mul']);
    expect(plans.continuous.nodes.every((n) => FUNCTION_SPEC_IDS.includes(n.op))).toBe(true);
    expect(plans.continuous.nodes.find((n) => n.op === 'neg')?.in).toEqual(['lit:0.5']);
    expect(createValidator('ComputePlan')(plans.continuous as unknown).valid).toBe(true);
  });
});

describe('R1 GAP-04 探针 edge.id → slot 与分区元数据', () => {
  it('edge.id / 原始线 id 都能绑定槽位，kind 与 partition 标出所属分区', () => {
    const { executable } = makePlan(computePartitionGraph() as Elaborated, RATE);
    const p = executable.probes[0];
    expect(p.slot).toBe(executable.stateLayout.discrete[0].slot);
    expect(p.kind).toBe('discrete');
  });

  it('离散反馈探针绑定 1/z 状态源，连续边探针标为 continuous 且绑定节点输出', () => {
    const { executable, plans } = makePlan(mixedPartitionGraph() as Elaborated, RATE);
    const feedback = executable.probes.find((p) => p.id === 'p1');
    const continuous = executable.probes.find((p) => p.id === 'p2');
    expect(feedback?.slot).toBe(plans.discrete.sources.find((s) => s.id === 'd2:y')?.slot);
    expect(feedback?.kind).toBe('discrete');
    expect((feedback as { partition?: string })?.partition).toBe('discrete');
    expect(continuous?.slot).toBe(plans.continuous.nodes.find((n) => n.id === 'cc:op2')?.out);
    expect(continuous?.kind).toBe('continuous');
    expect((continuous as { partition?: string })?.partition).toBe('continuous');
  });
});

describe('使能子系统：Guard 透传与节点归属', () => {
  const decl: GuardDecl = {
    instanceId: 'sub',
    parentGuard: '',
    guard: '\u0000sub',
    enableSource: { block: 'sub/__enable_inport__', port: 'y' },
    statesWhenEnabling: 'reset',
    disabledOutput: 'reset',
    initialOutput: 2.5,
    outportSources: [{ name: 'y_out', source: { block: 'sub/g', port: 'y' }, initialOutput: 2.5 }],
  };

  it('makePlan 从 PlanGraphExtras.guards 透传并给受控节点标注 guard；无 guard 时不设置任何字段', () => {
    const plain = makePlan(fixture() as Elaborated, RATE);
    expect((plain.plans.discrete as { guards?: unknown }).guards).toBeUndefined();
    expect((plain.plans.continuous as { guards?: unknown }).guards).toBeUndefined();
    expect((plain.executable as { guards?: unknown }).guards).toBeUndefined();
    expect(plain.plans.discrete.nodes.every((n) => (n as { guard?: string }).guard === undefined)).toBe(true);

    const g = fixture();
    g.F = g.F.map((f) => f.id === 'n1'
      ? ({ ...f, blockId: 'sub/g', guard: '\u0000sub' } as OpNode)
      : f);
    (g as PlanGraph).guards = [decl];
    const guarded = makePlan(g as Elaborated, RATE);
    expect((guarded.plans.discrete as { guards?: GuardDecl[] }).guards).toEqual([decl]);
    expect((guarded.plans.continuous as { guards?: GuardDecl[] }).guards).toEqual([decl]);
    expect((guarded.executable as { guards?: GuardDecl[] }).guards).toEqual([decl]);
    expect((guarded.plans.discrete.nodes.find((n) => n.id === 'n1') as { guard?: string })?.guard)
      .toBe('\u0000sub');
    expect((guarded.plans.discrete.nodes.find((n) => n.id === 'n0') as { guard?: string })?.guard)
      .toBeUndefined();
  });

  it('真实编译链路：FlattenedNode.guard 传播到 PlanNode.guard 且 guarded 域不含根层节点', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'en_src', type: 'Compute', params: { body: 'def f(en):\n    return en' } },
        { id: 'u_src', type: 'Constant', params: { value: 2 } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'obs', type: 'Observer', params: { name: 'obs' } },
        { id: 'obs_en', type: 'Observer', params: { name: 'obs_en' } },
      ],
      lines: [
        { id: 'r_obs_en', from: { block: 'en_src', port: 'y' }, to: { block: 'obs_en', port: 'u' } },
        { id: 'r_en', from: { block: 'en_src', port: 'y' }, to: { block: 'sub', port: 'en' } },
        { id: 'r_in', from: { block: 'u_src', port: 'y' }, to: { block: 'sub', port: 'in1' } },
        { id: 'r_out', from: { block: 'sub', port: 'y_out' }, to: { block: 'dst', port: 'u' } },
        { id: 'r_obs', from: { block: 'dst', port: 'y' }, to: { block: 'obs', port: 'u' } },
      ],
      boundaries: { inputs: [{ name: 'en', type: 'real', default: 0, tunable: true }], constants: {}, outputs: [{ name: 'y' }] },
      outputs: [{ name: 'y' }],
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 0.1 } },
      subsystems: {
        d1: {
          enable: { portName: 'en', statesWhenEnabling: 'reset', disabledOutput: 'reset', initialOutput: 2.5 },
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'z1', type: 'UnitDelay', params: { ts: 'default', x0: 0.25 } },
            { id: 'g', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
            { id: 'o1', type: 'Outport', params: { name: 'y_out' } },
          ],
          lines: [
            { id: 'l1', from: { block: 'i1', port: 'y' }, to: { block: 'z1', port: 'u' } },
            { id: 'l2', from: { block: 'z1', port: 'y' }, to: { block: 'g', port: 'u' } },
            { id: 'l3', from: { block: 'g', port: 'y' }, to: { block: 'o1', port: 'u' } },
          ],
        },
      },
    };
    const r = compile(semantic, { cache: false });
    expect(r.ok).toBe(true);
    const plan = r.plans!.discrete;
    const guards = (r.executable as { guards?: GuardDecl[] }).guards;
    expect(guards).toHaveLength(1);
    expect(guards![0].guard).toBe('\u0000sub');
    expect((plan as { guards?: GuardDecl[] }).guards).toEqual(guards);
    expect((r.plans!.continuous as { guards?: GuardDecl[] }).guards).toEqual(guards);
    const guarded = plan.nodes.filter((n) => (n as { guard?: string }).guard === '\u0000sub');
    expect(guarded.length).toBeGreaterThan(0);
    expect(guarded.every((n) => n.blockId?.startsWith('sub/'))).toBe(true);
    const bindings = (plan as { guardBindings?: Array<{ guard: string; enable?: number | string }> }).guardBindings;
    expect(bindings?.[0]?.guard).toBe('\u0000sub');
    expect(bindings?.[0]?.enable).toBe(1); // 优化器折叠 identity 后，使能信号落在边界输入 en 的固定源槽位 1
  });
});

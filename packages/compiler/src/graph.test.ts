/**
 * T06 自检：全部输入为手工构造的 T00 冻结 IR fixture，不依赖 T03/T04/T05 实现。
 * 覆盖：组合环、经状态元件的合法环、离散引用连续、多个 1/z 首尾相接、
 *       Goto/From 展平后与表达式展开后的 C1/C2、诊断 origin 定位、Partition 合法源。
 */
import { describe, expect, it } from 'vitest';
import {
  buildGraph,
  findCyclesWithoutState,
  findOperatorCycles,
  reverseClosure,
} from './graph';
import { DIAGNOSTIC_CODES } from '../../contracts/src/index';
import type {
  BodyIRMap,
  Edge,
  FlattenedModel,
  FlattenedNode,
  FunctionBodyIR,
  IRExpr,
  InputDecl,
  Period,
  RateInfo,
} from '@ode/contracts';

/* ------------------------------- fixture 构造 ------------------------------- */

function node(
  id: string,
  type: FlattenedNode['type'],
  inputs: string[] = ['u'],
  outputs: string[] = ['y'],
  params: Record<string, unknown> = {},
  period?: Period,
): FlattenedNode {
  return { id, type, params, inputs, outputs, ...(period ? { period } : {}) };
}

function edge(
  id: string,
  from: [string, string],
  to: [string, string],
  period: Period = 'T_min',
  signal?: string,
): Edge {
  return {
    id,
    from: { id: from[0], port: from[1] },
    to: { id: to[0], port: to[1] },
    period,
    ...(signal ? { signal } : {}),
  };
}

function rate(overrides: Partial<RateInfo> = {}): RateInfo {
  return {
    h: 0.1,
    T_min: 0.1,
    k_min: 1,
    rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
    assignments: [],
    signalPeriods: {},
    diagnostics: [],
    ...overrides,
  };
}

function model(
  nodes: FlattenedNode[],
  edges: Edge[],
  opts: {
    inputs?: InputDecl[];
    constants?: Record<string, number>;
    outputs?: string[];
    gotoTags?: Record<string, string>;
  } = {},
): FlattenedModel {
  const outputs = (opts.outputs ?? []).map((name) => ({ name }));
  return {
    nodes,
    edges,
    boundaries: {
      inputs: opts.inputs ?? [],
      constants: opts.constants ?? {},
      outputs,
    },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    constants: opts.constants ?? {},
    outputs,
    gotoTags: opts.gotoTags ?? {},
    blockOrder: nodes.map((n) => n.id).sort(),
    lineOrder: edges.map((e) => e.id).sort(),
  };
}

const inp = (port: string): IRExpr => ({ kind: 'input', port });
const lit = (value: number): IRExpr => ({ kind: 'literal', value });
const bin = (op: string, left: IRExpr, right: IRExpr): IRExpr => ({ kind: 'binary', op, left, right });

function body(
  blockId: string,
  inputs: string[],
  outputs: string[],
  statements: FunctionBodyIR['statements'],
  extra: Partial<FunctionBodyIR> = {},
): FunctionBodyIR {
  return {
    blockId,
    inputs,
    outputs,
    statements,
    operators: ['+'],
    constants: {},
    unrolled: true,
    warnings: [],
    ...extra,
  };
}

function simpleBody(blockId: string, inputs: string[], outputs: string[]): FunctionBodyIR {
  const first = inp(inputs[0] ?? 'u');
  const expr = inputs.slice(1).reduce<IRExpr>((acc, p) => bin('+', acc, inp(p)), first);
  return body(blockId, inputs, outputs, [{ kind: 'return', values: [expr] }]);
}

const codes = (ds: readonly { code: string }[]): string[] => ds.map((d) => d.code);
const stateKeys = (g: NonNullable<ReturnType<typeof buildGraph>['graph']>): Set<string> =>
  new Set(g.S.map((s) => s.id));
const opIds = (g: NonNullable<ReturnType<typeof buildGraph>['graph']>): Set<string> =>
  new Set(g.F.filter((f) => f.kind === 'operator' || f.kind === 'statement').map((f) => f.id));

/* --------------------------------- 用例 ----------------------------------- */

describe('T06 C1/C2：组合环', () => {
  it('两个 Compute 直接首尾相接（无 bodyIR）报 E_LOOP_NO_STATE 且 origin 可定位', () => {
    const flat = model([node('A', 'Compute'), node('B', 'Compute')], [
      edge('e1', ['A', 'y'], ['B', 'u']),
      edge('e2', ['B', 'y'], ['A', 'u']),
    ]);
    const r = buildGraph(flat, {}, rate());
    expect(r.ok).toBe(false);
    expect(codes(r.diagnostics)).toContain(DIAGNOSTIC_CODES.E_LOOP_NO_STATE);
    const d = r.diagnostics.find((x) => x.code === DIAGNOSTIC_CODES.E_LOOP_NO_STATE);
    expect(d?.origin?.blockId).toBeTruthy();
    expect(d?.origin?.port).toBeTruthy();
    expect(d?.origin?.lineId).toBeTruthy();
    expect(d?.path).toMatch(/^\/semantic\/lines\//);
    const g = r.graph!;
    expect(findCyclesWithoutState(g.E, stateKeys(g)).length).toBeGreaterThan(0); // C2
    expect(findOperatorCycles(g.E, opIds(g), stateKeys(g)).length).toBeGreaterThan(0); // C1
  });

  it('表达式展开后的组合环同样被 C1/C2 拒绝', () => {
    const flat = model([node('A', 'Compute'), node('B', 'Compute')], [
      edge('e1', ['A', 'y'], ['B', 'u']),
      edge('e2', ['B', 'y'], ['A', 'u']),
    ]);
    const bodies: BodyIRMap = {
      A: simpleBody('A', ['u'], ['y']),
      B: simpleBody('B', ['u'], ['y']),
    };
    const r = buildGraph(flat, bodies, rate());
    expect(r.ok).toBe(false);
    expect(codes(r.diagnostics)).toContain(DIAGNOSTIC_CODES.E_LOOP_NO_STATE);
    expect(codes(r.diagnostics)).not.toContain(DIAGNOSTIC_CODES.E_DISCRETE_SRC);
    expect(r.graph!.F.every((f) => f.period !== '')).toBe(true);
    expect(r.graph!.E.every((e) => typeof e.period === 'string' && e.period.length > 0)).toBe(true);
  });
});

describe('T06 C1/C2：经状态元件的合法环', () => {
  it('Integrator 打断的连续反馈环合法', () => {
    const flat = model([node('I1', 'Integrator', ['dx'], ['y'], { x0: 0 }), node('C', 'Compute')], [
      edge('e1', ['I1', 'y'], ['C', 'u']),
      edge('e2', ['C', 'y'], ['I1', 'dx'], 'continuous'),
    ]);
    const r = buildGraph(flat, { C: simpleBody('C', ['u'], ['y']) }, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toEqual([]);
    const g = r.graph!;
    expect(g.S.map((s) => s.kind)).toEqual(['integrator']);
    expect(findCyclesWithoutState(g.E, stateKeys(g))).toEqual([]);
    expect(findOperatorCycles(g.E, opIds(g), stateKeys(g))).toEqual([]);
    expect(g.E.some((e) => e.kind === 'state')).toBe(true);
  });

  it('UnitDelay 打断的离散反馈环合法（环上含 S）', () => {
    const flat = model([node('D1', 'UnitDelay'), node('C', 'Compute', ['u', 'v'], ['y'])], [
      edge('e1', ['D1', 'y'], ['C', 'u']),
      edge('e2', ['C', 'y'], ['D1', 'u']),
      edge('e3', ['const', 'k'], ['C', 'v']),
    ], { constants: { k: 2 } });
    const r = buildGraph(flat, { C: simpleBody('C', ['u', 'v'], ['y']) }, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toEqual([]);
    const g = r.graph!;
    expect(findCyclesWithoutState(g.E, stateKeys(g))).toEqual([]);
    const disc = r.partitions!.find((p) => p.kind === 'discrete')!;
    expect(disc.legalSources).toContain('D1:y');
    expect(disc.legalSources).toContain('@const:k');
  });
});

describe('T06 C3：离散引用连续', () => {
  it('UnitDelay.u / 输出端口的反向闭包遇到 Integrator 输出端报 E_DISCRETE_SRC', () => {
    const flat = model(
      [
        node('I1', 'Integrator', ['dx'], ['y']),
        node('C', 'Compute'),
        node('D1', 'UnitDelay'),
      ],
      [
        edge('e1', ['I1', 'y'], ['C', 'u'], 'T_min', 'sig_cont'),
        edge('e2', ['C', 'y'], ['D1', 'u']),
        edge('e3', ['C', 'y'], ['out', 'o']),
      ],
      { outputs: ['o'] },
    );
    const r = buildGraph(flat, { C: simpleBody('C', ['u'], ['y']) }, rate());
    expect(r.ok).toBe(false);
    expect(codes(r.diagnostics)).toContain(DIAGNOSTIC_CODES.E_DISCRETE_SRC);
    expect(codes(r.diagnostics)).not.toContain(DIAGNOSTIC_CODES.E_LOOP_NO_STATE);
    const d = r.diagnostics.find((x) => x.code === DIAGNOSTIC_CODES.E_DISCRETE_SRC)!;
    expect(d.origin?.blockId).toBe('I1');
    expect(d.origin?.port).toBe('y');
    expect(d.origin?.partition).toBe('discrete');
    expect(d.origin?.lineId).toBe('e1');
    expect(d.origin?.signal).toBe('sig_cont');
    const disc = r.partitions!.find((p) => p.kind === 'discrete')!;
    expect(disc.legalSources).not.toContain('I1:y');
    expect(disc.diagnostics.map((x) => x.code)).toContain(DIAGNOSTIC_CODES.E_DISCRETE_SRC);
  });

  it('C3 闭包由根 + 边独立计算，不用分区结论循环定义自身', () => {
    const E: Edge[] = [
      edge('a', ['I1', 'y'], ['C', 'u']),
      edge('b', ['C', 'op0'], ['C', 'y']),
      edge('c', ['C', 'y'], ['D1', 'u']),
      edge('d', ['D1', 'u'], ['D1', 'y']),
      edge('z', ['C', 'u'], ['C', 'op0']),
    ];
    E[3].kind = 'state';
    const closure = reverseClosure(['D1:u'], E, new Set(['I1:y', 'D1:y']));
    expect([...closure.vertices]).toContain('I1:y');
    expect(closure.edges.map((e) => e.id)).toEqual(['a', 'b', 'c', 'z']);
    expect([...closure.vertices]).not.toContain('D1:y'); // state 边不进入闭包
  });

  it('连续侧经 ZOH 锁存进入离散域不报 E_DISCRETE_SRC', () => {
    const flat = model(
      [
        node('I1', 'Integrator', ['dx'], ['y']),
        node('Z1', 'ZOH'),
        node('C', 'Compute'),
        node('D1', 'UnitDelay'),
      ],
      [
        edge('e0', ['I1', 'y'], ['I1', 'dx'], 'continuous'),
        edge('e1', ['I1', 'y'], ['Z1', 'u'], 'continuous'),
        edge('e2', ['Z1', 'y'], ['C', 'u']),
        edge('e3', ['C', 'y'], ['D1', 'u']),
        edge('e4', ['C', 'y'], ['out', 'o']),
      ],
      { outputs: ['o'] },
    );
    const r = buildGraph(flat, { C: simpleBody('C', ['u'], ['y']) }, rate());
    expect(codes(r.diagnostics)).not.toContain(DIAGNOSTIC_CODES.E_DISCRETE_SRC);
    expect(r.ok).toBe(true);
    const disc = r.partitions!.find((p) => p.kind === 'discrete')!;
    expect(disc.legalSources).toContain('Z1:y');
    expect(disc.legalSources).not.toContain('I1:y');
  });
});

describe('T06：多个 1/z 首尾相接', () => {
  it('3 个 UnitDelay 构成环形移位寄存器合法，环必经 S', () => {
    const flat = model(
      [node('D1', 'UnitDelay'), node('D2', 'UnitDelay'), node('D3', 'UnitDelay')],
      [
        edge('e1', ['D1', 'y'], ['D2', 'u']),
        edge('e2', ['D2', 'y'], ['D3', 'u']),
        edge('e3', ['D3', 'y'], ['D1', 'u']),
      ],
    );
    const r = buildGraph(flat, {}, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toEqual([]);
    const g = r.graph!;
    expect(g.S.map((s) => s.id)).toEqual(['D1:y', 'D2:y', 'D3:y']);
    expect(g.S.every((s) => s.kind === 'unitdelay')).toBe(true);
    expect(g.E.filter((e) => e.kind === 'state')).toHaveLength(3);
    expect(findCyclesWithoutState(g.E, stateKeys(g))).toEqual([]);
    const closure = reverseClosure(['D1:u', 'D2:u', 'D3:u'], g.E, stateKeys(g));
    expect([...closure.vertices].some((v) => g.S.some((s) => s.id === v && s.kind === 'integrator'))).toBe(false);
    const disc = r.partitions!.find((p) => p.kind === 'discrete')!;
    expect(disc.roots.length).toBe(3);
    expect(disc.legalSources).toEqual(['D1:y', 'D2:y', 'D3:y']);
    expect(disc.edges.every((e) => e.period !== '')).toBe(true);
  });
});

describe('T06：Goto/From 展平后与表达式展开后的图', () => {
  const baseNodes = (): FlattenedNode[] => [
    node('I1', 'Integrator', ['dx'], ['y']),
    node('Z1', 'ZOH'),
    node('C', 'Compute', ['u', 'v'], ['y']),
    node('D1', 'UnitDelay'),
  ];
  const baseEdges = (): Edge[] => [
    edge('e0', ['I1', 'y'], ['I1', 'dx'], 'continuous'),
    edge('e1', ['I1', 'y'], ['Z1', 'u'], 'continuous'),
    edge('e2', ['Z1', 'y'], ['C', 'u'], 'T_min', 'tag_a'),
    edge('e3', ['D1', 'y'], ['C', 'v']),
    edge('e4', ['C', 'y'], ['D1', 'u']),
    edge('e5', ['C', 'y'], ['out', 'o']),
  ];

  it('展平后的直接边模型满足 C1/C2，gotoTags 不进入图', () => {
    const flat = model(baseNodes(), baseEdges(), {
      outputs: ['o'],
      gotoTags: { tag_a: 'Z1:y' },
    });
    const r = buildGraph(flat, {}, rate());
    expect(r.ok).toBe(true);
    const g = r.graph!;
    expect(g.F.some((f) => f.id.includes('Goto') || f.id.includes('From'))).toBe(false);
    expect(findCyclesWithoutState(g.E, stateKeys(g))).toEqual([]);
    expect(findOperatorCycles(g.E, opIds(g), stateKeys(g))).toEqual([]);
  });

  it('残留 Goto/From 别名块用 alias 边展平，C1/C2 结果与直接连线一致', () => {
    const direct = model(baseNodes(), baseEdges(), { outputs: ['o'] });
    const aliased = model(
      [...baseNodes(), node('G1', 'Goto'), node('F1', 'From', [], ['y'])],
      [
        ...baseEdges().filter((e) => e.id !== 'e2'),
        edge('g1', ['Z1', 'y'], ['G1', 'u']),
        edge('g2', ['G1', 'y'], ['F1', 'u']),
        edge('g3', ['F1', 'y'], ['C', 'u']),
      ],
      { outputs: ['o'], gotoTags: { tag_a: 'Z1:y' } },
    );
    const a = buildGraph(direct, {}, rate());
    const b = buildGraph(aliased, {}, rate());
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(b.graph!.S.map((s) => s.id)).toEqual(a.graph!.S.map((s) => s.id));
    expect(findCyclesWithoutState(b.graph!.E, stateKeys(b.graph!))).toEqual([]);
    expect(findOperatorCycles(b.graph!.E, opIds(b.graph!), stateKeys(b.graph!))).toEqual([]);
    expect(b.graph!.E.some((e) => e.kind === 'alias')).toBe(true);
  });

  it('表达式展开（unary/binary/call/local/if/for）后仍是 DAG 且带 period', () => {
    const flat = model(
      [node('Z1', 'ZOH'), node('C', 'Compute', ['u'], ['y']), node('D1', 'UnitDelay')],
      [
        edge('e1', ['Z1', 'y'], ['C', 'u']),
        edge('e2', ['D1', 'y'], ['C', 'u']),
        edge('e3', ['C', 'y'], ['D1', 'u']),
      ],
      { constants: { k: 1 } },
    );
    const expr: IRExpr = {
      kind: 'call',
      op: 'sat',
      args: [bin('+', { kind: 'local', name: 't' }, { kind: 'constant', name: 'k' })],
    };
    const bodies: BodyIRMap = {
      C: body('C', ['u'], ['y'], [
        { kind: 'local_assign', name: 't', expr: { kind: 'unary', op: 'abs', arg: inp('u') } },
        {
          kind: 'if_else',
          condition: lit(1),
          then: [{ kind: 'expr', expr: lit(0) }],
          else: [{ kind: 'expr', expr: lit(99) }],
          staticallyDecidable: true,
          branchValue: 1,
        },
        { kind: 'for_loop', index: 'i', bound: lit(2), staticallyBounded: true, body: [] },
        { kind: 'return', values: [expr] },
      ]),
    };
    const r = buildGraph(flat, bodies, rate());
    expect(r.ok).toBe(true);
    const g = r.graph!;
    const ops = g.F.filter((f) => f.kind === 'operator').map((f) => f.op).sort();
    expect(ops).toEqual(['+', 'abs', 'sat']);
    // 静态可判定分支只展开选中分支：不生成 if_else 语句节点，未选分支不产生任何节点
    expect(g.F.some((f) => f.kind === 'statement' && f.op === 'if_else')).toBe(false);
    expect(g.F.some((f) => f.id === '@lit:0')).toBe(true);
    expect(g.F.some((f) => f.id === '@lit:99')).toBe(false);
    expect(g.F.some((f) => f.kind === 'statement' && f.op === 'for_loop')).toBe(true);
    expect(g.F.every((f) => typeof f.period === 'string' && f.period.length > 0)).toBe(true);
    expect(g.E.every((e) => typeof e.period === 'string' && e.period.length > 0)).toBe(true);
    expect(findCyclesWithoutState(g.E, stateKeys(g))).toEqual([]);
    expect(findOperatorCycles(g.E, opIds(g), stateKeys(g))).toEqual([]);
    expect(codes(r.diagnostics)).not.toContain(DIAGNOSTIC_CODES.E_DISCRETE_SRC);
  });
});

describe('T06：Partition 合法源与诊断定位', () => {
  it('连续/离散分区合法源集合符合 03 号 2.4 节', () => {
    const flat = model(
      [
        node('I1', 'Integrator', ['dx'], ['y']),
        node('Z1', 'ZOH'),
        node('C0', 'Compute', ['u'], ['y']),
        node('C1', 'Compute', ['u', 'v'], ['y']),
        node('D1', 'UnitDelay'),
      ],
      [
        edge('e0', ['I1', 'y'], ['C0', 'u'], 'continuous'),
        edge('e1', ['C0', 'y'], ['I1', 'dx'], 'continuous'),
        edge('e2', ['I1', 'y'], ['Z1', 'u'], 'continuous'),
        edge('e3', ['Z1', 'y'], ['C1', 'u']),
        edge('e4', ['D1', 'y'], ['C1', 'v']),
        edge('e5', ['input', 'u'], ['C1', 'v']),
        edge('e6', ['const', 'k'], ['C0', 'u']),
        edge('e7', ['C1', 'y'], ['D1', 'u']),
        edge('e8', ['C1', 'y'], ['out', 'o']),
      ],
      { inputs: [{ name: 'u', type: 'real', tunable: true }], constants: { k: 3 }, outputs: ['o'] },
    );
    const bodies: BodyIRMap = {
      C0: simpleBody('C0', ['u'], ['y']),
      C1: simpleBody('C1', ['u', 'v'], ['y']),
    };
    const r = buildGraph(flat, bodies, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toEqual([]);
    expect(r.partitions).toHaveLength(2);
    const cont = r.partitions!.find((p) => p.kind === 'continuous')!;
    const disc = r.partitions!.find((p) => p.kind === 'discrete')!;
    expect(cont.period).toBe('continuous');
    expect(cont.legalSources).toContain('I1:y');
    expect(cont.legalSources).toContain('@const:k');
    expect(cont.legalSources).not.toContain('Z1:y');
    expect(disc.legalSources).toContain('Z1:y');
    expect(disc.legalSources).toContain('D1:y');
    expect(disc.legalSources).toContain('@input:u');
    expect(disc.legalSources).not.toContain('I1:y');
    expect(disc.period).toBe('T_min');
    expect(disc.rateGroup?.k).toBe(1);
    expect(disc.roots.length).toBeGreaterThanOrEqual(2);
    expect(disc.nodes.every((n) => r.graph!.F.some((f) => f.id === n.id))).toBe(true);
    expect(disc.edges.every((e) => r.graph!.E.some((x) => x.id === e.id))).toBe(true);
  });

  it('状态元件周期取 params.samplePeriod / signalPeriods 并对齐 rateGroups', () => {
    const flat = model([node('Z1', 'ZOH', ['u'], ['y'], { samplePeriod: 0.2 })], []);
    const r = buildGraph(flat, {}, rate({
      rateGroups: [
        { period: 'T_min', k: 1, m: 1 },
        { period: '2T_min', k: 2, m: 2 },
      ],
    }));
    expect(r.graph!.S[0]).toMatchObject({ id: 'Z1:y', kind: 'zoh', period: '2T_min' });
    const r2 = buildGraph(flat, {}, rate({ signalPeriods: { 'Z1:y': '3T_min' } }));
    expect(r2.graph!.S[0].period).toBe('3T_min');
  });

  it('每条诊断 origin 唯一定位块/端口，且不重复', () => {
    const flat = model(
      [node('I1', 'Integrator', ['dx'], ['y']), node('C', 'Compute'), node('D1', 'UnitDelay')],
      [
        edge('e1', ['I1', 'y'], ['C', 'u']),
        edge('e2', ['C', 'y'], ['D1', 'u']),
        edge('e3', ['C', 'y'], ['out', 'o']),
      ],
      { outputs: ['o'] },
    );
    const r = buildGraph(flat, { C: simpleBody('C', ['u'], ['y']) }, rate());
    expect(r.diagnostics.length).toBeGreaterThan(0);
    for (const d of r.diagnostics) {
      const o = d.origin!;
      expect(o.blockId || o.nodeId).toBeTruthy();
      expect(o.port).toBeTruthy();
      expect(o.lineId).toBeTruthy();
    }
    const keys = r.diagnostics.map((d) => JSON.stringify(d.origin));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('W_DYNAMIC_FLOW 警告随图保留但不阻断', () => {
    const flat = model([node('D1', 'UnitDelay'), node('C', 'Compute')], [
      edge('e1', ['D1', 'y'], ['C', 'u']),
      edge('e2', ['C', 'y'], ['D1', 'u']),
    ]);
    const b = simpleBody('C', ['u'], ['y']);
    b.warnings = [
      {
        code: 'W_DYNAMIC_FLOW',
        severity: 'warning',
        message: 'unbounded loop',
        path: '/semantic/blocks/C/params/body',
        origin: { blockId: 'C' },
      },
    ];
    const r = buildGraph(flat, { C: b }, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toContain('W_DYNAMIC_FLOW');
    expect(r.graph!.diagnostics).toEqual(r.diagnostics);
  });
});

describe('T06 回归：含 / 的 Integrator 端口 dx/dt', () => {
  const integrator = (id = 'I1'): FlattenedNode =>
    node(id, 'Integrator', ['dx/dt'], ['x'], { x0: 0 }, 'continuous');

  it('state 节点/边、扁平边端点与 C3 origin.port 均保留 dx/dt 与 x', () => {
    const flat = model(
      [integrator(), node('C', 'Compute'), node('D1', 'UnitDelay')],
      [
        edge('e1', ['I1', 'x'], ['C', 'u'], 'continuous'),
        edge('e2', ['C', 'y'], ['I1', 'dx/dt'], 'continuous'),
        edge('e3', ['C', 'y'], ['D1', 'u']),
      ],
    );
    const r = buildGraph(flat, { C: simpleBody('C', ['u'], ['y']) }, rate());
    expect(codes(r.diagnostics)).toEqual([DIAGNOSTIC_CODES.E_DISCRETE_SRC]);
    const d = r.diagnostics.find((x) => x.code === DIAGNOSTIC_CODES.E_DISCRETE_SRC)!;
    expect(d.origin?.blockId).toBe('I1');
    expect(d.origin?.port).toBe('x');
    expect(d.origin?.nodeId).toBe('I1:x');

    const g = r.graph!;
    expect(g.S.map((s) => s.id)).toEqual(['D1:y', 'I1:x']);
    expect(g.S.find((s) => s.id === 'I1:x')).toMatchObject({
      id: 'I1:x',
      kind: 'integrator',
      blockId: 'I1',
      port: 'x',
      period: 'continuous',
    });
    expect(g.S.some((s) => s.id === 'I1:dt' || s.port === 'dt')).toBe(false);

    const stateEdges = g.E.filter((e) => e.kind === 'state' && e.from.id === 'I1');
    expect(stateEdges).toHaveLength(1);
    expect(stateEdges[0].id).toBe('state:I1:dx/dt->x');
    expect(stateEdges[0].from).toEqual({ id: 'I1', port: 'dx/dt' });
    expect(stateEdges[0].to).toEqual({ id: 'I1', port: 'x' });

    expect(g.E.find((e) => e.id === 'e1')?.from).toEqual({ id: 'I1', port: 'x' });
    expect(g.E.find((e) => e.id === 'e2')?.to).toEqual({ id: 'I1', port: 'dx/dt' });
  });

  it('别名解析：I1:dx/dt / I1.dx/dt / I1/dx/dt / I1#dx/dt / 裸 dx/dt 均落到 I1:dx/dt', () => {
    const baseNodes = [integrator(), node('C', 'Compute', ['u'], ['y'])];
    const body: BodyIRMap = { C: simpleBody('C', ['u'], ['y']) };
    for (const form of ['I1:dx/dt', 'I1.dx/dt', 'I1/dx/dt', 'I1#dx/dt', 'dx/dt']) {
      const flat = model(baseNodes, [
        edge('e1', ['I1', 'x'], ['C', 'u'], 'continuous'),
        { ...edge('e2', ['C', 'y'], ['I1', 'dx/dt'], 'continuous'), to: form as unknown as Edge['to'] },
      ]);
      const r = buildGraph(flat, body, rate());
      expect(r.ok, form).toBe(true);
      expect(codes(r.diagnostics), form).toEqual([]);
      const g = r.graph!;
      expect(g.E.find((e) => e.id === 'e2')?.to, form).toEqual({ id: 'I1', port: 'dx/dt' });
      expect(
        g.E.some(
          (e) =>
            e.from.id === 'dx' ||
            e.to.id === 'dx' ||
            e.from.port === 'dt' ||
            e.to.port === 'dt',
        ),
        form,
      ).toBe(false);
    }
  });

  it('多个 Integrator 共用 dx/dt 端口时不产生歧义诊断，状态边各自独立', () => {
    const flat = model([integrator('I1'), integrator('I2')], []);
    const r = buildGraph(flat, {}, rate());
    expect(r.ok).toBe(true);
    expect(codes(r.diagnostics)).toEqual([]);
    const g = r.graph!;
    expect(g.S.map((s) => s.id)).toEqual(['I1:x', 'I2:x']);
    expect(
      g.E.filter((e) => e.kind === 'state')
        .map((e) => e.id)
        .sort(),
    ).toEqual(['state:I1:dx/dt->x', 'state:I2:dx/dt->x']);
    expect(g.E.every((e) => e.from.port === 'dx/dt' && e.to.port === 'x')).toBe(true);
  });
});

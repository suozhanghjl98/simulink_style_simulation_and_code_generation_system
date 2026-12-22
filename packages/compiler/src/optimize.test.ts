/**
 * T07 单测：常量折叠 / CSE / 死节点消除 / 常量表内联 / eval 语义等价 /
 * Goto-From 与直接连线等价输入逐字段相同 / 诊断与动态流程保留。
 *
 * 输入为自建 (S,F,E) fixture，只依赖 T00 冻结契约，不 import 同波次其它任务实现。
 */
import { describe, expect, it } from 'vitest';
import type {
  ComputePlan,
  Edge,
  Elaborated,
  OpNode,
  Operand,
  Partition,
  RateInfo,
} from '@ode/contracts';
// 运行期值导入走相对路径（根 vitest.config.ts 未注册 tsconfig paths 别名）。
import { DIAGNOSTIC_CODES, makeDiagnostic } from '../../contracts/src/index';

import { optimize, CSE_CANONICAL_ORDER, LITERAL_PREFIX, PURE_OPERATOR_IDS } from './optimize';

const PERIOD = 'T_min';

/** 与 T00 `FunctionSpec.eval` 同签名的纯算子表（测试侧自建 mock，不依赖 T01） */
const EVALUATORS: Record<string, (...args: number[]) => number> = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  neg: (a) => -a,
  abs: (a) => Math.abs(a),
  sqrt: (a) => Math.sqrt(a),
  exp: (a) => Math.exp(a),
  log: (a) => Math.log(a),
  sin: (a) => Math.sin(a),
  cos: (a) => Math.cos(a),
  tanh: (a) => Math.tanh(a),
  pow: (a, b) => Math.pow(a, b),
  atan2: (a, b) => Math.atan2(a, b),
  min: (a, b) => Math.min(a, b),
  max: (a, b) => Math.max(a, b),
  sat: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
  clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
};

const node = (
  id: string,
  op: string,
  out: number | string,
  inputs: Operand[],
  kind: OpNode['kind'] = 'operator',
  blockId?: string,
): OpNode => ({
  id,
  op,
  in: inputs,
  out,
  period: PERIOD,
  kind,
  ...(blockId ? { blockId } : {}),
});

const edge = (
  id: string,
  fromId: string,
  toId: string,
  fromPort?: string,
  toPort?: string,
  kind: Edge['kind'] = 'signal',
  signal?: string,
): Edge => ({
  id,
  from: { id: fromId, ...(fromPort ? { port: fromPort } : {}) },
  to: { id: toId, ...(toPort ? { port: toPort } : {}) },
  period: PERIOD,
  kind,
  ...(signal !== undefined ? { signal } : {}),
});

const warning = makeDiagnostic(
  DIAGNOSTIC_CODES.W_DYNAMIC_FLOW,
  '流程展开长度不可静态确定',
  '/semantic/blocks/4/params/body',
  { origin: { blockId: 'b_loop' } },
);

function makePlan(): ComputePlan {
  return {
    partition: 'discrete',
    period: PERIOD,
    rateGroups: [{ period: PERIOD, k: 1 }],
    flow: { unrolled: false, warnings: [DIAGNOSTIC_CODES.W_DYNAMIC_FLOW], maxLoopBodySlots: 2 },
    sources: [{ slot: 0, kind: 'input', id: 'src.u' }],
    nodes: [],
    slots: 11,
    outputs: [{ name: 'y', slot: 7 }],
    sinks: [],
    constants: { kp: 2, c3: 3 },
  };
}

function makePartitions(): Partition[] {
  return [
    {
      id: 'p-discrete',
      kind: 'discrete',
      nodes: [],
      edges: [],
      roots: [{ id: 'src.u' }],
      legalSources: ['input', 'constant'],
      period: PERIOD,
      computePlan: makePlan(),
      diagnostics: [warning],
    },
  ];
}

function makeRateInfo(): RateInfo {
  return {
    h: 0.01,
    T_min: 0.01,
    k_min: 1,
    rateGroups: [{ period: PERIOD, k: 1 }],
    assignments: [],
    signalPeriods: {},
    diagnostics: [warning],
  };
}

/**
 * 拓扑序的 (S,F,E) fixture：
 *  slot 0 = 外部输入 u；slot 1/2 = 编译器常量 kp=2 / c3=3；
 *  slot 3 = add(kp,c3)（可折叠为 5）；slot 4 = add(u,3)；slot 5/6 = 两个重复 mul(u,3)；
 *  slot 7 = add(4,6)（对外输出 y）；slot 8 = 死节点；slot 10 = 动态循环体节点；
 *  slot 9 = 不可静态展开的流程语句（引用 10 与 5）。
 */
function makeNodes(): OpNode[] {
  return [
    node('src.u', 'input', 0, ['input:u'], 'input'),
    node('const.kp', 'const.kp', 1, [`${LITERAL_PREFIX}2`], 'constant'),
    node('const.c3', 'constant', 2, [`${LITERAL_PREFIX}3`], 'constant'),
    node('op.fold', 'add', 3, [1, 2]),
    node('op.a', 'add', 4, [0, 3]),
    node('op.b', 'mul', 5, [0, 3]),
    node('op.c', 'mul', 6, [0, `${LITERAL_PREFIX}5`]),
    node('op.d', 'add', 7, [4, 6]),
    node('op.dead', 'sub', 8, [0, `${LITERAL_PREFIX}9`]),
    node('op.body', 'max', 10, [0, `${LITERAL_PREFIX}2`], 'operator', 'b_loop'),
    node('stmt.loop', 'general-for', 9, [10, 5], 'statement', 'b_loop'),
  ];
}

function makeEdges(): Edge[] {
  return [
    edge('e.out', 'op.d', 'out.y', 'y'),
    edge('e.in', 'src.u', 'op.a', 'y', 'u'),
    edge('e.const', 'const.kp', 'op.fold', 'y', 'a'),
    edge('e.probe', 'op.d', 'probe.p', 'y'),
  ];
}

function makeGraph(order: 'direct' | 'goto-from' = 'direct'): Elaborated {
  const nodes = makeNodes();
  const edges = makeEdges();
  // T03 展平后两种输入得到同一节点/边集合；不同连线布局只可能改变数组排列。
  // 'goto-from' 用逆序模拟另一条输入路径，验证规范化顺序与输入排列无关。
  return {
    S: [
      { id: 's.d1', kind: 'unitdelay', blockId: 'b_delay', port: 'y', period: PERIOD },
    ],
    F: order === 'direct' ? nodes : [...nodes].reverse(),
    E: order === 'direct' ? edges : [...edges].reverse(),
    rateInfo: makeRateInfo(),
    partitions: makePartitions(),
    diagnostics: [warning],
  };
}

/** 自建解释执行器：按 F 的（拓扑）顺序求值，返回对外输出值，用于优化前后语义比对 */
function evalOutputs(graph: Elaborated, inputs: Record<string, number>): Record<string, number> {
  const slots: number[] = [];
  const table: Record<string, number> = graph.partitions?.[0]?.computePlan?.constants ?? {};
  const resolve = (operand: Operand): number => {
    if (typeof operand === 'number') return slots[operand] ?? 0;
    if (operand.startsWith(LITERAL_PREFIX)) return Number(operand.slice(LITERAL_PREFIX.length));
    if (operand.startsWith('input:')) return inputs[operand.slice('input:'.length)] ?? 0;
    if (operand.startsWith('const.')) return table[operand.slice('const.'.length)] ?? 0;
    const producer = graph.F.find((item) => item.id === operand || String(item.out) === operand);
    return producer && typeof producer.out === 'number' ? (slots[producer.out] ?? 0) : 0;
  };
  for (const item of graph.F) {
    const args = item.in.map(resolve);
    let value = args[0] ?? 0;
    if (item.kind === 'operator' && EVALUATORS[item.op]) value = EVALUATORS[item.op](...args);
    if (typeof item.out === 'number') slots[item.out] = value;
  }
  const outputs: Record<string, number> = {};
  for (const item of graph.E) {
    if (!item.to.id.startsWith('out.')) continue;
    const producer = graph.F.find(
      (candidate) => candidate.id === item.from.id || String(candidate.out) === item.from.id,
    );
    if (producer && typeof producer.out === 'number') outputs[item.to.id] = slots[producer.out];
  }
  return outputs;
}

const ids = (graph: Elaborated): string[] => graph.F.map((item) => item.id);

describe('T07 optimize：常量折叠', () => {
  it('全字面量算子被折叠，结果内联到所有消费者，且记录到 removedNodeIds', () => {
    const before = makeGraph();
    const result = optimize(before);
    expect(result.removedNodeIds).toContain('op.fold');
    expect(ids(result.graph)).not.toContain('op.fold');
    for (const item of result.graph.F) {
      expect(item.in).not.toContain(3);
    }
    const consumer = result.graph.F.find((item) => item.id === 'op.a');
    expect(consumer?.in).toEqual([0, `${LITERAL_PREFIX}5`]);
    // 原图不被修改（纯函数）
    expect(ids(before)).toContain('op.fold');
  });

  it('编译器常量表内联后不再有 const.<name> 操作数，表本身保持不变', () => {
    const before = makeGraph();
    const result = optimize(before);
    const operands = result.graph.F.flatMap((item) => item.in);
    expect(operands.some((operand) => typeof operand === 'string' && operand.startsWith('const.'))).toBe(false);
    expect(result.graph.partitions?.[0].computePlan?.constants).toEqual({ kp: 2, c3: 3 });
    expect(CSE_CANONICAL_ORDER).toBe('block-id-then-port-name');
  });

  it('不折叠含运行时输入的算子、非有限结果与 -0，且不重排运算顺序', () => {
    const before = makeGraph();
    const result = optimize(before);
    expect(ids(result.graph)).toContain('op.a');
    expect(ids(result.graph)).toContain('op.body');
    const graph: Elaborated = {
      S: [],
      F: [
        node('src.u', 'input', 0, ['input:u'], 'input'),
        node('op.div', 'div', 1, [`${LITERAL_PREFIX}1`, `${LITERAL_PREFIX}0`]),
        node('op.neg', 'neg', 2, [`${LITERAL_PREFIX}0`]),
        node('op.out', 'add', 3, [1, 2]),
      ],
      E: [edge('e', 'op.out', 'out.y')],
    };
    const optimized = optimize(graph);
    expect(new Set(ids(optimized.graph))).toEqual(new Set(ids(graph)));
    expect(optimized.removedNodeIds).toEqual([]);
    expect(optimized.graph.F.find((item) => item.id === 'op.out')?.in).toEqual([1, 2]);
    expect(PURE_OPERATOR_IDS).toContain('add');
  });
});

describe('T07 optimize：CSE', () => {
  it('重复纯算子只保留规范化顺序中的首个节点，并把引用改写为首节点 out', () => {
    const result = optimize(makeGraph());
    expect(result.removedNodeIds).toContain('op.c');
    expect(ids(result.graph)).toContain('op.b');
    expect(ids(result.graph)).not.toContain('op.c');
    const consumer = result.graph.F.find((item) => item.id === 'op.d');
    expect(consumer?.in).toEqual([4, 5]);
  });

  it('CSE 代表节点与 ID 集合对输入数组排列不敏感', () => {
    const direct = optimize(makeGraph('direct'));
    const gotoFrom = optimize(makeGraph('goto-from'));
    expect(gotoFrom.removedNodeIds).toEqual(direct.removedNodeIds);
    expect(ids(gotoFrom.graph)).toEqual(ids(direct.graph));
    expect(gotoFrom.graph.F.find((item) => item.op === 'mul')?.id).toBe('op.b');
  });
});

describe('T07 optimize：死节点消除', () => {
  it('无外部观察者且无存活依赖的算子被删除，存活链完整保留', () => {
    const result = optimize(makeGraph());
    expect(result.removedNodeIds).toContain('op.dead');
    expect(ids(result.graph)).not.toContain('op.dead');
    for (const id of ['src.u', 'op.a', 'op.b', 'op.d']) {
      expect(ids(result.graph)).toContain(id);
    }
    expect(result.removedNodeIds).toEqual([...result.removedNodeIds].sort());
  });

  it('边表引用的外部可观察节点不参与死节点消除', () => {
    const graph: Elaborated = {
      S: [],
      F: [
        node('src.u', 'input', 0, ['input:u'], 'input'),
        node('op.keep', 'mul', 1, [0, `${LITERAL_PREFIX}2`]),
      ],
      E: [edge('e', 'op.keep', 'out.y')],
    };
    expect(ids(optimize(graph).graph)).toEqual(['src.u', 'op.keep']);
  });
});

describe('T07 optimize：eval 语义等价', () => {
  it('多组输入下优化前后对外输出逐位相同', () => {
    const before = makeGraph();
    const after = optimize(before).graph;
    for (const u of [-3, 0, 0.1, 1.25, 7.25, 1e6]) {
      expect(evalOutputs(after, { u })).toEqual(evalOutputs(before, { u }));
      expect(evalOutputs(after, { u })['out.y']).toBe(evalOutputs(before, { u })['out.y']);
    }
  });
});

describe('T07 optimize：等价输入与诊断不变', () => {
  it('Goto/From 与直接连线两种等价输入优化后 IR 逐字段相同', () => {
    const direct = optimize(makeGraph('direct')).graph;
    const gotoFrom = optimize(makeGraph('goto-from')).graph;
    expect(gotoFrom).toEqual(direct);
    expect(gotoFrom.F).toEqual(direct.F);
    expect(gotoFrom.E).toEqual(direct.E);
    expect(gotoFrom.S).toEqual(direct.S);
    expect(new Set(ids(gotoFrom))).toEqual(new Set(ids(direct)));
  });

  it('flow.warnings 与诊断逐字段不变，不可静态展开流程的循环体节点保留', () => {
    const before = makeGraph();
    const result = optimize(before);
    expect(result.diagnostics).toEqual(before.diagnostics);
    expect(result.graph.diagnostics).toBe(before.diagnostics);
    expect(result.graph.rateInfo).toBe(before.rateInfo);
    expect(result.graph.partitions).toBe(before.partitions);
    expect(result.graph.S).toBe(before.S);
    expect(result.graph.partitions?.[0].computePlan?.flow.warnings).toEqual([
      DIAGNOSTIC_CODES.W_DYNAMIC_FLOW,
    ]);
    expect(result.graph.partitions?.[0].diagnostics).toEqual([warning]);
    expect(result.graph.rateInfo?.diagnostics).toEqual([warning]);
    // 语句节点与循环体节点必须保留
    expect(ids(result.graph)).toContain('stmt.loop');
    expect(ids(result.graph)).toContain('op.body');
  });
});

/**
 * R2 回归：复现 T26 含 Compute 函数体模型的真实 (S,F,E)。
 * T06 把边表端点规范化为 `<id>:<port>`（如 `c1:op0`），与 F 节点 ID 一致；
 * 分区 roots / outputs / sinks、探针与 1/z 写回端点都是外部观察者。
 * 修复前 DCE 只用裸 `edge.from.id` 查节点 ID，`add` / `mul` 被误删。
 */
function makeComputeGraph(): Elaborated & {
  outputs: { name: string }[];
  probes: { signal: string; name: string }[];
} {
  const F: OpNode[] = [
    node('@const:k', 'constant', '@const:k', [], 'constant'),
    node('@lit:2', 'literal', '@lit:2', [], 'constant'),
    node('c1:op0', 'add', 'c1:op0', ['c1:u', '@const:k'], 'operator', 'c1'),
    node('c1:op4', 'mul', 'c1:op4', ['c1:local:t', '@lit:2'], 'operator', 'c1'),
    node('c1:dead', 'sub', 'c1:dead', ['c1:u', `${LITERAL_PREFIX}9`], 'operator', 'c1'),
    node('lp:body', 'max', 'lp:body', ['c1:u', `${LITERAL_PREFIX}2`], 'operator', 'b_loop'),
    node('lp:stmt', 'general-for', 'lp:stmt', ['lp:body'], 'statement', 'b_loop'),
  ];
  const E: Edge[] = [
    edge('e0', 'c1', 'd1', 'y', 'u', 'signal', 'feedback'),
    edge('e1', 'd1', 'c1', 'y', 'u'),
    edge('state:d1:u->y', 'd1', 'd1', 'u', 'y', 'state'),
    edge('gen:c1:1', 'c1', 'c1', 'u', 'op0'),
    edge('gen:c1:2', '@const', 'c1', 'k', 'op0'),
    edge('gen:c1:3', 'c1', 'c1', 'op0', 'local:t', 'alias'),
    edge('gen:c1:5', 'c1', 'c1', 'local:t', 'op4'),
    edge('gen:c1:6', '@lit', 'c1', '2', 'op4'),
    edge('gen:c1:7', 'c1', 'c1', 'op4', 'local:y', 'alias'),
    edge('gen:c1:8', 'c1', 'c1', 'local:y', 'y'),
  ];
  const plan = makePlan();
  return {
    S: [{ id: 'd1:y', kind: 'unitdelay', blockId: 'd1', port: 'y', period: PERIOD }],
    F,
    E,
    rateInfo: makeRateInfo(),
    partitions: [
      {
        id: 'p-discrete',
        kind: 'discrete',
        nodes: F,
        edges: E,
        roots: [{ id: 'd1', port: 'u' }],
        legalSources: ['input', 'constant'],
        period: PERIOD,
        computePlan: {
          ...plan,
          outputs: [{ name: 'y', slot: 7 }],
          sinks: [{ name: 'd1.next', slot: 6, kind: 'unitdelay' }],
        },
        diagnostics: [warning],
      },
    ],
    diagnostics: [warning],
    outputs: [{ name: 'y' }],
    probes: [{ signal: 'feedback', name: 'feedback' }],
  };
}

describe('T07 optimize：Compute 函数体算子节点不被误删', () => {
  it('边表端点引用的 add/mul 算子保留、死节点仍被消除、循环体节点保留', () => {
    const before = makeComputeGraph();
    const result = optimize(before);
    const afterIds = ids(result.graph);
    expect(afterIds).toContain('c1:op0');
    expect(afterIds).toContain('c1:op4');
    expect(result.removedNodeIds).not.toContain('c1:op0');
    expect(result.removedNodeIds).not.toContain('c1:op4');
    expect(result.graph.F.filter((item) => item.kind === 'operator').map((item) => item.op))
      .toContain('add');
    expect(result.graph.F.filter((item) => item.kind === 'operator').map((item) => item.op))
      .toContain('mul');
    expect(result.graph.F.find((item) => item.id === 'c1:op0')?.in).toEqual(['c1:u', '@const:k']);
    expect(result.graph.F.find((item) => item.id === 'c1:op4')?.in).toEqual(['c1:local:t', '@lit:2']);
    // DCE 仍有效：无外部观察者且无存活依赖的算子被删
    expect(afterIds).not.toContain('c1:dead');
    expect(result.removedNodeIds).toContain('c1:dead');
    // W_DYNAMIC_FLOW 循环体节点与语句节点保留，诊断 / 分区逐字段透传
    expect(afterIds).toContain('lp:body');
    expect(afterIds).toContain('lp:stmt');
    expect(result.graph.partitions).toBe(before.partitions);
    expect(result.diagnostics).toEqual(before.diagnostics);
  });

  it('同一 (S,F,E) 集合的逆序输入得到逐字段相同的优化后 IR', () => {
    const direct = makeComputeGraph();
    const reversed = makeComputeGraph();
    reversed.F = [...reversed.F].reverse();
    reversed.E = [...reversed.E].reverse();
    expect(optimize(reversed).graph).toEqual(optimize(direct).graph);
    expect(optimize(reversed).removedNodeIds).toEqual(optimize(direct).removedNodeIds);
  });
});

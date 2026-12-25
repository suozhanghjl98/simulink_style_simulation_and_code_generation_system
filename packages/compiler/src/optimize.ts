/**
 * T07 优化：常量折叠、公共子表达式消除（CSE）、死节点消除。
 *
 * 纯函数：不引入全局可变状态、不读取隐式时间、不跨步记忆。
 * 输入/输出均为 T00 冻结的 `Elaborated`（(S, F, E)），签名取 `OptimizeStage`。
 *
 * 规范化顺序：CSE 与所有产物顺序都依赖 T00 冻结的
 * `CANONICAL_NODE_ORDER` / `NODE_ID_ORDER_RULE`（块 ID → 端口名）。
 * 因此只要 (S,F,E) 集合相同，即便输入数组排列不同（Goto/From 展平后与
 * 直接连线的产物），优化后的 IR 也逐字段相同，包括保留的代表节点 ID。
 *
 * 诊断纪律：只重写 `F` 与 `E`；`diagnostics` / `rateInfo` / `partitions`
 * （含 `computePlan.flow.warnings`）原样透传，绝不改写 `W_DYNAMIC_FLOW`。
 * `kind: 'statement'`（流程控制 / 循环体）与边表引用的节点一律保留，
 * 不可静态展开流程的循环体节点不会被消除。
 */
import type {
  Edge,
  Elaborated,
  OpNode,
  Operand,
  OptimizeResult,
} from '@ode/contracts';
// 运行期值导入走包内相对路径：根 vitest.config.ts 未配置 resolve.alias，Vite 不读 tsconfig.paths。
// 类型与冻结签名仍统一走 `@ode/contracts` 别名（import type 被 esbuild 擦除）。
import { CANONICAL_NODE_ORDER, DIAGNOSTIC_CODES, NODE_ID_ORDER_RULE } from '../../contracts/src/index';

/** CSE 使用的规范化顺序（T00 冻结，禁止自行改写） */
export const CSE_CANONICAL_ORDER = CANONICAL_NODE_ORDER;
export const CSE_NODE_ID_ORDER_RULE = NODE_ID_ORDER_RULE;

/** 字面量操作数编码：`Operand` 的数字是槽位下标，故内联字面量用字符串承载 */
export const LITERAL_PREFIX = 'lit:';
const LEGACY_LITERAL_PREFIX = 'literal:';
const CONSTANT_PREFIX = 'const.';
const INPUT_PREFIX = 'input:';
const MAX_PASSES = 8;

interface FoldableSpec {
  arity: number;
  eval: (...args: number[]) => number;
}

/**
 * 可折叠 / 可 CSE 的纯算子（对应 T00 `FunctionSpec.eval` 冻结签名）。
 * W1 同波次隔离：此处只按冻结签名自建等价实现，不 import T01/T04 的实现。
 */
const PURE_OPERATORS: Readonly<Record<string, FoldableSpec>> = {
  add: { arity: 2, eval: (a, b) => a + b },
  sub: { arity: 2, eval: (a, b) => a - b },
  mul: { arity: 2, eval: (a, b) => a * b },
  div: { arity: 2, eval: (a, b) => a / b },
  floordiv: { arity: 2, eval: (a, b) => Math.floor(a / b) },
  mod: { arity: 2, eval: (a, b) => a - b * Math.floor(a / b) },
  eq: { arity: 2, eval: (a, b) => (a === b ? 1 : 0) },
  ne: { arity: 2, eval: (a, b) => (a !== b ? 1 : 0) },
  lt: { arity: 2, eval: (a, b) => (a < b ? 1 : 0) },
  le: { arity: 2, eval: (a, b) => (a <= b ? 1 : 0) },
  gt: { arity: 2, eval: (a, b) => (a > b ? 1 : 0) },
  ge: { arity: 2, eval: (a, b) => (a >= b ? 1 : 0) },
  and: { arity: 2, eval: (a, b) => (a !== 0 ? b : a) },
  or: { arity: 2, eval: (a, b) => (a !== 0 ? a : b) },
  not: { arity: 1, eval: (a) => (a !== 0 ? 0 : 1) },
  neg: { arity: 1, eval: (a) => -a },
  abs: { arity: 1, eval: (a) => Math.abs(a) },
  sqrt: { arity: 1, eval: (a) => Math.sqrt(a) },
  exp: { arity: 1, eval: (a) => Math.exp(a) },
  log: { arity: 1, eval: (a) => Math.log(a) },
  sin: { arity: 1, eval: (a) => Math.sin(a) },
  cos: { arity: 1, eval: (a) => Math.cos(a) },
  tanh: { arity: 1, eval: (a) => Math.tanh(a) },
  sign: { arity: 1, eval: (a) => (a < 0 ? -1 : a > 0 ? 1 : 0) },
  pow: { arity: 2, eval: (a, b) => Math.pow(a, b) },
  atan2: { arity: 2, eval: (a, b) => Math.atan2(a, b) },
  min: { arity: 2, eval: (a, b) => Math.min(a, b) },
  max: { arity: 2, eval: (a, b) => Math.max(a, b) },
  sat: { arity: 3, eval: (x, lo, hi) => Math.min(Math.max(x, lo), hi) },
  clamp: { arity: 3, eval: (x, lo, hi) => Math.min(Math.max(x, lo), hi) },
};

export const PURE_OPERATOR_IDS: readonly string[] = Object.keys(PURE_OPERATORS).sort();

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function operandKey(operand: Operand): string {
  return typeof operand === 'number' ? `n:${operand}` : `s:${operand}`;
}

/** 块 ID → 端口名（节点 ID 通常形如 `<block>.<port>`），再以节点 ID 稳定兜底 */
function canonicalNodeKey(node: OpNode): string {
  return [
    node.blockId ?? '',
    node.id,
    node.op,
    JSON.stringify(node.in),
    typeof node.out === 'number' ? String(node.out) : node.out,
  ].join('\u0000');
}

function canonicalEdgeKey(edge: Edge): string {
  return [
    edge.from.id,
    edge.from.port ?? '',
    edge.to.id,
    edge.to.port ?? '',
    edge.id,
    edge.period,
    edge.kind ?? '',
  ].join('\u0000');
}

function canonicalEdges(edges: readonly Edge[]): Edge[] {
  return [...edges].sort((a, b) => compareStrings(canonicalEdgeKey(a), canonicalEdgeKey(b)));
}

/** 操作数 / 边端点 → 产生该值的节点 ID（规范化顺序中的第一个） */
function buildRefIndex(nodes: readonly OpNode[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const node of nodes) {
    const keys = [
      operandKey(node.out),
      `s:${node.id}`,
      `s:${typeof node.out === 'number' ? node.out : node.out}`,
    ];
    for (const key of keys) {
      if (!index.has(key)) index.set(key, node.id);
    }
  }
  return index;
}

/** 稳定拓扑序：就绪节点按 T00 规范化键取最小，保证与输入数组排列无关 */
function canonicalOrder(nodes: readonly OpNode[], edges: readonly Edge[]): OpNode[] {
  const refIndex = buildRefIndex(nodes);
  const deps = new Map<string, Set<string>>();
  for (const node of nodes) {
    const set = new Set<string>();
    for (const operand of node.in) {
      const producer = refIndex.get(operandKey(operand));
      if (producer && producer !== node.id) set.add(producer);
    }
    for (const edge of edges) {
      if (refIndex.get(`s:${edge.to.id}`) !== node.id) continue;
      const producer = refIndex.get(`s:${edge.from.id}`);
      if (producer && producer !== node.id) set.add(producer);
    }
    deps.set(node.id, set);
  }
  const remaining = [...nodes].sort((a, b) =>
    compareStrings(canonicalNodeKey(a), canonicalNodeKey(b)),
  );
  const emitted = new Set<string>();
  const ordered: OpNode[] = [];
  while (remaining.length > 0) {
    let pick = 0;
    let found = false;
    for (let i = 0; i < remaining.length; i += 1) {
      const dependency = deps.get(remaining[i].id);
      const ready = dependency ? [...dependency].every((id) => emitted.has(id)) : true;
      if (ready) {
        pick = i;
        found = true;
        break;
      }
    }
    if (!found) pick = 0; // 环（C1 本应拒绝）时保持确定性，不抛错
    const [node] = remaining.splice(pick, 1);
    ordered.push(node);
    emitted.add(node.id);
  }
  return ordered;
}

function canonicalNumber(value: number): string {
  return String(value);
}

function makeLiteral(value: number): Operand {
  return `${LITERAL_PREFIX}${canonicalNumber(value)}`;
}

function parseLiteral(operand: Operand): number | undefined {
  if (typeof operand !== 'string') return undefined;
  let raw: string | undefined;
  if (operand.startsWith(LITERAL_PREFIX)) raw = operand.slice(LITERAL_PREFIX.length);
  else if (operand.startsWith(LEGACY_LITERAL_PREFIX)) raw = operand.slice(LEGACY_LITERAL_PREFIX.length);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && String(value) === raw ? value : undefined;
}

/** 编译器常量表可以从 Elaborated 的兼容扩展或分区计划取得；全部只读 */
function compilerConstants(graph: Elaborated): Record<string, number> {
  const table: Record<string, number> = {};
  const merge = (source: unknown): void => {
    if (!source || typeof source !== 'object') return;
    for (const [name, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) table[name] = value;
    }
  };
  const extended = graph as Elaborated & {
    constants?: Record<string, number>;
    boundaries?: { constants?: Record<string, number> };
  };
  merge(extended.constants);
  merge(extended.boundaries?.constants);
  for (const partition of graph.partitions ?? []) merge(partition.computePlan?.constants);
  return table;
}

function constantName(operand: Operand): string | undefined {
  if (typeof operand !== 'string') return undefined;
  if (operand.startsWith(INPUT_PREFIX) || operand.startsWith(LITERAL_PREFIX)) return undefined;
  if (operand.startsWith(CONSTANT_PREFIX)) return operand.slice(CONSTANT_PREFIX.length);
  if (operand.startsWith('const:')) return operand.slice('const:'.length);
  return undefined;
}

function constantValue(operand: Operand, table: Record<string, number>): number | undefined {
  const name = constantName(operand);
  if (name === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
}

/** 编译器常量表内联：把 `const.<name>` 与常量节点引用替换为自承载的字面量 */
function inlineConstants(nodes: readonly OpNode[], table: Record<string, number>): OpNode[] {
  const constantNodes = new Map<string, Operand>();
  for (const node of nodes) {
    if (node.kind !== 'constant' || node.in.length !== 1) continue;
    const value = parseLiteral(node.in[0]) ?? constantValue(node.in[0], table);
    if (value === undefined || Object.is(value, -0)) continue;
    const literal = makeLiteral(value);
    constantNodes.set(node.id, literal);
    constantNodes.set(typeof node.out === 'number' ? String(node.out) : node.out, literal);
    if (constantName(node.op) !== undefined) constantNodes.set(node.op, literal);
    if (node.op.startsWith(CONSTANT_PREFIX)) {
      constantNodes.set(node.op.slice(CONSTANT_PREFIX.length), literal);
    }
  }
  return nodes.map((node) => {
    let changed = false;
    const inputs = node.in.map((operand) => {
      const inline = constantValue(operand, table);
      if (inline !== undefined && !Object.is(inline, -0)) {
        changed = true;
        return makeLiteral(inline);
      }
      const fromNode = constantNodes.get(
        typeof operand === 'number' ? String(operand) : operand,
      );
      if (fromNode !== undefined && operandKey(fromNode) !== operandKey(operand)) {
        changed = true;
        return fromNode;
      }
      return operand;
    });
    return changed ? { ...node, in: inputs } : node;
  });
}

/**
 * 端点键：T06 把 E 的端点规范化为 `<id>:<port>`，与块级 ID（如 `c1`）不同。
 * 只用裸 `edge.from.id` 去查节点 ID 会解析不到 `c1:op0` 这类函数体算子节点。
 */
function endpointKeys(id: string, port?: string): string[] {
  const keys = [id];
  if (port !== undefined && port !== '') keys.push(`${id}:${port}`, `${id}.${port}`);
  return keys;
}

/** 端点（含限定端口）/ 信号名 → 产生该值的节点 ID */
function endpointProducer(
  refIndex: ReadonlyMap<string, string>,
  id: string,
  port?: string,
  signal?: string,
): string | undefined {
  for (const key of endpointKeys(id, port)) {
    const hit = refIndex.get(`s:${key}`);
    if (hit) return hit;
  }
  return signal !== undefined ? refIndex.get(`s:${signal}`) : undefined;
}

/** 边表 `from` 引用的节点是外部可观察点，折叠 / CSE / 死节点消除均不得删 */
function protectedNodeIds(nodes: readonly OpNode[], edges: readonly Edge[]): Set<string> {
  const refIndex = buildRefIndex(nodes);
  const protectedIds = new Set<string>();
  for (const edge of edges) {
    const producer = endpointProducer(refIndex, edge.from.id, edge.from.port, edge.signal);
    if (producer) protectedIds.add(producer);
  }
  return protectedIds;
}

function refKeysOf(node: OpNode): Set<string> {
  return new Set([
    operandKey(node.out),
    `s:${node.id}`,
    `s:${typeof node.out === 'number' ? node.out : node.out}`,
  ]);
}

/** 把对已删除节点的 `in` 引用统一改写为替代操作数 */
function rewriteOperands(
  nodes: readonly OpNode[],
  fromKeys: ReadonlySet<string>,
  to: Operand,
): OpNode[] {
  return nodes.map((node) => {
    if (!node.in.some((operand) => fromKeys.has(operandKey(operand)))) return node;
    return {
      ...node,
      in: node.in.map((operand) => (fromKeys.has(operandKey(operand)) ? to : operand)),
    };
  });
}

function evaluateFoldable(op: string, args: readonly number[]): number | undefined {
  const spec = PURE_OPERATORS[op];
  if (!spec || args.length !== spec.arity) return undefined;
  const value = spec.eval(...args);
  // 不折叠非有限值与 -0：避免改变严格逐位比对语义
  if (!Number.isFinite(value) || Object.is(value, -0)) return undefined;
  return value;
}

interface PassResult {
  nodes: OpNode[];
  changed: boolean;
  removed: string[];
}

/** 常量折叠：全部输入为字面量且算子为纯函数时，删除节点并内联结果 */
function foldPass(nodes: readonly OpNode[], protectedIds: ReadonlySet<string>, table: Record<string, number>): PassResult {
  const removed: string[] = [];
  let current = [...nodes];
  for (let guard = 0; guard <= current.length; guard += 1) {
    const target = current.find((node) => {
      if (node.kind !== 'operator' || protectedIds.has(node.id)) return false;
      const args: number[] = [];
      for (const operand of node.in) {
        const value = parseLiteral(operand) ?? constantValue(operand, table);
        if (value === undefined) return false;
        args.push(value);
      }
      return evaluateFoldable(node.op, args) !== undefined;
    });
    if (!target) break;
    const args = target.in.map((operand) => (parseLiteral(operand) ?? constantValue(operand, table)) as number);
    const value = evaluateFoldable(target.op, args);
    if (value === undefined) break;
    const keys = refKeysOf(target);
    current = rewriteOperands(
      current.filter((node) => node.id !== target.id),
      keys,
      makeLiteral(value),
    );
    removed.push(target.id);
  }
  return { nodes: current, changed: removed.length > 0, removed };
}

/** CSE：按规范化顺序保留首个等价纯算子节点，后续重复节点引用改写为首节点的 out */
function csePass(nodes: readonly OpNode[], protectedIds: ReadonlySet<string>): PassResult {
  const removed: string[] = [];
  let current = [...nodes];
  for (let guard = 0; guard <= current.length; guard += 1) {
    const representatives = new Map<string, Operand>();
    const duplicate = current.find((node) => {
      if (node.kind !== 'operator' || protectedIds.has(node.id)) return false;
      if (!Object.prototype.hasOwnProperty.call(PURE_OPERATORS, node.op)) return false;
      const key = JSON.stringify([
        node.kind,
        node.op,
        node.period,
        node.in.map(operandKey),
      ]);
      if (!representatives.has(key)) {
        representatives.set(key, node.out);
        return false;
      }
      return true;
    });
    if (!duplicate) break;
    const key = JSON.stringify([
      duplicate.kind,
      duplicate.op,
      duplicate.period,
      duplicate.in.map(operandKey),
    ]);
    const representative = representatives.get(key) as Operand;
    const keys = refKeysOf(duplicate);
    current = rewriteOperands(
      current.filter((node) => node.id !== duplicate.id),
      keys,
      representative,
    );
    removed.push(duplicate.id);
  }
  return { nodes: current, changed: removed.length > 0, removed };
}

/**
 * 外部可观察引用键集合。除分区 computePlan 的 outputs / sinks / roots 外，
 * 还要覆盖 T09 在 optimize 阶段注入的兼容扩展（outputs、boundaries.outputs、
 * probes）与 S 中的 unitdelay 写回端点；这些在 makePlan 之前尚无 computePlan。
 */
function externalOutputRefs(graph: Elaborated): Set<string> {
  const refs = new Set<string>();
  const addEndpoint = (id: string, port?: string): void => {
    for (const key of endpointKeys(id, port)) refs.add(`s:${key}`);
  };
  for (const partition of graph.partitions ?? []) {
    for (const root of partition.roots ?? []) addEndpoint(root.id, root.port);
    const plan = partition.computePlan;
    if (!plan) continue;
    for (const output of plan.outputs ?? []) {
      refs.add(`n:${output.slot}`);
      refs.add(`s:${output.name}`);
    }
    for (const sink of plan.sinks ?? []) {
      refs.add(`n:${sink.slot}`);
      refs.add(`s:${sink.name}`);
      if (sink.blockId !== undefined) addEndpoint(sink.blockId, 'u');
    }
  }
  const extended = graph as Elaborated & {
    outputs?: ReadonlyArray<{ name: string; slot?: number } | string> | Readonly<Record<string, string>>;
    boundaries?: { outputs?: ReadonlyArray<{ name: string; slot?: number } | string> };
    probes?: ReadonlyArray<{ signal?: string; name?: string }>;
    observers?: ReadonlyArray<{ signal?: string; lineId?: string; name?: string }>;
    config?: { probes?: ReadonlyArray<{ signal?: string; name?: string }> };
    /** 使能守卫的使能源与输出源端点：在死节点消除时视为外部观察者，避免使能信号被裁掉 */
    guardEnableRoots?: ReadonlyArray<{ id: string; port?: string }>;
  };
  for (const root of extended.guardEnableRoots ?? []) addEndpoint(root.id, root.port);
  const addName = (name: string): void => { refs.add(`s:${name}`); };
  const collectOutputs = (raw: typeof extended.outputs): void => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') addName(item);
        else {
          addName(item.name);
          if (typeof item.slot === 'number') refs.add(`n:${item.slot}`);
        }
      }
    } else if (typeof raw === 'object') {
      for (const [name, key] of Object.entries(raw as Readonly<Record<string, string>>)) {
        addName(name);
        addName(key);
      }
    }
  };
  collectOutputs(extended.outputs);
  collectOutputs(extended.boundaries?.outputs as typeof extended.outputs);
  for (const probe of [...(extended.probes ?? []), ...(extended.config?.probes ?? [])]) {
    if (probe.signal !== undefined) addName(probe.signal);
    if (probe.name !== undefined) addName(probe.name);
  }
  for (const observer of extended.observers ?? []) {
    if (observer.signal !== undefined) addName(observer.signal);
    if (observer.lineId !== undefined) addName(observer.lineId);
    if (observer.name !== undefined) addName(observer.name);
  }
  for (const state of graph.S ?? []) {
    addEndpoint(state.id, state.port);
    addEndpoint(state.blockId, state.port);
    if (state.kind === 'unitdelay') addEndpoint(state.blockId, 'u');
  }
  return refs;
}

/** W_DYNAMIC_FLOW 不可静态展开流程所在块：其循环体节点全部纳入存活根 */
function dynamicFlowBlockIds(graph: Elaborated): Set<string> {
  const ids = new Set<string>();
  const visit = (diagnostics: readonly { code: string; origin?: { blockId?: string; nodeId?: string } }[]): void => {
    for (const diagnostic of diagnostics) {
      if (diagnostic.code !== DIAGNOSTIC_CODES.W_DYNAMIC_FLOW) continue;
      if (diagnostic.origin?.blockId !== undefined) ids.add(diagnostic.origin.blockId);
      if (diagnostic.origin?.nodeId !== undefined) ids.add(diagnostic.origin.nodeId);
    }
  };
  visit(graph.diagnostics ?? []);
  for (const partition of graph.partitions ?? []) {
    visit(partition.diagnostics ?? []);
    if ((partition.computePlan?.flow.warnings ?? []).includes(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW)) {
      for (const node of partition.computePlan?.nodes ?? []) {
        if (node.blockId !== undefined) ids.add(node.blockId);
        ids.add(node.id);
      }
    }
  }
  return ids;
}

/** 死节点消除：只删无外部观察者、且不被任何存活节点依赖的算子节点 */
function dcePass(
  nodes: readonly OpNode[],
  edges: readonly Edge[],
  protectedIds: ReadonlySet<string>,
  graph: Elaborated,
): PassResult {
  const refIndex = buildRefIndex(nodes);
  const known = new Set<string>();
  for (const node of nodes) {
    known.add(node.id);
    known.add(typeof node.out === 'number' ? String(node.out) : node.out);
  }
  const outputRefs = externalOutputRefs(graph);
  const dynamicBlocks = dynamicFlowBlockIds(graph);
  const guardRootBlocks = new Set(
    (graph as Elaborated & { guardEnableRoots?: ReadonlyArray<{ id: string; port?: string }> })
      .guardEnableRoots?.map((root) => root.id) ?? [],
  );
  const producerOf = (edge: Edge): string | undefined =>
    endpointProducer(refIndex, edge.from.id, edge.from.port, edge.signal);
  const consumerOf = (edge: Edge): string | undefined =>
    endpointProducer(refIndex, edge.to.id, edge.to.port);
  const isExternalObserver = (edge: Edge): boolean =>
    endpointKeys(edge.to.id, edge.to.port).some((key) => outputRefs.has(`s:${key}`)) ||
    (edge.signal !== undefined && outputRefs.has(`s:${edge.signal}`));
  const live = new Set<string>();
  for (const node of nodes) {
    // 源节点、流程控制（含不可静态展开的循环体）、状态输出与边表引用节点一律保留
    if (node.kind !== 'operator' || protectedIds.has(node.id)) live.add(node.id);
    if (outputRefs.has(operandKey(node.out))) live.add(node.id);
    if (outputRefs.has(`s:${node.id}`)) live.add(node.id);
    if (node.blockId !== undefined && dynamicBlocks.has(node.blockId)) live.add(node.id);
    if (dynamicBlocks.has(node.id)) live.add(node.id);
    // 使能守卫的使能源块必须保留在计划中，否则守卫判据在优化期被当作死代码消除
    if (node.blockId !== undefined && guardRootBlocks.has(node.blockId)) live.add(node.id);
  }
  for (const edge of edges) {
    const producer = producerOf(edge);
    if (producer === undefined) continue;
    // 分区 outputs / sinks / roots、对外输出端口、探针与状态写回端点都是外部观察者
    if (isExternalObserver(edge)) { live.add(producer); continue; }
    const consumer = consumerOf(edge);
    if (consumer === undefined && !endpointKeys(edge.to.id, edge.to.port).some((key) => known.has(key))) {
      // 内部边不产生外部观察者；to 端点不在 F 中则视为外部可观察点
      live.add(producer);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    const add = (id: string | undefined): void => {
      if (id && !live.has(id)) {
        live.add(id);
        changed = true;
      }
    };
    for (const node of nodes) {
      if (!live.has(node.id)) continue;
      for (const operand of node.in) add(refIndex.get(operandKey(operand)));
    }
    for (const edge of edges) {
      const consumer = consumerOf(edge);
      if (consumer !== undefined && live.has(consumer)) add(producerOf(edge));
      else if (isExternalObserver(edge)) add(producerOf(edge));
    }
  }
  const removed = nodes
    .filter((node) => node.kind === 'operator' && !protectedIds.has(node.id) && !live.has(node.id))
    .map((node) => node.id);
  return {
    nodes: removed.length ? nodes.filter((node) => !removed.includes(node.id)) : [...nodes],
    changed: removed.length > 0,
    removed,
  };
}

export interface OptimizeOptions {
  /**
   * 跳过常量折叠：类型化仿真模型（存在 dtype 锚点）下，折叠用 double 语义求值，
   * 与目标类型的回绕/单精度舍入语义可能不同，故保留算子节点由类型化解释器求值。
   */
  skipConstantFold?: boolean;
  /**
   * 跳过 CSE：类型化仿真模型中 Convert / TypeSpec 以 identity 算子参与计划，
   * 不同块（不同目标类型/断言）可能具有相同输入，合并会丢失类型约束节点。
   */
  skipCse?: boolean;
}

/**
 * 冻结签名 `OptimizeStage`。返回图只替换 `F` / `E`，其余字段逐字段透传，
 * 因此 `flow.warnings` 与所有诊断保持不变。
 */
export const optimize: (graph: Elaborated, options?: OptimizeOptions) => OptimizeResult = (
  graph: Elaborated,
  options: OptimizeOptions = {},
): OptimizeResult => {
  const table = compilerConstants(graph);
  const removed = new Set<string>();
  let edges = canonicalEdges(graph.E);
  let nodes = canonicalOrder(graph.F, edges);
  const protectedIds = protectedNodeIds(graph.F, edges);
  const skipFold = options.skipConstantFold === true;
  const skipCse = options.skipCse === true;
  // 类型化路径保留常量引用（const.<name>），供类型推定与代码生成按声明类型/参数结构体处理
  if (!skipFold) nodes = inlineConstants(nodes, table);

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    let changed = false;
    for (const run of [
      ...(skipFold ? [] : [() => foldPass(nodes, protectedIds, table)]),
      ...(skipCse ? [] : [() => csePass(nodes, protectedIds)]),
      () => dcePass(nodes, edges, protectedIds, graph),
    ]) {
      const result = run();
      if (!result.changed) continue;
      nodes = result.nodes;
      for (const id of result.removed) removed.add(id);
      changed = true;
    }
    nodes = canonicalOrder(nodes, edges);
    edges = canonicalEdges(edges);
    if (!changed) break;
  }

  return {
    graph: { ...graph, F: nodes, E: edges },
    diagnostics: graph.diagnostics ? [...graph.diagnostics] : [],
    removedNodeIds: [...removed].sort(compareStrings),
  };
};

export const optimizeGraph = optimize;
export default optimize;

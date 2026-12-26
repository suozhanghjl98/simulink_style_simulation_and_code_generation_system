/**
 * T08：各分区 DAG 拓扑排序 → 活跃区间 [i, last_use(i)] → 线性扫描 slot 压缩。
 *
 * 只消费 T00 冻结的 `Elaborated` / `RateInfo` / `Partition` 契约，不导入同波次
 * 任何阶段实现。`MakePlanStage` 签名冻结：`makePlan(graph, rateInfo?)`。
 *
 * 求解器 / 代码生成侧固定执行顺序（03 号 2.6）：
 *   采样边界锁存（sources） → nodes 求值 → sinks 写回 → outputs 赋值
 * `sinks` 仅 unitdelay，统一追加在整张 DAG 求值之后，避免环形 1/z 同拍穿透。
 *
 * 编排层修复轮 R1：
 *  - 分区源 / 汇按 `partitions[].legalSources` 与分区节点集合隔离（GAP-01）；
 *  - outputs / sinks 只按边表与 outputs 声明绑定真实节点输出槽位（GAP-02）；
 *  - `nodes[].op` 只发射 FunctionSpec 注册表算子，literal/constant 走常量内联（GAP-03）；
 *  - 探针登记 `edge.id` → 生产者槽位并标出所属分区（GAP-04）。
 */
import {
  checkShapeLimits,
  equivalentShape,
  formatShape,
  inferArrayShape,
  makeDiagnostic,
  normalizeLegacyShape,
  parseShape,
  shapeSize,
  ShapeError,
} from '@ode/contracts';
import type {
  ComputePlan,
  Diagnostic,
  DiagnosticOrigin,
  InitialValues,
  Edge,
  Elaborated,
  ExecutablePlan,
  FlattenedObserver,
  GraphEndpoint,
  GuardDecl,
  GuardKey,
  InputDecl,
  InputSourceDef,
  MakePlanStage,
  OpNode,
  Operand,
  OutputDecl,
  Partition,
  PartitionKind,
  Period,
  PlanNode,
  PlanNodeKind,
  PlanOutput,
  PortRef,
  Probe,
  ProbeBinding,
  RateGroup,
  RateInfo,
  ResolvedParameter,
  SignalStoreMeta,
  Sink,
  SolverConfig,
  Source,
  SourceKind,
  StateLayout,
  StateLayoutEntry,
  StateNode,
  TickTable,
} from '@ode/contracts';
import { FUNCTION_SPECS, FUNCTION_SPEC_IDS } from '../../blockspecs/src/functions';
import { resolveBinaryOperatorId, resolveUnaryOperatorId } from './body/operators';

/* ------------------------------------------------------------------ *
 * 图附加信息：Elaborated 未冻结的字段以可选结构读取，缺失时全部有确定性回退。
 * 这样 T09 可以直接把 T06/T07 的产物喂进来，也可用构造 fixture 独立自测。
 * ------------------------------------------------------------------ */
/** §3.0 已裁定契约：Guard 声明直接复用 @ode/contracts */
export type PlanGuardDecl = GuardDecl;

/** 带 guard 标注的计划节点（可选字段；缺省即无条件） */
export type GuardedPlanNode = PlanNode & { guard?: GuardKey };
export type GuardedComputePlan = ComputePlan & {
  guards?: readonly GuardDecl[];
  stateLayout?: StateLayout;
};
export type GuardedExecutablePlan = ExecutablePlan & { guards?: readonly GuardDecl[] };

/** 守卫端点 → ComputePlan 槽位的解析结果（仿真侧运行时消费，避免跨包重复解析边表） */
export interface PlanGuardBinding {
  guard: GuardKey;
  /** 使能信号对应的 Operand（固定源槽位 / lit: / const. / 可调输入名） */
  enable?: Operand;
  /** disabledOutput='reset' 时禁用步要写入的槽位 → initialOutput */
  disabledResets?: Array<{ slot: number; value: number }>;
  /** 本分区是否为该守卫 Outport 保持寄存器的权威写入方（否则只读） */
  holdSource?: boolean;
  /** 各 Outport 的独立保持寄存器绑定（按所在分区的槽位解析） */
  outportHolds?: Array<{
    /** 对应 GuardDecl.outportSources 中的下标（与保持寄存器布局一致） */
    index: number;
    name: string;
    /** 上游生产者槽位（active 步采样） */
    slot: number;
    /** 独立保持寄存器源槽位（外部消费者读取） */
    holdSlot: number;
    size: number;
    initialOutput: number;
    disabledOutput: 'hold' | 'reset';
  }>;
}

export interface PlanGraphExtras {
  constants?: Record<string, number>;
  outputs?: ReadonlyArray<OutputDecl | string> | Readonly<Record<string, string>>;
  inputs?: ReadonlyArray<InputDecl | string>;
  probes?: readonly Probe[];
  observers?: readonly FlattenedObserver[];
  /** 内部通道：状态端点 ID → x0 初值（二维数组保留层次以推导 mat[R,C]） */
  initialValues?: Record<string, number | number[] | number[][]>;
  /** 数组常量块 ID → 常量数组值（保留二维层次以推导 ShapeSpec） */
  constantValues?: Record<string, number[] | number[][]>;
  /** 块 ID / 状态端点 ID → 显式 ShapeSpec（优先于连线 shape，须与 x0 相容） */
  blockShapes?: Record<string, string>;
  /** 数组方言 Compute 输入/输出端口形状（端口名 → ShapeSpec） */
  inputShapes?: Record<string, string>;
  outputShapes?: Record<string, string>;
  /** 编译期常量数组 ROM（行主序扁平数值，键为常量名） */
  romConstants?: Record<string, number[]>;
  /** 优化前注入合成标量端口节点（仅数组方言输出行主序保活） */
  F?: OpNode[];
  E?: Edge[];
  solverConfig?: SolverConfig;
  config?: { solver?: SolverConfig; probes?: readonly Probe[] };
  boundaries?: { inputs?: readonly InputDecl[]; outputs?: readonly OutputDecl[]; constants?: Record<string, number> };
  /** 不可展开流程循环体单次执行最坏情况的固定槽位数 */
  maxLoopBodySlots?: number;
  flowWarnings?: readonly string[];
  /** 采样边界 / 状态初值别名 */
  stateInitialValues?: Record<string, number>;
  /** 已解析的全局参数表（代码生成 const struct 元数据） */
  parameters?: Record<string, ResolvedParameter>;
  /** 信号变量存储元数据 */
  signalStores?: SignalStoreMeta[];
  /** Constant 块值来自全局参数的块 ID → 参数名（Source.name 透传） */
  constantParamRefs?: Record<string, string>;
  /** 使能守卫声明；非空时写入 discretePlan / continuousPlan / executable */
  guards?: readonly PlanGuardDecl[];
  /** 展平节点 guard 标注（blockId → GuardKey）；兼容 T2 的多种透传形态 */
  guardByBlockId?: Readonly<Record<string, string>>;
  nodeGuards?: Readonly<Record<string, string>>;
  flattenedNodes?: ReadonlyArray<{ id: string; guard?: string }>;
}

export type PlanGraph = Elaborated & PlanGraphExtras;

/** 固定求值顺序；sinks 与 outputs 均为 nodes 之后的独立阶段 */
export const PLAN_EXECUTION_ORDER = [
  'boundary-latch',
  'nodes',
  'sinks',
  'outputs',
] as const;
export type PlanExecutionPhase = (typeof PLAN_EXECUTION_ORDER)[number];

/** 便于 T10 / T13 / 审计侧显式拿到阶段序列 */
export function executionSequence(plan: ComputePlan): PlanExecutionPhase[] {
  const phases: PlanExecutionPhase[] = ['boundary-latch'];
  for (let i = 0; i < plan.nodes.length; i += 1) phases.push('nodes');
  for (let i = 0; i < plan.sinks.length; i += 1) phases.push('sinks');
  for (let i = 0; i < plan.outputs.length; i += 1) phases.push('outputs');
  return phases;
}

/* ------------------------- FunctionSpec 注册表口径 ------------------------- */

/** 30 个 FunctionSpec.id；`nodes[].op` 只允许这些算子（statement 节点除外） */
const REGISTERED_OPS: ReadonlySet<string> = new Set(FUNCTION_SPEC_IDS);

function operatorArity(op: string): number | undefined {
  return FUNCTION_SPECS[op]?.signature.arity;
}

/* ------------------------------- 引用解析 ------------------------------- */

type Ref =
  | { kind: 'node'; id: string }
  | { kind: 'source'; slot: number }
  | { kind: 'constant'; name: string }
  | { kind: 'literal'; value: number }
  | { kind: 'unknown'; raw: Operand };

interface WorkNode {
  id: string;
  op: string;
  in: Operand[];
  out: number | string;
  blockId?: string;
  period: Period;
  kind: OpNode['kind'];
  /** 规范化节点生成顺序（F + 分区节点合并后的下标），拓扑序用它做稳定平局裁决 */
  order: number;
}

const SOURCE_KIND_BY_STATE: Record<StateNode['kind'], SourceKind> = {
  integrator: 'integrator-state',
  zoh: 'zoh-latch',
  unitdelay: 'unitdelay-state',
};

/** 端点键：带端口限定的键优先，裸 id 只作最后兜底（避免同块多端口串值） */
function endpointKeys(id: string, port?: string): string[] {
  const keys: string[] = [];
  if (port !== undefined && port !== '') keys.push(`${id}:${port}`, `${id}.${port}`);
  keys.push(id);
  return keys;
}

/** 端点 ID 剥离端口后缀取块基名（与 graph.ts resolve 的 `id:port` 形式对齐） */
function endpointBaseOf(id: string): string {
  const idx = id.search(/[:./#]/);
  return idx > 0 ? id.slice(0, idx) : id;
}

/** 端点规范化键（别名不动点传播用，只用带端口形式） */
function canonicalEndpoint(ep: GraphEndpoint): string {
  return ep.port !== undefined && ep.port !== '' ? `${ep.id}:${ep.port}` : ep.id;
}

/** 键的末段（信号名 / 端口名），用于 outputs 按声明名绑定 */
function tailOf(key: string): string {
  const at = Math.max(key.lastIndexOf(':'), key.lastIndexOf('.'));
  return at < 0 ? key : key.slice(at + 1);
}

/** 去掉 T04/T07 的伪算子前缀，得到常量名 / 字面量 / 输入名 */
function stripPseudoPrefix(raw: string): string {
  const hit = /^(?:@(?:lit|const|input)[:.]|lit:|literal:|const[.:]|constant:|input:)(.*)$/.exec(raw);
  return hit ? hit[1] : raw;
}

function numericValue(raw: Operand, constants: Record<string, number>): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  const text = stripPseudoPrefix(String(raw));
  if (text === '') return undefined;
  const value = Number(text);
  if (Number.isFinite(value)) return value;
  if (Object.prototype.hasOwnProperty.call(constants, text)) return constants[text];
  return undefined;
}

function isPseudoNode(node: WorkNode): boolean {
  if (node.kind === 'constant' || node.kind === 'input') return true;
  if (node.op === 'constant' || node.op === 'literal' || node.op === 'input') return true;
  return /^(?:@(?:lit|const|input)[:.]|lit:|literal:|const[.:]|constant:|input:)/.test(node.id) ||
    /^(?:@(?:lit|const|input)[:.]|lit:|literal:|constant:)/.test(node.op);
}

function normalizeNodeOp(node: WorkNode): { op: string; tokens: Operand[]; statement: boolean } {
  if (node.kind === 'statement') return { op: node.op, tokens: node.in, statement: true };
  let op = node.op;
  if (!REGISTERED_OPS.has(op)) {
    const mapped = node.in.length === 1
      ? resolveUnaryOperatorId(op)
      : resolveBinaryOperatorId(op);
    if (mapped !== undefined) op = mapped;
  }
  if (!REGISTERED_OPS.has(op)) {
    // 非法 / 未知算子不发射为 op 节点语义：退化为 identity 保留值链，绝不污染注册表口径
    return { op: 'identity', tokens: node.in.slice(0, 1), statement: false };
  }
  return { op, tokens: node.in, statement: false };
}

function addKey(map: Map<string, Ref>, key: string | undefined | null, ref: Ref): void {
  if (key === undefined || key === null || key === '') return;
  if (!map.has(key)) map.set(key, ref);
}

/** 由 OpNode.op / kind 推断 PlanNode.kind（分支/定界循环语句序列） */
export function planNodeKind(node: Pick<OpNode, 'op' | 'kind'>): PlanNodeKind {
  if (node.kind !== 'statement') return 'op';
  const op = node.op.toLowerCase();
  if (op.includes('general-for') || op.includes('while')) return 'general-for';
  if (op.includes('bounded-for') || op.includes('for')) return 'bounded-for';
  if (op.includes('if') || op.includes('else') || op.includes('branch')) return 'if';
  if (op.includes('return')) return 'return';
  return 'assign';
}

/* --------------------------- Guard 标注归属 --------------------------- */

function startsWithSegment(text: string, prefix: string): boolean {
  if (!text.startsWith(prefix)) return false;
  const next = text[prefix.length];
  return next === '/' || next === ':' || next === '.' || next === '\u0000';
}

/** 从块 ID 与声明的守卫实例路径推断所属守卫（取最深匹配） */
function inferGuardOfId(
  id: string | undefined,
  guards: readonly PlanGuardDecl[],
): string | undefined {
  if (!id || guards.length === 0) return undefined;
  let best: string | undefined;
  for (const decl of guards) {
    const path = (decl.guard || decl.instanceId || '')
      .split('\u0000').filter(Boolean).join('/');
    if (path === '') continue;
    if (id === path || startsWithSegment(id, path)) {
      const key = decl.guard || path;
      if (best === undefined || key.length > best.length) best = key;
    }
  }
  return best;
}

/** 汇总 F / 分区节点 / 边 / extras 上的 guard 标注，键为 blockId 或节点 id */
function collectGuardByBlock(graph: Elaborated, g: PlanGraphExtras): Map<string, string> {
  const map = new Map<string, string>();
  const put = (key: string | undefined, guard: string | undefined): void => {
    if (!key || !guard) return;
    if (!map.has(key) || guard.length > (map.get(key)?.length ?? 0)) map.set(key, guard);
  };
  for (const [key, guard] of Object.entries(g.guardByBlockId ?? {})) put(key, guard);
  for (const [key, guard] of Object.entries(g.nodeGuards ?? {})) put(key, guard);
  for (const node of g.flattenedNodes ?? []) put(node.id, node.guard);
  const all: OpNode[] = [];
  for (const f of graph.F ?? []) all.push(f);
  for (const p of graph.partitions ?? []) for (const n of p.nodes ?? []) all.push(n);
  for (const n of all) {
    const guard = (n as OpNode & { guard?: string }).guard;
    put(n.blockId, guard);
    put(n.id, guard);
  }
  const putEdge = (e: Edge): void => {
    const guard = (e as Edge & { guard?: string }).guard;
    if (!guard) return;
    const inferred = inferGuardOfId(e.to.id, g.guards ?? []);
    // 边守卫仅作确认：只有当终点 ID 也落在该守卫实例路径下时才归属，避免把
    // 受控源驱动的无条件终点误标成受控节点
    if (inferred !== undefined && (inferred === guard || startsWithSegment(inferred, guard))) {
      put(e.to.id, guard);
    }
  };
  for (const e of graph.E ?? []) putEdge(e);
  for (const p of graph.partitions ?? []) for (const e of p.edges ?? []) putEdge(e);
  return map;
}

/** 归属单个节点：显式标注优先，其次 blockId / 节点 id 前缀与声明路径推断 */
function guardOfWorkNode(
  node: WorkNode,
  guards: readonly PlanGuardDecl[],
  guardByBlock: ReadonlyMap<string, string>,
): string | undefined {
  const own = (node as WorkNode & { guard?: string }).guard;
  if (own) return own;
  let best: string | undefined;
  const consider = (key: string | undefined): void => {
    if (!key) return;
    const hit = guardByBlock.get(key) ?? inferGuardOfId(key, guards);
    if (hit && (best === undefined || hit.length > best.length)) best = hit;
  };
  consider(node.blockId);
  consider(node.id);
  for (const [key, guard] of guardByBlock) {
    if (node.blockId && startsWithSegment(node.blockId, key)) {
      if (best === undefined || guard.length > best.length) best = guard;
    }
  }
  return best;
}

interface GraphContext {
  lookup: Map<string, Ref>;
  /** 全部节点（graph.F ∪ partitions[].nodes，跨分区），按原始下标 */
  all: WorkNode[];
  sources: Source[];
  sourceById: Map<string, Source>;
  constants: Record<string, number>;
  fixedSlots: number;
  loopBodySlots: number;
  /** 边表中 to 端点 → 消费节点 id */
  consumers: Map<string, string>;
  /** 端点 / signal → 生产者引用（别名不动点传播后的只读视图） */
  edgeRefs: Map<string, Ref>;
  /** Constant 块的常量源槽位 → 字面量值（探针按 lit: 直接读取，不依赖执行器槽位） */
  constantSourceValues: Map<number, number>;
  /** 被状态输入 / 模型输出绑定的字面量 → 常量源槽位（按需分配，普通内联操作数不占槽位） */
  literalSlots: Map<number, number>;
  /** 含真实算子节点的块 ID：其端点上的字面量别名（过程式局部赋值传播）不可当作常量生产者 */
  blockHasOps: ReadonlySet<string>;
  /** edge.id → 生产者引用（探针按边 ID 绑定） */
  edgeProducers: Map<string, Ref>;
  edges: readonly Edge[];
  states: readonly StateNode[];
  partitions: readonly Partition[];
  /** 常值初值型变量对应的隐藏状态块 ID（无输入/无写回，不生成 sink） */
  constantStoreBlockIds: ReadonlySet<string>;
  /** Constant 块 ID → 全局参数名 */
  constantParamRefs: Record<string, string>;
  /** 是否存在 Signal Write 变量存储（新特性模型需保留全部离散状态源槽位） */
  hasSignalStores: boolean;
  /** 使能守卫声明（空数组表示无条件模型） */
  guards: readonly PlanGuardDecl[];
  /** 展平节点 guard 归属表 */
  guardByBlock: ReadonlyMap<string, string>;
  /** 起始槽位 → 非 scalar ShapeSpec（仅非 scalar 登记） */
  slotShapes: Record<number, string>;
  /** 数组常量源槽位 → 行主序字面量 */
  constantSourceArrays: Map<number, number[]>;
  /** 状态块 ID → ShapeSpec（含 scalar） */
  stateShapes: Map<string, string>;
  /** 编译期常量数组 ROM（行主序扁平数值，键为常量名） */
  romConstants: Record<string, number[]>;
  /** 数组方言非标量输入端口 → 已绑定固定源起始槽位与形状 */
  expandedInputs: Map<string, { slot: number; size: number; shape: string }>;
  /** 数组方言非标量输出端口 → 合成标量节点与形状 */
  expandedOutputs: Map<string, { ids: string[]; size: number; shape: string }>;
  /** 数组方言非标量输出端口（块限定 blockId:port）→ 合成标量节点与形状 */
  expandedOutputByBlock: Map<string, {
    ids: string[];
    size: number;
    shape: string;
    blockId: string;
    port: string;
  }>;
}

function readExtras(graph: Elaborated): PlanGraphExtras {
  return graph as PlanGraph;
}

/* --------------------------- 形状推导辅助 --------------------------- */

type RawShapeValue = number | number[] | number[][];

/** 行主序扁平化：number[][] → number[]；number[] / number 保持元素顺序 */
function flattenRowMajor(value: RawShapeValue): number[] {
  if (typeof value === 'number') return [value];
  if (value.length > 0 && Array.isArray(value[0])) {
    return (value as number[][]).flatMap((row) => row);
  }
  return value as number[];
}

/** 由数组初值推导规范化 ShapeSpec（二维 → mat[R,C]，一维 → vec[N]） */
function shapeOfArrayValue(value: RawShapeValue): string {
  return formatShape(parseShape(inferArrayShape(value)));
}

/** 把 ShapeError / 其他异常转换为正式诊断，不中断编译 */
function diagnoseShapeError(
  err: unknown,
  diagnostics: Diagnostic[],
  path: string,
  origin?: DiagnosticOrigin,
): void {
  const code = err instanceof ShapeError ? err.code : 'E_SHAPE';
  const message = err instanceof Error ? err.message : String(err);
  diagnostics.push(makeDiagnostic(
    code,
    message,
    path,
    origin !== undefined ? { origin } : {},
  ));
}

function parseShapeSpec(
  spec: string,
  diagnostics: Diagnostic[],
  path: string,
  origin?: DiagnosticOrigin,
): string | undefined {
  try {
    return formatShape(parseShape(spec));
  } catch (err) {
    diagnoseShapeError(err, diagnostics, path, origin);
    return undefined;
  }
}

/** 从字符串化的 JSON 数组字面量解析数组值；非数组返回 undefined */
function parseArrayLiteral(raw: unknown): RawShapeValue | undefined {
  if (Array.isArray(raw)) return raw as RawShapeValue;
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!text.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as RawShapeValue) : undefined;
  } catch {
    return undefined;
  }
}

/** 连线上的 shape / 历史 dimension+type 推导；字段缺省时返回 undefined */
function edgeShapeOf(
  e: Edge,
  diagnostics: Diagnostic[],
): string | undefined {
  const extras = e as Edge & { shape?: string; dimension?: number; type?: string };
  if (extras.shape !== undefined) {
    return parseShapeSpec(extras.shape, diagnostics, `/edges/${e.id}/shape`, { lineId: e.id });
  }
  if (extras.dimension !== undefined || extras.type === 'vector') {
    try {
      return normalizeLegacyShape(extras.type, extras.dimension);
    } catch (err) {
      diagnoseShapeError(err, diagnostics, `/edges/${e.id}`, { lineId: e.id });
      return undefined;
    }
  }
  return undefined;
}

function shapeOfInputDecl(
  decl: InputDecl,
  diagnostics: Diagnostic[],
): string | undefined {
  const origin: DiagnosticOrigin = { blockId: decl.name };
  if (decl.shape !== undefined) {
    return parseShapeSpec(decl.shape, diagnostics, `/inputs/${decl.name}/shape`, origin);
  }
  if (Array.isArray(decl.default)) {
    try {
      return shapeOfArrayValue(decl.default as RawShapeValue);
    } catch (err) {
      diagnoseShapeError(err, diagnostics, `/inputs/${decl.name}/default`, origin);
      return undefined;
    }
  }
  if (decl.dimension !== undefined || decl.type === 'vector') {
    try {
      return normalizeLegacyShape(decl.type, decl.dimension);
    } catch (err) {
      diagnoseShapeError(err, diagnostics, `/inputs/${decl.name}`, origin);
      return undefined;
    }
  }
  return 'scalar';
}

/** 状态块形状推导：x0 数组优先 → blockShapes 相容校验/覆盖 → 连线 shape → scalar */
function resolveStateShape(
  s: StateNode,
  edges: readonly Edge[],
  g: PlanGraphExtras,
  rawInitial: Record<string, RawShapeValue>,
  diagnostics: Diagnostic[],
): string {
  const origin: DiagnosticOrigin = { blockId: s.blockId, nodeId: s.id };
  let derived: string | undefined;
  for (const key of [s.id, s.blockId]) {
    const raw = rawInitial[key];
    if (raw === undefined) continue;
    try {
      const spec = shapeOfArrayValue(raw);
      if (spec !== 'scalar') { derived = spec; break; }
    } catch (err) {
      diagnoseShapeError(err, diagnostics, `/initialValues/${key}`, origin);
      break;
    }
  }
  const declared = [s.id, s.blockId]
    .map((key) => g.blockShapes?.[key])
    .find((v) => v !== undefined);
  let shape = derived;
  if (declared !== undefined) {
    const spec = parseShapeSpec(declared, diagnostics, `/blockShapes/${s.id}`, origin);
    if (spec !== undefined) {
      if (derived !== undefined && !equivalentShape(derived, spec)) {
        diagnostics.push(makeDiagnostic(
          'E_SHAPE',
          `状态块 ${s.blockId} 声明形状 ${spec} 与初值推导形状 ${derived} 冲突`,
          `/blockShapes/${s.id}`,
          { origin },
        ));
        shape = derived;
      } else {
        shape = spec === 'scalar' ? undefined : spec;
        if (derived !== undefined && spec === 'scalar') {
          diagnostics.push(makeDiagnostic(
            'E_SHAPE',
            `状态块 ${s.blockId} 声明标量形状但初值为数组 ${derived}`,
            `/blockShapes/${s.id}`,
            { origin },
          ));
          shape = derived;
        }
      }
    }
  }
  const stateBases = new Set([endpointBaseOf(s.id), endpointBaseOf(s.blockId)]);
  for (const e of edges) {
    if (!stateBases.has(endpointBaseOf(e.from.id)) &&
        !stateBases.has(endpointBaseOf(e.to.id))) continue;
    const edgeSpec = edgeShapeOf(e, diagnostics);
    if (edgeSpec === undefined || edgeSpec === 'scalar') continue;
    if (shape !== undefined && !equivalentShape(shape, edgeSpec)) {
      diagnostics.push(makeDiagnostic(
        'E_SHAPE',
        `状态块 ${s.blockId} 形状 ${shape} 与连线 ${e.id} 形状 ${edgeSpec} 冲突`,
        `/edges/${e.id}/shape`,
        { origin: { ...origin, lineId: e.id } },
      ));
    } else if (shape === undefined) {
      shape = edgeSpec;
    }
  }
  return shape ?? 'scalar';
}

const EXPANDED_SUFFIX = /^(.+)__(\d+)$/;

interface ExpandedInputPort {
  port: string;
  shape: string;
  size: number;
  blockIds: Set<string>;
}

/** 从展开标量 IR 的 u__0..u__{N-1} 反推端口向量跨度（仅 g.inputShapes 声明的非标量端口） */
function detectExpandedInputs(
  all: readonly WorkNode[],
  edges: readonly Edge[],
  inputShapes: Record<string, string>,
): ExpandedInputPort[] {
  const found = new Map<string, ExpandedInputPort>();
  const visit = (token: Operand, blockId?: string): void => {
    if (typeof token !== 'string') return;
    const hit = EXPANDED_SUFFIX.exec(token);
    if (!hit) return;
    let port = hit[1]!;
    const owner = blockId !== undefined ? (blockId.split(/[:.]/)[0] ?? blockId) : undefined;
    // 带块前缀的展开分量（如 ml_slice:A__0 / 端点 ml_index:v__0）剥离前缀后才是端口名
    const sep = port.search(/[:.]/);
    if (sep >= 0 && (owner === undefined || port.slice(0, sep) === owner)) {
      port = port.slice(sep + 1);
    }
    const index = Number(hit[2]);
    const shape = inputShapes[port];
    if (shape === undefined || shape === 'scalar') return;
    let size: number;
    try { size = shapeSize(shape); } catch { return; }
    if (!Number.isSafeInteger(index) || index < 0 || index >= size) return;
    let entry = found.get(port);
    if (entry === undefined) {
      entry = { port, shape, size, blockIds: new Set<string>() };
      found.set(port, entry);
    }
    if (owner) entry.blockIds.add(owner);
  };
  for (const n of all) for (const token of n.in) visit(token, n.blockId);
  for (const e of edges) {
    visit(e.from.id, e.from.id);
    visit(e.to.id, e.to.id);
    if (e.from.port !== undefined) visit(e.from.port, e.from.id);
    if (e.to.port !== undefined) visit(e.to.port, e.to.id);
  }
  return [...found.values()].sort((a, b) => a.port.localeCompare(b.port));
}

/** 解析展开输入端口的上游固定源起始槽位；无上游时按向量端口新建输入源 */
function resolveExpandedInputBase(
  entry: ExpandedInputPort,
  edges: readonly Edge[],
  lookup: ReadonlyMap<string, Ref>,
  edgeRefs: ReadonlyMap<string, Ref>,
  sourceById: ReadonlyMap<string, Source>,
  pushSource: (
    id: string, kind: SourceKind, blockId?: string, period?: Period,
    name?: string, size?: number, shape?: string,
  ) => Source,
): number {
  const refOf = (key: string): Ref | undefined => lookup.get(key) ?? edgeRefs.get(key);
  for (const e of edges) {
    const belongs = entry.blockIds.has(e.to.id) ||
      [...entry.blockIds].some((b) => e.to.id === b || e.to.id === `${b}:${entry.port}`);
    if (!belongs || (e.to.port !== undefined && e.to.port !== entry.port &&
        e.to.id !== `${entry.port}`)) continue;
    for (const key of [...endpointKeys(e.from.id, e.from.port), ...(e.signal !== undefined ? [e.signal] : [])]) {
      const ref = refOf(key);
      if (ref?.kind === 'source') return ref.slot;
    }
  }
  const existing = sourceById.get(entry.port);
  if (existing !== undefined && (existing.size ?? 1) >= entry.size) return existing.slot;
  return pushSource(entry.port, 'input', undefined, undefined, entry.port, entry.size, entry.shape).slot;
}

/** 收集非标量输出端口的合成逐标量 identity 节点（行主序） */
function detectExpandedOutputs(
  all: readonly WorkNode[],
  outputShapes: Record<string, string>,
): Map<string, { ids: string[]; size: number; shape: string }> {
  const result = new Map<string, { ids: string[]; size: number; shape: string }>();
  for (const [port, shape] of Object.entries(outputShapes)) {
    if (shape === 'scalar') continue;
    let size: number;
    try { size = shapeSize(shape); } catch { continue; }
    const prefix = `:out:${port}__`;
    const matches = all.filter((n) => n.id.includes(prefix) && EXPANDED_SUFFIX.test(n.id));
    if (matches.length !== size) continue;
    const ids = matches
      .sort((a, b) => {
        const ia = Number(EXPANDED_SUFFIX.exec(a.id)![2]);
        const ib = Number(EXPANDED_SUFFIX.exec(b.id)![2]);
        return ia - ib;
      })
      .map((n) => n.id);
    if (ids.every((id, k) => EXPANDED_SUFFIX.exec(id)![2] === String(k))) {
      result.set(port, { ids, size, shape });
    }
  }
  return result;
}

/** 按块限定收集数组方言输出端口的逐标量 identity 节点，避免多 Compute 同名端口互相覆盖 */
function detectExpandedOutputsByBlock(
  all: readonly WorkNode[],
  outputShapes: Record<string, string>,
): GraphContext['expandedOutputByBlock'] {
  const result: GraphContext['expandedOutputByBlock'] = new Map();
  const groups = new Map<string, Array<{ id: string; k: number }>>();
  for (const n of all) {
    const m = /^(.+):out:([^:]+)__(\d+)$/.exec(n.id);
    if (!m) continue;
    const key = `${m[1]}:${m[2]}`;
    const list = groups.get(key) ?? [];
    list.push({ id: n.id, k: Number(m[3]) });
    groups.set(key, list);
  }
  for (const [key, list] of groups) {
    list.sort((a, b) => a.k - b.k);
    if (!list.every((item, k) => item.k === k)) continue;
    const sep = key.lastIndexOf(':');
    const blockId = key.slice(0, sep);
    const port = key.slice(sep + 1);
    const shape = outputShapes[port];
    if (shape === undefined || shape === 'scalar') continue;
    let size: number;
    try { size = shapeSize(shape); } catch { continue; }
    if (size !== list.length) continue;
    result.set(key, { ids: list.map((item) => item.id), size, shape, blockId, port });
  }
  return result;
}

function collectContext(graph: Elaborated, rateInfo?: RateInfo, diagnostics: Diagnostic[] = []): GraphContext {
  const g = readExtras(graph);
  const states = graph.S ?? [];
  const edges = graph.E ?? [];
  const partitions = graph.partitions ?? [];
  const constants: Record<string, number> = {
    ...(g.boundaries?.constants ?? {}),
    ...(g.constants ?? {}),
  };
  // 常数项（kind='constant'）标量按编译期内联字面量处理，不进 model_params
  for (const [name, decl] of Object.entries(g.parameters ?? {})) {
    if (decl.kind === 'constant' && typeof decl.value === 'number') constants[name] = decl.value;
  }

  // F 与 partitions[].nodes 合并：T06/T07 的真实算子节点只出现在分区里，
  // 不能只按 graph.F 构造 all，否则 add/mul 等算子会被漏掉（GAP-03）。
  const merged: OpNode[] = [];
  const seen = new Set<string>();
  const push = (node: OpNode): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    merged.push(node);
  };
  for (const f of graph.F ?? []) push(f);
  for (const p of partitions) for (const n of p.nodes ?? []) push(n);
  const all: WorkNode[] = merged.map((f, order) => ({
    id: f.id,
    op: f.op,
    in: [...f.in],
    out: f.out,
    ...(f.blockId !== undefined ? { blockId: f.blockId } : {}),
    period: f.period,
    kind: f.kind,
    order,
  }));

  const lookup = new Map<string, Ref>();
  const sources: Source[] = [];
  const sourceById = new Map<string, Source>();
  const constantSourceValues = new Map<number, number>();
  const constantSourceArrays = new Map<number, number[]>();
  const slotShapes: Record<number, string> = {};
  const stateShapes = new Map<string, string>();
  let fixedSourceSlots = 0;

  /** 分配连续固定槽位；size>1 时占用 [slot, slot+size) 并登记起始槽位形状 */
  const pushSource = (
    id: string,
    kind: SourceKind,
    blockId?: string,
    period?: Period,
    name?: string,
    size?: number,
    shape?: string,
  ): Source => {
    const existing = sourceById.get(id);
    if (existing) return existing;
    const span = size !== undefined && Number.isSafeInteger(size) && size > 1 ? size : 1;
    const spec = span > 1 ? (shape ?? `vec[${span}]`) : undefined;
    const src = {
      slot: fixedSourceSlots,
      kind,
      id,
      ...(name !== undefined ? { name } : {}),
      ...(period !== undefined ? { period } : {}),
      ...(span > 1 && spec !== undefined ? { size: span, shape: spec } : {}),
    } as Source;
    fixedSourceSlots += span;
    sources.push(src);
    sourceById.set(id, src);
    if (spec !== undefined) slotShapes[src.slot] = spec;
    return src;
  };

  const rawInitial: Record<string, RawShapeValue> = {
    ...(g.initialValues ?? {}),
    ...(g.stateInitialValues ?? {}),
  };

  // 1) 状态元件：形状由 x0 数组推导（优先），缺省按连线 shape / blockShapes，
  //    均缺省则 scalar。多元素状态占连续固定槽位跨度。
  const sortedStates = [...states].sort((a, b) => a.id.localeCompare(b.id));
  for (const s of sortedStates) {
    stateShapes.set(s.id, resolveStateShape(s, edges, g, rawInitial, diagnostics));
  }
  for (const s of sortedStates) {
    const shape = stateShapes.get(s.id) ?? 'scalar';
    const size = shape === 'scalar' ? 1 : shapeSize(shape);
    const src = pushSource(s.id, SOURCE_KIND_BY_STATE[s.kind], s.blockId, s.period, s.port, size, shape);
    const ref: Ref = { kind: 'source', slot: src.slot };
    for (const key of endpointKeys(s.id, s.port)) addKey(lookup, key, ref);
    addKey(lookup, s.blockId, ref);
    for (const key of endpointKeys(s.blockId, s.port)) addKey(lookup, key, ref);
  }

  // 2) 外部输入 / 编译器常量 / 分区合法源，均为固定槽位，不参与复用。
  const inputNames = new Set<string>();
  const inputShapes = new Map<string, string>();
  for (const decl of g.boundaries?.inputs ?? g.inputs ?? []) {
    const name = typeof decl === 'string' ? decl : decl.name;
    inputNames.add(name);
    if (typeof decl !== 'string') {
      const spec = shapeOfInputDecl(decl, diagnostics);
      if (spec !== undefined) inputShapes.set(name, spec);
    }
  }
  const sortedInputs = [...inputNames].sort();
  for (const name of sortedInputs) {
    const shape = inputShapes.get(name) ?? 'scalar';
    const size = shape === 'scalar' ? 1 : shapeSize(shape);
    const src = pushSource(name, 'input', undefined, undefined, name, size, shape);
    addKey(lookup, name, { kind: 'source', slot: src.slot });
  }
  for (const f of all) {
    if (f.kind === 'input' || f.op === 'input') {
      const name = stripPseudoPrefix(f.id) || stripPseudoPrefix(String(f.out));
      const src = pushSource(name, 'input', f.blockId, f.period, name);
      const ref: Ref = { kind: 'source', slot: src.slot };
      addKey(lookup, f.id, ref);
      addKey(lookup, String(f.out), ref);
      addKey(lookup, name, ref);
    } else if (f.kind === 'constant' && f.blockId !== undefined) {
      // Constant 数组值：行主序连续常量源槽位（不占状态、无节点开销），登记 slotShapes。
      const candidateName = stripPseudoPrefix(String(f.out)) || stripPseudoPrefix(f.id);
      const paramArray = g.parameters !== undefined && candidateName !== '' &&
        Object.prototype.hasOwnProperty.call(g.parameters, candidateName)
        ? (g.parameters[candidateName] as unknown as { value?: unknown }).value
        : undefined;
      const arrayValue = g.constantValues?.[f.blockId] ??
        parseArrayLiteral(f.out) ??
        parseArrayLiteral(String(f.out)) ??
        parseArrayLiteral(f.id) ??
        (f.in.length === 1 ? parseArrayLiteral(String(f.in[0])) : undefined) ??
        parseArrayLiteral(paramArray);
      if (arrayValue !== undefined) {
        const origin: DiagnosticOrigin = { blockId: f.blockId, nodeId: f.id };
        let spec: string | undefined;
        try {
          spec = shapeOfArrayValue(arrayValue);
        } catch (err) {
          diagnoseShapeError(err, diagnostics, `/constantValues/${f.blockId}`, origin);
        }
        const declared = g.blockShapes?.[f.blockId];
        if (declared !== undefined) {
          const declaredSpec = parseShapeSpec(declared, diagnostics, `/blockShapes/${f.blockId}`, origin);
          if (declaredSpec !== undefined && spec !== undefined && !equivalentShape(spec, declaredSpec)) {
            diagnostics.push(makeDiagnostic(
              'E_SHAPE',
              `Constant 块 ${f.blockId} 声明形状 ${declaredSpec} 与数组值推导形状 ${spec} 冲突`,
              `/blockShapes/${f.blockId}`,
              { origin },
            ));
          } else if (declaredSpec !== undefined && declaredSpec !== 'scalar') {
            spec = declaredSpec;
          }
        }
        if (spec !== undefined && spec !== 'scalar') {
          const flat = flattenRowMajor(arrayValue);
          const size = shapeSize(spec);
          if (flat.length !== size) {
            diagnostics.push(makeDiagnostic(
              'E_SHAPE',
              `Constant 块 ${f.blockId} 数组长度 ${flat.length} 与形状 ${spec} 元素数 ${size} 不一致`,
              `/constantValues/${f.blockId}`,
              { origin },
            ));
          }
          const paramRef = g.constantParamRefs?.[f.blockId];
          const src = pushSource(
            JSON.stringify(flat),
            'constant',
            f.blockId,
            'continuous',
            paramRef,
            size,
            spec,
          );
          constantSourceArrays.set(src.slot, flat);
          const ref: Ref = { kind: 'source', slot: src.slot };
          addKey(lookup, f.id, ref);
          addKey(lookup, f.blockId, ref);
          addKey(lookup, `${f.blockId}.y`, ref);
          if (candidateName !== '') {
            addKey(lookup, `const.${candidateName}`, ref);
            addKey(lookup, `@const:${candidateName}`, ref);
          }
        } else {
          // 非法数组已报 E_SHAPE：退化为标量 0，避免崩溃
          const src = pushSource('0', 'constant', f.blockId, 'continuous', g.constantParamRefs?.[f.blockId]);
          addKey(lookup, f.id, { kind: 'source', slot: src.slot });
          constantSourceValues.set(src.slot, 0);
        }
      } else {
        // Constant 标量块：固定值源，占一个 kind:'constant' 固定槽位（逐字节不变）
        const value = numericValue(String(f.out), constants) ?? numericValue(f.id, constants) ?? 0;
        const paramRef = g.constantParamRefs?.[f.blockId];
        const src = pushSource(
          String(value),
          'constant',
          f.blockId,
          'continuous',
          paramRef,
        );
        const ref: Ref = { kind: 'source', slot: src.slot };
        addKey(lookup, f.id, ref);
        constantSourceValues.set(src.slot, value);
      }
    } else if (isPseudoNode(f)) {
      // literal / constant 伪节点不占槽位、不发射 op 节点，只登记常量 / 字面量引用。
      const text = String(f.out);
      const candidateName = stripPseudoPrefix(text) || stripPseudoPrefix(f.id);
      // 全局参数保持符号引用（const.<name>），供类型化仿真与代码生成按声明类型/参数结构体处理
      const isGlobalParam = g.parameters !== undefined &&
        Object.prototype.hasOwnProperty.call(g.parameters, candidateName);
      const literal = isGlobalParam
        ? undefined
        : (numericValue(text, constants) ??
          numericValue(f.id, constants) ??
          (f.in.length === 1 ? numericValue(f.in[0], constants) : undefined));
      const ref: Ref = literal !== undefined
        ? { kind: 'literal', value: literal }
        : { kind: 'constant', name: candidateName };
      addKey(lookup, f.id, ref);
      addKey(lookup, text, ref);
      if (ref.kind === 'literal') {
        addKey(lookup, `lit:${ref.value}`, ref);
      } else {
        addKey(lookup, `const.${ref.name}`, ref);
        addKey(lookup, ref.name, ref);
      }
    }
  }
  // 2.5) 数组方言 ROM：与 Constant 数组源同口径纳入固定源槽位并登记 slotShapes。
  //      标量历史模型无 romConstants，本节完全不执行。
  for (const name of Object.keys(g.romConstants ?? {}).sort()) {
    const values = (g.romConstants as Record<string, number[]>)[name];
    if (!Array.isArray(values) || values.length === 0) continue;
    let spec: string | undefined;
    try {
      spec = shapeOfArrayValue(values);
    } catch (err) {
      diagnoseShapeError(err, diagnostics, `/romConstants/${name}`);
    }
    if (spec === undefined || spec === 'scalar') continue;
    const size = shapeSize(spec);
    if (values.length !== size) {
      diagnostics.push(makeDiagnostic(
        'E_SHAPE',
        `ROM 常量 ${name} 数组长度 ${values.length} 与形状 ${spec} 元素数 ${size} 不一致`,
        `/romConstants/${name}`,
      ));
    }
    const flat = flattenRowMajor(values);
    const src = pushSource(JSON.stringify(flat), 'constant', name, 'continuous', name, size, spec);
    constantSourceArrays.set(src.slot, flat);
    const ref: Ref = { kind: 'source', slot: src.slot };
    addKey(lookup, name, ref);
    addKey(lookup, `const.${name}`, ref);
    addKey(lookup, `@const:${name}`, ref);
    flat.forEach((_, k) => addKey(lookup, `${name}__${k}`, { kind: 'source', slot: src.slot + k }));
  }
  for (const name of Object.keys(constants)) {
    addKey(lookup, `const.${name}`, { kind: 'constant', name });
    addKey(lookup, name, { kind: 'constant', name });
  }
  for (const p of partitions) {
    for (const id of p.legalSources ?? []) {
      if (lookup.has(id)) continue;
      const src = pushSource(id, 'boundary');
      addKey(lookup, id, { kind: 'source', slot: src.slot });
    }
  }

  // 3) 算子节点：out（字符串信号名或数值引用）与 id 都是合法被引用键。
  for (const n of all) {
    if (lookup.has(n.id) || lookup.has(String(n.out))) continue;
    const ref: Ref = { kind: 'node', id: n.id };
    addKey(lookup, n.id, ref);
    addKey(lookup, String(n.out), ref);
    if (n.blockId !== undefined) addKey(lookup, `${n.blockId}.${String(n.out)}`, ref);
  }

  // 4) 边表别名传播：端点 → 生产者不动点。
  //    `kind:'state'` 边描述状态元件内部更新，不参与别名传播（否则 1/z 输出会被输入穿透）。
  const endpointProd = new Map<string, Ref>();
  const edgeProducers = new Map<string, Ref>();
  // 只读视图：规范化端点键 + 端口别名 + signal，供 resolveRef / 分区边表使用。
  const edgeRefs = new Map<string, Ref>();
  const propagateEdgeAliases = (): void => {
    endpointProd.clear();
    edgeProducers.clear();
    edgeRefs.clear();
    const refOfKey = (key: string): Ref | undefined => lookup.get(key) ?? endpointProd.get(key);
    const refOfEndpoint = (ep: GraphEndpoint): Ref | undefined => {
      for (const key of endpointKeys(ep.id, ep.port)) {
        const hit = lookup.get(key);
        if (hit) return hit;
      }
      return endpointProd.get(canonicalEndpoint(ep));
    };
    let changed = true;
    for (let pass = 0; pass <= edges.length + 1 && changed; pass += 1) {
      changed = false;
      for (const e of edges) {
        if (e.kind === 'state') continue;
        const prod = refOfEndpoint(e.from) ??
          (e.signal !== undefined ? refOfKey(e.signal) : undefined);
        if (prod === undefined) continue;
        const toKey = canonicalEndpoint(e.to);
        if (!lookup.has(toKey) && !endpointProd.has(toKey)) {
          endpointProd.set(toKey, prod);
          changed = true;
        }
        if (e.signal !== undefined && !lookup.has(e.signal) && !endpointProd.has(e.signal)) {
          endpointProd.set(e.signal, prod);
          changed = true;
        }
        edgeProducers.set(e.id, prod);
      }
    }
    for (const [key, ref] of endpointProd) edgeRefs.set(key, ref);
    for (const e of edges) {
      const prod = edgeProducers.get(e.id);
      if (prod === undefined) continue;
      if (e.from.port !== undefined) addKey(edgeRefs, `${e.from.id}.${e.from.port}`, prod);
      if (e.to.port !== undefined) addKey(edgeRefs, `${e.to.id}.${e.to.port}`, prod);
      if (e.signal !== undefined) addKey(edgeRefs, e.signal, prod);
    }
  };
  propagateEdgeAliases();

  // 4.2) 数组方言展开输入 u__0..u__{N-1} → 单个 vec[N]/mat[R,C] 端口的连续标量槽位跨度
  const expandedInputs = new Map<string, { slot: number; size: number; shape: string }>();
  for (const entry of detectExpandedInputs(all, edges, g.inputShapes ?? {})) {
    const baseSlot = resolveExpandedInputBase(
      entry, edges, lookup, edgeRefs, sourceById, pushSource,
    );
    expandedInputs.set(entry.port, { slot: baseSlot, size: entry.size, shape: entry.shape });
    for (let k = 0; k < entry.size; k += 1) {
      const ref: Ref = { kind: 'source', slot: baseSlot + k };
      const keys = [
        `${entry.port}__${k}`,
        `in.${entry.port}__${k}`,
        ...[...entry.blockIds].flatMap((b) => [
          `${b}:${entry.port}__${k}`,
          `${b}.${entry.port}__${k}`,
          `${b}:in.${entry.port}__${k}`,
        ]),
      ];
      for (const key of keys) addKey(lookup, key, ref);
    }
  }
  // 展开输入注册后重跑别名传播：数组方言内部边（如 `v__0 → a`）此前因
  // `block:port__k` 尚未进入 lookup 而无法建立标量输出端口的生产者映射。
  propagateEdgeAliases();

  // 4.5) 字面量绑定槽位：仅当字面量直接作为状态输入 / 模型输出 / 输出端口的
  //      生产者（如 0 输入 Compute `return 2`）时，才分配 kind:'constant' 固定槽位；
  //      普通算子操作数仍以 lit: 内联，不改变既有计算图与槽位布局。
  const literalSlots = new Map<number, number>();
  const ensureLiteralSlot = (value: number): number => {
    const existing = literalSlots.get(value);
    if (existing !== undefined) return existing;
    const src = pushSource(String(value), 'constant');
    literalSlots.set(value, src.slot);
    constantSourceValues.set(src.slot, value);
    return src.slot;
  };
  const literalOf = (ref: Ref | undefined): number | undefined =>
    ref?.kind === 'literal' ? ref.value : undefined;
  const blockHasOps = new Set<string>();
  for (const n of all) {
    if (n.blockId !== undefined && !isPseudoNode(n)) blockHasOps.add(n.blockId);
  }
  const blockOfKey = (key: string): string => key.split(':')[0] ?? key;
  const trustedLiteralEdge = (edge: Edge): number | undefined => {
    if (blockHasOps.has(edge.from.id) || blockHasOps.has(blockOfKey(edge.from.id))) return undefined;
    return literalOf(edgeProducers.get(edge.id));
  };
  const stateBlockIds = new Set<string>();
  for (const s of states) {
    stateBlockIds.add(s.blockId);
    stateBlockIds.add(s.id);
    stateBlockIds.add(s.id.split(':')[0]);
  }
  for (const e of edges) {
    const toKey = canonicalEndpoint(e.to);
    const isStateInput = stateBlockIds.has(e.to.id) || stateBlockIds.has(toKey);
    const isOutputEdge = e.to.port === 'out' || /^(?:out[.:]|@out:)/.test(e.to.id) ||
      (e.to.port === undefined && /^out/.test(e.to.id));
    if (!isStateInput && !isOutputEdge) continue;
    const value = trustedLiteralEdge(e);
    if (value !== undefined) ensureLiteralSlot(value);
  }
  const declaredOutputs = new Set<string>();
  const rawOutputs = g.outputs ?? g.boundaries?.outputs;
  if (Array.isArray(rawOutputs)) {
    for (const item of rawOutputs as ReadonlyArray<OutputDecl | string>) {
      declaredOutputs.add(typeof item === 'string' ? item : item.name);
    }
  } else if (rawOutputs && typeof rawOutputs === 'object') {
    for (const name of Object.keys(rawOutputs as Record<string, string>)) declaredOutputs.add(name);
  }
  if (declaredOutputs.size > 0) {
    // 只认“带块前缀的输出端点键”（@out:N / g1:y / g1.y 等）：裸键（如函数体内的 `y = 0`
    // 过程式局部变量登记出的字面量键）不是模型输出 y 的生产者，误配会凭空多出常量源槽位
    // 并改变既有黄金哈希；含真实算子的块（blockHasOps）也不参与字面量输出绑定。
    for (const map of [lookup, edgeRefs]) {
      for (const [key, ref] of map) {
        if (!declaredOutputs.has(tailOf(key))) continue;
        if (!/[:.@/]/.test(key)) continue;
        if (blockHasOps.has(blockOfKey(key))) continue;
        const value = literalOf(ref);
        if (value !== undefined) ensureLiteralSlot(value);
      }
    }
  }

  // 5) 边表中 to 端点 → 消费节点 id（拓扑依赖的辅助信息）。
  const consumers = new Map<string, string>();
  const byIdOrBlock = new Map<string, WorkNode[]>();
  for (const n of all) {
    for (const key of [n.id, ...(n.blockId !== undefined ? [n.blockId] : [])]) {
      const list = byIdOrBlock.get(key) ?? [];
      list.push(n);
      byIdOrBlock.set(key, list);
    }
  }
  for (const e of edges) {
    const candidates = byIdOrBlock.get(e.to.id) ?? [];
    let consumer = candidates.find((c) =>
      c.id === `${e.to.id}:${e.to.port ?? ''}` || c.id === `${e.to.id}.${e.to.port ?? ''}`);
    if (consumer === undefined) {
      consumer = candidates.find((c) => {
        const tokens = c.in.map(String);
        return (e.to.port !== undefined && tokens.includes(e.to.port)) ||
          (e.signal !== undefined && tokens.includes(e.signal));
      });
    }
    // 无端口限定的端点才允许按块 id 兜底；带端口但既非节点 id 也不含于 in 的
    // 端点是块输出/别名端点，绝不能随便挂到该块首个节点上（会造出伪组合环）。
    if (consumer === undefined && e.to.port === undefined) consumer = candidates[0];
    if (consumer) {
      for (const key of endpointKeys(e.to.id, e.to.port)) addKeyCons(consumers, key, consumer.id);
      if (e.signal !== undefined) addKeyCons(consumers, e.signal, consumer.id);
    }
  }

  const warnings = collectWarnings(graph);
  const dynamic = warnings.some((w) => w.includes('W_DYNAMIC_FLOW')) ||
    all.some((n) => planNodeKind(n) === 'general-for');
  const declaredLoop = g.maxLoopBodySlots ??
    partitions.reduce((max, p) => Math.max(max, maxLoopBodyFromDiagnostics(p)), 0);
  const loopBodySlots = dynamic ? Math.max(0, Math.trunc(declaredLoop)) : 0;

  const constantStoreBlockIds = new Set<string>(
    (g.signalStores ?? []).filter((store) => store.constantInit).map((store) => store.blockId),
  );
  // 守卫 Outport 的独立保持寄存器源：外部消费者只经此源读取子系统输出，
  // 与内部状态/上游信号完全隔离，禁用步保持或回到 initialOutput。
  const guardByBlock = collectGuardByBlock(graph, g);
  const refOf = (token: Operand): Ref | undefined => lookup.get(String(token)) ?? edgeRefs.get(String(token));
  /** 守卫 Outport 上游生产者引用 → 独立保持寄存器源键 */
  const outportSourceAliases: Array<{
    guard: string;
    holdKey: string;
    instanceId: string;
    outName: string;
    sourceRef: Ref | undefined;
  }> = [];
  for (const decl of g.guards ?? []) {
    (decl.outportSources ?? []).forEach((out, index) => {
      const holdId = `${decl.guard}\u0000${out.name}`;
      const src = pushSource(holdId, 'guard-hold', decl.instanceId, undefined, out.name);
      src.guardHold = {
        guard: decl.guard,
        index,
        initialOutput: out.initialOutput,
        disabledOutput: out.disabledOutput ?? decl.disabledOutput,
      };
      const holdRef: Ref = { kind: 'source', slot: src.slot };
      lookup.set(holdId, holdRef);
      for (const key of endpointKeys(decl.instanceId, out.name)) {
        if (key.includes(':')) {
          lookup.set(key, holdRef);
          edgeRefs.set(key, holdRef);
        }
      }
      lookup.set(`${decl.instanceId}.${out.name}`, holdRef);
      edgeRefs.set(`${decl.instanceId}.${out.name}`, holdRef);
      const producerRef = refOf(`${out.source.block}:${out.source.port}`) ??
        refOf(`${out.source.block}.${out.source.port}`) ??
        (out.source.port === undefined ? refOf(out.source.block) : undefined);
      outportSourceAliases.push({
        guard: decl.guard,
        holdKey: holdId,
        instanceId: decl.instanceId,
        outName: out.name,
        sourceRef: producerRef,
      });
    });
  }
  const sameRef = (a: Ref | undefined, b: Ref | undefined): boolean => {
    if (a === undefined || b === undefined || a.kind !== b.kind) return false;
    if (a.kind === 'node' && b.kind === 'node') return a.id === b.id;
    if (a.kind === 'source' && b.kind === 'source') return a.slot === b.slot;
    return false;
  };
  const aliasFor = (ref: Ref | undefined, consumerGuard: string | undefined) => {
    let best: (typeof outportSourceAliases)[number] | undefined;
    for (const alias of outportSourceAliases) {
      if (!sameRef(alias.sourceRef, ref)) continue;
      if (consumerGuard === alias.guard || consumerGuard?.startsWith(alias.guard)) continue;
      if (best === undefined || alias.guard.length > best.guard.length) best = alias;
    }
    return best;
  };
  // 跨守卫边界的输入操作数与边必须经独立保持寄存器读取；
  // 展开阶段可能已将子系统 Outport 直接内联为内部生产者节点/源别名，这里统一改绑。
  if (outportSourceAliases.length > 0) {
    for (const n of all) {
      const consumerGuard = guardOfWorkNode(n, g.guards ?? [], guardByBlock);
      for (let k = 0; k < n.in.length; k += 1) {
        const alias = aliasFor(refOf(n.in[k]), consumerGuard);
        if (alias !== undefined) n.in[k] = alias.holdKey;
      }
    }
    const remapCrossGuardEdge = (e: Edge): Edge => {
      const ref = refOf(`${e.from.id}:${e.from.port}`) ??
        (e.from.port !== undefined ? refOf(`${e.from.id}.${e.from.port}`) : undefined);
      const consumerGuard = guardByBlock.get(e.to.id) ?? inferGuardOfId(e.to.id, g.guards ?? []);
      const alias = aliasFor(ref, consumerGuard);
      if (alias === undefined) return e;
      const { signal: _signal, ...rest } = e;
      return {
        ...rest,
        from: { id: alias.instanceId, port: alias.outName },
      };
    };
    for (let i = 0; i < edges.length; i += 1) edges[i] = remapCrossGuardEdge(edges[i]);
    for (const p of partitions) {
      if (!p.edges) continue;
      for (let i = 0; i < p.edges.length; i += 1) p.edges[i] = remapCrossGuardEdge(p.edges[i]);
    }
  }
  return {
    lookup, all, sources, sourceById, constants,
    fixedSlots: fixedSourceSlots + loopBodySlots,
    loopBodySlots, consumers, edgeRefs, edgeProducers, constantSourceValues, literalSlots, blockHasOps, edges, states, partitions,
    constantStoreBlockIds,
    constantParamRefs: { ...(g.constantParamRefs ?? {}) },
    hasSignalStores: (g.signalStores ?? []).length > 0,
    guards: g.guards ?? [],
    guardByBlock,
    slotShapes,
    constantSourceArrays,
    stateShapes,
    romConstants: Object.fromEntries(
      Object.entries(g.romConstants ?? {}).map(([name, values]) => [name, [...values]]),
    ),
    expandedInputs,
    expandedOutputs: detectExpandedOutputs(all, g.outputShapes ?? {}),
    expandedOutputByBlock: detectExpandedOutputsByBlock(all, g.outputShapes ?? {}),
  };
}

function addKeyCons(map: Map<string, string>, key: string | undefined | null, id: string): void {
  if (key === undefined || key === null || key === '') return;
  if (!map.has(key)) map.set(key, id);
}

function maxLoopBodyFromDiagnostics(partition: Partition): number {
  // T04 把最坏情况槽位数写在 W_DYNAMIC_FLOW 诊断的 origin.nodeId 之外时，
  // 允许以 "maxLoopBodySlots=<n>" 形式附在 message 中；无信息则回退 0。
  const match = partition.diagnostics
    .map((d) => /maxLoopBodySlots\s*=\s*(\d+)/.exec(d.message))
    .find((m): m is RegExpExecArray => m !== null);
  return match ? Number(match[1]) : 0;
}

function collectWarnings(graph: Elaborated): string[] {
  const g = readExtras(graph);
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (w: string): void => {
    if (!seen.has(w)) { seen.add(w); out.push(w); }
  };
  for (const d of graph.diagnostics ?? []) {
    if (d.severity === 'warning') push(d.code);
  }
  for (const p of graph.partitions ?? []) {
    for (const d of p.diagnostics ?? []) {
      if (d.severity === 'warning') push(d.code);
    }
  }
  for (const w of g.flowWarnings ?? []) push(w);
  return out;
}

/* ------------------------------ 拓扑排序 ------------------------------- */

export interface TopoResult<T> {
  ordered: T[];
  /** 剩余成环节点（C1 违反），仍按原始顺序追加以便诊断可定位 */
  cyclic: T[];
}

/** 稳定 Kahn 排序：零入度时按 items 原始顺序（规范化节点生成顺序）裁决 */
export function topologicalSort<T extends { id: string }>(
  items: readonly T[],
  depsOf: (item: T) => Iterable<string>,
): TopoResult<T> {
  const ids = new Set(items.map((i) => i.id));
  const deps = new Map<string, Set<string>>();
  for (const item of items) {
    const set = new Set<string>();
    for (const dep of depsOf(item)) {
      if (dep !== item.id && ids.has(dep)) set.add(dep);
    }
    deps.set(item.id, set);
  }
  const ordered: T[] = [];
  const done = new Set<string>();
  const remaining = [...items];
  while (remaining.length > 0) {
    let pick = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      const set = deps.get(remaining[i].id);
      if (set && [...set].every((d) => done.has(d))) { pick = i; break; }
    }
    if (pick < 0) break;
    const [item] = remaining.splice(pick, 1);
    ordered.push(item);
    done.add(item.id);
  }
  return { ordered, cyclic: remaining };
}

function orderPartition(
  ctx: GraphContext,
  nodes: readonly WorkNode[],
  edges: readonly Edge[],
): TopoResult<WorkNode> {
  const ids = new Set(nodes.map((n) => n.id));
  // in 操作数与边表共同构成依赖；跨分区引用只经固定源，不进 deps。
  const depsById = new Map<string, Set<string>>();
  for (const n of nodes) {
    const set = new Set<string>();
    for (const token of n.in) {
      const ref = resolveRef(ctx, token);
      if (ref.kind === 'node' && ids.has(ref.id)) set.add(ref.id);
    }
    depsById.set(n.id, set);
  }
  for (const e of edges) {
    // 带端口的端点必须用端点限定键查消费者：裸块 id（如 c1）会被多个算子共用，
    // 用它兜底会把上游节点错误挂到别的节点上，凭空造出组合环。
    const consKeys = e.to.port === undefined
      ? endpointKeys(e.to.id, e.to.port)
      : [`${e.to.id}:${e.to.port}`, `${e.to.id}.${e.to.port}`];
    const consId = consKeys.map((k) => ctx.consumers.get(k)).find((v) => v !== undefined);
    if (consId === undefined || !ids.has(consId)) continue;
    let prod: Ref | undefined;
    for (const key of [
      ...endpointKeys(e.from.id, e.from.port),
      ...(e.signal !== undefined ? [e.signal] : []),
    ]) {
      const hit = ctx.lookup.get(key) ?? ctx.edgeRefs.get(key);
      if (hit) { prod = hit; break; }
    }
    if (prod?.kind === 'node' && ids.has(prod.id) && prod.id !== consId) {
      depsById.get(consId)?.add(prod.id);
    }
  }
  return topologicalSort(nodes, (n) => depsById.get(n.id) ?? []);
}

function resolveRef(ctx: GraphContext, token: Operand): Ref {
  const hit = ctx.lookup.get(String(token)) ?? ctx.edgeRefs.get(String(token));
  if (hit) return hit;
  if (typeof token === 'string') {
    if (token.startsWith('const.')) return { kind: 'constant', name: token.slice('const.'.length) };
    if (ctx.constants[token] !== undefined) return { kind: 'constant', name: token };
    return { kind: 'unknown', raw: token };
  }
  if (token >= 0 && token < ctx.fixedSlots) return { kind: 'source', slot: token };
  return { kind: 'unknown', raw: token };
}

/* ------------------------- 活跃区间 / slot 压缩 ------------------------- */

/**
 * 活跃区间：[i, last_use(i)]。`nodes.in`、`outputs`、`sinks` 三类使用全部计入；
 * sinks / outputs 发生在整张 DAG 求值之后，故其 last_use 记为 n（永不在节点扫描中释放）。
 */
export function computeLastUse(
  ordered: readonly Pick<WorkNode, 'id' | 'in'>[],
  resolve: (token: Operand) => Ref,
  tailUses: readonly Operand[] = [],
): Map<string, number> {
  const last = new Map<string, number>();
  const pos = new Map<string, number>();
  ordered.forEach((n, i) => pos.set(n.id, i));
  ordered.forEach((n, i) => {
    last.set(n.id, i);
    for (const token of n.in) {
      const ref = resolve(token);
      if (ref.kind === 'node' && pos.has(ref.id)) {
        last.set(ref.id, Math.max(last.get(ref.id) ?? 0, i));
      }
    }
  });
  const tail = ordered.length;
  for (const token of tailUses) {
    const ref = resolve(token);
    if (ref.kind === 'node' && pos.has(ref.id)) last.set(ref.id, Math.max(last.get(ref.id) ?? 0, tail));
  }
  return last;
}

export interface SlotAssignment {
  slotById: Map<string, number>;
  /** 静态数组 real_t v[slots] 的总大小 */
  slots: number;
  maxLive: number;
}

/** 线性扫描 / 贪心：不重叠的存活区间映射到同一槽位；固定槽位不参与复用 */
export function linearScanSlots(
  ordered: readonly { id: string }[],
  lastUse: ReadonlyMap<string, number>,
  firstSlot: number,
  pinned?: (id: string, index: number) => number | undefined,
  guardOf?: (id: string) => string | undefined,
): SlotAssignment {
  const slotById = new Map<string, number>();
  const free: number[] = [];
  const live: Array<{ id: string; slot: number; end: number; pinned: boolean }> = [];
  let next = firstSlot;
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = live.length - 1; j >= 0; j -= 1) {
      if (live[j].end < i) {
        if (!live[j].pinned) free.push(live[j].slot);
        live.splice(j, 1);
      }
    }
    const id = ordered[i].id;
    const pin = pinned?.(id, i);
    const guard = guardOf?.(id);
    // 守卫域内节点独占槽位：既不放回 free 供无条件节点复用，
    // 也不复用无条件节点释放的槽位，保证禁用步的 hold / reset 语义不被无关信号覆盖。
    const isGuarded = guard !== undefined && guard !== '';
    const slot = pin ?? (isGuarded
      ? next++
      : (free.length > 0 ? (free.pop() as number) : next++));
    slotById.set(id, slot);
    live.push({ id, slot, end: lastUse.get(id) ?? i, pinned: pin !== undefined || isGuarded });
  }
  const maxLive = live.length;
  return { slotById, slots: Math.max(next, firstSlot), maxLive };
}

/* ------------------------------ 分区上下文 ------------------------------ */

interface PartitionContext {
  kind: PartitionKind;
  nodes: WorkNode[];
  edges: readonly Edge[];
  period: Period;
  rateGroup?: RateGroup;
  diagnostics: Diagnostic[];
  roots: readonly GraphEndpoint[];
  legalSources: readonly string[];
}

function partitionContexts(graph: Elaborated, ctx: GraphContext): PartitionContext[] {
  const parts = graph.partitions;
  if (parts && parts.length > 0) {
    return parts.map((p) => {
      const wanted = new Set(p.nodes.map((n) => n.id));
      // 数组方言在 optimize 前注入的合成输出标量节点及其上游算子须随所属块纳入分区；
      // 纯索引/切片 Compute 在 F 中无算子节点，按离散周期将其合成输出纳入离散分区
      const synthetic = ctx.all.filter((n) => n.id.includes(':out:') && n.blockId !== undefined &&
        (p.nodes.some((orig) => orig.blockId === n.blockId) ||
          (p.kind === 'discrete' && n.period === p.period)));
      const byId = new Map(ctx.all.map((n) => [n.id, n]));
      const addWithDeps = (id: string): void => {
        if (wanted.has(id)) return;
        const node = byId.get(id);
        if (node === undefined || isPseudoNode(node)) return;
        wanted.add(id);
        for (const token of node.in) {
          if (typeof token === 'string') addWithDeps(token);
        }
      };
      for (const node of synthetic) {
        wanted.add(node.id);
        for (const token of node.in) {
          if (typeof token === 'string') addWithDeps(token);
        }
      }
      return {
        kind: p.kind,
        nodes: ctx.all.filter((n) => wanted.has(n.id)).sort((a, b) => a.order - b.order),
        edges: p.edges ?? graph.E ?? [],
        period: p.period,
        ...(p.rateGroup ? { rateGroup: p.rateGroup } : {}),
        diagnostics: p.diagnostics ?? [],
        roots: p.roots ?? [],
        legalSources: p.legalSources ?? [],
      };
    });
  }
  const discreteIds = new Set(
    ctx.all.filter((n) => n.period !== 'continuous').map((n) => n.id),
  );
  const make = (kind: PartitionKind, ids: Set<string>, period: Period): PartitionContext => ({
    kind,
    nodes: ctx.all.filter((n) => ids.has(n.id)).sort((a, b) => a.order - b.order),
    edges: graph.E ?? [],
    period,
    diagnostics: [],
    roots: [],
    legalSources: [],
  });
  const continuousIds = new Set(ctx.all.filter((n) => !discreteIds.has(n.id)).map((n) => n.id));
  return [
    make('continuous', continuousIds, 'continuous'),
    make('discrete', discreteIds, 'T_min'),
  ];
}

/** GAP-01：按 legalSources 与分区种类隔离固定源（ZOH 锁存值属采样边界固定槽位） */
function partitionSources(ctx: GraphContext, pc: PartitionContext): Source[] {
  const legal = new Set(pc.legalSources);
  const hasLegal = legal.size > 0;
  // 连续分区若因跨分区依赖包含了受控离散节点，必须保留其读取的 1/z 状态源槽位，
  // 否则解释器把该槽位当 0，导致连续侧控制器输出与离散侧不一致。
  const referenced = new Set<number>();
  if (pc.kind === 'continuous') {
    for (const n of pc.nodes) {
      for (const token of n.in) {
        if (typeof token === 'number') referenced.add(token);
        else if (typeof token === 'string') {
          const ref = refOfToken(ctx, token);
          if (ref?.kind === 'source') referenced.add(ref.slot);
        }
      }
    }
  }
  return ctx.sources.filter((s) => {
    if (pc.kind === 'continuous' && s.kind === 'unitdelay-state' && !referenced.has(s.slot)) return false;
    if (pc.kind === 'discrete' && s.kind === 'integrator-state') return false;
    // 离散分区保留全部 1/z 状态源槽位：即使某状态只被探针/观测器读取（未进入闭包），
    // 或数组方言向量输入经展开槽位读取（边表别名不指向状态源 ID），
    // 其固定槽位也不能缺失，否则解释器按槽位序对齐 stateLayout 离散数组会整体错位。
    if (pc.kind === 'discrete' && s.kind === 'unitdelay-state' &&
        (ctx.hasSignalStores || Object.keys(ctx.slotShapes).length > 0)) return true;
    if (pc.kind === 'continuous' && s.kind === 'unitdelay-state' && referenced.has(s.slot)) return true;
    if (s.kind === 'input' || s.kind === 'constant' || s.kind === 'zoh-latch' || s.kind === 'guard-hold') return true;
    return !hasLegal || legal.has(s.id);
  }).map((s) => ({ ...s }));
}

function refOfToken(ctx: GraphContext, key: string): Ref | undefined {
  return ctx.lookup.get(key) ?? ctx.edgeRefs.get(key);
}

/** 边生产者键：优先带端口的规范化键，且优先本分区节点 */
function edgeProducerToken(ctx: GraphContext, edge: Edge, nodeIds?: ReadonlySet<string>): Operand | undefined {
  const keys = [
    ...endpointKeys(edge.from.id, edge.from.port),
    ...(edge.signal !== undefined ? [edge.signal] : []),
  ];
  let best: { key: string; score: number } | undefined;
  for (const key of keys) {
    const ref = refOfToken(ctx, key);
    if (!ref) continue;
    const blockId = edge.from.id.split(':')[0] ?? edge.from.id;
    const score = ref.kind === 'node'
      ? (nodeIds?.has(ref.id) ? 3 : 2)
      : ref.kind === 'source'
        ? 1
        : ref.kind === 'literal' && ctx.literalSlots.has(ref.value) && !ctx.blockHasOps.has(blockId)
          ? 1
          : 0;
    if (score > 0 && (best === undefined || score > best.score)) best = { key, score };
  }
  return best?.key;
}

/** GAP-02/GAP-01：sinks 仅离散分区的 1/z 写回，token 必须是真实上游生产者 */
function findSinkTokens(ctx: GraphContext, pc: PartitionContext): Array<{ name: string; blockId: string; period: Period; token: Operand }> {
  if (pc.kind !== 'discrete') return [];
  const legal = new Set(pc.legalSources);
  const delays = ctx.states.filter((s) => {
    if (s.kind !== 'unitdelay') return false;
    if (s.blockId !== undefined && ctx.constantStoreBlockIds.has(s.blockId)) return false;
    if (legal.size > 0) return legal.has(s.id) || legal.has(s.blockId);
    return pc.edges.some((e) => e.to.id === s.blockId || e.to.id === s.id) ||
      pc.roots.some((r) => r.id === s.blockId || r.id === s.id) ||
      (pc.edges.length === 0 && pc.roots.length === 0);
  });
  const tokens: Array<{ name: string; blockId: string; period: Period; token: Operand }> = [];
  for (const s of [...delays].sort((a, b) => a.id.localeCompare(b.id))) {
    let token: Operand | undefined;
    // 1) 边表中指向 UnitDelay.u 的上游端点
    for (const e of pc.edges) {
      const isDelayInput =
        e.to.id === s.blockId || e.to.id === s.id ||
        (e.to.port === 'u' && (e.to.id === s.blockId || e.to.id === s.id)) ||
        endpointKeys(e.to.id, e.to.port).includes(`${s.blockId}.u`);
      if (!isDelayInput) continue;
      // 数组方言 Compute 的非标量输出端口：写回必须绑定行主序连续分量起始节点，
      // 而非端口名别名在 lookup 中命中的首个标量算子（否则整段状态只拿到单个分量）。
      const fromId = String(e.from.id);
      const fromBlock = fromId.split(':')[0] ?? fromId;
      const colon = fromId.indexOf(':');
      const fromPort = e.from.port ?? (colon >= 0 ? fromId.slice(colon + 1) : undefined);
      const expanded = fromPort !== undefined
        ? ctx.expandedOutputByBlock.get(`${fromBlock}:${fromPort}`)
        : undefined;
      if (expanded !== undefined) {
        token = expanded.ids[0];
        break;
      }
      const hit = edgeProducerToken(ctx, e, new Set(pc.nodes.map((n) => n.id)));
      if (hit !== undefined) {
        const ref = refOfToken(ctx, String(hit));
        // 不得把 1/z 自己的状态源当作写回值（GAP-02）
        const src = ref?.kind === 'source' ? ctx.sources[ref.slot] : undefined;
        const srcBlock = (src as (Source & { blockId?: string }) | undefined)?.blockId;
        if (src !== undefined && (src.id === s.id || srcBlock === s.blockId)) continue;
        token = hit;
        break;
      }
    }
    // 2) roots 中属于本状态块的 ${blockId}.u 端点（不可借其它块的 u 端点回退）
    if (token === undefined) {
      for (const r of pc.roots) {
        if (r.id !== s.blockId && r.id !== s.id &&
            !r.id.startsWith(`${s.blockId}:`) && !r.id.startsWith(`${s.blockId}.`)) continue;
        for (const key of endpointKeys(r.id, r.port)) {
          const ref = refOfToken(ctx, key);
          const src = ref?.kind === 'source' ? ctx.sources[ref.slot] : undefined;
          const srcBlock = (src as (Source & { blockId?: string }) | undefined)?.blockId;
          if (ref && (ref.kind === 'node' ||
            (ref.kind === 'source' && src !== undefined &&
              src.id !== s.id && srcBlock !== s.blockId))) { token = key; break; }
        }
        if (token !== undefined) break;
      }
    }
    // 无上游输入的 1/z 保持自身状态初值，禁止回退到无关分区节点（否则污染常量源）
    if (token === undefined) continue;
    tokens.push({
      name: `${s.blockId}.next`,
      blockId: s.blockId,
      period: s.period,
      token,
    });
  }
  return tokens;
}

interface OutputSpec { name: string; token?: Operand; slot?: number }

/** GAP-02：按 outputs 声明 + 边表端点绑定真实节点输出，绝不回退同名状态源 */
function outputToken(
  ctx: GraphContext,
  pc: PartitionContext,
  name: string,
  allowLiteral = false,
): Operand | undefined {
  const nodeIds = new Set(pc.nodes.map((n) => n.id));
  const legal = new Set(pc.legalSources);
  const scored: Array<{ key: string; score: number }> = [];
  const consider = (key: string, ref: Ref): void => {
    if (tailOf(key) !== name) return;
    let score = 0;
    // 跨分区节点不在本分区槽位向量里，不能作为输出绑定目标
    if (ref.kind === 'node') { if (!nodeIds.has(ref.id)) return; score = 400; }
    else if (ref.kind === 'source') {
      const src = ctx.sources[ref.slot];
      if (src === undefined) score = 10;
      else if (src.kind === 'unitdelay-state' || src.kind === 'integrator-state' || src.kind === 'zoh-latch') score = 5;
      else score = legal.has(src.id) ? 120 : 80;
    } else score = 30;
    scored.push({ key, score });
  };
  for (const [key, ref] of ctx.lookup) consider(key, ref);
  for (const [key, ref] of ctx.edgeRefs) consider(key, ref);
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  // 同名状态源（score 5）与常量内联（30，无槽位可比）都不作为输出绑定；
  // 仅当分区内没有任何真实求值节点（纯常量源 / 0 输入字面量发生器）且字面量
  // 已按需分配常量源槽位时，才接受字面量作为输出绑定。
  if (scored.length === 0) return undefined;
  const top = scored[0];
  if (top.score >= 80) return top.key;
  if (allowLiteral) {
    const topRef = refOfToken(ctx, top.key);
    const blockId = top.key.split(':')[0] ?? top.key;
    if (topRef?.kind === 'literal' && ctx.literalSlots.has(topRef.value) && !ctx.blockHasOps.has(blockId)) {
      return top.key;
    }
  }
  return undefined;
}

/** 连续侧采样边界：把 roots（i1.dx / z1.u）挂在显式命名的 outputs 上供求解器读取 */
function boundaryOutputSpecs(ctx: GraphContext, pc: PartitionContext): OutputSpec[] {
  const out: OutputSpec[] = [];
  const nodeIds = new Set(pc.nodes.map((n) => n.id));
  for (const root of pc.roots) {
    const target = ctx.states.find((s) => s.blockId === root.id || s.id === root.id);
    if (target === undefined) continue;
    const edge = pc.edges.find((e) =>
      e.to.id === root.id && (root.port === undefined || e.to.port === root.port));
    if (edge === undefined) continue;
    const token = edgeProducerToken(ctx, edge, nodeIds);
    if (token === undefined) continue;
    const names: string[] = [];
    if (target.kind === 'integrator') {
      names.push(`dx.${target.id}`, `dx.${target.blockId}`, `${target.blockId}.dx`);
    } else if (target.kind === 'zoh') {
      names.push(`zoh.${target.id}`, `zoh.${target.blockId}`, `u.${target.id}`, `${target.blockId}.u`);
    }
    for (const name of names) out.push({ name, token });
  }
  return out;
}

function outputSpecs(
  graph: Elaborated,
  ctx: GraphContext,
  pc: PartitionContext,
  allowLiteral = false,
): OutputSpec[] {
  const g = readExtras(graph);
  const raw = g.outputs ?? g.boundaries?.outputs;
  const specs: OutputSpec[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw as ReadonlyArray<OutputDecl | string>) {
      if (typeof item === 'string') specs.push({ name: item, token: item });
      else if (item.slot !== undefined) specs.push({ name: item.name, slot: item.slot });
      else specs.push({ name: item.name, token: item.name });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [name, key] of Object.entries(raw as Readonly<Record<string, string>>)) {
      specs.push({ name, token: key });
    }
  }
  if (specs.length === 0) {
    // 边表中 to.port === 'out' / to.id 以 out 开头的对外端口
    for (const e of ctx.edges) {
      const isOut = e.to.port === 'out' || /^out[.:]/.test(e.to.id) || e.to.port === undefined && /^out/.test(e.to.id);
      if (!isOut) continue;
      const name = e.to.port === 'out' ? e.to.id : e.to.id.replace(/^out[.:]/, '');
      const token = edgeProducerToken(ctx, e, new Set(pc.nodes.map((n) => n.id)));
      if (token !== undefined) specs.push({ name, token });
    }
  }
  // 声明式输出按边表 / 端点解析；解析不到时由 planOutputs 回退到分区最后节点输出。
  const resolved = specs.map((s): OutputSpec => {
    if (s.slot !== undefined) return s;
    const token = s.token !== undefined ? outputToken(ctx, pc, String(s.token), allowLiteral) : undefined;
    const fallback = s.token !== undefined
      ? (refOfToken(ctx, String(s.token))?.kind === 'node' ? s.token : undefined)
      : undefined;
    return { name: s.name, ...(token !== undefined ? { token } : fallback !== undefined ? { token: fallback } : {}) };
  });
  return pc.kind === 'continuous'
    ? [...resolved, ...boundaryOutputSpecs(ctx, pc)]
    : resolved;
}

function rateGroupsOf(graph: Elaborated, rateInfo?: RateInfo, tick?: TickTable): RateGroup[] {
  const fromInfo = rateInfo?.rateGroups ?? graph.rateInfo?.rateGroups ?? tick?.rateGroups;
  if (fromInfo && fromInfo.length > 0) return fromInfo.map((r) => ({ ...r }));
  // 纯连续且无离散步长：不存在离散速率组
  const hasStep = tick?.h !== undefined || tick?.k_min !== undefined ||
    rateInfo?.h !== undefined || graph.rateInfo?.h !== undefined;
  if (!hasStep) return [];
  const k = tick?.k_min ?? 1;
  return [{ period: 'T_min', k, m: 1 }];
}

/* --------------------------- ComputePlan 构造 --------------------------- */

function buildPartitionPlan(
  graph: Elaborated,
  ctx: GraphContext,
  pc: PartitionContext,
  rateInfo: RateInfo | undefined,
  tick: TickTable,
  diagnostics: Diagnostic[],
): ComputePlan {
  // GAP-03：literal / constant 伪节点不是算子，不进入 nodes 表。
  const execNodes = pc.nodes.filter((n) => !isPseudoNode(n));
  const topo = orderPartition(ctx, execNodes, pc.edges);
  if (topo.cyclic.length > 0) {
    for (const n of topo.cyclic) {
      diagnostics.push(makeDiagnostic(
        'E_LOOP_NO_STATE',
        `分区 ${pc.kind} 存在不经过状态元件的组合环：${n.id}`,
        '/graph/F',
        { origin: { nodeId: n.id, partition: pc.kind } },
      ));
    }
  }
  const ordered = [...topo.ordered, ...topo.cyclic];
  const ids = new Set(ordered.map((n) => n.id));

  const sinkTokens = findSinkTokens(ctx, pc).filter((s) => {
    const ref = resolveRef(ctx, s.token);
    return ref.kind !== 'node' || ids.has(ref.id);
  });
  const outputs = outputSpecs(graph, ctx, pc, ordered.length === 0);
  // sinks / outputs 是 nodes 之后的独立阶段；其引用计入 last_use 的尾部。
  // 数组方言输出端口的全部合成分量作为整体存活，避免线性扫描回收单个分量槽位。
  const tailUses: Operand[] = [
    ...sinkTokens.map((s) => s.token),
    ...outputs.filter((o) => o.token !== undefined).map((o) => o.token as Operand),
    ...[...ctx.expandedOutputByBlock.values()]
      .filter((info) => info.ids.every((id) => ids.has(id)))
      .flatMap((info) => info.ids as Operand[]),
  ];
  const lastUse = computeLastUse(ordered, (t) => resolveRef(ctx, t), tailUses);

  // 与 T10 一致：循环体固定槽位窗口 = [固定源标量槽位数, +maxLoopBodySlots)。
  // 用本分区已隔离的 sources 跨度总标量数，避免过滤后的槽位窗口与解释器推导错位。
  const partitionSourceList = partitionSources(ctx, pc);
  const loopStart = partitionSourceList.reduce(
    (sum, s) => sum + ((s as Source & { size?: number }).size ?? 1),
    0,
  );
  const pinned = (id: string, index: number): number | undefined => {
    if (ctx.loopBodySlots === 0) return undefined;
    const node = ordered[index];
    const k = planNodeKind(node);
    if (k !== 'general-for' && k !== 'bounded-for') return undefined;
    return loopStart + (index % ctx.loopBodySlots);
  };
  const guardById = new Map<string, string | undefined>();
  for (const n of ordered) {
    const guard = guardOfWorkNode(n, ctx.guards, ctx.guardByBlock);
    if (guard !== undefined && guard !== '') guardById.set(n.id, guard);
  }
  const assign = linearScanSlots(ordered, lastUse, ctx.fixedSlots, pinned, (id) => guardById.get(id));

  // 数组方言向量输出：合成标量 identity 节点安排在复用区尾部连续槽位，
  // 保证端口 y 的 vec[N]/mat[R,C] 分量按行主序连续存放；标量模型不触发。
  const vectorOutputSlots = new Map<string, number>();
  const vectorOutputShapes = new Map<string, { size: number; shape: string }>();
  const vectorShapesBySlot = new Map<number, string>();
  const vectorAssigned = new Set<string>();
  let vectorCursor = assign.slots;
  for (const [key, info] of ctx.expandedOutputByBlock) {
    if (!info.ids.every((id) => ids.has(id))) continue;
    const base = vectorCursor;
    info.ids.forEach((id, k) => {
      assign.slotById.set(id, base + k);
      vectorAssigned.add(id);
    });
    vectorCursor += info.size;
    vectorOutputSlots.set(key, base);
    vectorOutputShapes.set(key, { size: info.size, shape: info.shape });
    vectorShapesBySlot.set(base, info.shape);
    // 兼容按裸端口名检索模型输出的既有路径；同名端口不互相覆盖
    if (!vectorOutputSlots.has(info.port)) vectorOutputSlots.set(info.port, base);
    if (!vectorOutputShapes.has(info.port)) vectorOutputShapes.set(info.port, { size: info.size, shape: info.shape });
  }
  for (const [port, info] of ctx.expandedOutputs) {
    if (!info.ids.every((id) => ids.has(id) && !vectorAssigned.has(id))) continue;
    const base = vectorCursor;
    info.ids.forEach((id, k) => assign.slotById.set(id, base + k));
    vectorCursor += info.size;
    vectorOutputSlots.set(port, base);
    vectorOutputShapes.set(port, { size: info.size, shape: info.shape });
    vectorShapesBySlot.set(base, info.shape);
  }

  const toOperand = (token: Operand): Operand => {
    const ref = resolveRef(ctx, token);
    if (ref.kind === 'node') return assign.slotById.get(ref.id) ?? ctx.fixedSlots;
    if (ref.kind === 'source') return ref.slot;
    if (ref.kind === 'constant') return `const.${ref.name}`;
    if (ref.kind === 'literal') return `lit:${ref.value}`;
    if (typeof token === 'number') return Math.max(0, Math.min(Math.trunc(token), Math.max(0, assign.slots - 1)));
    return token;
  };
  const toSlot = (token: Operand): number => {
    const ref = resolveRef(ctx, token);
    if (ref.kind === 'literal') {
      const slot = ctx.literalSlots.get(ref.value);
      if (slot !== undefined) return slot;
    }
    const value = toOperand(token);
    return typeof value === 'number' ? value : 0;
  };

  const nodes: PlanNode[] = ordered.map((n) => {
    const normalized = normalizeNodeOp(n);
    const arity = normalized.statement ? undefined : (operatorArity(normalized.op) ?? normalized.tokens.length);
    const mappedIn: Operand[] = normalized.tokens.map(toOperand);
    if (arity !== undefined) {
      while (mappedIn.length < arity) mappedIn.push('lit:0');
      mappedIn.length = arity;
    }
    const guard = guardOfWorkNode(n, ctx.guards, ctx.guardByBlock);
    return {
      id: n.id,
      op: normalized.op,
      in: mappedIn,
      out: assign.slotById.get(n.id) ?? ctx.fixedSlots,
      kind: planNodeKind(n),
      ...(n.blockId !== undefined ? { blockId: n.blockId } : {}),
      ...(n.period !== undefined ? { period: n.period } : {}),
      ...(guard !== undefined && guard !== '' ? { guard } : {}),
    };
  });

  const sizeAtSlot = (slotOrShape: number | string): number => {
    const shape = typeof slotOrShape === 'string' ? slotOrShape : ctx.slotShapes[slotOrShape];
    return shape !== undefined ? shapeSize(shape) : 1;
  };

  const sinks: Sink[] = sinkTokens.map((s) => {
    const slot = toSlot(s.token);
    // 写回跨度以目标状态自身形状为准：标量状态即使订阅了向量源槽位的首个分量，
    // 也不能继承源槽位的向量宽度，否则 C99 / 类型化执行会越界写相邻状态。
    const state = ctx.states.find((st) => st.blockId === s.blockId);
    const stateShape = state !== undefined ? ctx.stateShapes.get(state.id) : undefined;
    const size = sizeAtSlot(stateShape ?? vectorShapesBySlot.get(slot) ?? slot);
    return {
      name: s.name,
      slot,
      kind: 'unitdelay' as const,
      blockId: s.blockId,
      period: s.period,
      ...(size > 1 ? { size } : {}),
    } as Sink;
  });

  const planOutputs: PlanOutput[] = outputs.map((o) => {
    const vectorSlot = vectorOutputSlots.get(o.name);
    const vectorShape = vectorOutputShapes.get(o.name);
    const base: PlanOutput = vectorSlot !== undefined
      ? { name: o.name, slot: vectorSlot }
      : o.slot !== undefined
        ? { name: o.name, slot: o.slot }
        : o.token !== undefined
          ? { name: o.name, slot: toSlot(o.token) }
          : { name: o.name, slot: ordered.length > 0 ? (assign.slotById.get(ordered[ordered.length - 1].id) ?? 0) : 0 };
    const size = vectorShape?.size ?? sizeAtSlot(base.slot);
    return size > 1
      ? ({ ...base, size, ...(vectorShape !== undefined ? { shape: vectorShape.shape } : {}) } as PlanOutput)
      : base;
  });

  const warnings = collectWarnings(graph);
  const dynamic = warnings.some((w) => w.includes('W_DYNAMIC_FLOW')) ||
    ordered.some((n) => planNodeKind(n) === 'general-for');
  const flow = {
    unrolled: !dynamic,
    warnings: dynamic && !warnings.includes('W_DYNAMIC_FLOW')
      ? [...warnings, 'W_DYNAMIC_FLOW']
      : warnings,
    ...(ctx.loopBodySlots > 0 ? { maxLoopBodySlots: ctx.loopBodySlots } : {}),
  };

  const slots = Math.max(assign.slots, ctx.fixedSlots);
  const allocatedSlots = Math.max(slots, vectorCursor);
  const planSlotShapes: Record<number, string> = {};
  for (const src of partitionSourceList) {
    const shape = ctx.slotShapes[src.slot];
    if (shape !== undefined) planSlotShapes[src.slot] = shape;
  }
  for (const [port, shape] of vectorOutputShapes) {
    const base = vectorOutputSlots.get(port);
    if (base !== undefined) planSlotShapes[base] = shape.shape;
  }
  for (const info of ctx.expandedInputs.values()) {
    if (planSlotShapes[info.slot] === undefined) planSlotShapes[info.slot] = info.shape;
  }
  return {
    partition: pc.kind,
    period: pc.period,
    rateGroups: rateGroupsOf(graph, rateInfo, tick),
    flow,
    sources: partitionSourceList,
    nodes,
    slots: allocatedSlots,
    outputs: planOutputs,
    sinks,
    constants: { ...ctx.constants },
    ...(Object.keys(ctx.romConstants).length > 0
      ? { romConstants: Object.fromEntries(Object.entries(ctx.romConstants).map(([name, values]) => [name, [...values]])) }
      : {}),
    ...(Object.keys(planSlotShapes).length > 0
      ? { slotShapes: planSlotShapes, totalSlots: allocatedSlots }
      : {}),
  };
}

/* ------------------------- ExecutablePlan 构造 -------------------------- */

function buildStateLayout(ctx: GraphContext): StateLayout {
  const groups: Record<'continuous' | 'discrete' | 'zoh', StateLayoutEntry[]> = {
    continuous: [], discrete: [], zoh: [],
  };
  const kindToGroup: Record<StateNode['kind'], 'continuous' | 'discrete' | 'zoh'> = {
    integrator: 'continuous', unitdelay: 'discrete', zoh: 'zoh',
  };
  const cursor: Record<'continuous' | 'discrete' | 'zoh', number> = { continuous: 0, discrete: 0, zoh: 0 };
  for (const s of [...ctx.states].sort((a, b) => a.id.localeCompare(b.id))) {
    const groupKind = kindToGroup[s.kind];
    const group = groups[groupKind];
    const src = ctx.sourceById.get(s.id);
    const shape = ctx.stateShapes.get(s.id) ?? 'scalar';
    const size = shape === 'scalar' ? 1 : shapeSize(shape);
    group.push({
      id: s.id,
      index: cursor[groupKind],
      blockId: s.blockId,
      kind: s.kind,
      ...(src !== undefined ? { slot: src.slot } : {}),
      ...(size > 1 ? { size, shape } : {}),
    });
    cursor[groupKind] += size;
  }
  return groups;
}

function buildInputSources(graph: Elaborated, ctx: GraphContext): Record<string, InputSourceDef> {
  const g = readExtras(graph);
  const result: Record<string, InputSourceDef> = {};
  const decls = [...(g.boundaries?.inputs ?? []), ...(g.inputs ?? [])];
  for (const raw of decls) {
    const decl: InputDecl = typeof raw === 'string' ? { name: raw, type: 'real' } : raw;
    const src = ctx.sourceById.get(decl.name);
    result[decl.name] = {
      name: decl.name,
      ...(decl.tunable !== undefined ? { tunable: decl.tunable } : {}),
      // 数组默认值待初值展开阶段（P1/P3）支持，P0 仅接受标量
      ...(typeof decl.default === 'number' ? { defaultValue: decl.default } : {}),
      type: decl.type,
      ...(src !== undefined ? { slot: src.slot } : {}),
    };
  }
  for (const n of ctx.all) {
    if (n.kind !== 'input' || result[n.id] !== undefined) continue;
    const src = ctx.sourceById.get(n.id);
    result[n.id] = { name: n.id, tunable: true, type: 'real', ...(n.blockId !== undefined ? { blockId: n.blockId } : {}), ...(src !== undefined ? { slot: src.slot } : {}) };
  }
  return result;
}

/** GAP-04：可选扩展字段，不改冻结契约；`kind` 是契约已有的可选 string */
export interface PlanProbeBinding extends ProbeBinding {
  partition?: PartitionKind;
}

/** 探针所属分区：优先显式分区边表 / 节点 / legalSources，再按引用证据推断 */
function probePartition(
  ctx: GraphContext,
  parts: readonly PartitionContext[],
  tokens: readonly string[],
  ref: Ref | undefined,
): PartitionKind {
  const has = (value: string | undefined): boolean =>
    value !== undefined && tokens.includes(value);
  const explicit = ctx.partitions.find((p) =>
    (p.edges ?? []).some((e) => has(e.id) || has(e.signal)) ||
    (p.nodes ?? []).some((n) => has(n.id) || has(String(n.out))) ||
    (p.legalSources ?? []).some((id) => has(id)) ||
    (p.roots ?? []).some((r) => has(r.id)));
  if (explicit) return explicit.kind;
  if (ref?.kind === 'node') {
    const part = parts.find((p) => p.nodes.some((n) => n.id === ref.id));
    if (part) return part.kind;
  }
  if (ref?.kind === 'source') {
    const src = ctx.sources[ref.slot];
    if (src?.kind === 'integrator-state' && src.period === 'continuous') return 'continuous';
  }
  return 'discrete';
}

function resolveProbeEdge(
  ctx: GraphContext,
  edgeById: Map<string, Edge>,
  token: string,
  from?: { block: string; port?: string },
  toBlock?: string,
): Edge | undefined {
  let edge = edgeById.get(token);
  if (edge === undefined && toBlock !== undefined) {
    edge = ctx.edges.find((e) => e.to.id === toBlock && e.to.port === 'u');
  }
  if (edge === undefined && from !== undefined) {
    edge = ctx.edges.find(
      (e) => e.from.id === from.block && (from.port === undefined || e.from.port === from.port),
    );
  }
  if (edge === undefined) {
    const ordinal = /(\d+)$/.exec(token);
    if (ordinal) edge = edgeById.get(`e${Number(ordinal[1])}`);
  }
  return edge;
}

/** 纯常量节点静态求值（仅用于探针）：节点若未进入任何分区（例如只被 Observer 观测的
 *  0 输入发生器 `return add(const.k, 2)`），按 FunctionSpec.eval 折叠成字面量供探针读取，
 *  不改变计算图、节点或槽位布局。含非恒定输入 / 非纯算子时返回 undefined。 */
function probeConstantOperand(
  ctx: GraphContext,
  parts: readonly PartitionContext[],
  operand: Operand,
  memo: Map<string, number | undefined>,
): number | undefined {
  if (typeof operand === 'number') {
    const literal = ctx.constantSourceValues.get(operand);
    if (literal !== undefined) return literal;
    const src = ctx.sources[operand];
    if (src?.kind === 'constant') return numericValue(src.id, ctx.constants);
    return undefined;
  }
  const raw = String(operand);
  const direct = numericValue(raw, ctx.constants);
  if (direct !== undefined) return direct;
  const ref = refOfToken(ctx, raw);
  if (ref === undefined) return undefined;
  if (ref.kind === 'literal') return ref.value;
  if (ref.kind === 'constant') return ctx.constants[ref.name];
  if (ref.kind === 'source') return ctx.constantSourceValues.get(ref.slot);
  if (ref.kind === 'node') return probeConstantNode(ctx, parts, ref.id, memo);
  return undefined;
}

function probeConstantNode(
  ctx: GraphContext,
  parts: readonly PartitionContext[],
  nodeId: string,
  memo: Map<string, number | undefined>,
): number | undefined {
  if (memo.has(nodeId)) return memo.get(nodeId);
  memo.set(nodeId, undefined);
  if (parts.some((p) => p.nodes.some((n) => n.id === nodeId))) return undefined;
  const node = ctx.all.find((n) => n.id === nodeId);
  if (node === undefined || node.kind === 'statement') return undefined;
  const spec = FUNCTION_SPECS[node.op];
  if (spec === undefined || node.in.length !== spec.signature.arity) return undefined;
  const args: number[] = [];
  for (const operand of node.in) {
    const value = probeConstantOperand(ctx, parts, operand, memo);
    if (value === undefined) return undefined;
    args.push(value);
  }
  const result = spec.eval(...args);
  const finite = Number.isFinite(result) ? result : undefined;
  memo.set(nodeId, finite);
  return finite;
}

function bindProbe(
  graph: Elaborated,
  ctx: GraphContext,
  parts: readonly PartitionContext[],
  slotOf: (t: Operand) => number,
  input: Probe,
  constMemo: Map<string, number | undefined>,
): PlanProbeBinding {
  const edgeById = new Map(ctx.edges.map((e) => [e.id, e]));
  // GAP-04：edge.id → 生产者。T03 展平把线 id 规范化为 e<序号>，而探针
  // 声明用的是原始线 id（如 a2/l1）；两者按规范化线序一一对应，做兼容别名。
  const edge = resolveProbeEdge(ctx, edgeById, input.signal);
  const ref = (edge !== undefined ? ctx.edgeProducers.get(edge.id) : undefined) ??
    refOfToken(ctx, input.signal) ?? ctx.edgeProducers.get(input.signal);
  const tokens = [input.signal, ...(edge !== undefined ? [edge.id] : [])];
  const partition = probePartition(ctx, parts, tokens, ref);
  const binding: PlanProbeBinding = {
    id: input.id ?? input.name,
    name: input.name,
    signal: input.signal,
    kind: partition,
    partition,
    ...(input.group !== undefined ? { group: input.group } : {}),
  };
  if (ref) {
    if (ref.kind === 'source') {
      binding.slot = ref.slot;
      const literal = ctx.constantSourceValues.get(ref.slot);
      if (literal !== undefined) binding.source = `lit:${literal}`;
    } else if (ref.kind === 'node') {
      const folded = probeConstantNode(ctx, parts, ref.id, constMemo);
      if (folded !== undefined) binding.source = `lit:${folded}`;
      else binding.slot = slotOf(ref.id);
    }
    else if (ref.kind === 'constant') binding.source = `const.${ref.name}`;
    else if (ref.kind === 'literal') binding.source = `lit:${ref.value}`;
  }
  return binding;
}

function buildProbes(
  graph: Elaborated,
  ctx: GraphContext,
  parts: readonly PartitionContext[],
  slotOf: (t: Operand) => number,
): PlanProbeBinding[] {
  const g = readExtras(graph);
  const legacy = g.probes ?? g.config?.probes ?? [];
  const bindings: PlanProbeBinding[] = [];
  const constMemo = new Map<string, number | undefined>();

  // 观测器优先：仅连到 Observer.u 的线才成为观测曲线；signal 取 lineId（展平后
  // 按规范化边序对应 e<序号>），同时保留 from 端点用于兜底解析。
  const edgeById = new Map(ctx.edges.map((e) => [e.id, e]));
  for (const observer of g.observers ?? []) {
    const signal = observer.signal ?? observer.lineId;
    const edge = resolveProbeEdge(ctx, edgeById, observer.lineId, observer.from, observer.blockId);
    const ref = (edge !== undefined ? ctx.edgeProducers.get(edge.id) : undefined) ??
      refOfToken(ctx, observer.lineId) ??
      refOfToken(ctx, signal) ??
      (observer.from !== undefined
        ? refOfToken(ctx, observer.from.port !== undefined ? `${observer.from.block}:${observer.from.port}` : observer.from.block)
        : undefined);
    const tokens = [observer.lineId, signal, ...(edge !== undefined ? [edge.id] : [])];
    const partition = probePartition(ctx, parts, tokens, ref);
    const binding: PlanProbeBinding = {
      id: observer.blockId,
      name: observer.name,
      signal,
      kind: partition,
      partition,
      blockId: observer.blockId,
      group: observer.group,
    };
    if (ref) {
      if (ref.kind === 'source') {
        binding.slot = ref.slot;
        const literal = ctx.constantSourceValues.get(ref.slot);
        if (literal !== undefined) binding.source = `lit:${literal}`;
      } else if (ref.kind === 'node') {
        const folded = probeConstantNode(ctx, parts, ref.id, constMemo);
        if (folded !== undefined) binding.source = `lit:${folded}`;
        else binding.slot = slotOf(ref.id);
      }
      else if (ref.kind === 'constant') binding.source = `const.${ref.name}`;
      else if (ref.kind === 'literal') binding.source = `lit:${ref.value}`;
    }
    bindings.push(binding);
  }
  const seen = new Set(bindings.map((b) => b.id));
  for (const probe of legacy) {
    const binding = bindProbe(graph, ctx, parts, slotOf, probe, constMemo);
    if (seen.has(binding.id)) continue;
    seen.add(binding.id);
    bindings.push(binding);
  }
  return bindings;
}

function buildTick(graph: Elaborated, rateInfo?: RateInfo, solver?: SolverConfig): TickTable {
  const info = rateInfo ?? graph.rateInfo;
  const h = info?.h ?? solver?.h;
  const rateGroups = rateGroupsOf(graph, info);
  if (h === undefined) {
    // 无离散系统：不设置离散步长，仅保留空的速率组表
    return { rateGroups, n: 0 };
  }
  const T_min = info?.T_min ?? h;
  const k_min = info?.k_min ?? Math.max(1, Math.round(T_min / h));
  return {
    h,
    T_min,
    k_min,
    rateGroups,
    n: 0,
  };
}

/**
 * 守卫端点别名解析：identity / 输入伪节点会被优化器折叠为固定源，
 * 这里沿边表把 `{block, port}` 追到最终源，保证仿真侧可从 slots/输入直接读取。
 * 无法确认时原样返回，由仿真侧按节点输出槽位解析。
 */
function resolveGuardPort(
  ctx: GraphContext,
  ref: PortRef,
  visited: ReadonlySet<string> = new Set(),
): PortRef {
  const keys = [
    `${ref.block}:${ref.port}`,
    `${ref.block}.${ref.port}`,
    ref.block,
  ];
  for (const key of keys) {
    if (visited.has(key)) continue;
    const nextVisited = new Set(visited);
    nextVisited.add(key);
    const hit = ctx.lookup.get(key) ?? ctx.edgeRefs.get(key);
    if (!hit) continue;
    if (hit.kind === 'source') {
      const src = ctx.sources[hit.slot];
      if (src) return { block: src.id, port: src.name ?? ref.port };
    } else if (hit.kind === 'literal') {
      return { block: String(hit.value), port: ref.port };
    } else if (hit.kind === 'constant') {
      return { block: `const.${hit.name}`, port: ref.port };
    } else if (hit.kind === 'node') {
      const node = ctx.all.find((n) => n.id === hit.id);
      if (node && (node.op === 'identity' || isPseudoNode(node)) && node.in.length > 0) {
        const token = String(node.in[0]);
        const alias = ctx.lookup.get(token) ?? ctx.edgeRefs.get(token);
        if (alias && alias.kind !== 'node') {
          return resolveGuardPort(ctx, { block: token, port: ref.port }, nextVisited);
        }
      }
    }
  }
  return ref;
}

/** 把守卫端点解析成 Ref（沿 identity / 常量 / 输入伪链追踪到固定源） */
function resolveGuardRef(
  ctx: GraphContext,
  ref: PortRef,
  visited: ReadonlySet<string> = new Set(),
  planNodes?: readonly PlanNode[],
): Ref {
  for (const key of [`${ref.block}:${ref.port}`, `${ref.block}.${ref.port}`, ref.block]) {
    if (visited.has(key)) continue;
    const nextVisited = new Set(visited);
    nextVisited.add(key);
    const hit = ctx.lookup.get(key) ?? ctx.edgeRefs.get(key);
    if (!hit) continue;
    if (hit.kind === 'source' || hit.kind === 'literal' || hit.kind === 'constant') return hit;
    if (hit.kind === 'node') {
      const node = ctx.all.find((n) => n.id === hit.id);
      if (node && (node.op === 'identity' || isPseudoNode(node)) && node.in.length > 0) {
        const token = String(node.in[0]);
        const alias = ctx.lookup.get(token) ?? ctx.edgeRefs.get(token);
        if (alias && alias.kind !== 'node') return alias;
        return resolveGuardRef(ctx, { block: token, port: ref.port }, nextVisited, planNodes);
      }
      // 普通无条件算子（如 Compute 产生的使能信号）：取其在计划中的输出槽位
      const owner = node?.blockId !== undefined ? ctx.guardByBlock.get(node.blockId) : undefined;
      if (owner === undefined || owner === '') {
        if (node && typeof node.out === 'number' && node.out >= 0) {
          return { kind: 'source', slot: node.out };
        }
        const planned = planNodes?.find((n) => n.id === hit.id);
        if (planned && typeof planned.out === 'number' && planned.out >= 0) {
          return { kind: 'source', slot: planned.out };
        }
      }
    }
  }
  return { kind: 'unknown', raw: `${ref.block}:${ref.port}` };
}

function guardRefToOperand(ref: Ref): Operand | undefined {
  if (ref.kind === 'source') return ref.slot;
  if (ref.kind === 'literal') return `lit:${ref.value}`;
  if (ref.kind === 'constant') return `const.${ref.name}`;
  return undefined;
}

/** 编译期为有 guard 的模型生成精确槽位绑定，兼容优化器对 identity 节点的折叠 */
function buildGuardBindings(
  ctx: GraphContext,
  guards: readonly PlanGuardDecl[],
  discretePlan: ComputePlan,
  continuousPlan: ComputePlan,
  partition: 'discrete' | 'continuous',
): PlanGuardBinding[] {
  const partitionPlan = partition === 'discrete' ? discretePlan : continuousPlan;
  const planNodes = [...discretePlan.nodes, ...continuousPlan.nodes];
  const slotOf = (token: Operand): number | undefined => {
    const ref = resolveRef(ctx, token);
    if (ref.kind === 'source') return ref.slot;
    if (ref.kind === 'literal') {
      const literalSlot = ctx.literalSlots.get(ref.value);
      if (literalSlot !== undefined) return literalSlot;
    }
    const value = guardRefToOperand(ref);
    return typeof value === 'number' ? value : undefined;
  };
  /** 按当前分区解析 Outport 上游生产者的槽位（用于 active 步采样保持寄存器） */
  const outportSlotOf = (item: PlanGuardDecl['outportSources'][number]): number | undefined => {
    const ref = resolveRef(ctx, `${item.source.block}:${item.source.port}`);
    if (ref.kind === 'node') {
      const node = partitionPlan.nodes.find((n) => n.id === ref.id);
      if (node) return node.out;
      return undefined;
    }
    if (ref.kind === 'source') return ref.slot;
    if (ref.kind === 'literal') return ctx.literalSlots.get(ref.value);
    return undefined;
  };
  return guards.map((decl) => {
    const binding: PlanGuardBinding = { guard: decl.guard };
    const enable = guardRefToOperand(resolveGuardRef(ctx, decl.enableSource, new Set(), planNodes));
    if (enable !== undefined) binding.enable = enable;
    if (decl.disabledOutput === 'reset') {
      const seen = new Set<number>();
      const disabledResets: Array<{ slot: number; value: number }> = [];
      const push = (slot: number | undefined, value: number): void => {
        if (slot === undefined || slot < 0 || seen.has(slot)) return;
        seen.add(slot);
        disabledResets.push({ slot, value });
      };
      for (const item of decl.outportSources ?? []) {
        push(slotOf(`${item.source.block}:${item.source.port}`), item.initialOutput);
        for (const o of discretePlan.outputs) {
          const suffix = `/${item.name}`;
          if (o.name === item.name || o.name.endsWith(suffix) || o.name.endsWith(`:${item.name}`)) {
            push(o.slot, item.initialOutput);
          }
        }
      }
      if ((decl.outportSources ?? []).length === 0) {
        const path = decl.instanceId.split('\u0000').filter(Boolean).join('/');
        for (const o of discretePlan.outputs) {
          if (o.name.startsWith(`${path}/`) || o.name.startsWith(`${path}:`)) {
            push(o.slot, decl.initialOutput);
          }
        }
      }
      if (disabledResets.length > 0) binding.disabledResets = disabledResets;
    }
    const outportHolds: NonNullable<PlanGuardBinding['outportHolds']> = [];
    (decl.outportSources ?? []).forEach((item, index) => {
      const slot = outportSlotOf(item);
      const holdSlot = ctx.sourceById.get(`${decl.guard}\u0000${item.name}`)?.slot;
      if (slot === undefined || slot < 0 || holdSlot === undefined) return;
      const shape = partitionPlan.slotShapes?.[slot];
      const size = shape !== undefined && shape !== 'scalar' ? shapeSize(shape) : 1;
      outportHolds.push({
        index,
        name: item.name,
        slot,
        holdSlot,
        size,
        initialOutput: item.initialOutput,
        disabledOutput: item.disabledOutput ?? decl.disabledOutput,
      });
    });
    if (outportHolds.length > 0) binding.outportHolds = outportHolds;
    return binding;
  });
}

/* ------------------------------- 阶段入口 ------------------------------- */

/** T08 冻结签名：makePlan(graph, rateInfo?) -> { plans, executable, diagnostics } */
export const makePlan: MakePlanStage = (graph: Elaborated, rateInfo?: RateInfo): ReturnType<MakePlanStage> => {
  const g = readExtras(graph);
  const diagnostics: Diagnostic[] = [
    ...(graph.diagnostics ?? []),
    ...(graph.partitions ?? []).flatMap((p) => p.diagnostics ?? []),
  ];
  const ctx = collectContext(graph, rateInfo, diagnostics);
  const solverConfig: SolverConfig = g.solverConfig ?? g.config?.solver ?? { type: 'fixed-step-euler' };
  const tick = buildTick(graph, rateInfo, solverConfig);
  const parts = partitionContexts(graph, ctx);

  const byKind = (kind: PartitionKind): ComputePlan => {
    const pc = parts.find((p) => p.kind === kind) ?? {
      kind, nodes: [], edges: graph.E ?? [], period: kind === 'continuous' ? 'continuous' : 'T_min',
      diagnostics: [], roots: [], legalSources: [],
    };
    return buildPartitionPlan(graph, ctx, pc, rateInfo, tick, diagnostics);
  };
  const continuous = byKind('continuous');
  const discrete = byKind('discrete');

  const stateLayout = buildStateLayout(ctx);
  const rawInitial: Record<string, RawShapeValue> = {
    ...(g.initialValues ?? {}),
    ...(g.stateInitialValues ?? {}),
  };
  const initialValues: InitialValues = {};
  for (const [key, value] of Object.entries(rawInitial)) {
    initialValues[key] = typeof value === 'number' ? value : flattenRowMajor(value);
  }
  for (const entry of [...stateLayout.continuous, ...stateLayout.discrete, ...stateLayout.zoh]) {
    const shape = ctx.stateShapes.get(entry.id) ?? 'scalar';
    const size = shape === 'scalar' ? 1 : shapeSize(shape);
    const origin: DiagnosticOrigin = { blockId: entry.blockId, nodeId: entry.id };
    const current = initialValues[entry.id];
    if (size === 1) {
      if (current === undefined) {
        initialValues[entry.id] = 0;
      } else if (Array.isArray(current)) {
        if (current.length === 1) initialValues[entry.id] = current[0];
        else {
          diagnostics.push(makeDiagnostic(
            'E_SHAPE',
            `标量状态 ${entry.id} 的初值数组长度 ${current.length} 必须为 1`,
            `/initialValues/${entry.id}`,
            { origin },
          ));
          initialValues[entry.id] = 0;
        }
      }
    } else if (!Array.isArray(current)) {
      if (current !== undefined) {
        diagnostics.push(makeDiagnostic(
          'E_SHAPE',
          `状态 ${entry.id} 形状 ${shape} 需要 ${size} 元素数组初值，实际为标量`,
          `/initialValues/${entry.id}`,
          { origin },
        ));
      }
      initialValues[entry.id] = new Array<number>(size).fill(0);
    } else if (current.length !== size) {
      diagnostics.push(makeDiagnostic(
        'E_SHAPE',
        `状态 ${entry.id} 初值长度 ${current.length} 与形状 ${shape} 元素数 ${size} 不一致`,
        `/initialValues/${entry.id}`,
        { origin },
      ));
      initialValues[entry.id] = Array.from({ length: size }, (_, i) => current[i] ?? 0);
    }
  }

  // 绝对资源上限检查（R27 / V11）：超限报 E_SHAPE_RANGE，不崩溃、不生成超大计划
  const dynamicSignalElements = Math.max(
    1,
    ...[...ctx.stateShapes.values()].map((spec) => shapeSize(spec)),
    ...Object.entries(ctx.slotShapes)
      .filter(([slot]) => !ctx.constantSourceArrays.has(Number(slot)))
      .map(([, spec]) => shapeSize(spec)),
  );
  const romElements = Math.max(
    0,
    ...[...ctx.constantSourceArrays.values()].map((values) => values.length),
    ...Object.values(g.constantValues ?? {}).map((values) => flattenRowMajor(values).length),
    ...Object.values(ctx.romConstants).map((values) => values.length),
  );
  const totalSlots = Math.max(discrete.slots, continuous.slots, ctx.fixedSlots);
  try {
    checkShapeLimits({ dynamicSignalElements, romElements, totalSlots, loopBound: ctx.loopBodySlots });
  } catch (err) {
    diagnoseShapeError(err, diagnostics, '/graph');
  }
  const slotOfProbe = (token: Operand): number => {
    const ref = resolveRef(ctx, token);
    if (ref.kind === 'source') return ref.slot;
    if (ref.kind === 'node') {
      for (const node of discrete.nodes) if (node.id === token || node.id === ref.id) return node.out;
      for (const node of continuous.nodes) if (node.id === token || node.id === ref.id) return node.out;
    }
    return 0;
  };

  let guardBindingsForExecutable: PlanGuardBinding[] | undefined;
  const guards = g.guards && g.guards.length > 0
    ? g.guards.map((decl) => ({
        ...decl,
        ...(decl.outportSources
          ? { outportSources: decl.outportSources.map((src) => ({
              ...src,
              source: resolveGuardPort(ctx, src.source),
            })) }
          : {}),
        enableSource: resolveGuardPort(ctx, decl.enableSource),
      }))
    : undefined;
  // 仅非标量模型（数组 x0/value、shape、数组方言 Compute、romConstants）在 ComputePlan
  // 上附带 stateLayout 供解释器按真实下标读写多元素状态；标量历史模型逐字段保持 V14 golden。
  const hasNonScalarShape =
    Object.keys(ctx.slotShapes).length > 0 ||
    Object.keys(discrete.slotShapes ?? {}).length > 0 ||
    Object.keys(continuous.slotShapes ?? {}).length > 0 ||
    Object.keys(ctx.romConstants).length > 0 ||
    Object.values(g.inputShapes ?? {}).some((spec) => spec !== 'scalar') ||
    Object.values(g.outputShapes ?? {}).some((spec) => spec !== 'scalar');
  if (hasNonScalarShape) {
    (discrete as GuardedComputePlan).stateLayout = stateLayout;
    (continuous as GuardedComputePlan).stateLayout = stateLayout;
  }
  if (guards) {
    (discrete as GuardedComputePlan).guards = guards;
    (continuous as GuardedComputePlan).guards = guards;
    const discreteBindings = buildGuardBindings(ctx, guards, discrete, continuous, 'discrete');
    const continuousBindings = buildGuardBindings(ctx, guards, discrete, continuous, 'continuous');
    discreteBindings.forEach((binding, i) => {
      if ((binding.outportHolds ?? []).length > 0) binding.holdSource = true;
      else if ((continuousBindings[i]?.outportHolds ?? []).length > 0) {
        continuousBindings[i].holdSource = true;
      }
    });
    (discrete as ComputePlan & { guardBindings?: PlanGuardBinding[] }).guardBindings = discreteBindings;
    (continuous as ComputePlan & { guardBindings?: PlanGuardBinding[] }).guardBindings = continuousBindings;
    guardBindingsForExecutable = discreteBindings;
  }

  const executable: ExecutablePlan = {
    stateLayout,
    initialValues,
    tick,
    tickTable: tick,
    discretePlan: discrete,
    continuousPlan: continuous,
    inputSources: buildInputSources(graph, ctx),
    probes: buildProbes(graph, ctx, parts, slotOfProbe),
    solverConfig: tick.h !== undefined ? { ...solverConfig, h: tick.h } : { ...solverConfig },
    ...(g.boundaries ? { boundaries: {
      inputs: [...(g.boundaries.inputs ?? [])],
      constants: { ...(g.boundaries.constants ?? {}) },
      ...(g.boundaries.outputs ? { outputs: [...g.boundaries.outputs] } : {}),
    } } : {}),
    ...(g.parameters && Object.keys(g.parameters).length > 0
      ? { globalParameters: { ...g.parameters } }
      : {}),
    ...(g.signalStores && g.signalStores.length > 0
      ? { signalStores: g.signalStores.map((store) => ({ ...store, readBlockIds: [...store.readBlockIds] })) }
      : {}),
    ...(guards ? { guards } : {}),
    ...(guardBindingsForExecutable ? { guardBindings: guardBindingsForExecutable } : {}),
  };

  return {
    plans: { continuous, discrete },
    executable,
    diagnostics,
  };
};

export default makePlan;

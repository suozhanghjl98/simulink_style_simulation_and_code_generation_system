/**
 * T13 C99 代码生成器：DiscretePartition.ComputePlan + ExecutablePlan 附加契约 → C99。
 *
 * 依据：02 号文档 1.2.7、03 号文档 2.6/2.7/2.8、04 号文档 T13 卡。
 *
 * 生成顺序（编排层裁决，固定不变）：
 *   采样边界锁存（ZOH 输入来自 ModelIn，当拍可见）
 *   → 静态槽位数组 real_t v[plan.slots]
 *   → sources 固定槽位直接映射状态/输入
 *   → 按 plan.nodes 拓扑序的语句（直线代码 / 定界循环 / 通用循环）
 *   → 1/z 状态统一写回（sinks 仅 unitdelay）
 *   → 输出赋值。
 *
 * 设计要点：
 * 1) rateGroups 分频任务入口 model_task_* 与 model_step 共用唯一的静态计算函数
 *    model_compute（due 掩码为显式参数），因此整份代码里只有一处线性语句序列，
 *    「写回在所有 v[...] 赋值之后」在全文件范围内成立，且无递归（调用图深度 1）。
 * 2) 编译器常量内联（含 T07 的 lit:<number> 字面量操作数）；可调量只在 ModelIn；
 *    FunctionSpec.codegenTemplate 是唯一运算符出口（applyCodegenTemplate）。
 *    plan.nodes[].op 必须是 FunctionSpec.id：constant/literal 等伪算子由编译期
 *    constants / 固定槽位承载，生成侧不做伪算子兜底（specOf 保持严格注册表校验）。
 * 3) 绝不读取 ExecutablePlan.continuousPlan / probes / boundaries 中的连续侧信息，
 *    ModelState 只含 1/z 离散状态、ZOH 锁存值与显式步序号 s->n。
 * 4) 块 ID 以 /* block: ... *\/ 注释保留并进入 CodegenReport.blockStatements 映射。
 */
import { COMPILER_VERSION, shapeSize } from '@ode/contracts';
import type {
  BlockStatementMapping,
  CodegenReport,
  ComputePlan,
  DataType,
  ExecutablePlan,
  FunctionRegistry,
  FunctionSpec,
  Operand,
  PlanNode,
  RateGroup,
  ResolvedParameter,
  SignalStoreMeta,
  Sink,
  Source,
  StateLayoutEntry,
} from '@ode/contracts';
import {
  applyCodegenTemplate,
  functionRegistry as defaultFunctionRegistry,
} from '../../packages/blockspecs/src/index';
import { parameterCIdentifier } from '../../packages/compiler/src/parameters';
import {
  buildCodegenReport,
  collectCodegenWarnings,
  checkC99Invariants,
  checkCodegenOrder,
  hashComputePlan,
  type InvariantIssue,
} from './report';

/** 生成期契约违约（输入不是合法离散分区或无法生成 C99） */
export class C99CodegenError extends Error {
  constructor(message: string) {
    super(`T13 C99 codegen: ${message}`);
    this.name = 'C99CodegenError';
  }
}

export interface C99CodegenOptions {
  /** 头文件 include guard / 文件名前缀 */
  modelName?: string;
  compilerVersion?: string;
  planHash?: string;
  /** 默认 T01 冻结单例；可注入只读注册表做隔离测试 */
  registry?: FunctionRegistry;
  /** general-for 的编译期硬上界（确定性执行时间） */
  maxLoopIterations?: number;
}

export interface GeneratedCFile {
  name: string;
  content: string;
}

export interface C99GenerationResult {
  /** model.h */
  header: string;
  /** model.c */
  source: string;
  /** 单一翻译单元（header 内联 + model.c），供 T15 直接送主机编译器 */
  code: string;
  files: GeneratedCFile[];
  report: CodegenReport;
  blockStatements: BlockStatementMapping[];
  /** 生成期静态不变式自检结果，正常为空 */
  invariantIssues: InvariantIssue[];
  /** rateGroups 分频任务入口名（与 report.entryPoints 一致） */
  taskEntryPoints: string[];
}

/* ------------------------------- 基础工具 ------------------------------- */

function sanitize(raw: string): string {
  let out = String(raw).replace(/[^A-Za-z0-9_]/g, '_');
  if (!out || /^[0-9]/.test(out)) out = `f_${out}`;
  return out;
}

/** 安全注释：去掉会终止 C 注释的字符与控制字符 */
function safeComment(raw: string): string {
  return String(raw).replace(/\*\//g, '* /').replace(/[\r\n]/g, ' ').slice(0, 200);
}

function formatReal(value: number): string {
  if (!Number.isFinite(value)) {
    throw new C99CodegenError(`非常数浮点字面量 ${String(value)} 无法内联为 C99 常量`);
  }
  const text = Object.is(value, -0) ? '-0.0' : String(value);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

/** 全局参数 DataType → C99 类型（bool 依赖 <stdbool.h>，定宽整数依赖 <stdint.h>） */
const C_TYPE_BY_DATATYPE: Readonly<Record<DataType, string>> = {
  bool: 'bool',
  int8: 'int8_t',
  int16: 'int16_t',
  int32: 'int32_t',
  uint8: 'uint8_t',
  uint16: 'uint16_t',
  uint32: 'uint32_t',
  float32: 'float',
  float64: 'double',
};

const UNSIGNED_INT_TYPES = new Set<DataType>(['uint8', 'uint16', 'uint32']);

/** 带类型的参数 C 字面量：float32 带 f 后缀、bool 为 true/false、整数显式强转到定宽类型 */
function formatTypedParameterLiteral(value: number, type: DataType): string {
  if (type === 'bool') return value !== 0 ? 'true' : 'false';
  if (type === 'float32') {
    if (!Number.isFinite(value)) {
      throw new C99CodegenError(`非常数浮点参数 ${String(value)} 无法内联为 C99 常量`);
    }
    return `${formatReal(value)}f`;
  }
  if (type === 'float64') return formatReal(value);
  if (!Number.isInteger(value)) {
    throw new C99CodegenError(`整数参数 ${String(value)} 不是整数（${type}）`);
  }
  const suffix = UNSIGNED_INT_TYPES.has(type) ? 'u' : '';
  return `((${C_TYPE_BY_DATATYPE[type]})${String(value)}${suffix})`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueCFieldName(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${base}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

/** 行主序展开初值/常量数组为扁平 number[]；非有限数值交由 formatReal 报错 */
function flattenNumberArray(raw: unknown): number[] {
  const flat: number[] = [];
  const push = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) push(child);
    } else if (typeof item === 'number') {
      flat.push(item);
    }
  };
  push(raw);
  return flat;
}

/** 按 size 取行主序连续标量元素；不足补 0、超出截断 */
function initialSpanOf(raw: unknown, size: number): number[] {
  const flat = flattenNumberArray(raw);
  const result = new Array<number>(Math.max(1, size));
  for (let k = 0; k < result.length; k += 1) result[k] = flat[k] ?? 0;
  return result;
}

/** 状态/参数声明的标量元素数（size 优先，shape 兜底；缺省 1） */
function spanSizeOf(entry: { size?: number; shape?: string } | undefined): number {
  if (!entry) return 1;
  if (Number.isInteger(entry.size) && entry.size! > 0) return entry.size!;
  if (entry.shape && entry.shape !== 'scalar') {
    try {
      return shapeSize(entry.shape);
    } catch {
      return 1;
    }
  }
  return 1;
}

/** ComputePlan 起始槽位对应的标量元素数；缺省每槽 1 标量 */
function slotSpanSize(plan: ComputePlan, slot: number): number {
  const shape = plan.slotShapes?.[slot];
  return shape !== undefined ? spanSizeOf({ shape }) : 1;
}

/** 源/汇/输出的显式 size/shape 优先，否则查槽位形状表 */
function spanOf(plan: ComputePlan, item: { slot: number; size?: number; shape?: string }): number {
  const explicit = spanSizeOf(item);
  return explicit > 1 ? explicit : slotSpanSize(plan, item.slot);
}

/** Constant 数组源：Source.id 为行主序 JSON 数组字符串（如 "[1,2,3]"） */
function parseConstantArray(raw: string): number[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const flat = flattenNumberArray(parsed);
  return flat.length > 0 ? flat : undefined;
}

interface ParamEntry {
  name: string;
  field: string;
  /** 标量参数与数组参数统一扁平化后的行主序元素 */
  elements: number[];
  type: DataType;
  isArray: boolean;
}

interface SignalStoreInfo {
  meta: SignalStoreMeta;
  field: string;
}

function isStoreStateEntry(entry: StateLayoutEntry, store: SignalStoreMeta): boolean {
  if (entry.id === store.stateId || entry.id === store.blockId || entry.id === `${store.blockId}:y`) {
    return true;
  }
  return store.blockId.length > 0 && entry.blockId !== undefined && entry.blockId === store.blockId;
}

/** 逻辑名 → C 字段/函数标识符，冲突时追加序号，保证确定性 */
class IdentifierTable {
  private readonly used = new Set<string>();
  private readonly byLogical = new Map<string, string>();

  take(logical: string, prefix = ''): string {
    const existing = this.byLogical.get(logical);
    if (existing) return existing;
    const base = sanitize(`${prefix}${logical}`);
    let candidate = base;
    let suffix = 2;
    while (this.used.has(candidate)) candidate = `${base}_${suffix++}`;
    this.used.add(candidate);
    this.byLogical.set(logical, candidate);
    return candidate;
  }

  get(logical: string): string | undefined {
    return this.byLogical.get(logical);
  }

  /** 已分配标识符（按申请顺序） */
  list(): string[] {
    return [...this.byLogical.values()];
  }
}

interface StateRef {
  array: 'x_d' | 'zoh';
  index: number;
  /** 连续标量元素数（缺省 1） */
  size: number;
  id: string;
  blockId?: string;
  slot?: number;
}

/** 状态索引分配器：先按 slot，再按 id/blockId 匹配，最后按声明顺序取未占用的槽 */
class StateAllocator {
  private readonly used = new Set<number>();
  private next = 0;
  private readonly refs: readonly StateRef[];
  private readonly label: string;

  constructor(refs: readonly StateRef[], label: string) {
    this.refs = refs;
    this.label = label;
  }

  /** 组内标量元素总数：各状态块按 size 累加（标量模型等于状态块数量） */
  get size(): number {
    return Math.max(1, ...this.refs.map((ref) => ref.index + Math.max(1, ref.size)));
  }

  /** 兜底索引：优先未占用槽，否则复用首个槽（避免非法索引） */
  fallback(): number {
    const free = this.refs.find((ref) => !this.used.has(ref.index));
    return free ? this.claim(free.index) : (this.refs[0]?.index ?? 0);
  }

  allocate(keys: { slot?: number; id?: string; blockId?: string; name?: string } = {}): number {
    const bySlot = keys.slot === undefined
      ? undefined
      : this.refs.find((ref) => ref.slot === keys.slot && !this.used.has(ref.index));
    if (bySlot) return this.claim(bySlot.index);
    const candidates = [keys.id, keys.name, keys.blockId].filter(
      (key): key is string => typeof key === 'string' && key.length > 0,
    );
    const byId = this.refs.find(
      (ref) =>
        !this.used.has(ref.index) &&
        candidates.some((key) => ref.id === key || ref.blockId === key),
    );
    if (byId) return this.claim(byId.index);
    while (this.next < this.refs.length && this.used.has(this.refs[this.next].index)) {
      this.next += 1;
    }
    if (this.next < this.refs.length) return this.claim(this.refs[this.next].index);
    throw new C99CodegenError(`${this.label} 状态索引不足，无法匹配 ${JSON.stringify(keys)}`);
  }

  /** 不占用、仅按 id 查找（模型初值写入用） */
  lookupEntry(keys: { id?: string; blockId?: string; name?: string } = {}): StateRef | undefined {
    const candidates = [keys.id, keys.name, keys.blockId].filter(
      (key): key is string => typeof key === 'string' && key.length > 0,
    );
    return this.refs.find((entry) =>
      candidates.some((key) => entry.id === key || entry.blockId === key),
    );
  }

  lookup(keys: { id?: string; blockId?: string; name?: string } = {}): number | undefined {
    return this.lookupEntry(keys)?.index;
  }

  private claim(index: number): number {
    const ref = this.refs.find((entry) => entry.index === index);
    const span = Math.max(1, ref?.size ?? 1);
    for (let k = 0; k < span; k += 1) this.used.add(index + k);
    return index;
  }
}

function stateRefs(
  entries: readonly StateLayoutEntry[] | undefined,
  array: 'x_d' | 'zoh',
  fallbackIds: readonly string[],
): StateRef[] {
  const source: readonly StateLayoutEntry[] =
    entries && entries.length > 0
      ? entries
      : fallbackIds.map((id, index): StateLayoutEntry => ({ id, index }));
  return source.map((entry, position) => ({
    array,
    index: Number.isInteger(entry.index) ? entry.index : position,
    size: spanSizeOf(entry),
    id: entry.id,
    ...(entry.blockId !== undefined ? { blockId: entry.blockId } : {}),
    ...(entry.slot !== undefined ? { slot: entry.slot } : {}),
  }));
}

interface NormalizedGroup {
  period: string;
  k: number;
  entry: string;
  mask: string;
  tasks: readonly string[];
}

function normalizeGroups(
  plan: ComputePlan,
  executable: Partial<ExecutablePlan>,
  identifiers: IdentifierTable,
): NormalizedGroup[] {
  const raw: readonly RateGroup[] =
    plan.rateGroups && plan.rateGroups.length > 0
      ? plan.rateGroups
      : (executable.tick?.rateGroups ?? executable.tickTable?.rateGroups ?? []);
  const groups: RateGroup[] = raw.length > 0 ? [...raw] : [{ period: plan.period || 'T_min', k: 1 }];
  groups.sort((a, b) => a.k - b.k || a.period.localeCompare(b.period));
  const seen = new Set<number>();
  const result: NormalizedGroup[] = [];
  for (const group of groups) {
    if (!Number.isInteger(group.k) || group.k < 1) {
      throw new C99CodegenError(`rateGroup.k 必须是正整数: ${String(group.k)}`);
    }
    if (seen.has(group.k)) continue;
    seen.add(group.k);
    const index = result.length;
    if (index >= 32) throw new C99CodegenError('rateGroups 超过 32 组，due 掩码无法用 unsigned int 表示');
    result.push({
      period: group.period,
      k: group.k,
      entry: identifiers.take(`model_task_${group.period}`, ''),
      mask: `1u << ${index}`,
      tasks: group.tasks ?? [],
    });
  }
  return result;
}

/**
 * 语句所属分频组。离散分区节点可能携带不属于 rateGroups 的周期键
 * （例如 Compute 函数体展开节点沿用 'continuous'）；不得据此假设生成侧存在连续分区，
 * 该键不参与分频裁决，改由任务 ID / 块 ID 归组，最终确定性回退最快组（下标 0）。
 */
function groupIndex(
  groups: readonly NormalizedGroup[],
  keys: { period?: string; id?: string; blockId?: string },
): number {
  if (keys.period && keys.period !== 'continuous') {
    const byPeriod = groups.findIndex((group) => group.period === keys.period);
    if (byPeriod >= 0) return byPeriod;
  }
  const ids = [keys.id, keys.blockId].filter((key): key is string => !!key);
  const byTask = groups.findIndex((group) => ids.some((id) => group.tasks.includes(id)));
  return byTask >= 0 ? byTask : 0;
}

function guard(mask: string, body: string): string {
  return `if ((due & (${mask})) != 0u) { ${body} }`;
}

/** 记录语句及其块 ID，供报告追溯 */
interface EmittedStatement {
  lines: string[];
  blockId?: string;
}

class CodeBuilder {
  readonly lines: string[] = [];
  readonly statements: { text: string; line: number; blockId?: string }[] = [];

  line(text = ''): void {
    this.lines.push(text);
  }

  statement(lines: string[], blockId?: string): void {
    const start = this.lines.length + 1;
    for (const text of lines) this.lines.push(text);
    this.statements.push({
      text: lines.join('\n'),
      line: start,
      ...(blockId !== undefined ? { blockId } : {}),
    });
  }

  text(): string {
    return `${this.lines.join('\n')}\n`;
  }
}

/* ------------------------------ 生成主流程 ------------------------------ */

/* ------------------------------ Guard IR（§3.0 契约） ------------------------------ */

interface GuardPortRef {
  block: string;
  port: string;
}

interface GuardOutportSource {
  name: string;
  source: GuardPortRef;
  initialOutput: number;
  disabledOutput?: 'hold' | 'reset';
}

/** 与 PlanGuardBinding.outportHolds 同构的 C99 保持寄存器绑定 */
interface GuardHoldField {
  guard: string;
  instanceId: string;
  index: number;
  name: string;
  slot: number;
  producerSlot?: number;
  size: number;
  initialOutput: number;
  disabledOutput: 'hold' | 'reset';
  field: string;
}

/** 与 §3.0 GuardDecl 同构；以结构类型读取，避免与并行契约包产生时序耦合 */
interface EnableGuardDecl {
  instanceId: string;
  parentGuard: string;
  guard: string;
  enableSource: GuardPortRef;
  statesWhenEnabling: 'hold' | 'reset';
  disabledOutput: 'hold' | 'reset';
  initialOutput: number;
  outportSources: GuardOutportSource[];
}

type GuardKey = string;
type GuardedPlanNode = PlanNode & { guard?: GuardKey };
type GuardedSink = Sink & { guard?: GuardKey };
type GuardedComputePlan = ComputePlan & {
  guards?: EnableGuardDecl[];
  nodes: GuardedPlanNode[];
  sinks: GuardedSink[];
};
type GuardedExecutablePlan = ExecutablePlan & { guards?: EnableGuardDecl[] };

function guardIdent(instanceId: string): string {
  return `g_${sanitize(instanceId)}`;
}

/** GuardKey 归一化：去掉编译器生成的前导/尾随 \u0000 分隔符，统一为 '/' 路径 */
function normalizeGuardKey(key: GuardKey): string {
  return key.replace(/^\u0000+|\u0000+$/g, '').replace(/\u0000/g, '/');
}

/** 从 guard-hold 固定源提取各守卫 Outport 的独立保持寄存器字段（与内部状态分离） */
function guardHoldFields(ctx: CodegenContext): GuardHoldField[] {
  const bindings = (ctx.plan as ComputePlan & {
    guardBindings?: ReadonlyArray<{
      guard: GuardKey;
      outportHolds?: ReadonlyArray<{
        index?: number;
        name: string;
        slot: number;
        size?: number;
        initialOutput: number;
        disabledOutput?: 'hold' | 'reset';
      }>;
    }>;
  }).guardBindings ?? [];
  const declByGuard = new Map(ctx.guards.map((d) => [d.guard, d]));
  const result: GuardHoldField[] = [];
  for (const source of ctx.plan.sources ?? []) {
    if (source.kind !== 'guard-hold' || source.guardHold === undefined) continue;
    const meta = source.guardHold;
    const decl = declByGuard.get(meta.guard);
    const binding = bindings.find((b) => b.guard === meta.guard)
      ?.outportHolds?.find((h) => (h.index ?? -1) === meta.index);
    result.push({
      guard: meta.guard,
      instanceId: decl?.instanceId ?? '',
      index: meta.index,
      name: source.name ?? binding?.name ?? '',
      slot: source.slot,
      producerSlot: binding?.slot,
      size: spanOf(ctx.plan, source),
      initialOutput: meta.initialOutput,
      disabledOutput: meta.disabledOutput,
      field: `${guardIdent(decl?.instanceId ?? '')}_hold_${meta.index}_${sanitize(source.name ?? '')}`,
    });
  }
  return result;
}

function readGuards(plan: ComputePlan, executable: Partial<ExecutablePlan>): EnableGuardDecl[] {
  const raw = (plan as GuardedComputePlan).guards ?? (executable as GuardedExecutablePlan).guards;
  if (!Array.isArray(raw)) return [];
  const result: EnableGuardDecl[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.instanceId !== 'string' || !item.instanceId) continue;
    result.push({
      instanceId: item.instanceId,
      parentGuard: typeof item.parentGuard === 'string' ? item.parentGuard : '',
      guard: typeof item.guard === 'string' ? item.guard : item.instanceId,
      enableSource: item.enableSource ?? { block: '', port: '' },
      statesWhenEnabling: item.statesWhenEnabling === 'reset' ? 'reset' : 'hold',
      disabledOutput: item.disabledOutput === 'reset' ? 'reset' : 'hold',
      initialOutput: typeof item.initialOutput === 'number' && Number.isFinite(item.initialOutput)
        ? item.initialOutput
        : 0,
      outportSources: Array.isArray(item.outportSources)
        ? item.outportSources.map((out: GuardOutportSource) => ({
            ...out,
            disabledOutput: out.disabledOutput === 'reset' ? 'reset' : (out.disabledOutput === 'hold' ? 'hold' : undefined),
          }))
        : [],
    });
  }
  // 外层到内层：守卫键分段数少的在前；同层保持声明顺序
  return result.sort((a, b) => normalizeGuardKey(a.guard).split('/').length - normalizeGuardKey(b.guard).split('/').length);
}

/** 端点 → 候选键（兼容 block:port、@input:name、flatten 的 \u0000 分隔键、纯输入名） */
function refCandidates(ref: GuardPortRef | undefined): string[] {
  const block = String(ref?.block ?? '');
  const port = String(ref?.port ?? '');
  const keys: string[] = [];
  const push = (value: string): void => {
    if (value && !keys.includes(value)) keys.push(value);
  };
  if (block === '@input' || block === 'in' || block === 'input') {
    push(`@input:${port}`);
    push(`in:${port}`);
    push(port);
  } else if (block === '@const' || block === 'const') {
    push(`@const:${port}`);
    push(port);
  } else if (block) {
    push(`${block}:${port}`);
    push(`${block}\u0000${port}`);
    push(block);
  } else if (port) {
    push(port);
  }
  return keys;
}

/** 按实例路径前缀推断 ID 所属最内层守卫（兼容未显式标注 guard 的 sink/output） */
function inferGuardOfId(id: string, guards: readonly EnableGuardDecl[]): GuardKey | undefined {
  if (!id || guards.length === 0) return undefined;
  const matches = guards
    .filter((decl) => {
      const path = normalizeGuardKey(decl.guard || decl.instanceId);
      return id === path || id.startsWith(`${path}/`) || id.startsWith(`${path}.`) ||
        id.startsWith(`${path}:`);
    })
    .sort((a, b) => normalizeGuardKey(b.guard).length - normalizeGuardKey(a.guard).length);
  return matches[0] ? normalizeGuardKey(matches[0].guard) : undefined;
}

function guardActiveVar(ctx: CodegenContext, guardKey: GuardKey | undefined): string | undefined {
  if (!guardKey || ctx.guards.length === 0) return undefined;
  const normalized = normalizeGuardKey(guardKey);
  const direct = ctx.guardVarByKey.get(normalized);
  if (direct) return direct;
  const tail = normalized.split('/').pop() ?? '';
  return ctx.guardVarByKey.get(tail);
}

interface RefResolution {
  expr: string;
  slot?: number;
  /** 若表达式由某个无条件节点提供，记录以便提前发射 */
  hoist?: GuardedPlanNode;
}

function resolveRef(ctx: CodegenContext, ref: GuardPortRef | undefined): RefResolution {
  const candidates = refCandidates(ref);
  const srcById = ctx.sourceById as Map<string, string>;
  // 固定源（状态/输入/常量）在 model_compute 阶段 3 已写入 v[source.slot]
  // 先按源 id 精确匹配，再按名称匹配，避免端口名 "y" 误命中状态源
  const sources = ctx.plan.sources ?? [];
  const source = sources.find((src) => candidates.includes(src.id)) ??
    sources.find((src) => src.name !== undefined && candidates.includes(src.name));
  if (source !== undefined) return { expr: `v[${source.slot}]`, slot: source.slot };
  for (const key of candidates) {
    const expr = srcById.get(key);
    if (expr !== undefined) {
      const match = /^v\[(\d+)\]$/.exec(expr);
      return match ? { expr, slot: Number(match[1]) } : { expr };
    }
    const constants = ctx.plan.constants ?? {};
    const arrayExpr = constantArrayElementExpr(ctx, key, 0);
    if (arrayExpr !== undefined) return { expr: arrayExpr };
    if (Object.prototype.hasOwnProperty.call(constants, key)) {
      const paramField = ctx.paramFields.get(key);
      return { expr: paramField !== undefined ? `model_params.${paramField}` : formatReal(constants[key]!) };
    }
    const paramField = ctx.paramFields.get(key);
    if (paramField !== undefined) return { expr: `model_params.${paramField}` };
  }
  // 由计算节点提供的信号：定位其输出槽位，并按需提前发射该无条件节点
  const nodes = (ctx.plan.nodes ?? []) as GuardedPlanNode[];
  for (const key of candidates) {
    const producer = nodes.find(
      (node) =>
        !node.guard &&
        (node.id === key || node.blockId === key || `${node.blockId ?? ''}:${key}` === key),
    );
    if (producer) {
      return { expr: `v[${producer.out}]`, slot: producer.out, hoist: producer };
    }
  }
  const logical = candidates.find((key) => ctx.fields.get(key) !== undefined) ?? candidates[0];
  if (logical) return { expr: `in->${ctx.fields.take(logical)}` };
  return { expr: '0.0' };
}

interface CodegenContext {
  plan: ComputePlan;
  executable: Partial<ExecutablePlan>;
  registry: FunctionRegistry;
  groups: NormalizedGroup[];
  fields: IdentifierTable;
  discrete: StateAllocator;
  zoh: StateAllocator;
  sourceExpr: Map<number, string>;
  sourceById: Map<string, string>;
  loopLimit: number;
  /** 全局参数 name → ModelParams 字段名（空表示无全局参数） */
  paramFields: Map<string, string>;
  /** 数组常量 name → ModelParams 数组成员字段名（供下标引用） */
  paramArrayFields: Map<string, string>;
  /** 全局参数表（按名称排序，确定性发射） */
  paramEntries: ParamEntry[];
  /** ModelIn 标量字段名 → 连续标量元素数（>1 时发射为定长数组） */
  inputFieldSizes: Map<string, number>;
  /** 固定源槽位 → 逐元素表达式（size > 1 的 span 按连续槽位访问） */
  sourceSpans: Map<number, string[]>;
  /** 信号变量存储（按 ExecutablePlan.signalStores 顺序） */
  stores: SignalStoreInfo[];
  /** 存储隐藏状态 id / 块 id → 存储信息 */
  storeByState: Map<string, SignalStoreInfo>;
  /** 存储隐藏块 id → 存储信息（sink 写回目标） */
  storeByBlock: Map<string, SignalStoreInfo>;
  /** 守卫声明（§3.0，外层到内层；无守卫时为空） */
  guards: EnableGuardDecl[];
  /** GuardKey / instanceId → g_<sanitized>_active 局部变量名 */
  guardVarByKey: Map<string, string>;
  /** 预解析的 guard 端点引用（header 发射前完成，确保 ModelIn 字段齐全） */
  resolvedRefs: Map<string, RefResolution>;
}

function refKey(ref: GuardPortRef | undefined): string {
  return `${String(ref?.block ?? '')}\u0000${String(ref?.port ?? '')}`;
}

/** 数组常量引用：'R' / 'const.R' / 'const.R[2]' → model_params.<field>[k] */
function constantArrayElementExpr(ctx: CodegenContext, rawKey: string, k: number): string | undefined {
  const key = rawKey.replace(/^(const\.|const:|constants\.)/, '');
  const indexed = /^([A-Za-z_]\w*)\s*\[\s*(\d+)\s*\]$/.exec(key);
  if (indexed) {
    const field = ctx.paramArrayFields.get(indexed[1]);
    return field !== undefined ? `model_params.${field}[${indexed[2]}]` : undefined;
  }
  const field = ctx.paramArrayFields.get(key);
  return field !== undefined ? `model_params.${field}[${k}]` : undefined;
}

/** 操作数表达式：整数=槽位；字符串=编译器常量/lit:/输入源/固定源 */
function operandExpr(ctx: CodegenContext, operand: Operand): string {
  if (typeof operand === 'number') {
    const total = Math.max(1, ctx.plan.totalSlots ?? ctx.plan.slots);
    if (!Number.isInteger(operand) || operand < 0 || operand >= total) {
      throw new C99CodegenError(`槽位操作数越界: ${String(operand)} (slots=${total})`);
    }
    return `v[${operand}]`;
  }
  const text = String(operand);
  if (text.startsWith('lit:')) {
    const value = Number(text.slice(4));
    if (text.slice(4).trim() === '' || !Number.isFinite(value)) {
      throw new C99CodegenError(`非法字面量操作数: ${text}`);
    }
    return formatReal(value);
  }
  const explicitConstant =
    text.startsWith('const.') || text.startsWith('const:') || text.startsWith('constants.');
  const constantKey = text.startsWith('const.')
    ? text.slice(6)
    : text.startsWith('const:')
      ? text.slice(6)
      : text.startsWith('constants.')
        ? text.slice(10)
        : text;
  const constants = ctx.plan.constants ?? {};
  if (explicitConstant || Object.prototype.hasOwnProperty.call(constants, constantKey)) {
    const arrayExpr = constantArrayElementExpr(ctx, constantKey, 0);
    if (arrayExpr !== undefined) return arrayExpr;
    const paramField = ctx.paramFields.get(constantKey);
    if (paramField !== undefined) return `model_params.${paramField}`;
    if (Object.prototype.hasOwnProperty.call(constants, constantKey)) {
      return formatReal(constants[constantKey]);
    }
  }
  const bySource = ctx.sourceById.get(text);
  if (bySource) return bySource;
  const arrayExpr = constantArrayElementExpr(ctx, constantKey, 0);
  if (arrayExpr !== undefined) return arrayExpr;
  const bareParamField = ctx.paramFields.get(constantKey);
  if (bareParamField !== undefined) return `model_params.${bareParamField}`;
  const known = ctx.fields.get(text);
  return `in->${known ?? ctx.fields.take(text)}`;
}

function specOf(ctx: CodegenContext, node: PlanNode): FunctionSpec {
  const spec = ctx.registry.get(node.op);
  if (!spec) throw new C99CodegenError(`节点 ${node.id} 引用未知 FunctionSpec: ${node.op}`);
  return spec;
}

/** 单节点表达式；if 节点首个操作数为条件时不进入模板 */
function nodeExpression(ctx: CodegenContext, node: PlanNode): string {
  const spec = specOf(ctx, node);
  const arity = spec.signature.arity;
  const operands =
    node.kind === 'if' && node.in.length - 1 === arity ? node.in.slice(1) : node.in;
  if (operands.length !== arity) {
    throw new C99CodegenError(
      `节点 ${node.id} 的 ${node.op} 需要 ${arity} 个操作数，实际 ${operands.length} 个`,
    );
  }
  return applyCodegenTemplate(spec, operands.map((operand) => operandExpr(ctx, operand)));
}

/** 编译期可见的循环上界：优先取 lit:/常量操作数，否则用 flow.maxLoopBodySlots / 硬上限 */
function boundedLoopLimit(ctx: CodegenContext, node: PlanNode): number {
  const constants = ctx.plan.constants ?? {};
  for (const operand of node.in) {
    if (typeof operand === 'string' && operand.startsWith('lit:')) {
      const value = Number(operand.slice(4));
      if (Number.isInteger(value) && value >= 0) return Math.min(value, ctx.loopLimit);
    }
    if (typeof operand === 'string') {
      const key = operand.replace(/^(const\.|const:|constants\.)/, '');
      const value = constants[key];
      if (Number.isInteger(value) && value >= 0) return Math.min(value, ctx.loopLimit);
    }
  }
  const worst = ctx.plan.flow?.maxLoopBodySlots;
  return Math.min(Number.isInteger(worst) && worst! > 0 ? worst! : ctx.loopLimit, ctx.loopLimit);
}

function nodeStatement(ctx: CodegenContext, node: PlanNode, sequence: number): string[] {
  const expr = nodeExpression(ctx, node);
  const tag = safeComment(
    `block: ${node.blockId ?? node.id} | node: ${node.id} | op: ${node.op}${node.comment ? ` | ${node.comment}` : ''}`,
  );
  const assign = `v[${node.out}] = ${expr};`;
  const kind = node.kind ?? 'op';
  const lines: string[] = [];
  if (kind === 'bounded-for') {
    const limit = boundedLoopLimit(ctx, node);
    const index = `_loop_i_${sequence}`;
    lines.push(`/* ${tag} | 定界循环 ${limit} 次 */`);
    lines.push(`{ int ${index}; for (${index} = 0; ${index} < ${limit}; ++${index}) { ${assign} } }`);
  } else if (kind === 'general-for') {
    const boundOperand = node.in.find((operand) => typeof operand === 'string');
    const bound = boundOperand === undefined ? formatReal(ctx.loopLimit) : operandExpr(ctx, boundOperand);
    const count = `_loop_n_${sequence}`;
    const index = `_loop_i_${sequence}`;
    lines.push(`/* ${tag} | 通用循环（编译期硬上界 MODEL_MAX_LOOP） */`);
    lines.push(`{ int ${count} = (int)(${bound});`);
    lines.push(`  if (${count} > MODEL_MAX_LOOP) { ${count} = MODEL_MAX_LOOP; }`);
    lines.push(`  if (${count} < 0) { ${count} = 0; }`);
    lines.push(`  int ${index}; for (${index} = 0; ${index} < ${count}; ++${index}) { ${assign} } }`);
  } else if (kind === 'if') {
    const condition = node.in.length > 0
      ? operandExpr(ctx, node.in[0])
      : '0.0';
    lines.push(`/* ${tag} | 条件语句 */`);
    lines.push(`if ((${condition}) != 0.0) { ${assign} }`);
  } else {
    lines.push(`/* ${tag} */`);
    lines.push(assign);
  }
  return lines;
}

/** 固定源的逐元素表达式（size > 1 的 span 映射为连续状态/输入/常量数组下标） */
function sourceExpressions(ctx: CodegenContext, source: Source): string[] {
  const size = spanOf(ctx.plan, source);
  const exprs: string[] = [];
  switch (source.kind) {
    case 'unitdelay-state': {
      const store = ctx.storeByState.get(source.id);
      if (store !== undefined) {
        for (let k = 0; k < size; k += 1) exprs.push(`g_signal_store.${store.field}`);
        return exprs;
      }
      const index = ctx.discrete.allocate({ slot: source.slot, id: source.id, name: source.name });
      for (let k = 0; k < size; k += 1) exprs.push(`s->x_d[${index + k}]`);
      return exprs;
    }
    case 'zoh-latch': {
      const index = ctx.zoh.allocate({ slot: source.slot, id: source.id, name: source.name });
      for (let k = 0; k < size; k += 1) exprs.push(`s->zoh[${index + k}]`);
      return exprs;
    }
    case 'input':
    case 'boundary': {
      const logical = source.name ?? source.id;
      const field = ctx.fields.take(logical);
      for (let k = 0; k < size; k += 1) exprs.push(size > 1 ? `in->${field}[${k}]` : `in->${field}`);
      return exprs;
    }
    case 'constant': {
      const byName = source.name !== undefined ? ctx.paramFields.get(source.name) : undefined;
      const byId = ctx.paramFields.get(source.id);
      const arrayBase =
        constantArrayElementExpr(ctx, source.id, 0) ??
        (source.name !== undefined ? constantArrayElementExpr(ctx, source.name, 0) : undefined);
      if (arrayBase !== undefined) {
        for (let k = 0; k < size; k += 1) {
          exprs.push(
            constantArrayElementExpr(ctx, source.id, k) ??
              (source.name !== undefined ? constantArrayElementExpr(ctx, source.name, k) : undefined) ??
              arrayBase,
          );
        }
        return exprs;
      }
      let scalar: string;
      if (byName !== undefined) scalar = `model_params.${byName}`;
      else if (byId !== undefined) scalar = `model_params.${byId}`;
      else {
        const constants = ctx.plan.constants ?? {};
        if (Object.prototype.hasOwnProperty.call(constants, source.id)) {
          scalar = formatReal(constants[source.id]);
        } else if (source.name && Object.prototype.hasOwnProperty.call(constants, source.name)) {
          scalar = formatReal(constants[source.name]);
        } else {
          const numeric = Number(source.id);
          scalar = Number.isFinite(numeric) ? formatReal(numeric) : '0.0';
        }
      }
      for (let k = 0; k < size; k += 1) exprs.push(scalar);
      return exprs;
    }
    case 'guard-hold': {
      const hold = guardHoldFields(ctx).find((h) => h.slot === source.slot);
      if (hold === undefined) throw new C99CodegenError(`守卫保持寄存器源 ${source.id} 未绑定字段`);
      for (let k = 0; k < size; k += 1) {
        exprs.push(hold.size > 1 ? `s->${hold.field}[${k}]` : `s->${hold.field}`);
      }
      return exprs;
    }
    case 'integrator-state':
      // C3 反向闭包：离散分区只允许 1/z 状态、ZOH 锁存值、编译器常量与 ModelIn 输入。
      throw new C99CodegenError(`离散分区出现连续侧积分器源 ${source.id}（C3 违约）`);
    default:
      throw new C99CodegenError(`未知 source.kind: ${String(source.kind)}`);
  }
}

function sourceExpression(ctx: CodegenContext, source: Source): string {
  return sourceExpressions(ctx, source)[0] ?? '0.0';
}

function emitHeader(ctx: CodegenContext, builder: CodeBuilder, guard: string, version: string): void {
  const { plan } = ctx;
  builder.line(`/* Generated by T13 C99 codegen (${safeComment(version)}); DO NOT EDIT. */`);
  builder.line(`/* partition: ${safeComment(plan.partition)} | period: ${safeComment(plan.period)} */`);
  const warnings = collectCodegenWarnings(plan);
  if (warnings.length) {
    builder.line(`/* codegen warnings: ${safeComment(warnings.join(', '))} */`);
  }
  builder.line(`#ifndef ${guard}`);
  builder.line(`#define ${guard}`);
  builder.line('');
  if (ctx.guards.length > 0) builder.line('#include <stdbool.h>');
  builder.line('#include <math.h>');
  builder.line('');
  builder.line('typedef double real_t;');
  builder.line(`#define MODEL_MAX_LOOP ${ctx.loopLimit}`);
  builder.line('');
  builder.line('/* ModelState: 1/z 离散状态 + ZOH 锁存值 + 显式步序号 s->n */');
  builder.line('typedef struct {');
  builder.line(`  real_t x_d[${Math.max(1, ctx.discrete.size)}];`);
  builder.line(`  real_t zoh[${Math.max(1, ctx.zoh.size)}];`);
  builder.line('  unsigned int n;');
  for (const decl of ctx.guards) {
    const id = guardIdent(decl.instanceId);
    builder.line(`  bool ${id}_active;`);
    builder.line(`  bool ${id}_prev_active;`);
  }
  for (const hold of guardHoldFields(ctx)) {
    builder.line(hold.size > 1
      ? `  real_t ${hold.field}[${hold.size}];`
      : `  real_t ${hold.field};`);
  }
  builder.line('} ModelState;');
  builder.line('');
  builder.line('/* ZOH 采样边界输入与可调量只在 ModelIn；编译器常量全部内联 */');
  builder.line('typedef struct {');
  const fieldList = ctx.fields.list().length > 0 ? ctx.fields.list() : ['_reserved'];
  for (const field of fieldList) {
    const size = ctx.inputFieldSizes.get(field) ?? 1;
    builder.line(size > 1 ? `  real_t ${field}[${size}];` : `  real_t ${field};`);
  }
  builder.line('} ModelIn;');
  builder.line('');
  builder.line('typedef struct {');
  const outputs = plan.outputs ?? [];
  const outFields = outputs.length > 0 ? outputs.map((out) => sanitize(out.name)) : ['_reserved'];
  outputs.forEach((out, index) => {
    const size = spanOf(plan, out);
    builder.line(size > 1 ? `  real_t ${outFields[index]}[${size}];` : `  real_t ${outFields[index]};`);
  });
  if (outputs.length === 0) builder.line(`  real_t ${outFields[0]};`);
  builder.line('} ModelOut;');
  builder.line('');
  builder.line('void model_init(ModelState *s, const ModelIn *in);');
  builder.line('void model_step(ModelState *s, const ModelIn *in, ModelOut *out);');
  for (const group of ctx.groups) {
    builder.line(`/* rate group: ${safeComment(group.period)} (k=${group.k}, n mod ${group.k} == 0) */`);
    builder.line(`void ${group.entry}(ModelState *s, const ModelIn *in, ModelOut *out);`);
  }
  builder.line('');
  builder.line(`#endif /* ${guard} */`);
}

/** 文件作用域声明：只读全局参数结构体与信号变量存储结构体（仅非空时发射） */
function emitSourceDeclarations(ctx: CodegenContext, builder: CodeBuilder): void {
  if (ctx.paramEntries.length > 0) {
    builder.line('/* 全局参数：编译期常量，只读 const 结构体（不进入 ModelIn） */');
    builder.line('typedef struct {');
    for (const param of ctx.paramEntries) {
      const cType = C_TYPE_BY_DATATYPE[param.type] ?? 'double';
      builder.line(param.isArray
        ? `  ${cType} ${param.field}[${param.elements.length}];`
        : `  ${cType} ${param.field};`);
    }
    builder.line('} ModelParams;');
    builder.line('static const ModelParams model_params = {');
    for (const param of ctx.paramEntries) {
      builder.line(param.isArray
        ? `  .${param.field} = {${param.elements.map((value) => formatTypedParameterLiteral(value, param.type)).join(', ')}},`
        : `  .${param.field} = ${formatTypedParameterLiteral(param.elements[0] ?? 0, param.type)},`);
    }
    builder.line('};');
    builder.line('');
  }
  if (ctx.stores.length > 0) {
    builder.line('/* 信号变量存储：先读后写（源在节点前捕获旧值，sinks 在节点后写回） */');
    builder.line('typedef struct {');
    for (const store of ctx.stores) {
      builder.line(`  real_t ${store.field};`);
    }
    builder.line('} SignalStore;');
    builder.line('static SignalStore g_signal_store;');
    builder.line('');
  }
}

/** 单节点发射（含 due 掩码与可选 guard 包裹） */
function emitPlanNode(ctx: CodegenContext, builder: CodeBuilder, node: GuardedPlanNode, sequence: number): void {
  const mask = groupsOf(ctx, node) ;
  const lines = nodeStatement(ctx, node, sequence);
  const dueWrapped = lines.length === 2 && lines[0].startsWith('/*')
    ? [`  if ((due & (${mask})) != 0u) {`, `    ${lines[0]}`, `    ${lines[1]}`, '  }']
    : [`  if ((due & (${mask})) != 0u) {`, ...lines.map((line) => `    ${line}`), '  }'];
  const guardVar = guardActiveVar(ctx, node.guard);
  const body = guardVar
    ? [`  if (${guardVar}) {`, ...dueWrapped.map((line) => `  ${line}`), '  }']
    : dueWrapped;
  builder.statement(body, node.blockId ?? node.id);
}

function groupsOf(ctx: CodegenContext, keys: { period?: string; id?: string; blockId?: string }): string {
  return ctx.groups[groupIndex(ctx.groups, keys)].mask;
}

/** 守卫求值、激活重置与禁用输出复位（仅在存在 guards 时调用） */
function emitGuardActivations(ctx: CodegenContext, builder: CodeBuilder): Set<GuardedPlanNode> {
  const nodes = (ctx.plan.nodes ?? []) as GuardedPlanNode[];
  const sequenceOf = new Map<GuardedPlanNode, number>(nodes.map((node, index) => [node, index]));
  const hoisted = new Set<GuardedPlanNode>();
  const resolutions = new Map<EnableGuardDecl, RefResolution>();
  for (const decl of ctx.guards) {
    const res = ctx.resolvedRefs.get(refKey(decl.enableSource)) ?? resolveRef(ctx, decl.enableSource);
    resolutions.set(decl, res);
    if (res.hoist) hoisted.add(res.hoist);
    for (const out of decl.outportSources) {
      const outRes = ctx.resolvedRefs.get(refKey(out.source)) ?? resolveRef(ctx, out.source);
      if (outRes.hoist) hoisted.add(outRes.hoist);
    }
  }
  builder.line('');
  builder.line('  /* 4a) 无条件使能信号源提前求值（按 plan.nodes 拓扑序） */');
  for (const node of nodes) {
    if (hoisted.has(node)) emitPlanNode(ctx, builder, node, sequenceOf.get(node) ?? 0);
  }
  builder.line('');
  builder.line('  /* 4b) 使能判据：外层到内层，active = parent_active && (enable_expr > 0) */');
  for (const decl of ctx.guards) {
    const id = guardIdent(decl.instanceId);
    const parentKey = normalizeGuardKey(decl.parentGuard);
    const parentVar = parentKey
      ? ctx.guardVarByKey.get(parentKey) ?? guardIdent(parentKey.split('/').pop() ?? '')
      : undefined;
    const res = resolutions.get(decl)!;
    builder.line(`  bool ${id}_active = ${parentVar ? `(${parentVar}) && ` : ''}((${res.expr}) > 0);`);
  }
  builder.line('');
  builder.line('  /* 4c) 激活重置：active && !prev_active 时将该守卫域状态置回 x0 */');
  const initial = ctx.executable.initialValues ?? {};
  const sinks = (ctx.plan.sinks ?? []) as GuardedSink[];
  for (const decl of ctx.guards) {
    if (decl.statesWhenEnabling !== 'reset') continue;
    const id = guardIdent(decl.instanceId);
    const lines: string[] = [];
    for (const sink of sinks) {
      const sinkGuard = sink.guard ??
        (sink.blockId !== undefined ? inferGuardOfId(sink.blockId, ctx.guards) : undefined) ??
        inferGuardOfId(sink.name, ctx.guards);
      if (sinkGuard !== normalizeGuardKey(decl.guard)) continue;
      const keys = [sink.name, sink.blockId, `${sink.blockId}:y`, `${sink.blockId}:next`];
      const source = (ctx.plan.sources ?? []).find(
        (src) => keys.includes(src.id) || (src.name !== undefined && keys.includes(src.name)),
      );
      const slot = source?.slot ?? sink.slot;
      const sourceX0 = source !== undefined
        ? initial[source.id] ?? (source.name !== undefined ? initial[source.name] : undefined)
        : undefined;
      const rawX0 = initial[sink.name] ??
        (sink.blockId !== undefined ? initial[sink.blockId] : undefined) ?? sourceX0 ?? 0;
      const flatLen = flattenNumberArray(rawX0).length;
      const span = Math.max(spanOf(ctx.plan, sink as Sink & { shape?: string }), flatLen);
      const values = initialSpanOf(rawX0, span);
      for (let k = 0; k < span; k += 1) {
        lines.push(
          `    v[${slot + k}] = ${formatReal(values[k])}; /* statesWhenEnabling=reset | ${safeComment(sink.name)} */`,
        );
      }
    }
    if (lines.length === 0) continue;
    builder.line(`  if (${id}_active && !s->${id}_prev_active) {`);
    for (const line of lines) builder.line(line);
    builder.line('  }');
  }
  return hoisted;
}

/** disabledOutput='reset'：禁用步把静态可辨识的输出槽位写回 initialOutput */
function emitGuardDisabledOutputs(ctx: CodegenContext, builder: CodeBuilder): void {
  const active = ctx.guards.filter((decl) => decl.disabledOutput === 'reset');
  if (active.length === 0) return;
  builder.line('');
  builder.line('  /* 4d) 禁用步输出复位（静态可辨识槽位） */');
  for (const decl of active) {
    const id = guardIdent(decl.instanceId);
    for (const out of decl.outportSources) {
      const res = ctx.resolvedRefs.get(refKey(out.source)) ?? resolveRef(ctx, out.source);
      if (res.slot === undefined) continue;
      const value = Number.isFinite(out.initialOutput) ? out.initialOutput : decl.initialOutput;
      const varName = `${id}_out_${sanitize(out.name)}`;
      const span = slotSpanSize(ctx.plan, res.slot);
      if (span === 1) {
        builder.line(
          `  real_t ${varName} = ${formatReal(value)}; /* disabledOutput=reset | ${safeComment(out.name)} */`,
        );
        builder.line(`  if (!${id}_active) { v[${res.slot}] = ${varName}; }`);
      } else {
        const literal = formatReal(value);
        builder.line(
          `  real_t ${varName}[${span}] = {${new Array(span).fill(literal).join(', ')}}; /* disabledOutput=reset | ${safeComment(out.name)} */`,
        );
        for (let k = 0; k < span; k += 1) {
          builder.line(`  if (!${id}_active) { v[${res.slot + k}] = ${varName}[${k}]; }`);
        }
      }
    }
  }
}

/** 步末提交活动位与上一拍活动位 */
function emitGuardCommit(ctx: CodegenContext, builder: CodeBuilder): void {
  for (const decl of ctx.guards) {
    const id = guardIdent(decl.instanceId);
    builder.line(`  s->${id}_prev_active = ${id}_active;`);
    builder.line(`  s->${id}_active = ${id}_active;`);
  }
}

function emitCompute(ctx: CodegenContext, builder: CodeBuilder): void {
  const { plan, groups } = ctx;
  const slots = Math.max(1, plan.totalSlots ?? plan.slots);
  builder.line('/* 唯一的线性语句序列；due 为 rateGroups 到期掩码（显式参数，非全局状态） */');
  builder.line('static void model_compute(ModelState *s, const ModelIn *in, ModelOut *out, unsigned int due) {');
  builder.line('  (void)s; (void)in; (void)out; (void)due;');
  builder.line('');
  builder.line('  /* 1) 采样边界锁存：kT 时刻输入瞬时值来自 ModelIn，当拍可见 */');
  for (const source of plan.sources ?? []) {
    if (source.kind !== 'zoh-latch') continue;
    const latchExpr = ctx.sourceExpr.get(source.slot);
    const match = /^s->zoh\[(\d+)\]$/.exec(latchExpr ?? '');
    if (!match) throw new C99CodegenError(`ZOH 锁存源 ${source.id} 未映射到状态布局`);
    const logical = source.name ?? source.id;
    const field = ctx.fields.take(logical);
    const mask = groups[groupIndex(groups, { period: source.period, id: source.id })].mask;
    const span = spanOf(plan, source);
    for (let k = 0; k < span; k += 1) {
      const rhs = span > 1 ? `in->${field}[${k}]` : `in->${field}`;
      builder.statement(
        [`  ${guard(mask, `s->zoh[${Number(match[1]) + k}] = ${rhs}; /* block: ${safeComment(source.id)} | ZOH 锁存 */`)}`],
        source.id,
      );
    }
  }
  builder.line('');
  builder.line(`  /* 2) 静态槽位数组，大小 = plan.slots = ${plan.slots} */`);
  builder.line(`  real_t v[${slots}];`);
  builder.line(`  { int _vinit; for (_vinit = 0; _vinit < ${slots}; ++_vinit) { v[_vinit] = 0.0; } }`);
  builder.line('');
  builder.line('  /* 3) sources 固定槽位：直接映射 1/z 状态 / ZOH 锁存值 / ModelIn / 内联常量 */');
  for (const source of plan.sources ?? []) {
    const exprs = ctx.sourceSpans.get(source.slot) ?? [ctx.sourceExpr.get(source.slot) ?? '0.0'];
    exprs.forEach((expr, k) => {
      builder.statement(
        [`  v[${source.slot + k}] = ${expr}; /* block: ${safeComment(source.id)} | source.kind=${safeComment(source.kind)} */`],
        source.id,
      );
    });
  }
  builder.line('');
  const hoisted = ctx.guards.length > 0 ? emitGuardActivations(ctx, builder) : new Set<GuardedPlanNode>();
  const holdFields = ctx.guards.length > 0 ? guardHoldFields(ctx) : [];
  if (holdFields.length > 0) {
    builder.line('');
    builder.line('  /* 4c\') 守卫输出保持寄存器注入 v[]（与内部状态分离） */');
    for (const hold of holdFields) {
      for (let k = 0; k < hold.size; k += 1) {
        builder.line(`  v[${hold.slot + k}] = s->${hold.field}${hold.size > 1 ? `[${k}]` : ''};`);
      }
    }
  }
  builder.line('');
  builder.line('  /* 4) plan.nodes 拓扑序语句：直线代码 / 定界循环 / 通用循环 */');
  (plan.nodes ?? []).forEach((node, sequence) => {
    if (hoisted.has(node as GuardedPlanNode)) return;
    emitPlanNode(ctx, builder, node as GuardedPlanNode, sequence);
  });
  if (ctx.guards.length > 0) emitGuardDisabledOutputs(ctx, builder);
  if (holdFields.length > 0) {
    builder.line('');
    builder.line('  /* 4d\') 守卫输出保持寄存器更新（active 采样；reset 回初值） */');
    for (const hold of holdFields) {
      const active = guardActiveVar(ctx, hold.guard);
      if (!active || hold.producerSlot === undefined) continue;
      const literal = formatReal(hold.initialOutput);
      for (let k = 0; k < hold.size; k += 1) {
        const field = hold.size > 1 ? `s->${hold.field}[${k}]` : `s->${hold.field}`;
        builder.line(`  if (${active}) { ${field} = v[${hold.producerSlot + k}]; }`);
        if (hold.disabledOutput === 'reset') {
          builder.line(`  else { ${field} = ${literal}; }`);
        }
        builder.line(`  v[${hold.slot + k}] = ${field};`);
      }
    }
  }
  builder.line('');
  builder.line('  /* 5) 1/z 状态统一写回：sinks 仅 unitdelay，位于整张 DAG 求值之后 */');
  for (const sink of plan.sinks ?? []) {
    if (sink.kind !== 'unitdelay') {
      throw new C99CodegenError(`sinks 仅允许 unitdelay，收到 ${String(sink.kind)}`);
    }
    const store = sink.blockId !== undefined ? ctx.storeByBlock.get(sink.blockId) : undefined;
    let target: string;
    const stateRef = ctx.discrete.lookupEntry({ id: sink.name, blockId: sink.blockId });
    const index = stateRef?.index ?? ctx.discrete.fallback();
    // 写回跨度只由目标状态自身形状决定：标量状态订阅向量源槽位的首个分量时，
    // 不得继承源槽位的向量宽度，否则会越界覆盖相邻 1/z 状态（C99 与解释执行分歧）。
    const span = store !== undefined ? 1 : Math.max(spanSizeOf(sink), stateRef?.size ?? 1);
    const mask = groups[groupIndex(groups, { period: sink.period, id: sink.name, blockId: sink.blockId })].mask;
    const sinkGuard = (sink as GuardedSink).guard ??
      (sink.blockId !== undefined ? inferGuardOfId(sink.blockId, ctx.guards) : undefined) ??
      inferGuardOfId(sink.name, ctx.guards);
    const guardVar = guardActiveVar(ctx, sinkGuard);
    for (let k = 0; k < span; k += 1) {
      const elementTarget = store !== undefined
        ? `g_signal_store.${store.field}`
        : `s->x_d[${index + k}]`;
      const body = `  ${guard(mask, `${elementTarget} = v[${sink.slot + k}]; /* block: ${safeComment(sink.blockId ?? sink.name)} | sink: ${safeComment(sink.name)} */`)}`;
      builder.statement(
        guardVar ? [`  if (${guardVar}) {`, `  ${body}`, '  }'] : [body],
        sink.blockId ?? sink.name,
      );
    }
  }
  builder.line('');
  builder.line('  /* 6) 输出赋值（多输出映射；span 输出按行主序逐元素发射探针列） */');
  for (const output of plan.outputs ?? []) {
    const span = spanOf(plan, output);
    const field = sanitize(output.name);
    for (let k = 0; k < span; k += 1) {
      const lhs = span > 1 ? `out->${field}[${k}]` : `out->${field}`;
      builder.statement(
        [`  ${lhs} = v[${output.slot + k}]; /* output: ${safeComment(output.name)} */`],
        undefined,
      );
    }
  }
  if (ctx.guards.length > 0) {
    builder.line('');
    builder.line('  /* 7) 守卫活动位步末提交 */');
    emitGuardCommit(ctx, builder);
  }
  builder.line('}');
  builder.line('');
}

function emitInit(ctx: CodegenContext, builder: CodeBuilder): void {
  const { executable } = ctx;
  builder.line('void model_init(ModelState *s, const ModelIn *in) {');
  builder.line('  (void)in;');
  if (ctx.paramEntries.length > 0) builder.line('  (void)model_params;');
  if (ctx.stores.length > 0) builder.line('  (void)g_signal_store;');
  for (let i = 0; i < Math.max(1, ctx.discrete.size); i += 1) {
    builder.line(`  s->x_d[${i}] = 0.0;`);
  }
  for (let i = 0; i < Math.max(1, ctx.zoh.size); i += 1) {
    builder.line(`  s->zoh[${i}] = 0.0;`);
  }
  const initial = executable.initialValues ?? {};
  const used = new Set<string>();
  for (const [key, value] of Object.entries(initial)) {
    const discreteRef = ctx.discrete.lookupEntry({ id: key });
    if (discreteRef !== undefined && !used.has(`x_d:${discreteRef.index}`)) {
      used.add(`x_d:${discreteRef.index}`);
      const values = initialSpanOf(value, discreteRef.size);
      for (let k = 0; k < discreteRef.size; k += 1) {
        builder.line(
          `  s->x_d[${discreteRef.index + k}] = ${formatReal(values[k])}; /* initialValue: ${safeComment(key)} */`,
        );
      }
      continue;
    }
    const zohRef = ctx.zoh.lookupEntry({ id: key });
    if (zohRef !== undefined && !used.has(`zoh:${zohRef.index}`)) {
      used.add(`zoh:${zohRef.index}`);
      const values = initialSpanOf(value, zohRef.size);
      for (let k = 0; k < zohRef.size; k += 1) {
        builder.line(
          `  s->zoh[${zohRef.index + k}] = ${formatReal(values[k])}; /* initialValue: ${safeComment(key)} */`,
        );
      }
    }
  }
  for (const store of ctx.stores) {
    const paramRef = store.meta.initParamRef;
    const paramField = paramRef !== undefined ? ctx.paramFields.get(paramRef) : undefined;
    const expr = paramField !== undefined
      ? `(real_t)model_params.${paramField}`
      : formatReal(store.meta.init);
    builder.line(
      `  g_signal_store.${store.field} = ${expr}; /* signal store: ${safeComment(store.meta.name)} | init */`,
    );
  }
  for (const decl of ctx.guards) {
    const id = guardIdent(decl.instanceId);
    builder.line(`  s->${id}_active = false;`);
    builder.line(`  s->${id}_prev_active = false;`);
  }
  for (const hold of guardHoldFields(ctx)) {
    const literal = formatReal(hold.initialOutput);
    if (hold.size > 1) {
      for (let k = 0; k < hold.size; k += 1) {
        builder.line(`  s->${hold.field}[${k}] = ${literal};`);
      }
    } else {
      builder.line(`  s->${hold.field} = ${literal};`);
    }
  }
  builder.line('  s->n = 0u;');
  builder.line('}');
  builder.line('');
}

function emitTaskEntries(ctx: CodegenContext, builder: CodeBuilder): void {
  for (const group of ctx.groups) {
    builder.line(`void ${group.entry}(ModelState *s, const ModelIn *in, ModelOut *out) {`);
    builder.line(`  model_compute(s, in, out, (${group.mask}));`);
    builder.line('}');
    builder.line('');
  }
}

function emitStep(ctx: CodegenContext, builder: CodeBuilder): void {
  const { executable } = ctx;
  builder.line('void model_step(ModelState *s, const ModelIn *in, ModelOut *out) {');
  builder.line('  unsigned int due = 0u;');
  builder.line('  const unsigned int n = s->n;');
  for (const group of ctx.groups) {
    const k = Number.isInteger(group.k) && group.k > 0 ? group.k : 1;
    builder.line(`  if (n % ${k}u == 0u) { due |= (${group.mask}); } /* ${safeComment(group.period)} */`);
  }
  builder.line('  model_compute(s, in, out, due);');
  builder.line('  s->n = n + 1u;');
  builder.line('}');
  const tick = executable.tick ?? executable.tickTable;
  if (tick && tick.h !== undefined && tick.T_min !== undefined && Number.isFinite(tick.h) && Number.isFinite(tick.T_min)) {
    builder.line(`/* tick: h=${formatReal(tick.h)}, T_min=${formatReal(tick.T_min)}, k_min=${tick.k_min} */`);
    builder.line('');
  }
}

/** 生成代码报告的块 ID → 语句映射（按首次出现顺序聚合） */
function toBlockStatements(
  statements: readonly { text: string; line: number; blockId?: string }[],
): BlockStatementMapping[] {
  const map = new Map<string, BlockStatementMapping>();
  for (const statement of statements) {
    if (statement.blockId === undefined) continue;
    const existing = map.get(statement.blockId);
    if (existing) existing.statements.push(statement.text);
    else {
      map.set(statement.blockId, {
        blockId: statement.blockId,
        statements: [statement.text],
        line: statement.line,
      });
    }
  }
  return [...map.values()];
}

/**
 * 主入口。可直接传 `ComputePlan`（第二参数给 ExecutablePlan 附加契约），
 * 也可只传 `ExecutablePlan`（自动取其 discretePlan）。
 */
export function generateC99(
  input: ComputePlan | ExecutablePlan,
  executable?: Partial<ExecutablePlan>,
  options: C99CodegenOptions = {},
): C99GenerationResult {
  const isExecutable =
    typeof (input as ExecutablePlan).discretePlan === 'object' &&
    (input as ExecutablePlan).discretePlan !== null;
  const plan: ComputePlan = isExecutable
    ? (input as ExecutablePlan).discretePlan
    : (input as ComputePlan);
  const exec: Partial<ExecutablePlan> = executable ?? (isExecutable ? (input as ExecutablePlan) : {});
  if (plan.partition !== 'discrete') {
    throw new C99CodegenError(`只允许离散分区 ComputePlan，收到 ${String(plan.partition)}`);
  }
  const registry = options.registry ?? defaultFunctionRegistry;
  const version = options.compilerVersion ?? COMPILER_VERSION;
  const loopLimit = options.maxLoopIterations ?? 1024;
  if (!Number.isInteger(loopLimit) || loopLimit < 1) {
    throw new C99CodegenError('maxLoopIterations 必须是正整数');
  }
  const modelName = options.modelName ?? 'model';
  const guard = `${sanitize(modelName).toUpperCase()}_H`;

  const identifiers = new IdentifierTable();
  // ModelIn 字段先登记可调输入源，再登记采样边界/显式输入源
  for (const name of Object.keys(exec.inputSources ?? {})) identifiers.take(name);
  for (const source of plan.sources ?? []) {
    if (source.kind === 'zoh-latch' || source.kind === 'input' || source.kind === 'boundary') {
      identifiers.take(source.name ?? source.id);
    }
  }
  // 分频任务入口名使用独立命名空间，避免混入 ModelIn 字段
  const groups = normalizeGroups(plan, exec, new IdentifierTable());
  // 全局参数 / 信号变量存储元数据（无则保持旧版内联常量与 1/z 状态生成）
  const globalParams: Record<string, ResolvedParameter> = exec.globalParameters ?? {};
  const paramFields = new Map<string, string>();
  const paramArrayFields = new Map<string, string>();
  const paramEntries: ParamEntry[] = [];
  {
    const used = new Set<string>();
    for (const name of Object.keys(globalParams).sort(compareText)) {
      const param = globalParams[name]!;
      // 标量常数已作为字面量内联（plan.constants），不进入 model_params 结构体
      if (param.kind === 'constant' && !Array.isArray(param.value)) continue;
      const field = uniqueCFieldName(parameterCIdentifier(name), used);
      paramFields.set(name, field);
      const rawValue: unknown = (param as ResolvedParameter & { value?: unknown }).value;
      const isArray = Array.isArray(rawValue);
      const elements = isArray ? flattenNumberArray(rawValue) : [Number(rawValue)];
      if (isArray) {
        if (elements.length === 0) {
          throw new C99CodegenError(`全局参数 ${name} 的常量数组为空，无法发射定长 ROM`);
        }
        paramArrayFields.set(name, field);
      }
      paramEntries.push({ name, field, elements, type: param.type, isArray });
    }
    // 数组方言 ROM（ComputePlan.romConstants）：与全局参数数组同口径纳入
    // static const ModelParams model_params，不新增独立文件作用域静态数组（I7）。
    const planRom = (plan as ComputePlan & { romConstants?: Record<string, number[]> }).romConstants;
    for (const name of Object.keys(planRom ?? {}).sort(compareText)) {
      const elements = planRom![name];
      if (!Array.isArray(elements) || elements.length === 0 || !elements.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw new C99CodegenError(`ROM 常量 ${name} 必须为非空有限数值数组`);
      }
      if (paramArrayFields.has(name)) continue;
      const field = uniqueCFieldName(sanitize(`rom_${name}`), used);
      paramEntries.push({ name, field, elements: [...elements], type: 'float64', isArray: true });
      paramArrayFields.set(name, field);
    }
    // Constant 块数组源（Source.id 为行主序 JSON 数组字符串）纳入 ModelParams 只读常量区，
    // 不新增其他文件作用域静态数组，供下标引用 model_params.<field>[k]。
    for (const source of plan.sources ?? []) {
      if (source.kind !== 'constant') continue;
      const elements = parseConstantArray(source.id) ??
        (source.name !== undefined ? parseConstantArray(source.name) : undefined);
      if (elements === undefined) continue;
      // 参数引用已有同名 ROM 字段时复用，避免重复发射只读数组
      const existing = source.name !== undefined ? paramArrayFields.get(source.name) : undefined;
      const field = existing ?? uniqueCFieldName(sanitize(`const_${source.name ?? source.id}`), used);
      if (existing === undefined) {
        paramEntries.push({ name: source.id, field, elements, type: 'float64', isArray: true });
      }
      paramArrayFields.set(source.id, field);
      if (source.name !== undefined) paramArrayFields.set(source.name, field);
    }
  }
  const stores: SignalStoreInfo[] = [];
  const storeByState = new Map<string, SignalStoreInfo>();
  const storeByBlock = new Map<string, SignalStoreInfo>();
  {
    const used = new Set<string>();
    for (const meta of exec.signalStores ?? []) {
      const field = uniqueCFieldName(parameterCIdentifier(meta.name), used);
      const info: SignalStoreInfo = { meta, field };
      stores.push(info);
      for (const key of [meta.stateId, meta.blockId, `${meta.blockId}:y`]) {
        if (key && !storeByState.has(key)) storeByState.set(key, info);
      }
      if (!storeByBlock.has(meta.blockId)) storeByBlock.set(meta.blockId, info);
    }
  }
  // 存储的隐藏 1/z 状态不计入 s->x_d：仅当布局中确有存储条目时过滤并紧凑重编号，
  // 其余（含无存储 / 纯普通 1/z 状态）保持原始布局下标不变（旧模型输出不变）。
  const rawDiscrete = exec.stateLayout?.discrete;
  const hasStoreEntries = rawDiscrete !== undefined &&
    rawDiscrete.some((entry) => stores.some((store) => isStoreStateEntry(entry, store.meta)));
  const keptDiscrete = rawDiscrete && rawDiscrete.length > 0
    ? hasStoreEntries
      ? (() => {
          let cursor = 0;
          return rawDiscrete
            .filter((entry) => !stores.some((store) => isStoreStateEntry(entry, store.meta)))
            .map((entry) => {
              const compact = { ...entry, index: cursor };
              cursor += spanSizeOf(entry);
              return compact;
            });
        })()
      : rawDiscrete
    : undefined;
  const fallbackStateIds = (plan.sinks ?? [])
    .filter((sink) => sink.blockId === undefined || !storeByBlock.has(sink.blockId))
    .map((sink) => sink.name);
  const discrete = new StateAllocator(
    stateRefs(
      keptDiscrete && keptDiscrete.length > 0 ? keptDiscrete : undefined,
      'x_d',
      fallbackStateIds,
    ),
    '1/z 离散状态',
  );
  const zoh = new StateAllocator(
    stateRefs(
      exec.stateLayout?.zoh,
      'zoh',
      (plan.sources ?? []).filter((s) => s.kind === 'zoh-latch').map((s) => s.id),
    ),
    'ZOH 锁存值',
  );
  const guards = readGuards(plan, exec);
  const guardVarByKey = new Map<string, string>();
  for (const decl of guards) {
    const varName = `${guardIdent(decl.instanceId)}_active`;
    guardVarByKey.set(normalizeGuardKey(decl.guard), varName);
    guardVarByKey.set(decl.instanceId, varName);
  }
  const ctx: CodegenContext = {
    plan,
    executable: exec,
    registry,
    groups,
    fields: identifiers,
    discrete,
    zoh,
    sourceExpr: new Map(),
    sourceById: new Map(),
    loopLimit,
    paramFields,
    paramArrayFields,
    paramEntries,
    inputFieldSizes: new Map(),
    sourceSpans: new Map(),
    stores,
    storeByState,
    storeByBlock,
    guards,
    guardVarByKey,
    resolvedRefs: new Map(),
  };

  // 预解析守卫端点（在 header 发射前登记可能用到的 ModelIn 字段）
  for (const decl of guards) {
    ctx.resolvedRefs.set(refKey(decl.enableSource), resolveRef(ctx, decl.enableSource));
    for (const out of decl.outportSources) {
      ctx.resolvedRefs.set(refKey(out.source), resolveRef(ctx, out.source));
    }
  }
  // 预解析所有固定源表达式（分配状态索引），并登记字符串操作数用到的 ModelIn 字段
  for (const source of plan.sources ?? []) {
    const exprs = sourceExpressions(ctx, source);
    const expr = exprs[0] ?? '0.0';
    ctx.sourceExpr.set(source.slot, expr);
    ctx.sourceSpans.set(source.slot, exprs);
    ctx.sourceById.set(source.id, expr);
    if (source.name) ctx.sourceById.set(source.name, expr);
  }
  // ModelIn 字段尺寸：由对应固定源槽位的 ShapeSpec 或输入声明 shape 决定（标量保持 1）
  for (const field of identifiers.list()) {
    const source = (plan.sources ?? []).find(
      (src) => (src.kind === 'input' || src.kind === 'boundary' || src.kind === 'zoh-latch') &&
        (src.name ?? src.id) === field,
    );
    const inputDecl = exec.inputSources?.[field];
    const size = source !== undefined
      ? spanOf(plan, source)
      : (inputDecl?.slot !== undefined
          ? slotSpanSize(plan, inputDecl.slot)
          : spanSizeOf(inputDecl as { shape?: string; size?: number } | undefined));
    ctx.inputFieldSizes.set(field, Math.max(1, size));
  }
  // 按需判定 <stdint.h>：仅当参数结构体或实际生成的算子表达式含定宽整数类型时包含
  let needsStdint = false;
  for (const node of plan.nodes ?? []) {
    for (const operand of node.in) operandExpr(ctx, operand);
    if (/\b(?:u?int32_t)\b/.test(nodeExpression(ctx, node))) needsStdint = true; // 校验 arity 与 FunctionSpec
  }

  const headerBuilder = new CodeBuilder();
  emitHeader(ctx, headerBuilder, guard, version);
  const header = headerBuilder.text();
  const builder = new CodeBuilder();
  builder.line(`#include "${modelName}.h"`);
  if (paramEntries.length > 0) {
    builder.line('#include <stdbool.h>');
    builder.line('#include <stdint.h>');
  } else if (needsStdint) {
    builder.line('#include <stdint.h>');
  }
  builder.line('');
  emitSourceDeclarations(ctx, builder);
  emitCompute(ctx, builder);
  emitInit(ctx, builder);
  emitTaskEntries(ctx, builder);
  emitStep(ctx, builder);
  const source = builder.text();
  const code = `${header}\n${source.replace(`#include "${modelName}.h"\n`, '')}`;

  const blockStatements = toBlockStatements(builder.statements);
  const taskEntryPoints = groups.map((group) => group.entry);
  const entryPoints = ['model_init', 'model_step', ...taskEntryPoints];
  const report = buildCodegenReport(plan, {
    compilerVersion: version,
    planHash: options.planHash ?? hashComputePlan(plan),
    entryPoints,
    blockStatements,
    generatedFiles: [`${modelName}.h`, `${modelName}.c`],
  });
  const invariantIssues = [...checkC99Invariants(code), ...checkCodegenOrder(code)];
  return {
    header,
    source,
    code,
    files: [
      { name: `${modelName}.h`, content: header },
      { name: `${modelName}.c`, content: source },
    ],
    report,
    blockStatements,
    invariantIssues,
    taskEntryPoints,
  };
}

/** 兼容别名：单一翻译单元 / 代码字符串入口 */
export const emitC99 = generateC99;
export function generateC99Code(
  input: ComputePlan | ExecutablePlan,
  executable?: Partial<ExecutablePlan>,
  options: C99CodegenOptions = {},
): string {
  return generateC99(input, executable, options).code;
}

export { checkC99Invariants, checkCodegenOrder } from './report';

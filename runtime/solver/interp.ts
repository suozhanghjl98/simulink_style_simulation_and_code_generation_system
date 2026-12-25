/**
 * T10：解释执行器（W2，独占写 runtime/solver/interp.ts）。
 *
 * 消费 T00 冻结的 `ComputePlan` / `StateSnapshot` / `ComputePlanEval` 契约与
 * T01 冻结的 `functionRegistry`（只读），不导入同波次其它卡的实现。
 *
 * 固定执行顺序（03 号 2.6 / 02 号 1.2.4）：
 *   采样边界锁存 → nodes 求值 → sinks（仅 unitdelay）写回 → outputs 赋值
 * `1/z` 写回统一在整张 DAG 求值之后，节拍内只读旧状态 `x_d[k]`，
 * 下一拍状态 `x_d[k+1]` 由 step() 返回的新快照给出，环形 1/z 每拍只移一位。
 *
 * `eval(stateSnapshot, time, inputs)` 是无状态纯函数入口：
 *   - 不读取任何全局可变状态、不隐式访问时间、不跨步记忆；
 *   - 每次调用只分配一个静态大小的 Float64Array（= plan.slots），
 *     编译期已把 sources / nodes / sinks / outputs 展平为紧凑指令表；
 *   - 可在一步内以不同 stage 状态多次调用，结果逐位一致。
 */
import type {
  ComputePlan,
  ComputePlanEval,
  DataType,
  EvalInputs,
  ExecutablePlan,
  FunctionRegistry,
  Operand,
  PortRef,
  PlanNode,
  PlanNodeKind,
  PlanTypes,
  Sink,
  SlotVector,
  Source,
  StateLayout,
  InitialValues,
  StateSnapshot,
} from '@ode/contracts';
import { shapeSize } from '@ode/contracts';
import { functionRegistry as defaultFunctionRegistry } from '../../packages/blockspecs/src/index';
import { intRange, isFloatType, isIntType, isSignedInt } from '../../packages/compiler/src/typeRules';
import {
  attachGuardMeta,
  buildStateIndex,
  guardMetaOf,
  guardOfBlockId,
  initialSpanOf,
  resetSpanSize,
  resetValueAt,
  spanSize,
  type GuardDeclLike,
  type GuardKey,
  type GuardStateReset,
  type GuardedStateSnapshot,
  type StateEntry,
} from './state';

/* ------------------------------- 常量与口径 ------------------------------- */

/** T07 的 `lit:<number>` 字面量操作数（Operand 数字一律是槽位下标） */
export const LITERAL_PREFIX = 'lit:';
const LEGACY_LITERAL_PREFIX = 'literal:';
const CONSTANT_PREFIX = 'const.';
const INPUT_PREFIX = 'input:';

/** 固定阶段序列；sinks 与 outputs 均为 nodes 之后的独立阶段 */
export const INTERP_EXECUTION_ORDER = [
  'boundary-latch',
  'nodes',
  'sinks',
  'outputs',
] as const;
export type InterpPhase = (typeof INTERP_EXECUTION_ORDER)[number];

/** 防御性上界：循环体执行次数绝不超过该值，保证执行时间上界可静态确定 */
const DEFAULT_MAX_LOOP_ITERATIONS = 65536;
const MAX_LOOP_NESTING = 32;

export interface InterpOptions {
  /** 注入的 FunctionSpec 注册表；默认只读导入 T01 的冻结单例 */
  registry?: FunctionRegistry;
  /** 定界循环迭代次数硬上界 */
  maxLoopIterations?: number;
  /** 使能守卫声明；缺省从 plan.guards 读取 */
  guards?: readonly GuardDeclLike[];
  /** 状态布局；用于 statesWhenEnabling='reset' 的精确状态下标 */
  stateLayout?: StateLayout;
  /** 状态初值；用于激活重置 x0，缺省从 plan.initialValues 读取 */
  initialValues?: InitialValues;
}

/** 编译期守卫槽位绑定（plan.ts 可选扩展，兼容优化器对 identity 的折叠） */
export interface GuardBindingLike {
  guard: GuardKey;
  enable?: Operand;
  disabledResets?: Array<{ slot: number; value: number }>;
  /** 各 Outport 的独立保持寄存器绑定（按本分区槽位解析） */
  outportHolds?: ReadonlyArray<{
    index?: number;
    name: string;
    slot: number;
    holdSlot?: number;
    size?: number;
    initialOutput: number;
    disabledOutput?: 'hold' | 'reset';
  }>;
}

/** 带 guard 可选扩展的 ComputePlan（与 §3.0 契约同构，不改变冻结契约） */
export type GuardedComputePlan = ComputePlan & {
  guards?: readonly GuardDeclLike[];
  guardBindings?: readonly GuardBindingLike[];
  stateLayout?: StateLayout;
  initialValues?: InitialValues;
};

/** 带 guard 可选扩展的 PlanNode */
export type GuardedInterpPlanNode = InterpPlanNode & { guard?: GuardKey };

/**
 * 循环节点的编排层扩展（不修改冻结契约，仅在解释执行期读取可选字段）：
 * `body` 给出循环体节点 ID 序列；`W_DYNAMIC_FLOW` 的通用循环节点按
 * "循环体单次执行最坏情况"复用固定槽位，缺省时由固定槽位窗口推导 body。
 */
export interface LoopNodeExtension {
  bound?: number;
  body?: readonly string[];
  iterations?: number;
}
export type InterpPlanNode = PlanNode & LoopNodeExtension;

/* ------------------------------ 编译期描述 -------------------------------- */

type Ref =
  | { kind: 'slot'; slot: number }
  | { kind: 'literal'; value: number }
  | { kind: 'input'; names: string[]; offset?: number }
  | { kind: 'time' };

/** Sink 的可选跨度扩展（与契约兼容，缺省 1） */
type SinkWithSpan = Sink & { size?: number; shape?: string };

type SourceRef =
  | { kind: 'state'; group: 'continuous' | 'discrete' | 'zoh'; index: number }
  | { kind: 'literal'; value: number }
  | { kind: 'input'; names: string[]; offset?: number }
  | {
      kind: 'guard-hold';
      guard: GuardKey;
      index: number;
      initialOutput: number;
      disabledOutput: 'hold' | 'reset';
    }
  | { kind: 'time' };

interface LoopMeta {
  bound: Ref;
  /** 循环体指令下标（固定槽位 / 显式 body） */
  body: number[];
  /** 通用循环：单次最坏情况执行；定界循环：按上界迭代 */
  general: boolean;
  maxIterations: number;
}

interface Instruction {
  id: string;
  op: string;
  kind: PlanNodeKind;
  refs: Ref[];
  out: number;
  evalFn?: (...args: number[]) => number;
  /** 复用的定长参数暂存区，编译期一次分配、运行期不分配 */
  args: number[];
  /** op 自身编码的字面量/输入/常量（T04 的 statement 叶节点） */
  selfRef?: Ref;
  loop?: LoopMeta;
  /** 类型化执行（plan.types 存在时）：结果类型与操作数类型；缺省走原 double 路径 */
  outType?: DataType;
  inTypes?: DataType[];
  /** 节点所属守卫键；缺省即无条件 */
  guard?: GuardKey;
}

interface SinkWriteMeta {
  name: string;
  slot: number;
  kind: Sink['kind'];
  blockId?: string;
  /** 对应 stateSnapshot.discrete 的下标；-1 表示无对应状态 */
  stateIndex: number;
  guard?: GuardKey;
  /** 跨度长度；仅非标量（>1）时附带 */
  size?: number;
}

export interface SinkWrite {
  name: string;
  slot: number;
  kind: Sink['kind'];
  blockId?: string;
  /** 首元素；标量路径与既有契约完全一致 */
  value: number;
  stateIndex: number;
  /** 跨度长度；仅非标量（>1）时附带 */
  size?: number;
  /** 行主序整段写回值；仅非标量（>1）时附带 */
  values?: number[];
}

export interface InterpStep {
  /** 采样边界锁存 + nodes 求值后的槽位向量（= eval 的返回值） */
  readonly slots: SlotVector;
  /** sinks 写回后的新状态快照；输入快照绝不被修改 */
  readonly state: StateSnapshot;
  /** outputs 赋值结果 */
  readonly outputs: Readonly<Record<string, number>>;
  /** 1/z 写回动作，统一发生在整张 DAG 之后 */
  readonly sinkWrites: readonly SinkWrite[];
  readonly phases: readonly InterpPhase[];
  /** 仅在存在 guard 且使能依赖有误时附带 E_ENABLE_DEPENDENCY 诊断 */
  readonly guardDiagnostics?: readonly string[];
}

export interface Interpreter {
  readonly plan: ComputePlan;
  readonly slots: number;
  /** 无状态纯函数入口：boundary-latch → nodes，返回静态大小槽位向量 */
  eval: ComputePlanEval;
  /** 完整固定顺序：boundary-latch → nodes → sinks → outputs */
  step(stateSnapshot: StateSnapshot, time: number, inputs: EvalInputs): InterpStep;
  /** 采样边界锁存：把固定槽位源写入目标槽位向量 */
  boundaryLatch(stateSnapshot: StateSnapshot, time: number, inputs: EvalInputs, slots: Float64Array): void;
  /** nodes 求值（不含 boundary-latch），供求解器复用已锁存的槽位 */
  evaluateNodes(stateSnapshot: StateSnapshot, time: number, inputs: EvalInputs, slots: Float64Array): void;
  /** 整张 DAG 之后读取 sinks；不修改任何状态 */
  sinkWrites(slots: SlotVector): readonly SinkWrite[];
  /** 把 sinks 值写回新状态快照 */
  writeBack(stateSnapshot: StateSnapshot, writes: readonly SinkWrite[], time?: number): StateSnapshot;
  /** outputs 赋值 */
  outputs(slots: SlotVector): Readonly<Record<string, number>>;
}

/** 守卫使能源的静态解析结果 */
interface GuardSource {
  ref: Ref;
  /** 源由某条指令产生（下标）；undefined 表示边界锁存源 / 输入 / 常量 */
  producer?: number;
  /** 在 boundary-latch 阶段即可读取 */
  readyAtStart: boolean;
}

interface CompileGuard {
  decl: GuardDeclLike;
  source?: GuardSource;
  /** statesWhenEnabling='reset' 时该守卫域内的状态复位目标 */
  resets: GuardStateReset[];
  /** disabledOutput='reset' 时禁用步要写的槽位 → initialOutput */
  disabledResets: Array<{ slot: number; value: number }>;
  /** 各 Outport 独立保持寄存器对应的本分区槽位与初值 */
  holds: Array<{
    index: number;
    slot: number;
    /** 上游生产者槽位（active 步采样来源） */
    holdSlot?: number;
    size: number;
    initialOutput: number;
    disabledOutput: 'hold' | 'reset';
  }>;
}

interface Compiled {
  size: number;
  bindings: Array<SourceRef | undefined>;
  instructions: Instruction[];
  skip: Set<number>;
  sinks: SinkWriteMeta[];
  outputs: ReadonlyArray<{ name: string; slot: number; size?: number }>;
  maxIterations: number;
  /** 类型化执行：源/汇/输出的类型表；无 plan.types 时全部缺省 */
  sourceTypes?: DataType[];
  sinkTypes?: DataType[];
  outputTypes?: DataType[];
  /** 守卫编译期元数据；空/缺省表示无 guard，完全走原路径 */
  guards?: CompileGuard[];
  /** 边界锁存固定槽位数（用于判定使能源是否已就绪） */
  fixedSlots?: number;
}

/* ---------------------------- 类型化执行语义 ------------------------------ */
/*
 * 与组件代码生成（runtime/codegen/component/emit.ts）保持一致：
 *  - 整型结果按目标位宽回绕（int32/uint32 乘法用 Math.imul 取低 32 位）；
 *  - 整型除法向零截断（C 语义；除零确定性返回 0）；
 *  - float32 每步结果舍入到单精度（Math.fround）；
 *  - bool 以 0/1 存储，比较/逻辑输出 0/1；
 *  - Convert（identity 且输入输出类型不同）按 emit 的 conv_* 语义饱和转换：
 *    转 bool 按真值；浮点→整数 NaN→0、向零截断并饱和；整数→整数饱和；
 *    整/布尔→浮点按 C 规则；float64→float32 就近偶数舍入；
 *  - TypeSpec（identity 且类型相同）仅透传。
 */

/** 按目标类型强制取值（C 强转语义：整型回绕、float32 舍入、bool 归一到 0/1） */
function coerceValue(type: DataType, value: number): number {
  switch (type) {
    case 'bool':
      return value !== 0 ? 1 : 0;
    case 'float32':
      return Math.fround(value);
    case 'float64':
      return value;
    default: {
      const v = Math.trunc(value);
      if (!Number.isFinite(v)) return 0;
      switch (type) {
        case 'int8':
          return ((v + 128) & 255) - 128;
        case 'int16':
          return ((v + 32768) & 65535) - 32768;
        case 'int32':
          return v | 0;
        case 'uint8':
          return v & 255;
        case 'uint16':
          return v & 65535;
        default:
          return v >>> 0; // uint32
      }
    }
  }
}

/** 浮点 → 整数：NaN→0，向零截断并饱和（与 conv_* 的边界比较逐分支一致） */
function convertFloatToInt(from: DataType, to: DataType, x: number): number {
  const range = intRange(to)!;
  const min = range[0];
  const max = range[1];
  if (x !== x) return 0;
  const lo = from === 'float32' ? Math.fround(min) : min;
  const hi = from === 'float32' ? Math.fround(max) : max;
  if (x <= lo) return min;
  if (x >= hi) return max;
  return Math.trunc(x);
}

/** 整数 → 整数：按目标范围饱和 */
function convertIntToInt(to: DataType, x: number): number {
  const range = intRange(to)!;
  if (x < range[0]) return range[0];
  if (x > range[1]) return range[1];
  return x;
}

/** Convert 块的值转换（饱和/截断），语义对齐 emit.ts 的 emitConvertHelper */
function convertTyped(from: DataType, to: DataType, x: number): number {
  if (from === to) return coerceValue(to, x);
  if (to === 'bool') return x !== 0 ? 1 : 0;
  if (from === 'bool') return coerceValue(to, x !== 0 ? 1 : 0);
  if (isFloatType(to)) return to === 'float32' ? Math.fround(x) : x;
  if (isFloatType(from)) return convertFloatToInt(from, to, x);
  return convertIntToInt(to, x);
}

/** 类型化算子求值：整型/bool 结果复刻 C 运算与回绕，浮点结果复用算子 eval 后舍入 */
function evalTyped(
  ins: Instruction,
  args: readonly number[],
  outType: DataType,
): number {
  const op = ins.op;
  const a0 = args[0] ?? 0;
  const a1 = args[1] ?? 0;
  const a2 = args[2] ?? 0;
  if (op === 'identity') {
    const from = ins.inTypes?.[0];
    if (from !== undefined && from !== outType) return convertTyped(from, outType, a0);
    return coerceValue(outType, a0);
  }
  if (isFloatType(outType)) {
    if (ins.evalFn !== undefined) return coerceValue(outType, ins.evalFn(...args));
    return coerceValue(outType, a0);
  }
  switch (op) {
    case 'add':
      return coerceValue(outType, a0 + a1);
    case 'sub':
      return coerceValue(outType, a0 - a1);
    case 'mul':
    case 'gain':
      if (outType === 'int32') return Math.imul(a0, a1);
      if (outType === 'uint32') return Math.imul(a0, a1) >>> 0;
      return coerceValue(outType, a0 * a1);
    case 'div':
      if (isIntType(outType)) return a1 === 0 ? 0 : coerceValue(outType, Math.trunc(a0 / a1));
      return coerceValue(outType, a0 / a1);
    case 'neg':
      return coerceValue(outType, -a0);
    case 'abs':
      if (isSignedInt(outType)) return coerceValue(outType, a0 < 0 ? -a0 : a0);
      return coerceValue(outType, a0);
    case 'sign':
      return coerceValue(outType, a0 < 0 ? -1 : a0 > 0 ? 1 : 0);
    case 'min':
      return coerceValue(outType, a0 < a1 ? a0 : a1);
    case 'max':
      return coerceValue(outType, a0 > a1 ? a0 : a1);
    case 'sat':
    case 'clamp':
      return coerceValue(outType, a0 < a1 ? a1 : a0 > a2 ? a2 : a0);
    case 'and':
      return coerceValue(outType, a0 !== 0 ? a1 : a0);
    case 'or':
      return coerceValue(outType, a0 !== 0 ? a0 : a1);
    case 'not':
      return a0 !== 0 ? 0 : 1;
    case 'mux':
      return coerceValue(outType, a0 !== 0 ? a1 : a2);
    case 'demux':
      return coerceValue(outType, a1 !== 0 ? a0 : 0);
    case 'lt':
      return a0 < a1 ? 1 : 0;
    case 'le':
      return a0 <= a1 ? 1 : 0;
    case 'gt':
      return a0 > a1 ? 1 : 0;
    case 'ge':
      return a0 >= a1 ? 1 : 0;
    case 'eq':
      return a0 === a1 ? 1 : 0;
    case 'ne':
      return a0 !== a1 ? 1 : 0;
    default:
      if (ins.evalFn !== undefined) return coerceValue(outType, ins.evalFn(...args));
      return coerceValue(outType, a0);
  }
}

function hasPlanTypes(types: PlanTypes | undefined): types is PlanTypes {
  return types !== undefined &&
    Array.isArray(types.nodes) &&
    Array.isArray(types.sources) &&
    Array.isArray(types.sinks) &&
    Array.isArray(types.outputs);
}

/* ------------------------------ 引用解析 ---------------------------------- */

function asFiniteNumber(raw: string): number | undefined {
  if (raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function inputNames(raw: string): string[] {
  const names = new Set<string>();
  const add = (name: string): void => { if (name !== '') names.add(name); };
  add(raw);
  let rest = raw;
  for (const prefix of [INPUT_PREFIX, '@input:', 'boundary:input:', 'in.', 'in:', '@']) {
    if (rest.startsWith(prefix)) { rest = rest.slice(prefix.length); break; }
  }
  add(rest);
  if (rest.startsWith('input:')) add(rest.slice('input:'.length));
  return [...names];
}

/** 把 ComputePlan 的 Operand 编译成紧凑引用描述 */
function compileOperand(operand: Operand, plan: ComputePlan): Ref {
  if (typeof operand === 'number') {
    return { kind: 'slot', slot: Number.isFinite(operand) ? Math.trunc(operand) : 0 };
  }
  const raw = String(operand);
  let value = asFiniteNumber(
    raw.startsWith(LITERAL_PREFIX) ? raw.slice(LITERAL_PREFIX.length)
      : raw.startsWith(LEGACY_LITERAL_PREFIX) ? raw.slice(LEGACY_LITERAL_PREFIX.length)
        : '',
  );
  if (raw.startsWith(LITERAL_PREFIX) || raw.startsWith(LEGACY_LITERAL_PREFIX)) {
    if (value === undefined) value = 0;
    return { kind: 'literal', value };
  }
  if (raw.startsWith(CONSTANT_PREFIX) || raw.startsWith('const:')) {
    const name = raw.slice(raw.startsWith(CONSTANT_PREFIX) ? CONSTANT_PREFIX.length : 'const:'.length);
    return { kind: 'literal', value: plan.constants?.[name] ?? 0 };
  }
  if (
    raw.startsWith(INPUT_PREFIX) || raw.startsWith('@input:') ||
    raw.startsWith('boundary:input:') || raw.startsWith('in.')
  ) {
    return { kind: 'input', names: inputNames(raw) };
  }
  if (raw === 't' || raw === 'time' || raw === '@time') return { kind: 'time' };
  if (Object.prototype.hasOwnProperty.call(plan.constants ?? {}, raw)) {
    return { kind: 'literal', value: (plan.constants as Record<string, number>)[raw] };
  }
  // 未知字符串按可调输入名解析（找不到时确定性回退 0）
  return { kind: 'input', names: inputNames(raw) };
}

/** op 自身编码的值（T04 发射的 literal:N / constant:name / input:port 叶节点） */
function compileSelfRef(op: string, plan: ComputePlan): Ref | undefined {
  if (op.startsWith(LITERAL_PREFIX) || op.startsWith(LEGACY_LITERAL_PREFIX)) {
    return compileOperand(op, plan);
  }
  if (op.startsWith('constant:')) {
    const name = op.slice('constant:'.length);
    return { kind: 'literal', value: plan.constants?.[name] ?? 0 };
  }
  if (op.startsWith(INPUT_PREFIX)) {
    return { kind: 'input', names: inputNames(op) };
  }
  return undefined;
}

function readRef(
  ref: Ref | SourceRef,
  slots: Float64Array,
  state: StateSnapshot,
  time: number,
  inputs: EvalInputs,
): number {
  switch (ref.kind) {
    case 'literal': return ref.value;
    case 'time': return time;
    case 'slot': return slots[ref.slot] ?? 0;
    case 'state': {
      const group = state[ref.group];
      return group?.[ref.index] ?? 0;
    }
    case 'guard-hold': {
      const hold = (state as GuardedStateSnapshot).guardHold;
      return hold?.[ref.guard]?.[ref.index] ?? ref.initialOutput;
    }
    case 'input': {
      for (const name of ref.names) {
        if (Object.prototype.hasOwnProperty.call(inputs, name)) {
          const value = (inputs as Readonly<Record<string, number | readonly number[]>>)[name];
          if (typeof value === 'number') return value;
          if (Array.isArray(value)) {
            const item = value[ref.offset ?? 0];
            return typeof item === 'number' ? item : 0;
          }
          return 0;
        }
        if (name === 't' || name === 'time') return time;
      }
      return 0;
    }
  }
}

/** Constant 数组源的行主序 JSON 数组字面量（如 "[1,2,3]"） */
function parseArrayLiteral(text: string | undefined): readonly number[] | undefined {
  if (typeof text !== 'string' || !text.startsWith('[')) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'number')) {
      return parsed as readonly number[];
    }
  } catch {
    // 非法字面量按标量 0 处理
  }
  return undefined;
}

/** 按 ShapeSpec 字符串求连续标量槽位数；缺省/非法均按 1 */
function shapeSpan(spec: string | undefined): number {
  if (spec === undefined || spec === 'scalar') return 1;
  try {
    return Math.max(1, shapeSize(spec));
  } catch {
    return 1;
  }
}

/** Sink 的整段写回长度：size 优先，其次 shape / plan.slotShapes */
function sinkSpanSize(sink: Sink, plan: ComputePlan): number {
  const typed = sink as SinkWithSpan;
  if (typeof typed.size === 'number' && Number.isInteger(typed.size) && typed.size >= 1) {
    return typed.size;
  }
  return shapeSpan(typed.shape ?? plan.slotShapes?.[sink.slot]);
}

/* ------------------------------ 计划编译 --------------------------------- */

function maxReferencedSlot(plan: ComputePlan): number {
  let max = -1;
  const bump = (slot: number, span = 1): void => {
    if (!Number.isFinite(slot) || slot < 0) return;
    const begin = Math.trunc(slot);
    for (let k = 0; k < Math.max(1, span); k += 1) {
      if (begin + k > max) max = begin + k;
    }
  };
  const slotShapes = plan.slotShapes;
  for (const s of plan.sources ?? []) bump(s.slot, shapeSpan(slotShapes?.[s.slot]));
  for (const n of plan.nodes ?? []) {
    bump(n.out, shapeSpan(slotShapes?.[n.out]));
    for (const o of n.in ?? []) if (typeof o === 'number') bump(o);
  }
  for (const o of plan.outputs ?? []) bump(o.slot, shapeSpan(slotShapes?.[o.slot]));
  for (const s of plan.sinks ?? []) bump(s.slot, sinkSpanSize(s, plan));
  return max + 1;
}

function sourceBindings(
  plan: ComputePlan,
  size: number,
  layout?: StateLayout,
): Array<SourceRef | undefined> {
  const bindings: Array<SourceRef | undefined> = new Array<SourceRef | undefined>(size);
  const indices = { continuous: 0, discrete: 0, zoh: 0 };
  const stateIndex = layout ? buildStateIndex(layout) : undefined;
  const layoutEntries: StateEntry[] = stateIndex
    ? [...stateIndex.continuous, ...stateIndex.discrete, ...stateIndex.zoh]
    : [];
  const sorted: Source[] = [...(plan.sources ?? [])].sort((a, b) => a.slot - b.slot);
  for (const src of sorted) {
    if (src.slot < 0 || src.slot >= size) continue;
    const label = src.name ?? src.id;
    const entry = layoutEntries.find((e) => e.slot === src.slot || e.id === src.id);
    const span = entry ? spanSize(entry) : shapeSpan(plan.slotShapes?.[src.slot]);
    switch (src.kind) {
      case 'unitdelay-state': {
        const base = entry?.group === 'discrete' ? entry.index : indices.discrete;
        indices.discrete += span;
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          bindings[src.slot + k] = { kind: 'state', group: 'discrete', index: base + k };
        }
        break;
      }
      case 'zoh-latch': {
        const base = entry?.group === 'zoh' ? entry.index : indices.zoh;
        indices.zoh += span;
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          bindings[src.slot + k] = { kind: 'state', group: 'zoh', index: base + k };
        }
        break;
      }
      case 'integrator-state': {
        const base = entry?.group === 'continuous' ? entry.index : indices.continuous;
        indices.continuous += span;
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          bindings[src.slot + k] = { kind: 'state', group: 'continuous', index: base + k };
        }
        break;
      }
      case 'constant': {
        const constants = plan.constants as Record<string, number | readonly number[]> | undefined;
        const raw = constants?.[label] ?? constants?.[src.id] ??
          asFiniteNumber(label) ?? asFiniteNumber(src.id) ?? 0;
        const array = Array.isArray(raw) ? raw : parseArrayLiteral(label) ?? parseArrayLiteral(src.id);
        const scalar = typeof raw === 'number' ? raw : 0;
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          const item = array?.[k];
          bindings[src.slot + k] = {
            kind: 'literal',
            value: typeof item === 'number' ? item : scalar,
          };
        }
        break;
      }
      case 'guard-hold': {
        const meta = src.guardHold;
        if (meta !== undefined) {
          for (let k = 0; k < span && src.slot + k < size; k += 1) {
            bindings[src.slot + k] = {
              kind: 'guard-hold',
              guard: meta.guard,
              index: meta.index + k,
              initialOutput: meta.initialOutput,
              disabledOutput: meta.disabledOutput,
            };
          }
        }
        break;
      }
      case 'input': {
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          bindings[src.slot + k] = (label === 't' || label === 'time')
            ? { kind: 'time' }
            : (k === 0
              ? { kind: 'input', names: inputNames(label).concat(inputNames(src.id)) }
              : { kind: 'input', names: inputNames(label).concat(inputNames(src.id)), offset: k });
        }
        break;
      }
      default:
        // boundary：来自连续/边界分区的采样边界值，由 inputs 显式注入
        for (let k = 0; k < span && src.slot + k < size; k += 1) {
          bindings[src.slot + k] = (k === 0
            ? { kind: 'input', names: inputNames(label).concat(inputNames(src.id)) }
            : { kind: 'input', names: inputNames(label).concat(inputNames(src.id)), offset: k });
        }
        break;
    }
  }
  return bindings;
}

function nodeKind(node: InterpPlanNode): PlanNodeKind {
  if (node.kind !== undefined) return node.kind;
  const op = node.op.toLowerCase();
  if (op.includes('general-for') || op.includes('while')) return 'general-for';
  if (op.includes('bounded-for') || op.includes('for')) return 'bounded-for';
  if (op.includes('if') || op.includes('else') || op.includes('branch')) return 'if';
  if (op.includes('return')) return 'return';
  return 'op';
}

/** sink 与状态源 / stateLayout 条目的名称候选匹配（保留历史口径） */
function sinkMatchesItem(
  sink: Sink,
  item: { id: string; name?: string; blockId?: string },
): boolean {
  const label = sink.name.replace(/\.next$/, '');
  const candidates = [sink.blockId, label, sink.name]
    .filter((v): v is string => typeof v === 'string' && v !== '');
  return candidates.some((c) =>
    c === item.id || c === item.name ||
    item.id === `${c}.y` || item.id === `${c}:y` ||
    item.id === `${c}.next` || item.id === `${c}:next` ||
    item.id.startsWith(`${c}.`) || item.id.startsWith(`${c}:`) ||
    (item.blockId !== undefined && item.blockId !== '' && c === item.blockId) ||
    (item.name !== undefined && item.name !== '' &&
      (item.id.endsWith(`.${c}`) || item.id.endsWith(`:${c}`))));
}

/** unitdelay-state 源占用的连续标量槽位数 */
function delaySpan(src: Source, plan: ComputePlan): number {
  const typed = src as Source & { size?: number; shape?: string };
  if (typeof typed.size === 'number' && Number.isInteger(typed.size) && typed.size >= 1) {
    return typed.size;
  }
  return shapeSpan(typed.shape ?? plan.slotShapes?.[src.slot]);
}

/**
 * sink 写回的目标 discrete 状态下标：优先取 stateLayout.discrete 的真实 index，
 * 无布局时按匹配 delay 之前的 span 累加，标量模型与历史 ordinal 口径完全一致。
 */
function sinkStateIndex(
  sink: Sink,
  delays: readonly Source[],
  ordinal: number,
  plan: ComputePlan,
  layout?: StateLayout,
): number {
  if (layout !== undefined) {
    const entries = [...(layout.discrete ?? [])].sort((a, b) => a.index - b.index);
    const direct = entries.find((e) => sinkMatchesItem(sink, e));
    if (direct !== undefined) return direct.index;
    const delay = delays.find((s) => sinkMatchesItem(sink, s));
    if (delay !== undefined) {
      const bySlot = entries.find((e) => e.slot === delay.slot || e.id === delay.id);
      if (bySlot !== undefined) return bySlot.index;
    }
  }
  const hit = delays.findIndex((s) => sinkMatchesItem(sink, s));
  const idx = hit >= 0 ? hit : ordinal;
  if (idx < 0 || idx >= delays.length) return -1;
  let sum = 0;
  for (let i = 0; i < idx; i += 1) sum += delaySpan(delays[i], plan);
  return sum;
}

/* ------------------------------ Guard 编译 ------------------------------ */

function portRefKeys(ref: PortRef | undefined): string[] {
  if (!ref) return [];
  const keys = new Set<string>();
  const block = String(ref.block ?? '');
  const port = ref.port !== undefined ? String(ref.port) : '';
  if (port !== '') {
    keys.add(`${block}:${port}`);
    keys.add(`${block}.${port}`);
  }
  keys.add(block);
  if (port !== '') keys.add(`${block}${port}`);
  return [...keys];
}

interface PortSlot {
  slot: number;
  producer?: number;
  readyAtStart: boolean;
  score: number;
}

function buildPortSlotMap(
  plan: GuardedComputePlan,
  instructions: readonly Instruction[],
  rawNodes: readonly GuardedInterpPlanNode[],
): Map<string, PortSlot> {
  const map = new Map<string, PortSlot>();
  const put = (key: string | undefined, value: PortSlot): void => {
    if (!key || key === '') return;
    const prev = map.get(key);
    if (!prev || value.score > prev.score) map.set(key, value);
  };
  const layoutEntries = (plan.stateLayout
    ? [...plan.stateLayout.continuous, ...plan.stateLayout.discrete, ...plan.stateLayout.zoh]
    : []);
  for (const src of plan.sources ?? []) {
    const entry = layoutEntries.find((e) => e.slot === src.slot || e.id === src.id);
    const base: PortSlot = { slot: src.slot, readyAtStart: true, score: 100 };
    put(src.id, base);
    put(`${src.id}:${src.name ?? ''}`, { ...base, score: 110 });
    put(`${src.id}.${src.name ?? ''}`, { ...base, score: 110 });
    if (entry) {
      put(entry.id, { ...base, score: 105 });
      const blockId = entry.blockId;
      if (blockId) {
        put(blockId, { ...base, score: 90 });
        for (const port of [src.name, entry.kind, 'y'].filter((p): p is string => !!p)) {
          put(`${blockId}:${port}`, { ...base, score: 115 });
          put(`${blockId}.${port}`, { ...base, score: 115 });
        }
      }
    }
  }
  const lastByBlock = new Map<string, number>();
  for (let i = 0; i < instructions.length; i += 1) {
    const ins = instructions[i];
    const raw = rawNodes[i];
    const blockId = raw?.blockId;
    const value: PortSlot = { slot: ins.out, producer: i, readyAtStart: false, score: 60 };
    put(ins.id, { ...value, score: 80 });
    if (blockId) {
      put(blockId, { ...value, score: 50 });
      put(`${blockId}:y`, { ...value, score: 70 });
      put(`${blockId}.y`, { ...value, score: 70 });
      const own = ins.id.startsWith(`${blockId}:`) ? ins.id.slice(blockId.length + 1)
        : ins.id.startsWith(`${blockId}.`) ? ins.id.slice(blockId.length + 1) : '';
      if (own) put(`${blockId}:${own}`, { ...value, score: 95 });
      lastByBlock.set(blockId, i);
    }
  }
  // 多算子块（如 Compute）的块级输出 y 取该块最后一条指令的结果槽位，
  // 否则禁用输出复位会误写到中间算子槽位而非真实输出槽位。
  for (const [blockId, i] of lastByBlock) {
    const ins = instructions[i];
    const value: PortSlot = { slot: ins.out, producer: i, readyAtStart: false, score: 75 };
    put(`${blockId}:y`, value);
    put(`${blockId}.y`, value);
  }
  for (const o of plan.outputs ?? []) put(o.name, { slot: o.slot, readyAtStart: false, score: 40 });
  return map;
}

function resolveGuardSource(
  ref: PortRef | undefined,
  plan: GuardedComputePlan,
  portSlots: ReadonlyMap<string, PortSlot>,
): GuardSource | undefined {
  for (const key of portRefKeys(ref)) {
    const hit = portSlots.get(key);
    if (hit) {
      return {
        ref: { kind: 'slot', slot: hit.slot },
        ...(hit.producer !== undefined ? { producer: hit.producer } : {}),
        readyAtStart: hit.readyAtStart,
      };
    }
  }
  const name = String(ref?.block ?? '');
  if (name !== '' && Object.prototype.hasOwnProperty.call(plan.constants ?? {}, name)) {
    return { ref: { kind: 'literal', value: (plan.constants as Record<string, number>)[name] }, readyAtStart: true };
  }
  if (name !== '') {
    const literals = portRefKeys(ref).flatMap((key) => {
      const raw = asFiniteNumber(key);
      return raw !== undefined ? [raw] : [];
    });
    if (literals.length > 0) return { ref: { kind: 'literal', value: literals[0] }, readyAtStart: true };
    return { ref: { kind: 'input', names: portRefKeys(ref).flatMap(inputNames) }, readyAtStart: true };
  }
  return undefined;
}

function compileGuards(
  plan: GuardedComputePlan,
  options: InterpOptions,
  instructions: readonly Instruction[],
  rawNodes: readonly GuardedInterpPlanNode[],
  bindings: ReadonlyArray<SourceRef | undefined>,
): CompileGuard[] | undefined {
  const guards = options.guards ?? plan.guards;
  if (!guards || guards.length === 0) return undefined;
  const portSlots = buildPortSlotMap(plan, instructions, rawNodes);
  const layout = options.stateLayout ?? plan.stateLayout;
  const stateIndex = layout ? buildStateIndex(layout) : undefined;
  const entries: StateEntry[] = stateIndex
    ? [...stateIndex.continuous, ...stateIndex.discrete, ...stateIndex.zoh]
    : [];
  const initialValues = options.initialValues ?? plan.initialValues ?? {};
  const nodeGuardByBlock = new Map<string, GuardKey>();
  for (const n of rawNodes) {
    if (!n.guard) continue;
    if (n.blockId) nodeGuardByBlock.set(n.blockId, n.guard);
    nodeGuardByBlock.set(n.id, n.guard);
  }
  const groupOfKind: Record<string, 'continuous' | 'discrete' | 'zoh'> = {
    'unitdelay-state': 'discrete',
    'integrator-state': 'continuous',
    'zoh-latch': 'zoh',
  };
  const depthOf = (key: string): number => key === '' ? 0 : key.split('\u0000').length;
  const ordered = [...guards].sort((a, b) => depthOf(a.parentGuard) - depthOf(b.parentGuard));
  const bindingsByGuard = new Map((plan.guardBindings ?? []).map((b) => [b.guard, b]));
  /** 槽位 → 首个写入该槽位的指令下标（用于判定非固定源使能信号是否已就绪） */
  const producerBySlot = new Map<number, number>();
  instructions.forEach((ins, i) => { if (!producerBySlot.has(ins.out)) producerBySlot.set(ins.out, i); });
  const bindingSource = (operand: Operand): GuardSource | undefined => {
    const ref = compileOperand(operand, plan);
    if (ref.kind !== 'slot') return { ref, readyAtStart: true };
    const producer = producerBySlot.get(ref.slot);
    return {
      ref,
      ...(producer !== undefined ? { producer } : {}),
      readyAtStart: ref.slot < (plan.sources ?? []).length && producer === undefined,
    };
  };
  return ordered.map((decl) => {
    const binding = bindingsByGuard.get(decl.guard);
    const resets: GuardStateReset[] = [];
    if (decl.statesWhenEnabling === 'reset') {
      const seen = new Set<string>();
      for (const src of plan.sources ?? []) {
        const group = groupOfKind[src.kind];
        if (!group) continue;
        const entry = entries.find((e) => e.slot === src.slot || e.id === src.id);
        const blockId = entry?.blockId ?? src.id.split(':')[0];
        const owner = guardOfBlockId(blockId, guards, nodeGuardByBlock);
        if (owner !== decl.guard) continue;
        const binding = bindings[src.slot];
        const index = entry?.index ?? (binding && binding.kind === 'state' ? binding.index : -1);
        if (index < 0 || seen.has(`${group}:${index}`)) continue;
        seen.add(`${group}:${index}`);
        const spanEntry = entry ?? { id: src.id, blockId, index, size: 1 };
        const x0 = initialSpanOf(spanEntry, initialValues);
        const size = spanSize(spanEntry);
        resets.push({
          group,
          index,
          value: x0[0] ?? 0,
          ...(size > 1 ? { values: x0, size } : {}),
          slot: src.slot,
        });
      }
    }
    const disabledResets: Array<{ slot: number; value: number }> = [];
    if (decl.disabledOutput === 'reset') {
      const seenSlots = new Set<number>();
      const pushSlot = (slot: number | undefined, value: number): void => {
        if (slot === undefined || slot < 0 || seenSlots.has(slot)) return;
        seenSlots.add(slot);
        disabledResets.push({ slot, value });
      };
      for (const item of binding?.disabledResets ?? []) pushSlot(item.slot, item.value);
      for (const item of decl.outportSources ?? []) {
        const resolved = resolveGuardSource(item.source, plan, portSlots);
        if (resolved?.ref.kind === 'slot') pushSlot(resolved.ref.slot, item.initialOutput);
        for (const o of plan.outputs ?? []) {
          const suffix = `/${item.name}`;
          if (o.name === item.name || o.name.endsWith(suffix) || o.name.endsWith(`:${item.name}`)) {
            pushSlot(o.slot, item.initialOutput);
          }
        }
      }
      if ((decl.outportSources ?? []).length === 0) {
        const path = decl.instanceId.replace(/\u0000/g, '/');
        const fallback = decl.initialOutput ?? 0;
        for (const o of plan.outputs ?? []) {
          if (o.name.startsWith(`${path}/`) || o.name.startsWith(`${path}:`)) {
            pushSlot(o.slot, fallback);
          }
        }
      }
    }
    const holds: CompileGuard['holds'] = [];
    if (binding?.outportHolds && binding.outportHolds.length > 0) {
      binding.outportHolds.forEach((h, index) => {
        holds.push({
          index: h.index ?? index,
          slot: h.slot,
          holdSlot: h.holdSlot,
          size: h.size ?? 1,
          initialOutput: h.initialOutput,
          disabledOutput: h.disabledOutput ?? decl.disabledOutput,
        });
      });
    } else {
      // 无编译期绑定时，仅登记指向计算节点（非固定源/状态源）的槽位；
      // 状态源本身跨步保持，不可被保持寄存器覆写。
      const maxSourceSlot = Math.max(-1, ...(plan.sources ?? []).map((s) => s.slot + (s.size ?? 1) - 1));
      (decl.outportSources ?? []).forEach((item, index) => {
        const resolved = resolveGuardSource(item.source, plan, portSlots);
        if (resolved?.ref.kind !== 'slot' || resolved.ref.slot <= maxSourceSlot) return;
        holds.push({
          index,
          slot: resolved.ref.slot,
          size: 1,
          initialOutput: item.initialOutput,
          disabledOutput: item.disabledOutput ?? decl.disabledOutput,
        });
      });
    }
    return {
      decl,
      source: (binding?.enable !== undefined ? bindingSource(binding.enable) : undefined) ??
        resolveGuardSource(decl.enableSource, plan, portSlots),
      resets,
      disabledResets,
      holds,
    };
  });
}

/** 单步守卫运行上下文；纯局部变量，不跨步共享状态 */
class GuardRuntime {
  readonly active: Record<GuardKey, boolean> = {};
  readonly diagnostics: string[] = [];
  readonly resets: GuardStateReset[] = [];
  private readonly resetDone = new Set<GuardKey>();

  private readonly guards: readonly CompileGuard[];
  private readonly instructions: readonly Instruction[];
  private readonly prevActive: Readonly<Record<GuardKey, boolean>>;
  private readonly fixedSlots: number;

  constructor(
    guards: readonly CompileGuard[],
    instructions: readonly Instruction[],
    prevActive: Readonly<Record<GuardKey, boolean>>,
    fixedSlots: number,
  ) {
    this.guards = guards;
    this.instructions = instructions;
    this.prevActive = prevActive;
    this.fixedSlots = fixedSlots;
  }

  /** 在 boundary-latch 后及每条指令前刷新；doneUntil=-1 表示仅边界源就绪 */
  refresh(
    slots: Float64Array,
    doneUntil: number,
    state: StateSnapshot,
    time: number,
    inputs: EvalInputs,
  ): void {
    for (const cg of this.guards) {
      const decl = cg.decl;
      const parentActive = decl.parentGuard ? this.active[decl.parentGuard] : true;
      if (parentActive === undefined) continue;
      if (!parentActive) {
        this.active[decl.guard] = false;
        continue;
      }
      const src = cg.source;
      let value: number | undefined;
      if (!src) {
        value = 0;
      } else if (src.ref.kind === 'literal') {
        value = src.ref.value;
      } else if (src.ref.kind === 'input') {
        value = readRef(src.ref, slots, state, time, inputs);
      } else if (src.ref.kind === 'time') {
        value = time;
      } else {
        const slot = src.ref.slot;
        if (src.readyAtStart || (src.producer === undefined && slot < this.fixedSlots)) {
          value = slots[slot] ?? 0;
        } else if (src.producer !== undefined) {
          if (src.producer > doneUntil) {
            value = undefined;
          } else {
            const producerGuard = this.instructions[src.producer]?.guard;
            if (producerGuard !== undefined && this.active[producerGuard] === false) {
              this.diagnostics.push(
                `E_ENABLE_DEPENDENCY: guard ${decl.guard} 的使能信号依赖受控节点 ` +
                `${this.instructions[src.producer]?.id ?? src.producer}`,
              );
              this.active[decl.guard] = false;
              value = undefined;
            } else {
              value = slots[slot] ?? 0;
            }
          }
        } else {
          value = slots[slot] ?? 0;
        }
      }
      if (value === undefined) {
        this.active[decl.guard] = false;
        continue;
      }
      const active = parentActive && value > 0;
      this.active[decl.guard] = active;
      if (
        active && !this.prevActive[decl.guard] &&
        decl.statesWhenEnabling === 'reset' && !this.resetDone.has(decl.guard)
      ) {
        this.resetDone.add(decl.guard);
        for (const reset of cg.resets) {
          if (reset.slot !== undefined) {
            const size = resetSpanSize(reset);
            for (let k = 0; k < size && reset.slot + k < slots.length; k += 1) {
              slots[reset.slot + k] = resetValueAt(reset, k);
            }
          }
          this.resets.push(reset);
        }
      }
    }
  }

  /** 禁用步输出复位：nodes 求值后、sinks/outputs 读取前执行 */
  applyDisabledResets(slots: Float64Array): void {
    for (const cg of this.guards) {
      if (this.active[cg.decl.guard] !== false) continue;
      for (const reset of cg.disabledResets) slots[reset.slot] = reset.value;
    }
  }

  /** 步末：按 active / disabledOutput 更新独立保持寄存器（不触碰内部状态） */
  captureHoldOutputs(slots: Float64Array, state: StateSnapshot): Record<GuardKey, number[]> {
    const prev = (state as GuardedStateSnapshot).guardHold;
    const result: Record<GuardKey, number[]> = {};
    for (const cg of this.guards) {
      const active = this.active[cg.decl.guard] === true;
      const prevValues = prev?.[cg.decl.guard];
      const values: number[] = [];
      for (const h of cg.holds) {
        if (active) {
          for (let k = 0; k < h.size; k += 1) values.push(slots[h.slot + k] ?? 0);
        } else if (h.disabledOutput === 'reset') {
          for (let k = 0; k < h.size; k += 1) values.push(h.initialOutput);
        } else {
          // disabledOutput='hold'：冻结上一步保持寄存器，不读取上游实时槽位，
          // 与内部状态/上游计算完全解耦。
          for (let k = 0; k < h.size; k += 1) {
            values.push(prevValues?.[h.index + k] ?? h.initialOutput);
          }
        }
      }
      result[cg.decl.guard] = values;
    }
    return result;
  }

  isActive(guard: GuardKey | undefined): boolean {
    return guard === undefined || guard === '' || this.active[guard] === true;
  }
}

function compile(plan: ComputePlan, options: InterpOptions): Compiled {
  const registry = options.registry ?? defaultFunctionRegistry;
  const maxIterations = Math.max(1, Math.trunc(options.maxLoopIterations ?? DEFAULT_MAX_LOOP_ITERATIONS));
  const totalSlots = (plan as ComputePlan & { totalSlots?: number }).totalSlots ?? 0;
  const size = Math.max(0, Math.trunc(plan.slots ?? 0), maxReferencedSlot(plan), Math.trunc(totalSlots));
  const bindings = sourceBindings(plan, size, options.stateLayout ?? (plan as GuardedComputePlan).stateLayout);
  const rawNodes: readonly GuardedInterpPlanNode[] = (plan.nodes ?? []) as readonly GuardedInterpPlanNode[];
  const types = hasPlanTypes(plan.types) ? plan.types : undefined;

  const instructions: Instruction[] = rawNodes.map((node, index) => {
    const spec = registry.get(node.op);
    const refs = (node.in ?? []).map((o) => compileOperand(o, plan));
    // 注册算子用 signature.arity；statement 语句节点按 in 操作数个数直通
    const arity = spec !== undefined ? spec.signature.arity : refs.length;
    const nodeTypes = types !== undefined ? types.nodes[index] : undefined;
    return {
      id: node.id,
      op: node.op,
      kind: nodeKind(node),
      refs,
      out: Number.isFinite(node.out) ? Math.trunc(node.out) : 0,
      ...(spec !== undefined ? { evalFn: spec.eval } : {}),
      args: new Array<number>(arity).fill(0),
      ...(spec === undefined ? { selfRef: compileSelfRef(node.op, plan) } : {}),
      ...(node.guard !== undefined && node.guard !== '' ? { guard: node.guard } : {}),
      ...(types !== undefined
        ? {
            outType: nodeTypes?.out ?? 'float64',
            ...(nodeTypes?.in !== undefined ? { inTypes: nodeTypes.in } : {}),
          }
        : {}),
    };
  });
  const byId = new Map<string, number>();
  instructions.forEach((ins, i) => { if (!byId.has(ins.id)) byId.set(ins.id, i); });

  // W_DYNAMIC_FLOW 通用循环：固定槽位窗口 = [sources.length, sources.length + maxLoopBodySlots)
  const loopSlotStart = (plan.sources ?? []).length;
  const loopSlotEnd = loopSlotStart + Math.max(0, plan.flow?.maxLoopBodySlots ?? 0);
  const skip = new Set<number>();

  for (let i = 0; i < rawNodes.length; i += 1) {
    const node = rawNodes[i];
    const ins = instructions[i];
    const isLoop = ins.kind === 'bounded-for' || ins.kind === 'general-for';
    if (!isLoop) continue;
    const general = ins.kind === 'general-for';
    let body: number[] = [];
    if (node.body !== undefined) {
      body = node.body.map((id) => byId.get(id)).filter((j): j is number => j !== undefined);
    } else if (loopSlotEnd > loopSlotStart) {
      // 无显式 body 时按"循环体单次执行最坏情况"的固定槽位推导连续体
      for (let j = i + 1; j < instructions.length; j += 1) {
        if (instructions[j].out < loopSlotStart || instructions[j].out >= loopSlotEnd) break;
        body.push(j);
      }
    }
    for (const j of body) skip.add(j);
    const boundRef: Ref = node.bound !== undefined
      ? { kind: 'literal', value: node.bound }
      : (ins.refs[0] ?? { kind: 'literal', value: 0 });
    const explicit = node.iterations ?? (Number.isFinite(node.bound) ? node.bound : undefined);
    ins.loop = {
      bound: boundRef,
      body,
      general,
      maxIterations: Math.min(maxIterations, Math.max(1, Math.trunc(
        explicit ?? (boundRef.kind === 'literal' ? boundRef.value : maxIterations),
      ))),
    };
  }

  const delays: Source[] = (plan.sources ?? [])
    .filter((s) => s.kind === 'unitdelay-state')
    .sort((a, b) => a.slot - b.slot);
  const guards = compileGuards(plan as GuardedComputePlan, options, instructions, rawNodes, bindings);
  const guardDecls = options.guards ?? (plan as GuardedComputePlan).guards ?? [];
  const sinks: SinkWriteMeta[] = (plan.sinks ?? []).map((sink, ordinal) => {
    const typed = sink as Sink & { guard?: GuardKey };
    const inferred = guards
      ? guardOfBlockId(sink.blockId, guardDecls, new Map(rawNodes.filter((n) => n.guard && n.blockId).map((n) => [n.blockId!, n.guard!])))
      : undefined;
    const span = sinkSpanSize(sink, plan);
    return {
      name: sink.name,
      slot: Math.trunc(sink.slot),
      kind: sink.kind,
      ...(sink.blockId !== undefined ? { blockId: sink.blockId } : {}),
      stateIndex: sinkStateIndex(
        sink, delays, ordinal, plan, options.stateLayout ?? (plan as GuardedComputePlan).stateLayout,
      ),
      ...(typed.guard ? { guard: typed.guard } : inferred ? { guard: inferred } : {}),
      ...(span > 1 ? { size: span } : {}),
    };
  });
  const outputs = (plan.outputs ?? []).map((o) => {
    const size = (o as { size?: number }).size ?? shapeSpan(plan.slotShapes?.[o.slot]);
    return { name: o.name, slot: Math.trunc(o.slot), ...(size > 1 ? { size } : {}) };
  });

  // 编译器常量已在 compileOperand / sourceBindings 编译期内联，运行期不再查表
  return {
    size,
    bindings,
    instructions,
    skip,
    sinks,
    outputs,
    maxIterations,
    ...(types !== undefined
      ? {
          sourceTypes: types.sources,
          sinkTypes: types.sinks,
          outputTypes: types.outputs,
        }
      : {}),
    ...(guards ? { guards, fixedSlots: (plan.sources ?? []).length } : {}),
  };
}

/* ------------------------------ 指令执行 --------------------------------- */

function statementValue(
  ins: Instruction,
  args: readonly number[],
  state: StateSnapshot,
  time: number,
  inputs: EvalInputs,
  slots: Float64Array,
): number {
  if (ins.kind === 'if' && args.length >= 3) {
    // T04 的 [condition, ...thenOuts, ...elseOuts]：等长双分支时按条件选一支
    const branch = Math.floor((args.length - 1) / 2);
    const chosen = args[0] !== 0 ? args[1] : args[1 + (branch > 0 ? branch : 1)];
    return chosen ?? args[0] ?? 0;
  }
  if (args.length > 0) return args[0];
  if (ins.selfRef !== undefined) return readRef(ins.selfRef, slots, state, time, inputs);
  return 0;
}

interface RunContext {
  instructions: Instruction[];
  slots: Float64Array;
  state: StateSnapshot;
  time: number;
  inputs: EvalInputs;
  maxIterations: number;
}

function argsOf(ins: Instruction, ctx: RunContext): number[] {
  const args = ins.args;
  const inTypes = ins.inTypes;
  for (let i = 0; i < args.length; i += 1) {
    const ref = ins.refs[i];
    let value = ref === undefined ? 0 : readRef(ref, ctx.slots, ctx.state, ctx.time, ctx.inputs);
    const type = inTypes?.[i];
    if (type !== undefined) value = coerceValue(type, value);
    args[i] = value;
  }
  return args;
}

function runInstruction(ins: Instruction, ctx: RunContext, depth: number): void {
  const args = argsOf(ins, ctx);
  const outType = ins.outType;
  if (ins.loop !== undefined && depth < MAX_LOOP_NESTING) {
    const bound = readRef(ins.loop.bound, ctx.slots, ctx.state, ctx.time, ctx.inputs);
    const requested = ins.loop.general ? 1 : (Number.isFinite(bound) ? Math.max(0, Math.floor(bound)) : 0);
    const iterations = Math.min(requested, ins.loop.maxIterations, ctx.maxIterations);
    for (let k = 0; k < iterations; k += 1) {
      for (const j of ins.loop.body) runInstruction(ctx.instructions[j], ctx, depth + 1);
    }
    const last = ins.loop.body.length > 0 ? ctx.instructions[ins.loop.body[ins.loop.body.length - 1]] : undefined;
    const value = last !== undefined ? (ctx.slots[last.out] ?? 0) : (args[0] ?? 0);
    ctx.slots[ins.out] = outType !== undefined ? coerceValue(outType, value) : value;
    return;
  }
  if (ins.evalFn !== undefined) {
    ctx.slots[ins.out] = outType !== undefined
      ? evalTyped(ins, args, outType)
      : ins.evalFn(...args);
    return;
  }
  const value = statementValue(ins, args, ctx.state, ctx.time, ctx.inputs, ctx.slots);
  ctx.slots[ins.out] = outType !== undefined ? coerceValue(outType, value) : value;
}

/* -------------------------------- 对外入口 ------------------------------- */

/**
 * 由 ComputePlan 编译一次紧凑指令表，返回无状态解释器。
 * 编译期产物只读；运行期不分配大对象、不读取全局状态。
 */
export function createInterpreter(plan: ComputePlan, options: InterpOptions = {}): Interpreter {
  const c = compile(plan, options);
  const ctxOf = (slots: Float64Array, state: StateSnapshot, time: number, inputs: EvalInputs): RunContext => ({
    instructions: c.instructions, slots, state, time, inputs, maxIterations: c.maxIterations,
  });

  const boundaryLatch = (
    state: StateSnapshot, time: number, inputs: EvalInputs, slots: Float64Array,
  ): void => {
    const sourceTypes = c.sourceTypes;
    const prevSlots = (state as GuardedStateSnapshot).guardPrevSlots;
    for (let s = 0; s < c.size; s += 1) {
      const binding = c.bindings[s];
      let value = binding === undefined
        ? (prevSlots?.[s] ?? 0)
        : readRef(binding, slots, state, time, inputs);
      const type = sourceTypes !== undefined && s < sourceTypes.length ? sourceTypes[s] : undefined;
      if (type !== undefined) value = coerceValue(type, value);
      slots[s] = value;
    }
  };

  const guardRuntimeOf = (
    slots: Float64Array, state: StateSnapshot, _time: number, _inputs: EvalInputs,
  ): GuardRuntime | undefined => {
    if (!c.guards) return undefined;
    const prevActive = (state as GuardedStateSnapshot).guardPrevActive ?? {};
    return new GuardRuntime(c.guards, c.instructions, prevActive, c.fixedSlots ?? 0);
  };

  const evaluateNodes = (
    state: StateSnapshot, time: number, inputs: EvalInputs, slots: Float64Array,
    runtime?: GuardRuntime,
  ): void => {
    const ctx = ctxOf(slots, state, time, inputs);
    for (let i = 0; i < c.instructions.length; i += 1) {
      const ins = c.instructions[i];
      if (runtime) {
        // 使能源若由前面已求值的无条件节点产生，此刻即可确定 active
        runtime.refresh(slots, i - 1, state, time, inputs);
        if (!runtime.isActive(ins.guard)) continue;
      }
      if (c.skip.has(i)) continue;
      runInstruction(ins, ctx, 0);
    }
    if (runtime) {
      runtime.refresh(slots, c.instructions.length + 1, state, time, inputs);
      runtime.applyDisabledResets(slots);
    }
  };

  const evalFn: ComputePlanEval = (state, time, inputs): SlotVector => {
    const slots = new Float64Array(c.size);
    // 1) 采样边界锁存（sources 固定槽位映射状态/输入/常量/边界）
    boundaryLatch(state, time, inputs, slots);
    const runtime = guardRuntimeOf(slots, state, time, inputs);
    if (runtime) runtime.refresh(slots, -1, state, time, inputs);
    // 2) nodes 按 plan.nodes 顺序求值（含直线语句、定界循环、通用循环）
    evaluateNodes(state, time, inputs, slots, runtime);
    if (runtime) {
      attachGuardMeta(slots, {
        guardActive: runtime.active,
        guardResets: runtime.resets,
        guardDiagnostics: runtime.diagnostics,
        guardHold: runtime.captureHoldOutputs(slots, state),
      });
    }
    return slots;
  };

  const sinkWrites = (slots: SlotVector): readonly SinkWrite[] => {
    const meta = guardMetaOf(slots);
    const active = meta?.guardActive;
    return c.sinks.filter((s) => {
      if (!s.guard || !active) return true;
      return active[s.guard] !== false;
    }).map((s, index) => {
      let value = slots[s.slot] ?? 0;
      const original = c.sinks.indexOf(s);
      const type = c.sinkTypes?.[original];
      if (type !== undefined) value = coerceValue(type, value);
      const size = s.size ?? 1;
      const values = size > 1
        ? Array.from({ length: size }, (_, k) => {
            let item = slots[s.slot + k] ?? 0;
            if (type !== undefined) item = coerceValue(type, item);
            return item;
          })
        : undefined;
      return {
        name: s.name,
        slot: s.slot,
        kind: s.kind,
        ...(s.blockId !== undefined ? { blockId: s.blockId } : {}),
        value,
        stateIndex: s.stateIndex,
        ...(size > 1 ? { size, values } : {}),
      };
    });
  };

  const writeBack = (
    state: StateSnapshot, writes: readonly SinkWrite[], time?: number,
  ): StateSnapshot => {
    if (writes.length === 0) return state;
    const discrete = state.discrete.slice();
    for (const w of writes) {
      if (w.kind !== 'unitdelay' || w.stateIndex < 0) continue;
      const size = w.size ?? 1;
      for (let k = 0; k < size; k += 1) {
        const index = w.stateIndex + k;
        if (index >= discrete.length) break;
        discrete[index] = w.values?.[k] ?? (k === 0 ? w.value : 0);
      }
    }
    return {
      continuous: state.continuous,
      discrete,
      zoh: state.zoh,
      ...(state.time !== undefined || time !== undefined ? { time: state.time ?? time } : {}),
    };
  };

  const outputs = (slots: SlotVector): Readonly<Record<string, number>> => {
    const result: Record<string, number> = {};
    for (let i = 0; i < c.outputs.length; i += 1) {
      const o = c.outputs[i];
      const size = o.size ?? 1;
      const type = c.outputTypes?.[i];
      for (let k = 0; k < size; k += 1) {
        let value = slots[o.slot + k] ?? 0;
        if (type !== undefined) value = coerceValue(type, value);
        if (k === 0) result[o.name] = value;
        if (size > 1) result[`${o.name}[${k}]`] = value;
      }
    }
    return result;
  };

  const step = (state: StateSnapshot, time: number, inputs: EvalInputs): InterpStep => {
    const slots = evalFn(state, time, inputs) as Float64Array;
    const meta = guardMetaOf(slots);
    // 3) sinks 写回：整张 DAG 之后统一进行，不修改传入的 stage 快照
    const writes = sinkWrites(slots);
    let next = writeBack(state, writes, time);
    // 激活重置同步落到返回的状态快照（连续/离散/ZOH 三组）
    if (meta?.guardResets && meta.guardResets.length > 0) {
      const patched: Record<'continuous' | 'discrete' | 'zoh', number[]> = {
        continuous: [...next.continuous],
        discrete: [...next.discrete],
        zoh: [...next.zoh],
      };
      for (const r of meta.guardResets) {
        const group = patched[r.group];
        const size = resetSpanSize(r);
        for (let k = 0; k < size; k += 1) {
          const index = r.index + k;
          if (index >= 0 && index < group.length) group[index] = resetValueAt(r, k);
        }
      }
      next = { ...next, ...patched };
    }
    // 步末提交 prevActive 与上拍槽位（存入返回的新快照，保持 eval 纯函数）
    if (meta?.guardActive) {
      (next as GuardedStateSnapshot).guardPrevActive = { ...meta.guardActive };
      (next as GuardedStateSnapshot).guardPrevSlots = Array.from(slots);
    }
    if (meta?.guardHold) {
      (next as GuardedStateSnapshot).guardHold = meta.guardHold;
    }
    // 4) outputs 赋值
    const out = outputs(slots);
    return {
      slots,
      state: next,
      outputs: out,
      sinkWrites: writes,
      phases: INTERP_EXECUTION_ORDER,
      ...(meta?.guardDiagnostics && meta.guardDiagnostics.length > 0
        ? { guardDiagnostics: meta.guardDiagnostics }
        : {}),
    };
  };

  return {
    plan,
    slots: c.size,
    eval: evalFn,
    step,
    boundaryLatch,
    evaluateNodes,
    sinkWrites,
    writeBack,
    outputs,
  };
}

/** 便捷入口：由 ComputePlan 生成冻结契约里的 eval(stateSnapshot, time, inputs) */
export function makeEval(plan: ComputePlan, options?: InterpOptions): ComputePlanEval {
  return createInterpreter(plan, options).eval;
}
export const createEval = makeEval;

/** 一次性无状态求值（不缓存编译产物，适合 headless 单次调用） */
export function evalPlan(
  plan: ComputePlan,
  stateSnapshot: StateSnapshot,
  time: number,
  inputs: EvalInputs,
  options?: InterpOptions,
): SlotVector {
  return createInterpreter(plan, options).eval(stateSnapshot, time, inputs);
}

/** 把纯函数 eval 注入 ComputePlan 的运行时可选字段；不修改传入对象 */
export function attachEval(plan: ComputePlan, options?: InterpOptions): ComputePlan {
  return { ...plan, eval: makeEval(plan, options) };
}

/** 一次性完整执行顺序（boundary-latch → nodes → sinks → outputs） */
export function executePlan(
  plan: ComputePlan,
  stateSnapshot: StateSnapshot,
  time: number,
  inputs: EvalInputs,
  options?: InterpOptions,
): InterpStep {
  return createInterpreter(plan, options).step(stateSnapshot, time, inputs);
}

export default createInterpreter;

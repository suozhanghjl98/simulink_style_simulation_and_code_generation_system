/**
 * T11：按 `ExecutablePlan.stateLayout` 的紧凑状态布局。
 *
 * 三段（连续状态 / 离散状态 / ZOH 锁存值）分别连续存放，各自使用独立的
 * `Float64Array`，避免三段状态互相错位；初值来自 `initialValues`（缺失为 0）。
 *
 * 本文件只依赖 T00 冻结契约，不实现算子求值、不导入同波次其他卡实现。
 * `snapshotOf` 返回防御性副本（普通 number[]，符合冻结 `StateSnapshot`），
 * 保证注入的 `ComputePlanEval` 无状态、无法反向污染求解器状态。
 */
import { shapeSize } from '@ode/contracts';
import type {
  ExecutablePlan,
  GuardDecl,
  GuardKey,
  InitialValues,
  StateLayout,
  StateLayoutEntry,
  StateSnapshot,
} from '@ode/contracts';

export type StateGroup = 'continuous' | 'discrete' | 'zoh';

export const STATE_GROUPS: readonly StateGroup[] = ['continuous', 'discrete', 'zoh'];

/** 布局条目的跨度长度：size 优先，其次由 shape 推导，缺省 1（标量） */
export function spanSize(entry: Pick<StateLayoutEntry, 'size' | 'shape'>): number {
  if (typeof entry.size === 'number' && Number.isInteger(entry.size) && entry.size >= 1) {
    return entry.size;
  }
  if (typeof entry.shape === 'string' && entry.shape !== 'scalar') {
    try {
      const derived = shapeSize(entry.shape);
      if (Number.isInteger(derived) && derived >= 1) return derived;
    } catch {
      // 非法 ShapeSpec 时退回标量长度，避免运行时崩溃
    }
  }
  return 1;
}

/** 条目在所属分组内占用的连续标量下标区间 [index, index + size) */
export function spanOf(entry: Pick<StateLayoutEntry, 'index' | 'size' | 'shape'>): [number, number] {
  const begin = Number.isInteger(entry.index) ? entry.index : 0;
  return [begin, begin + spanSize(entry)];
}

/** 按 ShapeSpec 字符串求跨度长度；缺省或非法均按 1 处理 */
export function shapeSpanSize(shape: string | undefined): number {
  return spanSize({ shape });
}

/** 由 GuardStateReset 读取第 k 个元素的重置值 */
export function resetValueAt(reset: GuardStateReset, k: number): number {
  if (Array.isArray(reset.values)) {
    const fromValues = reset.values[k];
    if (typeof fromValues === 'number') return fromValues;
  }
  if (Array.isArray(reset.value)) {
    const fromArray = reset.value[k];
    if (typeof fromArray === 'number') return fromArray;
  } else if (k === 0) {
    return reset.value;
  }
  return 0;
}

/** GuardStateReset 的跨度长度（标量重置恒为 1） */
export function resetSpanSize(reset: GuardStateReset): number {
  if (typeof reset.size === 'number' && Number.isInteger(reset.size) && reset.size >= 1) {
    return reset.size;
  }
  if (Array.isArray(reset.values) && reset.values.length >= 1) return reset.values.length;
  if (Array.isArray(reset.value) && reset.value.length >= 1) return reset.value.length;
  return 1;
}

/* --------------------------- Guard 运行时扩展 --------------------------- */
/* 复用 §3.0 契约类型，仅在 SolverState / StateSnapshot 上附加可选活动位 */

export type { GuardKey } from '@ode/contracts';
export type GuardDeclLike = GuardDecl;

/** 激活重置的目标：状态分组内下标 + 初值（首元素/数组）+ 对应的固定源槽位（如有） */
export interface GuardStateReset {
  group: StateGroup;
  index: number;
  /** 首元素；标量重置兼容既有读取，向量重置亦保留首元素以便诊断 */
  value: number | number[];
  /** 整段行主序初值；仅跨度 > 1 时附带 */
  values?: number[];
  /** 跨度长度；仅跨度 > 1 时附带 */
  size?: number;
  slot?: number;
}

/** 带 guard 活动位历史的状态快照；`guardPrevActive` 即上一步步末提交的 active */
export interface GuardedStateSnapshot extends StateSnapshot {
  guardPrevActive?: Readonly<Record<GuardKey, boolean>>;
  /** 上一步离散槽位向量；禁用步跳过受控节点时以此实现 v[] 自然 hold */
  guardPrevSlots?: Readonly<number[]>;
  /** 各守卫 Outport 的独立输出保持值（与内部状态完全分离） */
  guardHold?: Readonly<Record<GuardKey, readonly number[]>>;
}

/** 由纯函数 eval 通过非枚举属性附带在槽位向量上的单步元数据 */
export interface GuardSlotMeta {
  guardActive?: Readonly<Record<GuardKey, boolean>>;
  guardResets?: readonly GuardStateReset[];
  guardDiagnostics?: readonly string[];
  /** 本步计算后的各守卫 Outport 保持值（由调用方提交到 SolverState） */
  guardHold?: Readonly<Record<GuardKey, readonly number[]>>;
}

/** 读取 eval 返回的槽位向量上附带的 guard 元数据（无 guard 时返回 undefined） */
export function guardMetaOf(slots: SlotVectorLike): GuardSlotMeta | undefined {
  return (slots as SlotVectorLike & { guardMeta?: GuardSlotMeta }).guardMeta;
}

/** 附着 guard 元数据；不修改任何跨步全局状态，保持 eval 纯函数语义 */
export function attachGuardMeta<T extends SlotVectorLike>(slots: T, meta: GuardSlotMeta): T {
  Object.defineProperty(slots, 'guardMeta', { value: meta, enumerable: false, configurable: true });
  return slots;
}

type SlotVectorLike = readonly number[] | Float64Array;

/** 把编译期/运行期的守卫标注按 blockId 归属到最深的 guard */
export function guardOfBlockId(
  blockId: string | undefined,
  guards: readonly GuardDeclLike[],
  nodeGuardByBlock?: ReadonlyMap<string, GuardKey>,
): GuardKey | undefined {
  if (!blockId) return undefined;
  let best: GuardKey | undefined;
  if (nodeGuardByBlock) {
    for (const [key, guard] of nodeGuardByBlock) {
      if (guard === undefined || guard === '') continue;
      if (key === blockId || startsWithSegment(blockId, key)) {
        if (best === undefined || guard.length > best.length) best = guard;
      }
    }
  }
  for (const decl of guards) {
    const path = (decl.guard || decl.instanceId || '')
      .split('\u0000').filter(Boolean).join('/');
    if (path === '') continue;
    if (startsWithSegment(blockId, path) || blockId === path) {
      const guard = decl.guard || path;
      if (best === undefined || guard.length > best.length) best = guard;
    }
  }
  return best;
}

function startsWithSegment(text: string, prefix: string): boolean {
  if (!text.startsWith(prefix)) return false;
  const next = text[prefix.length];
  return next === '/' || next === ':' || next === '.' || next === '\u0000';
}

/** 将激活重置写回求解器状态（按跨度整段写回，不触及 prevActive） */
export function applyGuardResets(state: SolverState, resets: readonly GuardStateReset[]): void {
  for (const reset of resets) {
    const group = state[reset.group];
    const size = resetSpanSize(reset);
    for (let k = 0; k < size; k += 1) {
      const index = reset.index + k;
      if (index >= 0 && index < group.length) group[index] = resetValueAt(reset, k);
    }
  }
}

/** 布局条目 + 所属分组；`index` 为紧凑化后的组内起始下标，`size` 为跨度长度 */
export interface StateEntry extends StateLayoutEntry {
  group: StateGroup;
  /** 契约中声明的下标（紧凑化前，便于追溯） */
  declaredIndex: number;
  /** 连续标量元素数（默认 1） */
  size: number;
  /** ShapeSpec 字符串（默认 'scalar'） */
  shape: string;
}

export interface StateIndex {
  continuous: StateEntry[];
  discrete: StateEntry[];
  zoh: StateEntry[];
  /** 状态 id → 条目；跨组 id 必须唯一 */
  byId: ReadonlyMap<string, StateEntry>;
  /** ComputePlan.sources 固定槽位 → 条目 */
  bySlot: ReadonlyMap<number, StateEntry>;
  groups: Record<StateGroup, StateEntry[]>;
}

/** 求解器持有的可变状态；`time` 为下一步起点，`n` 为步序号 */
export interface SolverState {
  continuous: Float64Array;
  discrete: Float64Array;
  zoh: Float64Array;
  time: number;
  n: number;
  /** 各 guard 上一步的 active；缺省表示无 guard（旧路径逐位不变） */
  guardPrevActive?: Record<GuardKey, boolean>;
  /** 上一步离散槽位向量（供 guard 禁用步 hold） */
  guardPrevSlots?: Float64Array;
  /** 各守卫 Outport 的独立输出保持值（与 continuous/discrete/zoh 三组状态分离） */
  guardHold?: Record<GuardKey, number[]>;
}

/**
 * 紧凑化布局：按声明 index 排序（同下标按 id 稳定裁决），再按 span 依次紧凑编号。
 * 声明下标中的空洞被压掉，因此三段数组长度恰等于各条目 size 之和；
 * 同 id 跨组重复视为契约错误。标量布局（所有 size 缺省或 1）与旧版逐位一致。
 */
export function buildStateIndex(layout: StateLayout): StateIndex {
  const byId = new Map<string, StateEntry>();
  const bySlot = new Map<number, StateEntry>();
  const groups: Record<StateGroup, StateEntry[]> = { continuous: [], discrete: [], zoh: [] };
  const seen = new Set<string>();

  for (const group of STATE_GROUPS) {
    const declared = layout[group] ?? [];
    const sorted = [...declared].sort((a, b) => {
      const ai = Number.isInteger(a.index) ? a.index : Number.MAX_SAFE_INTEGER;
      const bi = Number.isInteger(b.index) ? b.index : Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      return a.id.localeCompare(b.id);
    });
    let cursor = 0;
    groups[group] = sorted.map((entry) => {
      if (seen.has(entry.id)) {
        throw new Error(`stateLayout 出现重复状态 id: ${entry.id}`);
      }
      seen.add(entry.id);
      const size = spanSize(entry);
      const compact: StateEntry = {
        ...entry,
        group,
        index: cursor,
        declaredIndex: entry.index,
        size,
        shape: entry.shape ?? (size === 1 ? 'scalar' : `vec[${size}]`),
      };
      cursor += size;
      byId.set(entry.id, compact);
      if (entry.slot !== undefined && !bySlot.has(entry.slot)) bySlot.set(entry.slot, compact);
      return compact;
    });
  }

  return {
    continuous: groups.continuous,
    discrete: groups.discrete,
    zoh: groups.zoh,
    byId,
    bySlot,
    groups,
  };
}

function initialRawOf(
  entry: Pick<StateLayoutEntry, 'id' | 'blockId'>,
  initialValues: InitialValues,
): number | number[] | undefined {
  if (entry.id !== undefined && initialValues[entry.id] !== undefined) return initialValues[entry.id];
  if (entry.blockId !== undefined && initialValues[entry.blockId] !== undefined) {
    return initialValues[entry.blockId];
  }
  return undefined;
}

/** 初值解析：优先按状态 id，其次按 blockId，最后为 0；数组取首元素 */
export function initialValueOf(entry: StateEntry, initialValues: InitialValues): number {
  const raw = initialRawOf(entry, initialValues);
  if (typeof raw === 'number') return raw;
  if (Array.isArray(raw)) return typeof raw[0] === 'number' ? raw[0] : 0;
  return 0;
}

/** 跨度初值：长度 entry.size 的行主序扁平数组（标量 broadcast，数组不足补 0） */
export function initialSpanOf(
  entry: Pick<StateLayoutEntry, 'id' | 'blockId' | 'size' | 'shape'>,
  initialValues: InitialValues,
): number[] {
  const size = spanSize(entry);
  const result = new Array<number>(size).fill(0);
  const raw = initialRawOf(entry, initialValues);
  if (typeof raw === 'number') {
    result.fill(raw);
  } else if (Array.isArray(raw)) {
    const limit = Math.min(size, raw.length);
    for (let i = 0; i < limit; i += 1) {
      const value = raw[i];
      result[i] = typeof value === 'number' ? value : 0;
    }
  }
  return result;
}

/** 由守卫 Outport 配置构造独立的输出保持寄存器初值（默认 initialOutput=0） */
export function initialGuardHoldOf(
  plan: ExecutablePlan,
): Record<GuardKey, number[]> | undefined {
  const guards = (plan as ExecutablePlan & { guards?: readonly GuardDeclLike[] }).guards;
  if (!guards || guards.length === 0) return undefined;
  const bindings = (plan as ExecutablePlan & {
    guardBindings?: ReadonlyArray<{
      guard: GuardKey;
      outportHolds?: ReadonlyArray<{ index: number; name: string; size: number; initialOutput: number }>;
    }>;
  }).guardBindings ?? [];
  const holdsByGuard = new Map(bindings.map((b) => [b.guard, b.outportHolds ?? []]));
  const result: Record<GuardKey, number[]> = {};
  for (const decl of guards) {
    const holds = holdsByGuard.get(decl.guard) ?? [];
    const values: number[] = [];
    decl.outportSources.forEach((out, index) => {
      const match = holds.find((h) => h.index === index) ?? holds[index];
      const size = match?.size ?? 1;
      const initial = match?.initialOutput ?? out.initialOutput ?? 0;
      for (let k = 0; k < size; k += 1) values.push(initial);
    });
    result[decl.guard] = values;
  }
  return result;
}

/** 按布局创建状态；`n` 与 `time` 取自 `tick.n` / `tick.h`，保证重复运行逐位一致 */
export function createSolverState(
  plan: ExecutablePlan,
  index: StateIndex = buildStateIndex(plan.stateLayout),
  initialValues: InitialValues = plan.initialValues,
): SolverState {
  const make = (group: StateGroup): Float64Array => {
    const entries = index.groups[group];
    let total = 0;
    for (const entry of entries) total += entry.size;
    const values = new Float64Array(total);
    for (const entry of entries) {
      const span = initialSpanOf(entry, initialValues);
      for (let k = 0; k < span.length; k += 1) values[entry.index + k] = span[k];
    }
    return values;
  };
  const n = plan.tick?.n ?? plan.tickTable?.n ?? 0;
  const h = plan.tick?.h ?? plan.tickTable?.h ?? plan.solverConfig.h;
  const guards = (plan as ExecutablePlan & { guards?: readonly GuardDeclLike[] }).guards;
  const guardHold = initialGuardHoldOf(plan);
  return {
    continuous: make('continuous'),
    discrete: make('discrete'),
    zoh: make('zoh'),
    time: n * (h ?? 0),
    n,
    ...(guards !== undefined && guards.length > 0
      ? { guardPrevActive: Object.fromEntries(guards.map((g) => [g.guard, false])) }
      : {}),
    ...(guardHold !== undefined ? { guardHold } : {}),
  };
}

/** 防御性快照：注入的 eval 拿到的是副本，无法改写求解器状态 */
export function snapshotOf(state: SolverState, time: number = state.time): GuardedStateSnapshot {
  return {
    continuous: Array.from(state.continuous),
    discrete: Array.from(state.discrete),
    zoh: Array.from(state.zoh),
    time,
    ...(state.guardPrevActive !== undefined
      ? { guardPrevActive: { ...state.guardPrevActive } }
      : {}),
    ...(state.guardPrevSlots !== undefined
      ? { guardPrevSlots: Array.from(state.guardPrevSlots) }
      : {}),
    ...(state.guardHold !== undefined
      ? { guardHold: Object.fromEntries(Object.entries(state.guardHold).map(([g, v]) => [g, [...v]])) }
      : {}),
  };
}

export function cloneSolverState(state: SolverState): SolverState {
  return {
    continuous: new Float64Array(state.continuous),
    discrete: new Float64Array(state.discrete),
    zoh: new Float64Array(state.zoh),
    time: state.time,
    n: state.n,
    ...(state.guardPrevActive !== undefined
      ? { guardPrevActive: { ...state.guardPrevActive } }
      : {}),
    ...(state.guardPrevSlots !== undefined
      ? { guardPrevSlots: new Float64Array(state.guardPrevSlots) }
      : {}),
    ...(state.guardHold !== undefined
      ? { guardHold: Object.fromEntries(Object.entries(state.guardHold).map(([g, v]) => [g, [...v]])) }
      : {}),
  };
}

/** 逐位比对（Object.is 区分 ±0，NaN 视为相同位型） */
export function stateEquals(a: SolverState, b: SolverState): boolean {
  if (a.n !== b.n || !Object.is(a.time, b.time)) return false;
  for (const group of STATE_GROUPS) {
    const x = a[group];
    const y = b[group];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i += 1) if (!Object.is(x[i], y[i])) return false;
  }
  const pa = a.guardPrevActive;
  const pb = b.guardPrevActive;
  if (pa !== undefined || pb !== undefined) {
    if (pa === undefined || pb === undefined) return false;
    const keys = new Set([...Object.keys(pa), ...Object.keys(pb)]);
    for (const key of keys) if (pa[key] !== pb[key]) return false;
  }
  const ha = a.guardHold;
  const hb = b.guardHold;
  if (ha !== undefined || hb !== undefined) {
    if (ha === undefined || hb === undefined) return false;
    const keys = new Set([...Object.keys(ha), ...Object.keys(hb)]);
    for (const key of keys) {
      const va = ha[key] ?? [];
      const vb = hb[key] ?? [];
      if (va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i += 1) if (!Object.is(va[i], vb[i])) return false;
    }
  }
  return true;
}

export interface SerializedState {
  continuous: number[];
  discrete: number[];
  zoh: number[];
  time: number;
  n: number;
  guardPrevActive?: Record<GuardKey, boolean>;
  guardHold?: Record<GuardKey, number[]>;
}

export function serializeState(state: SolverState): SerializedState {
  return {
    continuous: Array.from(state.continuous),
    discrete: Array.from(state.discrete),
    zoh: Array.from(state.zoh),
    time: state.time,
    n: state.n,
    ...(state.guardPrevActive !== undefined
      ? { guardPrevActive: { ...state.guardPrevActive } }
      : {}),
    ...(state.guardHold !== undefined
      ? {
          guardHold: Object.fromEntries(
            Object.entries(state.guardHold).map(([g, v]) => [g, [...v]]),
          ),
        }
      : {}),
  };
}

export function stateValueById(state: SolverState, index: StateIndex, id: string): number | undefined {
  const entry = index.byId.get(id);
  return entry ? state[entry.group][entry.index] : undefined;
}

/** 按跨度读取状态；返回行主序数组，未找到 id 返回 undefined */
export function stateValuesById(state: SolverState, index: StateIndex, id: string): number[] | undefined {
  const entry = index.byId.get(id);
  if (!entry) return undefined;
  const group = state[entry.group];
  const result = new Array<number>(entry.size);
  for (let k = 0; k < entry.size; k += 1) result[k] = group[entry.index + k] ?? 0;
  return result;
}

export function setStateValueById(
  state: SolverState,
  index: StateIndex,
  id: string,
  value: number | readonly number[],
): boolean {
  const entry = index.byId.get(id);
  if (!entry) return false;
  const group = state[entry.group];
  if (typeof value === 'number') {
    if (entry.size === 1) {
      group[entry.index] = value;
    } else {
      for (let k = 0; k < entry.size; k += 1) group[entry.index + k] = value;
    }
  } else {
    for (let k = 0; k < entry.size; k += 1) {
      const item = value[k];
      group[entry.index + k] = typeof item === 'number' ? item : 0;
    }
  }
  return true;
}

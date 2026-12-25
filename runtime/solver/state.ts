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

/* --------------------------- Guard 运行时扩展 --------------------------- */
/* 复用 §3.0 契约类型，仅在 SolverState / StateSnapshot 上附加可选活动位 */

export type { GuardKey } from '@ode/contracts';
export type GuardDeclLike = GuardDecl;

/** 激活重置的目标：状态分组内下标 + 初值 + 对应的固定源槽位（如有） */
export interface GuardStateReset {
  group: StateGroup;
  index: number;
  value: number;
  slot?: number;
}

/** 带 guard 活动位历史的状态快照；`guardPrevActive` 即上一步步末提交的 active */
export interface GuardedStateSnapshot extends StateSnapshot {
  guardPrevActive?: Readonly<Record<GuardKey, boolean>>;
  /** 上一步离散槽位向量；禁用步跳过受控节点时以此实现 v[] 自然 hold */
  guardPrevSlots?: Readonly<number[]>;
}

/** 由纯函数 eval 通过非枚举属性附带在槽位向量上的单步元数据 */
export interface GuardSlotMeta {
  guardActive?: Readonly<Record<GuardKey, boolean>>;
  guardResets?: readonly GuardStateReset[];
  guardDiagnostics?: readonly string[];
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

/** 将激活重置写回求解器状态（不触及 prevActive） */
export function applyGuardResets(state: SolverState, resets: readonly GuardStateReset[]): void {
  for (const reset of resets) {
    const group = state[reset.group];
    if (reset.index >= 0 && reset.index < group.length) group[reset.index] = reset.value;
  }
}

/** 布局条目 + 所属分组；`index` 为紧凑化后的组内下标 */
export interface StateEntry extends StateLayoutEntry {
  group: StateGroup;
  /** 契约中声明的下标（紧凑化前，便于追溯） */
  declaredIndex: number;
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
}

/**
 * 紧凑化布局：按声明 index 排序（同下标按 id 稳定裁决），再重新编号为 0..len-1。
 * 声明下标中的空洞被压掉，因此三段数组长度恰等于条目数；同 id 跨组重复视为契约错误。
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
    groups[group] = sorted.map((entry, index) => {
      if (seen.has(entry.id)) {
        throw new Error(`stateLayout 出现重复状态 id: ${entry.id}`);
      }
      seen.add(entry.id);
      const compact: StateEntry = {
        ...entry,
        group,
        index,
        declaredIndex: entry.index,
      };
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

/** 初值解析：优先按状态 id，其次按 blockId，最后为 0 */
export function initialValueOf(entry: StateEntry, initialValues: InitialValues): number {
  const byId = entry.id !== undefined ? initialValues[entry.id] : undefined;
  if (byId !== undefined) return byId;
  if (entry.blockId !== undefined && initialValues[entry.blockId] !== undefined) {
    return initialValues[entry.blockId];
  }
  return 0;
}

/** 按布局创建状态；`n` 与 `time` 取自 `tick.n` / `tick.h`，保证重复运行逐位一致 */
export function createSolverState(
  plan: ExecutablePlan,
  index: StateIndex = buildStateIndex(plan.stateLayout),
  initialValues: InitialValues = plan.initialValues,
): SolverState {
  const make = (group: StateGroup): Float64Array => {
    const entries = index.groups[group];
    const values = new Float64Array(entries.length);
    for (const entry of entries) values[entry.index] = initialValueOf(entry, initialValues);
    return values;
  };
  const n = plan.tick?.n ?? plan.tickTable?.n ?? 0;
  const h = plan.tick?.h ?? plan.tickTable?.h ?? plan.solverConfig.h;
  const guards = (plan as ExecutablePlan & { guards?: readonly GuardDeclLike[] }).guards;
  return {
    continuous: make('continuous'),
    discrete: make('discrete'),
    zoh: make('zoh'),
    time: n * (h ?? 0),
    n,
    ...(guards !== undefined && guards.length > 0
      ? { guardPrevActive: Object.fromEntries(guards.map((g) => [g.guard, false])) }
      : {}),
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
  return true;
}

export interface SerializedState {
  continuous: number[];
  discrete: number[];
  zoh: number[];
  time: number;
  n: number;
  guardPrevActive?: Record<GuardKey, boolean>;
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
  };
}

export function stateValueById(state: SolverState, index: StateIndex, id: string): number | undefined {
  const entry = index.byId.get(id);
  return entry ? state[entry.group][entry.index] : undefined;
}

export function setStateValueById(
  state: SolverState,
  index: StateIndex,
  id: string,
  value: number,
): boolean {
  const entry = index.byId.get(id);
  if (!entry) return false;
  state[entry.group][entry.index] = value;
  return true;
}

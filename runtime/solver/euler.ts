/**
 * T11：固定步长显式 Euler 单步求解器。
 *
 * 求值器以函数参数注入（冻结 `ComputePlanEval` 签名 `(snapshot, time, inputs) -> slots`），
 * 本卡不实现算子求值、不导入同波次 T10 实现；单测用解析可算的 mock 导数。
 * 真实解释执行器集成在 T24（`attachEval(plan).eval` 可直接喂给 continuousEval / discreteEval）。
 *
 * 03 号文档 2.8 单步顺序（t = n·h）：
 *   1) 求值连续 ComputePlan（当前连续状态与输入），得到 dx 与各 ZOH 输入链采样值
 *   2) 对到期速率组（n mod k_i == 0），按周期从小到大依次执行：
 *      节拍开头锁存 ZOH → nodes 求值 → sinks 写回 → outputs 赋值
 *   3) x_c += h · dx（显式 Euler）
 *   4) 记录探针
 *
 * 多步/隐式求解器所需历史缓冲是本类私有成员，不写入 ComputePlan；
 * `SolverConfig.type` 为后续 RK4 / 变步长预留，本卡只支持 `fixed-step-euler`。
 */
import { isDue } from '@ode/contracts';
import type {
  ComputePlan,
  ComputePlanEval,
  EvalInputs,
  ExecutablePlan,
  ProbeBinding,
  RateGroup,
  SlotVector,
  SolverConfig,
  SolverHistoryBuffer,
  StateSnapshot,
} from '@ode/contracts';
import {
  buildStateIndex,
  cloneSolverState,
  createSolverState,
  snapshotOf,
  type SolverState,
  type StateEntry,
  type StateIndex,
} from './state';

/** 唯一已实现的求解器类型；其余 SolverConfig.type 取值属 Stage 2 扩展 */
export const SUPPORTED_SOLVER_TYPES: readonly string[] = ['fixed-step-euler'];

const EMPTY_SLOTS: readonly number[] = [];

/** 探针所属分区：连续/离散求值槽位是两个独立的 SlotVector，跨区读取会串扰 */
type ProbeDomain = 'continuous' | 'discrete';

/**
 * 编排层（R1）在探针元数据中标出所属分区的可选扩展字段。
 * 冻结 ProbeBinding 不变，这里只做宽松的读取兼容，不写回契约类型。
 */
interface ProbeDomainMeta {
  partition?: string;
  partitionKind?: string;
  domain?: string;
  probePartition?: string;
  group?: string;
  signalPartition?: string;
}

function domainOfText(text: string | undefined): ProbeDomain | undefined {
  if (text === undefined) return undefined;
  if (/discrete|离散/i.test(text)) return 'discrete';
  if (/continuous|连续/i.test(text)) return 'continuous';
  return undefined;
}

/** 显式绑定表按状态 id 优先、blockId 其次 */
function explicitOption(table: Record<string, number>, entry: StateEntry): number | undefined {
  const direct = table[entry.id];
  if (direct !== undefined) return direct;
  return entry.blockId !== undefined ? table[entry.blockId] : undefined;
}

/** 分区内出现过的槽位（sources / nodes.out / outputs / sinks），用于判定槽位归属 */
function declaredSlots(plan: ComputePlan): ReadonlySet<number> {
  const slots = new Set<number>();
  for (const s of plan.sources) slots.add(s.slot);
  for (const n of plan.nodes) slots.add(n.out);
  for (const o of plan.outputs) slots.add(o.slot);
  for (const s of plan.sinks) slots.add(s.slot);
  return slots;
}

/** 通用注入：签名在冻结 ComputePlanEval 基础上带 plan 参数，便于一份求值器服务两分区 */
export type PlanEvaluator = (
  plan: ComputePlan,
  snapshot: StateSnapshot,
  time: number,
  inputs: EvalInputs,
) => SlotVector;

export type StepEventKind =
  | 'continuous-eval'
  | 'zoh-latch'
  | 'group-eval'
  | 'sinks'
  | 'outputs'
  | 'integrate'
  | 'probe';

/** 单步执行轨迹，用于单步顺序 / 速率组次序断言 */
export interface StepEvent {
  kind: StepEventKind;
  n: number;
  time: number;
  k?: number;
  period?: string;
  name?: string;
  value?: number;
}

export interface StepResult {
  /** 本步执行的步序号 */
  n: number;
  /** 本步起点时间 t = n·h */
  time: number;
  /** 连续状态导数，顺序与 stateLayout.continuous 一致 */
  dx: number[];
  /** 本步到期且按周期从小到大排序后的速率组 */
  dueGroups: RateGroup[];
  /** 本步到期速率组的输出赋值（最后一次到期组覆盖同名输出） */
  outputs: Record<string, number>;
  /** 探针 id → 本步记录值（积分之后） */
  probes: Record<string, number>;
  trace: StepEvent[];
  continuousSlots: readonly number[];
  /** 最后一个到期速率组的求值槽位；无到期组时为空 */
  discreteSlots: readonly number[];
}

export interface EulerSolverOptions {
  /** 冻结 `ComputePlanEval` 签名的连续侧求值器（函数参数注入，优先于 eval / plan.eval） */
  continuousEval?: ComputePlanEval;
  /** 冻结 `ComputePlanEval` 签名的离散侧求值器 */
  discreteEval?: ComputePlanEval;
  /** 通用求值器（带 plan 参数），连续/离散分区专用注入缺失时使用 */
  eval?: PlanEvaluator;
  /** 连续状态 id → dx 在连续求值槽位中的下标 */
  derivativeSlots?: Record<string, number>;
  /** ZOH 状态 id → 连续侧 ZOH 输入链采样值的槽位下标 */
  zohSlots?: Record<string, number>;
  /** ZOH 状态 id → 所属速率组 period */
  zohPeriods?: Record<string, string>;
  /** ZOH 输入链采样函数；优先级高于 zohSlots / 输出名推断 */
  zohSampler?: (
    entry: StateEntry,
    slots: SlotVector,
    time: number,
    inputs: EvalInputs,
  ) => number;
  /** 可调输入初值；未给出时取 inputSources 的 defaultValue */
  inputs?: EvalInputs;
  /** 运行时私有历史缓冲容量（不写入 ComputePlan） */
  historyCapacity?: number;
}

/** 周期字符串的等价步数（T_min → k_min，m*T_min → m·k_min） */
export function periodSteps(period: string | undefined, k_min: number): number | undefined {
  if (period === undefined) return undefined;
  const text = period.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const tmin = /^T_min$/i.test(text);
  if (tmin) return k_min;
  const m = /^(\d+)\s*\*\s*T_min$/i.exec(text) ?? /^(\d+)\s*T_min$/i.exec(text);
  if (m) return Number(m[1]) * k_min;
  return undefined;
}

/** 稳定的速率组排序：周期（k = T_i/h）从小到大，同周期按 period 字符串裁决 */
export function sortRateGroups(groups: readonly RateGroup[]): RateGroup[] {
  return [...groups].sort((a, b) => {
    if (a.k !== b.k) return a.k - b.k;
    if (a.period !== b.period) return a.period.localeCompare(b.period);
    return (a.m ?? 1) - (b.m ?? 1);
  });
}

function candidateNames(entry: StateEntry, roles: readonly string[]): string[] {
  const names: string[] = [];
  for (const role of roles) {
    names.push(`${role}.${entry.id}`, `${entry.id}.${role}`, `${role}:${entry.id}`, `${role}_${entry.id}`);
    if (entry.blockId !== undefined) {
      names.push(`${role}.${entry.blockId}`, `${entry.blockId}.${role}`, `${role}:${entry.blockId}`);
    }
    names.push(`${role}[${entry.index}]`, `${role}${entry.index}`);
  }
  names.push(entry.id);
  return names;
}

function outputSlotOf(plan: ComputePlan, names: readonly string[]): number | undefined {
  for (const name of names) {
    const found = plan.outputs.find((o) => o.name === name);
    if (found) return found.slot;
  }
  return undefined;
}

function probeSlotOf(probes: readonly ProbeBinding[], names: readonly string[]): number | undefined {
  for (const name of names) {
    const found = probes.find(
      (p) => p.slot !== undefined && (p.signal === name || p.name === name || p.id === name),
    );
    if (found) return found.slot;
  }
  return undefined;
}

function readSlot(slots: SlotVector, index: number): number {
  const value = slots[index];
  return value === undefined ? 0 : value;
}

/** 与 T10 一致的固定槽位源 → 状态条目映射（同类按 slot 序计数） */
function sourceEntryMap(plan: ComputePlan, index: StateIndex, kind: string): Map<number, StateEntry> {
  const result = new Map<number, StateEntry>();
  const sources = plan.sources.filter((s) => s.kind === kind).sort((a, b) => a.slot - b.slot);
  let ordinal = 0;
  for (const source of sources) {
    const bySlot = index.bySlot.get(source.slot);
    const entry = bySlot ?? index.discrete[ordinal] ?? index.continuous[ordinal];
    if (entry) result.set(source.slot, entry);
    ordinal += 1;
  }
  return result;
}

/** 运行时私有历史缓冲（多步/隐式用），不出现在 ComputePlan 中 */
class HistoryBuffer implements SolverHistoryBuffer {
  readonly capacity: number;
  private readonly buffer: StateSnapshot[] = [];

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.trunc(capacity));
  }

  snapshot(): StateSnapshot {
    return this.buffer.length > 0
      ? this.buffer[this.buffer.length - 1]
      : { continuous: [], discrete: [], zoh: [] };
  }

  push(state: StateSnapshot): void {
    this.buffer.push(state);
    if (this.buffer.length > this.capacity) this.buffer.shift();
  }

  clear(): void {
    this.buffer.length = 0;
  }
}

export class EulerSolver {
  readonly plan: ExecutablePlan;
  readonly index: StateIndex;
  readonly config: SolverConfig;
  readonly h: number;
  /** 按周期从小到大排序、稳定可复现的速率组 */
  readonly rateGroups: RateGroup[];
  /** 求解器私有历史缓冲，绝不写入 ComputePlan */
  readonly history: SolverHistoryBuffer;

  private readonly continuousEval?: ComputePlanEval;
  private readonly discreteEval?: ComputePlanEval;
  private readonly planEval?: PlanEvaluator;
  private readonly derivativeSlots: Record<string, number>;
  private readonly zohSlots: Record<string, number>;
  private readonly zohPeriods: Record<string, string>;
  private readonly zohSampler?: EulerSolverOptions['zohSampler'];
  private readonly zohByGroup: Map<string, StateEntry[]> = new Map();
  private readonly sinkEntryByName: Map<string, StateEntry> = new Map();
  private readonly sinkOrdinalEntries: StateEntry[] = [];
  private readonly sinkSourceMap: Map<number, StateEntry> = new Map();
  private readonly derivativeSlotCache: Map<string, number> = new Map();
  private readonly zohSlotCache: Map<string, number | undefined> = new Map();
  private readonly continuousSlotDecls: ReadonlySet<number>;
  private readonly discreteSlotDecls: ReadonlySet<number>;
  /** 空离散分区无需注入求值器（纯连续 ODE 场景） */
  private readonly discreteHasWork: boolean;
  private readonly inputs: Record<string, number>;
  private readonly probeLog: Map<string, number[]> = new Map();
  private stateValue: SolverState;
  private outputsValue: Record<string, number> = {};
  private lastContinuousSlots: readonly number[] = [];
  private lastDiscreteSlots: readonly number[] = [];

  constructor(plan: ExecutablePlan, options: EulerSolverOptions = {}) {
    if (!SUPPORTED_SOLVER_TYPES.includes(plan.solverConfig.type)) {
      throw new Error(
        `不支持的 SolverConfig.type: ${plan.solverConfig.type}；Stage 1 仅实现 fixed-step-euler（其余取值为 Stage 2 预留）`,
      );
    }
    const tick = plan.tick ?? plan.tickTable;
    this.plan = plan;
    this.config = plan.solverConfig;
    this.h = tick?.h ?? plan.solverConfig.h;
    if (!(this.h > 0)) throw new Error('tick.h 必须为正数');
    this.index = buildStateIndex(plan.stateLayout);
    const rawGroups = tick?.rateGroups ?? plan.discretePlan.rateGroups ?? plan.continuousPlan.rateGroups ?? [];
    this.rateGroups = sortRateGroups(rawGroups.length > 0 ? rawGroups : [{ period: 'T_min', k: 1, m: 1 }]);
    this.continuousEval = options.continuousEval;
    this.discreteEval = options.discreteEval;
    this.planEval = options.eval;
    this.derivativeSlots = { ...(options.derivativeSlots ?? {}) };
    this.zohSlots = { ...(options.zohSlots ?? {}) };
    this.zohPeriods = { ...(options.zohPeriods ?? {}) };
    this.zohSampler = options.zohSampler;
    this.continuousSlotDecls = declaredSlots(plan.continuousPlan);
    this.discreteSlotDecls = declaredSlots(plan.discretePlan);
    this.history = new HistoryBuffer(options.historyCapacity ?? 8);
    this.stateValue = createSolverState(plan, this.index);
    const dp = plan.discretePlan;
    this.discreteHasWork = dp.nodes.length + dp.sinks.length + dp.outputs.length > 0;

    this.inputs = {};
    for (const [name, def] of Object.entries(plan.inputSources ?? {})) {
      if (def.defaultValue !== undefined) this.inputs[name] = def.defaultValue;
    }
    for (const [name, value] of Object.entries(options.inputs ?? {})) this.inputs[name] = value;

    this.prepareBindings();
  }

  get state(): SolverState {
    return this.stateValue;
  }

  get snapshot(): StateSnapshot {
    return snapshotOf(this.stateValue, this.stateValue.time);
  }

  get outputs(): Record<string, number> {
    return { ...this.outputsValue };
  }

  get inputsValue(): EvalInputs {
    return { ...this.inputs };
  }

  /** 对应 SolverRuntime.set_param：只接受 inputSources 中登记的可调量 */
  setInput(name: string, value: number): void {
    if (this.plan.inputSources[name] === undefined) {
      throw new Error(`未知可调输入源: ${name}`);
    }
    this.inputs[name] = value;
  }

  reset(): void {
    this.stateValue = createSolverState(this.plan, this.index);
    this.outputsValue = {};
    this.lastContinuousSlots = [];
    this.lastDiscreteSlots = [];
    this.probeLog.clear();
    this.history.clear();
  }

  /** 对应 SolverRuntime.read_probe 的 values 列 */
  readProbe(id: string): number[] {
    return [...(this.probeLog.get(id) ?? [])];
  }

  /** 单步：03 号文档 2.8 的固定顺序 */
  step(): StepResult {
    const n = this.stateValue.n;
    const time = n * this.h;
    this.stateValue.time = time;
    const trace: StepEvent[] = [];
    const inputs: EvalInputs = { ...this.inputs };
    const event = (
      kind: StepEventKind,
      extra: Partial<StepEvent> = {},
    ): StepEvent => ({ kind, n, time, ...extra });

    // 1) 连续 ComputePlan 求值：使用当前连续状态（ZOH 尚未锁存）
    trace.push(event('continuous-eval'));
    const continuousSlots = this.evaluate(this.plan.continuousPlan, snapshotOf(this.stateValue, time), time, inputs);
    this.lastContinuousSlots = Array.from(continuousSlots);
    const dx = this.index.continuous.map((entry) => readSlot(continuousSlots, this.derivativeSlot(entry)));

    // 2) 到期速率组按周期从小到大执行
    const dueGroups = this.rateGroups.filter((group) => isDue(n, group.k));
    let discreteSlots: readonly number[] = [];
    const outputs: Record<string, number> = {};
    for (const group of dueGroups) {
      const extra = { k: group.k, period: group.period };

      // 2a) ZOH 节拍开头锁存 u(kT_i) 为 z[k]：当拍可见、区间内恒定
      for (const entry of this.zohByGroup.get(this.groupKey(group)) ?? []) {
        const value = this.sampleZoh(entry, continuousSlots, time, inputs);
        if (value === undefined) continue;
        this.stateValue.zoh[entry.index] = value;
        trace.push(event('zoh-latch', { ...extra, name: entry.id, value }));
      }

      // 2b) nodes 求值（求值器内部按拓扑序；固定顺序由 T10 解释执行器保证）
      trace.push(event('group-eval', extra));
      const slots: SlotVector = this.discreteHasWork
        ? this.evaluate(this.plan.discretePlan, snapshotOf(this.stateValue, time), time, inputs)
        : EMPTY_SLOTS;
      discreteSlots = Array.from(slots);
      this.lastDiscreteSlots = discreteSlots;

      // 2c) sinks 写回：整张 DAG 求值之后统一写回 x_d[k+1]
      for (const sink of this.sinksOf(group)) {
        const entry = this.resolveSinkEntry(sink.name, sink.blockId, sink.slot);
        if (entry) this.stateValue.discrete[entry.index] = readSlot(slots, sink.slot);
        trace.push(event('sinks', { ...extra, name: sink.name, value: readSlot(slots, sink.slot) }));
      }

      // 2d) outputs 赋值
      for (const output of this.plan.discretePlan.outputs) {
        const value = readSlot(slots, output.slot);
        outputs[output.name] = value;
        this.outputsValue[output.name] = value;
        trace.push(event('outputs', { ...extra, name: output.name, value }));
      }
    }

    // 3) 显式 Euler 推进连续状态
    for (let i = 0; i < dx.length; i += 1) {
      this.stateValue.continuous[i] = this.stateValue.continuous[i] + this.h * dx[i];
    }
    trace.push(event('integrate'));

    // 4) 记录探针（积分之后）
    const probes = this.recordProbes(continuousSlots, discreteSlots);
    trace.push(event('probe'));

    this.history.push(snapshotOf(this.stateValue, time));
    this.stateValue.n = n + 1;
    this.stateValue.time = (n + 1) * this.h;

    return {
      n,
      time,
      dx,
      dueGroups: dueGroups.map((g) => ({ ...g })),
      outputs,
      probes,
      trace,
      continuousSlots: this.lastContinuousSlots,
      discreteSlots,
    };
  }

  /** 批量推进；不做每步一次外部调用 */
  run(steps: number): StepResult[] {
    if (!Number.isInteger(steps) || steps < 0) throw new Error('steps 必须为非负整数');
    const results: StepResult[] = [];
    for (let i = 0; i < steps; i += 1) results.push(this.step());
    return results;
  }

  /** 供 T14 / T24 读取的只读状态副本 */
  getStateCopy(): SolverState {
    return cloneSolverState(this.stateValue);
  }

  private groupKey(group: RateGroup): string {
    return `${group.k}:${group.period}`;
  }

  private prepareBindings(): void {
    const k_min = (this.plan.tick ?? this.plan.tickTable)?.k_min ?? 1;
    const latchSources = [
      ...this.plan.discretePlan.sources,
      ...this.plan.continuousPlan.sources,
    ].filter((s) => s.kind === 'zoh-latch');

    for (const entry of this.index.zoh) {
      const source = latchSources.find((s) => s.id === entry.id || (entry.slot !== undefined && s.slot === entry.slot));
      const period = this.zohPeriods[entry.id] ?? source?.period;
      let group = this.rateGroups.find((g) => g.period === period);
      if (!group) {
        const steps = periodSteps(period, k_min);
        group = this.rateGroups.find((g) => g.k === steps);
      }
      // 未标注周期的 ZOH 归属最快节拍（最小 k），保持确定性
      const target = group ?? this.rateGroups[0];
      const key = this.groupKey(target);
      const list = this.zohByGroup.get(key) ?? [];
      list.push(entry);
      this.zohByGroup.set(key, list);
    }
    for (const list of this.zohByGroup.values()) list.sort((a, b) => a.index - b.index);

    // sink → 离散状态条目：优先 id/blockId，其次 T10 的"同类按 slot 序计数"约定
    const byId = this.index.byId;
    const unitdelaySources = this.plan.discretePlan.sources
      .filter((s) => s.kind === 'unitdelay-state')
      .sort((a, b) => a.slot - b.slot);
    const ordinalEntries = unitdelaySources.map((s) => this.index.bySlot.get(s.slot));
    for (const sink of this.plan.discretePlan.sinks) {
      const name = sink.name.replace(/\.next$/, '');
      const entry = byId.get(sink.name) ?? byId.get(name)
        ?? (sink.blockId !== undefined ? byId.get(sink.blockId) : undefined)
        ?? [...byId.values()].find((e) => e.group === 'discrete' && e.blockId === name);
      if (entry) this.sinkEntryByName.set(sink.name, entry);
    }
    this.sinkOrdinalEntries.push(
      ...ordinalEntries.filter((e): e is StateEntry => e !== undefined),
    );
    this.sinkOrdinalEntries.push(...this.index.discrete);
    for (const [slot, entry] of sourceEntryMap(this.plan.discretePlan, this.index, 'unitdelay-state')) {
      this.sinkSourceMap.set(slot, entry);
    }
  }

  private evaluate(plan: ComputePlan, snapshot: StateSnapshot, time: number, inputs: EvalInputs): SlotVector {
    const specific = plan.partition === 'continuous' ? this.continuousEval : this.discreteEval;
    if (specific) return specific(snapshot, time, inputs);
    if (this.planEval) return this.planEval(plan, snapshot, time, inputs);
    if (plan.eval) return plan.eval(snapshot, time, inputs);
    throw new Error(`未注入 ${plan.partition} 分区求值器（continuousEval / discreteEval / eval / plan.eval）`);
  }

  /**
   * 连续域 sources 中以 period='continuous' 登记的导数链槽位（已有口径）。
   * 只认带导数角色名（dx/deriv/dot）的源，避免把 integrator-state 的状态槽误当导数。
   */
  private derivativeSourceSlot(names: readonly string[]): number | undefined {
    const derivativeNames = names.filter((name) => /^(dx|deriv|derivative|dot)[.:_]?/i.test(name));
    const source = this.plan.continuousPlan.sources.find(
      (s) => s.period === 'continuous' && derivativeNames.includes(s.id),
    );
    return source?.slot;
  }

  /**
   * 连续分区中读取 integrator-state 槽位的求值节点即 1/s 的 dx 输入链；
   * 其 out 槽位由 ComputePlan.nodes 显式登记，属于本分区的解析绑定。
   */
  private derivativeNodeSlot(entry: StateEntry): number | undefined {
    const cp = this.plan.continuousPlan;
    const stateSlots = cp.sources
      .filter((s) => s.kind === 'integrator-state' && (s.id === entry.id || s.id === entry.blockId))
      .map((s) => s.slot);
    const computes = cp.nodes.filter((n) => !/^literal$/i.test(n.op));
    if (computes.length === 0) return undefined;
    const fed = computes.filter(
      (n) => n.in.some((v) => typeof v === 'number' && stateSlots.includes(v)),
    );
    if (fed.length === 1) return fed[0].out;
    return computes.length === 1 ? computes[0].out : undefined;
  }

  /**
   * 单输出槽位只有在「本分区内确有求值节点把结果写到该槽」时才算显式绑定。
   * 单纯取 outputs[0].slot 会串读到离散状态槽（T26 实测 dx=-0.5 被读成 3），故拒绝。
   */
  private computedOutputSlot(plan: ComputePlan): number | undefined {
    if (plan.outputs.length !== 1) return undefined;
    const slot = plan.outputs[0].slot;
    const state = this.index.bySlot.get(slot);
    if (state && state.group !== plan.partition) return undefined;
    return plan.nodes.some((node) => node.out === slot) ? slot : undefined;
  }

  private derivativeSlot(entry: StateEntry): number {
    const cached = this.derivativeSlotCache.get(entry.id);
    if (cached !== undefined) return cached;
    const cp = this.plan.continuousPlan;
    const names = candidateNames(entry, ['dx', 'deriv', 'derivative', 'dot']);
    const slot = explicitOption(this.derivativeSlots, entry)
      ?? outputSlotOf(cp, names)
      ?? probeSlotOf(this.plan.probes, names)
      ?? this.derivativeSourceSlot(names)
      ?? this.derivativeNodeSlot(entry)
      ?? this.computedOutputSlot(cp)
      // 完全没有 outputs / nodes 的纯 mock 导数求值器：槽位与状态序号对齐，仍在同一分区
      ?? (cp.outputs.length === 0 && cp.nodes.length === 0 ? entry.index : undefined);
    if (slot === undefined) {
      throw new Error(
        `连续状态 ${entry.id} 缺少导数槽位显式绑定（derivativeSlots / dx.<id> 输出 / ` +
        '连续域 sources / 探针登记 / 单输出求值节点）；拒绝回退到 continuousPlan.outputs[0].slot 以免串读离散分区',
      );
    }
    this.derivativeSlotCache.set(entry.id, slot);
    return slot;
  }

  private sampleZoh(
    entry: StateEntry,
    slots: SlotVector,
    time: number,
    inputs: EvalInputs,
  ): number | undefined {
    if (this.zohSampler) return this.zohSampler(entry, slots, time, inputs);
    const slot = this.zohSlot(entry);
    return slot === undefined ? undefined : readSlot(slots, slot);
  }

  private zohSlot(entry: StateEntry): number | undefined {
    if (this.zohSlotCache.has(entry.id)) return this.zohSlotCache.get(entry.id);
    const cp = this.plan.continuousPlan;
    const names = candidateNames(entry, ['zoh', 'u', 'in', 'sample']);
    const slot = explicitOption(this.zohSlots, entry)
      ?? outputSlotOf(cp, names)
      ?? probeSlotOf(this.plan.probes, names)
      ?? this.zohSourceSlot(entry, names)
      ?? this.zohIntegratorSourceSlot()
      ?? this.computedOutputSlot(cp);
    if (slot === undefined) {
      throw new Error(
        `ZOH 状态 ${entry.id} 缺少输入链采样槽位显式绑定（zohSlots / zohSampler / u.<id> 输出 / ` +
        '连续域 sources / 探针登记）；拒绝回退到 continuousPlan.outputs[0].slot 以免串读离散分区',
      );
    }
    this.zohSlotCache.set(entry.id, slot);
    return slot;
  }

  /** continuousPlan.sources 中以 zoh-latch / 输入链名义登记的槽位（period 用于归属组） */
  private zohSourceSlot(entry: StateEntry, names: readonly string[]): number | undefined {
    const source = this.plan.continuousPlan.sources.find(
      (s) => names.includes(s.id) && s.kind !== 'zoh-latch' && s.period !== undefined,
    );
    if (source) return source.slot;
    // u.<id> 形态的 source.id（如 u.z1:y）
    const chained = this.plan.continuousPlan.sources.find(
      (s) => s.kind === 'integrator-state' && (s.id === entry.id || s.name === entry.id),
    );
    return chained?.slot;
  }

  /**
   * ZOH 输入链来自连续域 Integrator 输出时，sources 的 period='continuous' 即为显式口径；
   * 该槽位在连续求值槽位向量中保存的是积分前的连续状态，正是 u(kT_i)。
   */
  private zohIntegratorSourceSlot(): number | undefined {
    if (this.index.zoh.length === 0) return undefined;
    const sources = this.plan.continuousPlan.sources.filter(
      (s) => s.kind === 'integrator-state' && s.period === 'continuous',
    );
    return sources.length === 1 ? sources[0].slot : undefined;
  }

  private sinksOf(group: RateGroup): ComputePlan['sinks'] {
    const steps = periodSteps(group.period, (this.plan.tick ?? this.plan.tickTable)?.k_min ?? 1) ?? group.k;
    return this.plan.discretePlan.sinks.filter((sink) => {
      if (sink.period === undefined || sink.period === group.period) return true;
      const own = periodSteps(sink.period, (this.plan.tick ?? this.plan.tickTable)?.k_min ?? 1);
      return own !== undefined && own === steps;
    });
  }

  private resolveSinkEntry(name: string, blockId: string | undefined, slot: number): StateEntry | undefined {
    const named = this.sinkEntryByName.get(name);
    if (named) return named;
    if (blockId !== undefined && this.index.byId.has(blockId)) return this.index.byId.get(blockId);
    const fromSource = this.sinkSourceMap.get(slot);
    if (fromSource) return fromSource;
    const ordinal = this.plan.discretePlan.sinks.findIndex((s) => s.name === name);
    return ordinal >= 0 ? this.sinkOrdinalEntries[ordinal] : undefined;
  }

  private recordProbes(continuousSlots: SlotVector, discreteSlots: readonly number[]): Record<string, number> {
    const values: Record<string, number> = {};
    for (const probe of this.plan.probes) {
      const value = this.probeValue(probe, continuousSlots, discreteSlots);
      values[probe.id] = value;
      const log = this.probeLog.get(probe.id) ?? [];
      log.push(value);
      this.probeLog.set(probe.id, log);
    }
    return values;
  }

  /**
   * 探针所属分区：优先探针元数据（R1 登记），其次输出名 / 状态槽位 / 分区 sources 的正向证据。
   * 证据不足时返回 undefined，由 probeValue 走确定性回退，绝不无条件偏向 continuousSlots。
   */
  private probeDomain(probe: ProbeBinding, tokens: readonly string[]): ProbeDomain | undefined {
    const meta = probe as ProbeBinding & ProbeDomainMeta;
    const declared = [
      meta.partition, meta.partitionKind, meta.domain, meta.probePartition,
      meta.group, meta.signalPartition, probe.kind, probe.source,
    ];
    for (const text of declared) {
      const domain = domainOfText(text);
      if (domain) return domain;
    }

    const outputDomain = (plan: ComputePlan): ProbeDomain | undefined => {
      const found = plan.outputs.find(
        (o) => tokens.includes(o.name) && (probe.slot === undefined || o.slot === probe.slot),
      );
      return found ? (plan.partition === 'discrete' ? 'discrete' : 'continuous') : undefined;
    };
    const byName = outputDomain(this.plan.discretePlan) ?? outputDomain(this.plan.continuousPlan);
    if (byName) return byName;

    if (probe.slot === undefined) {
      for (const token of tokens) {
        const entry = this.index.byId.get(token);
        if (entry && entry.group !== 'zoh') return entry.group;
      }
      return undefined;
    }

    const state = this.index.bySlot.get(probe.slot);
    if (state && state.group !== 'zoh') return state.group;
    const discreteSource = this.plan.discretePlan.sources.find((s) => s.slot === probe.slot);
    const continuousSource = this.plan.continuousPlan.sources.find((s) => s.slot === probe.slot);
    if (discreteSource && !continuousSource) return 'discrete';
    if (continuousSource && !discreteSource) return 'continuous';
    const inDiscrete = this.discreteSlotDecls.has(probe.slot);
    const inContinuous = this.continuousSlotDecls.has(probe.slot);
    if (inDiscrete && !inContinuous) return 'discrete';
    if (inContinuous && !inDiscrete) return 'continuous';
    return undefined;
  }

  private probeValue(
    probe: ProbeBinding,
    continuousSlots: SlotVector,
    discreteSlots: readonly number[],
  ): number {
    if (probe.source?.startsWith('const.')) {
      const name = probe.source.slice('const.'.length);
      return this.plan.continuousPlan.constants[name] ?? this.plan.discretePlan.constants[name] ?? 0;
    }
    const tokens = [probe.signal, probe.name, probe.id].filter((x): x is string => x !== undefined);
    for (const token of tokens) {
      const entry = this.index.byId.get(token);
      if (entry && probe.slot === undefined) return this.stateValue[entry.group][entry.index];
    }
    if (probe.slot !== undefined) {
      const domain = this.probeDomain(probe, tokens);
      if (domain === 'discrete') {
        // 离散域探针只读离散槽；无到期组时退到本分区状态值，不跨到 continuousSlots
        if (discreteSlots.length > 0) return readSlot(discreteSlots, probe.slot);
        const state = this.index.bySlot.get(probe.slot);
        return state ? this.stateValue[state.group][state.index] : 0;
      }
      if (domain === 'continuous') return readSlot(continuousSlots, probe.slot);
      // 元数据缺失且两分区都声明了该槽位：明确报错，杜绝静默读错分区
      if (this.continuousSlotDecls.has(probe.slot) && this.discreteSlotDecls.has(probe.slot)) {
        throw new Error(
          `探针 ${probe.id} 的槽位 ${probe.slot} 缺少分区元数据，且连续/离散两分区均声明该槽位；` +
          '拒绝静默跨分区读取（请由编排层登记 partition / kind，或用 u.<id> 等输出名绑定）',
        );
      }
      // 元数据缺失但归属唯一：确定性回退到本槽位对应的状态值，不猜测分区、不串读
      const state = this.index.bySlot.get(probe.slot);
      return state ? this.stateValue[state.group][state.index] : 0;
    }
    for (const token of tokens) {
      const out = this.plan.discretePlan.outputs.find((o) => o.name === token);
      if (out && discreteSlots.length > 0) return readSlot(discreteSlots, out.slot);
      const cout = this.plan.continuousPlan.outputs.find((o) => o.name === token);
      if (cout) return readSlot(continuousSlots, cout.slot);
    }
    // 未绑定槽位但登记了状态信号时取状态值
    for (const token of tokens) {
      const entry = this.index.byId.get(token);
      if (entry) return this.stateValue[entry.group][entry.index];
    }
    return 0;
  }
}

export function createEulerSolver(plan: ExecutablePlan, options: EulerSolverOptions = {}): EulerSolver {
  return new EulerSolver(plan, options);
}

/** 纯函数式单步：构造独立求解器并推进一步，便于与解析解对照 */
export function eulerStep(plan: ExecutablePlan, options: EulerSolverOptions = {}): StepResult {
  return new EulerSolver(plan, options).step();
}

export default EulerSolver;

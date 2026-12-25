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
  applyGuardResets,
  buildStateIndex,
  cloneSolverState,
  createSolverState,
  guardMetaOf,
  guardOfBlockId,
  snapshotOf,
  spanSize,
  type GuardDeclLike,
  type GuardKey,
  type SolverState,
  type StateEntry,
  type StateIndex,
} from './state';

/** 支持的求解器类型（fixed-step-euler 为历史默认） */
export const SUPPORTED_SOLVER_TYPES: readonly string[] = [
  'fixed-step-euler',
  'odeN',
  'ode45',
  'ode23',
  'ode113',
  'ode15s',
  'ode23s',
  'ode23t',
  'ode23tb',
];

export type SolverMethod = 'euler' | 'odeN' | 'ode45' | 'ode23' | 'ode113' | 'ode15s' | 'ode23s' | 'ode23t' | 'ode23tb';

/** 求解器统计（自适应接受/拒绝步数、步内子步数），供测试与诊断 */
export interface SolverStats {
  acceptedSteps: number;
  rejectedSteps: number;
  substeps: number;
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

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
  /** 探针 id → 本步记录值（积分之后；向量探针取首元素，完整分量见 probeSpans） */
  probes: Record<string, number>;
  /** 向量探针按行主序展平的 name[0]…name[N-1] 值；仅存在跨度探针时附带 */
  probeSpans?: Record<string, number[]>;
  trace: StepEvent[];
  continuousSlots: readonly number[];
  /** 最后一个到期速率组的求值槽位；无到期组时为空 */
  discreteSlots: readonly number[];
  /** 仅在存在 guard 且使能依赖有误时附带 */
  guardDiagnostics?: readonly string[];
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
  /** ZOH 输入链采样函数；优先级高于 zohSlots / 输出名推断；向量可返回行主序数组 */
  zohSampler?: (
    entry: StateEntry,
    slots: SlotVector,
    time: number,
    inputs: EvalInputs,
  ) => number | readonly number[];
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

/** Sink 的整段写回长度：size 优先，其次 shape / slotShapes */
function sinkSpanSize(sink: ComputePlan['sinks'][number], plan: ComputePlan): number {
  const typed = sink as ComputePlan['sinks'][number] & { size?: number; shape?: string };
  return spanSize({ size: typed.size, shape: typed.shape ?? plan.slotShapes?.[sink.slot] });
}

/** 探针跨度长度：显式 size/shape 优先，其次 slotShapes，最后按状态条目 size */
function probeSpanOf(
  probe: ProbeBinding,
  plan: ExecutablePlan,
  index: StateIndex,
): { size: number; entry?: StateEntry } {
  const typed = probe as ProbeBinding & { size?: number; shape?: string; partition?: string };
  const entry = [probe.signal, probe.name, probe.id]
    .filter((x): x is string => x !== undefined)
    .map((token) => index.byId.get(token))
    .find((e) => e !== undefined);
  if (typeof typed.size === 'number' && Number.isInteger(typed.size) && typed.size >= 1) {
    return { size: typed.size, entry };
  }
  const partitionShape = probe.slot !== undefined
    ? (typed.partition === 'discrete' ? plan.discretePlan.slotShapes?.[probe.slot]
      : typed.partition === 'continuous' ? plan.continuousPlan.slotShapes?.[probe.slot]
        : undefined)
    : undefined;
  const shape = typed.shape ?? partitionShape
    ?? (probe.slot !== undefined
      ? plan.continuousPlan.slotShapes?.[probe.slot] ?? plan.discretePlan.slotShapes?.[probe.slot]
      : undefined);
  if (shape !== undefined) return { size: spanSize({ shape }), entry };
  return { size: entry ? spanSize(entry) : 1, entry };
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
  /** 离散步长；纯连续自适应求解时不存在（0 表示无离散节拍） */
  readonly h: number;
  /** 是否存在离散节拍（False 时自适应求解器直接按容差推进时间） */
  readonly hasMacroStep: boolean;
  /** 按周期从小到大排序、稳定可复现的速率组 */
  readonly rateGroups: RateGroup[];
  /** 求解器私有历史缓冲，绝不写入 ComputePlan */
  readonly history: SolverHistoryBuffer;
  /** 当前求解方法（由 SolverConfig.type + order 决定） */
  readonly method: SolverMethod;
  readonly absTol: number;
  readonly relTol: number;
  readonly minStep: number;
  readonly maxStep: number;
  readonly order: number;
  /** 自适应求解器是否允许试探步拒绝/回退；关闭后按 maxStep 定步长推进 */
  readonly adaptiveRollback: boolean;
  readonly solverStats: SolverStats = { acceptedSteps: 0, rejectedSteps: 0, substeps: 0 };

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
  private stepHint: number;
  private stateValue: SolverState;
  private outputsValue: Record<string, number> = {};
  private lastContinuousSlots: readonly number[] = [];
  private lastDiscreteSlots: readonly number[] = [];
  private readonly guards: readonly GuardDeclLike[];
  private readonly nodeGuardByBlock: Map<string, GuardKey> = new Map();
  private pendingGuardActive?: Record<GuardKey, boolean>;
  private pendingGuardSlots?: Float64Array;
  private guardDiagnosticsValue: string[] = [];

  constructor(plan: ExecutablePlan, options: EulerSolverOptions = {}) {
    if (!SUPPORTED_SOLVER_TYPES.includes(plan.solverConfig.type)) {
      throw new Error(
        `不支持的 SolverConfig.type: ${plan.solverConfig.type}；支持: ${SUPPORTED_SOLVER_TYPES.join(', ')}`,
      );
    }
    const tick = plan.tick ?? plan.tickTable;
    this.plan = plan;
    this.config = plan.solverConfig;
    const cfg = plan.solverConfig;
    const tickH = tick?.h ?? plan.solverConfig.h;
    this.method = cfg.type === 'fixed-step-euler' ? 'euler' : (cfg.type as SolverMethod);
    this.order = clampNumber(Math.trunc(typeof cfg.order === 'number' && Number.isFinite(cfg.order) ? cfg.order : 4), 1, 4);
    this.adaptiveRollback = cfg.adaptiveRollback !== false;
    this.absTol = positiveOr(cfg.absTol, positiveOr(cfg.tolerance, 1e-6));
    this.relTol = positiveOr(cfg.relTol, 1e-3);
    const adaptive = this.method !== 'euler' && !(this.method === 'odeN');
    if (tickH !== undefined && tickH > 0) {
      this.h = tickH;
      this.hasMacroStep = true;
      const rawMin = positiveOr(cfg.minStep, Math.max(1e-12, this.h * 1e-6));
      const rawMax = positiveOr(cfg.maxStep, this.h);
      this.maxStep = rawMax;
      this.minStep = Math.min(rawMin, this.h);
    } else if (adaptive) {
      // 纯连续自适应求解：没有离散节拍/离散步长，求解器自行按容差选步长
      this.h = 0;
      this.hasMacroStep = false;
      this.minStep = positiveOr(cfg.minStep, 1e-9);
      this.maxStep = Math.max(this.minStep, positiveOr(cfg.maxStep, 0.1));
    } else {
      // 纯连续固定步长求解（Euler/odeN）：需要基础积分步长，以 maxStep 或内部 0.01 工作，不写入模型配置
      this.h = positiveOr(cfg.maxStep, 0.01);
      this.hasMacroStep = true;
      this.minStep = positiveOr(cfg.minStep, Math.max(1e-12, this.h * 1e-6));
      this.maxStep = this.h;
    }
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
    this.stepHint = this.hasMacroStep ? Math.min(this.h, this.maxStep) : Math.min(0.01, this.maxStep);
    this.stateValue = createSolverState(plan, this.index);
    const dp = plan.discretePlan;
    this.discreteHasWork = dp.nodes.length + dp.sinks.length + dp.outputs.length > 0;

    this.inputs = {};
    for (const [name, def] of Object.entries(plan.inputSources ?? {})) {
      if (def.defaultValue !== undefined) this.inputs[name] = def.defaultValue;
    }
    for (const [name, value] of Object.entries(options.inputs ?? {})) this.inputs[name] = value;

    this.guards = (plan as ExecutablePlan & { guards?: readonly GuardDeclLike[] }).guards ?? [];
    for (const node of [...plan.discretePlan.nodes, ...plan.continuousPlan.nodes]) {
      const guard = (node as { guard?: GuardKey }).guard;
      if (!guard) continue;
      if (node.blockId !== undefined) this.nodeGuardByBlock.set(node.blockId, guard);
      this.nodeGuardByBlock.set(node.id, guard);
    }
    this.prepareBindings();
  }

  /** 步内 guard 诊断（E_ENABLE_DEPENDENCY）；无 guard 时恒为空 */
  get guardDiagnostics(): readonly string[] {
    return this.guardDiagnosticsValue;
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
    this.stepHint = this.hasMacroStep ? Math.min(this.h, this.maxStep) : Math.min(0.01, this.maxStep);
    this.solverStats.acceptedSteps = 0;
    this.solverStats.rejectedSteps = 0;
    this.solverStats.substeps = 0;
    this.pendingGuardActive = undefined;
    this.pendingGuardSlots = undefined;
    this.guardDiagnosticsValue = [];
  }

  /** 对应 SolverRuntime.read_probe 的 values 列 */
  readProbe(id: string): number[] {
    return [...(this.probeLog.get(id) ?? [])];
  }

  /** 向量探针的展平分量日志：readProbe('p[0]')、readProbe('p[1]')... */
  readProbeSpan(id: string): number[] {
    const direct = this.probeLog.get(id);
    if (direct !== undefined) return [...direct];
    const probe = this.plan.probes.find((p) => p.id === id);
    if (!probe) return [];
    const { size } = probeSpanOf(probe, this.plan, this.index);
    const result: number[] = [];
    for (let k = 0; k < size; k += 1) {
      const series = this.probeLog.get(`${id}[${k}]`) ?? [];
      for (let i = 0; i < series.length; i += 1) result[i] = series[i];
    }
    return result;
  }

  /** 按状态条目跨度展开导数槽位，保证 dx.length === continuous.length */
  private derivativesOf(slots: SlotVector): number[] {
    const dx: number[] = [];
    for (const entry of this.index.continuous) {
      const base = this.derivativeSlot(entry);
      const span = spanSize(entry);
      for (let k = 0; k < span; k += 1) dx.push(readSlot(slots, base + k));
    }
    return dx;
  }

  /** 单步：按 SolverConfig.type 与是否存在离散节拍分派积分器 */
  step(): StepResult {
    if (!this.hasMacroStep) return this.stepContinuousAdaptive();
    if (this.method === 'euler' || (this.method === 'odeN' && this.order === 1)) {
      return this.stepEuler();
    }
    return this.stepAdvanced();
  }

  /** 纯连续自适应单步：直接按 absTol/relTol 推进一个自适应时间步（不依赖 h） */
  private stepContinuousAdaptive(): StepResult {
    const n = this.stateValue.n;
    const time = this.stateValue.time;
    const trace: StepEvent[] = [];
    const inputs: EvalInputs = { ...this.inputs };
    const event = (kind: StepEventKind, extra: Partial<StepEvent> = {}): StepEvent =>
      ({ kind, n, time, ...extra });

    trace.push(event('continuous-eval'));
    const startSlots = this.evaluate(
      this.plan.continuousPlan,
      snapshotOf(this.stateValue, time),
      time,
      inputs,
    );
    const dx = this.derivativesOf(startSlots);

    let y = Array.from(this.stateValue.continuous);
    let accepted = 0;
    let order = 2;
    const stop = this.config.stop;
    const remainingStop = stop !== undefined ? stop - time : undefined;
    let dt = clampNumber(this.stepHint, this.minStep, this.maxStep);
    if (!this.adaptiveRollback) dt = this.maxStep;
    if (remainingStop !== undefined && remainingStop > 0) dt = Math.min(dt, remainingStop);
    if (remainingStop !== undefined && remainingStop <= 0) dt = 0;
    if (dt > 0) {
      if (!this.adaptiveRollback) {
        // 关闭自适应回退：不拒绝试探步，按 maxStep 定步长推进
        const trial = this.trialStep(y, time, dt, inputs);
        y = trial.y;
        order = trial.order;
        accepted = dt;
        this.stepHint = this.maxStep;
      } else {
        for (let guard = 0; guard < 200000; guard += 1) {
          const trial = this.trialStep(y, time, dt, inputs);
          const landsOnStop = remainingStop !== undefined && dt >= remainingStop - 1e-12 * Math.max(1, time);
          if (trial.errNorm <= 1 || dt <= this.minStep * (1 + 1e-12) || landsOnStop) {
            y = trial.y;
            order = trial.order;
            accepted = dt;
            const safe = trial.errNorm <= 0 || !Number.isFinite(trial.errNorm)
              ? 5
              : 0.9 * Math.pow(trial.errNorm, -1 / (trial.order + 1));
            this.stepHint = clampNumber(dt * safe, this.minStep, this.maxStep);
            break;
          }
          this.solverStats.rejectedSteps += 1;
          const safe = 0.9 * Math.pow(trial.errNorm, -1 / (trial.order + 1));
          dt = Math.max(this.minStep, dt * clampNumber(safe, 0.1, 0.5));
          if (remainingStop !== undefined) dt = Math.min(dt, remainingStop);
        }
      }
    }
    if (accepted <= 0) {
      // 已到达停止时间：零步长收尾（仅记录当前状态）
      if (remainingStop !== undefined && remainingStop <= 0) {
        accepted = 0;
      } else {
        // 极小步长兜底
        accepted = this.minStep;
        y = this.trialStep(y, time, accepted, inputs).y;
      }
    }
    for (let i = 0; i < y.length; i += 1) this.stateValue.continuous[i] = y[i];
    this.stateValue.n = n + 1;
    this.stateValue.time = time + accepted;
    this.solverStats.acceptedSteps += 1;
    this.solverStats.substeps += 1;
    trace.push(event('integrate'));

    const endTime = this.stateValue.time;
    const finalSlots = this.evaluate(
      this.plan.continuousPlan,
      snapshotOf(this.stateValue, endTime),
      endTime,
      inputs,
    );
    this.lastContinuousSlots = Array.from(finalSlots);
    const { probes, probeSpans } = this.recordProbes(finalSlots, []);
    trace.push(event('probe'));
    this.history.push(snapshotOf(this.stateValue, endTime));
    this.commitGuardActive();
    void order;
    return {
      n,
      time,
      dx,
      dueGroups: [],
      outputs: {},
      probes,
      ...(probeSpans !== undefined ? { probeSpans } : {}),
      trace,
      continuousSlots: this.lastContinuousSlots,
      discreteSlots: [],
      ...(this.guardDiagnosticsValue.length > 0 ? { guardDiagnostics: this.guardDiagnostics } : {}),
    };
  }

  /** 03 号文档 2.8 的固定顺序（显式 Euler；保持既有执行轨迹不变） */
  private stepEuler(): StepResult {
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
    this.commitGuardHold(continuousSlots, this.plan.continuousPlan);
    this.lastContinuousSlots = Array.from(continuousSlots);
    const dx = this.derivativesOf(continuousSlots);

    // 2) 到期速率组按周期从小到大执行
    const dueGroups = this.rateGroups.filter((group) => isDue(n, group.k));
    let discreteSlots: readonly number[] = [];
    const outputs: Record<string, number> = {};
    for (const group of dueGroups) {
      const extra = { k: group.k, period: group.period };

      // 2a) ZOH 节拍开头锁存 u(kT_i) 为 z[k]：按跨度整段拷贝，当拍可见、区间内恒定
      for (const entry of this.zohByGroup.get(this.groupKey(group)) ?? []) {
        if (!this.isGuardActive(this.guardOfEntry(entry))) continue;
        const values = this.sampleZoh(entry, continuousSlots, time, inputs);
        if (values === undefined) continue;
        const span = spanSize(entry);
        for (let k = 0; k < span; k += 1) {
          const index = entry.index + k;
          if (index < this.stateValue.zoh.length) this.stateValue.zoh[index] = values[k] ?? 0;
        }
        trace.push(event('zoh-latch', { ...extra, name: entry.id, value: values[0] ?? 0 }));
      }

      // 2b) nodes 求值（求值器内部按拓扑序；固定顺序由 T10 解释执行器保证）
      trace.push(event('group-eval', extra));
      const slots: SlotVector = this.discreteHasWork
        ? this.evaluate(this.plan.discretePlan, snapshotOf(this.stateValue, time), time, inputs)
        : EMPTY_SLOTS;
      this.commitGuardHold(slots, this.plan.discretePlan);
      discreteSlots = Array.from(slots);
      this.lastDiscreteSlots = discreteSlots;

      // 2c) sinks 写回：整张 DAG 求值之后按跨度整段写回 x_d[k+1]
      for (const sink of this.sinksOf(group)) {
        if (!this.isGuardActive(this.guardOfEntry(sink))) continue;
        const entry = this.resolveSinkEntry(sink.name, sink.blockId, sink.slot);
        const span = entry ? spanSize(entry) : sinkSpanSize(sink, this.plan.discretePlan);
        if (entry) {
          for (let k = 0; k < span; k += 1) {
            const index = entry.index + k;
            if (index < this.stateValue.discrete.length) {
              this.stateValue.discrete[index] = readSlot(slots, sink.slot + k);
            }
          }
        }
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

    // 3) 显式 Euler 推进连续状态（受控 Integrator 在 guard 非活动时停止积分）
    for (let i = 0; i < dx.length; i += 1) {
      const entry = this.index.continuous[i];
      if (!this.isGuardActive(this.guardOfEntry(entry))) continue;
      this.stateValue.continuous[i] = this.stateValue.continuous[i] + this.h * dx[i];
    }
    trace.push(event('integrate'));

    // 4) 记录探针（积分之后）
    const { probes, probeSpans } = this.recordProbes(continuousSlots, discreteSlots);
    trace.push(event('probe'));

    this.history.push(snapshotOf(this.stateValue, time));
    this.stateValue.n = n + 1;
    this.stateValue.time = (n + 1) * this.h;
    this.commitGuardActive();

    return {
      n,
      time,
      dx,
      dueGroups: dueGroups.map((g) => ({ ...g })),
      outputs,
      probes,
      ...(probeSpans !== undefined ? { probeSpans } : {}),
      trace,
      continuousSlots: this.lastContinuousSlots,
      discreteSlots,
      ...(this.guardDiagnosticsValue.length > 0 ? { guardDiagnostics: this.guardDiagnostics } : {}),
    };
  }

  /* ------------------------- 高阶 / 自适应积分实现 ------------------------- */

  /** 连续导数 f(t,y)：复用连续分区求值器与导数槽位绑定 */
  private derivativeAt(y: readonly number[], time: number, inputs: EvalInputs): number[] {
    const snapshot: StateSnapshot = {
      continuous: Array.from(y),
      discrete: Array.from(this.stateValue.discrete),
      zoh: Array.from(this.stateValue.zoh),
      time,
      ...(this.stateValue.guardPrevActive !== undefined
        ? { guardPrevActive: { ...this.stateValue.guardPrevActive } }
        : {}),
    };
    const slots = this.evaluate(this.plan.continuousPlan, snapshot, time, inputs);
    return this.derivativesOf(slots);
  }

  private errorNorm(err: readonly number[], yNew: readonly number[], yOld: readonly number[]): number {
    let norm = 0;
    for (let i = 0; i < yNew.length; i += 1) {
      const scale = this.absTol + this.relTol * Math.max(Math.abs(yNew[i] ?? 0), Math.abs(yOld[i] ?? 0));
      const value = Math.abs(err[i] ?? 0) / scale;
      if (value > norm) norm = value;
    }
    return norm;
  }

  /** 显式单步 RK（order = 1..4），固定步长 */
  private explicitRk(y: readonly number[], time: number, dt: number, inputs: EvalInputs, order: number): number[] {
    const n = y.length;
    if (order <= 1) {
      const k1 = this.derivativeAt(y, time, inputs);
      return y.map((v, i) => v + dt * (k1[i] ?? 0));
    }
    if (order === 2) {
      const k1 = this.derivativeAt(y, time, inputs);
      const y2 = y.map((v, i) => v + dt * (k1[i] ?? 0));
      const k2 = this.derivativeAt(y2, time + dt, inputs);
      return y.map((v, i) => v + 0.5 * dt * ((k1[i] ?? 0) + (k2[i] ?? 0)));
    }
    if (order === 3) {
      const k1 = this.derivativeAt(y, time, inputs);
      const y2 = y.map((v, i) => v + 0.5 * dt * (k1[i] ?? 0));
      const k2 = this.derivativeAt(y2, time + 0.5 * dt, inputs);
      const y3 = y.map((v, i) => v - dt * (k1[i] ?? 0) + 2 * dt * (k2[i] ?? 0));
      const k3 = this.derivativeAt(y3, time + dt, inputs);
      return y.map((v, i) => v + (dt / 6) * ((k1[i] ?? 0) + 4 * (k2[i] ?? 0) + (k3[i] ?? 0)));
    }
    const k1 = this.derivativeAt(y, time, inputs);
    const y2 = y.map((v, i) => v + 0.5 * dt * (k1[i] ?? 0));
    const k2 = this.derivativeAt(y2, time + 0.5 * dt, inputs);
    const y3 = y.map((v, i) => v + 0.5 * dt * (k2[i] ?? 0));
    const k3 = this.derivativeAt(y3, time + 0.5 * dt, inputs);
    const y4 = y.map((v, i) => v + dt * (k3[i] ?? 0));
    const k4 = this.derivativeAt(y4, time + dt, inputs);
    return y.map((v, i) =>
      v + (dt / 6) * ((k1[i] ?? 0) + 2 * (k2[i] ?? 0) + 2 * (k3[i] ?? 0) + (k4[i] ?? 0)));
  }

  /** Bogacki-Shampine RK23（3(2) 嵌入式） */
  private stepRk23(y: readonly number[], time: number, dt: number, inputs: EvalInputs): { y: number[]; err: number[]; order: number } {
    const k1 = this.derivativeAt(y, time, inputs);
    const y2 = y.map((v, i) => v + 0.5 * dt * (k1[i] ?? 0));
    const k2 = this.derivativeAt(y2, time + 0.5 * dt, inputs);
    const y3 = y.map((v, i) => v + 0.75 * dt * (k2[i] ?? 0));
    const k3 = this.derivativeAt(y3, time + 0.75 * dt, inputs);
    const yNew = y.map((v, i) =>
      v + dt * ((2 / 9) * (k1[i] ?? 0) + (1 / 3) * (k2[i] ?? 0) + (4 / 9) * (k3[i] ?? 0)));
    const k4 = this.derivativeAt(yNew, time + dt, inputs);
    const yLow = y.map((v, i) =>
      v + dt * (
        (7 / 24) * (k1[i] ?? 0) + (1 / 4) * (k2[i] ?? 0) +
        (1 / 3) * (k3[i] ?? 0) + (1 / 8) * (k4[i] ?? 0)
      ));
    return { y: yNew, err: yNew.map((v, i) => v - (yLow[i] ?? 0)), order: 3 };
  }

  /** Dormand-Prince RK45（5(4) 嵌入式，FSAL） */
  private stepRk45(y: readonly number[], time: number, dt: number, inputs: EvalInputs): { y: number[]; err: number[]; order: number } {
    const k1 = this.derivativeAt(y, time, inputs);
    const y2 = y.map((v, i) => v + dt * ((1 / 5) * (k1[i] ?? 0)));
    const k2 = this.derivativeAt(y2, time + dt / 5, inputs);
    const y3 = y.map((v, i) => v + dt * ((3 / 40) * (k1[i] ?? 0) + (9 / 40) * (k2[i] ?? 0)));
    const k3 = this.derivativeAt(y3, time + (3 * dt) / 10, inputs);
    const y4 = y.map((v, i) => v + dt * (
      (44 / 45) * (k1[i] ?? 0) - (56 / 15) * (k2[i] ?? 0) + (32 / 9) * (k3[i] ?? 0)
    ));
    const k4 = this.derivativeAt(y4, time + (4 * dt) / 5, inputs);
    const y5 = y.map((v, i) => v + dt * (
      (19372 / 6561) * (k1[i] ?? 0) - (25360 / 2187) * (k2[i] ?? 0) +
      (64448 / 6561) * (k3[i] ?? 0) - (212 / 729) * (k4[i] ?? 0)
    ));
    const k5 = this.derivativeAt(y5, time + (8 * dt) / 9, inputs);
    const y6 = y.map((v, i) => v + dt * (
      (9017 / 3168) * (k1[i] ?? 0) - (355 / 33) * (k2[i] ?? 0) +
      (46732 / 5247) * (k3[i] ?? 0) + (49 / 176) * (k4[i] ?? 0) - (5103 / 18656) * (k5[i] ?? 0)
    ));
    const k6 = this.derivativeAt(y6, time + dt, inputs);
    const yNew = y.map((v, i) => v + dt * (
      (35 / 384) * (k1[i] ?? 0) + (500 / 1113) * (k3[i] ?? 0) +
      (125 / 192) * (k4[i] ?? 0) - (2187 / 6784) * (k5[i] ?? 0) + (11 / 84) * (k6[i] ?? 0)
    ));
    const k7 = this.derivativeAt(yNew, time + dt, inputs);
    const yLow = y.map((v, i) => v + dt * (
      (5179 / 57600) * (k1[i] ?? 0) + (7571 / 16695) * (k3[i] ?? 0) +
      (393 / 640) * (k4[i] ?? 0) - (92097 / 339200) * (k5[i] ?? 0) +
      (187 / 2100) * (k6[i] ?? 0) + (1 / 40) * (k7[i] ?? 0)
    ));
    return { y: yNew, err: yNew.map((v, i) => v - (yLow[i] ?? 0)), order: 5 };
  }

  /** 线性方程组高斯消元（带部分主元）；奇异时返回 undefined */
  private solveLinear(matrix: number[][], rhs: number[]): number[] | undefined {
    const n = rhs.length;
    const a = matrix.map((row, i) => [...row, rhs[i] ?? 0]);
    for (let col = 0; col < n; col += 1) {
      let pivot = col;
      for (let row = col + 1; row < n; row += 1) {
        if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
      }
      if (Math.abs(a[pivot][col]) < 1e-14) return undefined;
      if (pivot !== col) {
        const tmp = a[pivot];
        a[pivot] = a[col];
        a[col] = tmp;
      }
      const diag = a[col][col];
      for (let row = col + 1; row < n; row += 1) {
        const factor = a[row][col] / diag;
        if (factor === 0) continue;
        for (let j = col; j <= n; j += 1) a[row][j] -= factor * a[col][j];
      }
    }
    const x = new Array<number>(n).fill(0);
    for (let row = n - 1; row >= 0; row -= 1) {
      let sum = a[row][n];
      for (let j = row + 1; j < n; j += 1) sum -= a[row][j] * x[j];
      x[row] = sum / a[row][row];
    }
    return x;
  }

  /**
   * 隐式单步（theta 法 / 隐式 Euler 与梯形公式）：
   * G(Y) = Y - y - dt * ((1-theta) f(y,t) + theta f(Y,t+dt)) = 0，
   * 牛顿迭代 + 数值雅可比（有限差分）；不收敛返回 undefined。
   */
  private implicitStep(
    y: readonly number[],
    time: number,
    dt: number,
    inputs: EvalInputs,
    theta: number,
  ): number[] | undefined {
    const n = y.length;
    if (n === 0) return [];
    const f0 = this.derivativeAt(y, time, inputs);
    let current = y.slice();
    for (let iter = 0; iter < 16; iter += 1) {
      const fCur = this.derivativeAt(current, time + dt, inputs);
      const residual = current.map((v, i) =>
        v - y[i] - dt * ((1 - theta) * (f0[i] ?? 0) + theta * (fCur[i] ?? 0)));
      let resNorm = 0;
      for (const r of residual) resNorm = Math.max(resNorm, Math.abs(r));
      if (resNorm <= 1e-11 * (1 + Math.max(0, ...current.map((v) => Math.abs(v))))) return current;

      const jac: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
      for (let j = 0; j < n; j += 1) {
        const eps = 1e-7 * (1 + Math.abs(current[j]));
        const perturbed = current.slice();
        perturbed[j] += eps;
        const fPert = this.derivativeAt(perturbed, time + dt, inputs);
        for (let i = 0; i < n; i += 1) {
          const df = ((fPert[i] ?? 0) - (fCur[i] ?? 0)) / eps;
          jac[i][j] = (i === j ? 1 : 0) - dt * theta * df;
        }
      }
      const delta = this.solveLinear(jac, residual.map((r) => -r));
      if (!delta) return undefined;
      let stepNorm = 0;
      for (let i = 0; i < n; i += 1) {
        current[i] += delta[i];
        stepNorm = Math.max(stepNorm, Math.abs(delta[i]));
      }
      if (!Number.isFinite(stepNorm)) return undefined;
      if (stepNorm <= 1e-12 * (1 + Math.max(0, ...current.map((v) => Math.abs(v))))) return current;
    }
    // 最后一次残差检查
    const fCur = this.derivativeAt(current, time + dt, inputs);
    const residual = current.map((v, i) =>
      v - y[i] - dt * ((1 - theta) * (f0[i] ?? 0) + theta * (fCur[i] ?? 0)));
    const resNorm = Math.max(0, ...residual.map((r) => Math.abs(r)));
    return resNorm <= 1e-8 * (1 + Math.max(0, ...current.map((v) => Math.abs(v)))) ? current : undefined;
  }

  /** 单步核心：显式嵌入式 / Adams 预测校正 / 隐式（步长倍增误差） */
  private trialStep(
    y: readonly number[],
    time: number,
    dt: number,
    inputs: EvalInputs,
    abmHistory?: Array<{ t: number; y: number[]; f: number[]; dt: number }>,
  ): { y: number[]; errNorm: number; order: number } {
    if (this.method === 'ode45') {
      const r = this.stepRk45(y, time, dt, inputs);
      return { y: r.y, errNorm: this.errorNorm(r.err, r.y, y), order: r.order };
    }
    if (this.method === 'ode23') {
      const r = this.stepRk23(y, time, dt, inputs);
      return { y: r.y, errNorm: this.errorNorm(r.err, r.y, y), order: r.order };
    }
    if (this.method === 'ode113') {
      const history = abmHistory ?? [];
      const fNow = this.derivativeAt(y, time, inputs);
      const last = history[history.length - 1];
      const useABM = history.length >= 2 && last !== undefined && Math.abs(last.dt - dt) <= 0.05 * dt;
      if (!useABM) {
        // 起步 / 步长变化：用 RK3 与 RK4 之差估计局部误差
        const high = this.explicitRk(y, time, dt, inputs, 4);
        const low = this.explicitRk(y, time, dt, inputs, 3);
        const err = high.map((v, i) => v - (low[i] ?? 0));
        return { y: high, errNorm: this.errorNorm(err, high, y), order: 4 };
      }
      const prev = history[history.length - 2]!;
      const yp = y.map((v, i) =>
        v + dt * (1.5 * (fNow[i] ?? 0) - 0.5 * (prev.f[i] ?? 0)));
      const fp = this.derivativeAt(yp, time + dt, inputs);
      const yc = y.map((v, i) => v + 0.5 * dt * ((fNow[i] ?? 0) + (fp[i] ?? 0)));
      const fc = this.derivativeAt(yc, time + dt, inputs);
      const yc2 = y.map((v, i) => v + 0.5 * dt * ((fNow[i] ?? 0) + (fc[i] ?? 0)));
      const err = yc2.map((v, i) => v - (yp[i] ?? 0));
      return { y: yc2, errNorm: this.errorNorm(err, yc2, y), order: 2 };
    }
    // 隐式刚性求解器：二阶隐式梯形核心 + 步长倍增（Richardson）误差估计
    // （当前阶段统一用牛顿隐式核心保证刚度稳定性；更高阶 BDF/TR-BDF2 逐步替换）
    const implicitOrder = 2;
    const theta = 0.5;
    const core = (start: readonly number[], t: number, step: number): number[] | undefined =>
      this.implicitStep(start, t, step, inputs, theta);
    const big = core(y, time, dt);
    const half = core(y, time, dt / 2);
    const twoHalf = half === undefined ? undefined : core(half, time + dt / 2, dt / 2);
    if (!big || !half || !twoHalf) {
      return { y: y.slice(), errNorm: Number.POSITIVE_INFINITY, order: implicitOrder };
    }
    const divisor = Math.pow(2, implicitOrder) - 1;
    const err = twoHalf.map((v, i) => (v - (big[i] ?? 0)) / divisor);
    return { y: twoHalf, errNorm: this.errorNorm(err, twoHalf, y), order: implicitOrder };
  }

  /** 一个宏步 h 内的连续积分：非自适应高阶 RK 或自适应子步 */
  private integrateInterval(y0: readonly number[], time0: number, inputs: EvalInputs): number[] {
    if (this.method === 'odeN') {
      this.solverStats.substeps += 1;
      this.solverStats.acceptedSteps += 1;
      return this.explicitRk(y0, time0, this.h, inputs, this.order);
    }
    if (!this.adaptiveRollback) {
      // 关闭自适应回退：每个宏步按 maxStep 切分为固定子步，直接接受试探结果
      const timeEps = 1e-13 * Math.max(1, this.h);
      let y = y0.slice();
      let time = time0;
      let remaining = this.h;
      let guard = 0;
      while (remaining > timeEps && guard < 200000) {
        guard += 1;
        const stepSize = Math.min(this.maxStep, remaining);
        const result = this.trialStep(y, time, stepSize, inputs);
        y = result.y;
        time += stepSize;
        remaining -= stepSize;
        this.solverStats.acceptedSteps += 1;
        this.solverStats.substeps += 1;
      }
      this.stepHint = Math.max(this.minStep, Math.min(this.maxStep, this.maxStep));
      return y;
    }
    let y = y0.slice();
    let time = time0;
    let remaining = this.h;
    let dt = Math.min(this.stepHint, this.maxStep, remaining);
    if (!(dt > 0)) dt = remaining;
    const history: Array<{ t: number; y: number[]; f: number[]; dt: number }> = [];
    let guard = 0;
    const maxSubsteps = 200000;
    const timeEps = 1e-13 * Math.max(1, this.h);
    while (remaining > timeEps && guard < maxSubsteps) {
      guard += 1;
      dt = Math.min(dt, this.maxStep, remaining);
      if (dt < this.minStep) dt = Math.min(this.minStep, remaining);
      if (remaining - dt <= timeEps) dt = remaining;
      const result = this.trialStep(y, time, dt, inputs, history);
      if (result.errNorm <= 1 || dt <= this.minStep * (1 + 1e-12) || remaining <= timeEps) {
        // 接受：ode113 记录历史（步长变化时清空重来）
        if (this.method === 'ode113') {
          history.push({ t: time + dt, y: result.y.slice(), f: this.derivativeAt(result.y, time + dt, inputs), dt });
          if (history.length > 4) history.shift();
          if (history.length >= 2) {
            const hPrev = history[history.length - 2].dt;
            if (Math.abs(hPrev - dt) > 0.05 * dt) history.splice(0, history.length - 1);
          }
        }
        y = result.y;
        time += dt;
        remaining -= dt;
        this.solverStats.acceptedSteps += 1;
        this.solverStats.substeps += 1;
        const safe = result.errNorm <= 0 || !Number.isFinite(result.errNorm) ? 5 : 0.9 * Math.pow(result.errNorm, -1 / (result.order + 1));
        dt = clampNumber(dt * safe, 0.2, 5);
        dt = Math.max(this.minStep, Math.min(this.maxStep, dt));
      } else {
        this.solverStats.rejectedSteps += 1;
        const safe = 0.9 * Math.pow(result.errNorm, -1 / (result.order + 1));
        dt = Math.max(this.minStep, dt * clampNumber(safe, 0.1, 0.5));
      }
      if (!(dt > 0) || !Number.isFinite(dt)) dt = Math.min(this.minStep, remaining);
      if (remaining <= 0) break;
    }
    this.stepHint = Math.max(this.minStep, Math.min(this.maxStep, dt));
    return y;
  }

  /** 高阶 / 自适应路径：离散节拍先按固定 h 调度，连续状态在一个宏步内按所选积分器推进 */
  private stepAdvanced(): StepResult {
    const n = this.stateValue.n;
    const time = n * this.h;
    this.stateValue.time = time;
    const trace: StepEvent[] = [];
    const inputs: EvalInputs = { ...this.inputs };
    const event = (kind: StepEventKind, extra: Partial<StepEvent> = {}): StepEvent =>
      ({ kind, n, time, ...extra });

    // 1) 起始连续求值（与 Euler 一致：离散锁存前采样 ZOH 输入链）
    trace.push(event('continuous-eval'));
    const continuousSlots0 = this.evaluate(
      this.plan.continuousPlan,
      snapshotOf(this.stateValue, time),
      time,
      inputs,
    );
    this.commitGuardHold(continuousSlots0, this.plan.continuousPlan);
    this.lastContinuousSlots = Array.from(continuousSlots0);
    const dx = this.derivativesOf(continuousSlots0);

    // 2) 到期速率组按周期从小到大执行
    const dueGroups = this.rateGroups.filter((group) => isDue(n, group.k));
    let discreteSlots: readonly number[] = [];
    const outputs: Record<string, number> = {};
    for (const group of dueGroups) {
      const extra = { k: group.k, period: group.period };
      for (const entry of this.zohByGroup.get(this.groupKey(group)) ?? []) {
        if (!this.isGuardActive(this.guardOfEntry(entry))) continue;
        const values = this.sampleZoh(entry, continuousSlots0, time, inputs);
        if (values === undefined) continue;
        const span = spanSize(entry);
        for (let k = 0; k < span; k += 1) {
          const index = entry.index + k;
          if (index < this.stateValue.zoh.length) this.stateValue.zoh[index] = values[k] ?? 0;
        }
        trace.push(event('zoh-latch', { ...extra, name: entry.id, value: values[0] ?? 0 }));
      }
      trace.push(event('group-eval', extra));
      const slots: SlotVector = this.discreteHasWork
        ? this.evaluate(this.plan.discretePlan, snapshotOf(this.stateValue, time), time, inputs)
        : EMPTY_SLOTS;
      this.commitGuardHold(slots, this.plan.discretePlan);
      discreteSlots = Array.from(slots);
      this.lastDiscreteSlots = discreteSlots;
      for (const sink of this.sinksOf(group)) {
        if (!this.isGuardActive(this.guardOfEntry(sink))) continue;
        const entry = this.resolveSinkEntry(sink.name, sink.blockId, sink.slot);
        const span = entry ? spanSize(entry) : sinkSpanSize(sink, this.plan.discretePlan);
        if (entry) {
          for (let k = 0; k < span; k += 1) {
            const index = entry.index + k;
            if (index < this.stateValue.discrete.length) {
              this.stateValue.discrete[index] = readSlot(slots, sink.slot + k);
            }
          }
        }
        trace.push(event('sinks', { ...extra, name: sink.name, value: readSlot(slots, sink.slot) }));
      }
      for (const output of this.plan.discretePlan.outputs) {
        const value = readSlot(slots, output.slot);
        outputs[output.name] = value;
        this.outputsValue[output.name] = value;
        trace.push(event('outputs', { ...extra, name: output.name, value }));
      }
    }

    // 3) 连续状态积分（一个宏步 h；受控 Integrator 停止积分）
    const nextY = this.integrateInterval(Array.from(this.stateValue.continuous), time, inputs);
    for (let i = 0; i < nextY.length; i += 1) {
      const entry = this.index.continuous[i];
      if (!this.isGuardActive(this.guardOfEntry(entry))) continue;
      this.stateValue.continuous[i] = nextY[i];
    }
    trace.push(event('integrate'));

    // 4) 记录探针（宏步末端状态）
    const endTime = time + this.h;
    const finalSlots = this.evaluate(
      this.plan.continuousPlan,
      snapshotOf(this.stateValue, endTime),
      endTime,
      inputs,
    );
    this.commitGuardHold(finalSlots, this.plan.continuousPlan);
    this.lastContinuousSlots = Array.from(finalSlots);
    const { probes, probeSpans } = this.recordProbes(finalSlots, discreteSlots);
    trace.push(event('probe'));

    this.history.push(snapshotOf(this.stateValue, time));
    this.stateValue.n = n + 1;
    this.stateValue.time = endTime;
    this.commitGuardActive();

    return {
      n,
      time,
      dx,
      dueGroups: dueGroups.map((g) => ({ ...g })),
      outputs,
      probes,
      ...(probeSpans !== undefined ? { probeSpans } : {}),
      trace,
      continuousSlots: this.lastContinuousSlots,
      discreteSlots,
      ...(this.guardDiagnosticsValue.length > 0 ? { guardDiagnostics: this.guardDiagnostics } : {}),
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

  /** 提交权威分区求值得到的独立输出保持寄存器（与 internal 状态分离） */
  private commitGuardHold(slots: SlotVector, plan: ComputePlan): void {
    if (this.guards.length === 0 || this.stateValue.guardHold === undefined) return;
    const hold = guardMetaOf(slots)?.guardHold;
    if (!hold) return;
    const bindings = (plan as ComputePlan & {
      guardBindings?: ReadonlyArray<{ guard: GuardKey; holdSource?: boolean }>;
    }).guardBindings ?? [];
    for (const binding of bindings) {
      if (binding.holdSource !== true) continue;
      const values = hold[binding.guard];
      if (!values) continue;
      const target = this.stateValue.guardHold[binding.guard] ?? (this.stateValue.guardHold[binding.guard] = []);
      for (let k = 0; k < values.length; k += 1) target[k] = values[k];
    }
  }

  /** 步长末尾提交本步 active 为下步的 prevActive，并提交离散槽位以支持禁用步 hold */
  private commitGuardActive(): void {
    if (this.guards.length === 0) return;
    if (this.pendingGuardActive) {
      this.stateValue.guardPrevActive = { ...this.pendingGuardActive };
    }
    if (this.pendingGuardSlots) {
      this.stateValue.guardPrevSlots = new Float64Array(this.pendingGuardSlots);
    }
  }

  /** 查询状态/汇所属的 guard（取最深归属） */
  private guardOfEntry(entry: { blockId?: string; id?: string }): GuardKey | undefined {
    if (this.guards.length === 0) return undefined;
    return guardOfBlockId(entry.blockId ?? entry.id, this.guards, this.nodeGuardByBlock);
  }

  private isGuardActive(guard: GuardKey | undefined): boolean {
    if (!guard) return true;
    return this.pendingGuardActive?.[guard] === true;
  }

  private evaluate(plan: ComputePlan, snapshot: StateSnapshot, time: number, inputs: EvalInputs): SlotVector {
    // 连续 / 离散分区槽位编号独立，避免离散 hold 槽位串入连续分区
    const effective = plan.partition === 'continuous' && 'guardPrevSlots' in snapshot
      ? (() => { const { guardPrevSlots: _ignored, ...rest } = snapshot as StateSnapshot & { guardPrevSlots?: unknown }; return rest; })()
      : snapshot;
    const specific = plan.partition === 'continuous' ? this.continuousEval : this.discreteEval;
    const slots = specific
      ? specific(effective, time, inputs)
      : this.planEval
        ? this.planEval(plan, effective, time, inputs)
        : plan.eval
          ? plan.eval(effective, time, inputs)
          : (() => { throw new Error(`未注入 ${plan.partition} 分区求值器（continuousEval / discreteEval / eval / plan.eval）`); })();
    const meta = guardMetaOf(slots);
    if (meta) {
      // 激活重置：在整张 DAG 求值后同步落到求解器状态；槽位向量内已含重置值
      if (meta.guardResets && meta.guardResets.length > 0) {
        applyGuardResets(this.stateValue, meta.guardResets);
      }
      if (meta.guardActive) {
        this.pendingGuardActive = { ...meta.guardActive };
        if (plan.partition === 'discrete') this.pendingGuardSlots = Float64Array.from(slots);
      }
      if (meta.guardDiagnostics && meta.guardDiagnostics.length > 0) {
        this.guardDiagnosticsValue = [...meta.guardDiagnostics];
      }
    }
    return slots;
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
  ): readonly number[] | undefined {
    if (this.zohSampler) {
      const sampled = this.zohSampler(entry, slots, time, inputs);
      return typeof sampled === 'number' ? [sampled] : sampled;
    }
    const slot = this.zohSlot(entry);
    if (slot === undefined) return undefined;
    const span = spanSize(entry);
    const state = this.index.bySlot.get(slot);
    // ZOH 输入链可能指向离散分区槽位（如 u.zoh_v2:y 实为 ud_v2_a:y），
    // 此时 continuousSlots 中没有该槽位；改从同拍已就绪的权威离散状态读取。
    if (state?.group === 'discrete') {
      const values = new Array<number>(span);
      for (let k = 0; k < span; k += 1) values[k] = this.stateValue.discrete[state.index + k] ?? 0;
      return values;
    }
    if (
      explicitOption(this.zohSlots, entry) === undefined &&
      this.discreteSlotDecls.has(slot) && !this.continuousSlotDecls.has(slot)
    ) {
      // 离散分区非状态槽位：按当前快照求值一次，仅读本拍已就绪离散槽位
      const discreteSlots = this.discreteHasWork
        ? this.evaluate(this.plan.discretePlan, snapshotOf(this.stateValue, time), time, inputs)
        : EMPTY_SLOTS;
      const values = new Array<number>(span);
      for (let k = 0; k < span; k += 1) values[k] = readSlot(discreteSlots, slot + k);
      return values;
    }
    const values = new Array<number>(span);
    for (let k = 0; k < span; k += 1) values[k] = readSlot(slots, slot + k);
    return values;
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

  private recordProbes(
    continuousSlots: SlotVector,
    discreteSlots: readonly number[],
  ): { probes: Record<string, number>; probeSpans?: Record<string, number[]> } {
    const values: Record<string, number> = {};
    let spans: Record<string, number[]> | undefined;
    for (const probe of this.plan.probes) {
      const { size } = probeSpanOf(probe, this.plan, this.index);
      const spanValues = size > 1
        ? this.probeSpanValues(probe, size, continuousSlots, discreteSlots)
        : [this.probeValue(probe, continuousSlots, discreteSlots)];
      const value = spanValues[0] ?? 0;
      values[probe.id] = value;
      const log = this.probeLog.get(probe.id) ?? [];
      log.push(value);
      this.probeLog.set(probe.id, log);
      if (size > 1) {
        spans ??= {};
        spans[probe.id] = spanValues;
        for (let k = 0; k < size; k += 1) {
          const key = `${probe.id}[${k}]`;
          const compLog = this.probeLog.get(key) ?? [];
          compLog.push(spanValues[k] ?? 0);
          this.probeLog.set(key, compLog);
        }
      }
    }
    return { probes: values, ...(spans ? { probeSpans: spans } : {}) };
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

  /** 无到期组时的离散槽保持值；禁用且 disabledOutput='reset' 时取复位值 */
  private heldDiscreteSlotValue(slot: number): number {
    const state = this.index.bySlot.get(slot);
    const base = state
      ? this.stateValue[state.group][state.index]
      : (this.lastDiscreteSlots.length > 0 ? readSlot(this.lastDiscreteSlots, slot) : 0);
    const bindings = (this.plan as typeof this.plan & {
      guardBindings?: ReadonlyArray<{ guard: string; disabledResets?: ReadonlyArray<{ slot: number; value: number }> }>;
    }).guardBindings ?? [];
    for (const binding of bindings) {
      if (this.pendingGuardActive?.[binding.guard] !== false) continue;
      for (const reset of binding.disabledResets ?? []) {
        if (reset.slot === slot) return reset.value;
      }
    }
    return base;
  }

  /**
   * 向量/矩阵离散状态探针的权威状态条目。
   * 多速率下 `discreteSlots` 是「最后一个到期速率组」的求值快照，奇/偶拍求值时机不同
   * （快组 sinks 写回前后），会让绑定离散状态的向量探针隔步重复/相位抖动；
   * 这类探针应直接按槽位绑定读同拍权威离散状态。标量历史路径不进入此分支，逐位不变。
   */
  private vectorDiscreteStateEntry(probe: ProbeBinding): StateEntry | undefined {
    if (probe.slot === undefined) return undefined;
    const entry = this.index.bySlot.get(probe.slot);
    return entry && entry.group === 'discrete' && entry.size > 1 ? entry : undefined;
  }

  /** 若槽位对应守卫 Outport 的独立保持寄存器，返回其保持值（优先于槽位向量） */
  private guardHoldValue(
    domain: 'continuous' | 'discrete' | undefined,
    slot: number,
    k = 0,
  ): number | undefined {
    if (domain === undefined || this.stateValue.guardHold === undefined) return undefined;
    const bindings = (domain === 'continuous'
      ? this.plan.continuousPlan
      : this.plan.discretePlan) as ComputePlan & {
        guardBindings?: ReadonlyArray<{
          guard: GuardKey;
          outportHolds?: ReadonlyArray<{
            index?: number;
            slot: number;
            size?: number;
            initialOutput: number;
          }>;
        }>;
      };
    for (const binding of bindings.guardBindings ?? []) {
      let found: number | undefined;
      (binding.outportHolds ?? []).forEach((h, ordinal) => {
        const size = h.size ?? 1;
        if (slot >= h.slot && slot < h.slot + size) {
          const values = this.stateValue.guardHold?.[binding.guard];
          found = values?.[(h.index ?? ordinal) + (slot - h.slot) + k];
        }
      });
      if (found !== undefined) return found;
    }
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
    if (probe.source?.startsWith('lit:')) {
      const value = Number(probe.source.slice('lit:'.length));
      return Number.isFinite(value) ? value : 0;
    }
    const tokens = [probe.signal, probe.name, probe.id].filter((x): x is string => x !== undefined);
    for (const token of tokens) {
      const entry = this.index.byId.get(token);
      if (entry && probe.slot === undefined) return this.stateValue[entry.group][entry.index];
    }
    if (probe.slot !== undefined) {
      const domain = this.probeDomain(probe, tokens);
      if (domain === 'discrete') {
        const hold = this.guardHoldValue(domain, probe.slot);
        if (hold !== undefined) return hold;
        const stateEntry = this.vectorDiscreteStateEntry(probe);
        if (stateEntry) return this.stateValue.discrete[stateEntry.index] ?? 0;
        // 离散域探针只读离散槽；无到期组时先读权威状态，再保持最近一拍的计算结果，
        // 不跨到 continuousSlots，也不把非状态离散信号显示成 0。
        if (discreteSlots.length > 0) return readSlot(discreteSlots, probe.slot);
        return this.heldDiscreteSlotValue(probe.slot);
      }
      if (domain === 'continuous') {
        return this.guardHoldValue(domain, probe.slot) ?? readSlot(continuousSlots, probe.slot);
      }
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

  /** 跨度探针按行主序读取 N 个连续标量槽位/状态元素 */
  private probeSpanValues(
    probe: ProbeBinding,
    size: number,
    continuousSlots: SlotVector,
    discreteSlots: readonly number[],
  ): number[] {
    const result = new Array<number>(size).fill(0);
    const tokens = [probe.signal, probe.name, probe.id].filter((x): x is string => x !== undefined);
    if (probe.slot === undefined) {
      for (const token of tokens) {
        const entry = this.index.byId.get(token);
        if (entry) {
          for (let k = 0; k < size; k += 1) {
            result[k] = this.stateValue[entry.group][entry.index + k] ?? 0;
          }
          return result;
        }
      }
      for (const token of tokens) {
        const out = this.plan.discretePlan.outputs.find((o) => o.name === token);
        if (out && discreteSlots.length > 0) {
          for (let k = 0; k < size; k += 1) result[k] = readSlot(discreteSlots, out.slot + k);
          return result;
        }
        const cout = this.plan.continuousPlan.outputs.find((o) => o.name === token);
        if (cout) {
          for (let k = 0; k < size; k += 1) result[k] = readSlot(continuousSlots, cout.slot + k);
          return result;
        }
      }
      return result;
    }
    const domain = this.probeDomain(probe, tokens);
    const readFromSlots = (slots: SlotVector): void => {
      for (let k = 0; k < size; k += 1) result[k] = readSlot(slots, probe.slot! + k);
    };
    const readFromState = (state: StateEntry | undefined): void => {
      if (!state) return;
      for (let k = 0; k < size; k += 1) {
        result[k] = this.stateValue[state.group][state.index + k] ?? 0;
      }
    };
    if (domain === 'discrete' || domain === 'continuous') {
      if (domain === 'discrete') {
        const stateEntry = this.vectorDiscreteStateEntry(probe);
        if (stateEntry) {
          for (let k = 0; k < size; k += 1) {
            result[k] = this.stateValue.discrete[stateEntry.index + k] ?? 0;
          }
        } else if (discreteSlots.length > 0) readFromSlots(discreteSlots);
        else for (let k = 0; k < size; k += 1) result[k] = this.heldDiscreteSlotValue(probe.slot + k);
      } else {
        readFromSlots(continuousSlots);
      }
      for (let k = 0; k < size; k += 1) {
        const hold = this.guardHoldValue(domain, probe.slot + k);
        if (hold !== undefined) result[k] = hold;
      }
      return result;
    }
    if (this.continuousSlotDecls.has(probe.slot) && this.discreteSlotDecls.has(probe.slot)) {
      throw new Error(
        `探针 ${probe.id} 的槽位 ${probe.slot} 缺少分区元数据，且连续/离散两分区均声明该槽位；` +
        '拒绝静默跨分区读取（请由编排层登记 partition / kind，或用 u.<id> 等输出名绑定）',
      );
    }
    readFromState(this.index.bySlot.get(probe.slot));
    return result;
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

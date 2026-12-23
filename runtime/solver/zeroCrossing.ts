/**
 * 零点（过零）检测算法：独立的流式 / 批量模块，不读取也不修改任何求解状态。
 *
 * 输入是采样序列 `(t, y)`（等间隔或变步长均可），输出是过零事件：
 *   - 方向 direction：rising（由负到正）/ falling（由正到负）；
 *   - 区间 [t0, t1]：跨越零点前后的两个已确认非零采样时刻（若中间有恰好为 0
 *     的采样，区间仍覆盖两端，tZero 取首个精确零采样时刻）；
 *   - 过零时刻估计 tZero：
 *       exact     —— 采样点恰好为 0（含连续多个 0，取首个 0 的时刻）；
 *       bisection —— 调用方提供 rootLocator（可对不可插值的非连续信号做二分）；
 *       linear    —— 区间端点线性插值（默认，无需模型可调用）。
 *   - y0 / y1 为区间端点的原始采样值，fromSign / toSign 为两侧符号。
 *
 * 稳健性约定：
 *   - 非有限 t / y 默认忽略（nonFinite: 'ignore'），可选 'error' 抛 RangeError；
 *   - 重复或回退的时间戳（t <= 上一接受采样时刻）忽略，不产生虚假事件；
 *   - threshold / hysteresis 为死区（|y| <= band 视为 0），两者同时给出取较大值；
 *   - minInterval 为去抖 / 最小事件间隔（按 tZero 之差），被抑制的过零仍更新
 *     符号状态但不会重复触发；
 *   - 流式 `push(t, y)` 与批量 `detectZeroCrossings(t[], y[])` 共用同一状态机，
 *     结果逐字段一致；批量入口不重采样、不改写输入数组。
 */

/** 过零方向：rising = 由负到正，falling = 由正到负 */
export type ZeroCrossingDirection = 'rising' | 'falling';

/** 过零时刻的定位方法 */
export type ZeroCrossingMethod = 'linear' | 'bisection' | 'exact';

export interface ZeroCrossingEvent {
  /** 事件序号（去抖过滤后从 0 递增） */
  readonly index: number;
  readonly direction: ZeroCrossingDirection;
  /** 跨越区间左端时刻（旧符号侧最后一个已确认采样） */
  readonly t0: number;
  /** 跨越区间右端时刻（新符号侧第一个已确认采样） */
  readonly t1: number;
  /** 估计过零时刻，满足 t0 <= tZero <= t1 */
  readonly tZero: number;
  /** 区间左端原始采样值 */
  readonly y0: number;
  /** 区间右端原始采样值 */
  readonly y1: number;
  /** 过零前符号（-1 / 1） */
  readonly fromSign: -1 | 1;
  /** 过零后符号（-1 / 1） */
  readonly toSign: -1 | 1;
  readonly method: ZeroCrossingMethod;
}

/**
 * 二分定位回调：给定跨越区间与端点采样值，返回区间内的过零时刻估计；
 * 返回 null / 非有限值 / 越界值时自动回退线性插值。
 */
export type ZeroCrossingRootLocator = (
  t0: number,
  t1: number,
  y0: number,
  y1: number,
) => number | null;

export interface ZeroCrossingOptions {
  /** 死区阈值：|y| <= threshold 视为 0（默认 0，仅精确 0） */
  threshold?: number;
  /** 回差阈值：与 threshold 同口径，同时给出时取较大值（默认 0） */
  hysteresis?: number;
  /** 去抖 / 最小事件间隔（tZero 之差，默认 0 不去抖） */
  minInterval?: number;
  /** 非有限值处理：ignore（默认，忽略并计数）或 error（抛 RangeError） */
  nonFinite?: 'ignore' | 'error';
  /** 可选二分 / 精确过零定位回调；缺省用线性插值 */
  rootLocator?: ZeroCrossingRootLocator;
}

export interface ZeroCrossingStats {
  /** push 的原始采样数 */
  samples: number;
  /** 被接受（有限且时间递增）的采样数 */
  acceptedSamples: number;
  /** 被忽略的非有限采样数 */
  skippedNonFinite: number;
  /** 被忽略的重复 / 回退时间戳采样数 */
  skippedOutOfOrder: number;
  /** 落入死区（含精确 0）的采样数 */
  zeroSamples: number;
  /** 被 minInterval 去抖抑制的过零次数 */
  suppressed: number;
  /** 已输出事件数 */
  events: number;
  /** 当前已确认符号（0 = 尚未建立） */
  lastSign: -1 | 0 | 1;
  /** 最近一个被接受采样的时刻 */
  lastTime: number | undefined;
}

export interface ZeroCrossingResult {
  events: ZeroCrossingEvent[];
  stats: ZeroCrossingStats;
}

/** 线性插值估计过零时刻；端点含 0 时直接返回该端点，退化情形返回区间中点 */
export function estimateZeroTime(t0: number, y0: number, t1: number, y1: number): number {
  if (y0 === 0) return t0;
  if (y1 === 0) return t1;
  const denom = y1 - y0;
  if (!Number.isFinite(denom) || denom === 0) return (t0 + t1) / 2;
  const ratio = -y0 / denom;
  const clamped = Math.min(1, Math.max(0, ratio));
  return t0 + clamped * (t1 - t0);
}

export interface BisectionOptions {
  /** 最大迭代次数（默认 80） */
  maxIterations?: number;
  /** 区间宽度收敛阈值（默认 0，直到浮点中点与端点重合） */
  tolerance?: number;
}

export interface BisectionResult {
  /** 估计根 / 跳变点时刻 */
  t: number;
  iterations: number;
  /** 最终中点处的函数值 */
  value: number;
}

/**
 * 纯函数二分求根：要求 f(t0) 与 f(t1) 有限且异号（端点恰为 0 直接返回端点）。
 * 对 `sign(t - t*)` 这类非连续 / 不可线性插值的信号，二分仍会收敛到跳变点，
 * 可作为 ZeroCrossingOptions.rootLocator 的实现基础。
 */
export function bisectZero(
  f: (t: number) => number,
  t0: number,
  t1: number,
  options: BisectionOptions = {},
): BisectionResult | null {
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return null;
  const maxIterations = Math.max(1, Math.trunc(options.maxIterations ?? 80));
  const tolerance = Math.max(0, options.tolerance ?? 0);
  let a = t0;
  let b = t1;
  let fa = f(a);
  let fb = f(b);
  if (!Number.isFinite(fa) || !Number.isFinite(fb)) return null;
  if (fa === 0) return { t: a, iterations: 0, value: fa };
  if (fb === 0) return { t: b, iterations: 0, value: fb };
  if ((fa > 0) === (fb > 0)) return null;

  let mid = (a + b) / 2;
  let fm = f(mid);
  let iterations = 0;
  for (let i = 0; i < maxIterations; i += 1) {
    mid = (a + b) / 2;
    fm = f(mid);
    iterations = i + 1;
    if (!Number.isFinite(fm)) return null;
    if (fm === 0) return { t: mid, iterations, value: fm };
    if (b - a <= tolerance || mid === a || mid === b) break;
    if ((fa > 0) === (fm > 0)) {
      a = mid;
      fa = fm;
    } else {
      b = mid;
      fb = fm;
    }
  }
  return { t: mid, iterations, value: fm };
}

/** 由标量函数生成 ZeroCrossingRootLocator（二分定位，失败返回 null 回退插值） */
export function createBisectionLocator(
  f: (t: number) => number,
  options: BisectionOptions = {},
): ZeroCrossingRootLocator {
  return (t0, t1) => {
    const result = bisectZero(f, t0, t1, options);
    return result === null ? null : result.t;
  };
}

function nonNegative(value: number | undefined, label: string): number {
  const chosen = value ?? 0;
  if (!Number.isFinite(chosen) || chosen < 0) {
    throw new RangeError(`ZeroCrossingOptions.${label} 必须为非负有限数，收到 ${String(value)}`);
  }
  return chosen;
}

function signWithBand(y: number, band: number): -1 | 0 | 1 {
  if (!(Math.abs(y) > band)) return 0;
  return y > 0 ? 1 : -1;
}

/**
 * 流式过零检测器：每次 `push(t, y)` 最多输出一个事件。
 * 只维护检测所需的符号 / 端点状态，不持有或修改任何求解器状态。
 */
export class ZeroCrossingDetector {
  private readonly band: number;
  private readonly minInterval: number;
  private readonly nonFinite: 'ignore' | 'error';
  private readonly rootLocator?: ZeroCrossingRootLocator;

  private readonly eventList: ZeroCrossingEvent[] = [];
  private signState: -1 | 0 | 1 = 0;
  private lastNonZeroT: number | undefined;
  private lastNonZeroY: number | undefined;
  /** 当前零带内的首个精确 0 采样时刻（band === 0 或采样值恰为 0 时） */
  private pendingExactZeroT: number | undefined;
  private lastAcceptedT: number | undefined;
  private lastEventT: number | undefined;

  private sampleCount = 0;
  private acceptedCount = 0;
  private skippedNonFinite = 0;
  private skippedOutOfOrder = 0;
  private zeroSampleCount = 0;
  private suppressedCount = 0;

  constructor(options: ZeroCrossingOptions = {}) {
    const threshold = nonNegative(options.threshold, 'threshold');
    const hysteresis = nonNegative(options.hysteresis, 'hysteresis');
    this.band = Math.max(threshold, hysteresis);
    this.minInterval = nonNegative(options.minInterval, 'minInterval');
    this.nonFinite = options.nonFinite ?? 'ignore';
    this.rootLocator = options.rootLocator;
  }

  /** 已输出事件（只读视图） */
  get events(): readonly ZeroCrossingEvent[] {
    return this.eventList;
  }

  /** 输入单个采样；产生事件时返回该事件，否则返回 null */
  push(t: number, y: number): ZeroCrossingEvent | null {
    this.sampleCount += 1;
    if (!Number.isFinite(t) || !Number.isFinite(y)) {
      this.skippedNonFinite += 1;
      if (this.nonFinite === 'error') {
        throw new RangeError(`零检测采样非有限: t=${String(t)}, y=${String(y)}`);
      }
      return null;
    }
    if (this.lastAcceptedT !== undefined && t <= this.lastAcceptedT) {
      this.skippedOutOfOrder += 1;
      return null;
    }
    this.lastAcceptedT = t;
    this.acceptedCount += 1;

    const sign = signWithBand(y, this.band);
    if (sign === 0) {
      this.zeroSampleCount += 1;
      if (this.signState !== 0 && this.pendingExactZeroT === undefined && y === 0) {
        this.pendingExactZeroT = t;
      }
      return null;
    }

    if (this.signState === 0) {
      // 尚未建立符号（含开头连续 0）：仅记录起点，不产生事件
      this.signState = sign;
      this.lastNonZeroT = t;
      this.lastNonZeroY = y;
      this.pendingExactZeroT = undefined;
      return null;
    }

    if (sign === this.signState) {
      // 同侧继续：推进左端点，清除“触零但未穿越”的零记录
      this.lastNonZeroT = t;
      this.lastNonZeroY = y;
      this.pendingExactZeroT = undefined;
      return null;
    }

    const fromSign = this.signState;
    const t0 = this.lastNonZeroT as number;
    const y0 = this.lastNonZeroY as number;
    const t1 = t;
    const y1 = y;

    let tZero: number;
    let method: ZeroCrossingMethod;
    if (this.pendingExactZeroT !== undefined) {
      tZero = this.pendingExactZeroT;
      method = 'exact';
    } else {
      let located: number | undefined;
      if (this.rootLocator !== undefined) {
        const candidate = this.rootLocator(t0, t1, y0, y1);
        if (
          typeof candidate === 'number' &&
          Number.isFinite(candidate) &&
          candidate >= t0 &&
          candidate <= t1
        ) {
          located = candidate;
        }
      }
      if (located !== undefined) {
        tZero = located;
        method = 'bisection';
      } else {
        tZero = estimateZeroTime(t0, y0, t1, y1);
        method = 'linear';
      }
    }

    // 无论是否被去抖抑制，符号状态都必须切换，避免下一采样重复触发
    this.signState = sign;
    this.lastNonZeroT = t;
    this.lastNonZeroY = y;
    this.pendingExactZeroT = undefined;

    if (
      this.minInterval > 0 &&
      this.lastEventT !== undefined &&
      tZero - this.lastEventT < this.minInterval
    ) {
      this.suppressedCount += 1;
      return null;
    }

    const event: ZeroCrossingEvent = {
      index: this.eventList.length,
      direction: fromSign < 0 ? 'rising' : 'falling',
      t0,
      t1,
      tZero,
      y0,
      y1,
      fromSign,
      toSign: sign,
      method,
    };
    this.eventList.push(event);
    this.lastEventT = tZero;
    return event;
  }

  /** 依次输入多组采样，返回本次新增的事件 */
  pushMany(t: readonly number[], y: readonly number[]): ZeroCrossingEvent[] {
    if (t.length !== y.length) {
      throw new RangeError(`t 与 y 长度不一致: ${t.length} !== ${y.length}`);
    }
    const added: ZeroCrossingEvent[] = [];
    for (let i = 0; i < t.length; i += 1) {
      const event = this.push(t[i] as number, y[i] as number);
      if (event !== null) added.push(event);
    }
    return added;
  }

  /** 清空事件与检测状态（等价于新建一个同配置检测器） */
  reset(): void {
    this.eventList.length = 0;
    this.signState = 0;
    this.lastNonZeroT = undefined;
    this.lastNonZeroY = undefined;
    this.pendingExactZeroT = undefined;
    this.lastAcceptedT = undefined;
    this.lastEventT = undefined;
    this.sampleCount = 0;
    this.acceptedCount = 0;
    this.skippedNonFinite = 0;
    this.skippedOutOfOrder = 0;
    this.zeroSampleCount = 0;
    this.suppressedCount = 0;
  }

  /** 统计快照（不含事件本体） */
  stats(): ZeroCrossingStats {
    return {
      samples: this.sampleCount,
      acceptedSamples: this.acceptedCount,
      skippedNonFinite: this.skippedNonFinite,
      skippedOutOfOrder: this.skippedOutOfOrder,
      zeroSamples: this.zeroSampleCount,
      suppressed: this.suppressedCount,
      events: this.eventList.length,
      lastSign: this.signState,
      lastTime: this.lastAcceptedT,
    };
  }
}

export function createZeroCrossingDetector(options: ZeroCrossingOptions = {}): ZeroCrossingDetector {
  return new ZeroCrossingDetector(options);
}

/**
 * 批量分析采样序列：内部复用同一流式状态机，与逐点 push 结果逐字段一致。
 * 不修改 t / y，不重采样。
 */
export function analyzeZeroCrossings(
  t: readonly number[],
  y: readonly number[],
  options: ZeroCrossingOptions = {},
): ZeroCrossingResult {
  if (t.length !== y.length) {
    throw new RangeError(`t 与 y 长度不一致: ${t.length} !== ${y.length}`);
  }
  const detector = new ZeroCrossingDetector(options);
  detector.pushMany(t, y);
  return { events: [...detector.events], stats: detector.stats() };
}

/** 批量入口便捷函数：只返回过零事件 */
export function detectZeroCrossings(
  t: readonly number[],
  y: readonly number[],
  options: ZeroCrossingOptions = {},
): ZeroCrossingEvent[] {
  return analyzeZeroCrossings(t, y, options).events;
}

/** 逐样本序列重载：`detectZeroCrossingsSamples([{t, y}, ...])` */
export function detectZeroCrossingsSamples(
  samples: ReadonlyArray<{ readonly t: number; readonly y: number }>,
  options: ZeroCrossingOptions = {},
): ZeroCrossingEvent[] {
  const detector = new ZeroCrossingDetector(options);
  for (const sample of samples) detector.push(sample.t, sample.y);
  return [...detector.events];
}

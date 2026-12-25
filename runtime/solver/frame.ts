/**
 * T12 帧缓冲与 min/max 降采样。
 *
 * 依据：02 号文档 1.2.6「批量帧推进 / 内核侧降采样 / 前端增量绘制」、
 * 1.4.5「帧缓冲：探针数据在帧内累积，按降采样策略输出 min/max；不做每步分配」，
 * 03 号文档 2.6 的 Frame 字段级契约、3 节「实时绘图」分层。
 *
 * 设计要点：
 * 1) 帧内累积用构造期一次性预分配的 Float64Array 桶数组，`push` 内零分配、零闭包、
 *    零临时对象；帧边界 `emit` 才生成可序列化的 `Frame`（每帧一次分配）。
 * 2) 在线 min/max 包络：桶数上限为 `pixelWidth`（屏幕像素宽度）。桶满时把相邻两桶
 *    两两合并并把每桶容量翻倍，故帧列数恒 <= pixelWidth，与仿真步长 h 无关；
 *    合并取 min 的 min、max 的 max，因此任意尖峰都不会在压缩中丢失。
 * 3) `sample` 模式提供等间隔抽样（每桶取首样本），列数同样受 pixelWidth 约束。
 * 4) 滚动窗口 / 内存上限：`maxPoints` 限制内核保留的历史列总数，超限从最旧帧的
 *    最旧列开始丢弃；每个被保留的列本身就是该时间段内的 min/max 包络，故丢弃
 *    旧数据不会丢掉保留区间内的尖峰包络。
 * 5) `seq` 由缓冲自身单调推进（`startSeq` 可续接），前端按 seq 增量绘制、可识别
 *    乱序/重复。
 */
import {
  createValidator,
  formatViolations,
  type Frame,
  type FrameSignal,
  type FrameState,
  type FrameWindow,
} from '@ode/contracts';

/** minmax = min/max 包络列；sample = 等间隔抽样列（Schema 的二选一契约） */
export type DownsampleMode = 'minmax' | 'sample';

export interface FrameSignalDef {
  id: string;
  name?: string;
  unit?: string;
  group?: string;
  /** ShapeSpec；非 scalar 时按行主序展开为 name[0]…name[N-1]（R18） */
  shape?: string;
  /** 连续标量元素数；优先于 shape，缺省 1 */
  size?: number;
}

export interface FrameBufferOptions {
  /** 探针信号定义，顺序即向量式 `push` 的列顺序（跨度探针展开后按行主序排列） */
  signals: readonly FrameSignalDef[];
  /** 屏幕像素宽度：每帧最大列数，默认 800 */
  pixelWidth?: number;
  /** 滚动窗口保留的最大列数（内存上限），默认 4000 */
  maxPoints?: number;
  /** 最多缓冲的信号数，默认 16 */
  maxSignals?: number;
  /** 降采样模式，默认 minmax */
  mode?: DownsampleMode;
  /** 起始 seq（断线重连续接用），默认 0 */
  startSeq?: number;
}

export interface FrameBufferStats {
  /** 下一个将发出的 seq */
  seq: number;
  emitCount: number;
  /** 累计 push 的样本行数 */
  samples: number;
  /** 桶合并次数 */
  compactions: number;
  /** 当前帧已累积的列数 */
  columns: number;
  /** 每桶当前可容纳的样本数（合并时翻倍） */
  bucketCapacity: number;
  /** 预分配字节数，运行期恒定 */
  bufferBytes: number;
  historyFrames: number;
  historyPoints: number;
  droppedPoints: number;
  droppedFrames: number;
  nonFiniteValues: number;
  peakColumns: number;
  readonly pixelWidth: number;
  readonly maxPoints: number;
  readonly maxSignals: number;
  readonly mode: DownsampleMode;
}

export interface FrameBufferDebugBuffers {
  bucketT0: Float64Array;
  bucketT1: Float64Array;
  bucketN: Float64Array;
  signals: ReadonlyArray<{ min: Float64Array; max: Float64Array; v: Float64Array }>;
}

/** 向量式（数组/Float64Array，按展开后 signals 顺序）或按探针 id 的 record（值可为标量或行主序数组） */
export type SampleValues =
  | readonly number[]
  | Float64Array
  | Readonly<Record<string, number | readonly number[]>>;

export const DEFAULT_PIXEL_WIDTH = 800;
export const DEFAULT_MAX_POINTS = 4000;
export const DEFAULT_MAX_SIGNALS = 64;

const FRAME_VALIDATOR = createValidator('Frame');

interface SignalBuffers {
  def: FrameSignalDef;
  /** 桶内最小值 */
  min: Float64Array;
  /** 桶内最大值 */
  max: Float64Array;
  /** 桶内首样本（等间隔抽样列） */
  v: Float64Array;
}

interface SignalSource {
  /** 原始探针 id（record 取值键） */
  baseId: string;
  /** 行主序分量下标；标量恒为 0 */
  offset: number;
}

function isVectorValues(values: SampleValues): values is readonly number[] | Float64Array {
  return Array.isArray(values) || values instanceof Float64Array;
}

/** 探针定义的连续标量元素数：size 优先，其次由 ShapeSpec 推导，缺省 1 */
function signalSpan(def: FrameSignalDef): number {
  if (typeof def.size === 'number' && Number.isInteger(def.size) && def.size >= 1) return def.size;
  if (typeof def.shape === 'string' && def.shape !== 'scalar') {
    const match = /^(?:vec\[([1-9]\d*)\]|mat\[([1-9]\d*),([1-9]\d*)\])$/.exec(def.shape);
    if (match) {
      const rows = match[1] !== undefined ? Number(match[1]) : Number(match[2]);
      const cols = match[3] !== undefined ? Number(match[3]) : 1;
      if (Number.isSafeInteger(rows) && Number.isSafeInteger(cols) && rows * cols >= 1) {
        return rows * cols;
      }
    }
  }
  return 1;
}

/** R18：把跨度探针按行主序展开为 name[0]…name[N-1]；标量探针保持原 id/name 不变 */
function expandSignalDefs(defs: readonly FrameSignalDef[], maxSignals: number): {
  emitted: FrameSignalDef[];
  sources: SignalSource[];
} {
  const emitted: FrameSignalDef[] = [];
  const sources: SignalSource[] = [];
  for (const def of defs) {
    const span = signalSpan(def);
    for (let k = 0; k < span && emitted.length < maxSignals; k += 1) {
      if (span === 1) {
        emitted.push({
          id: def.id,
          ...(def.name !== undefined ? { name: def.name } : {}),
          ...(def.unit !== undefined ? { unit: def.unit } : {}),
          ...(def.group !== undefined ? { group: def.group } : {}),
        });
      } else {
        const display = def.name ?? def.id;
        emitted.push({
          id: `${def.id}[${k}]`,
          name: `${display}[${k}]`,
          ...(def.unit !== undefined ? { unit: def.unit } : {}),
          ...(def.group !== undefined ? { group: def.group } : {}),
        });
      }
      sources.push({ baseId: def.id, offset: k });
    }
    if (emitted.length >= maxSignals) break;
  }
  return { emitted, sources };
}

function positiveInt(value: number | undefined, fallback: number, label: string): number {
  const chosen = value ?? fallback;
  if (!Number.isInteger(chosen) || chosen < 1) {
    throw new RangeError(`${label} must be a positive integer, got ${String(chosen)}`);
  }
  return chosen;
}

/**
 * 帧缓冲：有状态对象（属于 SolverRuntime 私有缓冲），但 `emit` 产出的 Frame 是纯数据，
 * 通过冻结契约的 `createValidator('Frame')` 字段级校验。
 */
export class FrameBuffer {
  readonly pixelWidth: number;
  readonly maxPoints: number;
  readonly maxSignals: number;
  readonly mode: DownsampleMode;
  readonly window: FrameWindow;

  private readonly validator = FRAME_VALIDATOR;
  private readonly signalDefs: FrameSignalDef[];
  private readonly signalSources: SignalSource[];
  private readonly signals: SignalBuffers[];
  private readonly bucketT0: Float64Array;
  private readonly bucketT1: Float64Array;
  private readonly bucketN: Float64Array;
  private readonly bufferBytes: number;

  /** 当前帧活跃桶数 */
  private count = 0;
  /** 每个桶可容纳的样本数；合桶时翻倍 */
  private capacity = 1;
  private nextSeq: number;
  private lastT1 = 0;
  private readonly history: Frame[] = [];
  private historyPoints = 0;

  private emitCount = 0;
  private samples = 0;
  private compactions = 0;
  private droppedPoints = 0;
  private droppedFrames = 0;
  private nonFiniteValues = 0;
  private peakColumns = 0;

  constructor(options: FrameBufferOptions) {
    this.pixelWidth = positiveInt(options.pixelWidth, DEFAULT_PIXEL_WIDTH, 'pixelWidth');
    this.maxPoints = positiveInt(options.maxPoints, DEFAULT_MAX_POINTS, 'maxPoints');
    this.maxSignals = positiveInt(options.maxSignals, DEFAULT_MAX_SIGNALS, 'maxSignals');
    this.mode = options.mode ?? 'minmax';
    if (this.mode !== 'minmax' && this.mode !== 'sample') {
      throw new RangeError(`mode must be 'minmax' or 'sample', got ${String(options.mode)}`);
    }
    const startSeq = options.startSeq ?? 0;
    if (!Number.isInteger(startSeq) || startSeq < 0) {
      throw new RangeError(`startSeq must be a non-negative integer, got ${String(startSeq)}`);
    }
    this.nextSeq = startSeq;
    this.window = { maxSignals: this.maxSignals, maxPoints: this.maxPoints };

    const { emitted, sources } = expandSignalDefs(options.signals, this.maxSignals);
    this.signalDefs = emitted;
    this.signalSources = sources;
    this.signals = this.signalDefs.map((def) => ({
      def,
      min: new Float64Array(this.pixelWidth),
      max: new Float64Array(this.pixelWidth),
      v: new Float64Array(this.pixelWidth),
    }));
    this.bucketT0 = new Float64Array(this.pixelWidth);
    this.bucketT1 = new Float64Array(this.pixelWidth);
    this.bucketN = new Float64Array(this.pixelWidth);
    this.bufferBytes =
      3 * this.pixelWidth * Float64Array.BYTES_PER_ELEMENT * (this.signals.length + 1);
  }

  /** 单行样本累积：无分配、无闭包；values 可用复用的 Float64Array/数组或按 id 的 record */
  push(t: number, values: SampleValues): void {
    if (!Number.isFinite(t)) {
      throw new RangeError('frame push: t must be a finite number');
    }
    this.samples++;
    const vector = isVectorValues(values);
    if (this.count > 0 && this.bucketN[this.count - 1] < this.capacity) {
      this.addToBucket(this.count - 1, t, values, vector);
      return;
    }
    if (this.count === this.pixelWidth) {
      this.compact();
    }
    this.newBucket(this.count, t, values, vector);
  }

  /**
   * 帧边界：生成一帧并清空累积区（缓冲复用）。`seq` 单调 +1；
   * 每帧输出通过 `createValidator('Frame')` 校验后才进入滚动窗口。
   */
  emit(state: FrameState = 'running'): Frame {
    const columns = this.count;
    const t: number[] = new Array<number>(columns);
    for (let i = 0; i < columns; i++) t[i] = this.bucketT1[i];

    const signals: FrameSignal[] = new Array<FrameSignal>(this.signals.length);
    for (let s = 0; s < this.signals.length; s++) {
      const buf = this.signals[s];
      const meta: FrameSignal = { id: buf.def.id, t };
      if (buf.def.name !== undefined) meta.name = buf.def.name;
      if (buf.def.group !== undefined) meta.group = buf.def.group;
      if (buf.def.unit !== undefined) meta.unit = buf.def.unit;
      if (this.mode === 'minmax') {
        const min = new Array<number>(columns);
        const max = new Array<number>(columns);
        for (let i = 0; i < columns; i++) {
          min[i] = buf.min[i];
          max[i] = buf.max[i];
        }
        meta.min = min;
        meta.max = max;
      } else {
        const v = new Array<number>(columns);
        for (let i = 0; i < columns; i++) v[i] = buf.v[i];
        meta.v = v;
      }
      signals[s] = meta;
    }

    const t0 = columns > 0 ? this.bucketT0[0] : this.lastT1;
    const t1 = columns > 0 ? this.bucketT1[columns - 1] : this.lastT1;
    if (columns > 0) this.lastT1 = t1;
    const frame: Frame = {
      kind: 'frame',
      seq: this.nextSeq,
      t0,
      t1,
      signals,
      state,
      window: { ...this.window },
    };
    const report = this.validator(frame);
    if (!report.valid) {
      throw new Error(`frame emit: invalid Frame\n${formatViolations(report).join('\n')}`);
    }
    this.nextSeq++;
    this.emitCount++;
    if (columns > this.peakColumns) this.peakColumns = columns;

    // 清空累积区，但保留所有预分配缓冲，供下一帧直接复用。
    this.count = 0;
    this.capacity = 1;
    this.appendHistory(frame);
    return frame;
  }

  /** 滚动窗口内保留的帧（可能被就地裁掉最旧列）；只读视图 */
  getHistoryFrames(): readonly Frame[] {
    return this.history;
  }

  /** 丢弃当前帧尚未发出的累积数据（不改变 seq 与历史窗口） */
  reset(): void {
    this.count = 0;
    this.capacity = 1;
  }

  /** 清空滚动窗口历史，不动 seq 与预分配缓冲 */
  clearHistory(): void {
    this.history.length = 0;
    this.historyPoints = 0;
  }

  stats(): FrameBufferStats {
    return {
      seq: this.nextSeq,
      emitCount: this.emitCount,
      samples: this.samples,
      compactions: this.compactions,
      columns: this.count,
      bucketCapacity: this.capacity,
      bufferBytes: this.bufferBytes,
      historyFrames: this.history.length,
      historyPoints: this.historyPoints,
      droppedPoints: this.droppedPoints,
      droppedFrames: this.droppedFrames,
      nonFiniteValues: this.nonFiniteValues,
      peakColumns: this.peakColumns,
      pixelWidth: this.pixelWidth,
      maxPoints: this.maxPoints,
      maxSignals: this.maxSignals,
      mode: this.mode,
    };
  }

  /** 自检用：返回预分配缓冲的引用，验证长跑中身份不变（零每步分配） */
  debugBuffers(): FrameBufferDebugBuffers {
    return {
      bucketT0: this.bucketT0,
      bucketT1: this.bucketT1,
      bucketN: this.bucketN,
      signals: this.signals.map((s) => ({ min: s.min, max: s.max, v: s.v })),
    };
  }

  private read(values: SampleValues, vector: boolean, s: number): number {
    let raw: unknown;
    if (vector) {
      raw = (values as readonly number[])[s];
    } else {
      const source = this.signalSources[s];
      const record = values as Readonly<Record<string, number | readonly number[]>>;
      const entry = record[source.baseId];
      raw = Array.isArray(entry) ? entry[source.offset] : source.offset === 0 ? entry : undefined;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    // 非有限值会破坏 JSON 数值列契约：记为诊断并归零，保证帧始终通过 Schema。
    this.nonFiniteValues++;
    return 0;
  }

  private addToBucket(i: number, t: number, values: SampleValues, vector: boolean): void {
    this.bucketN[i]++;
    this.bucketT1[i] = t;
    for (let s = 0; s < this.signals.length; s++) {
      const buf = this.signals[s];
      const value = this.read(values, vector, s);
      if (value < buf.min[i]) buf.min[i] = value;
      if (value > buf.max[i]) buf.max[i] = value;
      // v[i] 保留桶内首样本，等间隔抽样只取一个代表值。
    }
  }

  private newBucket(i: number, t: number, values: SampleValues, vector: boolean): void {
    this.bucketT0[i] = t;
    this.bucketT1[i] = t;
    this.bucketN[i] = 1;
    for (let s = 0; s < this.signals.length; s++) {
      const buf = this.signals[s];
      const value = this.read(values, vector, s);
      buf.min[i] = value;
      buf.max[i] = value;
      buf.v[i] = value;
    }
    this.count = i + 1;
  }

  /**
   * 相邻桶两两合并、每桶容量翻倍：桶数减半后可继续接纳新样本。
   * 合并保持时间顺序与区间连续性，min/max 取并集极值，故尖峰不被平滑掉。
   */
  private compact(): void {
    const half = Math.ceil(this.count / 2);
    for (let i = 0; i < half; i++) {
      const a = 2 * i;
      const b = a + 1;
      if (b < this.count) {
        this.bucketN[a] += this.bucketN[b];
        this.bucketT1[a] = this.bucketT1[b];
        for (let s = 0; s < this.signals.length; s++) {
          const buf = this.signals[s];
          if (buf.min[b] < buf.min[a]) buf.min[a] = buf.min[b];
          if (buf.max[b] > buf.max[a]) buf.max[a] = buf.max[b];
        }
      }
      if (i !== a) {
        // i < a，向前拷贝不会覆盖后续迭代仍要读取的源桶。
        this.bucketT0[i] = this.bucketT0[a];
        this.bucketT1[i] = this.bucketT1[a];
        this.bucketN[i] = this.bucketN[a];
        for (let s = 0; s < this.signals.length; s++) {
          const buf = this.signals[s];
          buf.min[i] = buf.min[a];
          buf.max[i] = buf.max[a];
          buf.v[i] = buf.v[a];
        }
      }
    }
    this.capacity *= 2;
    this.count = half;
    this.compactions++;
  }

  /** 溢出时从最旧帧的最旧列开始丢弃；保留列仍是完整的 min/max 包络列 */
  private appendHistory(frame: Frame): void {
    this.history.push(frame);
    this.historyPoints += frameColumnCount(frame);
    while (this.historyPoints > this.maxPoints && this.history.length > 0) {
      const oldest = this.history[0];
      const cols = frameColumnCount(oldest);
      const drop = Math.min(this.historyPoints - this.maxPoints, cols);
      if (cols === 0 || drop >= cols) {
        this.history.shift();
        this.historyPoints -= cols;
        this.droppedPoints += cols;
        this.droppedFrames++;
      } else {
        // 就地 splice，不额外分配数组。
        const first = oldest.signals[0];
        if (first?.t) first.t.splice(0, drop);
        for (const signal of oldest.signals) {
          if (signal.t && signal.t !== first?.t) signal.t.splice(0, drop);
          signal.v?.splice(0, drop);
          signal.min?.splice(0, drop);
          signal.max?.splice(0, drop);
        }
        this.historyPoints -= drop;
        this.droppedPoints += drop;
      }
    }
  }
}

/** 帧列数（各信号列长度一致时取首个信号的 t 长度） */
export function frameColumnCount(frame: Frame): number {
  return frame.signals[0]?.t?.length ?? 0;
}

/** 工厂：便于 SolverRuntime 以 `createFrameBuffer(...)` 注入构造 */
export function createFrameBuffer(options: FrameBufferOptions): FrameBuffer {
  return new FrameBuffer(options);
}

/**
 * 列存储：示波器的滚动窗口或全量保留。
 *
 * - RollingColumn：一次性分配的 Float64Array 环形缓冲，长跑不增长堆占用；
 * - GrowableColumn：分块 Float64Array，只追加不覆盖，用于「保留直到下一次运行」；
 * - 追加后按「点数上限」与「仿真时间跨度」裁掉窗口外的点（retainAll 时跳过）；
 * - 列的数值只来自 Frame.signals，不重采样、不插值、不推导、不仿真。
 */
import type {
  AlignedData,
  AppendResult,
  FrameSignal,
  SignalMode,
} from './types';

/** 列存储的公共形状：定容环形列与可增长分块列同构，便于 RollingSignal 选择策略。 */
export interface SignalColumn {
  readonly length: number;
  readonly limit: number;
  overwritten: number;
  at(index: number): number;
  push(value: number): void;
  dropFront(count: number): void;
  toArray(): number[];
  clear(): void;
}

/** 定容环形列：push 覆盖最旧元素；toArray 返回有界快照供 uPlot 使用。 */
export class RollingColumn implements SignalColumn {
  private readonly buf: Float64Array;
  private readonly capacity: number;
  private head = 0;
  private size = 0;
  /** 环形缓冲满后被覆盖（等价于窗口外丢弃）的点数，用于长跑内存观测 */
  overwritten = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this.buf = new Float64Array(this.capacity);
  }

  get length(): number {
    return this.size;
  }

  get limit(): number {
    return this.capacity;
  }

  at(index: number): number {
    if (index < 0 || index >= this.size) return Number.NaN;
    return this.buf[(this.head + index) % this.capacity];
  }

  push(value: number): void {
    if (this.size === this.capacity) {
      this.buf[this.head] = value;
      this.head = (this.head + 1) % this.capacity;
      this.overwritten += 1;
      return;
    }
    this.buf[(this.head + this.size) % this.capacity] = value;
    this.size += 1;
  }

  dropFront(count: number): void {
    const n = Math.min(Math.max(0, Math.floor(count)), this.size);
    this.head = (this.head + n) % this.capacity;
    this.size -= n;
  }

  toArray(): number[] {
    const out = new Array<number>(this.size);
    for (let i = 0; i < this.size; i += 1) {
      out[i] = this.buf[(this.head + i) % this.capacity];
    }
    return out;
  }

  clear(): void {
    this.head = 0;
    this.size = 0;
  }
}

/** 分块大小：兼顾小帧追加与大批量 toArray 的拷贝成本。 */
const CHUNK_SIZE = 1024;

/**
 * 可增长分块列：push 永不覆盖旧值，按块追加分配 Float64Array。
 * 与 RollingColumn 同接口，但 limit 为无穷、overwritten 恒为 0；
 * dropFront 保留在接口内以兼容调用方，retainAll 模式下不会自行调用。
 */
export class GrowableColumn implements SignalColumn {
  private chunks: Float64Array[] = [];
  private head = 0;
  private size = 0;
  /** 全量保留模式下永不覆盖，恒为 0 */
  overwritten = 0;

  get length(): number {
    return this.size;
  }

  get limit(): number {
    return Number.POSITIVE_INFINITY;
  }

  at(index: number): number {
    if (index < 0 || index >= this.size) return Number.NaN;
    const pos = this.head + index;
    return this.chunks[Math.floor(pos / CHUNK_SIZE)][pos % CHUNK_SIZE];
  }

  push(value: number): void {
    const pos = this.head + this.size;
    const chunkIndex = Math.floor(pos / CHUNK_SIZE);
    if (chunkIndex >= this.chunks.length) this.chunks.push(new Float64Array(CHUNK_SIZE));
    this.chunks[chunkIndex][pos % CHUNK_SIZE] = value;
    this.size += 1;
  }

  dropFront(count: number): void {
    const n = Math.min(Math.max(0, Math.floor(count)), this.size);
    if (n === 0) return;
    this.head += n;
    this.size -= n;
    const wholeChunks = Math.floor(this.head / CHUNK_SIZE);
    if (wholeChunks > 0) {
      this.chunks.splice(0, wholeChunks);
      this.head -= wholeChunks * CHUNK_SIZE;
    }
  }

  toArray(): number[] {
    const out = new Array<number>(this.size);
    let chunkIndex = Math.floor(this.head / CHUNK_SIZE);
    let offset = this.head % CHUNK_SIZE;
    let written = 0;
    while (written < this.size) {
      const chunk = this.chunks[chunkIndex];
      const take = Math.min(CHUNK_SIZE - offset, this.size - written);
      for (let i = 0; i < take; i += 1) out[written + i] = chunk[offset + i];
      written += take;
      chunkIndex += 1;
      offset = 0;
    }
    return out;
  }

  clear(): void {
    this.chunks = [];
    this.head = 0;
    this.size = 0;
  }
}

function modeOf(signal: FrameSignal): SignalMode | undefined {
  if (Array.isArray(signal.v)) return 'value';
  if (Array.isArray(signal.min) && Array.isArray(signal.max)) return 'envelope';
  return undefined;
}

/** 一条曲线的所有列（同一 x 轴，列间严格等长）。 */
export class RollingSignal {
  readonly id: string;
  readonly mode: SignalMode;
  private columns: SignalColumn[];
  private readonly retainAll: boolean;
  private maxPoints: number;
  private windowSpan: number;
  private explicitDrops = 0;

  constructor(
    id: string,
    mode: SignalMode,
    maxPoints: number,
    windowSpan = 0,
    retainAll = false,
  ) {
    this.id = id;
    this.mode = mode;
    this.retainAll = retainAll;
    this.maxPoints = Math.max(1, Math.floor(maxPoints));
    this.windowSpan = Math.max(0, windowSpan);
    this.columns = this.makeColumns();
  }

  private makeColumns(): SignalColumn[] {
    const count = this.mode === 'envelope' ? 3 : 2;
    return Array.from(
      { length: count },
      () => (this.retainAll ? new GrowableColumn() : new RollingColumn(this.maxPoints)),
    );
  }

  get points(): number {
    return this.columns[0].length;
  }

  get capacity(): number {
    return this.retainAll ? Number.POSITIVE_INFINITY : this.maxPoints;
  }

  /** 被滚动窗口丢弃的点数（显式裁剪 + 环形覆盖）；全量保留时恒为 0 */
  get droppedPoints(): number {
    if (this.retainAll) return 0;
    return this.explicitDrops + this.columns[0].overwritten;
  }

  /** 内核帧携带的窗口策略元数据；只在显示层收紧上限，不改动任何采样值。 */
  setLimits(maxPoints: number, windowSpan: number): void {
    // 全量保留：不得重建定容列、不得裁剪已有数据
    if (this.retainAll) return;
    const nextPoints = Math.max(1, Math.floor(maxPoints));
    this.windowSpan = Math.max(0, windowSpan);
    if (nextPoints !== this.maxPoints) {
      const snapshot = this.data();
      const oldOverwritten = this.columns[0].overwritten;
      this.maxPoints = nextPoints;
      this.columns = this.makeColumns();
      const keep = Math.min(snapshot[0].length, this.maxPoints);
      const offset = snapshot[0].length - keep;
      this.explicitDrops += oldOverwritten + offset;
      for (let c = 0; c < snapshot.length; c += 1) {
        for (let i = offset; i < snapshot[0].length; i += 1) {
          this.columns[c].push(snapshot[c][i]);
        }
      }
    }
    this.trim();
  }

  /** 追加一帧内该信号的列；严格校验契约形状，不补齐、不推导缺失值。 */
  append(signal: FrameSignal): AppendResult {
    const t = signal.t;
    if (!Array.isArray(t)) return { appended: 0, rejected: 'missing-t' };
    const mode = modeOf(signal);
    if (!mode || mode !== this.mode) {
      return { appended: 0, rejected: mode ? 'mode-mismatch' : 'missing-columns' };
    }
    const ys = mode === 'value' ? [signal.v as number[]] : [signal.min as number[], signal.max as number[]];
    if (ys.some((col) => col.length !== t.length)) {
      return { appended: 0, rejected: 'column-length' };
    }
    for (let i = 0; i < t.length; i += 1) {
      this.columns[0].push(t[i]);
      for (let c = 0; c < ys.length; c += 1) this.columns[c + 1].push(ys[c][i]);
    }
    this.trim();
    return { appended: t.length };
  }

  /** 丢弃滚动窗口外的点：先按点数上限，再按时间跨度；全量保留时直接跳过。 */
  private trim(): void {
    if (this.retainAll) return;
    if (this.columns[0].length > this.maxPoints) {
      const drop = this.columns[0].length - this.maxPoints;
      for (const col of this.columns) col.dropFront(drop);
      this.explicitDrops += drop;
    }
    if (this.windowSpan > 0) {
      const x = this.columns[0];
      const cut = x.at(x.length - 1) - this.windowSpan;
      let drop = 0;
      while (drop < x.length && x.at(drop) < cut) drop += 1;
      if (drop > 0) {
        for (const col of this.columns) col.dropFront(drop);
        this.explicitDrops += drop;
      }
    }
  }

  /** uPlot 对齐数据：value => [t, v]；envelope => [t, min, max]，包络两列保留尖峰。 */
  data(): AlignedData {
    const out = this.columns.map((col) => col.toArray());
    return out as AlignedData;
  }

  firstT(): number | undefined {
    return this.points > 0 ? this.columns[0].at(0) : undefined;
  }

  lastT(): number | undefined {
    return this.points > 0 ? this.columns[0].at(this.points - 1) : undefined;
  }

  clear(): void {
    for (const col of this.columns) col.clear();
  }
}

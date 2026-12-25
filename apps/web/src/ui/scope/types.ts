/**
 * T21 示波器本地类型。
 *
 * 只依赖 T00 冻结契约（且仅 `import type`）；不 import 同波次其他卡的实现。
 * 帧数据由调用方注入（T24 才会接 T12 的真实帧缓冲 / T22 的帧通道）。
 */
import type { FrameSignal, FrameWindow, Semantic } from '@ode/contracts';

/** uPlot 的 AlignedData 子集：第一列是 x(t)，其后是与 x 等长的 y 列。 */
export type AlignedData = [number[], ...number[][]];

/**
 * FrameSignal 的两种列形状：
 * - `value`：t[] + v[]（等间隔抽样）
 * - `envelope`：t[] + min[] + max[]（内核侧降采样包络，尖峰不丢失）
 */
export type SignalMode = 'value' | 'envelope';

/**
 * 绘制适配器：与 uPlot 实例的 `setData` / `setSeries` / `destroy` 同构，
 * 便于 node 环境用 mock 适配器测试，浏览器环境用 `uPlotAdapter.ts`。
 */
export interface ScopeAdapter {
  setData(data: AlignedData, resetScales?: boolean): void;
  setSeriesShown?(seriesIdx: number, show: boolean): void;
  destroy?(): void;
}

export type ScopeAdapterFactory = (signalId: string, mode: SignalMode) => ScopeAdapter;

export interface ScopeOptions {
  createAdapter: ScopeAdapterFactory;
  /** 每条曲线保留的最大点数（滚动窗口，按点数）。默认 4096 */
  maxPoints?: number;
  /**
   * 保留全部绘图数据直到下一次运行（reset）。
   * true 时使用可增长列存储，忽略点数/时间跨度的滚动裁剪；默认 false 保持既有有界窗口行为。
   */
  retainAll?: boolean;
  /** 滚动窗口的仿真时间跨度；0 / 缺省表示不按时间裁剪。不能由前端推导，只能配置 */
  windowSpan?: number;
  /** 同时显示的曲线数上限，防止帧内任意 id 无界增长。默认 32 */
  maxSignals?: number;
  /** seq 乱序重排缓冲的帧数上限。默认 16 */
  maxPendingFrames?: number;
  /** 起始 seq（默认 -1，即接受第一个 seq>=0 的帧） */
  startSeq?: number;
  /** 追加帧后是否重置 uPlot 比例尺，默认 false */
  resetScales?: boolean;
}

/** 由 `semantic.config.probes` 映射出的探针描述，不产生任何新信号。 */
export interface ProbeDescriptor {
  /** 规范 id：probe.id ?? probe.name */
  id: string;
  label: string;
  /** probe.signal，指向 semantic.lines[].id */
  lineId?: string;
  /** 规范曲线 id 覆盖（观测器块用块 ID 作为帧信号 id） */
  seriesId?: string;
  /** 结果展示分组（缺省「默认」） */
  group?: string;
  enabled: boolean;
  /** 向量/矩阵探针的元素个数（>1 时波形树展示元素层）；缺省/1 表示标量 */
  size?: number;
  /** 形状文本（如 vec[3] / mat[2,2]），仅用于展示与元素数推导 */
  shape?: string;
}

/** 由 `semantic.lines[].id` 映射出的可选信号。 */
export interface LineDescriptor {
  id: string;
}

export interface SignalCatalog {
  probes: ProbeDescriptor[];
  lines: LineDescriptor[];
}

/** 帧信号 id → 规范曲线 id 的解析结果。 */
export interface SignalResolution {
  id: string;
  origin: 'probe' | 'line';
}

/** 曲线裁剪/追加的拒绝原因（只做协议校验，不做语义推导）。 */
export type AppendReject =
  | 'missing-t'
  | 'missing-columns'
  | 'column-length'
  | 'mode-mismatch';

export interface AppendResult {
  appended: number;
  rejected?: AppendReject;
}

export interface SeriesSnapshot {
  id: string;
  mode: SignalMode;
  points: number;
  firstT?: number;
  lastT?: number;
}

/** 验收观测点：长跑内存、帧率/步长解耦、seq 处理、无前端语义计算。 */
export interface ScopeSnapshot {
  lastSeq: number;
  pendingFrames: number;
  appliedFrames: number;
  duplicateFrames: number;
  staleFrames: number;
  gapFrames: number;
  skippedSignals: number;
  droppedPoints: number;
  adapterCalls: number;
  visibleIds: string[];
  series: SeriesSnapshot[];
}

export type { FrameSignal, FrameWindow, Semantic };

/**
 * T21 示波器控制器：uPlot 追加 Frame.signals，按 seq 增量绘制。
 *
 * 数据流：Frame -> FrameSequencer（seq 有序/去重）-> RollingSignal（有界滚动窗口）
 *       -> ScopeAdapter.setData（uPlot 语义）。
 * 前端无语义计算：曲线的 id 只来自 semantic 契约，采样值只来自帧列；
 * 不重采样、不插值、不推导、不仿真，也不读取 solverConfig 的步长。
 */
import type { Frame, FrameWindow } from '@ode/contracts';
import { RollingSignal } from './rolling';
import { FrameSequencer } from './sequencer';
import {
  buildAliasMap,
  buildSignalCatalog,
  catalogIds,
  enabledProbeIds,
  probeElementIds,
  probeSeriesId,
  probeSize,
} from './signals';
import type {
  ScopeAdapter,
  ScopeOptions,
  ScopeSnapshot,
  Semantic,
  SignalCatalog,
  SignalMode,
  SignalResolution,
} from './types';

const DEFAULT_MAX_POINTS = 4096;
const DEFAULT_MAX_SIGNALS = 256;
const DEFAULT_MAX_PENDING_FRAMES = 16;

interface SeriesSlot {
  signal: RollingSignal;
  adapter: ScopeAdapter;
}

export class ScopeController {
  private readonly createAdapter: ScopeControllerOptions['createAdapter'];
  private readonly baseMaxPoints: number;
  private readonly baseMaxSignals: number;
  private readonly windowSpan: number;
  private readonly resetScales: boolean;
  private readonly retainAll: boolean;
  private readonly sequencer: FrameSequencer;

  private semantic: Semantic | undefined;
  private catalog: SignalCatalog = { probes: [], lines: [] };
  private aliases = new Map<string, SignalResolution>();
  private probeBaseIds = new Set<string>();
  /** 帧信号动态发现的向量/矩阵元素数（key 为探针规范基 id） */
  private discoveredSizes = new Map<string, number>();
  private selection = new Set<string>();
  private readonly slots = new Map<string, SeriesSlot>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  private effectiveMaxPoints: number;
  private effectiveMaxSignals: number;
  private adapterCallsValue = 0;
  private skippedSignalsValue = 0;

  constructor(options: ScopeControllerOptions) {
    this.createAdapter = options.createAdapter;
    this.baseMaxPoints = Math.max(1, Math.floor(options.maxPoints ?? DEFAULT_MAX_POINTS));
    this.baseMaxSignals = Math.max(1, Math.floor(options.maxSignals ?? DEFAULT_MAX_SIGNALS));
    this.windowSpan = Math.max(0, options.windowSpan ?? 0);
    this.resetScales = options.resetScales ?? false;
    this.retainAll = options.retainAll ?? false;
    this.effectiveMaxPoints = this.baseMaxPoints;
    this.effectiveMaxSignals = this.baseMaxSignals;
    this.sequencer = new FrameSequencer({
      startSeq: options.startSeq,
      maxPendingFrames: options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES,
    });
  }

  /** 数据变更订阅：每批帧提交、reset 或重新绑定后通知绘制层读取最新列。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 单调递增的修订号，供 useSyncExternalStore 作为快照。 */
  getRevision(): number {
    return this.revision;
  }

  private notify(): void {
    this.revision += 1;
    for (const listener of [...this.listeners]) listener();
  }

  /** 绑定语义：探针开关与可选信号以 semantic 为唯一来源。 */
  configure(semantic: Semantic): SignalCatalog {
    this.semantic = semantic;
    // 视图类变更也会触发 configure；仅淘汰已被语义静态形状覆盖的动态发现
    const staticSizes = new Map(
      buildSignalCatalog(semantic).probes.map((probe) => [probeSeriesId(probe), probeSize(probe)]),
    );
    for (const [id, size] of this.discoveredSizes) {
      if ((staticSizes.get(id) ?? 0) >= size) this.discoveredSizes.delete(id);
    }
    this.rebuildCatalog();
    const allowed = new Set(catalogIds(this.catalog));
    this.selection = new Set(enabledProbeIds(this.catalog));
    for (const id of [...this.slots.keys()]) {
      if (!allowed.has(id)) {
        this.destroySlot(id);
      }
    }
    this.applyVisibility();
    this.notify();
    return this.catalog;
  }

  /** 按语义重新构造目录，并合并运行期从帧信号发现的向量/矩阵元素数。 */
  private rebuildCatalog(): void {
    const base = this.semantic ? buildSignalCatalog(this.semantic) : { probes: [], lines: [] };
    this.catalog = {
      ...base,
      probes: base.probes.map((probe) => {
        const discovered = this.discoveredSizes.get(probeSeriesId(probe));
        if (discovered === undefined || probeSize(probe) >= discovered) return probe;
        return { ...probe, size: discovered };
      }),
    };
    this.aliases = buildAliasMap(this.catalog);
    this.probeBaseIds = new Set(this.catalog.probes.map(probeSeriesId));
  }

  /** 语义未声明形状时，按内核展平的 `base[k]` 帧信号补齐元素层。 */
  private ensureElementSize(baseId: string, count: number): boolean {
    const probe = this.catalog.probes.find((item) => probeSeriesId(item) === baseId);
    if (!probe || probeSize(probe) >= count) return false;
    const previousIds = new Set(probeElementIds(probe));
    this.discoveredSizes.set(baseId, count);
    this.rebuildCatalog();
    const updated = this.catalog.probes.find((item) => probeSeriesId(item) === baseId);
    if (updated?.enabled) {
      for (const id of probeElementIds(updated)) {
        if (!previousIds.has(id)) this.selection.add(id);
      }
    }
    const allowed = new Set(catalogIds(this.catalog));
    for (const id of [...this.slots.keys()]) {
      if (!allowed.has(id)) this.destroySlot(id);
    }
    this.applyVisibility();
    return true;
  }

  getCatalog(): SignalCatalog {
    return this.catalog;
  }

  /** 探针开关：只允许目录内的 probe.id / probe.name；向量探针切换其全部元素。 */
  setProbeEnabled(probeId: string, enabled: boolean): boolean {
    const probe = this.catalog.probes.find(
      (item) => item.id === probeId || item.label === probeId,
    );
    if (!probe) return false;
    for (const id of probeElementIds(probe)) {
      if (enabled) this.selection.add(id);
      else this.selection.delete(id);
    }
    this.applyVisibility();
    return true;
  }

  /** 目录中的分组列表（按出现顺序去重）。 */
  getGroups(): string[] {
    const groups: string[] = [];
    for (const probe of this.catalog.probes) {
      const group = probe.group ?? '默认';
      if (!groups.includes(group)) groups.push(group);
    }
    return groups;
  }

  /** 分组内全部观测信号（含向量/矩阵元素曲线 id）。 */
  groupSeriesIds(group: string): string[] {
    return this.catalog.probes
      .filter((probe) => (probe.group ?? '默认') === group)
      .flatMap(probeElementIds);
  }

  /** 分组选择：一键显示/隐藏该组全部观测信号；不改变已采集数据。 */
  setGroupEnabled(group: string, enabled: boolean): boolean {
    const ids = this.groupSeriesIds(group);
    if (ids.length === 0) return false;
    for (const id of ids) {
      if (enabled) this.selection.add(id);
      else this.selection.delete(id);
    }
    this.applyVisibility();
    return true;
  }

  /** 某曲线当前是否可见。 */
  isSelected(id: string): boolean {
    return this.selection.has(this.aliases.get(id)?.id ?? id);
  }

  /** 信号选择：只接受目录内的规范 id（或其别名），未知 id 忽略。 */
  selectSignals(ids: readonly string[]): string[] {
    const allowed = new Set(catalogIds(this.catalog));
    const normalized = ids.flatMap((id) => {
      const resolved = this.aliases.get(id)?.id ?? id;
      const probe = this.catalog.probes.find((item) => probeSeriesId(item) === resolved);
      return probe ? probeElementIds(probe) : [resolved];
    });
    this.selection = new Set(normalized.filter((id) => allowed.has(id)));
    this.applyVisibility();
    return [...this.selection];
  }

  /** 帧入口；返回本次实际提交的帧 seq 列表（便于 T24 接线与调试）。 */
  onFrame(frame: Frame): number[] {
    const ready = this.sequencer.push(frame);
    if (ready.length === 0) return [];
    for (const item of ready) {
      this.applyWindowPolicy(item.window);
      for (const signal of item.signals ?? []) {
        let resolution = this.aliases.get(signal.id);
        if (!resolution) {
          // 内核将向量/矩阵探针展开为 `base[k]`；语义未声明形状时按实际帧信号补齐元素层
          const elementMatch = /^(.+)\[(\d+)\]$/.exec(signal.id);
          const baseId = elementMatch?.[1];
          if (baseId && this.probeBaseIds.has(baseId)) {
            this.ensureElementSize(baseId, Number(elementMatch[2]) + 1);
            resolution = this.aliases.get(signal.id);
          }
        }
        if (!resolution) {
          this.skippedSignalsValue += 1;
          continue;
        }
        const mode: SignalMode | undefined = Array.isArray(signal.v)
          ? 'value'
          : Array.isArray(signal.min) && Array.isArray(signal.max)
            ? 'envelope'
            : undefined;
        if (!mode) {
          this.skippedSignalsValue += 1;
          continue;
        }
        let slot = this.slots.get(resolution.id);
        let created = false;
        if (!slot) {
          if (this.slots.size >= this.effectiveMaxSignals) {
            this.skippedSignalsValue += 1;
            continue;
          }
          const rolling = new RollingSignal(
            resolution.id,
            mode,
            this.effectiveMaxPoints,
            this.retainAll ? 0 : this.windowSpan,
            this.retainAll,
          );
          slot = { signal: rolling, adapter: this.createAdapter(resolution.id, mode) };
          this.slots.set(resolution.id, slot);
          created = true;
        }
        if (slot.signal.mode !== mode) {
          this.skippedSignalsValue += 1;
          continue;
        }
        // 数据采集与绘制选择解耦：无论曲线是否显示都追加到数据列。
        const result = slot.signal.append(signal);
        if (result.appended === 0) {
          // 无效帧列不创建绘制适配器（无补点、无推导）
          if (created && slot.signal.points === 0) this.destroySlot(resolution.id);
          this.skippedSignalsValue += 1;
          continue;
        }
        const visible = this.selection.has(resolution.id);
        if (created) this.setAdapterShown(slot, visible);
        // 仅可见曲线触发旧绘制适配器；隐藏曲线的数据已保留在列存储中。
        if (visible) {
          slot.adapter.setData(slot.signal.data(), this.resetScales);
          this.adapterCallsValue += 1;
        }
      }
    }
    this.notify();
    return ready.map((item) => item.seq);
  }

  /** 只读观测点，用于验收长跑内存稳定与 seq 处理。 */
  snapshot(): ScopeSnapshot {
    let droppedPoints = 0;
    const series = [...this.slots.values()].map((slot) => {
      droppedPoints += slot.signal.droppedPoints;
      return {
        id: slot.signal.id,
        mode: slot.signal.mode,
        points: slot.signal.points,
        firstT: slot.signal.firstT(),
        lastT: slot.signal.lastT(),
      };
    });
    return {
      lastSeq: this.sequencer.lastSeq,
      pendingFrames: this.sequencer.pendingCount,
      appliedFrames: this.sequencer.appliedFrames,
      duplicateFrames: this.sequencer.duplicateFrames,
      staleFrames: this.sequencer.staleFrames,
      gapFrames: this.sequencer.gapFrames,
      skippedSignals: this.skippedSignalsValue,
      droppedPoints,
      adapterCalls: this.adapterCallsValue,
      visibleIds: [...this.selection].sort(),
      series,
    };
  }

  /** 供 T24 接线读取当前绘制数据；返回的是有界快照，不暴露内部缓冲。 */
  getData(id: string): ReturnType<RollingSignal['data']> | undefined {
    return this.slots.get(id)?.signal.data();
  }

  /** 该信号的数据模式（value / envelope）；尚无数据时返回 undefined。 */
  getSeriesMode(id: string): SignalMode | undefined {
    return this.slots.get(id)?.signal.mode;
  }

  /**
   * 页面（DOM 容器）卸载后重新挂载：只换绘制适配器，把已有曲线重画到新容器。
   * RollingSignal 数据、slots 集合与 FrameSequencer 状态全部保留，帧序号连续。
   */
  reattach(): void {
    for (const [id, slot] of this.slots) {
      slot.adapter.destroy?.();
      slot.adapter = this.createAdapter(id, slot.signal.mode);
      slot.adapter.setData(slot.signal.data(), this.resetScales);
      this.setAdapterShown(slot, this.selection.has(id));
      this.adapterCallsValue += 1;
    }
  }

  /**
   * 运行作业切换：清空滚动窗口与绘制实例，等待新作业的首帧重新建曲线。
   * 帧序号基准保持不变——会话层 Frame.seq 跨作业连续，重建排序器反而会造成缺口误判。
   */
  reset(): void {
    for (const id of [...this.slots.keys()]) this.destroySlot(id);
    this.skippedSignalsValue = 0;
    this.adapterCallsValue = 0;
    this.notify();
  }

  destroy(): void {
    this.reset();
  }

  private applyWindowPolicy(window?: FrameWindow): void {
    // 内核帧只可收紧上限；显示层不得放大或推导采样策略
    const signals = Math.min(this.baseMaxSignals, Math.max(0, window?.maxSignals ?? this.baseMaxSignals));
    this.effectiveMaxSignals = signals;
    if (this.retainAll) {
      // 全量保留：忽略内核的 maxPoints 收紧，也不调用会裁剪数据的 setLimits
      this.effectiveMaxPoints = this.baseMaxPoints;
      return;
    }
    const points = Math.min(this.baseMaxPoints, Math.max(1, window?.maxPoints ?? this.baseMaxPoints));
    this.effectiveMaxPoints = points;
    for (const slot of this.slots.values()) {
      slot.signal.setLimits(points, this.windowSpan);
    }
  }

  private applyVisibility(): void {
    for (const [id, slot] of this.slots) {
      this.setAdapterShown(slot, this.selection.has(id));
    }
  }

  private setAdapterShown(slot: SeriesSlot, shown: boolean): void {
    const count = slot.signal.mode === 'envelope' ? 2 : 1;
    for (let i = 1; i <= count; i += 1) {
      slot.adapter.setSeriesShown?.(i, shown);
    }
  }

  private destroySlot(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    slot.adapter.destroy?.();
    slot.signal.clear();
    this.slots.delete(id);
  }
}

export type ScopeControllerOptions = ScopeOptions;

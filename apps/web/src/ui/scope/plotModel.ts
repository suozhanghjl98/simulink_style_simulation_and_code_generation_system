/**
 * 绘图数据装配：把 ScopeController 已采集的列与面板样式组合成 uPlot 所需结构。
 *
 * - 不采样、不插值、不生成数值：只读取 controller.getData(signalId) 的原始列；
 * - 多曲线共用一条 x 轴：优先直接复用同一帧序列的 t 列，长度不同时按精确 t 对齐
 *   （缺失位置填 NaN，由 uPlot 断线显示）；
 * - envelope 信号展开为 min / max 两个绘制 series，共用该曲线样式。
 */
import type { ScopeController } from './scopeController';
import type { AlignedData, SignalCatalog, SignalMode } from './types';
import type {
  CurveStyle,
  LineDashStyle,
  MarkerShape,
  PlotPanel,
  AxisRangeConfig,
} from './plotWorkspace';
import { probeSeriesId } from './signals';

export interface PanelSeriesSpec {
  signalId: string;
  label: string;
  part: 'value' | 'min' | 'max';
  color: string;
  width: number;
  lineStyle: LineDashStyle;
  showMarkers: boolean;
  markerSize: number;
  markerShape: MarkerShape;
  mode: SignalMode;
}

/** 曲线在目录中的可读名称：探针 label 优先，向量元素追加 `[k]`，其次 line id / 原始 id。 */
export function signalLabel(catalog: SignalCatalog, signalId: string): string {
  for (const probe of catalog.probes) {
    const base = probeSeriesId(probe);
    if (signalId === base) return probe.label;
    if (signalId.startsWith(`${base}[`) && signalId.endsWith(']')) {
      return `${probe.label}${signalId.slice(base.length)}`;
    }
  }
  const line = catalog.lines.find((item) => item.id === signalId);
  return line ? line.id : signalId;
}

/** 手动轴范围只有上下界均为有限数且 max > min 时才生效；否则回退自动。 */
export function resolveManualRange(range: AxisRangeConfig): [number, number] | undefined {
  if (range.mode !== 'manual') return undefined;
  const { min, max } = range;
  if (typeof min !== 'number' || typeof max !== 'number') return undefined;
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return undefined;
  return [min, max];
}

/** 线型 → uPlot dash 数组；实线返回 undefined。 */
export function dashPattern(style: LineDashStyle): number[] | undefined {
  switch (style) {
    case 'dashed':
      return [7, 4];
    case 'dotted':
      return [1.5, 3];
    case 'dash-dot':
      return [7, 3, 1.5, 3];
    default:
      return undefined;
  }
}

/** 当前模式：首帧到达前按 value 占位；envelope 展开为 min/max 两条 series。 */
export function seriesModeOf(scope: ScopeController, signalId: string): SignalMode {
  return scope.getSeriesMode(signalId) ?? 'value';
}

export function buildSeriesSpecs(
  panel: PlotPanel,
  catalog: SignalCatalog,
  scope: ScopeController,
): PanelSeriesSpec[] {
  const specs: PanelSeriesSpec[] = [];
  for (const curve of panel.curves) {
    const baseLabel = signalLabel(catalog, curve.signalId);
    const mode = seriesModeOf(scope, curve.signalId);
    const common = {
      signalId: curve.signalId,
      color: curve.color,
      width: curve.width,
      lineStyle: curve.lineStyle,
      showMarkers: curve.showMarkers,
      markerSize: curve.markerSize,
      markerShape: curve.markerShape,
      mode,
    };
    if (mode === 'envelope') {
      specs.push({ ...common, part: 'min', label: `${baseLabel} (min)` });
      specs.push({ ...common, part: 'max', label: `${baseLabel} (max)` });
    } else {
      specs.push({ ...common, part: 'value', label: baseLabel });
    }
  }
  return specs;
}

/** 结构签名：曲线顺序、信号模式或样式变化时才需要重建 uPlot。 */
export function panelStructureKey(
  panel: PlotPanel,
  catalog: SignalCatalog,
  scope: ScopeController,
): string {
  const curves = panel.curves
    .map(
      (curve) =>
        `${curve.signalId}:${seriesModeOf(scope, curve.signalId)}:${curve.color}:${String(curve.width)}:${curve.lineStyle}:${String(curve.showMarkers)}:${String(curve.markerSize)}:${curve.markerShape}:${signalLabel(catalog, curve.signalId)}`,
    )
    .join('|');
  const { xRange, yRange } = panel;
  return [
    curves,
    panel.xLabel,
    panel.yLabel,
    String(panel.showGrid),
    String(panel.showLegend),
    panel.background,
    `${xRange.mode}:${String(xRange.min ?? '')}:${String(xRange.max ?? '')}`,
    `${yRange.mode}:${String(yRange.min ?? '')}:${String(yRange.max ?? '')}`,
  ].join('~');
}

/** 按精确时间值把某列对齐到公共 x 轴；不做任何插值或平滑。 */
function alignColumnToTime(
  x: readonly number[],
  sourceT: readonly number[],
  values: readonly number[],
): number[] {
  if (sourceT.length === x.length) return values.slice();
  const indexByTime = new Map<number, number>();
  for (let i = 0; i < sourceT.length; i += 1) indexByTime.set(sourceT[i], i);
  const out = new Array<number>(x.length);
  for (let i = 0; i < x.length; i += 1) {
    const index = indexByTime.get(x[i]);
    out[i] = index === undefined ? Number.NaN : values[index];
  }
  return out;
}

interface SeriesPlanItem {
  signalId: string;
  part: 'value' | 'min' | 'max';
}

/** 按曲线顺序展开绘制列：value 一列；envelope 展开为 min / max 两列。 */
function seriesPlanOf(scope: ScopeController, panel: PlotPanel): SeriesPlanItem[] {
  const plan: SeriesPlanItem[] = [];
  for (const curve of panel.curves) {
    if (seriesModeOf(scope, curve.signalId) === 'envelope') {
      plan.push({ signalId: curve.signalId, part: 'min' });
      plan.push({ signalId: curve.signalId, part: 'max' });
    } else {
      plan.push({ signalId: curve.signalId, part: 'value' });
    }
  }
  return plan;
}

/**
 * 组装一个面板的对齐数据：所有曲线共用最长信号的 t 列作为 x；
 * 每条曲线按曲线顺序展开为 1 列（value）或 2 列（min/max）。
 */
export function buildPanelPlotData(scope: ScopeController, panel: PlotPanel): AlignedData {
  const plan = seriesPlanOf(scope, panel);
  if (plan.length === 0) return [[]];

  let referenceT: number[] | undefined;
  for (const curve of panel.curves) {
    const data = scope.getData(curve.signalId);
    if (!data || data.length < 2) continue;
    const t = data[0];
    if (!referenceT || t.length > referenceT.length) referenceT = t;
  }
  if (!referenceT || referenceT.length === 0) return [[]];

  const columns: number[][] = [referenceT.slice()];
  for (const item of plan) {
    const data = scope.getData(item.signalId);
    if (!data || data.length < 2) {
      columns.push(new Array<number>(referenceT.length).fill(Number.NaN));
      continue;
    }
    const sourceT = data[0];
    const columnIndex = item.part === 'max' ? 2 : 1;
    const values = data[columnIndex];
    if (!values) {
      columns.push(new Array<number>(referenceT.length).fill(Number.NaN));
      continue;
    }
    columns.push(alignColumnToTime(referenceT, sourceT, values));
  }
  return columns as AlignedData;
}

export type { CurveStyle };

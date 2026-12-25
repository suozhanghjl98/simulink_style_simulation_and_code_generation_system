/**
 * 结果展示页绘图面板布局与样式状态（纯 UI 状态，不写入 ModelDocument）。
 *
 * - 多个绘图面板，每个面板独立维护曲线集合与样式；
 * - 曲线集合只决定“绘制什么”，不决定是否采集数据（采集由 ScopeController 负责）；
 * - 面板样式：标题、轴标签、轴范围（自动/手动）、网格/图例/背景、工具模式；
 * - 曲线样式：颜色、线型、线宽、计算点 marker 开关与大小。
 */
import type { SignalCatalog } from './types';
import { probeElementIds } from './signals';

export type PlotTool = 'box' | 'x' | 'y' | 'pan';
export type LineDashStyle = 'solid' | 'dashed' | 'dotted' | 'dash-dot';
export type MarkerShape =
  | 'filled-circle'
  | 'hollow-circle'
  | 'x'
  | 'filled-triangle'
  | 'hollow-triangle'
  | 'filled-square'
  | 'hollow-square';
export type AxisRangeMode = 'auto' | 'manual';

export interface AxisRangeConfig {
  mode: AxisRangeMode;
  min?: number;
  max?: number;
}

export interface CurveStyle {
  signalId: string;
  color: string;
  width: number;
  lineStyle: LineDashStyle;
  showMarkers: boolean;
  markerSize: number;
  markerShape: MarkerShape;
}

export interface PlotPanel {
  id: string;
  title: string;
  xLabel: string;
  yLabel: string;
  xRange: AxisRangeConfig;
  yRange: AxisRangeConfig;
  showGrid: boolean;
  showLegend: boolean;
  background: string;
  /** 绘图区高度（CSS px），可拖动面板底部手柄调节 */
  height: number;
  tool: PlotTool;
  curves: CurveStyle[];
}

export interface PlotWorkspaceState {
  panels: PlotPanel[];
  activePanelId: string;
}

export interface PlotPanelPatch {
  title?: string;
  xLabel?: string;
  yLabel?: string;
  xRange?: Partial<AxisRangeConfig>;
  yRange?: Partial<AxisRangeConfig>;
  showGrid?: boolean;
  showLegend?: boolean;
  background?: string;
  height?: number;
  tool?: PlotTool;
}

export interface CurveStylePatch {
  color?: string;
  width?: number;
  lineStyle?: LineDashStyle;
  showMarkers?: boolean;
  markerSize?: number;
  markerShape?: MarkerShape;
}

export interface PlotWorkspaceStore {
  subscribe(listener: () => void): () => void;
  getState(): PlotWorkspaceState;
  getActivePanel(): PlotPanel;
  setPanelCount(count: number): void;
  selectPanel(id: string): void;
  updatePanel(id: string, patch: PlotPanelPatch): void;
  setTool(id: string, tool: PlotTool): void;
  setCurveEnabled(panelId: string, signalId: string, enabled: boolean): void;
  setSignalsEnabled(panelId: string, signalIds: readonly string[], enabled: boolean): void;
  updateCurve(panelId: string, signalId: string, patch: CurveStylePatch): void;
  /** 语义重绑定：移除目录中不存在的曲线；首次绑定时把默认启用探针放入首个面板 */
  syncCatalog(catalog: SignalCatalog): void;
}

export const CURVE_COLORS: readonly string[] = Object.freeze([
  '#2f6bd8',
  '#e07b39',
  '#2f9e44',
  '#ae3ec9',
  '#f08c00',
  '#0ca678',
  '#d6336c',
  '#495057',
]);

export const PANEL_MIN_COUNT = 1;
export const PANEL_MAX_COUNT = 12;
export const PANEL_DEFAULT_HEIGHT = 220;
export const PANEL_MIN_HEIGHT = 160;
export const PANEL_MAX_HEIGHT = 720;

const LINE_STYLES: readonly LineDashStyle[] = ['solid', 'dashed', 'dotted', 'dash-dot'];
const MARKER_SHAPES: readonly MarkerShape[] = [
  'filled-circle',
  'hollow-circle',
  'x',
  'filled-triangle',
  'hollow-triangle',
  'filled-square',
  'hollow-square',
];
const TOOLS: readonly PlotTool[] = ['box', 'x', 'y', 'pan'];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeWidth(value: unknown, fallback: number): number {
  if (!isFiniteNumber(value)) return fallback;
  return Math.round(clamp(value, 0.5, 8) * 100) / 100;
}

function normalizeMarkerSize(value: unknown, fallback: number): number {
  if (!isFiniteNumber(value)) return fallback;
  return Math.round(clamp(value, 1, 12) * 10) / 10;
}

function normalizePanelHeight(value: unknown, fallback: number): number {
  if (!isFiniteNumber(value)) return fallback;
  return Math.round(clamp(value, PANEL_MIN_HEIGHT, PANEL_MAX_HEIGHT));
}

function normalizeLineStyle(value: unknown, fallback: LineDashStyle): LineDashStyle {
  return typeof value === 'string' && (LINE_STYLES as readonly string[]).includes(value)
    ? (value as LineDashStyle)
    : fallback;
}

function normalizeMarkerShape(value: unknown, fallback: MarkerShape): MarkerShape {
  return typeof value === 'string' && (MARKER_SHAPES as readonly string[]).includes(value)
    ? (value as MarkerShape)
    : fallback;
}

function normalizeTool(value: unknown, fallback: PlotTool): PlotTool {
  return typeof value === 'string' && (TOOLS as readonly string[]).includes(value)
    ? (value as PlotTool)
    : fallback;
}

function normalizeAxisRange(
  base: AxisRangeConfig,
  patch: Partial<AxisRangeConfig> | undefined,
): AxisRangeConfig {
  if (!patch) return base;
  const next: AxisRangeConfig = {
    mode: patch.mode === 'manual' ? 'manual' : patch.mode === 'auto' ? 'auto' : base.mode,
    min: base.min,
    max: base.max,
  };
  if ('min' in patch) {
    next.min = isFiniteNumber(patch.min) ? patch.min : undefined;
  }
  if ('max' in patch) {
    next.max = isFiniteNumber(patch.max) ? patch.max : undefined;
  }
  return next;
}

function pickCurveColor(curves: readonly CurveStyle[]): string {
  const used = new Set(curves.map((curve) => curve.color.toLowerCase()));
  for (const color of CURVE_COLORS) {
    if (!used.has(color.toLowerCase())) return color;
  }
  return CURVE_COLORS[curves.length % CURVE_COLORS.length];
}

function createCurveStyle(signalId: string, existing: readonly CurveStyle[]): CurveStyle {
  return {
    signalId,
    color: pickCurveColor(existing),
    width: 1.5,
    lineStyle: 'solid',
    showMarkers: false,
    markerSize: 4,
    markerShape: 'filled-circle',
  };
}

function createDefaultPanel(id: string, title: string): PlotPanel {
  return {
    id,
    title,
    xLabel: '',
    yLabel: '',
    xRange: { mode: 'auto' },
    yRange: { mode: 'auto' },
    showGrid: true,
    showLegend: true,
    background: '#ffffff',
    height: PANEL_DEFAULT_HEIGHT,
    tool: 'box',
    curves: [],
  };
}

/**
 * 面板与样式 store：所有写操作都生成新的 state 对象，便于 useSyncExternalStore
 * 通过引用变化感知更新；不接触任何求解数据。
 */
export function createPlotWorkspaceStore(): PlotWorkspaceStore {
  const listeners = new Set<() => void>();
  let initializedFromCatalog = false;
  let lastCatalogKey = '';
  let lastAllowedIds = new Set<string>();
  let lastProbeIds = new Set<string>();
  let state: PlotWorkspaceState = {
    panels: [createDefaultPanel('panel-1', '绘图面板 1')],
    activePanelId: 'panel-1',
  };

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const commit = (next: PlotWorkspaceState): void => {
    state = next;
    notify();
  };

  const findPanel = (panelId: string): PlotPanel | undefined =>
    state.panels.find((panel) => panel.id === panelId);

  const replacePanel = (panelId: string, updater: (panel: PlotPanel) => PlotPanel): void => {
    let changed = false;
    const nextPanels = state.panels.map((panel) => {
      if (panel.id !== panelId) return panel;
      const next = updater(panel);
      if (next !== panel) changed = true;
      return next;
    });
    if (!changed) return;
    commit({ ...state, panels: nextPanels });
  };

  const setCurveEnabledInternal = (panel: PlotPanel, signalId: string, enabled: boolean): PlotPanel => {
    const exists = panel.curves.some((curve) => curve.signalId === signalId);
    if (enabled && !exists) {
      return { ...panel, curves: [...panel.curves, createCurveStyle(signalId, panel.curves)] };
    }
    if (!enabled && exists) {
      return { ...panel, curves: panel.curves.filter((curve) => curve.signalId !== signalId) };
    }
    return panel;
  };

  const store: PlotWorkspaceStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState() {
      return state;
    },
    getActivePanel() {
      return state.panels.find((panel) => panel.id === state.activePanelId) ?? state.panels[0];
    },
    setPanelCount(count) {
      if (!isFiniteNumber(count)) return;
      const target = Math.round(clamp(count, PANEL_MIN_COUNT, PANEL_MAX_COUNT));
      const current = state.panels.length;
      if (target === current) return;
      if (target < current) {
        const panels = state.panels.slice(0, target);
        const activePanelId = panels.some((panel) => panel.id === state.activePanelId)
          ? state.activePanelId
          : panels[panels.length - 1].id;
        commit({ panels, activePanelId });
        return;
      }
      const panels = [...state.panels];
      while (panels.length < target) {
        let index = panels.length + 1;
        while (panels.some((panel) => panel.id === `panel-${String(index)}`)) index += 1;
        panels.push(createDefaultPanel(`panel-${String(index)}`, `绘图面板 ${String(index)}`));
      }
      commit({ ...state, panels });
    },
    selectPanel(id) {
      if (!findPanel(id) || state.activePanelId === id) return;
      commit({ ...state, activePanelId: id });
    },
    updatePanel(id, patch) {
      if (!findPanel(id)) return;
      replacePanel(id, (panel) => ({
        ...panel,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.xLabel !== undefined ? { xLabel: patch.xLabel } : {}),
        ...(patch.yLabel !== undefined ? { yLabel: patch.yLabel } : {}),
        ...(patch.showGrid !== undefined ? { showGrid: patch.showGrid } : {}),
        ...(patch.showLegend !== undefined ? { showLegend: patch.showLegend } : {}),
        ...(patch.background !== undefined ? { background: patch.background } : {}),
        height:
          patch.height !== undefined
            ? normalizePanelHeight(patch.height, panel.height)
            : panel.height,
        ...(patch.tool !== undefined ? { tool: normalizeTool(patch.tool, panel.tool) } : {}),
        xRange: normalizeAxisRange(panel.xRange, patch.xRange),
        yRange: normalizeAxisRange(panel.yRange, patch.yRange),
      }));
    },
    setTool(id, tool) {
      const panel = findPanel(id);
      if (!panel || panel.tool === tool || !TOOLS.includes(tool)) return;
      store.updatePanel(id, { tool });
    },
    setCurveEnabled(panelId, signalId, enabled) {
      if (!findPanel(panelId)) return;
      replacePanel(panelId, (panel) => setCurveEnabledInternal(panel, signalId, enabled));
    },
    setSignalsEnabled(panelId, signalIds, enabled) {
      if (!findPanel(panelId)) return;
      replacePanel(panelId, (panel) => {
        let next = panel;
        for (const signalId of signalIds) {
          next = setCurveEnabledInternal(next, signalId, enabled);
        }
        return next;
      });
    },
    updateCurve(panelId, signalId, patch) {
      if (!findPanel(panelId)) return;
      replacePanel(panelId, (panel) => {
        const index = panel.curves.findIndex((curve) => curve.signalId === signalId);
        if (index < 0) return panel;
        const current = panel.curves[index];
        const updated: CurveStyle = {
          ...current,
          ...(typeof patch.color === 'string' && patch.color !== '' ? { color: patch.color } : {}),
          width: patch.width !== undefined ? normalizeWidth(patch.width, current.width) : current.width,
          lineStyle:
            patch.lineStyle !== undefined
              ? normalizeLineStyle(patch.lineStyle, current.lineStyle)
              : current.lineStyle,
          showMarkers:
            patch.showMarkers !== undefined ? Boolean(patch.showMarkers) : current.showMarkers,
          markerSize:
            patch.markerSize !== undefined
              ? normalizeMarkerSize(patch.markerSize, current.markerSize)
              : current.markerSize,
          markerShape:
            patch.markerShape !== undefined
              ? normalizeMarkerShape(patch.markerShape, current.markerShape)
              : current.markerShape,
        };
        const curves = panel.curves.slice();
        curves[index] = updated;
        return { ...panel, curves };
      });
    },
    syncCatalog(catalog) {
      const allowed = new Set<string>();
      for (const probe of catalog.probes) {
        for (const elementId of probeElementIds(probe)) allowed.add(elementId);
      }
      for (const line of catalog.lines) allowed.add(line.id);

      const catalogKey = [
        ...catalog.probes.map(
          (probe) =>
            `${probe.id}:${probe.label}:${probe.lineId ?? ''}:${probe.seriesId ?? ''}:${probe.group ?? ''}:${String(probe.enabled)}:${String(probe.size ?? 1)}:${probe.shape ?? ''}`,
        ),
        ...catalog.lines.map((line) => `#${line.id}`),
      ].join('|');
      const catalogChanged = lastCatalogKey !== catalogKey;
      const previousAllowed = lastAllowedIds;
      const previousProbeIds = lastProbeIds;
      lastCatalogKey = catalogKey;
      lastAllowedIds = allowed;
      lastProbeIds = new Set(catalog.probes.map((probe) => probe.id));

      const firstSync = !initializedFromCatalog && catalog.probes.length > 0;
      if (firstSync) initializedFromCatalog = true;

      // 既有探针的元素层扩展（语义补全或帧信号动态发现）时补入首个面板；
      // 新增的探针不自动塞入已初始化的面板，保留用户已取消的勾选
      const addedIds = catalogChanged && !firstSync
        ? catalog.probes
            .filter((probe) => probe.enabled !== false && previousProbeIds.has(probe.id))
            .flatMap(probeElementIds)
            .filter((id) => allowed.has(id) && !previousAllowed.has(id))
        : [];

      let changed = false;
      const panels = state.panels.map((panel, index) => {
        let curves = panel.curves.filter((curve) => allowed.has(curve.signalId));
        if (curves.length !== panel.curves.length) changed = true;
        if (index === 0 && (firstSync || addedIds.length > 0)) {
          const toAdd = firstSync
            ? catalog.probes
                .filter((probe) => probe.enabled !== false)
                .flatMap(probeElementIds)
                .filter((id) => allowed.has(id))
            : addedIds;
          for (const signalId of toAdd) {
            if (curves.some((curve) => curve.signalId === signalId)) continue;
            curves = [...curves, createCurveStyle(signalId, curves)];
            changed = true;
          }
        }
        return curves === panel.curves ? panel : { ...panel, curves };
      });
      if (changed || catalogChanged) commit({ ...state, panels });
    },
  };
  return store;
}

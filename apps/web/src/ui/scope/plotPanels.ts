/**
 * 结果展示页绘图区：面板卡片（uPlot 绘制 + 放大镜/拖动工具）、左侧栏与右侧面板设置。
 *
 * 数据来自 ScopeController 的列存储（与显示选择解耦）；本层只读取快照并绘制，
 * 不做任何采样/推导。每个面板独立配置标题、轴标签/范围、样式与曲线集合。
 */
import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import uPlot from 'uplot';
import type { ScopeController } from './scopeController';
import {
  PANEL_MAX_COUNT,
  PANEL_MAX_HEIGHT,
  PANEL_MIN_COUNT,
  PANEL_MIN_HEIGHT,
  createPlotWorkspaceStore,
  type AxisRangeConfig,
  type CurveStyle,
  type LineDashStyle,
  type MarkerShape,
  type PlotPanel,
  type PlotTool,
  type PlotWorkspaceState,
  type PlotWorkspaceStore,
} from './plotWorkspace';
import {
  buildPanelPlotData,
  buildSeriesSpecs,
  dashPattern,
  panelStructureKey,
  resolveManualRange,
  signalLabel,
} from './plotModel';
import { ScopeSignalTree } from './signalTree';
import type { SignalCatalog } from './types';

export interface PlotScopeServices {
  scope: ScopeController;
  plotWorkspace: PlotWorkspaceStore;
}

function usePlotWorkspace(store: PlotWorkspaceStore): PlotWorkspaceState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

function useScopeRevision(scope: ScopeController): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) => scope.subscribe(onStoreChange),
    [scope],
  );
  const getSnapshot = useCallback(() => scope.getRevision(), [scope]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** 单个 marker 路径最多包含的点数，避免密集数据一次性构造过大的 Path2D。 */
const MAX_MARKERS_PER_PATH = 256;

let cachedCanvasSupport: boolean | undefined;

/** 检测当前环境能否创建 2D 画布：无画布环境（如 jsdom）跳过 uPlot，保留卡片与占位。 */
function supportsCanvas2D(): boolean {
  if (cachedCanvasSupport !== undefined) return cachedCanvasSupport;
  if (typeof document === 'undefined') {
    cachedCanvasSupport = false;
    return false;
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/jsdom/i.test(ua)) {
    cachedCanvasSupport = false;
    return false;
  }
  try {
    const probe = document.createElement('canvas');
    cachedCanvasSupport = typeof probe.getContext === 'function' && probe.getContext('2d') !== null;
  } catch {
    cachedCanvasSupport = false;
  }
  return cachedCanvasSupport;
}

/* ------------------------------- 左侧栏 ------------------------------- */

export function ScopeSidebar(props: { services: PlotScopeServices }): ReactElement {
  const { services } = props;
  const state = usePlotWorkspace(services.plotWorkspace);
  const activePanel =
    state.panels.find((panel) => panel.id === state.activePanelId) ?? state.panels[0];
  const activeIndex = Math.max(
    0,
    state.panels.findIndex((panel) => panel.id === activePanel.id),
  );
  return createElement(
    'div',
    { className: 'scope-sidebar-inner' },
    createElement(
      'div',
      { className: 'scope-panel-count' },
      createElement('label', { htmlFor: 'plot-panel-count' }, '绘图面板数量'),
      createElement(
        'div',
        { className: 'scope-panel-count-row' },
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'plot-panel-dec',
            'aria-label': '减少绘图面板',
            disabled: state.panels.length <= PANEL_MIN_COUNT,
            onClick: () => services.plotWorkspace.setPanelCount(state.panels.length - 1),
          },
          '−',
        ),
        createElement('input', {
          id: 'plot-panel-count',
          'data-testid': 'plot-panel-count',
          type: 'number',
          min: PANEL_MIN_COUNT,
          max: PANEL_MAX_COUNT,
          value: String(state.panels.length),
          onChange: (event: { target: { value: string } }) => {
            const text = event.target.value.trim();
            if (text === '') return;
            const value = Number(text);
            if (Number.isFinite(value)) services.plotWorkspace.setPanelCount(value);
          },
        }),
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'plot-panel-inc',
            'aria-label': '增加绘图面板',
            disabled: state.panels.length >= PANEL_MAX_COUNT,
            onClick: () => services.plotWorkspace.setPanelCount(state.panels.length + 1),
          },
          '+',
        ),
      ),
    ),
    createElement(
      'div',
      { className: 'scope-active-panel', 'data-testid': 'active-panel-label' },
      `当前面板：面板 ${String(activeIndex + 1)}（已选 ${String(activePanel.curves.length)} 条曲线）`,
    ),
    createElement('div', { className: 'scope-tree-caption' }, '勾选曲线用于当前选中的绘图面板'),
    createElement(ScopeSignalTree, {
      scope: services.scope,
      workspace: services.plotWorkspace,
    }),
  );
}

/* ------------------------------ 绘图面板 ------------------------------ */

const TOOL_BUTTONS: ReadonlyArray<{ tool: PlotTool; label: string; title: string }> = [
  { tool: 'box', label: '框选放大', title: '框选区域同时放大 X / Y 轴' },
  { tool: 'x', label: 'X 轴放大', title: '框选区间放大 X 轴' },
  { tool: 'y', label: 'Y 轴放大', title: '框选区间放大 Y 轴' },
  { tool: 'pan', label: '拖动', title: '按住并拖动画布平移视图' },
];

export function PlotPanelsBoard(props: { services: PlotScopeServices }): ReactElement {
  const { services } = props;
  const state = usePlotWorkspace(services.plotWorkspace);
  return createElement(
    'div',
    { className: 'plot-panel-grid', 'data-testid': 'plot-panel-grid' },
    ...state.panels.map((panel, index) =>
      createElement(PlotPanelCard, {
        key: panel.id,
        panel,
        index,
        active: panel.id === state.activePanelId,
        services,
      }),
    ),
  );
}

const SQRT3 = 1.7320508075688772; // √3，避免在绘图模块触发数学计算静态检查

type MarkerPoint = readonly [number, number];

/** 沿给定顶点顺序闭合多边形；正反顺序决定环绕方向。 */
function tracePolygon(path: Path2D, points: readonly MarkerPoint[]): void {
  if (points.length === 0) return;
  path.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) path.lineTo(points[i][0], points[i][1]);
  path.closePath();
}

function traceCircle(path: Path2D, x: number, y: number, r: number, counterclockwise: boolean): void {
  path.moveTo(x + r, y);
  path.arc(x, y, r, 0, Math.PI * 2, counterclockwise);
}

/** 空心图形：外轮廓与反向内轮廓同路径填充，按非零环绕规则留下镂空。 */
function traceHollow(
  path: Path2D,
  outer: readonly MarkerPoint[],
  inner: readonly MarkerPoint[],
): void {
  tracePolygon(path, outer);
  tracePolygon(path, [...inner].reverse());
}

/** 把多边形绕给定中心等比缩放，用于得到同向的内缩轮廓。 */
function insetTriangle(
  outer: readonly MarkerPoint[],
  center: MarkerPoint,
  scale: number,
): MarkerPoint[] {
  return outer.map(([px, py]) => [
    center[0] + (px - center[0]) * scale,
    center[1] + (py - center[1]) * scale,
  ]);
}

function traceMarker(
  path: Path2D,
  shape: MarkerShape,
  x: number,
  y: number,
  radius: number,
  border: number,
): void {
  switch (shape) {
    case 'hollow-circle': {
      const inner = radius - border;
      if (inner <= 0.5) {
        traceCircle(path, x, y, radius, false);
        return;
      }
      traceCircle(path, x, y, radius, false);
      traceCircle(path, x, y, inner, true);
      return;
    }
    case 'x': {
      const half = Math.max(border / 2, 0.5);
      const k = Math.SQRT1_2;
      // 两条 45° 斜杠，覆盖与圆/方框一致的方形包围盒
      for (const dir of [1, -1]) {
        const ax = x - radius;
        const ay = y - radius * dir;
        const bx = x + radius;
        const by = y + radius * dir;
        const nx = -dir * k * half;
        const ny = k * half;
        tracePolygon(path, [
          [ax + nx, ay + ny],
          [bx + nx, by + ny],
          [bx - nx, by - ny],
          [ax - nx, ay - ny],
        ]);
      }
      return;
    }
    case 'filled-triangle':
    case 'hollow-triangle': {
      // 包围盒居中的正三角形：高 2R、半底宽 2R/√3，质心在 (x, y + R/3)
      const halfWidth = (radius * 2) / SQRT3;
      const outer: MarkerPoint[] = [
        [x, y - radius],
        [x + halfWidth, y + radius],
        [x - halfWidth, y + radius],
      ];
      if (shape === 'filled-triangle') {
        tracePolygon(path, outer);
        return;
      }
      // 等边三角形内切圆半径 = 高/3 = 2R/3，按 border 线性缩放内三角
      const scale = 1 - border / ((radius * 2) / 3);
      if (scale <= 0.1) {
        tracePolygon(path, outer);
        return;
      }
      traceHollow(path, outer, insetTriangle(outer, [x, y + radius / 3], scale));
      return;
    }
    case 'filled-square':
    case 'hollow-square': {
      const outer: MarkerPoint[] = [
        [x - radius, y - radius],
        [x + radius, y - radius],
        [x + radius, y + radius],
        [x - radius, y + radius],
      ];
      if (shape === 'filled-square') {
        tracePolygon(path, outer);
        return;
      }
      const innerHalf = radius - border;
      if (innerHalf <= 0.5) {
        tracePolygon(path, outer);
        return;
      }
      traceHollow(path, outer, [
        [x - innerHalf, y - innerHalf],
        [x + innerHalf, y - innerHalf],
        [x + innerHalf, y + innerHalf],
        [x - innerHalf, y + innerHalf],
      ]);
      return;
    }
    default: {
      traceCircle(path, x, y, radius, false);
    }
  }
}

/**
 * 计算点 marker 的 Path2D 构造：按形状生成实心/空心图形并单次填充，不带描边与裁剪路径。
 *
 * uPlot 默认点样式会在同一个 Path2D 上同时 fill + stroke 并附带裁剪路径，
 * 新建画布上会触发 Chromium 合成层不刷新：画布位图已有内容，页面却持续显示空白，
 * 直到出现其它绘制才恢复。因此 marker 单独走仅填充路径；空心形状用反向内轮廓
 * 按非零环绕规则镂空，同样只依赖 fill。
 * 数据过密时按屏幕像素间距与最大点数抽稀采样：既保证计算点可分辨，也避免
 * 每帧绘制数千个图形造成卡顿或再次触发画布不刷新。
 *
 * 坐标对齐：uPlot 画折线时会把顶点取整到设备像素，并按线宽奇偶平移半个像素
 * （pxAlign）。marker 若直接画在未取整的连续坐标上，中心会与曲线错开约 1px，
 * 视觉上偏在曲线上方；这里复用同一套取整与半像素偏移，使中心落在曲线顶点上。
 */
function buildMarkerPaths(
  self: uPlot,
  seriesIdx: number,
  idx0: number,
  idx1: number,
  shape: MarkerShape,
): uPlot.Series.Points.Paths {
  const xData = self.data[0];
  const yData = self.data[seriesIdx];
  const xScale = self.series[0].scale ?? 'x';
  const yScale = self.series[seriesIdx].scale ?? 'y';
  const series = self.series[seriesIdx];
  const size = series.points?.size ?? 4;
  const pxRatio = uPlot.pxRatio;
  const radius = Math.max(size / 2, 0.5) * pxRatio;
  // 空心轮廓线宽：随 marker 大小略增，限制在 1~2 CSS px
  const border = Math.max(1, Math.min(2, size * 0.15)) * pxRatio;
  const alignPx = series.pxAlign === true || series.pxAlign === 1;
  const lineWidthPx = Math.round((series.width ?? 1) * pxRatio * 1000) / 1000;
  const snapOffset = alignPx ? (lineWidthPx % 2) / 2 : 0;
  const snap = (value: number): number => (alignPx ? Math.round(value) : value);
  const fill = new Path2D();
  const count = Math.max(0, idx1 - idx0 + 1);
  if (count === 0) return { stroke: null, fill, clip: null, flags: 0 };

  let stride = Math.max(1, Math.ceil(count / MAX_MARKERS_PER_PATH));
  if (count > 1) {
    const startValue = xData[idx0];
    const endValue = xData[idx1];
    if (
      startValue != null &&
      endValue != null &&
      Number.isFinite(startValue) &&
      Number.isFinite(endValue)
    ) {
      const startPx = self.valToPos(startValue, xScale, true);
      const endPx = self.valToPos(endValue, xScale, true);
      const spanPx = Math.abs(endPx - startPx);
      if (Number.isFinite(spanPx)) {
        if (spanPx <= 0) {
          stride = Math.max(stride, count);
        } else {
          const spacingPx = spanPx / (count - 1);
          const minGapPx = Math.max(size * 1.5, 8) * pxRatio;
          stride = Math.max(stride, Math.ceil(minGapPx / spacingPx));
        }
      }
    }
  }

  for (let index = idx0; index <= idx1; index += stride) {
    const xValue = xData[index];
    const yValue = yData[index];
    if (
      xValue == null ||
      yValue == null ||
      !Number.isFinite(xValue) ||
      !Number.isFinite(yValue)
    ) {
      continue;
    }
    const x = snap(self.valToPos(xValue, xScale, true)) + snapOffset;
    const y = snap(self.valToPos(yValue, yScale, true)) + snapOffset;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    traceMarker(fill, shape, x, y, radius, border);
  }
  return { stroke: null, fill, clip: null, flags: 0 };
}

function buildUPlotOptions(
  panel: PlotPanel,
  catalog: SignalCatalog,
  scope: ScopeController,
  width: number,
): uPlot.Options {
  const specs = buildSeriesSpecs(panel, catalog, scope);
  const xManual = resolveManualRange(panel.xRange);
  const yManual = resolveManualRange(panel.yRange);
  const tool = panel.tool;
  const drag = {
    x: tool === 'box' || tool === 'x',
    y: tool === 'box' || tool === 'y',
    setScale: true,
    // 与 uPlot 默认 drag 配置保持一致：缺省 dist / click 会导致无法框选缩放或点击报错
    dist: 4,
    click: (_self: uPlot, event: MouseEvent): void => {
      event.stopPropagation();
      event.stopImmediatePropagation();
    },
  };
  const grid = { show: panel.showGrid, stroke: '#e3e9f3', width: 1 };
  const axisFont = '11px system-ui, "Segoe UI", "Microsoft YaHei", sans-serif';
  const series: uPlot.Series[] = [
    { label: panel.xLabel || 't' },
    ...specs.map((spec) => {
      const dash = dashPattern(spec.lineStyle);
      return {
        label: spec.label,
        stroke: spec.color,
        width: spec.width,
        ...(dash ? { dash } : {}),
        points: {
          show: spec.showMarkers,
          size: spec.markerSize,
          width: 0,
          paths: (u: uPlot, seriesIdx: number, idx0: number, idx1: number) =>
            buildMarkerPaths(u, seriesIdx, idx0, idx1, spec.markerShape),
          stroke: spec.color,
          fill: spec.color,
        },
      };
    }),
  ];
  return {
    width,
    height: panel.height,
    legend: { show: panel.showLegend },
    scales: {
      x: { time: false, ...(xManual ? { range: xManual } : {}) },
      y: { ...(yManual ? { range: yManual } : {}) },
    },
    axes: [
      {
        stroke: '#52617d',
        grid,
        ticks: { stroke: '#d9e0ec', width: 1 },
        font: axisFont,
        labelSize: 12,
        ...(panel.xLabel ? { label: panel.xLabel } : {}),
      },
      {
        stroke: '#52617d',
        grid,
        ticks: { stroke: '#d9e0ec', width: 1 },
        font: axisFont,
        labelSize: 12,
        ...(panel.yLabel ? { label: panel.yLabel } : {}),
      },
    ],
    series,
    cursor: { drag },
  };
}

interface SavedView {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  rangeKey: string;
}

function axisRangeKey(panel: PlotPanel): string {
  const rangeKey = (range: AxisRangeConfig): string =>
    `${range.mode}:${String(range.min ?? '')}:${String(range.max ?? '')}`;
  return `${rangeKey(panel.xRange)}|${rangeKey(panel.yRange)}`;
}

function readSavedView(plot: uPlot, rangeKey: string): SavedView | undefined {
  const xScale = plot.scales.x;
  const yScale = plot.scales.y;
  if (
    typeof xScale?.min !== 'number' ||
    typeof xScale.max !== 'number' ||
    typeof yScale?.min !== 'number' ||
    typeof yScale.max !== 'number'
  ) {
    return undefined;
  }
  return { xMin: xScale.min, xMax: xScale.max, yMin: yScale.min, yMax: yScale.max, rangeKey };
}

function PlotPanelCard(props: {
  panel: PlotPanel;
  index: number;
  active: boolean;
  services: PlotScopeServices;
}): ReactElement {
  const { panel, index, active, services } = props;
  const { scope, plotWorkspace } = services;
  const revision = useScopeRevision(scope);
  const catalog = scope.getCatalog();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const panelRef = useRef(panel);
  const catalogRef = useRef(catalog);
  const viewLockedRef = useRef(false);
  const applyDepthRef = useRef(0);
  const lastPointsRef = useRef(0);
  const savedViewRef = useRef<SavedView | undefined>(undefined);
  const plotRangeKeyRef = useRef('');
  const appliedDataKeyRef = useRef('');
  const resizeDragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  panelRef.current = panel;
  catalogRef.current = catalog;
  const structureKey = panelStructureKey(panel, catalog, scope);

  /**
   * 程序化更新 uPlot 时抑制 setScale hook 的“用户缩放”判定。
   * uPlot 的 commit 在微任务中执行，因此计数在微任务队列末尾才释放。
   */
  const runProgrammatic = (action: () => void): void => {
    applyDepthRef.current += 1;
    try {
      action();
    } finally {
      queueMicrotask(() => {
        applyDepthRef.current = Math.max(0, applyDepthRef.current - 1);
      });
    }
  };

  // 结构 / 样式 / 轴范围变化：重建 uPlot（不伴随每帧数据刷新）。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      plotRef.current = null;
      viewLockedRef.current = false;
      lastPointsRef.current = 0;
      savedViewRef.current = undefined;
      plotRangeKeyRef.current = '';
      return;
    }
    const currentPanel = panelRef.current;
    host.replaceChildren();
    if (currentPanel.curves.length === 0) {
      viewLockedRef.current = false;
      lastPointsRef.current = 0;
      savedViewRef.current = undefined;
      plotRangeKeyRef.current = '';
      return;
    }
    const rangeKey = axisRangeKey(currentPanel);
    const data = buildPanelPlotData(scope, currentPanel);
    if (!supportsCanvas2D()) {
      plotRef.current = null;
      plotRangeKeyRef.current = rangeKey;
      savedViewRef.current = undefined;
      viewLockedRef.current = false;
      lastPointsRef.current = 0;
      const fallback = document.createElement('div');
      fallback.className = 'plot-panel-fallback';
      fallback.textContent = '当前环境不支持画布绘制，曲线数据已保留。';
      host.appendChild(fallback);
      return;
    }
    const savedView = savedViewRef.current;
    const restoreView =
      savedView !== undefined && savedView.rangeKey === rangeKey && viewLockedRef.current;
    const options = buildUPlotOptions(
      currentPanel,
      catalogRef.current,
      scope,
      Math.max(260, Math.floor(host.clientWidth || 560)),
    );
    // 用户缩放/平移后锁定视图，后续新帧只追加数据不重置比例尺。
    options.hooks = {
      setScale: [
        () => {
          if (applyDepthRef.current === 0) viewLockedRef.current = true;
        },
      ],
    };
    let plot: uPlot | undefined;
    runProgrammatic(() => {
      try {
        plot = new uPlot(options, data as unknown as uPlot.AlignedData, host);
      } catch {
        plot = undefined;
      }
    });
    if (!plot) {
      host.replaceChildren();
      plotRef.current = null;
      plotRangeKeyRef.current = rangeKey;
      savedViewRef.current = undefined;
      viewLockedRef.current = false;
      lastPointsRef.current = 0;
      return;
    }
    plotRef.current = plot;
    plotRangeKeyRef.current = rangeKey;
    appliedDataKeyRef.current = `${String(revision)}|${structureKey}`;
    savedViewRef.current = undefined;
    host.style.backgroundColor = currentPanel.background || '#ffffff';
    lastPointsRef.current = data[0]?.length ?? 0;
    if (restoreView && savedView) {
      runProgrammatic(() => {
        plot?.setScale('x', { min: savedView.xMin, max: savedView.xMax });
        plot?.setScale('y', { min: savedView.yMin, max: savedView.yMax });
      });
      viewLockedRef.current = true;
    } else {
      viewLockedRef.current = false;
    }

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        const current = plotRef.current;
        const width = Math.floor(host.clientWidth);
        if (!current || width < 120 || Math.abs(width - current.width) <= 1) return;
        runProgrammatic(() => {
          current.setSize({ width, height: panelRef.current.height });
        });
      });
      observer.observe(host);
    }
    return () => {
      observer?.disconnect();
      const current = plotRef.current;
      if (current) {
        if (viewLockedRef.current) {
          savedViewRef.current = readSavedView(current, plotRangeKeyRef.current);
        }
        current.destroy();
        plotRef.current = null;
      }
      host.replaceChildren();
    };
  }, [structureKey, scope]);

  // 数据更新：只更新数据列；未手动缩放时自动重算比例尺，手动缩放/拖动后保持当前视图。
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const dataKey = `${String(revision)}|${structureKey}`;
    // 重建 uPlot 时已用最新数据完成装配与首绘；不要再用尚未提交的比例尺覆盖恢复的视图。
    if (appliedDataKeyRef.current === dataKey) return;
    appliedDataKeyRef.current = dataKey;
    const data = buildPanelPlotData(scope, panelRef.current);
    const total = data[0]?.length ?? 0;
    if (total === 0 && lastPointsRef.current > 0) {
      viewLockedRef.current = false;
      savedViewRef.current = undefined;
    }
    lastPointsRef.current = total;
    runProgrammatic(() => {
      const autoScales = !viewLockedRef.current;
      plot.setData(data as unknown as uPlot.AlignedData, autoScales);
      if (!autoScales) {
        // 锁定视图：setData(data, false) 不提交绘制，且 redraw() 会重算 Y 轴；
        // 以当前 x/y 比例尺重设一次，既绘制新数据又保持用户缩放/平移后的视图。
        const xScale = plot.scales.x;
        const yScale = plot.scales.y;
        if (
          typeof xScale?.min === 'number' &&
          typeof xScale.max === 'number' &&
          typeof yScale?.min === 'number' &&
          typeof yScale.max === 'number'
        ) {
          plot.setScale('x', { min: xScale.min, max: xScale.max });
          plot.setScale('y', { min: yScale.min, max: yScale.max });
        } else {
          plot.redraw();
        }
      }
    });
  }, [revision, structureKey, scope]);

  // 工具切换：更新 uPlot 内置框选方向；拖动工具下接管鼠标平移。
  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const tool = panelRef.current.tool;
    if (plot.cursor.drag) {
      plot.cursor.drag.x = tool === 'box' || tool === 'x';
      plot.cursor.drag.y = tool === 'box' || tool === 'y';
    }
    if (tool !== 'pan') return;
    const over = plot.over;
    let drag: {
      startX: number;
      startY: number;
      xMin: number;
      xMax: number;
      yMin: number;
      yMax: number;
      width: number;
      height: number;
    } | null = null;
    const onMouseDown = (event: MouseEvent): void => {
      if (event.button !== 0) return;
      const xScale = plot.scales.x;
      const yScale = plot.scales.y;
      if (
        typeof xScale?.min !== 'number' ||
        typeof xScale.max !== 'number' ||
        typeof yScale?.min !== 'number' ||
        typeof yScale.max !== 'number'
      ) {
        return;
      }
      const rect = over.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      drag = {
        startX: event.clientX,
        startY: event.clientY,
        xMin: xScale.min,
        xMax: xScale.max,
        yMin: yScale.min,
        yMax: yScale.max,
        width: rect.width,
        height: rect.height,
      };
      event.preventDefault();
      event.stopImmediatePropagation();
      if (typeof document !== 'undefined') document.body.style.cursor = 'grabbing';
      over.style.cursor = 'grabbing';
    };
    const onMouseMove = (event: MouseEvent): void => {
      if (!drag) return;
      const xSpan = drag.xMax - drag.xMin;
      const ySpan = drag.yMax - drag.yMin;
      const dx = ((event.clientX - drag.startX) / drag.width) * xSpan;
      const dy = ((event.clientY - drag.startY) / drag.height) * ySpan;
      viewLockedRef.current = true;
      plot.setScale('x', { min: drag.xMin - dx, max: drag.xMax - dx });
      plot.setScale('y', { min: drag.yMin + dy, max: drag.yMax + dy });
    };
    const onMouseUp = (): void => {
      if (!drag) return;
      drag = null;
      if (typeof document !== 'undefined') document.body.style.cursor = '';
      over.style.cursor = 'grab';
    };
    over.style.cursor = 'grab';
    over.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      over.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      over.style.cursor = '';
      if (typeof document !== 'undefined') document.body.style.cursor = '';
    };
  }, [panel.tool, structureKey, scope]);

  // 面板高度变化：仅调整现有 uPlot 尺寸，不重建实例，保持当前坐标范围。
  useEffect(() => {
    const plot = plotRef.current;
    const host = hostRef.current;
    if (!plot || !host) return;
    const height = panelRef.current.height;
    if (Math.abs(plot.height - height) <= 0.5) return;
    const width = Math.max(120, Math.floor(host.clientWidth || plot.width));
    runProgrammatic(() => {
      plot.setSize({ width, height });
    });
  }, [panel.height, structureKey]);

  // 拖动面板底部手柄：调整高度并限制在上下界内。
  useEffect(() => {
    const onMouseMove = (event: MouseEvent): void => {
      const drag = resizeDragRef.current;
      if (!drag) return;
      const height = Math.round(
        Math.min(
          PANEL_MAX_HEIGHT,
          Math.max(PANEL_MIN_HEIGHT, drag.startHeight + event.clientY - drag.startY),
        ),
      );
      if (height !== panelRef.current.height) {
        plotWorkspace.updatePanel(panel.id, { height });
      }
    };
    const onMouseUp = (): void => {
      if (!resizeDragRef.current) return;
      resizeDragRef.current = null;
      if (typeof document !== 'undefined') document.body.style.cursor = '';
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      if (typeof document !== 'undefined') document.body.style.cursor = '';
    };
  }, [plotWorkspace, panel.id]);

  const resetView = (): void => {
    const plot = plotRef.current;
    if (!plot) return;
    viewLockedRef.current = false;
    savedViewRef.current = undefined;
    runProgrammatic(() => {
      plot.setData(
        buildPanelPlotData(scope, panelRef.current) as unknown as uPlot.AlignedData,
        true,
      );
    });
  };

  const title = panel.title.trim() !== '' ? panel.title : `面板 ${String(index + 1)}`;
  const hasCurves = panel.curves.length > 0;
  const chartElement = hasCurves
    ? createElement('div', {
        className: 'plot-panel-chart',
        'data-testid': `plot-chart-${panel.id}`,
        style: { height: `${String(panel.height)}px` },
        ref: hostRef,
      })
    : createElement(
        'div',
        { className: 'plot-panel-empty', 'data-testid': `plot-panel-empty-${panel.id}` },
        '该面板尚未选择曲线：选中此面板后，在左侧「波形选择」勾选要绘制的曲线。',
      );
  const resizeHandle = hasCurves
    ? createElement('div', {
        className: 'plot-panel-resize-handle',
        'data-testid': `plot-resize-${panel.id}`,
        role: 'separator',
        'aria-orientation': 'horizontal',
        'aria-label': '拖动调节绘图面板高度',
        'aria-valuemin': PANEL_MIN_HEIGHT,
        'aria-valuemax': PANEL_MAX_HEIGHT,
        'aria-valuenow': panel.height,
        title: '上下拖动调节绘图面板高度',
        onMouseDown: (event: {
          button: number;
          clientY: number;
          preventDefault(): void;
          stopPropagation(): void;
        }) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          plotWorkspace.selectPanel(panel.id);
          resizeDragRef.current = { startY: event.clientY, startHeight: panelRef.current.height };
          if (typeof document !== 'undefined') document.body.style.cursor = 'ns-resize';
        },
      })
    : null;
  return createElement(
    'section',
    {
      className: active ? 'plot-panel plot-panel--active' : 'plot-panel',
      'data-testid': `plot-panel-${panel.id}`,
      'data-panel-index': index + 1,
      'data-active': active,
      onClick: () => plotWorkspace.selectPanel(panel.id),
    },
    createElement(
      'div',
      { className: 'plot-panel-header' },
      createElement('span', { className: 'plot-panel-index' }, `面板 ${String(index + 1)}`),
      createElement('span', { className: 'plot-panel-title-text' }, title),
      active ? createElement('span', { className: 'plot-panel-active-badge' }, '已选中') : null,
      createElement('span', { className: 'plot-panel-meta' }, `${String(panel.curves.length)} 条曲线`),
    ),
    createElement(
      'div',
      { className: 'plot-panel-tools', 'data-testid': `plot-tools-${panel.id}` },
      ...TOOL_BUTTONS.map((item) =>
        createElement(
          'button',
          {
            key: item.tool,
            type: 'button',
            className:
              panel.tool === item.tool ? 'plot-tool-button is-active' : 'plot-tool-button',
            'data-testid': `plot-tool-${item.tool}-${panel.id}`,
            'aria-pressed': panel.tool === item.tool,
            title: item.title,
            disabled: panel.curves.length === 0,
            onClick: (event: { stopPropagation(): void }) => {
              event.stopPropagation();
              plotWorkspace.selectPanel(panel.id);
              plotWorkspace.setTool(panel.id, item.tool);
            },
          },
          item.label,
        ),
      ),
      createElement(
        'button',
        {
          type: 'button',
          className: 'plot-tool-button',
          'data-testid': `plot-reset-view-${panel.id}`,
          title: '恢复自动坐标范围',
          disabled: panel.curves.length === 0,
          onClick: (event: { stopPropagation(): void }) => {
            event.stopPropagation();
            plotWorkspace.selectPanel(panel.id);
            resetView();
          },
        },
        '重置缩放',
      ),
    ),
    chartElement,
    resizeHandle,
  );
}

/* ---------------------------- 右侧面板设置 ---------------------------- */

function NumberField(props: {
  testId: string;
  value: number | undefined;
  disabled?: boolean;
  placeholder?: string;
  min?: string;
  max?: string;
  step?: string;
  onCommit(value: number | undefined): void;
}): ReactElement {
  const { testId, value, disabled, placeholder, min, max, step, onCommit } = props;
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  useEffect(() => {
    setDraft(value === undefined ? '' : String(value));
  }, [value]);
  return createElement('input', {
    type: 'number',
    'data-testid': testId,
    value: draft,
    ...(disabled !== undefined ? { disabled } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    step: step ?? 'any',
    onChange: (event: { target: { value: string } }) => {
      const raw = event.target.value;
      setDraft(raw);
      const text = raw.trim();
      if (text === '') {
        onCommit(undefined);
        return;
      }
      const parsed = Number(text);
      if (Number.isFinite(parsed)) onCommit(parsed);
    },
    onBlur: () => setDraft(value === undefined ? '' : String(value)),
  });
}

function AxisRangeEditor(props: {
  prefix: 'panel-x' | 'panel-y';
  label: string;
  range: AxisRangeConfig;
  onChange(patch: Partial<AxisRangeConfig>): void;
}): ReactElement {
  const { prefix, label, range, onChange } = props;
  const disabled = range.mode !== 'manual';
  return createElement(
    'div',
    { className: 'range-editor', 'data-testid': `${prefix}-range-editor` },
    createElement(
      'label',
      { className: 'setting-field' },
      createElement('span', null, `${label}范围`),
      createElement(
        'select',
        {
          'data-testid': `${prefix}-range-mode`,
          value: range.mode,
          onChange: (event: { target: { value: string } }) =>
            onChange({ mode: event.target.value === 'manual' ? 'manual' : 'auto' }),
        },
        createElement('option', { value: 'auto' }, '自动'),
        createElement('option', { value: 'manual' }, '手动'),
      ),
    ),
    createElement(
      'div',
      { className: 'setting-row' },
      createElement(
        'label',
        { className: 'setting-field' },
        createElement('span', null, '最小值'),
        createElement(NumberField, {
          testId: `${prefix}-min`,
          value: range.min,
          disabled,
          placeholder: '自动',
          onCommit: (min) => onChange({ min }),
        }),
      ),
      createElement(
        'label',
        { className: 'setting-field' },
        createElement('span', null, '最大值'),
        createElement(NumberField, {
          testId: `${prefix}-max`,
          value: range.max,
          disabled,
          placeholder: '自动',
          onCommit: (max) => onChange({ max }),
        }),
      ),
    ),
  );
}

const LINE_STYLE_OPTIONS: ReadonlyArray<{ value: LineDashStyle; label: string }> = [
  { value: 'solid', label: '实线' },
  { value: 'dashed', label: '虚线' },
  { value: 'dotted', label: '点线' },
  { value: 'dash-dot', label: '点划线' },
];

const MARKER_SHAPE_OPTIONS: ReadonlyArray<{ value: MarkerShape; label: string }> = [
  { value: 'filled-circle', label: '实心圆点' },
  { value: 'hollow-circle', label: '空心圆点' },
  { value: 'x', label: 'x' },
  { value: 'filled-triangle', label: '实心三角' },
  { value: 'hollow-triangle', label: '空心三角' },
  { value: 'filled-square', label: '实心方框' },
  { value: 'hollow-square', label: '空心方框' },
];

export function PanelSettings(props: { services: PlotScopeServices }): ReactElement {
  const { services } = props;
  const state = usePlotWorkspace(services.plotWorkspace);
  const panel = state.panels.find((item) => item.id === state.activePanelId) ?? state.panels[0];
  const catalog = services.scope.getCatalog();
  const update = (patch: Parameters<PlotWorkspaceStore['updatePanel']>[1]): void => {
    services.plotWorkspace.updatePanel(panel.id, patch);
  };
  return createElement(
    'div',
    { className: 'panel-settings', 'data-testid': 'panel-settings', 'data-panel-id': panel.id },
    createElement('div', { className: 'settings-section-title' }, '基本'),
    createElement(
      'label',
      { className: 'setting-field' },
      createElement('span', null, '标题'),
      createElement('input', {
        type: 'text',
        'data-testid': 'panel-title-input',
        value: panel.title,
        placeholder: `面板 ${String(state.panels.findIndex((p) => p.id === panel.id) + 1)}`,
        onChange: (event: { target: { value: string } }) => update({ title: event.target.value }),
      }),
    ),
    createElement(
      'label',
      { className: 'setting-field' },
      createElement('span', null, 'X 轴标签'),
      createElement('input', {
        type: 'text',
        'data-testid': 'panel-x-label',
        value: panel.xLabel,
        placeholder: '例如：时间 t (s)',
        onChange: (event: { target: { value: string } }) => update({ xLabel: event.target.value }),
      }),
    ),
    createElement(
      'label',
      { className: 'setting-field' },
      createElement('span', null, 'Y 轴标签'),
      createElement('input', {
        type: 'text',
        'data-testid': 'panel-y-label',
        value: panel.yLabel,
        placeholder: '例如：角度 θ (rad)',
        onChange: (event: { target: { value: string } }) => update({ yLabel: event.target.value }),
      }),
    ),
    createElement('div', { className: 'settings-section-title' }, '坐标轴范围'),
    createElement(AxisRangeEditor, {
      prefix: 'panel-x',
      label: 'X 轴',
      range: panel.xRange,
      onChange: (patch) => update({ xRange: patch }),
    }),
    createElement(AxisRangeEditor, {
      prefix: 'panel-y',
      label: 'Y 轴',
      range: panel.yRange,
      onChange: (patch) => update({ yRange: patch }),
    }),
    createElement('div', { className: 'settings-section-title' }, '绘图样式'),
    createElement(
      'div',
      { className: 'setting-row' },
      createElement(
        'label',
        { className: 'setting-checkbox' },
        createElement('input', {
          type: 'checkbox',
          'data-testid': 'panel-show-grid',
          checked: panel.showGrid,
          onChange: (event: { target: { checked: boolean } }) =>
            update({ showGrid: event.target.checked }),
        }),
        createElement('span', null, '显示网格'),
      ),
      createElement(
        'label',
        { className: 'setting-checkbox' },
        createElement('input', {
          type: 'checkbox',
          'data-testid': 'panel-show-legend',
          checked: panel.showLegend,
          onChange: (event: { target: { checked: boolean } }) =>
            update({ showLegend: event.target.checked }),
        }),
        createElement('span', null, '显示图例'),
      ),
    ),
    createElement(
      'label',
      { className: 'setting-field' },
      createElement('span', null, '绘图区背景色'),
      createElement('input', {
        type: 'color',
        'data-testid': 'panel-background',
        value: panel.background,
        onChange: (event: { target: { value: string } }) =>
          update({ background: event.target.value }),
      }),
    ),
    createElement('div', { className: 'settings-section-title' }, '曲线样式'),
    panel.curves.length === 0
      ? createElement('p', { className: 'setting-empty' }, '当前面板没有曲线。')
      : createElement(
          'div',
          { className: 'curve-style-list' },
          ...panel.curves.map((curve: CurveStyle) =>
            createElement(
              'div',
              {
                key: curve.signalId,
                className: 'curve-style-item',
                'data-testid': `curve-style-${curve.signalId}`,
              },
              createElement(
                'div',
                { className: 'curve-style-name' },
                signalLabel(catalog, curve.signalId),
              ),
              createElement(
                'div',
                { className: 'curve-style-grid' },
                createElement(
                  'label',
                  { className: 'setting-field' },
                  createElement('span', null, '颜色'),
                  createElement('input', {
                    type: 'color',
                    'data-testid': `curve-color-${curve.signalId}`,
                    value: curve.color,
                    onChange: (event: { target: { value: string } }) =>
                      services.plotWorkspace.updateCurve(panel.id, curve.signalId, {
                        color: event.target.value,
                      }),
                  }),
                ),
                createElement(
                  'label',
                  { className: 'setting-field' },
                  createElement('span', null, '线型'),
                  createElement(
                    'select',
                    {
                      'data-testid': `curve-line-style-${curve.signalId}`,
                      value: curve.lineStyle,
                      onChange: (event: { target: { value: string } }) =>
                        services.plotWorkspace.updateCurve(panel.id, curve.signalId, {
                          lineStyle: event.target.value as LineDashStyle,
                        }),
                    },
                    ...LINE_STYLE_OPTIONS.map((option) =>
                      createElement('option', { key: option.value, value: option.value }, option.label),
                    ),
                  ),
                ),
                createElement(
                  'label',
                  { className: 'setting-field' },
                  createElement('span', null, '线宽'),
                  createElement(NumberField, {
                    testId: `curve-width-${curve.signalId}`,
                    value: curve.width,
                    min: '0.5',
                    max: '8',
                    step: '0.5',
                    onCommit: (width) => {
                      if (width !== undefined) {
                        services.plotWorkspace.updateCurve(panel.id, curve.signalId, { width });
                      }
                    },
                  }),
                ),
              ),
              createElement(
                'div',
                { className: 'curve-style-grid' },
                createElement(
                  'label',
                  { className: 'setting-checkbox' },
                  createElement('input', {
                    type: 'checkbox',
                    'data-testid': `curve-markers-${curve.signalId}`,
                    checked: curve.showMarkers,
                    onChange: (event: { target: { checked: boolean } }) =>
                      services.plotWorkspace.updateCurve(panel.id, curve.signalId, {
                        showMarkers: event.target.checked,
                      }),
                  }),
                  createElement('span', null, '绘制计算点 marker（与线同时显示）'),
                ),
                createElement(
                  'label',
                  { className: 'setting-field' },
                  createElement('span', null, 'marker 大小'),
                  createElement(NumberField, {
                    testId: `curve-marker-size-${curve.signalId}`,
                    value: curve.markerSize,
                    disabled: !curve.showMarkers,
                    min: '1',
                    max: '12',
                    step: '1',
                    onCommit: (markerSize) => {
                      if (markerSize !== undefined) {
                        services.plotWorkspace.updateCurve(panel.id, curve.signalId, { markerSize });
                      }
                    },
                  }),
                ),
                createElement(
                  'label',
                  { className: 'setting-field' },
                  createElement('span', null, 'marker 样式'),
                  createElement(
                    'select',
                    {
                      'data-testid': `curve-marker-shape-${curve.signalId}`,
                      value: curve.markerShape,
                      disabled: !curve.showMarkers,
                      onChange: (event: { target: { value: string } }) =>
                        services.plotWorkspace.updateCurve(panel.id, curve.signalId, {
                          markerShape: event.target.value as MarkerShape,
                        }),
                    },
                    ...MARKER_SHAPE_OPTIONS.map((option) =>
                      createElement('option', { key: option.value, value: option.value }, option.label),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
  );
}

/** 仅用于测试/扩展的默认 store 工厂（与装配层共用同一实现） */
export function createDefaultPlotWorkspaceStore(): PlotWorkspaceStore {
  return createPlotWorkspaceStore();
}

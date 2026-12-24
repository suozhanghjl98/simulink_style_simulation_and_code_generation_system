/** T21 示波器与帧增量绘制：公共出口。 */
export { ScopeController } from './scopeController';
export type { ScopeControllerOptions } from './scopeController';
export { FrameSequencer } from './sequencer';
export { RollingColumn, RollingSignal } from './rolling';
export {
  buildAliasMap,
  buildSignalCatalog,
  catalogIds,
  enabledProbeIds,
  probeSeriesId,
} from './signals';
export { createUPlotAdapter } from './uPlotAdapter';
export type { UPlotAdapterOptions } from './uPlotAdapter';
export { ScopeSignalTree } from './signalTree';
export type { ScopeSignalTreeProps } from './signalTree';
export {
  CURVE_COLORS,
  PANEL_DEFAULT_HEIGHT,
  PANEL_MAX_COUNT,
  PANEL_MAX_HEIGHT,
  PANEL_MIN_COUNT,
  PANEL_MIN_HEIGHT,
  createPlotWorkspaceStore,
} from './plotWorkspace';
export type {
  AxisRangeConfig,
  AxisRangeMode,
  CurveStyle,
  CurveStylePatch,
  LineDashStyle,
  MarkerShape,
  PlotPanel,
  PlotPanelPatch,
  PlotTool,
  PlotWorkspaceState,
  PlotWorkspaceStore,
} from './plotWorkspace';
export {
  buildPanelPlotData,
  buildSeriesSpecs,
  dashPattern,
  panelStructureKey,
  resolveManualRange,
  seriesModeOf,
  signalLabel,
} from './plotModel';
export type { PanelSeriesSpec } from './plotModel';
export {
  PanelSettings,
  PlotPanelsBoard,
  ScopeSidebar,
} from './plotPanels';
export type { PlotScopeServices } from './plotPanels';
export type * from './types';

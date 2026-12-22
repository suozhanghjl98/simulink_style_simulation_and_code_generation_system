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
export type * from './types';

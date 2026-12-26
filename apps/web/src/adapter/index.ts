/**
 * T17 EditorAdapter 公开入口。
 *
 * 上游库 API 只在本包内出现；外部一律通过 T00 冻结的 `EditorAdapter` /
 * `ViewSelector` / `CanvasModel` 契约与本包交互（1.4.5 维护约束）。
 */
export { createEditorAdapter, default } from './editorAdapter';
export type { EditorAdapterHandle, EditorAdapterOptions, FocusState } from './editorAdapter';
export {
  buildCanvasModel,
  createViewSelector,
  defaultPortLabelsVisible,
  selectCanvasModel,
  selectDocument,
} from './selector';
export type { CanvasNodeData, SelectorOptions } from './selector';
export {
  foldEvent,
  foldEvents,
  isValidConnection,
  nextLineId,
} from './events';
export { buildDuplicatePlan } from './duplicatePlan';
export { planAutoAdjust } from './autoAdjust';
export type { AutoAdjustOptions, AutoAdjustResult } from './autoAdjust';
export { planExpandSpacing } from './expandSpacing';
export type { ExpandSpacingOptions, ExpandSpacingResult } from './expandSpacing';
export { isCanvasMoveFeasible } from './xyflow';
export { isRoutingFeasible } from './routing';
export type {
  DuplicatePlan,
  DuplicatePlanBlock,
  DuplicatePlanLine,
  DuplicatePlanNode,
} from './duplicatePlan';
export type {
  AdapterEvent,
  ConnectionEvent,
  FoldContext,
  FoldOptions,
  NodeGeometryPatch,
} from './events';
export {
  COMPACT_NODE_HEIGHT,
  COMPACT_NODE_WIDTH,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  defaultNodeSize,
  GRID_COLUMNS,
  GRID_ORIGIN_X,
  GRID_ORIGIN_Y,
  GRID_SIZE,
  GRID_STEP_X,
  GRID_STEP_Y,
  THIN_NODE_HEIGHT,
  defaultGridLayout,
  isThinBlockType,
  isThinCanvasNode,
  nodePortAnchors,
  normalizedRect,
  portAnchors,
  quantizePoint,
  quantizePoints,
  quantizeToGrid,
  thinNodeRect,
} from './geometry';
export type { Point, Rect } from './geometry';
export {
  DEFAULT_NODE_APPEARANCE,
  defaultNodeAppearance,
  normalizeNodeColor,
  resolveNodeAppearance,
  sanitizeNodeAppearance,
} from './nodeAppearance';
export type { ResolvedNodeAppearance } from './nodeAppearance';

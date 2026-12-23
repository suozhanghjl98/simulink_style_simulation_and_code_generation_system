/** T22 运行控制与帧式 WebSocket 客户端公开入口。 */
export { FrameChannel, FrameChannelDisconnectedError } from './frameChannel';
export { RunController } from './runController';
export type { ParamChangeResult, RunControllerOptions } from './runController';
export { createRunControlPanel, solverSupportsAdaptiveRollback } from './panel';
export type { RunControlPanel, RunControlPanelOptions } from './panel';
export {
  normalizeInputSources,
  validateSetParamTarget,
} from './inputSources';
export type { InputSourceSpec, TunableInput } from './inputSources';
export type {
  AckListener,
  AckResult,
  ChannelState,
  CommandExtras,
  FrameChannelOptions,
  FrameListener,
  SocketFactory,
  SocketLike,
  StateListener,
} from './types';

/**
 * T22 运行控制与帧式 WebSocket 客户端：本地类型。
 *
 * 只依赖冻结契约 `@ode/contracts`；不 import 同波次其他任务的实现。
 * 消息形状严格取 `packages/contracts/src/runtime.ts` 的
 * ControlMessage / AckMessage / WireMessage 与 `plans.ts` 的 Frame。
 */
import type {
  AckMessage,
  ControlMessage,
  Diagnostic,
  Frame,
  RuntimeCommandType,
} from '@ode/contracts';

/** 浏览器 WebSocket 与 node `ws` 都兼容的最小接口（便于注入 mock 传输）。 */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string) => SocketLike;

export type ChannelState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

/** 一次 `{kind:"cmd",seq,...}` 与其 `{kind:"ack",seq}` 的配对结果。 */
export interface AckResult {
  seq: number;
  ok: boolean;
  diagnostic?: Diagnostic;
}

export interface FrameChannelOptions {
  url: string;
  /** 默认取 globalThis.WebSocket；测试可注入本地 ws 服务端的客户端实现。 */
  createSocket?: SocketFactory;
  /** 命令序号起点（默认 0，首次发出为 1）；重连绝不重置。 */
  initialSeq?: number;
  /** 关闭后是否自动重连，默认 true。 */
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  /** 0 表示不启用 ack 超时。 */
  ackTimeoutMs?: number;
}

export type FrameListener = (frame: Frame) => void;
export type AckListener = (ack: AckMessage) => void;
export type StateListener = (state: ChannelState) => void;

/** send 的额外字段只允许 name/value/stop，与 ControlMessage 一致。 */
export type CommandExtras = Pick<ControlMessage, 'name' | 'value' | 'stop'>;

export type { RuntimeCommandType };

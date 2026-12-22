/**
 * T22 帧式 WebSocket 客户端。
 *
 * 契约（03 号 4 节）：控制消息 `{kind:"cmd", seq, cmd, ...}` 与帧消息在
 * 同一 WebSocket 上以 `kind` 区分；命令在帧边界生效并回 `{kind:"ack", seq}`。
 *
 * 因果实现要点：
 *  - seq 由单一单调计数器产生，重连不重置；
 *  - 同一时刻只有一条命令在途（队头），所以 ack 顺序恒等于命令顺序；
 *  - `kind:"frame"` 立即同步投递给订阅者，命令 Promise 只在匹配
 *    `ack.seq`（服务端帧边界处发出）后兑现，故订阅者看到的帧一定不晚于
 *    该命令生效的边界；帧数据不做任何绘图或语义计算。
 */
import type {
  AckMessage,
  ControlMessage,
  Frame,
  RuntimeCommandType,
  WireMessage,
} from '@ode/contracts';
import type {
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

interface QueuedCommand {
  seq: number;
  cmd: RuntimeCommandType;
  name?: string;
  value?: number;
  stop?: number;
  resolve: (result: AckResult) => void;
  reject: (error: Error) => void;
}

export class FrameChannelDisconnectedError extends Error {
  constructor(seq: number) {
    super(`connection closed before ack.seq=${seq}`);
    this.name = 'FrameChannelDisconnectedError';
  }
}

const defaultSocketFactory: SocketFactory = (url: string): SocketLike => {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => unknown }).WebSocket;
  if (!Ctor) {
    throw new Error('WebSocket unavailable: pass FrameChannelOptions.createSocket');
  }
  return new Ctor(url) as SocketLike;
};

function toText(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (data && typeof data === 'object' && 'toString' in data) {
    // node ws 的 Buffer
    return String(data);
  }
  return undefined;
}

export class FrameChannel {
  private readonly url: string;
  private readonly createSocket: SocketFactory;
  private readonly autoReconnect: boolean;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly ackTimeoutMs: number;

  private socket: SocketLike | null = null;
  private seqCounter: number;
  private epoch = 0;
  private state: ChannelState = 'idle';
  private queue: QueuedCommand[] = [];
  private inFlight: QueuedCommand | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private ackTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  private frameListeners = new Set<FrameListener>();
  private ackListeners = new Set<AckListener>();
  private stateListeners = new Set<StateListener>();

  /** 最近一次兑现的命令 seq，单调不减；帧边界因果的观测点。 */
  private lastAckSeqValue = -1;
  /** 最近收到的 Frame.seq（帧自增序号，与命令 seq 不同域）。 */
  private lastFrameSeqValue = -1;

  constructor(options: FrameChannelOptions) {
    this.url = options.url;
    this.createSocket = options.createSocket ?? defaultSocketFactory;
    this.seqCounter = options.initialSeq ?? 0;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 25;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 1000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 20;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 0;
  }

  /** 已发出的最大命令 seq；断线重连后只增不减。 */
  get seq(): number {
    return this.seqCounter;
  }

  get lastAckSeq(): number {
    return this.lastAckSeqValue;
  }

  get lastFrameSeq(): number {
    return this.lastFrameSeqValue;
  }

  get status(): ChannelState {
    return this.state;
  }

  get connectionEpoch(): number {
    return this.epoch;
  }

  get pendingCount(): number {
    return this.queue.length + (this.inFlight ? 1 : 0);
  }

  connect(): void {
    if (this.disposed || this.socket) return;
    this.clearReconnectTimer();
    const epoch = ++this.epoch;
    this.setState(epoch === 1 ? 'connecting' : 'reconnecting');
    let socket: SocketLike;
    try {
      socket = this.createSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.disposed || this.epoch !== epoch) {
        socket.close();
        return;
      }
      this.reconnectAttempts = 0;
      this.setState('open');
      this.pump();
    };
    socket.onmessage = (event) => {
      if (this.disposed || this.epoch !== epoch) return;
      this.handleData(event.data);
    };
    socket.onerror = () => {
      // onclose 随后到达，统一在 onclose 中做重连与在途命令处理。
    };
    socket.onclose = () => {
      if (this.disposed || this.epoch !== epoch) return;
      this.socket = null;
      this.failInFlight();
      this.setState('closed');
      this.scheduleReconnect();
    };
  }

  /** 发出 `{kind:"cmd",seq,...}`；Promise 仅在匹配 `{kind:"ack",seq}` 后兑现。 */
  send(cmd: RuntimeCommandType, extras: CommandExtras = {}): Promise<AckResult> {
    if (this.disposed) {
      return Promise.reject(new Error('FrameChannel is closed'));
    }
    const seq = ++this.seqCounter;
    return new Promise<AckResult>((resolve, reject) => {
      this.queue.push({ seq, cmd, ...extras, resolve, reject });
      this.pump();
    });
  }

  onFrame(listener: FrameListener): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onAck(listener: AckListener): () => void {
    this.ackListeners.add(listener);
    return () => this.ackListeners.delete(listener);
  }

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  waitForOpen(timeoutMs = 5000): Promise<void> {
    if (this.state === 'open') return Promise.resolve();
    if (this.disposed) return Promise.reject(new Error('FrameChannel is closed'));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error('FrameChannel.waitForOpen timeout'));
      }, timeoutMs);
      const off = this.onState((state) => {
        if (state === 'open') {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
  }

  /** 彻底关闭：停止重连、清理定时器与订阅、拒绝所有在途/排队命令。 */
  close(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearReconnectTimer();
    this.clearAckTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    }
    const error = new Error('FrameChannel is closed');
    if (this.inFlight) {
      this.inFlight.reject(error);
      this.inFlight = null;
    }
    const queued = this.queue;
    this.queue = [];
    for (const item of queued) item.reject(error);
    this.frameListeners.clear();
    this.ackListeners.clear();
    this.setState('closed');
    this.stateListeners.clear();
  }

  private pump(): void {
    if (this.disposed || this.inFlight || this.state !== 'open' || !this.socket) return;
    // readyState === 1 (OPEN)：连接正在关闭时不再发送，等 onclose 触发重连。
    if (this.socket.readyState !== 1) return;
    const item = this.queue.shift();
    if (!item) return;
    this.inFlight = item;
    const message: ControlMessage = {
      kind: 'cmd',
      seq: item.seq,
      cmd: item.cmd,
      ...(item.name !== undefined ? { name: item.name } : {}),
      ...(item.value !== undefined ? { value: item.value } : {}),
      ...(item.stop !== undefined ? { stop: item.stop } : {}),
    };
    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      this.inFlight = null;
      item.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
      return;
    }
    if (this.ackTimeoutMs > 0) {
      this.ackTimer = setTimeout(() => {
        this.ackTimer = null;
        if (this.inFlight !== item) return;
        this.inFlight = null;
        item.reject(new Error(`ack timeout for seq=${item.seq}`));
        this.pump();
      }, this.ackTimeoutMs);
    }
  }

  private handleData(raw: unknown): void {
    const text = toText(raw);
    if (text === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const message = parsed as WireMessage;
    switch (message.kind) {
      case 'frame': {
        const frame = message as Frame;
        this.lastFrameSeqValue = frame.seq;
        // 帧数据只交给订阅者（T21 绘图），本卡不重采样、不推导、不仿真。
        for (const listener of [...this.frameListeners]) listener(frame);
        return;
      }
      case 'ack': {
        const ack = message as AckMessage;
        for (const listener of [...this.ackListeners]) listener(ack);
        this.handleAck(ack);
        return;
      }
      default:
        // kind:"cmd" 是客户端上行消息；下行 cmd 与其他 kind 一概忽略。
        return;
    }
  }

  private handleAck(ack: AckMessage): void {
    const item = this.inFlight;
    if (!item || typeof ack.seq !== 'number' || ack.seq !== item.seq) {
      // 乱序/重复/陈旧 ack 绝不兑现别的命令，保证命令与 ack 一一对应。
      return;
    }
    this.clearAckTimer();
    this.inFlight = null;
    if (ack.seq <= this.lastAckSeqValue) return;
    this.lastAckSeqValue = ack.seq;
    item.resolve({
      seq: ack.seq,
      ok: ack.ok !== false,
      ...(ack.diagnostic ? { diagnostic: ack.diagnostic } : {}),
    });
    this.pump();
  }

  private failInFlight(): void {
    this.clearAckTimer();
    const item = this.inFlight;
    this.inFlight = null;
    if (item) item.reject(new FrameChannelDisconnectedError(item.seq));
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.autoReconnect || this.reconnectTimer) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.setState('closed');
      return;
    }
    const delay = Math.min(
      this.maxReconnectDelayMs,
      this.reconnectDelayMs * 2 ** this.reconnectAttempts,
    );
    this.reconnectAttempts += 1;
    this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private setState(state: ChannelState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of [...this.stateListeners]) listener(state);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== null) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
  }
}

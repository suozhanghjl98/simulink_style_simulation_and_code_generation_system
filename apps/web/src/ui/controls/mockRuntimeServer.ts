/**
 * T22 自测用本地 mock WebSocket 服务端（不是其他卡的实现）。
 * 真实 API 集成在 T24；本文件只在 controls 目录下作为测试夹具使用。
 * 每个用例结束必须 `await server.close()`，它会终止所有客户端并关闭监听。
 */
import { WebSocket, WebSocketServer } from 'ws';
import type { AckMessage, ControlMessage, Diagnostic, Frame } from '@ode/contracts';

export interface ReceivedCommand {
  message: ControlMessage;
  /** 服务端第几次连接上收到该命令（用于断线重连断言）。 */
  connectionEpoch: number;
}

export type CommandHandler = (cmd: ControlMessage, server: MockRuntimeServer) => void;

export interface MockRuntimeServerOptions {
  /** 自定义处理：给出时由处理器自行 emitFrame / ack（可模拟帧边界延迟）。 */
  onCommand?: CommandHandler;
  /** 默认处理器是否在 ack 前先推一帧（模拟"帧边界生效"），默认 true。 */
  frameBeforeAck?: boolean;
}

export class MockRuntimeServer {
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WebSocket>();
  private readonly frameBeforeAck: boolean;
  private frameSeqCounter = 0;
  private epoch = 0;
  private closed = false;
  private params: Record<string, number> = { u: 1 };

  readonly url: string;
  readonly commands: ReceivedCommand[] = [];
  readonly acks: AckMessage[] = [];
  readonly frames: Frame[] = [];
  onCommand?: CommandHandler;

  private constructor(wss: WebSocketServer, url: string, options: MockRuntimeServerOptions) {
    this.wss = wss;
    this.url = url;
    this.frameBeforeAck = options.frameBeforeAck ?? true;
    this.onCommand = options.onCommand;
    this.wss.on('connection', (socket) => {
      this.epoch += 1;
      const currentEpoch = this.epoch;
      this.clients.add(socket);
      socket.on('close', () => this.clients.delete(socket));
      socket.on('message', (raw) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(raw)) as unknown;
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object') return;
        const message = parsed as ControlMessage;
        if (message.kind !== 'cmd') return;
        this.commands.push({ message, connectionEpoch: currentEpoch });
        if (this.onCommand) {
          this.onCommand(message, this);
          return;
        }
        // 默认：命令在帧边界生效；边界前的帧用旧参数值，随后回 ack。
        if (this.frameBeforeAck) this.emitFrame(this.makeFrame());
        if (
          message.cmd === 'set_param' &&
          typeof message.name === 'string' &&
          typeof message.value === 'number'
        ) {
          this.params[message.name] = message.value;
        }
        this.ack(message.seq);
      });
    });
  }

  static start(options: MockRuntimeServerOptions = {}): Promise<MockRuntimeServer> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    return new Promise<MockRuntimeServer>((resolve, reject) => {
      wss.once('listening', () => {
        const address = wss.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        resolve(new MockRuntimeServer(wss, `ws://127.0.0.1:${port}`, options));
      });
      wss.once('error', reject);
    });
  }

  get connectionCount(): number {
    return this.epoch;
  }

  get openClientCount(): number {
    return this.clients.size;
  }

  get paramValues(): Readonly<Record<string, number>> {
    return { ...this.params };
  }

  /** 按当前参数值构造一帧（Frame 契约字段齐全）。 */
  makeFrame(): Frame {
    const seq = ++this.frameSeqCounter;
    const value = this.params['u'] ?? 0;
    return {
      kind: 'frame',
      seq,
      t0: (seq - 1) * 0.04,
      t1: seq * 0.04,
      signals: [{ id: 'u', t: [(seq - 1) * 0.04], v: [value] }],
      state: 'running',
    };
  }

  emitFrame(frame: Frame): void {
    this.frames.push(frame);
    this.broadcast(frame);
  }

  ack(seq: number, ok = true, diagnostic?: Diagnostic): void {
    const message: AckMessage = {
      kind: 'ack',
      seq,
      ok,
      ...(diagnostic ? { diagnostic } : {}),
    };
    this.acks.push(message);
    this.broadcast(message);
  }

  /** 模拟断线：终止所有已连接客户端，触发客户端自动重连。 */
  dropConnections(): void {
    for (const socket of [...this.clients]) socket.terminate();
  }

  /** 测试结束必须调用：终止客户端并关闭监听，避免残留句柄。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const socket of [...this.clients]) socket.terminate();
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private broadcast(message: Frame | AckMessage): void {
    const text = JSON.stringify(message);
    for (const socket of this.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(text);
    }
  }
}

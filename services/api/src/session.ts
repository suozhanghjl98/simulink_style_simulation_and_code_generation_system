/**
 * WebSocket 会话：帧转发 + 命令在帧边界生效 + ack 因果。
 * 本文件不做数值积分、不做语义计算；全部通过注入的作业管理器驱动。
 */
import {
  makeDiagnostic,
  type AckMessage,
  type ControlMessage,
  type Frame,
  type SolverConfig,
  type WireMessage,
} from '@ode/contracts';
import type { WebSocket } from 'ws';
import { FrameBoundaryQueue } from './frameBoundary';
import type { CompileJobManager, RunJobManager } from './jobs';
import type { ModelStore } from './modelStore';
import type { CommandEffect } from './types';

export interface WsSessionOptions {
  socket: WebSocket;
  modelId: string;
  store: ModelStore;
  compileJobs: CompileJobManager;
  runJobs: RunJobManager;
  getConfig: (modelId: string) => SolverConfig;
  /** 持久化本次运行使用的 SolverConfig（与 HTTP config 路由共用 store） */
  setConfig?: (modelId: string, config: SolverConfig) => void;
  /** 是否存在正在产帧的运行作业（决定空闲时立即 flush 边界） */
  framesInFlight?: () => boolean;
}

function parseMessage(raw: unknown): ControlMessage | undefined {
  let text: string;
  if (typeof raw === 'string') text = raw;
  else if (raw instanceof ArrayBuffer) text = new TextDecoder().decode(new Uint8Array(raw));
  else if (ArrayBuffer.isView(raw)) {
    text = new TextDecoder().decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  } else if (raw && typeof raw === 'object') text = String(raw);
  else return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const message = parsed as Partial<ControlMessage>;
  // 同一通道以 kind 区分：只有 cmd 是入站消息，frame/ack 由服务端发出
  if (message.kind !== 'cmd' || typeof message.cmd !== 'string' || !Number.isFinite(message.seq)) {
    return undefined;
  }
  return message as ControlMessage;
}

export class WsSession {
  readonly modelId: string;
  readonly queue: FrameBoundaryQueue;
  private readonly socket: WebSocket;
  private readonly store: ModelStore;
  private readonly compileJobs: CompileJobManager;
  private readonly runJobs: RunJobManager;
  private readonly getConfig: (modelId: string) => SolverConfig;
  private readonly setConfig?: (modelId: string, config: SolverConfig) => void;
  private readonly framesInFlight?: () => boolean;
  private closed = false;
  /** 会话内帧序号：跨运行作业连续，新页面始终从 0 开始 */
  private nextFrameSeq = 0;

  constructor(options: WsSessionOptions) {
    this.modelId = options.modelId;
    this.socket = options.socket;
    this.store = options.store;
    this.compileJobs = options.compileJobs;
    this.runJobs = options.runJobs;
    this.getConfig = options.getConfig;
    this.setConfig = options.setConfig;
    this.framesInFlight = options.framesInFlight;
    this.queue = new FrameBoundaryQueue(
      (cmd) => this.apply(cmd),
      (ack) => this.send(ack),
    );
    this.socket.on('message', (raw: unknown) => this.onMessage(raw));
    this.socket.on('close', () => {
      this.closed = true;
    });
  }

  private send(message: WireMessage): void {
    if (this.closed) return;
    this.socket.send(JSON.stringify(message));
  }

  private onMessage(raw: unknown): void {
    const cmd = parseMessage(raw);
    if (!cmd) return;
    this.queue.enqueue(cmd);
    // 空闲（无帧在途）即为帧边界；有帧在途时由 forwardFrame 之后的边界 flush
    if (!(this.framesInFlight?.() ?? false)) void this.queue.atFrameBoundary();
  }

  /**
   * 帧转发：先发 {kind:"frame"}，再让命令在该帧边界生效。
   * Frame.seq 属于求解器作业内的局部序号（每次新作业从 0 开始），
   * 会话作为帧网关重新编号，保证同一通道上帧序号严格连续单调：
   * 后来接入的页面不会因旧作业的大序号把新作业的帧全部判为过期。
   */
  forwardFrame(frame: Frame): void {
    const seq = this.nextFrameSeq;
    this.nextFrameSeq += 1;
    this.queue.currentFrameSeq = seq;
    this.send({ ...frame, seq });
  }

  atFrameBoundary(): Promise<void> {
    return this.queue.atFrameBoundary();
  }

  destroy(): void {
    this.closed = true;
    this.socket.terminate();
  }

  private async apply(cmd: ControlMessage): Promise<CommandEffect> {
    switch (cmd.cmd) {
      case 'compile':
        return this.applyCompile();
      case 'run':
        return this.applyRun(cmd);
      case 'pause':
        return this.applySimple('pause');
      case 'resume':
        return this.applySimple('resume');
      case 'stop':
        return this.applySimple('stop');
      case 'single-frame': {
        const id = this.runJobs.currentId;
        if (!id) return this.noRunJob();
        await this.runJobs.tick(id);
        return { ok: true };
      }
      case 'set_param': {
        const id = this.runJobs.currentId;
        if (!id || typeof cmd.name !== 'string' || typeof cmd.value !== 'number') {
          return {
            ok: false,
            diagnostic: makeDiagnostic('E_PARAM', 'set_param requires a tunable name and numeric value', '/value'),
          };
        }
        const result = await this.runJobs.setParam(id, cmd.name, cmd.value);
        return { ok: result.ok, ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) };
      }
      default:
        return {
          ok: false,
          diagnostic: makeDiagnostic('E_SCHEMA', `unknown command: ${cmd.cmd}`, '/cmd'),
        };
    }
  }

  /** 编译请求只提交 semanticHash；去重由作业层按 cacheKey 处理 */
  private async applyCompile(): Promise<CommandEffect> {
    const hash = this.store.currentSemanticHash(this.modelId);
    if (!hash) {
      return { ok: false, diagnostic: makeDiagnostic('E_SCHEMA', 'no model semantic saved', '/semantic') };
    }
    const version = this.store.latest(this.modelId)?.version ?? 0;
    const job = this.compileJobs.submit(this.modelId, version, hash);
    const done = await this.compileJobs.wait(job.id);
    if (done.status !== 'succeeded' || !done.result?.ok) {
      return {
        ok: false,
        diagnostic: done.result?.diagnostics[0] ?? makeDiagnostic('E_SCHEMA', done.error ?? 'compile failed', '/compile'),
      };
    }
    return { ok: true };
  }

  /** run 携带 stop 时覆盖停止时间；不带 stop 表示清除既有停止时间（不限）。 */
  private async applyRun(cmd: ControlMessage): Promise<CommandEffect> {
    const config: SolverConfig = { ...this.getConfig(this.modelId) };
    delete config.stop;
    if (cmd.stop !== undefined) {
      if (!Number.isFinite(cmd.stop) || cmd.stop <= 0) {
        return {
          ok: false,
          diagnostic: makeDiagnostic('E_PARAM', 'stop time must be a finite positive number', '/stop'),
        };
      }
      config.stop = cmd.stop;
    }
    const currentHash = this.store.currentSemanticHash(this.modelId);
    const findSucceeded = () =>
      this.compileJobs
        .list()
        .filter(
          (record) =>
            record.request.modelId === this.modelId &&
            record.status === 'succeeded' &&
            (currentHash === undefined || record.request.semanticHash === currentHash),
        )
        .at(-1);
    let job = findSucceeded();
    if (!job) {
      const effect = await this.applyCompile();
      if (!effect.ok) return effect;
      job = findSucceeded();
    }
    if (!job) return { ok: false, diagnostic: makeDiagnostic('E_SCHEMA', 'compile job missing', '/compile') };
    try {
      this.setConfig?.(this.modelId, config);
      await this.runJobs.start(this.modelId, job.id, job.result?.executable, config);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        diagnostic: makeDiagnostic('E_SCHEMA', error instanceof Error ? error.message : String(error), '/run'),
      };
    }
  }

  private async applySimple(action: 'pause' | 'resume' | 'stop'): Promise<CommandEffect> {
    const id = this.runJobs.currentId;
    if (!id) return this.noRunJob();
    try {
      if (action === 'pause') await this.runJobs.pause(id);
      else if (action === 'resume') await this.runJobs.resume(id);
      else await this.runJobs.stop(id);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        diagnostic: makeDiagnostic('E_SCHEMA', error instanceof Error ? error.message : String(error), `/${action}`),
      };
    }
  }

  private noRunJob(): CommandEffect {
    return { ok: false, diagnostic: makeDiagnostic('E_SCHEMA', 'no active run job', '/run') };
  }

  get lastAckSeq(): number {
    return this.queue.lastAppliedSeq;
  }

  get acks(): readonly AckMessage[] {
    return this.queue.acks;
  }
}

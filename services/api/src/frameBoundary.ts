/**
 * 同一 WebSocket 的帧 / 命令 / ack 通道与帧边界控制。
 *
 * 契约（03 号 4 节、runtime.ts WireMessage）：
 *  - `{kind:"frame"}` 与 `{kind:"cmd", seq, cmd, ...}` 以 kind 区分；
 *  - 命令排队，只在帧边界（一帧转发完成、或空闲无帧在途）串行生效；
 *  - 生效后回 `{kind:"ack", seq}`，ack.seq 恒等于触发它的 cmd.seq，
 *    ack 顺序恒等于命令到达顺序（因果一致，不回退）。
 */
import { makeDiagnostic, type AckMessage, type ControlMessage } from '@ode/contracts';
import type { CommandApplier } from './types';

export interface AppliedCommand {
  cmd: ControlMessage;
  ack: AckMessage;
  /** 该命令生效时最近转发的帧序号，用于验证"帧边界生效" */
  frameSeq: number;
}

export class FrameBoundaryQueue {
  private readonly apply: CommandApplier;
  private readonly send: (ack: AckMessage) => void;
  private readonly pending: ControlMessage[] = [];
  /** 观测：按生效顺序记录 */
  readonly applied: AppliedCommand[] = [];
  readonly acks: AckMessage[] = [];
  currentFrameSeq = 0;
  private processing = false;
  private lastAppliedSeqValue = -1;

  constructor(apply: CommandApplier, send: (ack: AckMessage) => void) {
    this.apply = apply;
    this.send = send;
  }

  get lastAppliedSeq(): number {
    return this.lastAppliedSeqValue;
  }

  get isProcessing(): boolean {
    return this.processing;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /** 收到命令：排队；回退/重复的 seq 不重复生效，只回一个因果一致的 ack */
  enqueue(cmd: ControlMessage): void {
    if (!Number.isFinite(cmd.seq) || cmd.seq <= this.lastAppliedSeqValue) {
      this.emitAck(cmd, {
        ok: false,
        diagnostic: makeDiagnostic(
          'E_SCHEMA',
          `command seq ${cmd.seq} is not newer than applied seq ${this.lastAppliedSeqValue}`,
          '/seq',
        ),
      });
      return;
    }
    this.pending.push(cmd);
  }

  /** 帧边界：串行生效全部挂起命令并逐条回 ack */
  async atFrameBoundary(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.pending.length > 0) {
        const cmd = this.pending.shift() as ControlMessage;
        let effect;
        try {
          effect = await this.apply(cmd);
        } catch (error) {
          effect = {
            ok: false,
            diagnostic: makeDiagnostic(
              'E_SCHEMA',
              error instanceof Error ? error.message : String(error),
              '/cmd',
            ),
          };
        }
        this.lastAppliedSeqValue = cmd.seq;
        this.emitAck(cmd, effect);
      }
    } finally {
      this.processing = false;
    }
  }

  private emitAck(cmd: ControlMessage, effect: { ok: boolean; diagnostic?: AckMessage['diagnostic'] }): void {
    const ack: AckMessage = {
      kind: 'ack',
      seq: cmd.seq,
      ok: effect.ok,
      ...(effect.diagnostic ? { diagnostic: effect.diagnostic } : {}),
    };
    this.acks.push(ack);
    if (cmd.kind === 'cmd') {
      this.applied.push({ cmd, ack, frameSeq: this.currentFrameSeq });
    }
    this.send(ack);
  }
}

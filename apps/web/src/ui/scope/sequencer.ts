/**
 * Frame.seq 排序器：按 seq 增量绘制的前提。
 *
 * - 重复 seq 与过期（乱序迟到）帧直接丢弃，绝不回写已绘制的曲线；
 * - 出现缺口时先进入有界重排缓冲，等到齐后按 seq 升序连续提交；
 * - 缓冲超过上限则跳过缺口强制推进，保证缓冲与绘制成本恒定（内存稳定）。
 */
import type { Frame } from '@ode/contracts';

export class FrameSequencer {
  private readonly maxPendingFrames: number;
  private lastSeqValue: number;
  private readonly pending = new Map<number, Frame>();

  duplicateFrames = 0;
  staleFrames = 0;
  gapFrames = 0;
  appliedFrames = 0;
  bufferedFrames = 0;

  constructor(options: { startSeq?: number; maxPendingFrames?: number } = {}) {
    this.lastSeqValue = options.startSeq ?? -1;
    this.maxPendingFrames = Math.max(0, Math.floor(options.maxPendingFrames ?? 16));
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  /** 返回本帧触发的可提交帧（按 seq 严格升序、连续）。 */
  push(frame: Frame): Frame[] {
    const seq = frame.seq;
    if (!Number.isInteger(seq) || seq < 0 || frame.kind !== 'frame') {
      this.staleFrames += 1;
      return [];
    }
    if (seq === this.lastSeqValue || this.pending.has(seq)) {
      this.duplicateFrames += 1;
      return [];
    }
    if (seq < this.lastSeqValue) {
      this.staleFrames += 1;
      return [];
    }
    const ready: Frame[] = [];
    if (seq === this.lastSeqValue + 1) {
      ready.push(frame);
      this.lastSeqValue = seq;
      ready.push(...this.drain());
    } else if (this.maxPendingFrames === 0) {
      // 不缓冲：把缺口记为丢失，直接推进到本帧，绘制顺序仍按 seq 单调不减
      this.gapFrames += 1;
      ready.push(frame);
      this.lastSeqValue = seq;
      ready.push(...this.drain());
    } else {
      this.pending.set(seq, frame);
      this.bufferedFrames += 1;
      if (this.pending.size > this.maxPendingFrames) {
        let earliest = Number.POSITIVE_INFINITY;
        for (const key of this.pending.keys()) earliest = Math.min(earliest, key);
        this.gapFrames += 1;
        this.lastSeqValue = earliest - 1; // 跳过缺口
        ready.push(...this.drain());
      }
    }
    this.appliedFrames += ready.length;
    return ready;
  }

  /** 从 pending 中按 seq 连续取出，直到出现缺口。 */
  private drain(): Frame[] {
    const out: Frame[] = [];
    let next = this.lastSeqValue + 1;
    while (this.pending.has(next)) {
      const frame = this.pending.get(next) as Frame;
      this.pending.delete(next);
      out.push(frame);
      this.lastSeqValue = next;
      next += 1;
    }
    return out;
  }
}

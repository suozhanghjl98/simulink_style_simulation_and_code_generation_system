import { describe, expect, it } from 'vitest';
import type { AckMessage } from '@ode/contracts';
import { FrameBoundaryQueue } from './frameBoundary';

const cmd = (seq: number, name: string) => ({ kind: 'cmd' as const, seq, cmd: name });

describe('T16 WebSocket 帧边界与 ack.seq 因果', () => {
  it('命令只在帧边界生效，ack 按命令到达顺序逐条回复', async () => {
    const applied: string[] = [];
    const sent: AckMessage[] = [];
    const queue = new FrameBoundaryQueue(
      (message) => {
        applied.push(message.cmd);
        return { ok: true };
      },
      (ack) => sent.push(ack),
    );

    queue.enqueue(cmd(1, 'pause'));
    expect(applied).toEqual([]);
    expect(queue.pendingCount).toBe(1);
    queue.currentFrameSeq = 7;
    await queue.atFrameBoundary();
    expect(applied).toEqual(['pause']);
    expect(sent).toEqual([{ kind: 'ack', seq: 1, ok: true }]);
    expect(queue.applied[0].frameSeq).toBe(7);
    expect(queue.applied[0].ack.seq).toBe(queue.applied[0].cmd.seq);

    queue.enqueue(cmd(2, 'resume'));
    queue.enqueue(cmd(3, 'stop'));
    queue.currentFrameSeq = 8;
    await queue.atFrameBoundary();
    expect(sent.map((ack) => ack.seq)).toEqual([1, 2, 3]);
    expect(sent.every((ack) => ack.kind === 'ack' && ack.ok === true)).toBe(true);
    expect(queue.lastAppliedSeq).toBe(3);
    expect(queue.applied.slice(1).every((entry) => entry.frameSeq === 8)).toBe(true);
  });

  it('回退 / 重复 seq 不重复生效，ack.seq 仍与命令一致', async () => {
    const applied: string[] = [];
    const sent: AckMessage[] = [];
    const queue = new FrameBoundaryQueue(
      (message) => {
        applied.push(message.cmd);
        return { ok: true };
      },
      (ack) => sent.push(ack),
    );
    queue.enqueue(cmd(1, 'run'));
    await queue.atFrameBoundary();
    queue.enqueue(cmd(1, 'run'));
    await queue.atFrameBoundary();
    expect(applied).toEqual(['run']);
    expect(sent.at(-1)).toMatchObject({ kind: 'ack', seq: 1, ok: false });
    expect(sent.at(-1)?.diagnostic?.code).toBe('E_SCHEMA');
    expect(queue.lastAppliedSeq).toBe(1);
  });

  it('命令执行异常回 ok:false 的 ack，不破坏后续因果', async () => {
    const sent: AckMessage[] = [];
    const queue = new FrameBoundaryQueue(
      (message) => {
        if (message.cmd === 'run') throw new Error('solver failed');
        return { ok: true };
      },
      (ack) => sent.push(ack),
    );
    queue.enqueue(cmd(1, 'run'));
    queue.enqueue(cmd(2, 'stop'));
    await queue.atFrameBoundary();
    expect(sent.map((ack) => [ack.seq, ack.ok])).toEqual([[1, false], [2, true]]);
    expect(queue.lastAppliedSeq).toBe(2);
  });
});

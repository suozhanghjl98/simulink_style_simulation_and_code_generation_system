/**
 * T22 帧式客户端自测：本地 mock WebSocket 服务端（ws，端口 0），
 * 每个用例结束关闭客户端与服务端，不依赖其他卡实现。
 */
import { WebSocket as WsWebSocket } from 'ws';
import type { AckMessage, Frame, RuntimeCommandType } from '@ode/contracts';
import { FrameChannel, FrameChannelDisconnectedError } from './frameChannel';
import { MockRuntimeServer } from './mockRuntimeServer';
import type { FrameChannelOptions, SocketFactory, SocketLike } from './types';

const createSocket: SocketFactory = (url: string): SocketLike =>
  new WsWebSocket(url) as unknown as SocketLike;

describe('FrameChannel / 帧式 WebSocket 客户端', () => {
  let server: MockRuntimeServer;
  const channels: FrameChannel[] = [];

  const makeChannel = (options: Partial<FrameChannelOptions> = {}): FrameChannel => {
    const channel = new FrameChannel({
      url: server.url,
      createSocket,
      reconnectDelayMs: 20,
      ...options,
    });
    channels.push(channel);
    return channel;
  };

  beforeEach(async () => {
    channels.length = 0;
    server = await MockRuntimeServer.start();
  });

  afterEach(async () => {
    for (const channel of channels) channel.close();
    channels.length = 0;
    await server.close();
  });

  it('控制命令与 ack 顺序一致；kind 区分帧与命令，帧交给订阅者', async () => {
    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();

    const frames: Frame[] = [];
    const acks: AckMessage[] = [];
    channel.onFrame((frame) => frames.push(frame));
    channel.onAck((ack) => acks.push(ack));

    const cmds: RuntimeCommandType[] = [
      'compile',
      'run',
      'pause',
      'resume',
      'single-frame',
      'stop',
    ];
    const results = await Promise.all(cmds.map((cmd) => channel.send(cmd)));

    const expected = [1, 2, 3, 4, 5, 6];
    expect(server.commands.map((entry) => entry.message.cmd)).toEqual(cmds);
    expect(server.commands.map((entry) => entry.message.seq)).toEqual(expected);
    expect(server.commands.every((entry) => entry.message.kind === 'cmd')).toBe(true);
    expect(server.acks.map((ack) => ack.seq)).toEqual(expected);
    expect(server.acks.every((ack) => ack.kind === 'ack')).toBe(true);
    expect(results.map((result) => result.seq)).toEqual(expected);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(acks.map((ack) => ack.seq)).toEqual(expected);
    expect(channel.lastAckSeq).toBe(6);
    expect(channel.seq).toBe(6);
    expect(frames.map((frame) => frame.seq)).toEqual(expected);
    expect(frames.every((frame) => frame.kind === 'frame')).toBe(true);
    expect(frames.every((frame) => Array.isArray(frame.signals))).toBe(true);
    expect(channel.lastFrameSeq).toBe(6);
  });

  it('帧边界生效的因果由 ack.seq 保证；错误 seq 的 ack 不兑现命令', async () => {
    server.onCommand = (cmd, srv) => {
      srv.emitFrame(srv.makeFrame()); // 边界前的帧，用旧参数值
      srv.ack(cmd.seq + 100); // 乱序/陈旧 ack，必须被忽略
      setTimeout(() => srv.ack(cmd.seq), 30); // 帧边界处才回正确 ack
    };

    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();

    const frames: Frame[] = [];
    channel.onFrame((frame) => frames.push(frame));
    let framesAtResolve = -1;
    let settled = false;
    const pending = channel.send('set_param', { name: 'u', value: 2 }).then((result) => {
      settled = true;
      framesAtResolve = frames.length;
      return result;
    });

    await vi.waitFor(() => expect(frames.length).toBe(1), { interval: 2, timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    expect(channel.lastAckSeq).toBe(-1);
    expect(frames[0].signals[0].v).toEqual([1]); // 边界前仍是旧值

    const result = await pending;
    expect(result.seq).toBe(1);
    expect(result.ok).toBe(true);
    expect(channel.lastAckSeq).toBe(1);
    expect(framesAtResolve).toBe(1); // 命令兑现时订阅者已收到边界前所有帧
    expect(server.acks.map((ack) => ack.seq)).toEqual([101, 1]);
  });

  it('断线重连后 seq 不回退（命令全部已 ack 再断线）', async () => {
    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();

    const first = await Promise.all(['compile', 'run', 'pause'].map((cmd) => channel.send(cmd)));
    expect(first.map((result) => result.seq)).toEqual([1, 2, 3]);
    const seqBeforeDrop = channel.seq;

    server.dropConnections();
    await vi.waitFor(
      () => expect(['closed', 'reconnecting', 'connecting']).toContain(channel.status),
      { interval: 2, timeout: 2000 },
    );

    // 断线期间排队，重连后按原顺序发出
    const secondPromise = Promise.all(
      ['resume', 'single-frame', 'stop'].map((cmd) => channel.send(cmd)),
    );
    await vi.waitFor(() => expect(server.connectionCount).toBe(2), {
      interval: 2,
      timeout: 3000,
    });
    const second = await secondPromise;

    expect(second.map((result) => result.seq)).toEqual([4, 5, 6]);
    expect(channel.seq).toBeGreaterThanOrEqual(seqBeforeDrop);
    expect(channel.lastAckSeq).toBe(6);
    expect(server.commands.map((entry) => entry.message.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(server.commands.map((entry) => entry.message.seq)).size).toBe(6);
    const epoch2 = server.commands
      .filter((entry) => entry.connectionEpoch === 2)
      .map((entry) => entry.message.seq);
    expect(epoch2).toEqual([4, 5, 6]);
    expect(Math.min(...epoch2)).toBeGreaterThan(seqBeforeDrop);
  });

  it('断线时有在途命令：拒绝该命令但 seq 仍单调递增', async () => {
    server.onCommand = () => {
      // 故意不回 ack，制造在途命令
    };
    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();

    const lost = channel.send('pause').catch((error: unknown) => error as Error);
    await vi.waitFor(() => expect(server.commands.length).toBe(1), {
      interval: 2,
      timeout: 2000,
    });
    server.dropConnections();
    const error = await lost;
    expect(error).toBeInstanceOf(FrameChannelDisconnectedError);

    // 新连接上不再阻塞：服务端恢复默认 ack 行为（须在重连前设置）
    server.onCommand = undefined;
    const seqAtLoss = channel.seq;
    const next = channel.send('run');
    await vi.waitFor(() => expect(server.connectionCount).toBe(2), {
      interval: 2,
      timeout: 3000,
    });
    const result = await next;
    expect(result.seq).toBeGreaterThan(seqAtLoss);
    expect(channel.seq).toBe(result.seq);
    expect(server.commands.map((entry) => entry.message.cmd)).toEqual(['pause', 'run']);
  });

  it('ack 携带诊断（ok:false）原样回传，且不推进帧边界生效', async () => {
    const diagnostic = {
      code: 'E_RATE' as const,
      severity: 'error' as const,
      message: 'h 不满足整除',
      path: '/semantic/config/solver/h',
    };
    server.onCommand = (cmd, srv) => {
      srv.emitFrame(srv.makeFrame());
      srv.ack(cmd.seq, false, diagnostic);
    };

    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();
    const result = await channel.send('set_param', { name: 'h', value: 0.003 });
    expect(result.ok).toBe(false);
    expect(result.seq).toBe(1);
    expect(result.diagnostic).toEqual(diagnostic);
    expect(channel.lastAckSeq).toBe(1);
  });

  it('上行命令携带 stop（运行到该仿真时刻停止），未携带时不含该字段', async () => {
    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();

    const withStop = await channel.send('run', { stop: 0.3 });
    const unlimited = await channel.send('run');
    expect(server.commands.map((entry) => entry.message)).toEqual([
      { kind: 'cmd', seq: 1, cmd: 'run', stop: 0.3 },
      { kind: 'cmd', seq: 2, cmd: 'run' },
    ]);
    expect([withStop.seq, unlimited.seq]).toEqual([1, 2]);
    expect('stop' in server.commands[1].message).toBe(false);
  });

  it('close 后停止重连并拒绝排队命令', async () => {
    const channel = makeChannel();
    channel.connect();
    await channel.waitForOpen();
    channel.close();
    expect(channel.status).toBe('closed');
    await expect(channel.send('run')).rejects.toThrow('FrameChannel is closed');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(server.connectionCount).toBe(1);
  });
});

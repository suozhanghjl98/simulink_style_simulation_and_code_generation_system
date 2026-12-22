/** T22 运行控制：命令面、帧边界生效、set_param 白名单（mock 服务端自测）。 */
import { WebSocket as WsWebSocket } from 'ws';
import type { Diagnostic, Frame, InputSourceDef } from '@ode/contracts';
import { MockRuntimeServer } from './mockRuntimeServer';
import { RunController } from './runController';
import type { SocketFactory, SocketLike } from './types';

const createSocket: SocketFactory = (url: string): SocketLike =>
  new WsWebSocket(url) as unknown as SocketLike;

const inputSources: Record<string, InputSourceDef> = {
  u: { name: 'u', tunable: true, defaultValue: 1, type: 'real' },
  gain: { name: 'gain', tunable: true }, // tunable 缺省：inputSources 即可调量
  fixed: { name: 'fixed', tunable: false, defaultValue: 7 },
};

describe('RunController', () => {
  let server: MockRuntimeServer;
  let controller: RunController;

  beforeEach(async () => {
    server = await MockRuntimeServer.start();
    controller = new RunController({
      url: server.url,
      createSocket,
      reconnectDelayMs: 20,
      inputSources,
    });
    controller.connect();
    await controller.channel.waitForOpen();
  });

  afterEach(async () => {
    controller.close();
    await server.close();
  });

  it('编译/运行/暂停/继续/单帧/停止均发 cmd 并等待对应 ack（顺序一致）', async () => {
    const expected = ['compile', 'run', 'pause', 'resume', 'single-frame', 'stop'];
    const results = await Promise.all([
      controller.compile(),
      controller.run(),
      controller.pause(),
      controller.resume(),
      controller.singleFrame(),
      controller.stop(),
    ]);
    expect(server.commands.map((entry) => entry.message.cmd)).toEqual(expected);
    expect(server.commands.map((entry) => entry.message.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(server.acks.map((ack) => ack.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(results.map((result) => result.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(controller.lastAckSeq).toBe(6);
  });

  it('set_param 合法目标在帧边界生效，帧交给订阅者且本卡不绘图', async () => {
    const frames: Frame[] = [];
    controller.onFrame((frame) => frames.push(frame));

    const result = await controller.setParam('u', 2.5);
    expect(result.ok).toBe(true);
    expect(result.effectiveAt).toBe('frame-boundary');
    expect(result.seq).toBe(1);
    expect(server.commands[0].message).toMatchObject({
      kind: 'cmd',
      seq: 1,
      cmd: 'set_param',
      name: 'u',
      value: 2.5,
    });
    expect(server.acks[0].seq).toBe(1);
    // 帧边界前的帧使用旧值，边界后才使用新值（服务端 mock 语义）
    expect(frames[0].signals[0].v).toEqual([1]);
    expect(server.paramValues['u']).toBe(2.5);
    expect(server.makeFrame().signals[0].v).toEqual([2.5]);
  });

  it('参数修改只作用于可调输入源：非法目标本地拒绝且不消耗 seq', async () => {
    const before = controller.seq;
    const illegal = ['kp', 'h', 'x0', 'probe.x', 'fixed', 'u/../constants', ''];
    const results = [];
    for (const name of illegal) results.push(await controller.setParam(name, 3));
    const nonFinite = await controller.setParam('u', Number.NaN);

    for (const result of [...results, nonFinite]) {
      expect(result.ok).toBe(false);
      expect(result.seq).toBeUndefined(); // 未发送 => 无 ack.seq
      expect(result.effectiveAt).toBeUndefined();
      const diagnostic: Diagnostic | undefined = result.diagnostic;
      expect(diagnostic?.code).toBe('E_PARAM');
      expect(diagnostic?.severity).toBe('error');
      expect(diagnostic?.path.startsWith('/solver/set_param/')).toBe(true);
      expect(diagnostic?.message).toContain('可调输入源');
    }
    expect(nonFinite.diagnostic?.path).toBe('/solver/set_param/u/value');
    expect(results[5].diagnostic?.path).toBe('/solver/set_param/u~1..~1constants');
    expect(server.commands.length).toBe(0);
    expect(server.acks.length).toBe(0);
    expect(controller.seq).toBe(before);
    expect(controller.lastAckSeq).toBe(-1);
  });

  it('合法目标可用 def.name 与键名两种写法，且非法拒绝后序号不中断', async () => {
    const denied = await controller.setParam('kp', 9);
    expect(denied.ok).toBe(false);
    const ok1 = await controller.setParam('gain', 4);
    expect(ok1.ok).toBe(true);
    expect(ok1.seq).toBe(1);
    expect(new Set(controller.tunableNames)).toEqual(new Set(['u', 'gain']));
  });

  it('setPlan / setInputSources 刷新白名单；tunable:false 仍不可调', async () => {
    controller.setPlan({ inputSources: { h: { name: 'h', tunable: true } } });
    expect(controller.tunableNames).toEqual(['h']);
    const denied = await controller.setParam('u', 1);
    expect(denied.ok).toBe(false);
    const ok = await controller.setParam('h', 0.01);
    expect(ok.ok).toBe(true);
    expect(ok.seq).toBe(1);

    controller.setInputSources(['w']);
    expect(controller.tunableNames).toEqual(['w']);
    expect((await controller.setParam('h', 0.02)).ok).toBe(false);
    expect((await controller.setParam('w', 5)).ok).toBe(true);
    expect(server.commands.map((entry) => entry.message.cmd)).toEqual([
      'set_param',
      'set_param',
    ]);
  });

  it('run(stop) 携带停止时间；非法值本地拒绝且不发送、不消耗 seq', async () => {
    const before = controller.seq;
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const denied = await controller.run(value);
      expect(denied.ok).toBe(false);
      expect(denied.seq).toBe(before);
      expect(denied.diagnostic?.code).toBe('E_PARAM');
      expect(denied.diagnostic?.path).toBe('/stop');
      expect(denied.diagnostic?.message).toContain('finite positive');
    }
    expect(server.commands.length).toBe(0);
    expect(server.acks.length).toBe(0);
    expect(controller.seq).toBe(before);

    const result = await controller.run(0.3);
    expect(result.ok).toBe(true);
    expect(result.seq).toBe(1);
    expect(server.commands[0].message).toMatchObject({ kind: 'cmd', cmd: 'run', stop: 0.3 });
    const unlimited = await controller.run();
    expect(unlimited.ok).toBe(true);
    expect(unlimited.seq).toBe(2);
    expect('stop' in server.commands[1].message).toBe(false);
  });

  it('后端 E_RATE 诊断（改 h）由 ack.ok=false 回传，不标注帧边界生效', async () => {
    const diagnostic: Diagnostic = {
      code: 'E_RATE',
      severity: 'error',
      message: 'T_min/h 非整数',
      path: '/semantic/config/solver/h',
    };
    controller.setPlan({ inputSources: { h: { name: 'h', tunable: true } } });
    server.onCommand = (cmd, srv) => {
      srv.emitFrame(srv.makeFrame());
      srv.ack(cmd.seq, false, cmd.cmd === 'set_param' && cmd.name === 'h' ? diagnostic : undefined);
    };
    const result = await controller.setParam('h', 0.003);
    expect(result.ok).toBe(false);
    expect(result.effectiveAt).toBeUndefined();
    expect(result.diagnostic).toEqual(diagnostic);
    expect(result.seq).toBe(1);
  });
});

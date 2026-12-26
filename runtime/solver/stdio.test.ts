/**
 * T14 自检：SolverRuntime JSON-RPC 进程。
 *
 * 覆盖：九方法契约齐全；advance 批量推进（一次调用一帧）；控制命令只在帧边界
 * 生效且可复现；set_param 非可调源拒绝 / 改 h 的 E_RATE 与 k_min·rateGroups 重算；
 * resume 后与不中断运行逐位一致；close 无残留子进程；跨平台 path.join 进程通信。
 *
 * 只读 W2 真实实现（由 stdio.ts 动态装配）+ 冻结契约；不 import 同波次其它卡实现。
 */
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SOLVER_RPC_METHODS,
  createValidator,
  type AdvanceRequest,
  type ComputePlan,
  type ExecutablePlan,
  type Frame,
  type RateGroup,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type SetParamResult,
  type SolverConfig,
  type SolverHandle,
} from '@ode/contracts';
import {
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  RPC_METHODS,
  createRpcDispatcher,
  createSolverRuntimeCore,
  recomputeRates,
  runStdioServer,
  spawnStdioSolver,
  stdioProcessSpec,
  type RpcDispatcher,
  type SolverRuntimeCore,
} from './stdio';

const validateFrame = createValidator('Frame');

const H = 0.005;
const T_MIN = 0.01;
const K_MIN = 2;
const RATE_GROUPS: RateGroup[] = [
  { period: 'T_min', k: 2, m: 1 },
  { period: '3*T_min', k: 6, m: 3 },
];
const CONFIG: SolverConfig = { type: 'fixed-step-euler', h: H, precisionMode: 'strict' };

function plan(): ExecutablePlan {
  const continuousPlan: ComputePlan = {
    partition: 'continuous',
    period: 'continuous',
    rateGroups: RATE_GROUPS.map((g) => ({ ...g })),
    flow: { unrolled: true, warnings: [] },
    sources: [
      { slot: 0, kind: 'integrator-state', id: 'x0', name: 'x' },
      { slot: 1, kind: 'input', id: 'u', name: 'u' },
      { slot: 2, kind: 'constant', id: 'k', name: 'k' },
    ],
    nodes: [
      { id: 'c0', op: 'gain', in: [0, 'const.k'], out: 3 },
      { id: 'c1', op: 'sub', in: [1, 3], out: 4 }, // dx = u - 0.5*x
    ],
    slots: 5,
    outputs: [{ name: 'dx.x0', slot: 4 }, { name: 'u', slot: 1 }],
    sinks: [],
    constants: { k: 0.5 },
  };
  const discretePlan: ComputePlan = {
    partition: 'discrete',
    period: 'T_min',
    rateGroups: RATE_GROUPS.map((g) => ({ ...g })),
    flow: { unrolled: true, warnings: [] },
    sources: [],
    nodes: [],
    slots: 0,
    outputs: [],
    sinks: [],
    constants: {},
  };
  return {
    stateLayout: { continuous: [{ id: 'x0', index: 0, slot: 0 }], discrete: [], zoh: [] },
    initialValues: { x0: 1 },
    tick: { h: H, T_min: T_MIN, k_min: K_MIN, rateGroups: RATE_GROUPS.map((g) => ({ ...g })) },
    discretePlan,
    continuousPlan,
    inputSources: {
      u: { name: 'u', tunable: true, defaultValue: 0.25 },
      k: { name: 'k', tunable: false, defaultValue: 0.5 },
    },
    probes: [{ id: 'x0', name: 'x', signal: 'x0', kind: 'continuous' }],
    solverConfig: CONFIG,
  };
}

/** 逐位比对（IEEE-754 binary64 位型，区分 ±0） */
function bits(values: readonly number[]): string {
  return Buffer.from(new Float64Array(values).buffer).toString('hex');
}

function columns(frame: Frame): number[] {
  const signal = frame.signals[0];
  return signal?.min ?? signal?.v ?? [];
}

function collect(frames: readonly Frame[]): number[] {
  const out: number[] = [];
  for (const frame of frames) {
    for (const v of columns(frame)) out.push(v);
  }
  return out;
}

function rpc(dispatcher: RpcDispatcher, method: RpcMethod, params: unknown[], id = 1): Promise<RpcResponse> {
  const request: RpcRequest = { jsonrpc: '2.0', id, method, params };
  return Promise.resolve(dispatcher.dispatch(request));
}

async function newRuntime(): Promise<{ core: SolverRuntimeCore; dispatcher: RpcDispatcher; handle: SolverHandle }> {
  const core = createSolverRuntimeCore({ pixelWidth: 4096, maxPoints: 16384 });
  const dispatcher = createRpcDispatcher(core);
  const created = await rpc(dispatcher, 'create', [plan(), CONFIG]);
  expect(created.error).toBeUndefined();
  return { core, dispatcher, handle: created.result as SolverHandle };
}

describe('九方法 JSON-RPC 2.0 契约（W3 / T14）', () => {
  it('冻结九方法与分发器一致，全部方法可用、错误码符合协议', async () => {
    expect([...SOLVER_RPC_METHODS]).toEqual([...RPC_METHODS]);
    const core = createSolverRuntimeCore();
    const dispatcher = createRpcDispatcher(core);
    const created = await rpc(dispatcher, 'create', [plan(), CONFIG]);
    const handle = created.result as SolverHandle;
    expect(typeof handle).toBe('string');
    expect((await rpc(dispatcher, 'init', [handle])).result).toBeNull();
    const advanced = await rpc(dispatcher, 'advance', [handle, { n_steps: 4 }]);
    expect(advanced.error).toBeUndefined();
    expect(validateFrame(advanced.result).valid).toBe(true);
    expect((await rpc(dispatcher, 'set_param', [handle, 'u', 1])).result).toEqual({
      ok: true,
      effectiveAt: 'frame-boundary',
    });
    expect((await rpc(dispatcher, 'read_probe', [handle, 'x0'])).result).toMatchObject({ id: 'x0' });
    for (const method of ['pause', 'resume', 'stop'] as RpcMethod[]) {
      expect((await rpc(dispatcher, method, [handle])).result).toBeNull();
    }
    expect((await rpc(dispatcher, 'close', [handle])).result).toBeNull();
    expect(dispatcher.requests.map((r) => r.method)).toEqual([...SOLVER_RPC_METHODS]);
    expect(dispatcher.requests.length).toBe(9);
    expect(core.sessionCount).toBe(0);

    expect((await rpc(dispatcher, 'nope' as RpcMethod, [])).error?.code).toBe(RPC_METHOD_NOT_FOUND);
    expect((await rpc(dispatcher, 'advance', [handle], 77)).error?.code).toBe(RPC_INVALID_PARAMS);
    expect(JSON.parse((await dispatcher.handleLine('{oops')) as string).error.code).toBe(RPC_PARSE_ERROR);
    expect(JSON.parse((await dispatcher.handleLine('{"jsonrpc":"1.0","id":3,"method":"init","params":["x"]}')) as string).error.code)
      .toBe(-32600);
    // close 之后会话不可再用
    expect((await rpc(dispatcher, 'advance', [handle, { n_steps: 1 }])).error?.code).toBe(RPC_INVALID_PARAMS);
  });

  it('advance 批量推进：一次 RPC 一帧，不每步一次调用，帧通过 Frame Schema', async () => {
    const { core, dispatcher, handle } = await newRuntime();
    await rpc(dispatcher, 'init', [handle]);
    const response = await rpc(dispatcher, 'advance', [handle, { n_steps: 120, frame: { maxPoints: 512 } }]);
    const frame = response.result as Frame;
    expect(validateFrame(frame).valid).toBe(true);
    expect(frame.kind).toBe('frame');
    expect(frame.seq).toBe(0);
    expect(frame.state).toBe('running');
    expect(frame.signals).toHaveLength(1);
    expect(frame.signals[0].id).toBe('x0');
    expect(columns(frame)).toHaveLength(120);
    // x1 = 1 + h*(u - 0.5*x0) = 0.99875：证明真实装配了 T10 解释执行器 + T11 Euler
    expect(frame.signals[0].min?.[0]).toBeCloseTo(0.99875, 12);
    expect(frame.signals[0].min?.[119]).toBeLessThan(0.99875);
    expect(frame.t0).toBeCloseTo(H, 12);
    expect(frame.t1).toBeCloseTo(120 * H, 12);
    expect(frame.window?.maxPoints).toBe(512);
    const info = core.info(handle);
    expect(info.rpcCalls).toBe(1);
    expect(info.stepCalls).toBe(120);
    expect(info.frameCount).toBe(1);
    expect(info.historySamples).toBe(120);
    expect(info.n).toBe(120);
    // until_t 也是批量推进
    const second = await rpc(dispatcher, 'advance', [handle, { until_t: 1.0 }]);
    expect(core.info(handle).rpcCalls).toBe(2);
    expect(core.info(handle).stepCalls).toBe(200);
    expect((second.result as Frame).seq).toBe(1);
  });

  it('advance 请求的较小 maxSignals 不得覆盖帧缓冲区真实上限（多分量探针）', async () => {
    const core = createSolverRuntimeCore({ pixelWidth: 4096, maxPoints: 16384 });
    const dispatcher = createRpcDispatcher(core);
    const multi: ExecutablePlan = {
      ...plan(),
      probes: Array.from({ length: 24 }, (_, i) => ({
        id: `p${i}`,
        name: `p${i}`,
        signal: 'x0',
        kind: 'continuous' as const,
        shape: 'vec[3]',
        size: 3,
      })),
    };
    const created = await rpc(dispatcher, 'create', [multi, CONFIG]);
    expect(created.error).toBeUndefined();
    const handle = created.result as SolverHandle;
    await rpc(dispatcher, 'init', [handle]);
    const frame = (await rpc(
      dispatcher,
      'advance',
      [handle, { n_steps: 2, frame: { maxSignals: 64 } }],
    )).result as Frame;
    expect(frame.signals).toHaveLength(72);
    expect(frame.window?.maxSignals).toBeGreaterThanOrEqual(frame.signals.length);
    expect(validateFrame(frame).valid).toBe(true);
  });

  it('命令只在帧边界生效且可复现（FIFO / atFrame / atStep）', async () => {
    const run = async (): Promise<{
      core: SolverRuntimeCore;
      frames: Frame[];
      before: ReturnType<SolverRuntimeCore['info']>;
      applied: ReturnType<SolverRuntimeCore['info']>['applied'];
    }> => {
      const { core, dispatcher, handle } = await newRuntime();
      await rpc(dispatcher, 'init', [handle]);
      const frames: Frame[] = [];
      frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 10 }])).result as Frame);
      // set_param 立即返回，但不立即生效
      const set = (await rpc(dispatcher, 'set_param', [handle, 'u', 2])).result as SetParamResult;
      expect(set).toEqual({ ok: true, effectiveAt: 'frame-boundary' });
      const before = core.info(handle);
      expect(before.inputs.u).toBe(0.25);
      expect(before.pending.map((c) => c.kind)).toEqual(['set_param']);
      await rpc(dispatcher, 'pause', [handle]);
      // 命令在该帧边界生效：set_param 与 pause 同时生效，本帧不推进
      frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 10 }])).result as Frame);
      expect(core.info(handle).status).toBe('paused');
      expect(core.info(handle).stepCalls).toBe(10);
      expect(core.info(handle).inputs.u).toBe(2);
      await rpc(dispatcher, 'resume', [handle]);
      frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 10 }])).result as Frame);
      await rpc(dispatcher, 'stop', [handle]);
      frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 10 }])).result as Frame);
      expect(core.info(handle).status).toBe('stopped');
      expect(core.info(handle).stepCalls).toBe(20);
      return { core, frames, before, applied: core.info(handle).applied };
    };
    const a = await run();
    const b = await run();
    // 两次运行的采样与命令生效点逐位一致
    expect(bits(collect(a.frames))).toBe(bits(collect(b.frames)));
    expect(JSON.stringify(a.applied)).toBe(JSON.stringify(b.applied));
    expect(a.applied.map((c) => [c.kind, c.atFrame, c.atStep])).toEqual([
      ['set_param', 1, 10],
      ['pause', 1, 10],
      ['resume', 2, 10],
      ['stop', 3, 20],
    ]);
    expect(a.before.pending.length).toBe(1);
  });

  it('命令生效点：set_param/pause/resume 的 atStep 恰为帧边界步序号', async () => {
    const { core, dispatcher, handle } = await newRuntime();
    await rpc(dispatcher, 'init', [handle]);
    const firstFrame = (await rpc(dispatcher, 'advance', [handle, { n_steps: 7 }])).result as Frame;
    await rpc(dispatcher, 'set_param', [handle, 'u', 3]);
    await rpc(dispatcher, 'pause', [handle]);
    await rpc(dispatcher, 'advance', [handle, { n_steps: 5 }]); // 该帧边界生效（status paused，不推进）
    await rpc(dispatcher, 'resume', [handle]);
    await rpc(dispatcher, 'advance', [handle, { n_steps: 5 }]);
    const info = core.info(handle);
    expect(info.applied.map((c) => c.kind)).toEqual(['set_param', 'pause', 'resume']);
    expect(info.applied[0]).toMatchObject({ kind: 'set_param', atFrame: 1, atStep: 7 });
    expect(info.applied[1]).toMatchObject({ kind: 'pause', atFrame: 1, atStep: 7 });
    expect(info.applied[2]).toMatchObject({ kind: 'resume', atFrame: 2, atStep: 7 });
    expect(info.pending).toEqual([]);
    expect(info.inputs.u).toBe(3);
    expect(info.stepCalls).toBe(12);
    // 第一帧的 7 步仍是旧输入（帧内不插入命令），逐位等于不中断参照运行
    const reference = await newRuntime();
    await rpc(reference.dispatcher, 'init', [reference.handle]);
    const refFrame = (await rpc(reference.dispatcher, 'advance', [reference.handle, { n_steps: 12 }])).result as Frame;
    expect(bits(columns(firstFrame))).toBe(bits(columns(refFrame).slice(0, 7)));
  });

  it('set_param 非可调源被拒绝（编译器常量、状态、未知名、tunable:false）', async () => {
    const { core, dispatcher, handle } = await newRuntime();
    await rpc(dispatcher, 'init', [handle]);
    const names = ['k', 'const.k', 'x0', 'unknown', 'integrator.x0'];
    for (const name of names) {
      const result = (await rpc(dispatcher, 'set_param', [handle, name, 9])).result as SetParamResult;
      expect(result.ok).toBe(false);
      expect(result.effectiveAt).toBeUndefined();
      expect(result.diagnostic?.severity).toBe('error');
      expect(result.diagnostic?.code).toBe('E_PARAM');
    }
    expect(core.info(handle).pending).toEqual([]);
    expect(core.info(handle).inputs).toEqual({ u: 0.25, k: 0.5 });
    const ok = (await rpc(dispatcher, 'set_param', [handle, 'u', 1.75])).result as SetParamResult;
    expect(ok.ok).toBe(true);
    expect(core.info(handle).pending).toHaveLength(1);
  });

  it('改 h 触发 k_min 与 rateGroups 重算；不满足 E_RATE 拒绝且不改状态', async () => {
    const { core, dispatcher, handle } = await newRuntime();
    await rpc(dispatcher, 'init', [handle]);
    await rpc(dispatcher, 'advance', [handle, { n_steps: 10 }]);
    const before = core.info(handle);
    expect(before.h).toBe(H);
    expect(before.k_min).toBe(K_MIN);

    const good = (await rpc(dispatcher, 'set_param', [handle, 'h', 0.0025])).result as SetParamResult;
    expect(good).toEqual({ ok: true, effectiveAt: 'frame-boundary' });
    expect(core.info(handle).k_min).toBe(K_MIN); // 帧边界之前不生效
    await rpc(dispatcher, 'advance', [handle, { n_steps: 2 }]);
    const after = core.info(handle);
    expect(after.h).toBe(0.0025);
    expect(after.k_min).toBe(4);
    expect(after.rateGroups.map((g) => g.k)).toEqual([4, 12]);
    expect(after.rateGroups.map((g) => g.m)).toEqual([1, 3]);
    expect(after.n).toBe(12); // 状态逐位保留，不因重建求解器丢步
    expect(after.applied.at(-1)?.atStep).toBe(10);

    for (const bad of [0.003, 0, -0.01, 0.02]) {
      const result = (await rpc(dispatcher, 'set_param', [handle, 'solver.h', bad])).result as SetParamResult;
      expect(result.ok).toBe(false);
      expect(result.diagnostic?.code).toBe('E_RATE');
      expect(result.diagnostic?.severity).toBe('error');
    }
    expect(core.info(handle).h).toBe(0.0025);
    const alias = (await rpc(dispatcher, 'set_param', [handle, 'tick.h', 0.00125])).result as SetParamResult;
    expect(alias.ok).toBe(true);
    await rpc(dispatcher, 'advance', [handle, { n_steps: 1 }]);
    expect(core.info(handle).k_min).toBe(8);
    expect(core.info(handle).rateGroups.map((g) => g.k)).toEqual([8, 24]);
    // 纯函数重算：不整除必须返回 E_RATE 诊断
    expect('diagnostic' in recomputeRates(0.003, { h: H, T_min: T_MIN, k_min: K_MIN, rateGroups: RATE_GROUPS }, RATE_GROUPS))
      .toBe(true);
  });

  it('resume 后与不中断运行逐位一致（探针历史 + 帧列 + 命令序列）', async () => {
    const ref = await newRuntime();
    await rpc(ref.dispatcher, 'init', [ref.handle]);
    const refFrame = (await rpc(ref.dispatcher, 'advance', [ref.handle, { n_steps: 60 }])).result as Frame;
    const refProbe = (await rpc(ref.dispatcher, 'read_probe', [ref.handle, 'x0'])).result as { values: number[] };

    const { core, dispatcher, handle } = await newRuntime();
    await rpc(dispatcher, 'init', [handle]);
    const frames: Frame[] = [];
    frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 20 }])).result as Frame);
    await rpc(dispatcher, 'pause', [handle]);
    frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 5 }])).result as Frame);
    expect(core.info(handle).stepCalls).toBe(20);
    await rpc(dispatcher, 'resume', [handle]);
    frames.push((await rpc(dispatcher, 'advance', [handle, { n_steps: 40 }])).result as Frame);
    const probe = (await rpc(dispatcher, 'read_probe', [handle, 'x0'])).result as { values: number[] };
    expect(probe.values).toHaveLength(60);
    expect(bits(probe.values)).toBe(bits(refProbe.values));
    expect(bits(collect(frames))).toBe(bits(columns(refFrame)));
    expect(core.info(handle).applied.map((c) => c.kind)).toEqual(['pause', 'resume']);
    expect(core.info(handle).applied[0].atStep).toBe(20);
    expect(core.info(handle).applied[1].atStep).toBe(20);
  });
});

describe('stdio 行协议 / 进程通信', () => {
  it('runStdioServer 按行分帧，可处理分片与一行多请求', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer | string) => chunks.push(String(c)));
    const server = runStdioServer({ input, output });
    const req = (id: number, method: RpcMethod, params: unknown[]): string =>
      `${JSON.stringify({ jsonrpc: '2.0', id, method, params } satisfies RpcRequest)}\n`;
    input.write(req(1, 'bogus' as RpcMethod, []));
    input.write('{broken');
    await server.waitIdle();
    input.end('\n');
    await server.waitIdle();
    const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l) as RpcResponse);
    expect(lines).toHaveLength(2);
    expect(lines[0].error?.code).toBe(RPC_METHOD_NOT_FOUND);
    expect(lines[1].error?.code).toBe(RPC_PARSE_ERROR);
    expect(server.lines).toBe(2);
    server.close();
  });

  it('默认 SolverProcessSpec 使用 path.join / execPath / jsonrpc-stdio', () => {
    const spec = stdioProcessSpec();
    expect(spec.command).toBe(process.execPath);
    expect(spec.args[0]).toBe(path.join(process.cwd(), 'runtime', 'solver', 'stdio.ts'));
    expect(spec.cwd).toBe(path.join(process.cwd()));
    expect(spec.transport).toBe('jsonrpc-stdio');
    expect(() => spawnStdioSolver({ spec: { ...spec, transport: 'other' as 'jsonrpc-stdio' } })).toThrow();
  });

  it('真实子进程：九方法 over stdio，close 之后无残留子进程', async () => {
    const client = spawnStdioSolver({ timeoutMs: 20000 });
    const pid = client.pid;
    expect(typeof pid).toBe('number');
    try {
      const handle = await client.create(plan(), CONFIG);
      await client.init(handle);
      const frame = await client.advance(handle, { n_steps: 25 } as AdvanceRequest);
      expect(validateFrame(frame).valid).toBe(true);
      expect(columns(frame)).toHaveLength(25);
      const rejected = await client.set_param(handle, 'const.k', 7);
      expect(rejected.ok).toBe(false);
      const accepted = await client.set_param(handle, 'u', 1.5);
      expect(accepted.ok).toBe(true);
      await client.advance(handle, { n_steps: 5 });
      const probe = await client.read_probe(handle, 'x0');
      expect(probe.values).toHaveLength(30);
      await client.pause(handle);
      await client.resume(handle);
      await client.stop(handle);
      await client.close(handle);
      // 30 个仿真步只用了 2 次 advance RPC：进程边界上也不每步一次调用
      expect(probe.values).toHaveLength(30);
      expect(client.requests.filter((r) => r.method === 'advance')).toHaveLength(2);
      expect(client.requests.at(-1)?.method).toBe('close');
      for (const method of SOLVER_RPC_METHODS) {
        expect(client.requests.some((r) => r.method === method)).toBe(true);
      }
      expect(client.alive).toBe(false);
      await client.exited;
      expect(client.exitCode === null || client.exitCode === undefined || Number.isInteger(client.exitCode)).toBe(true);
      expect(() => process.kill(pid as number, 0)).toThrow();
    } finally {
      await client.dispose();
    }
    expect(client.alive).toBe(false);
  }, 60000);
});

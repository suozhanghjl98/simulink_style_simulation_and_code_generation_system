import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SOLVER_RPC_METHODS, type SolverConfig, type SolverProcessSpec } from '@ode/contracts';
import { emptyExecutablePlan } from './jobs';
import { MockSolverChild, createMockSpawn } from './mocks';
import { SolverRpcError, createSolverProcess, defaultSolverProcessSpec } from './solverProcess';

const config: SolverConfig = { type: 'fixed-step-euler', h: 0.01, tolerance: 1e-6 };
const spec = (): SolverProcessSpec => ({
  command: process.execPath,
  args: [path.join('runtime', 'solver', 'stdio.ts')],
  cwd: path.join(process.cwd()),
  transport: 'jsonrpc-stdio',
});

describe('T16 SolverRuntime 子进程管理（mock 子进程 + JSON-RPC over stdio）', () => {
  it('按冻结 SolverProcessSpec 启动，九方法逐个按 JSON-RPC 2.0 发送，close 无残留', async () => {
    const child = new MockSolverChild();
    const spawnMock = createMockSpawn(child);
    const runtime = createSolverProcess(spec(), {
      spawnFn: spawnMock.spawnFn,
      rpcTimeoutMs: 1000,
      exitTimeoutMs: 50,
    });
    expect(spawnMock.calls).toHaveLength(1);
    expect(spawnMock.calls[0].command).toBe(process.execPath);
    expect(spawnMock.calls[0].args).toEqual(spec().args);
    expect(spawnMock.calls[0].options).toEqual({
      cwd: spec().cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const plan = emptyExecutablePlan(config);
    const handle = await runtime.create(plan, config);
    expect(handle).toBe('handle-1');
    await runtime.init(handle);
    const frame = await runtime.advance(handle, { n_steps: 4 });
    expect(frame.kind).toBe('frame');
    expect(frame.signals[0].id).toBe('u');
    expect(await runtime.set_param(handle, 'u', 2)).toEqual({ ok: true, effectiveAt: 'frame-boundary' });
    await expect(runtime.set_param(handle, 'bad', 1)).rejects.toBeInstanceOf(SolverRpcError);
    expect(await runtime.read_probe(handle, 'p')).toEqual({ id: 'p', values: [1] });
    await runtime.pause(handle);
    await runtime.resume(handle);
    await runtime.stop(handle);
    await runtime.close(handle);

    // set_param 额外发了一次非法目标用例（期望 RPC error），故按首次出现顺序去重后比对九方法
    const distinctMethods = runtime.requests
      .map((request) => request.method)
      .filter((method, index, all) => all.indexOf(method) === index);
    expect(distinctMethods).toEqual([...SOLVER_RPC_METHODS]);
    expect(runtime.requests[0]).toMatchObject({ jsonrpc: '2.0', id: 1, method: 'create', params: [plan, config] });
    expect(runtime.requests.every((request) => request.jsonrpc === '2.0')).toBe(true);
    expect(child.writes.every((line) => line.endsWith('\n'))).toBe(true);
    expect(child.killed).toBe(true);
    expect(runtime.alive).toBe(false);
    await expect(runtime.init(handle)).rejects.toThrow(/closed/);
  });

  it('RPC error 携带 diagnostic 时以 SolverRpcError 抛出', async () => {
    const child = new MockSolverChild();
    const spawnMock = createMockSpawn(child);
    const runtime = createSolverProcess(spec(), { spawnFn: spawnMock.spawnFn, rpcTimeoutMs: 1000 });
    await runtime.create(emptyExecutablePlan(config), config);
    // mock 对非法参数回 error，data 中可携带冻结 Diagnostic
    child.responses.length = 0;
    await expect(runtime.set_param('handle-1', 'bad', 1)).rejects.toMatchObject({ code: -32001 });
    await runtime.dispose();
    expect(child.killed).toBe(true);
  });

  it('transport 校验与跨平台路径（path.join，不硬编码分隔符）', () => {
    const def = defaultSolverProcessSpec();
    expect(def.transport).toBe('jsonrpc-stdio');
    expect(def.args[0]).toBe(path.join('runtime', 'solver', 'stdio.ts'));
    expect(() => createSolverProcess({ ...def, transport: 'other' as SolverProcessSpec['transport'] })).toThrow(
      /unsupported solver transport/,
    );
  });
});

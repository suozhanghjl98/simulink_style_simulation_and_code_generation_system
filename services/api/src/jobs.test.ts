import { describe, expect, it } from 'vitest';
import {
  SOLVER_RPC_METHODS,
  compilerCacheKey,
  semanticHash,
  type AdvanceRequest,
  type Frame,
  type SolverConfig,
} from '@ode/contracts';
import { CompileJobManager, RunJobManager, emptyExecutablePlan } from './jobs';
import { MockCompileExecutor, MockSolverRuntime, makeDocument } from './mocks';
import { defaultSolverProcessSpec } from './solverProcess';

const hashOf = () => semanticHash(makeDocument().semantic);

describe('T16 编译作业：只提交 semanticHash', () => {
  it('提交记录不含 semantic / view，cacheKey 由 compilerCacheKey 派生', async () => {
    const executor = new MockCompileExecutor();
    const jobs = new CompileJobManager({ executor });
    const hash = hashOf();
    const job = jobs.submit('m1', 1, hash);
    const done = await jobs.wait(job.id);
    expect(done.status).toBe('succeeded');
    expect(jobs.count).toBe(1);
    expect(executor.requests).toHaveLength(1);
    expect(Object.keys(executor.requests[0]).sort()).toEqual(['cacheKey', 'modelId', 'semanticHash', 'version']);
    expect(executor.requests[0].semanticHash).toBe(hash);
    expect(executor.requests[0].cacheKey).toBe(compilerCacheKey(hash));
    expect(JSON.stringify(executor.requests[0])).not.toMatch(/blocks|view|lines|boundaries/);
  });

  it('相同语义哈希命中缓存，不产生新编译作业', () => {
    const jobs = new CompileJobManager({ executor: new MockCompileExecutor() });
    const hash = hashOf();
    jobs.submit('m1', 1, hash);
    expect(jobs.count).toBe(1);
    const cached = jobs.submit('m1', 2, hash);
    expect(cached.fromCache).toBe(true);
    expect(jobs.count).toBe(1);
    expect(jobs.list()).toHaveLength(1);
  });

  it('编译失败时作业状态与诊断由执行器结果决定', async () => {
    const executor = new MockCompileExecutor({
      ok: false,
      diagnostics: [{ code: 'E_LOOP_NO_STATE', severity: 'error', message: 'loop', path: '/semantic/lines/0' }],
    });
    const jobs = new CompileJobManager({ executor });
    const done = await jobs.wait(jobs.submit('m1', 1, hashOf()).id);
    expect(done.status).toBe('failed');
    expect(done.diagnostics[0].code).toBe('E_LOOP_NO_STATE');
  });
});

describe('T16 运行作业：SolverRuntime 九方法与 SolverConfig 下发', () => {
  const config: SolverConfig = { type: 'fixed-step-euler', h: 0.02, tolerance: 1e-8 };

  it('编译/运行/暂停/继续/停止全链路（mock 运行时），advance 批量推进', async () => {
    const runtime = new MockSolverRuntime();
    const frames: Frame[] = [];
    const jobs = new RunJobManager({
      factory: () => runtime,
      processSpec: defaultSolverProcessSpec(),
      autoLoop: false,
      batchSteps: 8,
      onFrame: (_id, frame) => {
        frames.push(frame);
      },
    });
    const record = await jobs.start('m1', 'compile-1', undefined, config);
    expect(record.status).toBe('running');
    expect(runtime.calls[0].method).toBe('create');
    expect(runtime.calls[0].args[1]).toEqual(config);
    expect(runtime.config).toEqual(config);
    expect(jobs.dispatchedConfigs).toEqual([config]);
    // create 收到合法 ExecutablePlan 契约，不下发 view
    expect(runtime.plan?.solverConfig).toEqual(config);
    expect(JSON.stringify(runtime.plan)).not.toContain('view');

    const frame = await jobs.tick(record.id);
    expect(frame?.kind).toBe('frame');
    expect(frames).toHaveLength(1);
    const advanceArgs = runtime.calls.find((c) => c.method === 'advance')?.args[1] as AdvanceRequest;
    expect(advanceArgs.n_steps).toBe(8);

    await jobs.pause(record.id);
    expect(jobs.get(record.id)?.status).toBe('paused');
    await jobs.resume(record.id);
    expect(jobs.get(record.id)?.status).toBe('running');
    const okParam = await jobs.setParam(record.id, 'u', 3);
    expect(okParam.ok).toBe(true);
    expect(okParam.effectiveAt).toBe('frame-boundary');
    expect(runtime.params.u).toBe(3);
    const badParam = await jobs.setParam(record.id, 'not-tunable', 1);
    expect(badParam.ok).toBe(false);
    expect(await jobs.readProbe(record.id, 'p')).toEqual({ id: 'p', values: [3] });

    await jobs.stop(record.id);
    expect(jobs.list()).toEqual([]);
    expect(runtime.closed).toBe(true);
    const methods = new Set(runtime.methodNames());
    for (const method of SOLVER_RPC_METHODS) expect(methods.has(method)).toBe(true);
    expect(runtime.methodNames()[0]).toBe('create');
    expect(runtime.methodNames().at(-1)).toBe('close');
    await jobs.stopAll(); // 幂等，无残留
  });

  it('emptyExecutablePlan 只作为契约占位，无状态/语义计算', () => {
    const plan = emptyExecutablePlan(config);
    expect(plan.tick.h).toBe(config.h);
    expect(plan.discretePlan.nodes).toEqual([]);
    expect(plan.discretePlan.eval).toBeUndefined();
    expect(plan.solverConfig).toEqual(config);
  });
});

/**
 * T24 两条端到端链路的固化用例（W4 集成主链路）。
 *
 * E2E-01：前端画布（T17 EditorAdapter）→ Command（T18 store）→ ModelDocument
 *         → 编译（T09 compile）→ SolverRuntime（T14 core / stdio 子进程）
 *         → Frame（T12）→ 示波器（T21 ScopeController）；API 层（T16）经 Fastify 接线。
 * E2E-02：离散分区 ComputePlan → C99（T13 generateC99）→ 等价性比对（T15 harness）。
 *
 * 真实进程 / 网络只在 E2E-01-PROC 与 E2E-01-API 中使用，且一律在 finally 中
 * `client.dispose()` / `server.close()`，测试结束不留端口与子进程。
 */
import { describe, expect, it } from 'vitest';
import {
  createValidator,
  formatViolations,
  semanticHash,
  type AdvanceRequest,
  type Command,
  type Frame,
  type SolverConfig,
} from '@ode/contracts';
import { createEditorAdapter } from '../../apps/web/src/adapter';
import { createAppStore } from '../../apps/web/src/store';
import { ScopeController } from '../../apps/web/src/ui/scope';
import type { AlignedData, ScopeAdapter } from '../../apps/web/src/ui/scope/types';
import { blockRegistry } from '../../packages/blockspecs/src/index';
import { compile, compilerPipeline } from '../../packages/compiler/src/index';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';
import { runEquivalenceHarness } from '../../runtime/codegen/equivalence';
import { createSolverRuntimeCore, spawnStdioSolver } from '../../runtime/solver/stdio';
import { createApiServer } from '../../services/api/src/server';
import { compiled, fixture } from './support';
import { document, ringSemantic } from '../verification/models';

const validateFrame = createValidator('Frame');
const CONFIG: SolverConfig = { type: 'fixed-step-euler', h: 0.01 };

function scopeOf(): { controller: ScopeController; recorded: AlignedData[] } {
  const recorded: AlignedData[] = [];
  const controller = new ScopeController({
    createAdapter: (): ScopeAdapter => ({
      setData(data: AlignedData): void {
        recorded.push(data);
      },
    }),
    maxPoints: 64,
  });
  controller.configure(ringSemantic());
  return { controller, recorded };
}

function assertFrame(frame: Frame, seq: number): void {
  expect(formatViolations(validateFrame(frame))).toEqual([]);
  expect(frame.kind).toBe('frame');
  expect(frame.seq).toBe(seq);
  expect(frame.signals[0].id).toBe('p');
}

describe('T24-E2E-01 前端画布 → Command → ModelDocument → 编译 → SolverRuntime → Frame → 示波器', () => {
  it('T24-E2E-01 画布事件折成 Command 后语义不变；真实编译产物驱动 SolverRuntimeCore 出帧并增量绘制', async () => {
    const initial = document(ringSemantic(), {
      nodes: [
        { id: 'd1', x: 40, y: 40, w: 64, h: 48 },
        { id: 'd2', x: 180, y: 40, w: 64, h: 48 },
        { id: 'd3', x: 320, y: 40, w: 64, h: 48 },
      ],
    });
    const store = createAppStore(initial);
    const adapter = createEditorAdapter();
    const { controller, recorded } = scopeOf();
    try {
      adapter.mount({}, store, blockRegistry);
      const commands: Command[] = [];
      const off = adapter.subscribe((cmd) => commands.push(cmd));
      const folded = adapter.handleEvent({ type: 'move-node', nodes: [{ id: 'd1', x: 913, y: 707 }] });
      expect(folded).toHaveLength(1);
      expect(folded[0]).toMatchObject({ kind: 'move-node', target: 'view' });
      expect(commands.map((c) => c.kind)).toEqual(['move-node']);
      expect(store.getSemanticHash()).toBe(semanticHash(initial.semantic));
      expect(store.needsCompile()).toBe(true);
      expect(adapter.getCanvas().nodes.find((n) => n.id === 'd1')?.x).not.toBe(40);
      off();

      // ModelDocument.semantic → 十步流水线编译
      const result = compile(store.getSemantic(), { cache: false });
      expect(result.ok).toBe(true);
      expect(result.executable).toBeDefined();
      store.markCompiled(result.computePlan!);
      expect(store.needsCompile()).toBe(false);
      expect(store.getComputePlan()).toEqual(result.computePlan);

      // 编译产物 → SolverRuntime（真实 W2 求值器由 core 动态装配）
      const core = createSolverRuntimeCore({ pixelWidth: 16, maxPoints: 64 });
      const handle = await core.create(result.executable!, CONFIG);
      core.init(handle);
      expect(core.set_param(handle, 'not-a-source', 3)).toMatchObject({ ok: false });
      const frame0 = core.advance(handle, { n_steps: 20 } as AdvanceRequest);
      assertFrame(frame0, 0);
      expect(controller.onFrame(frame0)).toEqual([0]);
      const frame1 = core.advance(handle, { n_steps: 20 } as AdvanceRequest);
      assertFrame(frame1, 1);
      expect(controller.onFrame(frame1)).toEqual([1]);
      expect(controller.snapshot().lastSeq).toBe(1);
      expect(recorded).toHaveLength(2);
      expect(recorded[0].length).toBe(3); // t / min / max 包络
      expect(core.read_probe(handle, 'p').values).toHaveLength(40);
      expect(core.info(handle).rpcCalls).toBe(2);
      expect(core.info(handle).stepCalls).toBe(40);
      core.pause(handle);
      expect(core.advance(handle, { n_steps: 5 } as AdvanceRequest).state).toBe('paused');
      core.resume(handle);
      core.stop(handle);
      core.close(handle);
      expect(core.sessionCount).toBe(0); // 进程内 core 不产生子进程
    } finally {
      adapter.destroy();
      controller.destroy();
    }
  });

  it('T24-E2E-01-PROC 真实 SolverRuntime 子进程：九方法 JSON-RPC → Frame → 示波器，close 后无残留', async () => {
    const result = compile(ringSemantic(), { cache: false });
    expect(result.ok).toBe(true);
    const client = spawnStdioSolver({ timeoutMs: 20000 });
    const pid = client.pid;
    const { controller, recorded } = scopeOf();
    try {
      expect(typeof pid).toBe('number');
      const handle = await client.create(result.executable!, CONFIG);
      await client.init(handle);
      expect((await client.set_param(handle, 'not-a-source', 1)).ok).toBe(false);
      const frame = await client.advance(handle, { n_steps: 25 } as AdvanceRequest);
      assertFrame(frame, 0);
      expect(controller.onFrame(frame)).toEqual([0]);
      expect((await client.read_probe(handle, 'p')).values).toHaveLength(25);
      await client.pause(handle);
      await client.resume(handle);
      await client.stop(handle);
      await client.close(handle);
      expect(client.requests.filter((r) => r.method === 'advance')).toHaveLength(1);
      expect(recorded).toHaveLength(1);
      expect(client.alive).toBe(false);
      await client.exited;
      expect(() => process.kill(pid as number, 0)).toThrow(); // 无残留子进程
    } finally {
      await client.dispose();
      controller.destroy();
    }
  });

  it('T24-E2E-01-API Fastify 作业层：语义变更创建编译作业，纯 view 拖动不触发编译', async () => {
    const a = fixture('two-views-a');
    const b = fixture('two-views-b');
    const server = await createApiServer({ compileStage: compilerPipeline.compile, autoLoop: false });
    try {
      const saved = await server.app.inject({ method: 'PUT', url: '/models/m1', payload: a.document });
      expect(saved.statusCode).toBe(200);
      const body = saved.json() as { semanticHash: string; compileJobId?: string; semanticChanged?: boolean };
      expect(body.semanticHash).toBe(semanticHash(a.document.semantic));
      expect(body.compileJobId).toBeDefined();
      expect(server.compileJobs.count).toBe(1);
      const job = server.compileJobs.get(body.compileJobId!);
      // 编译请求只提交 semanticHash
      expect(job?.request).toMatchObject({ modelId: 'm1', semanticHash: body.semanticHash });
      expect(Object.keys(job!.request)).not.toContain('semantic');

      const dragged = await server.app.inject({
        method: 'POST', url: '/models/m1/view', payload: { view: b.document.view },
      });
      expect(dragged.statusCode).toBe(200);
      expect(dragged.json().compileJobId).toBeUndefined();
      expect(server.compileJobs.count).toBe(1);
      const diff = await server.app.inject({ method: 'GET', url: '/models/m1/diff' });
      expect(diff.statusCode).toBe(200);

      const forbidden = await server.app.inject({
        method: 'POST', url: '/models/m1/compile', payload: { semanticHash: body.semanticHash, view: b.document.view },
      });
      expect(forbidden.statusCode).toBe(400);
      const submitted = await server.app.inject({
        method: 'POST', url: '/models/m1/compile', payload: { semanticHash: body.semanticHash },
      });
      expect(submitted.statusCode).toBe(200);
      expect(server.compileJobs.count).toBe(1); // 相同 cacheKey 命中缓存，不产生新作业
    } finally {
      await server.close(); // 关闭 HTTP 端口与所有会话，不留端口
    }
  });
});

describe('T24-E2E-02 离散分区 → C99 → 等价性比对', () => {
  it('T24-E2E-02 真实编译产物只取离散分区生成 model_step，并与解释执行逐位比对', () => {
    const c = compiled(fixture('unitdelay-ring'));
    expect(c.computePlan.partition).toBe('discrete');
    expect(c.computePlan).toBe(c.executable.discretePlan);
    expect(c.result.computePlan).toBe(c.result.plans?.discrete);
    const gen = generateC99(c.computePlan, c.executable);
    expect(gen.report.entryPoints).toContain('model_step');
    expect(gen.report.staticArraySize).toBe(c.computePlan.slots);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    const harness = runEquivalenceHarness();
    expect(harness.allEquivalent).toBe(true);
    expect(harness.caseIds).toEqual(['hybrid-loop', 'ring-delay', 'multirate', 'dynamic-flow']);
    for (const r of harness.results) expect(r.comparison.equal).toBe(true);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  compilerCacheKey,
  semanticHash,
  type AckMessage,
  type Frame,
  type SolverConfig,
  type WireMessage,
} from '@ode/contracts';
import { MockCompileExecutor, MockSolverRuntime, makeDocument } from './mocks';
import { createApiServer, resolveScriptFilePath, type ApiServerHandle } from './server';
import { createSyntaxChecker } from './syntaxCheck';

const config: SolverConfig = { type: 'fixed-step-euler', h: 0.01, tolerance: 1e-9 };

async function http<T>(
  server: ApiServerHandle,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${server.url}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  return { status: response.status, body: (await response.json()) as T };
}

class TestClient {
  readonly messages: WireMessage[] = [];
  readonly frames: Frame[] = [];
  readonly acks: AckMessage[] = [];
  private readonly waiters = new Map<number, (ack: AckMessage) => void>();

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw: unknown) => {
      const message = JSON.parse(String(raw)) as WireMessage;
      this.messages.push(message);
      if (message.kind === 'frame') this.frames.push(message);
      if (message.kind === 'ack') {
        this.acks.push(message);
        const waiter = this.waiters.get(message.seq);
        if (waiter) {
          this.waiters.delete(message.seq);
          waiter(message);
        }
      }
    });
  }

  static connect(url: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.once('open', () => resolve(new TestClient(ws)));
      ws.once('error', reject);
    });
  }

  send(seq: number, name: string, extras: Record<string, unknown> = {}): Promise<AckMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ack timeout: seq=${seq} cmd=${name}`)), 3000);
      this.waiters.set(seq, (ack) => {
        clearTimeout(timer);
        resolve(ack);
      });
      this.ws.send(JSON.stringify({ kind: 'cmd', seq, cmd: name, ...extras }));
    });
  }

  waitUntil(predicate: () => boolean, label: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(interval);
        reject(new Error(`timeout: ${label}`));
      }, 3000);
      const interval = setInterval(() => {
        if (predicate()) {
          clearInterval(interval);
          clearTimeout(timer);
          resolve();
        }
      }, 5);
    });
  }

  waitForFrames(count: number): Promise<void> {
    return this.waitUntil(() => this.frames.length >= count, `frame count ${count}`);
  }

  close(): void {
    this.ws.terminate();
  }
}

let server: ApiServerHandle | undefined;
let client: TestClient | undefined;

afterEach(async () => {
  client?.close();
  client = undefined;
  await server?.close();
  server = undefined;
});

async function start() {
  const executor = new MockCompileExecutor();
  const runtime = new MockSolverRuntime();
  server = await createApiServer({
    compileExecutor: executor,
    solverFactory: () => runtime,
    solverConfig: config,
    frameIntervalMs: 5,
  });
  return { server, executor, runtime };
}

describe('T16 HTTP：模型版本、分别 diff、编译作业只提交哈希、配置下发', () => {
  it('保存模型 / 拖动 view / 分别 diff / 编译请求拒绝携带语义内容', async () => {
    const { server: api, executor } = await start();
    const saved = await http<{
      version: number; semanticHash: string; semanticChanged: boolean; viewChanged: boolean;
      compileJobId: string; diff: { semantic: unknown[]; view: unknown[] };
    }>(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toBe(1);
    expect(saved.body.semanticHash).toBe(semanticHash(makeDocument().semantic));
    expect(saved.body.compileJobId).toBe('compile-1');
    expect(api.compileJobs.count).toBe(1);

    const jobs = await http<{ jobs: Array<{ request: Record<string, unknown> }> }>(api, '/jobs/compile');
    expect(jobs.body.jobs).toHaveLength(1);
    expect(Object.keys(jobs.body.jobs[0].request).sort()).toEqual(['cacheKey', 'modelId', 'semanticHash', 'version']);
    expect(jobs.body.jobs[0].request.cacheKey).toBe(compilerCacheKey(saved.body.semanticHash));
    expect(executor.requests).toHaveLength(1);

    // 拖动 view：不触发编译作业、语义哈希不变
    const dragged = await http<{
      version: number; semanticHash: string; semanticChanged: boolean; viewChanged: boolean;
      diff: { semantic: unknown[]; view: Array<{ path: string }> };
    }>(api, '/models/m1/view', {
      method: 'POST',
      body: JSON.stringify({ view: { nodes: [{ id: 'i1', x: 500, y: 600 }] } }),
    });
    expect(dragged.body.semanticChanged).toBe(false);
    expect(dragged.body.viewChanged).toBe(true);
    expect(dragged.body.semanticHash).toBe(saved.body.semanticHash);
    expect(dragged.body.diff.semantic).toEqual([]);
    expect(dragged.body.diff.view.some((entry) => entry.path.startsWith('/view'))).toBe(true);
    expect(api.compileJobs.count).toBe(1);
    expect(executor.requests).toHaveLength(1);
    expect(api.modelStore.needsCompile('m1')).toBe(false);

    const diff = await http<{ semantic: unknown[]; view: unknown[] }>(api, '/models/m1/diff?from=1&to=2');
    expect(diff.body.semantic).toEqual([]);
    expect(diff.body.view.length).toBeGreaterThan(0);
    const versions = await http<{ versions: Array<{ version: number }> }>(api, '/models/m1/versions');
    expect(versions.body.versions.map((v) => v.version)).toEqual([1, 2]);
    const document = await http<{ semantic: unknown; view: unknown }>(api, '/models/m1/versions/1');
    expect(document.body.view).toEqual({ nodes: [{ id: 'i1', x: 10, y: 20 }] });

    const forbidden = await http<{ error: string }>(api, '/models/m1/compile', {
      method: 'POST',
      body: JSON.stringify({ semantic: makeDocument().semantic }),
    });
    expect(forbidden.status).toBe(400);
    expect(forbidden.body.error).toMatch(/only submit semanticHash/);
    const accepted = await http<{ jobId: string; request: Record<string, unknown> }>(api, '/models/m1/compile', {
      method: 'POST',
      body: JSON.stringify({ semanticHash: saved.body.semanticHash }),
    });
    expect(accepted.body.request.semanticHash).toBe(saved.body.semanticHash);
    expect(api.compileJobs.count).toBe(1); // 同哈希命中缓存
  });

  it('SolverConfig（type / h / 容差）下发', async () => {
    const { server: api, runtime } = await start();
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    const put = await http<{ config: SolverConfig }>(api, '/models/m1/config', {
      method: 'PUT',
      body: JSON.stringify({ type: 'fixed-step-euler', h: 0.02, tolerance: 1e-7 }),
    });
    expect(put.body.config).toEqual({ type: 'fixed-step-euler', h: 0.02, tolerance: 1e-7 });
    expect(api.getConfig('m1')).toEqual(put.body.config);
    const get = await http<SolverConfig>(api, '/models/m1/config');
    expect(get.body.h).toBe(0.02);
    expect(runtime.calls).toEqual([]); // 未运行时不启动子进程
  });

  it('PUT /models/:id/config 的 stop 校验为有限正数并可经 GET 读回', async () => {
    const { server: api } = await start();
    const invalid = await http<{ error: string; diagnostic?: { code: string; path: string } }>(
      api,
      '/models/m1/config',
      { method: 'PUT', body: JSON.stringify({ type: 'fixed-step-euler', h: 0.02, stop: 0 }) },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('E_PARAM');
    expect(invalid.body.diagnostic?.code).toBe('E_PARAM');
    expect(invalid.body.diagnostic?.path).toBe('/stop');

    const put = await http<{ config: SolverConfig }>(api, '/models/m1/config', {
      method: 'PUT',
      body: JSON.stringify({ type: 'fixed-step-euler', h: 0.02, tolerance: 1e-7, stop: 0.3 }),
    });
    expect(put.status).toBe(200);
    expect(put.body.config.stop).toBe(0.3);
    const get = await http<SolverConfig>(api, '/models/m1/config');
    expect(get.body.stop).toBe(0.3);

    const badRollback = await http<{ error: string; diagnostic?: { code: string; path: string } }>(
      api,
      '/models/m1/config',
      {
        method: 'PUT',
        body: JSON.stringify({ type: 'ode45', adaptiveRollback: 'off' as unknown as boolean }),
      },
    );
    expect(badRollback.status).toBe(400);
    expect(badRollback.body.error).toBe('E_PARAM');
    expect(badRollback.body.diagnostic?.code).toBe('E_PARAM');
    expect(badRollback.body.diagnostic?.path).toBe('/adaptiveRollback');

    const rollbackOff = await http<{ config: SolverConfig }>(api, '/models/m1/config', {
      method: 'PUT',
      body: JSON.stringify({ type: 'ode45', adaptiveRollback: false }),
    });
    expect(rollbackOff.status).toBe(200);
    expect(rollbackOff.body.config.adaptiveRollback).toBe(false);
  });
});

describe('T16 WebSocket：编译/运行/暂停/继续/停止全链路与 ack 因果', () => {
  it('cmd.seq / ack.seq 一致，帧以 kind 区分，命令在帧边界生效', async () => {
    const { server: api, runtime } = await start();
    const saved = await http<{ semanticHash: string }>(api, '/models/m1', {
      method: 'PUT',
      body: JSON.stringify(makeDocument()),
    });
    client = await TestClient.connect(`${api.wsUrl}?modelId=m1`);

    const a1 = await client.send(1, 'compile');
    expect(a1).toMatchObject({ kind: 'ack', seq: 1, ok: true });
    const a2 = await client.send(2, 'run');
    expect(a2).toMatchObject({ kind: 'ack', seq: 2, ok: true });
    await client.waitForFrames(1);

    // 参数在帧边界生效，且 ack 与命令因果一致
    const a3 = await client.send(3, 'set_param', { name: 'u', value: 2 });
    expect(a3).toMatchObject({ kind: 'ack', seq: 3, ok: true });
    expect(runtime.params.u).toBe(2);
    // 命令在帧边界生效：生效前转发的帧仍是旧值，之后的新帧用新参数
    const frames = client.frames;
    await client.waitUntil(() => frames.some((frame) => frame.signals[0].v?.[0] === 2), 'frame after set_param');
    expect(frames.some((frame) => frame.signals[0].v?.[0] === 2)).toBe(true);

    const a4 = await client.send(4, 'pause');
    const a5 = await client.send(5, 'resume');
    const a6 = await client.send(6, 'stop');
    expect([a4, a5, a6].map((ack) => ack.seq)).toEqual([4, 5, 6]);
    expect([a1, a2, a3, a4, a5, a6].every((ack) => ack.ok === true)).toBe(true);

    // 全链路九方法
    const methods = new Set(runtime.methodNames());
    for (const method of ['create', 'init', 'advance', 'set_param', 'pause', 'resume', 'stop', 'close']) {
      expect(methods.has(method)).toBe(true);
    }
    expect(runtime.calls[0].args[1]).toEqual(config); // SolverConfig 下发到 create
    expect(api.runJobs.list()).toEqual([]);

    // 帧与 ack 通道以 kind 区分，帧 seq 单调递增
    expect(client.messages.every((message) => message.kind === 'frame' || message.kind === 'ack')).toBe(true);
    expect(client.frames.every((frame) => frame.kind === 'frame')).toBe(true);
    for (let i = 1; i < client.frames.length; i += 1) {
      expect(client.frames[i].seq).toBeGreaterThan(client.frames[i - 1].seq);
    }
    // 每个会话的 ack 与命令 seq 一一对齐，生效帧序号单调不减
    const session = [...api.sessions][0];
    expect(session.acks.map((ack) => ack.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(session.queue.applied.every((entry) => entry.ack.seq === entry.cmd.seq)).toBe(true);
    for (let i = 1; i < session.queue.applied.length; i += 1) {
      expect(session.queue.applied[i].frameSeq).toBeGreaterThanOrEqual(session.queue.applied[i - 1].frameSeq);
    }
    // 命令生效在帧边界：至少有命令在某个已转发帧之后生效
    expect(session.queue.applied.some((entry) => entry.frameSeq > 0)).toBe(true);
    expect(saved.body.semanticHash).toBe(api.modelStore.currentSemanticHash('m1'));
  });

  it('run 命令的 stop 写入 config 并下发；非法值回 E_PARAM；缺省清除停止时间', async () => {
    const { server: api, runtime } = await start();
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    client = await TestClient.connect(`${api.wsUrl}?modelId=m1`);
    await client.send(1, 'compile');

    const a2 = await client.send(2, 'run', { stop: 0.3 });
    expect(a2).toMatchObject({ kind: 'ack', seq: 2, ok: true });
    expect(api.getConfig('m1').stop).toBe(0.3);
    expect(api.runJobs.dispatchedConfigs.at(-1)?.stop).toBe(0.3);
    expect(runtime.config?.stop).toBe(0.3);
    expect((await http<SolverConfig>(api, '/models/m1/config')).body.stop).toBe(0.3);

    const a3 = await client.send(3, 'run', { stop: 0 });
    expect(a3.ok).toBe(false);
    expect(a3.diagnostic?.code).toBe('E_PARAM');
    expect(a3.diagnostic?.path).toBe('/stop');
    expect(api.getConfig('m1').stop).toBe(0.3); // 非法请求不改配置

    const a4 = await client.send(4, 'run');
    expect(a4.ok).toBe(true);
    expect(api.getConfig('m1').stop).toBeUndefined();
    expect(runtime.config?.stop).toBeUndefined();
    expect((await http<SolverConfig>(api, '/models/m1/config')).body.stop).toBeUndefined();
  });

  it('拖动 view 不产生编译作业，也不改变语义哈希（WS 会话进行中）', async () => {
    const { server: api, executor } = await start();
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    client = await TestClient.connect(`${api.wsUrl}?modelId=m1`);
    await client.send(1, 'compile');
    const before = api.compileJobs.count;
    const messagesBefore = client.messages.length;
    const hash = api.modelStore.currentSemanticHash('m1');
    for (let i = 0; i < 5; i += 1) {
      await http(api, '/models/m1/view', {
        method: 'POST',
        body: JSON.stringify({ view: { nodes: [{ id: 'i1', x: i * 13, y: i * 7 }] } }),
      });
    }
    expect(api.compileJobs.count).toBe(before);
    expect(executor.requests).toHaveLength(before);
    expect(api.modelStore.currentSemanticHash('m1')).toBe(hash);
    expect(api.modelStore.needsCompile('m1')).toBe(false);
    // 纯视图变更不产生任何新的 ack/frame（服务端不因 view 发控制消息）
    expect(client.messages.length).toBe(messagesBefore);
    expect(client.frames).toEqual([]);
    expect(client.acks.map((ack) => ack.seq)).toEqual([1]);
  });

  it('无语义计算落在 API 层：源码与作业提交均只经注入的编译执行器', async () => {
    const { server: api, executor } = await start();
    const directory = fileURLToPath(new URL('.', import.meta.url));
    const sources = readdirSync(directory)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'mocks.ts')
      .map((name) => readFileSync(`${directory}${name}`, 'utf-8'))
      .join('\n');
    const forbiddenSymbols = [
      'normalizeSemantic(', 'flatten(', 'inferRates(', 'buildGraph(', 'makePlan(',
      'optimize(', 'elaborateBody(', 'validate(', 'eval(', 'x_c +=', 'dx/dt',
      "from 'packages/compiler", "from 'runtime/solver", "from 'packages/blockspecs",
    ];
    for (const symbol of forbiddenSymbols) expect(sources).not.toContain(symbol);
    expect(sources).not.toMatch(/@ode\/compiler|@ode\/runtime/);

    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    expect(executor.requests.every((request) => !('semantic' in request) && !('view' in request))).toBe(true);
    expect(api.compileJobs.submissions.every((request) => Object.keys(request).length === 4)).toBe(true);
  });
});

describe('HTTP 代码生成作业', () => {
  it('仅提交 semanticHash、按哈希缓存作业并回读生成文件与报告', async () => {
    let stageCalls = 0;
    server = await createApiServer({
      compileExecutor: new MockCompileExecutor(),
      codegenStage: () => {
        stageCalls += 1;
        return {
          ok: true,
          files: [{ name: 'model.h', content: 'void step(void);\n' }],
          diagnostics: [],
          report: { targetId: 'Subsystem-1' },
        };
      },
    });
    const api = server;
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    const hash = api.modelStore.currentSemanticHash('m1');

    const bad = await http(api, '/models/m1/codegen', {
      method: 'POST',
      body: JSON.stringify({ semanticHash: hash, semantic: { blocks: [] } }),
    });
    expect(bad.status).toBe(400);
    expect(api.codegenJobs.count).toBe(0);

    const submitted = await http<{ jobId: string; request: { semanticHash: string } }>(
      api,
      '/models/m1/codegen',
      { method: 'POST', body: JSON.stringify({ semanticHash: hash }) },
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.request.semanticHash).toBe(hash);
    const job = await api.codegenJobs.wait(submitted.body.jobId);
    expect(job.status).toBe('succeeded');
    expect(job.files).toEqual([{ name: 'model.h', content: 'void step(void);\n' }]);
    expect(job.report).toEqual({ targetId: 'Subsystem-1' });
    expect(stageCalls).toBe(1);

    const detail = await http<{ id: string; files: unknown[] }>(
      api,
      `/jobs/codegen/${submitted.body.jobId}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.files).toHaveLength(1);

    const cached = await http<{ jobId: string }>(api, '/models/m1/codegen', {
      method: 'POST',
      body: JSON.stringify({ semanticHash: hash }),
    });
    expect(cached.body.jobId).toBe(submitted.body.jobId);
    expect(api.codegenJobs.count).toBe(1);
    expect(stageCalls).toBe(1);
  });

  it('未注入 codegenStage 时返回确定性 E_CODEGEN_UNSUPPORTED 诊断', async () => {
    server = await createApiServer({ compileExecutor: new MockCompileExecutor() });
    const api = server;
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    const submitted = await http<{ jobId: string }>(api, '/models/m1/codegen', { method: 'POST', body: '{}' });
    const job = await api.codegenJobs.wait(submitted.body.jobId);
    expect(job.status).toBe('failed');
    expect(job.diagnostics[0]?.code).toBe('E_CODEGEN_UNSUPPORTED');
  });
});

describe('T16 生命周期', () => {
  it('close 关闭服务与全部运行作业，不留端口占用', async () => {
    const { server: api, runtime } = await start();
    await http(api, '/models/m1', { method: 'PUT', body: JSON.stringify(makeDocument()) });
    client = await TestClient.connect(`${api.wsUrl}?modelId=m1`);
    await client.send(1, 'run');
    await client.waitForFrames(1);
    const url = api.url;
    await api.close();
    server = undefined;
    expect(api.sessions.size).toBe(0);
    expect(api.runJobs.list()).toEqual([]);
    expect(runtime.closed).toBe(true);
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  });
});

describe('同源模型库 HTTP API', () => {
  const tempDirs: string[] = [];

  const freshLibraryDir = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ode-library-api-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  const asset = {
    schemaVersion: 1,
    id: 'sub_pi_controller',
    kind: 'subsystem',
    name: 'PI Controller',
    description: '离散 PI 控制器',
    category: 'control',
    tags: ['pi'],
    definition: {
      parameters: { kp: { type: 'defaultFloat', default: 1 } },
      blocks: [
        { id: 'i1', type: 'Inport', params: { name: 'r' } },
        { id: 'o1', type: 'Outport', params: { name: 'u' } },
      ],
      lines: [],
    },
    view: { nodes: [{ id: 'i1', x: 10, y: 20 }] },
  };

  it('GET/POST/PUT/DELETE 通过 app.inject 完成 CRUD 并落盘', async () => {
    const libraryDir = freshLibraryDir();
    server = await createApiServer({ libraryDir });
    const app = server.app;

    const empty = await app.inject({ method: 'GET', url: '/api/library' });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ assets: [] });

    const created = await app.inject({ method: 'POST', url: '/api/library', payload: asset });
    expect(created.statusCode).toBe(201);
    const record = created.json<{ id: string; createdAt: string; updatedAt: string }>();
    expect(record.id).toBe('sub_pi_controller');
    expect(record.createdAt).toBeTruthy();
    expect(record.updatedAt).toBe(record.createdAt);
    expect(readFileSync(path.join(libraryDir, 'sub_pi_controller.json'), 'utf8')).toContain('PI Controller');

    const detail = await app.inject({ method: 'GET', url: '/api/library/sub_pi_controller' });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual(record);

    const list = await app.inject({ method: 'GET', url: '/api/library' });
    expect(list.json().assets).toEqual([{
      id: 'sub_pi_controller',
      kind: 'subsystem',
      name: 'PI Controller',
      description: '离散 PI 控制器',
      category: 'control',
      tags: ['pi'],
      blocks: 2,
      lines: 0,
      ports: ['in:r', 'out:u'],
      parameters: 1,
      updatedAt: record.updatedAt,
      validation: { ok: true, diagnostics: [] },
    }]);

    const updated = await app.inject({
      method: 'PUT',
      url: '/api/library/sub_pi_controller',
      payload: { ...asset, name: 'PI Controller v2' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().name).toBe('PI Controller v2');
    expect(updated.json().createdAt).toBe(record.createdAt);

    const removed = await app.inject({ method: 'DELETE', url: '/api/library/sub_pi_controller' });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/api/library/sub_pi_controller' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/library' })).json()).toEqual({ assets: [] });
  });

  it('非法请求返回 400 + error，未找到返回 404', async () => {
    const libraryDir = freshLibraryDir();
    server = await createApiServer({ libraryDir });
    const app = server.app;

    const badPost = await app.inject({ method: 'POST', url: '/api/library', payload: { id: 'x' } });
    expect(badPost.statusCode).toBe(400);
    expect(badPost.json().error).toMatch(/schemaVersion/);

    const badKind = await app.inject({
      method: 'POST',
      url: '/api/library',
      payload: { ...asset, kind: 'unknown' },
    });
    expect(badKind.statusCode).toBe(400);
    expect(badKind.json().error).toMatch(/kind/);

    const badPut = await app.inject({
      method: 'PUT',
      url: '/api/library/sub_pi_controller',
      payload: { ...asset, definition: { blocks: [] } },
    });
    expect(badPut.statusCode).toBe(400);
    expect(badPut.json().error).toMatch(/definition\.lines/);

    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const traversal = await app.inject({
        method,
        url: `/api/library/${encodeURIComponent('../evil')}`,
        ...(method === 'PUT' ? { payload: asset } : {}),
      });
      expect(traversal.statusCode).toBe(400);
      expect(traversal.json().error).toMatch(/invalid library asset id/);
    }
    const slash = await app.inject({ method: 'GET', url: '/api/library/a/b' });
    expect(slash.statusCode).toBe(400);

    expect((await app.inject({ method: 'GET', url: '/api/library/not_found' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/library/not_found' })).statusCode).toBe(404);
    expect(readdirSync(libraryDir)).toEqual([]);

    // 损坏 JSON 在列表里给出诊断，不阻断其余资产
    writeFileSync(path.join(libraryDir, 'sub_broken.json'), '{ broken');
    await app.inject({ method: 'POST', url: '/api/library', payload: asset });
    const list = await app.inject({ method: 'GET', url: '/api/library' });
    expect(list.statusCode).toBe(200);
    expect(list.json().assets).toHaveLength(2);
    expect(list.json().assets[0].validation.ok).toBe(false);
    expect(list.json().assets[1].validation.ok).toBe(true);
  });
});

describe('检查器语法检查与脚本文件读取端点', () => {
  const tempDirs: string[] = [];
  const newTempDir = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ode-inspector-'));
    tempDirs.push(dir);
    return dir;
  };
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { force: true, recursive: true });
    }
  });

  it('POST /api/check-syntax 转发注入的权威解析器，未注入返回 503', async () => {
    server = await createApiServer({ libraryDir: newTempDir() });
    expect((await server.app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: 'def f(u):\n    return u' } })).statusCode).toBe(503);
    await server.close();

    server = await createApiServer({ libraryDir: newTempDir(), syntaxCheck: createSyntaxChecker() });
    const app = server.app;
    const ok = await app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: 'def f(u):\n    return add(u, 1)' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, diagnostics: [] });

    const bad = await app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: 'def f(u):\n    return ???' } });
    expect(bad.statusCode).toBe(200);
    expect(bad.json().ok).toBe(false);
    expect(bad.json().diagnostics[0].code).toBe('E_BODY_SYNTAX');
    expect(bad.json().diagnostics[0].offset).toBeDefined();

    const ode = await app.inject({
      method: 'POST',
      url: '/api/check-syntax',
      payload: { body: 'def f(u: float64) -> float64:\n    return u', language: 'odepy' },
    });
    expect(ode.json().ok).toBe(true);

    const bare = await app.inject({
      method: 'POST',
      url: '/api/check-syntax',
      payload: { body: 'def f(i_prev, e):\n    return i_prev + ki * Ts * e', parameterNames: ['ki', 'Ts'] },
    });
    expect(bare.json()).toEqual({ ok: true, diagnostics: [] });

    const legacy = await app.inject({
      method: 'POST',
      url: '/api/check-syntax',
      payload: { body: 'def f(i_prev, e):\n    return i_prev + const.ki * const.Ts * e', parameterNames: ['ki', 'Ts'] },
    });
    expect(legacy.json().ok).toBe(true);
    expect(legacy.json().diagnostics.map((d: { code: string }) => d.code)).toEqual([
      'W_DEPRECATED_CONST_PREFIX', 'W_DEPRECATED_CONST_PREFIX',
    ]);

    expect((await app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: 'def f(): return ki' } })).json().ok).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: 'def f(): return 1', parameterNames: [1] } })).statusCode).toBe(400);

    expect((await app.inject({ method: 'POST', url: '/api/check-syntax', payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/check-syntax', payload: { body: '', language: 1 } })).statusCode).toBe(400);
  });

  it('demo-odepy 样例函数体仅在 language=odepy 下通过，缺省按 python-subset 报类型注解语法错', async () => {
    const demo = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../examples/demo-odepy.json', import.meta.url)), 'utf8'),
    ) as { semantic: { blocks: Array<{ params: { body: string; language?: string } }> } };
    const compute = demo.semantic.blocks.find((b) => typeof b.params.body === 'string');
    expect(compute).toBeDefined();
    server = await createApiServer({ libraryDir: newTempDir(), syntaxCheck: createSyntaxChecker() });
    const app = server.app;

    const ode = await app.inject({
      method: 'POST',
      url: '/api/check-syntax',
      payload: { body: compute!.params.body, language: 'odepy' },
    });
    expect(ode.json()).toEqual({ ok: true, diagnostics: [] });

    const missingLanguage = await app.inject({
      method: 'POST',
      url: '/api/check-syntax',
      payload: { body: compute!.params.body },
    });
    expect(missingLanguage.json().ok).toBe(false);
    expect(missingLanguage.json().diagnostics[0].code).toBe('E_BODY_SYNTAX');
    expect(missingLanguage.json().diagnostics[0].message).toContain('期望 ")"');
  });

  it('GET /api/script-file 仅读取 scriptRoot 内 .py/.txt，拒绝绝对路径与穿越', async () => {
    const root = newTempDir();
    writeFileSync(path.join(root, 'pi.py'), 'def f(u):\n    return mul(u, 2)\n');
    writeFileSync(path.join(root, 'secret.json'), '{"secret":true}');
    server = await createApiServer({ libraryDir: newTempDir(), scriptRoot: root });
    const app = server.app;

    const ok = await app.inject({ method: 'GET', url: '/api/script-file?path=pi.py' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ path: 'pi.py', content: 'def f(u):\n    return mul(u, 2)\n' });

    for (const bad of ['../secret.json', 'sub/../../evil.py', '/etc/passwd', 'C:/Windows/win.ini', 'secret.json', 'missing.py', '']) {
      const res = await app.inject({ method: 'GET', url: `/api/script-file?path=${encodeURIComponent(bad)}` });
      expect(res.statusCode, bad).toBeGreaterThanOrEqual(400);
    }
    expect(resolveScriptFilePath(root, 'funcs/../pi.py')).toBeUndefined();
    expect(resolveScriptFilePath(root, 'funcs/pi.py')?.relative.replace(/\\/g, '/')).toBe('funcs/pi.py');
  });

  it('GET /api/script-file 裸文件名解析唯一子目录路径，歧义返回 409 候选', async () => {
    const root = newTempDir();
    mkdirSync(path.join(root, 'examples'), { recursive: true });
    mkdirSync(path.join(root, 'scripts'), { recursive: true });
    writeFileSync(path.join(root, 'examples', 'demo-odepy-script.py'), 'def f(u):\n    return u\n');
    server = await createApiServer({ libraryDir: newTempDir(), scriptRoot: root });
    const app = server.app;

    const ok = await app.inject({ method: 'GET', url: '/api/script-file?path=demo-odepy-script.py' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ path: 'examples/demo-odepy-script.py', content: 'def f(u):\n    return u\n' });

    const byFullPath = await app.inject({ method: 'GET', url: '/api/script-file?path=examples/demo-odepy-script.py' });
    expect(byFullPath.statusCode).toBe(200);
    expect(byFullPath.json()).toEqual(ok.json());

    writeFileSync(path.join(root, 'scripts', 'demo-odepy-script.py'), 'def f(u):\n    return -u\n');
    const ambiguous = await app.inject({ method: 'GET', url: '/api/script-file?path=demo-odepy-script.py' });
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().candidates).toEqual(['examples/demo-odepy-script.py', 'scripts/demo-odepy-script.py']);

    const missing = await app.inject({ method: 'GET', url: '/api/script-file?path=missing.py' });
    expect(missing.statusCode).toBe(404);
  });
});

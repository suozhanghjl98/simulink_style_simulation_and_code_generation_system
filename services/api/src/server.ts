/**
 * T16 Fastify API/作业层入口：模型版本存取、编译/代码生成/运行作业、SolverRuntime
 * 子进程管理、帧转发、SolverConfig 下发。
 *
 * 分层约束：不做数值积分、不做语义计算；编译器与求解器经注入口驱动，
 * 编译请求只提交 semanticHash（cacheKey 由 compilerCacheKey 派生）。
 */
import { readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { WebSocketServer } from 'ws';
import {
  makeDiagnostic,
  type CompileStage,
  type CompilationResult,
  type Frame,
  type ModelDocument,
  type Semantic,
  type SolverConfig,
  type SolverProcessSpec,
  type View,
} from '@ode/contracts';
import { CodegenJobManager, CompileJobManager, RunJobManager } from './jobs';
import {
  DEFAULT_LIBRARY_DIR,
  LibraryStore,
  LibraryStoreError,
  isValidLibraryId,
  type LibraryAsset,
  type LibraryAssetSummary,
} from './libraryStore';
import { ModelStore } from './modelStore';
import { WsSession } from './session';
import { createSolverProcess, defaultSolverProcessSpec } from './solverProcess';
import type {
  CodegenExecutor,
  CodegenJobOutput,
  CodegenStage,
  CodegenSubmitBody,
  CompileExecutor,
  CompileSubmitBody,
  SaveResult,
  SolverRuntimeFactory,
  SyntaxChecker,
} from './types';

/** 默认编译执行器：按哈希取语义段，委托注入的 compile 阶段（API 不推导语义） */
export function createCompileExecutor(stage: CompileStage | undefined, store: ModelStore): CompileExecutor {
  return {
    submit(request): CompilationResult {
      const base: CompilationResult = {
        ok: true,
        diagnostics: [],
        semanticHash: request.semanticHash,
        cacheKey: request.cacheKey,
      };
      if (!stage) return base;
      const semantic = store.semanticByHash(request.modelId, request.semanticHash);
      if (!semantic) {
        return {
          ...base,
          ok: false,
          diagnostics: [makeDiagnostic('E_SCHEMA', 'semantic not found for hash', '/semantic')],
        };
      }
      return stage(semantic, { cacheKey: request.cacheKey });
    },
  };
}

/** 默认代码生成执行器：按哈希取语义段，委托注入的 codegenStage（API 不生成代码） */
export function createCodegenExecutor(stage: CodegenStage | undefined, store: ModelStore): CodegenExecutor {
  return {
    async submit(request): Promise<CodegenJobOutput> {
      const base: CodegenJobOutput = { ok: true, files: [], diagnostics: [], invariantIssues: [] };
      if (!stage) {
        return {
          ...base,
          ok: false,
          diagnostics: [makeDiagnostic('E_CODEGEN_UNSUPPORTED', 'codegen stage is not configured', '/semantic/config/codegen')],
        };
      }
      const semantic = store.semanticByHash(request.modelId, request.semanticHash);
      if (!semantic) {
        return {
          ...base,
          ok: false,
          diagnostics: [makeDiagnostic('E_SCHEMA', 'semantic not found for hash', '/semantic')],
        };
      }
      return await stage(semantic);
    },
  };
}

export interface ApiServerOptions {
  /** 注入编译器总装（T09）；不注入时作业层只做哈希级调度 */
  compileStage?: CompileStage;
  compileExecutor?: CompileExecutor;
  /** 注入代码生成阶段（子模块 C99）；不注入时作业返回 E_CODEGEN_UNSUPPORTED */
  codegenStage?: CodegenStage;
  codegenExecutor?: CodegenExecutor;
  /** 注入 mock 运行时/子进程；默认按 SolverProcessSpec spawn */
  solverFactory?: SolverRuntimeFactory;
  processSpec?: SolverProcessSpec;
  solverConfig?: SolverConfig;
  frameIntervalMs?: number;
  frameWindow?: { maxSignals?: number; maxPoints?: number };
  batchSteps?: number;
  autoLoop?: boolean;
  /** 模型库 <id>.json 落盘目录；默认 <ROOT>/data/model-library */
  libraryDir?: string;
  /** 注入的函数体语法检查器；不注入时 /api/check-syntax 返回 503 */
  syntaxCheck?: SyntaxChecker;
  /** 外部脚本文件读取根目录；默认进程工作目录 */
  scriptRoot?: string;
  host?: string;
  port?: number;
  logger?: boolean;
  /**
   * listen 之前注册额外路由的注入点（静态托管 / 观测接口）。
   * Fastify 启动后不可再添加路由，故必须由外部在此处完成；API 层本身不做静态文件与数值计算。
   */
  beforeListen?: (
    app: FastifyInstance,
    context: {
      modelStore: ModelStore;
      compileJobs: CompileJobManager;
      codegenJobs: CodegenJobManager;
      runJobs: RunJobManager;
    },
  ) => void | Promise<void>;
}

export interface ApiServerHandle {
  app: FastifyInstance;
  url: string;
  wsUrl: string;
  modelStore: ModelStore;
  compileJobs: CompileJobManager;
  codegenJobs: CodegenJobManager;
  runJobs: RunJobManager;
  sessions: Set<WsSession>;
  getConfig(modelId: string): SolverConfig;
  close(): Promise<void>;
}

const DEFAULT_CONFIG: SolverConfig = { type: 'fixed-step-euler', h: 0.01, tolerance: 1e-6 };
const MAX_SCRIPT_FILE_BYTES = 256 * 1024;

export interface ScriptFileResolution {
  root: string;
  fullPath: string;
  relative: string;
}

const MAX_SCRIPT_SEARCH_DEPTH = 2;
const MAX_SCRIPT_SEARCH_ENTRIES = 200;
const MAX_SCRIPT_CANDIDATES = 20;
const SCRIPT_SEARCH_IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.workbuddy']);

/**
 * 裸文件名在 scriptRoot 浅层子目录中的唯一匹配解析。
 * 文件选择器只暴露 File.name（不含相对目录），需据此找回工作区相对路径。
 */
export async function findScriptFileCandidates(
  root: string,
  basename: string,
  maxDepth = MAX_SCRIPT_SEARCH_DEPTH,
): Promise<string[]> {
  const base = path.resolve(root);
  const candidates: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (candidates.length >= MAX_SCRIPT_CANDIDATES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.slice(0, MAX_SCRIPT_SEARCH_ENTRIES)) {
      if (candidates.length >= MAX_SCRIPT_CANDIDATES) break;
      if (entry.isDirectory()) {
        if (depth >= maxDepth || entry.name.startsWith('.') || SCRIPT_SEARCH_IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name), depth + 1);
      } else if (
        entry.isFile() &&
        entry.name === basename &&
        resolveScriptFilePath(base, path.relative(base, path.join(dir, entry.name)))
      ) {
        candidates.push(path.relative(base, path.join(dir, entry.name)).split(path.sep).join('/'));
      }
    }
  };
  await walk(base, 0);
  return candidates.sort();
}

/** 把用户提供的相对路径限制在 scriptRoot 内的 .py/.txt 文本文件；拒绝绝对路径与 .. 穿越 */
export function resolveScriptFilePath(root: string, requested: string): ScriptFileResolution | undefined {
  const normalized = requested.trim().replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) return undefined;
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) return undefined;
  if (normalized.split('/').some((segment) => segment === '..')) return undefined;
  const ext = path.extname(normalized).toLowerCase();
  if (ext !== '.py' && ext !== '.txt') return undefined;
  const base = path.resolve(root);
  const fullPath = path.resolve(base, ...normalized.split('/').filter((segment) => segment.length > 0));
  const relative = path.relative(base, fullPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return { root: base, fullPath, relative: relative.split(path.sep).join('/') };
}

export async function createApiServer(options: ApiServerOptions = {}): Promise<ApiServerHandle> {
  const app = Fastify({ logger: options.logger ?? false });
  const store = new ModelStore();
  const libraryStore = new LibraryStore(options.libraryDir ?? DEFAULT_LIBRARY_DIR);
  const compileJobs = new CompileJobManager({
    executor: options.compileExecutor ?? createCompileExecutor(options.compileStage, store),
    store,
  });
  const codegenJobs = new CodegenJobManager({
    executor: options.codegenExecutor ?? createCodegenExecutor(options.codegenStage, store),
  });
  const processSpec = options.processSpec ?? defaultSolverProcessSpec();
  const solverFactory: SolverRuntimeFactory =
    options.solverFactory ?? ((spec: SolverProcessSpec) => createSolverProcess(spec));
  const configStore = new Map<string, SolverConfig>();
  const getConfig = (modelId: string): SolverConfig => ({ ...(configStore.get(modelId) ?? options.solverConfig ?? DEFAULT_CONFIG) });
  const sessions = new Set<WsSession>();

  const runJobs = new RunJobManager({
    factory: solverFactory,
    processSpec,
    solverConfig: options.solverConfig ?? DEFAULT_CONFIG,
    frameIntervalMs: options.frameIntervalMs ?? 5,
    frameWindow: options.frameWindow,
    batchSteps: options.batchSteps,
    autoLoop: options.autoLoop ?? true,
    onFrame: async (_jobId: string, frame: Frame) => {
      // 帧转发先于命令生效：命令严格在该帧边界生效并回 ack
      for (const session of sessions) session.forwardFrame(frame);
      await Promise.all([...sessions].map((session) => session.atFrameBoundary()));
    },
  });

  /** 语义变更才创建编译作业；纯 view 变更绝不触发 */
  const maybeCompile = (result: SaveResult): SaveResult => {
    if (result.semanticChanged) {
      const job = compileJobs.submit(result.modelId, result.version, result.semanticHash);
      return { ...result, compileJobId: job.id };
    }
    return result;
  };

  /** 保存模型时同步语义中的 solver 配置（求解器类型/容差/步长随文档走） */
  const syncModelSolverConfig = (modelId: string, body: ModelDocument): void => {
    const solver = body.semantic?.config?.solver;
    if (!solver || typeof solver !== 'object' || typeof solver.type !== 'string') return;
    if (solver.h !== undefined && !(solver.h > 0)) return;
    const next: SolverConfig = { ...getConfig(modelId), ...solver };
    // 模型未携带 h 时清除旧的手工步长，由编译器按离散模块采样周期自动推导
    if (solver.h === undefined) {
      delete next.h;
      delete next.step;
    }
    configStore.set(modelId, next);
  };

  app.get('/health', async () => ({ ok: true }));

  /** 模型库：同源 HTTP CRUD，落盘为 <libraryDir>/<id>.json */
  const sendLibraryError = (reply: FastifyReply, error: unknown) => {
    const status = error instanceof LibraryStoreError ? error.statusCode : 500;
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(status).send({ error: message });
  };
  app.get('/api/library', async () => ({ assets: libraryStore.list() as LibraryAssetSummary[] }));
  app.get<{ Params: { id: string } }>('/api/library/:id', async (request, reply) => {
    if (!isValidLibraryId(request.params.id)) {
      return reply.code(400).send({ error: `invalid library asset id: ${request.params.id}` });
    }
    try {
      const asset = libraryStore.get(request.params.id);
      if (!asset) return reply.code(404).send({ error: 'library asset not found' });
      return asset;
    } catch (error) {
      return sendLibraryError(reply, error);
    }
  });
  app.post<{ Body: unknown }>('/api/library', async (request, reply) => {
    try {
      return reply.code(201).send(libraryStore.create(request.body) as LibraryAsset);
    } catch (error) {
      return sendLibraryError(reply, error);
    }
  });
  app.put<{ Params: { id: string }; Body: unknown }>('/api/library/:id', async (request, reply) => {
    if (!isValidLibraryId(request.params.id)) {
      return reply.code(400).send({ error: `invalid library asset id: ${request.params.id}` });
    }
    try {
      return libraryStore.update(request.params.id, request.body) as LibraryAsset;
    } catch (error) {
      return sendLibraryError(reply, error);
    }
  });
  app.delete<{ Params: { id: string } }>('/api/library/:id', async (request, reply) => {
    if (!isValidLibraryId(request.params.id)) {
      return reply.code(400).send({ error: `invalid library asset id: ${request.params.id}` });
    }
    try {
      libraryStore.delete(request.params.id);
      return { ok: true };
    } catch (error) {
      return sendLibraryError(reply, error);
    }
  });
  // 含斜杠或编码路径穿越的 /api/library/... 一律按非法 ID 400 处理
  app.all('/api/library/*', async (_request, reply) =>
    reply.code(400).send({ error: 'invalid library asset id' }));

  /** 检查器「语法检查」：仅校验入参并转发注入的权威解析器 */
  app.post<{ Body: unknown }>('/api/check-syntax', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.body !== 'string') {
      return reply.code(400).send({ error: 'body must be a string' });
    }
    if (body.language !== undefined && typeof body.language !== 'string') {
      return reply.code(400).send({ error: 'language must be a string' });
    }
    if (body.parameterNames !== undefined) {
      if (
        !Array.isArray(body.parameterNames) ||
        body.parameterNames.length > 1000 ||
        !body.parameterNames.every((name) => typeof name === 'string')
      ) {
        return reply.code(400).send({ error: 'parameterNames must be an array of at most 1000 strings' });
      }
    }
    if (!options.syntaxCheck) {
      return reply.code(503).send({ error: 'syntax check is not configured' });
    }
    const result = await options.syntaxCheck({
      body: body.body,
      ...(body.language !== undefined ? { language: body.language } : {}),
      ...(body.parameterNames !== undefined ? { parameterNames: body.parameterNames as string[] } : {}),
    });
    return result;
  });

  /** 检查器「外部脚本文件」：从 scriptRoot 内读取 .py/.txt 文本；拒绝绝对路径与穿越 */
  app.get<{ Querystring: { path?: string } }>('/api/script-file', async (request, reply) => {
    const requested = request.query.path ?? '';
    const root = options.scriptRoot ?? process.cwd();
    const resolved = resolveScriptFilePath(root, requested);
    if (!resolved) {
      return reply.code(400).send({ error: 'invalid script file path' });
    }
    const readScript = async (fullPath: string, relative: string) => {
      try {
        const content = await readFile(fullPath, 'utf8');
        if (Buffer.byteLength(content, 'utf8') > MAX_SCRIPT_FILE_BYTES) {
          return reply.code(413).send({ error: 'script file too large' });
        }
        return { path: relative, content };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'EISDIR') return undefined;
        return reply.code(500).send({ error: error instanceof Error ? error.message : String(error) });
      }
    };
    const direct = await readScript(resolved.fullPath, resolved.relative);
    if (direct !== undefined) return direct;

    // 裸文件名未直接命中根目录时，在浅层子目录查找唯一匹配并回传真实相对路径
    if (!resolved.relative.includes('/')) {
      const candidates = await findScriptFileCandidates(root, resolved.relative);
      if (candidates.length === 1) {
        const found = candidates[0];
        const resolvedMatch = await readScript(path.resolve(root, found), found);
        if (resolvedMatch !== undefined) return resolvedMatch;
      }
      if (candidates.length > 1) {
        return reply.code(409).send({ error: 'ambiguous script file path', candidates });
      }
    }
    return reply.code(404).send({ error: 'script file not found' });
  });

  app.put<{ Params: { id: string }; Body: ModelDocument }>('/models/:id', async (request, reply) => {
    const body = request.body;
    if (!body || !body.semantic || !Array.isArray(body.semantic.blocks)) {
      return reply.code(400).send({ error: 'ModelDocument.semantic is required' });
    }
    const saved = maybeCompile(store.save(request.params.id, body));
    syncModelSolverConfig(request.params.id, body);
    return saved;
  });

  app.post<{ Params: { id: string }; Body: ModelDocument }>('/models/:id', async (request, reply) => {
    const body = request.body;
    if (!body || !body.semantic || !Array.isArray(body.semantic.blocks)) {
      return reply.code(400).send({ error: 'ModelDocument.semantic is required' });
    }
    const saved = maybeCompile(store.save(request.params.id, body));
    syncModelSolverConfig(request.params.id, body);
    return saved;
  });

  /** 纯视图拖动：只写 view 段，不创建编译作业 */
  app.post<{ Params: { id: string }; Body: { view?: View } }>('/models/:id/view', async (request, reply) => {
    try {
      return store.updateView(request.params.id, request.body?.view);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get<{ Params: { id: string } }>('/models/:id', async (request, reply) => {
    const document = store.getDocument(request.params.id);
    if (!document) return reply.code(404).send({ error: 'model not found' });
    return document;
  });

  app.get<{ Params: { id: string } }>('/models/:id/versions', async (request) => ({
    versions: store.listVersions(request.params.id),
  }));

  app.get<{ Params: { id: string; version: string } }>('/models/:id/versions/:version', async (request, reply) => {
    const document = store.getDocument(request.params.id, Number(request.params.version));
    if (!document) return reply.code(404).send({ error: 'version not found' });
    return document;
  });

  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>(
    '/models/:id/diff',
    async (request) => {
      const list = store.listVersions(request.params.id);
      const from = Number(request.query.from ?? Math.max(1, list.length - 1));
      const to = Number(request.query.to ?? list.length);
      return { from, to, ...store.diffVersions(request.params.id, from, to) };
    },
  );

  /** 编译请求只提交 semanticHash；任何语义/视图内容一律拒绝 */
  app.post<{ Params: { id: string }; Body: CompileSubmitBody }>('/models/:id/compile', async (request, reply) => {
    const body = (request.body ?? {}) as CompileSubmitBody & Record<string, unknown>;
    const forbidden = ['semantic', 'view', 'document', 'blocks', 'lines', 'boundaries'];
    if (forbidden.some((key) => key in body)) {
      return reply.code(400).send({ error: 'compile request must only submit semanticHash' });
    }
    const hash = body.semanticHash ?? store.currentSemanticHash(request.params.id);
    if (!hash) return reply.code(400).send({ error: 'semanticHash is required' });
    const version = body.version ?? store.latest(request.params.id)?.version ?? 0;
    const job = compileJobs.submit(request.params.id, version, hash);
    return { jobId: job.id, request: job.request };
  });

  /** 代码生成请求只提交 semanticHash；任何语义/视图内容一律拒绝 */
  app.post<{ Params: { id: string }; Body: CodegenSubmitBody }>('/models/:id/codegen', async (request, reply) => {
    const body = (request.body ?? {}) as CodegenSubmitBody & Record<string, unknown>;
    const forbidden = ['semantic', 'view', 'document', 'blocks', 'lines', 'boundaries'];
    if (forbidden.some((key) => key in body)) {
      return reply.code(400).send({ error: 'codegen request must only submit semanticHash' });
    }
    const hash = body.semanticHash ?? store.currentSemanticHash(request.params.id);
    if (!hash) return reply.code(400).send({ error: 'semanticHash is required' });
    const version = body.version ?? store.latest(request.params.id)?.version ?? 0;
    const job = codegenJobs.submit(request.params.id, version, hash);
    return { jobId: job.id, request: job.request };
  });

  app.get('/jobs/compile', async () => ({ jobs: compileJobs.list() }));
  app.get<{ Params: { id: string } }>('/jobs/compile/:id', async (request, reply) => {
    const job = compileJobs.get(request.params.id);
    if (!job) return reply.code(404).send({ error: 'compile job not found' });
    return job;
  });
  app.get('/jobs/codegen', async () => ({ jobs: codegenJobs.list() }));
  app.get<{ Params: { id: string } }>('/jobs/codegen/:id', async (request, reply) => {
    const job = codegenJobs.get(request.params.id);
    if (!job) return reply.code(404).send({ error: 'codegen job not found' });
    return job;
  });
  app.get('/jobs/run', async () => ({ jobs: runJobs.list() }));

  app.get<{ Params: { id: string } }>('/models/:id/config', async (request) => getConfig(request.params.id));

  /** SolverConfig（type / h / 容差）下发；改 h 经 set_param 在帧边界生效并保留 E_RATE 拒绝 */
  app.put<{ Params: { id: string }; Body: SolverConfig }>('/models/:id/config', async (request, reply) => {
    const config = request.body;
    const supportedTypes = [
      'fixed-step-euler', 'odeN', 'ode45', 'ode23', 'ode113', 'ode15s', 'ode23s', 'ode23t', 'ode23tb',
    ];
    if (
      !config || typeof config.type !== 'string' || !supportedTypes.includes(config.type) ||
      (config.h !== undefined && !(config.h > 0))
    ) {
      return reply.code(400).send({ error: 'SolverConfig requires supported type (positive h if provided)' });
    }
    for (const key of ['absTol', 'relTol', 'minStep', 'maxStep'] as const) {
      const value = config[key];
      if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
        return reply.code(400).send({
          error: 'E_PARAM',
          diagnostic: makeDiagnostic('E_PARAM', `SolverConfig.${key} must be a positive number`, `/${key}`),
        });
      }
    }
    if (config.minStep !== undefined && config.maxStep !== undefined && config.minStep > config.maxStep) {
      return reply.code(400).send({
        error: 'E_PARAM',
        diagnostic: makeDiagnostic('E_PARAM', 'minStep must not exceed maxStep', '/minStep'),
      });
    }
    if (config.order !== undefined && (!Number.isInteger(config.order) || config.order < 1 || config.order > 4)) {
      return reply.code(400).send({
        error: 'E_PARAM',
        diagnostic: makeDiagnostic('E_PARAM', 'order must be an integer 1..4', '/order'),
      });
    }
    if (config.adaptiveRollback !== undefined && typeof config.adaptiveRollback !== 'boolean') {
      return reply.code(400).send({
        error: 'E_PARAM',
        diagnostic: makeDiagnostic('E_PARAM', 'adaptiveRollback must be a boolean', '/adaptiveRollback'),
      });
    }
    if (config.stop !== undefined && (!Number.isFinite(config.stop) || config.stop <= 0)) {
      return reply.code(400).send({
        error: 'E_PARAM',
        diagnostic: makeDiagnostic('E_PARAM', 'stop time must be a finite positive number', '/stop'),
      });
    }
    const previous = getConfig(request.params.id);
    const id = runJobs.currentId;
    if (id && config.h !== undefined && previous.h !== config.h) {
      const result = await runJobs.setParam(id, 'h', config.h);
      if (!result.ok) {
        return reply.code(400).send({ error: 'E_RATE', diagnostic: result.diagnostic });
      }
    }
    configStore.set(request.params.id, { ...config });
    return { config: getConfig(request.params.id), dispatched: runJobs.dispatchedConfigs };
  });

  const wss = new WebSocketServer({ noServer: true });
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname !== '/ws' && pathname !== '/') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  };
  app.server.on('upgrade', onUpgrade);

  wss.on('connection', (socket, request) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const session = new WsSession({
      socket,
      modelId: url.searchParams.get('modelId') ?? 'default',
      store,
      compileJobs,
      runJobs,
      getConfig,
      setConfig: (modelId, config) => { configStore.set(modelId, { ...config }); },
      framesInFlight: () => runJobs.list().some((job) => job.status === 'running'),
    });
    sessions.add(session);
    socket.on('close', () => sessions.delete(session));
  });

  if (options.beforeListen) await options.beforeListen(app, { modelStore: store, compileJobs, codegenJobs, runJobs });

  await app.listen({ host: options.host ?? '127.0.0.1', port: options.port ?? 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const host = options.host ?? '127.0.0.1';
  const url = `http://${host}:${port}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await runJobs.stopAll();
    for (const session of [...sessions]) session.destroy();
    sessions.clear();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    app.server.removeListener('upgrade', onUpgrade);
    await app.close();
  };

  return { app, url, wsUrl: `ws://${host}:${port}/ws`, modelStore: store, compileJobs, codegenJobs, runJobs, sessions, getConfig, close };
}

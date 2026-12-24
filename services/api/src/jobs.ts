/**
 * 编译作业与运行作业。
 *
 * 编译作业：请求体只有 semanticHash（cacheKey = compilerCacheKey(hash)），
 * 编译器由 CompileExecutor 注入，API 层不做语义计算、不做数值积分。
 * 运行作业：按 T00 冻结的 SolverProcessSpec 通过 SolverRuntimeFactory 启动
 * SolverRuntime 子进程，只经九方法驱动；SolverConfig（type/h/容差）在 create 时下发。
 */
import {
  compilerCacheKey,
  type AsyncSolverRuntime,
  type CompilationResult,
  type Diagnostic,
  type ExecutablePlan,
  type Frame,
  type FrameWindow,
  type SetParamResult,
  type SolverConfig,
  type SolverProcessSpec,
} from '@ode/contracts';
import type { ModelStore } from './modelStore';
import type {
  CodegenExecutor,
  CodegenJobRecord,
  CodegenJobRequest,
  CompileExecutor,
  CompileJobRecord,
  CompileJobRequest,
  RunJobFrameListener,
  RunJobRecord,
  SolverRuntimeFactory,
} from './types';

export interface CompileJobManagerOptions {
  executor: CompileExecutor;
  store?: ModelStore;
}

export class CompileJobManager {
  private readonly executor: CompileExecutor;
  private readonly store?: ModelStore;
  private readonly records = new Map<string, CompileJobRecord>();
  private readonly completions = new Map<string, Promise<CompileJobRecord>>();
  /** 所有实际提交过的请求，用于断言"只提交语义哈希" */
  readonly submissions: CompileJobRequest[] = [];
  private counter = 0;

  constructor(options: CompileJobManagerOptions) {
    this.executor = options.executor;
    this.store = options.store;
  }

  list(): CompileJobRecord[] {
    return [...this.records.values()];
  }

  get(id: string): CompileJobRecord | undefined {
    return this.records.get(id);
  }

  /** 已提交过的作业数（拖动 view 不得增加） */
  get count(): number {
    return this.submissions.length;
  }

  /**
   * 提交编译作业：唯一入参为语义哈希。相同 cacheKey 命中缓存时复用既有作业，
   * 不产生新的编译请求。
   */
  submit(modelId: string, version: number, hash: string): CompileJobRecord {
    const cacheKey = compilerCacheKey(hash);
    const cached = this.list().find((job) => job.request.cacheKey === cacheKey);
    if (cached) {
      return { ...cached, fromCache: true };
    }

    const request: CompileJobRequest = { modelId, version, semanticHash: hash, cacheKey };
    const record: CompileJobRecord = {
      id: `compile-${++this.counter}`,
      request,
      status: 'queued',
      diagnostics: [],
    };
    this.records.set(record.id, record);
    this.submissions.push(request);

    const completion = Promise.resolve()
      .then(async () => {
        record.status = 'running';
        const result: CompilationResult = await this.executor.submit(request);
        record.status = result.ok ? 'succeeded' : 'failed';
        record.diagnostics = [...result.diagnostics];
        record.result = result;
        record.fromCache = result.fromCache;
        if (result.ok) this.store?.markCompiled(modelId, hash);
        return record;
      })
      .catch((error: unknown) => {
        record.status = 'failed';
        record.error = error instanceof Error ? error.message : String(error);
        return record;
      });
    this.completions.set(record.id, completion);
    return record;
  }

  async wait(id: string): Promise<CompileJobRecord> {
    const completion = this.completions.get(id);
    if (completion) return completion;
    const record = this.records.get(id);
    if (record) return record;
    throw new Error(`unknown compile job: ${id}`);
  }
}

export interface CodegenJobManagerOptions {
  executor: CodegenExecutor;
}

/** 代码生成作业：与编译作业同构（仅提交语义哈希、按 cacheKey 复用），结果由注入执行器提供 */
export class CodegenJobManager {
  private readonly executor: CodegenExecutor;
  private readonly records = new Map<string, CodegenJobRecord>();
  private readonly completions = new Map<string, Promise<CodegenJobRecord>>();
  readonly submissions: CodegenJobRequest[] = [];
  private counter = 0;

  constructor(options: CodegenJobManagerOptions) {
    this.executor = options.executor;
  }

  list(): CodegenJobRecord[] {
    return [...this.records.values()];
  }

  get(id: string): CodegenJobRecord | undefined {
    return this.records.get(id);
  }

  get count(): number {
    return this.submissions.length;
  }

  submit(modelId: string, version: number, hash: string): CodegenJobRecord {
    const cacheKey = compilerCacheKey(hash);
    const cached = this.list().find((job) => job.request.cacheKey === cacheKey);
    if (cached) return { ...cached, fromCache: true };

    const request: CodegenJobRequest = { modelId, version, semanticHash: hash, cacheKey };
    const record: CodegenJobRecord = {
      id: `codegen-${++this.counter}`,
      request,
      status: 'queued',
      diagnostics: [],
    };
    this.records.set(record.id, record);
    this.submissions.push(request);

    const completion = Promise.resolve()
      .then(async () => {
        record.status = 'running';
        const output = await this.executor.submit(request);
        record.status = output.ok ? 'succeeded' : 'failed';
        record.ok = output.ok;
        record.skipped = output.skipped;
        record.files = output.files ? [...output.files] : [];
        record.diagnostics = [...(output.diagnostics ?? [])];
        record.report = output.report;
        record.invariantIssues = output.invariantIssues ? [...output.invariantIssues] : [];
        return record;
      })
      .catch((error: unknown) => {
        record.status = 'failed';
        record.ok = false;
        record.error = error instanceof Error ? error.message : String(error);
        return record;
      });
    this.completions.set(record.id, completion);
    return record;
  }

  async wait(id: string): Promise<CodegenJobRecord> {
    const completion = this.completions.get(id);
    if (completion) return completion;
    const record = this.records.get(id);
    if (record) return record;
    throw new Error(`unknown codegen job: ${id}`);
  }
}

/** 空的 ExecutablePlan 契约占位：仅作为 create 的入参，不含语义推导 */
export function emptyExecutablePlan(config: SolverConfig): ExecutablePlan {
  const empty = (): ExecutablePlan['discretePlan'] => ({
    partition: 'discrete',
    period: 'continuous',
    rateGroups: [],
    flow: { unrolled: true, warnings: [] },
    sources: [],
    nodes: [],
    slots: 0,
    outputs: [],
    sinks: [],
    constants: {},
  });
  const h = config.h ?? 0.01;
  return {
    stateLayout: { continuous: [], discrete: [], zoh: [] },
    initialValues: {},
    tick: { h, T_min: h, k_min: 1, rateGroups: [] },
    discretePlan: empty(),
    continuousPlan: { ...empty(), partition: 'continuous' },
    inputSources: {},
    probes: [],
    solverConfig: { ...config, h },
  };
}

export interface RunJobManagerOptions {
  factory: SolverRuntimeFactory;
  processSpec: SolverProcessSpec;
  onFrame?: RunJobFrameListener;
  solverConfig?: SolverConfig;
  /** advance 批量推进的步数：不每步一次调用 */
  batchSteps?: number;
  frameWindow?: FrameWindow;
  frameIntervalMs?: number;
  /** 关闭时是否自动停止循环 */
  autoLoop?: boolean;
}

interface RunJobState {
  record: RunJobRecord;
  runtime: AsyncSolverRuntime;
  timer?: ReturnType<typeof setTimeout>;
  advancing: boolean;
}

export class RunJobManager {
  private readonly factory: SolverRuntimeFactory;
  private readonly spec: SolverProcessSpec;
  private readonly onFrame?: RunJobFrameListener;
  private readonly defaultConfig: SolverConfig;
  private readonly batchSteps: number;
  private readonly frameWindow?: FrameWindow;
  private readonly frameIntervalMs: number;
  private readonly autoLoop: boolean;
  private readonly states = new Map<string, RunJobState>();
  private counter = 0;
  /** 九方法调用记录，供全链路契约测试观测 */
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  /** 已下发的 SolverConfig（create 第二参数） */
  readonly dispatchedConfigs: SolverConfig[] = [];

  constructor(options: RunJobManagerOptions) {
    this.factory = options.factory;
    this.spec = options.processSpec;
    this.onFrame = options.onFrame;
    this.defaultConfig = options.solverConfig ?? { type: 'fixed-step-euler', h: 0.01, tolerance: 1e-6 };
    this.batchSteps = options.batchSteps ?? 16;
    this.frameWindow = options.frameWindow;
    this.frameIntervalMs = options.frameIntervalMs ?? 5;
    this.autoLoop = options.autoLoop ?? true;
  }

  list(): RunJobRecord[] {
    return [...this.states.values()].map((state) => ({ ...state.record }));
  }

  get(id: string): RunJobRecord | undefined {
    const state = this.states.get(id);
    return state ? { ...state.record } : undefined;
  }

  get currentId(): string | undefined {
    return [...this.states.keys()].at(-1);
  }

  async start(
    modelId: string,
    compileJobId: string,
    executable?: ExecutablePlan,
    config: SolverConfig = this.defaultConfig,
  ): Promise<RunJobRecord> {
    // 一个模型同时只允许一个运行作业；先关掉旧的，避免残留子进程
    for (const state of this.states.values()) {
      if (state.record.modelId === modelId && state.record.status !== 'stopped') {
        await this.stop(state.record.id);
      }
    }
    const runtime = await this.factory(this.spec, config);
    const plan = executable ?? emptyExecutablePlan(config);
    const handle = await this.call('create', () => runtime.create(plan, config), [plan, config]);
    this.dispatchedConfigs.push(config);
    await this.call('init', () => runtime.init(handle), [handle]);
    const record: RunJobRecord = {
      id: `run-${++this.counter}`,
      modelId,
      compileJobId,
      status: 'running',
      solverConfig: config,
      solverHandle: handle,
      frameSeq: 0,
    };
    const state: RunJobState = { record, runtime, advancing: false };
    this.states.set(record.id, state);
    if (this.autoLoop) this.schedule(state);
    return { ...record };
  }

  private async call<T>(method: string, fn: () => Promise<T> | T, args: unknown[]): Promise<T> {
    this.calls.push({ method, args });
    return fn();
  }

  private schedule(state: RunJobState): void {
    if (!this.autoLoop || state.record.status !== 'running' || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.tick(state.record.id).then(() => {
        if (state.record.status === 'running') this.schedule(state);
      });
    }, this.frameIntervalMs);
  }

  private clearTimer(state: RunJobState): void {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  /** 一帧批量推进；帧产生后才转发，随后即帧边界 */
  async tick(jobId: string): Promise<Frame | null> {
    const state = this.states.get(jobId);
    if (!state || state.record.status !== 'running' || state.advancing || !state.record.solverHandle) {
      return null;
    }
    state.advancing = true;
    try {
      const frame = await this.call(
        'advance',
        () => state.runtime.advance(state.record.solverHandle as string, {
          n_steps: this.batchSteps,
          ...(this.frameWindow ? { frame: this.frameWindow } : {}),
        }),
        [state.record.solverHandle, { n_steps: this.batchSteps }],
      );
      state.record.frameSeq = frame.seq;
      if (frame.state === 'paused') state.record.status = 'paused';
      if (frame.state === 'finished' || frame.state === 'stopped') state.record.status = frame.state;
      // 帧转发 → 帧边界由监听器（session）串行完成，await 保证 ack 因果
      await this.onFrame?.(jobId, frame);
      return frame;
    } finally {
      state.advancing = false;
    }
  }

  async pause(jobId: string): Promise<void> {
    const state = this.require(jobId);
    await this.call('pause', () => state.runtime.pause(state.record.solverHandle as string), [state.record.solverHandle]);
    state.record.status = 'paused';
    this.clearTimer(state);
  }

  async resume(jobId: string): Promise<void> {
    const state = this.require(jobId);
    await this.call('resume', () => state.runtime.resume(state.record.solverHandle as string), [state.record.solverHandle]);
    state.record.status = 'running';
    this.schedule(state);
  }

  async stop(jobId: string): Promise<void> {
    const state = this.require(jobId);
    this.clearTimer(state);
    const handle = state.record.solverHandle as string;
    await this.call('stop', () => state.runtime.stop(handle), [handle]);
    state.record.status = 'stopped';
    await this.call('close', () => state.runtime.close(handle), [handle]);
    this.states.delete(jobId);
  }

  async setParam(jobId: string, name: string, value: number): Promise<SetParamResult> {
    const state = this.require(jobId);
    return this.call(
      'set_param',
      () => state.runtime.set_param(state.record.solverHandle as string, name, value),
      [state.record.solverHandle, name, value],
    );
  }

  async readProbe(jobId: string, id: string) {
    const state = this.require(jobId);
    return this.call('read_probe', () => state.runtime.read_probe(state.record.solverHandle as string, id), [
      state.record.solverHandle,
      id,
    ]);
  }

  /** 停止并关闭全部运行作业，测试结束不留子进程 */
  async stopAll(): Promise<void> {
    for (const id of [...this.states.keys()]) {
      const state = this.states.get(id);
      if (!state) continue;
      this.clearTimer(state);
      if (state.record.status !== 'stopped') {
        await this.call('stop', () => state.runtime.stop(state.record.solverHandle as string), [
          state.record.solverHandle,
        ]);
        state.record.status = 'stopped';
      }
      await this.call('close', () => state.runtime.close(state.record.solverHandle as string), [
        state.record.solverHandle,
      ]);
      this.states.delete(id);
    }
  }

  private require(jobId: string): RunJobState {
    const state = this.states.get(jobId);
    if (!state) throw new Error(`unknown run job: ${jobId}`);
    return state;
  }
}

/** 从编译结果里取运行作业需要的诊断（不推导语义） */
export function resultDiagnostics(result: CompilationResult | undefined): Diagnostic[] {
  return result ? [...result.diagnostics] : [];
}

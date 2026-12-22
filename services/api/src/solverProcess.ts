/**
 * SolverRuntime 子进程管理：JSON-RPC over stdio，按 T00 冻结的
 * SolverProcessSpec / RpcRequest / RpcResponse / SOLVER_RPC_METHODS 驱动九方法。
 *
 * - 跨平台路径一律 path.join；不硬编码分隔符；
 * - spawn 可注入，单测用 mock 子进程；close 之后 kill 子进程并等待退出，不留残留；
 * - 请求按行写 stdin、按行读 stdout，按 id 匹配应答。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  SOLVER_RPC_METHODS,
  type AdvanceRequest,
  type AsyncSolverRuntime,
  type Diagnostic,
  type ExecutablePlan,
  type Frame,
  type ProbeValues,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type SetParamResult,
  type SolverConfig,
  type SolverHandle,
  type SolverProcessSpec,
} from '@ode/contracts';

export interface SolverChildLike {
  stdin: { write(chunk: string): unknown };
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string): boolean | void;
  pid?: number;
}

export interface SpawnOptions {
  cwd?: string;
  stdio?: ['pipe', 'pipe', 'pipe'];
}
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => SolverChildLike;

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'] }) as unknown as SolverChildLike;

/** 默认进程启动契约（T00 冻结字段）；真实集成在 T24 才使用 */
export function defaultSolverProcessSpec(): SolverProcessSpec {
  return {
    command: process.execPath,
    args: [path.join('runtime', 'solver', 'stdio.ts')],
    cwd: process.cwd(),
    transport: 'jsonrpc-stdio',
  };
}

export class SolverRpcError extends Error {
  readonly code: number;
  readonly diagnostic?: Diagnostic;
  constructor(code: number, message: string, diagnostic?: Diagnostic) {
    super(message);
    this.name = 'SolverRpcError';
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface SolverProcessOptions {
  spawnFn?: SpawnFn;
  rpcTimeoutMs?: number;
  /** kill 后等待 exit 的最长时间 */
  exitTimeoutMs?: number;
}

export class SolverProcess implements AsyncSolverRuntime {
  readonly spec: SolverProcessSpec;
  /** 已发出的 RPC 请求（mock 子进程测试观测用） */
  readonly requests: RpcRequest[] = [];
  private readonly child: SolverChildLike;
  private readonly pending = new Map<number | string, Pending>();
  private readonly rpcTimeoutMs: number;
  private readonly exitTimeoutMs: number;
  private nextId = 0;
  private buffer = '';
  private disposed = false;

  constructor(spec: SolverProcessSpec, child: SolverChildLike, options: SolverProcessOptions = {}) {
    this.spec = spec;
    this.child = child;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 5000;
    this.exitTimeoutMs = options.exitTimeoutMs ?? 200;
    this.child.stdout.on('data', (chunk: unknown) => this.onData(chunk));
    this.child.stderr?.on('data', () => {
      /* 子进程日志不参与 RPC 协议 */
    });
  }

  get alive(): boolean {
    return !this.disposed;
  }

  private onData(chunk: unknown): void {
    this.buffer += typeof chunk === 'string' ? chunk : String(chunk);
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let response: RpcResponse;
    try {
      response = JSON.parse(line) as RpcResponse;
    } catch {
      return;
    }
    if (response.jsonrpc !== '2.0' || response.id === undefined) return;
    const entry = this.pending.get(response.id);
    if (!entry) return;
    this.pending.delete(response.id);
    clearTimeout(entry.timer);
    if (response.error) {
      entry.reject(new SolverRpcError(response.error.code, response.error.message, response.error.data));
    } else {
      entry.resolve(response.result);
    }
  }

  private request<R>(method: RpcMethod, params: unknown[]): Promise<R> {
    if (this.disposed) return Promise.reject(new Error(`solver process closed before ${method}`));
    const id = ++this.nextId;
    const message: RpcRequest = { jsonrpc: '2.0', id, method, params };
    this.requests.push(message);
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`solver rpc timeout: ${method}`));
      }, this.rpcTimeoutMs);
      this.pending.set(id, {
        resolve: (value: unknown) => resolve(value as R),
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    });
  }

  create(plan: ExecutablePlan, config: SolverConfig): Promise<SolverHandle> {
    return this.request<SolverHandle>('create', [plan, config]);
  }
  init(handle: SolverHandle): Promise<void> {
    return this.request<void>('init', [handle]);
  }
  advance(handle: SolverHandle, request: AdvanceRequest): Promise<Frame> {
    return this.request<Frame>('advance', [handle, request]);
  }
  set_param(handle: SolverHandle, name: string, value: number): Promise<SetParamResult> {
    return this.request<SetParamResult>('set_param', [handle, name, value]);
  }
  read_probe(handle: SolverHandle, id: string): Promise<ProbeValues> {
    return this.request<ProbeValues>('read_probe', [handle, id]);
  }
  pause(handle: SolverHandle): Promise<void> {
    return this.request<void>('pause', [handle]);
  }
  resume(handle: SolverHandle): Promise<void> {
    return this.request<void>('resume', [handle]);
  }
  stop(handle: SolverHandle): Promise<void> {
    return this.request<void>('stop', [handle]);
  }
  async close(handle: SolverHandle): Promise<void> {
    if (!this.disposed) await this.request<void>('close', [handle]);
    await this.dispose();
  }

  /** 终止子进程并清理挂起请求；幂等 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('solver process disposed'));
    }
    this.pending.clear();
    const exited = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      this.child.on('exit', finish);
      this.child.on('close', finish);
      setTimeout(finish, this.exitTimeoutMs).unref?.();
    });
    this.child.kill();
    await exited;
  }
}

/** 工厂：按冻结的 SolverProcessSpec 启动子进程，返回 AsyncSolverRuntime */
export function createSolverProcess(
  spec: SolverProcessSpec = defaultSolverProcessSpec(),
  options: SolverProcessOptions = {},
): SolverProcess {
  if (spec.transport !== 'jsonrpc-stdio') {
    throw new Error(`unsupported solver transport: ${spec.transport}`);
  }
  const cwd = spec.cwd ? path.join(spec.cwd) : process.cwd();
  const child = (options.spawnFn ?? defaultSpawn)(spec.command, spec.args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new SolverProcess(spec, child, options);
}

export const SOLVER_METHODS: readonly RpcMethod[] = SOLVER_RPC_METHODS;

/**
 * T16 自测夹具：mock 运行时 / mock 子进程 / mock 编译执行器。
 * 不 import 同批 W2/W3 卡实现，只按 T00 冻结契约构造。
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  makeDiagnostic,
  type AdvanceRequest,
  type AsyncSolverRuntime,
  type CompilationResult,
  type ExecutablePlan,
  type Frame,
  type ProbeValues,
  type RpcRequest,
  type SetParamResult,
  type SolverConfig,
  type SolverHandle,
} from '@ode/contracts';
import type { CompileExecutor, CompileJobRequest } from './types';
import type { SolverChildLike, SpawnFn } from './solverProcess';

export interface SolverCall {
  method: string;
  args: unknown[];
}

/** 按冻结九方法实现的 mock 运行时：不积分、不推导，只记录调用与产帧 */
export class MockSolverRuntime implements AsyncSolverRuntime {
  readonly calls: SolverCall[] = [];
  frameSeq = 0;
  paused = false;
  stopped = false;
  closed = false;
  params: Record<string, number> = { u: 1 };
  plan?: ExecutablePlan;
  config?: SolverConfig;

  async create(plan: ExecutablePlan, config: SolverConfig): Promise<SolverHandle> {
    this.calls.push({ method: 'create', args: [plan, config] });
    this.plan = plan;
    this.config = config;
    return 'handle-1';
  }
  async init(handle: SolverHandle): Promise<void> {
    this.calls.push({ method: 'init', args: [handle] });
  }
  async advance(handle: SolverHandle, request: AdvanceRequest): Promise<Frame> {
    this.calls.push({ method: 'advance', args: [handle, request] });
    if (this.paused || this.stopped) {
      return {
        kind: 'frame',
        seq: this.frameSeq,
        t0: this.frameSeq * 0.04,
        t1: this.frameSeq * 0.04,
        signals: [],
        state: this.paused ? 'paused' : 'stopped',
      };
    }
    const seq = ++this.frameSeq;
    return {
      kind: 'frame',
      seq,
      t0: (seq - 1) * 0.04,
      t1: seq * 0.04,
      signals: [{ id: 'u', t: [(seq - 1) * 0.04], v: [this.params.u ?? 0] }],
      state: 'running',
    };
  }
  async set_param(handle: SolverHandle, name: string, value: number): Promise<SetParamResult> {
    this.calls.push({ method: 'set_param', args: [handle, name, value] });
    if (name === 'h' && !(value > 0)) {
      return {
        ok: false,
        diagnostic: makeDiagnostic('E_RATE', 'h must keep T_min an integer multiple', '/config/h'),
      };
    }
    if (!(name in this.params) && name !== 'h') {
      return { ok: false, diagnostic: makeDiagnostic('E_PARAM', `not tunable: ${name}`, `/inputSources/${name}`) };
    }
    this.params[name] = value;
    return { ok: true, effectiveAt: 'frame-boundary' };
  }
  async read_probe(handle: SolverHandle, id: string): Promise<ProbeValues> {
    this.calls.push({ method: 'read_probe', args: [handle, id] });
    return { id, values: [this.params.u ?? 0] };
  }
  async pause(handle: SolverHandle): Promise<void> {
    this.calls.push({ method: 'pause', args: [handle] });
    this.paused = true;
  }
  async resume(handle: SolverHandle): Promise<void> {
    this.calls.push({ method: 'resume', args: [handle] });
    this.paused = false;
  }
  async stop(handle: SolverHandle): Promise<void> {
    this.calls.push({ method: 'stop', args: [handle] });
    this.stopped = true;
  }
  async close(handle: SolverHandle): Promise<void> {
    this.calls.push({ method: 'close', args: [handle] });
    this.closed = true;
  }

  methodNames(): string[] {
    return this.calls.map((call) => call.method);
  }
}

/** mock 子进程：stdin 收到 JSON-RPC 请求行时按 method 回一行应答 */
export class MockSolverChild implements SolverChildLike {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writes: string[] = [];
  readonly responses: Array<Record<string, unknown>> = [];
  private readonly emitter = new EventEmitter();
  killed = false;
  pid = 4242;

  readonly stdin = {
    write: (chunk: string): boolean => {
      this.writes.push(chunk);
      for (const line of chunk.split('\n').filter(Boolean)) {
        const request = JSON.parse(line) as RpcRequest;
        let result: unknown = null;
        switch (request.method) {
          case 'create': result = 'handle-1'; break;
          case 'advance':
            result = {
              kind: 'frame', seq: 1, t0: 0, t1: 0.04,
              signals: [{ id: 'u', t: [0], v: [1] }], state: 'running',
            } satisfies Frame;
            break;
          case 'set_param':
            result = request.params[1] === 'bad'
              ? undefined
              : { ok: true, effectiveAt: 'frame-boundary' };
            break;
          case 'read_probe': result = { id: 'p', values: [1] }; break;
          default: result = null;
        }
        const response = request.method === 'set_param' && request.params[1] === 'bad'
          ? { jsonrpc: '2.0', id: request.id, error: { code: -32001, message: 'not tunable' } }
          : { jsonrpc: '2.0', id: request.id, result };
        this.responses.push(response);
        this.stdout.write(`${JSON.stringify(response)}\n`);
      }
      return true;
    },
  };

  on(event: string, listener: (...args: unknown[]) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.emitter.emit('exit', 0));
    return true;
  }
}

export interface MockSpawn {
  spawnFn: SpawnFn;
  calls: Array<{ command: string; args: string[]; options: unknown }>;
}

export function createMockSpawn(child: MockSolverChild): MockSpawn {
  const calls: MockSpawn['calls'] = [];
  return {
    calls,
    spawnFn: (command, args, options) => {
      calls.push({ command, args, options });
      return child;
    },
  };
}

/** mock 编译执行器：只接受 CompileJobRequest，记录提交内容 */
export class MockCompileExecutor implements CompileExecutor {
  readonly requests: CompileJobRequest[] = [];
  private readonly result: Partial<CompilationResult>;
  constructor(result: Partial<CompilationResult> = {}) {
    this.result = result;
  }
  submit(request: CompileJobRequest): CompilationResult {
    this.requests.push(request);
    return {
      ok: true,
      diagnostics: [],
      semanticHash: request.semanticHash,
      cacheKey: request.cacheKey,
      ...this.result,
    };
  }
}

/** 构造最小 ModelDocument（只含语义契约字段，无几何/颜色） */
export function makeDocument(x0 = 1): {
  schemaVersion: string;
  id: string;
  name: string;
  semantic: {
    blocks: Array<{ id: string; type: 'Integrator'; params: Record<string, unknown> }>;
    lines: unknown[];
    boundaries: { inputs: unknown[]; constants: Record<string, number> };
    config: { solver: { type: string; h: number } };
  };
  view: { nodes: Array<{ id: string; x: number; y: number }> };
} {
  return {
    schemaVersion: '0.2',
    id: 'm1',
    name: 'm1',
    semantic: {
      blocks: [{ id: 'i1', type: 'Integrator', params: { x0 } }],
      lines: [],
      boundaries: { inputs: [], constants: { k: 2 } },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: { nodes: [{ id: 'i1', x: 10, y: 20 }] },
  };
}

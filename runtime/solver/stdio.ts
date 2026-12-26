/**
 * T14：SolverRuntime 独立进程 —— JSON-RPC 2.0 over stdio。
 *
 * 依据：02 号 1.2.5 / 1.2.6、03 号 3 节与 4 节、T00 冻结的
 * `SolverRuntime` 九方法 / `RpcRequest` / `RpcResponse` / `SolverProcessSpec`。
 *
 * 设计要点：
 * 1) 九方法 `create/init/advance/set_param/read_probe/pause/resume/stop/close`，
 *    `advance` 一次调用批量推进一批步并返回一帧 `Frame`（不每步一次 RPC）。
 * 2) 控制命令（pause/resume/stop/set_param/h）先入私有队列，只在帧边界
 *    （`advance` 开始处，即上一帧结束 / 下一帧开始）按 seq FIFO 生效；
 *    不解析模型文档，只接受 `ExecutablePlan`。
 * 3) `set_param` 只作用于 `plan.inputSources` 中登记的可调输入源（`tunable !== false`）；
 *    `h`（含 `solver.h`/`tick.h`/`step` 别名）是唯一的特殊参数，触发
 *    `k_min = T_min/h` 与 `rateGroups` 重算，不整除则报 `E_RATE` 并拒绝。
 * 4) 求解器私有历史缓冲：`EulerSolver.history` + 本卡私有的探针历史 +
 *    `FrameBuffer` 滚动窗口，均不写入 `ComputePlan`。
 * 5) 真实装配 W2 实现（`createInterpreter` / `createEulerSolver` / `createFrameBuffer`），
 *    通过可注入 `deps` 装配；跨平台路径全部 `path.join`，不硬编码分隔符。
 * 6) 本文件作为子进程入口 `node runtime/solver/stdio.ts` 可直接运行：
 *    启动时注册 Node 22 同步模块钩子把 `@ode/contracts` 别名与无扩展名 `.ts`
 *    相对导入解析到源码，然后动态加载 W2 实现（运行时零额外依赖）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  AdvanceRequest,
  AsyncSolverRuntime,
  ComputePlan,
  ComputePlanEval,
  Diagnostic,
  EvalInputs,
  ExecutablePlan,
  Frame,
  FrameState,
  FrameWindow,
  ProbeBinding,
  ProbeValues,
  RateGroup,
  RpcMethod,
  RpcRequest,
  RpcResponse,
  SetParamResult,
  SolverConfig,
  SolverHandle,
  SolverProcessSpec,
  SolverRuntime,
  StateLayoutEntry,
  TickTable,
} from '@ode/contracts';
import type { ZeroCrossingEvent, ZeroCrossingOptions } from './zeroCrossing';

/* ------------------------------- 冻结契约镜像 ------------------------------ */

export const RPC_METHODS: readonly RpcMethod[] = [
  'create',
  'init',
  'advance',
  'set_param',
  'read_probe',
  'pause',
  'resume',
  'stop',
  'close',
];

const METHOD_PARAM_COUNT: Readonly<Record<RpcMethod, number>> = {
  create: 2,
  init: 1,
  advance: 2,
  set_param: 3,
  read_probe: 2,
  pause: 1,
  resume: 1,
  stop: 1,
  close: 1,
};

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** 运行时契约错误（E_RATE / 非法状态）；data 携带冻结 Diagnostic */
export const RPC_SOLVER_ERROR = -32010;

const STEP_SIZE_NAMES: readonly string[] = ['h', 'solver.h', 'config.h', 'tick.h', 'step'];
const E_RATE = 'E_RATE';
const TOL = 1e-9;

function isIntegerLike(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value - Math.round(value)) < TOL;
}

function diag(code: string, message: string, pointer: string): Diagnostic {
  return { code, severity: 'error', message, path: pointer };
}

/** ShapeSpec 的标量元素数；与 FrameBuffer.signalSpan 同口径，scalar / 非法记 1 */
function probeShapeSpan(shape: string | undefined): number {
  if (shape === undefined || shape === 'scalar') return 1;
  const match = /^(?:vec\[([1-9]\d*)\]|mat\[([1-9]\d*),([1-9]\d*)\])$/.exec(shape);
  if (!match) return 1;
  const rows = match[1] !== undefined ? Number(match[1]) : Number(match[2]);
  const cols = match[3] !== undefined ? Number(match[3]) : 1;
  return Number.isSafeInteger(rows) && Number.isSafeInteger(cols) ? rows * cols : 1;
}

/** 探针的 FrameBuffer 定义：跨度 > 1 时携带 shape/size 以触发 R18 分量展平；标量路径逐字段不变 */
function probeFrameSignal(
  p: ProbeBinding,
  plan: ExecutablePlan,
  layoutEntries: readonly StateLayoutEntry[],
): { id: string; name: string | undefined; group?: string; shape?: string; size?: number } {
  const typed = p as ProbeBinding & { size?: number; shape?: string; partition?: string };
  const slot = p.slot;
  const partitionShape = slot !== undefined
    ? (typed.partition === 'discrete'
        ? plan.discretePlan.slotShapes?.[slot]
        : typed.partition === 'continuous'
          ? plan.continuousPlan.slotShapes?.[slot]
          : undefined)
    : undefined;
  const shape = typed.shape ?? partitionShape
    ?? (slot !== undefined
      ? plan.continuousPlan.slotShapes?.[slot] ?? plan.discretePlan.slotShapes?.[slot]
      : undefined);
  const explicitSize = typeof typed.size === 'number' && Number.isInteger(typed.size) && typed.size >= 1
    ? typed.size
    : undefined;
  const entry = [p.signal, p.name, p.id]
    .filter((token): token is string => token !== undefined)
    .map((token) => layoutEntries.find((e) => e.id === token))
    .find((e) => e !== undefined);
  const layoutSpan = entry
    ? (typeof entry.size === 'number' && Number.isInteger(entry.size) && entry.size >= 1
        ? entry.size
        : probeShapeSpan(entry.shape))
    : 1;
  const span = explicitSize ?? (shape !== undefined ? probeShapeSpan(shape) : layoutSpan);
  return {
    id: p.id,
    name: p.name,
    ...(p.group !== undefined ? { group: p.group } : {}),
    ...(span > 1 ? { ...(shape !== undefined ? { shape } : {}), size: span } : {}),
  };
}

/** 向量探针以分量数组喂给 FrameBuffer；标量探针直接透传原 result.probes */
function frameProbeValues(result: StepResultLike): Readonly<Record<string, number | readonly number[]>> {
  return result.probeSpans !== undefined
    ? { ...result.probes, ...result.probeSpans }
    : result.probes;
}

function layoutSpanOf(entry: StateLayoutEntry): number {
  return typeof entry.size === 'number' && Number.isInteger(entry.size) && entry.size >= 1
    ? entry.size
    : probeShapeSpan(entry.shape);
}

/** 与 EulerSolver.candidateNames 的导数角色命名保持一致 */
function derivativeCandidateNames(entry: StateLayoutEntry): string[] {
  const names: string[] = [];
  for (const role of ['dx', 'deriv', 'derivative', 'dot']) {
    names.push(`${role}.${entry.id}`, `${entry.id}.${role}`, `${role}:${entry.id}`, `${role}_${entry.id}`);
    if (entry.blockId !== undefined) {
      names.push(`${role}.${entry.blockId}`, `${entry.blockId}.${role}`, `${role}:${entry.blockId}`);
    }
    names.push(`${role}[${entry.index}]`, `${role}${entry.index}`);
  }
  return names;
}

/**
 * 从连续分区源 / 输出推导 Integrator 的导数槽位：
 * 仅允许连续分区独占槽位（排除离散、ZOH 与连续状态自身），绝不串读离散分区。
 * 已有 dx.* 显式输出/源时与 EulerSolver 自身解析同口径；只有无显式导数绑定且
 * 连续侧存在唯一非状态驱动源时才补充绑定，从而不改变既有标量模型行为。
 */
function continuousDerivativeSlots(plan: ExecutablePlan): Record<string, number> | undefined {
  const cp = plan.continuousPlan;
  const dp = plan.discretePlan;
  const slotSpan = (slot: number, p: ComputePlan): number => probeShapeSpan(p.slotShapes?.[slot]);
  const addRange = (set: Set<number>, slot: number, span: number): void => {
    for (let k = 0; k < span; k += 1) set.add(slot + k);
  };
  const discrete = new Set<number>();
  for (const s of dp.sources) addRange(discrete, s.slot, slotSpan(s.slot, dp));
  for (const n of dp.nodes) if (typeof n.out === 'number') addRange(discrete, n.out, slotSpan(n.out, dp));
  for (const e of [...plan.stateLayout.discrete, ...plan.stateLayout.zoh]) {
    addRange(discrete, typeof e.slot === 'number' ? e.slot : e.index, layoutSpanOf(e));
  }
  for (const s of cp.sources) {
    if (s.period !== 'continuous') addRange(discrete, s.slot, slotSpan(s.slot, cp));
  }
  const continuous = new Set<number>();
  for (const s of cp.sources) {
    if (s.period === 'continuous') addRange(continuous, s.slot, slotSpan(s.slot, cp));
  }
  for (const n of cp.nodes) if (typeof n.out === 'number') addRange(continuous, n.out, slotSpan(n.out, cp));
  for (const slot of discrete) continuous.delete(slot);
  for (const e of plan.stateLayout.continuous) {
    const base = typeof e.slot === 'number' ? e.slot : e.index;
    for (let k = 0; k < layoutSpanOf(e); k += 1) continuous.delete(base + k);
  }

  const result: Record<string, number> = {};
  for (const entry of plan.stateLayout.continuous) {
    const names = derivativeCandidateNames(entry);
    let slot = cp.outputs.find((o) => names.includes(o.name) && continuous.has(o.slot))?.slot;
    if (slot === undefined) {
      slot = cp.sources.find((s) => s.period === 'continuous' &&
        (names.includes(s.id) || (s.name !== undefined && names.includes(s.name))) &&
        continuous.has(s.slot))?.slot;
    }
    if (slot === undefined && !cp.outputs.some((o) => names.includes(o.name))) {
      const candidates = cp.sources.filter((s) =>
        s.period === 'continuous' &&
        s.kind !== 'integrator-state' &&
        s.kind !== 'zoh-latch' &&
        continuous.has(s.slot));
      if (candidates.length === 1) slot = candidates[0].slot;
    }
    if (slot !== undefined) result[entry.id] = slot;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** RPC 层可辨识的失败：错误码 + 可选冻结 Diagnostic */
export class SolverFailure extends Error {
  readonly rpcCode: number;
  readonly diagnostic?: Diagnostic;
  constructor(rpcCode: number, message: string, diagnostic?: Diagnostic) {
    super(message);
    this.name = 'SolverFailure';
    this.rpcCode = rpcCode;
    if (diagnostic !== undefined) this.diagnostic = diagnostic;
  }
}

/* ------------------------- W2 实现的最小结构依赖 -------------------------- */

interface InterpreterLike {
  readonly eval: ComputePlanEval;
}
interface SolverStateLike {
  continuous: Float64Array;
  discrete: Float64Array;
  zoh: Float64Array;
  time: number;
  n: number;
}
interface StepResultLike {
  n: number;
  time: number;
  probes: Record<string, number>;
  /** 向量探针的完整分量值（键为探针 id），与 EulerSolver.StepResult.probeSpans 同口径 */
  probeSpans?: Record<string, number[]>;
}
interface SolverLike {
  readonly h: number;
  readonly rateGroups: readonly RateGroup[];
  readonly history: { clear(): void };
  readonly state: SolverStateLike;
  step(): StepResultLike;
  run(steps: number): StepResultLike[];
  reset(): void;
  setInput(name: string, value: number): void;
  readProbe(id: string): number[];
}
interface FrameBufferLike {
  push(
    t: number,
    values: readonly number[] | Float64Array | Readonly<Record<string, number | readonly number[]>>,
  ): void;
  emit(state: FrameState): Frame;
  reset(): void;
  clearHistory(): void;
  stats(): { seq: number; emitCount: number; samples: number };
}

/** 零点检测器的会话侧最小依赖（真实实现由 zeroCrossing.ts 动态装配） */
interface ZeroCrossingDetectorLike {
  push(t: number, y: number): unknown;
  readonly events: readonly ZeroCrossingEvent[];
  reset(): void;
}

export interface SolverRuntimeDeps {
  createInterpreter(plan: ComputePlan): InterpreterLike;
  createEulerSolver(plan: ExecutablePlan, options: Record<string, unknown>): SolverLike;
  createFrameBuffer(options: Record<string, unknown>): FrameBufferLike;
  /** 可选：注入零检测器工厂；缺省时动态加载 ./zeroCrossing.ts 的真实实现 */
  createZeroCrossingDetector?(options?: ZeroCrossingOptions): ZeroCrossingDetectorLike;
}

/** 跨平台解析 W2 源码；仅子进程（纯 Node）模式需要，Vitest/Vite 下别名已由配置提供 */
function workspaceRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * Node 22 同步模块钩子：让 `node runtime/solver/stdio.ts` 能直接加载
 * `@ode/contracts` 与无扩展名的相对 `.ts` 导入，并为 JSON 补 import attributes。
 * 不影响进程外任何代码；Vitest 环境不会调用它。
 */
export function registerTsResolutionHooks(root: string = workspaceRoot()): boolean {
  if (typeof registerHooks !== 'function') return false;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@ode/contracts') {
        return {
          url: pathToFileURL(path.join(root, 'packages', 'contracts', 'src', 'index.ts')).href,
          shortCircuit: true,
        };
      }
      if (specifier.startsWith('.') && context.parentURL !== undefined) {
        const parent = fileURLToPath(context.parentURL);
        let candidate = path.resolve(path.dirname(parent), specifier);
        if (path.extname(candidate) === '') {
          if (fs.existsSync(`${candidate}.ts`)) {
            candidate = `${candidate}.ts`;
          } else if (
            fs.existsSync(candidate) &&
            fs.statSync(candidate).isDirectory() &&
            fs.existsSync(path.join(candidate, 'index.ts'))
          ) {
            candidate = path.join(candidate, 'index.ts');
          }
        }
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith('.ts')) {
        const raw = fs.readFileSync(fileURLToPath(url), 'utf8');
        const source = raw.replace(
          /(from\s+['"][^'"]+\.json['"])(?!\s+with)/g,
          "$1 with { type: 'json' }",
        );
        return { format: 'module-typescript', source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  return true;
}

/**
 * 计算型说明符动态加载 W2 模块：既让纯 Node 子进程解析到源码，
 * 也让 Vite/Vitest 的动态导入变量插件可静态分析；无需改动冻结的根 tsconfig。
 */
function loadRuntimeModule(name: string): Promise<Record<string, unknown>> {
  return import(/* @vite-ignore */ `./${name}.ts`) as Promise<Record<string, unknown>>;
}

/** 动态装配真实 W2 实现；不做模型文档解析 */
export async function loadSolverRuntimeDeps(): Promise<SolverRuntimeDeps> {
  const [interp, euler, frame, zero] = await Promise.all([
    loadRuntimeModule('interp'),
    loadRuntimeModule('euler'),
    loadRuntimeModule('frame'),
    loadRuntimeModule('zeroCrossing'),
  ]);
  return {
    createInterpreter: interp.createInterpreter as unknown as (plan: ComputePlan) => InterpreterLike,
    createEulerSolver: euler.createEulerSolver as unknown as (
      plan: ExecutablePlan,
      options: Record<string, unknown>,
    ) => SolverLike,
    createFrameBuffer: frame.createFrameBuffer as unknown as (
      options: Record<string, unknown>,
    ) => FrameBufferLike,
    createZeroCrossingDetector: (options?: ZeroCrossingOptions): ZeroCrossingDetectorLike => {
      const Detector = zero.ZeroCrossingDetector as unknown as new (
        options?: ZeroCrossingOptions,
      ) => ZeroCrossingDetectorLike;
      return new Detector(options);
    },
  };
}

/* --------------------------------- 会话 ---------------------------------- */

export type RuntimeStatus = FrameState | 'closed';

export type CommandKind = 'pause' | 'resume' | 'stop' | 'set_param' | 'h';

export interface RuntimeCommand {
  seq: number;
  kind: CommandKind;
  name?: string;
  value?: number;
}
export interface AppliedCommand extends RuntimeCommand {
  /** 生效所在帧序号（帧边界） */
  atFrame: number;
  /** 生效时累计步数（帧边界步序号） */
  atStep: number;
}

export interface SessionInfo {
  handle: SolverHandle;
  status: RuntimeStatus;
  n: number;
  time: number;
  /** 离散步长；纯连续无离散系统时缺省 */
  h?: number;
  k_min: number;
  rateGroups: RateGroup[];
  inputs: Readonly<Record<string, number>>;
  /** RPC 调用次数（advance 一次即一帧，不是每步一次） */
  rpcCalls: number;
  /** 实际求解步数 */
  stepCalls: number;
  frameCount: number;
  pending: readonly RuntimeCommand[];
  applied: readonly AppliedCommand[];
  /** 私有历史缓冲中的探针样本数 */
  historySamples: number;
  /** 各探针已检测到的过零事件数（流式检测，不写入 Frame） */
  zeroCrossings: Readonly<Record<string, number>>;
}

interface Session {
  handle: SolverHandle;
  plan: ExecutablePlan;
  config: SolverConfig;
  solver: SolverLike;
  buffer: FrameBufferLike;
  status: RuntimeStatus;
  pending: RuntimeCommand[];
  applied: AppliedCommand[];
  commandSeq: number;
  frameCount: number;
  rpcCalls: number;
  stepCalls: number;
  /** 运行时私有历史缓冲：探针逐步历史，不写 ComputePlan */
  probeHistory: Map<string, number[]>;
  /** 运行时探针采样时间列（纯连续自适应步进时 t 非等间隔） */
  probeTimes: number[];
  /** 运行时私有零检测器：探针 id → 流式检测器（不写入 Frame / ComputePlan） */
  zeroCrossings: Map<string, ZeroCrossingDetectorLike>;
  /** 由 deps 注入或动态装配的零检测器工厂 */
  createZeroDetector?: (options?: ZeroCrossingOptions) => ZeroCrossingDetectorLike;
  /** 运行时私有历史缓冲：帧滚动窗口由 FrameBuffer 持有 */
  inputs: Record<string, number>;
  /** 离散步长；纯连续无离散系统时缺省 */
  h?: number;
  k_min: number;
  rateGroups: RateGroup[];
}

export interface SolverRuntimeOptions {
  /** 注入 W2 实现（自建 mock 用）；缺省时动态装配真实实现 */
  deps?: SolverRuntimeDeps;
  /** 帧缓冲配置 */
  pixelWidth?: number;
  maxPoints?: number;
  maxSignals?: number;
  mode?: 'minmax' | 'sample';
  /** 求解器私有历史缓冲容量 */
  historyCapacity?: number;
  /** 探针流式零检测选项（死区 / 回差 / 去抖）；缺省仅检测精确符号变化 */
  zeroCrossing?: ZeroCrossingOptions;
}

function cloneState(state: SolverStateLike): SolverStateLike {
  return {
    continuous: new Float64Array(state.continuous),
    discrete: new Float64Array(state.discrete),
    zoh: new Float64Array(state.zoh),
    time: state.time,
    n: state.n,
  };
}

/** 从 `m*T_min` / `T_min` / 纯数字周期解析倍率 m */
export function periodMultiplier(period: string | undefined, k: number, k_min: number): number {
  const text = (period ?? '').trim();
  const m = /^(\d+)\s*\*\s*T_min$/i.exec(text);
  if (m) return Number(m[1]);
  if (/^T_min$/i.test(text)) return 1;
  if (k_min > 0 && isIntegerLike(k / k_min)) return Math.max(1, Math.round(k / k_min));
  return 1;
}

/**
 * 节拍表重算：`k_min = T_min/h` 必须为正整数；每个速率组 `k_i = m_i*k_min`。
 * 失败返回 `E_RATE` 诊断，不改动任何状态。
 */
export function recomputeRates(
  h: number,
  tick: TickTable,
  groups: readonly RateGroup[],
  pointer = '/solverConfig/h',
): { h: number; k_min: number; rateGroups: RateGroup[] } | { diagnostic: Diagnostic } {
  if (!(Number.isFinite(h) && h > 0)) {
    return { diagnostic: diag(E_RATE, `h 必须为正有限数，收到 ${String(h)}`, pointer) };
  }
  const T_min = tick.T_min ?? h;
  const k_min = T_min / h;
  if (!isIntegerLike(k_min) || k_min < 1) {
    return {
      diagnostic: diag(E_RATE, `T_min=${T_min} 非 h=${h} 的整数倍（k_min=${k_min}）`, pointer),
    };
  }
  const base = groups.length > 0 ? groups : [{ period: 'T_min', k: Math.round(k_min), m: 1 }];
  const rateGroups: RateGroup[] = [];
  for (const group of base) {
    const m = group.m ?? periodMultiplier(group.period, group.k, k_min);
    if (!isIntegerLike(m) || m < 1) {
      return { diagnostic: diag(E_RATE, `速率组 ${group.period} 倍率非正整数`, pointer) };
    }
    const k = m * k_min;
    if (!isIntegerLike(k) || k < 1) {
      return { diagnostic: diag(E_RATE, `速率组 ${group.period} 的 k=${k} 非正整数`, pointer) };
    }
    rateGroups.push({ ...group, k: Math.round(k), m: Math.round(m) });
  }
  rateGroups.sort((a, b) => (a.k !== b.k ? a.k - b.k : a.period.localeCompare(b.period)));
  return { h, k_min: Math.round(k_min), rateGroups };
}

/** 把重算后的节拍表同步进计划（tick / tickTable / 两分区 rateGroups / solverConfig.h） */
function planWithRates(
  plan: ExecutablePlan,
  config: SolverConfig,
  h: number,
  k_min: number,
  rateGroups: RateGroup[],
  n?: number,
): ExecutablePlan {
  const tick: TickTable = {
    ...(plan.tick ?? plan.tickTable ?? { h, T_min: h, k_min, rateGroups }),
    h,
    T_min: (plan.tick ?? plan.tickTable)?.T_min ?? h,
    k_min,
    rateGroups,
  };
  if (n !== undefined) tick.n = n;
  return {
    ...plan,
    solverConfig: { ...config, h },
    tick,
    tickTable: tick,
    discretePlan: { ...plan.discretePlan, rateGroups },
    continuousPlan: { ...plan.continuousPlan, rateGroups },
  };
}

/* --------------------------- 九方法运行时实现 ----------------------------- */

export class SolverRuntimeCore implements SolverRuntime {
  private readonly sessions = new Map<SolverHandle, Session>();
  private readonly injected?: SolverRuntimeDeps;
  private readonly options: SolverRuntimeOptions;
  private deps?: SolverRuntimeDeps;
  private zeroCrossingFactory?: (options?: ZeroCrossingOptions) => ZeroCrossingDetectorLike;
  private nextHandle = 0;

  constructor(options: SolverRuntimeOptions = {}) {
    this.options = options;
    this.injected = options.deps;
  }

  private async runtimeDeps(): Promise<SolverRuntimeDeps> {
    if (this.injected) return this.injected;
    if (!this.deps) this.deps = await loadSolverRuntimeDeps();
    return this.deps;
  }

  /** 零检测器工厂：优先 deps 注入，否则动态加载 ./zeroCrossing.ts（与其它 W2 实现同口径） */
  private async zeroCrossingFactoryOf(): Promise<(options?: ZeroCrossingOptions) => ZeroCrossingDetectorLike> {
    if (this.zeroCrossingFactory) return this.zeroCrossingFactory;
    const mod = await loadRuntimeModule('zeroCrossing') as unknown as {
      ZeroCrossingDetector: new (options?: ZeroCrossingOptions) => ZeroCrossingDetectorLike;
    };
    this.zeroCrossingFactory = (options) => new mod.ZeroCrossingDetector(options);
    return this.zeroCrossingFactory;
  }

  /** h 变更后按新时间网格重建各探针的流式零检测状态（与 read_probe 的时间列一致） */
  private rebuildZeroCrossings(session: Session): void {
    session.zeroCrossings.clear();
    const h = session.h;
    if (h === undefined || !session.createZeroDetector) return;
    for (const [id, log] of session.probeHistory) {
      const detector = session.createZeroDetector(this.options.zeroCrossing);
      for (let i = 0; i < log.length; i += 1) {
        try {
          detector.push((i + 1) * h, log[i] as number);
        } catch {
          // 历史中已有非有限样本：重建时按忽略处理，不阻断 set_param 生效
        }
      }
      session.zeroCrossings.set(id, detector);
    }
  }

  /** 记录一条探针样本，并同步喂给该探针的流式零检测器 */
  private recordProbeSample(session: Session, id: string, value: number, t: number): void {
    const log = session.probeHistory.get(id) ?? [];
    log.push(value);
    session.probeHistory.set(id, log);
    let detector = session.zeroCrossings.get(id);
    if (!detector && session.createZeroDetector) {
      detector = session.createZeroDetector(this.options.zeroCrossing);
      session.zeroCrossings.set(id, detector);
    }
    if (detector) {
      try {
        detector.push(t, value);
      } catch (error) {
        throw new SolverFailure(
          RPC_SOLVER_ERROR,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private makeSolver(plan: ExecutablePlan, deps: SolverRuntimeDeps): SolverLike {
    const derivativeSlots = continuousDerivativeSlots(plan);
    return deps.createEulerSolver(plan, {
      continuousEval: deps.createInterpreter(plan.continuousPlan).eval,
      discreteEval: deps.createInterpreter(plan.discretePlan).eval,
      historyCapacity: this.options.historyCapacity ?? 8,
      ...(derivativeSlots !== undefined ? { derivativeSlots } : {}),
    });
  }

  /**
   * 合并帧窗口元数据：frame.window 描述本帧缓冲区实际容量，makeBuffer 已按
   * probe 展开后的 signalCount 抬高 maxSignals；advance 请求中的较小上限不得
   * 回写覆盖，否则前端按 window.maxSignals 截断已发出的尾部信号。
   */
  private mergeFrameWindow(frame: Frame, request?: FrameWindow): Frame {
    if (request === undefined) return frame;
    return {
      ...frame,
      window: {
        ...frame.window,
        ...request,
        maxSignals: Math.max(frame.window?.maxSignals ?? 0, request.maxSignals ?? 0),
      },
    };
  }

  private makeBuffer(plan: ExecutablePlan, deps: SolverRuntimeDeps, window?: FrameWindow): FrameBufferLike {
    const layoutEntries = [
      ...plan.stateLayout.continuous,
      ...plan.stateLayout.discrete,
      ...plan.stateLayout.zoh,
    ];
    const signals = plan.probes.map((p) => probeFrameSignal(p, plan, layoutEntries));
    const signalCount = signals.reduce((sum, s) => sum + (s.size ?? probeShapeSpan(s.shape)), 0);
    return deps.createFrameBuffer({
      signals,
      pixelWidth: this.options.pixelWidth ?? 4096,
      maxPoints: window?.maxPoints ?? this.options.maxPoints ?? 16384,
      maxSignals: Math.max(signalCount, window?.maxSignals ?? this.options.maxSignals ?? 64),
      mode: this.options.mode ?? 'minmax',
    });
  }

  private sessionOf(handle: SolverHandle): Session {
    const session = this.sessions.get(handle);
    if (!session) {
      throw new SolverFailure(RPC_INVALID_PARAMS, `未知或已关闭的 solver handle: ${String(handle)}`);
    }
    return session;
  }

  private queue(session: Session, kind: CommandKind, name?: string, value?: number): RuntimeCommand {
    const cmd: RuntimeCommand = { seq: ++session.commandSeq, kind };
    if (name !== undefined) cmd.name = name;
    if (value !== undefined) cmd.value = value;
    session.pending.push(cmd);
    return cmd;
  }

  /** 帧边界统一生效：FIFO、可复现，命令不会在步循环中间插入 */
  private applyFrameBoundary(session: Session): void {
    if (session.pending.length === 0) return;
    const atFrame = session.frameCount;
    const atStep = session.stepCalls;
    const queue = session.pending.slice();
    session.pending.length = 0;
    for (const cmd of queue) {
      switch (cmd.kind) {
        case 'pause':
          if (session.status !== 'stopped') session.status = 'paused';
          break;
        case 'resume':
          if (session.status !== 'stopped') session.status = 'running';
          break;
        case 'stop':
          session.status = 'stopped';
          break;
        case 'set_param':
          if (cmd.name !== undefined && cmd.value !== undefined) {
            session.solver.setInput(cmd.name, cmd.value);
            session.inputs[cmd.name] = cmd.value;
          }
          break;
        case 'h':
          if (cmd.value !== undefined) this.applyStepSize(session, cmd.value);
          break;
        default:
          break;
      }
      session.applied.push({ ...cmd, atFrame, atStep });
    }
  }

  /** h 变更：重建求解器但逐位保留状态、私有探针历史不受影响 */
  private applyStepSize(session: Session, h: number): void {
    const baseH = session.h ?? h;
    const rates = recomputeRates(h, session.plan.tick ?? session.plan.tickTable ?? {
      h: baseH,
      T_min: baseH * session.k_min,
      k_min: session.k_min,
      rateGroups: session.rateGroups,
    }, session.rateGroups);
    if ('diagnostic' in rates) {
      // set_param 时已前置校验；此处为防御性拒绝，绝不改动状态
      throw new SolverFailure(RPC_SOLVER_ERROR, rates.diagnostic.message, rates.diagnostic);
    }
    const saved = cloneState(session.solver.state);
    const plan = planWithRates(session.plan, { ...session.config, h }, rates.h, rates.k_min, rates.rateGroups, saved.n);
    const solver = this.makeSolver(plan, this.deps ?? this.injected as SolverRuntimeDeps);
    solver.state.continuous.set(saved.continuous);
    solver.state.discrete.set(saved.discrete);
    solver.state.zoh.set(saved.zoh);
    solver.state.n = saved.n;
    solver.state.time = saved.n * rates.h;
    session.solver = solver;
    session.plan = plan;
    session.config = { ...session.config, h: rates.h, step: rates.h };
    session.h = rates.h;
    session.k_min = rates.k_min;
    session.rateGroups = rates.rateGroups;
    // 时间网格随 h 重算：按新 h 重建流式零检测状态，与 read_probe 的时间列保持一致
    this.rebuildZeroCrossings(session);
  }

  async create(plan: ExecutablePlan, config: SolverConfig): Promise<SolverHandle> {
    if (!plan || typeof plan !== 'object' || !plan.stateLayout || !plan.discretePlan || !plan.continuousPlan) {
      throw new SolverFailure(RPC_INVALID_PARAMS, 'create 需要一个完整的 ExecutablePlan（不解析模型文档）');
    }
    const SUPPORTED = [
      'fixed-step-euler', 'odeN', 'ode45', 'ode23', 'ode113', 'ode15s', 'ode23s', 'ode23t', 'ode23tb',
    ];
    if (typeof config?.type !== 'string' || !SUPPORTED.includes(config.type)) {
      throw new SolverFailure(
        RPC_INVALID_PARAMS,
        `SolverConfig.type 不支持 ${String(config?.type)}；支持: ${SUPPORTED.join(', ')}`,
      );
    }
    const badParam = (message: string, pointer: string): never => {
      throw new SolverFailure(RPC_SOLVER_ERROR, message, diag('E_PARAM', message, pointer));
    };
    for (const key of ['absTol', 'relTol', 'minStep', 'maxStep', 'tolerance'] as const) {
      const value = config[key];
      if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
        badParam(`SolverConfig.${key} 必须为正有限数`, `/solverConfig/${key}`);
      }
    }
    if (config.minStep !== undefined && config.maxStep !== undefined && config.minStep > config.maxStep) {
      badParam('SolverConfig.minStep 不能大于 maxStep', '/solverConfig/minStep');
    }
    if (config.order !== undefined && (!Number.isInteger(config.order) || config.order < 1 || config.order > 4)) {
      badParam('SolverConfig.order 必须为 1..4 的整数', '/solverConfig/order');
    }
    if (config.adaptiveRollback !== undefined && typeof config.adaptiveRollback !== 'boolean') {
      badParam('SolverConfig.adaptiveRollback 必须为布尔值', '/solverConfig/adaptiveRollback');
    }
    const deps = await this.runtimeDeps();
    const requestedH = config.h ?? config.step ?? (plan.tick ?? plan.tickTable)?.h;
    let normalized: ExecutablePlan = plan;
    let h: number | undefined;
    let k_min = plan.tick?.k_min ?? 1;
    let rateGroups = plan.tick?.rateGroups ?? [];
    if (requestedH !== undefined) {
      const tick = plan.tick ?? plan.tickTable ?? { h: requestedH, T_min: requestedH, k_min: 1, rateGroups: [] };
      const rates = recomputeRates(requestedH, tick, tick.rateGroups ?? [], '/solverConfig/h');
      if ('diagnostic' in rates) {
        throw new SolverFailure(RPC_SOLVER_ERROR, rates.diagnostic.message, rates.diagnostic);
      }
      normalized = planWithRates(plan, config, rates.h, rates.k_min, rates.rateGroups);
      h = rates.h;
      k_min = rates.k_min;
      rateGroups = rates.rateGroups;
    } else {
      // 无离散节拍：不设 h，但运行时下发的求解器配置（stop / 容差等）必须覆盖编译期配置
      const merged: SolverConfig = { ...plan.solverConfig, ...config };
      delete merged.h;
      delete merged.step;
      normalized = { ...plan, solverConfig: merged };
    }
    const solver = this.makeSolver(normalized, deps);
    const buffer = this.makeBuffer(normalized, deps);
    const createZeroDetector = deps.createZeroCrossingDetector ?? await this.zeroCrossingFactoryOf();
    const handle = `solver-${++this.nextHandle}`;
    const inputs: Record<string, number> = {};
    for (const [name, def] of Object.entries(normalized.inputSources ?? {})) {
      if (def.defaultValue !== undefined) inputs[name] = def.defaultValue;
    }
    const session: Session = {
      handle,
      plan: normalized,
      config: h !== undefined ? { ...config, h, step: h } : { ...config },
      solver,
      buffer,
      status: 'idle',
      pending: [],
      applied: [],
      commandSeq: 0,
      frameCount: 0,
      rpcCalls: 0,
      stepCalls: 0,
      probeHistory: new Map<string, number[]>(),
      probeTimes: [],
      zeroCrossings: new Map<string, ZeroCrossingDetectorLike>(),
      createZeroDetector,
      inputs,
      ...(h !== undefined ? { h } : {}),
      k_min,
      rateGroups,
    };
    this.sessions.set(handle, session);
    return handle;
  }

  init(handle: SolverHandle): void {
    const session = this.sessionOf(handle);
    session.solver.reset();
    session.buffer.reset();
    session.probeHistory.clear();
    session.probeTimes = [];
    for (const detector of session.zeroCrossings.values()) detector.reset();
    session.pending.length = 0;
    session.status = 'idle';
    session.stepCalls = 0;
    session.frameCount = 0;
    session.inputs = {};
    for (const [name, def] of Object.entries(session.plan.inputSources ?? {})) {
      if (def.defaultValue !== undefined) session.inputs[name] = def.defaultValue;
    }
  }

  advance(handle: SolverHandle, request: AdvanceRequest): Frame {
    const session = this.sessionOf(handle);
    session.rpcCalls += 1;
    // 帧边界检查控制命令：所有排队的命令在步循环之前按 seq 生效
    this.applyFrameBoundary(session);
    const frameState: FrameState = frameStateOf(session.status);
    if (session.status === 'paused' || session.status === 'stopped' || session.status === 'finished') {
      session.frameCount += 1;
      return session.buffer.emit(frameState);
    }
    session.status = 'running';
    const h = session.h;
    if (h === undefined) return this.advanceContinuous(session, request);
    const n = session.solver.state.n;
    let steps = request?.n_steps ?? request?.steps ?? 1;
    if (request?.until_t !== undefined) {
      const target = Math.max(0, Math.floor((request.until_t - n * h) / h + 1e-9));
      steps = request.n_steps ?? request.steps ?? target;
    }
    if (!Number.isFinite(steps) || !Number.isInteger(steps) || steps < 0) {
      throw new SolverFailure(RPC_INVALID_PARAMS, 'advance.n_steps / steps 必须为非负整数');
    }
    const stop = session.config.stop;
    if (stop !== undefined) {
      const allowed = Math.max(0, Math.floor((stop - n * h) / h + 1e-9));
      steps = Math.min(steps, allowed);
    }
    // 一次 RPC 调用批量推进：步循环内无 RPC、无命令插入
    for (let i = 0; i < steps; i += 1) {
      const result = session.solver.step();
      session.stepCalls += 1;
      const t = (result.n + 1) * h;
      session.buffer.push(t, frameProbeValues(result));
      for (const [id, value] of Object.entries(result.probes)) {
        this.recordProbeSample(session, id, value, t);
      }
    }
    session.frameCount += 1;
    const frame = session.buffer.emit(
      stop !== undefined && n * h + steps * h >= stop - TOL ? 'finished' : 'running',
    );
    return this.mergeFrameWindow(frame, request?.frame);
  }

  /** 纯连续模型（无离散节拍 h）：按求解器自身自适应步推进，时间由 state.time 给出 */
  private advanceContinuous(session: Session, request: AdvanceRequest): Frame {
    const stop = session.config.stop;
    const untilT = request?.until_t;
    const hasExplicitSteps = request?.n_steps !== undefined || request?.steps !== undefined;
    let steps = request?.n_steps ?? request?.steps ?? (untilT !== undefined ? 1_000_000 : 1);
    if (!Number.isFinite(steps) || !Number.isInteger(steps) || steps < 0) {
      throw new SolverFailure(RPC_INVALID_PARAMS, 'advance.n_steps / steps 必须为非负整数');
    }
    let ran = 0;
    for (let i = 0; i < steps; i += 1) {
      const current = session.solver.state.time;
      if (stop !== undefined && current >= stop - TOL) break;
      if (untilT !== undefined && current >= untilT - TOL) break;
      const result = session.solver.step();
      session.stepCalls += 1;
      ran += 1;
      const endT = session.solver.state.time;
      session.buffer.push(endT, frameProbeValues(result));
      session.probeTimes.push(endT);
      for (const [id, value] of Object.entries(result.probes)) {
        this.recordProbeSample(session, id, value, endT);
      }
      if (!hasExplicitSteps && untilT !== undefined && endT >= untilT - TOL) break;
    }
    void ran;
    session.frameCount += 1;
    const ended = stop !== undefined && session.solver.state.time >= stop - TOL;
    const frame = session.buffer.emit(ended ? 'finished' : 'running');
    return this.mergeFrameWindow(frame, request?.frame);
  }

  set_param(handle: SolverHandle, name: string, value: number): SetParamResult {
    const session = this.sessionOf(handle);
    if (typeof name !== 'string' || !Number.isFinite(value)) {
      return {
        ok: false,
        diagnostic: diag('E_PARAM', 'set_param 需要字符串 name 与有限数值 value', '/cmd/set_param'),
      };
    }
    // 特殊参数 h：前置 E_RATE 校验，帧边界重算 k_min 与 rateGroups
    if (STEP_SIZE_NAMES.includes(name)) {
      if (session.h === undefined) {
        return {
          ok: false,
          diagnostic: diag('E_PARAM', '当前模型没有离散系统，不存在可设置的离散步长 h', '/solverConfig/h'),
        };
      }
      const tick = session.plan.tick ?? session.plan.tickTable ?? {
        h: session.h,
        T_min: session.h * session.k_min,
        k_min: session.k_min,
        rateGroups: session.rateGroups,
      };
      const rates = recomputeRates(value, tick, session.rateGroups, '/solverConfig/h');
      if ('diagnostic' in rates) return { ok: false, diagnostic: rates.diagnostic };
      this.queue(session, 'h', name, value);
      return { ok: true, effectiveAt: 'frame-boundary' };
    }
    const def = session.plan.inputSources?.[name];
    if (!def || def.tunable === false) {
      return {
        ok: false,
        diagnostic: diag(
          'E_PARAM',
          `set_param 只作用于可调输入源 inputSources，${name} 不是可调源`,
          '/inputSources',
        ),
      };
    }
    this.queue(session, 'set_param', name, value);
    return { ok: true, effectiveAt: 'frame-boundary' };
  }

  read_probe(handle: SolverHandle, id: string): ProbeValues {
    const session = this.sessionOf(handle);
    const values = [...(session.probeHistory.get(id) ?? [])];
    const t: number[] = new Array<number>(values.length);
    if (session.h !== undefined) {
      for (let i = 0; i < values.length; i += 1) t[i] = (i + 1) * session.h;
    } else {
      for (let i = 0; i < values.length; i += 1) t[i] = session.probeTimes[i] ?? 0;
    }
    return { id, values, t, min: [...values], max: [...values] };
  }

  /**
   * 会话侧零点事件查询：返回某探针在已推进步中检测到的全部过零事件。
   * 检测在探针采样入历史时流式完成，不修改 Frame / 探针值 / 求解状态。
   */
  readZeroCrossings(handle: SolverHandle, id: string): ZeroCrossingEvent[] {
    const session = this.sessionOf(handle);
    const detector = session.zeroCrossings.get(id);
    return detector ? [...detector.events] : [];
  }

  pause(handle: SolverHandle): void {
    this.queue(this.sessionOf(handle), 'pause');
  }
  resume(handle: SolverHandle): void {
    this.queue(this.sessionOf(handle), 'resume');
  }
  stop(handle: SolverHandle): void {
    this.queue(this.sessionOf(handle), 'stop');
  }
  close(handle: SolverHandle): void {
    const session = this.sessionOf(handle);
    session.solver.history.clear();
    session.buffer.clearHistory();
    session.probeHistory.clear();
    session.probeTimes = [];
    for (const detector of session.zeroCrossings.values()) detector.reset();
    session.zeroCrossings.clear();
    session.pending.length = 0;
    session.status = 'closed';
    this.sessions.delete(handle);
  }

  /** 自检/观测：会话状态、私有历史、命令生效点 */
  info(handle: SolverHandle): SessionInfo {
    const s = this.sessionOf(handle);
    let historySamples = 0;
    for (const log of s.probeHistory.values()) historySamples += log.length;
    const zeroCrossings: Record<string, number> = {};
    for (const [id, detector] of s.zeroCrossings) zeroCrossings[id] = detector.events.length;
    return {
      handle: s.handle,
      status: s.status,
      n: s.solver.state.n,
      time: s.solver.state.time,
      ...(s.h !== undefined ? { h: s.h } : {}),
      k_min: s.k_min,
      rateGroups: s.rateGroups.map((g) => ({ ...g })),
      inputs: { ...s.inputs },
      rpcCalls: s.rpcCalls,
      stepCalls: s.stepCalls,
      frameCount: s.frameCount,
      pending: s.pending.map((c) => ({ ...c })),
      applied: s.applied.map((c) => ({ ...c })),
      historySamples,
      zeroCrossings,
    };
  }

  get sessionCount(): number {
    return this.sessions.size;
  }
}

function frameStateOf(status: RuntimeStatus): FrameState {
  if (status === 'closed') return 'stopped';
  return status;
}

export function createSolverRuntimeCore(options: SolverRuntimeOptions = {}): SolverRuntimeCore {
  return new SolverRuntimeCore(options);
}

/* ----------------------------- JSON-RPC 分发 ------------------------------ */

export interface RpcDispatcher {
  dispatch(request: RpcRequest): Promise<RpcResponse> | RpcResponse;
  /** 单行文本 → 单行应答文本；空行返回 null */
  handleLine(line: string): Promise<string | null>;
  readonly requests: RpcRequest[];
}

export function createRpcDispatcher(runtime: SolverRuntimeCore = createSolverRuntimeCore()): RpcDispatcher {
  const requests: RpcRequest[] = [];
  const failure = (id: number | string, error: unknown): RpcResponse => {
    if (error instanceof SolverFailure) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: error.rpcCode,
          message: error.message,
          ...(error.diagnostic ? { data: error.diagnostic } : {}),
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: RPC_INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) },
    };
  };

  const dispatch = async (request: RpcRequest): Promise<RpcResponse> => {
    const id = request?.id ?? 0;
    if (request?.jsonrpc !== '2.0' || !Array.isArray(request?.params)) {
      return { jsonrpc: '2.0', id, error: { code: RPC_INVALID_REQUEST, message: 'invalid JSON-RPC 2.0 request' } };
    }
    const method = request.method;
    if (!(RPC_METHODS as readonly string[]).includes(method)) {
      return { jsonrpc: '2.0', id, error: { code: RPC_METHOD_NOT_FOUND, message: `unknown method: ${String(method)}` } };
    }
    const typedMethod = method as RpcMethod;
    if (request.params.length !== METHOD_PARAM_COUNT[typedMethod]) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: RPC_INVALID_PARAMS,
          message: `${typedMethod} 需要 ${METHOD_PARAM_COUNT[typedMethod]} 个参数，收到 ${request.params.length}`,
        },
      };
    }
    requests.push(request);
    const p = request.params;
    try {
      let result: unknown;
      switch (typedMethod) {
        case 'create':
          result = await runtime.create(p[0] as ExecutablePlan, p[1] as SolverConfig);
          break;
        case 'init':
          runtime.init(p[0] as SolverHandle);
          result = null;
          break;
        case 'advance':
          result = runtime.advance(p[0] as SolverHandle, (p[1] ?? {}) as AdvanceRequest);
          break;
        case 'set_param':
          result = runtime.set_param(p[0] as SolverHandle, p[1] as string, p[2] as number);
          break;
        case 'read_probe':
          result = runtime.read_probe(p[0] as SolverHandle, p[1] as string);
          break;
        case 'pause':
          runtime.pause(p[0] as SolverHandle);
          result = null;
          break;
        case 'resume':
          runtime.resume(p[0] as SolverHandle);
          result = null;
          break;
        case 'stop':
          runtime.stop(p[0] as SolverHandle);
          result = null;
          break;
        case 'close':
          runtime.close(p[0] as SolverHandle);
          result = null;
          break;
        default:
          break;
      }
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return failure(id, error);
    }
  };

  const handleLine = async (line: string): Promise<string | null> => {
    const text = line.trim();
    if (text === '') return null;
    let request: RpcRequest;
    try {
      request = JSON.parse(text) as RpcRequest;
    } catch {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        error: { code: RPC_PARSE_ERROR, message: 'parse error' },
      } satisfies RpcResponse);
    }
    return JSON.stringify(await dispatch(request));
  };

  return { dispatch, handleLine, requests };
}

/* --------------------------- stdio 服务端循环 ----------------------------- */

export interface StdioServerOptions {
  input?: NodeJS.ReadableStream;
  output?: { write(chunk: string): unknown };
  dispatcher?: RpcDispatcher;
  onClose?: () => void;
}
export interface StdioServer {
  close(): void;
  readonly lines: number;
  waitIdle(): Promise<void>;
}

export function runStdioServer(options: StdioServerOptions = {}): StdioServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const dispatcher = options.dispatcher ?? createRpcDispatcher();
  let buffer = '';
  let lines = 0;
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  const onData = (chunk: unknown): void => {
    buffer += typeof chunk === 'string' ? chunk : String(chunk);
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      lines += 1;
      const text = line;
      tail = tail.then(async () => {
        const response = await dispatcher.handleLine(text);
        if (response !== null && !closed) output.write(`${response}\n`);
      });
      index = buffer.indexOf('\n');
    }
  };
  const onEnd = (): void => {
    if (buffer.trim() !== '') {
      const rest = buffer;
      buffer = '';
      lines += 1;
      tail = tail.then(async () => {
        const response = await dispatcher.handleLine(rest);
        if (response !== null && !closed) output.write(`${response}\n`);
      });
    }
    // 不主动 exit：由父进程 kill，避免残留；流结束自然退出
  };
  input.on('data', onData);
  input.on('end', onEnd);
  return {
    get lines(): number { return lines; },
    waitIdle(): Promise<void> { return tail; },
    close(): void {
      if (closed) return;
      closed = true;
      if ('off' in input && typeof input.off === 'function') input.off('data', onData);
      if ('off' in input && typeof input.off === 'function') input.off('end', onEnd);
      options.onClose?.();
    },
  };
}

/* ----------------------- 父进程侧：进程与客户端 ---------------------------- */

export interface SolverChildLike {
  stdin: { write(chunk: string): unknown };
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string): boolean | void;
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { cwd?: string; stdio: ['pipe', 'pipe', 'pipe'] },
) => SolverChildLike;

const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, { cwd: options.cwd, stdio: options.stdio }) as unknown as SolverChildLike;

/** 冻结 SolverProcessSpec 的默认实现；路径全部 path.join，不硬编码分隔符 */
export function stdioProcessSpec(root: string = workspaceRoot()): SolverProcessSpec {
  return {
    command: process.execPath,
    args: [path.join(root, 'runtime', 'solver', 'stdio.ts')],
    cwd: path.join(root),
    transport: 'jsonrpc-stdio',
  };
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export interface StdioClientOptions {
  timeoutMs?: number;
  exitTimeoutMs?: number;
}

/** JSON-RPC over stdio 客户端（AsyncSolverRuntime），close 后 kill 并等待退出 */
export class StdioSolverClient implements AsyncSolverRuntime {
  readonly requests: RpcRequest[] = [];
  private readonly child: SolverChildLike;
  private readonly pending = new Map<number | string, Pending>();
  private readonly timeoutMs: number;
  private readonly exitTimeoutMs: number;
  private buffer = '';
  private nextId = 0;
  private disposedFlag = false;
  private exitPromise: Promise<void>;

  constructor(child: SolverChildLike, options: StdioClientOptions = {}) {
    this.child = child;
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.exitTimeoutMs = options.exitTimeoutMs ?? 1000;
    this.child.stdout.on('data', (chunk: unknown) => this.onData(chunk));
    this.child.stderr?.on('data', () => { /* 日志不参与 RPC 协议 */ });
    this.exitPromise = new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      this.child.on('exit', finish);
      this.child.on('close', finish);
    });
  }

  get alive(): boolean { return !this.disposedFlag; }
  get pid(): number | undefined { return this.child.pid; }
  get exited(): Promise<void> { return this.exitPromise; }
  get exitCode(): number | null | undefined { return this.child.exitCode; }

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
      const error = new SolverFailure(response.error.code, response.error.message, response.error.data);
      entry.reject(error);
    } else {
      entry.resolve(response.result);
    }
  }

  request<R>(method: RpcMethod, params: unknown[]): Promise<R> {
    if (this.disposedFlag) return Promise.reject(new Error(`solver client closed before ${method}`));
    const id = ++this.nextId;
    const message: RpcRequest = { jsonrpc: '2.0', id, method, params };
    this.requests.push(message);
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`solver rpc timeout: ${method}`));
      }, this.timeoutMs);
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
  init(handle: SolverHandle): Promise<void> { return this.request<void>('init', [handle]); }
  advance(handle: SolverHandle, request: AdvanceRequest): Promise<Frame> {
    return this.request<Frame>('advance', [handle, request]);
  }
  set_param(handle: SolverHandle, name: string, value: number): Promise<SetParamResult> {
    return this.request<SetParamResult>('set_param', [handle, name, value]);
  }
  read_probe(handle: SolverHandle, id: string): Promise<ProbeValues> {
    return this.request<ProbeValues>('read_probe', [handle, id]);
  }
  pause(handle: SolverHandle): Promise<void> { return this.request<void>('pause', [handle]); }
  resume(handle: SolverHandle): Promise<void> { return this.request<void>('resume', [handle]); }
  stop(handle: SolverHandle): Promise<void> { return this.request<void>('stop', [handle]); }
  async close(handle: SolverHandle): Promise<void> {
    if (!this.disposedFlag) await this.request<void>('close', [handle]);
    await this.dispose();
  }

  /** kill 子进程并等待退出；幂等，不留残留 */
  async dispose(): Promise<void> {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('solver process disposed'));
    }
    this.pending.clear();
    this.child.kill();
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.exitTimeoutMs);
        timer.unref?.();
      }),
    ]);
  }
}

export interface SpawnSolverOptions extends StdioClientOptions {
  spec?: SolverProcessSpec;
  spawnFn?: SpawnFn;
}

export function spawnStdioSolver(options: SpawnSolverOptions = {}): StdioSolverClient {
  const spec = options.spec ?? stdioProcessSpec();
  if (spec.transport !== 'jsonrpc-stdio') {
    throw new Error(`unsupported solver transport: ${String(spec.transport)}`);
  }
  const child = (options.spawnFn ?? defaultSpawn)(spec.command, spec.args, {
    cwd: spec.cwd ? path.join(spec.cwd) : path.join(workspaceRoot()),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new StdioSolverClient(child, options);
}

/* --------------------------------- 入口 ---------------------------------- */

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

/** 子进程入口：注册解析钩子后启动 stdio 服务循环 */
export async function main(): Promise<StdioServer> {
  registerTsResolutionHooks();
  const server = runStdioServer();
  process.stdin.on('end', () => server.close());
  return server;
}

if (isMain()) void main();

export default createSolverRuntimeCore;

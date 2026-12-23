/**
 * 运行时 / 前端接口冻结（T00）。以 02 号文档 1.2.5 与 03 号文档 3 节为准。
 * SolverRuntime 恰好九方法：create / init / advance / set_param / read_probe /
 * pause / resume / stop / close。advance 即批量步进（step/run 语义），
 * read_probe 即状态/探针读取（get_state 语义）。
 */
import type { BlockRegistry } from './registry';
import type { Diagnostic, DiagnosticOrigin } from './diagnostics';
import type { ModelDocument, Semantic, SolverConfig, View } from './model';
import type { ExecutablePlan, Frame, FrameWindow, StateSnapshot } from './plans';
import type { PortSpec } from './registry';

export type { SolverConfig } from './model';

export type MaybePromise<T> = T | Promise<T>;
export type SolverHandle = string;

/** advance 批量推进：不每步一次调用 */
export interface AdvanceRequest {
  n_steps?: number;
  until_t?: number;
  /** n_steps 的兼容别名 */
  steps?: number;
  /** 帧内降采样窗口参数 */
  frame?: FrameWindow;
}

export interface SetParamResult {
  ok: boolean;
  /** 参数只在帧边界生效 */
  effectiveAt?: 'frame-boundary';
  /** 非可调源或改 h 导致 E_RATE 时返回诊断 */
  diagnostic?: Diagnostic;
}

export interface ProbeValues {
  id: string;
  values: number[];
  t?: number[];
  min?: number[];
  max?: number[];
}

/** I6：接口语言无关，Stage 2 换内核/求解器不改此接口 */
export interface SolverRuntime {
  create(plan: ExecutablePlan, config: SolverConfig): MaybePromise<SolverHandle>;
  init(handle: SolverHandle): MaybePromise<void>;
  advance(handle: SolverHandle, request: AdvanceRequest): MaybePromise<Frame>;
  set_param(handle: SolverHandle, name: string, value: number): MaybePromise<SetParamResult>;
  read_probe(handle: SolverHandle, id: string): MaybePromise<ProbeValues>;
  pause(handle: SolverHandle): MaybePromise<void>;
  resume(handle: SolverHandle): MaybePromise<void>;
  stop(handle: SolverHandle): MaybePromise<void>;
  close(handle: SolverHandle): MaybePromise<void>;
}

export type AsyncSolverRuntime = {
  [M in keyof SolverRuntime]: (
    ...args: Parameters<SolverRuntime[M]>
  ) => Promise<Awaited<ReturnType<SolverRuntime[M]>>>;
};

export type RpcMethod = keyof SolverRuntime;
export const SOLVER_RPC_METHODS: readonly RpcMethod[] = [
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

export interface RpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: RpcMethod;
  params: unknown[];
}
export interface RpcError {
  code: number;
  message: string;
  data?: Diagnostic;
}
export interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: RpcError;
}

/** T16 启动 SolverRuntime 子进程；跨平台路径用 path.join，不硬编码分隔符 */
export interface SolverProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  transport: 'jsonrpc-stdio';
}

/* ------------------------- WebSocket 控制/帧消息 ------------------------- */

export type RuntimeCommandType =
  | 'compile'
  | 'run'
  | 'pause'
  | 'resume'
  | 'single-frame'
  | 'stop'
  | 'set_param'
  | (string & {});

/** 同一 WebSocket 以 kind 区分帧与命令 */
export interface ControlMessage {
  kind: 'cmd';
  seq: number;
  cmd: RuntimeCommandType;
  name?: string;
  value?: number;
  /** 运行到该仿真时刻停止；缺省表示清除既有停止时间，即不限 */
  stop?: number;
}
export interface AckMessage {
  kind: 'ack';
  seq: number;
  ok?: boolean;
  diagnostic?: Diagnostic;
}
/** kind:"frame" 即 Frame；命令在帧边界生效并回 ack */
export type WireMessage = ControlMessage | AckMessage | Frame;

/* ---------------------------- Command / AppStore -------------------------- */

/** Command.target 决定写 semantic / view / 两段（T18） */
export type CommandTarget = 'semantic' | 'view' | 'both';
export type CommandKind =
  | 'add-block'
  | 'remove-block'
  | 'move-node'
  | 'connect'
  | 'disconnect'
  | 'set-param'
  | 'set-function-body'
  | 'set-probe'
  | 'select'
  | (string & {});

export interface Command<TPayload = Record<string, unknown>> {
  id?: string;
  kind: CommandKind;
  target: CommandTarget;
  payload: TPayload;
  /** 与 ControlMessage.seq 对齐的因果序号 */
  seq?: number;
  /**
   * 写入作用域：缺省/空串为根作用域，否则为 semantic.subsystems / view.subsystems 的定义 ID。
   * Immer patch 根仍为 semantic/view，撤销重做与旧命令完全兼容。
   */
  scope?: string;
}

export type StoreListener = (document: ModelDocument, cmd?: Command) => void;

/** Zustand 单一真相；选中态/运行态/波形数据置于独立 store，不写 ModelDocument.view */
export interface AppStore {
  getDocument(): ModelDocument;
  getSemantic(): Semantic;
  getView(): View | undefined;
  dispatch(cmd: Command): void;
  undo(): void;
  redo(): void;
  subscribe(listener: StoreListener): () => void;
  /** 语义变更重算；纯视图变更不触发编译 */
  getSemanticHash(): string;
  needsCompile(): boolean;
}

/* ------------------------------ EditorAdapter ----------------------------- */

export interface CanvasNode {
  id: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  ports: PortSpec[];
  data?: Record<string, unknown>;
}
export interface CanvasEdge {
  id: string;
  source: string;
  sourceHandle?: string;
  target: string;
  targetHandle?: string;
  points?: Array<[number, number]>;
  /** 可选信号名（来自语义连线）；同源端口或同名信号在路由中允许共线重叠 */
  signal?: string;
}
export interface CanvasModel {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

/** 受控画布：nodes/edges 由 selector 从 semantic + view 派生 */
export type ViewSelector = (
  semantic: Semantic,
  view: View | undefined,
  registry: BlockRegistry,
) => CanvasModel;

/** 唯一允许 import '@xyflow/react' 的包；所有交互事件折成 Command */
export interface EditorAdapter {
  mount(container: unknown, store: AppStore, registry: BlockRegistry): void;
  render(document: ModelDocument): void;
  destroy(): void;
  subscribe(handler: (cmd: Command) => void): () => void;
  /** 诊断列表点击聚焦（含 offset 字符区间） */
  focus(origin: DiagnosticOrigin): void;
  /** ID → 视图节点定位 */
  locate(id: string): CanvasNode | undefined;
}

/** 求解器私有历史缓冲（多步/隐式用），不写入 ComputePlan */
export interface SolverHistoryBuffer {
  readonly capacity: number;
  snapshot(): StateSnapshot;
  push(state: StateSnapshot): void;
  clear(): void;
}

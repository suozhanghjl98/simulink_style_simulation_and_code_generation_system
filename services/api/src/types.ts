/**
 * T16 API/作业层内部类型。
 *
 * 分层约束（03 号 3 节 / 编排层裁决）：
 *  - API 层不做数值积分、不做语义计算：编译器与求解器全部由注入的
 *    CompileExecutor / AsyncSolverRuntime 承担；
 *  - 编译作业请求只提交 semanticHash（可用 semanticCacheKey/compilerCacheKey），
 *    绝不携带 semantic 或 view；
 *  - semantic 与 view 分别持久化、分别 diff。
 */
import type {
  AsyncSolverRuntime,
  CompilationResult,
  ControlMessage,
  Diagnostic,
  ExecutablePlan,
  Frame,
  AckMessage,
  ModelDocument,
  Semantic,
  SolverConfig,
  SolverProcessSpec,
  View,
} from '@ode/contracts';

/** 编译作业的唯一入参：语义哈希，不含模型内容 */
export interface CompileJobRequest {
  modelId: string;
  version: number;
  semanticHash: string;
  /** semanticCacheKey / compilerCacheKey 语义：hash + COMPILER_VERSION */
  cacheKey: string;
}

/** 编译器总装（T09）的注入口；本卡不 import W2 实现 */
export interface CompileExecutor {
  submit(request: CompileJobRequest): CompilationResult | Promise<CompilationResult>;
}

/** 按 T00 冻结的 SolverProcessSpec 启动进程；单测注入 mock 子进程/运行时 */
export type SolverRuntimeFactory = (
  spec: SolverProcessSpec,
  config: SolverConfig,
) => AsyncSolverRuntime | Promise<AsyncSolverRuntime>;

export interface CommandEffect {
  ok: boolean;
  diagnostic?: Diagnostic;
}
export type CommandApplier = (cmd: ControlMessage) => CommandEffect | Promise<CommandEffect>;
export type WireSender = (message: AckMessage | Frame) => void;

/** 稳定 JSON 的字段级差异（分别用于 semantic / view 两段） */
export interface DiffEntry {
  op: 'add' | 'remove' | 'replace';
  /** JSON Pointer */
  path: string;
  before?: unknown;
  after?: unknown;
}
export interface SegmentedDiff {
  semantic: DiffEntry[];
  view: DiffEntry[];
}

export interface VersionMeta {
  version: number;
  semanticHash: string;
  semanticChanged: boolean;
  viewChanged: boolean;
}

export interface SaveResult extends VersionMeta {
  modelId: string;
  needsCompile: boolean;
  /** 分别 diff 的结果 */
  diff: SegmentedDiff;
  /** 仅语义变更时才创建编译作业 */
  compileJobId?: string;
}

/** 代码生成作业请求与编译作业同构：只提交语义哈希，绝不携带语义内容 */
export type CodegenJobRequest = CompileJobRequest;

/** 注入执行器的返回契约：API 层只透传，不推导语义、不生成代码 */
export interface CodegenJobOutput {
  ok: boolean;
  skipped?: boolean;
  files?: { name: string; content: string }[];
  diagnostics?: Diagnostic[];
  report?: unknown;
  invariantIssues?: string[];
}

export type CodegenStage = (semantic: Semantic) => CodegenJobOutput | Promise<CodegenJobOutput>;

export interface CodegenExecutor {
  submit(request: CodegenJobRequest): CodegenJobOutput | Promise<CodegenJobOutput>;
}

export type CodegenJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export interface CodegenJobRecord {
  id: string;
  request: CodegenJobRequest;
  status: CodegenJobStatus;
  ok?: boolean;
  skipped?: boolean;
  files?: { name: string; content: string }[];
  diagnostics: Diagnostic[];
  report?: unknown;
  invariantIssues?: string[];
  fromCache?: boolean;
  error?: string;
}

export type CompileJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export interface CompileJobRecord {
  id: string;
  request: CompileJobRequest;
  status: CompileJobStatus;
  diagnostics: Diagnostic[];
  result?: CompilationResult;
  fromCache?: boolean;
  error?: string;
}

export type RunJobStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'finished';
export interface RunJobRecord {
  id: string;
  modelId: string;
  compileJobId: string;
  status: RunJobStatus;
  /** 下发给 SolverRuntime.create 的求解器配置（type / h / 容差） */
  solverConfig: SolverConfig;
  solverHandle?: string;
  frameSeq: number;
}

/** 运行作业的可观测事件，供帧转发与帧边界控制消费 */
export type RunJobFrameListener = (jobId: string, frame: Frame) => void | Promise<void>;

export interface ModelVersionSnapshot {
  modelId: string;
  version: number;
  semantic: Semantic;
  view?: View;
  semanticHash: string;
}

export interface ApiDocumentPayload {
  document: ModelDocument;
}

/** Websocket 上允许的编译提交体：只有语义哈希 */
export interface CompileSubmitBody {
  semanticHash?: string;
  cacheKey?: string;
  version?: number;
}

/** 代码生成提交体与编译提交体同构：仅语义哈希 */
export type CodegenSubmitBody = CompileSubmitBody;

/** 单块函数体语法检查（检查器按钮）：API 层仅校验入参并转发注入的权威解析器 */
export interface SyntaxCheckRequest {
  body: string;
  language?: string;
  /** 当前模型的全局/子模块局部参数名，供单块检查解析裸名与 const.<name> */
  parameterNames?: string[];
}
export interface SyntaxCheckResult {
  ok: boolean;
  diagnostics: Diagnostic[];
}
export type SyntaxChecker = (
  request: SyntaxCheckRequest,
) => SyntaxCheckResult | Promise<SyntaxCheckResult>;

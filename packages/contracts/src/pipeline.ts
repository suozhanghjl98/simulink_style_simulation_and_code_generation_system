/**
 * 编译阶段签名冻结（T00）。只冻结类型与函数签名，实现由 T02–T09 各自独占写入。
 * 所有阶段为无副作用纯函数：不得引入全局状态、隐式时间访问、跨步记忆。
 */
import type { BlockRegistry, CompilerRegistry, FunctionRegistry } from './registry';
import type { Diagnostic } from './diagnostics';
import type {
  Elaborated,
  FlattenedModel,
  FunctionBodyIR,
  IRStatement,
  NormalizedSemantic,
  OpNode,
  Partition,
  RateInfo,
} from './ir';
import type { Semantic } from './model';
import type { ComputePlan, ExecutablePlan } from './plans';

export const PIPELINE_STAGES = [
  'validate',
  'flatten',
  'elaborateBody',
  'inferRates',
  'buildGraph',
  'optimize',
  'makePlan',
  'compile',
] as const;
export type PipelineStageName = (typeof PIPELINE_STAGES)[number];

export interface StageResultBase {
  ok: boolean;
  diagnostics: Diagnostic[];
}

/* ------------------------------ T02 validate ------------------------------ */
export interface ValidateResult extends StageResultBase {
  /** 规范化结果：按 块 ID → 端口名 排序，去掉 view 与无关字段 */
  normalized?: NormalizedSemantic;
}
export type ValidateStage = (semantic: Semantic, registry: BlockRegistry) => ValidateResult;

/* --------------------------- T02b expandSubsystems ------------------------- */
export interface ExpandSubsystemsResult extends StageResultBase {
  /** 展开子模块后的规范化语义（不再含 Subsystem / Inport / Outport 块） */
  expanded?: NormalizedSemantic;
}
export type ExpandSubsystemsStage = (normalized: NormalizedSemantic) => ExpandSubsystemsResult;

/* ------------------------------ T03 flatten ------------------------------- */
export interface FlattenResult extends StageResultBase {
  /** Goto/From 展平后的直接边模型（等价输入逐字段相同） */
  flattened?: FlattenedModel;
}
export type FlattenStage = (normalized: NormalizedSemantic) => FlattenResult;

/* --------------------------- T04 elaborateBody ---------------------------- */
export type BodyIRMap = Readonly<Record<string, FunctionBodyIR>>;
export interface ElaborateBodyResult extends StageResultBase {
  bodies: BodyIRMap;
  /** 展开后的算子节点与语句序列，供 T07/T08 消费 */
  opNodes: OpNode[];
  statements: IRStatement[];
  warnings: Diagnostic[];
}
export type ElaborateBodyStage = (
  flattened: FlattenedModel,
  registry: FunctionRegistry,
) => ElaborateBodyResult;

/* ---------------------------- T05 inferRates ------------------------------ */
export interface InferRatesResult extends StageResultBase {
  rateInfo?: RateInfo;
}
export type InferRatesStage = (flattened: FlattenedModel) => InferRatesResult;

/* ---------------------------- T06 buildGraph ------------------------------ */
export interface BuildGraphResult extends StageResultBase {
  /** (S, F, E) 与 C1/C2/C3 检查结果 */
  graph?: Elaborated;
  partitions?: Partition[];
}
export type BuildGraphStage = (
  flattened: FlattenedModel,
  bodyIR: BodyIRMap,
  rateInfo: RateInfo,
) => BuildGraphResult;

/* ----------------------------- T07 optimize ------------------------------- */
export interface OptimizeResult {
  /** 常量折叠 / CSE / 死节点消除后的图；不得改变 warnings 与诊断 */
  graph: Elaborated;
  diagnostics: Diagnostic[];
  removedNodeIds: string[];
}
export type OptimizeStage = (graph: Elaborated) => OptimizeResult;

/* ------------------------------ T08 makePlan ------------------------------ */
export interface PartitionedPlans {
  continuous: ComputePlan;
  discrete: ComputePlan;
}
export interface MakePlanResult {
  plans: PartitionedPlans;
  executable: ExecutablePlan;
  diagnostics: Diagnostic[];
}
export type MakePlanStage = (graph: Elaborated, rateInfo?: RateInfo) => MakePlanResult;

/* ------------------------------- T09 compile ------------------------------ */
export interface CompileOptions {
  registry?: CompilerRegistry;
  /** 缓存键 = semanticHash + COMPILER_VERSION */
  cacheKey?: string;
  compilerVersion?: string;
}
export interface CompilationResult extends StageResultBase {
  plans?: PartitionedPlans;
  /** 离散分区 ComputePlan 快捷引用（代码生成唯一输入） */
  computePlan?: ComputePlan;
  executable?: ExecutablePlan;
  semanticHash?: string;
  cacheKey?: string;
  fromCache?: boolean;
}
export type CompileStage = (semantic: Semantic, options?: CompileOptions) => CompilationResult;

/** 阶段签名总表；T09 按 02 号 1.4.2 的 10 步顺序串联 */
export interface CompilerPipeline {
  validate: ValidateStage;
  /** 可选阶段：validate 之后、flatten 之前展开子模块 */
  expandSubsystems?: ExpandSubsystemsStage;
  flatten: FlattenStage;
  elaborateBody: ElaborateBodyStage;
  inferRates: InferRatesStage;
  buildGraph: BuildGraphStage;
  optimize: OptimizeStage;
  makePlan: MakePlanStage;
  compile: CompileStage;
}

/** 编译期缓存接口（T09 实现）：不引入全局可变状态，缓存由调用方持有 */
export interface CompilationCache {
  get(key: string): CompilationResult | undefined;
  set(key: string, result: CompilationResult): void;
  has(key: string): boolean;
}

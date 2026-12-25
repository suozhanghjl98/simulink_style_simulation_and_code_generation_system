/**
 * 编译器中间 IR（T00 冻结）。所有结构可逐字段比较，供 Goto/From 等价、
 * CSE 规范化顺序、golden ComputePlan 等回归断言使用。
 */
import type { BlockType, PartitionKind, ValueType } from './constants';
import type { Diagnostic } from './diagnostics';
import type {
  Boundaries,
  GuardDecl,
  GuardKey,
  Line,
  OutputDecl,
  ParameterDecl,
  ResolvedParameter,
  SemanticBlock,
  SemanticConfig,
  SignalStoreMeta,
  SubsystemDef,
} from './model';
import type { ComputePlan, Operand, Period, RateGroup } from './plans';

/** 规范化语义：按 块 ID → 端口名 排序重建边表与节点顺序，去掉无关字段；绝不读取 view */
export interface NormalizedSemantic {
  blocks: SemanticBlock[];
  lines: Line[];
  boundaries: Boundaries;
  config: SemanticConfig;
  constants: Record<string, number>;
  outputs: OutputDecl[];
  /** 全局参数表（仅当存在非空时出现；按名称排序，参与语义哈希） */
  parameters?: Record<string, ParameterDecl>;
  /** 规范化节点生成顺序（CSE 依赖） */
  blockOrder: string[];
  lineOrder: string[];
  /** 规范化后的子模块定义（仅当存在时出现，不改变无子模块文档的规范化结果） */
  subsystems?: Record<string, SubsystemDef>;
  /** 编译器内部：已解析默认类型后的全局参数表（不参与语义哈希） */
  resolvedParameters?: Record<string, ResolvedParameter>;
  /** 守卫声明表（仅存在使能子系统时出现；缺省即无条件） */
  guards?: GuardDecl[];
}

export interface GraphEndpoint {
  id: string;
  port?: string;
}

/** 有向信号边；每条信号带 period（或 continuous） */
export interface Edge {
  id: string;
  from: GraphEndpoint;
  to: GraphEndpoint;
  period: Period;
  signal?: string;
  kind?: 'signal' | 'state' | 'alias';
  /** ShapeSpec 字符串；缺省 = scalar（历史 dimension/type 语义不变） */
  shape?: string;
  /** 历史向量维度；与 shape 等价 */
  dimension?: number;
  /** 历史信号类型；'vector' 表示向量 */
  type?: ValueType;
}

export interface FlattenedNode {
  id: string;
  type: BlockType;
  params: Record<string, unknown>;
  inputs: string[];
  outputs: string[];
  period?: Period;
  /** 守卫键；缺省即无条件 */
  guard?: GuardKey;
}

/** 观测器块（Observer）：仅采样连到输入端的信号，不进入执行计划 */
export interface FlattenedObserver {
  blockId: string;
  /** 连到 Observer.u 的原始连线 ID */
  lineId: string;
  /** 连线信号名（若声明） */
  signal?: string;
  /** 观测名称（缺省取 blockId） */
  name: string;
  /** 结果展示分组（缺省 '默认'） */
  group: string;
  /** 该连线源端点 */
  from?: { block: string; port?: string };
}

/** Goto/From 展平后的直接边模型；等价的两种输入逐字段相同 */
export interface FlattenedModel {
  nodes: FlattenedNode[];
  edges: Edge[];
  boundaries: Boundaries;
  config: SemanticConfig;
  constants: Record<string, number>;
  /** 已解析的全局参数表（仅当存在非空时出现；值已并入 constants） */
  parameters?: Record<string, ResolvedParameter>;
  /** 信号变量存储元数据（仅当存在 Signal Write 时出现） */
  signalStores?: SignalStoreMeta[];
  outputs: OutputDecl[];
  /** tag → Goto 输入源端点 ID（编译期消除，不进入执行计划） */
  gotoTags: Record<string, string>;
  /** 观测器块声明（不进入执行计划；连线保留在 edges 以便解析生产者） */
  observers?: FlattenedObserver[];
  /** 守卫声明表（仅存在使能子系统时出现；缺省即无条件） */
  guards?: GuardDecl[];
  blockOrder: string[];
  lineOrder: string[];
}

/* ----------------------------- 受限函数体 IR ----------------------------- */

export type IRExpr =
  | { kind: 'literal'; value: number }
  | { kind: 'constant'; name: string }
  | { kind: 'input'; port: string }
  | { kind: 'local'; name: string }
  | { kind: 'unary'; op: string; arg: IRExpr }
  | { kind: 'binary'; op: string; left: IRExpr; right: IRExpr }
  | { kind: 'call'; op: string; args: IRExpr[] };

export type IRStatement =
  | { kind: 'local_assign'; name: string; expr: IRExpr; id?: string }
  | {
      kind: 'if_else';
      condition: IRExpr;
      then: IRStatement[];
      else: IRStatement[];
      staticallyDecidable?: boolean;
      /** 静态可判定分支在编译期已选定的条件值（非 0 选 then）；仅 staticallyDecidable 时有效 */
      branchValue?: number;
    }
  | {
      kind: 'for_loop';
      index: string;
      bound: IRExpr;
      body: IRStatement[];
      staticallyBounded: boolean;
      boundValue?: number;
    }
  | { kind: 'return'; values: IRExpr[] }
  | { kind: 'expr'; expr: IRExpr };

/** 局部临时变量每次求值重建，IR 中无状态节点 */
export interface FunctionBodyIR {
  blockId: string;
  inputs: string[];
  outputs: string[];
  statements: IRStatement[];
  /** 引用的 FunctionSpec.id 集合 */
  operators: string[];
  constants: Record<string, number>;
  /** 可静态展开分支/循环为 true；否则发 W_DYNAMIC_FLOW */
  unrolled: boolean;
  warnings: Diagnostic[];
  /** 循环体单次执行最坏情况的固定槽位需求 */
  maxLoopBodySlots?: number;
}

/* ------------------------------- 图与分区 -------------------------------- */

export interface OpNode {
  id: string;
  op: string;
  in: Operand[];
  out: number | string;
  blockId?: string;
  period: Period;
  kind: 'operator' | 'input' | 'constant' | 'statement' | 'state-output';
}

/** S：状态/保持元件输出端，构成源边界 */
export interface StateNode {
  id: string;
  kind: 'integrator' | 'zoh' | 'unitdelay';
  blockId: string;
  port: string;
  period: Period;
}

/** (S, F, E)：C1 算子子图 DAG、C2 环必经 S、C3 反向闭包均在此结构上检查 */
export interface Elaborated {
  S: StateNode[];
  F: OpNode[];
  E: Edge[];
  rateInfo?: RateInfo;
  partitions?: Partition[];
  diagnostics?: Diagnostic[];
}

export interface PeriodAssignment {
  nodeId: string;
  period: Period;
  /** k_i = T_i/h = m_i*k_min */
  k: number;
  m?: number;
  source: 'explicit' | 'default' | 'gcd' | 'continuous' | 'constant';
}

/** 采样周期推断结果：T_min = k_min*h，T_i = m_i*T_min；纯连续且无离散步长时 h/T_min/k_min 缺省 */
export interface RateInfo {
  h?: number;
  T_min?: number;
  k_min?: number;
  rateGroups: RateGroup[];
  assignments: PeriodAssignment[];
  signalPeriods: Record<string, Period>;
  diagnostics: Diagnostic[];
}

/** 到期判定纯函数：n mod k_i == 0 */
export function isDue(n: number, k: number): boolean {
  return k > 0 && Number.isInteger(n) && n % k === 0;
}

/** 最大公约数（周期 gcd 传播），纯函数 */
export function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** 连续/边界分区合法源为 Integrator 输出、外部输入、编译器常量；离散分区见 C3 */
export interface Partition {
  id: string;
  kind: PartitionKind;
  nodes: OpNode[];
  edges: Edge[];
  roots: GraphEndpoint[];
  legalSources: string[];
  period: Period;
  rateGroup?: RateGroup;
  computePlan?: ComputePlan;
  diagnostics: Diagnostic[];
}

/* ------------------------------ 代码生成报告 ------------------------------ */

export interface BlockStatementMapping {
  blockId: string;
  statements: string[];
  line?: number;
}

export interface CodegenReport {
  source: {
    partition: PartitionKind;
    compilerVersion: string;
    planHash?: string;
  };
  /** model_init / model_step 与 rateGroups 分频任务入口 */
  entryPoints: string[];
  /** 含 W_DYNAMIC_FLOW，随代码报告保留 */
  warnings: string[];
  /** 块 ID → 语句映射，用于追溯 */
  blockStatements: BlockStatementMapping[];
  /** 静态数组大小 = plan.slots */
  staticArraySize: number;
  /** I1–I7 不变式证据 */
  invariants: string[];
  generatedFiles: string[];
}

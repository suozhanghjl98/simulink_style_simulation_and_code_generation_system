/**
 * 冻结常量（T00 / W0）。此后任何任务只读。
 * 纯常量与纯函数，不含全局可变状态。
 */

/** 四份 JSON Schema 与 ModelDocument.schemaVersion 的契约版本 */
export const schemaVersion = '0.2';

/** 编译器版本：缓存键 = semanticHash + COMPILER_VERSION（T09） */
export const COMPILER_VERSION = '1.0.0-stage1';

/** 语义哈希算法：规范化 JSON → SHA-256（十六进制小写） */
export const SEMANTIC_HASH_ALGORITHM = 'sha256' as const;
export const SEMANTIC_HASH_ENCODING = 'utf-8' as const;
/** 规范化顺序：块 ID → 端口名；键顺序无关；绝不读取 view */
export const SEMANTIC_HASH_CANONICALIZATION = 'block-id-then-port-name' as const;
export const SEMANTIC_HASH_SERIALIZATION = 'stable-json-key-order' as const;
export const CANONICAL_NODE_ORDER = 'block-id-then-port-name' as const;

/** T09 缓存键拼接符 */
export const COMPILER_CACHE_KEY_SEPARATOR = ':' as const;

/** 冻结的诊断码（02 号 1.4.2 / 03 号 2.5） */
export const DIAGNOSTIC_CODES = {
  /** C1：组合环不经过状态元件 */
  E_LOOP_NO_STATE: 'E_LOOP_NO_STATE',
  /** C3：离散分区反向闭包遇到 Integrator 输出端 */
  E_DISCRETE_SRC: 'E_DISCRETE_SRC',
  /** Goto/From tag 缺失、重复、类型不符 */
  E_GOTO_TAG: 'E_GOTO_TAG',
  /** Compute 声明持久状态 / 递归 / I/O / 隐式时间访问 / 非编译器常量 */
  E_COMPUTE_STATE: 'E_COMPUTE_STATE',
  /** 采样周期非 T_min 整数倍或 T_min 非 h 整数倍 */
  E_RATE: 'E_RATE',
  /** 流程展开长度不可静态确定；warning，不阻断 */
  W_DYNAMIC_FLOW: 'W_DYNAMIC_FLOW',
} as const;

/** 供 validate 阶段使用的扩展诊断码（不改动上面冻结集合的语义） */
export const EXTENDED_DIAGNOSTIC_CODES = {
  E_SCHEMA: 'E_SCHEMA',
  E_BLOCK_TYPE: 'E_BLOCK_TYPE',
  E_DANGLING_PORT: 'E_DANGLING_PORT',
  E_DUPLICATE_ID: 'E_DUPLICATE_ID',
  E_PARAM: 'E_PARAM',
  E_BOUNDARY: 'E_BOUNDARY',
  E_TYPE: 'E_TYPE',
  /** 子模块：定义缺失/循环/嵌套过深、接口标签非法/重名、根作用域出现标签 */
  E_SUBSYSTEM: 'E_SUBSYSTEM',
} as const;

export type KnownDiagnosticCode =
  | (typeof DIAGNOSTIC_CODES)[keyof typeof DIAGNOSTIC_CODES]
  | (typeof EXTENDED_DIAGNOSTIC_CODES)[keyof typeof EXTENDED_DIAGNOSTIC_CODES];

/** 允许后续任务追加诊断码，同时保留已知码的 IDE 提示 */
export type DiagnosticCode = KnownDiagnosticCode | (string & {});

export const DIAGNOSTIC_SEVERITY: Record<KnownDiagnosticCode, 'error' | 'warning'> = {
  E_LOOP_NO_STATE: 'error',
  E_DISCRETE_SRC: 'error',
  E_GOTO_TAG: 'error',
  E_COMPUTE_STATE: 'error',
  E_RATE: 'error',
  W_DYNAMIC_FLOW: 'warning',
  E_SCHEMA: 'error',
  E_BLOCK_TYPE: 'error',
  E_DANGLING_PORT: 'error',
  E_DUPLICATE_ID: 'error',
  E_PARAM: 'error',
  E_BOUNDARY: 'error',
  E_TYPE: 'error',
  E_SUBSYSTEM: 'error',
};

export const ERROR_CODES: readonly KnownDiagnosticCode[] = Object.keys(
  DIAGNOSTIC_SEVERITY,
).filter(
  (code): code is KnownDiagnosticCode =>
    DIAGNOSTIC_SEVERITY[code as KnownDiagnosticCode] === 'error',
);

export const WARNING_CODES: readonly KnownDiagnosticCode[] = Object.keys(
  DIAGNOSTIC_SEVERITY,
).filter(
  (code): code is KnownDiagnosticCode =>
    DIAGNOSTIC_SEVERITY[code as KnownDiagnosticCode] === 'warning',
);

/**
 * I2：块类型封闭。
 * 末尾三类为子模块结构块：Subsystem（父级实例，端口由定义动态派生）、
 * Inport / Outport（子模块内部接口标签：Inport 固定输出 y，Outport 固定输入 u）。
 * 结构块不进入普通块库，仅在子模块作用域按需提供接口标签。
 */
export const BLOCK_TYPES = [
  'Integrator',
  'ZOH',
  'UnitDelay',
  'Compute',
  'Constant',
  'Goto',
  'From',
  'Observer',
  'Subsystem',
  'Inport',
  'Outport',
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

/** 子模块结构块类型（端口由定义派生/静态固定，不进入普通块库） */
export const SUBSYSTEM_STRUCTURAL_TYPES = ['Subsystem', 'Inport', 'Outport'] as const;
export type SubsystemStructuralType = (typeof SUBSYSTEM_STRUCTURAL_TYPES)[number];

/** 子模块内部接口标签块类型 */
export const PORT_LABEL_BLOCK_TYPES = ['Inport', 'Outport'] as const;
export type PortLabelBlockType = (typeof PORT_LABEL_BLOCK_TYPES)[number];

/** 子模块定义嵌套深度上限（根为 0，超过即报 E_SUBSYSTEM） */
export const SUBSYSTEM_MAX_DEPTH = 16;

export const STATE_BLOCK_TYPES = ['Integrator', 'ZOH', 'UnitDelay'] as const;
export const ALIAS_BLOCK_TYPES = ['Goto', 'From'] as const;

export const PARTITION_KINDS = ['continuous', 'discrete'] as const;
export type PartitionKind = (typeof PARTITION_KINDS)[number];

export const SINK_KINDS = ['unitdelay'] as const;
export type SinkKind = (typeof SINK_KINDS)[number];

export const SOURCE_KINDS = [
  'unitdelay-state',
  'zoh-latch',
  'integrator-state',
  'input',
  'constant',
  'boundary',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const FRAME_STATES = ['running', 'paused', 'stopped', 'idle', 'finished'] as const;
export type FrameState = (typeof FRAME_STATES)[number];

/**
 * 求解器类型：
 * - fixed-step-euler 为历史默认（等价 odeN order=1）；
 * - odeN 非自适应定步长 RK（order=1..4）；
 * - ode45 / ode23 嵌入式显式 RK；
 * - ode113 Adams 预测-校正；
 * - ode15s / ode23s / ode23t / ode23tb 隐式刚性求解器。
 */
export const SOLVER_TYPES = [
  'fixed-step-euler',
  'odeN',
  'ode45',
  'ode23',
  'ode113',
  'ode15s',
  'ode23s',
  'ode23t',
  'ode23tb',
] as const;
export type SolverType = (typeof SOLVER_TYPES)[number] | (string & {});

/** UI 求解器下拉选项（不含兼容别名 fixed-step-euler） */
export const SELECTABLE_SOLVER_TYPES = [
  'ode45',
  'ode23',
  'ode113',
  'ode15s',
  'ode23s',
  'ode23t',
  'ode23tb',
  'odeN',
] as const;

export const VALUE_TYPES = ['real', 'vector', 'boolean'] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

/** 规范化节点生成顺序（CSE 依赖，保证 Goto/From 与直接连线产物逐字段相同） */
export const NODE_ID_ORDER_RULE =
  'sort blocks by id, then lines by (from.block, from.port, to.block, to.port), then emit nodes' as const;

/** 严格数值比对口径（T15 / 通用规则 7） */
export const STRICT_NUMERIC_FLAGS = {
  cCompiler: ['-ffp-contract=off'],
  forbidFastMath: true,
  cseOrder: CANONICAL_NODE_ORDER,
} as const;

/** 拼装 T09 缓存键的纯函数 */
export function compilerCacheKey(hash: string, version: string = COMPILER_VERSION): string {
  return `${hash}${COMPILER_CACHE_KEY_SEPARATOR}${version}`;
}

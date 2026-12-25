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
  /** 语义拓扑：同一输入端口被多条连线驱动（单驱动不变量） */
  E_MULTI_DRIVE: 'E_MULTI_DRIVE',
  E_DUPLICATE_ID: 'E_DUPLICATE_ID',
  E_PARAM: 'E_PARAM',
  E_BOUNDARY: 'E_BOUNDARY',
  E_TYPE: 'E_TYPE',
  /** 子模块：定义缺失/循环/嵌套过深、接口标签非法/重名、根作用域出现标签 */
  E_SUBSYSTEM: 'E_SUBSYSTEM',
  /** 子模块代码生成：目标非法/不存在/多于一个/非根层 Subsystem */
  E_CODEGEN_TARGET: 'E_CODEGEN_TARGET',
  /** 子模块代码生成：范围内出现连续内容（Integrator / ZOH） */
  E_CODEGEN_CONTINUOUS: 'E_CODEGEN_CONTINUOUS',
  /** 子模块代码生成：采样周期非法或倍率/LCM 超出表示范围 */
  E_CODEGEN_RATE: 'E_CODEGEN_RATE',
  /** 子模块代码生成：端口名非法/重名/缺少 Outport/驱动冲突 */
  E_CODEGEN_PORT: 'E_CODEGEN_PORT',
  /** 子模块代码生成：组合逻辑环（不经过 1/z 状态） */
  E_CODEGEN_LOOP: 'E_CODEGEN_LOOP',
  /** 子模块代码生成：范围内出现不支持的块类型 */
  E_CODEGEN_UNSUPPORTED: 'E_CODEGEN_UNSUPPORTED',
  /** 子模块代码生成：块 ID 含路径分隔符、展开后路径重复或 C 标识符冲突 */
  E_CODEGEN_IDENTIFIER: 'E_CODEGEN_IDENTIFIER',
  /** 类型推定：状态块 / 组件端口缺少 dtype */
  E_TYPE_MISSING: 'E_TYPE_MISSING',
  /** 类型推定：同一信号网被约束为冲突的类型 */
  E_TYPE_CONFLICT: 'E_TYPE_CONFLICT',
  /** 类型推定：迭代后仍无法确定类型 */
  E_TYPE_UNRESOLVED: 'E_TYPE_UNRESOLVED',
  /** 类型推定：数值超出声明类型可表示范围 */
  E_TYPE_RANGE: 'E_TYPE_RANGE',
  /** 类型推定：算子不支持该类型组合 */
  E_TYPE_UNSUPPORTED: 'E_TYPE_UNSUPPORTED',
  /** 信号变量：变量名非法/缺少定义、Signal Write/Read 参数错误 */
  E_SIGNAL_NAME: 'E_SIGNAL_NAME',
  /** 信号变量：同一变量存在多个 Signal Write 写者 */
  E_SIGNAL_WRITERS: 'E_SIGNAL_WRITERS',
  /** 信号变量：连续动态量接入 Signal Write 或变量读取进入连续侧 */
  E_SIGNAL_DOMAIN: 'E_SIGNAL_DOMAIN',
  /** 信号变量：Signal Write 输入未连接 */
  E_SIGNAL_UNCONNECTED: 'E_SIGNAL_UNCONNECTED',
  /** 信号变量：Signal Read 缺少对应 Signal Write（warning，输出 0） */
  W_SIGNAL_READ_NO_WRITE: 'W_SIGNAL_READ_NO_WRITE',
  /** 弃用告警：boundaries.constants / semantic.constants 隐藏常量表（请移入 semantic.parameters 并标记 kind:'constant'） */
  W_DEPRECATED_BOUNDARY_CONSTANTS: 'W_DEPRECATED_BOUNDARY_CONSTANTS',
  /** 弃用告警：Compute 函数体中的 const.<name> 前缀（请改用裸名） */
  W_DEPRECATED_CONST_PREFIX: 'W_DEPRECATED_CONST_PREFIX',
  /** Goto/From：From 缺少匹配 Goto（info，输出常量 0，不阻断） */
  I_FROM_NO_GOTO: 'I_FROM_NO_GOTO',
  /** 参数遮蔽：局部参数遮蔽更高层同名参数（info，不阻断） */
  I_PARAM_SHADOWED: 'I_PARAM_SHADOWED',
  /** 使能子系统：全局 Goto 写入落在非空 guard 内 */
  E_ENABLE_GLOBAL_GOTO: 'E_ENABLE_GLOBAL_GOTO',
  /** 使能子系统：Signal Write 落在非空 guard 内 */
  E_ENABLE_SIGNAL_WRITE: 'E_ENABLE_SIGNAL_WRITE',
  /** 使能子系统：使能端口名/根层/单驱动/外部接口非法 */
  E_ENABLE_PORT: 'E_ENABLE_PORT',
  /** 使能子系统：使能信号非布尔或标量（向量/矩阵） */
  E_ENABLE_TYPE: 'E_ENABLE_TYPE',
  /** 使能子系统：使能与受控块采样速率不一致 */
  E_ENABLE_RATE: 'E_ENABLE_RATE',
  /** 使能子系统：使能信号依赖同守卫域内的受控块 */
  E_ENABLE_DEPENDENCY: 'E_ENABLE_DEPENDENCY',
  /** 使能子系统：自动生成的使能端口名或展开路径产生 C 标识符冲突 */
  E_ENABLE_IDENTIFIER: 'E_ENABLE_IDENTIFIER',
  /** 使能子系统：使能信号为常量（warning，不阻断） */
  W_ENABLE_CONSTANT: 'W_ENABLE_CONSTANT',
  /** 形状：形状不兼容/端口与连线冲突/禁止单行↔单列自动转换/数组条件用于 if/信号存储使用数组 */
  E_SHAPE: 'E_SHAPE',
  /** 形状：绝对资源规模超限（动态信号/ROM/总槽位/循环上界） */
  E_SHAPE_RANGE: 'E_SHAPE_RANGE',
} as const;

export type KnownDiagnosticCode =
  | (typeof DIAGNOSTIC_CODES)[keyof typeof DIAGNOSTIC_CODES]
  | (typeof EXTENDED_DIAGNOSTIC_CODES)[keyof typeof EXTENDED_DIAGNOSTIC_CODES];

/** 允许后续任务追加诊断码，同时保留已知码的 IDE 提示 */
export type DiagnosticCode = KnownDiagnosticCode | (string & {});

export const DIAGNOSTIC_SEVERITY: Record<KnownDiagnosticCode, 'error' | 'warning' | 'info'> = {
  E_LOOP_NO_STATE: 'error',
  E_DISCRETE_SRC: 'error',
  E_GOTO_TAG: 'error',
  E_COMPUTE_STATE: 'error',
  E_RATE: 'error',
  W_DYNAMIC_FLOW: 'warning',
  E_SCHEMA: 'error',
  E_BLOCK_TYPE: 'error',
  E_DANGLING_PORT: 'error',
  E_MULTI_DRIVE: 'error',
  E_DUPLICATE_ID: 'error',
  E_PARAM: 'error',
  E_BOUNDARY: 'error',
  E_TYPE: 'error',
  E_SUBSYSTEM: 'error',
  E_CODEGEN_TARGET: 'error',
  E_CODEGEN_CONTINUOUS: 'error',
  E_CODEGEN_RATE: 'error',
  E_CODEGEN_PORT: 'error',
  E_CODEGEN_LOOP: 'error',
  E_CODEGEN_UNSUPPORTED: 'error',
  E_CODEGEN_IDENTIFIER: 'error',
  E_TYPE_MISSING: 'error',
  E_TYPE_CONFLICT: 'error',
  E_TYPE_UNRESOLVED: 'error',
  E_TYPE_RANGE: 'error',
  E_TYPE_UNSUPPORTED: 'error',
  E_SIGNAL_NAME: 'error',
  E_SIGNAL_WRITERS: 'error',
  E_SIGNAL_DOMAIN: 'error',
  E_SIGNAL_UNCONNECTED: 'error',
  W_SIGNAL_READ_NO_WRITE: 'warning',
  W_DEPRECATED_BOUNDARY_CONSTANTS: 'warning',
  W_DEPRECATED_CONST_PREFIX: 'warning',
  I_FROM_NO_GOTO: 'info',
  I_PARAM_SHADOWED: 'info',
  E_ENABLE_GLOBAL_GOTO: 'error',
  E_ENABLE_SIGNAL_WRITE: 'error',
  E_ENABLE_PORT: 'error',
  E_ENABLE_TYPE: 'error',
  E_ENABLE_RATE: 'error',
  E_ENABLE_DEPENDENCY: 'error',
  E_ENABLE_IDENTIFIER: 'error',
  W_ENABLE_CONSTANT: 'warning',
  E_SHAPE: 'error',
  E_SHAPE_RANGE: 'error',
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
  'SignalWrite',
  'SignalRead',
  'Subsystem',
  'Inport',
  'Outport',
  'TypeSpec',
  'Convert',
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
  'guard-hold',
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

/** 子模块代码生成的标量数据类型集合（9 种） */
export const DATA_TYPES = [
  'bool',
  'int8',
  'int16',
  'int32',
  'uint8',
  'uint16',
  'uint32',
  'float32',
  'float64',
] as const;
export type DataType = (typeof DATA_TYPES)[number];

export const INT_DATA_TYPES = ['int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32'] as const;
export type IntDataType = (typeof INT_DATA_TYPES)[number];

export const FLOAT_DATA_TYPES = ['float32', 'float64'] as const;
export type FloatDataType = (typeof FLOAT_DATA_TYPES)[number];

/** dtype 下拉的默认类型占位项：编译期解析为 config.codegen.defaultFloat / defaultInt */
export const DEFAULT_DTYPE_CHOICES = ['defaultFloat', 'defaultInt'] as const;
export type DefaultDtypeChoice = (typeof DEFAULT_DTYPE_CHOICES)[number];

/** dtype 下拉可选项：9 种具体类型 + 浮点/整型 default 占位 */
export const DTYPE_CHOICES = [...DATA_TYPES, ...DEFAULT_DTYPE_CHOICES] as const;
export type DtypeChoice = DataType | DefaultDtypeChoice;


/** dtype 下拉选项显示名（仅界面标签，不进入语义） */
export const DTYPE_CHOICE_LABELS: Readonly<Record<DtypeChoice, string>> = Object.freeze({
  bool: 'bool',
  int8: 'int8',
  int16: 'int16',
  int32: 'int32',
  uint8: 'uint8',
  uint16: 'uint16',
  uint32: 'uint32',
  float32: 'float32',
  float64: 'float64',
  defaultFloat: '浮点 default',
  defaultInt: '整型 default',
});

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

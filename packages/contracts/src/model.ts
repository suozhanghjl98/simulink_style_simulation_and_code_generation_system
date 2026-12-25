/**
 * ModelDocument 契约类型（与 schema/ModelDocument.schema.json 字段一一对应）。
 * 语义 / 视图分离是 I1 的落点：编译器只读 Semantic，绝不读 View。
 */
import type { BlockType, DataType, DtypeChoice, FloatDataType, IntDataType, SolverType, ValueType } from './constants';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** JSON Schema（draft-07 子集），用于 BlockSpec.params / FunctionSpec 签名 */
export interface JsonSchema {
  $schema?: string;
  $id?: string;
  $ref?: string;
  title?: string;
  description?: string;
  type?: string | string[];
  enum?: JsonValue[];
  const?: JsonValue;
  default?: JsonValue;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema | JsonSchema[];
  definitions?: Record<string, JsonSchema>;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  [key: string]: unknown;
}

export interface ModelDocument {
  /** 冻结值见 constants.schemaVersion */
  schemaVersion: string;
  id: string;
  name: string;
  /** 编译器唯一输入 */
  semantic: Semantic;
  /** 可整段缺失：删除 view 仍须可 headless 编译 */
  view?: View;
}

/** 全局参数声明：常数与普通参数统一表，支持 defaultInt/defaultFloat 缺省类型别名 */
export interface ParameterDecl {
  /** 行主序 JSON 数组：number[] → vec[N]，number[][] → mat[R,C]；缺省数组形状为 scalar */
  value: number | number[] | number[][];
  type: DtypeChoice;
  /** ShapeSpec 字符串；可选，缺省由数组嵌套层次推导 */
  shape?: string;
  /** 'constant' 常数（编译期内联、不进 model_params）；'parameter'（缺省）普通参数（进 model_params） */
  kind?: 'constant' | 'parameter';
  /** v1 恒为编译期常量（false）；常数项禁止为 true，被采样周期引用的参数必须为 false */
  tunable?: boolean;
}

/** 已解析具体数据类型的全局参数（编译/代码生成内部元数据） */
export interface ResolvedParameter {
  value: number;
  type: DataType;
  tunable: boolean;
  declaredType: DtypeChoice;
  /** 常数内联 / 普通参数进 model_params；缺省按 'parameter' 处理 */
  kind?: 'constant' | 'parameter';
}

/** 信号变量存储元数据：由 Signal Write 定义、Signal Read 读取（先读后写） */
export interface SignalStoreMeta {
  name: string;
  writeBlockId: string;
  readBlockIds: string[];
  /** 离散状态槽位 id（隐藏 1/z 状态，`<blockId>:y`） */
  stateId: string;
  /** 内部隐藏状态块 id */
  blockId: string;
  init: number;
  dtype?: DataType;
  /** 常值输入：仅在 init 写入一次，运行时不更新 */
  constantInit: boolean;
  /** 初值来自全局参数（C 代码优先读参数结构体字段） */
  initParamRef?: string;
}

export interface Semantic {
  blocks: SemanticBlock[];
  lines: Line[];
  boundaries: Boundaries;
  config: SemanticConfig;
  /** 全局参数表：name → 声明；编译期常量，可被模块参数与 Compute 直接引用 */
  parameters?: Record<string, ParameterDecl>;
  /** 编译器常量表；规范来源是 boundaries.constants，此处为兼容别名 */
  constants?: Record<string, number>;
  /** 对外输出端口；C3 反向闭包的根之一 */
  outputs?: OutputDecl[];
  /**
   * 子模块定义表：defId → 定义。P0 约定每个定义只属于一个 Subsystem 实例
   * （复制实例时深拷贝定义）；定义内部可再含 Subsystem 形成嵌套（禁止循环）。
   */
  subsystems?: Record<string, SubsystemDef>;
}

/**
 * 子模块定义（Subsystem）：内部块/连线与根作用域同构。
 * 接口由定义内的 Inport / Outport 标签块（params.name）派生：
 * Inport 固定输出端口 y，Outport 固定输入端口 u。
 */
export interface LocalParameterDecl {
  /** 局部参数类型：由子模块定义内部固定声明（支持与全局参数相同的 DtypeChoice） */
  type: DtypeChoice;
  /** 缺省值（可选）；实例未给定时使用；勾选外部设置而无缺省值时实例必须给定 */
  default?: number;
  /**
   * 是否允许在子模块实例（外部）设置数值；缺省/未勾选表示仅定义内部可见。
   * 勾选后由 Subsystem 块的 params.parameterValues 给定数值；不勾选则只能取定义内缺省值。
   */
  external?: boolean;
}

/** 使能子系统的定义级声明（docs/13 §3.0 已裁定契约；缺省/不存在即禁止使能端口） */
export interface EnableSpec {
  /** 自动生成的使能输入端口名；默认 'en'；恒置于所有输入端口之前 */
  portName?: string;
  /** 禁用→使能时状态策略；默认 'hold'（Simulink held），可选 'reset' */
  statesWhenEnabling?: 'hold' | 'reset';
  /** 禁用步输出策略；默认 'hold'；'reset' 时回到 initialOutput */
  disabledOutput?: 'hold' | 'reset';
  /** 禁用/初始输出值；默认 0 */
  initialOutput?: number;
}

/** 守卫键：从根到当前实例路径的 ID 以 '\u0000' 连接；'' 表示无条件 */
export type GuardKey = string;

/** 守卫声明：沿展平流水线透传的使能元数据 */
export interface GuardDecl {
  /** 使能实例 ID（展开后命名空间，如 'sub1' 或 'sub1/sub2'） */
  instanceId: string;
  /** 外层守卫键；根层为 '' */
  parentGuard: GuardKey;
  /** 本实例守卫键 = parentGuard + '\u0000' + instanceId */
  guard: GuardKey;
  /** 使能信号源（展开后端点；flatten 解析 Goto/From 别名后为最终源） */
  enableSource: PortRef;
  /** 禁用→使能时状态策略；默认 'hold' */
  statesWhenEnabling: 'hold' | 'reset';
  /** 禁用步输出策略；默认 'hold' */
  disabledOutput: 'hold' | 'reset';
  /** 禁用/初始输出值；默认 0 */
  initialOutput: number;
  /** 该实例 Outport 名 → 展平后作为该端口信号源的端点（供 disabledOutput='reset' 写回） */
  outportSources: Array<{
    name: string;
    source: PortRef;
    initialOutput: number;
    /** 逐端口禁用步输出策略；缺省继承 GuardDecl.disabledOutput */
    disabledOutput?: 'hold' | 'reset';
  }>;
}

export interface SubsystemDef {
  /** 显示名称（可选；缺省回退实例 ID） */
  name?: string;
  /**
   * 局部参数声明表：name → { type, default?, external? }。
   * 全部参数仅在所属子模块定义内部可见（可遮蔽同名全局参数）；类型由定义固定，
   * 仅 external=true 的参数暴露到 Subsystem 实例检查器，由 params.parameterValues 给定数值。
   */
  parameters?: Record<string, LocalParameterDecl>;
  /** 可选；缺省表示禁止使能端口（普通子模块，全部产物逐字段不变） */
  enable?: EnableSpec;
  blocks: SemanticBlock[];
  lines: Line[];
}

export interface SemanticBlock {
  id: string;
  type: BlockType;
  /** 由 BlockSpec.params 的 JSON Schema 校验；不含几何/颜色字段 */
  params: Record<string, unknown>;
  /** Compute 函数体签名导出的端口声明（可选） */
  ports?: PortRef[];
}

export interface PortRef {
  block: string;
  port: string;
}

export interface Line {
  id: string;
  from: PortRef;
  to: PortRef;
  type?: ValueType;
  dimension?: number;
  /** ShapeSpec 字符串；缺省 = scalar（历史 dimension/type 语义不变） */
  shape?: string;
  signal?: string;
  /** 守卫键；缺省即无条件 */
  guard?: GuardKey;
}

/** 边界元素不是块（I2） */
export interface Boundaries {
  inputs: InputDecl[];
  /** 编译器常量表：编译期内联，不占槽位；可调量不得放这里 */
  constants: Record<string, number>;
  outputs?: OutputDecl[];
}

export interface InputDecl {
  name: string;
  type: ValueType;
  dimension?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
  default?: number | number[];
  tunable?: boolean;
  /** 组件代码生成时的标量数据类型（整模型仿真可缺省） */
  dtype?: DtypeChoice;
}

export interface OutputDecl {
  name: string;
  type?: ValueType;
  dimension?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
  slot?: number;
  /** 组件代码生成时的标量数据类型（整模型仿真可缺省；可为 defaultFloat/defaultInt） */
  dtype?: DtypeChoice;
}

export interface SemanticConfig {
  solver: SolverConfig;
  /** 探针不参与计算图，只在 ExecutablePlan 中登记采样位置 */
  probes?: Probe[];
  /** 子模块 C 代码生成配置；缺省或 targets 为空表示不生成 */
  codegen?: CodegenConfig;
}

/** 子模块代码生成配置：targets 为根作用域中勾选「生成代码」的 Subsystem 块 ID（v1 至多一个） */
export interface CodegenConfig {
  targets: string[];
  /** 无上下文整数字面量/常量的缺省类型（缺省 int32） */
  defaultInt?: IntDataType;
  /** 无上下文小数/浮点字面量/常量的缺省类型（缺省 float64） */
  defaultFloat?: FloatDataType;
}

export interface SolverConfig {
  /** 求解器类型：fixed-step-euler / odeN / ode45 / ode23 / ode113 / ode15s / ode23s / ode23t / ode23tb */
  type: SolverType;
  /**
   * 仿真宏步（离散步长）。缺省时由离散状态块的最小采样周期自动推导；
   * 连续-only 模型缺省回退 0.01。显式给出时保持兼容覆盖。
   */
  h?: number;
  /** h 的兼容别名 */
  step?: number;
  stop?: number;
  /** 兼容旧字段：未给出 absTol/relTol 时的绝对容差回退 */
  tolerance?: number;
  /** 绝对容差 */
  absTol?: number;
  /** 相对容差 */
  relTol?: number;
  /** 自适应求解器步内最小步长 */
  minStep?: number;
  /** 自适应求解器步内最大步长 */
  maxStep?: number;
  /** odeN 阶数（1..4，缺省 4） */
  order?: number;
  /**
   * 自适应求解器是否允许局部误差超限时拒绝试探步并回退重算（默认 true）。
   * 关闭后不再回退，按 maxStep 定步长推进。
   */
  adaptiveRollback?: boolean;
  precisionMode?: 'strict' | 'fast';
}

export interface Probe {
  id?: string;
  signal: string;
  name: string;
  enabled?: boolean;
  /** 结果展示分组（观测器可选） */
  group?: string;
}

/** 纯显示契约，不参与语义哈希与编译 */
export interface View {
  nodes?: ViewNode[];
  edges?: ViewEdge[];
  annotations?: Annotation[];
  /** 子模块内部视图：defId → View（几何/折点/显示名称），不参与语义哈希 */
  subsystems?: Record<string, View>;
}

/** 模块外观自定义颜色（缺省字段回退到按块类型决定的默认配色） */
export interface NodeAppearance {
  /** 填充/背景色，形如 #rrggbb */
  background?: string;
  /** 边框色，形如 #rrggbb */
  border?: string;
  /** 文字色，形如 #rrggbb */
  text?: string;
}

export interface ViewNode {
  id: string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  style?: string;
  icon?: string;
  label?: string;
  collapsed?: boolean;
  /** 是否显示输入/输出端口名文字；缺省时仅 Compute 类模块显示，其余隐藏 */
  portLabelsVisible?: boolean;
  /** 外观自定义颜色；缺省按块类型默认配色，不参与语义哈希 */
  appearance?: NodeAppearance;
}

export interface ViewEdge {
  id: string;
  /** 连线折点 [x, y][] */
  points?: Array<[number, number]>;
}

export interface Annotation {
  id?: string;
  text?: string;
  x?: number;
  y?: number;
}

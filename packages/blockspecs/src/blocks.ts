/**
 * 四类块的 BlockSpec 语义契约（T01 / W1）。
 *
 * 严格 I1：BlockSpec 只描述端口签名、参数 Schema、状态属性、采样周期约束与
 * 代码生成标志；**不含 x/y/w/h/style/color 或任何几何/颜色字段**。
 * 几何与外观完全由 ModelDocument.view / ViewDescriptor 提供。
 */
import type { BlockSpec, DataType, JsonSchema } from '@ode/contracts';
import { DTYPE_CHOICES } from '../../contracts/src/constants';
import { checkJsonSchema, type SchemaCheckResult } from './jsonSchema';

/** I1 禁止出现在任何 BlockSpec 深层对象键上的几何/颜色字段 */
export const GEOMETRY_COLOR_KEYS = ['x', 'y', 'w', 'h', 'style', 'color'] as const;
export type GeometryColorKey = (typeof GEOMETRY_COLOR_KEYS)[number];

/** 采样周期约束的统一表述（T05 的 E_RATE 校验口径） */
export const SAMPLE_PERIOD_CONSTRAINT =
  'T_min = k_min*h; T_i = m_i*T_min (m_i 正整数); k_i = T_i/h = m_i*k_min; n mod k_i == 0 到期';

/** 标识符格式（全局参数名 / 变量名 / 模块参数引用） */
export const PARAM_IDENT_PATTERN = '^[A-Za-z_][A-Za-z0-9_]*$';

/** 采样周期除 "default" 外的参数引用（避免与 default 分支冲突） */
const TS_PARAM_REF = '^(?![Dd][Ee][Ff][Aa][Uu][Ll][Tt]$)(?![Tt]_[Mm][Ii][Nn]$)[A-Za-z_][A-Za-z0-9_]*$';

/** ts 可为显式正周期、全局参数标识符，或字符串 "default" 由输入周期 gcd 推断 */
const TS_PROPERTY: JsonSchema = {
  title: '采样周期',
  description: '显式正周期 T_i、全局参数标识符，或 "default"（由输入周期 gcd 推断，无离散输入回退 T_min）；引用的参数必须不可调',
  oneOf: [
    { title: '指定周期', type: 'number', exclusiveMinimum: 0 },
    { title: '使用 default', enum: ['default'] },
    { title: '参数引用', type: 'string', pattern: TS_PARAM_REF },
  ],
  default: 'default',
};

/** 数值或全局参数标识符（整值引用，不支持表达式） */
const NUMERIC_OR_PARAM_PROPERTY: JsonSchema = {
  oneOf: [
    { title: '数值', type: 'number' },
    { title: '参数引用', type: 'string', pattern: PARAM_IDENT_PATTERN },
  ],
};

/** 定长数值数组分支（行主序；元素为有限数值，二维数组允许等长多行） */
const NUMERIC_ARRAY_BRANCHES: readonly JsonSchema[] = [
  {
    title: '一维有限数值数组',
    type: 'array',
    minItems: 1,
    items: { title: '有限数值', type: 'number' },
  },
  {
    title: '二维等长有限数值数组',
    type: 'array',
    minItems: 1,
    items: {
      title: '矩阵行',
      type: 'array',
      minItems: 1,
      items: { title: '有限数值', type: 'number' },
    },
  },
];

/** 数值 / 全局标量参数标识符 / 一维或二维定长数值数组（形状由 inferArrayShape 推导） */
const VALUE_OR_ARRAY_BRANCHES: readonly JsonSchema[] = [
  { title: '数值', type: 'number' },
  { title: '参数引用', type: 'string', pattern: PARAM_IDENT_PATTERN },
  ...NUMERIC_ARRAY_BRANCHES,
];

/** 严格标量初值（R10：SignalWrite.x0 仅数值或全局标量参数标识符） */
const SCALAR_INITIAL_STATE_PROPERTY: JsonSchema = {
  title: '状态初值',
  description: '有限数值字面量，或全局标量参数标识符（整值引用）',
  ...NUMERIC_OR_PARAM_PROPERTY,
  default: 0,
};

const INITIAL_STATE_PROPERTY: JsonSchema = {
  ...SCALAR_INITIAL_STATE_PROPERTY,
  description:
    '有限数值字面量、全局标量参数标识符（整值引用），或一维/二维定长有限数值数组（行主序；元素类型由上下文与 inferArrayShape 推导）',
  oneOf: [...VALUE_OR_ARRAY_BRANCHES],
};

/** 标量数据类型（9 种 + 浮点/整型 default 占位）；组件代码生成范围内为必填，由类型推定阶段检查 */
export const DTYPE_PROPERTY: JsonSchema = {
  title: '数据类型',
  description: '标量数据类型：bool / 定宽整数 int8..uint32 / float32 / float64，或按配置取默认浮点/整型类型',
  type: 'string',
  enum: [...DTYPE_CHOICES],
};

/** 类型转换目标类型 */
export const CONVERT_TO_PROPERTY: JsonSchema = {
  title: '目标类型',
  description: '转换后的输出数据类型（输入可为任意标量类型，运行时显式饱和/截断转换）',
  type: 'string',
  enum: [...DTYPE_CHOICES],
};

/** 类型指定锚点类型 */
export const TYPESPEC_TYPE_PROPERTY: JsonSchema = {
  title: '指定类型',
  description: '把所在信号网的类型固定为该类型（恒等断言，不生成运行时代码）',
  type: 'string',
  enum: [...DTYPE_CHOICES],
};

/** Integrator (1/s)：入 dx/dt、出 x，1 个连续状态；仅仿真侧，不生成目标代码 */
export const INTEGRATOR_SPEC: BlockSpec = {
  id: 'Integrator',
  displayName: '∫',
  kind: 'state',
  ports: [
    { name: 'dx/dt', direction: 'in', type: 'real' },
    { name: 'x', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Integrator 参数',
    type: 'object',
    properties: { x0: INITIAL_STATE_PROPERTY },
    required: [],
    additionalProperties: false,
  },
  isStateElement: true,
  stateCount: 1,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '连续状态元件，无采样周期；由求解器按 h 推进（Euler: x_c += h*dx）',
  },
  codegen: {
    enabled: false,
    role: 'continuous-only',
    template: 'x_c += h * dx; /* 求解器侧，不进入目标代码 */',
  },
  computeKernel: 'continuous-integrator: x_c(t) = x_c(0) + integral(dx, dt)',
};

/** ZOH：节拍开头锁存 u(kT_i) 为 z[k]，区间内恒定且当拍可见；目标侧由 HAL 提供锁存值 */
export const ZOH_SPEC: BlockSpec = {
  id: 'ZOH',
  displayName: 'ZOH',
  kind: 'state',
  ports: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'ZOH 参数',
    type: 'object',
    properties: { ts: TS_PROPERTY },
    required: [],
    additionalProperties: false,
  },
  isStateElement: true,
  stateCount: 1,
  samplePeriod: {
    required: false,
    defaultAllowed: true,
    constraint: `${SAMPLE_PERIOD_CONSTRAINT}; ts 可取 T_i 或 "default"`,
  },
  codegen: {
    enabled: true,
    role: 'zoh-latch',
    template: 's->zoh[i] = in->sample; /* 节拍开头锁存，当拍可见 */',
  },
  computeKernel: 'zoh-hold: z[k] = u(k*T_i), y(t) = z[k] for t in [k*T_i, (k+1)*T_i)',
};

/** UnitDelay (1/z)：节拍内读旧状态 x_d[k]，节拍末尾统一写回 x_d[k+1] = u[k] */
export const UNIT_DELAY_SPEC: BlockSpec = {
  id: 'UnitDelay',
  displayName: '1/z',
  kind: 'state',
  ports: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'UnitDelay 参数',
    type: 'object',
    properties: {
      ts: TS_PROPERTY,
      x0: INITIAL_STATE_PROPERTY,
      dtype: DTYPE_PROPERTY,
    },
    required: [],
    additionalProperties: false,
  },
  isStateElement: true,
  stateCount: 1,
  samplePeriod: {
    required: false,
    defaultAllowed: true,
    constraint: `${SAMPLE_PERIOD_CONSTRAINT}; ts 可取 T_i 或 "default"`,
  },
  codegen: {
    enabled: true,
    role: 'unitdelay-state',
    template: 's->x_d[i] = v[slot]; /* 整张 DAG 之后统一写回 */',
  },
  computeKernel: 'unit-delay: y[k] = x_d[k], x_d[k+1] = u[k]',
};

/**
 * Compute（显示名 func）：受限函数体的无状态执行器。
 * 端口不再由静态表或 params 中的端口名数组声明，而是由函数体
 * Python 风格显式定义（def 参数 = 输入端口，return 值 = 输出端口）派生。
 */
export const COMPUTE_SPEC: BlockSpec = {
  id: 'Compute',
  displayName: 'func',
  kind: 'compute',
  ports: [],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Compute 参数',
    type: 'object',
    properties: {
      body: {
        title: 'Python 风格函数定义',
        description:
          '以 def 名称(参数...): 开头；def 参数为输入端口，return 值为输出端口；' +
          '内部只允许字面量、编译器常量、局部临时变量与注册算子',
        type: 'string',
        minLength: 1,
      },
      bodySource: {
        title: '函数定义来源',
        description: 'inline 为检查器内联编辑；file 表示函数定义来自外部脚本文件；缺省 inline 保持既有行为',
        type: 'string',
        enum: ['inline', 'file'],
        default: 'inline',
      },
      scriptFile: {
        title: '外部脚本文件路径',
        description: 'bodySource=file 时记录外部脚本文件路径（工作区内相对路径或已选文件名）',
        type: 'string',
      },
      language: {
        title: '函数体语言',
        description: '选择 Compute 函数体脚本语言；缺省 python-subset 保持既有行为',
        type: 'string',
        enum: ['python-subset', 'odepy', 'matlab-subset'],
        default: 'python-subset',
      },
    },
    required: ['body'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '无状态纯函数：输出周期 = 各输入周期 gcd；编译器常量不携带周期',
  },
  codegen: {
    enabled: true,
    role: 'slot-assignment',
    template: 'v[out] = <codegenTemplate(op)>; /* nodes 拓扑序 */',
  },
  computeKernel: 'stateless-function-body: def f(inputs): return outputs, 内部只含编译器常量',
};

/**
 * Constant（常量源）：输出固定数值的常量信号。
 * 非状态、无采样周期；编译期与代码生成期内联为字面量，不占槽位/状态。
 */
export const CONSTANT_SPEC: BlockSpec = {
  id: 'Constant',
  displayName: 'Constant',
  kind: 'constant',
  ports: [{ name: 'y', direction: 'out', type: 'real' }],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Constant 参数',
    type: 'object',
    properties: {
      value: {
        title: '常量值',
        description:
          '固定有限数值输出、全局参数标识符（编译期常量，生成代码经参数结构体访问），或一维/二维定长有限数值数组（行主序；元素类型由上下文与 inferArrayShape 推导）',
        oneOf: [...VALUE_OR_ARRAY_BRANCHES],
        default: 1,
      },
      dtype: {
        ...DTYPE_PROPERTY,
        description: '可选：常量数据类型；缺省时按上下文约束或 defaultInt/defaultFloat 推定',
      },
    },
    required: ['value'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '非状态常量源：无采样周期，不参与采样节拍调度，编译期内联为字面量',
  },
  codegen: {
    enabled: true,
    role: 'constant-inline',
    template: '/* 常量内联为字面量，不占状态与运行时槽位 */',
  },
  computeKernel: 'constant-source: y(t) ≡ value，编译期内联为字面量',
};

/**
 * Goto / From 别名块：Goto 单入无出，From 无入单出；按 tag 配对，
 * 展平阶段消除并重连为直接边（不进入执行计划）。
 */
/** From 别名参数：仅 tag（信号形状由连线属性推导，不在此重复声明） */
const FROM_PARAMS: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'From 别名参数',
  type: 'object',
  properties: {
    tag: {
      title: '标签',
      description: '按 tag 自动匹配可见的局部 Goto（本实例 > 父实例 > …），未命中则匹配全局 Goto',
      type: 'string',
      minLength: 1,
    },
  },
  required: ['tag'],
  additionalProperties: false,
};

/** Goto 别名参数：tag 与可选 scope（仅 Goto 具备作用域选项） */
const GOTO_PARAMS: JsonSchema = {
  ...FROM_PARAMS,
  title: 'Goto 别名参数',
  properties: {
    ...FROM_PARAMS.properties,
    scope: {
      title: '作用域',
      description: 'local（缺省）：tag 按实例路径隔离，在所属实例及下级子模块可见并遮蔽更高层同名 tag；global：全模型可见且同一 tag 唯一',
      type: 'string',
      enum: ['global', 'local'],
      default: 'local',
    },
  },
};

export const GOTO_SPEC: BlockSpec = {
  id: 'Goto',
  displayName: 'Goto',
  kind: 'alias',
  ports: [{ name: 'u', direction: 'in', type: 'real' }],
  params: GOTO_PARAMS,
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '别名块不参与采样周期调度：展平阶段消除，周期由输入源信号决定',
  },
  codegen: {
    enabled: false,
    role: 'alias',
  },
  computeKernel: 'goto: 按 tag 把输入信号绑定到同名 From，展平时消除',
};

export const FROM_SPEC: BlockSpec = {
  id: 'From',
  displayName: 'From',
  kind: 'alias',
  ports: [{ name: 'y', direction: 'out', type: 'real' }],
  params: FROM_PARAMS,
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '别名块不参与采样周期调度：展平阶段消除，输出周期与配对 Goto 输入源一致',
  },
  codegen: {
    enabled: false,
    role: 'alias',
  },
  computeKernel: 'from: 输出配对 Goto 的输入源，展平时重连为直接边',
};

/**
 * Observer（观测器）：单输入采样块，不参与计算、不生成代码。
 * 只有连到 `u` 的信号会被登记为观测曲线：`name` 定义观测名称，
 * `group` 用于结果展示页的分组选择。
 */
export const OBSERVER_SPEC: BlockSpec = {
  id: 'Observer',
  displayName: '观测器',
  kind: 'observer',
  ports: [{ name: 'u', direction: 'in', type: 'real' }],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Observer 参数',
    type: 'object',
    properties: {
      name: {
        title: '观测名称',
        description: '在结果展示中显示的名称；缺省取块 ID',
        type: 'string',
      },
      group: {
        title: '分组',
        description: '结果展示页按分组选择观测信号；缺省为「默认」',
        type: 'string',
      },
    },
    required: [],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '观测器只采样输入信号，不参与计算与采样节拍调度',
  },
  codegen: {
    enabled: false,
    role: 'observer-probe',
  },
  computeKernel: 'observer: 记录连到 u 端口的信号，不进入计算图',
};

/** 信号变量名属性（Signal Write / Signal Read 共用） */
const SIGNAL_VARIABLE_PROPERTY: JsonSchema = {
  title: '变量名',
  description: '同一 Signal Write / Signal Read 按名称配对；标识符格式，全局作用域',
  type: 'string',
  minLength: 1,
  pattern: PARAM_IDENT_PATTERN,
};

/**
 * Signal Write：把输入信号写入信号变量（离散域采样存储）。
 * 块参数定义变量：name / dtype（组件代码生成必填）/ x0；同一变量仅允许一个写者。
 * 同一次离散采样内先读取（旧值）后写入（拍末统一提交）；输入为常值源时仅 init 写一次。
 */
export const SIGNAL_WRITE_SPEC: BlockSpec = {
  id: 'SignalWrite',
  displayName: 'Signal Write',
  kind: 'signal-store',
  ports: [{ name: 'u', direction: 'in', type: 'real' }],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Signal Write 参数',
    type: 'object',
    properties: {
      name: SIGNAL_VARIABLE_PROPERTY,
      dtype: {
        ...DTYPE_PROPERTY,
        description: '变量数据类型；组件代码生成必填，仿真缺省按输入类型推定/float64',
      },
      x0: {
        ...SCALAR_INITIAL_STATE_PROPERTY,
        title: '变量初值',
        description: '变量初值（数值或全局参数标识符）；输入为纯常值源时由常值充当初值并忽略 x0',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '变量继承 Signal Write 输入的离散采样周期；仅离散域可用，禁止连续动态输入',
  },
  codegen: {
    enabled: true,
    role: 'signal-store-write',
    template: '/* 拍末统一提交到信号变量存储结构体 */',
  },
  computeKernel: 'signal-write: var[k+1] = u[k]，本拍所有读取取旧值，拍末统一写回',
};

/**
 * Signal Read：读取信号变量（离散域采样存储的旧值）。
 * 同一次离散采样中总是先读取后写入；缺少对应 Signal Write 时输出 0 并给 warning。
 */
export const SIGNAL_READ_SPEC: BlockSpec = {
  id: 'SignalRead',
  displayName: 'Signal Read',
  kind: 'signal-store',
  ports: [{ name: 'y', direction: 'out', type: 'real' }],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Signal Read 参数',
    type: 'object',
    properties: {
      name: SIGNAL_VARIABLE_PROPERTY,
    },
    required: ['name'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '输出取变量存储值，离散域信号；无写者时为常量 0（类型由上下文确定）',
  },
  codegen: {
    enabled: true,
    role: 'signal-store-read',
    template: '/* 读取信号变量存储结构体的当前已提交值（本拍旧值） */',
  },
  computeKernel: 'signal-read: y[k] = var[k]（本拍写回前读取）',
};

/**
 * 类型指定块（TypeSpec）：单入单出，编译期恒等断言。
 * 输入与输出信号网的类型都必须等于 params.type；不改变数值、不生成运行时代码。
 */
export const TYPESPEC_SPEC: BlockSpec = {
  id: 'TypeSpec',
  displayName: '类型指定',
  kind: 'typespec',
  ports: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: '类型指定参数',
    type: 'object',
    properties: {
      type: TYPESPEC_TYPE_PROPERTY,
    },
    required: ['type'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '无状态编译期类型约束：输出周期与输入源一致',
  },
  codegen: {
    enabled: true,
    role: 'type-assert',
    template: '/* 编译期类型断言：两侧信号网必须为 params.type，不产生运行时代码 */',
  },
  computeKernel: 'typespec: y = u（类型断言，不改变数值）',
};

/**
 * 类型转换块（Convert）：输入任意标量类型，输出固定为 params.to。
 * 运行时显式值转换：转 bool 按真值；浮点转整数向零截断并饱和；整数转整数饱和；
 * 整/布尔转浮点按 C 规则；float64→float32 就近偶数舍入。
 */
export const CONVERT_SPEC: BlockSpec = {
  id: 'Convert',
  displayName: '类型转换',
  kind: 'convert',
  ports: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: '类型转换参数',
    type: 'object',
    properties: {
      to: CONVERT_TO_PROPERTY,
    },
    required: ['to'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '无状态值转换：输出周期与输入源一致',
  },
  codegen: {
    enabled: true,
    role: 'type-convert',
    template: 'y = convert_<from>_<to>(u) /* 饱和/截断转换 */',
  },
  computeKernel: 'convert: y = convert(u, to)，溢出饱和、浮点转整数向零截断',
};

/** 类型系统相关块（不出现在普通块库，由隐藏注册表解析；供组件代码生成使用） */
export const CODEGEN_TYPE_SPEC_LIST: readonly BlockSpec[] = Object.freeze([
  TYPESPEC_SPEC,
  CONVERT_SPEC,
]);

/** 冻结的八类普通块定义数组（注册表单例的唯一数据源） */
export const BLOCK_SPEC_LIST: readonly BlockSpec[] = Object.freeze([
  INTEGRATOR_SPEC,
  ZOH_SPEC,
  UNIT_DELAY_SPEC,
  COMPUTE_SPEC,
  CONSTANT_SPEC,
  OBSERVER_SPEC,
  GOTO_SPEC,
  FROM_SPEC,
  SIGNAL_WRITE_SPEC,
  SIGNAL_READ_SPEC,
]);

export const BLOCK_SPEC_IDS: readonly string[] = Object.freeze(
  BLOCK_SPEC_LIST.map((spec) => spec.id),
);

/** 按 ID 索引的只读视图 */
export const BLOCK_SPECS: Readonly<Record<string, BlockSpec>> = Object.freeze(
  Object.fromEntries(BLOCK_SPEC_LIST.map((spec) => [spec.id, spec])),
);

/** 用 BlockSpec.params 的 JSON Schema 校验块参数；纯函数，错误带 JSON Pointer 路径 */
export function validateBlockParams(
  spec: BlockSpec,
  params: Record<string, unknown>,
): SchemaCheckResult {
  return checkJsonSchema(spec.params, params);
}

/** 深度扫描任意对象，返回所有几何/颜色键的 JSON Pointer 风格路径（I1 自检） */
export function findGeometryColorKeys(value: unknown, path = ''): string[] {
  const found: string[] = [];
  const forbidden = new Set<string>(GEOMETRY_COLOR_KEYS);
  const visit = (node: unknown, current: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${current}/${i}`));
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    for (const [key, child] of Object.entries(node)) {
      const next = `${current}/${key}`;
      if (forbidden.has(key)) found.push(next);
      visit(child, next);
    }
  };
  visit(value, path);
  return found;
}

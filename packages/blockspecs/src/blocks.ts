/**
 * 四类块的 BlockSpec 语义契约（T01 / W1）。
 *
 * 严格 I1：BlockSpec 只描述端口签名、参数 Schema、状态属性、采样周期约束与
 * 代码生成标志；**不含 x/y/w/h/style/color 或任何几何/颜色字段**。
 * 几何与外观完全由 ModelDocument.view / ViewDescriptor 提供。
 */
import type { BlockSpec, JsonSchema } from '@ode/contracts';
import { checkJsonSchema, type SchemaCheckResult } from './jsonSchema';

/** I1 禁止出现在任何 BlockSpec 深层对象键上的几何/颜色字段 */
export const GEOMETRY_COLOR_KEYS = ['x', 'y', 'w', 'h', 'style', 'color'] as const;
export type GeometryColorKey = (typeof GEOMETRY_COLOR_KEYS)[number];

/** 采样周期约束的统一表述（T05 的 E_RATE 校验口径） */
export const SAMPLE_PERIOD_CONSTRAINT =
  'T_min = k_min*h; T_i = m_i*T_min (m_i 正整数); k_i = T_i/h = m_i*k_min; n mod k_i == 0 到期';

/** ts 可为显式正周期，或字符串 "default" 由输入周期 gcd 推断（无离散输入回退 T_min） */
const TS_PROPERTY: JsonSchema = {
  title: '采样周期',
  description: '显式正周期 T_i 或 "default"（由输入周期 gcd 推断，无离散输入回退 T_min）',
  oneOf: [
    { title: '指定周期', type: 'number', exclusiveMinimum: 0 },
    { title: '使用 default', enum: ['default'] },
  ],
  default: 'default',
};

const INITIAL_STATE_PROPERTY: JsonSchema = {
  title: '状态初值',
  type: 'number',
  default: 0,
};

/** Integrator (1/s)：入 dx/dt、出 x，1 个连续状态；仅仿真侧，不生成目标代码 */
export const INTEGRATOR_SPEC: BlockSpec = {
  id: 'Integrator',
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
 * Compute：受限函数体的无状态执行器。
 * 实际端口由函数体签名（params.inputs / params.outputs）导出；
 * 这里给出画布与校验用的默认端口签名，UI 不得自行发明端口名。
 */
export const COMPUTE_SPEC: BlockSpec = {
  id: 'Compute',
  kind: 'compute',
  ports: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Compute 参数',
    type: 'object',
    properties: {
      body: {
        title: '受限函数体',
        description: '只允许字面量、编译器常量、输入端口、局部临时变量与注册算子',
        type: 'string',
        minLength: 1,
      },
      inputs: {
        title: '输入端口名（可调量必须在此声明）',
        type: 'array',
        items: { type: 'string', minLength: 1 },
        default: ['u'],
      },
      outputs: {
        title: '输出端口名',
        type: 'array',
        items: { type: 'string', minLength: 1 },
        default: ['y'],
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
  computeKernel: 'stateless-function-body: y = f(inputs), 内部只含编译器常量',
};

/** 冻结的四类块定义数组（注册表单例的唯一数据源） */
export const BLOCK_SPEC_LIST: readonly BlockSpec[] = Object.freeze([
  INTEGRATOR_SPEC,
  ZOH_SPEC,
  UNIT_DELAY_SPEC,
  COMPUTE_SPEC,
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

/**
 * BlockSpec / FunctionSpec 注册表契约（T01 实现，T10/T13 只读消费）。
 * BlockSpec 是语义契约，刻意不含任何 x/y/w/h/style/color 等几何或颜色字段（I1）。
 */
import type { BlockType, DataType, ValueType } from './constants';
import type { JsonSchema } from './model';

export type PortDirection = 'in' | 'out';

export interface PortSpec {
  name: string;
  direction: PortDirection;
  type: ValueType;
  dimension?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
  /** 元素标量数据类型；缺省由上下文推定 */
  dtype?: DataType;
  /** 仅自动生成的使能输入端口带 role: 'enable' */
  role?: 'enable';
}

export interface SamplePeriodRule {
  /** 该块是否带采样周期参数 */
  required: boolean;
  /** 允许取 "default" 由输入周期推断 */
  defaultAllowed: boolean;
  /** 约束说明：T_i = m_i*T_min，T_min = k_min*h */
  constraint: string;
}

export interface CodegenRule {
  enabled: boolean;
  /** 目标侧角色：如 zoh-latch / unitdelay-state / slot-assignment */
  role?: string;
  template?: string;
}

/** 语义契约：类型 ID、端口签名、参数 schema、是否状态元件、采样周期约束、代码生成标志 */
export interface BlockSpec {
  id: BlockType | (string & {});
  /** UI 显示名（例如 Integrator → ∫、Compute → func）；缺省显示 id */
  displayName?: string;
  kind:
    | 'state'
    | 'compute'
    | 'constant'
    | 'alias'
    | 'observer'
    | 'subsystem'
    | 'port-label'
    | 'typespec'
    | 'convert'
    | 'signal-store';
  ports: PortSpec[];
  params: JsonSchema;
  isStateElement: boolean;
  stateCount?: number;
  samplePeriod?: SamplePeriodRule;
  codegen: CodegenRule;
  /** 计算内核标识（描述，不是实现） */
  computeKernel?: string;
}

export interface FunctionParam {
  name: string;
  type: ValueType;
  dimension?: number;
}

export interface FunctionSignature {
  params: FunctionParam[];
  returns: ValueType;
  /** 与 codegenTemplate 的占位参数个数一致（T01 完整性自检） */
  arity: number;
}

export interface NumericTypeRule {
  input: ValueType;
  output: ValueType;
  promotion?: string;
  overflow?: 'sat' | 'wrap' | 'ieee';
}

/** 单一来源：ID、签名、纯函数 eval、代码生成模板、数值类型规则 */
export interface FunctionSpec {
  id: string;
  signature: FunctionSignature;
  /** 纯函数实现；不得读取全局状态 */
  eval: (...args: number[]) => number;
  /** C99 模板，占位参数个数须等于 signature.arity */
  codegenTemplate: string;
  numericRules: NumericTypeRule;
}

/** 只读注册表接口：T02 用 mock 注入，不依赖 T01 实现 */
export interface BlockRegistry {
  readonly specs: Readonly<Record<string, BlockSpec>>;
  get(id: string): BlockSpec | undefined;
  has(id: string): boolean;
  list(): readonly BlockSpec[];
}

export interface FunctionRegistry {
  readonly specs: Readonly<Record<string, FunctionSpec>>;
  get(id: string): FunctionSpec | undefined;
  has(id: string): boolean;
  list(): readonly FunctionSpec[];
}

/** 编译器阶段统一注入的注册表集合 */
export interface CompilerRegistry {
  blocks: BlockRegistry;
  functions: FunctionRegistry;
}

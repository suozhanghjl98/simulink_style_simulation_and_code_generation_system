/**
 * 数据类型规则（组件代码生成与整模型类型化仿真共用）。
 *
 * 9 种标量类型的取值范围判断、算子操作数的类型合并（join）与结果类型规则；
 * 组件代码生成（runtime/codegen/component/infer.ts）与仿真编译
 * （packages/compiler/src/simTypes.ts）共用同一套规则，保证同一模型在
 * 仿真与生成代码中的类型判定一致。纯函数、无全局状态。
 */
import type { DataType, FloatDataType, IntDataType } from '@ode/contracts';
import { DATA_TYPES } from '@ode/contracts';

export type MaybeType = DataType | 'unknown' | 'untypedInt' | 'untypedFloat';

/** 缺省字面量类型（未配置 config.codegen.defaultInt/defaultFloat 时） */
export const DEFAULT_INT_TYPE: IntDataType = 'int32';
export const DEFAULT_FLOAT_TYPE: FloatDataType = 'float64';

export interface DefaultTypes {
  int: IntDataType;
  float: FloatDataType;
}

/** 从 codegen 配置解析缺省字面量类型（非法值回退缺省；配置合法性由调用方另行诊断） */
export function resolveDefaultTypes(
  config?: { defaultInt?: IntDataType; defaultFloat?: FloatDataType } | undefined,
): DefaultTypes {
  const int = typeof config?.defaultInt === 'string' && isIntType(config.defaultInt as DataType)
    ? (config.defaultInt as IntDataType)
    : DEFAULT_INT_TYPE;
  const float =
    config?.defaultFloat === 'float32' || config?.defaultFloat === 'float64'
      ? config.defaultFloat
      : DEFAULT_FLOAT_TYPE;
  return { int, float };
}

/**
 * 把 dtype 选择值解析为具体数据类型：
 *  - 9 种具体类型原样返回；
 *  - `defaultFloat` → defaults.float，`defaultInt` → defaults.int；
 *  - 其余返回 undefined（非法）。
 */
export function resolveDtypeChoice(raw: unknown, defaults: DefaultTypes): DataType | undefined {
  if (typeof raw !== 'string') return undefined;
  if ((DATA_TYPES as readonly string[]).includes(raw)) return raw as DataType;
  if (raw === 'defaultFloat') return defaults.float;
  if (raw === 'defaultInt') return defaults.int;
  return undefined;
}

export interface TypeCandidate {
  type: MaybeType;
  literal?: number;
}

export interface TypeRuleError {
  kind: 'conflict' | 'unsupported' | 'unresolved';
  message: string;
}

export interface OperatorRuleResult {
  type: MaybeType;
  unified?: { type: MaybeType; indices: number[] };
  free?: number[];
  literal?: number;
  error?: TypeRuleError;
}

/** float32 可表示的最大有限值（FLT_MAX ≈ 3.402823466e+38） */
export const FLOAT32_MAX = 3.4028234663852886e38;

const INT_RANGE: Partial<Record<DataType, readonly [number, number]>> = {
  int8: [-128, 127],
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
  uint8: [0, 255],
  uint16: [0, 65535],
  uint32: [0, 4294967295],
};

export function isFloatType(type: DataType): boolean {
  return type === 'float32' || type === 'float64';
}

export function isIntType(type: DataType): boolean {
  return INT_RANGE[type] !== undefined;
}

export function isNumericType(type: DataType): boolean {
  return type !== 'bool';
}

export function isSignedInt(type: DataType): boolean {
  return type === 'int8' || type === 'int16' || type === 'int32';
}

export function intRange(type: DataType): readonly [number, number] | undefined {
  return INT_RANGE[type];
}

/** 数值是否可用指定类型精确/有限表示（用于常量和字面量适配检查） */
export function valueFits(value: number, type: DataType): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (type === 'bool') return value === 0 || value === 1;
  if (isIntType(type)) {
    const range = INT_RANGE[type]!;
    return Number.isInteger(value) && value >= range[0] && value <= range[1];
  }
  if (type === 'float32') return Math.abs(value) <= FLOAT32_MAX && Number.isFinite(Math.fround(value));
  return true;
}

export function isConcreteType(type: MaybeType): type is DataType {
  return type !== 'unknown' && type !== 'untypedInt' && type !== 'untypedFloat';
}

export function untypedOf(value: number): MaybeType {
  return Number.isInteger(value) ? 'untypedInt' : 'untypedFloat';
}

const COMPARE_OPS = new Set(['eq', 'ne', 'lt', 'le', 'gt', 'ge']);
const FLOAT_UNARY = new Set(['sin', 'cos', 'tan', 'atan', 'sqrt', 'exp', 'log', 'tanh']);
const FLOAT_BINARY = new Set(['atan2', 'pow', 'floordiv', 'mod']);
const ARITH = new Set(['add', 'sub', 'mul', 'div', 'gain']);
const NUMERIC_UNARY = new Set(['neg', 'abs', 'sign']);
const SAT_OPS = new Set(['sat', 'clamp']);
const MINMAX = new Set(['min', 'max']);

/** 操作数类型合并：确定操作数共同的类型（字面量按值适配、未定类型按占位） */
export function joinArgs(
  args: readonly TypeCandidate[],
  op: string,
  options: { numeric?: boolean; requireFloat?: boolean } = {},
): OperatorRuleResult {
  let concrete: DataType | undefined;
  let hasUntypedInt = false;
  let hasUntypedFloat = false;
  const literals: number[] = [];
  let anyUntypedNonLiteral = false;
  for (const arg of args) {
    if (arg.type === 'unknown') return { type: 'unknown' };
    if (isConcreteType(arg.type)) {
      if (concrete !== undefined && concrete !== arg.type) {
        return {
          type: 'unknown',
          error: {
            kind: 'conflict',
            message: `算子 ${op} 的操作数类型不一致：${concrete} 与 ${arg.type}（跨类型需插入 Convert 块）`,
          },
        };
      }
      concrete = arg.type;
      if (arg.literal !== undefined) literals.push(arg.literal);
    } else if (arg.type === 'untypedInt') {
      hasUntypedInt = true;
      if (arg.literal !== undefined) literals.push(arg.literal);
      else anyUntypedNonLiteral = true;
    } else {
      hasUntypedFloat = true;
      if (arg.literal !== undefined) literals.push(arg.literal);
      else anyUntypedNonLiteral = true;
    }
  }
  if (concrete !== undefined) {
    if (options.numeric && concrete === 'bool') {
      return {
        type: 'unknown',
        error: { kind: 'unsupported', message: `算子 ${op} 不支持 bool 操作数` },
      };
    }
    if (options.requireFloat && !isFloatType(concrete)) {
      return {
        type: 'unknown',
        error: {
          kind: 'unsupported',
          message: `算子 ${op} 只支持 float32/float64，实际操作数类型为 ${concrete}`,
        },
      };
    }
    for (const value of literals) {
      if (!valueFits(value, concrete)) {
        return {
          type: 'unknown',
          error: {
            kind: 'conflict',
            message: `字面量 ${String(value)} 不能适配为 ${concrete}`,
          },
        };
      }
    }
    if (hasUntypedFloat && !isFloatType(concrete)) {
      return {
        type: 'unknown',
        error: {
          kind: 'conflict',
          message: `浮点字面量/表达式不能适配为整数类型 ${concrete}（需使用 Convert 块）`,
        },
      };
    }
    if (concrete === 'bool' && (hasUntypedInt || hasUntypedFloat) && anyUntypedNonLiteral) {
      return {
        type: 'unknown',
        error: {
          kind: 'conflict',
          message: `数值表达式不能隐式适配为 bool（需使用 Convert 块）`,
        },
      };
    }
    return { type: concrete };
  }
  if (options.requireFloat) return { type: 'untypedFloat' };
  if (hasUntypedFloat) return { type: 'untypedFloat' };
  if (hasUntypedInt || literals.length > 0) return { type: 'untypedInt' };
  return { type: 'untypedInt' };
}

/**
 * 单个算子调用的类型规则：输入各操作数的候选类型，输出结果类型与统一约束。
 * 返回 undefined 表示该算子没有类型规则（未注册算子）。
 */
export function operatorTypeRule(
  op: string,
  args: readonly TypeCandidate[],
): OperatorRuleResult | undefined {
  if (COMPARE_OPS.has(op)) {
    const joined = joinArgs(args, op);
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return {
      type: 'bool',
      unified: { type: joined.type, indices: [0, 1] },
      error: undefined,
    };
  }
  if (op === 'not') {
    return { type: 'bool', free: [0] };
  }
  if (op === 'and' || op === 'or') {
    const joined = joinArgs(args, op);
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return { type: joined.type, unified: { type: joined.type, indices: [0, 1] } };
  }
  if (op === 'mux') {
    const joined = joinArgs([args[1]!, args[2]!], op);
    if (joined.error) return joined;
    return {
      type: joined.type,
      unified: { type: joined.type, indices: [1, 2] },
      free: [0],
    };
  }
  if (op === 'demux') {
    const x = args[0]!;
    return {
      type: x.type,
      unified: { type: x.type, indices: [0] },
      free: [1],
    };
  }
  if (FLOAT_UNARY.has(op) || FLOAT_BINARY.has(op)) {
    const joined = joinArgs(args, op, { requireFloat: true });
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return {
      type: joined.type,
      unified: { type: joined.type, indices: args.map((_, i) => i) },
    };
  }
  if (ARITH.has(op) || MINMAX.has(op)) {
    const joined = joinArgs(args, op, { numeric: true });
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return {
      type: joined.type,
      unified: { type: joined.type, indices: args.map((_, i) => i) },
    };
  }
  if (NUMERIC_UNARY.has(op)) {
    const joined = joinArgs(args, op, { numeric: true });
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return { type: joined.type, unified: { type: joined.type, indices: [0] } };
  }
  if (SAT_OPS.has(op)) {
    const joined = joinArgs(args, op, { numeric: true });
    if (joined.error) return joined;
    if (joined.type === 'unknown') return { type: 'unknown' };
    return {
      type: joined.type,
      unified: { type: joined.type, indices: [0, 1, 2] },
    };
  }
  if (op === 'identity') {
    const arg = args[0]!;
    if (arg.type === 'unknown') return { type: 'unknown' };
    return { type: arg.type, unified: { type: arg.type, indices: [0] }, literal: arg.literal };
  }
  return undefined;
}

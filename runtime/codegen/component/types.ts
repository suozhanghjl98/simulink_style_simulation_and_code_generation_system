/**
 * 组件代码生成（子模块 → C99）的类型基础：9 种标量数据类型、C 类型映射、
 * 字面量格式化与取值范围检查。纯函数、无全局可变状态。
 */
import type { CodegenConfig, DataType, FloatDataType, IntDataType } from '../../../packages/contracts/src/index';
import { DATA_TYPES } from '../../../packages/contracts/src/index';

export const DEFAULT_INT_TYPE: IntDataType = 'int32';
export const DEFAULT_FLOAT_TYPE: FloatDataType = 'float64';

export const C_TYPE: Readonly<Record<DataType, string>> = Object.freeze({
  bool: 'bool',
  int8: 'int8_t',
  int16: 'int16_t',
  int32: 'int32_t',
  uint8: 'uint8_t',
  uint16: 'uint16_t',
  uint32: 'uint32_t',
  float32: 'float',
  float64: 'double',
});

const INT_RANGE: Partial<Record<DataType, readonly [number, number]>> = {
  int8: [-128, 127],
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
  uint8: [0, 255],
  uint16: [0, 65535],
  uint32: [0, 4294967295],
};

/** float32 可表示的最大有限值（FLT_MAX ≈ 3.402823466e+38） */
export const FLOAT32_MAX = 3.4028234663852886e38;

export function isDataType(value: unknown): value is DataType {
  return typeof value === 'string' && (DATA_TYPES as readonly string[]).includes(value);
}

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

function floatText(value: number, type: 'float32' | 'float64'): string {
  if (!Number.isFinite(value)) {
    throw new Error(`非常数浮点字面量无法生成 C：${String(value)}`);
  }
  let text = Object.is(value, -0) ? '-0' : String(value);
  if (/[eE]/.test(text)) {
    // 1e-7 → 1.0e-7 / 1.0e-7f，保持 C 浮点字面量形态
    const [mantissa, exponent] = text.split(/[eE]/);
    if (!/[.]/.test(mantissa!)) text = `${mantissa}.0e${exponent}`;
  } else if (!/[.]/.test(text)) {
    text = `${text}.0`;
  }
  return type === 'float32' ? `${text}f` : text;
}

/** 按目标类型格式化 C 字面量（常量、初值、零值填充共用） */
export function formatLiteral(value: number, type: DataType): string {
  if (type === 'bool') return value !== 0 ? 'true' : 'false';
  if (type === 'float32') return floatText(value, 'float32');
  if (type === 'float64') return floatText(value, 'float64');
  if (!valueFits(value, type)) {
    throw new Error(`数值 ${String(value)} 超出 ${type} 范围`);
  }
  const suffix = isSignedInt(type) ? '' : 'u';
  return `((${C_TYPE[type]})${String(value)}${suffix})`;
}

/** 该类型的零值 C 表达式 */
export function zeroLiteral(type: DataType): string {
  return formatLiteral(0, type);
}

export interface DefaultTypes {
  int: IntDataType;
  float: FloatDataType;
}

/** 从 codegen 配置解析缺省字面量类型（非法值由调用方提前诊断） */
export function resolveDefaultTypes(config: Partial<CodegenConfig> | undefined): DefaultTypes {
  const int = isIntType(config?.defaultInt as DataType)
    ? (config!.defaultInt as IntDataType)
    : DEFAULT_INT_TYPE;
  const float =
    config?.defaultFloat === 'float32' || config?.defaultFloat === 'float64'
      ? config.defaultFloat
      : DEFAULT_FLOAT_TYPE;
  return { int, float };
}

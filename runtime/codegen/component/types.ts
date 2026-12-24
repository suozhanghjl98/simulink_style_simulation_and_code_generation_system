/**
 * 组件代码生成（子模块 → C99）的类型基础：9 种标量数据类型、C 类型映射、
 * 字面量格式化与取值范围检查。纯函数、无全局可变状态。
 */
import type { DataType } from '../../../packages/contracts/src/index';
import { DATA_TYPES } from '../../../packages/contracts/src/index';
import {
  DEFAULT_FLOAT_TYPE,
  DEFAULT_INT_TYPE,
  FLOAT32_MAX,
  intRange,
  isFloatType,
  isIntType,
  isNumericType,
  isSignedInt,
  resolveDefaultTypes,
  valueFits,
  type DefaultTypes,
} from '../../../packages/compiler/src/typeRules';

export {
  DEFAULT_FLOAT_TYPE,
  DEFAULT_INT_TYPE,
  FLOAT32_MAX,
  intRange,
  isFloatType,
  isIntType,
  isNumericType,
  isSignedInt,
  resolveDefaultTypes,
  valueFits,
  type DefaultTypes,
};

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

export function isDataType(value: unknown): value is DataType {
  return typeof value === 'string' && (DATA_TYPES as readonly string[]).includes(value);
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

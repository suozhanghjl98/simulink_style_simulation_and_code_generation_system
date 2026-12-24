/**
 * 运算符符号 → FunctionSpec.id 映射表单测。
 * 重点锁定 ODEPy 位运算映射与 legacy python-subset 的 '^' -> pow 并存。
 */
import { describe, expect, it } from 'vitest';
import { functionRegistry } from '../../../blockspecs/src/index';
import {
  BINARY_OPERATOR_IDS,
  resolveBinaryOperatorId,
  resolveUnaryOperatorId,
  UNARY_OPERATOR_IDS,
} from './operators';

describe('operators：位运算映射与 legacy 幂运算并存', () => {
  it('一元 ~ 映射到 bnot，二元位运算映射到注册算子', () => {
    expect(UNARY_OPERATOR_IDS['~']).toEqual(['bnot']);
    expect(BINARY_OPERATOR_IDS['&']).toEqual(['band']);
    expect(BINARY_OPERATOR_IDS['|']).toEqual(['bor']);
    expect(BINARY_OPERATOR_IDS['xor']).toEqual(['bxor']);
    expect(BINARY_OPERATOR_IDS['<<']).toEqual(['shl']);
    expect(BINARY_OPERATOR_IDS['>>']).toEqual(['shr']);
    expect(resolveUnaryOperatorId('~', functionRegistry)).toBe('bnot');
    expect(resolveBinaryOperatorId('&', functionRegistry)).toBe('band');
    expect(resolveBinaryOperatorId('|', functionRegistry)).toBe('bor');
    expect(resolveBinaryOperatorId('xor', functionRegistry)).toBe('bxor');
    expect(resolveBinaryOperatorId('<<', functionRegistry)).toBe('shl');
    expect(resolveBinaryOperatorId('>>', functionRegistry)).toBe('shr');
  });

  it('legacy ^ 与 ** 仍映射到 pow，不受位运算扩展影响', () => {
    expect(BINARY_OPERATOR_IDS['^']).toEqual(['pow', 'power']);
    expect(BINARY_OPERATOR_IDS['**']).toEqual(['pow', 'power']);
    expect(resolveBinaryOperatorId('^', functionRegistry)).toBe('pow');
    expect(resolveBinaryOperatorId('**', functionRegistry)).toBe('pow');
    expect(functionRegistry.get('pow')!.eval(2, 3)).toBe(8);
  });
});

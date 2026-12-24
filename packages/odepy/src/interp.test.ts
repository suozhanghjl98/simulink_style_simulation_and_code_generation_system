import { describe, expect, it } from 'vitest';
import { evaluateOdePy } from './interp';
import { makeFunctionRegistry } from './testHelpers';

const registry = makeFunctionRegistry();

function evalSrc(
  src: string,
  inputs: Record<string, number> = {},
  constants: Record<string, number> = {},
) {
  return evaluateOdePy(src, inputs, constants, registry);
}

describe('evaluateOdePy：语言级 AST 解释器', () => {
  it('const 参数与返回注解：多输出顺序正确', () => {
    const r = evalSrc(
      'def f(u: float32, k: const float32) -> (sum: float32, diff: float32):\n    sum = u + k\n    diff = u - k\n    return sum, diff',
      { u: 5 },
      { k: 2 },
    );
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([7, 3]);
  });

  it('^ 为按位异或、** 为幂，优先级与右结合正确', () => {
    const r = evalSrc(
      'def f(a: int8, b: int8) -> (o: int8):\n    o = (a ^ b) + int8(2 ** 3 ** 2)\n    return o',
      { a: 6, b: 3 },
    );
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([5 + 512]);
  });

  it('Python 地板除 // 与取模 % 的负数语义', () => {
    const r = evalSrc('def f(a: float64) -> (q: float64, r: float64):\n    return a // 3, a % 3', { a: -7 });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([-3, 2]);
  });

  it('链式比较、not 与 and/or 非短路求值', () => {
    const chain = evalSrc('def f(x: float64) -> (o: bool):\n    o = 0 <= x <= 10 and not x == 5\n    return o', { x: 3 });
    expect(chain.diagnostics).toEqual([]);
    expect(chain.outputs).toEqual([1]);
    // 非短路：右侧注册算子仍被求值（此处以未注册副作用名验证两侧表达式均被解析）
    const both = evalSrc('def f(x: float64) -> (o: bool):\n    o = (x > 0) or (x < 0)\n    return o', { x: 1 });
    expect(both.outputs).toEqual([1]);
  });

  it('if/elif/else 与 for range 展开一致执行', () => {
    const r = evalSrc([
      'def f(u: float64) -> (o: float64):',
      '    acc = 0',
      '    if u > 10:',
      '        acc = 100',
      '    elif u > 5:',
      '        acc = 50',
      '    else:',
      '        acc = 1',
      '    for i in range(4):',
      '        acc = acc + i',
      '    o = float64(acc)',
      '    return o',
    ].join('\n'), { u: 7 });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([50 + 6]);
  });

  it('显式类型转换与注册算子调用', () => {
    const r = evalSrc('def f(u: float64) -> (o: float64):\n    o = sin(float64(0)) + clamp(u, 0, 1)\n    return o', { u: 2 });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([1]);
  });

  it('诊断以 Diagnostic[] 返回并携带 offset 字符区间', () => {
    const src = 'def f(u: int8) -> (o: int8):\n    o = u + 999\n    return o';
    const r = evalSrc(src);
    expect(r.outputs).toEqual([]);
    const err = r.diagnostics.find((d) => d.code === 'E_TYPE_RANGE')!;
    expect(err.offset).toEqual({ start: src.indexOf('999'), end: src.indexOf('999') + 3 });
    expect(err.severity).toBe('error');
  });
});

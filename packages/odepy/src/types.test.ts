import { describe, expect, it } from 'vitest';
import { parseBodyForLanguage } from './dispatch';
import { makeCtx } from './testHelpers';

function parse(src: string, constants: Record<string, number> = {}) {
  return parseBodyForLanguage(src, 'odepy', makeCtx({ constants }));
}

describe('类型检查、字面量适配、pragma 与禁用结构', () => {
  it('禁止隐式跨精度提升（E_TYPE_CONFLICT）但允许字面量适配', () => {
    const ok = parse('def f(u: float32) -> (o: float32):\n    o = u + 1\n    return o');
    expect(ok.violations).toEqual([]);
    const bad = parse([
      'def f(a: float32, b: float64) -> (o: float64):',
      '    o = a + b',
      '    return o',
    ].join('\n'));
    expect(bad.violations.some((v) => String(v.code) === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('字面量超范围报 E_TYPE_RANGE 且带 offset', () => {
    const src = 'def f(u: int8) -> (o: int8):\n    o = u + 200\n    return o';
    const parsed = parse(src);
    const range = parsed.violations.find((v) => String(v.code) === 'E_TYPE_RANGE');
    expect(range).toBeDefined();
    expect(src.slice(range!.start, range!.end)).toBe('200');
  });

  it('const 参数须存在于 constants，否则报 E_COMPUTE_STATE / E_BODY_OPERATOR', () => {
    const bad = parse('def f(u: float32, k: const float32) -> (o: float32):\n    o = u * k\n    return o');
    expect(bad.violations.some((v) => v.code === 'E_COMPUTE_STATE' || v.code === 'E_BODY_OPERATOR')).toBe(true);
    const ok = parse('def f(u: float32, k: const float32) -> (o: float32):\n    o = u * k\n    return o', { k: 2.5 });
    expect(ok.violations).toEqual([]);
  });

  it('禁止对输入端口或 const 参数赋值', () => {
    const src = 'def f(u: float32, k: const float32) -> (o: float32):\n    u = 1\n    k = 2\n    o = u\n    return o';
    const parsed = parse(src, { k: 1 });
    expect(parsed.violations.filter((v) => v.code === 'E_COMPUTE_STATE')).toHaveLength(2);
  });

  it('比较返回 bool，逻辑运算要求 bool 操作数', () => {
    const ok = parse('def f(u: float32) -> (o: bool):\n    o = u > 0 and not (u == 1)\n    return o');
    expect(ok.violations).toEqual([]);
    const bad = parse('def f(u: float32) -> (o: bool):\n    o = u and 1\n    return o');
    expect(bad.violations.some((v) => String(v.code) === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('算术运算符号口径：^ 为按位异或，需整型；幂用 **', () => {
    const ok = parse('def f(u: int8, v: int8) -> (o: int8):\n    o = (u ^ v) + int8(2 ** 3)\n    return o');
    expect(ok.violations).toEqual([]);
    const bad = parse('def f(u: float32, v: float32) -> (o: float32):\n    o = u ^ v\n    return o');
    expect(bad.violations.some((v) => v.code === 'E_BODY_OPERATOR')).toBe(true);
  });

  it('除法 / 仅用于浮点，整除 // 与取模 % 可用于整型', () => {
    const bad = parse('def f(u: int8) -> (o: int8):\n    o = u / 2\n    return o');
    expect(bad.violations.some((v) => String(v.code) === 'E_TYPE_CONFLICT')).toBe(true);
    const ok = parse('def f(u: int8) -> (o: int8):\n    o = u // 2 + u % 2\n    return o');
    expect(ok.violations).toEqual([]);
  });

  it('pragma overflow wrap|sat 合法并记录，非法 pragma 报 E_BODY_SYNTAX', () => {
    const ok = parse('#pragma overflow sat\ndef f(u: int8) -> (o: int8):\n    o = u + 1\n    return o');
    expect(ok.violations).toEqual([]);
    const bad = parse('#pragma overflow clamp\ndef f(u: int8) -> (o: int8):\n    o = u + 1\n    return o');
    expect(bad.violations.some((v) => v.code === 'E_BODY_SYNTAX' && v.message.includes('overflow'))).toBe(true);
  });

  it('注册算子签名校验：元数错误报 E_BODY_OPERATOR，未注册算子报 E_BODY_OPERATOR', () => {
    const arity = parse('def f(u: float64) -> (o: float64):\n    o = atan2(u)\n    return o');
    expect(arity.violations.some((v) => v.code === 'E_BODY_OPERATOR')).toBe(true);
    const unknown = parse('def f(u: float64) -> (o: float64):\n    o = mystery(u)\n    return o');
    expect(unknown.violations.some((v) => v.code === 'E_BODY_OPERATOR')).toBe(true);
  });

  it('保留字拦截持久变量、递归、while、lambda、import、I/O 与隐式时间访问', () => {
    const src = [
      'def f(u: float64) -> (o: float64):',
      '    static x = 0',
      '    while u > 0:',
      '        u = u - 1',
      '    g = lambda a: a',
      '    import os',
      '    y = print(u)',
      '    o = time + f(u)',
      '    return o',
    ].join('\n');
    const parsed = parse(src);
    const state = parsed.violations.filter((v) => v.code === 'E_COMPUTE_STATE');
    expect(state.length).toBeGreaterThanOrEqual(6);
    expect(state.some((v) => v.message.includes('隐式时间访问'))).toBe(true);
    expect(state.some((v) => v.message.includes('递归'))).toBe(true);
    expect(state.every((v) => v.start >= 0 && v.end >= v.start)).toBe(true);
  });

  it('多处 return 元数一致性检查', () => {
    const src = [
      'def f(u: float64) -> (o1: float64, o2: float64):',
      '    if u > 0:',
      '        return u, 1',
      '    return u',
    ].join('\n');
    const parsed = parse(src);
    expect(parsed.violations.some((v) => v.code === 'E_BODY_SYNTAX' && v.message.includes('return'))).toBe(true);
  });

  it('整值浮点字面量按 raw 判为 float64，一元负号与算子参数不报 E_TYPE_CONFLICT', () => {
    const src = [
      'def f(u: float64) -> (y: float64):',
      '    if u > 1.0:',
      '        y = clamp(u, -8.0, 8.0)',
      '    else:',
      '        y = u + 0.0',
      '    return y',
    ].join('\n');
    expect(parse(src).violations).toEqual([]);
    const cmp = parse('def f(u: float64) -> (o: bool):\n    o = -1.0 < u\n    return o');
    expect(cmp.violations).toEqual([]);
    for (const raw of ['1.', '.5', '1e3', '1.0e-2', '2e2']) {
      const form = parse(`def f(u: float64) -> (o: bool):\n    o = -${raw} < u\n    return o`);
      expect(form.violations).toEqual([]);
    }
  });

  it('整数字面量仍判为 int32，范围检查保持不变', () => {
    const range = parse('def f(u: int8) -> (o: int8):\n    o = u + 200\n    return o');
    expect(range.violations.some((v) => String(v.code) === 'E_TYPE_RANGE')).toBe(true);
    const div = parse('def f(u: int8) -> (o: int8):\n    o = u / 2\n    return o');
    expect(div.violations.some((v) => String(v.code) === 'E_TYPE_CONFLICT')).toBe(true);
    const adapt = parse('def f(u: float32) -> (o: float32):\n    o = u + 1\n    return o');
    expect(adapt.violations).toEqual([]);
  });
});

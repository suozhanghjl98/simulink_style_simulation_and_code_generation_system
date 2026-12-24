import { describe, expect, it } from 'vitest';
import { OdePySyntaxError, tokenizeOdePy } from './lexer';

describe('tokenizeOdePy：词法与缩进', () => {
  it('token 携带精确的 start/end 字符区间', () => {
    const src = 'def f(u: float32) -> (o: float32):';
    const tokens = tokenizeOdePy(src);
    const def = tokens[0]!;
    expect(def).toMatchObject({ kind: 'keyword', text: 'def', start: 0, end: 3 });
    expect(src.slice(def.start, def.end)).toBe('def');
    const arrow = tokens.find((t) => t.text === '->')!;
    expect(src.slice(arrow.start, arrow.end)).toBe('->');
    expect(tokens[tokens.length - 1]!.kind).toBe('eof');
  });

  it('合成 indent / dedent 并忽略空行与 # 注释', () => {
    const src = 'def f(u: float32) -> (o: float32):\n    # 注释行\n\n    o = u\nreturn 0';
    const tokens = tokenizeOdePy(src);
    expect(tokens.filter((t) => t.kind === 'indent')).toHaveLength(1);
    expect(tokens.filter((t) => t.kind === 'dedent')).toHaveLength(1);
    expect(tokens.some((t) => t.text === '注释行')).toBe(false);
  });

  it('支持十进制、小数、科学计数法与 True/False/true/false', () => {
    const tokens = tokenizeOdePy('1 3.14 .5 1e-3 2.5E+2 True False true false');
    expect(tokens.filter((t) => t.kind === 'number').map((t) => t.text)).toEqual([
      '1', '3.14', '.5', '1e-3', '2.5E+2',
    ]);
    expect(tokens.filter((t) => t.text === 'True' || t.text === 'False' || t.text === 'true' || t.text === 'false'))
      .toHaveLength(4);
  });

  it('识别所有运算符与标点（含 // ** << >> -> ^ ~ & |）', () => {
    const ops = ['**', '//', '<<', '>>', '<=', '>=', '==', '!=', '->', '+', '-', '*', '/', '%',
      '^', '&', '|', '~', '<', '>', '=', '(', ')', '[', ']', ',', ':', '.'];
    const tokens = tokenizeOdePy(ops.join(' '));
    expect(tokens.filter((t) => t.kind === 'symbol').map((t) => t.text)).toEqual(ops);
  });

  it('行首 #pragma 生成 pragma token 并保留区间', () => {
    const src = '#pragma overflow sat\ndef f():';
    const tokens = tokenizeOdePy(src);
    expect(tokens[0]).toMatchObject({
      kind: 'pragma',
      text: '#pragma overflow sat',
      start: 0,
      end: 20,
    });
  });

  it('禁止 Tab 缩进与非法字符，并带字符区间', () => {
    expect(() => tokenizeOdePy('def f():\n\treturn 1')).toThrowError(OdePySyntaxError);
    try {
      tokenizeOdePy('def f():\n\treturn 1');
    } catch (error) {
      expect(error).toBeInstanceOf(OdePySyntaxError);
      expect((error as OdePySyntaxError).start).toBe(9);
    }
    expect(() => tokenizeOdePy('a = @')).toThrowError(OdePySyntaxError);
  });

  it('缩进不一致报带区间错误', () => {
    expect(() => tokenizeOdePy('def f():\n    a = 1\n  b = 2')).toThrowError(OdePySyntaxError);
  });
});

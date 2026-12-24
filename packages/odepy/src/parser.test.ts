import { describe, expect, it } from 'vitest';
import type { OdePyExpr } from './ast';
import { parseOdePyProgram } from './parser';

function parseExprOnly(expr: string): OdePyExpr {
  const { ast, diagnostics } = parseOdePyProgram(`def f(x: float64) -> (y: float64):\n    y = ${expr}`);
  expect(diagnostics).toEqual([]);
  const assign = ast.function?.body[0];
  if (!assign || assign.kind !== 'assign') throw new Error('expected assign');
  return assign.expr;
}

describe('parseOdePyProgram：语法与优先级', () => {
  it('解析带 const 参数与返回注解的函数头', () => {
    const { ast, diagnostics } = parseOdePyProgram(
      'def ctrl(u: float32, k: const int8) -> (o: float32, s: bool):\n    o = u * float32(k)\n    s = o > 0\n    return o, s',
    );
    expect(diagnostics).toEqual([]);
    const fn = ast.function!;
    expect(fn.name).toBe('ctrl');
    expect(fn.params.map((p) => [p.name, p.isConst])).toEqual([['u', false], ['k', true]]);
    expect(fn.returnAnnotation?.named).toBe(true);
    expect(fn.returnAnnotation?.names).toEqual(['o', 's']);
  });

  it('or < and < 比较 < | < ^ < & < 移位 < 加减 < 乘除余 < 一元 < **', () => {
    const e = parseExprOnly(
      'a or b and c == d | e ^ f & g << h + i * j ** k',
    );
    expect(e.kind).toBe('binary');
    if (e.kind !== 'binary') return;
    expect(e.op).toBe('or');
    expect(e.right.kind).toBe('binary');
    if (e.right.kind !== 'binary') return;
    expect(e.right.op).toBe('and');
    // 比较链优先级高于 and：`b and (c == (d | ...))`
    const cmp = e.right.right;
    expect(cmp.kind).toBe('compare_chain');
    if (cmp.kind !== 'compare_chain') return;
    expect(cmp.comparisons[0]!.op).toBe('==');
    const bitOr = cmp.comparisons[0]!.right;
    expect(bitOr.kind).toBe('binary');
    if (bitOr.kind !== 'binary') return;
    expect(bitOr.op).toBe('|');
    expect(bitOr.left.kind).toBe('name');
    expect(bitOr.right.kind).toBe('binary');
    if (bitOr.right.kind !== 'binary') return;
    expect(bitOr.right.op).toBe('^');
    if (bitOr.right.right.kind !== 'binary') return;
    expect(bitOr.right.right.op).toBe('&');
    if (bitOr.right.right.right.kind !== 'binary') return;
    expect(bitOr.right.right.right.op).toBe('<<');
    if (bitOr.right.right.right.right.kind !== 'binary') return;
    expect(bitOr.right.right.right.right.op).toBe('+');
    if (bitOr.right.right.right.right.right.kind !== 'binary') return;
    expect(bitOr.right.right.right.right.right.op).toBe('*');
    if (bitOr.right.right.right.right.right.right.kind !== 'binary') return;
    expect(bitOr.right.right.right.right.right.right.op).toBe('**');
  });

  it('** 右结合，且 ^ 与 ** 为不同节点', () => {
    const pow = parseExprOnly('2 ** 3 ** 2');
    expect(pow.kind).toBe('binary');
    if (pow.kind !== 'binary') return;
    expect(pow.op).toBe('**');
    expect(pow.right.kind).toBe('binary');
    if (pow.right.kind !== 'binary') return;
    expect(pow.right.op).toBe('**');

    const xor = parseExprOnly('a ^ b');
    expect(xor.kind).toBe('binary');
    if (xor.kind !== 'binary') return;
    expect(xor.op).toBe('^');
  });

  it('支持链式比较、not 低于比较、一元 ~ 与显式类型转换', () => {
    const chain = parseExprOnly('0 <= x <= 10');
    expect(chain.kind).toBe('compare_chain');
    if (chain.kind === 'compare_chain') {
      expect(chain.comparisons.map((c) => c.op)).toEqual(['<=', '<=']);
    }
    const not = parseExprOnly('not x == 0');
    expect(not.kind).toBe('unary');
    if (not.kind === 'unary') {
      expect(not.op).toBe('not');
      expect(not.arg.kind).toBe('compare_chain');
    }
    const tilde = parseExprOnly('~a');
    expect(tilde.kind).toBe('unary');
    if (tilde.kind === 'unary') expect(tilde.op).toBe('~');

    const cast = parseExprOnly('int8(3.7)');
    expect(cast.kind).toBe('cast');
    if (cast.kind === 'cast') expect(cast.typeName).toBe('int8');
  });

  it('解析 if/elif/else、for range 与局部类型注解赋值', () => {
    const { ast, diagnostics } = parseOdePyProgram([
      'def f(u: int8) -> (o: int8):',
      '    s: int16 = 0',
      '    if u > 0:',
      '        s = u',
      '    elif u < 0:',
      '        s = -u',
      '    else:',
      '        s = 0',
      '    for i in range(4):',
      '        s = s + i',
      '    o = int8(s)',
      '    return o',
    ].join('\n'));
    expect(diagnostics).toEqual([]);
    const body = ast.function!.body;
    expect(body.map((s) => s.kind)).toEqual(['assign', 'if', 'for', 'assign', 'return']);
    const ifStmt = body[1]!;
    expect(ifStmt.kind).toBe('if');
    if (ifStmt.kind === 'if') {
      expect(ifStmt.branches).toHaveLength(2);
      expect(ifStmt.elseBody).toHaveLength(1);
    }
  });

  it('识别 vec/mat 预留类型与下标语法并给出明确"暂未支持"诊断', () => {
    const { diagnostics } = parseOdePyProgram('def f(u: vec[4,float32]) -> (o: float32):\n    o = u[0]');
    expect(diagnostics.some((d) => d.message.includes('暂未支持'))).toBe(true);
  });

  it('错误恢复：多个错误尽量收集，不首错即停', () => {
    const src = [
      'def f(u: float32):',
      '    while u > 0:',
      '        u = u - 1',
      '    import os',
      '    x = @',
      '    return u',
    ].join('\n');
    const { diagnostics } = parseOdePyProgram(src);
    expect(diagnostics.length).toBeGreaterThanOrEqual(3);
    expect(diagnostics.some((d) => d.code === 'E_COMPUTE_STATE' && d.message.includes('while'))).toBe(true);
    expect(diagnostics.some((d) => d.code === 'E_COMPUTE_STATE' && d.message.includes('import'))).toBe(true);
    expect(diagnostics.some((d) => d.code === 'E_BODY_SYNTAX')).toBe(true);
    expect(diagnostics.every((d) => typeof d.start === 'number' && d.end >= d.start)).toBe(true);
  });

  it('所有 AST 节点 Span 落在源码范围内', () => {
    const src = 'def f(u: float64) -> (o: float64):\n    o = u + 1\n    return o';
    const { ast, diagnostics } = parseOdePyProgram(src);
    expect(diagnostics).toEqual([]);
    const fn = ast.function!;
    expect(src.slice(fn.start, fn.end)).toBe(src.trim());
    expect(src.slice(fn.returnAnnotation!.span.start, fn.returnAnnotation!.span.end)).toBe('-> (o: float64)');
  });
});

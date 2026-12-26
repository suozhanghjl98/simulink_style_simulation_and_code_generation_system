import { describe, expect, it } from 'vitest';
import { parseBodyForLanguage, parseOdePyHeader } from './index';
import { makeCtx } from './testHelpers';
import { analyzeFlow } from '../../compiler/src/body/flow';
import { emitOpNodes } from '../../compiler/src/body/nodes';

describe('parseBodyForLanguage 分发与冻结契约', () => {
  it('language 非 odePy 时完全委托既有 parseBody', () => {
    const src = 'def f(u, v):\n    s = u + v\n    return s';
    const ctx = makeCtx();
    const baseline = parseBodyForLanguage(src, undefined, ctx);
    const pythonSubset = parseBodyForLanguage(src, 'python-subset', ctx);
    expect(baseline).toEqual(pythonSubset);
    expect(baseline.inputs).toEqual(['u', 'v']);
    expect(baseline.outputs).toEqual(['s']);
  });

  it('language === odePy 时走 ODEPy 前端并返回 ParsedBody', () => {
    const src = 'def f(u: float32, k: const float32) -> (o: float32):\n    o = u * k\n    return o';
    const parsed = parseBodyForLanguage(src, 'odepy', makeCtx({ constants: { k: 2 } }));
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputs).toEqual(['u']);
    expect(parsed.outputs).toEqual(['o']);
    expect(parsed.constantsUsed).toEqual(['k']);
    expect(parsed.inputsUsed).toEqual(['u']);
    expect(parsed.statements).toHaveLength(2);
    expect(parsed.ranges).toHaveLength(2);
    expect(Array.isArray(parsed.nonStandardFor)).toBe(true);
  });

  it('解析结果与现有 flow.ts / nodes.ts 管线兼容', () => {
    const src = [
      'def f(u: float32, k: const float32) -> (o: float32):',
      '    acc = u',
      '    for i in range(3):',
      '        acc = acc + k',
      '    o = acc',
      '    return o',
    ].join('\n');
    const ctx = makeCtx({ constants: { k: 2 } });
    const parsed = parseBodyForLanguage(src, 'odepy', ctx);
    expect(parsed.violations).toEqual([]);
    const flow = analyzeFlow(parsed.statements, { constants: ctx.constants, registry: ctx.registry }, parsed.nonStandardFor);
    expect(flow.unrolled).toBe(true);
    expect(flow.expandedLength).toBeGreaterThan(3);
    const nodes = emitOpNodes(flow.unrolledStatements, { blockId: 'b', registry: ctx.registry });
    expect(nodes.some((n) => n.op === 'constant:k')).toBe(true);
    expect(nodes.some((n) => n.op === 'add')).toBe(true);
  });

  it('parseOdePyHeader 从 index 导出并解析 const 参数与返回注解', () => {
    expect(parseOdePyHeader('def f(u: float32, k: const int8) -> (a: float32, b: bool):\n    return u, True'))
      .toEqual({ inputs: ['u'], outputs: ['a', 'b'] });
    expect(parseOdePyHeader('def f(u: float32) -> float32:\n    return u'))
      .toEqual({ inputs: ['u'], outputs: ['y'] });
    expect(parseOdePyHeader('import numpy as np\n\ndef f(v: vec[3,float64], w: vec[3,float64]) -> (d: float64, e: float64):\n    return np.dot(v, w), v[0]'))
      .toEqual({ inputs: ['v', 'w'], outputs: ['d', 'e'] });
    expect(parseOdePyHeader('y = u + 1')).toBeUndefined();
  });
});

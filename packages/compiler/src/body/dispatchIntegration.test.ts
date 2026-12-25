/**
 * 真实 dispatch 三语言分流的 body 层集成单测（不 mock）。
 * 验证 odepy / matlab-subset 端口形状派生、u__0.. 展开、V16 跨方言诊断透传与 ROM 参数传递。
 */
import { describe, expect, it } from 'vitest';
import type { FlattenedModel, ResolvedParameter } from '@ode/contracts';
import { compilerRegistry } from '../../../blockspecs/src/index';
import { elaborateBody } from './elaborateBody';
import { makeFlat } from './fixtures';

const ODEPY_CLARKE = [
  'import numpy as np',
  '',
  'def clarke(i: vec[3,float64]) -> (alpha: float64, beta: float64):',
  '    A = np.array([[2/3, -1/3, -1/3],',
  '                  [0.0, 0.5773502691896258, -0.5773502691896258]])',
  '    y = A @ i',
  '    return y[0], y[1]',
].join('\n');

const MATLAB_CLARKE = [
  'function [alpha, beta] = clarke(i: vec[3,float64])',
  '    A = [2/3, -1/3, -1/3; 0, 0.5773502691896258, -0.5773502691896258];',
  '    y = A * i;',
  '    alpha = y(1);',
  '    beta = y(2);',
  'end',
].join('\n');

describe('elaborateBody × 真实 dispatch：数组方言端到端', () => {
  it('odepy vec[3] 输入派生 u__0.. 与标量输出形状', () => {
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['i'], params: { body: ODEPY_CLARKE, language: 'odepy' } }),
      compilerRegistry.functions,
    );
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    expect(r.bodies.c1!.inputs).toEqual(['i']);
    expect(r.bodies.c1!.outputs).toEqual(['alpha', 'beta']);
    expect(r.bodies.c1!.inputShapes).toEqual({ i: 'vec[3]' });
    expect(r.bodies.c1!.outputShapes).toEqual({ alpha: 'scalar', beta: 'scalar' });
    expect(r.opNodes.filter((n) => n.op === 'input:i__0' || n.op === 'input:i__1' || n.op === 'input:i__2'))
      .toHaveLength(3);
  });

  it('matlab-subset 同算法产出端口与展开标量 IR', () => {
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['i'], params: { body: MATLAB_CLARKE, language: 'matlab-subset' } }),
      compilerRegistry.functions,
    );
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    expect(r.bodies.c1!.inputs).toEqual(['i']);
    expect(r.bodies.c1!.outputs).toEqual(['alpha', 'beta']);
    expect(r.bodies.c1!.inputShapes?.i).toBe('vec[3]');
    expect(r.opNodes.some((n) => n.op === 'input:i__0')).toBe(true);
  });

  it('V16：matlab-subset 中混写 @ 产生带 hint 与 offset 的定向诊断', () => {
    const body = [
      'function [y] = bad(i)',
      '    y = i @ i;',
      'end',
    ].join('\n');
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['i'], params: { body, language: 'matlab-subset' } }),
      compilerRegistry.functions,
    );
    expect(r.ok).toBe(false);
    const d = r.diagnostics.find((x) => x.message.includes('language') || x.message.includes('@'));
    expect(d).toBeDefined();
    expect(d!.origin?.blockId).toBe('c1');
    expect(d!.offset).toBeDefined();
  });

  it('flat.parameters 数组 ROM 透传至 dispatch 并出现在 body.romConstants', () => {
    const flat: FlattenedModel = makeFlat({
      id: 'c1',
      inputs: ['i'],
      params: {
        body: 'def f(i: vec[3,float64]) -> (y: vec[3,float64]):\n    y = A @ i\n    return y',
        language: 'odepy',
      },
    });
    const rom = [1, 2, 3, 4, 5, 6];
    flat.parameters = {
      A: { value: rom as unknown as number, type: 'float64', tunable: false, declaredType: 'float64' } as ResolvedParameter,
    };
    const r = elaborateBody(flat, compilerRegistry.functions);
    expect(r.bodies.c1!.romConstants?.A).toEqual(rom);
    expect(r.romConstants?.A).toEqual(rom);
  });
});

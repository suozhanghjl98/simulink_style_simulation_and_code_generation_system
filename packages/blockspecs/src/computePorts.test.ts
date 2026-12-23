import { describe, expect, it } from 'vitest';
import { assignOutputNames, computePortsFromBody } from './computePorts';
import { COMPUTE_SPEC } from './blocks';

describe('computePortsFromBody：Python 函数定义 → 输入/输出端口', () => {
  it('def 参数顺序为输入端口，return 标识符优先', () => {
    expect(computePortsFromBody('def f(u, v):\n    s = u + v\n    return s, u - v')).toEqual({
      inputs: ['u', 'v'],
      outputs: ['s', 'y2'],
    });
  });

  it('单输出表达式默认 y；与输入重名回退；支持单行 def 与元组括号', () => {
    expect(computePortsFromBody('def f(u):\n    return u * 2')).toEqual({ inputs: ['u'], outputs: ['y'] });
    expect(computePortsFromBody('def f(x):\n    return x')).toEqual({ inputs: ['x'], outputs: ['y'] });
    expect(computePortsFromBody('def f(a, b): return (a, b)')).toEqual({ inputs: ['a', 'b'], outputs: ['y1', 'y2'] });
    expect(computePortsFromBody('def f(u): return a, b')).toEqual({ inputs: ['u'], outputs: ['y1', 'y2'] });
    expect(computePortsFromBody('y = u + 1')).toBeUndefined();
  });

  it('assignOutputNames 确定性去重，不与输入端口冲突', () => {
    expect(assignOutputNames(['a', 'a', undefined], ['x'])).toEqual(['a', 'y2', 'y3']);
    expect(assignOutputNames([undefined], ['y'])).toEqual(['y_1']);
  });

  it('COMPUTE_SPEC 不再声明静态端口与 inputs/outputs 参数', () => {
    expect(COMPUTE_SPEC.ports).toEqual([]);
    expect(Object.keys(COMPUTE_SPEC.params.properties ?? {})).toEqual(['body']);
    expect(COMPUTE_SPEC.displayName).toBe('func');
  });
});

import { describe, expect, it } from 'vitest';
import { assignOutputNames, computePortsFromBody, portsForBlock } from './computePorts';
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

  it('零输入发生器：inputs 为空，单/多输出按 return 派生', () => {
    expect(computePortsFromBody('def f():\n    return 3')).toEqual({ inputs: [], outputs: ['y'] });
    expect(computePortsFromBody('def f(): return 2')).toEqual({ inputs: [], outputs: ['y'] });
    expect(computePortsFromBody('def f():\n    return const.kp')).toEqual({ inputs: [], outputs: ['y'] });
    expect(computePortsFromBody('def g():\n    return 1, 2')).toEqual({ inputs: [], outputs: ['y1', 'y2'] });
    expect(computePortsFromBody('def g():\n    return (1, 2)')).toEqual({ inputs: [], outputs: ['y1', 'y2'] });
    expect(computePortsFromBody('def g():\n    a = 1\n    b = 2\n    return a, b')).toEqual({
      inputs: [],
      outputs: ['a', 'b'],
    });
  });

  it('assignOutputNames 确定性去重，不与输入端口冲突', () => {
    expect(assignOutputNames(['a', 'a', undefined], ['x'])).toEqual(['a', 'y2', 'y3']);
    expect(assignOutputNames([undefined], ['y'])).toEqual(['y_1']);
  });

  it('COMPUTE_SPEC 不再声明静态端口与 inputs/outputs 参数', () => {
    expect(COMPUTE_SPEC.ports).toEqual([]);
    expect(Object.keys(COMPUTE_SPEC.params.properties ?? {})).toEqual([
      'body', 'bodySource', 'scriptFile', 'language',
    ]);
    expect(COMPUTE_SPEC.displayName).toBe('func');
  });
});

describe('computePortsFromBody：odePy 端口派生', () => {
  const odeBody = [
    'def ctrl(u: float32, k: const float32) -> (v: float32, ok: bool):',
    '    v = u * k',
    '    ok = v > 0',
    '    return v, ok',
  ].join('\n');

  it('language=odepy 时按返回注解命名输出，const 参数不进入 inputs', () => {
    expect(computePortsFromBody(odeBody, 'odepy')).toEqual({
      inputs: ['u'],
      outputs: ['v', 'ok'],
    });
  });

  it('-> T 单类型注解输出 y（与输入重名则回退）', () => {
    expect(computePortsFromBody('def f(u: float32) -> float32:\n    return u + 1', 'odepy'))
      .toEqual({ inputs: ['u'], outputs: ['y'] });
    expect(computePortsFromBody('def f(y: float32) -> float32:\n    return y', 'odepy'))
      .toEqual({ inputs: ['y'], outputs: ['y_1'] });
  });

  it('无返回注解时退化为旧 return 反推规则', () => {
    expect(computePortsFromBody('def f(u: float32, k: const float32):\n    s = u + k\n    return s, u', 'odepy'))
      .toEqual({ inputs: ['u'], outputs: ['s', 'y2'] });
  });

  it('language 非 odePy 时保持既有逻辑（const 参数按普通参数处理）', () => {
    expect(computePortsFromBody(odeBody)).toBeUndefined();
    expect(computePortsFromBody('def f(u, v):\n    return u + v')).toEqual({
      inputs: ['u', 'v'],
      outputs: ['y'],
    });
    expect(computePortsFromBody('def f(u, v):\n    return u + v', 'python-subset'))
      .toEqual({ inputs: ['u', 'v'], outputs: ['y'] });
  });

  it('portsForBlock 透传 params.language', () => {
    const specs = portsForBlock(COMPUTE_SPEC, { body: odeBody, language: 'odepy' });
    expect(specs.map((p) => `${p.direction}:${p.name}`)).toEqual(['in:u', 'out:v', 'out:ok']);
    const legacy = portsForBlock(COMPUTE_SPEC, { body: 'def f(u, v):\n    return u + v' });
    expect(legacy.map((p) => `${p.direction}:${p.name}`)).toEqual(['in:u', 'in:v', 'out:y']);
  });
});

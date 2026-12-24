import { describe, expect, it } from 'vitest';
import { parseBodyForLanguage } from './dispatch';
import { makeCtx } from './testHelpers';

function parse(src: string, constants: Record<string, number> = {}) {
  return parseBodyForLanguage(src, 'odepy', makeCtx({ constants }));
}

describe('lowerOdePy：降级 IR 与元数据', () => {
  it('const 参数降级为 constant 节点并记入 constantsUsed，不进入 inputs', () => {
    const parsed = parse(
      'def f(u: float32, k: const float32) -> (o: float32):\n    o = u * k\n    return o',
      { k: 3 },
    );
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputs).toEqual(['u']);
    expect(parsed.outputs).toEqual(['o']);
    expect(parsed.constantsUsed).toEqual(['k']);
    expect(parsed.inputsUsed).toEqual(['u']);
    expect(parsed.statements).toEqual([
      { kind: 'local_assign', name: 'o', expr: { kind: 'binary', op: '*', left: { kind: 'input', port: 'u' }, right: { kind: 'constant', name: 'k' } } },
      { kind: 'return', values: [{ kind: 'local', name: 'o' }] },
    ]);
  });

  it('返回注解决定输出顺序与名称（取代 return 反推）', () => {
    const parsed = parse(
      'def f(u: float64) -> (second: float64, first: float64):\n    a = u + 1\n    b = u - 1\n    return b, a',
    );
    expect(parsed.violations).toEqual([]);
    expect(parsed.outputs).toEqual(['second', 'first']);
  });

  it('-> T 生成单输出 y；无返回注解退化为旧 return 反推规则', () => {
    const single = parse('def f(u: float64) -> float64:\n    return u + 1');
    expect(single.outputs).toEqual(['y']);
    const legacy = parse('def f(u: float64):\n    s = u + 1\n    return s, u');
    expect(legacy.outputs).toEqual(['s', 'y2']);
  });

  it('静态可判定 if 标记 staticallyDecidable 与 branchValue', () => {
    const parsed = parse([
      'def f(u: float64) -> (o: float64):',
      '    if 2 > 1:',
      '        o = u',
      '    else:',
      '        o = 0',
      '    return o',
    ].join('\n'));
    expect(parsed.violations).toEqual([]);
    const ifStmt = parsed.statements[0]!;
    expect(ifStmt.kind).toBe('if_else');
    if (ifStmt.kind === 'if_else') {
      expect(ifStmt.staticallyDecidable).toBe(true);
      expect(ifStmt.branchValue).toBe(1);
    }
  });

  it('编译期常量位运算折叠后仍可静态判定', () => {
    const parsed = parse([
      'def f(u: int8) -> (o: int8):',
      '    if (1 ^ 3) == 2:',
      '        o = u',
      '    else:',
      '        o = 0',
      '    return o',
    ].join('\n'));
    expect(parsed.violations).toEqual([]);
    const ifStmt = parsed.statements[0]!;
    if (ifStmt.kind === 'if_else') {
      expect(ifStmt.staticallyDecidable).toBe(true);
      expect(ifStmt.branchValue).toBe(1);
    }
  });

  it('定界 for 上界在 [0,4096] 内产出 boundValue 与 staticallyBounded', () => {
    const parsed = parse([
      'def f(u: float64) -> (o: float64):',
      '    s = 0',
      '    for i in range(4):',
      '        s = s + i',
      '    o = u + float64(s)',
      '    return o',
    ].join('\n'));
    expect(parsed.violations).toEqual([]);
    const loop = parsed.statements[1]!;
    expect(loop.kind).toBe('for_loop');
    if (loop.kind === 'for_loop') {
      expect(loop.staticallyBounded).toBe(true);
      expect(loop.boundValue).toBe(4);
      expect(loop.index).toBe('i');
    }
    expect(parsed.nonStandardFor).toEqual([]);
  });

  it('动态/越界 for 上界进入 nonStandardFor 并报诊断', () => {
    const dyn = parse('def f(u: float64) -> (o: float64):\n    for i in range(u):\n        o = i\n    return o');
    expect(dyn.nonStandardFor).toHaveLength(1);
    expect(dyn.violations.some((v) => v.code === 'E_COMPUTE_STATE')).toBe(true);
    const tooBig = parse('def f(u: float64) -> (o: float64):\n    for i in range(9999):\n        o = i\n    return o');
    expect(tooBig.nonStandardFor).toHaveLength(1);
    expect(tooBig.violations.some((v) => String(v.code) === 'E_TYPE_RANGE')).toBe(true);
  });

  it('ranges 与 violations 携带源码字符区间', () => {
    const src = 'def f(u: int8) -> (o: int8):\n    o = u + 999999\n    return o';
    const parsed = parse(src, {});
    expect(parsed.ranges.length).toBeGreaterThan(0);
    for (const r of parsed.ranges) {
      expect(r.start).toBeGreaterThanOrEqual(0);
      expect(r.end).toBeGreaterThanOrEqual(r.start);
      expect(src.slice(r.start, r.end).trim().length).toBeGreaterThan(0);
    }
    const err = parsed.violations.find((v) => String(v.code) === 'E_TYPE_RANGE')!;
    expect(src.slice(err.start, err.end)).toBe('999999');
  });

  it('operators 收集注册算子 ID（含数学函数与运算映射）', () => {
    const parsed = parse('def f(u: float64) -> (o: float64):\n    o = sin(u) + max(u, 1)\n    return o');
    expect(parsed.violations).toEqual([]);
    expect(parsed.operators).toContain('sin');
    expect(parsed.operators).toContain('max');
    expect(parsed.operators).toContain('add');
  });
});

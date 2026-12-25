import { describe, expect, it } from 'vitest';
import { parseBodyForLanguage, type ArrayParsedBody } from './dispatch';
import { evaluateOdePy } from './interp';
import { makeCtx, makeFunctionRegistry } from './testHelpers';
import { evalMatlabProgram } from './matlab';

const registry = makeFunctionRegistry();

function parseOdePy(
  source: string,
  options: { constants?: Record<string, number>; parameters?: Record<string, number | number[] | number[][]> } = {},
): ArrayParsedBody {
  return parseBodyForLanguage(source, 'odepy', makeCtx({
    constants: options.constants ?? {},
    ...(options.parameters ? { parameters: options.parameters } : {}),
  })) as ArrayParsedBody;
}

function parseMatlab(
  source: string,
  options: { constants?: Record<string, number>; parameters?: Record<string, number | number[] | number[][]> } = {},
): ArrayParsedBody {
  return parseBodyForLanguage(source, 'matlab-subset', makeCtx({
    constants: options.constants ?? {},
    ...(options.parameters ? { parameters: options.parameters } : {}),
  })) as ArrayParsedBody;
}

function offsetsOf(src: string, parsed: ArrayParsedBody): string[] {
  return parsed.violations.map((v) => src.slice(v.start, v.end));
}

describe('V07：odepy vec[3] 派生 2×3 槽位与静态展开', () => {
  const src = 'def f(u: vec[3,float64]) -> (y: vec[3,float64]):\n    return 2.0 * u';
  it('端口形状、标量展开与诊断', () => {
    const parsed = parseOdePy(src);
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputs).toEqual(['u']);
    expect(parsed.outputs).toEqual(['y']);
    expect(parsed.inputShapes).toEqual({ u: 'vec[3]' });
    expect(parsed.outputShapes).toEqual({ y: 'vec[3]' });
    expect(parsed.statements).toHaveLength(1);
    expect(parsed.statements[0]).toMatchObject({
      kind: 'return',
      values: [
        { kind: 'binary', op: '*', left: { kind: 'literal', value: 2 }, right: { kind: 'input', port: 'u__0' } },
        { kind: 'binary', op: '*', left: { kind: 'literal', value: 2 }, right: { kind: 'input', port: 'u__1' } },
        { kind: 'binary', op: '*', left: { kind: 'literal', value: 2 }, right: { kind: 'input', port: 'u__2' } },
      ],
    });
    const assigned = parseOdePy('def f(u: vec[3,float64]) -> (y: vec[3,float64]):\n    y = 2.0 * u\n    return y');
    expect(assigned.violations).toEqual([]);
    expect(assigned.statements).toHaveLength(4);
    expect(assigned.statements[0]).toMatchObject({ kind: 'local_assign', name: 'y__0' });
    expect(parsed.ranges).toHaveLength(1);
  });
  it('解释器结果 2×3 槽位逐元素一致', () => {
    const r = evaluateOdePy(src, { u: [1, -2, 3.5] }, {}, registry);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([2, -4, 7]);
  });
});

describe('V08 / V09：rotate90 与 clarke 双前端', () => {
  const rotateOdePy = [
    'import numpy as np',
    '',
    'def rotate90(x: float64, y: float64) -> (rx: float64, ry: float64):',
    '    R = np.array([[0.0, -1.0], [1.0, 0.0]])',
    '    z = R @ np.array([x, y])',
    '    return z[0], z[1]',
  ].join('\n');
  const rotateMatlab = [
    'function [rx, ry] = rotate90(x: float64, y: float64)',
    '    R = [0, -1; 1, 0];',
    '    z = R * [x; y];',
    '    rx = z(1);',
    '    ry = z(2);',
    'end',
  ].join('\n');

  it('V08 odepy R @ v + z[0] 输出 (-y, x)', () => {
    const parsed = parseOdePy(rotateOdePy);
    expect(parsed.violations).toEqual([]);
    const r = evaluateOdePy(rotateOdePy, { x: 3, y: 4 }, {}, registry);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([-4, 3]);
  });

  it('V08 matlab R * v + z(1) 与 odepy 逐位一致', () => {
    const parsed = parseMatlab(rotateMatlab);
    expect(parsed.violations).toEqual([]);
    const r = evalMatlabProgram(rotateMatlab, { x: 3, y: 4 }, {}, { registry });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.outputs.map((o) => o.data[0])).toEqual([-4, 3]);
  });

  it('V09 clarke odepy：常量矩阵乘与标量输出', () => {
    const src = [
      'import numpy as np',
      '',
      'def clarke(i: vec[3, float64]) -> (alpha: float64, beta: float64):',
      '    A = np.array([[2/3, -1/3, -1/3],',
      '                  [0.0, 0.5773502691896258, -0.5773502691896258]])',
      '    y = A @ i',
      '    return y[0], y[1]',
    ].join('\n');
    const parsed = parseOdePy(src);
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputShapes).toEqual({ i: 'vec[3]' });
    expect(parsed.outputShapes).toEqual({ alpha: 'scalar', beta: 'scalar' });
    const r = evaluateOdePy(src, { i: [1, 2, 3] }, {}, registry);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([-1, -0.577350269189626]);
  });

  it('V09 clarke matlab-subset：交叉验证与 odepy 逐位一致', () => {
    const src = [
      'function [alpha, beta] = clarke(i: vec[3,float64])',
      '    A = [2/3, -1/3, -1/3; 0, 0.5773502691896258, -0.5773502691896258];',
      '    y = A * i;',
      '    alpha = y(1);',
      '    beta = y(2);',
      'end',
    ].join('\n');
    const parsed = parseMatlab(src);
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputShapes).toEqual({ i: 'vec[3]' });
    const r = evalMatlabProgram(src, { i: [1, 2, 3] }, {}, { registry });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.outputs.map((o) => o.data[0])).toEqual([-1, -0.577350269189626]);
  });
});

describe('V10：E_SHAPE / E_TYPE_RANGE / E_COMPUTE_STATE 带 offset', () => {
  it('形状不兼容报 E_SHAPE 并带 offset', () => {
    const src = 'def f(a: vec[3,float64], b: vec[2,float64]) -> (y: vec[3,float64]):\n    return a + b';
    const parsed = parseOdePy(src);
    expect(parsed.violations.some((v) => v.code === 'E_SHAPE')).toBe(true);
    for (const v of parsed.violations) {
      expect(v.start).toBeGreaterThanOrEqual(0);
      expect(v.end).toBeGreaterThanOrEqual(v.start);
      expect(v.hint).toBeTruthy();
    }
  });
  it('编译期常量下标越界报 E_TYPE_RANGE 并带 offset', () => {
    const src = 'def f(u: vec[3,float64]) -> (y: float64):\n    return u[3]';
    const parsed = parseOdePy(src);
    const err = parsed.violations.find((v) => v.code === 'E_TYPE_RANGE')!;
    expect(err).toBeDefined();
    expect(src.slice(err.start, err.end)).toBe('u[3]');
  });
  it('原地元素赋值报 E_COMPUTE_STATE 并带 offset', () => {
    const src = 'def f(u: vec[3,float64]) -> (y: vec[3,float64]):\n    u[0] = 1.0\n    return u';
    const parsed = parseOdePy(src);
    const err = parsed.violations.find((v) => v.code === 'E_COMPUTE_STATE')!;
    expect(err).toBeDefined();
    expect(src.slice(err.start, err.end)).toContain('u[0]');
    expect(err.hint).toContain('不可变');
  });
});

describe('V15：vector_pi 双前端交叉验证（kp 自由符号）', () => {
  const kp = 0.8;
  const e = [0.5, -1.0, 2.0];
  const x = [0.1, 0.2, 0.3];
  const odeSrc = 'def vector_pi(e: vec[3,float64], x: vec[3,float64]) -> (u: vec[3,float64]):\n    u = kp * e + x\n    return u';
  const matSrc = [
    'function [u] = vector_pi(e: vec[3,float64], x: vec[3,float64])',
    '    u = kp .* e + x;',
    'end',
  ].join('\n');
  it('odepy 自由常量自动推定与解释器结果', () => {
    const parsed = parseOdePy(odeSrc, { parameters: { kp } });
    expect(parsed.violations).toEqual([]);
    expect(parsed.constantsUsed).toContain('kp');
    expect(parsed.inputs).toEqual(['e', 'x']);
    const r = evaluateOdePy(odeSrc, { e, x }, {}, registry, { parameters: { kp } });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual(e.map((v, i) => kp * v + x[i]!));
  });
  it('matlab-subset 自由常量与 odepy 逐位一致', () => {
    const parsed = parseMatlab(matSrc, { parameters: { kp } });
    expect(parsed.violations).toEqual([]);
    const r = evalMatlabProgram(matSrc, { e, x }, { kp }, { registry });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.outputs[0]!.data).toEqual(e.map((v, i) => kp * v + x[i]!));
  });
  it('R24 自由符号与输入端口撞名报诊断', () => {
    const src = 'def f(kp: vec[3,float64]) -> (y: vec[3,float64]):\n    return kp * 2.0';
    const parsed = parseOdePy(src, { parameters: { kp } });
    expect(parsed.violations.some((v) => v.message.includes('同名'))).toBe(true);
  });
});

describe('V16：跨方言定向诊断', () => {
  it('odepy 中 .* / v(1) / function / % 注释均给出迁移提示', () => {
    const src = [
      'def f(v: vec[3,float64]) -> (y: vec[3,float64]):',
      '% MATLAB 注释',
      '    y = v .* 2.0',
      '    y[0] = v(1)',
      '    return y',
    ].join('\n');
    const parsed = parseOdePy(src);
    const codes = parsed.violations.map((v) => v.code);
    expect(codes).toContain('E_BODY_OPERATOR');
    expect(codes).toContain('E_BODY_SYNTAX');
    expect(parsed.violations.some((v) => v.hint?.includes("language") && v.hint?.includes('matlab-subset'))).toBe(true);
    expect(parsed.violations.some((v) => v.hint?.includes('v[0]'))).toBe(true);
    expect(parsed.violations.every((v) => v.end >= v.start)).toBe(true);
  });
  it('matlab-subset 中 @ / np. / def 给出迁移提示', () => {
    const src = [
      'function [y] = f(a, b)',
      '    y = a @ b;',
      '    y = np.dot(a, b);',
      'end',
    ].join('\n');
    const parsed = parseMatlab(src);
    expect(parsed.violations.some((v) => v.code === 'E_BODY_OPERATOR' && v.hint?.includes('odepy'))).toBe(true);
    expect(parsed.violations.some((v) => v.message.includes('np.'))).toBe(true);
  });
});

describe('V21：双向规范化广播与点积/外积', () => {
  it('标量↔张量与同轴广播正确', () => {
    const src = [
      'def f(a: mat[2,3,float64], b: mat[1,3,float64]) -> (y: mat[2,3,float64]):',
      '    c = a + b',
      '    y = 2.0 * c',
      '    return y',
    ].join('\n');
    const parsed = parseOdePy(src);
    expect(parsed.violations).toEqual([]);
    const r = evaluateOdePy(src, { a: [1, 2, 3, 4, 5, 6], b: [10, 20, 30] }, {}, registry);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([22, 44, 66, 28, 50, 72]);
  });
  it('单行↔单列禁止自动转换，报 E_SHAPE', () => {
    const src = [
      'def f(a: mat[1,3,float64], b: vec[3,float64]) -> (y: mat[1,3,float64]):',
      '    y = a + b',
      '    return y',
    ].join('\n');
    const parsed = parseOdePy(src);
    expect(parsed.violations.some((v) => v.code === 'E_SHAPE' && v.hint?.includes('转置'))).toBe(true);
  });
  it('点积与秩 1 外积分辨；裸 a @ b 报 E_SHAPE', () => {
    const dotSrc = [
      'def f(a: vec[3,float64], b: vec[3,float64]) -> (d1: float64, d2: float64):',
      '    d1 = np.dot(a, b)',
      '    d2 = a.T @ b',
      '    return d1, d2',
    ].join('\n');
    expect(parseOdePy(dotSrc).violations).toEqual([]);
    expect(evaluateOdePy(dotSrc, { a: [1, 2, 3], b: [4, 5, 6] }, {}, registry).outputs).toEqual([32, 32]);
    const outerSrc = [
      'def f(a: vec[2,float64], b: vec[3,float64]) -> (y: mat[2,3,float64]):',
      '    y = a @ b.T',
      '    return y',
    ].join('\n');
    expect(parseOdePy(outerSrc).violations).toEqual([]);
    expect(evaluateOdePy(outerSrc, { a: [1, 2], b: [3, 4, 5] }, {}, registry).outputs).toEqual([3, 4, 5, 6, 8, 10]);
    const bad = 'def f(a: vec[3,float64], b: vec[3,float64]) -> (y: float64):\n    y = a @ b\n    return y';
    expect(parseOdePy(bad).violations.some((v) => v.code === 'E_SHAPE' && v.hint?.includes('dot'))).toBe(true);
  });
});

describe('V22：控制流、切片与 all/any', () => {
  it('odepy if/elif/else、for、切片与 all/any', () => {
    const src = [
      'def f(M: mat[2,3,float64], flag: bool) -> (row: mat[1,3,float64], col: vec[2,float64], ok: bool, acc: float64):',
      '    row = M[1, :]',
      '    col = M[:, 0]',
      '    ok = all(flag) or any(flag)',
      '    acc = 0.0',
      '    for i in range(3):',
      '        acc = acc + M[0, i]',
      '    return row, col, ok, acc',
    ].join('\n');
    const parsed = parseOdePy(src);
    expect(parsed.violations).toEqual([]);
    expect(parsed.outputShapes).toEqual({ row: 'mat[1,3]', col: 'vec[2]', ok: 'scalar', acc: 'scalar' });
    const r = evaluateOdePy(src, { M: [1, 2, 3, 4, 5, 6], flag: 1 }, {}, registry);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([4, 5, 6, 1, 4, 1, 6]);
  });
  it('matlab-subset if/elseif/else、for、切片与 all/any 与 odepy 一致', () => {
    const src = [
      'function [row, col, ok, acc] = f(M: mat[2,3,float64], flag: bool)',
      '    row = M(2, :);',
      '    col = M(:, 1);',
      '    ok = all(flag) || any(flag);',
      '    acc = 0;',
      '    for i = 1:3',
      '        acc = acc + M(1, i);',
      '    end',
      'end',
    ].join('\n');
    const parsed = parseMatlab(src);
    expect(parsed.violations).toEqual([]);
    const r = evalMatlabProgram(src, { M: [[1, 2, 3], [4, 5, 6]], flag: 1 }, {}, { registry });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.outputs.flatMap((o) => o.data)).toEqual([4, 5, 6, 1, 4, 1, 6]);
  });
});

describe('V24 / V25 / V27：字面量默认类型、pragma const 与 const 形参', () => {
  it('V24 数组字面量默认 float64；目标 float32 适配与范围检查', () => {
    const src = 'def f(u: vec[3,float32]) -> (y: vec[3,float32]):\n    y = u + [1, 2, 3]\n    return y';
    const parsed = parseOdePy(src);
    expect(parsed.violations).toEqual([]);
    const r = evaluateOdePy(src, { u: [1, 2, 3] }, {}, registry, { defaultFloat: 'float64' });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs).toEqual([2, 4, 6]);
    const bad = parseOdePy('def f(u: vec[3,int8]) -> (y: vec[3,int8]):\n    y = u + [1, 200, 3]\n    return y');
    expect(bad.violations.some((v) => v.code === 'E_TYPE_RANGE')).toBe(true);
  });
  it('V25 %#pragma const 废弃校验：非法名字报 E_BODY_SYNTAX', () => {
    const src = '%#pragma const unknown_k\nfunction [y] = f(u: vec[2])\n    y = u .* 2;\nend';
    const parsed = parseMatlab(src);
    expect(parsed.violations.some((v) => v.code === 'E_BODY_SYNTAX' && v.message.includes('unknown_k'))).toBe(true);
    expect(parsed.violations.some((v) => v.hint?.includes('parameters'))).toBe(true);
    const ok = '%#pragma const kp\nfunction [y] = f(u: vec[2])\n    y = kp .* u;\nend';
    expect(parseMatlab(ok, { parameters: { kp: 2 } }).violations).toEqual([]);
  });
  it('V27 const 形参不占输入端口与槽位；matlab kp * v 与 kp .* v 等价', () => {
    const ode = 'def f(u: vec[3,float64], k: const float64) -> (y: vec[3,float64]):\n    y = k * u\n    return y';
    const parsed = parseOdePy(ode, { constants: { k: 3 } });
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputs).toEqual(['u']);
    expect(parsed.constantsUsed).toEqual(['k']);
    expect(evaluateOdePy(ode, { u: [1, 2, 3] }, { k: 3 }, registry).outputs).toEqual([3, 6, 9]);

    const m1 = 'function [y] = f(u)\n    y = kp * u;\nend';
    const m2 = 'function [y] = f(u)\n    y = kp .* u;\nend';
    const r1 = evalMatlabProgram(m1, { u: [1, 2, 3] }, { kp: 3 }, { registry });
    const r2 = evalMatlabProgram(m2, { u: [1, 2, 3] }, { kp: 3 }, { registry });
    expect(r1.outputs[0]!.data).toEqual(r2.outputs[0]!.data);
    expect(r1.outputs[0]!.data).toEqual([3, 6, 9]);
  });
});

describe('R25 / R27：数组 parameters ROM 与绝对资源上限', () => {
  it('parameters 中的 vec 常量参与运算且不占输入端口', () => {
    const src = 'def f(u: vec[3,float64]) -> (y: vec[3,float64]):\n    y = GAIN * u\n    return y';
    const parsed = parseOdePy(src, { parameters: { GAIN: [1, 2, 3] } });
    expect(parsed.violations).toEqual([]);
    expect(parsed.inputs).toEqual(['u']);
    expect(parsed.romConstants).toEqual({ GAIN: [1, 2, 3] });
    expect(evaluateOdePy(src, { u: [2, 2, 2] }, {}, registry, { parameters: { GAIN: [1, 2, 3] } }).outputs)
      .toEqual([2, 4, 6]);
  });
  it('超 ROM 上限报 E_SHAPE_RANGE 并带 offset', () => {
    const big = new Array<number>(8193).fill(1);
    const src = 'def f(u: vec[3,float64]) -> (y: vec[3,float64]):\n    y = BIG * u\n    return y';
    const parsed = parseOdePy(src, { parameters: { BIG: big } });
    expect(parsed.violations.some((v) => v.code === 'E_SHAPE_RANGE')).toBe(true);
  });
});

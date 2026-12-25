import { describe, expect, it } from 'vitest';
import { evalMatlabProgram, rowMajorFromColumnMajor } from './index';

const ROTATE90 = [
  'function [rx, ry] = rotate90(x, y)',
  '  R = [0, -1; 1, 0];',
  '  z = R * [x; y];',
  '  rx = z(1);',
  '  ry = z(2);',
  'end',
].join('\n');

const CLARKE = [
  'function [alpha, beta] = clarke(i)',
  '  A = [2/3, -1/3, -1/3; 0, 0.5773502691896258, -0.5773502691896258];',
  '  y = A * i;',
  '  alpha = y(1);',
  '  beta = y(2);',
  'end',
].join('\n');

const VECTOR_PI = [
  'function [u] = vector_pi(e, x)',
  '  u = kp .* e + x;',
  'end',
].join('\n');

describe('matlab-subset 语言级解释器（V08 / V09 / V15 / V22 / V27）', () => {
  it('V08 rotate90：R * v + z(1)/z(2) 输出 (-y, x)，行主序存储', () => {
    const r = evalMatlabProgram(ROTATE90, { x: 3, y: 4 });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs.map((o) => o.data[0])).toEqual([-4, 3]);
    expect(r.outputs.map((o) => o.shape)).toEqual(['scalar', 'scalar']);

    // 与 Octave 列主序常量矩阵对照：按 docs/14 §6 先转置映射为行主序再比对
    const octaveRColMajor = [0, 1, -1, 0];
    expect(rowMajorFromColumnMajor(2, 2, octaveRColMajor)).toEqual([0, -1, 1, 0]);
  });

  it('V09 clarke：常量矩阵乘与标量输出，与参考实现逐位一致', () => {
    const r = evalMatlabProgram(CLARKE, { i: [1, 2, 3] });
    expect(r.diagnostics).toEqual([]);
    expect(r.inputShapes).toEqual({ i: 'vec[3]' });
    const c = 0.5773502691896258;
    expect(r.outputs.map((o) => o.data[0])).toEqual([(2 / 3) * 1 + (-1 / 3) * 2 + (-1 / 3) * 3, c * 2 - c * 3]);
    // sum_k 固定顺序：A[0,0]*i[0] + A[0,1]*i[1] + A[0,2]*i[2]
    expect(r.outputs[0]!.data[0]).toBe((2 / 3) * 1 + (-1 / 3) * 2 + (-1 / 3) * 3);
  });

  it('V15 vector_pi：kp 为 parameters 自由常量，自动推定并无端口', () => {
    const e = [0.1, 0.2, 0.3];
    const x = [1, 1, 1];
    const r = evalMatlabProgram(VECTOR_PI, { e, x }, { kp: 2.5 });
    expect(r.diagnostics).toEqual([]);
    expect(r.inputShapes).toEqual({ e: 'vec[3]', x: 'vec[3]' });
    expect(r.outputShapes).toEqual({ u: 'vec[3]' });
    expect(r.outputs[0]!.shape).toBe('vec[3]');
    expect(r.outputs[0]!.data).toEqual(e.map((v, i) => 2.5 * v + x[i]!));
  });

  it('V27 kp * v 与 kp .* v 双写法等价', () => {
    const dotStar = 'function [u] = f(e, x)\n  u = kp .* e + x;\nend';
    const star = 'function [u] = f(e, x)\n  u = kp * e + x;\nend';
    const inputs = { e: [1, -2, 3], x: [0.5, 0.5, 0.5] };
    const a = evalMatlabProgram(dotStar, inputs, { kp: 1.5 });
    const b = evalMatlabProgram(star, inputs, { kp: 1.5 });
    expect(a.diagnostics).toEqual([]);
    expect(b.diagnostics).toEqual([]);
    expect(a.outputs[0]!.data).toEqual(b.outputs[0]!.data);
    expect(a.outputs[0]!.data).toEqual([2, -2.5, 5]);
  });

  it('V22 if/elseif/else、for 静态展开与 all/any、切片形状（R12）', () => {
    const src = [
      'function [y, flag] = branch(x, M)',
      '  row = M(1, :);',
      '  col = M(:, 1);',
      '  s = row(1, 2) + col(2);',
      '  if x > 10',
      '    y = s + 100;',
      '  elseif x > 5',
      '    y = s + 50;',
      '  else',
      '    y = s;',
      '  end',
      '  acc = 0;',
      '  for i = 1:2',
      '    acc = acc + col(i);',
      '  end',
      '  flag = all(col > 0) && any(row > 2);',
      '  y = y + acc;',
      'end',
    ].join('\n');
    const r = evalMatlabProgram(src, { x: 7, M: [[1, 2, 3], [4, 5, 6]] });
    expect(r.diagnostics).toEqual([]);
    // row = [1,2,3] -> mat[1,3]; col = [1,4] -> vec[2]; s = 2+4 = 6; acc = 1+4 = 5
    expect(r.outputs[0]!.data[0]).toBe(56 + 5);
    expect(r.outputs[1]!.data[0]).toBe(1);
    expect(r.outputShapes).toEqual({ y: 'scalar', flag: 'scalar' });

    const sliceSrc = [
      'function [row, col] = slices(M)',
      '  row = M(1, :);',
      '  col = M(:, 1);',
      'end',
    ].join('\n');
    const sr = evalMatlabProgram(sliceSrc, { M: [[1, 2, 3], [4, 5, 6]] });
    expect(sr.diagnostics).toEqual([]);
    expect(sr.outputs[0]!.shape).toBe('mat[1,3]');
    expect(sr.outputs[0]!.data).toEqual([1, 2, 3]);
    expect(sr.outputs[1]!.shape).toBe('vec[2]');
    expect(sr.outputs[1]!.data).toEqual([1, 4]);
  });

  it('V22 输出变量未在所有分支路径确定性赋值报 E_BODY_SYNTAX 并定位输出名', () => {
    const src = 'function [y] = f(x)\n  if x > 0\n    y = 1;\n  end\nend';
    const r = evalMatlabProgram(src, { x: -1 });
    expect(r.outputs).toEqual([]);
    const err = r.diagnostics.find((d) => d.code === 'E_BODY_SYNTAX');
    expect(err?.message).toContain('确定性赋值');
    expect(src.slice(err!.offset.start, err!.offset.end)).toBe('y');
  });

  it('点积 a\' * b、外积 a * b\' 与裸 a * b 报 E_SHAPE', () => {
    const dot = "function [d] = f(a, b)\n  d = a' * b;\nend";
    const outer = "function [M] = f(a, b)\n  M = a * b';\nend";
    const bare = 'function [z] = f(a, b)\n  z = a * b;\nend';
    const inputs = { a: [1, 2, 3], b: [4, 5, 6] };
    const dr = evalMatlabProgram(dot, inputs);
    expect(dr.diagnostics).toEqual([]);
    expect(dr.outputs[0]!.data).toEqual([32]);
    const or = evalMatlabProgram(outer, inputs);
    expect(or.diagnostics).toEqual([]);
    expect(or.outputs[0]!.shape).toBe('mat[3,3]');
    expect(or.outputs[0]!.data).toEqual([4, 5, 6, 8, 10, 12, 12, 15, 18]);
    const br = evalMatlabProgram(bare, inputs);
    expect(br.diagnostics.some((d) => d.code === 'E_SHAPE')).toBe(true);
  });

  it('编译期常量下标越界、原地元素赋值、运行期下标与矩阵右除诊断', () => {
    const oob = 'function [y] = f(v)\n  y = v(4);\nend';
    expect(evalMatlabProgram(oob, { v: [1, 2, 3] }).diagnostics.some((d) => d.code === 'E_TYPE_RANGE')).toBe(true);

    const state = 'function [y] = f(v)\n  v(1) = 7;\n  y = v(1);\nend';
    expect(evalMatlabProgram(state, { v: [1, 2, 3] }).diagnostics.some((d) => d.code === 'E_COMPUTE_STATE')).toBe(true);

    const dyn = 'function [y] = f(v, idx)\n  y = v(idx);\nend';
    expect(evalMatlabProgram(dyn, { v: [1, 2, 3], idx: 2 }).diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('P4'))).toBe(true);

    const rdiv = 'function [y] = f(A, b)\n  y = A / b;\nend';
    expect(evalMatlabProgram(rdiv, { A: [[1, 2], [3, 4]], b: 2 }).diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);
  });

  it('P2 定界循环超 16 报 E_BODY_SYNTAX，超 1024 报 E_SHAPE_RANGE', () => {
    const bounded = 'function [y] = f()\n  y = 0;\n  for i = 1:20\n    y = y + i;\n  end\nend';
    expect(evalMatlabProgram(bounded).diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('P4'))).toBe(true);
    const huge = 'function [y] = f()\n  y = 0;\n  for i = 1:2000\n    y = y + i;\n  end\nend';
    expect(evalMatlabProgram(huge).diagnostics.some((d) => d.code === 'E_SHAPE_RANGE')).toBe(true);
  });

  it('工厂与归约函数：zeros / ones / eye / sum / dot / all / any / mod', () => {
    const src = [
      'function [z, e, I, s, d, a1, a2, m] = f()',
      '  z = zeros(2, 3);',
      '  e = eye(2);',
      '  I = ones(3, 1);',
      '  s = sum(I);',
      '  d = dot([1; 2; 3], [4; 5; 6]);',
      '  a1 = all(I > 0);',
      '  a2 = any(z > 0);',
      '  m = mod(7, 3);',
      'end',
    ].join('\n');
    const r = evalMatlabProgram(src);
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs[0]!.shape).toBe('mat[2,3]');
    expect(r.outputs[0]!.data).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r.outputs[1]!.data).toEqual([1, 0, 0, 1]);
    expect(r.outputs[2]!.shape).toBe('vec[3]');
    expect(r.outputs[3]!.data).toEqual([3]);
    expect(r.outputs[4]!.data).toEqual([32]);
    expect(r.outputs[5]!.data).toEqual([1]);
    expect(r.outputs[6]!.data).toEqual([0]);
    expect(r.outputs[7]!.data).toEqual([1]);
  });

  it('双向规范化广播与禁止单行↔单列自动转换', () => {
    const ok = 'function [y] = f(M, v)\n  y = M + v;\nend';
    const r = evalMatlabProgram(ok, { M: [[1, 2], [3, 4]], v: [10, 20] });
    expect(r.diagnostics).toEqual([]);
    expect(r.outputs[0]!.shape).toBe('mat[2,2]');
    expect(r.outputs[0]!.data).toEqual([11, 12, 23, 24]);

    const bad = 'function [y] = f(M, v)\n  y = M + v;\nend';
    const br = evalMatlabProgram(bad, { M: [[1, 2, 3]], v: [1, 2, 3] });
    expect(br.diagnostics.some((d) => d.code === 'E_SHAPE')).toBe(true);
  });
});

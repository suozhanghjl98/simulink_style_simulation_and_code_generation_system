import { describe, expect, it } from 'vitest';
import { checkMatlabHeaders, parseMatlabProgram, tokenizeMatlab } from './index';

describe('matlab-subset 词法与语法（docs/15 §5.1–5.2）', () => {
  it('词法支持 % 注释、%#pragma、逐元素算子与转置，所有 token 带 offset', () => {
    const src = "% 注释\n%#pragma overflow sat\nfunction [y] = f(x)\n  y = x .* 2 + x';\nend";
    const tokens = tokenizeMatlab(src);
    expect(tokens.some((t) => t.kind === 'pragma' && t.text.includes('overflow sat'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'symbol' && t.text === '.*')).toBe(true);
    for (const t of tokens) {
      expect(src.slice(t.start, t.end)).toBe(t.text);
    }
  });

  it('解析完整函数头、1-based 索引与切片、if/elseif/else、for 与数组字面量', () => {
    const src = [
      'function [y1, y2] = f(x1, x2: vec[3,float64])',
      '  A = [1, 2; 3, 4];',
      '  s = A(1, :);',
      '  c = A(:, 2);',
      '  if x1 > 0',
      '    y1 = s(1) + c(2);',
      '  elseif x1 < 0',
      '    y1 = x2(1);',
      '  else',
      '    y1 = 0;',
      '  end',
      '  for i = 1:3',
      '    y2 = x2(i);',
      '  end',
      'end',
    ].join('\n');
    const { ast, diagnostics } = parseMatlabProgram(src);
    expect(diagnostics).toEqual([]);
    expect(ast.function?.name).toBe('f');
    expect(ast.function?.outputs.map((o) => o.name)).toEqual(['y1', 'y2']);
    expect(ast.function?.params[1]?.type).toMatchObject({ kind: 'vector', size: '3' });
    expect(ast.function?.body.map((s) => s.kind)).toEqual(['assign', 'assign', 'assign', 'if', 'for']);
  });

  it('函数头端口与形状推导（checkMatlabHeaders）', () => {
    const src = 'function [alpha, beta] = clarke(i: vec[3,float64], k: mat[2,3])\n  alpha = 1;\n  beta = 2;\nend';
    const header = checkMatlabHeaders(src);
    expect(header.diagnostics).toEqual([]);
    expect(header.inputs).toEqual(['i', 'k']);
    expect(header.outputs).toEqual(['alpha', 'beta']);
    expect(header.inputShapes).toEqual({ i: 'vec[3]', k: 'mat[2,3]' });
  });

  it('禁止 return、原地元素赋值与链式比较，并给出 offset', () => {
    const ret = 'function [y] = f(x)\n  return\nend';
    const r1 = parseMatlabProgram(ret);
    expect(r1.diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('return'))).toBe(true);
    expect(r1.diagnostics.every((d) => d.offset.start < d.offset.end)).toBe(true);

    const state = 'function [y] = f(x)\n  y = x;\n  y(1) = 2;\nend';
    const r2 = parseMatlabProgram(state);
    const stateErr = r2.diagnostics.find((d) => d.code === 'E_COMPUTE_STATE');
    expect(stateErr).toBeDefined();
    expect(state.slice(stateErr!.offset.start, stateErr!.offset.end)).toContain('y(1)');

    const chain = 'function [y] = f(x)\n  y = 0 < x < 10;\nend';
    const r3 = parseMatlabProgram(chain);
    expect(r3.diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('链式比较'))).toBe(true);
  });

  it('跨方言定向诊断（V16）：@ / np. / def / 0-based 下标指向精确 offset', () => {
    const cases: Array<{ src: string; needle: string; code: string }> = [
      { src: 'function [y] = f(a, b)\n  y = a @ b;\nend', needle: '@', code: 'E_BODY_OPERATOR' },
      { src: 'function [y] = f(a)\n  y = np.zeros(2);\nend', needle: 'np.zeros', code: 'E_BODY_SYNTAX' },
      { src: 'def f(x):\n    return x\n', needle: 'def', code: 'E_BODY_SYNTAX' },
      { src: 'function [y] = f(v)\n  y = v(0);\nend', needle: '0', code: 'E_BODY_SYNTAX' },
      { src: 'function [y] = f(v)\n  y = v[0];\nend', needle: '[', code: 'E_BODY_SYNTAX' },
      { src: 'function [y] = f(x)\n  if x > 0\n    y = 1;\n  elif x < 0\n    y = -1;\n  end\nend', needle: 'elif', code: 'E_BODY_SYNTAX' },
    ];
    for (const { src, needle, code } of cases) {
      const { diagnostics } = parseMatlabProgram(src);
      const hit = diagnostics.find((d) => d.code === code && d.message.includes('language'));
      expect(hit, `未命中 ${needle}`).toBeDefined();
      expect(src.slice(hit!.offset.start, hit!.offset.end)).toBe(needle);
    }
  });

  it('废弃 %#pragma const 校验（V25）：非法名字报 E_BODY_SYNTAX 并定位名字', () => {
    const src = '%#pragma const kp\nfunction [u] = vector_pi(e, x)\n  u = kp .* e + x;\nend';
    const bad = parseMatlabProgram(src, { parameters: {} });
    const err = bad.diagnostics.find((d) => d.code === 'E_BODY_SYNTAX');
    expect(err).toBeDefined();
    expect(src.slice(err!.offset.start, err!.offset.end)).toBe('kp');

    const good = parseMatlabProgram(src, { parameters: { kp: { value: 2 } } });
    expect(good.diagnostics).toEqual([]);
  });

  it('自由常量与输入端口撞名时报错，不静默优先取常量（R24）', () => {
    const src = 'function [y] = f(kp)\n  y = kp;\nend';
    const { diagnostics } = checkMatlabHeaders(src, { parameters: { kp: { value: 2 } } });
    expect(diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('同名'))).toBe(true);
  });
});

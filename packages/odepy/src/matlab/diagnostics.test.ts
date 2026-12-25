import { describe, expect, it } from 'vitest';
import {
  checkMatlabHeaders,
  evalMatlabProgram,
  parseMatlabProgram,
} from './index';

describe('matlab-subset 定向诊断与 offset（V16 / V22 / V25）', () => {
  it('V16：@ 命中 E_BODY_OPERATOR 并给出 * 与 language=odepy 提示及精确 offset', () => {
    const src = 'function [y] = f(a, b)\n  y = a @ b;\nend';
    const { diagnostics } = parseMatlabProgram(src);
    const d = diagnostics.find((x) => x.code === 'E_BODY_OPERATOR');
    expect(d).toBeDefined();
    expect(src.slice(d!.offset.start, d!.offset.end)).toBe('@');
    expect(d!.hint).toContain('`*`');
    expect(d!.hint).toContain('language');
    expect(d!.message).toContain('odepy');
  });

  it('V16：import numpy / True / False / 0-based 下标均给出定向提示', () => {
    const cases = [
      'import numpy as np\ndef f(x):\n    return x\n',
      'function [y] = f(x)\n  y = True;\nend',
      'function [y] = f(x)\n  y = False;\nend',
      'function [y] = f(v)\n  y = v(0);\nend',
    ];
    for (const src of cases) {
      const { diagnostics } = parseMatlabProgram(src);
      expect(diagnostics.length, src).toBeGreaterThan(0);
      expect(diagnostics.some((d) => d.message.includes('language')), src).toBe(true);
      for (const d of diagnostics) {
        expect(d.offset.start).toBeGreaterThanOrEqual(0);
        expect(d.offset.end).toBeGreaterThanOrEqual(d.offset.start);
        expect(d.offset.end).toBeLessThanOrEqual(src.length);
      }
    }
  });

  it('V25：%#pragma const 名字不在 parameters 或在形参中报 E_BODY_SYNTAX 且定位到名字', () => {
    const src = '%#pragma const kp\nfunction [u] = vector_pi(e, x)\n  u = kp .* e + x;\nend';
    const bad = parseMatlabProgram(src, { parameters: {} });
    const err = bad.diagnostics.find((d) => d.message.includes('%#pragma const'));
    expect(err?.code).toBe('E_BODY_SYNTAX');
    expect(src.slice(err!.offset.start, err!.offset.end)).toBe('kp');

    const collision = '%#pragma const e\nfunction [u] = vector_pi(e, x)\n  u = e;\nend';
    const h = checkMatlabHeaders(collision, { parameters: { e: { value: 1 } } });
    expect(h.diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('同名'))).toBe(true);

    const ok = parseMatlabProgram(src, { parameters: { kp: { value: 0.5 } } });
    expect(ok.diagnostics).toEqual([]);
  });

  it('V22：if 分支缺 else 时输出未确定性赋值，offset 指向输出变量', () => {
    const src = 'function [y1, y2] = f(x)\n  y2 = 1;\n  if x > 0\n    y1 = x;\n  end\nend';
    const r = evalMatlabProgram(src, { x: -1 });
    const err = r.diagnostics.find((d) => d.message.includes('确定性赋值'));
    expect(err?.code).toBe('E_BODY_SYNTAX');
    expect(src.slice(err!.offset.start, err!.offset.end)).toBe('y1');
    expect(r.outputs).toEqual([]);
  });

  it('V22：if/else 两分支均赋值时通过；end 索引禁止', () => {
    const ok = 'function [y] = f(x)\n  if x > 0\n    y = 1;\n  else\n    y = -1;\n  end\nend';
    expect(evalMatlabProgram(ok, { x: -2 }).diagnostics).toEqual([]);
    expect(evalMatlabProgram(ok, { x: -2 }).outputs[0]!.data).toEqual([-1]);

    const endIndex = 'function [y] = f(v)\n  y = v(end);\nend';
    const r = parseMatlabProgram(endIndex);
    expect(r.diagnostics.some((d) => d.code === 'E_BODY_SYNTAX' && d.message.includes('end 索引'))).toBe(true);
  });

  it('标量与转置、类型冲突、形状冲突均带 offset', () => {
    const scalarTranspose = "function [y] = f(x)\n  y = x';\nend";
    const t = evalMatlabProgram(scalarTranspose, { x: 2 });
    expect(t.diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);
    expect(t.diagnostics[0]!.offset).toBeDefined();

    const dtype = 'function [y] = f(e)\n  y = 2 * e;\nend';
    const dt = evalMatlabProgram(dtype, { e: [1, 2] }, {}, { defaultFloat: 'float32' });
    expect(dt.diagnostics).toEqual([]);
    expect(dt.outputs[0]!.dtype).toBe('float32');

    const rowCol = 'function [y] = f(a, b)\n  y = a + b;\nend';
    const rc = evalMatlabProgram(rowCol, { a: [[1, 2, 3]], b: [1, 2, 3] });
    expect(rc.diagnostics.some((d) => d.code === 'E_SHAPE')).toBe(true);
  });
});

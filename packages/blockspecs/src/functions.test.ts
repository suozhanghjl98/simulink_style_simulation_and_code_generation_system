import { describe, expect, it } from 'vitest';
import type { FunctionSpec } from '@ode/contracts';
import {
  FUNCTION_SPEC_IDS,
  FUNCTION_SPEC_LIST,
  FUNCTION_SPECS,
  REAL_PROMOTION,
  applyCodegenTemplate,
  checkTemplateArity,
  templatePlaceholders,
} from './functions';

interface EvalCase {
  args: number[];
  expected: number;
  tolerance?: number;
}
interface EvalCases {
  positive: EvalCase[];
  /** 含负操作数的用例 */
  negative: EvalCase[];
  /** 0 / -0 / NaN / Infinity / 边界相等值 */
  boundary: EvalCase[];
}

/** 精确期望值 */
const c = (expected: number, ...args: number[]): EvalCase => ({ args, expected });
/** 超越函数用容差 */
const t = (expected: number, tolerance: number, ...args: number[]): EvalCase => ({
  args,
  expected,
  tolerance,
});
const EPS = 1e-12;

/**
 * 每个注册算子都有正例、负例与边界值用例；期望值独立于 eval 本身手写，
 * 避免用被测实现自证。
 */
const EVAL_CASES: Record<string, EvalCases> = {
  add: {
    positive: [c(5, 2, 3), c(7.5, 3.25, 4.25)],
    negative: [c(-5, -2, -3), c(-1, -4, 3)],
    boundary: [c(0, 0, -0), c(Infinity, Number.MAX_VALUE, Number.MAX_VALUE), c(NaN, Infinity, -Infinity)],
  },
  sub: {
    positive: [c(2, 5, 3), c(0.5, 2.25, 1.75)],
    negative: [c(-2, -5, -3), c(-7, -4, 3)],
    boundary: [c(0, 0, 0), c(NaN, Infinity, Infinity)],
  },
  mul: {
    positive: [c(12, 3, 4), c(2.5, 1.25, 2)],
    negative: [c(-12, -3, 4), c(12, -3, -4)],
    boundary: [c(NaN, 0, Infinity), c(-0, -0, 2), c(Infinity, Infinity, 2)],
  },
  div: {
    positive: [c(3, 12, 4), c(2.5, 5, 2)],
    negative: [c(-3, -12, 4), c(3, -12, -4)],
    boundary: [c(Infinity, 1, 0), c(-Infinity, -1, 0), c(NaN, 0, 0), c(0, 0, 3)],
  },
  floordiv: {
    positive: [c(2, 7, 3), c(3, 9, 3)],
    negative: [c(-3, -7, 3), c(-4, 7, -2), c(2, -7, -3)],
    boundary: [c(Infinity, 1, 0), c(-Infinity, -1, 0), c(NaN, 0, 0), c(0, 0, 3)],
  },
  mod: {
    positive: [c(1, 7, 3), c(0, 9, 3)],
    negative: [c(2, -7, 3), c(-1, -7, -3), c(-2, 7, -3)],
    boundary: [c(NaN, 5, 0), c(NaN, 0, 0), c(NaN, Infinity, 2), c(0, -0, 3)],
  },
  pow: {
    positive: [c(8, 2, 3), c(1, 7, 0)],
    negative: [c(0.25, 2, -2), c(-8, -2, 3)],
    boundary: [c(1, 0, 0), c(NaN, -1, 0.5), c(3, 9, 0.5)],
  },
  neg: {
    positive: [c(-3, 3), c(-0.25, 0.25)],
    negative: [c(3, -3), c(1.5, -1.5)],
    boundary: [c(-0, 0), c(-Infinity, Infinity), c(NaN, NaN)],
  },
  and: {
    positive: [c(3, 2, 3), c(2, 1, 2)],
    negative: [c(-3, -2, -3), c(0, -2, 0), c(-5, 1, -5)],
    boundary: [c(2, NaN, 2), c(0, 0, 5), c(-0, -0, 5), c(3, Infinity, 3)],
  },
  or: {
    positive: [c(2, 2, 3), c(3, 0, 3)],
    negative: [c(-2, -2, 3), c(-5, 0, -5), c(-2, -2, -3)],
    boundary: [c(NaN, NaN, 5), c(5, -0, 5), c(Infinity, Infinity, 0)],
  },
  not: {
    positive: [c(0, 3), c(0, 0.25)],
    negative: [c(0, -3), c(0, -0.25)],
    boundary: [c(1, 0), c(1, -0), c(0, NaN), c(0, Infinity), c(0, -Infinity)],
  },
  gain: {
    positive: [c(12, 3, 4), c(6, 3, 2)],
    negative: [c(-12, 3, -4), c(12, -3, -4)],
    boundary: [c(0, 0, 2), c(Infinity, 2, Infinity), c(NaN, 0, Infinity)],
  },
  min: {
    positive: [c(2, 3, 2), c(1.5, 1.5, 4)],
    negative: [c(-3, -3, -2), c(-5, 2, -5)],
    boundary: [c(2, NaN, 2), c(-0, 0, -0), c(-Infinity, -Infinity, 0)],
  },
  max: {
    positive: [c(3, 3, 2), c(4, 1.5, 4)],
    negative: [c(-2, -3, -2), c(2, 2, -5)],
    boundary: [c(2, NaN, 2), c(0, 0, -0), c(0, -Infinity, 0)],
  },
  sat: {
    positive: [c(3, 5, 0, 3), c(2, 2, 0, 3)],
    negative: [c(-2, -5, -2, 2), c(0, -1, 0, 3)],
    boundary: [c(2, 2, 2, 3), c(3, 3, 0, 3), c(NaN, NaN, 0, 3)],
  },
  clamp: {
    positive: [c(3, 5, 0, 3), c(2, 2, 0, 3)],
    negative: [c(-2, -5, -2, 2), c(0, -1, 0, 3)],
    boundary: [c(2, 2, 2, 3), c(3, 3, 0, 3), c(NaN, NaN, 0, 3)],
  },
  sin: {
    positive: [c(0, 0), t(1, EPS, Math.PI / 2)],
    negative: [t(-1, EPS, -Math.PI / 2), t(-0, EPS, -Math.PI)],
    boundary: [t(1, EPS, Math.PI / 2), t(0, EPS, Math.PI), c(NaN, NaN)],
  },
  cos: {
    positive: [c(1, 0), t(0, EPS, Math.PI / 2)],
    negative: [t(-1, EPS, -Math.PI), t(0, EPS, -Math.PI / 2)],
    boundary: [t(0, EPS, Math.PI / 2), t(-1, EPS, Math.PI), c(NaN, NaN)],
  },
  tan: {
    positive: [c(0, 0), t(1, EPS, Math.PI / 4)],
    negative: [t(-1, EPS, -Math.PI / 4), t(0, EPS, -Math.PI)],
    boundary: [t(1, EPS, Math.PI / 4), t(0, EPS, Math.PI), c(NaN, Infinity)],
  },
  atan: {
    positive: [c(0, 0), t(Math.PI / 4, EPS, 1)],
    negative: [t(-Math.PI / 4, EPS, -1), t(-Math.PI / 2, EPS, -Infinity)],
    boundary: [t(0, EPS, 0), t(Math.PI / 2, EPS, Infinity), c(NaN, NaN)],
  },
  atan2: {
    positive: [t(Math.PI / 4, EPS, 1, 1), t(Math.PI / 2, EPS, 1, 0)],
    negative: [t(-3 * Math.PI / 4, EPS, -1, -1), t(-Math.PI / 4, EPS, -1, 1)],
    boundary: [c(0, 0, 0), t(Math.PI, EPS, 0, -1), c(NaN, NaN, 1)],
  },
  sqrt: {
    positive: [c(3, 9), c(1, 1)],
    negative: [c(NaN, -1), c(NaN, -Infinity)],
    boundary: [c(0, 0), c(Infinity, Infinity), c(NaN, NaN)],
  },
  abs: {
    positive: [c(3, 3), c(0.5, 0.5)],
    negative: [c(3, -3), c(1.5, -1.5)],
    boundary: [c(0, -0), c(Infinity, -Infinity), c(NaN, NaN)],
  },
  sign: {
    positive: [c(1, 3), c(1, 0.25)],
    negative: [c(-1, -3), c(-1, -0.25)],
    boundary: [c(0, 0), c(0, -0), c(0, NaN), c(1, Infinity), c(-1, -Infinity)],
  },
  exp: {
    positive: [c(1, 0), t(Math.E, EPS, 1)],
    negative: [t(Math.exp(-1), EPS, -1), t(0, EPS, -Infinity)],
    boundary: [c(1, 0), c(Infinity, Infinity), c(NaN, NaN)],
  },
  log: {
    positive: [c(0, 1), t(1, EPS, Math.E)],
    negative: [c(NaN, -1), c(NaN, -Infinity)],
    boundary: [c(-Infinity, 0), c(Infinity, Infinity), c(NaN, NaN)],
  },
  tanh: {
    positive: [c(0, 0), t(Math.tanh(1), EPS, 1)],
    negative: [t(-Math.tanh(1), EPS, -1), t(-1, EPS, -Infinity)],
    boundary: [c(-0, -0), c(1, Infinity), c(NaN, NaN)],
  },
  mux: {
    positive: [c(5, 1, 5, 9), c(9, 0, 5, 9)],
    negative: [c(-9, 0, -5, -9), c(-5, -1, -5, -9)],
    boundary: [c(0, 0, 0, 0), c(5, NaN, 5, 9), c(Infinity, 1, Infinity, 0)],
  },
  demux: {
    positive: [c(5, 5, 1), c(0, 5, 0)],
    negative: [c(-5, -5, 1), c(0, -5, 0)],
    boundary: [c(5, 5, NaN), c(0, 0, 0), c(Infinity, Infinity, 1)],
  },
  lt: {
    positive: [c(1, 1, 2), c(0, 3, 2)],
    negative: [c(1, -2, -1), c(0, -1, -2)],
    boundary: [c(0, 2, 2), c(0, NaN, 2), c(0, Infinity, Infinity)],
  },
  le: {
    positive: [c(1, 1, 2), c(0, 3, 2)],
    negative: [c(1, -2, -1), c(0, -1, -2)],
    boundary: [c(1, 2, 2), c(1, 0, -0), c(0, NaN, 2)],
  },
  gt: {
    positive: [c(1, 2, 1), c(0, 1, 2)],
    negative: [c(1, -1, -2), c(0, -2, -1)],
    boundary: [c(0, 2, 2), c(0, NaN, 2), c(0, -Infinity, -Infinity)],
  },
  ge: {
    positive: [c(1, 2, 1), c(0, 1, 2)],
    negative: [c(1, -1, -2), c(0, -2, -1)],
    boundary: [c(1, 2, 2), c(1, -0, 0), c(0, NaN, 2)],
  },
  eq: {
    positive: [c(1, 2, 2), c(0, 2, 3)],
    negative: [c(1, -2, -2), c(0, -2, -3)],
    boundary: [c(1, 0, -0), c(0, NaN, NaN), c(1, Infinity, Infinity)],
  },
  ne: {
    positive: [c(1, 2, 3), c(0, 2, 2)],
    negative: [c(1, -2, -3), c(0, -2, -2)],
    boundary: [c(0, 0, -0), c(1, NaN, NaN), c(0, Infinity, Infinity)],
  },
  identity: {
    positive: [c(3, 3), c(0.5, 0.5)],
    negative: [c(-3, -3), c(-1.5, -1.5)],
    boundary: [c(NaN, NaN), c(-0, -0), c(Infinity, Infinity)],
  },
};

function expectEval(spec: FunctionSpec, testCase: EvalCase): void {
  const actual = spec.eval(...testCase.args);
  if (Number.isNaN(testCase.expected)) {
    expect(Number.isNaN(actual), `${spec.id}(${testCase.args}) should be NaN`).toBe(true);
  } else if (testCase.tolerance !== undefined) {
    expect(
      Math.abs(actual - testCase.expected),
      `${spec.id}(${testCase.args}) = ${actual}, expected ${testCase.expected}`,
    ).toBeLessThanOrEqual(testCase.tolerance);
  } else {
    expect(
      Object.is(actual, testCase.expected),
      `${spec.id}(${testCase.args}) = ${actual}, expected ${testCase.expected}`,
    ).toBe(true);
  }
}

describe('FunctionSpec 注册表数据', () => {
  it('覆盖受限函数体允许的全部算子且 ID 唯一', () => {
    expect(new Set(FUNCTION_SPEC_IDS).size).toBe(FUNCTION_SPEC_IDS.length);
    expect(Object.keys(FUNCTION_SPECS)).toEqual([...FUNCTION_SPEC_IDS]);
    for (const op of [
      'add', 'sub', 'mul', 'div', 'floordiv', 'mod', 'pow', 'neg', 'gain', 'min', 'max', 'sat', 'clamp',
      'sin', 'cos', 'tan', 'atan', 'atan2', 'sqrt', 'abs', 'exp', 'log', 'tanh', 'sign',
      'mux', 'demux', 'lt', 'le', 'gt', 'ge', 'eq', 'ne', 'and', 'or', 'not', 'identity',
    ]) {
      expect(FUNCTION_SPEC_IDS).toContain(op);
    }
  });

  it('每个算子都有 ID、签名、eval、C99 模板与数值类型规则', () => {
    for (const spec of FUNCTION_SPEC_LIST) {
      expect(spec.id.length).toBeGreaterThan(0);
      expect(typeof spec.eval).toBe('function');
      expect(spec.signature.params.length).toBe(spec.signature.arity);
      expect(spec.signature.params.every((p) => p.name.length > 0)).toBe(true);
      expect(['real', 'vector', 'boolean']).toContain(spec.signature.returns);
      expect(['ieee', 'sat', 'wrap']).toContain(spec.numericRules.overflow);
      expect(spec.numericRules.promotion).toBeTruthy();
      expect(spec.codegenTemplate.length).toBeGreaterThan(0);
      expect(spec.codegenTemplate).not.toContain('malloc');
    }
  });

  it('每个算子的模板占位符与签名 arity 完全一致', () => {
    for (const spec of FUNCTION_SPEC_LIST) {
      expect(checkTemplateArity(spec).ok, checkTemplateArity(spec).message).toBe(true);
      expect(templatePlaceholders(spec.codegenTemplate)).toEqual(
        Array.from({ length: spec.signature.arity }, (_, i) => i),
      );
    }
  });

  it('用例表完整覆盖每个 eval（正例 / 负例 / 边界值）', () => {
    expect(Object.keys(EVAL_CASES).sort()).toEqual([...FUNCTION_SPEC_IDS].sort());
    for (const id of FUNCTION_SPEC_IDS) {
      expect(EVAL_CASES[id].positive.length, `${id} positive`).toBeGreaterThan(0);
      expect(EVAL_CASES[id].negative.length, `${id} negative`).toBeGreaterThan(0);
      expect(EVAL_CASES[id].boundary.length, `${id} boundary`).toBeGreaterThan(0);
    }
  });
});

describe('eval：逐算子的正例、负例、边界值与纯函数性', () => {
  for (const spec of FUNCTION_SPEC_LIST) {
    describe(spec.id, () => {
      const cases = EVAL_CASES[spec.id];
      it('正例', () => {
        for (const testCase of cases.positive) expectEval(spec, testCase);
      });
      it('负操作数用例', () => {
        for (const testCase of cases.negative) expectEval(spec, testCase);
      });
      it('边界值（0 / -0 / NaN / Infinity / 相等）', () => {
        for (const testCase of cases.boundary) expectEval(spec, testCase);
      });
      it('重复求值逐位一致且不改变注册表（纯函数）', () => {
        const args = cases.positive[0].args;
        const first = spec.eval(...args);
        const second = spec.eval(...args);
        expect(Object.is(first, second) || (Number.isNaN(first) && Number.isNaN(second))).toBe(true);
        expect(spec.eval).toBe(FUNCTION_SPECS[spec.id].eval);
        expect(FUNCTION_SPEC_LIST.find((s) => s.id === spec.id)).toBe(spec);
      });
      it('参数个数为 arity 时不抛异常', () => {
        const args = Array.from({ length: spec.signature.arity }, (_, i) => i + 1);
        expect(() => spec.eval(...args)).not.toThrow();
      });
    });
  }
});

describe('codegenTemplate / applyCodegenTemplate', () => {
  it('数值类型规则采用 real_t  IEEE-754 口径', () => {
    for (const spec of FUNCTION_SPEC_LIST) {
      expect(spec.numericRules.input === 'real' || spec.numericRules.input === 'boolean').toBe(true);
      expect(spec.numericRules.promotion === REAL_PROMOTION || spec.numericRules.promotion?.includes('boolean')).toBe(true);
    }
  });

  it('代入操作数生成 C99 表达式', () => {
    expect(applyCodegenTemplate(FUNCTION_SPECS.add, ['v[0]', 'v[1]'])).toBe('((v[0]) + (v[1]))');
    expect(applyCodegenTemplate(FUNCTION_SPECS.gain, ['v[0]', 'const.kp'])).toBe('((v[0]) * (const.kp))');
    expect(applyCodegenTemplate(FUNCTION_SPECS.sqrt, ['v[0]'])).toBe('sqrt((v[0]))');
    expect(applyCodegenTemplate(FUNCTION_SPECS.atan2, ['a', 'b'])).toBe('atan2((a), (b))');
    expect(applyCodegenTemplate(FUNCTION_SPECS.sign, ['v[0]'])).toBe(
      '((v[0]) < 0.0 ? -1.0 : ((v[0]) > 0.0 ? 1.0 : 0.0))',
    );
  });

  it('sat 的重复占位符全部被替换', () => {
    const out = applyCodegenTemplate(FUNCTION_SPECS.sat, ['v[0]', 'lo', 'hi']);
    expect(out).not.toContain('{');
    expect(out).toBe('((v[0]) < (lo) ? (lo) : ((v[0]) > (hi) ? (hi) : (v[0])))');
  });

  it('操作数个数不符时明确报错', () => {
    expect(() => applyCodegenTemplate(FUNCTION_SPECS.add, ['v[0]'])).toThrow(/expected 2 operands/);
    expect(() => applyCodegenTemplate(FUNCTION_SPECS.sat, ['a', 'b', 'c', 'd'])).toThrow(/expected 3 operands/);
  });
});

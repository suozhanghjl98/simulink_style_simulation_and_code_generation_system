import { describe, expect, it } from 'vitest';
import type { FunctionSpec } from '@ode/contracts';
import {
  BINARY_OPERATOR_IDS,
  UNARY_OPERATOR_IDS,
  resolveBinaryOperatorId,
  resolveUnaryOperatorId,
} from '../../compiler/src/body/operators';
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
  band: {
    positive: [c(8, 12, 10), c(3, 7, 3), c(15, 255, 15)],
    negative: [c(5, -1, 5), c(0, -8, 7), c(-7, -3, -5)],
    boundary: [
      c(0, 0, 123), c(0, 2147483647, -2147483648),
      c(-2147483648, -2147483648, -2147483648), c(5, 5.9, 7.2),
    ],
  },
  bor: {
    positive: [c(15, 12, 3), c(7, 5, 2), c(12, 8, 4)],
    negative: [c(-1, -1, 0), c(-5, -8, 3), c(-1, -3, -5)],
    boundary: [
      c(-1, 2147483647, -2147483648), c(0, 0, -0),
      c(-2147483648, -2147483648, 0), c(7, 3.9, 4.2),
    ],
  },
  bxor: {
    positive: [c(15, 12, 3), c(1, 5, 4), c(6, 3, 5)],
    negative: [c(-1, 0, -1), c(-5, -8, 3), c(6, -3, -5)],
    boundary: [
      c(-1, 2147483647, -2147483648), c(0, -2147483648, -2147483648),
      c(0, 0, -0), c(6, -3.9, -5.2),
    ],
  },
  bnot: {
    positive: [c(-1, 0), c(-6, 5), c(-256, 255)],
    negative: [c(0, -1), c(7, -8), c(4, -5)],
    boundary: [
      c(-2147483648, 2147483647), c(2147483647, -2147483648),
      c(-1, -0), c(-4, 3.9),
    ],
  },
  shl: {
    positive: [c(8, 1, 3), c(12, 3, 2), c(16, 1, 4)],
    negative: [c(-8, -1, 3), c(-16, -2, 3), c(-2147483648, 1, 31)],
    boundary: [
      c(1, 1, 0), c(1, 1, 32), c(2, 1, 33), c(1, 1, 64),
      c(2, 1, -31), c(256, 1, 1000), c(-2, 2147483647, 1),
      c(0, -2147483648, 1), c(-2147483648, -2147483648, 0), c(6, 3.9, 1.7),
    ],
  },
  shr: {
    positive: [c(1, 8, 3), c(3, 15, 2), c(0, 1, 31)],
    negative: [c(-1, -8, 3), c(-2, -8, 2), c(-1073741824, -2147483648, 1)],
    boundary: [
      c(-1, -2147483648, 31), c(0, 2147483647, 31), c(8, 8, 32),
      c(4, 8, 33), c(4, 8, -31), c(-1, -1, 1000),
      c(-2147483648, -2147483648, 0), c(1, 3.9, 1.7), c(-3, -3.9, 0),
    ],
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

/** 既有 36 个算子（位运算注册前的冻结集合，用于验证 legacy 口径未受影响） */
const LEGACY_OPERATOR_IDS = [
  'add', 'sub', 'mul', 'div', 'floordiv', 'mod', 'pow', 'neg', 'and', 'or', 'not', 'gain',
  'min', 'max', 'sat', 'clamp', 'sin', 'cos', 'tan', 'atan', 'atan2', 'sqrt', 'abs', 'exp',
  'log', 'tanh', 'sign', 'mux', 'demux', 'lt', 'le', 'gt', 'ge', 'eq', 'ne', 'identity',
] as const;

const BITWISE_OPERATOR_IDS = ['band', 'bor', 'bxor', 'bnot', 'shl', 'shr'] as const;

describe('FunctionSpec 注册表数据', () => {
  it('覆盖受限函数体允许的全部算子与 6 个位运算算子，ID 唯一且 legacy 36 个顺序不变', () => {
    expect(new Set(FUNCTION_SPEC_IDS).size).toBe(FUNCTION_SPEC_IDS.length);
    expect(Object.keys(FUNCTION_SPECS)).toEqual([...FUNCTION_SPEC_IDS]);
    expect(LEGACY_OPERATOR_IDS).toHaveLength(36);
    expect([...FUNCTION_SPEC_IDS]).toEqual([...LEGACY_OPERATOR_IDS, ...BITWISE_OPERATOR_IDS]);
    for (const op of BITWISE_OPERATOR_IDS) {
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
  it('数值类型规则采用 real_t  IEEE-754 口径（位运算按 int32 补码口径，legacy 36 个不变）', () => {
    for (const spec of FUNCTION_SPEC_LIST) {
      expect(spec.numericRules.input === 'real' || spec.numericRules.input === 'boolean').toBe(true);
      expect(
        spec.numericRules.promotion === REAL_PROMOTION ||
          spec.numericRules.promotion?.includes('boolean') ||
          spec.numericRules.promotion?.includes('int32'),
      ).toBe(true);
    }
    for (const id of LEGACY_OPERATOR_IDS) {
      const spec = FUNCTION_SPECS[id]!;
      expect(spec.numericRules.promotion === REAL_PROMOTION || spec.numericRules.promotion?.includes('boolean')).toBe(true);
      expect(spec.numericRules.overflow).not.toBe('wrap');
    }
    for (const id of BITWISE_OPERATOR_IDS) {
      expect(FUNCTION_SPECS[id]!.numericRules.overflow).toBe('wrap');
      expect(FUNCTION_SPECS[id]!.numericRules.promotion).toContain('int32');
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

/* ---------------- 位运算：C99 模板的手工求值（独立于 spec.eval） ---------------- */

type CIntKind = 'i32' | 'u32';
interface CIntValue { readonly kind: CIntKind; readonly bits: number; }
interface CToken { kind: 'cast' | 'num' | 'ident' | 'op' | 'lparen' | 'rparen'; text: string; }

const C99_BINARY_BP: Readonly<Record<string, number>> = {
  '|': 1, '^': 2, '&': 3, '<<': 4, '>>': 4, '+': 5, '-': 5,
};

function tokenizeC99Bitwise(source: string): CToken[] {
  const tokens: CToken[] = [];
  let rest = source;
  while (rest.length > 0) {
    const ws = /^\s+/.exec(rest);
    if (ws) { rest = rest.slice(ws[0].length); continue; }
    const cast = /^\((int32_t|uint32_t)\)/.exec(rest);
    if (cast) {
      tokens.push({ kind: 'cast', text: cast[1]! });
      rest = rest.slice(cast[0].length);
      continue;
    }
    const num = /^(?:0x[0-9A-Fa-f]+|\d+(?:\.\d+)?)u?/.exec(rest);
    if (num) {
      tokens.push({ kind: 'num', text: num[0] });
      rest = rest.slice(num[0].length);
      continue;
    }
    const ident = /^[A-Za-z_]\w*/.exec(rest);
    if (ident) {
      tokens.push({ kind: 'ident', text: ident[0] });
      rest = rest.slice(ident[0].length);
      continue;
    }
    const op = /^(<<|>>|[~&|^+\-()])/.exec(rest);
    if (!op) throw new Error(`无法识别的 C99 位运算模板片段: ${rest.slice(0, 24)}`);
    tokens.push(op[0] === '(' ? { kind: 'lparen', text: '(' }
      : op[0] === ')' ? { kind: 'rparen', text: ')' }
        : { kind: 'op', text: op[0] });
    rest = rest.slice(op[0].length);
  }
  return tokens;
}

/**
 * 按 C99 语义手工求值位运算模板：中间值带 i32/u32 标签，
 * 对有符号数直接 << / >> 一律报错（即模板不得含 C99 UB 或实现定义行为）。
 */
function evalC99BitwiseTemplate(template: string, env: Readonly<Record<string, number>>): number {
  const tokens = tokenizeC99Bitwise(template);
  let pos = 0;
  const take = (): CToken => {
    const tok = tokens[pos];
    if (!tok) throw new Error('C99 模板意外结束');
    pos += 1;
    return tok;
  };
  const peek = (): CToken | undefined => tokens[pos];
  const expect = (kind: CToken['kind'], text?: string): void => {
    const tok = take();
    if (tok.kind !== kind || (text !== undefined && tok.text !== text)) {
      throw new Error(`C99 模板期望 ${text ?? kind}，实际 ${tok.text}`);
    }
  };
  const int32Val = (bits: number): CIntValue => ({ kind: 'i32', bits: bits >>> 0 });
  const uint32Val = (bits: number): CIntValue => ({ kind: 'u32', bits: bits >>> 0 });

  const parseBinary = (minBp: number): CIntValue => {
    let left = parseUnary();
    for (;;) {
      const tok = peek();
      if (!tok || tok.kind !== 'op' || C99_BINARY_BP[tok.text] === undefined) break;
      const bp = C99_BINARY_BP[tok.text]!;
      if (bp < minBp) break;
      take();
      const right = parseBinary(bp + 1);
      const s = right.bits & 31;
      const kind: CIntKind = left.kind === 'u32' || right.kind === 'u32' ? 'u32' : 'i32';
      switch (tok.text) {
        case '<<':
          if (left.kind !== 'u32') throw new Error('模板对有符号数左移（C99 UB）');
          left = uint32Val(left.bits << s);
          break;
        case '>>':
          if (left.kind !== 'u32') throw new Error('模板对有符号数右移（C99 实现定义）');
          left = uint32Val(left.bits >>> s);
          break;
        case '&': left = { kind, bits: (left.bits & right.bits) >>> 0 }; break;
        case '|': left = { kind, bits: (left.bits | right.bits) >>> 0 }; break;
        case '^': left = { kind, bits: (left.bits ^ right.bits) >>> 0 }; break;
        case '+': left = { kind, bits: (left.bits + right.bits) >>> 0 }; break;
        case '-': left = { kind, bits: (left.bits - right.bits) >>> 0 }; break;
      }
    }
    return left;
  };

  const parseUnary = (): CIntValue => {
    const tok = take();
    if (tok.kind === 'cast') {
      const operand = parseUnary();
      return tok.text === 'int32_t' ? int32Val(operand.bits) : uint32Val(operand.bits);
    }
    if (tok.kind === 'op' && tok.text === '~') {
      const operand = parseUnary();
      return { kind: operand.kind, bits: (~operand.bits) >>> 0 };
    }
    if (tok.kind === 'lparen') {
      const value = parseBinary(0);
      expect('rparen');
      return value;
    }
    if (tok.kind === 'num') {
      const unsigned = tok.text.endsWith('u');
      const raw = tok.text.replace(/u$/, '');
      const value = raw.startsWith('0x') ? parseInt(raw, 16) : Number(raw);
      return unsigned ? uint32Val(value) : int32Val(value);
    }
    if (tok.kind === 'ident') {
      const value = env[tok.text];
      if (value === undefined) throw new Error(`模板含未知变量: ${tok.text}`);
      return int32Val(Math.trunc(value));
    }
    throw new Error(`C99 模板意外的记号: ${tok.text}`);
  };

  const result = parseBinary(0);
  if (pos !== tokens.length) throw new Error('C99 模板存在未消费的记号');
  return int32Val(result.bits).bits | 0;
}

/** int32 可表示的输入（含小数截断、>=32/负移位量、INT32_MIN/MAX），C99 double→int32_t 转换有定义 */
const C99_INT32_INPUTS = [
  0, -0, 1, -1, 2, -2, 3, 5, -8, 31, 32, 33, 63, 64, 1000,
  2147483647, -2147483648, 3.9, -3.9,
];

describe('位运算：eval 与 C99 模板的手工求值一致性', () => {
  it('模板括号配平、占位符一致且使用目标位运算符与 31u 掩码', () => {
    for (const id of BITWISE_OPERATOR_IDS) {
      const spec = FUNCTION_SPECS[id]!;
      expect(checkTemplateArity(spec).ok, checkTemplateArity(spec).message).toBe(true);
      let depth = 0;
      for (const ch of spec.codegenTemplate) {
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        expect(depth).toBeGreaterThanOrEqual(0);
      }
      expect(depth).toBe(0);
      expect(spec.codegenTemplate).toContain('int32_t');
    }
    expect(FUNCTION_SPECS.band.codegenTemplate).toContain('&');
    expect(FUNCTION_SPECS.bor.codegenTemplate).toContain('|');
    expect(FUNCTION_SPECS.bxor.codegenTemplate).toContain('^');
    expect(FUNCTION_SPECS.bnot.codegenTemplate).toContain('~');
    expect(FUNCTION_SPECS.shl.codegenTemplate).toContain('uint32_t');
    expect(FUNCTION_SPECS.shl.codegenTemplate).toContain('<<');
    expect(FUNCTION_SPECS.shl.codegenTemplate).toContain('& 31u');
    expect(FUNCTION_SPECS.shr.codegenTemplate).toContain('uint32_t');
    expect(FUNCTION_SPECS.shr.codegenTemplate).toContain('>>');
    expect(FUNCTION_SPECS.shr.codegenTemplate).toContain('& 31u');
  });

  it('逐对输入矩阵上 eval 与模板手工求值逐位一致（且输出落在 int32 范围）', () => {
    for (const id of BITWISE_OPERATOR_IDS) {
      const spec = FUNCTION_SPECS[id]!;
      const operands = Array.from({ length: spec.signature.arity }, (_, i) => String.fromCharCode(97 + i));
      const template = applyCodegenTemplate(spec, operands);
      for (const a of C99_INT32_INPUTS) {
        for (const b of C99_INT32_INPUTS) {
          const args = operands.length === 1 ? [a] : [a, b];
          const expected = spec.eval(...args);
          expect(
            Number.isInteger(expected) && expected >= -2147483648 && expected <= 2147483647,
            `${id}(${args}) 输出非 int32: ${expected}`,
          ).toBe(true);
          const env: Record<string, number> = { a, b };
          const manual = evalC99BitwiseTemplate(template, env);
          expect(Object.is(manual, expected), `${id}(${args}) C99=${manual} eval=${expected}`).toBe(true);
        }
      }
    }
  });

  it('eval 对超出 int32 范围的操作数按 JS ToInt32 回绕，NaN/Infinity 视为 0', () => {
    expect(FUNCTION_SPECS.band.eval(4294967301, 7)).toBe(5);
    expect(FUNCTION_SPECS.bnot.eval(NaN)).toBe(-1);
    expect(FUNCTION_SPECS.shl.eval(Infinity, 33)).toBe(0);
    expect(FUNCTION_SPECS.shr.eval(-Infinity, 31)).toBe(0);
    expect(FUNCTION_SPECS.shl.eval(2147483648, 1)).toBe(0);
  });
});

describe('legacy 运算符映射不受位运算算子影响', () => {
  it('operators.ts 中 ^ / ** 仍映射到 pow，新增位运算符号映射到各自注册算子', () => {
    expect(BINARY_OPERATOR_IDS).toEqual({
      '+': ['add', 'plus'], '-': ['sub', 'subtract', 'minus'], '*': ['mul', 'multiply', 'times'],
      '/': ['div', 'divide'], '//': ['floordiv'], '%': ['mod', 'rem', 'modulo'],
      '^': ['pow', 'power'], '**': ['pow', 'power'],
      '==': ['eq'], '!=': ['ne'], '<': ['lt'], '<=': ['le'], '>': ['gt'], '>=': ['ge'],
      '&&': ['and'], '||': ['or'],
      '&': ['band'], '|': ['bor'], 'xor': ['bxor'], '<<': ['shl'], '>>': ['shr'],
    });
    expect(UNARY_OPERATOR_IDS).toEqual({
      '-': ['neg', 'negate'], '+': ['identity', 'pos'], '!': ['not'], '~': ['bnot'],
    });
    const lookup = { has: (id: string) => Object.prototype.hasOwnProperty.call(FUNCTION_SPECS, id) };
    // python-subset 中 ^ 是幂运算，未被改为按位异或
    expect(BINARY_OPERATOR_IDS['^']).toEqual(['pow', 'power']);
    expect(BINARY_OPERATOR_IDS['xor']).toEqual(['bxor']);
    expect(resolveBinaryOperatorId('^', lookup)).toBe('pow');
    expect(resolveBinaryOperatorId('**', lookup)).toBe('pow');
    expect(resolveBinaryOperatorId('&', lookup)).toBe('band');
    expect(resolveBinaryOperatorId('|', lookup)).toBe('bor');
    expect(resolveBinaryOperatorId('xor', lookup)).toBe('bxor');
    expect(resolveBinaryOperatorId('<<', lookup)).toBe('shl');
    expect(resolveBinaryOperatorId('>>', lookup)).toBe('shr');
    expect(resolveUnaryOperatorId('~', lookup)).toBe('bnot');
    expect(FUNCTION_SPECS.pow.eval(2, 3)).toBe(8);
    expect(FUNCTION_SPECS.pow.codegenTemplate).toBe('pow(({0}), ({1}))');
  });
});

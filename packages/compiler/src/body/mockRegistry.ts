/**
 * T04 自测用 mock FunctionRegistry（同波次隔离：不导入 T01 实现）。
 * 只按 T00 冻结的 FunctionSpec / FunctionRegistry 接口构造。
 */
import type { FunctionRegistry, FunctionSpec } from '@ode/contracts';

export const MOCK_FUNCTION_SPECS: readonly FunctionSpec[] = [
  {
    id: 'add',
    signature: { params: [{ name: 'a', type: 'real' }, { name: 'b', type: 'real' }], returns: 'real', arity: 2 },
    eval: (a, b) => a + b,
    codegenTemplate: '({0} + {1})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'sub',
    signature: { params: [{ name: 'a', type: 'real' }, { name: 'b', type: 'real' }], returns: 'real', arity: 2 },
    eval: (a, b) => a - b,
    codegenTemplate: '({0} - {1})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'mul',
    signature: { params: [{ name: 'a', type: 'real' }, { name: 'b', type: 'real' }], returns: 'real', arity: 2 },
    eval: (a, b) => a * b,
    codegenTemplate: '({0} * {1})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'div',
    signature: { params: [{ name: 'a', type: 'real' }, { name: 'b', type: 'real' }], returns: 'real', arity: 2 },
    eval: (a, b) => (b === 0 ? 0 : a / b),
    codegenTemplate: '({0} / {1})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'neg',
    signature: { params: [{ name: 'a', type: 'real' }], returns: 'real', arity: 1 },
    eval: (a) => -a,
    codegenTemplate: '(-{0})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'sin',
    signature: { params: [{ name: 'a', type: 'real' }], returns: 'real', arity: 1 },
    eval: (a) => Math.sin(a),
    codegenTemplate: 'sin({0})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'max',
    signature: { params: [{ name: 'a', type: 'real' }, { name: 'b', type: 'real' }], returns: 'real', arity: 2 },
    eval: (a, b) => Math.max(a, b),
    codegenTemplate: '({0} > {1} ? {0} : {1})',
    numericRules: { input: 'real', output: 'real' },
  },
  {
    id: 'clamp',
    signature: {
      params: [{ name: 'x', type: 'real' }, { name: 'lo', type: 'real' }, { name: 'hi', type: 'real' }],
      returns: 'real',
      arity: 3,
    },
    eval: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
    codegenTemplate: '({0} < {1} ? {1} : ({0} > {2} ? {2} : {0}))',
    numericRules: { input: 'real', output: 'real' },
  },
];

/** 只读注册表 mock；可用自定义 specs 覆盖以测试签名校验 */
export function createMockFunctionRegistry(
  specs: readonly FunctionSpec[] = MOCK_FUNCTION_SPECS,
): FunctionRegistry {
  const map: Record<string, FunctionSpec> = {};
  for (const spec of specs) map[spec.id] = spec;
  const list = [...specs];
  return {
    specs: map,
    get: (id) => map[id],
    has: (id) => Object.prototype.hasOwnProperty.call(map, id),
    list: () => list,
  };
}

/**
 * 函数体运算符符号 → FunctionSpec.id 的唯一映射表。
 *
 * 解析器 IR 保留 Python/C 风格符号（`+`、`==`、`&&` 等），
 * 展开为算子 DAG 前统一在此映射到注册算子；nodes（T04）、graph（T06）、
 * plan（T08）共用同一份口径，避免各阶段各自维护别名表导致未映射符号
 * 被静默退化为 identity。
 */
import type { FunctionRegistry } from '@ode/contracts';

export const UNARY_OPERATOR_IDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '-': ['neg', 'negate'],
  '+': ['identity', 'pos'],
  '!': ['not'],
  '~': ['bnot'],
});

export const BINARY_OPERATOR_IDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  '+': ['add', 'plus'],
  '-': ['sub', 'subtract', 'minus'],
  '*': ['mul', 'multiply', 'times'],
  '/': ['div', 'divide'],
  '//': ['floordiv'],
  '%': ['mod', 'rem', 'modulo'],
  '^': ['pow', 'power'],
  '**': ['pow', 'power'],
  '==': ['eq'],
  '!=': ['ne'],
  '<': ['lt'],
  '<=': ['le'],
  '>': ['gt'],
  '>=': ['ge'],
  '&&': ['and'],
  '||': ['or'],
  // ODEPy 位运算（与 legacy python-subset 的 '^' -> pow 严格区分）
  '&': ['band'],
  '|': ['bor'],
  'xor': ['bxor'],
  '<<': ['shl'],
  '>>': ['shr'],
});

type RegistryLookup = Pick<FunctionRegistry, 'has'>;

function resolve(
  table: Readonly<Record<string, readonly string[]>>,
  op: string,
  registry?: RegistryLookup,
): string | undefined {
  const candidates = table[op];
  if (candidates === undefined || candidates.length === 0) return undefined;
  if (registry !== undefined) {
    const registered = candidates.find((id) => registry.has(id));
    if (registered !== undefined) return registered;
  }
  // 注册表缺项（如测试 mock）时仍返回规范 ID，绝不静默降级为 identity
  return candidates[0];
}

export function resolveUnaryOperatorId(op: string, registry?: RegistryLookup): string | undefined {
  return resolve(UNARY_OPERATOR_IDS, op, registry);
}

export function resolveBinaryOperatorId(op: string, registry?: RegistryLookup): string | undefined {
  return resolve(BINARY_OPERATOR_IDS, op, registry);
}

/**
 * FunctionSpec 注册表数据（T01 / W1）。
 *
 * 单一来源：ID、签名、纯函数 eval、C99 codegenTemplate、数值类型规则。
 * 覆盖 02 号 1.2.2 受限函数体语法与 03 号 2.2 节允许的算子：
 *   算术 (+ - * / // % ^)、min/max、sat/clamp、三角 (sin/cos/tan/atan/atan2)、
 *   sqrt/abs/exp/log/tanh/sign、mux/demux、比较 (eq/ne/lt/le/gt/ge)、
 *   逻辑 (and/or/not，Python 真值语义)、gain/neg/identity、
 *   位运算 (band/bor/bxor/bnot/shl/shr，int32 补码语义)。
 *   运算符语义与 Python 对齐：`%` 为地板模（结果符号随除数）、`//` 为地板除。
 *
 * 模板占位符约定（供 T10/T13 只读消费）：`{0}`…`{n-1}`，n = signature.arity，
 * 0 基、序号无重复无缺号；同一占位符可在模板中出现多次（如 sat）。
 * 模板均为 C99 表达式（数学函数来自 <math.h>），不含语句、分配或全局状态。
 */
import type { FunctionParam, FunctionSpec, ValueType } from '@ode/contracts';

/** C99 实数类型提升口径；与 -ffp-contract=off / 禁 fast-math 的严格比对一致 */
export const REAL_PROMOTION = 'real -> double (real_t), IEEE-754 binary64, 无收缩与重排';

export const CODEGEN_PLACEHOLDER = /\{(\d+)\}/g;

interface DefineOptions {
  returns?: ValueType;
  input?: ValueType;
  overflow?: 'sat' | 'wrap' | 'ieee';
  promotion?: string;
}

function define(
  id: string,
  paramNames: readonly string[],
  evalFn: (...args: number[]) => number,
  codegenTemplate: string,
  options: DefineOptions = {},
): FunctionSpec {
  const input: ValueType = options.input ?? 'real';
  const params: FunctionParam[] = paramNames.map((name) => ({ name, type: input }));
  return {
    id,
    signature: {
      params,
      returns: options.returns ?? 'real',
      arity: params.length,
    },
    eval: evalFn,
    codegenTemplate,
    numericRules: {
      input,
      output: options.returns ?? 'real',
      promotion: options.promotion ?? REAL_PROMOTION,
      overflow: options.overflow ?? 'ieee',
    },
  };
}

/** C99 fmin 语义（NaN 视为缺失值）；不用 Math.min 以免 NaN 处理与生成代码不一致 */
function cFmin(a: number, b: number): number {
  if (Number.isNaN(a)) return Number.isNaN(b) ? NaN : b;
  if (Number.isNaN(b)) return a;
  return Math.min(a, b);
}

/** C99 fmax 语义 */
function cFmax(a: number, b: number): number {
  if (Number.isNaN(a)) return Number.isNaN(b) ? NaN : b;
  if (Number.isNaN(b)) return a;
  return Math.max(a, b);
}

/** sat / clamp 共用：与三元 C 模板逐分支一致，NaN 原样传播 */
function saturate(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Python 地板除：floor(a / b)；b == 0 时随 IEEE-754 产生 ±Infinity / NaN */
function pyFloorDiv(a: number, b: number): number {
  return Math.floor(a / b);
}

/** Python 取模：a - b * floor(a / b)，结果符号随除数；与 C 模板逐位一致 */
function pyMod(a: number, b: number): number {
  return a - b * Math.floor(a / b);
}

/** Python and：按真值短路语义返回操作数（左侧为假返回左侧，否则返回右侧） */
function pyAnd(a: number, b: number): number {
  return a !== 0 ? b : a;
}

/** Python or：按真值短路语义返回操作数（左侧为真返回左侧，否则返回右侧） */
function pyOr(a: number, b: number): number {
  return a !== 0 ? a : b;
}

/** Python not：真值取反，返回 0/1 */
function pyNot(a: number): number {
  return a !== 0 ? 0 : 1;
}

const BOOLEAN_OUTPUT: DefineOptions = {
  returns: 'boolean',
  promotion: 'real -> boolean (C int 0/1)，再隐式提升为 real_t',
};

const SATURATION_OUTPUT: DefineOptions = { overflow: 'sat' };

/**
 * 位运算口径：操作数先按 int32（有符号 32 位补码）截断，输出亦为 int32 范围内的数值
 * （由 real_t = double 精确承载，无需额外类型）；回绕而非饱和。
 */
const BITWISE_OUTPUT: DefineOptions = {
  overflow: 'wrap',
  promotion: 'real -> int32_t (ToInt32 截断为 32 位补码)，逐位运算后以 real_t 精确承载',
};

/** 移位量取低 5 位（0..31），保证 JS 与 C99 对 >=32 或负移位量逐位一致 */
function shiftCount(n: number): number {
  return (n | 0) & 31;
}

const DEFINITIONS: readonly FunctionSpec[] = [
  define('add', ['a', 'b'], (a, b) => a + b, '(({0}) + ({1}))'),
  define('sub', ['a', 'b'], (a, b) => a - b, '(({0}) - ({1}))'),
  define('mul', ['a', 'b'], (a, b) => a * b, '(({0}) * ({1}))'),
  define('div', ['a', 'b'], (a, b) => a / b, '(({0}) / ({1}))'),
  define('floordiv', ['a', 'b'], pyFloorDiv, 'floor(({0}) / ({1}))'),
  define('mod', ['a', 'b'], pyMod, '(({0}) - ({1}) * floor(({0}) / ({1})))'),
  define('pow', ['a', 'b'], (a, b) => Math.pow(a, b), 'pow(({0}), ({1}))'),
  define('neg', ['a'], (a) => -a, '(-({0}))'),
  define('and', ['a', 'b'], pyAnd, '(({0}) != 0.0 ? ({1}) : ({0}))'),
  define('or', ['a', 'b'], pyOr, '(({0}) != 0.0 ? ({0}) : ({1}))'),
  define('not', ['a'], pyNot, '(({0}) != 0.0 ? 0.0 : 1.0)', BOOLEAN_OUTPUT),
  /** 1.2.4 示例中的 gain：第一操作数为信号，第二为编译器常量或输入 */
  define('gain', ['x', 'k'], (x, k) => x * k, '(({0}) * ({1}))'),
  define('min', ['a', 'b'], cFmin, 'fmin(({0}), ({1}))'),
  define('max', ['a', 'b'], cFmax, 'fmax(({0}), ({1}))'),
  define(
    'sat',
    ['x', 'lo', 'hi'],
    saturate,
    '(({0}) < ({1}) ? ({1}) : (({0}) > ({2}) ? ({2}) : ({0})))',
    SATURATION_OUTPUT,
  ),
  define(
    'clamp',
    ['x', 'lo', 'hi'],
    saturate,
    '(({0}) < ({1}) ? ({1}) : (({0}) > ({2}) ? ({2}) : ({0})))',
    SATURATION_OUTPUT,
  ),
  define('sin', ['a'], Math.sin, 'sin(({0}))'),
  define('cos', ['a'], Math.cos, 'cos(({0}))'),
  define('tan', ['a'], Math.tan, 'tan(({0}))'),
  define('atan', ['a'], Math.atan, 'atan(({0}))'),
  define('atan2', ['y', 'x'], Math.atan2, 'atan2(({0}), ({1}))'),
  define('sqrt', ['a'], Math.sqrt, 'sqrt(({0}))'),
  define('abs', ['a'], Math.abs, 'fabs(({0}))'),
  define('exp', ['a'], Math.exp, 'exp(({0}))'),
  define('log', ['a'], Math.log, 'log(({0}))'),
  define('tanh', ['a'], Math.tanh, 'tanh(({0}))'),
  /**
   * 非连续符号函数：x < 0 → -1，x > 0 → 1，x == 0 → 0（NaN 按比较语义返回 0）。
   * C99 模板只用比较与三元表达式，与 eval 逐分支一致，无 <math.h> 依赖。
   */
  define(
    'sign',
    ['a'],
    (a) => (a < 0 ? -1 : a > 0 ? 1 : 0),
    '(({0}) < 0.0 ? -1.0 : (({0}) > 0.0 ? 1.0 : 0.0))',
  ),
  define(
    'mux',
    ['sel', 'a', 'b'],
    (sel, a, b) => (sel !== 0 ? a : b),
    '(({0}) != 0.0 ? ({1}) : ({2}))',
    { input: 'boolean' },
  ),
  define(
    'demux',
    ['x', 'sel'],
    (x, sel) => (sel !== 0 ? x : 0),
    '(({1}) != 0.0 ? ({0}) : 0.0)',
    { input: 'boolean' },
  ),
  define('lt', ['a', 'b'], (a, b) => (a < b ? 1 : 0), '(({0}) < ({1}))', BOOLEAN_OUTPUT),
  define('le', ['a', 'b'], (a, b) => (a <= b ? 1 : 0), '(({0}) <= ({1}))', BOOLEAN_OUTPUT),
  define('gt', ['a', 'b'], (a, b) => (a > b ? 1 : 0), '(({0}) > ({1}))', BOOLEAN_OUTPUT),
  define('ge', ['a', 'b'], (a, b) => (a >= b ? 1 : 0), '(({0}) >= ({1}))', BOOLEAN_OUTPUT),
  define('eq', ['a', 'b'], (a, b) => (a === b ? 1 : 0), '(({0}) == ({1}))', BOOLEAN_OUTPUT),
  define('ne', ['a', 'b'], (a, b) => (a !== b ? 1 : 0), '(({0}) != ({1}))', BOOLEAN_OUTPUT),
  define('identity', ['a'], (a) => a, '(({0}))'),
  /**
   * 位运算算子（与 legacy python-subset 的 `^` 幂运算无关，仅按算子 ID 调用）。
   * C99 模板依赖 <stdint.h> 的 int32_t / uint32_t：component 代码生成始终包含该头，
   * T13 c99 代码生成在存在类型化全局参数时包含；操作数须为 int32 可表示的整数值
   * （浮点向零截断），使 double → int32_t 的转换在 C99 下有定义且与 JS ToInt32 一致。
   *
   * 取舍：JS ~ / & / | / ^ 与 C 对 int32 补码结果逐位一致；但 C99 对有符号数左移
   * 及负有符号数右移分别为 UB / 实现定义行为，故移位一律先转 uint32_t，
   * 移位量 & 31u 取低 5 位；左移后转回 int32_t 实现 32 位回绕，
   * 右移用 uint32_t 逻辑右移 + 符号位扩展掩码（~(~0u >> s) 在 s == 0 时恰为 0，
   * 避开 C99 移位 32 位的 UB）实现算术右移，与 JS `>>` 逐位一致。
   */
  define('band', ['a', 'b'], (a, b) => a & b, '((int32_t)((int32_t)({0}) & (int32_t)({1})))', BITWISE_OUTPUT),
  define('bor', ['a', 'b'], (a, b) => a | b, '((int32_t)((int32_t)({0}) | (int32_t)({1})))', BITWISE_OUTPUT),
  define('bxor', ['a', 'b'], (a, b) => a ^ b, '((int32_t)((int32_t)({0}) ^ (int32_t)({1})))', BITWISE_OUTPUT),
  define('bnot', ['a'], (a) => ~a, '((int32_t)(~(int32_t)({0})))', BITWISE_OUTPUT),
  // 左移：uint32_t 移位天然模 2^32 回绕，再转回 int32_t；绝不对有符号数做 <<
  define(
    'shl',
    ['a', 'b'],
    (a, b) => (a | 0) << shiftCount(b),
    '((int32_t)((uint32_t)(int32_t)({0}) << ((uint32_t)(int32_t)({1}) & 31u)))',
    BITWISE_OUTPUT,
  ),
  // 算术右移：uint32_t 逻辑右移 + 符号位填充；0u - ((A >> 31) & 1u) 为符号掩码
  define(
    'shr',
    ['a', 'b'],
    (a, b) => (a | 0) >> shiftCount(b),
    '((int32_t)(((uint32_t)(int32_t)({0}) >> ((uint32_t)(int32_t)({1}) & 31u)) | ((0u - (((uint32_t)(int32_t)({0}) >> 31) & 1u)) & (~((~(uint32_t)0) >> ((uint32_t)(int32_t)({1}) & 31u))))))',
    BITWISE_OUTPUT,
  ),
];

/** 冻结的算子定义数组（注册表单例的唯一数据源） */
export const FUNCTION_SPEC_LIST: readonly FunctionSpec[] = Object.freeze(DEFINITIONS);

export const FUNCTION_SPEC_IDS: readonly string[] = Object.freeze(
  FUNCTION_SPEC_LIST.map((spec) => spec.id),
);

/** 按 ID 索引的只读视图 */
export const FUNCTION_SPECS: Readonly<Record<string, FunctionSpec>> = Object.freeze(
  Object.fromEntries(FUNCTION_SPEC_LIST.map((spec) => [spec.id, spec])),
);

/** 提取模板中出现过的占位符编号（升序去重） */
export function templatePlaceholders(template: string): number[] {
  const found = new Set<number>();
  for (const match of template.matchAll(CODEGEN_PLACEHOLDER)) {
    found.add(Number(match[1]));
  }
  return [...found].sort((a, b) => a - b);
}

/** 模板占位符个数与签名 arity 一致性检查（T01 完整性自检的核心规则） */
export function checkTemplateArity(spec: FunctionSpec): {
  ok: boolean;
  placeholders: number[];
  message: string;
} {
  const placeholders = templatePlaceholders(spec.codegenTemplate);
  const expected = Array.from({ length: spec.signature.arity }, (_, i) => i);
  const ok =
    placeholders.length === expected.length &&
    placeholders.every((p, i) => p === expected[i]);
  return {
    ok,
    placeholders,
    message: ok
      ? `${spec.id}: template placeholders match arity ${spec.signature.arity}`
      : `${spec.id}: template placeholders [${placeholders.join(',')}] != arity ${spec.signature.arity} ([${expected.join(',')}])`,
  };
}

/**
 * 把操作数表达式代入 C99 模板；T13 代码生成的唯一运算符出口。
 * 占位符可重复出现，operand 个数必须等于 signature.arity。
 */
export function applyCodegenTemplate(
  spec: FunctionSpec,
  operands: readonly string[],
): string {
  if (operands.length !== spec.signature.arity) {
    throw new Error(
      `${spec.id}: expected ${spec.signature.arity} operands, got ${operands.length}`,
    );
  }
  return spec.codegenTemplate.replace(CODEGEN_PLACEHOLDER, (_whole, index: string) => {
    const i = Number(index);
    const operand = operands[i];
    if (operand === undefined) {
      throw new Error(`${spec.id}: placeholder {${i}} out of range`);
    }
    return operand;
  });
}

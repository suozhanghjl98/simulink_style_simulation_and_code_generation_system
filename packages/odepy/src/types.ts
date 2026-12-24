/**
 * ODEPy v1 类型检查、字面量适配、函数签名表与 pragma 解析。
 *
 * 规则：禁止隐式跨精度提升；二元算术两侧类型必须一致，编译期字面量可适配到
 * 对侧类型并做范围检查（超范围 E_TYPE_RANGE）；比较返回 bool；
 * #pragma overflow wrap|sat 控制整数溢出策略（默认 wrap，v1 记录并校验合法性）。
 */
import type { FunctionRegistry, IRExpr } from '@ode/contracts';
import type {
  OdePyExpr,
  OdePyParam,
  OdePyPragma,
  OdePyReturnAnnotation,
  OdePyTypeNode,
  Span,
} from './ast';
import type { OdePyDiagnostic } from './parser';

export const SCALAR_TYPES = [
  'bool', 'int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32', 'float32', 'float64',
] as const;
export type ScalarType = (typeof SCALAR_TYPES)[number];
export const SCALAR_TYPE_SET: ReadonlySet<string> = new Set(SCALAR_TYPES);

export type OverflowPolicy = 'wrap' | 'sat';

export interface ScalarTypeInfo {
  kind: 'bool' | 'int' | 'uint' | 'float';
  bits: number;
  min: number;
  max: number;
}

export const SCALAR_TYPE_INFO: Readonly<Record<ScalarType, ScalarTypeInfo>> = {
  bool: { kind: 'bool', bits: 1, min: 0, max: 1 },
  int8: { kind: 'int', bits: 8, min: -128, max: 127 },
  int16: { kind: 'int', bits: 16, min: -32768, max: 32767 },
  int32: { kind: 'int', bits: 32, min: -2147483648, max: 2147483647 },
  uint8: { kind: 'uint', bits: 8, min: 0, max: 255 },
  uint16: { kind: 'uint', bits: 16, min: 0, max: 65535 },
  uint32: { kind: 'uint', bits: 32, min: 0, max: 4294967295 },
  float32: { kind: 'float', bits: 32, min: -3.4028234663852886e38, max: 3.4028234663852886e38 },
  float64: { kind: 'float', bits: 64, min: -Number.MAX_VALUE, max: Number.MAX_VALUE },
};

export const TIME_NAMES = new Set([
  't', 'T', 'time', 'now', 'clock', 'tick', 'simTime', 'sim_time',
  'currentTime', 'current_time', 'timestamp', 'Date', 'performance',
  'gettime', 'gettimeofday', 'elapsed',
]);
export const SIDE_EFFECT_NAMES = new Set([
  'printf', 'print', 'puts', 'input', 'scanf', 'read', 'write', 'fopen', 'fclose',
  'fprintf', 'fread', 'fwrite', 'console', 'log10', 'io', 'process', 'require',
  'malloc', 'free', 'calloc', 'realloc', 'exit', 'abort', 'setTimeout',
  'setInterval', 'random', 'rand', 'srand', 'eval', 'exec', 'open', '__import__',
]);
export const RECURSION_NAMES = new Set(['self', 'recurse', 'recursive', 'call']);

/** 解析 #pragma 行；只接受 overflow wrap|sat，其余报 E_BODY_SYNTAX */
export function parseOverflowPolicy(
  pragmas: readonly OdePyPragma[],
  diagnostics: OdePyDiagnostic[],
): OverflowPolicy {
  let policy: OverflowPolicy = 'wrap';
  let overflowCount = 0;
  for (const pragma of pragmas) {
    const directive = pragma.directive.toLowerCase();
    if (directive !== 'overflow') {
      diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: `暂未支持 pragma "${pragma.directive}"（v1 仅支持 #pragma overflow wrap|sat）`,
        start: pragma.start,
        end: pragma.end,
      });
      continue;
    }
    overflowCount += 1;
    if (overflowCount > 1) {
      diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: '同一函数体至多允许一条 #pragma overflow',
        start: pragma.start,
        end: pragma.end,
      });
      continue;
    }
    const value = pragma.value.toLowerCase();
    if (value !== 'wrap' && value !== 'sat') {
      diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: `#pragma overflow 仅支持 wrap 或 sat（实际 "${pragma.value || '<空>'}"）`,
        start: pragma.start,
        end: pragma.end,
      });
      continue;
    }
    policy = value;
  }
  return policy;
}

/** 检查编译期数值字面量是否落在目标类型范围内 */
export function checkLiteralRange(
  value: number,
  target: ScalarType,
  span: Span,
  diagnostics: OdePyDiagnostic[],
): boolean {
  const info = SCALAR_TYPE_INFO[target];
  const valid = info.kind === 'float'
    ? Number.isFinite(value) && Math.abs(value) <= info.max
    : info.kind === 'bool'
      ? value === 0 || value === 1
      : Number.isInteger(value) && value >= info.min && value <= info.max;
  if (!valid) {
    diagnostics.push({
      code: 'E_TYPE_RANGE',
      message: `数值字面量 ${value} 超出 ${target} 可表示范围`,
      start: span.start,
      end: span.end,
    });
  }
  return valid;
}

export interface TypedExpr {
  ir: IRExpr;
  type: ScalarType;
  isLiteral: boolean;
  literalValue?: number;
  staticValue?: number;
}

type BindingKind = 'input' | 'const' | 'local' | 'index';

interface Binding {
  kind: BindingKind;
  type: ScalarType;
  span: Span;
}

export interface TypeCheckerContext {
  constants: Readonly<Record<string, number>>;
  registry: FunctionRegistry;
  tunableNames: readonly string[];
  functionName?: string;
  diagnostics: OdePyDiagnostic[];
  overflow: OverflowPolicy;
}

/** AST 运算符 → 冻结 IR 运算符（^ 为按位异或，故降级为 xor；** 为幂，沿用 ^） */
export function mapOperator(op: string): string {
  switch (op) {
    case 'or': return '||';
    case 'and': return '&&';
    case 'not': return '!';
    case '**': return '^';
    case '^': return 'xor';
    default: return op;
  }
}

function isIntegerType(type: ScalarType): boolean {
  const kind = SCALAR_TYPE_INFO[type].kind;
  return kind === 'int' || kind === 'uint';
}
function isNumericType(type: ScalarType): boolean {
  return SCALAR_TYPE_INFO[type].kind !== 'bool';
}
function isFloatType(type: ScalarType): boolean {
  return SCALAR_TYPE_INFO[type].kind === 'float';
}

/** 把常量折叠后的静态数值限制在整型范围（用于静态求值一致性） */
function int32Of(value: number): number {
  return Math.trunc(value) | 0;
}

export class TypeChecker {
  private readonly scopes: Array<Map<string, Binding>> = [new Map()];
  readonly operators = new Set<string>();
  readonly constantsUsed = new Set<string>();
  readonly inputsUsed = new Set<string>();
  readonly inputTypes = new Map<string, ScalarType>();
  readonly outputTypes: ScalarType[] = [];
  readonly constTypes = new Map<string, ScalarType>();
  returnTypes?: ScalarType[];

  private readonly ctx: TypeCheckerContext;

  constructor(ctx: TypeCheckerContext) {
    this.ctx = ctx;
  }

  /** 把已降级 IR 运算符映射到 FunctionSpec.id（仅记录注册表中存在的算子） */
  private recordOperatorId(irOp: string, unary = false): void {
    const id = unary ? UNARY_OPERATOR_TO_ID[irOp] : BINARY_OPERATOR_TO_ID[irOp];
    if (id !== undefined && this.ctx.registry.has(id)) this.operators.add(id);
  }

  /* ------------------------------ 作用域 ------------------------------ */

  pushScope(): void {
    this.scopes.push(new Map());
  }
  popScope(): void {
    if (this.scopes.length > 1) this.scopes.pop();
  }
  private declareBinding(name: string, binding: Binding): void {
    this.scopes[this.scopes.length - 1]!.set(name, binding);
  }
  private declareLocal(name: string, type: ScalarType, span: Span): void {
    const root = this.scopes[0]!;
    const existing = root.get(name);
    if (existing?.kind === 'input' || existing?.kind === 'const' || existing?.kind === 'local') return;
    root.set(name, { kind: 'local', type, span });
  }
  private lookup(name: string): Binding | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
      const found = this.scopes[i]!.get(name);
      if (found) return found;
    }
    return undefined;
  }

  /* ------------------------------ 函数头 ------------------------------ */

  private scalarType(node: OdePyTypeNode, diagnostics: OdePyDiagnostic[]): ScalarType | undefined {
    if (node.kind !== 'scalar') {
      diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: `暂未支持 ${node.kind === 'vector' ? 'vec' : 'mat'} 类型（v1 仅支持标量）`,
        start: node.span.start,
        end: node.span.end,
      });
      return undefined;
    }
    if (!SCALAR_TYPE_SET.has(node.name)) {
      diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: `未知类型 "${node.name}"（支持 ${SCALAR_TYPES.join(' / ')}）`,
        start: node.span.start,
        end: node.span.end,
      });
      return undefined;
    }
    return node.name as ScalarType;
  }

  checkHeader(params: readonly OdePyParam[], annotation?: OdePyReturnAnnotation): void {
    const diagnostics = this.ctx.diagnostics;
    const seen = new Set<string>();
    for (const param of params) {
      const type = this.scalarType(param.type, diagnostics);
      if (seen.has(param.name)) {
        diagnostics.push({
          code: 'E_BODY_SYNTAX',
          message: `def 参数 "${param.name}" 重复`,
          start: param.span.start,
          end: param.span.end,
          port: param.name,
        });
      }
      seen.add(param.name);
      const scalar = type ?? 'float64';
      if (param.isConst) {
        const value = this.ctx.constants[param.name];
        if (value === undefined) {
          diagnostics.push({
            code: 'E_COMPUTE_STATE',
            message: `const 参数 "${param.name}" 不是编译器常量（需存在于 constants 表中）`,
            start: param.span.start,
            end: param.span.end,
            port: param.name,
          });
        } else {
          this.constantsUsed.add(param.name);
          checkLiteralRange(value, scalar, param.span, diagnostics);
        }
        this.constTypes.set(param.name, scalar);
        this.declareBinding(param.name, { kind: 'const', type: scalar, span: param.span });
      } else {
        this.inputTypes.set(param.name, scalar);
        this.declareBinding(param.name, { kind: 'input', type: scalar, span: param.span });
      }
    }
    if (annotation === undefined) return;
    this.returnTypes = annotation.types.map((node) => this.scalarType(node, diagnostics) ?? 'float64');
    if (annotation.named) {
      const outputNames = new Set<string>();
      annotation.names.forEach((name, index) => {
        if (name === undefined) return;
        if (outputNames.has(name) || seen.has(name)) {
          diagnostics.push({
            code: annotation.names.includes(name) ? 'E_BODY_SYNTAX' : 'E_TYPE_CONFLICT',
            message: `返回端口名 "${name}" 与输入端口或其他输出端口重名`,
            start: annotation.span.start,
            end: annotation.span.end,
            port: name,
          });
        }
        outputNames.add(name);
        void index;
      });
    }
  }

  /* ------------------------------ 字面量适配 ------------------------------ */

  private fail(code: OdePyDiagnostic['code'], message: string, span: Span, port?: string): void {
    this.ctx.diagnostics.push({ code, message, start: span.start, end: span.end, ...(port ? { port } : {}) });
  }

  adaptLiteral(expr: TypedExpr, target: ScalarType, span: Span): TypedExpr {
    if (!expr.isLiteral || expr.literalValue === undefined) {
      if (expr.type !== target) {
        this.fail(
          'E_TYPE_CONFLICT',
          `禁止隐式类型转换：${expr.type} 不能用作 ${target}（请显式调用 ${target}(x)）`,
          span,
        );
      }
      return expr;
    }
    const value = expr.literalValue;
    if (!checkLiteralRange(value, target, span, this.ctx.diagnostics)) return expr;
    const converted = target === 'bool' ? (value !== 0 ? 1 : 0) : value;
    return {
      ir: { kind: 'literal', value: converted },
      type: target,
      isLiteral: true,
      literalValue: converted,
      staticValue: converted,
    };
  }

  private unify(
    left: TypedExpr,
    right: TypedExpr,
    leftSpan: Span,
    rightSpan: Span,
    span: Span,
    allowBool: boolean,
    preferInt = false,
  ): { left: TypedExpr; right: TypedExpr; type: ScalarType } {
    if (left.isLiteral && right.isLiteral) {
      const bothBool = allowBool && (left.type === 'bool' || right.type === 'bool');
      const target: ScalarType = bothBool
        ? 'bool'
        : preferInt || (left.type !== 'float64' && right.type !== 'float64')
          ? 'int32'
          : 'float64';
      return {
        left: this.adaptLiteral(left, target, leftSpan),
        right: this.adaptLiteral(right, target, rightSpan),
        type: target,
      };
    }
    if (left.isLiteral) {
      const r = this.adaptLiteral(left, right.type, leftSpan);
      return { left: r, right, type: right.type };
    }
    if (right.isLiteral) {
      const l = this.adaptLiteral(right, left.type, rightSpan);
      return { left, right: l, type: left.type };
    }
    if (left.type !== right.type) {
      this.fail(
        'E_TYPE_CONFLICT',
        `类型不一致：${left.type} 与 ${right.type}（禁止隐式跨精度提升）`,
        span,
      );
      return { left, right, type: left.type };
    }
    if (!allowBool && !isNumericType(left.type)) {
      this.fail('E_TYPE_CONFLICT', `bool 不能参与该运算`, span);
    }
    return { left, right, type: left.type };
  }

  /* ------------------------------ 表达式降级 ------------------------------ */

  lowerExpr(node: OdePyExpr): TypedExpr {
    switch (node.kind) {
      case 'literal': {
        // 依据原始词法文本区分整值浮点字面量（如 1.0、-8.0、2e2）与整数字面量
        const type: ScalarType = node.isBool
          ? 'bool'
          : /[.eE]/.test(node.raw) || !Number.isInteger(node.value) ? 'float64' : 'int32';
        return {
          ir: { kind: 'literal', value: node.value },
          type,
          isLiteral: true,
          literalValue: node.value,
          staticValue: node.value,
        };
      }
      case 'name':
        return this.lowerName(node.name, node.constRef, node.span);
      case 'unary':
        return this.lowerUnary(node.op, node.arg, node.span);
      case 'binary':
        return this.lowerBinary(node.op, node.left, node.right, node.span);
      case 'compare_chain':
        return this.lowerCompareChain(node.first, node.comparisons, node.span);
      case 'call':
        return this.lowerCall(node.name, node.args, node.span);
      case 'cast':
        return this.lowerCast(node.typeName, node.arg, node.span);
      case 'unsupported':
        return { ir: { kind: 'literal', value: 0 }, type: 'float64', isLiteral: true, literalValue: 0, staticValue: 0 };
    }
  }

  private lowerName(name: string, constRef: boolean, span: Span): TypedExpr {
    if (constRef) {
      const value = this.ctx.constants[name];
      if (value === undefined) {
        this.fail('E_COMPUTE_STATE', `引用非编译器常量 "const.${name}"`, span, name);
        return { ir: { kind: 'constant', name }, type: 'float64', isLiteral: false };
      }
      this.constantsUsed.add(name);
      const type = this.constTypes.get(name) ?? (Number.isInteger(value) ? 'int32' : 'float64');
      return {
        ir: { kind: 'constant', name },
        type,
        isLiteral: false,
        staticValue: value,
      };
    }
    const binding = this.lookup(name);
    if (binding?.kind === 'const') {
      this.constantsUsed.add(name);
      return {
        ir: { kind: 'constant', name },
        type: binding.type,
        isLiteral: false,
        staticValue: this.ctx.constants[name],
      };
    }
    if (binding?.kind === 'input') {
      this.inputsUsed.add(name);
      return { ir: { kind: 'input', port: name }, type: binding.type, isLiteral: false };
    }
    if (binding?.kind === 'local' || binding?.kind === 'index') {
      return { ir: { kind: 'local', name }, type: binding.type, isLiteral: false };
    }
    if (this.ctx.constants[name] !== undefined) {
      this.constantsUsed.add(name);
      const value = this.ctx.constants[name]!;
      return {
        ir: { kind: 'constant', name },
        type: Number.isInteger(value) ? 'int32' : 'float64',
        isLiteral: false,
        staticValue: value,
      };
    }
    if (TIME_NAMES.has(name)) {
      this.fail('E_COMPUTE_STATE', `隐式时间访问 "${name}"；时间只能作为显式输入端口注入`, span, name);
    } else if (SIDE_EFFECT_NAMES.has(name)) {
      this.fail('E_COMPUTE_STATE', `禁止 I/O 或副作用 "${name}"`, span, name);
    } else if (RECURSION_NAMES.has(name) || name === this.ctx.functionName) {
      this.fail('E_COMPUTE_STATE', `禁止递归调用 "${name}"`, span, name);
    } else if (this.ctx.tunableNames.includes(name)) {
      this.fail('E_COMPUTE_STATE', `可调量 "${name}" 必须声明为输入端口后才能引用`, span, name);
    } else {
      this.fail('E_COMPUTE_STATE', `引用非编译器常量 "${name}"`, span, name);
    }
    return { ir: { kind: 'local', name }, type: 'float64', isLiteral: false };
  }

  private staticUnary(op: string, arg: number): number | undefined {
    switch (op) {
      case '+': return arg;
      case '-': return -arg;
      case '!': return arg === 0 ? 1 : 0;
      case '~': return ~int32Of(arg);
      default: return undefined;
    }
  }

  private lowerUnary(op: string, rawArg: OdePyExpr, span: Span): TypedExpr {
    const arg = this.lowerExpr(rawArg);
    const irOp = mapOperator(op);
    if (op === 'not') {
      const adapted = this.adaptLiteral(arg, 'bool', rawArg.span);
      const value = adapted.staticValue === undefined ? undefined : (adapted.staticValue === 0 ? 1 : 0);
      return {
        ir: { kind: 'unary', op: irOp, arg: adapted.ir },
        type: 'bool',
        isLiteral: false,
        ...(value !== undefined ? { staticValue: value } : {}),
      };
    }
    if (op === '~') {
      const adapted = arg.isLiteral
        ? this.adaptLiteral(arg, arg.type === 'bool' ? 'bool' : 'int32', rawArg.span)
        : arg;
      if (!isIntegerType(adapted.type) && adapted.type !== 'bool') {
        this.fail('E_BODY_OPERATOR', `按位取反 "~" 需要整型或 bool，实际 ${adapted.type}`, span);
      }
      const value = adapted.staticValue === undefined ? undefined : this.staticUnary('~', adapted.staticValue);
      this.recordOperatorId(irOp, true);
      return {
        ir: { kind: 'unary', op: irOp, arg: adapted.ir },
        type: adapted.type,
        isLiteral: false,
        ...(value !== undefined ? { staticValue: value } : {}),
      };
    }
    if (!isNumericType(arg.type)) {
      this.fail('E_TYPE_CONFLICT', `一元 "${op}" 需要数值类型，实际 ${arg.type}`, span);
    }
    const value = arg.staticValue === undefined ? undefined : this.staticUnary(op, arg.staticValue);
    this.recordOperatorId(irOp, true);
    return {
      ir: { kind: 'unary', op: irOp, arg: arg.ir },
      type: arg.type,
      isLiteral: false,
      ...(value !== undefined ? { staticValue: value } : {}),
    };
  }

  /** 静态计算二元运算（供编译期分支与循环上界判定，非短路） */
  staticBinary(op: string, l: number, r: number): number | undefined {
    switch (op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r === 0 ? undefined : l / r;
      case '//': return r === 0 ? undefined : Math.floor(l / r);
      case '%': return r === 0 ? undefined : l - r * Math.floor(l / r);
      case '**':
      case '^': return Math.pow(l, r);
      case '==': return l === r ? 1 : 0;
      case '!=': return l !== r ? 1 : 0;
      case '<': return l < r ? 1 : 0;
      case '<=': return l <= r ? 1 : 0;
      case '>': return l > r ? 1 : 0;
      case '>=': return l >= r ? 1 : 0;
      case '&&': return l !== 0 && r !== 0 ? 1 : 0;
      case '||': return l !== 0 || r !== 0 ? 1 : 0;
      case '&': return int32Of(l) & int32Of(r);
      case '|': return int32Of(l) | int32Of(r);
      case 'xor': return int32Of(l) ^ int32Of(r);
      case '<<': return int32Of(l) << (int32Of(r) & 31);
      case '>>': return int32Of(l) >> (int32Of(r) & 31);
      default: return undefined;
    }
  }

  private compareOpResult(op: string, l: number, r: number): number {
    switch (op) {
      case '==': return l === r ? 1 : 0;
      case '!=': return l !== r ? 1 : 0;
      case '<': return l < r ? 1 : 0;
      case '<=': return l <= r ? 1 : 0;
      case '>': return l > r ? 1 : 0;
      case '>=': return l >= r ? 1 : 0;
      default: return 0;
    }
  }

  private lowerBinary(
    op: string,
    rawLeft: OdePyExpr,
    rawRight: OdePyExpr,
    span: Span,
  ): TypedExpr {
    const left = this.lowerExpr(rawLeft);
    const right = this.lowerExpr(rawRight);
    const irOp = mapOperator(op);

    if (op === 'or' || op === 'and') {
      const l = this.adaptLiteral(left, 'bool', rawLeft.span);
      const r = this.adaptLiteral(right, 'bool', rawRight.span);
      const value = l.staticValue !== undefined && r.staticValue !== undefined
        ? (op === 'and'
          ? (l.staticValue !== 0 && r.staticValue !== 0 ? 1 : 0)
          : (l.staticValue !== 0 || r.staticValue !== 0 ? 1 : 0))
        : undefined;
      return {
        ir: { kind: 'binary', op: irOp, left: l.ir, right: r.ir },
        type: 'bool',
        isLiteral: false,
        ...(value !== undefined ? { staticValue: value } : {}),
      };
    }

    const allowBool = op === '==' || op === '!=' || op === '&' || op === '|' || op === '^';
    const isBitwise = BITWISE_OPS.has(op);
    const unified = this.unify(left, right, rawLeft.span, rawRight.span, span, allowBool, isBitwise);
    const type = unified.type;
    if (op === '/' && !isFloatType(type)) {
      this.fail('E_TYPE_CONFLICT', `除法 "/" 需要浮点操作数（实际 ${type}；整除请使用 //）`, span);
    }
    if ((op === '<<' || op === '>>' || op === '&' || op === '|' || op === '^' || op === '~')
      && !isIntegerType(type) && type !== 'bool') {
      this.fail('E_BODY_OPERATOR', `运算符 "${op}" 需要整型或 bool 操作数（实际 ${type}）`, span);
    }
    if (op === '//' || op === '%') {
      // 地板除与取模允许浮点与整型，但两侧类型仍须一致
    }
    const resultType = COMPARISON_OPERATORS.has(op) ? 'bool' : type;
    this.recordOperatorId(irOp);
    const value = unified.left.staticValue !== undefined && unified.right.staticValue !== undefined
      ? this.staticBinary(irOp, unified.left.staticValue, unified.right.staticValue)
      : undefined;
    return {
      ir: { kind: 'binary', op: irOp, left: unified.left.ir, right: unified.right.ir },
      type: resultType,
      isLiteral: false,
      ...(value !== undefined && Number.isFinite(value) ? { staticValue: value } : {}),
    };
  }

  private lowerCompareChain(
    first: OdePyExpr,
    comparisons: ReadonlyArray<{ op: string; right: OdePyExpr; span: Span }>,
    span: Span,
  ): TypedExpr {
    let previous = this.lowerExpr(first);
    let combined: TypedExpr | undefined;
    for (const item of comparisons) {
      const right = this.lowerExpr(item.right);
      const unified = this.unify(previous, right, first.span, item.right.span, span, true);
      const value = unified.left.staticValue !== undefined && unified.right.staticValue !== undefined
        ? this.compareOpResult(item.op, unified.left.staticValue, unified.right.staticValue)
        : undefined;
      this.recordOperatorId(item.op);
      const cmp: TypedExpr = {
        ir: { kind: 'binary', op: item.op, left: unified.left.ir, right: unified.right.ir },
        type: 'bool',
        isLiteral: false,
        ...(value !== undefined ? { staticValue: value } : {}),
      };
      combined = combined === undefined
        ? cmp
        : {
            ir: { kind: 'binary', op: '&&', left: combined.ir, right: cmp.ir },
            type: 'bool',
            isLiteral: false,
            ...(combined.staticValue !== undefined && value !== undefined
              ? { staticValue: combined.staticValue !== 0 && value !== 0 ? 1 : 0 }
              : {}),
          };
      previous = right;
    }
    return combined ?? previous;
  }

  private lowerCall(
    name: string,
    rawArgs: readonly OdePyExpr[],
    span: Span,
  ): TypedExpr {
    if (TIME_NAMES.has(name) || SIDE_EFFECT_NAMES.has(name)
      || RECURSION_NAMES.has(name) || name === this.ctx.functionName) {
      this.fail('E_COMPUTE_STATE', `禁止调用 "${name}"（递归 / I/O / 隐式时间访问）`, span, name);
      return { ir: { kind: 'call', op: name, args: rawArgs.map((a) => this.lowerExpr(a).ir) }, type: 'float64', isLiteral: false };
    }
    const spec = this.ctx.registry.get(name);
    if (!spec) {
      this.fail('E_BODY_OPERATOR', `未注册的算子调用 "${name}"（只允许 36 个注册算子与显式类型转换）`, span, name);
      return { ir: { kind: 'call', op: name, args: rawArgs.map((a) => this.lowerExpr(a).ir) }, type: 'float64', isLiteral: false };
    }
    const args = rawArgs.map((arg) => this.lowerExpr(arg));
    const arity = spec.signature.arity;
    if (args.length !== arity) {
      this.fail('E_BODY_OPERATOR', `算子 "${spec.id}" 需要 ${arity} 个参数，实际 ${args.length} 个`, span);
    }
    const params = spec.signature.params ?? [];
    const declaredNumeric = args.find((a) => !a.isLiteral && isNumericType(a.type))?.type;
    let numericType: ScalarType | undefined;
    args.forEach((arg, index) => {
      const param = params[index];
      if (!param) return;
      if (param.type === 'boolean') {
        const adapted = this.adaptLiteral(arg, 'bool', rawArgs[index]!.span);
        args[index] = adapted;
      } else if (param.type === 'real') {
        if (arg.isLiteral) {
          args[index] = this.adaptLiteral(arg, declaredNumeric ?? 'float64', rawArgs[index]!.span);
        }
        const current = args[index]!.type;
        if (!isNumericType(current)) {
          this.fail('E_TYPE_CONFLICT', `算子 "${spec.id}" 第 ${index + 1} 个参数需要数值类型，实际 ${current}`, rawArgs[index]!.span);
        } else if (numericType !== undefined && numericType !== current) {
          this.fail('E_TYPE_CONFLICT', `算子 "${spec.id}" 参数类型不一致：${numericType} 与 ${current}（禁止隐式提升）`, span);
        } else {
          numericType = current;
        }
      } else {
        this.fail('E_TYPE_CONFLICT', `暂未支持向量参数（算子 "${spec.id}" 第 ${index + 1} 个参数）`, rawArgs[index]!.span);
      }
    });
    const returnType: ScalarType = spec.signature.returns === 'boolean' ? 'bool' : (numericType ?? 'float64');
    this.operators.add(spec.id);
    const staticArgs = args.map((a) => a.staticValue);
    const staticValue = staticArgs.every((v): v is number => v !== undefined)
      ? (() => {
          try {
            const value = spec.eval(...(staticArgs as number[]));
            return Number.isFinite(value) ? value : undefined;
          } catch {
            return undefined;
          }
        })()
      : undefined;
    return {
      ir: { kind: 'call', op: spec.id, args: args.map((a) => a.ir) },
      type: returnType,
      isLiteral: false,
      ...(staticValue !== undefined ? { staticValue } : {}),
    };
  }

  private lowerCast(typeName: string, rawArg: OdePyExpr, span: Span): TypedExpr {
    if (!SCALAR_TYPE_SET.has(typeName)) {
      this.fail('E_BODY_SYNTAX', `暂未支持类型转换到 "${typeName}"（v1 仅支持 9 种标量）`, span);
      return this.lowerExpr(rawArg);
    }
    const target = typeName as ScalarType;
    const arg = this.lowerExpr(rawArg);
    if (arg.isLiteral && arg.literalValue !== undefined) {
      if (!checkLiteralRange(arg.literalValue, target, span, this.ctx.diagnostics)) return arg;
      const value = (SCALAR_TYPE_INFO[target].kind === 'int' || SCALAR_TYPE_INFO[target].kind === 'uint')
        ? Math.trunc(arg.literalValue)
        : target === 'bool'
          ? (arg.literalValue !== 0 ? 1 : 0)
          : arg.literalValue;
      return {
        ir: { kind: 'literal', value },
        type: target,
        isLiteral: true,
        literalValue: value,
        staticValue: value,
      };
    }
    // v1 标量 IR 以双精度数表示运行期值：显式转换是类型层标注，值保持恒等
    const identity = this.ctx.registry.get('identity');
    if (identity) this.operators.add(identity.id);
    return {
      ir: identity ? { kind: 'call', op: identity.id, args: [arg.ir] } : arg.ir,
      type: target,
      isLiteral: false,
      ...(arg.staticValue !== undefined ? { staticValue: arg.staticValue } : {}),
    };
  }

  /* ------------------------------ 语句检查 ------------------------------ */

  checkAssign(
    name: string,
    declared: OdePyTypeNode | undefined,
    expr: TypedExpr,
    span: Span,
  ): TypedExpr {
    const binding = this.lookup(name);
    if (binding?.kind === 'input' || binding?.kind === 'const') {
      this.fail('E_COMPUTE_STATE', `禁止对 ${binding.kind === 'input' ? '输入端口' : 'const 常量参数'} "${name}" 赋值`, span, name);
    } else if (binding?.kind === 'index') {
      this.fail('E_COMPUTE_STATE', `禁止对循环索引 "${name}" 赋值`, span, name);
    }
    let target: ScalarType | undefined;
    if (declared) {
      target = this.scalarType(declared, this.ctx.diagnostics);
    } else if (binding?.kind === 'local') {
      target = binding.type;
    }
    let adapted = expr;
    if (target !== undefined) {
      adapted = this.adaptLiteral(expr, target, span);
      if (adapted.type !== target) {
        this.fail('E_TYPE_CONFLICT', `局部声明 "${name}: ${target}" 与表达式类型 ${adapted.type} 不一致`, span, name);
      }
    }
    this.declareLocal(name, target ?? adapted.type, span);
    return adapted;
  }

  checkForIndex(index: string, span: Span): void {
    const binding = this.lookup(index);
    if (binding?.kind === 'input' || binding?.kind === 'const') {
      this.fail('E_COMPUTE_STATE', `循环索引 "${index}" 与 ${binding.kind === 'input' ? '输入端口' : 'const 常量'}重名`, span, index);
    }
    if (this.ctx.tunableNames.includes(index)) {
      this.fail('E_COMPUTE_STATE', `循环索引 "${index}" 与可调量重名`, span, index);
    }
    this.declareBinding(index, { kind: 'index', type: 'int32', span });
  }

  checkReturn(values: readonly TypedExpr[], span: Span, expectedArity?: number): TypedExpr[] {
    const arity = expectedArity ?? this.returnTypes?.length;
    if (arity !== undefined && values.length !== arity) {
      this.fail(
        'E_BODY_SYNTAX',
        `return 值个数应与返回注解一致（应为 ${arity} 个，实际 ${values.length} 个）`,
        span,
      );
    }
    return values.map((value, index) => {
      const target = this.returnTypes?.[index];
      if (target === undefined) return value;
      const adapted = this.adaptLiteral(value, target, span);
      if (adapted.type !== target) {
        this.fail('E_TYPE_CONFLICT', `返回表达式类型 ${adapted.type} 与注解类型 ${target} 不一致`, span);
      }
      return adapted;
    });
  }
}

const COMPARISON_OPERATORS = new Set(['==', '!=', '<', '<=', '>', '>=']);
const BITWISE_OPS = new Set(['&', '|', '^', '<<', '>>']);

const UNARY_OPERATOR_TO_ID: Readonly<Record<string, string>> = {
  '-': 'neg',
  '+': 'identity',
  '!': 'not',
};
const BINARY_OPERATOR_TO_ID: Readonly<Record<string, string>> = {
  '+': 'add',
  '-': 'sub',
  '*': 'mul',
  '/': 'div',
  '//': 'floordiv',
  '%': 'mod',
  '^': 'pow',
  '==': 'eq',
  '!=': 'ne',
  '<': 'lt',
  '<=': 'le',
  '>': 'gt',
  '>=': 'ge',
  '&&': 'and',
  '||': 'or',
};

/**
 * matlab-subset 语言级解释器（纯函数、无外部副作用；docs/15 §5、§2.2–2.4、§3.1）。
 *
 * 行主序数组存储：vec[N] ≡ (N,1)，mat[R,C] ≡ (R,C)，M(i,j) 偏移 (i-1)*C+(j-1)。
 * 双向规范化广播、禁止单行↔单列自动转换、固定顺序矩阵乘累加；输出与诊断均带
 * 相对 Compute.params.body 的 offset 字符区间。
 */
import type { FunctionRegistry } from '@ode/contracts';
import {
  canBroadcast,
  formatShape,
  inferArrayShape,
  MAX_ROM_ELEMENTS,
  MODEL_MAX_LOOP,
  MAX_STATIC_DIM,
  parseShape,
  type CanonicalShape,
  type ShapeSpec,
} from '../../../contracts/src/shape';
import {
  SCALAR_TYPE_NAMES,
  type MatlabExpr,
  type MatlabFunctionDef,
  type MatlabIndexPart,
  type MatlabIndexSuffix,
  type MatlabStatement,
  type ScalarTypeName,
  type Span,
} from './ast';
import {
  MATLAB_TO_ODEPY_HINT,
  pushDiagnostic,
  type MatlabDiagnostic,
  type MatlabDiagnosticCode,
} from './diagnostics';
import {
  evalConstexpr,
  type MatlabConstantInfo,
  type MatlabHeaderOptions,
} from './header';
import { parseMatlabProgram } from './parser';

export interface MatlabArray {
  /** canonical ShapeSpec（scalar / vec[N] / mat[R,C]） */
  shape: ShapeSpec;
  dtype: ScalarTypeName;
  /** 行主序扁平数据 */
  data: number[];
}

export interface MatlabEvalOptions {
  registry?: FunctionRegistry;
  /** 数组字面量无目标上下文时的默认浮点类型（默认 float64） */
  defaultFloat?: ScalarTypeName;
}

export interface MatlabEvalResult {
  outputs: MatlabArray[];
  outputNames: string[];
  inputShapes: Record<string, ShapeSpec>;
  outputShapes: Record<string, ShapeSpec>;
  diagnostics: MatlabDiagnostic[];
}

export type MatlabInputValue =
  | number
  | number[]
  | number[][]
  | MatlabArray;

interface Value extends MatlabArray {
  /** 未定型数值字面量，可与已定型运算对象做字面量适配（R14） */
  untyped?: boolean;
}

class EvalFailure extends Error {
  readonly diagnostic: MatlabDiagnostic;
  constructor(diagnostic: MatlabDiagnostic) {
    super(diagnostic.message);
    this.diagnostic = diagnostic;
  }
}

const P4_HINT = '运行期下标与定界循环将在 P4 开放；P2 仅支持编译期常量下标与静态展开循环';

function fail(
  code: MatlabDiagnosticCode,
  message: string,
  span: Span,
  hint?: string,
): never {
  throw new EvalFailure({
    code,
    severity: 'error',
    message: hint ? `${message}；${hint}` : message,
    path: '/params/body',
    offset: span,
    ...(hint ? { hint } : {}),
  });
}

function asMatlabArray(value: MatlabInputValue): MatlabArray {
  if (typeof value === 'object' && value !== null && 'shape' in value && 'data' in value) {
    return {
      shape: formatShape(parseShape(value.shape)),
      dtype: value.dtype,
      data: value.data.slice(),
    };
  }
  if (typeof value === 'number') {
    return { shape: 'scalar', dtype: 'float64', data: [value] };
  }
  const shape = inferArrayShape(value);
  const flat: number[] = [];
  if (Array.isArray(value[0])) {
    for (const row of value as number[][]) flat.push(...row);
  } else {
    flat.push(...(value as number[]));
  }
  return { shape, dtype: 'float64', data: flat };
}

function normalizeParameters(
  constants: Readonly<Record<string, MatlabInputValue | MatlabConstantInfo>>,
  defaultFloat: ScalarTypeName,
): Record<string, MatlabConstantInfo> {
  const out: Record<string, MatlabConstantInfo> = {};
  for (const [name, info] of Object.entries(constants)) {
    if (typeof info === 'object' && info !== null && 'value' in info && !('data' in info)) {
      out[name] = info as MatlabConstantInfo;
    } else {
      const array = asMatlabArray(info as MatlabInputValue);
      out[name] = { value: array.data, shape: array.shape, dtype: array.dtype ?? defaultFloat };
    }
  }
  return out;
}

function arrayOf(info: MatlabConstantInfo, defaultFloat: ScalarTypeName): MatlabArray {
  const array = asMatlabArray(info.value);
  const shape = info.shape ? formatShape(parseShape(info.shape)) : array.shape;
  return {
    shape,
    dtype: (info.dtype as ScalarTypeName | undefined) ?? defaultFloat,
    data: array.data.slice(),
  };
}

function castScalar(value: number, dtype: ScalarTypeName, span: Span): number {
  const intRanges: Partial<Record<ScalarTypeName, [number, number]>> = {
    int8: [-128, 127],
    int16: [-32768, 32767],
    int32: [-2147483648, 2147483647],
    uint8: [0, 255],
    uint16: [0, 65535],
    uint32: [0, 4294967295],
  };
  if (dtype === 'bool') return value !== 0 ? 1 : 0;
  if (dtype === 'float32' || dtype === 'float64') return value;
  const range = intRanges[dtype];
  if (range) {
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) {
      fail('E_TYPE_RANGE', `数值 ${value} 超出 ${dtype} 可表示范围`, span);
    }
    return Math.trunc(value);
  }
  return value;
}

/** 数值字面量适配到目标 dtype（R14，不做已定型张量间隐式提升） */
function adaptValue(value: Value, targetDtype: ScalarTypeName, span: Span): Value {
  if (value.dtype === targetDtype) return value;
  if (value.untyped) {
    return {
      shape: value.shape,
      dtype: targetDtype,
      data: value.data.map((v) => castScalar(v, targetDtype, span)),
    };
  }
  fail(
    'E_TYPE_CONFLICT',
    `元素类型不兼容：${value.dtype} 与 ${targetDtype}`,
    span,
    '禁止跨精度隐式提升，请用 T(x) 显式转换',
  );
}

function commonDtype(lhs: Value, rhs: Value, span: Span): ScalarTypeName {
  if (lhs.dtype === rhs.dtype) return lhs.dtype;
  if (lhs.untyped) return rhs.dtype;
  if (rhs.untyped) return lhs.dtype;
  fail(
    'E_TYPE_CONFLICT',
    `元素类型不兼容：${lhs.dtype} 与 ${rhs.dtype}`,
    span,
    '禁止跨精度隐式提升，请用 T(x) 显式转换',
  );
}

function broadcast(
  lhs: Value,
  rhs: Value,
  span: Span,
): { shape: CanonicalShape; a: number[]; b: number[]; dtype: ScalarTypeName } {
  const aShape = parseShape(lhs.shape);
  const bShape = parseShape(rhs.shape);
  const result = canBroadcast(lhs.shape, rhs.shape);
  if (!result) {
    fail(
      'E_SHAPE',
      `形状不兼容：${lhs.shape} 与 ${rhs.shape}`,
      span,
      '单行↔单列禁止自动转换，请显式转置或调用 dot',
    );
  }
  const dtype = commonDtype(lhs, rhs, span);
  const a = adaptValue(lhs, dtype, span).data;
  const b = adaptValue(rhs, dtype, span).data;
  const expand = (data: number[], s: CanonicalShape): number[] => {
    if (s.rows === result.rows && s.cols === result.cols) return data;
    const out = new Array<number>(result.rows * result.cols);
    for (let i = 0; i < result.rows; i += 1) {
      for (let j = 0; j < result.cols; j += 1) {
        const srcI = s.rows === 1 ? 0 : i;
        const srcJ = s.cols === 1 ? 0 : j;
        out[i * result.cols + j] = data[srcI * s.cols + srcJ]!;
      }
    }
    return out;
  };
  return { shape: result, a: expand(a, aShape), b: expand(b, bShape), dtype };
}

function elemOp(
  op: string,
  lhs: Value,
  rhs: Value,
  span: Span,
): Value {
  const { shape, a, b, dtype } = broadcast(lhs, rhs, span);
  const data = new Array<number>(a.length);
  for (let i = 0; i < a.length; i += 1) {
    const l = a[i]!;
    const r = b[i]!;
    switch (op) {
      case '+': data[i] = l + r; break;
      case '-': data[i] = l - r; break;
      case '.*': data[i] = l * r; break;
      case './': data[i] = l / r; break;
      case '.^': data[i] = Math.pow(l, r); break;
      case 'mod': data[i] = l - r * Math.floor(l / r); break;
      case '==': data[i] = l === r ? 1 : 0; break;
      case '~=': data[i] = l !== r ? 1 : 0; break;
      case '<': data[i] = l < r ? 1 : 0; break;
      case '<=': data[i] = l <= r ? 1 : 0; break;
      case '>': data[i] = l > r ? 1 : 0; break;
      case '>=': data[i] = l >= r ? 1 : 0; break;
      default: fail('E_BODY_OPERATOR', `未知逐元素算子 "${op}"`, span);
    }
  }
  const isCompare = ['==', '~=', '<', '<=', '>', '>='].includes(op);
  return { shape: formatShape(shape), dtype: isCompare ? 'bool' : dtype, data };
}

function matMul(lhs: Value, rhs: Value, span: Span, defaultFloat: ScalarTypeName): Value {
  const a = parseShape(lhs.shape);
  const b = parseShape(rhs.shape);
  const isScalarA = a.rows === 1 && a.cols === 1;
  const isScalarB = b.rows === 1 && b.cols === 1;
  // R15 / V27：标量 × 向量/矩阵（kp * v 与 kp .* v 等价）
  if (isScalarA || isScalarB) {
    const scalar = isScalarA ? lhs : rhs;
    const array = isScalarA ? rhs : lhs;
    const dtype = commonDtype(scalar, array, span);
    const sData = adaptValue(scalar, dtype, span).data[0]!;
    const aData = adaptValue(array, dtype, span).data;
    return {
      shape: array.shape,
      dtype,
      data: aData.map((v) => sData * v),
    };
  }
  if (a.cols !== b.rows) {
    const bothVectors = a.cols === 1 && b.rows === 1;
    fail(
      'E_SHAPE',
      `矩阵乘内维不匹配：${lhs.shape} * ${rhs.shape}`,
      span,
      bothVectors
        ? '两列向量相乘须用 `a\' * b` 求点积或 `a * b\'` 求外积'
        : '单行↔单列禁止自动转换，请显式转置',
    );
  }
  const dtype = commonDtype(lhs, rhs, span);
  const la = adaptValue(lhs, dtype, span).data;
  const lb = adaptValue(rhs, dtype, span).data;
  const data = new Array<number>(a.rows * b.cols);
  // 固定 sum_k 累加顺序，禁止重排与 FMA 收缩
  for (let i = 0; i < a.rows; i += 1) {
    for (let j = 0; j < b.cols; j += 1) {
      let sum = 0;
      for (let k = 0; k < a.cols; k += 1) {
        sum += la[i * a.cols + k]! * lb[k * b.cols + j]!;
      }
      data[i * b.cols + j] = sum;
    }
  }
  return { shape: formatShape({ rows: a.rows, cols: b.cols }), dtype, data };
}

function power(lhs: Value, rhs: Value, span: Span, defaultFloat: ScalarTypeName): Value {
  const a = parseShape(lhs.shape);
  const b = parseShape(rhs.shape);
  const dtype = commonDtype(lhs, rhs, span);
  if (a.rows === 1 && a.cols === 1 && b.rows === 1 && b.cols === 1) {
    return {
      shape: 'scalar',
      dtype,
      data: [Math.pow(adaptValue(lhs, dtype, span).data[0]!, adaptValue(rhs, dtype, span).data[0]!)],
    };
  }
  if (a.rows === b.rows && a.cols === b.cols) {
    return elemOp('.^', lhs, rhs, span);
  }
  if (b.rows === 1 && b.cols === 1 && a.rows === a.cols) {
    const exp = adaptValue(rhs, dtype, span).data[0]!;
    if (!Number.isInteger(exp) || exp < 0) {
      fail('E_BODY_OPERATOR', '方阵 ^ 仅支持非负整数次幂', span);
    }
    let result: Value = {
      shape: formatShape(a),
      dtype,
      data: Array.from({ length: a.rows * a.cols }, (_, i) => (i % (a.rows + 1) === 0 ? 1 : 0)),
    };
    const base = adaptValue(lhs, dtype, span);
    for (let k = 0; k < exp; k += 1) result = matMul(result, base, span, defaultFloat);
    return result;
  }
  fail('E_SHAPE', `幂运算形状不兼容：${lhs.shape} ^ ${rhs.shape}`, span);
}

function transpose(value: Value, span: Span): Value {
  const s = parseShape(value.shape);
  if (s.rows === 1 && s.cols === 1) {
    fail('E_BODY_OPERATOR', '标量后的转置 "\'" 无意义', span);
  }
  const data = new Array<number>(s.rows * s.cols);
  for (let i = 0; i < s.rows; i += 1) {
    for (let j = 0; j < s.cols; j += 1) {
      data[j * s.rows + i] = value.data[i * s.cols + j]!;
    }
  }
  return { shape: formatShape({ rows: s.cols, cols: s.rows }), dtype: value.dtype, data };
}

function truthy(value: Value, span: Span): boolean {
  const s = parseShape(value.shape);
  if (s.rows !== 1 || s.cols !== 1) {
    fail('E_SHAPE', 'if 条件必须是标量 bool', span, '数组条件请先用 all(v) / any(v) 归约');
  }
  return value.data[0] !== 0;
}

class Interpreter {
  private readonly env = new Map<string, Value>();
  private readonly constParams: Map<string, Value>;
  private readonly compileTimeInts = new Map<string, number>();
  private readonly registry?: FunctionRegistry;
  private readonly defaultFloat: ScalarTypeName;
  private readonly diagnostics: MatlabDiagnostic[];

  constructor(
    params: ReadonlyArray<{ name: string; type?: MatlabFunctionDef['params'][number]['type'] }>,
    inputs: Readonly<Record<string, MatlabInputValue>>,
    parameters: Readonly<Record<string, MatlabConstantInfo>>,
    registry: FunctionRegistry | undefined,
    defaultFloat: ScalarTypeName,
    diagnostics: MatlabDiagnostic[],
  ) {
    this.registry = registry;
    this.defaultFloat = defaultFloat;
    this.diagnostics = diagnostics;
    this.constParams = new Map();
    const numericConsts: Record<string, number> = {};
    for (const [name, info] of Object.entries(parameters)) {
      const value = arrayOf(info, defaultFloat);
      this.constParams.set(name, value);
      if (typeof info.value === 'number') numericConsts[name] = info.value;
    }
    for (const p of params) {
      const raw = inputs[p.name];
      if (raw === undefined) {
        fail('E_BODY_SYNTAX', `缺少输入端口 "${p.name}" 的值`, { start: 0, end: 0 });
      }
      const value = asMatlabArray(raw);
      if (p.type) {
        const declared = typeNodeToShapeChecked(p.type, numericConsts);
        if (declared && formatShape(parseShape(declared)) !== value.shape) {
          fail('E_SHAPE', `输入端口 "${p.name}" 形状 ${value.shape} 与注解 ${declared} 冲突`, { start: 0, end: 0 });
        }
      }
      const dtype = p.type
        ? p.type.kind === 'scalar'
          ? p.type.name
          : p.type.element.kind === 'scalar'
            ? p.type.element.name
            : undefined
        : undefined;
      this.env.set(p.name, {
        shape: value.shape,
        dtype: dtype ?? defaultFloat,
        data: value.data.map((v) => (dtype ? castScalar(v, dtype, { start: 0, end: 0 }) : v)),
      });
    }
  }

  run(fn: MatlabFunctionDef): { outputs: MatlabArray[]; inputShapes: Record<string, ShapeSpec>; outputShapes: Record<string, ShapeSpec> } {
    const inputShapes: Record<string, ShapeSpec> = {};
    for (const p of fn.params) inputShapes[p.name] = this.env.get(p.name)!.shape;
    this.runBlock(fn.body);
    const outputs: MatlabArray[] = [];
    const outputShapes: Record<string, ShapeSpec> = {};
    for (const o of fn.outputs) {
      const value = this.env.get(o.name);
      if (!value) {
        pushDiagnostic(
          this.diagnostics,
          'E_BODY_SYNTAX',
          `输出变量 "${o.name}" 未在所有执行路径上确定性赋值`,
          o.span,
          'MATLAB 子集通过给所有输出变量赋值返回',
        );
        return { outputs: [], inputShapes, outputShapes: {} };
      }
      outputs.push({ shape: value.shape, dtype: value.dtype, data: value.data });
      outputShapes[o.name] = value.shape;
    }
    return { outputs, inputShapes, outputShapes };
  }

  private runBlock(statements: readonly MatlabStatement[]): void {
    for (const stmt of statements) {
      if (stmt.kind === 'assign') {
        const value = this.evalExpr(stmt.expr);
        const existing = this.env.get(stmt.target);
        if (existing) {
          if (existing.shape !== value.shape) {
            fail('E_SHAPE', `变量 "${stmt.target}" 形状不可变：${existing.shape} 与 ${value.shape}`, stmt.span);
          }
          if (existing.dtype !== value.dtype) {
            const adapted = adaptValue(value, existing.dtype, stmt.span);
            this.env.set(stmt.target, { shape: adapted.shape, dtype: adapted.dtype, data: adapted.data });
          } else {
            this.env.set(stmt.target, { shape: value.shape, dtype: value.dtype, data: value.data });
          }
        } else {
          this.env.set(stmt.target, { shape: value.shape, dtype: value.dtype, data: value.data });
        }
        continue;
      }
      if (stmt.kind === 'if') {
        let matched = false;
        for (const branch of stmt.branches) {
          if (truthy(this.evalExpr(branch.condition), branch.condition.span)) {
            this.runBlock(branch.body);
            matched = true;
            break;
          }
        }
        if (!matched && stmt.elseBody) this.runBlock(stmt.elseBody);
        continue;
      }
      this.runFor(stmt);
    }
  }

  private runFor(stmt: Extract<MatlabStatement, { kind: 'for' }>): void {
    const from = this.evalConstAst(stmt.from);
    const to = this.evalConstAst(stmt.to);
    if (from === undefined || to === undefined || !Number.isInteger(from) || !Number.isInteger(to)) {
      fail('E_BODY_SYNTAX', `for 循环上下界必须是编译期常量`, stmt.span, P4_HINT);
    }
    if (to > MODEL_MAX_LOOP || from > MODEL_MAX_LOOP) {
      fail(
        'E_SHAPE_RANGE',
        `for 循环上界 ${to} 超过绝对上限 MODEL_MAX_LOOP = ${MODEL_MAX_LOOP}`,
        stmt.span,
      );
    }
    if (to > MAX_STATIC_DIM || to - from + 1 > MAX_STATIC_DIM) {
      fail('E_BODY_SYNTAX', `for i = ${from}:${to} 命中定界循环降级条件`, stmt.span, P4_HINT);
    }
    const previous = this.env.get(stmt.index);
    const previousConst = this.compileTimeInts.get(stmt.index);
    const hadConst = this.compileTimeInts.has(stmt.index);
    try {
      for (let i = from; i <= to; i += 1) {
        this.compileTimeInts.set(stmt.index, i);
        this.env.set(stmt.index, { shape: 'scalar', dtype: 'int32', data: [i] });
        this.runBlock(stmt.body);
      }
    } finally {
      if (previous) this.env.set(stmt.index, previous);
      else this.env.delete(stmt.index);
      if (hadConst) this.compileTimeInts.set(stmt.index, previousConst!);
      else this.compileTimeInts.delete(stmt.index);
    }
  }

  /** 编译期常量表达式求值（支持 parameters 标量/ROM 与静态展开的 for 索引） */
  private evalConstAst(expr: MatlabExpr): number | undefined {
    switch (expr.kind) {
      case 'literal':
        return expr.isBool ? expr.value : expr.value;
      case 'name': {
        if (this.compileTimeInts.has(expr.name)) return this.compileTimeInts.get(expr.name)!;
        const c = this.constParams.get(expr.name);
        if (c && c.data.length === 1) return c.data[0];
        const e = this.env.get(expr.name);
        if (e && e.data.length === 1 && this.compileTimeInts.has(expr.name)) return e.data[0];
        return undefined;
      }
      case 'unary': {
        const arg = this.evalConstAst(expr.arg);
        if (arg === undefined) return undefined;
        return expr.op === '-' ? -arg : expr.op === '~' ? (arg === 0 ? 1 : 0) : arg;
      }
      case 'binary': {
        const l = this.evalConstAst(expr.left);
        const r = this.evalConstAst(expr.right);
        if (l === undefined || r === undefined) return undefined;
        switch (expr.op) {
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return r === 0 ? undefined : l / r;
          case '^': return Math.pow(l, r);
          default: return undefined;
        }
      }
      case 'index': {
        if (expr.base.kind !== 'name') return undefined;
        const base = this.constParams.get(expr.base.name) ?? this.env.get(expr.base.name);
        if (!base) return undefined;
        const parts = expr.suffix.parts;
        if (parts.length !== 1 || parts[0]!.colon) return undefined;
        const idx = this.evalConstAst(parts[0]!.start!);
        if (idx === undefined || !Number.isInteger(idx)) return undefined;
        const pos = idx - 1;
        if (pos < 0 || pos >= base.data.length) return undefined;
        return base.data[pos];
      }
      default:
        return undefined;
    }
  }

  private evalExpr(expr: MatlabExpr): Value {
    switch (expr.kind) {
      case 'literal':
        return {
          shape: 'scalar',
          dtype: expr.isBool ? 'bool' : this.defaultFloat,
          data: [expr.value],
          ...(expr.isBool ? {} : { untyped: true }),
        };
      case 'name': {
        const local = this.env.get(expr.name);
        if (local) return local;
        const constant = this.constParams.get(expr.name);
        if (constant) return constant;
        const available = [
          ...this.env.keys(),
          ...this.constParams.keys(),
        ].join(', ');
        fail(
          'E_BODY_SYNTAX',
          `未绑定符号 "${expr.name}"${available ? `；可用符号：${available}` : ''}`,
          expr.span,
        );
      }
      case 'unary': {
        const arg = this.evalExpr(expr.arg);
        if (expr.op === '~') {
          return { shape: arg.shape, dtype: 'bool', data: arg.data.map((v) => (v === 0 ? 1 : 0)) };
        }
        return {
          shape: arg.shape,
          dtype: arg.dtype,
          data: arg.data.map((v) => (expr.op === '-' ? -v : v)),
          ...(arg.untyped ? { untyped: true } : {}),
        };
      }
      case 'compare_chain':
        fail('E_BODY_SYNTAX', '禁止链式比较', expr.span);
      case 'binary': {
        const left = this.evalExpr(expr.left);
        const right = this.evalExpr(expr.right);
        const op = expr.op;
        if (op === '&&' || op === '||') {
          const l = truthy(left, expr.left.span);
          const r = truthy(right, expr.right.span);
          return { shape: 'scalar', dtype: 'bool', data: [op === '&&' ? (l && r ? 1 : 0) : (l || r ? 1 : 0)] };
        }
        if (['==', '~=', '<', '<=', '>', '>='].includes(op)) {
          return elemOp(op, left, right, expr.span);
        }
        if (op === '+') return elemOp('+', left, right, expr.span);
        if (op === '-') return elemOp('-', left, right, expr.span);
        if (op === '.*') return elemOp('.*', left, right, expr.span);
        if (op === './') return elemOp('./', left, right, expr.span);
        if (op === '.^') return elemOp('.^', left, right, expr.span);
        if (op === '*') return matMul(left, right, expr.span, this.defaultFloat);
        if (op === '/') {
          const ls = parseShape(left.shape);
          const rs = parseShape(right.shape);
          if (ls.rows * ls.cols !== 1 || rs.rows * rs.cols !== 1) {
            fail(
              'E_BODY_OPERATOR',
              '矩阵右除 "/" 不开放',
              expr.span,
              '请改用逐元素 "./"',
            );
          }
          return elemOp('./', left, right, expr.span);
        }
        if (op === '^') return power(left, right, expr.span, this.defaultFloat);
        fail('E_BODY_OPERATOR', `未知运算符 "${op}"`, expr.span);
      }
      case 'matrix_literal': {
        const rowCount = expr.rows.length;
        const colCount = expr.rows[0]?.length ?? 0;
        if (rowCount === 0 || colCount === 0) {
          fail('E_BODY_SYNTAX', '空数组字面量禁止', expr.span);
        }
        for (const row of expr.rows) {
          if (row.length !== colCount) {
            fail('E_SHAPE', `数组字面量各行元素个数不一致（${row.length} ≠ ${colCount}）`, expr.span);
          }
        }
        const cells = expr.rows.map((row) => row.map((cell) => this.evalExpr(cell)));
        let dtype: ScalarTypeName | undefined;
        for (const row of cells) {
          for (const cell of row) {
            if (cell.dtype === 'bool') {
              fail('E_SHAPE', '数组字面量元素必须是数值', expr.span);
            }
            if (cell.untyped) continue;
            if (dtype === undefined) dtype = cell.dtype;
            else if (dtype !== cell.dtype) {
              fail('E_TYPE_CONFLICT', '数组字面量元素类型不一致', expr.span, '请用 T(x) 显式转换');
            }
          }
        }
        const target = dtype ?? this.defaultFloat;
        const data: number[] = [];
        for (const row of cells) {
          for (const cell of row) {
            data.push(adaptValue(cell, target, expr.span).data[0]!);
          }
        }
        const shape = formatShape({ rows: rowCount, cols: colCount });
        const literal: Value = { shape, dtype: target, data };
        // 数组字面量无目标上下文时为 untyped，可按 R14 适配到已定型运算对象
        return { ...literal, untyped: true };
      }
      case 'index':
        return this.evalIndex(expr.base, expr.suffix, expr.span);
      case 'transpose':
        return transpose(this.evalExpr(expr.arg), expr.span);
      case 'call':
        return this.evalCall(expr.name, expr.args, expr.span);
      case 'unsupported':
        fail('E_BODY_SYNTAX', `不支持的表达式 "${expr.text}"`, expr.span);
    }
  }

  private evalCall(name: string, args: readonly MatlabExpr[], span: Span): Value {
    if ((SCALAR_TYPE_NAMES as readonly string[]).includes(name)) {
      if (args.length !== 1) fail('E_BODY_SYNTAX', `类型转换 ${name}(x) 仅接受一个参数`, span);
      const arg = this.evalExpr(args[0]!);
      return {
        shape: arg.shape,
        dtype: name as ScalarTypeName,
        data: arg.data.map((v) => castScalar(v, name as ScalarTypeName, span)),
      };
    }
    if (name === 'zeros' || name === 'ones') {
      if (args.length === 0) fail('E_BODY_SYNTAX', `${name} 需要 1 或 2 个维度参数`, span);
      const dims = args.map((a) => this.evalConstAst(a));
      if (dims.some((d) => d === undefined || !Number.isInteger(d) || d <= 0)) {
        fail('E_TYPE_RANGE', `${name} 维度必须是正整数编译期常量`, span);
      }
      const dimValues = dims as number[];
      const shape =
        dimValues.length === 1
          ? formatShape({ rows: dimValues[0]!, cols: 1 })
          : dimValues.length === 2
            ? formatShape({ rows: dimValues[0]!, cols: dimValues[1]! })
            : undefined;
      if (!shape) fail('E_BODY_SYNTAX', `${name} 仅接受 1 或 2 个维度参数`, span);
      const size = dimValues.reduce((acc, d) => acc * d, 1);
      if (shapeSizeChecked(shape) > MAX_ROM_ELEMENTS || size > MAX_ROM_ELEMENTS) {
        fail('E_SHAPE_RANGE', `${name} 数组元素数超过 MAX_ROM_ELEMENTS = ${MAX_ROM_ELEMENTS}`, span);
      }
      const fill = name === 'ones' ? 1 : 0;
      return { shape, dtype: this.defaultFloat, data: new Array<number>(size).fill(fill) };
    }
    if (name === 'eye') {
      if (args.length !== 1) fail('E_BODY_SYNTAX', 'eye(N) 仅接受 1 个维度参数', span);
      const n = this.evalConstAst(args[0]!);
      if (n === undefined || !Number.isInteger(n) || n <= 0) {
        fail('E_TYPE_RANGE', 'eye(N) 维度必须是正整数编译期常量', span);
      }
      if (n > MAX_ROM_ELEMENTS || n * n > MAX_ROM_ELEMENTS) {
        fail('E_SHAPE_RANGE', `eye(${n}) 元素数超过 MAX_ROM_ELEMENTS = ${MAX_ROM_ELEMENTS}`, span);
      }
      const data = new Array<number>(n * n).fill(0);
      for (let i = 0; i < n; i += 1) data[i * n + i] = 1;
      return { shape: formatShape({ rows: n, cols: n }), dtype: this.defaultFloat, data };
    }
    if (name === 'sum' || name === 'all' || name === 'any') {
      if (args.length !== 1) fail('E_BODY_SYNTAX', `${name} 仅接受一个参数`, span);
      const arg = this.evalExpr(args[0]!);
      if (name === 'sum') {
        const sum = arg.data.reduce((acc, v) => acc + v, 0);
        return { shape: 'scalar', dtype: arg.dtype, data: [sum] };
      }
      const any = arg.data.some((v) => v !== 0);
      const result = name === 'any' ? any : arg.data.every((v) => v !== 0);
      return { shape: 'scalar', dtype: 'bool', data: [result ? 1 : 0] };
    }
    if (name === 'dot') {
      if (args.length !== 2) fail('E_BODY_SYNTAX', 'dot(a,b) 需要两个参数', span);
      const lhs = this.evalExpr(args[0]!);
      const rhs = this.evalExpr(args[1]!);
      const a = parseShape(lhs.shape);
      const b = parseShape(rhs.shape);
      if (a.rows * a.cols !== b.rows * b.cols || (a.cols !== 1 && a.rows !== 1)) {
        fail('E_SHAPE', `dot 参数形状不兼容：${lhs.shape} 与 ${rhs.shape}`, span, '点积要求等长向量');
      }
      const dtype = commonDtype(lhs, rhs, span);
      const la = adaptValue(lhs, dtype, span).data;
      const lb = adaptValue(rhs, dtype, span).data;
      let sum = 0;
      for (let i = 0; i < la.length; i += 1) sum += la[i]! * lb[i]!;
      return { shape: 'scalar', dtype, data: [sum] };
    }
    if (name === 'mod') {
      if (args.length !== 2) fail('E_BODY_SYNTAX', 'mod(a,b) 需要两个参数', span);
      return elemOp('mod', this.evalExpr(args[0]!), this.evalExpr(args[1]!), span);
    }
    if (this.registry?.has(name)) {
      const values = args.map((a) => this.evalExpr(a));
      if (values.length === 0) fail('E_BODY_SYNTAX', `算子 ${name} 缺少参数`, span);
      const primary = values[0]!;
      const shape = parseShape(primary.shape);
      const expanded = values.map((v) => broadcast(primary, v, span).b);
      const a = broadcast(primary, primary, span).a;
      const spec = this.registry.get(name)!;
      const data = new Array<number>(a.length);
      for (let i = 0; i < a.length; i += 1) {
        data[i] = spec.eval(...[a[i]!, ...expanded.slice(1).map((arr) => arr[i]!)]);
      }
      return { shape: formatShape(shape), dtype: primary.dtype, data };
    }
    fail(
      'E_BODY_OPERATOR',
      `白名单外函数 "${name}"`,
      span,
      '支持 zeros/ones/eye/sum/dot/all/any/mod、9 种类型转换与已注册逐元素算子',
    );
  }

  private evalIndex(baseExpr: MatlabExpr, suffix: MatlabIndexSuffix, span: Span): Value {
    const base = this.evalExpr(baseExpr);
    const s = parseShape(base.shape);
    if (s.rows === 1 && s.cols === 1) {
      fail('E_SHAPE', '标量不可下标', span);
    }
    const parts = suffix.parts;
    if (parts.length === 0) fail('E_BODY_SYNTAX', '空下标禁止', span);
    if (parts.length > 2) fail('E_SHAPE', '仅支持 rank ≤ 2 的下标', span);

    const resolveAxis = (part: MatlabIndexPart, dim: number): number[] => {
      const toPos = (expr: MatlabExpr): number => {
        const value = this.evalConstAst(expr);
        if (value === undefined || !Number.isInteger(value)) {
          fail('E_BODY_SYNTAX', '下标必须是编译期常量整数', expr.span, P4_HINT);
        }
        if (value === 0) {
          fail('E_BODY_SYNTAX', '0-based 下标在 matlab-subset 中不合法', expr.span, MATLAB_TO_ODEPY_HINT);
        }
        if (value < 0 || value > dim) {
          fail('E_TYPE_RANGE', `下标 ${value} 越界，合法范围 1..${dim}`, expr.span);
        }
        return value - 1;
      };
      if (part.colon) {
        if (!part.start) {
          return Array.from({ length: dim }, (_, i) => i);
        }
        const from = toPos(part.start);
        const to = part.stop ? toPos(part.stop) : dim - 1;
        if (to < from) fail('E_TYPE_RANGE', `切片区间 ${from + 1}:${to + 1} 起止倒置`, part.span);
        return Array.from({ length: to - from + 1 }, (_, i) => from + i);
      }
      if (!part.start) fail('E_BODY_SYNTAX', '空下标禁止', part.span);
      return [toPos(part.start)];
    };

    if (parts.length === 1) {
      const rowSel = resolveAxis(parts[0]!, s.rows);
      if (s.cols === 1) {
        // vec[N] / mat[N,1]：单下标选中元素或闭区间切片
        if (rowSel.length === 1 && !parts[0]!.colon) {
          return {
            shape: 'scalar',
            dtype: base.dtype,
            data: [base.data[rowSel[0]!]!],
          };
        }
        return {
          shape: formatShape({ rows: rowSel.length, cols: 1 }),
          dtype: base.dtype,
          data: rowSel.map((r) => base.data[r]!),
        };
      }
      // mat[R,C]：单下标按行切片处理（§2.4，与 M(i,:) 等价）
      const data: number[] = [];
      for (const r of rowSel) {
        for (let c = 0; c < s.cols; c += 1) data.push(base.data[r * s.cols + c]!);
      }
      return {
        shape: formatShape({ rows: rowSel.length, cols: s.cols }),
        dtype: base.dtype,
        data,
      };
    }

    const rowSel = resolveAxis(parts[0]!, s.rows);
    const colSel = resolveAxis(parts[1]!, s.cols);
    const data: number[] = [];
    for (const r of rowSel) {
      for (const c of colSel) data.push(base.data[r * s.cols + c]!);
    }
    // R12：M(i,:) -> mat[1,C]；M(:,j) -> vec[R]；M(i,j) -> scalar
    return {
      shape: formatShape({ rows: rowSel.length, cols: colSel.length }),
      dtype: base.dtype,
      data,
    };
  }
}

function shapeSizeChecked(shape: ShapeSpec): number {
  return parseShape(shape).rows * parseShape(shape).cols;
}

function typeNodeToShapeChecked(
  node: NonNullable<MatlabFunctionDef['params'][number]['type']>,
  constants: Readonly<Record<string, number>>,
): ShapeSpec | undefined {
  const dim = (text: string): number | undefined => {
    const value = evalConstexpr(text, constants);
    return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
  };
  try {
    if (node.kind === 'scalar') return 'scalar';
    if (node.kind === 'vector') {
      const n = dim(node.size);
      return n === undefined ? undefined : formatShape({ rows: n, cols: 1 });
    }
    const r = dim(node.rows);
    const c = dim(node.cols);
    return r === undefined || c === undefined ? undefined : formatShape({ rows: r, cols: c });
  } catch {
    return undefined;
  }
}

/**
 * 静态确定性赋值检查（V22）：输出变量必须在每条执行路径上被赋值。
 * 返回未确定性赋值的输出名及其诊断。
 */
export function checkDefiniteAssignment(
  fn: MatlabFunctionDef,
  diagnostics: MatlabDiagnostic[],
): void {
  const analyze = (stmts: readonly MatlabStatement[], before: Set<string>): Set<string> => {
    let current = new Set(before);
    for (const stmt of stmts) {
      if (stmt.kind === 'assign') {
        if (!stmt.targetIndices) current.add(stmt.target);
      } else if (stmt.kind === 'if') {
        const branchResults = stmt.branches.map((b) => analyze(b.body, current));
        if (stmt.elseBody) branchResults.push(analyze(stmt.elseBody, current));
        else branchResults.push(new Set(current));
        current = branchResults.reduce(
          (acc, set) => new Set([...acc].filter((name) => set.has(name))),
          branchResults[0] ?? new Set(current),
        );
      } else {
        const fromText = exprConstText(stmt.from);
        const toText = exprConstText(stmt.to);
        const from = fromText === undefined ? undefined : evalConstexpr(fromText);
        const to = toText === undefined ? undefined : evalConstexpr(toText);
        // 至少执行一次的静态展开循环才能作为确定性赋值路径
        const definitelyRuns = from !== undefined && to !== undefined && from <= to && to <= MAX_STATIC_DIM;
        current = definitelyRuns ? analyze(stmt.body, current) : new Set(current);
      }
    }
    return current;
  };
  const assigned = analyze(fn.body, new Set(fn.params.map((p) => p.name)));
  for (const output of fn.outputs) {
    if (!assigned.has(output.name)) {
      pushDiagnostic(
        diagnostics,
        'E_BODY_SYNTAX',
        `输出变量 "${output.name}" 未在所有分支路径上确定性赋值`,
        output.span,
        'MATLAB 子集通过给所有输出变量赋值返回',
      );
    }
  }
}

/** 从 AST 表达式提取纯 constexpr 文本（仅用于 for 上下界的静态确定性分析） */
function exprConstText(expr: MatlabExpr): string | undefined {
  switch (expr.kind) {
    case 'literal':
      return expr.raw;
    case 'name':
      return expr.name;
    case 'unary': {
      const inner = exprConstText(expr.arg);
      return inner === undefined ? undefined : `${expr.op}${inner}`;
    }
    case 'binary': {
      const l = exprConstText(expr.left);
      const r = exprConstText(expr.right);
      return l === undefined || r === undefined ? undefined : `(${l})${expr.op}(${r})`;
    }
    default:
      return undefined;
  }
}

/** 把 Octave 列主序扁平数组映射为规范行主序（docs/14 §6 外部对照） */
export function rowMajorFromColumnMajor(
  rows: number,
  cols: number,
  columnMajor: readonly number[],
): number[] {
  const out = new Array<number>(rows * cols);
  for (let i = 0; i < rows; i += 1) {
    for (let j = 0; j < cols; j += 1) {
      out[i * cols + j] = columnMajor[j * rows + i]!;
    }
  }
  return out;
}

/**
 * 解释执行 matlab-subset 源文本：返回行主序输出数组、形状与诊断。
 * 纯函数，不修改任何输入参数。
 */
export function evalMatlabProgram(
  source: string,
  inputs: Readonly<Record<string, MatlabInputValue>> = {},
  constants: Readonly<Record<string, MatlabInputValue | MatlabConstantInfo>> = {},
  options: MatlabEvalOptions = {},
): MatlabEvalResult {
  const defaultFloat = options.defaultFloat ?? 'float64';
  const parameters = normalizeParameters(constants, defaultFloat);
  const headerOptions: MatlabHeaderOptions = { parameters, defaultFloat };
  const { ast, diagnostics } = parseMatlabProgram(source, headerOptions);
  const fn = ast.function;
  if (!fn) {
    return { outputs: [], outputNames: [], inputShapes: {}, outputShapes: {}, diagnostics };
  }
  const outputNames = fn.outputs.map((o) => o.name);
  let runResult: ReturnType<Interpreter['run']> | undefined;
  try {
    const interpreter = new Interpreter(
      fn.params,
      inputs,
      parameters,
      options.registry,
      defaultFloat,
      diagnostics,
    );
    runResult = interpreter.run(fn);
  } catch (error) {
    if (error instanceof EvalFailure) {
      pushDiagnostic(
        diagnostics,
        error.diagnostic.code,
        error.diagnostic.message,
        error.diagnostic.offset ?? { start: 0, end: 0 },
        error.diagnostic.hint,
      );
    } else {
      throw error;
    }
  }
  if (diagnostics.some((d) => d.severity === 'error')) {
    return {
      outputs: [],
      outputNames,
      inputShapes: {},
      outputShapes: {},
      diagnostics,
    };
  }
  // 静态确定性赋值在语义执行无误后校验，避免掩盖 P4 边界等更具体的诊断
  checkDefiniteAssignment(fn, diagnostics);
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { outputs: [], outputNames, inputShapes: {}, outputShapes: {}, diagnostics };
  }
  return {
    ...runResult!,
    outputNames,
    diagnostics,
  };
}

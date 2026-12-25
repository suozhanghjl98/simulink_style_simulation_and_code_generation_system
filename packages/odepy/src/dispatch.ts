/**
 * Compute 函数体语言分发（docs/15 §1、§4、§5；V16/V25/V27）。
 *
 * 按 COMPUTE_SPEC.params.language 三路互斥分流：
 * - 'python-subset' | undefined → 既有标量 parseBody，逐字节历史行为不变；
 * - 'odepy' → 升版 NumPy 数组前端（ShapeTable + TExpr/TStmt + expandStatements）；
 * - 'matlab-subset' → matlab 前端（parseMatlabProgram）+ 共用张量层静态展开。
 *
 * 类型一律从 '../../compiler/src/body/parser' 相对引入（Vitest 未注册 @ode/* 别名）。
 */
import {
  MAX_STATIC_DIM,
  MODEL_MAX_LOOP,
  ShapeError,
  inferArrayShape,
  type DataType,
  type ShapeSpec,
} from '@ode/contracts';
import { parseBody, type ParseContext, type ParsedBody } from '../../compiler/src/body/parser';
import {
  ShapeTable,
  TensorError,
  assign,
  cast,
  construct,
  elemOp,
  factory,
  ifStmt,
  inPlaceAssign,
  index,
  literal,
  matMul,
  reduce,
  ref,
  returnStmt,
  scalar,
  slice,
  transpose,
  unary,
  call as tensorCall,
  type TExpr,
  type TIndexPart,
  type TStmt,
} from './array';
import {
  finalizeArrayLowering,
  lowerOdePy,
  parseAndLowerOdePyArray,
  toBodyViolation,
  usesOdePyArraySyntax,
  type ArrayDiagnostic,
  type ArrayParseContext,
  type ArrayParsedBody,
} from './lower';
import { FUNCTION_SPEC_IDS } from '../../blockspecs/src/functions';
import {
  SCALAR_TYPE_NAMES,
  checkDefiniteAssignment,
  parseMatlabProgram,
  type MatlabConstantInfo,
  type MatlabDiagnostic,
  type MatlabExpr,
  type MatlabFunctionDef,
  type MatlabIndexPart,
  type MatlabStatement,
  type Span,
} from './matlab';
import { parseOdePyProgram } from './parser';
import { MATLAB_TO_ODEPY_HINT } from './matlab/diagnostics';
import { typeNodeToShape } from './matlab/header';

const REGISTERED_FUNCS: ReadonlySet<string> = new Set(FUNCTION_SPEC_IDS);

export type { ParseContext, ParsedBody, ArrayParseContext, ArrayParsedBody, ArrayDiagnostic };
export { toBodyViolation };

/** 三路互斥分流入口 */
export function parseBodyForLanguage(
  source: string,
  language: string | undefined,
  ctx: ParseContext,
): ParsedBody {
  if (language === 'odepy') {
    // 纯 v1 标量正文保持既有解析/降级/诊断逐字节不变；数组或跨方言语法走升版前端
    if (!usesOdePyArraySyntax(source)) {
      const { ast, diagnostics } = parseOdePyProgram(source);
      return lowerOdePy(ast, diagnostics, ctx);
    }
    return parseAndLowerOdePyArray(source, ctx as ArrayParseContext);
  }
  if (language === 'matlab-subset') {
    return parseAndLowerMatlabArray(source, ctx as ArrayParseContext);
  }
  return parseBody(source, ctx);
}

/* ============================================================================
 * matlab-subset 前端 → ShapeTable + TExpr/TStmt → 唯一静态展开器
 * ============================================================================ */

const P4_HINT = '运行期下标与定界循环将在 P4 开放';
const MATLAB_COMPARISON: Readonly<Record<string, string>> = {
  '<': '<', '<=': '<=', '>': '>', '>=': '>=', '==': '==', '~=': '!=',
};
const ELEM_OP_MAP: Readonly<Record<string, string>> = {
  '+': '+', '-': '-', '.*': '*', './': '/', '.^': '**',
  '&&': '&&', '||': '||', '==': '==', '~=': '!=', '<': '<', '<=': '<=', '>': '>', '>=': '>=',
};

function matlabDiagnosticToArray(d: MatlabDiagnostic): ArrayDiagnostic {
  return {
    code: d.code,
    message: d.message,
    start: d.offset.start,
    end: d.offset.end,
    ...(d.hint ? { hint: d.hint } : {}),
  };
}

interface MatlabBinding {
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
  readonly role: 'input' | 'parameter' | 'local' | 'output';
}

class MatlabArrayLowerer {
  private readonly ctx: ArrayParseContext;
  private readonly defaultFloat: DataType;
  private readonly parameters: Record<string, number | number[] | number[][]>;
  private readonly diagnostics: ArrayDiagnostic[];
  private table: ShapeTable = ShapeTable.empty();
  private readonly parameterValues: Record<string, number[]> = {};
  private readonly romConstants: Record<string, number[]> = {};
  private readonly constants: Record<string, number> = {};
  private readonly bindings = new Map<string, MatlabBinding>();
  private readonly outputNames = new Set<string>();
  private readonly loopInts = new Map<string, number>();
  private readonly tstmts: TStmt[] = [];
  private readonly fn: MatlabFunctionDef;

  constructor(fn: MatlabFunctionDef, ctx: ArrayParseContext, diagnostics: readonly ArrayDiagnostic[]) {
    this.fn = fn;
    this.ctx = ctx;
    this.defaultFloat = ctx.defaultFloat ?? 'float64';
    this.diagnostics = [...diagnostics];
    this.parameters = collectParameters(ctx);
    this.initTables();
  }

  private fail(code: string, message: string, span: Span, hint?: string): void {
    this.diagnostics.push({ code, message, start: span.start, end: span.end, ...(hint ? { hint } : {}) });
  }

  private recordTensorError(err: unknown, fallback: Span): void {
    if (err instanceof TensorError) {
      this.fail(err.code, err.message, err.offset ?? fallback, err.hint);
      return;
    }
    if (err instanceof ShapeError) {
      this.fail(err.code, err.message, err.offset ?? fallback);
      return;
    }
    this.fail('E_BODY_SYNTAX', err instanceof Error ? err.message : String(err), fallback);
  }

  private initTables(): void {
    // R24/R25：全局 parameters（含数组 ROM）自动推定
    for (const [name, raw] of Object.entries(this.parameters)) {
      try {
        const shape = inferArrayShape(raw);
        const flat: number[] = [];
        const visit = (v: unknown): void => {
          if (Array.isArray(v)) for (const item of v) visit(item);
          else flat.push(v as number);
        };
        visit(raw);
        this.table = this.table.registerParameter(name, shape, this.defaultFloat);
        this.parameterValues[name] = flat;
        if (flat.length > 1) this.romConstants[name] = flat;
        else this.constants[name] = flat[0]!;
      } catch (err) {
        this.recordTensorError(err, { start: 0, end: 0 });
      }
    }
    const numericConsts: Record<string, number> = { ...this.constants };
    for (const p of this.fn.params) {
      if (this.parameters[p.name] !== undefined) {
        this.fail('E_BODY_SYNTAX', `自由常量 "${p.name}" 与输入端口同名`, p.span, '请为输入端口或全局参数改名，不做静默优先取常量');
      }
      const shape = p.type ? typeNodeToShape(p.type, numericConsts) : (this.ctx.inputShapes?.[p.name] ?? 'scalar');
      const dtype = p.type ? typeElementDtype(p.type, this.defaultFloat) : this.defaultFloat;
      this.table = this.table.registerInput(p.name, shape, dtype, p.span);
      this.bindings.set(p.name, { shape, dtype, role: 'input' });
    }
    for (const o of this.fn.outputs) {
      this.outputNames.add(o.name);
      if (o.type) {
        const shape = typeNodeToShape(o.type, numericConsts);
        const dtype = typeElementDtype(o.type, this.defaultFloat);
        this.table = this.table.registerOutput(o.name, shape, dtype, o.span);
        this.bindings.set(o.name, { shape, dtype, role: 'output' });
      }
    }
  }

  private evalConst(expr: MatlabExpr): number | undefined {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'name': {
        if (this.loopInts.has(expr.name)) return this.loopInts.get(expr.name)!;
        const param = this.parameterValues[expr.name];
        if (param && param.length === 1) return param[0];
        return this.constants[expr.name];
      }
      case 'unary': {
        const a = this.evalConst(expr.arg);
        return a === undefined ? undefined : expr.op === '-' ? -a : expr.op === '~' ? (a === 0 ? 1 : 0) : a;
      }
      case 'binary': {
        const l = this.evalConst(expr.left);
        const r = this.evalConst(expr.right);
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
      default:
        return undefined;
    }
  }

  private retypeUntyped(e: TExpr, dtype: DataType, span: Span): TExpr {
    if (e.dtype === dtype || e.dtype === 'bool') return e;
    if (e.kind === 'scalar') return scalar(e.value, { dtype, offset: e.offset ?? span });
    if (e.kind === 'literal') {
      return literal(e.flatValues, { targetShape: e.shape, targetDtype: dtype, offset: e.offset ?? span });
    }
    return e;
  }

  private adaptPair(lhs: TExpr, rhs: TExpr, span: Span): [TExpr, TExpr] {
    const untyped = (e: TExpr): boolean =>
      e.dtype !== 'bool' && (e.kind === 'scalar' || e.kind === 'literal');
    if (untyped(lhs) && !untyped(rhs)) return [this.retypeUntyped(lhs, rhs.dtype, span), rhs];
    if (untyped(rhs) && !untyped(lhs)) return [lhs, this.retypeUntyped(rhs, lhs.dtype, span)];
    return [lhs, rhs];
  }

  private lowerExpr(node: MatlabExpr, targetDtype?: DataType): TExpr {
    const span = node.span;
    try {
      switch (node.kind) {
        case 'literal':
          return scalar(node.value, { dtype: node.isBool ? 'bool' : (targetDtype ?? this.defaultFloat), offset: span });
        case 'name': {
          if (this.loopInts.has(node.name)) {
            return scalar(this.loopInts.get(node.name)!, { dtype: 'int32', offset: span });
          }
          const entry = this.table.get(node.name);
          if (!entry) {
            const available = [...this.bindings.keys(), ...Object.keys(this.constants)].sort().join(', ');
            this.fail('E_BODY_SYNTAX', `未绑定符号 "${node.name}"${available ? `；可用符号：${available}` : ''}`, span);
            return scalar(0, { offset: span });
          }
          return ref(this.table, node.name, span);
        }
        case 'unary': {
          const arg = this.lowerExpr(node.arg, targetDtype);
          if (node.op === '~') return unary('~', arg, span);
          return unary(node.op, arg, span);
        }
        case 'compare_chain':
          this.fail('E_BODY_SYNTAX', '禁止链式比较', span, '请拆分为多个比较并用 && 连接');
          return scalar(0, { offset: span });
        case 'binary':
          return this.lowerBinary(node, span, targetDtype);
        case 'matrix_literal': {
          const rowCount = node.rows.length;
          const colCount = node.rows[0]?.length ?? 0;
          if (rowCount === 0 || colCount === 0) {
            this.fail('E_BODY_SYNTAX', '空数组字面量禁止', span);
            return scalar(0, { offset: span });
          }
          for (const row of node.rows) {
            if (row.length !== colCount) {
              this.fail('E_SHAPE', `数组字面量各行元素个数不一致（${row.length} ≠ ${colCount}）`, span);
              return scalar(0, { offset: span });
            }
          }
          const dtype = targetDtype ?? this.defaultFloat;
          const nums = node.rows.flat().map((cell) => {
            if (cell.kind === 'literal' && !cell.isBool) return cell.value;
            if (cell.kind === 'unary' && cell.op === '-' && cell.arg.kind === 'literal') return -cell.arg.value;
            return undefined;
          });
          if (nums.every((v): v is number => v !== undefined)) {
            const nested: number[][] = [];
            for (let r = 0; r < rowCount; r += 1) nested.push(nums.slice(r * colCount, (r + 1) * colCount));
            const spec = rowCount === 1 && colCount === 1 ? 'scalar'
              : rowCount === 1 ? `mat[1,${colCount}]`
                : colCount === 1 ? `vec[${rowCount}]`
                  : `mat[${rowCount},${colCount}]`;
            return literal(nested, { targetShape: spec, targetDtype: dtype, offset: span });
          }
          const exprRows = node.rows.map((row) => row.map((cell) => this.lowerExpr(cell, dtype)));
          return construct(exprRows, span);
        }
        case 'index':
          return this.lowerIndex(node.base, node.suffix.parts, span);
        case 'transpose':
          return transpose(this.lowerExpr(node.arg), span);
        case 'call':
          return this.lowerCall(node.name, node.args, span, targetDtype);
        case 'unsupported':
          this.fail('E_BODY_SYNTAX', `不支持的表达式 "${node.text}"`, span);
          return scalar(0, { offset: span });
      }
    } catch (err) {
      this.recordTensorError(err, span);
      return scalar(0, { offset: span });
    }
  }

  private lowerBinary(node: Extract<MatlabExpr, { kind: 'binary' }>, span: Span, targetDtype?: DataType): TExpr {
    const op = node.op;
    let left = this.lowerExpr(node.left, targetDtype);
    let right = this.lowerExpr(node.right, targetDtype);
    [left, right] = this.adaptPair(left, right, span);
    if (op === '*') {
      const ls = parseCanonical(left.shape);
      const rs = parseCanonical(right.shape);
      // R15 / V27：标量 × 向量/矩阵与逐元素乘等价
      if ((ls.rows === 1 && ls.cols === 1) || (rs.rows === 1 && rs.cols === 1)) {
        return elemOp('*', left, right, span);
      }
      return matMul(left, right, span);
    }
    if (op === '/') {
      const ls = parseCanonical(left.shape);
      const rs = parseCanonical(right.shape);
      if ((ls.rows !== 1 || ls.cols !== 1) || (rs.rows !== 1 || rs.cols !== 1)) {
        this.fail('E_BODY_OPERATOR', '矩阵右除 "/" 不开放', span, '请改用逐元素 "./"');
        return scalar(0, { offset: span });
      }
      return elemOp('/', left, right, span);
    }
    if (op === '^') {
      const ls = parseCanonical(left.shape);
      const rs = parseCanonical(right.shape);
      if (ls.rows === 1 && ls.cols === 1 && rs.rows === 1 && rs.cols === 1) {
        return elemOp('**', left, right, span);
      }
      const exp = this.evalConst(node.right);
      if (exp !== undefined && Number.isInteger(exp) && exp >= 0 && exp <= 16 && ls.rows === ls.cols) {
        let acc: TExpr = factory('eye', [ls.rows], { targetDtype: left.dtype, offset: span });
        for (let k = 0; k < exp; k += 1) acc = matMul(acc, left, span);
        return acc;
      }
      this.fail('E_BODY_OPERATOR', `幂运算 "${op}" 仅支持标量或方阵非负整数次幂`, span);
      return scalar(0, { offset: span });
    }
    const mapped = ELEM_OP_MAP[op] ?? MATLAB_COMPARISON[op];
    if (!mapped) {
      this.fail('E_BODY_OPERATOR', `未知运算符 "${op}"`, span);
      return scalar(0, { offset: span });
    }
    return elemOp(mapped as Parameters<typeof elemOp>[0], left, right, span);
  }

  private lowerIndex(baseExpr: MatlabExpr, parts: readonly MatlabIndexPart[], span: Span): TExpr {
    const base = this.lowerExpr(baseExpr);
    const m = parseCanonical(base.shape);
    const tparts: TIndexPart[] = [];
    for (let axis = 0; axis < parts.length; axis += 1) {
      const part = parts[axis]!;
      const extent = axis === 0 ? m.rows : m.cols;
      if (part.colon) {
        if (!part.start && !part.stop) {
          tparts.push({ kind: 'colon' });
          continue;
        }
        const lo = part.start ? this.evalConst(part.start) : 1;
        const hi = part.stop ? this.evalConst(part.stop) : extent;
        if (lo === undefined || hi === undefined || !Number.isInteger(lo) || !Number.isInteger(hi)) {
          this.fail('E_BODY_SYNTAX', P4_HINT, part.span);
          return scalar(0, { offset: span });
        }
        if (lo === 0) {
          this.fail('E_BODY_SYNTAX', '0-based 下标在 matlab-subset 中不合法', part.start!.span, MATLAB_TO_ODEPY_HINT);
          return scalar(0, { offset: span });
        }
        if (lo < 1 || hi > extent + 1 || lo > hi) {
          this.fail('E_TYPE_RANGE', `切片区间 ${lo}:${hi} 越界，合法范围 1..${extent}`, part.span);
          return scalar(0, { offset: span });
        }
        tparts.push({ kind: 'slice', start: lo - 1, stop: hi });
        continue;
      }
      if (!part.start) {
        this.fail('E_BODY_SYNTAX', '空下标禁止', part.span);
        return scalar(0, { offset: span });
      }
      const value = this.evalConst(part.start);
      if (value === undefined || !Number.isInteger(value)) {
        this.fail('E_BODY_SYNTAX', P4_HINT, part.start.span);
        return scalar(0, { offset: span });
      }
      if (value === 0) {
        this.fail('E_BODY_SYNTAX', '0-based 下标在 matlab-subset 中不合法', part.start.span, MATLAB_TO_ODEPY_HINT);
        return scalar(0, { offset: span });
      }
      if (value < 1 || value > extent) {
        this.fail('E_TYPE_RANGE', `下标 ${value} 越界，合法范围 1..${extent}`, part.start.span);
        return scalar(0, { offset: span });
      }
      tparts.push({ kind: 'const', value: value - 1 });
    }
    const hasSlice = tparts.some((p) => p.kind === 'colon' || p.kind === 'slice');
    return hasSlice ? slice(base, tparts, span) : index(base, tparts, span);
  }

  private lowerCall(name: string, args: readonly MatlabExpr[], span: Span, targetDtype?: DataType): TExpr {
    const dtype = targetDtype ?? this.defaultFloat;
    if ((SCALAR_TYPE_NAMES as readonly string[]).includes(name)) {
      if (args.length !== 1) {
        this.fail('E_BODY_SYNTAX', `类型转换 ${name}(x) 仅接受一个参数`, span);
        return scalar(0, { offset: span });
      }
      return cast(this.lowerExpr(args[0]!), name as DataType, span);
    }
    if (name === 'zeros' || name === 'ones' || name === 'eye') {
      const dims = args.map((a) => this.evalConst(a));
      if (dims.some((d) => d === undefined || !Number.isInteger(d) || d! <= 0)) {
        this.fail('E_TYPE_RANGE', `${name} 维度必须是正整数编译期常量`, span);
        return scalar(0, { offset: span });
      }
      return factory(name, dims as number[], { targetDtype: dtype, offset: span });
    }
    if (name === 'sum' || name === 'dot' || name === 'all' || name === 'any') {
      const values = args.map((a) => this.lowerExpr(a));
      return reduce(name, values, span);
    }
    if (!REGISTERED_FUNCS.has(name)) {
      this.fail('E_BODY_OPERATOR', `白名单外函数 "${name}"`, span, '支持 zeros/ones/eye/sum/dot/all/any/mod、9 种类型转换与已注册逐元素算子');
      return scalar(0, { offset: span });
    }
    const values = args.map((a) => this.lowerExpr(a, dtype));
    return tensorCall(name, values, span);
  }

  private lowerBlockInto(stmts: readonly MatlabStatement[], out: TStmt[]): void {
    for (const stmt of stmts) {
      const before = this.tstmts.length;
      this.lowerStatement(stmt);
      out.push(...this.tstmts.splice(before));
    }
  }

  private lowerStatement(stmt: MatlabStatement): void {
    const span = stmt.span;
    try {
      if (stmt.kind === 'assign') {
        if (stmt.targetIndices && stmt.targetIndices.length > 0) {
          inPlaceAssign(stmt.target, [], this.lowerExpr(stmt.expr), span);
        }
        const binding = this.bindings.get(stmt.target);
        if (binding && (binding.role === 'input' || binding.role === 'parameter')) {
          this.fail('E_COMPUTE_STATE', `禁止对${binding.role === 'input' ? '输入端口' : '常量参数'} "${stmt.target}" 赋值`, span, stmt.target);
          return;
        }
        let expr = this.lowerExpr(stmt.expr, binding?.dtype);
        if (binding) {
          expr = this.retypeUntyped(expr, binding.dtype, span);
          if (expr.dtype !== binding.dtype) {
            this.fail('E_TYPE_CONFLICT', `赋值 "${stmt.target}" 元素类型 ${expr.dtype} 与目标 ${binding.dtype} 不一致`, span, '禁止跨精度隐式提升，请用 T(x) 显式转换');
            return;
          }
        }
        this.tstmts.push(assign(stmt.target, expr, span));
        const role = this.outputNames.has(stmt.target) ? 'output' : 'local';
        if (!this.table.has(stmt.target)) {
          this.table = role === 'output'
            ? this.table.registerOutput(stmt.target, expr.shape, expr.dtype, span)
            : this.table.registerLocal(stmt.target, expr.shape, expr.dtype, span);
        }
        this.bindings.set(stmt.target, { shape: expr.shape, dtype: expr.dtype, role });
        return;
      }
      if (stmt.kind === 'if') {
        let elseStmts: TStmt[] = stmt.elseBody ? this.lowerBlock(stmt.elseBody) : [];
        for (let i = stmt.branches.length - 1; i >= 0; i -= 1) {
          const branch = stmt.branches[i]!;
          const cond = this.lowerExpr(branch.condition);
          const thenStmts = this.lowerBlock(branch.body);
          elseStmts = [ifStmt(cond, thenStmts, elseStmts, branch.span)];
        }
        this.tstmts.push(...elseStmts);
        return;
      }
      const from = this.evalConst(stmt.from);
      const to = this.evalConst(stmt.to);
      if (from === undefined || to === undefined || !Number.isInteger(from) || !Number.isInteger(to)) {
        this.fail('E_BODY_SYNTAX', 'for 循环上下界必须是编译期常量', stmt.span, P4_HINT);
        return;
      }
      if (from < 1 || to > MODEL_MAX_LOOP || to < from) {
        this.fail('E_SHAPE_RANGE', `for 循环上界 ${to} 超过允许范围（MODEL_MAX_LOOP = ${MODEL_MAX_LOOP}）`, stmt.span, '请分块或拆分循环');
        return;
      }
      if (to > MAX_STATIC_DIM || to - from + 1 > MAX_STATIC_DIM) {
        this.fail('E_BODY_SYNTAX', `for i = ${from}:${to} 命中定界循环降级条件（${P4_HINT}）`, stmt.span);
        return;
      }
      const saved = this.loopInts.get(stmt.index);
      const had = this.loopInts.has(stmt.index);
      for (let k = from; k <= to; k += 1) {
        this.loopInts.set(stmt.index, k);
        this.lowerBlockInto(stmt.body, this.tstmts);
      }
      if (had) this.loopInts.set(stmt.index, saved!);
      else this.loopInts.delete(stmt.index);
    } catch (err) {
      this.recordTensorError(err, span);
    }
  }

  private lowerBlock(stmts: readonly MatlabStatement[]): TStmt[] {
    const out: TStmt[] = [];
    this.lowerBlockInto(stmts, out);
    return out;
  }

  lower(): ArrayParsedBody {
    this.lowerBlockInto(this.fn.body, this.tstmts);
    const outputs = this.fn.outputs.map((o) => o.name);
    const inputs = this.fn.params.map((p) => p.name);
    const outputShapes: Record<string, ShapeSpec> = {};
    for (const o of outputs) {
      outputShapes[o] = this.bindings.get(o)?.shape ?? 'scalar';
    }
    if (this.diagnostics.length === 0) {
      const exprs = outputs.map((name) => {
        const binding = this.bindings.get(name);
        if (binding && !this.table.has(name)) {
          this.table = this.table.registerOutput(name, binding.shape, binding.dtype);
        }
        return ref(this.table, name, { start: 0, end: 0 });
      });
      this.tstmts.push(returnStmt(exprs, { start: 0, end: 0 }));
    }
    return finalizeArrayLowering({
      tstmts: this.tstmts,
      table: this.table,
      ctx: this.ctx,
      diagnostics: this.diagnostics,
      inputs,
      outputs,
      inputShapes: Object.fromEntries(this.fn.params.map((p) => [p.name, this.table.shapeOf(p.name) ?? 'scalar'])),
      outputShapes,
      parameterValues: this.parameterValues,
      constants: this.constants,
      romConstants: this.romConstants,
      functionName: this.fn.name,
    });
  }
}

function collectParameters(ctx: ArrayParseContext): Record<string, number | number[] | number[][]> {
  const out: Record<string, number | number[] | number[][]> = {};
  for (const [name, value] of Object.entries(ctx.parameters ?? {})) out[name] = value;
  for (const [name, value] of Object.entries(ctx.constants)) {
    if (out[name] === undefined) out[name] = value;
  }
  return out;
}

function typeElementDtype(node: NonNullable<MatlabFunctionDef['params'][number]['type']>, fallback: DataType): DataType {
  if (node.kind === 'scalar') return node.name as DataType;
  return node.element.kind === 'scalar' ? (node.element.name as DataType) : fallback;
}

function parseCanonical(shape: ShapeSpec): { rows: number; cols: number } {
  const m = /^vec\[(\d+)\]$|^mat\[(\d+),(\d+)\]$/.exec(shape);
  if (!m) return { rows: 1, cols: 1 };
  return m[1]
    ? { rows: Number(m[1]), cols: 1 }
    : { rows: Number(m[2])!, cols: Number(m[3])! };
}

/** 解析并降级 matlab-subset 源文本为统一 ParsedBody */
export function parseAndLowerMatlabArray(source: string, ctx: ArrayParseContext): ArrayParsedBody {
  const parameters = collectParameters(ctx);
  const defaultFloat = ctx.defaultFloat ?? 'float64';
  const matlabParams: Record<string, MatlabConstantInfo> = {};
  for (const [name, value] of Object.entries(parameters)) {
    matlabParams[name] = { value, dtype: defaultFloat };
  }
  const parsed = parseMatlabProgram(source, { parameters: matlabParams, defaultFloat });
  const diagnostics = parsed.diagnostics.map(matlabDiagnosticToArray);
  const fn = parsed.ast.function;
  if (!fn) {
    return {
      statements: [],
      violations: diagnostics.map(toBodyViolation),
      ranges: [],
      operators: [],
      constantsUsed: [],
      inputsUsed: [],
      nonStandardFor: [],
      inputs: [],
      outputs: [],
      inputShapes: {},
      outputShapes: {},
      romConstants: {},
    } as ArrayParsedBody;
  }
  // V22：输出变量必须在每条执行路径上确定性赋值
  checkDefiniteAssignment(fn, parsed.diagnostics);
  const allDiagnostics = parsed.diagnostics.map(matlabDiagnosticToArray);
  return new MatlabArrayLowerer(fn, ctx, allDiagnostics).lower();
}

/**
 * ODEPy AST → 冻结 IRStatement[] 降级（输出同类型 ParsedBody）。
 *
 * 产出符合 packages/contracts/src/ir.ts 的 IRExpr/IRStatement；v1 全部为标量。
 * - const 参数降级为 { kind: 'constant', name } 并进入 constantsUsed；
 * - 静态可判定 if 标记 staticallyDecidable + branchValue；
 * - 定界 for 上界在 [0, 4096] 内标记 staticallyBounded + boundValue，由 flow.ts 展开；
 * - 非标准/越界 for 进入 nonStandardFor。
 */
import {
  MAX_STATIC_DIM,
  MODEL_MAX_LOOP,
  ShapeError,
  inferArrayShape,
  type DataType,
  type IRExpr,
  type IRStatement,
  type ShapeSpec,
} from '@ode/contracts';
import type { ParseContext, ParsedBody, BodyViolation, StatementRange } from '../../compiler/src/body/parser';
import { assignOutputNames } from '../../blockspecs/src/computePorts';
import { FUNCTION_SPEC_IDS } from '../../blockspecs/src/functions';
import { resolveBinaryOperatorId, resolveUnaryOperatorId } from '../../compiler/src/body/operators';
import {
  ShapeTable,
  TensorError,
  assign,
  call,
  cast,
  construct,
  elemOp,
  expandStatements,
  factory,
  ifStmt,
  index,
  inPlaceAssign,
  literal,
  matMul,
  reduce,
  ref,
  returnStmt,
  scalar,
  slice,
  transpose,
  unary,
  type TExpr,
  type TIndexPart,
  type TStmt,
} from './array';
import type { OdePyTypeNode } from './ast';
import { parseTypeAt } from './header';
import { OdePySyntaxError, tokenizeOdePyArray, type OdePyToken } from './lexer';
import { evalConstexpr } from './matlab/header';
import { SCALAR_TYPE_SET } from './types';
import type { OdePyExpr, OdePyProgram, OdePyReturnAnnotation, OdePyStatement, Span } from './ast';
import type { OdePyDiagnostic } from './parser';
import {
  parseOverflowPolicy,
  TypeChecker,
  type TypedExpr,
} from './types';

export const MAX_ODEPY_FOR_BOUND = 4096;

const NON_STANDARD_IR_OPS = new Set(['~', '&', '|', 'xor', '<<', '>>']);

function exprUsesInput(expr: IRExpr): boolean {
  switch (expr.kind) {
    case 'literal':
    case 'constant':
      return false;
    case 'input':
      return true;
    case 'local':
      return false;
    case 'unary':
      return exprUsesInput(expr.arg);
    case 'binary':
      return exprUsesInput(expr.left) || exprUsesInput(expr.right);
    case 'call':
      return expr.args.some(exprUsesInput);
  }
}

function hasNonStandardOp(expr: IRExpr): boolean {
  switch (expr.kind) {
    case 'literal':
    case 'constant':
    case 'input':
    case 'local':
      return false;
    case 'unary':
      return NON_STANDARD_IR_OPS.has(expr.op) || hasNonStandardOp(expr.arg);
    case 'binary':
      return NON_STANDARD_IR_OPS.has(expr.op)
        || hasNonStandardOp(expr.left)
        || hasNonStandardOp(expr.right);
    case 'call':
      return expr.args.some(hasNonStandardOp);
  }
}

/** 把含非标准位运算的编译期常量表达式折叠为字面量，便于下游 flow.ts 静态判定 */
function finalizeIR(typed: TypedExpr): IRExpr {
  if (typed.staticValue !== undefined && hasNonStandardOp(typed.ir)) {
    return { kind: 'literal', value: typed.staticValue };
  }
  return typed.ir;
}

class Lowerer {
  readonly diagnostics: OdePyDiagnostic[];
  readonly ranges: StatementRange[] = [];
  readonly nonStandardFor: IRStatement[] = [];
  private readonly checker: TypeChecker;
  private readonly ast: OdePyProgram;
  private readonly ctx: ParseContext;
  private returnArity: number | undefined;
  private returnCount = 0;

  constructor(
    ast: OdePyProgram,
    parseDiagnostics: readonly OdePyDiagnostic[],
    ctx: ParseContext,
  ) {
    this.ast = ast;
    this.ctx = ctx;
    this.diagnostics = [...parseDiagnostics];
    const overflow = parseOverflowPolicy(ast.pragmas, this.diagnostics);
    this.checker = new TypeChecker({
      constants: ctx.constants,
      registry: ctx.registry,
      tunableNames: ctx.tunableNames,
      functionName: ast.function?.name,
      diagnostics: this.diagnostics,
      overflow,
    });
  }

  lower(): ParsedBody {
    const fn = this.ast.function;
    const statements: IRStatement[] = [];
    let inputs: string[] = [];
    let outputs: string[] = [];
    if (fn) {
      this.checker.checkHeader(fn.params, fn.returnAnnotation);
      inputs = fn.params.filter((p) => !p.isConst).map((p) => p.name);
      this.checker.pushScope();
      const raw = this.lowerStatements(fn.body);
      this.checker.popScope();
      for (const item of raw) statements.push(item.ir);
      outputs = this.deriveOutputs(fn.returnAnnotation, raw);
    }
    return {
      statements,
      violations: this.diagnostics.map((d) => ({
        code: d.code,
        message: d.message,
        start: d.start,
        end: d.end,
        ...(d.port ? { port: d.port } : {}),
      })) as unknown as BodyViolation[],
      ranges: this.ranges,
      operators: [...this.checker.operators].sort(),
      constantsUsed: [...this.checker.constantsUsed].sort(),
      inputsUsed: [...this.checker.inputsUsed].sort(),
      nonStandardFor: this.nonStandardFor,
      ...(fn ? { functionName: fn.name } : {}),
      inputs,
      outputs,
    };
  }

  private expr(node: OdePyExpr): TypedExpr {
    return this.checker.lowerExpr(node);
  }

  private lowerStatements(nodes: readonly OdePyStatement[]): Array<{ ir: IRStatement; span: Span }> {
    const out: Array<{ ir: IRStatement; span: Span }> = [];
    for (const node of nodes) {
      const lowered = this.lowerStatement(node);
      for (const item of lowered) {
        this.ranges.push({ statement: item.ir, start: item.span.start, end: item.span.end });
        out.push(item);
      }
    }
    return out;
  }

  private checkConditionType(typed: TypedExpr, span: Span): void {
    if (typed.type !== 'bool') {
      this.diagnostics.push({
        code: 'E_TYPE_CONFLICT',
        message: `if/elif 条件需要 bool，实际 ${typed.type}`,
        start: span.start,
        end: span.end,
      });
    }
  }

  private lowerStatement(node: OdePyStatement): Array<{ ir: IRStatement; span: Span }> {
    switch (node.kind) {
      case 'assign': {
        const value = this.checker.checkAssign(node.name, node.type, this.expr(node.expr), node.span);
        return [{ ir: { kind: 'local_assign', name: node.name, expr: finalizeIR(value) }, span: node.span }];
      }
      case 'expr_stmt': {
        const value = finalizeIR(this.expr(node.expr));
        return [{ ir: { kind: 'expr', expr: value }, span: node.span }];
      }
      case 'return': {
        let values = node.values.map((v) => this.expr(v));
        if (this.returnArity === undefined) this.returnArity = values.length;
        else if (values.length !== this.returnArity) {
          this.diagnostics.push({
            code: 'E_BODY_SYNTAX',
            message: `return 的值个数应与首次 return 一致（应为 ${this.returnArity} 个，实际 ${values.length} 个）`,
            start: node.span.start,
            end: node.span.end,
          });
        }
        this.returnCount += 1;
        values = this.checker.checkReturn(values, node.span, this.returnArity);
        return [{ ir: { kind: 'return', values: values.map(finalizeIR) }, span: node.span }];
      }
      case 'if': {
        const first = node.branches[0];
        if (!first) return [];
        const condition = this.expr(first.condition);
        this.checkConditionType(condition, first.condition.span);
        const decidable = condition.staticValue !== undefined;
        const branchValue = decidable ? condition.staticValue : undefined;
        const then = this.lowerStatements(first.body);
        const elseBranch = this.lowerElseChain(node.branches.slice(1), node.elseBody);
        const ir: IRStatement = {
          kind: 'if_else',
          condition: finalizeIR(condition),
          then: then.map((item) => item.ir),
          else: elseBranch.map((item) => item.ir),
          staticallyDecidable: decidable,
          ...(decidable && branchValue !== undefined ? { branchValue } : {}),
        };
        return [{ ir, span: node.span }];
      }
      case 'for': {
        const bound = this.expr(node.bound);
        const staticBound = bound.staticValue;
        const constantBound = staticBound !== undefined
          && Number.isInteger(staticBound)
          && staticBound >= 0
          && staticBound <= MAX_ODEPY_FOR_BOUND;
        if (!constantBound) {
          const dependsOnInput = exprUsesInput(bound.ir);
          const code = staticBound !== undefined
            ? 'E_TYPE_RANGE'
            : dependsOnInput ? 'E_COMPUTE_STATE' : 'E_BODY_SYNTAX';
          this.diagnostics.push({
            code,
            message: `for 循环上界必须是 [0, ${MAX_ODEPY_FOR_BOUND}] 内的编译期常量`,
            start: node.bound.span.start,
            end: node.bound.span.end,
          });
        }
        this.checker.checkForIndex(node.index, node.span);
        this.checker.pushScope();
        const body = this.lowerStatements(node.body);
        this.checker.popScope();
        const ir: IRStatement = {
          kind: 'for_loop',
          index: node.index,
          bound: finalizeIR(bound),
          body: body.map((item) => item.ir),
          staticallyBounded: constantBound,
          ...(constantBound && staticBound !== undefined ? { boundValue: staticBound } : {}),
        };
        if (!constantBound) this.nonStandardFor.push(ir);
        return [{ ir, span: node.span }];
      }
    }
  }

  private lowerElseChain(
    branches: ReadonlyArray<{ condition: OdePyExpr; body: OdePyStatement[]; span: Span }>,
    elseBody: OdePyStatement[] | undefined,
  ): Array<{ ir: IRStatement; span: Span }> {
    const first = branches[0];
    if (!first) {
      return elseBody ? this.lowerStatements(elseBody) : [];
    }
    const condition = this.expr(first.condition);
    this.checkConditionType(condition, first.condition.span);
    const decidable = condition.staticValue !== undefined;
    const branchValue = decidable ? condition.staticValue : undefined;
    const then = this.lowerStatements(first.body);
    const rest = this.lowerElseChain(branches.slice(1), elseBody);
    const ir: IRStatement = {
      kind: 'if_else',
      condition: finalizeIR(condition),
      then: then.map((item) => item.ir),
      else: rest.map((item) => item.ir),
      staticallyDecidable: decidable,
      ...(decidable && branchValue !== undefined ? { branchValue } : {}),
    };
    return [{ ir, span: first.span }];
  }

  private deriveOutputs(
    annotation: OdePyReturnAnnotation | undefined,
    lowered: ReadonlyArray<{ ir: IRStatement; span: Span }>,
  ): string[] {
    const inputs = this.ast.function?.params.filter((p) => !p.isConst).map((p) => p.name) ?? [];
    if (annotation) {
      if (annotation.named) {
        return annotation.names.map((name) => name ?? 'y');
      }
      return assignOutputNames(annotation.types.map(() => undefined), inputs);
    }
    if (this.returnCount === 0 && this.diagnostics.length === 0) {
      this.diagnostics.push({
        code: 'E_BODY_SYNTAX',
        message: '函数体缺少 return 语句',
        start: this.ast.function?.start ?? 0,
        end: this.ast.function?.end ?? 0,
      });
    }
    const firstReturn = lowered.find((item): item is { ir: Extract<IRStatement, { kind: 'return' }>; span: Span } =>
      item.ir.kind === 'return');
    if (!firstReturn) return [];
    const candidates = firstReturn.ir.values.map((expr) => {
      if (expr.kind === 'local') return expr.name;
      if (expr.kind === 'input') return expr.port;
      return undefined;
    });
    return assignOutputNames(candidates, inputs);
  }
}

/** 降级 ODEPy AST 为 ParsedBody（含与现有解析一致的全部字段） */
export function lowerOdePy(
  ast: OdePyProgram,
  diagnostics: readonly OdePyDiagnostic[],
  ctx: ParseContext,
): ParsedBody {
  return new Lowerer(ast, diagnostics, ctx).lower();
}

/* ============================================================================
 * odepy 数组方言前端（docs/15 §4 EBNF → ShapeTable + TExpr/TStmt → 标量 IR）
 * 与 v1 标量 lowerOdePy 完全隔离，保证历史标量路径逐字节不变。
 * ============================================================================ */

/** 数组方言扩展上下文：parameters 为全局参数表（R24/R25），defaultFloat 默认 float64 */
export interface ArrayParseContext extends ParseContext {
  readonly parameters?: Readonly<Record<string, number | number[] | number[][]>>;
  /** 已知输入端口形状（未注解时由调用方/图连线提供） */
  readonly inputShapes?: Readonly<Record<string, ShapeSpec>>;
  readonly defaultFloat?: DataType;
}

/** ParsedBody 的 additive 形状/ROM 扩展（不破坏既有字段语义） */
export interface ArrayParsedBody extends ParsedBody {
  inputShapes?: Record<string, ShapeSpec>;
  outputShapes?: Record<string, ShapeSpec>;
  romConstants?: Record<string, number[]>;
}

export interface ArrayDiagnostic {
  code: string;
  message: string;
  start: number;
  end: number;
  hint?: string;
  port?: string;
}

/** 把带 offset/hint 的张量层或方言诊断转换为 BodyViolation（兼容既有 violations 通道） */
export function toBodyViolation(d: ArrayDiagnostic): BodyViolation & { hint?: string } {
  return {
    code: d.code as BodyViolation['code'],
    message: d.hint ? `${d.message}；${d.hint}` : d.message,
    start: d.start,
    end: d.end,
    ...(d.port ? { port: d.port } : {}),
    ...(d.hint ? { hint: d.hint } : {}),
  } as BodyViolation & { hint?: string };
}

const ARRAY_P4_HINT = '运行期下标与定界循环将在 P4 开放';
const ODEPY_TO_MATLAB_HINT =
  'ODEPy 风格请写 `*` / `/` / `**` / `v[0]` / `def` / `#`；如需 MATLAB 写法请将 `language` 改为 `matlab-subset`';

interface ArrSpan {
  readonly start: number;
  readonly end: number;
}

interface ArrIndexPart {
  readonly kind: 'const' | 'slice' | 'expr';
  readonly value?: number;
  readonly startExpr?: ArrExpr;
  readonly stopExpr?: ArrExpr;
  readonly expr?: ArrExpr;
  readonly span: ArrSpan;
}

type ArrArg =
  | { readonly kind: 'expr'; readonly expr: ArrExpr; readonly span: ArrSpan }
  | { readonly kind: 'tuple'; readonly items: readonly ArrExpr[]; readonly span: ArrSpan };

type ArrExpr =
  | { readonly kind: 'literal'; readonly value: number; readonly isBool: boolean; readonly raw: string; readonly span: ArrSpan }
  | { readonly kind: 'name'; readonly name: string; readonly constRef: boolean; readonly span: ArrSpan }
  | { readonly kind: 'list_literal'; readonly rows: readonly (readonly ArrExpr[])[]; readonly span: ArrSpan }
  | { readonly kind: 'dotted_call'; readonly name: string; readonly args: readonly ArrArg[]; readonly span: ArrSpan }
  | { readonly kind: 'index'; readonly base: ArrExpr; readonly parts: readonly ArrIndexPart[]; readonly span: ArrSpan }
  | { readonly kind: 'attribute'; readonly base: ArrExpr; readonly attr: 'T'; readonly span: ArrSpan }
  | { readonly kind: 'unary'; readonly op: '+' | '-' | 'not'; readonly arg: ArrExpr; readonly span: ArrSpan }
  | { readonly kind: 'binary'; readonly op: string; readonly left: ArrExpr; readonly right: ArrExpr; readonly span: ArrSpan }
  | { readonly kind: 'compare_chain'; readonly span: ArrSpan }
  | { readonly kind: 'unsupported'; readonly text: string; readonly span: ArrSpan };

type ArrStmt =
  | {
      readonly kind: 'assign';
      readonly name: string;
      readonly type?: OdePyTypeNode;
      readonly targetIndices?: readonly (readonly ArrIndexPart[])[];
      readonly expr: ArrExpr;
      readonly span: ArrSpan;
    }
  | {
      readonly kind: 'if';
      readonly branches: readonly { readonly condition: ArrExpr; readonly body: readonly ArrStmt[]; readonly span: ArrSpan }[];
      readonly elseBody?: readonly ArrStmt[];
      readonly span: ArrSpan;
    }
  | {
      readonly kind: 'for';
      readonly index: string;
      readonly boundExpr: ArrExpr;
      readonly body: readonly ArrStmt[];
      readonly span: ArrSpan;
    }
  | { readonly kind: 'return'; readonly values: readonly ArrExpr[]; readonly span: ArrSpan };

interface ArrParam {
  readonly name: string;
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
  readonly isConst: boolean;
  readonly span: ArrSpan;
}

interface ArrProgram {
  readonly name: string;
  readonly params: readonly ArrParam[];
  readonly outputs: readonly ArrParam[];
  readonly body: readonly ArrStmt[];
  readonly span: ArrSpan;
}

const ARRAY_COMPARISON_OPS = new Set(['<', '<=', '>', '>=', '==', '!=']);
const ARRAY_FORBIDDEN_OPS = new Set(['^', '&', '|', '<<', '>>']);
const ARRAY_NP_FUNCS = new Set([
  'array', 'zeros', 'ones', 'eye', 'sum', 'dot', 'all', 'any', 'np.array',
  'np.zeros', 'np.ones', 'np.eye', 'np.sum', 'np.dot', 'np.all', 'np.any',
]);
const ARRAY_REDUCE_NAMES = new Set(['sum', 'dot', 'all', 'any', 'np.sum', 'np.dot', 'np.all', 'np.any']);
const ARRAY_FACTORY_NAMES = new Set(['zeros', 'ones', 'eye', 'np.zeros', 'np.ones', 'np.eye']);
const REGISTERED_FUNC_SET: ReadonlySet<string> = new Set(FUNCTION_SPEC_IDS);

function elementNameOf(node: OdePyTypeNode): string {
  return node.kind === 'scalar' ? node.name : node.element.kind === 'scalar' ? node.element.name : 'float64';
}

class ArrParseError extends Error {
  readonly span: ArrSpan;
  constructor(message: string, span: ArrSpan) {
    super(message);
    this.name = 'ArrParseError';
    this.span = span;
  }
}

/** odepy 数组方言递归下降解析器（docs/15 §4.2） */
class ArrParser {
  private readonly tokens: OdePyToken[];
  private pos = 0;
  readonly diagnostics: ArrayDiagnostic[] = [];

  constructor(source: string) {
    // 行首 MATLAB 注释 "%" 在词法阶段暂替为 "#"（等长保持 offset），由跨方言诊断单独定向报错
    const lexable = source.replace(/^([ \t]*)%/gm, '$1#');
    this.tokens = tokenizeOdePyArray(lexable);
  }

  private peek(offset = 0): OdePyToken {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private isEof(): boolean {
    return this.peek().kind === 'eof';
  }
  private at(text: string): boolean {
    return this.peek().text === text;
  }
  private atKeyword(text: string): boolean {
    return this.peek().kind === 'keyword' && this.peek().text === text;
  }
  private take(): OdePyToken {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }
  private expect(text: string): OdePyToken {
    if (!this.at(text)) throw new ArrParseError(`期望 "${text}"，实际 "${this.peek().text || '<EOF>'}"`, this.peek());
    return this.take();
  }
  private error(message: string, token: ArrSpan = this.peek()): never {
    throw new ArrParseError(message, token);
  }
  private skipLayout(): void {
    while (
      this.peek().kind === 'newline' ||
      this.peek().kind === 'indent' ||
      this.peek().kind === 'dedent' ||
      this.peek().kind === 'pragma'
    ) {
      this.take();
    }
  }
  private skipBlankAndPragma(): void {
    while (this.peek().kind === 'newline' || this.peek().kind === 'pragma') this.take();
  }
  private expectEndOfLine(): void {
    const t = this.peek();
    if (t.kind === 'newline') {
      this.take();
      return;
    }
    if (t.kind === 'eof' || t.kind === 'dedent') return;
    this.error(`语句后需要换行（实际 "${t.text || '<EOF>'}"）`, t);
  }

  parse(): ArrProgram {
    this.skipLayout();
    const start = this.peek().start;
    // 单行 import numpy as np（仅语法糖，不执行真实导入）
    this.skipBlankAndPragma();
    if (this.atKeyword('import')) {
      const t = this.take();
      const a = this.expect('numpy');
      const b = this.expect('as');
      const c = this.expect('np');
      void a; void b; void c;
      this.expectEndOfLine();
      this.skipLayout();
    }
    if (!this.atKeyword('def')) {
      this.error('ODEPy 数组方言必须以 "def 名称(参数: 类型...) -> (输出: 类型...):" 开头', this.peek());
    }
    const defToken = this.take();
    const nameToken = this.take();
    if (nameToken.kind !== 'ident') this.error('def 后缺少函数名', nameToken);
    this.expect('(');
    const params: ArrParam[] = [];
    this.skipLayout();
    while (!this.at(')')) {
      let isConst = false;
      if (this.peek().text === 'const') {
        isConst = true;
        this.take();
        this.skipLayout();
      }
      const pToken = this.take();
      if (pToken.kind !== 'ident') this.error('def 参数必须是合法标识符', pToken);
      if (this.at(':')) {
        this.take();
        this.skipLayout();
      } else {
        this.error(`参数 "${pToken.text}" 缺少类型注解`, pToken);
      }
      if (this.peek().text === 'const') {
        isConst = true;
        this.take();
        this.skipLayout();
      }
      const parsedType = parseTypeAt(this.tokens, this.pos);
      this.pos = parsedType.end;
      const type = this.resolveType(parsedType.type, pToken);
      params.push({
        name: pToken.text,
        shape: type.shape,
        dtype: type.dtype,
        isConst,
        span: { start: pToken.start, end: parsedType.type.span.end },
      });
      this.skipLayout();
      if (this.at(',')) {
        this.take();
        this.skipLayout();
        continue;
      }
      break;
    }
    this.expect(')');
    let outputs: ArrParam[] = [];
    if (this.at('->')) {
      this.take();
      this.skipLayout();
      const single = !this.at('(');
      if (single) {
        const parsedType = parseTypeAt(this.tokens, this.pos);
        this.pos = parsedType.end;
        const type = this.resolveType(parsedType.type, defToken);
        outputs = [{ name: 'y', shape: type.shape, dtype: type.dtype, isConst: false, span: parsedType.type.span }];
      } else {
        this.take(); // (
        this.skipLayout();
        while (!this.at(')')) {
          let name = 'y';
          let nameSpan = this.peek();
          if (this.peek().kind === 'ident' && this.peek(1).text === ':') {
            nameSpan = this.take();
            this.take(); // :
            name = nameSpan.text;
          }
          this.skipLayout();
          const parsedType = parseTypeAt(this.tokens, this.pos);
          this.pos = parsedType.end;
          const type = this.resolveType(parsedType.type, nameSpan);
          outputs.push({
            name,
            shape: type.shape,
            dtype: type.dtype,
            isConst: false,
            span: { start: nameSpan.start, end: parsedType.type.span.end },
          });
          this.skipLayout();
          if (this.at(',')) {
            this.take();
            this.skipLayout();
            continue;
          }
          break;
        }
        this.expect(')');
      }
    }
    this.expect(':');
    const body = this.parseSuite();
    this.skipLayout();
    if (!this.isEof()) {
      this.error(`函数定义之后出现多余内容 "${this.peek().text || '<EOF>'}"`, this.peek());
    }
    return {
      name: nameToken.text,
      params,
      outputs,
      body,
      span: { start, end: this.tokens[Math.max(0, this.pos - 1)]!.end },
    };
  }

  private resolveType(node: OdePyTypeNode, token: OdePyToken): { shape: ShapeSpec; dtype: DataType } {
    const dtype = (SCALAR_TYPE_SET.has(elementNameOf(node)) ? elementNameOf(node) : 'float64') as DataType;
    const dim = (text: string): number => {
      const value = evalConstexpr(text);
      if (value === undefined || !Number.isInteger(value) || value <= 0) {
        this.error(`维度 "${text}" 不是正整数编译期常量`, token);
      }
      return value;
    };
    if (node.kind === 'scalar') {
      if (!SCALAR_TYPE_SET.has(node.name)) this.error(`未知类型 "${node.name}"`, token);
      return { shape: 'scalar', dtype: node.name as DataType };
    }
    if (node.kind === 'vector') {
      const n = dim(node.size);
      return { shape: n === 1 ? 'scalar' : `vec[${n}]`, dtype };
    }
    const rows = dim(node.rows);
    const cols = dim(node.cols);
    return {
      shape: rows === 1 && cols === 1 ? 'scalar' : cols === 1 ? `vec[${rows}]` : `mat[${rows},${cols}]`,
      dtype,
    };
  }

  private parseSuite(): ArrStmt[] {
    if (this.peek().kind === 'newline') {
      this.take();
      if (this.peek().kind !== 'indent') this.error('冒号后需要缩进的函数体', this.peek());
      this.take();
      const out: ArrStmt[] = [];
      while (!this.isEof() && this.peek().kind !== 'dedent') {
        this.skipBlankAndPragma();
        if (this.isEof() || this.peek().kind === 'dedent') break;
        out.push(this.parseStatement());
      }
      if (this.peek().kind === 'dedent') this.take();
      return out;
    }
    if (this.isEof()) this.error('冒号后缺少函数体', this.peek());
    return [this.parseStatement()];
  }

  private parseStatement(): ArrStmt {
    const t = this.peek();
    if (t.kind === 'keyword' && t.text === 'if') return this.parseIf();
    if (t.kind === 'keyword' && t.text === 'for') return this.parseFor();
    if (t.kind === 'keyword' && t.text === 'return') return this.parseReturn();
    if (t.kind === 'ident') {
      const nameToken = this.take();
      let type: OdePyTypeNode | undefined;
      if (this.at(':')) {
        this.take();
        const parsedType = parseTypeAt(this.tokens, this.pos);
        type = parsedType.type;
        this.pos = parsedType.end;
      }
      let targetIndices: ArrIndexPart[][] | undefined;
      while (this.at('[')) {
        const suffix = this.parseIndexSuffix();
        if (!targetIndices) targetIndices = [];
        targetIndices.push(suffix.parts);
      }
      if (!this.at('=')) this.error('赋值语句仅允许 "="', this.peek());
      this.take();
      const expr = this.parseExpr();
      this.expectEndOfLine();
      return {
        kind: 'assign',
        name: nameToken.text,
        ...(type ? { type } : {}),
        ...(targetIndices ? { targetIndices } : {}),
        expr,
        span: { start: nameToken.start, end: this.tokens[Math.max(0, this.pos - 1)]!.end },
      };
    }
    this.error(`意外的语句起始符号 "${t.text || '<EOF>'}"`, t);
  }

  private parseReturn(): ArrStmt {
    const token = this.take();
    const values: ArrExpr[] = [this.parseExpr()];
    while (this.at(',')) {
      this.take();
      if (this.peek().kind === 'newline' || this.peek().kind === 'dedent' || this.isEof()) break;
      values.push(this.parseExpr());
    }
    this.expectEndOfLine();
    return { kind: 'return', values, span: { start: token.start, end: this.tokens[Math.max(0, this.pos - 1)]!.end } };
  }

  private parseIf(): ArrStmt {
    const token = this.take();
    const branches: { condition: ArrExpr; body: ArrStmt[]; span: ArrSpan }[] = [];
    const firstCond = this.parseExpr();
    this.expect(':');
    branches.push({ condition: firstCond, body: this.parseSuite(), span: { start: token.start, end: firstCond.span.end } });
    this.skipBlankAndPragma();
    while (this.atKeyword('elif')) {
      const elifToken = this.take();
      const cond = this.parseExpr();
      this.expect(':');
      branches.push({ condition: cond, body: this.parseSuite(), span: { start: elifToken.start, end: cond.span.end } });
      this.skipBlankAndPragma();
    }
    let elseBody: ArrStmt[] | undefined;
    if (this.atKeyword('else')) {
      this.take();
      this.expect(':');
      elseBody = this.parseSuite();
    }
    return {
      kind: 'if',
      branches,
      ...(elseBody ? { elseBody } : {}),
      span: { start: token.start, end: this.tokens[Math.max(0, this.pos - 1)]!.end },
    };
  }

  private parseFor(): ArrStmt {
    const token = this.take();
    const indexToken = this.take();
    if (indexToken.kind !== 'ident') this.error('for 头部缺少循环索引', indexToken);
    this.expectKeyword('in');
    this.expect('range');
    this.expect('(');
    const boundExpr = this.parseExpr();
    this.expect(')');
    this.expect(':');
    const body = this.parseSuite();
    return {
      kind: 'for',
      index: indexToken.text,
      boundExpr,
      body,
      span: { start: token.start, end: boundExpr.span.end },
    };
  }

  private expectKeyword(text: string): OdePyToken {
    if (!this.atKeyword(text)) this.error(`期望关键字 "${text}"，实际 "${this.peek().text || '<EOF>'}"`, this.peek());
    return this.take();
  }

  /* ------------------------------ 表达式 ------------------------------ */

  private parseExpr(): ArrExpr {
    return this.parseOr();
  }
  private parseOr(): ArrExpr {
    let left = this.parseAnd();
    while (this.atKeyword('or')) {
      const op = this.take();
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'or', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseAnd(): ArrExpr {
    let left = this.parseNot();
    while (this.atKeyword('and')) {
      const op = this.take();
      const right = this.parseNot();
      left = { kind: 'binary', op: 'and', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseNot(): ArrExpr {
    if (this.atKeyword('not')) {
      const op = this.take();
      const arg = this.parseCompare();
      return { kind: 'unary', op: 'not', arg, span: { start: op.start, end: arg.span.end } };
    }
    return this.parseCompare();
  }
  private parseCompare(): ArrExpr {
    const first = this.parseAdd();
    const parts: ArrExpr[] = [first];
    let lastOp = '';
    while (ARRAY_COMPARISON_OPS.has(this.peek().text)) {
      const op = this.take();
      const right = this.parseAdd();
      parts.push(right);
      lastOp = op.text;
    }
    if (parts.length === 1) return first;
    if (parts.length === 2) {
      return { kind: 'binary', op: lastOp, left: parts[0]!, right: parts[1]!, span: { start: first.span.start, end: parts[1]!.span.end } };
    }
    return { kind: 'compare_chain', span: { start: first.span.start, end: parts[parts.length - 1]!.span.end } };
  }
  private parseAdd(): ArrExpr {
    let left = this.parseMul();
    while (this.at('+') || this.at('-')) {
      const op = this.take();
      const right = this.parseMul();
      left = { kind: 'binary', op: op.text, left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseMul(): ArrExpr {
    let left = this.parseUnary();
    while (this.at('*') || this.at('/') || this.at('//') || this.at('%') || this.at('@')) {
      const op = this.take();
      const right = this.parseUnary();
      left = { kind: 'binary', op: op.text, left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseUnary(): ArrExpr {
    if (this.at('+') || this.at('-')) {
      const op = this.take();
      const arg = this.parseUnary();
      return { kind: 'unary', op: op.text as '+' | '-', arg, span: { start: op.start, end: arg.span.end } };
    }
    return this.parsePower();
  }
  private parsePower(): ArrExpr {
    const base = this.parsePostfix();
    if (this.at('**')) {
      this.take();
      const exponent = this.parseUnary();
      return { kind: 'binary', op: '**', left: base, right: exponent, span: { start: base.span.start, end: exponent.span.end } };
    }
    return base;
  }
  private parsePostfix(): ArrExpr {
    let expr = this.parseAtom();
    const parts: ArrIndexPart[] = [];
    const suffixEnds: number[] = [];
    for (;;) {
      if (this.at('[')) {
        const suffix = this.parseIndexSuffix();
        parts.push(...suffix.parts);
        suffixEnds.push(suffix.span.end);
        continue;
      }
      if (this.at('.') && this.peek(1).text === 'T') {
        const dot = this.take();
        const attr = this.take();
        expr = { kind: 'attribute', base: expr, attr: 'T', span: { start: expr.span.start, end: attr.end } };
        void dot;
        continue;
      }
      break;
    }
    if (parts.length > 0) {
      expr = { kind: 'index', base: expr, parts, span: { start: expr.span.start, end: suffixEnds[suffixEnds.length - 1]! } };
    }
    return expr;
  }

  private parseIndexSuffix(): { parts: ArrIndexPart[]; span: ArrSpan } {
    const open = this.expect('[');
    if (this.at(']')) this.error('空下标禁止', open);
    const parts: ArrIndexPart[] = [];
    while (!this.at(']')) {
      parts.push(this.parseIndexPart());
      if (this.at(',')) {
        this.take();
        continue;
      }
      break;
    }
    const close = this.expect(']');
    if (parts.length > 2) this.error('索引维数超出 rank ≤ 2', { start: open.start, end: close.end });
    return { parts, span: { start: open.start, end: close.end } };
  }

  private parseIndexPart(): ArrIndexPart {
    const startToken = this.peek();
    if (this.at(':')) {
      this.take();
      let stop: ArrExpr | undefined;
      if (this.canStartExpr() && !this.at(',') && !this.at(']')) stop = this.parseExpr();
      return { kind: 'slice', ...(stop ? { stopExpr: stop } : {}), span: { start: startToken.start, end: stop?.span.end ?? startToken.end } };
    }
    const first = this.parseExpr();
    if (this.at(':')) {
      this.take();
      let stop: ArrExpr | undefined;
      if (this.canStartExpr() && !this.at(',') && !this.at(']')) stop = this.parseExpr();
      return { kind: 'slice', startExpr: first, ...(stop ? { stopExpr: stop } : {}), span: { start: first.span.start, end: stop?.span.end ?? first.span.end } };
    }
    return { kind: 'expr', expr: first, span: first.span };
  }

  private canStartExpr(): boolean {
    const t = this.peek();
    return t.kind === 'number' || t.kind === 'ident' || t.kind === 'keyword' ||
      ['(', '[', '+', '-', '~'].includes(t.text);
  }

  private isTupleAhead(): boolean {
    let j = this.pos;
    if (this.tokens[j]?.text !== '(') return false;
    let depth = 0;
    for (; j < this.tokens.length; j += 1) {
      const t = this.tokens[j]!;
      if (t.text === '(') depth += 1;
      else if (t.text === ')') {
        depth -= 1;
        if (depth === 0) return false;
      } else if (t.text === ',' && depth === 1) return true;
    }
    return false;
  }

  private parseCallArgs(): ArrArg[] {
    this.expect('(');
    const args: ArrArg[] = [];
    this.skipLayout();
    while (!this.at(')')) {
      if (this.isTupleAhead()) {
        const open = this.take();
        const items: ArrExpr[] = [];
        this.skipLayout();
        while (!this.at(')')) {
          items.push(this.parseExpr());
          this.skipLayout();
          if (this.at(',')) {
            this.take();
            this.skipLayout();
            continue;
          }
          break;
        }
        const close = this.expect(')');
        args.push({ kind: 'tuple', items, span: { start: open.start, end: close.end } });
      } else {
        const expr = this.parseExpr();
        args.push({ kind: 'expr', expr, span: expr.span });
      }
      this.skipLayout();
      if (this.at(',')) {
        this.take();
        this.skipLayout();
        if (this.at(')')) {
          // np.zeros(N,) 形态：单元素元组
          const last = args[args.length - 1]!;
          if (last.kind === 'expr') {
            args[args.length - 1] = { kind: 'tuple', items: [last.expr], span: last.span };
          }
          break;
        }
        continue;
      }
      break;
    }
    this.expect(')');
    return args;
  }

  private parseAtom(): ArrExpr {
    const t = this.take();
    if (t.text === '(') {
      const inner = this.parseExpr();
      this.expect(')');
      return inner;
    }
    if (t.kind === 'number') {
      const value = Number(t.text);
      if (!Number.isFinite(value)) this.error(`非法数值字面量 "${t.text}"`, t);
      return { kind: 'literal', value, isBool: false, raw: t.text, span: { start: t.start, end: t.end } };
    }
    if (t.kind === 'keyword' && (t.text === 'True' || t.text === 'False' || t.text === 'true' || t.text === 'false')) {
      const isBool = t.text === 'True' || t.text === 'False' || t.text === 'true' || t.text === 'false';
      return { kind: 'literal', value: isBool && (t.text === 'True' || t.text === 'true') ? 1 : 0, isBool, raw: t.text, span: { start: t.start, end: t.end } };
    }
    if (t.text === '[') {
      const items: ArrExpr[] = [];
      this.skipLayout();
      while (!this.at(']')) {
        items.push(this.parseExpr());
        this.skipLayout();
        if (this.at(',')) {
          this.take();
          this.skipLayout();
          continue;
        }
        break;
      }
      const close = this.expect(']');
      const span = { start: t.start, end: close.end };
      if (items.length === 0) this.error('空数组字面量禁止', span);
      if (items.every((item) => item.kind === 'list_literal')) {
        return { kind: 'list_literal', rows: items.map((item) => (item as Extract<ArrExpr, { kind: 'list_literal' }>).rows[0]!), span };
      }
      return { kind: 'list_literal', rows: [items], span };
    }
    if (t.kind === 'ident') {
      if (t.text === 'const' && this.at('.')) {
        this.take();
        const name = this.take();
        if (name.kind !== 'ident') this.error('const. 后需要编译器常量名', name);
        return { kind: 'name', name: name.text, constRef: true, span: { start: t.start, end: name.end } };
      }
      if (t.text === 'np' && this.at('.')) {
        this.take();
        const member = this.take();
        const dotted = `np.${member.text}`;
        if (!ARRAY_NP_FUNCS.has(dotted)) {
          this.error(`不允许的 numpy 成员 "${dotted}"`, { start: t.start, end: member.end });
        }
        if (!this.at('(')) this.error(`numpy 成员 "${dotted}" 必须是函数调用`, member);
        const args = this.parseCallArgs();
        return { kind: 'dotted_call', name: dotted, args, span: { start: t.start, end: this.tokens[Math.max(0, this.pos - 1)]!.end } };
      }
      if (this.at('(')) {
        const args = this.parseCallArgs();
        return { kind: 'dotted_call', name: t.text, args, span: { start: t.start, end: this.tokens[Math.max(0, this.pos - 1)]!.end } };
      }
      if (this.at('.') && this.peek(1).text !== 'T') {
        this.error(`不允许的成员访问 "${t.text}."`, t);
      }
      return { kind: 'name', name: t.text, constRef: false, span: { start: t.start, end: t.end } };
    }
    this.error(`意外的符号 "${t.text || '<EOF>'}"`, t);
  }
}

/* --------------------------- 数组方言语义降级 --------------------------- */

interface ArrBinding {
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
  readonly role: 'input' | 'output' | 'constant' | 'local';
}

/** 判断 odepy 源文本是否使用了数组方言语法（用于与 v1 标量路径互斥分流） */
export function usesOdePyArraySyntax(source: string): boolean {
  if (/\b(?:vec|np\.ndarray)\s*\[|\bmat\s*\[/m.test(source)) return true;
  if (/\bimport\s+numpy\s+as\s+np\b/m.test(source)) return true;
  if (/@|\bnp\.|\.\s*T\b|\b(?:np\.)?(?:sum|dot|all|any)\s*\(/m.test(source)) return true;
  if (/[A-Za-z_]\w*\s*\[[^]]*\]/.test(source)) return true;
  // 跨方言混写一律进入数组前端以产出定向诊断
  if (/^\s*%|\.\*|\.\/|\.\^|^\s*function\b|\belseif\b|^\s*end\s*$/m.test(source)) return true;
  return false;
}

/** 跨方言定向诊断（docs/15 §1、§6；V16） */
export function detectOdePyCrossDialect(
  source: string,
  params: readonly ArrParam[] = [],
  constants: Readonly<Record<string, number>> = {},
): ArrayDiagnostic[] {
  const out: ArrayDiagnostic[] = [];
  const push = (code: string, message: string, start: number, end: number, hint: string): void => {
    out.push({ code, message, start, end, hint });
  };
  const lines = source.split('\n');
  let base = 0;
  const arrayNames = new Set(params.map((p) => p.name));
  for (const line of lines) {
    const codeOnly = line.replace(/#.*$/, '');
    for (const re of [/\.\*/g, /\.\//g, /\.\^/g]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(codeOnly)) !== null) {
        const op = m[0];
        const replacement = op === '.*' ? '*' : op === './' ? '/' : '**';
        push(
          'E_BODY_OPERATOR',
          `ODEPy 数组方言不允许 MATLAB 逐元素算子 "${op}"`,
          base + m.index, base + m.index + op.length,
          `ODEPy 风格请写 \`${replacement}\`；如需 MATLAB 写法请将 \`language\` 改为 \`matlab-subset\``,
        );
      }
    }
    const comment = /^\s*%/.exec(line);
    if (comment) {
      push('E_BODY_SYNTAX', 'ODEPy 数组方言的注释只以 "#" 开头，行首 "%" 是 MATLAB 注释', base + comment[0].length, base + comment[0].length + 1, ODEPY_TO_MATLAB_HINT);
    }
    const marker = /^\s*(function|elseif|end)\b/.exec(codeOnly);
    if (marker) {
      const word = marker[1]!;
      const replacement = word === 'function' ? 'def' : word === 'elseif' ? 'elif' : '';
      push('E_BODY_SYNTAX', `ODEPy 数组方言不允许 MATLAB 关键字 "${word}"`, base + marker[0].length, base + marker[0].length + word.length, ODEPY_TO_MATLAB_HINT.replace('`def`', replacement ? `\`${replacement}\`` : '缩进块结束'));
    }
    base += line.length + 1;
  }
  // v(1) / M(1,2) / v(1:3) 形态：名字已绑定为数组或括号内容纯数值/冒号
  const indexCall = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([0-9\s,:+\-*/()]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = indexCall.exec(source)) !== null) {
    const name = m[1]!;
    const inner = m[2]!;
    if (SCALAR_TYPE_SET.has(name) || REGISTERED_FUNC_SET.has(name) || name === 'range') continue;
    if (!arrayNames.has(name) && !(name in constants) && !/[0-9]\s*:/.test(inner)) continue;
    const start = m.index + name.length;
    push(
      'E_BODY_OPERATOR',
      `ODEPy 数组方言使用 0-based 方括号下标，不允许 "${m[0]}"`,
      start, start + m[0].length - name.length,
      `ODEPy 风格请写 \`${name}[0]\`（0-based）；如需 MATLAB 写法请将 \`language\` 改为 \`matlab-subset\``,
    );
  }
  return out;
}

class ArrayLowerer {
  private readonly ctx: ArrayParseContext;
  private readonly defaultFloat: DataType;
  private readonly diagnostics: ArrayDiagnostic[] = [];
  private readonly tableInit = new Map<string, number | number[] | number[][]>();
  private table: ShapeTable = ShapeTable.empty();
  private readonly parameterValues: Record<string, number[]> = {};
  private readonly romConstants: Record<string, number[]> = {};
  private readonly constants: Record<string, number> = {};
  private readonly bindings = new Map<string, ArrBinding>();
  private readonly constantsUsed = new Set<string>();
  private readonly inputsUsed = new Set<string>();
  private readonly loopInts = new Map<string, number>();
  private readonly tstmts: TStmt[] = [];
  private readonly shapeByOutput = new Map<string, { shape: ShapeSpec; dtype: DataType }>();
  private returnArity: number | undefined;
  private returnCount = 0;
  private readonly program: ArrProgram;

  constructor(program: ArrProgram, ctx: ArrayParseContext, extra: readonly ArrayDiagnostic[] = []) {
    this.program = program;
    this.ctx = ctx;
    this.defaultFloat = ctx.defaultFloat ?? 'float64';
    this.diagnostics.push(...extra);
    for (const [name, value] of Object.entries(ctx.parameters ?? {})) this.tableInit.set(name, value);
    for (const [name, value] of Object.entries(ctx.constants)) {
      if (!this.tableInit.has(name)) this.tableInit.set(name, value);
    }
    this.initTables();
  }

  private fail(code: string, message: string, span: ArrSpan, hint?: string): void {
    this.diagnostics.push({ code, message, start: span.start, end: span.end, ...(hint ? { hint } : {}) });
  }

  private initTables(): void {
    // R24/R25：全局 parameters（含数组 ROM）自动推定为编译期常量
    for (const [name, raw] of this.tableInit) {
      try {
        const shape = inferArrayShape(raw);
        const flat: number[] = [];
        const visit = (v: unknown): void => {
          if (Array.isArray(v)) for (const item of v) visit(item);
          else flat.push(v as number);
        };
        visit(raw);
        const dtype = this.defaultFloat;
        this.table = this.table.registerParameter(name, shape, dtype);
        this.parameterValues[name] = flat;
        if (flat.length > 1) this.romConstants[name] = flat;
        else this.constants[name] = flat[0]!;
      } catch (err) {
        this.recordTensorError(err, { start: 0, end: 0 });
      }
    }
    // 输入端口（R24 撞名检查：自由符号与输入端口同名报诊断）
    const seen = new Set<string>();
    for (const p of this.program.params) {
      if (p.isConst) {
        if (!this.constants[p.name] && this.parameterValues[p.name] === undefined) {
          this.fail('E_COMPUTE_STATE', `const 形参 "${p.name}" 缺少编译期常量值`, p.span, '请在 parameters 或 constants 中提供该常量');
        }
        this.table = this.table.registerConstant(p.name, p.shape, p.dtype, p.span);
        this.bindings.set(p.name, { shape: p.shape, dtype: p.dtype, role: 'constant' });
        continue;
      }
      if (seen.has(p.name)) {
        this.fail('E_BODY_SYNTAX', `def 参数 "${p.name}" 重复`, p.span);
      }
      if (this.tableInit.has(p.name)) {
        this.fail('E_BODY_SYNTAX', `自由常量 "${p.name}" 与输入端口同名`, p.span, '请为输入端口或全局参数改名，不做静默优先取常量');
      }
      seen.add(p.name);
      try {
        this.table = this.table.registerInput(p.name, p.shape, p.dtype, p.span);
      } catch (err) {
        this.recordTensorError(err, p.span);
      }
      this.bindings.set(p.name, { shape: p.shape, dtype: p.dtype, role: 'input' });
    }
    // 输出端口注解
    for (const o of this.program.outputs) {
      this.table = this.table.registerOutput(o.name, o.shape, o.dtype, o.span);
      this.shapeByOutput.set(o.name, { shape: o.shape, dtype: o.dtype });
    }
  }

  private recordTensorError(err: unknown, fallback: ArrSpan): void {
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

  private evalConst(expr: ArrExpr): number | undefined {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'name': {
        if (this.loopInts.has(expr.name)) return this.loopInts.get(expr.name)!;
        if (expr.constRef) return this.constants[expr.name];
        const param = this.parameterValues[expr.name];
        if (param && param.length === 1) return param[0];
        return this.constants[expr.name];
      }
      case 'unary': {
        const a = this.evalConst(expr.arg);
        return a === undefined ? undefined : expr.op === '-' ? -a : expr.op === '+' ? a : undefined;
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
          case '//': return r === 0 ? undefined : Math.floor(l / r);
          case '%': return r === 0 ? undefined : l - r * Math.floor(l / r);
          case '**': return Math.pow(l, r);
          default: return undefined;
        }
      }
      default:
        return undefined;
    }
  }

  private retypeUntyped(e: TExpr, dtype: DataType, span: ArrSpan): TExpr {
    if (e.dtype === dtype) return e;
    if (e.dtype === 'bool') return e;
    if (e.kind === 'scalar') return scalar(e.value, { dtype, offset: e.offset ?? span });
    if (e.kind === 'literal') {
      return literal(e.flatValues, { targetShape: e.shape, targetDtype: dtype, offset: e.offset ?? span });
    }
    return e;
  }

  private adaptPair(lhs: TExpr, rhs: TExpr, span: ArrSpan): [TExpr, TExpr] {
    const untyped = (e: TExpr): boolean =>
      e.dtype !== 'bool' && (e.kind === 'scalar' || e.kind === 'literal');
    if (untyped(lhs) && !untyped(rhs)) return [this.retypeUntyped(lhs, rhs.dtype, span), rhs];
    if (untyped(rhs) && !untyped(lhs)) return [lhs, this.retypeUntyped(rhs, lhs.dtype, span)];
    return [lhs, rhs];
  }

  private exprToTExpr(node: ArrExpr, targetDtype?: DataType): TExpr {
    const span = node.span;
    try {
      switch (node.kind) {
        case 'literal':
          return scalar(node.value, { dtype: node.isBool ? 'bool' : (targetDtype ?? this.defaultFloat), offset: span });
        case 'name': {
          if (node.constRef) {
            const value = this.constants[node.name];
            if (value === undefined) {
              this.fail('E_COMPUTE_STATE', `未绑定编译器常量 "${node.name}"`, span, '请检查 parameters / constants 表');
              return scalar(0, { offset: span });
            }
            this.constantsUsed.add(node.name);
            return scalar(value, { dtype: typeof value === 'number' && Number.isInteger(value) ? 'int32' : this.defaultFloat, offset: span });
          }
          const entry = this.table.get(node.name);
          if (!entry) {
            const available = [...this.bindings.keys()].sort().join(', ');
            this.fail('E_BODY_SYNTAX', `未绑定符号 "${node.name}"${available ? `；可用符号：${available}` : ''}`, span, '未声明名字须存在于全局 parameters 中并由自由符号规则自动推定');
            return scalar(0, { offset: span });
          }
          if (entry.role === 'input') this.inputsUsed.add(node.name);
          if (entry.role === 'constant' || entry.role === 'parameter') this.constantsUsed.add(node.name);
          return ref(this.table, node.name, span);
        }
        case 'list_literal': {
          const rowCount = node.rows.length;
          const colCount = node.rows[0]?.length ?? 0;
          if (rowCount === 0 || colCount === 0) this.fail('E_BODY_SYNTAX', '空数组字面量禁止', span);
          for (const row of node.rows) {
            if (row.length !== colCount) {
              this.fail('E_SHAPE', `数组字面量各行元素数不一致（${row.length} ≠ ${colCount}）`, span);
              return scalar(0, { offset: span });
            }
          }
          const flatRows = node.rows.flat();
          const dtype = targetDtype ?? this.defaultFloat;
          const nums = flatRows.map((e) => {
            if (e.kind === 'literal') return e.value;
            if (e.kind === 'unary' && e.op === '-' && e.arg.kind === 'literal') return -e.arg.value;
            if (e.kind === 'unary' && e.op === '+' && e.arg.kind === 'literal') return e.arg.value;
            return undefined;
          });
          if (nums.every((v): v is number => v !== undefined)) {
            const nested: number[][] = [];
            for (let r = 0; r < node.rows.length; r += 1) {
              nested.push(nums.slice(r * colCount, (r + 1) * colCount));
            }
            return literal(nested.length === 1 && node.rows[0]!.every((e) => e.kind !== 'list_literal')
              ? nested[0]!
              : nested, { targetDtype: dtype, offset: span });
          }
          const exprRows = node.rows.map((row) => row.map((cell) => this.exprToTExpr(cell, dtype)));
          return rowCount === 1 && node.rows[0]!.every((e) => e.kind !== 'list_literal')
            ? construct(exprRows[0]!, span)
            : construct(exprRows, span);
        }
        case 'dotted_call':
          return this.lowerCall(node.name, node.args, span, targetDtype);
        case 'index': {
          const base = this.exprToTExpr(node.base);
          const parts = this.lowerIndexParts(node.parts, span, base.shape);
          if (parts === undefined) return scalar(0, { offset: span });
          return index(base, parts, span);
        }
        case 'attribute': {
          const base = this.exprToTExpr(node.base);
          return transpose(base, span);
        }
        case 'unary': {
          const arg = this.exprToTExpr(node.arg, targetDtype);
          return unary(node.op === 'not' ? 'not' : node.op, arg, span);
        }
        case 'binary': {
          if (ARRAY_FORBIDDEN_OPS.has(node.op)) {
            this.fail('E_BODY_OPERATOR', `ODEPy 数组方言不支持 "${node.op}" 运算符`, span, node.op === '^' ? '幂运算请使用 "**"' : '请使用 registered 算子函数');
            return scalar(0, { offset: span });
          }
          let left = this.exprToTExpr(node.left, targetDtype);
          let right = this.exprToTExpr(node.right, targetDtype);
          if (node.op === '@') {
            [left, right] = this.adaptPair(left, right, span);
            return matMul(left, right, span);
          }
          [left, right] = this.adaptPair(left, right, span);
          const op = node.op === 'and' ? '&&' : node.op === 'or' ? '||' : node.op;
          return elemOp(op as Parameters<typeof elemOp>[0], left, right, span);
        }
        case 'compare_chain':
          this.fail('E_BODY_SYNTAX', '禁止链式比较', span, '请拆分为多个比较并用 and 连接');
          return scalar(0, { offset: span });
        case 'unsupported':
          this.fail('E_BODY_SYNTAX', `不支持的表达式 "${node.text}"`, span);
          return scalar(0, { offset: span });
      }
    } catch (err) {
      this.recordTensorError(err, span);
      return scalar(0, { offset: span });
    }
  }

  private lowerIndexParts(
    parts: readonly ArrIndexPart[],
    span: ArrSpan,
    baseShape: ShapeSpec,
  ): TIndexPart[] | undefined {
    const m = /^vec\[(\d+)\]$|^mat\[(\d+),(\d+)\]$/.exec(baseShape);
    const rows = m ? (m[1] ? Number(m[1]) : Number(m[2])!) : 1;
    const cols = m && m[3] ? Number(m[3]) : 1;
    const out: TIndexPart[] = [];
    for (let axis = 0; axis < parts.length; axis += 1) {
      const p = parts[axis]!;
      const extent = axis === 0 ? rows : cols;
      if (p.kind === 'slice') {
        const lo = p.startExpr ? this.evalConst(p.startExpr) : 0;
        if (lo === undefined || !Number.isInteger(lo)) {
          this.fail('E_BODY_SYNTAX', ARRAY_P4_HINT, p.startExpr?.span ?? p.span);
          return undefined;
        }
        const hi = p.stopExpr ? this.evalConst(p.stopExpr) : extent;
        if (hi === undefined || !Number.isInteger(hi)) {
          this.fail('E_BODY_SYNTAX', ARRAY_P4_HINT, p.stopExpr?.span ?? p.span);
          return undefined;
        }
        if (!p.startExpr && !p.stopExpr) out.push({ kind: 'colon' });
        else out.push({ kind: 'slice', start: lo, stop: hi });
        continue;
      }
      if (!p.expr) {
        this.fail('E_BODY_SYNTAX', '空下标禁止', p.span);
        return undefined;
      }
      const value = this.evalConst(p.expr);
      if (value === undefined || !Number.isInteger(value)) {
        this.fail('E_BODY_SYNTAX', ARRAY_P4_HINT, p.expr.span);
        return undefined;
      }
      if (value < 0) {
        this.fail('E_TYPE_RANGE', `负下标 ${value} 不支持（ODEPy 0-based 且不允许负索引）`, p.expr.span, '合法下标范围为 [0, N-1]');
        return undefined;
      }
      out.push({ kind: 'const', value });
    }
    void span;
    return out;
  }

  private argsToExprs(args: readonly ArrArg[]): ArrExpr[] {
    return args.map((a) => a.kind === 'expr' ? a.expr : (a.items[0] ?? { kind: 'unsupported', text: '()', span: a.span }));
  }

  private lowerCall(name: string, args: readonly ArrArg[], span: ArrSpan, targetDtype?: DataType): TExpr {
    const flatArgs = args.map((a) => a.kind === 'expr' ? [a.expr] : a.items);
    if (ARRAY_FACTORY_NAMES.has(name)) {
      const fn = name.replace('np.', '') as 'zeros' | 'ones' | 'eye';
      if (flatArgs.length === 0 || flatArgs.length > 1 && fn === 'eye') {
        this.fail('E_BODY_SYNTAX', `${name} 参数个数非法`, span, 'np.zeros((R,C)) / np.zeros(N,) / np.eye(N)');
        return scalar(0, { offset: span });
      }
      const dims = flatArgs[0]!.map((a) => this.evalConst(a));
      if (dims.some((d) => d === undefined || !Number.isInteger(d) || d! <= 0)) {
        this.fail('E_TYPE_RANGE', `${name} 维度必须是正整数编译期常量`, span);
        return scalar(0, { offset: span });
      }
      return factory(fn, dims as number[], { targetDtype, offset: span });
    }
    if (name === 'np.array') {
      if (flatArgs.length !== 1) {
        this.fail('E_BODY_SYNTAX', 'np.array 仅接受一个数组字面量参数', span);
        return scalar(0, { offset: span });
      }
      return this.exprToTExpr(flatArgs[0]![0]!, targetDtype);
    }
    if ((ARRAY_REDUCE_NAMES.has(name) || name === 'dot') && !REGISTERED_FUNC_SET.has(name)) {
      const op = name.replace('np.', '') as 'sum' | 'dot' | 'all' | 'any';
      const values = this.argsToExprs(args).map((a) => this.exprToTExpr(a, targetDtype));
      return reduce(op, values, span);
    }
    if (name.startsWith('np.')) {
      this.fail('E_BODY_OPERATOR', `numpy 白名单外函数 "${name}"`, span, '仅支持 np.array / np.zeros / np.ones / np.eye / np.sum / np.dot / np.all / np.any');
      return scalar(0, { offset: span });
    }
    if (SCALAR_TYPE_SET.has(name)) {
      const values = this.argsToExprs(args);
      if (values.length !== 1) {
        this.fail('E_BODY_SYNTAX', `类型转换 ${name}(x) 仅接受一个参数`, span);
        return scalar(0, { offset: span });
      }
      return cast(this.exprToTExpr(values[0]!), name as DataType, span);
    }
    if (!REGISTERED_FUNC_SET.has(name)) {
      this.fail('E_BODY_OPERATOR', `白名单外函数 "${name}"`, span, '仅支持 42 个注册算子、np.* 白名单工厂/归约与 T(x) 显式转换');
      return scalar(0, { offset: span });
    }
    const values = this.argsToExprs(args).map((a) => this.exprToTExpr(a, targetDtype));
    return call(name, values, span);
  }

  private stmtToTStmts(node: ArrStmt): void {
    const span = node.span;
    try {
      switch (node.kind) {
        case 'assign': {
          if (node.targetIndices && node.targetIndices.length > 0) {
            inPlaceAssign(node.name, [], this.exprToTExpr(node.expr), span);
          }
          const binding = this.bindings.get(node.name);
          if (binding && (binding.role === 'input' || binding.role === 'constant')) {
            this.fail('E_COMPUTE_STATE', `禁止对${binding.role === 'input' ? '输入端口' : 'const 常量参数'} "${node.name}" 赋值`, span, node.name);
            return;
          }
          let target: { shape: ShapeSpec; dtype: DataType } | undefined;
          if (node.type) {
            const pseudo: OdePyToken = { kind: 'ident', text: node.name, start: span.start, end: span.end };
            const t = this.arrParserResolveType(node.type, pseudo);
            if (t) target = t;
          } else if (binding) {
            target = { shape: binding.shape, dtype: binding.dtype };
          }
          let expr = this.exprToTExpr(node.expr, target?.dtype);
          if (target) {
            expr = this.retypeUntyped(expr, target.dtype, span);
            if (expr.dtype !== target.dtype) {
              this.fail('E_TYPE_CONFLICT', `赋值 "${node.name}" 元素类型 ${expr.dtype} 与目标 ${target.dtype} 不一致`, span, '禁止跨精度隐式提升，请用 T(x) 显式转换');
            }
          }
          this.tstmts.push(assign(node.name, expr, span));
          if (binding?.role !== 'output') {
            this.table = this.table.registerLocal(node.name, expr.shape, expr.dtype, span);
          }
          this.bindings.set(node.name, {
            shape: expr.shape,
            dtype: expr.dtype,
            role: binding?.role === 'output' ? 'output' : 'local',
          });
          return;
        }
        case 'if': {
          let elseStmts: TStmt[] = node.elseBody ? this.lowerBlock(node.elseBody) : [];
          for (let i = node.branches.length - 1; i >= 0; i -= 1) {
            const branch = node.branches[i]!;
            const cond = this.exprToTExpr(branch.condition);
            const thenStmts = this.lowerBlock(branch.body);
            elseStmts = [ifStmt(cond, thenStmts, elseStmts, branch.span)];
          }
          this.tstmts.push(...elseStmts);
          return;
        }
        case 'for': {
          const bound = this.evalConst(node.boundExpr);
          if (bound === undefined || !Number.isInteger(bound) || bound <= 0) {
            this.fail('E_TYPE_RANGE', `for 循环上界必须是正整数编译期常量，实际 ${String(bound)}`, span);
            return;
          }
          if (bound > MODEL_MAX_LOOP) {
            this.fail('E_SHAPE_RANGE', `for 循环上界 ${bound} 超过 MODEL_MAX_LOOP = ${MODEL_MAX_LOOP}`, span, '请分块或拆分循环');
            return;
          }
          if (bound > MAX_STATIC_DIM) {
            this.fail('E_BODY_SYNTAX', `for 循环上界 ${bound} 命中定界循环降级条件（${ARRAY_P4_HINT}）`, span);
            return;
          }
          const saved = this.loopInts.get(node.index);
          const had = this.loopInts.has(node.index);
          for (let k = 0; k < bound; k += 1) {
            this.loopInts.set(node.index, k);
            this.lowerBlockInto(node.body, this.tstmts);
          }
          if (had) this.loopInts.set(node.index, saved!);
          else this.loopInts.delete(node.index);
          return;
        }
        case 'return': {
          this.returnCount += 1;
          if (this.returnArity === undefined) this.returnArity = node.values.length;
          else if (node.values.length !== this.returnArity) {
            this.fail('E_BODY_SYNTAX', `return 的值个数应与首次 return 一致（应为 ${this.returnArity} 个，实际 ${node.values.length} 个）`, span);
          }
          const outputs = this.program.outputs;
          const exprs = node.values.map((v, i) => {
            const declared = outputs[i];
            let expr = this.exprToTExpr(v, declared?.dtype);
            if (declared) {
              expr = this.retypeUntyped(expr, declared.dtype, v.span);
              if (!declared.shape.includes('[') && declared.shape === 'scalar' && expr.shape !== 'scalar') {
                this.fail('E_SHAPE', `返回表达式形状 ${expr.shape} 与输出 "${declared.name}" 的标量注解冲突`, v.span);
              }
            }
            return expr;
          });
          this.tstmts.push(returnStmt(exprs, span));
          return;
        }
      }
    } catch (err) {
      this.recordTensorError(err, span);
    }
  }

  private arrParserResolveType(node: OdePyTypeNode, token: OdePyToken): { shape: ShapeSpec; dtype: DataType } {
    const dtype = (SCALAR_TYPE_SET.has(elementNameOf(node)) ? elementNameOf(node) : 'float64') as DataType;
    const dim = (text: string): number => {
      const value = evalConstexpr(text);
      if (value === undefined || !Number.isInteger(value) || value <= 0) {
        this.fail('E_TYPE_RANGE', `维度 "${text}" 不是正整数编译期常量`, token);
        return 1;
      }
      return value;
    };
    if (node.kind === 'scalar') return { shape: 'scalar', dtype: node.name as DataType };
    if (node.kind === 'vector') {
      const n = dim(node.size);
      return { shape: n === 1 ? 'scalar' : `vec[${n}]`, dtype };
    }
    const rows = dim(node.rows);
    const cols = dim(node.cols);
    return { shape: rows === 1 && cols === 1 ? 'scalar' : cols === 1 ? `vec[${rows}]` : `mat[${rows},${cols}]`, dtype };
  }

  private lowerBlock(stmts: readonly ArrStmt[]): TStmt[] {
    const out: TStmt[] = [];
    this.lowerBlockInto(stmts, out);
    return out;
  }
  private lowerBlockInto(stmts: readonly ArrStmt[], out: TStmt[]): void {
    for (const stmt of stmts) {
      const before = this.tstmts.length;
      this.stmtToTStmts(stmt);
      const produced = this.tstmts.splice(before);
      out.push(...produced);
    }
  }

  lower(): ArrayParsedBody {
    this.stmtToTStmtsAll(this.program.body);
    const inputs = this.program.params.filter((p) => !p.isConst).map((p) => p.name);
    const outputs = this.deriveOutputs(inputs);
    const inputShapes: Record<string, ShapeSpec> = {};
    const outputShapes: Record<string, ShapeSpec> = {};
    for (const p of this.program.params) {
      if (!p.isConst) inputShapes[p.name] = this.table.shapeOf(p.name) ?? p.shape;
    }
    for (const o of outputs) outputShapes[o] = this.shapeByOutput.get(o)?.shape ?? this.table.shapeOf(o) ?? 'scalar';
    if (this.diagnostics.length > 0) {
      return this.emptyResult(inputs, outputs, inputShapes, outputShapes);
    }
    return finalizeArrayLowering({
      tstmts: this.tstmts,
      table: this.table,
      ctx: this.ctx,
      diagnostics: this.diagnostics,
      inputs,
      outputs,
      inputShapes,
      outputShapes,
      parameterValues: this.parameterValues,
      constants: this.constants,
      romConstants: this.romConstants,
      functionName: this.program.name,
    });
  }

  private stmtToTStmtsAll(stmts: readonly ArrStmt[]): void {
    this.lowerBlockInto(stmts, this.tstmts);
  }

  private deriveOutputs(inputs: readonly string[]): string[] {
    if (this.program.outputs.length > 0) {
      const names = this.program.outputs.map((o) => o.name);
      const used = new Set(inputs);
      return names.map((name, i) => {
        const candidate = name !== 'y' || !used.has(name) ? name : `y${i + 1}`;
        used.add(candidate);
        return candidate;
      });
    }
    if (this.returnCount === 0 && this.diagnostics.length === 0) {
      this.diagnostics.push({ code: 'E_BODY_SYNTAX', message: '函数体缺少 return 语句', start: this.program.span.start, end: this.program.span.end });
    }
    const firstReturn = this.tstmts.find((s): s is Extract<TStmt, { kind: 'return' }> => s.kind === 'return');
    if (!firstReturn) return [];
    const candidates = firstReturn.exprs.map((e) => e.kind === 'ref' ? e.name : undefined);
    return assignOutputNames(candidates, inputs);
  }

  private emptyResult(
    inputs: string[], outputs: string[],
    inputShapes: Record<string, ShapeSpec>, outputShapes: Record<string, ShapeSpec>,
  ): ArrayParsedBody {
    return finalizeArrayLowering({
      tstmts: this.tstmts,
      table: this.table,
      ctx: this.ctx,
      diagnostics: this.diagnostics,
      inputs,
      outputs,
      inputShapes,
      outputShapes,
      parameterValues: this.parameterValues,
      constants: this.constants,
      romConstants: this.romConstants,
      functionName: this.program.name,
      statements: [],
    });
  }
}

export interface FinalizeArrayLoweringOptions {
  readonly tstmts: readonly TStmt[];
  readonly table: ShapeTable;
  readonly ctx: ArrayParseContext;
  readonly diagnostics: ArrayDiagnostic[];
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly inputShapes: Record<string, ShapeSpec>;
  readonly outputShapes: Record<string, ShapeSpec>;
  readonly parameterValues: Record<string, number[]>;
  readonly constants: Record<string, number>;
  readonly romConstants: Record<string, number[]>;
  readonly functionName?: string;
  /** 显式指定展开结果（如诊断已存在时跳过展开） */
  readonly statements?: IRStatement[];
}

/** 双方言共用收尾：展开 TStmt、采集元数据并组装 additive ParsedBody */
export function finalizeArrayLowering(options: FinalizeArrayLoweringOptions): ArrayParsedBody {
  const {
    tstmts, table, ctx, diagnostics, inputs, outputs,
    inputShapes, outputShapes, parameterValues, constants, romConstants,
  } = options;
  let statements = options.statements;
  if (statements === undefined) {
    if (diagnostics.length > 0) {
      statements = [];
    } else {
      try {
        const expanded = expandStatements(tstmts, {
          table,
          inputs,
          outputs,
          parameterValues,
          constants,
          defaultFloat: ctx.defaultFloat ?? 'float64',
        });
        if (expanded.degraded.length > 0) {
          for (const notice of expanded.degraded) {
            diagnostics.push({
              code: notice.code,
              message: notice.reason,
              start: notice.offset.start,
              end: notice.offset.end,
              hint: ARRAY_P4_HINT,
            });
          }
          statements = [];
        } else {
          statements = expanded.statements;
        }
      } catch (err) {
        if (err instanceof TensorError || err instanceof ShapeError) {
          diagnostics.push({
            code: err.code,
            message: err.message,
            start: err.offset?.start ?? 0,
            end: err.offset?.end ?? 0,
            ...(err instanceof TensorError && err.hint ? { hint: err.hint } : {}),
          });
        } else {
          diagnostics.push({
            code: 'E_BODY_SYNTAX',
            message: err instanceof Error ? err.message : String(err),
            start: 0,
            end: 0,
          });
        }
        statements = [];
      }
    }
  }
  const ranges = buildRangesFromTStmts(tstmts, statements);
  const operators = new Set<string>();
  const constantsUsed = new Set<string>();
  const inputsUsed = new Set<string>();
  const walkTExpr = (e: TExpr): void => {
    switch (e.kind) {
      case 'ref': {
        const role = table.roleOf(e.name);
        if (role === 'input') inputsUsed.add(e.name);
        else if (role === 'constant' || role === 'parameter') constantsUsed.add(e.name);
        return;
      }
      case 'index': case 'slice': walkTExpr(e.base); return;
      case 'transpose': walkTExpr(e.base); return;
      case 'cast': case 'unary': walkTExpr(e.arg); return;
      case 'elem_op': case 'mat_mul': walkTExpr(e.lhs); walkTExpr(e.rhs); return;
      case 'reduce': case 'call': for (const a of e.args) walkTExpr(a); return;
      case 'mux': walkTExpr(e.cond); walkTExpr(e.thenExpr); walkTExpr(e.elseExpr); return;
      case 'construct': for (const item of e.items) walkTExpr(item); return;
      default: return;
    }
  };
  const walkTStmt = (s: TStmt): void => {
    switch (s.kind) {
      case 'assign': walkTExpr(s.expr); return;
      case 'in_place_assign': walkTExpr(s.expr); return;
      case 'if': walkTExpr(s.cond); s.thenStmts.forEach(walkTStmt); s.elseStmts.forEach(walkTStmt); return;
      case 'for': s.bodyStmts.forEach(walkTStmt); return;
      case 'return': s.exprs.forEach(walkTExpr); return;
    }
  };
  tstmts.forEach(walkTStmt);
  const walkExpr = (e: IRExpr): void => {
    switch (e.kind) {
      case 'unary': {
        const id = resolveUnaryOperatorId(e.op, ctx.registry);
        if (id) operators.add(id);
        walkExpr(e.arg);
        return;
      }
      case 'binary': {
        const id = resolveBinaryOperatorId(e.op, ctx.registry);
        if (id) operators.add(id);
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      }
      case 'call':
        operators.add(e.op);
        for (const a of e.args) walkExpr(a);
        return;
      default:
        return;
    }
  };
  const walkStmt = (s: IRStatement): void => {
    switch (s.kind) {
      case 'local_assign': case 'expr': walkExpr(s.expr); return;
      case 'if_else': walkExpr(s.condition); s.then.forEach(walkStmt); s.else.forEach(walkStmt); return;
      case 'for_loop': walkExpr(s.bound); s.body.forEach(walkStmt); return;
      case 'return': s.values.forEach(walkExpr); return;
    }
  };
  statements.forEach(walkStmt);
  return {
    statements,
    violations: diagnostics.map(toBodyViolation),
    ranges,
    operators: [...operators].sort(),
    constantsUsed: [...constantsUsed].sort(),
    inputsUsed: [...inputsUsed].sort(),
    nonStandardFor: [],
    ...(options.functionName ? { functionName: options.functionName } : {}),
    inputs: [...inputs],
    outputs: [...outputs],
    inputShapes: { ...inputShapes },
    outputShapes: { ...outputShapes },
    ...(Object.keys(romConstants).length > 0 ? { romConstants: { ...romConstants } } : {}),
  };
}

/** 按 TStmt 展开产生的标量 IR 条数对齐源码字符区间 */
function buildRangesFromTStmts(tstmts: readonly TStmt[], statements: readonly IRStatement[]): StatementRange[] {
  const ranges: StatementRange[] = [];
  const topCount = (s: TStmt): number => {
    switch (s.kind) {
      case 'assign': {
        const c = parseShapeOrZero(s.shape);
        return c;
      }
      case 'if': return 1;
      case 'for': return Math.floor((s.to - s.from) / s.step) + 1;
      case 'return': return 1;
      case 'in_place_assign': return 0;
    }
  };
  let idx = 0;
  for (const t of tstmts) {
    const count = topCount(t);
    for (let i = 0; i < count && idx < statements.length; i += 1, idx += 1) {
      const start = t.offset?.start ?? 0;
      const end = t.offset?.end ?? 0;
      ranges.push({ statement: statements[idx]!, start, end });
    }
  }
  for (; idx < statements.length; idx += 1) ranges.push({ statement: statements[idx]!, start: 0, end: 0 });
  return ranges;
}

function parseShapeOrZero(shape: ShapeSpec): number {
  const m = /^vec\[(\d+)\]$|^mat\[(\d+),(\d+)\]$/.exec(shape);
  if (!m) return 1;
  return m[1] ? Number(m[1]) : Number(m[2])! * Number(m[3])!;
}

/** 解析并降级 odepy 数组方言源文本为统一 ParsedBody */
export function parseAndLowerOdePyArray(source: string, ctx: ArrayParseContext): ArrayParsedBody {
  const parser = new ArrParser(source);
  let program: ArrProgram;
  try {
    program = parser.parse();
  } catch (err) {
    const span = err instanceof ArrParseError ? err.span
      : err instanceof OdePySyntaxError ? { start: err.start, end: err.end }
        : { start: 0, end: source.length };
    const message = err instanceof Error ? err.message : 'ODEPy 数组方言解析失败';
    const cross = detectOdePyCrossDialect(source);
    return {
      statements: [],
      violations: [...cross, { code: 'E_BODY_SYNTAX', message, start: span.start, end: span.end, hint: ODEPY_TO_MATLAB_HINT }].map(toBodyViolation),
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
  const cross = detectOdePyCrossDialect(source, program.params, ctx.constants);
  return new ArrayLowerer(program, ctx, cross).lower();
}

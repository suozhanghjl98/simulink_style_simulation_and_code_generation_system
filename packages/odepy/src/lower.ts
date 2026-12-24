/**
 * ODEPy AST → 冻结 IRStatement[] 降级（输出同类型 ParsedBody）。
 *
 * 产出符合 packages/contracts/src/ir.ts 的 IRExpr/IRStatement；v1 全部为标量。
 * - const 参数降级为 { kind: 'constant', name } 并进入 constantsUsed；
 * - 静态可判定 if 标记 staticallyDecidable + branchValue；
 * - 定界 for 上界在 [0, 4096] 内标记 staticallyBounded + boundValue，由 flow.ts 展开；
 * - 非标准/越界 for 进入 nonStandardFor。
 */
import type { IRExpr, IRStatement } from '@ode/contracts';
import type { ParseContext, ParsedBody, BodyViolation, StatementRange } from '../../compiler/src/body/parser';
import { assignOutputNames } from '../../blockspecs/src/computePorts';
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

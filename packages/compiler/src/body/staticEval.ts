/**
 * T04 编译期常量求值（独占写 packages/compiler/src/body/**）。
 * 只依赖冻结 IR 与 FunctionRegistry 的纯函数 eval；无全局状态、无隐式时间访问。
 */
import type { FunctionRegistry, IRExpr } from '@ode/contracts';

export interface StaticContext {
  constants: Readonly<Record<string, number>>;
  registry: FunctionRegistry;
  /** 局部临时变量的编译期绑定，仅用于静态展开时的常量传播 */
  bindings?: Readonly<Record<string, number>>;
}

const MAX_DEPTH = 64;

/** 表达式的编译期值；不可判定返回 undefined（不抛异常） */
export function staticValue(expr: IRExpr, ctx: StaticContext, depth = 0): number | undefined {
  if (depth > MAX_DEPTH) return undefined;
  switch (expr.kind) {
    case 'literal':
      return Number.isFinite(expr.value) ? expr.value : undefined;
    case 'constant': {
      const v = ctx.constants[expr.name];
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    }
    case 'input':
      return undefined; // 输入端口是运行时可调量，编译期不可判定
    case 'local': {
      const v = ctx.bindings?.[expr.name];
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    }
    case 'unary': {
      const a = staticValue(expr.arg, ctx, depth + 1);
      if (a === undefined) return undefined;
      switch (expr.op) {
        case '-': return -a;
        case '+': return a;
        case '!': return a === 0 ? 1 : 0;
        default: return undefined;
      }
    }
    case 'binary': {
      const l = staticValue(expr.left, ctx, depth + 1);
      const r = staticValue(expr.right, ctx, depth + 1);
      if (l === undefined || r === undefined) return undefined;
      const v = applyBinary(expr.op, l, r);
      return v !== undefined && Number.isFinite(v) ? v : undefined;
    }
    case 'call': {
      const spec = ctx.registry.get(expr.op);
      if (!spec) return undefined;
      const args: number[] = [];
      for (const arg of expr.args) {
        const v = staticValue(arg, ctx, depth + 1);
        if (v === undefined) return undefined;
        args.push(v);
      }
      try {
        const v = spec.eval(...args);
        return Number.isFinite(v) ? v : undefined;
      } catch {
        return undefined;
      }
    }
  }
}

function applyBinary(op: string, l: number, r: number): number | undefined {
  switch (op) {
    case '+': return l + r;
    case '-': return l - r;
    case '*': return l * r;
    case '/': return r === 0 ? undefined : l / r;
    case '//': return r === 0 ? undefined : Math.floor(l / r);
    case '%': return r === 0 ? undefined : l - r * Math.floor(l / r);
    case '^': return Math.pow(l, r);
    case '==': return l === r ? 1 : 0;
    case '!=': return l !== r ? 1 : 0;
    case '<': return l < r ? 1 : 0;
    case '<=': return l <= r ? 1 : 0;
    case '>': return l > r ? 1 : 0;
    case '>=': return l >= r ? 1 : 0;
    case '&&': return l !== 0 ? r : l;
    case '||': return l !== 0 ? l : r;
    default: return undefined;
  }
}

/** 表达式求值所需的临时槽位数上界（不含叶节点，叶由 sources/const 内联） */
export function exprTempCount(expr: IRExpr, depth = 0): number {
  if (depth > MAX_DEPTH) return 0;
  switch (expr.kind) {
    case 'literal':
    case 'constant':
    case 'input':
    case 'local':
      return 0;
    case 'unary':
      return 1 + exprTempCount(expr.arg, depth + 1);
    case 'binary':
      return 1 + exprTempCount(expr.left, depth + 1) + exprTempCount(expr.right, depth + 1);
    case 'call':
      return 1 + expr.args.reduce((sum, a) => sum + exprTempCount(a, depth + 1), 0);
  }
}

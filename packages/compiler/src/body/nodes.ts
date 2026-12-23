/**
 * T04 展开后的算子节点发射（独占写 packages/compiler/src/body/**）。
 *
 * 产出冻结契约 OpNode[]，供 T07 优化与 T08 拓扑排序/活跃区间分析消费。
 * 节点 ID 由 blockId + 语句顺序确定性生成，表达式按依赖前序发射，
 * 因此 opNodes 本身即满足"依赖先于使用"的拓扑序。
 *
 * kind 语义：
 *   operator  —— 注册算子调用（op 为 FunctionSpec.id）或已注册别名的算术运算
 *   statement —— 语句节点（局部赋值、分支、循环、return、expr）；局部临时变量
 *                每次求值重建，故绝不会产生 'state-output' 节点
 *   input / constant —— 叶节点，不参与 slot 复用
 */
import type { FunctionRegistry, IRExpr, IRStatement, OpNode, Period } from '@ode/contracts';

/** 速率推断（T05）之前的占位周期；T06/T08 会用真实 rateInfo 覆盖 */
export const DEFAULT_BODY_PERIOD: Period = 'T_min';

const BINARY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '+': ['add', 'plus'],
  '-': ['sub', 'subtract', 'minus'],
  '*': ['mul', 'multiply', 'times'],
  '/': ['div', 'divide'],
  '%': ['mod', 'rem', 'modulo'],
  '^': ['pow', 'power'],
  '==': ['eq'],
  '!=': ['ne'],
  '<': ['lt'],
  '<=': ['le'],
  '>': ['gt'],
  '>=': ['ge'],
  '&&': ['and'],
  '||': ['or'],
};
const UNARY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '-': ['neg', 'negate'],
  '+': ['pos'],
  '!': ['not'],
};

export interface NodeEmitContext {
  blockId: string;
  period?: Period;
  registry: FunctionRegistry;
}

/** 语句序列 → OpNode[]；纯函数，同一输入逐字段相同 */
export function emitOpNodes(
  statements: readonly IRStatement[],
  ctx: NodeEmitContext,
): OpNode[] {
  const nodes: OpNode[] = [];
  const leafCache = new Map<string, string>();
  const locals = new Map<string, string>();
  const period = ctx.period ?? DEFAULT_BODY_PERIOD;
  let seq = 0;

  const nextId = (tag: string): string => `${ctx.blockId}:${tag}:${seq++}`;

  const emit = (
    op: string,
    kind: OpNode['kind'],
    inputs: string[],
    tag: string,
    out?: string,
  ): string => {
    const id = out ?? nextId(tag);
    if (out) seq += 1; // 显式 out 也要推进序号，避免不同字面量共用同一 ID
    nodes.push({
      id,
      op,
      in: inputs,
      out: id,
      blockId: ctx.blockId,
      period,
      kind,
    });
    return id;
  };

  const exprRef = (expr: IRExpr): string => {
    switch (expr.kind) {
      case 'literal': {
        const key = `lit:${expr.value}`;
        const cached = leafCache.get(key);
        if (cached) return cached;
        const id = emit(`literal:${expr.value}`, 'constant', [], 'lit', `const.lit#${seq}`);
        leafCache.set(key, id);
        return id;
      }
      case 'constant': {
        const key = `const:${expr.name}`;
        const cached = leafCache.get(key);
        if (cached) return cached;
        const id = emit(`constant:${expr.name}`, 'constant', [], 'const', `const.${expr.name}`);
        leafCache.set(key, id);
        return id;
      }
      case 'input': {
        const key = `in:${expr.port}`;
        const cached = leafCache.get(key);
        if (cached) return cached;
        const id = emit(`input:${expr.port}`, 'input', [], 'in', `in.${expr.port}`);
        leafCache.set(key, id);
        return id;
      }
      case 'local':
        return locals.get(expr.name) ?? `local.${expr.name}`;
      case 'unary': {
        const arg = exprRef(expr.arg);
        const alias = (UNARY_ALIASES[expr.op] ?? []).find((a) => ctx.registry.has(a));
        return alias
          ? emit(alias, 'operator', [arg], 'unary')
          : emit(`unary:${expr.op}`, 'statement', [arg], 'unary');
      }
      case 'binary': {
        const left = exprRef(expr.left);
        const right = exprRef(expr.right);
        const alias = (BINARY_ALIASES[expr.op] ?? []).find((a) => ctx.registry.has(a));
        return alias
          ? emit(alias, 'operator', [left, right], 'binary')
          : emit(`binary:${expr.op}`, 'statement', [left, right], 'binary');
      }
      case 'call': {
        const args = expr.args.map(exprRef);
        return emit(expr.op, 'operator', args, 'call');
      }
    }
  };

  const statement = (s: IRStatement): string => {
    switch (s.kind) {
      case 'local_assign': {
        const value = exprRef(s.expr);
        const id = emit('local_assign', 'statement', [value], `local:${s.name}`);
        // 局部临时变量每次求值重建：仅重绑定名字，不产生跨步状态节点
        locals.set(s.name, id);
        return id;
      }
      case 'expr': {
        const value = exprRef(s.expr);
        return emit('expr', 'statement', [value], 'expr');
      }
      case 'return': {
        const values = s.values.map(exprRef);
        return emit('return', 'statement', values, 'return');
      }
      case 'if_else': {
        const condition = exprRef(s.condition);
        const thenOuts = s.then.map(statement);
        const elseOuts = s.else.map(statement);
        const op = s.staticallyDecidable ? 'if_else' : 'general-if';
        return emit(op, 'statement', [condition, ...thenOuts, ...elseOuts], 'if');
      }
      case 'for_loop': {
        const bound = exprRef(s.bound);
        const bodyOuts = s.body.map(statement);
        const op = s.staticallyBounded ? 'bounded-for' : 'general-for';
        return emit(op, 'statement', [bound, ...bodyOuts], 'for');
      }
    }
  };

  for (const s of statements) statement(s);
  return nodes;
}

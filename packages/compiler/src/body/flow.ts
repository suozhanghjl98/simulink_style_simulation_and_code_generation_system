/**
 * T04 流程控制静态展开分析（独占写 packages/compiler/src/body/**）。
 *
 * 03 号 2.2/2.4：循环上界为编译器常量、分支条件编译期可判定时，
 * 展开为直线节点序列或定界 for，执行时间上界与 slot 数确定；
 * 否则产出 W_DYNAMIC_FLOW（warning，不阻断），生成通用循环/分支，
 * slot 按"循环体单次执行的最坏情况"复用同一组固定槽位，静态内存不变。
 */
import type { IRStatement } from '@ode/contracts';
import { exprTempCount, staticValue, type StaticContext } from './staticEval';

/** 完全直线展开的防御性上界，避免病态常量生成超大 IR */
export const MAX_STATIC_UNROLL = 4096;

export interface FlowWarningSeed {
  message: string;
  statement: IRStatement;
}

export interface FlowAnalysis {
  /** 标注后的 IR：保留 if_else / for_loop 节点，带 staticallyDecidable / staticallyBounded */
  statements: IRStatement[];
  /** 展开产物：可判定分支内联为直线语句、静态定界循环保留定界节点，供 T07/T08 消费 */
  unrolledStatements: IRStatement[];
  unrolled: boolean;
  warningSeeds: FlowWarningSeed[];
  /** 循环体单次执行最坏情况的固定槽位需求 */
  maxLoopBodySlots?: number;
  /** 完全直线展开后的语句数，静态流程下为确定值 */
  expandedLength: number;
}

interface WalkResult {
  ir: IRStatement[];
  expanded: IRStatement[];
  length: number;
  unrolled: boolean;
  warnings: FlowWarningSeed[];
  maxSlots: number;
}

/**
 * 循环体单次执行最坏情况的固定槽位需求（03 号 2.7）。
 * 分支取两条路径最大值，嵌套循环按一层循环体计算并取最大值。
 */
export function loopBodySlotDemand(statements: readonly IRStatement[], depth = 0): number {
  if (depth > MAX_STATIC_UNROLL) return 0;
  let total = 0;
  for (const s of statements) {
    switch (s.kind) {
      case 'local_assign':
        total += 1 + exprTempCount(s.expr);
        break;
      case 'expr':
        total += exprTempCount(s.expr);
        break;
      case 'return':
        total += s.values.reduce((sum, value) => sum + exprTempCount(value), 0);
        break;
      case 'if_else':
        total += exprTempCount(s.condition)
          + Math.max(loopBodySlotDemand(s.then, depth + 1), loopBodySlotDemand(s.else, depth + 1));
        break;
      case 'for_loop':
        total += exprTempCount(s.bound) + loopBodySlotDemand(s.body, depth + 1);
        break;
    }
  }
  return total;
}

/** 主分析入口；nonStandardFor 来自解析器（不符合受限 for 头语法者一律视为动态） */
export function analyzeFlow(
  statements: readonly IRStatement[],
  ctx: StaticContext,
  nonStandardFor: readonly IRStatement[] = [],
): FlowAnalysis {
  const dynamicLoops = new Set<IRStatement>(nonStandardFor);

  const walk = (list: readonly IRStatement[], bindings: StaticContext['bindings']): WalkResult => {
    const ir: IRStatement[] = [];
    const expanded: IRStatement[] = [];
    const warnings: FlowWarningSeed[] = [];
    let length = 0;
    let unrolled = true;
    let maxSlots = 0;
    const localCtx: StaticContext = { ...ctx, ...(bindings ? { bindings } : {}) };

    for (const s of list) {
      switch (s.kind) {
        case 'if_else': {
          const value = staticValue(s.condition, localCtx);
          const thenR = walk(s.then, bindings);
          const elseR = walk(s.else, bindings);
          const decidable = value !== undefined && !dynamicLoops.has(s);
          const marked: IRStatement = {
            kind: 'if_else',
            condition: s.condition,
            then: thenR.ir,
            else: elseR.ir,
            staticallyDecidable: decidable,
            ...(decidable && value !== undefined ? { branchValue: value } : {}),
          };
          ir.push(marked);
          if (decidable) {
            const chosen = value !== 0 ? thenR : elseR;
            expanded.push(...chosen.expanded);
            length += chosen.length;
            unrolled = unrolled && chosen.unrolled;
            warnings.push(...chosen.warnings);
            maxSlots = Math.max(maxSlots, chosen.maxSlots);
          } else {
            // 分支条件不可判定：生成通用分支，两个分支均需保留
            const generic: IRStatement = {
              kind: 'if_else',
              condition: s.condition,
              then: thenR.expanded,
              else: elseR.expanded,
              staticallyDecidable: false,
            };
            expanded.push(generic);
            length += 1 + thenR.length + elseR.length;
            unrolled = false;
            warnings.push({
              message: '分支条件编译期不可判定，展开长度不确定',
              statement: s,
            });
            warnings.push(...thenR.warnings, ...elseR.warnings);
            maxSlots = Math.max(maxSlots, loopBodySlotDemand(s.then), loopBodySlotDemand(s.else),
              thenR.maxSlots, elseR.maxSlots);
          }
          break;
        }
        case 'for_loop': {
          const bodyR = walk(s.body, bindings);
          const bound = dynamicLoops.has(s) ? undefined : staticValue(s.bound, localCtx);
          const bounded = bound !== undefined && Number.isInteger(bound) && bound >= 0
            && bound <= MAX_STATIC_UNROLL;
          if (bounded) {
            const marked: IRStatement = {
              kind: 'for_loop',
              index: s.index,
              bound: s.bound,
              body: bodyR.ir,
              staticallyBounded: true,
              boundValue: bound,
            };
            ir.push(marked);
            const loopNode: IRStatement = { ...marked, body: bodyR.expanded };
            expanded.push(loopNode);
            length += bound * Math.max(bodyR.length, 1);
            unrolled = unrolled && bodyR.unrolled;
            warnings.push(...bodyR.warnings);
            maxSlots = Math.max(maxSlots, bodyR.maxSlots);
          } else {
            const marked: IRStatement = {
              kind: 'for_loop',
              index: s.index,
              bound: s.bound,
              body: bodyR.ir,
              staticallyBounded: false,
            };
            ir.push(marked);
            const loopNode: IRStatement = { ...marked, body: bodyR.expanded };
            expanded.push(loopNode);
            length += Math.max(bodyR.length, 1);
            unrolled = false;
            warnings.push({
              message: '循环上界不是编译器常量（或超出静态展开上界），展开长度不可静态确定',
              statement: s,
            });
            warnings.push(...bodyR.warnings);
            // 不可展开流程按循环体单次执行最坏情况复用同一组固定槽位
            maxSlots = Math.max(
              maxSlots,
              loopBodySlotDemand(s.body),
              bodyR.maxSlots,
            );
          }
          break;
        }
        default:
          ir.push(s);
          expanded.push(s);
          length += 1;
          break;
      }
    }
    return { ir, expanded, length, unrolled, warnings, maxSlots };
  };

  const result = walk(statements, undefined);
  return {
    statements: result.ir,
    unrolledStatements: result.expanded,
    unrolled: result.unrolled,
    warningSeeds: result.warnings,
    ...(result.maxSlots > 0 ? { maxLoopBodySlots: result.maxSlots } : {}),
    expandedLength: result.length,
  };
}

/**
 * 把已标注的 IR 完全展开为直线语句序列（供 T08 拓扑排序/活跃区间分析）。
 * 定界循环复制 boundValue 次；不可展开节点原样保留，由运行时按最坏情况复用槽位。
 */
export function unrollStatements(
  statements: readonly IRStatement[],
  ctx: StaticContext,
  limit = MAX_STATIC_UNROLL,
): IRStatement[] {
  const out: IRStatement[] = [];
  for (const s of statements) {
    if (s.kind === 'if_else') {
      const value = s.staticallyDecidable ? staticValue(s.condition, ctx) : undefined;
      if (value !== undefined) {
        out.push(...unrollStatements(value !== 0 ? s.then : s.else, ctx, limit));
      } else {
        out.push({
          kind: 'if_else',
          condition: s.condition,
          then: unrollStatements(s.then, ctx, limit),
          else: unrollStatements(s.else, ctx, limit),
          staticallyDecidable: false,
        });
      }
    } else if (s.kind === 'for_loop') {
      const body = unrollStatements(s.body, ctx, limit);
      const n = s.staticallyBounded && s.boundValue !== undefined ? s.boundValue : undefined;
      if (n !== undefined && Number.isInteger(n) && n >= 0 && n <= limit) {
        for (let i = 0; i < n; i += 1) out.push(...body.map(cloneStatement));
      } else {
        out.push({ ...s, body, staticallyBounded: false });
      }
    } else {
      out.push(cloneStatement(s));
    }
  }
  return out;
}

/** 展开时复制语句，避免多次迭代共享同一对象引用 */
function cloneStatement(s: IRStatement): IRStatement {
  switch (s.kind) {
    case 'local_assign':
      return { kind: 'local_assign', name: s.name, expr: s.expr, ...(s.id ? { id: s.id } : {}) };
    case 'return':
      return { kind: 'return', values: s.values.slice() };
    case 'expr':
      return { kind: 'expr', expr: s.expr };
    case 'if_else':
      return { ...s, then: s.then.map(cloneStatement), else: s.else.map(cloneStatement) };
    case 'for_loop':
      return { ...s, body: s.body.map(cloneStatement) };
  }
}

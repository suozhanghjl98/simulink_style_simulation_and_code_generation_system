/** T04：流程静态展开分析、W_DYNAMIC_FLOW 与循环体最坏情况槽位 */
import { describe, expect, it } from 'vitest';
import type { IRStatement } from '@ode/contracts';
import {
  analyzeFlow, loopBodySlotDemand, unrollStatements, MAX_STATIC_UNROLL,
} from './flow';
import { parseBody } from './parser';
import { createMockFunctionRegistry } from './mockRegistry';
import type { StaticContext } from './staticEval';

const ctx: StaticContext = {
  constants: { N: 4, kp: 2.5 },
  registry: createMockFunctionRegistry(),
};

const parse = (source: string) => parseBody(source, {
  blockId: 'c1',
  constants: ctx.constants,
  inputs: ['u'],
  tunableNames: ['u'],
  registry: ctx.registry,
});

const forOf = (statements: readonly IRStatement[]): Extract<IRStatement, { kind: 'for_loop' }> => {
  const found = statements.find((s) => s.kind === 'for_loop');
  if (!found || found.kind !== 'for_loop') throw new Error('no for_loop');
  return found;
};

describe('可静态展开流程：无告警且展开长度确定', () => {
  it('常量条件分支内联为直线语句，常量上界循环为定界 for', () => {
    const p = parse(
      'let acc = 0; '
      + 'if (const.N > 0) { let a = add(u, const.kp); acc = a; } else { let b = mul(u, 2); acc = b; } '
      + 'for (let i = 0; i < const.N; i++) { acc = add(acc, 1); } '
      + 'return acc;',
    );
    expect(p.violations).toEqual([]);
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(true);
    expect(flow.warningSeeds).toEqual([]);
    expect(flow.maxLoopBodySlots).toBeUndefined();
    expect(flow.statements[1]!.kind).toBe('if_else');
    expect((flow.statements[1] as Extract<IRStatement, { kind: 'if_else' }>).staticallyDecidable).toBe(true);
    const loop = forOf(flow.statements);
    expect(loop.staticallyBounded).toBe(true);
    expect(loop.boundValue).toBe(4);
    // 展开产物里可判定分支已被内联，只保留定界循环节点
    expect(flow.unrolledStatements.some((s) => s.kind === 'if_else')).toBe(false);
    expect(forOf(flow.unrolledStatements).staticallyBounded).toBe(true);
    expect(flow.expandedLength).toBe(8); // 1 + 2 + 4*1 + 1
    const straight = unrollStatements(flow.statements, ctx);
    expect(straight).toHaveLength(flow.expandedLength);
    expect(straight.some((s) => s.kind === 'if_else' || s.kind === 'for_loop')).toBe(false);
    expect(analyzeFlow(p.statements, ctx).expandedLength).toBe(8); // 确定、可复现
  });

  it('嵌套定界循环展开长度按上界乘积确定', () => {
    const p = parse('for (let i = 0; i < 3; i++) { for (let j = 0; j < 2; j++) { let a = add(u, 1); } } return 0;');
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(true);
    expect(flow.expandedLength).toBe(3 * 2 * 1 + 1);
    expect(unrollStatements(flow.statements, ctx)).toHaveLength(flow.expandedLength);
  });
});

describe('不可静态确定流程：W_DYNAMIC_FLOW 不阻断，IR 可继续编译', () => {
  it('上界为输入端口时告警并标记最坏情况槽位需求', () => {
    const p = parse('for (let i = 0; i < u; i++) { let t = add(u, 1); let s = mul(t, 2); } return 0;');
    expect(p.violations).toEqual([]);
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
    expect(flow.warningSeeds[0]!.message).toContain('上界');
    const loop = forOf(flow.statements);
    expect(loop.staticallyBounded).toBe(false);
    expect(loop.boundValue).toBeUndefined();
    // 循环体单次执行最坏情况：2 个局部赋值 + 2 个算子临时节点
    expect(flow.maxLoopBodySlots).toBe(loopBodySlotDemand(p.statements[0]!.kind === 'for_loop' ? p.statements[0]!.body : []));
    expect(flow.maxLoopBodySlots).toBeGreaterThan(0);
    expect(flow.unrolledStatements).toContainEqual(expect.objectContaining({ kind: 'for_loop', staticallyBounded: false }));
    const straight = unrollStatements(flow.statements, ctx);
    expect(straight.length).toBeGreaterThan(0);
    expect(straight.some((s) => s.kind === 'for_loop' && !s.staticallyBounded)).toBe(true);
  });

  it('条件含输入端口时生成通用分支并告警', () => {
    const p = parse('if (u > 0) { let a = u; } else { let b = 1; } return 0;');
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
    expect(flow.warningSeeds[0]!.message).toContain('分支条件');
    expect((flow.statements[0] as Extract<IRStatement, { kind: 'if_else' }>).staticallyDecidable).toBe(false);
    expect(flow.maxLoopBodySlots).toBeGreaterThan(0);
  });

  it('非标准 for 头即使上界为常量也视为动态', () => {
    const p = parse('for (i = 1; i < const.N; i++) { let a = u; } return 0;');
    expect(p.nonStandardFor).toHaveLength(1);
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(forOf(flow.statements).staticallyBounded).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
  });

  it('超出静态展开上界的常量循环退回动态，避免病态展开', () => {
    const p = parse(`for (let i = 0; i < ${MAX_STATIC_UNROLL + 1}; i++) { let a = u; } return 0;`);
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
    expect(flow.expandedLength).toBeLessThan(MAX_STATIC_UNROLL);
  });

  it('循环体槽位需求按分支取两条路径的最大值', () => {
    const p = parse('for (let i = 0; i < u; i++) { if (u > 0) { let a = add(u, 1); let b = mul(a, 2); } else { let c = u; } }');
    const loop = forOf(p.statements);
    expect(loopBodySlotDemand(loop.body)).toBe(5); // 条件 1 + max(4, 1)
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.maxLoopBodySlots).toBe(5);
  });
});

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
    const p = parse([
      'def f(u):',
      '    y = 0',
      '    if const.N > 0:',
      '        a = add(u, const.kp)',
      '        y = a',
      '    else:',
      '        b = mul(u, 2)',
      '        y = b',
      '    for i in range(const.N):',
      '        y = add(y, 1)',
      '    return y',
    ].join('\n'));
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
    const p = parse('def f(u):\n    for i in range(3):\n        for j in range(2):\n            a = add(u, 1)\n    return 0');
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(true);
    expect(flow.expandedLength).toBe(3 * 2 * 1 + 1);
    expect(unrollStatements(flow.statements, ctx)).toHaveLength(flow.expandedLength);
  });
});

describe('不可静态确定流程：W_DYNAMIC_FLOW 不阻断，IR 可继续编译', () => {
  it('上界为输入端口时告警并标记最坏情况槽位需求', () => {
    const p = parse('def f(u):\n    for i in range(u):\n        t = add(u, 1)\n        s = mul(t, 2)\n    return 0');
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
    const p = parse('def f(u):\n    if u > 0:\n        a = u\n    else:  # n\n        b = 1\n    return 0');
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
    expect(flow.warningSeeds[0]!.message).toContain('分支条件');
    expect((flow.statements[0] as Extract<IRStatement, { kind: 'if_else' }>).staticallyDecidable).toBe(false);
    expect(flow.maxLoopBodySlots).toBeGreaterThan(0);
  });

  it('非 range(...) 的 for 写法报语法错误', () => {
    const p = parse('def f(u):\n    for i in 0, 1:\n        a = u\n    return 0');
    expect(p.violations.some((v) => v.code === 'E_BODY_SYNTAX')).toBe(true);
  });

  it('超出静态展开上界的常量循环退回动态，避免病态展开', () => {
    const p = parse(`def f(u):\n    for i in range(${MAX_STATIC_UNROLL + 1}):\n        a = u\n    return 0`);
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.unrolled).toBe(false);
    expect(flow.warningSeeds).toHaveLength(1);
    expect(flow.expandedLength).toBeLessThan(MAX_STATIC_UNROLL);
  });

  it('循环体槽位需求按分支取两条路径的最大值', () => {
    const p = parse('def f(u):\n    for i in range(u):\n        if u > 0:\n            a = add(u, 1)\n            b = mul(a, 2)\n        else:  # n\n            c = u');
    const loop = forOf(p.statements);
    expect(loopBodySlotDemand(loop.body)).toBe(5); // 条件 1 + max(4, 1)
    const flow = analyzeFlow(p.statements, ctx, p.nonStandardFor);
    expect(flow.maxLoopBodySlots).toBe(5);
  });
});

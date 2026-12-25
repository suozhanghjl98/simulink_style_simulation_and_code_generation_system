/**
 * T24 / 1.1 口径 6、1.4.7「slot 复用」：槽位数 < 连线数、无动态分配。
 * 证据链：T23 夹具 → T09 compile（T08 活跃区间/slot 压缩）→ T13 generateC99 → report 检查。
 */
import { describe, expect, it } from 'vitest';
import { compiled, fixture } from './support';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder, classifyStatements } from '../../runtime/codegen/report';

describe('T24-A06 slot 复用与无动态分配（口径 6）', () => {
  it('T24-A06 多周期夹具中间槽位数小于连线数，sources 固定槽位不参与复用', () => {
    const f = fixture('multi-rate-gcd');
    const c = compiled(f);
    const plan = c.computePlan;
    expect(plan.slots).toBeLessThan(f.document.semantic.lines.length);
    const naive = plan.sources.length + plan.nodes.length + plan.outputs.length + plan.sinks.length;
    expect(plan.slots).toBeLessThan(naive);
    const fixed = new Set(plan.sources.map((s) => s.slot));
    for (const source of plan.sources) expect(fixed.has(source.slot)).toBe(true);
    // 拓扑序中任意节点输出槽位均在 slots 范围内；out 槽位可被后续节点复用（活跃区间结束）
    for (const node of plan.nodes) {
      expect(node.out).toBeLessThan(plan.slots);
      expect(fixed.has(node.out)).toBe(false);
    }
    expect(plan.sinks.every((s) => s.kind === 'unitdelay')).toBe(true);
    for (const sink of plan.sinks) {
      expect(sink.slot).toBeLessThan(plan.slots);
      // 写回值在被 sinks 消费前不被复用：槽位必须是固定源或某个节点的输出
      expect(fixed.has(sink.slot) || plan.nodes.some((n) => n.out === sink.slot)).toBe(true);
    }
    const gen = generateC99(plan, c.executable);
    expect(gen.code).toContain(`real_t v[${plan.slots}];`);
    expect(gen.code).not.toMatch(/\bmalloc\b|\bcalloc\b|\brealloc\b|\balloca\b/);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    // 与 checkCodegenOrder 同口径：只取唯一的线性语句序列 model_compute，排除 model_init 初值写入
    const computeBody = gen.source.slice(
      gen.source.indexOf('static void model_compute'),
      gen.source.indexOf('void model_init(ModelState'),
    );
    const ordered = classifyStatements(computeBody);
    expect(Math.max(...ordered.slotAssign)).toBeLessThan(Math.min(...ordered.writeback));
    expect(Math.max(...ordered.writeback)).toBeLessThan(Math.min(...ordered.output));
  });

  it('T24-C10 静态展开流程的 slot 复用与静态数组、sinks 写回顺序', () => {
    const f = fixture('static-flow-expand');
    const c = compiled(f);
    const plan = c.computePlan;
    // 静态展开后单算子输出槽位同时供 sinks 写回与输出读取，
    // 槽位数小于固定源 + 节点 + 输出 + sinks 的朴素分配
    const naive = plan.sources.length + plan.nodes.length + plan.outputs.length + plan.sinks.length;
    expect(plan.slots).toBeLessThan(naive);
    expect(plan.nodes.every((n) => plan.sinks.some((s) => s.slot === n.out))).toBe(true);
    expect(plan.sinks).toHaveLength(1);
    expect(plan.sinks[0].kind).toBe('unitdelay');
    const gen = generateC99(plan, c.executable);
    expect(gen.report.staticArraySize).toBe(plan.slots);
    expect(gen.invariantIssues).toEqual([]);
    expect(gen.code).not.toContain('malloc');
    expect(classifyStatements(gen.code).writeback.length).toBeGreaterThan(0);
    // 环形 1/z：固定状态槽位即 sinks 消费的槽位，写回在整张 DAG 之后
    const ring = compiled(fixture('unitdelay-ring')).computePlan;
    expect(ring.sources.every((s) => s.kind === 'unitdelay-state')).toBe(true);
    for (const sink of ring.sinks) expect(ring.sources.some((s) => s.slot === sink.slot)).toBe(true);
  });
});

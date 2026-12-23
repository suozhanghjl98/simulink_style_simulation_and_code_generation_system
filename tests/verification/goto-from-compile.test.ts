/**
 * Goto/From 组合：从完整 compile 入口验证
 *  - 默认注册表（不依赖扩展注册表）可直接编译；
 *  - 同一 tag 多个 Goto（多驱动）必须拒绝（E_GOTO_TAG，可定位到第二个 Goto 的 params/tag）；
 *  - 单个 Goto 多条输入线必须拒绝（E_GOTO_TAG，可定位到冲突输入线）；
 *  - 同一 Goto 允许多个 From，且产物与直接连线逐字段等价。
 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';

/** 单 tag 单 From：Constant(2) --Goto/From--> Compute(u*3) -> y，期望 y ≡ 6 */
function singleAliasSemantic(): Semantic {
  return {
    blocks: [
      { id: 'c0', type: 'Constant', params: { value: 2 } },
      { id: 'g1', type: 'Goto', params: { tag: 'sig' } },
      { id: 'f1', type: 'From', params: { tag: 'sig' } },
      { id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 3)' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c0', port: 'y' }, to: { block: 'g1', port: 'u' } },
      { id: 'l1', from: { block: 'f1', port: 'y' }, to: { block: 'k1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
  } as unknown as Semantic;
}

/** 同一语义的直接连线版本（无 Goto/From） */
function singleDirectSemantic(): Semantic {
  return {
    blocks: [
      { id: 'c0', type: 'Constant', params: { value: 2 } },
      { id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 3)' } },
    ],
    lines: [{ id: 'l0', from: { block: 'c0', port: 'y' }, to: { block: 'k1', port: 'u' } }],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
  } as unknown as Semantic;
}

/** 一个 Goto 对两个 From：y1 = sig*2，y2 = sig+1，sig ≡ 3 */
function multiFromAliasSemantic(): Semantic {
  return {
    blocks: [
      { id: 'c0', type: 'Constant', params: { value: 3 } },
      { id: 'g1', type: 'Goto', params: { tag: 'sig' } },
      { id: 'f1', type: 'From', params: { tag: 'sig' } },
      { id: 'f2', type: 'From', params: { tag: 'sig' } },
      { id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
      { id: 'k2', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c0', port: 'y' }, to: { block: 'g1', port: 'u' } },
      { id: 'l1', from: { block: 'f1', port: 'y' }, to: { block: 'k1', port: 'u' } },
      { id: 'l2', from: { block: 'f2', port: 'y' }, to: { block: 'k2', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y1' }, { name: 'y2' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y1' }, { name: 'y2' }],
  } as unknown as Semantic;
}

function multiFromDirectSemantic(): Semantic {
  return {
    blocks: [
      { id: 'c0', type: 'Constant', params: { value: 3 } },
      { id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
      { id: 'k2', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c0', port: 'y' }, to: { block: 'k1', port: 'u' } },
      { id: 'l1', from: { block: 'c0', port: 'y' }, to: { block: 'k2', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y1' }, { name: 'y2' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y1' }, { name: 'y2' }],
  } as unknown as Semantic;
}

describe('Goto/From：默认注册表 + 完整 compile 入口', () => {
  it('默认注册表（不传 registry）编译 Goto/From 模型，产物与直接连线等价', () => {
    const viaAlias = compile(singleAliasSemantic(), { cache: false });
    const direct = compile(singleDirectSemantic(), { cache: false });
    expect(viaAlias.ok, JSON.stringify(viaAlias.diagnostics)).toBe(true);
    expect(direct.ok, JSON.stringify(direct.diagnostics)).toBe(true);
    expect(viaAlias.computePlan).toEqual(direct.computePlan);
    expect(viaAlias.executable).toEqual(direct.executable);
    expect(viaAlias.plans).toEqual(direct.plans);
  });

  it('同一 tag 多个 Goto（多驱动）被拒绝：E_GOTO_TAG 含冲突信息与定位路径', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'c1', type: 'Constant', params: { value: 1 } },
        { id: 'c2', type: 'Constant', params: { value: 2 } },
        { id: 'gA', type: 'Goto', params: { tag: 'dup' } },
        { id: 'gB', type: 'Goto', params: { tag: 'dup' } },
        { id: 'f1', type: 'From', params: { tag: 'dup' } },
      ],
      lines: [
        { id: 'l0', from: { block: 'c1', port: 'y' }, to: { block: 'gA', port: 'u' } },
        { id: 'l1', from: { block: 'c2', port: 'y' }, to: { block: 'gB', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
    } as unknown as Semantic;
    const result = compile(semantic, { cache: false });
    expect(result.ok).toBe(false);
    const errors = result.diagnostics.filter((d) => d.code === 'E_GOTO_TAG');
    expect(errors.length).toBeGreaterThan(0);
    const dup = errors.find((d) => d.message.includes('重复') && d.message.includes('dup'))!;
    expect(dup).toBeDefined();
    expect(dup.message).toContain('gA');
    expect(dup.message).toContain('gB');
    // normalizeSemantic 按块 id 稳定排序：c1,c2,f1,gA,gB → 冲突 Goto gB 位于 /blocks/4
    expect(dup.path).toBe('/blocks/4/params/tag');
    expect(dup.origin?.blockId).toBe('gB');
    expect(dup.origin?.port).toBe('u');
  });

  it('单个 Goto 多条输入线被拒绝：E_GOTO_TAG 指向冲突输入线', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'c1', type: 'Constant', params: { value: 1 } },
        { id: 'c2', type: 'Constant', params: { value: 2 } },
        { id: 'g1', type: 'Goto', params: { tag: 'sig' } },
        { id: 'f1', type: 'From', params: { tag: 'sig' } },
      ],
      lines: [
        { id: 'la', from: { block: 'c1', port: 'y' }, to: { block: 'g1', port: 'u' } },
        { id: 'lb', from: { block: 'c2', port: 'y' }, to: { block: 'g1', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
    } as unknown as Semantic;
    const result = compile(semantic, { cache: false });
    expect(result.ok).toBe(false);
    const errors = result.diagnostics.filter((d) => d.code === 'E_GOTO_TAG');
    expect(errors.length).toBeGreaterThan(0);
    const multi = errors.find((d) => d.message.includes('单入') && d.message.includes('g1'))!;
    expect(multi).toBeDefined();
    expect(multi.message).toContain('2 条输入线');
    expect(multi.path).toBe('/lines/1/to');
    expect(multi.origin?.blockId).toBe('g1');
  });

  it('同一 Goto 允许多个 From：两路输出与直接连线逐字段等价，默认注册表运行正确', () => {
    const viaAlias = compile(multiFromAliasSemantic(), { cache: false });
    const direct = compile(multiFromDirectSemantic(), { cache: false });
    expect(viaAlias.ok, JSON.stringify(viaAlias.diagnostics)).toBe(true);
    expect(direct.ok, JSON.stringify(direct.diagnostics)).toBe(true);
    expect(viaAlias.computePlan).toEqual(direct.computePlan);
    expect(viaAlias.executable).toEqual(direct.executable);
    expect(viaAlias.executable!.probes).toEqual(direct.executable!.probes);
    // 两个独立的 From 各自驱动一路 Compute，输出为常量 6 与 4
    const plan = viaAlias.computePlan!;
    expect(plan.outputs.map((o) => o.name)).toEqual(['y1', 'y2']);
    expect(viaAlias.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });
});

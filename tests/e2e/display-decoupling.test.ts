/**
 * T24 / 1.4.7「显示/逻辑解耦」「画布适配层」。
 * 真实装配：T18 createAppStore + Command 栈、T17 createEditorAdapter/selector、
 * T09 compile、T23 两份不同 view 与 headless 夹具。
 */
import { describe, expect, it } from 'vitest';
import { hashCanonicalJson, semanticHash, type Command } from '@ode/contracts';
import { createAppStore } from '../../apps/web/src/store';
import { buildCanvasModel, createEditorAdapter } from '../../apps/web/src/adapter';
import { blockRegistry } from '../../packages/blockspecs/src/index';
import { compiled, fixture } from './support';

describe('T24-C12 显示/逻辑解耦', () => {
  it('T24-C12 两份不同 view 与删除整段 view 的语义哈希/编译产物完全相同', () => {
    const ids = ['two-views-a', 'two-views-b', 'two-views-headless'] as const;
    const group = ids.map(fixture);
    expect(group[0].document.view).not.toEqual(group[1].document.view);
    expect(group[2].document.view).toBeUndefined();
    const products = group.map(compiled);
    const hashes = group.map((f) => semanticHash(f.document));
    expect(new Set(hashes).size).toBe(1);
    expect(new Set(products.map((c) => c.result.semanticHash)).size).toBe(1);
    for (const c of products) {
      expect(hashCanonicalJson(c.computePlan)).toBe(hashCanonicalJson(products[0].computePlan));
      expect(hashCanonicalJson(c.executable)).toBe(hashCanonicalJson(products[0].executable));
      expect(c.result.cacheKey).toBe(products[0].result.cacheKey);
    }
    for (const f of group) expect(f.golden.computePlanHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('T24-C12 随机几何扰动 / 撤销后语义哈希与 ComputePlan 不变，纯视图命令不触发编译', () => {
    const f = fixture('two-views-a');
    const c = compiled(f);
    const store = createAppStore(f.document);
    store.markCompiled(c.computePlan);
    expect(store.needsCompile()).toBe(false);
    const hash0 = store.getSemanticHash();
    const plan0 = store.getComputePlan();
    let seed = 12345;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483647;
      return seed;
    };
    for (let i = 0; i < 40; i += 1) {
      const cmd: Command = {
        kind: 'move-node',
        target: 'view',
        payload: { nodes: [{ id: i % 2 === 0 ? 'c1' : 'd1', x: rand() % 2000, y: rand() % 2000 }] },
      };
      store.dispatch(cmd);
      expect(store.getSemanticHash()).toBe(hash0);
      expect(store.getComputePlan()).toBe(plan0);
      expect(store.needsCompile()).toBe(false);
    }
    // 删除整段 view 仍可 headless 编译
    const headless = { ...store.getDocument() };
    delete headless.view;
    expect(compiled(fixture('two-views-headless')).result.ok).toBe(true);
    expect(semanticHash(headless)).toBe(hash0);
    // 语义命令触发「需编译」标记且使缓存失效；撤销整条命令回滚两段
    store.dispatch({ kind: 'set-param', target: 'semantic', payload: { id: 'd1', key: 'x0', value: 1 } });
    expect(store.needsCompile()).toBe(true);
    expect(store.getComputePlan()).toBeUndefined();
    store.undo();
    expect(store.needsCompile()).toBe(false);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getComputePlan()).toEqual(plan0);
    expect(store.getDocument().view?.nodes?.find((n) => n.id === 'c1')).toBeDefined();
  });
});

describe('T24-C13 画布适配层闭环', () => {
  it('T24-C13 交互事件 → Command → selector → 画布；拖动只产生 view 变更且语义哈希不变', () => {
    const f = fixture('two-views-a');
    const store = createAppStore(f.document);
    const adapter = createEditorAdapter();
    try {
      adapter.mount({}, store, blockRegistry);
      const hash0 = store.getSemanticHash();
      const commands: Command[] = [];
      const unsubscribe = adapter.subscribe((cmd) => commands.push(cmd));
      const cmds = adapter.handleEvent({
        type: 'move-node',
        nodes: [{ id: 'c1', x: 913, y: 707 }],
      });
      expect(cmds).toHaveLength(1);
      expect(cmds[0]).toMatchObject({ kind: 'move-node', target: 'view' });
      expect(commands.map((cmd) => cmd.kind)).toEqual(['move-node']);
      expect(store.getSemanticHash()).toBe(hash0);
      // 画布只由 selector 从 semantic + view 派生；端口名只来自 BlockSpec
      const canvas = adapter.getCanvas();
      expect(canvas).toEqual(buildCanvasModel(store.getSemantic(), store.getView(), blockRegistry));
      const moved = canvas.nodes.find((n) => n.id === 'c1');
      expect(moved).toBeDefined();
      expect(moved!.x).not.toBe(120);
      expect(moved!.ports.length).toBeGreaterThan(0);
      // 撤销后两段一致
      store.undo();
      expect(store.getDocument().view).toEqual(f.document.view);
      expect(adapter.getCanvas()).toEqual(buildCanvasModel(store.getSemantic(), store.getView(), blockRegistry));
      unsubscribe();
    } finally {
      adapter.destroy();
    }
  });
});

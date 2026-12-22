import { describe, expect, it } from 'vitest';
import { semanticHash, type ModelDocument } from '@ode/contracts';
import { ModelStore, diffValues } from './modelStore';
import { makeDocument } from './mocks';

const doc = (x0 = 1): ModelDocument => makeDocument(x0) as unknown as ModelDocument;

describe('T16 模型版本：semantic / view 分别持久化、分别 diff', () => {
  it('拖动 view 只写视图段，语义哈希不变、语义段无 diff', () => {
    const store = new ModelStore();
    const first = store.save('m1', doc());
    expect(first.version).toBe(1);
    expect(first.semanticChanged).toBe(true);
    expect(first.viewChanged).toBe(true);
    expect(first.semanticHash).toBe(semanticHash(doc().semantic));

    const dragged = store.updateView('m1', { nodes: [{ id: 'i1', x: 999, y: 888 }] });
    expect(dragged.version).toBe(2);
    expect(dragged.semanticChanged).toBe(false);
    expect(dragged.viewChanged).toBe(true);
    expect(dragged.semanticHash).toBe(first.semanticHash);
    expect(dragged.diff.semantic).toEqual([]);
    expect(dragged.diff.view.length).toBeGreaterThan(0);
    expect(dragged.diff.view.every((entry) => entry.path.startsWith('/view'))).toBe(true);
    expect(dragged.diff.view.some((entry) => entry.path === '/view/nodes/0/x')).toBe(true);

    // 分段存储：语义段逐版本相同，视图段各自独立
    expect(store.getSemantic('m1', 1)).toEqual(store.getSemantic('m1', 2));
    expect(store.getView('m1', 1)).not.toEqual(store.getView('m1', 2));
    const between = store.diffVersions('m1', 1, 2);
    expect(between.semantic).toEqual([]);
    expect(between.view.length).toBeGreaterThan(0);
  });

  it('语义变更产生语义 diff，视图 diff 为空', () => {
    const store = new ModelStore();
    store.save('m1', doc(1));
    const changed = store.save('m1', doc(2));
    expect(changed.semanticChanged).toBe(true);
    expect(changed.semanticHash).not.toBe(store.listVersions('m1')[0].semanticHash);
    expect(changed.diff.semantic.some((entry) => entry.path.startsWith('/semantic'))).toBe(true);
    expect(changed.diff.view).toEqual([]);
    expect(store.diffVersions('m1', 1, 2).view).toEqual([]);
  });

  it('删除整段 view 仍保留语义段，语义哈希不变', () => {
    const store = new ModelStore();
    const first = store.save('m1', doc());
    const removed = store.updateView('m1', undefined);
    expect(removed.semanticHash).toBe(first.semanticHash);
    expect(removed.viewChanged).toBe(true);
    expect(removed.diff.semantic).toEqual([]);
    expect(store.getView('m1')).toBeUndefined();
    expect(store.getDocument('m1')?.view).toBeUndefined();
    expect(store.getDocument('m1')?.semantic).toEqual(doc().semantic);
  });

  it('版本存取与 needsCompile / markCompiled', () => {
    const store = new ModelStore();
    store.save('m1', doc(1));
    store.updateView('m1', { nodes: [{ id: 'i1', x: 1, y: 2 }] });
    store.save('m1', doc(3));
    expect(store.listVersions('m1').map((v) => v.version)).toEqual([1, 2, 3]);
    expect(store.getDocument('m1', 1)?.view).toEqual({ nodes: [{ id: 'i1', x: 10, y: 20 }] });
    expect(store.needsCompile('m1')).toBe(true);
    const hash = store.currentSemanticHash('m1') as string;
    expect(store.semanticByHash('m1', hash)).toEqual(store.getSemantic('m1'));
    store.markCompiled('m1', hash);
    expect(store.needsCompile('m1')).toBe(false);
  });

  it('diffValues 输出 JSON Pointer 与 add/remove/replace', () => {
    expect(diffValues({ a: 1 }, { a: 2 }, '/semantic')).toEqual([
      { op: 'replace', path: '/semantic/a', before: 1, after: 2 },
    ]);
    expect(diffValues(undefined, { a: 1 }, '/view')).toEqual([
      { op: 'add', path: '/view', after: { a: 1 } },
    ]);
    expect(diffValues({ a: 1 }, undefined, '/view')).toEqual([
      { op: 'remove', path: '/view', before: { a: 1 } },
    ]);
  });
});

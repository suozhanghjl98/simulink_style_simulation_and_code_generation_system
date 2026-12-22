/**
 * T18 自检（只用 mock 模型文档与 mock ComputePlan，不 import 同波次其他卡实现）。
 * 覆盖：三类命令分流、整条 Command 撤销/重做、纯视图命令哈希与编译产物不变、
 * 随机几何扰动下语义哈希稳定、选中/运行/波形独立 store。
 */
import { describe, expect, it } from 'vitest';
import type { Command, ComputePlan, ModelDocument } from '@ode/contracts';
import { canonicalJson, semanticHash } from './contracts';
import { createAppStore, getAppStore, resetAppStore } from './appStore';
import {
  createRuntimeStore,
  createSelectionStore,
  createWaveformStore,
  runtimeStore,
  selectionStore,
  waveformStore,
} from './ephemeralStore';
import * as storeApi from './index';

function mockDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mock-model',
    name: 'mock',
    semantic: {
      blocks: [
        { id: 'b1', type: 'Integrator', params: { x0: 0 } },
        { id: 'b2', type: 'Compute', params: { body: 'y = u * 2' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'u' } },
      ],
      boundaries: { inputs: [{ name: 'u0', type: 'real' }], constants: { k: 2 } },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 }, probes: [] },
    },
    view: {
      nodes: [
        { id: 'b1', x: 10, y: 20 },
        { id: 'b2', x: 100, y: 200 },
      ],
      edges: [{ id: 'l1', points: [[1, 2], [3, 4]] }],
      annotations: [],
    },
  };
}

/** mock 编译器产物：ComputePlan 契约形状，无 eval（不可序列化项） */
function mockPlan(): ComputePlan {
  return {
    partition: 'continuous',
    period: 'continuous',
    rateGroups: [],
    flow: { unrolled: true, warnings: [] },
    sources: [{ slot: 0, kind: 'input', id: 'u0', name: 'u0' }],
    nodes: [{ id: 'n0', op: 'mul', in: ['const.k', 0], out: 1 }],
    slots: 2,
    outputs: [{ name: 'y', slot: 1 }],
    sinks: [],
    constants: { k: 2 },
  };
}

/** mock 编译入口：只读 semantic，绝不读 view；产物由语义唯一决定 */
function compileMock(doc: ModelDocument): ComputePlan {
  return { ...mockPlan(), constants: { ...doc.semantic.boundaries.constants } };
}

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 0x100000000;
  };
}

describe('Command.target 三类分流', () => {
  it('semantic 命令只写语义段，重算哈希并标记需编译，ComputePlan 失效', () => {
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const semantic0 = store.getSemantic();
    const view0 = store.getView();
    expect(hash0).toBe(semanticHash(mockDocument().semantic));
    const plan = mockPlan();
    store.markCompiled(plan);
    expect(store.needsCompile()).toBe(false);

    store.dispatch({ kind: 'set-param', target: 'semantic', payload: { id: 'b1', key: 'x0', value: 1 } });

    expect(store.getSemantic().blocks[0].params.x0).toBe(1);
    expect(store.getSemantic()).not.toBe(semantic0);
    expect(store.getView()).toBe(view0);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.getSemanticHash()).toBe(semanticHash(store.getSemantic()));
    expect(store.needsCompile()).toBe(true);
    expect(store.getComputePlan()).toBeUndefined();
  });

  it('view 命令只写视图段：哈希、需编译标记、ComputePlan 均不变', () => {
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const semantic0 = store.getSemantic();
    const plan = mockPlan();
    store.markCompiled(plan);
    const planBefore = compileMock(store.getDocument());

    store.dispatch({ kind: 'move-node', target: 'view', payload: { id: 'b1', x: 55, y: 66, w: 80 } });

    expect(store.getView()?.nodes?.[0]).toMatchObject({ x: 55, y: 66, w: 80 });
    expect(store.getSemantic()).toBe(semantic0);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);
    expect(canonicalJson(compileMock(store.getDocument()))).toBe(
      canonicalJson(planBefore),
    );
  });

  it('both 命令两段都写，且一次 undo 整条回滚、redo 整条重放', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    const plan = mockPlan();
    store.markCompiled(plan);
    store.dispatch({
      kind: 'add-block',
      target: 'both',
      payload: { block: { id: 'b3', type: 'Compute', params: { body: 'y = u' } }, node: { id: 'b3', x: 300, y: 400 } },
    });

    expect(store.getSemantic().blocks).toHaveLength(3);
    expect(store.getView()?.nodes).toHaveLength(3);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.needsCompile()).toBe(true);
    expect(store.getComputePlan()).toBeUndefined();
    const after = structuredClone(store.getDocument());
    const hashAfter = store.getSemanticHash();

    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);
    expect(store.getHistory().undo).toHaveLength(0);
    expect(store.getHistory().redo).toHaveLength(1);

    store.redo();
    expect(store.getDocument()).toEqual(after);
    expect(store.getSemanticHash()).toBe(hashAfter);
    expect(store.needsCompile()).toBe(true);
  });

  it('同一 kind 按 target 分别写 semantic / view / 两段，patches 前缀合规', () => {
    const payload = {
      block: { id: 'b3', type: 'Compute', params: { body: 'y = u' } },
      node: { id: 'b3', x: 300, y: 400 },
    };
    const semanticOnly = createAppStore(mockDocument());
    const hash0 = semanticOnly.getSemanticHash();
    semanticOnly.dispatch({ kind: 'add-block', target: 'semantic', payload });
    expect(semanticOnly.getSemantic().blocks).toHaveLength(3);
    expect(semanticOnly.getView()?.nodes).toHaveLength(2);
    expect(semanticOnly.getSemanticHash()).not.toBe(hash0);
    const entryS = semanticOnly.getHistory().undo[0];
    expect(entryS.patches.every((p) => p.path[0] === 'semantic')).toBe(true);

    const viewOnly = createAppStore(mockDocument());
    viewOnly.markCompiled(mockPlan());
    viewOnly.dispatch({ kind: 'add-block', target: 'view', payload });
    expect(viewOnly.getSemantic().blocks).toHaveLength(2);
    expect(viewOnly.getView()?.nodes).toHaveLength(3);
    expect(viewOnly.getSemanticHash()).toBe(hash0);
    expect(viewOnly.needsCompile()).toBe(false);
    expect(viewOnly.getHistory().undo[0].patches.every((p) => p.path[0] === 'view')).toBe(true);

    const both = createAppStore(mockDocument());
    both.dispatch({ kind: 'add-block', target: 'both', payload });
    expect(both.getSemantic().blocks).toHaveLength(3);
    expect(both.getView()?.nodes).toHaveLength(3);
    const roots = new Set(both.getHistory().undo[0].patches.map((p) => String(p.path[0])));
    expect([...roots].sort()).toEqual(['semantic', 'view']);
  });

  it('越界写入被拒绝，文档与哈希保持不变', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    const bad = { kind: 'move-node', target: 'semantic', payload: { id: 'b1', x: 1 } } as Command;
    expect(() => store.dispatch(bad)).toThrow(/illegally writes/);
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getHistory().undo).toHaveLength(0);
  });
});

describe('Immer patches Command 栈', () => {
  it('混合 semantic / view / both 命令逐条整条回滚', () => {
    const store = createAppStore(mockDocument());
    const snapshots: ModelDocument[] = [structuredClone(store.getDocument())];
    const cmds: Command[] = [
      { kind: 'set-probe', target: 'semantic', payload: { probe: { name: 'y', signal: 'y', enabled: true } } },
      { kind: 'move-node', target: 'view', payload: { nodes: [{ id: 'b2', x: 321, y: 123 }] } },
      {
        kind: 'connect',
        target: 'both',
        payload: {
          line: { id: 'l2', from: { block: 'b2', port: 'y' }, to: { block: 'b1', port: 'dx' } },
          edge: { id: 'l2', points: [[5, 6]] },
        },
      },
      { kind: 'set-param', target: 'semantic', payload: { id: 'b2', params: { body: 'y = u + 1' } } },
    ];
    for (const cmd of cmds) {
      store.dispatch(cmd);
      snapshots.push(structuredClone(store.getDocument()));
    }
    expect(store.getHistory().undo).toHaveLength(cmds.length);
    for (let i = cmds.length - 1; i >= 0; i -= 1) {
      store.undo();
      expect(store.getDocument()).toEqual(snapshots[i]);
    }
    expect(store.getSemanticHash()).toBe(semanticHash(mockDocument().semantic));
    expect(store.getHistory().redo).toHaveLength(cmds.length);
    for (let i = 1; i <= cmds.length; i += 1) {
      store.redo();
      expect(store.getDocument()).toEqual(snapshots[i]);
    }
  });

  it('新 dispatch 清空 redo 栈；maxHistory 生效', () => {
    const store = createAppStore(mockDocument(), { maxHistory: 3 });
    const move = (x: number): Command => ({ kind: 'move-node', target: 'view', payload: { id: 'b1', x } });
    store.dispatch(move(1));
    store.dispatch(move(2));
    store.undo();
    expect(store.getHistory().redo).toHaveLength(1);
    store.dispatch(move(3));
    expect(store.getHistory().redo).toHaveLength(0);
    store.dispatch(move(4));
    store.dispatch(move(5));
    expect(store.getHistory().undo).toHaveLength(3);
  });

  it('subscribe 收到 document 与 Command；undo/redo 亦通知', () => {
    const store = createAppStore(mockDocument());
    const seen: Array<{ doc: ModelDocument; kind?: string }> = [];
    const off = store.subscribe((doc, cmd) => seen.push({ doc, kind: cmd?.kind }));
    store.dispatch({ kind: 'move-node', target: 'view', payload: { id: 'b1', x: 7 } });
    store.undo();
    store.redo();
    off();
    store.dispatch({ kind: 'move-node', target: 'view', payload: { id: 'b1', x: 8 } });
    expect(seen.map((s) => s.kind)).toEqual(['move-node', 'undo', 'redo']);
    expect(seen[0].doc.view?.nodes?.[0].x).toBe(7);
  });
});

describe('选中态 / 运行态 / 波形独立 store', () => {
  it('select 命令不写 ModelDocument.view、不进 Command 栈', () => {
    const selection = createSelectionStore();
    const store = createAppStore(mockDocument(), { selectionStore: selection });
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    store.dispatch({ kind: 'select', target: 'view', payload: { ids: ['b1', 'b2'] } });
    expect(selection.getState().selectedIds).toEqual(['b1', 'b2']);
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getHistory().undo).toHaveLength(0);
    selection.getState().toggle('b1');
    selection.getState().focus('b2', { start: 1, end: 3 });
    expect(selection.getState().selectedIds).toEqual(['b2']);
    expect(selection.getState().focusOffset).toEqual({ start: 1, end: 3 });
    expect(store.getView()).toEqual(before.view);
  });

  it('运行态与波形数据只存在独立 store', () => {
    const runtime = createRuntimeStore();
    const waveform = createWaveformStore();
    const store = createAppStore(mockDocument());
    runtime.getState().setStatus('running');
    runtime.getState().setHandle('h1', store.getSemanticHash());
    runtime.getState().setProgress(0.5, 50);
    runtime.getState().setDiagnostics([{ code: 'E_RATE', severity: 'error', message: 'x', path: '/semantic/config/solver/h' }]);
    waveform.getState().append('y', [1, 2], [0, 0.01]);
    expect(runtime.getState().status).toBe('running');
    expect(waveform.getState().series.y.values).toEqual([1, 2]);
    expect(store.getDocument().view).toEqual(mockDocument().view);
    expect(canonicalJson(store.getView())).toBe(canonicalJson(mockDocument().view));
  });

  it('导出单例与工厂接口符合冻结 AppStore 签名', () => {
    const singleton = getAppStore();
    expect(getAppStore()).toBe(singleton);
    for (const method of [
      'getDocument', 'getSemantic', 'getView', 'dispatch', 'undo', 'redo',
      'subscribe', 'getSemanticHash', 'needsCompile',
    ]) {
      expect(typeof (singleton as unknown as Record<string, unknown>)[method]).toBe('function');
    }
    resetAppStore(mockDocument());
    expect(getAppStore()).toBe(singleton);
    expect(singleton.getDocument().id).toBe('mock-model');
    for (const key of ['createAppStore', 'getAppStore', 'selectionStore', 'runtimeStore', 'waveformStore', 'useModelDocument']) {
      expect(key in storeApi).toBe(true);
    }
  });
});

describe('随机几何扰动属性测试：语义哈希稳定', () => {
  it('120 次随机 view 扰动后哈希 / 语义段 / 编译产物不变，全量撤销后视图复原', () => {
    const random = seededRandom(20261222);
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const semantic0 = store.getSemantic();
    const view0 = structuredClone(store.getView());
    const plan = mockPlan();
    store.markCompiled(plan);
    const planJson = canonicalJson(compileMock(store.getDocument()));
    const id = () => (random() < 0.5 ? 'b1' : 'b2');

    for (let i = 0; i < 120; i += 1) {
      if (i % 7 === 0) {
        store.dispatch({
          kind: 'geometry-noise',
          target: 'view',
          payload: {
            viewPatch: {
              annotations: [{ id: `a${i}`, x: random() * 1000, y: random() * 1000, text: 'noise' }],
              edges: [{ id: 'l1', points: [[random() * 100, random() * 100]] }],
            },
          },
        });
      } else {
        store.dispatch({
          kind: 'move-node',
          target: 'view',
          payload: {
            id: id(),
            x: random() * 1000,
            y: random() * 1000,
            w: 20 + random() * 200,
            h: 20 + random() * 200,
          },
        });
      }
      expect(store.getSemanticHash()).toBe(hash0);
      expect(store.getSemantic()).toBe(semantic0);
      expect(store.needsCompile()).toBe(false);
      expect(store.getComputePlan()).toBe(plan);
      expect(canonicalJson(compileMock(store.getDocument()))).toBe(planJson);
    }
    expect(store.getSemanticHash()).toBe(semanticHash(mockDocument().semantic));
    for (let i = 0; i < 120; i += 1) store.undo();
    expect(store.getView()).toEqual(view0);
    expect(store.getDocument()).toEqual(mockDocument());
    expect(store.getSemanticHash()).toBe(hash0);
  });

  it('删除整段 view 仍不改变语义哈希（headless 口径）', () => {
    const doc = mockDocument();
    const withoutView: ModelDocument = { ...doc, view: undefined };
    expect(semanticHash(withoutView.semantic)).toBe(semanticHash(doc.semantic));
    const store = createAppStore(withoutView);
    expect(store.getSemanticHash()).toBe(semanticHash(doc.semantic));
    store.dispatch({ kind: 'move-node', target: 'view', payload: { id: 'b1', x: 1 } });
    // 无节点可移动时 recipe 仍创建 view 段，但不触碰 semantic
    expect(store.getSemanticHash()).toBe(semanticHash(doc.semantic));
    expect(store.getSemantic()).toEqual(doc.semantic);
  });

  it('与注入的 hash 函数协同', () => {
    let calls = 0;
    const store = createAppStore(mockDocument(), {
      hash: (semantic) => {
        calls += 1;
        return semanticHash(semantic);
      },
    });
    const baseline = calls;
    store.dispatch({ kind: 'move-node', target: 'view', payload: { id: 'b1', x: 42 } });
    expect(calls).toBe(baseline);
    store.dispatch({ kind: 'set-param', target: 'semantic', payload: { id: 'b1', key: 'x0', value: 3 } });
    expect(calls).toBe(baseline + 1);
  });
});

/**
 * T18 自检（只用 mock 模型文档与 mock ComputePlan，不 import 同波次其他卡实现）。
 * 覆盖：三类命令分流、整条 Command 撤销/重做、纯视图命令哈希与编译产物不变、
 * 随机几何扰动下语义哈希稳定、选中/运行/波形独立 store。
 */
import { describe, expect, it } from 'vitest';
import type { Command, ComputePlan, ModelDocument, SubsystemDef } from '@ode/contracts';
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

describe('全局参数命令 set-parameters', () => {
  it('整表写入 semantic.parameters：仅写语义段、重算哈希、标记需编译；payload 深拷贝', () => {
    const store = createAppStore(mockDocument());
    const view0 = store.getView();
    const hash0 = store.getSemanticHash();
    const parameters = {
      kp: { value: 2.5, type: 'float64' as const, tunable: true },
      n: { value: 3, type: 'int32' as const },
    };
    store.dispatch({ kind: 'set-parameters', target: 'semantic', payload: { parameters } });

    expect(store.getSemantic().parameters).toEqual(parameters);
    expect(store.getView()).toBe(view0);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.getSemanticHash()).toBe(semanticHash(store.getSemantic()));
    expect(store.needsCompile()).toBe(true);
    const entry = store.getHistory().undo[0];
    expect(entry.cmd.kind).toBe('set-parameters');
    expect(entry.patches.every((patch) => patch.path[0] === 'semantic')).toBe(true);
    // 不共享引用：外部修改载荷不影响已写入语义
    parameters.kp.value = 99;
    expect(store.getSemantic().parameters?.kp?.value).toBe(2.5);
  });

  it('新增/编辑/删除各为一条独立命令：逐条撤销/重做整表还原，空表删除字段', () => {
    const base = mockDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: { ...base.semantic, parameters: { k: { value: 1, type: 'int32' } } },
    };
    const store = createAppStore(initial);
    const snapshots: ModelDocument[] = [structuredClone(store.getDocument())];
    const cmds: Command[] = [
      {
        kind: 'set-parameters',
        target: 'semantic',
        payload: {
          parameters: {
            k: { value: 1, type: 'int32' },
            Ts: { value: 0.02, type: 'float64' },
          },
        },
      },
      {
        kind: 'set-parameters',
        target: 'semantic',
        payload: {
          parameters: {
            k: { value: 1, type: 'int32', tunable: true },
            Ts: { value: 0.05, type: 'defaultFloat' },
          },
        },
      },
      {
        kind: 'set-parameters',
        target: 'semantic',
        payload: { parameters: { Ts: { value: 0.05, type: 'defaultFloat' } } },
      },
      { kind: 'set-parameters', target: 'semantic', payload: { parameters: {} } },
    ];
    for (const cmd of cmds) {
      store.dispatch(cmd);
      snapshots.push(structuredClone(store.getDocument()));
    }
    expect(store.getHistory().undo).toHaveLength(cmds.length);
    // 最后一条空表命令删除 semantic.parameters 字段，模型保持干净
    expect(store.getSemantic().parameters).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(store.getSemantic(), 'parameters')).toBe(false);
    expect(store.getDocument().semantic.parameters).toBeUndefined();

    for (let i = cmds.length - 1; i >= 0; i -= 1) {
      store.undo();
      expect(store.getDocument()).toEqual(snapshots[i]);
    }
    expect(store.getSemantic().parameters).toEqual({ k: { value: 1, type: 'int32' } });
    expect(store.getHistory().redo).toHaveLength(cmds.length);
    for (let i = 1; i <= cmds.length; i += 1) {
      store.redo();
      expect(store.getDocument()).toEqual(snapshots[i]);
    }
    expect(store.getSemantic().parameters).toBeUndefined();
  });

  it('target=view 的 set-parameters 被拒绝且不产生历史', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    expect(() =>
      store.dispatch({
        kind: 'set-parameters',
        target: 'view',
        payload: { parameters: { k: { value: 1, type: 'int32' } } },
      }),
    ).toThrow(/illegally writes "semantic"/);
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(0);
  });

  it('无既有参数时的空表命令为 no-op：不产生历史、不写字段', () => {
    const store = createAppStore(mockDocument());
    store.dispatch({ kind: 'set-parameters', target: 'semantic', payload: { parameters: {} } });
    expect(store.getHistory().undo).toHaveLength(0);
    expect(store.getSemantic().parameters).toBeUndefined();
  });
});

describe('代码生成配置命令 set-codegen-config', () => {
  it('写入 targets / 默认类型：仅写语义、重算哈希、可逐条撤销重做', () => {
    const store = createAppStore(mockDocument());
    const view0 = store.getView();
    const hash0 = store.getSemanticHash();
    store.dispatch({
      kind: 'set-codegen-config',
      target: 'semantic',
      payload: {
        config: { targets: ['Subsystem-1'], defaultInt: 'int16', defaultFloat: 'float32' },
      },
    });
    expect(store.getSemantic().config.codegen).toEqual({
      targets: ['Subsystem-1'],
      defaultInt: 'int16',
      defaultFloat: 'float32',
    });
    expect(store.getView()).toBe(view0);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.needsCompile()).toBe(true);
    expect(store.getHistory().undo[0]?.patches.every((patch) => patch.path[0] === 'semantic')).toBe(true);

    // 局部 patch 合并：仅改默认浮点类型，保留目标与默认整数类型
    store.dispatch({
      kind: 'set-codegen-config',
      target: 'semantic',
      payload: { config: { defaultFloat: 'float64' } },
    });
    expect(store.getSemantic().config.codegen).toEqual({
      targets: ['Subsystem-1'],
      defaultInt: 'int16',
      defaultFloat: 'float64',
    });

    store.undo();
    expect(store.getSemantic().config.codegen?.defaultFloat).toBe('float32');
    store.redo();
    expect(store.getSemantic().config.codegen?.defaultFloat).toBe('float64');
  });

  it('清空目标写入空数组，target=view 被拒绝且不产生历史', () => {
    const store = createAppStore(mockDocument());
    store.dispatch({
      kind: 'set-codegen-config',
      target: 'semantic',
      payload: { config: { targets: ['Subsystem-1', ''] } },
    });
    expect(store.getSemantic().config.codegen?.targets).toEqual(['Subsystem-1']);
    store.dispatch({
      kind: 'set-codegen-config',
      target: 'semantic',
      payload: { config: { targets: [] } },
    });
    expect(store.getSemantic().config.codegen?.targets).toEqual([]);

    const before = structuredClone(store.getDocument());
    const undoCount = store.getHistory().undo.length;
    expect(() =>
      store.dispatch({
        kind: 'set-codegen-config',
        target: 'view',
        payload: { config: { targets: ['Subsystem-1'] } },
      }),
    ).toThrow(/illegally writes "semantic"/);
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(undoCount);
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

  it('select 命令同时保留节点与连线选中集合，不写 ModelDocument', () => {
    const selection = createSelectionStore();
    const store = createAppStore(mockDocument(), { selectionStore: selection });
    const before = structuredClone(store.getDocument());
    store.dispatch({ kind: 'select', target: 'view', payload: { ids: [], edgeIds: ['e1', 'e2'] } });
    expect(selection.getState().selectedIds).toEqual([]);
    expect(selection.getState().selectedEdgeIds).toEqual(['e1', 'e2']);
    store.dispatch({ kind: 'select', target: 'view', payload: { ids: ['b1'], edgeIds: [] } });
    expect(selection.getState().selectedIds).toEqual(['b1']);
    expect(selection.getState().selectedEdgeIds).toEqual([]);
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(0);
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

describe('拖拽一次撤销：move-node coalesce 历史合并', () => {
  const moveCmd = (
    x: number,
    y: number,
    coalesce?: string,
    ids: readonly string[] = ['b1'],
  ): Command => ({
    kind: 'move-node',
    target: 'view',
    payload: {
      nodes: ids.map((id) => ({ id, x, y })),
      ...(coalesce !== undefined ? { coalesce } : {}),
    },
  });

  it('同 token 连续 move-node 合并为 1 条历史：undo 回原始、redo 回最新', () => {
    const store = createAppStore(mockDocument());
    const original = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    const plan = mockPlan();
    store.markCompiled(plan);

    store.dispatch(moveCmd(20, 30, 'drag-1'));
    store.dispatch(moveCmd(40, 50, 'drag-1'));
    store.dispatch(moveCmd(60, 70, 'drag-1'));

    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getHistory().undo[0].cmd).toMatchObject({ kind: 'move-node', target: 'view' });
    expect(store.getHistory().undo[0].cmd.payload).toMatchObject({ coalesce: 'drag-1' });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toMatchObject({ x: 60, y: 70 });
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);

    store.undo();
    expect(store.getHistory().undo).toHaveLength(0);
    expect(store.getHistory().redo).toHaveLength(1);
    expect(store.getDocument()).toEqual(original);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);

    store.redo();
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getHistory().redo).toHaveLength(0);
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toMatchObject({ x: 60, y: 70 });
    expect(store.getSemanticHash()).toBe(hash0);
  });

  it('多节点同拖：patches 顺序回滚/重放每个节点', () => {
    const store = createAppStore(mockDocument());
    const original = structuredClone(store.getDocument());
    store.dispatch(moveCmd(20, 30, 'drag-2', ['b1', 'b2']));
    store.dispatch(moveCmd(50, 60, 'drag-2', ['b1', 'b2']));
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getView()!.nodes).toMatchObject([
      { id: 'b1', x: 50, y: 60 },
      { id: 'b2', x: 50, y: 60 },
    ]);
    store.undo();
    expect(store.getDocument()).toEqual(original);
    store.redo();
    expect(store.getView()!.nodes).toMatchObject([
      { id: 'b1', x: 50, y: 60 },
      { id: 'b2', x: 50, y: 60 },
    ]);
  });

  it('不同 token / 中间插入其它命令 / 节点集合不同 / 无 coalesce 均不合并', () => {
    // 不同 token
    const tokenA = createAppStore(mockDocument());
    tokenA.dispatch(moveCmd(1, 1, 'drag-1'));
    tokenA.dispatch(moveCmd(2, 2, 'drag-2'));
    expect(tokenA.getHistory().undo).toHaveLength(2);

    // 中间插入其它命令
    const interleaved = createAppStore(mockDocument());
    interleaved.dispatch(moveCmd(1, 1, 'drag-1'));
    interleaved.dispatch({
      kind: 'set-param',
      target: 'semantic',
      payload: { id: 'b1', key: 'x0', value: 5 },
    });
    interleaved.dispatch(moveCmd(2, 2, 'drag-1'));
    expect(interleaved.getHistory().undo).toHaveLength(3);
    expect(interleaved.getHistory().undo[2].cmd.kind).toBe('move-node');

    // 节点 id 集合不同
    const ids = createAppStore(mockDocument());
    ids.dispatch(moveCmd(1, 1, 'drag-1', ['b1']));
    ids.dispatch(moveCmd(2, 2, 'drag-1', ['b1', 'b2']));
    expect(ids.getHistory().undo).toHaveLength(2);

    // 无 coalesce：每条 move-node 仍各占一条历史
    const plain = createAppStore(mockDocument());
    plain.dispatch(moveCmd(1, 1));
    plain.dispatch(moveCmd(2, 2));
    expect(plain.getHistory().undo).toHaveLength(2);
    plain.undo();
    expect(plain.getView()!.nodes!.find((n) => n.id === 'b1')).toMatchObject({ x: 1, y: 1 });
  });
});

describe('视图命令：set-label 与 connect upsert', () => {
  it('set-label 改标签/清空回退：只写 view，语义哈希不变，undo/redo 恢复', () => {
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const semantic0 = store.getSemantic();
    const before = structuredClone(store.getDocument());
    const plan = mockPlan();
    store.markCompiled(plan);

    store.dispatch({ kind: 'set-label', target: 'view', payload: { id: 'b1', label: '增益块' } });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toEqual({
      id: 'b1',
      x: 10,
      y: 20,
      label: '增益块',
    });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b2')).toEqual({ id: 'b2', x: 100, y: 200 });
    expect(store.getSemantic()).toBe(semantic0);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getHistory().undo[0].patches.every((p) => p.path[0] === 'view')).toBe(true);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')!.label).toBe('增益块');

    // 空白 / 空字符串 → 删除 label（selector 回退 block.id）
    store.dispatch({ kind: 'set-label', target: 'view', payload: { id: 'b1', label: '   ' } });
    const cleared = store.getView()!.nodes!.find((n) => n.id === 'b1')!;
    expect('label' in cleared).toBe(false);
    expect(cleared).toEqual({ id: 'b1', x: 10, y: 20 });
    store.undo();
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')!.label).toBe('增益块');
    store.dispatch({ kind: 'set-label', target: 'view', payload: { id: 'b1', label: '' } });
    expect('label' in store.getView()!.nodes!.find((n) => n.id === 'b1')!).toBe(false);

    // 找不到节点 / 对无 label 节点置空白：无 patch，不新增历史
    const historyLength = store.getHistory().undo.length;
    store.dispatch({ kind: 'set-label', target: 'view', payload: { id: 'ghost', label: 'x' } });
    store.dispatch({ kind: 'set-label', target: 'view', payload: { id: 'b1', label: '  ' } });
    expect(store.getHistory().undo).toHaveLength(historyLength);
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toEqual({ id: 'b1', x: 10, y: 20 });

    // target=both 合法但仍不触碰语义与坐标
    store.dispatch({ kind: 'set-label', target: 'both', payload: { id: 'b2', label: '计算' } });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b2')).toEqual({
      id: 'b2',
      x: 100,
      y: 200,
      label: '计算',
    });
    expect(store.getSemantic()).toBe(semantic0);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
  });

  it('set-port-labels 只写 view，undo/redo 恢复，target=semantic 被拒绝', () => {
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const semantic0 = store.getSemantic();
    const before = structuredClone(store.getDocument());
    const plan = mockPlan();
    store.markCompiled(plan);

    store.dispatch({
      kind: 'set-port-labels',
      target: 'view',
      payload: { id: 'b1', visible: true },
    });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toEqual({
      id: 'b1',
      x: 10,
      y: 20,
      portLabelsVisible: true,
    });
    expect(store.getSemantic()).toBe(semantic0);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.needsCompile()).toBe(false);
    expect(store.getComputePlan()).toBe(plan);
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getHistory().undo[0].patches.every((p) => p.path[0] === 'view')).toBe(true);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')!.portLabelsVisible).toBe(true);

    // 同值写入不产生新历史；找不到节点也不产生历史
    const historyLength = store.getHistory().undo.length;
    store.dispatch({
      kind: 'set-port-labels',
      target: 'view',
      payload: { id: 'b1', visible: true },
    });
    store.dispatch({
      kind: 'set-port-labels',
      target: 'view',
      payload: { id: 'ghost', visible: false },
    });
    expect(store.getHistory().undo).toHaveLength(historyLength);

    expect(() =>
      store.dispatch({
        kind: 'set-port-labels',
        target: 'semantic',
        payload: { id: 'b1', visible: false },
      }),
    ).toThrow(/illegally writes/);
    expect(store.getSemanticHash()).toBe(hash0);
  });

  it('set-appearance 只写 view、规范化颜色、清除恢复缺省，undo/redo 恢复，target=semantic 被拒绝', () => {
    const store = createAppStore(mockDocument());
    const hash0 = store.getSemanticHash();
    const before = structuredClone(store.getDocument());

    store.dispatch({
      kind: 'set-appearance',
      target: 'view',
      payload: { id: 'b1', appearance: { background: '#ABCDEF', border: '#123', text: 'bad' } },
    });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toEqual({
      id: 'b1',
      x: 10,
      y: 20,
      appearance: { background: '#abcdef', border: '#112233' },
    });
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getHistory().undo[0].patches.every((p) => p.path[0] === 'view')).toBe(true);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')!.appearance).toEqual({
      background: '#abcdef',
      border: '#112233',
    });

    // 传 null / 空对象清除自定义外观；非法节点无操作
    store.dispatch({ kind: 'set-appearance', target: 'view', payload: { id: 'b1', appearance: null } });
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')!.appearance).toBeUndefined();
    const historyLength = store.getHistory().undo.length;
    store.dispatch({ kind: 'set-appearance', target: 'view', payload: { id: 'ghost', appearance: {} } });
    expect(store.getHistory().undo).toHaveLength(historyLength);

    expect(() =>
      store.dispatch({
        kind: 'set-appearance',
        target: 'semantic',
        payload: { id: 'b1', appearance: { background: '#ffffff' } },
      }),
    ).toThrow(/illegally writes/);
  });

  it('set-label 的 target 只能为 view/both：semantic 被拒绝且不提交', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    expect(() =>
      store.dispatch({ kind: 'set-label', target: 'semantic', payload: { id: 'b1', label: 'x' } }),
    ).toThrow(/illegally writes/);
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getHistory().undo).toHaveLength(0);
  });

  it('connect upsert：改接更新 from/to、保留 line 其它字段、清空视图折点，undo/redo 完整', () => {
    const doc = mockDocument();
    doc.semantic.lines[0] = {
      ...doc.semantic.lines[0],
      signal: 'fb',
      type: 'real',
    };
    doc.view!.edges = [
      { id: 'l1', points: [[1, 2], [3, 4]] },
      { id: 'l-keep', points: [[9, 9]] },
    ];
    const store = createAppStore(doc);
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();

    store.dispatch({
      kind: 'connect',
      target: 'both',
      payload: {
        id: 'l1',
        line: { id: 'l1', from: { block: 'b2', port: 'y' }, to: { block: 'b1', port: 'u' } },
        edge: { id: 'l1' },
      },
    });

    expect(store.getSemantic().lines).toHaveLength(1);
    expect(store.getSemantic().lines[0]).toEqual({
      id: 'l1',
      from: { block: 'b2', port: 'y' },
      to: { block: 'b1', port: 'u' },
      signal: 'fb',
      type: 'real',
    });
    // 保持顺序、清空旧手工折点，其它边不受影响
    expect(store.getView()!.edges).toEqual([{ id: 'l1' }, { id: 'l-keep', points: [[9, 9]] }]);
    expect('points' in store.getView()!.edges![0]).toBe(false);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.getSemanticHash()).toBe(semanticHash(store.getSemantic()));

    const after = structuredClone(store.getDocument());
    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    store.redo();
    expect(store.getDocument()).toEqual(after);
    expect(store.getView()!.edges![0]).toEqual({ id: 'l1' });
  });

  it('connect upsert：新 id 仍追加；同 id 重复连线不产生第二条语义线', () => {
    const store = createAppStore(mockDocument());
    const connect = (id: string): Command => ({
      kind: 'connect',
      target: 'both',
      payload: {
        id,
        line: { id, from: { block: 'b2', port: 'y' }, to: { block: 'b2', port: 'u' } },
        edge: { id },
      },
    });
    store.dispatch(connect('l2'));
    expect(store.getSemantic().lines.map((l) => l.id)).toEqual(['l1', 'l2']);
    expect(store.getView()!.edges!.map((e) => e.id)).toEqual(['l1', 'l2']);
    // 再次 upsert 同 id：条数不变，仅更新端点
    store.dispatch(connect('l2'));
    expect(store.getSemantic().lines.map((l) => l.id)).toEqual(['l1', 'l2']);
    expect(store.getView()!.edges!.map((e) => e.id)).toEqual(['l1', 'l2']);
    expect(store.getHistory().undo).toHaveLength(2);
  });
});

describe('add-block 视图字段复制', () => {
  it('node 的 w/h/label/style/icon/collapsed 全部写入 view，undo 整条回滚', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    const cmd: Command = {
      kind: 'add-block',
      target: 'both',
      payload: {
        id: 'b9',
        block: { id: 'b9', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        node: {
          x: 300,
          y: 400,
          w: 180,
          h: 100,
          label: '副本',
          style: 'accent',
          icon: '★',
          collapsed: true,
        },
      },
    };
    store.dispatch(cmd);
    const node = store.getView()!.nodes!.find((item) => item.id === 'b9');
    expect(node).toEqual({
      id: 'b9',
      x: 300,
      y: 400,
      w: 180,
      h: 100,
      label: '副本',
      style: 'accent',
      icon: '★',
      collapsed: true,
    });
    expect(store.getSemantic().blocks.find((item) => item.id === 'b9')?.params).toEqual({
      body: 'def f(u):\n    return u',
    });
    expect(store.getHistory().undo).toHaveLength(1);
    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getView()!.nodes!.find((item) => item.id === 'b9')?.collapsed).toBe(true);
    expect(store.getView()!.nodes!.find((item) => item.id === 'b9')?.icon).toBe('★');
  });
});

describe('Compute 端口变多时自动扩大节点尺寸', () => {
  it('set-function-body（target=both）自动扩高并上移保持底边，一次撤销可复原', () => {
    const store = createAppStore(mockDocument());
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'set-function-body',
      target: 'both',
      payload: { blockId: 'b2', body: 'def f(u, v, w):\n    return u' },
    });
    const node = store.getView()!.nodes!.find((item) => item.id === 'b2')!;
    // 3 输入按 40px 间隔需要 120 高；原高 80、底边 280 保持不动 → 顶边上移到 160
    expect(node.h).toBe(120);
    expect(node.y).toBe(160);
    expect(store.getHistory().undo).toHaveLength(1);
    store.undo();
    expect(store.getDocument()).toEqual(before);
  });

  it('旧视图高度不足时 move-node 拖动把高度同步到最小需求，并按显示坐标落位', () => {
    const doc = mockDocument();
    doc.semantic.blocks.find((item) => item.id === 'b2')!.params = {
      body: 'def f(u, v, w):\n    return u',
    };
    const store = createAppStore(doc);
    store.dispatch({
      kind: 'move-node',
      target: 'view',
      payload: { nodes: [{ id: 'b2', x: 120, y: 140 }] },
    });
    const node = store.getView()!.nodes!.find((item) => item.id === 'b2')!;
    expect(node.h).toBe(120);
    expect(node.y).toBe(140);
  });
});

/* ---------------------- 多选整组：原子批量删除 / 批量复制 ---------------------- */

function groupDoc(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_group',
    name: '批量命令测试',
    semantic: {
      blocks: [
        { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
        { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
        { id: 'i1', type: 'Integrator', params: { x0: 3 } },
      ],
      lines: [
        { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' }, signal: 'sig_a', dimension: 1 },
        { id: 'l2', from: { block: 'i1', port: 'x' }, to: { block: 'c2', port: 'u' } },
        { id: 'l0', from: { block: 'c2', port: 'y' }, to: { block: 'c1', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: {
      nodes: [
        { id: 'c1', x: 40, y: 200, w: 160, h: 80, label: '主计算 c1', style: 'accent' },
        { id: 'c2', x: 480, y: 200, w: 160, h: 80 },
        { id: 'i1', x: 260, y: 200, w: 160, h: 80, icon: '∫' },
      ],
      edges: [{ id: 'l1' }, { id: 'l2' }, { id: 'l0' }],
    },
  };
}

describe('duplicate-blocks：整组复制原子命令', () => {
  it('一次写入新块/深拷贝 params/视图属性、内部连线与视图边，单步撤销重做', () => {
    const store = createAppStore(groupDoc());
    const before = structuredClone(store.getDocument());
    const hash0 = store.getSemanticHash();
    store.dispatch({
      kind: 'duplicate-blocks',
      target: 'both',
      payload: {
        blocks: [
          {
            id: 'Compute-1',
            sourceId: 'c1',
            node: { x: 40, y: 80, w: 160, h: 80, label: '主计算 Compute-1', style: 'accent' },
          },
          { id: 'Integrator-1', sourceId: 'i1', node: { x: 260, y: 80, w: 160, h: 80, icon: '∫' } },
        ],
        lines: [
          {
            id: 'line-1',
            from: { block: 'Compute-1', port: 'y' },
            to: { block: 'Integrator-1', port: 'dx/dt' },
            signal: 'sig_a',
            dimension: 1,
          },
        ],
      },
    });

    const doc = store.getDocument();
    expect(doc.semantic.blocks.map((block) => block.id)).toEqual([
      'c1',
      'c2',
      'i1',
      'Compute-1',
      'Integrator-1',
    ]);
    const source = doc.semantic.blocks.find((block) => block.id === 'c1')!;
    const dup = doc.semantic.blocks.find((block) => block.id === 'Compute-1')!;
    expect(String(dup.type)).toBe('Compute');
    expect(dup.params).toEqual(source.params);
    expect(dup.params).not.toBe(source.params);
    // 整组复制保持相对位置
    expect(doc.view?.nodes?.find((node) => node.id === 'Compute-1')).toMatchObject({
      x: 40,
      y: 80,
      w: 160,
      h: 80,
      label: '主计算 Compute-1',
      style: 'accent',
    });
    expect(doc.view?.nodes?.find((node) => node.id === 'Integrator-1')).toMatchObject({
      x: 260,
      y: 80,
      w: 160,
      h: 80,
      icon: '∫',
    });
    // 内部连线 + 视图边一并写入；外部连线不复制
    const copied = doc.semantic.lines.find((line) => line.id === 'line-1')!;
    expect(copied).toEqual({
      id: 'line-1',
      from: { block: 'Compute-1', port: 'y' },
      to: { block: 'Integrator-1', port: 'dx/dt' },
      signal: 'sig_a',
      dimension: 1,
    });
    expect(doc.semantic.lines.map((line) => line.id)).toEqual(['l1', 'l2', 'l0', 'line-1']);
    expect(doc.view?.edges?.some((edge) => edge.id === 'line-1')).toBe(true);
    expect(store.getSemanticHash()).not.toBe(hash0);
    expect(store.needsCompile()).toBe(true);

    const after = structuredClone(store.getDocument());
    const hashAfter = store.getSemanticHash();
    // 整组复制只占一步历史
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getHistory().redo).toHaveLength(0);
    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hash0);
    store.redo();
    expect(store.getDocument()).toEqual(after);
    expect(store.getSemanticHash()).toBe(hashAfter);
  });

  it('全线跳过：目标 ID 已存在、来源不存在或连线端点不是新块时不写入（不产生空 patch）', () => {
    const store = createAppStore(groupDoc());
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'duplicate-blocks',
      target: 'both',
      payload: {
        blocks: [
          { id: 'c2', sourceId: 'c1', node: { x: 40, y: 80 } },
          { id: 'Compute-9', sourceId: 'missing', node: { x: 40, y: 80 } },
        ],
        lines: [
          { id: 'line-1', from: { block: 'Compute-9', port: 'y' }, to: { block: 'Compute-1', port: 'u' } },
        ],
      },
    });
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(0);
  });

  it('Subsystem 复制品拥有独立定义树：嵌套定义/视图 ID 按新实例路径重映射，原定义保持不变，一步撤销', () => {
    const base = emptySubsystemDoc();
    const store = createAppStore(base);
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'duplicate-blocks',
      target: 'both',
      payload: {
        blocks: [{ id: 'Subsystem-1', sourceId: 'sub1', node: { x: 40, y: 200, w: 160, h: 80 } }],
        lines: [],
      },
    });
    const doc = store.getDocument();
    const copy = doc.semantic.blocks.find((block) => block.id === 'Subsystem-1')!;
    expect(String(copy.type)).toBe('Subsystem');
    expect(copy.params.definition).toBe('sub-1');
    expect(doc.view?.nodes?.some((node) => node.id === 'Subsystem-1')).toBe(true);

    // 独立定义：块/连线 ID 以新实例路径（新块 ID）重映射
    const defs = doc.semantic.subsystems ?? {};
    expect(defs['d1']).toEqual(before.semantic.subsystems?.d1);
    expect(defs['d2']).toEqual(before.semantic.subsystems?.d2);
    const cloned = defs['sub-1']!;
    expect(cloned.blocks.map((block) => `${block.id}:${String(block.type)}`)).toEqual([
      'Subsystem-1/in1:Inport',
      'Subsystem-1/g1:Integrator',
      'Subsystem-1/s:Subsystem',
      'Subsystem-1/out1:Outport',
    ]);
    expect(cloned.lines.map((line) => line.id)).toEqual([
      'Subsystem-1/dl1',
      'Subsystem-1/dl2',
    ]);
    expect(cloned.lines.find((line) => line.id === 'Subsystem-1/dl1')).toMatchObject({
      from: { block: 'Subsystem-1/in1', port: 'y' },
      to: { block: 'Subsystem-1/g1', port: 'dx/dt' },
    });
    expect(cloned.lines.find((line) => line.id === 'Subsystem-1/dl2')).toMatchObject({
      from: { block: 'Subsystem-1/g1', port: 'x' },
      to: { block: 'Subsystem-1/out1', port: 'u' },
    });
    // 嵌套定义同样复制并重映射
    expect(cloned.blocks.find((block) => block.id === 'Subsystem-1/s')?.params.definition).toBe(
      'sub-1/d2',
    );
    const nested = defs['sub-1/d2']!;
    expect(nested.blocks.map((block) => block.id)).toEqual(['Subsystem-1/s/k1']);
    // 定义视图随之复制
    const subViews = doc.view?.subsystems ?? {};
    expect(Object.keys(subViews).sort()).toEqual(['d1', 'd2', 'sub-1', 'sub-1/d2'].sort());
    expect(subViews['sub-1']?.nodes?.map((node) => node.id)).toEqual(
      cloned.blocks.map((block) => block.id),
    );
    expect(subViews['sub-1']?.edges?.map((edge) => edge.id).sort()).toEqual(
      cloned.lines.map((line) => line.id).sort(),
    );
    expect(subViews['sub-1/d2']?.nodes?.map((node) => node.id)).toEqual(['Subsystem-1/s/k1']);

    // 一次撤销全部回滚
    expect(store.getHistory().undo).toHaveLength(1);
    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getDocument()).toEqual(doc);
  });
});

describe('remove-blocks：整组删除原子命令', () => {
  it('同一 recipe 删除多个模块（含各自级联连线）与显式选中的连线，一步撤销/重做', () => {
    const store = createAppStore(groupDoc());
    const before = structuredClone(store.getDocument());
    // c1、i1 的关联连线 l1（内部）、l0（c1→c2 外部）随块删除；l2 由显式 edgeIds 删除
    store.dispatch({
      kind: 'remove-blocks',
      target: 'both',
      payload: { ids: ['c1', 'i1'], edgeIds: ['l2'] },
    });
    const doc = store.getDocument();
    expect(doc.semantic.blocks.map((block) => block.id)).toEqual(['c2']);
    expect(doc.semantic.lines).toEqual([]);
    expect(doc.view?.nodes?.map((node) => node.id)).toEqual(['c2']);
    expect(doc.view?.edges ?? []).toEqual([]);
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.needsCompile()).toBe(true);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().redo).toHaveLength(1);
    store.redo();
    expect(store.getDocument()).toEqual(doc);
  });

  it('仅显式选中连线：只删对应连线，不触碰模块；重复/不存在的 id 静默忽略', () => {
    const store = createAppStore(groupDoc());
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'remove-blocks',
      target: 'both',
      payload: { ids: ['missing'], edgeIds: ['l0', 'l0', 'no-such-edge'] },
    });
    const doc = store.getDocument();
    expect(doc.semantic.blocks).toHaveLength(3);
    expect(doc.semantic.lines.map((line) => line.id)).toEqual(['l1', 'l2']);
    expect(doc.view?.edges?.map((edge) => edge.id)).toEqual(['l1', 'l2']);
    expect(doc.view?.nodes).toHaveLength(3);
    store.undo();
    expect(store.getDocument()).toEqual(before);
  });

  it('删除 Subsystem 实例：定义树与定义视图一并删除，一次撤销完整恢复', () => {
    const base = emptySubsystemDoc();
    const store = createAppStore(base);
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'remove-blocks',
      target: 'both',
      payload: { ids: ['sub1'], edgeIds: [] },
    });
    const doc = store.getDocument();
    expect(doc.semantic.blocks.some((block) => block.id === 'sub1')).toBe(false);
    // 嵌套定义闭包 d1、d2 全部移除
    expect(doc.semantic.subsystems ?? {}).toEqual({});
    expect(doc.view?.subsystems ?? {}).toEqual({});
    expect(doc.semantic.lines.map((line) => line.id)).toEqual(['r1']);
    store.undo();
    expect(store.getDocument()).toEqual(before);
  });
});

/** 含两层嵌套定义的文档：sub1 → d1（含 s → d2），根上另有 c2/k1 两个模块 */
function emptySubsystemDoc(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_sub_dup',
    name: '子模块批量复制测试',
    semantic: {
      blocks: [
        { id: 'sub1', type: 'Subsystem', params: { definition: 'd1' } },
        { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [{ id: 'r1', from: { block: 'c2', port: 'y' }, to: { block: 'k1', port: 'u' } }],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      subsystems: {
        d1: {
          name: '内层',
          blocks: [
            { id: 'in1', type: 'Inport', params: { name: 'x' } },
            { id: 'g1', type: 'Integrator', params: { x0: 0 } },
            { id: 's', type: 'Subsystem', params: { definition: 'd2' } },
            { id: 'out1', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [
            { id: 'dl1', from: { block: 'in1', port: 'y' }, to: { block: 'g1', port: 'dx/dt' } },
            { id: 'dl2', from: { block: 'g1', port: 'x' }, to: { block: 'out1', port: 'u' } },
          ],
        },
        d2: {
          name: '最内层',
          blocks: [{ id: 'k1', type: 'Compute', params: { body: 'def f(u):\n    return u' } }],
          lines: [],
        },
      },
    },
    view: {
      nodes: [
        { id: 'sub1', x: 40, y: 40, w: 160, h: 80 },
        { id: 'c2', x: 320, y: 40, w: 160, h: 80 },
        { id: 'k1', x: 320, y: 200, w: 160, h: 80 },
      ],
      edges: [{ id: 'r1' }],
      subsystems: {
        d1: {
          nodes: [
            { id: 'in1', x: 0, y: 45, w: 120, h: 30 },
            { id: 'g1', x: 200, y: 20, w: 160, h: 80 },
            { id: 's', x: 400, y: 20, w: 160, h: 80 },
            { id: 'out1', x: 600, y: 45, w: 120, h: 30 },
          ],
          edges: [{ id: 'dl1' }, { id: 'dl2' }],
          annotations: [],
        },
        d2: { nodes: [{ id: 'k1', x: 0, y: 20, w: 160, h: 80 }], edges: [], annotations: [] },
      },
    },
  };
}

describe('insert-library-asset：模型库子模块放置原子命令', () => {
  const assetDef = {
    name: '资产子模块',
    blocks: [
      { id: 'in1', type: 'Inport', params: { name: 'x' } },
      { id: 'gain', type: 'Compute', params: { body: 'def f(u):\n    return u * 2' } },
      { id: 'inner', type: 'Subsystem', params: { definition: 'asset_inner' } },
      { id: 'out1', type: 'Outport', params: { name: 'y' } },
    ],
    lines: [
      { id: 'al1', from: { block: 'in1', port: 'y' }, to: { block: 'gain', port: 'u' } },
      { id: 'al2', from: { block: 'gain', port: 'y' }, to: { block: 'inner', port: 'u' } },
      { id: 'al3', from: { block: 'inner', port: 'y' }, to: { block: 'out1', port: 'u' } },
    ],
  };
  const assetInner: SubsystemDef = {
    name: '资产内层',
    blocks: [{ id: 'k', type: 'Compute', params: { body: 'def f(u):\n    return u' } }],
    lines: [],
  };
  const assetDocument: ModelDocument = {
    schemaVersion: '0.2',
    id: 'asset-doc',
    name: 'asset',
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      subsystems: { asset_inner: assetInner },
    },
    view: {
      subsystems: {
        asset_inner: { nodes: [{ id: 'k', x: 0, y: 20, w: 160, h: 80 }], edges: [], annotations: [] },
      },
    },
  };
  const assetView = {
    nodes: [
      { id: 'in1', x: 0, y: 45, w: 120, h: 30, label: 'x' },
      { id: 'gain', x: 160, y: 20, w: 160, h: 80 },
      { id: 'inner', x: 360, y: 20, w: 160, h: 80 },
      { id: 'out1', x: 560, y: 45, w: 120, h: 30 },
    ],
    edges: [{ id: 'al1', points: [[1, 2] as [number, number]] }, { id: 'al2' }, { id: 'al3' }],
    annotations: [],
  };
  const payload = {
    definition: assetDef,
    view: assetView,
    document: assetDocument,
    name: '我的资产',
  };

  const collectAllIds = (doc: ModelDocument) => {
    const ids = new Set<string>();
    for (const b of doc.semantic.blocks) ids.add(b.id);
    for (const l of doc.semantic.lines) ids.add(l.id);
    for (const [defId, def] of Object.entries(doc.semantic.subsystems ?? {})) {
      ids.add(defId);
      for (const b of def.blocks) ids.add(b.id);
      for (const l of def.lines) ids.add(l.id);
    }
    const addView = (view: { nodes?: Array<{ id: string }>; edges?: Array<{ id: string }> } | undefined) => {
      for (const n of view?.nodes ?? []) ids.add(n.id);
      for (const e of view?.edges ?? []) ids.add(e.id);
    };
    addView(doc.view);
    for (const view of Object.values(doc.view?.subsystems ?? {})) addView(view);
    return ids;
  };

  it('深拷贝并重映射全部块/连线/嵌套定义 ID，写入独立定义树与定义视图，一步撤销/重做完整', () => {
    const store = createAppStore(emptySubsystemDoc());
    const before = structuredClone(store.getDocument());
    const hashBefore = store.getSemanticHash();
    const baseIds = collectAllIds(before);
    const defSnapshot = structuredClone(assetDef);
    const viewSnapshot = structuredClone(assetView);

    store.dispatch({ kind: 'insert-library-asset', target: 'both', payload });

    const after = store.getDocument();
    expect(after.semantic.blocks).toHaveLength(before.semantic.blocks.length + 1);
    const instance = after.semantic.blocks.find((b) => b.type === 'Subsystem' && !baseIds.has(b.id));
    expect(instance).toBeDefined();
    const instanceId = instance!.id;
    expect(instance!.params.definition).toBe('sub-1');
    expect(after.view?.nodes?.find((n) => n.id === instanceId)?.label).toBe('我的资产');

    const rootDef = after.semantic.subsystems?.['sub-1'];
    expect(rootDef?.name).toBe('我的资产');
    expect(rootDef?.blocks.map((b) => b.id)).toEqual([
      `${instanceId}/in1`,
      `${instanceId}/gain`,
      `${instanceId}/inner`,
      `${instanceId}/out1`,
    ]);
    expect(rootDef?.lines.map((l) => l.id)).toEqual([
      `${instanceId}/al1`,
      `${instanceId}/al2`,
      `${instanceId}/al3`,
    ]);
    expect(rootDef?.lines[0].from).toEqual({ block: `${instanceId}/in1`, port: 'y' });
    expect(rootDef?.lines[1].to).toEqual({ block: `${instanceId}/inner`, port: 'u' });
    expect(
      rootDef?.blocks.find((b) => b.id === `${instanceId}/inner`)?.params.definition,
    ).toBe('sub-1/asset_inner');

    const nestedDef = after.semantic.subsystems?.['sub-1/asset_inner'];
    expect(nestedDef?.blocks.map((b) => b.id)).toEqual([`${instanceId}/inner/k`]);
    expect(after.view?.subsystems?.['sub-1']?.nodes?.map((n) => n.id)).toEqual(
      rootDef?.blocks.map((b) => b.id),
    );
    expect(after.view?.subsystems?.['sub-1']?.edges?.map((e) => e.id)).toEqual(
      rootDef?.lines.map((l) => l.id),
    );
    expect(after.view?.subsystems?.['sub-1']?.edges?.[0]?.points).toEqual([[1, 2]]);
    expect(after.view?.subsystems?.['sub-1/asset_inner']?.nodes?.map((n) => n.id)).toEqual([
      `${instanceId}/inner/k`,
    ]);

    // 全部 ID 全局唯一，且不与放置前文档的任何 ID 冲突
    const allIds = collectAllIds(after);
    expect(allIds.size).toBeGreaterThan(baseIds.size);
    for (const id of baseIds) expect(allIds.has(id)).toBe(true);
    expect(assetDef).toEqual(defSnapshot);
    expect(assetView).toEqual(viewSnapshot);

    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getSemanticHash()).toBe(hashBefore);
    expect(store.getHistory().undo).toHaveLength(0);
    expect(store.getHistory().redo).toHaveLength(1);

    store.redo();
    expect(store.getDocument()).toEqual(after);
  });

  it('重复放置同一资产生成彼此独立的新定义树，且要求 target 为 both', () => {
    const store = createAppStore(emptySubsystemDoc());
    expect(() =>
      store.dispatch({ kind: 'insert-library-asset', target: 'semantic', payload }),
    ).toThrow(/both/);
    expect(store.getHistory().undo).toHaveLength(0);

    store.dispatch({ kind: 'insert-library-asset', target: 'both', payload });
    store.dispatch({ kind: 'insert-library-asset', target: 'both', payload });

    const doc = store.getDocument();
    const instances = doc.semantic.blocks.filter((b) => b.type === 'Subsystem' && b.id !== 'sub1');
    expect(instances).toHaveLength(2);
    expect(instances[0].id).not.toBe(instances[1].id);
    expect(instances[0].params.definition).not.toBe(instances[1].params.definition);
    expect(Object.keys(doc.semantic.subsystems ?? {}).sort()).toEqual([
      'd1',
      'd2',
      'sub-1',
      'sub-1/asset_inner',
      'sub-2',
      'sub-2/asset_inner',
    ]);
    expect(collectAllIds(doc).size).toBe(
      [...collectAllIds(doc)].length,
    );
    // 两次放置两步撤销后回到初始文档
    store.undo();
    store.undo();
    expect(store.getDocument()).toEqual(emptySubsystemDoc());
  });
});

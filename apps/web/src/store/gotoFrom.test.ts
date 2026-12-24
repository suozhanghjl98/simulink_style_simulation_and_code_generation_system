import { describe, expect, it } from 'vitest';
import type { ModelDocument, SubsystemDef } from '@ode/contracts';
import { compile } from '../../../../packages/compiler/src/index';
import { createAppStore, emptyModelDocument } from './index';
import { findMatchingFroms, nextSplitTag } from './gotoFrom';

function modelWithSubsystems(): ModelDocument {
  const base = emptyModelDocument();
  const childDef: SubsystemDef = {
    blocks: [
      { id: 'f_child', type: 'From', params: { tag: 'r' } },
      { id: 'f_child_global', type: 'From', params: { tag: 'g' } },
      { id: 'g_child_local', type: 'Goto', params: { tag: 'x', scope: 'local' } },
      { id: 'f_child_local', type: 'From', params: { tag: 'x' } },
      { id: 'sub1_1', type: 'Subsystem', params: { definition: 'def_grandchild' } },
    ],
    lines: [],
  };
  const grandDef: SubsystemDef = {
    blocks: [
      { id: 'g_grand', type: 'Goto', params: { tag: 'r', scope: 'local' } },
      { id: 'f_grand', type: 'From', params: { tag: 'r' } },
    ],
    lines: [],
  };
  const otherDef: SubsystemDef = {
    blocks: [
      { id: 'f_other', type: 'From', params: { tag: 'r' } },
      { id: 'f_other_global', type: 'From', params: { tag: 'g' } },
    ],
    lines: [],
  };
  return {
    ...base,
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'g_root', type: 'Goto', params: { tag: 'r', scope: 'local' } },
        { id: 'g_global', type: 'Goto', params: { tag: 'g', scope: 'global' } },
        { id: 'sub1', type: 'Subsystem', params: { definition: 'def_child' } },
        { id: 'sub2', type: 'Subsystem', params: { definition: 'def_other' } },
      ],
      lines: [],
      subsystems: {
        def_child: childDef,
        def_grandchild: grandDef,
        def_other: otherDef,
      },
    },
    view: {
      nodes: [],
      edges: [],
      subsystems: {
        def_child: { nodes: [], edges: [] },
        def_grandchild: { nodes: [], edges: [] },
        def_other: { nodes: [], edges: [] },
      },
    },
  };
}

describe('Goto/From 作用域匹配', () => {
  it('局部 Goto 匹配本实例与下级 From，被更内层同名局部 Goto 遮蔽的 From 不匹配', () => {
    const doc = modelWithSubsystems();
    expect(findMatchingFroms(doc, undefined, 'g_root')).toEqual([
      { scopeId: 'def_child', blockId: 'f_child' },
      { scopeId: 'def_other', blockId: 'f_other' },
    ]);
    expect(findMatchingFroms(doc, 'def_child', 'g_child_local')).toEqual([
      { scopeId: 'def_child', blockId: 'f_child_local' },
    ]);
    expect(findMatchingFroms(doc, 'def_grandchild', 'g_grand')).toEqual([
      { scopeId: 'def_grandchild', blockId: 'f_grand' },
    ]);
  });

  it('全局 Goto 匹配所有未被局部同名 tag 遮蔽的 From', () => {
    const doc = modelWithSubsystems();
    expect(findMatchingFroms(doc, undefined, 'g_global')).toEqual([
      { scopeId: 'def_child', blockId: 'f_child_global' },
      { scopeId: 'def_other', blockId: 'f_other_global' },
    ]);
  });

  it('nextSplitTag 生成全文档未使用的 tag', () => {
    const doc = modelWithSubsystems();
    expect(nextSplitTag(doc)).toBe('sig_1');
    doc.semantic.blocks.push({ id: 'g1', type: 'Goto', params: { tag: 'sig_1' } });
    doc.semantic.subsystems!.def_other.blocks.push({ id: 'f1', type: 'From', params: { tag: 'sig_2' } });
    expect(nextSplitTag(doc)).toBe('sig_3');
  });
});

describe('split-edge 与 set-goto-tag 原子命令', () => {
  it('split-edge 拆分为 local Goto/From 且保持编译结果等价，一步撤销还原', () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'c1', type: 'Constant', params: { value: 3 } },
          { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return u * 2' } },
        ],
        lines: [
          {
            id: 'L1',
            from: { block: 'c1', port: 'y' },
            to: { block: 'c2', port: 'u' },
            signal: 'sig',
          },
        ],
      },
      view: {
        nodes: [
          { id: 'c1', x: 0, y: 0, w: 120, h: 40 },
          { id: 'c2', x: 300, y: 0, w: 160, h: 80 },
        ],
        edges: [{ id: 'L1' }],
      },
    };
    const originalCompiled = compile(initial.semantic, { cache: false });
    expect(originalCompiled.ok).toBe(true);

    const store = createAppStore(initial);
    const before = JSON.stringify(store.getDocument());
    store.dispatch({
      kind: 'split-edge',
      target: 'both',
      payload: {
        edgeId: 'L1',
        gotoId: 'Goto-1',
        fromId: 'From-1',
        tag: 'sig_1',
        gotoPort: 'u',
        fromPort: 'y',
        inputLineId: 'line-1',
        outputLineId: 'line-2',
        gotoNode: { x: 80, y: 5, w: 120, h: 30 },
        fromNode: { x: 200, y: 5, w: 120, h: 30 },
      },
    });
    const doc = store.getDocument();
    expect(doc.semantic.blocks.map((b) => b.id)).toEqual(['c1', 'c2', 'Goto-1', 'From-1']);
    expect(doc.semantic.blocks.find((b) => b.id === 'Goto-1')?.params).toEqual({
      tag: 'sig_1',
      scope: 'local',
    });
    expect(doc.semantic.blocks.find((b) => b.id === 'From-1')?.params).toEqual({ tag: 'sig_1' });
    expect(doc.semantic.lines).toMatchObject([
      { id: 'line-1', from: { block: 'c1', port: 'y' }, to: { block: 'Goto-1', port: 'u' } },
      { id: 'line-2', from: { block: 'From-1', port: 'y' }, to: { block: 'c2', port: 'u' } },
    ]);
    expect(doc.semantic.lines[1]?.signal).toBe('sig');
    expect(doc.view?.edges).toEqual([{ id: 'line-1' }, { id: 'line-2' }]);
    expect(doc.view?.nodes?.map((n) => n.id)).toContain('Goto-1');
    expect(doc.view?.nodes?.map((n) => n.id)).toContain('From-1');

    const splitCompiled = compile(doc.semantic, { cache: false });
    expect(splitCompiled.ok).toBe(true);
    expect(splitCompiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(splitCompiled.computePlan).toEqual(originalCompiled.computePlan);

    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);
    store.redo();
    expect(store.getDocument().semantic.lines).toHaveLength(2);
  });

  it('批量 split-edge 将同源多线拆为共享 1 个 Goto + 每线 1 个 From，编译等价且一步撤销', () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'c1', type: 'Constant', params: { value: 3 } },
          { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return u * 2' } },
          { id: 'c3', type: 'Compute', params: { body: 'def f(u):\n    return u + 5' } },
        ],
        lines: [
          { id: 'L1', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'u' }, signal: 'sigA' },
          { id: 'L2', from: { block: 'c1', port: 'y' }, to: { block: 'c3', port: 'u' }, signal: 'sigA' },
        ],
      },
      view: {
        nodes: [
          { id: 'c1', x: 0, y: 0, w: 120, h: 40 },
          { id: 'c2', x: 300, y: 0, w: 160, h: 80 },
          { id: 'c3', x: 300, y: 120, w: 160, h: 80 },
        ],
        edges: [{ id: 'L1' }, { id: 'L2' }],
      },
    };
    const originalCompiled = compile(initial.semantic, { cache: false });
    expect(originalCompiled.ok).toBe(true);

    const store = createAppStore(initial);
    const before = JSON.stringify(store.getDocument());
    store.dispatch({
      kind: 'split-edge',
      target: 'both',
      payload: {
        gotoId: 'Goto-1',
        tag: 'sig_1',
        gotoPort: 'u',
        fromPort: 'y',
        inputLineId: 'line-1',
        gotoNode: { x: 80, y: 5, w: 120, h: 30 },
        items: [
          {
            edgeId: 'L1',
            fromId: 'From-1',
            outputLineId: 'line-2',
            fromNode: { x: 180, y: 5, w: 120, h: 30 },
          },
          {
            edgeId: 'L2',
            fromId: 'From-2',
            outputLineId: 'line-3',
            fromNode: { x: 180, y: 125, w: 120, h: 30 },
          },
        ],
      },
    });
    const doc = store.getDocument();
    expect(doc.semantic.blocks.filter((b) => b.type === 'Goto')).toHaveLength(1);
    expect(doc.semantic.blocks.filter((b) => b.type === 'From').map((b) => b.id)).toEqual([
      'From-1', 'From-2',
    ]);
    expect(doc.semantic.blocks.find((b) => b.id === 'Goto-1')?.params).toEqual({
      tag: 'sig_1', scope: 'local',
    });
    for (const id of ['From-1', 'From-2']) {
      expect(doc.semantic.blocks.find((b) => b.id === id)?.params).toEqual({ tag: 'sig_1' });
    }
    expect(doc.semantic.lines).toMatchObject([
      { id: 'line-1', from: { block: 'c1', port: 'y' }, to: { block: 'Goto-1', port: 'u' } },
      { id: 'line-2', from: { block: 'From-1', port: 'y' }, to: { block: 'c2', port: 'u' }, signal: 'sigA' },
      { id: 'line-3', from: { block: 'From-2', port: 'y' }, to: { block: 'c3', port: 'u' }, signal: 'sigA' },
    ]);
    expect(doc.view?.edges).toEqual([{ id: 'line-1' }, { id: 'line-2' }, { id: 'line-3' }]);

    const splitCompiled = compile(doc.semantic, { cache: false });
    expect(splitCompiled.ok).toBe(true);
    expect(splitCompiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(splitCompiled.computePlan).toEqual(originalCompiled.computePlan);

    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);
  });

  it('批量 split-edge 拒绝不同源连线混入', () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'c1', type: 'Constant', params: { value: 1 } },
          { id: 'c2', type: 'Constant', params: { value: 2 } },
          { id: 'c3', type: 'Compute', params: { body: 'def f(u):\n    return u + 1' } },
        ],
        lines: [
          { id: 'L1', from: { block: 'c1', port: 'y' }, to: { block: 'c3', port: 'u' } },
          { id: 'L2', from: { block: 'c2', port: 'y' }, to: { block: 'c3', port: 'u' } },
        ],
      },
      view: { nodes: [], edges: [{ id: 'L1' }, { id: 'L2' }] },
    };
    const store = createAppStore(initial);
    const before = JSON.stringify(store.getDocument());
    store.dispatch({
      kind: 'split-edge',
      target: 'both',
      payload: {
        gotoId: 'Goto-1', tag: 'sig_1', gotoPort: 'u', fromPort: 'y',
        inputLineId: 'line-1', gotoNode: { x: 0, y: 0, w: 120, h: 30 },
        items: [
          { edgeId: 'L1', fromId: 'From-1', outputLineId: 'line-2', fromNode: { x: 0, y: 0 } },
          { edgeId: 'L2', fromId: 'From-2', outputLineId: 'line-3', fromNode: { x: 0, y: 0 } },
        ],
      },
    });
    expect(JSON.stringify(store.getDocument())).toBe(before);
  });

  it('set-goto-tag 在 syncFroms=true 时原子同步匹配 From，false 时只改 Goto，一步撤销', () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'g_root', type: 'Goto', params: { tag: 'x', scope: 'local' } },
          { id: 'f_root', type: 'From', params: { tag: 'x' } },
          { id: 'sub1', type: 'Subsystem', params: { definition: 'def1' } },
        ],
        lines: [],
        subsystems: {
          def1: {
            blocks: [
              { id: 'f_in', type: 'From', params: { tag: 'x' } },
              { id: 'g_local', type: 'Goto', params: { tag: 'y', scope: 'local' } },
              { id: 'f_shadow', type: 'From', params: { tag: 'y' } },
            ],
            lines: [],
          },
        },
      },
    };
    const store = createAppStore(initial);
    const before = JSON.stringify(store.getDocument());
    store.dispatch({
      kind: 'set-goto-tag',
      target: 'semantic',
      payload: { blockId: 'g_root', tag: 'z', syncFroms: true },
    });
    const doc = store.getDocument();
    expect((doc.semantic.blocks.find((b) => b.id === 'g_root')?.params as { tag: string }).tag).toBe('z');
    expect((doc.semantic.blocks.find((b) => b.id === 'f_root')?.params as { tag: string }).tag).toBe('z');
    expect((doc.semantic.subsystems!.def1.blocks.find((b) => b.id === 'f_in')?.params as { tag: string }).tag).toBe('z');
    expect((doc.semantic.subsystems!.def1.blocks.find((b) => b.id === 'f_shadow')?.params as { tag: string }).tag).toBe('y');
    store.undo();
    expect(JSON.stringify(store.getDocument())).toBe(before);

    store.dispatch({
      kind: 'set-goto-tag',
      target: 'semantic',
      payload: { blockId: 'g_root', tag: 'w', syncFroms: false },
    });
    expect((store.getDocument().semantic.blocks.find((b) => b.id === 'g_root')?.params as { tag: string }).tag).toBe('w');
    expect((store.getDocument().semantic.blocks.find((b) => b.id === 'f_root')?.params as { tag: string }).tag).toBe('x');
  });
});

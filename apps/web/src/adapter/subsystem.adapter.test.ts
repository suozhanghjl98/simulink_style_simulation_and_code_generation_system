/** 适配层子模块支持：作用域投影、作用域命令标记、Subsystem/标签端口连接合法性、enter-subsystem 事件。 */
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { createAppStore } from '../store/appStore';
import { createEditorAdapter } from './editorAdapter';
import { foldEvent, isValidConnection } from './events';

function doc(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_adapter_sub',
    name: 'adapter-sub',
    semantic: {
      blocks: [
        { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'sub', port: 'in1' } },
        { id: 'l2', from: { block: 'sub', port: 'out1' }, to: { block: 'dst', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      subsystems: {
        d1: {
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'g1', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [
            { id: 'm1', from: { block: 'i1', port: 'y' }, to: { block: 'g1', port: 'u' } },
            { id: 'm2', from: { block: 'g1', port: 'y' }, to: { block: 'o1', port: 'u' } },
          ],
        },
      },
    },
    view: {
      nodes: [
        { id: 'src', x: 40, y: 40 },
        { id: 'sub', x: 240, y: 40 },
        { id: 'dst', x: 440, y: 40 },
      ],
      edges: [],
      subsystems: {
        d1: {
          nodes: [
            { id: 'i1', x: 0, y: 40 },
            { id: 'g1', x: 180, y: 40 },
            { id: 'o1', x: 360, y: 40 },
          ],
          edges: [],
        },
      },
    },
  };
}

describe('适配层：Subsystem / Inport / Outport 端口与事件', () => {
  it('isValidConnection 支持 Subsystem 派生端口（方向正确）与标签固定端口', () => {
    const document = doc();
    const ctx = { document, registry: blockRegistry };
    expect(isValidConnection({ source: 'sub', sourceHandle: 'out1', target: 'dst', targetHandle: 'u' }, ctx)).toBe(true);
    expect(isValidConnection({ source: 'src', sourceHandle: 'y', target: 'sub', targetHandle: 'in1' }, ctx)).toBe(true);
    // 方向/端口名不符
    expect(isValidConnection({ source: 'sub', sourceHandle: 'in1', target: 'dst', targetHandle: 'u' }, ctx)).toBe(false);
    expect(isValidConnection({ source: 'src', sourceHandle: 'y', target: 'sub', targetHandle: 'out1' }, ctx)).toBe(false);
    expect(isValidConnection({ source: 'src', sourceHandle: 'y', target: 'sub', targetHandle: 'ghost' }, ctx)).toBe(false);
    // 作用域投影中的接口标签
    const def = document.semantic.subsystems!.d1;
    const scoped = {
      ...document,
      semantic: { ...document.semantic, blocks: def.blocks, lines: def.lines },
      view: document.view?.subsystems?.d1,
    };
    const scopeCtx = { document: scoped, registry: blockRegistry };
    expect(isValidConnection({ source: 'i1', sourceHandle: 'y', target: 'g1', targetHandle: 'u' }, scopeCtx)).toBe(true);
    expect(isValidConnection({ source: 'g1', sourceHandle: 'y', target: 'o1', targetHandle: 'u' }, scopeCtx)).toBe(true);
    expect(isValidConnection({ source: 'i1', sourceHandle: 'u', target: 'g1', targetHandle: 'u' }, scopeCtx)).toBe(false);
    expect(isValidConnection({ source: 'g1', sourceHandle: 'y', target: 'o1', targetHandle: 'y' }, scopeCtx)).toBe(false);
  });

  it('foldEvent：enter-subsystem 折成 view 命令并携带当前作用域', () => {
    const cmds = foldEvent(
      { type: 'enter-subsystem', id: 'sub' },
      { context: { document: doc(), registry: blockRegistry, scope: 'd1' } },
    );
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({
      kind: 'enter-subsystem',
      target: 'view',
      payload: { id: 'sub', scope: 'd1' },
    });
  });
});

describe('适配层：setScope 作用域投影与命令路由', () => {
  it('切换作用域后画布来自定义内部，事件命令标记 scope 并写入定义；切回根恢复正常', () => {
    const store = createAppStore(doc());
    const adapter = createEditorAdapter();
    adapter.mount({}, store, blockRegistry);
    try {
      expect(adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['dst', 'src', 'sub']);
      adapter.setScope?.('d1');
      expect(adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['g1', 'i1', 'o1']);
      const inner = adapter.getCanvas().nodes.find((n) => n.id === 'i1');
      expect(inner?.ports).toEqual([{ name: 'y', direction: 'out', type: 'real' }]);
      const outNode = adapter.getCanvas().nodes.find((n) => n.id === 'o1');
      expect(outNode?.ports).toEqual([{ name: 'u', direction: 'in', type: 'real' }]);

      const commands = adapter.handleEvent({
        type: 'add-block',
        id: 'g2',
        blockType: 'Compute',
        params: { body: 'def f(u):\n    return mul(u, 2)' },
        x: 200,
        y: 180,
      });
      expect(commands[0]?.scope).toBe('d1');
      let document = store.getDocument();
      expect(document.semantic.subsystems!.d1.blocks.some((b) => b.id === 'g2')).toBe(true);
      expect(document.view?.subsystems?.d1?.nodes?.some((n) => n.id === 'g2')).toBe(true);
      expect(document.semantic.blocks.some((b) => b.id === 'g2')).toBe(false);

      // 作用域内连线（标签端口）
      const connectCmds = adapter.handleEvent({
        type: 'connect',
        connection: { source: 'g2', sourceHandle: 'y', target: 'o1', targetHandle: 'u' },
      });
      expect(connectCmds).toHaveLength(1);
      expect(connectCmds[0]?.scope).toBe('d1');
      document = store.getDocument();
      expect(document.semantic.subsystems!.d1.lines.some((l) => l.from.block === 'g2' && l.to.block === 'o1')).toBe(true);

      // 作用域内移动只写 view.subsystems
      const rootView = structuredClone(document.view?.nodes);
      const moveCmds = adapter.handleEvent({
        type: 'move-node',
        nodes: [{ id: 'g1', x: 220, y: 160 }],
      });
      expect(moveCmds[0]?.scope).toBe('d1');
      document = store.getDocument();
      expect(document.view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g1')).toMatchObject({ x: 220, y: 160 });
      expect(document.view?.nodes).toEqual(rootView);

      // 切回根：画布恢复根节点；根作用域命令不带 scope
      adapter.setScope?.(undefined);
      expect(adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['dst', 'src', 'sub']);
      const rootCmds = adapter.handleEvent({
        type: 'move-node',
        nodes: [{ id: 'src', x: 60, y: 60 }],
      });
      expect(rootCmds[0]?.scope).toBeUndefined();
      expect(store.getDocument().view?.nodes?.find((n) => n.id === 'src')).toMatchObject({ x: 60, y: 60 });

      // 不存在的作用域定义回退根投影
      adapter.setScope?.('ghost');
      expect(adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['dst', 'src', 'sub']);
    } finally {
      adapter.destroy();
    }
  });
});

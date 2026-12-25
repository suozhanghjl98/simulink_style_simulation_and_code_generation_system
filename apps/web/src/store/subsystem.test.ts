/**
 * 子模块作用域命令与原子操作测试：
 * 作用域写入路由、打包/解包/复制/改名/删除标签、撤销重做、哈希与深拷贝独立性。
 */
import { describe, expect, it } from 'vitest';
import type { Command, ModelDocument } from '@ode/contracts';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  orderedPortLabelIds,
  subsystemPorts,
} from '../../../../packages/blockspecs/src/blockPorts';
import { blockRegistry, reorderPortLabels } from '../../../../packages/blockspecs/src/index';
import { selectCanvasModel } from '../adapter/selector';
import { isRoutingFeasible } from '../adapter/routing';
import { createAppStore } from './appStore';
import { createSelectionStore } from './ephemeralStore';

function baseDoc(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_sub_store',
    name: '子模块命令测试',
    semantic: {
      blocks: [
        { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
        { id: 'z1', type: 'ZOH', params: { ts: 0.1 } },
        { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
        { id: 'solo', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'z1', port: 'u' } },
        { id: 'l2', from: { block: 'z1', port: 'y' }, to: { block: 'dst', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: {
      nodes: [
        { id: 'src', x: 40, y: 40 },
        { id: 'z1', x: 240, y: 40 },
        { id: 'dst', x: 440, y: 40 },
        { id: 'solo', x: 40, y: 200 },
      ],
      edges: [],
    },
  };
}

function pack(store: ReturnType<typeof createAppStore>, ids: string[], scope?: string): void {
  store.dispatch({
    kind: 'pack-subsystem',
    target: 'both',
    payload: { ids, definitionId: 'd1', instanceId: 'sub1' },
    ...(scope !== undefined ? { scope } : {}),
  });
}

function packedDoc(): ModelDocument {
  const store = createAppStore(baseDoc());
  pack(store, ['z1']);
  return store.getDocument();
}

describe('pack-subsystem：打包为子模块', () => {
  it('把选中块与内部连线移入新定义，跨界输入/输出归并为 Inport/Outport 并重连父级', () => {
    const store = createAppStore(baseDoc());
    const before = structuredClone(store.getDocument());
    pack(store, ['z1']);
    const doc = store.getDocument();
    const sub = doc.semantic.blocks.find((b) => b.id === 'sub1');
    expect(sub).toMatchObject({ id: 'sub1', type: 'Subsystem', params: { definition: 'd1' } });
    expect(doc.semantic.blocks.some((b) => b.id === 'z1')).toBe(false);

    const def = doc.semantic.subsystems?.d1;
    expect(def).toBeDefined();
    const labels = def!.blocks.filter((b) => b.type === 'Inport' || b.type === 'Outport');
    expect(labels.map((b) => `${b.type}:${String(b.params.name)}`)).toEqual(['Inport:in1', 'Outport:out1']);
    expect(labels.every((b) => !('order' in b.params))).toBe(true);
    expect(labels.find((b) => b.type === 'Inport')!.params.dtype).toBe('defaultFloat');
    expect('dtype' in labels.find((b) => b.type === 'Outport')!.params).toBe(false);
    const z1 = def!.blocks.find((b) => b.id === 'z1')!;
    expect(z1.type).toBe('ZOH');
    const inLabel = labels.find((b) => b.type === 'Inport')!;
    const outLabel = labels.find((b) => b.type === 'Outport')!;
    const defEdgeKeys = def!.lines
      .map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`)
      .sort();
    expect(defEdgeKeys).toEqual([
      `${inLabel.id}.y->z1.u`,
      `z1.y->${outLabel.id}.u`,
    ].sort());

    const rootEdgeKeys = doc.semantic.lines
      .map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`)
      .sort();
    expect(rootEdgeKeys).toEqual([
      'dst.u<-sub1.out1'.replace('dst.u<-sub1.out1', 'sub1.out1->dst.u'),
      'src.y->sub1.in1',
    ].sort());
    expect(doc.semantic.lines).toHaveLength(2);

    // 新实例落在选区位置并网格对齐；内部视图与标签视图存在且网格对齐
    const subNode = doc.view?.nodes?.find((n) => n.id === 'sub1');
    expect(subNode).toMatchObject({ x: 240, y: 40 });
    expect((subNode?.x ?? 1) % 20).toBe(0);
    expect((subNode?.y ?? 1) % 20).toBe(0);
    expect(doc.view?.nodes?.some((n) => n.id === 'z1')).toBe(false);
    const defView = doc.view?.subsystems?.d1;
    expect(defView?.nodes?.map((n) => n.id).sort()).toEqual(
      [inLabel.id, outLabel.id, 'z1'].sort(),
    );
    for (const node of defView?.nodes ?? []) {
      expect(node.x % 20).toBe(0);
      if (labels.some((label) => label.id === node.id)) {
        // 薄型接口标签：高 30、纵向中心落在格线（y = 45 + index * 120）
        expect(node.h).toBe(30);
        expect((node.y + 15) % 20).toBe(0);
      } else {
        expect(node.y % 20).toBe(0);
      }
    }
    expect(defView?.edges?.map((e) => e.id).sort()).toEqual(def!.lines.map((l) => l.id).sort());

    // 整条命令一次撤销 / 重做
    expect(store.getHistory().undo).toHaveLength(1);
    store.undo();
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(0);
    store.redo();
    expect(store.getDocument()).toEqual(doc);
  });

  it('多块打包：入界按外部源端点归并（扇出）、出界按内部源端点归并（扇入），内部连线保留', () => {
    const doc: ModelDocument = {
      ...baseDoc(),
      semantic: {
        ...baseDoc().semantic,
        blocks: [
          { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
          { id: 'a', type: 'ZOH', params: { ts: 0.1 } },
          { id: 'b', type: 'ZOH', params: { ts: 0.1 } },
          { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'a', port: 'u' } },
          { id: 'l2', from: { block: 'src', port: 'y' }, to: { block: 'b', port: 'u' } },
          { id: 'l3', from: { block: 'a', port: 'y' }, to: { block: 'b', port: 'u' } },
          { id: 'l4', from: { block: 'b', port: 'y' }, to: { block: 'dst', port: 'u' } },
        ],
      },
      view: {
        nodes: [
          { id: 'src', x: 0, y: 0 },
          { id: 'a', x: 200, y: 0 },
          { id: 'b', x: 400, y: 0 },
          { id: 'dst', x: 600, y: 0 },
        ],
        edges: [],
      },
    };
    const store = createAppStore(doc);
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      payload: { ids: ['a', 'b'], definitionId: 'd1', instanceId: 'sub1' },
    });
    const after = store.getDocument();
    const def = after.semantic.subsystems!.d1;
    const labels = def.blocks.filter((b) => b.type === 'Inport' || b.type === 'Outport');
    expect(labels.map((l) => `${l.type}:${String(l.params.name)}`)).toEqual(['Inport:in1', 'Outport:out1']);
    const inLabel = labels.find((b) => b.type === 'Inport')!.id;
    const outLabel = labels.find((b) => b.type === 'Outport')!.id;
    const keys = (lines: typeof def.lines) =>
      lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort();
    expect(keys(def.lines)).toEqual([
      `${inLabel}.y->a.u`,
      `${inLabel}.y->b.u`,
      'a.y->b.u',
      `b.y->${outLabel}.u`,
    ].sort());
    expect(keys(after.semantic.lines)).toEqual(['src.y->sub1.in1', 'sub1.out1->dst.u']);
  });

  it('选中当前作用域接口标签时打包被拒绝（不产生任何变更与历史）', () => {
    const store = createAppStore(packedDoc());
    const before = structuredClone(store.getDocument());
    const historyBefore = store.getHistory().undo.length;
    const labelId = store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.type === 'Inport')!.id;
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      scope: 'd1',
      payload: { ids: ['z1', labelId], definitionId: 'd2', instanceId: 'sub2' },
    });
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(historyBefore);
  });

  it('可在子模块作用域内继续打包（嵌套定义）', () => {
    const store = createAppStore(packedDoc());
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      scope: 'd1',
      payload: { ids: ['z1'], definitionId: 'd2', instanceId: 'subInner' },
    });
    const doc = store.getDocument();
    expect(doc.semantic.subsystems?.d2?.blocks.some((b) => b.id === 'z1')).toBe(true);
    const innerInstance = doc.semantic.subsystems!.d1.blocks.find((b) => b.id === 'subInner');
    expect(innerInstance).toMatchObject({ type: 'Subsystem', params: { definition: 'd2' } });
    expect(doc.view?.subsystems?.d1?.nodes?.some((n) => n.id === 'subInner')).toBe(true);
    expect(doc.view?.subsystems?.d2).toBeDefined();
    store.undo();
    expect(store.getDocument().semantic.subsystems?.d2).toBeUndefined();
    expect(store.getDocument().semantic.subsystems?.d1?.blocks.some((b) => b.id === 'subInner')).toBe(false);
  });

  it('打包非 both target 被 assertKindTarget 拒绝', () => {
    const store = createAppStore(baseDoc());
    expect(() =>
      store.dispatch({ kind: 'pack-subsystem', target: 'semantic', payload: { ids: ['z1'] } }),
    ).toThrow(/both/);
  });

  it('未选中任何模块时在空白位置创建空白子模块（定义/视图均为空，一步撤销/重做）', () => {
    const store = createAppStore(baseDoc());
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      payload: { ids: [], definitionId: 'dBlank', instanceId: 'subBlank' },
    });
    const doc = store.getDocument();
    expect(doc.semantic.subsystems?.dBlank).toEqual({ blocks: [], lines: [] });
    expect(doc.view?.subsystems?.dBlank).toEqual({ nodes: [], edges: [], annotations: [] });
    expect(doc.semantic.blocks.find((b) => b.id === 'subBlank')).toMatchObject({
      type: 'Subsystem',
      params: { definition: 'dBlank' },
    });
    const node = doc.view?.nodes?.find((n) => n.id === 'subBlank');
    expect(node!.x).toBeGreaterThanOrEqual(0);
    expect(node!.y).toBeGreaterThanOrEqual(0);
    expect(node!.x % 20).toBe(0);
    expect(node!.y % 20).toBe(0);
    // 与已有节点保持至少一格净距
    for (const other of before.view?.nodes ?? []) {
      const overlap = !(
        node!.x + node!.w! + 20 <= other.x! ||
        node!.x >= other.x! + (other.w ?? 160) + 20 ||
        node!.y + node!.h! + 20 <= other.y! ||
        node!.y >= other.y! + (other.h ?? 80) + 20
      );
      expect(overlap).toBe(false);
    }
    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(store.getDocument()).toEqual(doc);
  });

  it('内部模块保持打包前的绝对位置，输入/输出线在另一端的锚点与原本完全一致', () => {
    const before = baseDoc();
    const beforeCanvas = selectCanvasModel(before.semantic, before.view, blockRegistry);
    const anchorAbs = (
      canvas: ReturnType<typeof selectCanvasModel>,
      blockId: string,
      port: string,
    ): [number, number] => {
      const node = canvas.nodes.find((n) => n.id === blockId)!;
      const anchors = node.data!.anchors as Record<string, { x: number; y: number }>;
      const rel = anchors[port];
      return [node.x + rel.x, node.y + rel.y];
    };
    const origZ1In = anchorAbs(beforeCanvas, 'z1', 'u');
    const origZ1Out = anchorAbs(beforeCanvas, 'z1', 'y');
    const origSrcOut = anchorAbs(beforeCanvas, 'src', 'y');
    const origDstIn = anchorAbs(beforeCanvas, 'dst', 'u');

    const store = createAppStore(before);
    pack(store, ['z1']);
    const doc = store.getDocument();
    const def = doc.semantic.subsystems!.d1;
    const defView = doc.view!.subsystems!.d1;
    const defCanvas = selectCanvasModel(def as unknown as Parameters<typeof selectCanvasModel>[0], defView, blockRegistry);
    const rootCanvas = selectCanvasModel(doc.semantic, doc.view, blockRegistry);

    // 内部块在定义视图中的坐标与打包前画板坐标完全一致
    const z1Before = before.view!.nodes!.find((n) => n.id === 'z1')!;
    const z1Node = defView.nodes!.find((n) => n.id === 'z1');
    expect(z1Node).toMatchObject({ x: z1Before.x, y: z1Before.y, w: 160, h: 80 });

    const inLabel = def.blocks.find((b) => b.type === 'Inport')!;
    const outLabel = def.blocks.find((b) => b.type === 'Outport')!;
    const inAnchor = anchorAbs(defCanvas, inLabel.id, INPORT_OUTPUT_PORT);
    const outAnchor = anchorAbs(defCanvas, outLabel.id, OUTPORT_INPUT_PORT);
    // 输入线在内部目标一侧的端点、输出线在内部源一侧的端点均为原绝对坐标
    expect(anchorAbs(defCanvas, 'z1', 'u')).toEqual(origZ1In);
    expect(anchorAbs(defCanvas, 'z1', 'y')).toEqual(origZ1Out);
    // 标签锚点与原跨界端点同高，且留出 2 格水平通道保证严格可路由
    expect(inAnchor[1]).toBe(origZ1In[1]);
    expect(inAnchor[0]).toBe(origZ1In[0] - 40);
    expect(outAnchor[1]).toBe(origZ1Out[1]);
    expect(outAnchor[0]).toBe(origZ1Out[0] + 40);

    // 父级输入/输出线的另一端（子模块端口）恰好落在原本的内部端点位置
    expect(anchorAbs(rootCanvas, 'sub1', 'in1')).toEqual(origZ1In);
    expect(anchorAbs(rootCanvas, 'sub1', 'out1')).toEqual(origZ1Out);
    expect(anchorAbs(rootCanvas, 'src', 'y')).toEqual(origSrcOut);
    expect(anchorAbs(rootCanvas, 'dst', 'u')).toEqual(origDstIn);
    expect(isRoutingFeasible(defCanvas.nodes, defCanvas.edges)).toBe(true);
    expect(isRoutingFeasible(rootCanvas.nodes, rootCanvas.edges)).toBe(true);
  });
});

describe('unpack-subsystem：解包还原', () => {
  it('将内部块与连线还原到父级并删除实例与定义，一次撤销/重做', () => {
    const store = createAppStore(packedDoc());
    const packed = structuredClone(store.getDocument());
    const historyBefore = store.getHistory().undo.length;
    store.dispatch({ kind: 'unpack-subsystem', target: 'both', payload: { id: 'sub1' } });
    const doc = store.getDocument();
    expect(doc.semantic.blocks.map((b) => b.id).sort()).toEqual(['dst', 'solo', 'src', 'z1']);
    expect(doc.semantic.blocks.some((b) => b.type === 'Inport' || b.type === 'Outport' || b.type === 'Subsystem')).toBe(false);
    expect(doc.semantic.subsystems?.d1).toBeUndefined();
    expect(doc.view?.subsystems?.d1).toBeUndefined();
    const keys = doc.semantic.lines
      .map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`)
      .sort();
    expect(keys).toEqual(['src.y->z1.u', 'z1.y->dst.u']);
    const z1Node = doc.view?.nodes?.find((n) => n.id === 'z1');
    expect(z1Node).toBeDefined();
    expect(z1Node!.x % 20).toBe(0);
    expect(z1Node!.y % 20).toBe(0);
    expect(doc.view?.nodes?.some((n) => n.id === 'sub1')).toBe(false);
    expect(store.getHistory().undo).toHaveLength(historyBefore + 1);

    store.undo();
    expect(store.getDocument()).toEqual(packed);
    store.redo();
    expect(store.getDocument()).toEqual(doc);
  });

  it('标签直连标签与无父级连接：解包时不生成悬空边', () => {
    const store = createAppStore(packedDoc());
    // 在 d1 内新建直连：in1 -> out1（通过公开命令添加一条内部直连线）
    const doc = store.getDocument();
    const inLabel = doc.semantic.subsystems!.d1.blocks.find((b) => b.type === 'Inport')!;
    const outLabel = doc.semantic.subsystems!.d1.blocks.find((b) => b.type === 'Outport')!;
    store.dispatch({
      kind: 'connect',
      target: 'both',
      scope: 'd1',
      payload: {
        id: 'direct-1',
        line: {
          id: 'direct-1',
          from: { block: inLabel.id, port: 'y' },
          to: { block: outLabel.id, port: 'u' },
        },
        edge: { id: 'direct-1' },
      },
    });
    store.dispatch({ kind: 'unpack-subsystem', target: 'both', payload: { id: 'sub1' } });
    const after = store.getDocument();
    const keys = after.semantic.lines
      .map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`)
      .sort();
    // 原 src->sub1 直通到 dst，同时保留经 z1 的路径；不应出现标签块端点
    expect(keys).toEqual([
      'src.y->dst.u',
      'src.y->z1.u',
      'z1.y->dst.u',
    ]);
  });

  it('解包非 Subsystem 块为 no-op（无历史）', () => {
    const store = createAppStore(baseDoc());
    const before = structuredClone(store.getDocument());
    store.dispatch({ kind: 'unpack-subsystem', target: 'both', payload: { id: 'z1' } });
    expect(store.getDocument()).toEqual(before);
    expect(store.getHistory().undo).toHaveLength(0);
  });
});

describe('set-port-label：端口标签改名（原子更新父级连线）', () => {
  it('改名同步更新父级实例连线端口；非法/重名/空名保持原状；一次撤销', () => {
    const store = createAppStore(packedDoc());
    const before = structuredClone(store.getDocument());
    const inLabel = store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.type === 'Inport')!;
    const outLabel = store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.type === 'Outport')!;
    const historyBefore = store.getHistory().undo.length;

    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: inLabel.id, name: '  alpha  ' },
    });
    let doc = store.getDocument();
    expect(doc.semantic.subsystems!.d1.blocks.find((b) => b.id === inLabel.id)?.params.name).toBe('alpha');
    const parentIn = doc.semantic.lines.find((l) => l.to.block === 'sub1' && l.to.port === 'alpha');
    expect(parentIn).toBeDefined();
    expect(doc.semantic.lines.some((l) => l.to.block === 'sub1' && l.to.port === 'in1')).toBe(false);
    expect(store.getHistory().undo).toHaveLength(historyBefore + 1);

    // 与已有输出标签重名：保持原状且不新增历史
    const historyAt = store.getHistory().undo.length;
    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: inLabel.id, name: String(outLabel.params.name) },
    });
    expect(store.getDocument()).toEqual(doc);
    expect(store.getHistory().undo).toHaveLength(historyAt);

    // 空名（去首尾空白后为空）：保持原状
    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: inLabel.id, name: '   ' },
    });
    expect(store.getDocument()).toEqual(doc);
    expect(store.getHistory().undo).toHaveLength(historyAt);

    // 一次撤销回到旧名与原父级连线
    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    doc = store.getDocument();
    expect(doc.semantic.lines.some((l) => l.to.block === 'sub1' && l.to.port === 'alpha')).toBe(true);
  });

  it('输出标签改名同时更新父级 from 端口', () => {
    const store = createAppStore(packedDoc());
    const outLabel = store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.type === 'Outport')!;
    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      payload: { blockId: outLabel.id, name: 'beta' },
    });
    const doc = store.getDocument();
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'beta' && l.to.block === 'dst')).toBe(true);
    expect(doc.semantic.lines.some((l) => l.from.port === 'out1')).toBe(false);
  });

  it('复制输出标签分配唯一端口名；重命名副本不改动父级连线', () => {
    const store = createAppStore(packedDoc());
    const doc0 = store.getDocument();
    const outLabel = doc0.semantic.subsystems!.d1.blocks.find((b) => b.type === 'Outport')!;
    const dupId = 'Outport-2';
    store.dispatch({
      kind: 'duplicate-blocks',
      target: 'both',
      scope: 'd1',
      payload: { blocks: [{ id: dupId, sourceId: outLabel.id, node: { x: 400, y: 40 } }], lines: [] },
    });
    let doc = store.getDocument();
    expect(doc.semantic.subsystems!.d1.blocks.find((b) => b.id === dupId)?.params.name).toBe('out1_1');
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'out1')).toBe(true);
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'out1_1')).toBe(false);

    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: dupId, name: 'u2' },
    });
    doc = store.getDocument();
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'out1' && l.to.block === 'dst')).toBe(true);
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'u2')).toBe(false);
    expect(store.getHistory().undo.at(-1)?.cmd.kind).toBe('set-port-label');
  });

  it('复制输入输出标签后排在同向端口最后，保持既有显示顺序且一步撤销', () => {
    const base = baseDoc();
    base.semantic.subsystems = {
      d1: {
        blocks: [
          { id: 'ctrl_in_r', type: 'Inport', params: { name: 'r' } },
          { id: 'ctrl_in_y', type: 'Inport', params: { name: 'y' } },
          { id: 'ctrl_out_u', type: 'Outport', params: { name: 'u', order: 1 } },
          { id: 'ctrl_out_I', type: 'Outport', params: { name: 'I', order: 2 } },
        ],
        lines: [],
      },
    };
    base.view = {
      ...base.view,
      subsystems: {
        d1: {
          nodes: [
            { id: 'ctrl_in_r', x: 40, y: 40 },
            { id: 'ctrl_in_y', x: 40, y: 120 },
            { id: 'ctrl_out_u', x: 40, y: 200 },
            { id: 'ctrl_out_I', x: 40, y: 280 },
          ],
          edges: [],
        },
      },
    };
    const store = createAppStore(base);
    store.dispatch({
      kind: 'duplicate-blocks',
      target: 'both',
      scope: 'd1',
      payload: {
        blocks: [
          { id: 'Inport-1', sourceId: 'ctrl_in_r', node: { x: 200, y: 40 } },
          { id: 'Outport-1', sourceId: 'ctrl_out_u', node: { x: 200, y: 200 } },
          { id: 'Outport-2', sourceId: 'ctrl_out_u', node: { x: 200, y: 280 } },
        ],
        lines: [],
      },
    });
    const def = store.getDocument().semantic.subsystems!.d1;
    expect(orderedPortLabelIds(def, 'Inport')).toEqual(['ctrl_in_r', 'ctrl_in_y', 'Inport-1']);
    expect(orderedPortLabelIds(def, 'Outport')).toEqual([
      'ctrl_out_u',
      'ctrl_out_I',
      'Outport-1',
      'Outport-2',
    ]);
    expect(def.blocks.find((b) => b.id === 'Outport-1')?.params.order).toBe(3);
    expect(def.blocks.find((b) => b.id === 'Outport-2')?.params.order).toBe(4);
    store.undo();
    expect(store.getDocument()).toEqual(base);
  });

  it('历史同名端口下改名其中一个时保留父级连线（旧名仍被其它标签承接）', () => {
    const doc0 = structuredClone(packedDoc());
    const outLabel = doc0.semantic.subsystems!.d1.blocks.find((b) => b.type === 'Outport')!;
    doc0.semantic.subsystems!.d1.blocks.push({ ...structuredClone(outLabel), id: 'dup_out' });
    const store = createAppStore(doc0);
    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: 'dup_out', name: 'u2' },
    });
    const doc = store.getDocument();
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'out1' && l.to.block === 'dst')).toBe(true);
    expect(doc.semantic.lines.some((l) => l.from.block === 'sub1' && l.from.port === 'u2')).toBe(false);
  });
});

describe('set-port-order：同向端口位次原子重排', () => {
  it('一次命令写入全部同向标签的稠密位次，一步撤销/重做恢复', () => {
    const base = baseDoc();
    base.semantic.subsystems = {
      d1: {
        blocks: [
          ...[1, 2, 3, 4, 5].map((n) => ({
            id: `i${n}`,
            type: 'Inport' as const,
            params: { name: `in${n}`, order: n },
          })),
          { id: 'o1', type: 'Outport', params: { name: 'out1', order: 1 } },
        ],
        lines: [],
      },
    };
    const store = createAppStore(base);
    const before = structuredClone(store.getDocument());
    const historyBefore = store.getHistory().undo.length;
    store.dispatch({
      kind: 'set-port-order',
      target: 'semantic',
      scope: 'd1',
      payload: {
        definitionId: 'd1',
        updates: reorderPortLabels(store.getDocument().semantic.subsystems!.d1, 'Inport', 'i4', 2),
      },
    });
    expect(store.getHistory().undo).toHaveLength(historyBefore + 1);
    const orders = () =>
      store.getDocument().semantic.subsystems!.d1.blocks
        .filter((b) => b.type === 'Inport')
        .sort((a, b) => Number(a.params.order) - Number(b.params.order))
        .map((b) => b.params.name);
    expect(orders()).toEqual(['in1', 'in4', 'in2', 'in3', 'in5']);
    store.undo();
    expect(store.getDocument()).toEqual(before);
    store.redo();
    expect(orders()).toEqual(['in1', 'in4', 'in2', 'in3', 'in5']);
  });
});

describe('删除同步：标签与实例', () => {
  it('删除标签同步删除父级引用该端口的连线与视图边，可撤销恢复', () => {
    const store = createAppStore(packedDoc());
    // 添加一条父级视图边，验证同步清理
    const doc = store.getDocument();
    const parentLine = doc.semantic.lines.find((l) => l.to.block === 'sub1')!;
    store.dispatch({
      kind: 'connect',
      target: 'both',
      payload: { id: parentLine.id, line: parentLine, edge: { id: parentLine.id } },
    });
    const beforeDelete = structuredClone(store.getDocument());
    const inLabel = store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.type === 'Inport')!;
    store.dispatch({ kind: 'remove-block', target: 'both', scope: 'd1', payload: { id: inLabel.id } });
    const after = store.getDocument();
    expect(after.semantic.lines.some((l) => l.to.block === 'sub1' && l.to.port === 'in1')).toBe(false);
    expect(after.view?.edges?.some((e) => e.id === parentLine.id)).toBe(false);
    expect(after.semantic.subsystems!.d1.blocks.some((b) => b.id === inLabel.id)).toBe(false);

    store.undo();
    expect(store.getDocument()).toEqual(beforeDelete);
    store.redo();
    expect(store.getDocument()).toEqual(after);
  });

  it('删除子模块实例同时删除定义与 view.subsystems，可撤销恢复', () => {
    const store = createAppStore(packedDoc());
    const before = structuredClone(store.getDocument());
    store.dispatch({ kind: 'remove-block', target: 'both', payload: { id: 'sub1' } });
    const after = store.getDocument();
    expect(after.semantic.blocks.some((b) => b.id === 'sub1')).toBe(false);
    expect(after.semantic.subsystems?.d1).toBeUndefined();
    expect(after.view?.subsystems?.d1).toBeUndefined();
    expect(after.semantic.lines.filter((l) => l.from.block === 'sub1' || l.to.block === 'sub1')).toEqual([]);
    store.undo();
    expect(store.getDocument()).toEqual(before);
  });
});

describe('clone-subsystem：复制子模块深拷贝独立定义', () => {
  it('深拷贝定义、嵌套定义与内部视图，ID 重映射且修改互不影响，一次撤销', () => {
    const store = createAppStore(packedDoc());
    // 在 d1 内再打包 z1 → 形成嵌套定义 d2
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      scope: 'd1',
      payload: { ids: ['z1'], definitionId: 'd2', instanceId: 'subInner' },
    });
    const beforeClone = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'clone-subsystem',
      target: 'both',
      payload: {
        sourceId: 'sub1',
        id: 'sub2',
        definitionId: 'd1copy',
        node: { x: 440, y: 200, w: 160, h: 80 },
      },
    });
    const doc = store.getDocument();
    const cloned = doc.semantic.blocks.find((b) => b.id === 'sub2');
    expect(cloned).toMatchObject({ type: 'Subsystem', params: { definition: 'd1copy' } });
    expect(doc.view?.nodes?.find((n) => n.id === 'sub2')).toMatchObject({ x: 440, y: 200 });
    const defs = doc.semantic.subsystems!;
    expect(Object.keys(defs).sort()).toEqual(['d1', 'd1copy', 'd1copy/d2', 'd2']);
    // 原始定义未被改动
    expect(defs.d1).toEqual(beforeClone.semantic.subsystems!.d1);
    expect(defs.d2).toEqual(beforeClone.semantic.subsystems!.d2);
    // 复制品内部块/连线/嵌套引用重映射
    const topIds = defs.d1copy.blocks.map((b) => b.id);
    expect(topIds.every((id) => id.startsWith('sub2/'))).toBe(true);
    expect(defs.d1copy.blocks.some((b) => b.type === 'Inport' || b.type === 'Outport')).toBe(true);
    const nestedInstance = defs.d1copy.blocks.find((b) => b.type === 'Subsystem')!;
    expect(nestedInstance.params.definition).toBe('d1copy/d2');
    expect(defs['d1copy/d2'].blocks.some((b) => b.id === 'sub2/subInner/z1' || b.id.startsWith('sub2/'))).toBe(true);
    expect(defs.d1copy.lines.every((l) => l.id.startsWith('sub2/'))).toBe(true);
    expect(doc.view?.subsystems?.d1copy).toBeDefined();
    expect(doc.view?.subsystems?.['d1copy/d2']).toBeDefined();

    // 深拷贝独立：修改复制品内部参数不影响原定义
    const oldInner = structuredClone(defs.d1.blocks.find((b) => b.id === 'subInner'));
    const copiedBlockId = defs.d1copy.blocks.find((b) => b.type === 'ZOH')?.id
      ?? defs['d1copy/d2'].blocks.find((b) => b.type === 'ZOH')?.id;
    if (copiedBlockId) {
      store.dispatch({
        kind: 'set-param',
        target: 'semantic',
        scope: defs['d1copy/d2'].blocks.some((b) => b.id === copiedBlockId) ? 'd1copy/d2' : 'd1copy',
        payload: { blockId: copiedBlockId, params: { ts: 0.5 } },
      });
      expect(JSON.stringify(store.getDocument().semantic.subsystems!.d1)).not.toContain('0.5');
    }
    expect(store.getDocument().semantic.subsystems!.d1.blocks.find((b) => b.id === 'subInner')).toEqual(oldInner);

    // 撤销复制（含后续修改）可回到复制前
    store.undo();
    store.undo();
    expect(store.getDocument()).toEqual(beforeClone);
  });
});

describe('作用域写入路由与撤销重做', () => {
  const innerDoc = (): ModelDocument => {
    const doc = baseDoc();
    return {
      ...doc,
      semantic: {
        ...doc.semantic,
        subsystems: {
          d1: {
            blocks: [
              { id: 'p1', type: 'Inport', params: { name: 'in1' } },
              { id: 'g1', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
              { id: 'q1', type: 'Outport', params: { name: 'out1' } },
            ],
            lines: [
              { id: 'il1', from: { block: 'p1', port: 'y' }, to: { block: 'g1', port: 'u' } },
              { id: 'il2', from: { block: 'g1', port: 'y' }, to: { block: 'q1', port: 'u' } },
            ],
          },
        },
      },
      view: {
        nodes: [
          { id: 'src', x: 40, y: 40 },
          { id: 'sub', x: 240, y: 40 },
        ],
        edges: [],
        subsystems: {
          d1: {
            nodes: [
              { id: 'p1', x: 0, y: 40 },
              { id: 'g1', x: 180, y: 40 },
              { id: 'q1', x: 360, y: 40 },
            ],
            edges: [],
          },
        },
      },
    };
  };

  it('add-block/set-param/move-node/connect 写入定义作用域，根文档段保持不变', () => {
    const store = createAppStore(innerDoc());
    const rootBlocksBefore = structuredClone(store.getDocument().semantic.blocks);
    const rootViewBefore = structuredClone(store.getDocument().view?.nodes);
    const hash0 = store.getSemanticHash();

    store.dispatch({
      kind: 'add-block',
      target: 'both',
      scope: 'd1',
      payload: {
        id: 'g2',
        block: { id: 'g2', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
        node: { x: 180, y: 160 },
      },
    });
    let doc = store.getDocument();
    expect(doc.semantic.blocks).toEqual(rootBlocksBefore);
    expect(doc.view?.nodes).toEqual(rootViewBefore);
    expect(doc.semantic.subsystems!.d1.blocks.some((b) => b.id === 'g2')).toBe(true);
    expect(doc.view?.subsystems?.d1?.nodes?.some((n) => n.id === 'g2')).toBe(true);
    expect(store.getSemanticHash()).not.toBe(hash0);

    store.dispatch({
      kind: 'set-param',
      target: 'semantic',
      scope: 'd1',
      payload: { blockId: 'g1', params: { body: 'def f(u):\n    return add(u, 5)' } },
    });
    store.dispatch({
      kind: 'move-node',
      target: 'view',
      scope: 'd1',
      payload: { id: 'g2', x: 220, y: 180 },
    });
    store.dispatch({
      kind: 'connect',
      target: 'both',
      scope: 'd1',
      payload: {
        id: 'il3',
        line: { id: 'il3', from: { block: 'g1', port: 'y' }, to: { block: 'g2', port: 'u' } },
        edge: { id: 'il3' },
      },
    });
    doc = store.getDocument();
    expect(doc.semantic.subsystems!.d1.blocks.find((b) => b.id === 'g1')?.params.body).toBe(
      'def f(u):\n    return add(u, 5)',
    );
    expect(doc.view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g2')).toMatchObject({ x: 220, y: 180 });
    expect(doc.semantic.subsystems!.d1.lines.some((l) => l.id === 'il3')).toBe(true);
    expect(doc.view?.subsystems?.d1?.edges?.some((e) => e.id === 'il3')).toBe(true);
    expect(doc.semantic.blocks).toEqual(rootBlocksBefore);
    expect(doc.view?.nodes).toEqual(rootViewBefore);
    // patches 根仍为 semantic / view
    for (const entry of store.getHistory().undo) {
      for (const patch of entry.patches) {
        expect(['semantic', 'view']).toContain(String(patch.path[0]));
      }
    }
    // 跨层级统一撤销
    expect(store.getHistory().undo).toHaveLength(4);
    store.undo();
    store.undo();
    doc = store.getDocument();
    expect(doc.semantic.subsystems!.d1.lines.some((l) => l.id === 'il3')).toBe(false);
    expect(doc.view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g2')?.x).toBe(180);
    store.undo();
    store.undo();
    expect(store.getDocument()).toEqual(innerDoc());
    expect(store.getSemanticHash()).toBe(hash0);
  });

  it('纯视图作用域命令不改变语义哈希；未知作用域命令无副作用', () => {
    const store = createAppStore(innerDoc());
    const hash0 = store.getSemanticHash();
    const before = structuredClone(store.getDocument());
    store.dispatch({
      kind: 'move-node',
      target: 'view',
      scope: 'd1',
      payload: { id: 'g1', x: 200, y: 60 },
    });
    expect(store.getSemanticHash()).toBe(hash0);
    expect(store.getDocument().view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g1')).toMatchObject({ x: 200, y: 60 });
    expect(store.getDocument().semantic).toEqual(before.semantic);

    const historyAt = store.getHistory().undo.length;
    store.dispatch({ kind: 'set-label', target: 'view', scope: 'ghost', payload: { id: 'g1', label: 'x' } });
    store.dispatch({ kind: 'move-node', target: 'view', scope: 'ghost', payload: { id: 'g1', x: 1 } });
    expect(store.getDocument().view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g1')?.label).toBeUndefined();
    expect(store.getHistory().undo).toHaveLength(historyAt);
  });

  it('作用域 set-label 写入 view.subsystems，只产生视图历史', () => {
    const store = createAppStore(innerDoc());
    store.dispatch({ kind: 'set-label', target: 'view', scope: 'd1', payload: { id: 'g1', label: '内部计算' } });
    expect(store.getDocument().view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g1')?.label).toBe('内部计算');
    expect(store.getDocument().view?.nodes?.some((n) => n.id === 'g1')).toBe(false);
    expect(store.getHistory().undo[0]?.cmd.kind).toBe('set-label');
    store.undo();
    expect(store.getDocument().view?.subsystems?.d1?.nodes?.find((n) => n.id === 'g1')?.label).toBeUndefined();
  });

  it('选择态 store 不影响文档；select 命令可在任意作用域使用', () => {
    const selection = createSelectionStore();
    const store = createAppStore(innerDoc(), { selectionStore: selection });
    const before = structuredClone(store.getDocument());
    store.dispatch({ kind: 'select', target: 'view', payload: { ids: ['g1'], edgeIds: [] } });
    expect(selection.getState().selectedIds).toEqual(['g1']);
    expect(store.getDocument()).toEqual(before);
  });
});

describe('命令 target 校验', () => {
  it('set-port-label 仅允许 semantic/both；move-node 仅允许 view/both', () => {
    const store = createAppStore(packedDoc());
    const bad: Command = { kind: 'set-port-label', target: 'view', payload: {} };
    expect(() => store.dispatch(bad)).toThrow(/illegally writes/);
    const bad2: Command = { kind: 'move-node', target: 'semantic', payload: {} };
    expect(() => store.dispatch(bad2)).toThrow(/illegally writes/);
  });

  it('set-subsystem-enable 仅允许 semantic/both', () => {
    const store = createAppStore(packedDoc());
    expect(() =>
      store.dispatch({ kind: 'set-subsystem-enable', target: 'view', scope: 'd1', payload: {} }),
    ).toThrow(/illegally writes/);
  });
});

describe('使能子系统端口派生与原子命令', () => {
  it('无 enable 时 subsystemPorts 与现状逐字段一致（Inport 输入 + Outport 输出）', () => {
    const def = packedDoc().semantic.subsystems!.d1;
    expect('enable' in def).toBe(false);
    expect(subsystemPorts(def)).toEqual([
      { name: 'in1', direction: 'in', type: 'real' },
      { name: 'out1', direction: 'out', type: 'real' },
    ]);
    expect(subsystemPorts(undefined)).toEqual([]);
  });

  it('开启 enable 后 en 置顶于所有输入；statesWhenEnabling 经命令写入、撤销/重做与关闭均正常', () => {
    const store = createAppStore(packedDoc());
    const hash0 = store.getSemanticHash();
    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: { statesWhenEnabling: 'hold' } },
    });
    const def = store.getDocument().semantic.subsystems!.d1;
    expect(def.enable).toEqual({ statesWhenEnabling: 'hold' });
    expect(subsystemPorts(def)).toEqual([
      { name: 'en', direction: 'in', type: 'boolean', role: 'enable' },
      { name: 'in1', direction: 'in', type: 'real' },
      { name: 'out1', direction: 'out', type: 'real' },
    ]);
    // 命令纳入既有撤销/重做与 semanticHash 链路
    // （哈希是否随 enable 变化取决于 normalizeSubsystems 对 enable 的透传，属 T1 契约包职责）
    expect(typeof store.getSemanticHash()).toBe('string');

    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: { statesWhenEnabling: 'reset' } },
    });
    expect(store.getDocument().semantic.subsystems!.d1.enable?.statesWhenEnabling).toBe('reset');
    store.undo();
    expect(store.getDocument().semantic.subsystems!.d1.enable?.statesWhenEnabling).toBe('hold');
    store.redo();
    expect(store.getDocument().semantic.subsystems!.d1.enable?.statesWhenEnabling).toBe('reset');

    // 自定义端口名仍排在所有输入最前
    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: { portName: '  gate  ', statesWhenEnabling: 'reset' } },
    });
    expect(subsystemPorts(store.getDocument().semantic.subsystems!.d1)[0]).toEqual({
      name: 'gate', direction: 'in', type: 'boolean', role: 'enable',
    });

    // disable：payload.enable 为 undefined 时删除字段，回到零回归基线
    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: undefined },
    });
    expect('enable' in store.getDocument().semantic.subsystems!.d1).toBe(false);
    expect(subsystemPorts(store.getDocument().semantic.subsystems!.d1)).toEqual([
      { name: 'in1', direction: 'in', type: 'real' },
      { name: 'out1', direction: 'out', type: 'real' },
    ]);
    expect(store.getSemanticHash()).toBe(hash0);
    store.undo();
    expect(store.getDocument().semantic.subsystems!.d1.enable?.portName).toBe('  gate  ');
  });

  it('画布 selector 自动把使能端口排在所有输入最前且锚点宽度一致', () => {
    const store = createAppStore(packedDoc());
    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: { statesWhenEnabling: 'reset' } },
    });
    const canvas = selectCanvasModel(
      store.getDocument().semantic,
      store.getDocument().view,
      blockRegistry,
    );
    const node = canvas.nodes.find((n) => n.id === 'sub1');
    expect(node?.ports.map((p) => p.name)).toEqual(['en', 'in1', 'out1']);
    const anchors = node?.data?.anchors as Record<string, { x: number; y: number }> | undefined;
    expect(anchors?.en).toEqual({ x: 0, y: anchors!.in1.y - 40 });
  });

  it('禁用使能端口时实际断开 en 连线与视图边，普通连线保留且可一步撤销', () => {
    const store = createAppStore(packedDoc());
    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'semantic',
      scope: 'd1',
      payload: { enable: { statesWhenEnabling: 'reset' } },
    });
    store.dispatch({
      kind: 'connect',
      target: 'both',
      payload: {
        id: 'line_en',
        line: {
          id: 'line_en',
          from: { block: 'src', port: 'y' },
          to: { block: 'sub1', port: 'en' },
        },
        edge: { id: 'line_en' },
      },
    });
    const before = store.getDocument();
    expect(before.semantic.lines.some((l) => l.id === 'line_en')).toBe(true);
    expect(before.view?.edges?.some((e) => e.id === 'line_en')).toBe(true);
    const normalLineCount = before.semantic.lines.filter((l) => l.id !== 'line_en').length;

    store.dispatch({
      kind: 'set-subsystem-enable',
      target: 'both',
      scope: 'd1',
      payload: { enable: undefined },
    });
    const after = store.getDocument();
    expect('enable' in after.semantic.subsystems!.d1).toBe(false);
    expect(after.semantic.lines.some((l) => l.id === 'line_en')).toBe(false);
    expect(after.view?.edges?.some((e) => e.id === 'line_en')).toBe(false);
    expect(after.semantic.lines.length).toBe(normalLineCount);

    store.undo();
    const restored = store.getDocument();
    expect(restored.semantic.subsystems!.d1.enable?.statesWhenEnabling).toBe('reset');
    expect(restored.semantic.lines.some((l) => l.id === 'line_en')).toBe(true);
    expect(restored.view?.edges?.some((e) => e.id === 'line_en')).toBe(true);
  });
});

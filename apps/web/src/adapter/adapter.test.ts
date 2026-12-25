/**
 * T17 契约测试：事件 → Command → selector → 画布闭环。
 *
 * 严格同波次隔离：只用 T00 冻结契约（`@ode/contracts`）、自建 ModelDocument
 * 与 mock store / mock BlockRegistry；不 import T18 store 或任何同批其它卡实现。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { EdgeChangeset, NodeChangeset } from '@xyflow/react';
import {
  semanticHash,
  type AppStore,
  type BlockRegistry,
  type BlockSpec,
  type Command,
  type ModelDocument,
  type StoreListener,
  type ViewSelector,
} from '@ode/contracts';
import {
  createEditorAdapter,
  createViewSelector,
  foldEvent,
  GRID_SIZE,
  nodePortAnchors,
  portAnchors,
  selectCanvasModel,
  type AdapterEvent,
} from './index';
import {
  createFlowBridge,
  flowEventFromConnection,
  flowEventsFromEdgeChanges,
  flowEventsFromNodeChanges,
  isTargetPortOccupied,
  isValidFlowConnection,
  resolveConnectionFromEdgeDrop,
  toFlowEdges,
  toFlowNodes,
  type CanvasSelection,
  type FlowBridge,
  type FlowEdge,
  type FlowNode,
} from './xyflow';

/* -------------------------- mock 注册表 / 文档 --------------------------- */

const SPEC_PORTS: Record<string, BlockSpec> = {
  Integrator: {
    id: 'Integrator',
    kind: 'state',
    ports: [
      { name: 'dx', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: { type: 'object' },
    isStateElement: true,
    codegen: { enabled: true },
  },
  Compute: {
    id: 'Compute',
    kind: 'compute',
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'v', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: { type: 'object' },
    isStateElement: false,
    codegen: { enabled: true },
  },
  UnitDelay: {
    id: 'UnitDelay',
    kind: 'state',
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: { type: 'object' },
    isStateElement: true,
    codegen: { enabled: true },
  },
};

const registry: BlockRegistry = {
  specs: SPEC_PORTS,
  get: (id) => SPEC_PORTS[id],
  has: (id) => id in SPEC_PORTS,
  list: () => Object.values(SPEC_PORTS),
};

function makeDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'model-1',
    name: 'demo',
    semantic: {
      blocks: [
        { id: 'b1', type: 'Integrator', params: { x0: 0 } },
        { id: 'b2', type: 'Compute', params: { body: 'y = u + 1' } },
        { id: 'b3', type: 'UnitDelay', params: {} },
      ],
      lines: [{ id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'u' } }],
      boundaries: { inputs: [], constants: { k: 1 } },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: {
      nodes: [
        { id: 'b1', x: 41, y: 58, w: 163, h: 83 },
        { id: 'ghost', x: 999, y: 999 },
      ],
      edges: [
        { id: 'l1', points: [[13, 27], [51, 63]] },
        { id: 'ghost-edge', points: [[1, 2]] },
      ],
    },
  };
}

/* ------------------------------ mock store ------------------------------- */

interface MockStore extends AppStore {
  readonly dispatched: Command[];
  readonly semanticSnapshots: string[];
  load(document: ModelDocument): void;
}

function applyCommand(document: ModelDocument, cmd: Command): ModelDocument {
  const p = cmd.payload as Record<string, unknown>;
  const doc = document;
  const view = (doc.view ??= { nodes: [], edges: [] });
  const nodes = (view.nodes ??= []);
  const edges = (view.edges ??= []);
  switch (cmd.kind) {
    case 'move-node': {
      const patches = Array.isArray(p.nodes) ? (p.nodes as Array<Record<string, unknown>>) : [];
      for (const patch of patches) {
        const id = patch.id as string;
        const node = nodes.find((n) => n.id === id);
        if (!node) continue;
        if (typeof patch.x === 'number') node.x = patch.x;
        if (typeof patch.y === 'number') node.y = patch.y;
        if (typeof patch.w === 'number') node.w = patch.w;
        if (typeof patch.h === 'number') node.h = patch.h;
      }
      if (Array.isArray(p.points) && typeof p.id === 'string') {
        const edge = edges.find((e) => e.id === p.id);
        if (edge) edge.points = p.points as Array<[number, number]>;
      }
      break;
    }
    case 'connect': {
      // 与 store 的 connect upsert 语义对齐：同 id 更新端点、保留其它字段；视图边清空折点
      const line = p.line as { id: string; from: { block: string; port: string }; to: { block: string; port: string } };
      const existingLine = doc.semantic.lines.find((item) => item.id === line.id);
      if (existingLine) {
        existingLine.from = { ...line.from };
        existingLine.to = { ...line.to };
      } else {
        doc.semantic.lines.push({ id: line.id, from: { ...line.from }, to: { ...line.to } });
      }
      const edgeId = (p.edge as { id?: string } | undefined)?.id ?? line.id;
      const edgeIndex = edges.findIndex((edge) => edge.id === edgeId);
      if (edgeIndex >= 0) edges[edgeIndex] = { id: edgeId };
      else edges.push({ id: edgeId });
      break;
    }
    case 'disconnect': {
      const id = p.id as string;
      doc.semantic.lines = doc.semantic.lines.filter((line) => line.id !== id);
      view.edges = edges.filter((edge) => edge.id !== id);
      break;
    }
    case 'add-block': {
      const block = p.block as { id: string; type: ModelDocument['semantic']['blocks'][number]['type']; params: Record<string, unknown> };
      doc.semantic.blocks.push({ ...block });
      nodes.push({ id: block.id, x: (p.x as number) ?? 0, y: (p.y as number) ?? 0 });
      break;
    }
    case 'remove-block': {
      const id = p.id as string;
      doc.semantic.blocks = doc.semantic.blocks.filter((block) => block.id !== id);
      doc.semantic.lines = doc.semantic.lines.filter(
        (line) => line.from.block !== id && line.to.block !== id,
      );
      view.nodes = nodes.filter((node) => node.id !== id);
      break;
    }
    default:
      break;
  }
  return doc;
}

function createMockStore(initial: ModelDocument): MockStore {
  let document = structuredClone(initial);
  let hash = semanticHash(document.semantic);
  let needsCompile = false;
  const dispatched: Command[] = [];
  const semanticSnapshots: string[] = [JSON.stringify(document.semantic)];
  const listeners = new Set<StoreListener>();
  const store: MockStore = {
    dispatched,
    semanticSnapshots,
    getDocument: () => document,
    getSemantic: () => document.semantic,
    getView: () => document.view,
    dispatch(cmd) {
      dispatched.push(cmd);
      if (cmd.kind === 'select') return; // 选中态独立，不写 ModelDocument
      document = applyCommand(structuredClone(document), cmd);
      const nextSnapshot = JSON.stringify(document.semantic);
      semanticSnapshots.push(nextSnapshot);
      const nextHash = semanticHash(document.semantic);
      if (nextHash !== hash) {
        hash = nextHash;
        needsCompile = true;
      }
      for (const listener of [...listeners]) listener(document, cmd);
    },
    undo() {},
    redo() {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSemanticHash: () => hash,
    needsCompile: () => needsCompile,
    load(next) {
      document = structuredClone(next);
      hash = semanticHash(document.semantic);
      for (const listener of [...listeners]) listener(document);
    },
  };
  return store;
}

function nodeById(canvas: { nodes: Array<{ id: string; x: number; y: number; w?: number; h?: number }> }, id: string) {
  return canvas.nodes.find((node) => node.id === id);
}

/* --------------------------------- 测试 --------------------------------- */

describe('T17 selector：semantic + view → 受控画布', () => {
  it('冻结 ViewSelector 签名可用；端口只由 BlockSpec.ports 生成', () => {
    const selector: ViewSelector = selectCanvasModel;
    const canvas = selector(makeDocument().semantic, makeDocument().view, registry);
    expect(canvas.nodes.map((n) => n.id)).toEqual(['b1', 'b2', 'b3']);
    const compute = canvas.nodes.find((n) => n.id === 'b2')!;
    expect(compute.ports.map((p) => p.name)).toEqual(['u', 'v', 'y']);
    expect(compute.ports.map((p) => p.direction)).toEqual(['in', 'in', 'out']);
    expect(canvas.edges).toHaveLength(1);
    expect(canvas.edges[0]).toMatchObject({
      source: 'b1',
      sourceHandle: 'y',
      target: 'b2',
      targetHandle: 'u',
    });
    // 不得出现库默认句柄名 / 自定义端口名
    expect(new Set(canvas.edges.flatMap((e) => [e.sourceHandle, e.targetHandle]))).toEqual(
      new Set(['y', 'u']),
    );
  });

  it('view 覆盖几何且量化到网格；孤儿视图节点/折点静默丢弃', () => {
    const doc = makeDocument();
    const canvas = selectCanvasModel(doc.semantic, doc.view, registry);
    const b1 = nodeById(canvas, 'b1')!;
    expect([b1.x, b1.y, b1.w, b1.h]).toEqual([40, 60, 160, 80]);
    expect([b1.x, b1.y, b1.w!, b1.h!].every((v) => v % GRID_SIZE === 0)).toBe(true);
    expect(canvas.nodes.some((n) => n.id === 'ghost')).toBe(false);
    expect(canvas.edges.some((e) => e.id === 'ghost-edge')).toBe(false);
    expect(canvas.edges[0].points).toEqual([[20, 20], [60, 60]]);
  });

  it('缺 view.nodes 与删除整段 view 都能渲染，且语义哈希不变', () => {
    const doc = makeDocument();
    const hash = semanticHash(doc.semantic);
    const noNodes = selectCanvasModel(doc.semantic, { ...doc.view, nodes: undefined }, registry);
    const noView = selectCanvasModel(doc.semantic, undefined, registry);
    expect(noNodes.nodes).toHaveLength(3);
    expect(noView.nodes).toHaveLength(3);
    expect(noView.edges).toHaveLength(1);
    // 默认网格布局：坐标均为网格整数倍且互不重叠
    const keys = noView.nodes.map((n) => `${n.x},${n.y}`);
    expect(new Set(keys).size).toBe(3);
    expect(noView.nodes.every((n) => n.x % GRID_SIZE === 0 && n.y % GRID_SIZE === 0)).toBe(true);
    expect(noView.nodes.map((n) => n.ports.length)).toEqual([2, 3, 2]);
    expect(semanticHash(doc.semantic)).toBe(hash);
    const otherView = { ...doc.view, nodes: [{ id: 'b1', x: 800, y: 600 }] };
    expect(semanticHash({ ...doc, view: otherView }.semantic)).toBe(hash);
    expect(semanticHash({ ...doc, view: undefined }.semantic)).toBe(hash);
  });

  it('端口锚点是节点内相对坐标，与 BlockSpec.ports 同名', () => {
    const ports = SPEC_PORTS.Compute.ports;
    const anchors = portAnchors(ports, 160, 80);
    expect(Object.keys(anchors)).toEqual(['u', 'v', 'y']);
    expect(anchors.u.x).toBe(0);
    expect(anchors.v.x).toBe(0);
    expect(anchors.y.x).toBe(160);
    for (const anchor of Object.values(anchors)) {
      expect(anchor.y).toBeGreaterThan(0);
      expect(anchor.y).toBeLessThan(80);
    }
    const canvas = createViewSelector()(makeDocument().semantic, undefined, registry);
    expect(nodePortAnchors(canvas.nodes[1])).toEqual(anchors);
  });

  it('受控 nodes/edges 可映射为库节点/边，句柄名不自行编造', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    const nodes = toFlowNodes(canvas, { nodeIds: ['b1'], edgeIds: [] });
    const edges = toFlowEdges(canvas, { nodeIds: [], edgeIds: [] });
    expect(nodes.every((n) => n.type === 'ode-block')).toBe(true);
    expect(nodes.find((n) => n.id === 'b1')!.selected).toBe(true);
    expect(nodes.every((n) => n.position.x % GRID_SIZE === 0)).toBe(true);
    expect(edges[0].sourceHandle).toBe('y');
    expect(edges[0].targetHandle).toBe('u');
  });
});

describe('T17 闭环：事件 → Command → selector → 画布', () => {
  function setup() {
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter();
    const seen: Command[] = [];
    const unsubscribe = adapter.subscribe((cmd) => seen.push(cmd));
    adapter.mount({}, store, registry); // 非 DOM 容器 → headless 受控桥接
    return { store, adapter, seen, unsubscribe };
  }

  it('mount 后由 selector 派生受控画布；订阅可收到所有 Command', () => {
    const { store, adapter, seen, unsubscribe } = setup();
    expect(adapter.getCanvas().nodes).toHaveLength(3);
    expect(adapter.getCanvas().edges).toHaveLength(1);
    const cmd = adapter.handleEvent({ type: 'select', ids: ['b2'] });
    expect(cmd).toHaveLength(1);
    expect(seen).toEqual(cmd);
    expect(adapter.getSelection().nodeIds).toEqual(['b2']);
    unsubscribe();
    adapter.handleEvent({ type: 'select', ids: ['b1'] });
    expect(seen).toHaveLength(1); // 订阅已取消
    expect(store.dispatched).toHaveLength(2); // 事件仍折成 Command 交给 store
    adapter.destroy();
    expect(adapter.getCanvas().nodes).toHaveLength(0);
    expect(adapter.isMounted()).toBe(false);
  });

  it('拖动只产生 view 变更，语义哈希不变，画布单向量化刷新', () => {
    const { store, adapter, seen } = setup();
    const beforeHash = store.getSemanticHash();
    const beforeSemantic = JSON.stringify(store.getSemantic());
    const beforeCompile = store.needsCompile();
    const commands = adapter.handleEvent({ type: 'move-node', nodes: [{ id: 'b1', x: 137, y: 93 }] });
    expect(commands).toHaveLength(1);
    expect(commands[0].kind).toBe('move-node');
    expect(commands[0].target).toBe('view');
    expect(commands[0].payload).toEqual({ nodes: [{ id: 'b1', x: 140, y: 100 }] });
    expect(seen[0]).toEqual(commands[0]);
    expect(store.dispatched).toEqual(commands);
    expect(store.getView()!.nodes!.find((n) => n.id === 'b1')).toMatchObject({ x: 140, y: 100 });
    expect(nodeById(adapter.getCanvas(), 'b1')).toMatchObject({ x: 140, y: 100 });
    expect(store.getSemanticHash()).toBe(beforeHash);
    expect(JSON.stringify(store.getSemantic())).toBe(beforeSemantic);
    expect(store.needsCompile()).toBe(beforeCompile);
    expect(semanticHash(store.getSemantic())).toBe(beforeHash);
    adapter.destroy();
  });

  it('连线/删除/新增事件折成语义 Command 后由 selector 刷新画布', () => {
    const { store, adapter } = setup();
    const hashBefore = store.getSemanticHash();
    const connect: AdapterEvent = {
      type: 'connect',
      connection: { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u' },
    };
    const cmds = adapter.handleEvent(connect);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ kind: 'connect', target: 'both' });
    expect(store.getSemantic().lines).toHaveLength(2);
    expect(adapter.getCanvas().edges.map((e) => e.id)).toEqual(['l1', 'line-1']);
    expect(adapter.getCanvas().edges[1]).toMatchObject({
      source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u',
    });
    expect(store.getSemanticHash()).not.toBe(hashBefore);

    const invalid = adapter.handleEvent({
      type: 'connect',
      connection: { source: 'b2', sourceHandle: 'invented', target: 'b3', targetHandle: 'u' },
    });
    expect(invalid).toEqual([]);
    expect(adapter.getCanvas().edges).toHaveLength(2);

    const remove = adapter.handleEvent({ type: 'remove-edge', ids: ['line-1'] });
    expect(remove[0]).toMatchObject({ kind: 'disconnect', target: 'both' });
    expect(adapter.getCanvas().edges).toHaveLength(1);

    adapter.handleEvent({ type: 'remove-node', ids: ['b3'] });
    expect(adapter.getCanvas().nodes.map((n) => n.id)).toEqual(['b1', 'b2']);

    const add = adapter.handleEvent({ type: 'add-block', id: 'b4', blockType: 'ZOH', x: 7, y: 13 });
    expect(add).toEqual([]); // 注册表没有 ZOH → 不发明块类型
    adapter.handleEvent({ type: 'add-block', id: 'b4', blockType: 'Compute', x: 7, y: 13 });
    expect(adapter.getCanvas().nodes.map((n) => n.id)).toEqual(['b1', 'b2', 'b4']);
    expect(nodeById(adapter.getCanvas(), 'b4')).toMatchObject({ x: 0, y: 20 });
    expect(nodeById(adapter.getCanvas(), 'b4')!.w).toBe(160); // 默认几何
    const b4 = adapter.getCanvas().nodes.find((n) => n.id === 'b4')!;
    expect(b4.ports.map((p) => p.name)).toEqual(['u', 'v', 'y']);
    adapter.destroy();
  });

  it('库 change/connection 事件可折成 Command（真实库 API 仅在 adapter 内）', () => {
    const { store, adapter, seen } = setup();
    const changes = new NodeChangeset<FlowNode>([
      { id: 'b1', type: 'position', position: { x: 233, y: 187 }, dragging: false },
    ]);
    for (const event of flowEventsFromNodeChanges(changes)) adapter.handleEvent(event);
    const cmd = seen[0];
    expect(cmd).toMatchObject({ kind: 'move-node', target: 'view' });
    expect(cmd.payload).toEqual({ nodes: [{ id: 'b1', x: 240, y: 180 }] });
    expect(nodeById(adapter.getCanvas(), 'b1')).toMatchObject({ x: 240, y: 180 });

    const edgeChanges = new EdgeChangeset<FlowEdge>([{ id: 'l1', type: 'remove' }]);
    for (const event of flowEventsFromEdgeChanges(edgeChanges)) adapter.handleEvent(event);
    expect(store.getSemantic().lines).toHaveLength(0);
    expect(adapter.getCanvas().edges).toHaveLength(0);

    const connectionEvent = flowEventFromConnection({
      source: 'b1', sourceHandle: 'y', target: 'b2', targetHandle: 'u',
    });
    expect(foldEvent(connectionEvent, { context: { document: store.getDocument(), registry } })[0])
      .toMatchObject({ kind: 'connect', target: 'both' });
    adapter.destroy();
  });

  it('连线折点移动只写 view，且折点量化到网格', () => {
    const { store, adapter } = setup();
    const hash = store.getSemanticHash();
    const cmds = adapter.handleEvent({
      type: 'move-edge',
      id: 'l1',
      points: [[11, 19], [47, 51]],
    });
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({ kind: 'move-node', target: 'view' });
    expect(store.getView()!.edges!.find((e) => e.id === 'l1')!.points).toEqual([[20, 20], [40, 60]]);
    expect(adapter.getCanvas().edges[0].points).toEqual([[20, 20], [40, 60]]);
    expect(store.getSemanticHash()).toBe(hash);
    adapter.destroy();
  });

  it('诊断列表聚焦：ID → 视图节点 + 端口相对锚点 + offset', () => {
    const { adapter, seen } = setup();
    expect(adapter.locate('b2')!.id).toBe('b2');
    expect(adapter.locate('l1')!.id).toBe('b2'); // lineId → 目标视图节点
    expect(adapter.locate('missing')).toBeUndefined();
    adapter.focus({ blockId: 'b2', port: 'y', offset: { start: 3, end: 7 } } as never);
    expect(adapter.getFocus().id).toBe('b2');
    expect(adapter.getFocus().port).toBe('y');
    expect(adapter.getFocus().offset).toEqual({ start: 3, end: 7 });
    expect(adapter.getFocus().anchor).toEqual({ x: adapter.locate('b2')!.w, y: 40 });
    expect(adapter.getSelection().nodeIds).toEqual(['b2']);
    expect(seen.at(-1)).toMatchObject({ kind: 'select', target: 'view' });
    adapter.destroy();
  });

  it('删除整段 view 后 render 仍从 semantic 派生画布', () => {
    const { store, adapter } = setup();
    const doc = store.getDocument();
    store.load({ ...doc, view: undefined });
    expect(adapter.getCanvas().nodes).toHaveLength(3);
    expect(adapter.getCanvas().edges).toHaveLength(1);
    expect(adapter.getCanvas().nodes.every((n) => n.x % GRID_SIZE === 0)).toBe(true);
    adapter.render(store.getDocument());
    expect(adapter.getCanvas().nodes).toHaveLength(3);
    adapter.destroy();
  });
});

describe('T17 改接 / coalesce 透传 / 聚焦标记 / 桥接', () => {
  it('foldEvent reconnect：合法折成单条 connect（复用 id），非法返回 []', () => {
    const context = { document: makeDocument(), registry };
    const valid: AdapterEvent = {
      type: 'reconnect',
      id: 'l1',
      connection: { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u' },
    };
    const commands = foldEvent(valid, { context });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ kind: 'connect', target: 'both' });
    expect(commands[0].payload).toEqual({
      id: 'l1',
      line: {
        id: 'l1',
        from: { block: 'b2', port: 'y' },
        to: { block: 'b3', port: 'u' },
      },
      edge: { id: 'l1' },
    });
    // id 为空 / 端口不存在 / 方向颠倒 / 无上下文校验 → 均不产生 Command
    const badConnections = [
      { type: 'reconnect', id: '', connection: valid.connection },
      { type: 'reconnect', id: 'l1', connection: { source: 'b2', sourceHandle: 'invented', target: 'b3', targetHandle: 'u' } },
      { type: 'reconnect', id: 'l1', connection: { source: 'b2', sourceHandle: 'u', target: 'b3', targetHandle: 'u' } },
      { type: 'reconnect', id: 'l1', connection: { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'y' } },
      { type: 'reconnect', id: 'l1', connection: { source: 'b2', sourceHandle: 'y', target: 'ghost', targetHandle: 'u' } },
    ] as AdapterEvent[];
    for (const event of badConnections) expect(foldEvent(event, { context })).toEqual([]);
    expect(foldEvent(valid)).toEqual([]);
  });

  it('改接闭环：store 只更新既有线、清空视图折点，非法改接不写模型', () => {
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter();
    const seen: Command[] = [];
    adapter.subscribe((cmd) => seen.push(cmd));
    adapter.mount({}, store, registry);
    const beforeLines = store.getDocument().semantic.lines.length;
    const commands = adapter.handleEvent({
      type: 'reconnect',
      id: 'l1',
      connection: { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u' },
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ kind: 'connect', target: 'both' });
    expect(store.getDocument().semantic.lines).toHaveLength(beforeLines);
    expect(store.getDocument().semantic.lines[0]).toMatchObject({
      id: 'l1',
      from: { block: 'b2', port: 'y' },
      to: { block: 'b3', port: 'u' },
    });
    expect(adapter.getCanvas().edges).toHaveLength(1);
    expect(adapter.getCanvas().edges[0]).toMatchObject({
      id: 'l1',
      source: 'b2',
      sourceHandle: 'y',
      target: 'b3',
      targetHandle: 'u',
    });

    const seenBefore = seen.length;
    const documentBefore = structuredClone(store.getDocument());
    const invalid = adapter.handleEvent({
      type: 'reconnect',
      id: 'l1',
      connection: { source: 'b2', sourceHandle: 'u', target: 'b3', targetHandle: 'u' },
    });
    expect(invalid).toEqual([]);
    expect(seen).toHaveLength(seenBefore);
    expect(store.getDocument()).toEqual(documentBefore);
    adapter.destroy();
  });

  it('move-node coalesce 仅当存在时透传到 payload；flow change 可携带拖拽 token', () => {
    const context = { document: makeDocument(), registry };
    const withToken = foldEvent(
      { type: 'move-node', nodes: [{ id: 'b1', x: 41, y: 58 }], coalesce: 'drag-3' },
      { context },
    );
    expect(withToken[0].payload).toEqual({
      nodes: [{ id: 'b1', x: 40, y: 60 }],
      coalesce: 'drag-3',
    });
    const withoutToken = foldEvent(
      { type: 'move-node', nodes: [{ id: 'b1', x: 41, y: 58 }] },
      { context },
    );
    expect(withoutToken[0].payload).toEqual({ nodes: [{ id: 'b1', x: 40, y: 60 }] });
    expect('coalesce' in withoutToken[0].payload).toBe(false);
    const blankToken = foldEvent(
      { type: 'move-node', nodes: [{ id: 'b1', x: 41, y: 58 }], coalesce: '' },
      { context },
    );
    expect('coalesce' in blankToken[0].payload).toBe(false);

    const changes = new NodeChangeset<FlowNode>([
      { id: 'b1', type: 'position', position: { x: 233, y: 187 }, dragging: true },
    ]);
    const withCoalesce = flowEventsFromNodeChanges(changes, 'drag-7');
    expect(withCoalesce).toHaveLength(1);
    expect(withCoalesce[0]).toMatchObject({ type: 'move-node', coalesce: 'drag-7' });
    expect(flowEventsFromNodeChanges(changes)[0]).not.toHaveProperty('coalesce');
  });

  it('模块缩放：dimensions change 折成 move-node 的 w/h（网格量化、只写 view、语义哈希不变）', () => {
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter();
    adapter.mount({}, store, registry);
    const hashBefore = store.getSemanticHash();
    const changes = new NodeChangeset<FlowNode>([
      {
        id: 'b1',
        type: 'dimensions',
        resizing: true,
        dimensions: { width: 261, height: 141 },
      },
    ]);
    const events = flowEventsFromNodeChanges(changes, 'resize-1');
    expect(events).toEqual([
      {
        type: 'move-node',
        nodes: [{ id: 'b1', w: 261, h: 141 }],
        coalesce: 'resize-1',
      },
    ]);
    for (const event of events) adapter.handleEvent(event);
    expect(nodeById(adapter.getCanvas(), 'b1')).toMatchObject({ w: 260, h: 140 });
    expect(store.getDocument().view?.nodes?.find((node) => node.id === 'b1')).toMatchObject({
      w: 260,
      h: 140,
    });
    expect(store.getSemanticHash()).toBe(hashBefore);
    // 缩放后的端口锚点随新尺寸更新
    expect(adapter.locate('b1')!.w).toBe(260);
    adapter.destroy();
  });

  it('toFlowNodes 第三参输出 focused/focusedPort，缺省不输出', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    const plain = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(plain.every((node) => node.data.focused === undefined)).toBe(true);
    expect(plain.every((node) => node.data.focusedPort === undefined)).toBe(true);

    const focused = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] }, { id: 'b2', port: 'y' });
    const b2 = focused.find((node) => node.id === 'b2')!;
    expect(b2.data.focused).toBe(true);
    expect(b2.data.focusedPort).toBe('y');
    expect(focused.find((node) => node.id === 'b1')!.data.focused).toBeUndefined();

    const nodeOnly = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] }, { id: 'b1' });
    expect(nodeOnly.find((node) => node.id === 'b1')!.data.focused).toBe(true);
    expect(nodeOnly.find((node) => node.id === 'b1')!.data.focusedPort).toBeUndefined();
  });

  it('连接合法性：仅 out → in 且端口存在时为真，无端口数据返回 false', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    expect(
      isValidFlowConnection(canvas, { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u' }),
    ).toBe(true);
    expect(
      isValidFlowConnection(canvas, { source: 'b2', sourceHandle: 'u', target: 'b3', targetHandle: 'u' }),
    ).toBe(false);
    expect(
      isValidFlowConnection(canvas, { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'y' }),
    ).toBe(false);
    expect(
      isValidFlowConnection(canvas, { source: 'b1', sourceHandle: null, target: 'b3', targetHandle: 'u' }),
    ).toBe(false);
    expect(
      isValidFlowConnection(canvas, { source: 'missing', sourceHandle: 'y', target: 'b3', targetHandle: 'u' }),
    ).toBe(false);
    // 无端口数据的画布：一律 false
    const empty: typeof canvas = {
      nodes: canvas.nodes.map((node) => ({ ...node, ports: [] })),
      edges: [],
    };
    expect(
      isValidFlowConnection(empty, { source: 'b2', sourceHandle: 'y', target: 'b3', targetHandle: 'u' }),
    ).toBe(false);
  });

  it('连接合法性：输入端口单驱动，已占用端口拒绝第二条入线；改接排除原线', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    const second = { source: 'b3', sourceHandle: 'y', target: 'b2', targetHandle: 'u' };
    // makeDocument 已有 l1: b1.y -> b2.u
    expect(isTargetPortOccupied(canvas, second)).toBe(true);
    expect(isValidFlowConnection(canvas, second)).toBe(false);
    expect(
      isValidFlowConnection(canvas, { ...second, targetHandle: 'v' }),
    ).toBe(true);
    // 改接 l1 本身时排除原线即合法
    expect(isValidFlowConnection(canvas, second, 'l1')).toBe(true);
    expect(isTargetPortOccupied(canvas, second, 'l1')).toBe(false);
  });

  it('从输入端口拖到信号线：以该线原源端为源形成分支，目标端口已占用则拒绝', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    // l1: b1.y -> b2.u；从 b3.u 拖到 l1 上应连到 b1.y
    expect(resolveConnectionFromEdgeDrop(canvas, 'l1', { nodeId: 'b3', handleId: 'u' })).toEqual({
      source: 'b1',
      sourceHandle: 'y',
      target: 'b3',
      targetHandle: 'u',
    });
    // b2.u 已由 l1 驱动（单驱动），不得再分支到该端口
    expect(resolveConnectionFromEdgeDrop(canvas, 'l1', { nodeId: 'b2', handleId: 'u' })).toBeUndefined();
    // 不存在的线 / 不存在的输入端口
    expect(resolveConnectionFromEdgeDrop(canvas, 'missing', { nodeId: 'b3', handleId: 'u' })).toBeUndefined();
    expect(resolveConnectionFromEdgeDrop(canvas, 'l1', { nodeId: 'b3', handleId: 'y' })).toBeUndefined();
  });

  it('headless FlowBridge：toFlowPosition 安全返回 undefined，聚焦/更新/销毁静默', () => {
    const events: AdapterEvent[] = [];
    const notices: string[] = [];
    const bridge = createFlowBridge(
      (event) => events.push(event),
      (message) => notices.push(message),
    );
    expect(bridge.isMounted()).toBe(false);
    expect(bridge.toFlowPosition(120, 80)).toBeUndefined();
    expect(() => bridge.focusNode('b2')).not.toThrow();
    expect(() => bridge.mount({})).not.toThrow();
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    expect(() =>
      bridge.update(canvas, { nodeIds: ['b2'], edgeIds: [] }, { id: 'b2', port: 'y' }),
    ).not.toThrow();
    expect(bridge.toFlowPosition(10, 10)).toBeUndefined();
    expect(events).toEqual([]);
    expect(notices).toEqual([]);
    bridge.destroy();
    expect(bridge.isMounted()).toBe(false);
  });

  it('focus 保持 locate/focusState/选中语义，并经桥接居中节点与传递聚焦标记', () => {
    const updates: Array<{ focus: unknown }> = [];
    const focusedNodes: string[] = [];
    const bridge: FlowBridge = {
      mount() {},
      update(_canvas, _selection, focus) {
        updates.push({ focus });
      },
      toFlowPosition(clientX, clientY) {
        return { x: clientX + 1, y: clientY + 2 };
      },
      focusNode(id) {
        focusedNodes.push(id);
      },
      destroy() {},
      isMounted() {
        return true;
      },
    };
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter({ bridge });
    adapter.mount({}, store, registry);
    adapter.focus({ blockId: 'b2', port: 'y', offset: { start: 3, end: 7 } } as never);
    expect(adapter.locate('b2')!.id).toBe('b2');
    expect(adapter.getFocus()).toMatchObject({
      id: 'b2',
      port: 'y',
      offset: { start: 3, end: 7 },
      anchor: { x: adapter.locate('b2')!.w, y: 40 },
    });
    expect(adapter.getSelection().nodeIds).toEqual(['b2']);
    expect(focusedNodes).toEqual(['b2']);
    expect(updates.at(-1)!.focus).toEqual({ id: 'b2', port: 'y' });
    expect(adapter.toFlowPosition(10, 20)).toEqual({ x: 11, y: 22 });
    // 未知来源不改变焦点，也不触发居中
    adapter.focus({ blockId: 'missing' } as never);
    expect(adapter.getFocus().id).toBe('b2');
    expect(focusedNodes).toEqual(['b2']);
    // 提示通道可订阅/退订
    const off = adapter.subscribeNotice(() => {});
    expect(typeof off).toBe('function');
    off();
    adapter.destroy();
  });
});

describe('匹配项红框高亮：映射与 adapter 透传', () => {
  it('toFlowNodes 第 4 参命中且非选中时标记 matchHighlight，选中节点保留蓝框，缺省 3 参不标记', () => {
    const canvas = selectCanvasModel(makeDocument().semantic, undefined, registry);
    const selection = { nodeIds: ['b1'], edgeIds: [] };
    const plain = toFlowNodes(canvas, selection);
    expect(plain.every((node) => node.data.matchHighlight === undefined)).toBe(true);

    const marked = toFlowNodes(canvas, selection, undefined, new Set(['b1', 'b2']));
    expect(marked.find((node) => node.id === 'b1')!.data.matchHighlight).toBeUndefined();
    expect(marked.find((node) => node.id === 'b2')!.data.matchHighlight).toBe(true);
    expect(marked.find((node) => node.id === 'b3')!.data.matchHighlight).toBeUndefined();
    // 组件仅对 matchHighlight === true 输出 data-match-highlight（共用 OdeBlockFace 绘制）
    const base = join(process.cwd(), 'apps', 'web', 'src');
    expect(
      `${readFileSync(join(base, 'adapter', 'xyflow.ts'), 'utf8')}\n${readFileSync(join(base, 'ui', 'nodes', 'OdeBlockFace.ts'), 'utf8')}`,
    ).toContain("...(matchHighlight ? { 'data-match-highlight': 'true' } : {})");
  });

  function createRecordingBridge(): {
    bridge: FlowBridge;
    updates: Array<{ selection: CanvasSelection; matchIds?: ReadonlySet<string> }>;
    centered: string[];
  } {
    const updates: Array<{ selection: CanvasSelection; matchIds?: ReadonlySet<string> }> = [];
    const centered: string[] = [];
    const bridge: FlowBridge = {
      mount() {},
      update(_canvas, selection, _focus, matchIds) {
        updates.push({ selection, matchIds });
      },
      toFlowPosition(clientX, clientY) {
        return { x: clientX, y: clientY };
      },
      focusNode(id) {
        centered.push(id);
      },
      destroy() {},
      isMounted() {
        return true;
      },
    };
    return { bridge, updates, centered };
  }

  it('setMatchHighlight 立即透传到 bridge.update 第 4 参，选中与重绘保持集合，centerOn 仅居中', () => {
    const { bridge, updates, centered } = createRecordingBridge();
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter({ bridge });
    adapter.mount({}, store, registry);
    expect(updates.at(-1)!.matchIds!.size).toBe(0);

    adapter.setMatchHighlight(['b2', 'b3']);
    expect([...updates.at(-1)!.matchIds!]).toEqual(['b2', 'b3']);
    adapter.handleEvent({ type: 'select', ids: ['b2'], edgeIds: [] });
    expect([...updates.at(-1)!.matchIds!]).toEqual(['b2', 'b3']);
    adapter.render(store.getDocument());
    expect([...updates.at(-1)!.matchIds!]).toEqual(['b2', 'b3']);
    adapter.centerOn('b3');
    expect(centered).toEqual(['b3']);
    expect(adapter.getFocus().id).toBeUndefined();
    adapter.setMatchHighlight([]);
    expect(updates.at(-1)!.matchIds!.size).toBe(0);
    adapter.destroy();
  });

  it('setScope 与 teardown/mount 清空匹配集', () => {
    const { bridge, updates } = createRecordingBridge();
    const store = createMockStore(makeDocument());
    const adapter = createEditorAdapter({ bridge });
    adapter.mount({}, store, registry);
    adapter.setMatchHighlight(['b2']);
    expect(updates.at(-1)!.matchIds!.size).toBe(1);
    // 作用域未变化时同样清空
    adapter.setScope!();
    expect(updates.at(-1)!.matchIds!.size).toBe(0);
    adapter.setMatchHighlight(['b3']);
    adapter.setScope!('sub-1');
    expect(updates.at(-1)!.matchIds!.size).toBe(0);
    adapter.setMatchHighlight(['b1']);
    adapter.mount({}, store, registry); // teardown 自然清空
    expect(updates.at(-1)!.matchIds!.size).toBe(0);
    adapter.destroy();
  });
});

describe('T17 静态检查：库 API 只出现在 adapter 包', () => {
  const ROOT = resolve(process.cwd());
  const ADAPTER = join(ROOT, 'apps', 'web', 'src', 'adapter');
  const IMPORT_RE = /(?:\bfrom\s*['"]@xyflow\/react(?:\/[^'"]*)?['"]|import\(\s*['"]@xyflow\/react|require\(\s*['"]@xyflow\/react)/;

  function sourceFiles(dir: string): string[] {
    if (!statSafe(dir)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...sourceFiles(full));
      else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
    }
    return out;
  }
  function statSafe(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }
  function isUnder(path: string, parent: string): boolean {
    const rel = relative(parent, path);
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith(`${sep}..`));
  }

  it('apps/web/src 内库 API 只在 adapter 目录中导入（注释/断言文字不算）', () => {
    const files = sourceFiles(join(ROOT, 'apps', 'web', 'src'));
    const offenders = files.filter(
      (file) => !isUnder(file, ADAPTER) && IMPORT_RE.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
    expect(files.filter((file) => isUnder(file, ADAPTER) && IMPORT_RE.test(readFileSync(file, 'utf8'))).length)
      .toBeGreaterThan(0);
  });

  it('全仓 import 语句只在 adapter 目录出现', () => {
    const dirs = ['apps', 'packages', 'services', 'runtime', 'tests', 'scripts'];
    const offenders = dirs
      .flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .filter((file) => !isUnder(file, ADAPTER) && IMPORT_RE.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

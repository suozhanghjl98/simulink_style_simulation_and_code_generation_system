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
  flowEventFromConnection,
  flowEventsFromEdgeChanges,
  flowEventsFromNodeChanges,
  toFlowEdges,
  toFlowNodes,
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
      const line = p.line as { id: string; from: { block: string; port: string }; to: { block: string; port: string } };
      doc.semantic.lines.push({ id: line.id, from: { ...line.from }, to: { ...line.to } });
      edges.push({ id: line.id });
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

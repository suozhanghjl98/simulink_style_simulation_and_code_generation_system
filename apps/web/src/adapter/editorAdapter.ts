/**
 * T17 EditorAdapter：受控画布的生命周期与事件总线。
 *
 * 数据流严格单向：
 *   库事件 → AdapterEvent → foldEvent → Command → store.dispatch
 *          → store.subscribe → render → ViewSelector(semantic, view, registry)
 *          → CanvasModel → 受控 nodes/edges。
 *
 * 本文件不 import 任何画布库，也不 import 同波次其它卡的实现（store / ui）；
 * 只依赖 T00 冻结的 `AppStore` / `Command` / `EditorAdapter` 等接口。
 */
import type {
  AppStore,
  BlockRegistry,
  CanvasModel,
  CanvasNode,
  CharacterRange,
  Command,
  DiagnosticOrigin,
  EditorAdapter,
  ModelDocument,
  ViewSelector,
} from '@ode/contracts';
import { foldEvent, type AdapterEvent, type FoldContext } from './events';
import { nodePortAnchors } from './geometry';
import type { Point } from './geometry';
import { createViewSelector } from './selector';
import { createFlowBridge, type CanvasSelection } from './xyflow';
import type { FlowBridge } from './xyflow';

export interface FocusState {
  id?: string;
  port?: string;
  /** 冻结的 DiagnosticOrigin 未带 offset，此处由 Diagnostic.offset 透传（见 GAP 报告） */
  offset?: CharacterRange;
  /** 端口锚点：节点左上角为原点的相对坐标 */
  anchor?: Point;
  node?: CanvasNode;
}

/** focus 的可选扩展入参：诊断列表可把 Diagnostic.offset 一并传入 */
export type FocusOrigin = DiagnosticOrigin & { offset?: CharacterRange };

export interface EditorAdapterOptions {
  selector?: ViewSelector;
  grid?: number;
  /** 测试/替换渲染层时注入；默认使用 @xyflow/react 桥接 */
  bridge?: FlowBridge;
}

export interface EditorAdapterHandle extends EditorAdapter {
  /** 注入一个 adapter 自有事件，返回折出的 Command[]（契约测试用） */
  handleEvent(event: AdapterEvent): Command[];
  /** 当前受控画布模型（selector 的派生结果，只读快照） */
  getCanvas(): CanvasModel;
  getSelection(): CanvasSelection;
  getFocus(): FocusState;
  isMounted(): boolean;
}

const EMPTY_SELECTION: CanvasSelection = { nodeIds: [], edgeIds: [] };
const EMPTY_CANVAS: CanvasModel = { nodes: [], edges: [] };
const EMPTY_DOCUMENT: ModelDocument = {
  schemaVersion: '0.2',
  id: '',
  name: '',
  semantic: {
    blocks: [],
    lines: [],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
  },
};
const EMPTY_REGISTRY: BlockRegistry = {
  specs: {},
  get: () => undefined,
  has: () => false,
  list: () => [],
};

export function createEditorAdapter(options: EditorAdapterOptions = {}): EditorAdapterHandle {
  const selector = options.selector ?? createViewSelector({ grid: options.grid });
  const handlers = new Set<(cmd: Command) => void>();
  let bridge: FlowBridge | undefined = options.bridge;
  let store: AppStore | undefined;
  let registry: BlockRegistry = EMPTY_REGISTRY;
  let document: ModelDocument = EMPTY_DOCUMENT;
  let canvas: CanvasModel = EMPTY_CANVAS;
  let selection: CanvasSelection = EMPTY_SELECTION;
  let focusState: FocusState = {};
  let unsubscribe: (() => void) | undefined;
  let mounted = false;

  function notify(cmd: Command): void {
    for (const handler of [...handlers]) handler(cmd);
  }

  function pushSelection(next: CanvasSelection): void {
    selection = { nodeIds: [...next.nodeIds], edgeIds: [...next.edgeIds] };
    if (mounted) bridge?.update(canvas, selection);
  }

  const onEvent = (event: AdapterEvent): void => {
    const context: FoldContext = { document, registry, grid: options.grid };
    for (const cmd of foldEvent(event, { context })) {
      // 选中态不写 ModelDocument，只更新 adapter 派生的受控 selected 标记
      if (cmd.kind === 'select') {
        const payload = cmd.payload as { ids?: string[]; edgeIds?: string[] };
        pushSelection({ nodeIds: payload.ids ?? [], edgeIds: payload.edgeIds ?? [] });
      }
      store?.dispatch(cmd);
      // 即使 store 未立即通知订阅者，画布也只从 store 当前文档重新派生
      if (store && cmd.kind !== 'select') render(store.getDocument());
      notify(cmd);
    }
  };

  bridge = bridge ?? createFlowBridge(onEvent);
  function render(next: ModelDocument): void {
    document = next;
    canvas = selector(next.semantic, next.view, registry);
    if (mounted) bridge?.update(canvas, selection);
  }

  function teardown(): void {
    unsubscribe?.();
    unsubscribe = undefined;
    bridge?.destroy();
    store = undefined;
    registry = EMPTY_REGISTRY;
    document = EMPTY_DOCUMENT;
    canvas = EMPTY_CANVAS;
    selection = EMPTY_SELECTION;
    focusState = {};
    mounted = false;
  }

  const handle: EditorAdapterHandle = {
    mount(container: unknown, appStore: AppStore, blockRegistry: BlockRegistry): void {
      // 重复 mount 只重置挂载资源，外部 subscribe 的订阅者继续有效
      teardown();
      store = appStore;
      registry = blockRegistry;
      mounted = true;
      bridge?.mount(container);
      unsubscribe = store.subscribe((next) => render(next));
      render(store.getDocument());
    },
    render,
    destroy(): void {
      teardown();
      handlers.clear();
    },
    subscribe(handler: (cmd: Command) => void): () => void {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    handleEvent(event: AdapterEvent): Command[] {
      const context: FoldContext = { document, registry, grid: options.grid };
      const commands = foldEvent(event, { context });
      for (const cmd of commands) {
        if (cmd.kind === 'select') {
          const payload = cmd.payload as { ids?: string[]; edgeIds?: string[] };
          pushSelection({ nodeIds: payload.ids ?? [], edgeIds: payload.edgeIds ?? [] });
        }
        store?.dispatch(cmd);
        if (store && cmd.kind !== 'select') render(store.getDocument());
        notify(cmd);
      }
      return commands;
    },
    getCanvas(): CanvasModel {
      return canvas;
    },
    getSelection(): CanvasSelection {
      return selection;
    },
    getFocus(): FocusState {
      return focusState;
    },
    isMounted(): boolean {
      return mounted;
    },
    locate(id: string): CanvasNode | undefined {
      const direct = canvas.nodes.find((node) => node.id === id);
      if (direct) return direct;
      // 诊断 origin 可能是 lineId：定位到该连线的目标视图节点
      const edge = canvas.edges.find((item) => item.id === id);
      if (!edge) return undefined;
      return (
        canvas.nodes.find((node) => node.id === edge.target) ??
        canvas.nodes.find((node) => node.id === edge.source)
      );
    },
    focus(origin: DiagnosticOrigin): void {
      const target = origin as FocusOrigin;
      const id = target.blockId ?? target.nodeId ?? target.lineId;
      const node = id ? handle.locate(id) : undefined;
      if (!node) return;
      const anchors = nodePortAnchors(node);
      focusState = {
        id: node.id,
        ...(target.port ? { port: target.port } : {}),
        ...(target.offset ? { offset: target.offset } : {}),
        ...(target.port && anchors[target.port] ? { anchor: anchors[target.port] } : {}),
        node,
      };
      // 聚焦即选中：折成 select Command 交给 store（选中态独立，不写 view）
      handle.handleEvent({ type: 'select', ids: [node.id] });
    },
  };

  return handle;
}

/** 默认导出一个工厂，避免模块级单例状态（同波次隔离 / 可重复 mount） */
export default createEditorAdapter;

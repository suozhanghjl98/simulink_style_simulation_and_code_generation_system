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
import type { FlowBridge, FlowFocus } from './xyflow';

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
  /** 画布非法连接/非法改接等用户可见提示通道；返回取消订阅函数 */
  subscribeNotice(handler: (message: string) => void): () => void;
  /** 屏幕坐标 → flow 坐标（块库拖入落点）；画布实例不可用时返回 undefined */
  toFlowPosition(clientX: number, clientY: number): { x: number; y: number } | undefined;
  /**
   * 切换当前编辑作用域（子模块定义 ID；缺省/undefined 为根作用域）。
   * 仅影响画布派生与事件折出的作用域路由，不写 ModelDocument。
   */
  setScope?(definitionId?: string): void;
  /** 当前编辑作用域（undefined 表示根作用域） */
  getScope?(): string | undefined;
  /** 设置匹配项红框高亮的节点 ID 集合并立即重绘（选中节点优先显示蓝框） */
  setMatchHighlight(ids: readonly string[]): void;
  /** 居中显示指定节点，不叠加诊断聚焦框 */
  centerOn(id: string): void;
}

const EMPTY_SELECTION: CanvasSelection = { nodeIds: [], edgeIds: [] };
const EMPTY_MATCH_IDS: ReadonlySet<string> = new Set<string>();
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
  const noticeHandlers = new Set<(message: string) => void>();
  let bridge: FlowBridge | undefined = options.bridge;
  let store: AppStore | undefined;
  let registry: BlockRegistry = EMPTY_REGISTRY;
  let document: ModelDocument = EMPTY_DOCUMENT;
  let canvas: CanvasModel = EMPTY_CANVAS;
  let selection: CanvasSelection = EMPTY_SELECTION;
  let focusState: FocusState = {};
  let unsubscribe: (() => void) | undefined;
  let mounted = false;
  let scopeDefinitionId: string | undefined;
  let matchHighlightIds: ReadonlySet<string> = EMPTY_MATCH_IDS;

  /** 当前作用域的文档投影：子模块作用域用定义 blocks/lines 与 view.subsystems[defId] */
  function project(next: ModelDocument): {
    semantic: ModelDocument['semantic'];
    view: ModelDocument['view'];
    projected: ModelDocument;
  } {
    if (!scopeDefinitionId) return { semantic: next.semantic, view: next.view, projected: next };
    const def = next.semantic.subsystems?.[scopeDefinitionId];
    if (!def) return { semantic: next.semantic, view: next.view, projected: next };
    const semantic: ModelDocument['semantic'] = {
      ...next.semantic,
      blocks: def.blocks,
      lines: def.lines,
    };
    const view = next.view?.subsystems?.[scopeDefinitionId];
    return { semantic, view, projected: { ...next, semantic, view } };
  }

  function contextFor(next: ModelDocument): FoldContext {
    const projected = project(next);
    return {
      document: projected.projected,
      registry,
      ...(options.grid !== undefined ? { grid: options.grid } : {}),
      ...(scopeDefinitionId !== undefined ? { scope: scopeDefinitionId } : {}),
      // 完整文档：批量复制的全局唯一 ID 扫描不能只看当前作用域投影
      rootDocument: next,
    };
  }

  function stampScope(cmd: Command): Command {
    if (scopeDefinitionId !== undefined && cmd.kind !== 'select') {
      return { ...cmd, scope: scopeDefinitionId };
    }
    return cmd;
  }

  function notify(cmd: Command): void {
    for (const handler of [...handlers]) handler(cmd);
  }

  function notifyNotice(message: string): void {
    for (const handler of [...noticeHandlers]) {
      try {
        handler(message);
      } catch {
        // 单个订阅者异常不影响其它订阅者与画布
      }
    }
  }

  /** 当前聚焦目标：仅在存在聚焦节点时输出，供 FlowBridge 渲染聚焦标记 */
  function focusTarget(): FlowFocus | undefined {
    if (!focusState.id) return undefined;
    return { id: focusState.id, ...(focusState.port !== undefined ? { port: focusState.port } : {}) };
  }

  function pushSelection(next: CanvasSelection): void {
    selection = { nodeIds: [...next.nodeIds], edgeIds: [...next.edgeIds] };
    if (mounted) bridge?.update(canvas, selection, focusTarget(), matchHighlightIds);
  }

  const onEvent = (event: AdapterEvent): void => {
    const context = contextFor(document);
    for (const folded of foldEvent(event, { context })) {
      const cmd = stampScope(folded);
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

  bridge = bridge ?? createFlowBridge(onEvent, notifyNotice);
  function render(next: ModelDocument): void {
    document = next;
    const projected = project(next);
    canvas = selector(projected.semantic, projected.view, registry);
    if (mounted) bridge?.update(canvas, selection, focusTarget(), matchHighlightIds);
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
    scopeDefinitionId = undefined;
    matchHighlightIds = EMPTY_MATCH_IDS;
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
      noticeHandlers.clear();
    },
    subscribeNotice(handler: (message: string) => void): () => void {
      noticeHandlers.add(handler);
      return () => {
        noticeHandlers.delete(handler);
      };
    },
    toFlowPosition(clientX: number, clientY: number): { x: number; y: number } | undefined {
      try {
        return bridge?.toFlowPosition(clientX, clientY);
      } catch {
        return undefined;
      }
    },
    subscribe(handler: (cmd: Command) => void): () => void {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    handleEvent(event: AdapterEvent): Command[] {
      const context = contextFor(document);
      const commands = foldEvent(event, { context }).map(stampScope);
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
    setScope(definitionId?: string): void {
      const next = typeof definitionId === 'string' && definitionId.length > 0 ? definitionId : undefined;
      matchHighlightIds = EMPTY_MATCH_IDS;
      if (next === scopeDefinitionId) {
        if (mounted) bridge?.update(canvas, selection, focusTarget(), matchHighlightIds);
        return;
      }
      scopeDefinitionId = next;
      selection = EMPTY_SELECTION;
      focusState = {};
      render(store ? store.getDocument() : document);
    },
    getScope(): string | undefined {
      return scopeDefinitionId;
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
    setMatchHighlight(ids: readonly string[]): void {
      matchHighlightIds = new Set(ids);
      if (mounted) bridge?.update(canvas, selection, focusTarget(), matchHighlightIds);
    },
    centerOn(id: string): void {
      bridge?.focusNode(id);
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
      // 通过画布聚焦让目标节点居中可见；headless/实例未就绪时桥接层静默 no-op
      bridge?.focusNode(node.id);
      // 聚焦即选中：折成 select Command 交给 store（选中态独立，不写 view），
      // 随后的受控 update 会带上 focusTarget() 渲染 data-node-focused / 端口聚焦标记
      handle.handleEvent({ type: 'select', ids: [node.id] });
    },
  };

  return handle;
}

/** 默认导出一个工厂，避免模块级单例状态（同波次隔离 / 可重复 mount） */
export default createEditorAdapter;

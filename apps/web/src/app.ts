/**
 * T27 前端应用装配层：唯一职责是把已完成的模块接线成单一页面布局。
 *
 * 纪律：
 * - 画布只经 `apps/web/src/adapter` 的公开接口挂载，装配层不 import 画布库；
 * - 块类型与端口签名只由 `blockRegistry` 驱动，不写端口名字面量、不建第二份清单；
 * - 本层只做订阅、挂载与转发，不做模型推导、采样策略裁决或数值积分。
 */
import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactElement,
  type RefCallback,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BlockRegistry,
  BlockSpec,
  CanvasNode,
  Command,
  ModelDocument,
} from '@ode/contracts';
import { blockRegistry } from '../../../packages/blockspecs/src/index';
import {
  buildCanvasModel,
  createEditorAdapter,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_COLUMNS,
  GRID_ORIGIN_X,
  GRID_ORIGIN_Y,
  GRID_SIZE,
  GRID_STEP_X,
  GRID_STEP_Y,
  quantizeToGrid,
  type EditorAdapterHandle,
} from './adapter';
import { createRouteStore, ROUTE_LINKS, type PageRoute, type RouteStore } from './route';
import { getAppStore, selectionStore, type AppStoreHandle } from './store';
import { Palette, createPaletteItems } from './ui/palette';
import { BlockNode, createNodeComponentMap, resolveNodeComponent, type NodeComponentMap } from './ui/nodes';
import { createInspector, type Inspector } from './ui/inspector';
import { ScopeController, createUPlotAdapter } from './ui/scope';
import { RunController, createRunControlPanel, type RunControlPanel } from './ui/controls';

/** 注入点全部可选，便于替换注册表 / store / 画布适配层 / 通道地址。 */
export interface AppOptions {
  registry?: BlockRegistry;
  store?: AppStoreHandle;
  adapter?: EditorAdapterHandle;
  url?: string;
  document?: Document;
}

/** 装配期可变挂载点：DOM 由 React 提交，服务侧只持有引用 */
export interface AppHolder {
  inspector?: Inspector;
  canvasHost?: HTMLElement;
  scopeHost?: HTMLElement;
  reactRoot?: Root;
}

export interface AppServices {
  readonly registry: BlockRegistry;
  readonly store: AppStoreHandle;
  readonly adapter: EditorAdapterHandle;
  readonly scope: ScopeController;
  readonly controller: RunController;
  readonly runPanel: RunControlPanel;
  readonly components: NodeComponentMap;
  readonly document: Document;
  readonly route: RouteStore;
  readonly holder: AppHolder;
  addBlock(spec: BlockSpec): void;
  dispose(): void;
}

/** 通道地址由当前页面地址派生，避免内嵌任何主机/端口配置 */
function defaultChannelUrl(): string {
  const href = (globalThis as { location?: { href?: string } }).location?.href;
  if (!href) return 'ws://127.0.0.1/ws';
  const url = new URL(href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * 服务对象装配：store → EditorAdapter 由挂载点接线；帧通道 → 示波器；
 * 编译诊断 → 检查器；块库点击 → Command。所有数据方向都是既有模块的契约。
 */
export function createAppServices(
  options: AppOptions = {},
  doc: Document = globalThis.document,
): AppServices {
  const registry = options.registry ?? blockRegistry;
  const store = options.store ?? getAppStore();
  const adapter = options.adapter ?? createEditorAdapter();
  const route = createRouteStore(doc);
  const holder: AppHolder = {};

  const scope = new ScopeController({
    // 构造时数据为空，uPlot 需每帧重算比例尺才能把曲线落到画布内
    resetScales: true,
    // 结果页保留完整曲线，切页不清数据
    retainAll: true,
    createAdapter: (signalId, mode) => {
      const host = holder.scopeHost;
      // 挂载前的帧只走协议校验，不创建绘制实例
      if (!host) return { setData() {} };
      const target = doc.createElement('div');
      target.className = 'scope-plot';
      target.setAttribute('data-signal-id', signalId);
      host.appendChild(target);
      const adapter = createUPlotAdapter({ target, signalId, mode, width: 420, height: 160 });
      return {
        setData: adapter.setData,
        setSeriesShown: adapter.setSeriesShown,
        destroy: () => {
          adapter.destroy?.();
          target.remove();
        },
      };
    },
  });

  const controller = new RunController({
    url: options.url ?? defaultChannelUrl(),
    autoReconnect: false,
  });
  const runPanel = createRunControlPanel(controller, {
    document: doc,
    stopTime: store.getDocument().semantic.config?.solver?.stop,
    onDiagnostic: (diagnostic) => holder.inspector?.showDiagnostics([diagnostic]),
    // 新的运行作业会从 t=0 重新计时；先清掉上一作业的滚动窗口，避免 x 列非单调
    onAction: (cmd, ack) => {
      if (cmd === 'run' && ack.ok) scope.reset();
    },
  });

  const off: Array<() => void> = [
    controller.onFrame((frame) => {
      scope.onFrame(frame);
    }),
    store.subscribe((next) => {
      scope.configure(next.semantic);
    }),
  ];
  scope.configure(store.getDocument().semantic);

  let count = 0;
  return {
    registry,
    store,
    adapter,
    scope,
    controller,
    runPanel,
    components: createNodeComponentMap(registry),
    document: doc,
    holder,
    addBlock(spec) {
      count += 1;
      const id = `${spec.id}-${String(count)}`;
      const slot = freeGridSlot(store.getDocument(), registry);
      const cmd: Command = {
        kind: 'add-block',
        target: 'both',
        payload: {
          id,
          block: { id, type: spec.id, params: {} },
          node: { x: slot.x, y: slot.y },
        },
      };
      store.dispatch(cmd);
    },
    route,
    dispose() {
      holder.reactRoot?.unmount();
      holder.reactRoot = undefined;
      for (const unsubscribe of off) unsubscribe();
      holder.inspector?.dispose();
      holder.inspector = undefined;
      runPanel.dispose();
      controller.close();
      adapter.destroy();
      scope.destroy();
      holder.scopeHost?.replaceChildren();
      route.dispose();
    },
  };
}

/**
 * 格点定位：新增块落在网格上第一个与已有节点保持一个网格净距的空位。
 * 只读取 view 几何（显示数据），不参与语义推导；坐标与步长均为 GRID_SIZE 整数倍。
 */
function freeGridSlot(
  current: ModelDocument,
  registry: BlockRegistry,
): { x: number; y: number } {
  const canvas = buildCanvasModel(current.semantic, current.view, registry);
  const occupied = canvas.nodes.map((node) => ({
    x: node.x,
    y: node.y,
    w: node.w ?? DEFAULT_NODE_WIDTH,
    h: node.h ?? DEFAULT_NODE_HEIGHT,
  }));
  const clearance = GRID_SIZE;
  for (let row = 0; row < 64; row += 1) {
    for (let column = 0; column < GRID_COLUMNS; column += 1) {
      const x = quantizeToGrid(GRID_ORIGIN_X + column * GRID_STEP_X);
      const y = quantizeToGrid(GRID_ORIGIN_Y + row * GRID_STEP_Y);
      const free = occupied.every((rect) =>
        x + DEFAULT_NODE_WIDTH + clearance <= rect.x ||
        x >= rect.x + rect.w + clearance ||
        y + DEFAULT_NODE_HEIGHT + clearance <= rect.y ||
        y >= rect.y + rect.h + clearance,
      );
      if (free) return { x, y };
    }
  }
  return { x: GRID_ORIGIN_X, y: GRID_ORIGIN_Y };
}

/* ------------------------------ React 布局 ------------------------------ */

function useCurrentDocument(store: AppStoreHandle): ModelDocument {
  return useSyncExternalStore(store.subscribe, store.getDocument);
}

function useSelectedIds(): readonly string[] {
  return useSyncExternalStore(
    selectionStore.subscribe,
    () => selectionStore.getState().selectedIds,
  );
}

/** EditorAdapter 的 DOM 挂载点（唯一画布入口） */
function CanvasHost(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const setHost: RefCallback<HTMLDivElement> = (element) => {
    services.holder.canvasHost = element ?? undefined;
  };
  useEffect(() => {
    const host = services.holder.canvasHost;
    if (!host) return;
    services.adapter.mount(host, services.store, services.registry);
    services.adapter.render(services.store.getDocument());
    return () => services.adapter.destroy();
  }, [services]);
  return createElement('div', {
    ref: setHost,
    className: 'editor-canvas',
    'data-testid': 'editor-canvas',
  });
}

/** 选中块 → 检查器；诊断回显由服务侧转发 */
function InspectorHost(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const selected = useSelectedIds();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const blockId = selected[0];
  const block = blockId
    ? current.semantic.blocks.find((item) => item.id === blockId)
    : undefined;
  const spec = block ? services.registry.get(String(block.type)) : undefined;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    if (!block || !spec || !blockId) {
      host.setAttribute('data-empty', 'true');
      return;
    }
    host.removeAttribute('data-empty');
    const inspector = createInspector({
      spec,
      blockId,
      params: { ...block.params },
      adapter: services.adapter,
      dispatch: (cmd: Command) => services.store.dispatch(cmd),
      document: services.document,
    });
    host.appendChild(inspector.element);
    services.holder.inspector = inspector;
    return () => {
      if (services.holder.inspector === inspector) services.holder.inspector = undefined;
      inspector.dispose();
    };
  }, [services, blockId, spec, block, current]);

  return createElement('div', {
    ref: hostRef,
    className: 'inspector-host',
    'data-testid': 'inspector-host',
  });
}

/** 运行控制面板（原生 DOM 元素）在 ref 提交时挂入 React 布局 */
function ControlsHost(props: { services: AppServices }): ReactElement {
  const setHost: RefCallback<HTMLDivElement> = (element) => {
    if (element) element.appendChild(props.services.runPanel.element);
  };
  return createElement('div', {
    ref: setHost,
    className: 'controls-host',
    'data-testid': 'controls-host',
  });
}

/**
 * 示波器绘制实例的目标容器。
 * 页面切走时不清数据，切回时以新 DOM 容器重画已有曲线。
 * ref 用 useCallback 稳定，避免每次重渲染被 React 反复 attach/detach。
 */
function ScopeHost(props: { services: AppServices }): ReactElement {
  const setHost: RefCallback<HTMLDivElement> = useCallback((element) => {
    const previous = props.services.holder.scopeHost;
    const next = element ?? undefined;
    props.services.holder.scopeHost = next;
    if (previous !== next && next) props.services.scope.reattach();
  }, [props.services]);
  return createElement('div', {
    ref: setHost,
    className: 'scope-host',
    'data-testid': 'scope-host',
  });
}

/** 节点组件预览：节点与端口签名仍由注册表 + selector 派生 */
function NodePreview(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const canvas = buildCanvasModel(current.semantic, current.view, services.registry);
  const nodes: readonly CanvasNode[] = canvas.nodes;
  return createElement(
    'div',
    { className: 'node-preview', 'data-testid': 'node-preview' },
    ...nodes.map((node) => {
      const type = String(node.data?.type ?? '');
      const spec = services.registry.get(type);
      if (!spec) return null;
      const Component = resolveNodeComponent(services.components, type) ?? BlockNode;
      return createElement(
        'div',
        { key: node.id, className: 'node-preview-item', 'data-block-type': type },
        createElement(Component, { spec, node }),
      );
    }),
  );
}

/* ------------------------------ 三个独立页面 ------------------------------ */

function useRoute(services: AppServices): PageRoute {
  return useSyncExternalStore(services.route.subscribe, services.route.get, () => 'model');
}

/** 页头：三个页面各自有独立 URL，切换不重建服务对象 */
function AppHeader(props: {
  services: AppServices;
  route: PageRoute;
  current: ModelDocument;
  typeCount: number;
}): ReactElement {
  const { services, route, current, typeCount } = props;
  return createElement(
    'header',
    { className: 'app-header' },
    createElement('h1', null, 'Simulink 风格仿真与代码生成系统'),
    createElement(
      'nav',
      { className: 'app-nav', 'data-testid': 'app-nav' },
      ...ROUTE_LINKS.map((link) =>
        createElement(
          'a',
          {
            key: link.id,
            href: link.hash,
            className: 'app-nav-link',
            title: link.hint,
            'data-testid': `nav-${link.id}`,
            ...(route === link.id ? { 'aria-current': 'page' } : {}),
            onClick: (event: { preventDefault(): void }) => {
              event.preventDefault();
              services.route.set(link.id);
            },
          },
          link.label,
        ),
      ),
    ),
    createElement('span', { className: 'spacer' }),
    createElement(
      'span',
      { 'data-testid': 'block-count' },
      `块 ${String(current.semantic.blocks.length)} / 线 ${String(current.semantic.lines.length)} / 类型 ${String(typeCount)}`,
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'connect-runtime',
        onClick: () => services.controller.connect(),
      },
      '连接运行时',
    ),
  );
}

/** 建模页：块库 / 受控画布 / 检查器，格点定位 + 连线自动避让 */
function ModelPage(props: { services: AppServices }): ReactElement {
  const { services } = props;
  return createElement(
    'main',
    { className: 'page page-model', 'data-testid': 'page-model' },
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '块库'),
      createElement(Palette, { registry: services.registry, onAdd: services.addBlock }),
    ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '受控画布'),
      createElement(CanvasHost, { services }),
      createElement(
        'p',
        { className: 'canvas-hint', 'data-testid': 'canvas-hint' },
        `节点与折点对齐 ${String(GRID_SIZE)}px 格点；拖动节点自动吸附，连线由正交路由分配独立通道，避开模块与已有连线。从出口拖到入口即可连线。`,
      ),
    ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '检查器'),
      createElement(InspectorHost, { services }),
    ),
  );
}

/** 只读摘要：配置与探针均取自语义文档，装配层不做推导 */
function ModelSummary(props: { current: ModelDocument }): ReactElement {
  const { current } = props;
  const config = current.semantic.config;
  const probes = config?.probes ?? [];
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', current.name || '(未命名)'],
    ['块 / 连线', `${String(current.semantic.blocks.length)} / ${String(current.semantic.lines.length)}`],
    ['求解器', String(config?.solver?.type ?? '-')],
    ['步长 h', String(config?.solver?.h ?? '-')],
    ['停止时间', String(config?.solver?.stop ?? '-')],
    ['探针', probes.length ? probes.map((probe) => probe.name || probe.signal).join('、') : '(无)'],
    ['输入边界', (current.semantic.boundaries?.inputs ?? []).length ? (current.semantic.boundaries?.inputs ?? []).join('、') : '(无)'],
  ];
  return createElement(
    'dl',
    { className: 'summary-list', 'data-testid': 'model-summary' },
    ...rows.flatMap(([key, value]) => [
      createElement('dt', { key: `k-${key}` }, key),
      createElement('dd', { key: `v-${key}` }, value),
    ]),
  );
}

/** 仿真操作页：运行控制 / 配置摘要 / 操作说明 */
function RunPage(props: { services: AppServices; current: ModelDocument }): ReactElement {
  const { services, current } = props;
  return createElement(
    'main',
    { className: 'page page-run', 'data-testid': 'page-run' },
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '运行控制'),
      createElement(ControlsHost, { services }),
    ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '模型与求解配置'),
      createElement(ModelSummary, { current }),
    ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '操作说明'),
      createElement(
        'ol',
        { className: 'help-list' },
        createElement('li', null, '先点「编译」，确认模型无诊断错误。'),
        createElement('li', null, '设置「停止时间 t」（留空为不限），点「运行」开始仿真；「暂停 / 继续 / 单帧 / 停止」控制推进。'),
        createElement('li', null, '「设置参数」修改可调输入源，变更在帧边界生效。'),
        createElement('li', null, '切到「结果展示」页查看示波器波形；波形保留全部数据，直到下一次运行，切换页面不丢失。'),
      ),
    ),
  );
}

/** 结果展示页：示波器 / 节点组件预览 */
function ResultsPage(props: { services: AppServices }): ReactElement {
  const { services } = props;
  return createElement(
    'main',
    { className: 'page page-results', 'data-testid': 'page-results' },
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '示波器'),
      createElement(ScopeHost, { services }),
      createElement(
        'p',
        { className: 'canvas-hint' },
        '波形按帧增量绘制，显示有界滚动窗口；运行作业切换时曲线自动重建。',
      ),
    ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '节点组件预览'),
      createElement(NodePreview, { services }),
    ),
  );
}

/** 应用外壳：页头 + 当前路由对应的唯一页面 */
export function AppView(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const items = createPaletteItems(services.registry);
  const needsCompile = useSyncExternalStore(services.store.subscribe, services.store.needsCompile);
  const route = useRoute(services);
  return createElement(
    'div',
    {
      className: 'app-shell',
      'data-testid': 'app-root',
      'data-page': route,
      'data-needs-compile': String(needsCompile),
    },
    createElement(AppHeader, { services, route, current, typeCount: items.length }),
    route === 'model'
      ? createElement(ModelPage, { services })
      : route === 'run'
        ? createElement(RunPage, { services, current })
        : createElement(ResultsPage, { services }),
  );
}

/** 入口：创建 React 根并把布局挂到 #root */
export function createApp(root: HTMLElement, options: AppOptions = {}): AppServices {
  const doc = options.document ?? root.ownerDocument;
  const services = createAppServices(options, doc);
  const reactRoot = createRoot(root);
  services.holder.reactRoot = reactRoot;
  reactRoot.render(createElement(AppView, { services }));
  return services;
}

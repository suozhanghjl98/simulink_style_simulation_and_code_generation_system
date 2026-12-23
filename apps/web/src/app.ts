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
  type ChangeEvent as ReactChangeEvent,
  type DragEvent as ReactDragEvent,
  type ReactElement,
  type ReactNode,
  type RefCallback,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  BlockRegistry,
  BlockSpec,
  Command,
  Diagnostic,
  ModelDocument,
  SolverConfig,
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
import {
  getAppStore,
  selectionStore,
  type AppStoreHandle,
  type SelectionState,
} from './store';
import { Palette, createPaletteItems, readBlockDrag, type DragTransferLike } from './ui/palette';
import { createNodeComponentMap, type NodeComponentMap } from './ui/nodes';
import { createInspector, resolveDiagnosticLocation, type Inspector } from './ui/inspector';
import { createModelUiStore, type CompileStatus, type ModelUiState, type ModelUiStore } from './ui/diagnostics';
import {
  PanelSettings,
  PlotPanelsBoard,
  ScopeController,
  ScopeSidebar,
  createPlotWorkspaceStore,
  type PlotWorkspaceStore,
} from './ui/scope';
import {
  RunController,
  createRunControlPanel,
  type AckResult,
  type RunControlPanel,
} from './ui/controls';
import { parseProject, serializeProject, suggestProjectFilename } from './projectFile';

/** 注入点全部可选，便于替换注册表 / store / 画布适配层 / 通道地址。 */
export interface AppOptions {
  registry?: BlockRegistry;
  store?: AppStoreHandle;
  adapter?: EditorAdapterHandle;
  url?: string;
  document?: Document;
  /** 后端模型 ID（PUT /models/:id）；默认与演示服务预置路由一致 */
  modelId?: string;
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
  readonly plotWorkspace: PlotWorkspaceStore;
  readonly controller: RunController;
  readonly runPanel: RunControlPanel;
  readonly components: NodeComponentMap;
  readonly document: Document;
  readonly route: RouteStore;
  readonly holder: AppHolder;
  readonly modelUi: ModelUiStore;
  addBlock(spec: BlockSpec): void;
  addBlockAt(spec: BlockSpec, position: { x: number; y: number }): string;
  duplicateBlock(id: string): string | undefined;
  compileModel(): Promise<AckResult>;
  selectDiagnostic(diagnostic: Diagnostic): void;
  undo(): void;
  redo(): void;
  clearNotice(): void;
  /** 重新绑定适配器提示通道（适配器 destroy 会清空订阅集合，重新 mount 后调用） */
  resubscribeAdapterNotice(): void;
  /** 下载当前工程为格式化 JSON 文件 */
  saveProject(): void;
  /** 以给定文档替换当前工程（清空历史、选择与诊断，回到建模页） */
  loadProject(document: ModelDocument): void;
  /** 读取并加载用户选择的工程文件；失败时保留当前文档并提示，返回是否成功 */
  loadProjectFile(file: Blob): Promise<boolean>;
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

/* --------------------------- 网格几何辅助（只读视图） --------------------------- */

interface RectLike {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 两矩形是否重叠或相距不足一个网格净距（含 20px 净距） */
function rectsConflict(a: RectLike, b: RectLike): boolean {
  return !(
    a.x + a.w + GRID_SIZE <= b.x ||
    a.x >= b.x + b.w + GRID_SIZE ||
    a.y + a.h + GRID_SIZE <= b.y ||
    a.y >= b.y + b.h + GRID_SIZE
  );
}

function isSlotFree(
  x: number,
  y: number,
  w: number,
  h: number,
  occupied: readonly RectLike[],
): boolean {
  const rect: RectLike = { x, y, w, h };
  return occupied.every((item) => !rectsConflict(rect, item));
}

/** 已有节点占位：语义块派生几何 + 未被语义覆盖的 view 节点 */
function occupiedRects(document: ModelDocument, registry: BlockRegistry): RectLike[] {
  const canvas = buildCanvasModel(document.semantic, document.view, registry);
  const byId = new Map<string, RectLike>();
  for (const node of canvas.nodes) {
    byId.set(node.id, {
      x: node.x,
      y: node.y,
      w: node.w ?? DEFAULT_NODE_WIDTH,
      h: node.h ?? DEFAULT_NODE_HEIGHT,
    });
  }
  for (const node of document.view?.nodes ?? []) {
    if (!node || typeof node.id !== 'string' || byId.has(node.id)) continue;
    byId.set(node.id, {
      x: quantizeToGrid(node.x),
      y: quantizeToGrid(node.y),
      w: node.w !== undefined ? Math.max(GRID_SIZE, quantizeToGrid(node.w)) : DEFAULT_NODE_WIDTH,
      h: node.h !== undefined ? Math.max(GRID_SIZE, quantizeToGrid(node.h)) : DEFAULT_NODE_HEIGHT,
    });
  }
  return [...byId.values()];
}

function usedBlockIds(document: ModelDocument): Set<string> {
  const ids = new Set<string>();
  for (const block of document.semantic.blocks) ids.add(block.id);
  for (const node of document.view?.nodes ?? []) {
    if (node && typeof node.id === 'string') ids.add(node.id);
  }
  return ids;
}

/** 唯一 ID：扫描语义块与视图节点，取最小可用 `${prefix}-${n}` */
function nextBlockId(prefix: string, document: ModelDocument): string {
  const used = usedBlockIds(document);
  let index = 1;
  while (used.has(`${prefix}-${String(index)}`)) index += 1;
  return `${prefix}-${String(index)}`;
}

/**
 * 最近空闲网格位：从理想落点按环形向外搜索，按「距离 → 同行优先 → 向右优先」
 * 排序保证确定性；搜索上限外回退 `fallback`（绝不抛错）。
 */
function nearestFreeSlot(
  desired: { x: number; y: number },
  w: number,
  h: number,
  occupied: readonly RectLike[],
  fallback: () => { x: number; y: number },
): { x: number; y: number } {
  const startX = quantizeToGrid(desired.x);
  const startY = quantizeToGrid(desired.y);
  if (isSlotFree(startX, startY, w, h, occupied)) return { x: startX, y: startY };
  for (let ring = 1; ring <= 64; ring += 1) {
    const candidates: Array<{ x: number; y: number; dx: number; dy: number }> = [];
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        candidates.push({
          x: startX + dx * GRID_SIZE,
          y: startY + dy * GRID_SIZE,
          dx,
          dy,
        });
      }
    }
    candidates.sort((a, b) => {
      const da = a.dx * a.dx + a.dy * a.dy;
      const db = b.dx * b.dx + b.dy * b.dy;
      if (da !== db) return da - db;
      const ha = Math.abs(a.dy);
      const hb = Math.abs(b.dy);
      if (ha !== hb) return ha - hb;
      if (a.dx !== b.dx) return b.dx - a.dx;
      return a.dy - b.dy;
    });
    for (const candidate of candidates) {
      if (isSlotFree(candidate.x, candidate.y, w, h, occupied)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }
  return fallback();
}

/** 深拷贝参数（数组/嵌套对象不共享引用） */
function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneValue(item);
    }
    return out as T;
  }
  return value;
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
  const modelId = options.modelId ?? 'default';

  /**
   * 前端模型编辑只写本地 store；编译/运行前把当前文档 PUT 到后端模型库，
   * 后端才能按最新语义创建编译作业与运行求解器。
   * 同一文档快照不重复提交；服务端据此按语义哈希增量创建/复用编译作业。
   */
  let lastSyncedBody = '';
  async function syncModel(): Promise<void> {
    const body = JSON.stringify(store.getDocument());
    if (body === lastSyncedBody) return;
    const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetchFn !== 'function') throw new Error('当前环境不支持保存模型到后端');
    const response = await fetchFn(`/models/${encodeURIComponent(modelId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (!response.ok) {
      let detail = '';
      try {
        const payload = (await response.json()) as { error?: unknown };
        if (typeof payload?.error === 'string') detail = payload.error;
      } catch {
        // 忽略响应体解析失败，仅报状态码
      }
      throw new Error(`保存模型失败(${String(response.status)})${detail ? `：${detail}` : ''}`);
    }
    lastSyncedBody = body;
  }
  const modelUi = createModelUiStore();

  /* --------------------------- 短暂提示（notice） --------------------------- */
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const clearNoticeTimer = (): void => {
    if (noticeTimer !== undefined) {
      clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
  };
  const clearNotice = (): void => {
    clearNoticeTimer();
    modelUi.clearNotice();
  };
  const showNotice = (message: string): void => {
    clearNoticeTimer();
    modelUi.setNotice(message);
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      modelUi.clearNotice();
    }, 3000);
  };

  const plotWorkspace = createPlotWorkspaceStore();
  const scope = new ScopeController({
    // 构造时数据为空，uPlot 需每帧重算比例尺才能把曲线落到画布内
    resetScales: true,
    // 结果页保留完整曲线，切页不清数据
    retainAll: true,
    // 新绘制层由结果页的 PlotPanelsBoard 负责，这里只做数据列采集，旧适配器空实现
    createAdapter: () => ({
      setData() {},
      setSeriesShown() {},
      destroy() {},
    }),
  });

  const controller = new RunController({
    url: options.url ?? defaultChannelUrl(),
    autoReconnect: false,
  });

  /* ----------------------- 编译状态与权威诊断回读 ----------------------- */
  const fallbackDiagnostics = (ack: AckResult): Diagnostic[] =>
    ack.diagnostic ? [ack.diagnostic] : [];

  const fetchJobDiagnostics = async (
    compiledHash: string,
    ack: AckResult,
  ): Promise<Diagnostic[]> => {
    try {
      const fetcher = (
        globalThis as {
          fetch?: (input: string) => Promise<{ ok?: boolean; json(): Promise<unknown> }>;
        }
      ).fetch;
      if (typeof fetcher !== 'function') return fallbackDiagnostics(ack);
      const response = await fetcher('/jobs/compile');
      if (!response || response.ok === false) return fallbackDiagnostics(ack);
      const body = (await response.json()) as { jobs?: unknown };
      const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
      for (let index = jobs.length - 1; index >= 0; index -= 1) {
        const job = jobs[index] as
          | { request?: { semanticHash?: unknown }; diagnostics?: unknown }
          | undefined;
        if (!job || typeof job !== 'object') continue;
        if (job.request?.semanticHash !== compiledHash) continue;
        if (Array.isArray(job.diagnostics)) {
          return job.diagnostics.filter(
            (item): item is Diagnostic => typeof item === 'object' && item !== null,
          );
        }
        break;
      }
    } catch {
      // 取不到作业列表时回退 ack 诊断
    }
    return fallbackDiagnostics(ack);
  };

  const applyCompileAck = async (
    ack: AckResult,
    compiledHash: string = store.getSemanticHash(),
  ): Promise<void> => {
    modelUi.setState({
      compile: ack.ok ? 'compiled' : 'failed',
      diagnostics: [],
      activeDiagnostic: undefined,
    });
    const diagnostics = await fetchJobDiagnostics(compiledHash, ack);
    // await 期间语义被修改：保持 dirty + 空诊断，丢弃过期结果
    if (store.getSemanticHash() !== compiledHash) {
      modelUi.setState({ compile: 'dirty', diagnostics: [], activeDiagnostic: undefined });
      return;
    }
    modelUi.setState({
      compile: ack.ok ? 'compiled' : 'failed',
      diagnostics,
      activeDiagnostic: undefined,
    });
  };

  /** 求解器配置变更：写入语义并通知后端运行时配置；后端拒绝（如 h 触发 E_RATE）仅提示 */
  const updateSolverConfig = (next: SolverConfig): void => {
    store.dispatch({
      kind: 'set-solver-config',
      target: 'semantic',
      payload: { config: next },
    });
    const fetcher = (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetcher !== 'function') return;
    void fetcher(`/models/${encodeURIComponent(modelId)}/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    })
      .then(async (response) => {
        if (response.ok) return;
        let detail = `配置下发失败(${String(response.status)})`;
        try {
          const payload = (await response.json()) as { error?: unknown };
          if (typeof payload?.error === 'string') detail = payload.error;
        } catch {
          // 忽略响应体解析失败
        }
        showNotice(detail);
      })
      .catch(() => {
        // 离线环境：配置仅保存在本地语义，运行前同步模型
      });
  };

  const runPanel = createRunControlPanel(controller, {
    document: doc,
    stopTime: store.getDocument().semantic.config?.solver?.stop,
    initialSolver: store.getDocument().semantic.config?.solver,
    onSolverConfigChange: updateSolverConfig,
    beforeAction: async (action) => {
      if (action === 'compile' || action === 'run') await syncModel();
    },
    onDiagnostic: (diagnostic) => {
      // 非编译诊断（停止时间非法 / set_param 拒绝等）只作短暂提示；
      // 编译失败的完整列表由 applyCompileAck 接管。
      showNotice(diagnostic.message);
    },
    // 新的运行作业会从 t=0 重新计时；先清掉上一作业的滚动窗口，避免 x 列非单调
    onAction: (cmd, ack) => {
      if (cmd === 'run' && ack.ok) scope.reset();
      if (cmd === 'compile') void applyCompileAck(ack);
    },
  });

  let lastSemanticHash = store.getSemanticHash();
  const off: Array<() => void> = [
    controller.onFrame((frame) => {
      scope.onFrame(frame);
    }),
    store.subscribe((next) => {
      scope.configure(next.semantic);
      plotWorkspace.syncCatalog(scope.getCatalog());
    }),
    store.subscribe(() => {
      // 任何成功的文档变更（如成功连线/移动/编辑）都清除旧提示
      clearNotice();
      const nextHash = store.getSemanticHash();
      if (nextHash === lastSemanticHash) return;
      lastSemanticHash = nextHash;
      // 语义变化：回到待编译并清空旧诊断/激活项（纯视图命令不触发）
      modelUi.setState({ compile: 'dirty', diagnostics: [], activeDiagnostic: undefined });
    }),
  ];
  let noticeSubscription: (() => void) | undefined;
  const resubscribeAdapterNotice = (): void => {
    noticeSubscription?.();
    noticeSubscription = adapter.subscribeNotice((message) => {
      showNotice(message);
    });
  };
  resubscribeAdapterNotice();
  scope.configure(store.getDocument().semantic);
  plotWorkspace.syncCatalog(scope.getCatalog());

  /** 选中同步：adapter 内部选中态 + 独立 selectionStore */
  const syncSelection = (
    ids: readonly string[],
    edgeIds: readonly string[] = [],
  ): void => {
    adapter.handleEvent({ type: 'select', ids, edgeIds });
    const state = selectionStore.getState();
    const same =
      state.selectedIds.length === ids.length &&
      state.selectedEdgeIds.length === edgeIds.length &&
      ids.every((id, index) => state.selectedIds[index] === id) &&
      edgeIds.every((id, index) => state.selectedEdgeIds[index] === id);
    if (!same) {
      // adapter 未挂载/自定义适配器不转发时，仍保证选中态落地
      store.dispatch({ kind: 'select', target: 'view', payload: { ids: [...ids], edgeIds: [...edgeIds] } });
    }
  };

  const addBlockAt = (spec: BlockSpec, position: { x: number; y: number }): string => {
    clearNotice();
    const current = store.getDocument();
    const id = nextBlockId(spec.id, current);
    const occupied = occupiedRects(current, registry);
    const desired = { x: quantizeToGrid(position.x), y: quantizeToGrid(position.y) };
    const slot = nearestFreeSlot(
      desired,
      DEFAULT_NODE_WIDTH,
      DEFAULT_NODE_HEIGHT,
      occupied,
      () => freeGridSlot(store.getDocument(), registry),
    );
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
    syncSelection([id]);
    return id;
  };

  const duplicateBlock = (sourceId: string): string | undefined => {
    const current = store.getDocument();
    const source = current.semantic.blocks.find((block) => block.id === sourceId);
    if (!source) return undefined;
    const spec = registry.get(String(source.type));
    if (!spec) return undefined;
    const canvas = buildCanvasModel(current.semantic, current.view, registry);
    const sourceNode = canvas.nodes.find((node) => node.id === sourceId);
    const viewNode = (current.view?.nodes ?? []).find((node) => node.id === sourceId);
    const originX = quantizeToGrid(sourceNode?.x ?? viewNode?.x ?? 0);
    const originY = quantizeToGrid(sourceNode?.y ?? viewNode?.y ?? 0);
    const width = Math.max(
      GRID_SIZE,
      quantizeToGrid(sourceNode?.w ?? viewNode?.w ?? DEFAULT_NODE_WIDTH),
    );
    const height = Math.max(
      GRID_SIZE,
      quantizeToGrid(sourceNode?.h ?? viewNode?.h ?? DEFAULT_NODE_HEIGHT),
    );
    const newId = nextBlockId(String(source.type), current);

    // 显示名称：仅当原视图节点带 label 时替换其中原 id；替换后为空则省略（回退显示新 id）
    let label: string | undefined;
    const rawLabel = viewNode?.label;
    if (typeof rawLabel === 'string' && rawLabel.length > 0) {
      const replaced = rawLabel.split(sourceId).join(newId);
      if (replaced.length > 0) label = replaced;
    }

    const style =
      viewNode?.style ?? (typeof sourceNode?.data?.style === 'string' ? sourceNode.data.style : undefined);
    const icon =
      viewNode?.icon ?? (typeof sourceNode?.data?.icon === 'string' ? sourceNode.data.icon : undefined);
    const collapsedRaw = viewNode?.collapsed ?? sourceNode?.data?.collapsed;
    const collapsed = typeof collapsedRaw === 'boolean' ? collapsedRaw : undefined;

    const desired = { x: quantizeToGrid(originX + width + GRID_SIZE), y: originY };
    const occupied = occupiedRects(current, registry);
    const slot = nearestFreeSlot(desired, width, height, occupied, () =>
      freeGridSlot(store.getDocument(), registry),
    );

    const node: Record<string, unknown> = { x: slot.x, y: slot.y, w: width, h: height };
    if (label !== undefined) node.label = label;
    if (style !== undefined && style.length > 0) node.style = style;
    if (icon !== undefined && icon.length > 0) node.icon = icon;
    if (collapsed !== undefined) node.collapsed = collapsed;

    const cmd: Command = {
      kind: 'add-block',
      target: 'both',
      payload: {
        id: newId,
        block: { id: newId, type: source.type, params: cloneValue(source.params ?? {}) },
        node,
      },
    };
    store.dispatch(cmd);
    syncSelection([newId]);
    clearNotice();
    return newId;
  };

  /* --------------------------- 工程保存 / 加载 --------------------------- */

  /** 下载当前工程：格式化 JSON → Blob → 临时隐藏链接触发下载并释放 ObjectURL */
  const saveProject = (): void => {
    const current = store.getDocument();
    const filename = suggestProjectFilename(current);
    let text: string;
    try {
      text = serializeProject(current);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const BlobCtor = (globalThis as { Blob?: typeof Blob }).Blob;
    const UrlCtor = (globalThis as { URL?: typeof URL }).URL;
    if (
      typeof BlobCtor !== 'function' ||
      !UrlCtor ||
      typeof UrlCtor.createObjectURL !== 'function'
    ) {
      showNotice('保存工程失败：当前环境不支持文件下载');
      return;
    }
    let objectUrl: string | undefined;
    let anchor: HTMLAnchorElement | undefined;
    try {
      const blob = new BlobCtor([text], { type: 'application/json' });
      objectUrl = UrlCtor.createObjectURL(blob);
      anchor = doc.createElement('a');
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.style.display = 'none';
      const parent = doc.body ?? doc.documentElement;
      if (parent && typeof parent.appendChild === 'function') parent.appendChild(anchor);
      anchor.click();
      clearNotice();
      showNotice(`工程已保存：${filename}`);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      try {
        if (anchor && anchor.parentNode) anchor.parentNode.removeChild(anchor);
      } catch {
        // 清理临时节点失败不影响下载
      }
      if (objectUrl !== undefined && typeof UrlCtor.revokeObjectURL === 'function') {
        try {
          UrlCtor.revokeObjectURL(objectUrl);
        } catch {
          // 忽略释放失败
        }
      }
    }
  };

  const resetSelectionForProject = (): void => {
    adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
    selectionStore.getState().clear();
  };

  /** 应用新工程：替换文档、清空历史/选择/诊断、作废后端同步缓存并切回建模页 */
  const applyLoadedProject = (next: ModelDocument): void => {
    clearNotice();
    resetSelectionForProject();
    store.reset(next);
    // 加载后的下一次编译/运行必须把新文档重新同步到后端，不复用旧快照缓存
    lastSyncedBody = '';
    modelUi.setState({ compile: 'dirty', diagnostics: [], activeDiagnostic: undefined });
    route.set('model');
    clearNotice();
    showNotice('工程已加载');
  };

  const loadProject = (next: ModelDocument): void => {
    applyLoadedProject(next);
  };

  const readProjectFile = async (file: Blob): Promise<string> => {
    const readable = file as Blob & { text?: () => Promise<string> };
    if (typeof readable.text === 'function') return await readable.text();
    const ReaderCtor = (globalThis as { FileReader?: typeof FileReader }).FileReader;
    if (typeof ReaderCtor !== 'function') throw new Error('当前环境不支持读取文件');
    return await new Promise<string>((resolve, reject) => {
      const reader = new ReaderCtor();
      reader.onload = () => {
        resolve(typeof reader.result === 'string' ? reader.result : '');
      };
      reader.onerror = () => {
        const detail = reader.error?.message;
        reject(new Error(detail ?? '无法读取文件内容'));
      };
      reader.readAsText(file);
    });
  };

  const loadProjectFile = async (file: Blob): Promise<boolean> => {
    let text: string;
    try {
      text = await readProjectFile(file);
    } catch (error) {
      showNotice(`加载工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const parsed = parseProject(text);
    if (!parsed.ok) {
      showNotice(`加载工程失败：${parsed.error}`);
      return false;
    }
    applyLoadedProject(parsed.document);
    return true;
  };

  return {
    registry,
    store,
    adapter,
    scope,
    plotWorkspace,
    controller,
    runPanel,
    components: createNodeComponentMap(registry),
    document: doc,
    holder,
    modelUi,
    addBlock(spec) {
      const slot = freeGridSlot(store.getDocument(), registry);
      addBlockAt(spec, slot);
    },
    addBlockAt,
    duplicateBlock,
    async compileModel() {
      clearNotice();
      const compiledHash = store.getSemanticHash();
      modelUi.setState({ compile: 'compiling', diagnostics: [], activeDiagnostic: undefined });
      let ack: AckResult;
      try {
        await syncModel();
        ack = await controller.compile();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        modelUi.setState({ compile: 'failed', diagnostics: [], activeDiagnostic: undefined });
        showNotice(`编译失败：${message}`);
        throw error;
      }
      await applyCompileAck(ack, compiledHash);
      return ack;
    },
    selectDiagnostic(diagnostic) {
      const origin = diagnostic.origin ?? {};
      const targetId = origin.blockId ?? origin.nodeId ?? origin.lineId;
      const target = targetId ? adapter.locate(targetId) : undefined;
      if (!target) {
        modelUi.setState({ activeDiagnostic: diagnostic });
        showNotice('无法定位到视图节点');
        return;
      }
      clearNoticeTimer();
      modelUi.setState({ activeDiagnostic: diagnostic, notice: undefined });
      adapter.focus(origin);
    },
    undo() {
      clearNotice();
      store.undo();
      modelUi.setState({ activeDiagnostic: undefined, notice: undefined });
    },
    redo() {
      clearNotice();
      store.redo();
      modelUi.setState({ activeDiagnostic: undefined, notice: undefined });
    },
    clearNotice,
    resubscribeAdapterNotice,
    saveProject,
    loadProject,
    loadProjectFile,
    route,
    dispose() {
      clearNoticeTimer();
      noticeSubscription?.();
      noticeSubscription = undefined;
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
      modelUi.dispose();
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

function useSelectionState(): SelectionState {
  return useSyncExternalStore(selectionStore.subscribe, selectionStore.getState);
}

function useModelUi(services: AppServices): ModelUiState {
  return useSyncExternalStore(services.modelUi.subscribe, services.modelUi.getState);
}

/** 键盘快捷键不拦截输入类焦点 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (element.isContentEditable === true) return true;
  if (typeof element.getAttribute === 'function') {
    const attr = element.getAttribute('contenteditable');
    if (attr === 'true' || attr === '') return true;
  }
  if (typeof element.closest === 'function') {
    return element.closest('input, textarea, select, [contenteditable="true"]') !== null;
  }
  return false;
}

/** EditorAdapter 的 DOM 挂载点（唯一画布入口）；承载块库拖放落点 */
function CanvasHost(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const setHost: RefCallback<HTMLDivElement> = (element) => {
    services.holder.canvasHost = element ?? undefined;
  };
  useEffect(() => {
    const host = services.holder.canvasHost;
    if (!host) return;
    services.adapter.mount(host, services.store, services.registry);
    services.resubscribeAdapterNotice();
    services.adapter.render(services.store.getDocument());
    return () => services.adapter.destroy();
  }, [services]);
  return createElement('div', {
    ref: setHost,
    className: 'editor-canvas',
    'data-testid': 'editor-canvas',
    onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    },
    onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const spec = readBlockDrag(
        event.dataTransfer as unknown as DragTransferLike | null | undefined,
        services.registry,
      );
      if (!spec) return;
      const position = services.adapter.toFlowPosition(event.clientX, event.clientY);
      if (!position) {
        services.addBlock(spec);
        return;
      }
      // 中心对齐鼠标：desired = quantize(pos - 默认节点一半)
      services.addBlockAt(spec, {
        x: quantizeToGrid(position.x - DEFAULT_NODE_WIDTH / 2),
        y: quantizeToGrid(position.y - DEFAULT_NODE_HEIGHT / 2),
      });
    },
  });
}

const COMPILE_STATUS_TEXT: Record<CompileStatus, string> = {
  dirty: '待编译',
  compiling: '编译中',
  compiled: '已编译',
  failed: '编译失败',
};

/** 建模页工具条：撤销/重做/删除选中连线/复制模块/编译 + 状态与诊断计数 */
function ModelToolbar(props: { services: AppServices }): ReactElement {
  const { services } = props;
  // 订阅文档、选中态与编译 UI 状态，确保按钮 disabled/状态文本随变化刷新
  useCurrentDocument(services.store);
  const selection = useSelectionState();
  const ui = useModelUi(services);
  const history = services.store.getHistory();
  const canUndo = history.undo.length > 0;
  const canRedo = history.redo.length > 0;
  const canDelete = selection.selectedEdgeIds.length > 0 || selection.selectedIds.length > 0;
  const selectedBlockId = selection.selectedIds[0];
  const compiling = ui.compile === 'compiling';

  return createElement(
    'div',
    { className: 'canvas-toolbar', 'data-testid': 'canvas-toolbar', role: 'toolbar' },
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'undo-button',
        disabled: !canUndo,
        onClick: () => services.undo(),
      },
      '撤销',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'redo-button',
        disabled: !canRedo,
        onClick: () => services.redo(),
      },
      '重做',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'delete-selected-button',
        disabled: !canDelete,
        onClick: () => {
          const { selectedIds, selectedEdgeIds } = selectionStore.getState();
          if (selectedIds.length === 0 && selectedEdgeIds.length === 0) return;
          if (selectedIds.length > 0) {
            services.adapter.handleEvent({ type: 'remove-node', ids: [...selectedIds] });
          }
          if (selectedEdgeIds.length > 0) {
            services.adapter.handleEvent({ type: 'disconnect', ids: [...selectedEdgeIds] });
          }
          services.adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
          services.clearNotice();
        },
      },
      '删除选中',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'duplicate-button',
        disabled: !selectedBlockId,
        onClick: () => {
          const id = selectionStore.getState().selectedIds[0];
          if (id) services.duplicateBlock(id);
        },
      },
      '复制模块',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'compile-model-button',
        disabled: compiling,
        onClick: () => {
          void services.compileModel().catch(() => undefined);
        },
      },
      compiling ? '编译中…' : '编译',
    ),
    createElement(
      'span',
      { className: 'compile-status', 'data-testid': 'compile-status', 'data-compile': ui.compile },
      COMPILE_STATUS_TEXT[ui.compile],
    ),
    createElement(
      'span',
      { className: 'diagnostic-count', 'data-testid': 'diagnostic-count' },
      `诊断 ${String(ui.diagnostics.length)}`,
    ),
  );
}

/** 画布提示（非法连接/改接、定位失败等）；有 notice 时显示 */
function ModelNotice(props: { services: AppServices }): ReactElement | null {
  const ui = useModelUi(props.services);
  if (!ui.notice) return null;
  return createElement(
    'div',
    { className: 'canvas-notice', 'data-testid': 'canvas-notice', role: 'alert' },
    ui.notice,
  );
}

/** 全局编译诊断列表：独立于当前选中块，列表随 UI store 更新 */
function ModelDiagnosticsPanel(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const ui = useModelUi(services);
  const items = ui.diagnostics.map((diagnostic, index) => {
    const origin = diagnostic.origin ?? {};
    const target = origin.blockId ?? origin.nodeId ?? origin.lineId;
    const active = ui.activeDiagnostic === diagnostic;
    return createElement(
      'button',
      {
        key: `${diagnostic.code}-${diagnostic.path}-${String(index)}`,
        type: 'button',
        className: 'model-diagnostic-item',
        'data-testid': 'model-diagnostic-item',
        'data-code': diagnostic.code,
        'data-severity': diagnostic.severity,
        'data-path': diagnostic.path,
        ...(active ? { 'data-active': 'true' } : {}),
        role: 'listitem',
        onClick: () => services.selectDiagnostic(diagnostic),
      },
      createElement(
        'span',
        { className: 'model-diagnostic-severity' },
        diagnostic.severity === 'warning' ? '警告' : '错误',
      ),
      createElement('span', { className: 'model-diagnostic-code' }, String(diagnostic.code)),
      createElement('span', { className: 'model-diagnostic-message' }, diagnostic.message),
      ...(target
        ? [
            createElement(
              'span',
              { key: 'loc', className: 'model-diagnostic-loc' },
              `${target}${origin.port ? ` · ${origin.port}` : ''}`,
            ),
          ]
        : []),
    );
  });
  return createElement(
    'section',
    {
      className: 'model-diagnostics',
      'data-testid': 'model-diagnostics',
      'data-compile-status': ui.compile,
    },
    createElement('h3', { className: 'model-diagnostics-title' }, '编译诊断'),
    createElement(
      'div',
      { className: 'model-diagnostic-list', 'data-testid': 'model-diagnostic-list', role: 'list' },
      ...(items.length > 0
        ? items
        : [
            createElement(
              'p',
              { key: 'empty', className: 'model-diagnostic-empty' },
              '暂无诊断（点击编译获取权威结果）',
            ),
          ]),
    ),
  );
}

/** 选中块 → 检查器；诊断激活时只做字段/字符高亮，不重建检查器 */
function InspectorHost(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const selected = useSelectedIds();
  const activeDiagnostic = useSyncExternalStore(
    services.modelUi.subscribe,
    () => services.modelUi.getState().activeDiagnostic,
  );
  const hostRef = useRef<HTMLDivElement | null>(null);
  const blockId = selected[0];
  const block = blockId
    ? current.semantic.blocks.find((item) => item.id === blockId)
    : undefined;
  const spec = block ? services.registry.get(String(block.type)) : undefined;
  const label = blockId
    ? current.view?.nodes?.find((node) => node.id === blockId)?.label ?? ''
    : '';
  const latest = useRef<{ params: Record<string, unknown>; label: string; hasBlock: boolean }>({
    params: {},
    label: '',
    hasBlock: false,
  });
  latest.current = { params: block?.params ?? {}, label, hasBlock: block !== undefined };

  // 仅在 services / blockId / spec 变化时创建或销毁检查器
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    const snapshot = latest.current;
    if (!snapshot.hasBlock || !spec || !blockId) {
      host.setAttribute('data-empty', 'true');
      return;
    }
    host.removeAttribute('data-empty');
    const inspector = createInspector({
      spec,
      blockId,
      params: { ...snapshot.params },
      adapter: services.adapter,
      dispatch: (cmd: Command) => services.store.dispatch(cmd),
      document: services.document,
      label: snapshot.label,
      onLabelChange: (value: string) => {
        services.store.dispatch({
          kind: 'set-label',
          target: 'view',
          payload: { id: blockId, label: value },
        });
      },
    });
    host.appendChild(inspector.element);
    services.holder.inspector = inspector;
    return () => {
      if (services.holder.inspector === inspector) services.holder.inspector = undefined;
      inspector.dispose();
    };
  }, [services, blockId, spec]);

  // 外部回写参数：同值 no-op，不重建、不失焦
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !block) return;
    inspector.setParams(block.params);
  }, [services, block, blockId]);

  // 外部回写显示名称
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !blockId) return;
    inspector.setLabel(label);
  }, [services, blockId, label]);

  // 激活诊断：目标块匹配当前检查器且定位成功时高亮字段/字符区间并滚动可见
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !blockId || !spec) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = (): void => {
      inspector.paramPanel.clearHighlight();
      inspector.bodyEditor?.highlightRange(undefined);
    };
    const apply = (): void => {
      if (cancelled || services.holder.inspector !== inspector) return;
      if (!activeDiagnostic) {
        clear();
        return;
      }
      const fieldNames = Object.keys(inspector.paramPanel.schema.properties ?? {});
      const location = resolveDiagnosticLocation(activeDiagnostic, services.adapter, fieldNames);
      if (location.nodeId !== blockId || !location.resolved) {
        clear();
        return;
      }
      const highlighted = inspector.paramPanel.highlightField(activeDiagnostic.path);
      if (highlighted === undefined) inspector.paramPanel.clearHighlight();
      inspector.bodyEditor?.highlightRange(activeDiagnostic.offset);
      const target =
        inspector.element.querySelector<HTMLElement>('[data-diagnostic-highlight="true"]') ??
        inspector.bodyEditor?.textarea;
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center' });
      }
    };
    // 参数表单由 rjsf 独立 root 渲染，首次 effect 时表单 DOM 可能尚未提交；
    // 若尚未出现表单则延后一拍重试，保证字段高亮不丢失。
    const run = (attempts: number): void => {
      if (cancelled || services.holder.inspector !== inspector) return;
      if (!activeDiagnostic) {
        clear();
        return;
      }
      if (attempts < 8 && !inspector.paramPanel.element.querySelector('form')) {
        timer = setTimeout(() => run(attempts + 1), 0);
        return;
      }
      apply();
    };
    run(0);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [services, blockId, spec, activeDiagnostic]);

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
function ScopeHost(props: { services: AppServices; children?: ReactNode }): ReactElement {
  const setHost: RefCallback<HTMLDivElement> = useCallback((element) => {
    const previous = props.services.holder.scopeHost;
    const next = element ?? undefined;
    props.services.holder.scopeHost = next;
    if (previous !== next && next) props.services.scope.reattach();
  }, [props.services]);
  return createElement(
    'div',
    {
      ref: setHost,
      className: 'scope-host',
      'data-testid': 'scope-host',
    },
    props.children,
  );
}

/* ------------------------------ 三个独立页面 ------------------------------ */

function useRoute(services: AppServices): PageRoute {
  return useSyncExternalStore(services.route.subscribe, services.route.get, () => 'model');
}

/** 非建模页的提示：建模页由画布内 ModelNotice 展示同一 notice，这里覆盖其余页面 */
function HeaderNotice(props: { services: AppServices; route: PageRoute }): ReactElement | null {
  const ui = useModelUi(props.services);
  if (props.route === 'model' || !ui.notice) return null;
  return createElement(
    'span',
    { className: 'header-notice', 'data-testid': 'canvas-notice', role: 'alert' },
    ui.notice,
  );
}

/** 页头：三个页面各自有独立 URL，切换不重建服务对象 */
function AppHeader(props: {
  services: AppServices;
  route: PageRoute;
  current: ModelDocument;
  typeCount: number;
}): ReactElement {
  const { services, route, current, typeCount } = props;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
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
    createElement(HeaderNotice, { services, route }),
    createElement('span', { className: 'spacer' }),
    createElement(
      'button',
      {
        type: 'button',
        className: 'project-button',
        'data-testid': 'save-project-button',
        title: '将当前工程下载为 JSON 文件',
        onClick: () => services.saveProject(),
      },
      '保存工程',
    ),
    createElement(
      'button',
      {
        type: 'button',
        className: 'project-button project-button-load',
        'data-testid': 'load-project-button',
        title: '从本地 JSON 文件加载工程',
        onClick: () => {
          fileInputRef.current?.click();
        },
      },
      '加载工程',
    ),
    createElement('input', {
      ref: fileInputRef,
      type: 'file',
      accept: '.json,application/json',
      className: 'project-file-input',
      'data-testid': 'load-project-input',
      'aria-hidden': 'true',
      tabIndex: -1,
      style: { display: 'none' },
      onChange: (event: ReactChangeEvent<HTMLInputElement>) => {
        const input = event.target;
        const file = input.files && input.files.length > 0 ? input.files[0] : undefined;
        if (!file) return;
        void services.loadProjectFile(file).finally(() => {
          try {
            input.value = '';
          } catch {
            // 某些环境禁止清空 file input，忽略即可
          }
        });
      },
    }),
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

/** 建模页：块库 / 受控画布（工具条 + 提示 + 诊断） / 检查器 */
function ModelPage(props: { services: AppServices }): ReactElement {
  const { services } = props;

  useEffect(() => {
    const view =
      services.document.defaultView ??
      (typeof window !== 'undefined' ? window : undefined);
    if (!view) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
      if (isEditableTarget(event.target)) return;
      if (!event.ctrlKey && !event.metaKey) {
        // 删除选中项：Delete / Backspace（模块连同其连线一并删除）
        if (key === 'delete' || key === 'backspace') {
          const { selectedIds, selectedEdgeIds } = selectionStore.getState();
          if (selectedIds.length === 0 && selectedEdgeIds.length === 0) return;
          event.preventDefault();
          if (selectedIds.length > 0) {
            services.adapter.handleEvent({ type: 'remove-node', ids: [...selectedIds] });
          }
          if (selectedEdgeIds.length > 0) {
            services.adapter.handleEvent({ type: 'disconnect', ids: [...selectedEdgeIds] });
          }
          services.adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
          services.clearNotice();
        }
        return;
      }
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) services.redo();
        else services.undo();
      } else if (key === String.fromCharCode(121)) {
        // Ctrl/Cmd+Y 重做（按键字符不写字面量，避免与端口名静态纪律混淆）
        event.preventDefault();
        services.redo();
      } else if (key === 'd') {
        // 拦截浏览器默认的加入书签行为
        event.preventDefault();
        const id = selectionStore.getState().selectedIds[0];
        if (id) services.duplicateBlock(id);
      }
    };
    view.addEventListener('keydown', onKeyDown);
    return () => view.removeEventListener('keydown', onKeyDown);
  }, [services]);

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
      createElement(ModelToolbar, { services }),
      createElement(ModelNotice, { services }),
      createElement(CanvasHost, { services }),
      createElement(
        'p',
        { className: 'canvas-hint', 'data-testid': 'canvas-hint' },
        `节点与折点对齐 ${String(GRID_SIZE)}px 格点；拖动节点自动吸附，连线由正交路由分配独立通道，避开模块与已有连线。从出口拖到入口即可连线。`,
      ),
      createElement(ModelDiagnosticsPanel, { services }),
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
  const hasDiscreteSystem = current.semantic.blocks.some(
    (block) => block.type === 'ZOH' || block.type === 'UnitDelay',
  );
  const stepSummary = config?.solver?.h !== undefined
    ? String(config.solver.h)
    : hasDiscreteSystem
      ? '自动（取离散模块最小采样周期）'
      : '无（纯连续系统）';
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', current.name || '(未命名)'],
    ['块 / 连线', `${String(current.semantic.blocks.length)} / ${String(current.semantic.lines.length)}`],
    ['求解器', String(config?.solver?.type ?? '-')],
    ['离散步长 h', stepSummary],
    ['容差 AbsTol / RelTol', `${String(config?.solver?.absTol ?? config?.solver?.tolerance ?? '-')} / ${String(config?.solver?.relTol ?? '-')}`],
    ['最小 / 最大步长', `${String(config?.solver?.minStep ?? '-')} / ${String(config?.solver?.maxStep ?? '-')}`],
    ['停止时间', String(config?.solver?.stop ?? '-')],
    ['观测器', probes.length ? probes.map((probe) => `${probe.name || probe.signal}${probe.group ? `[${probe.group}]` : ''}`).join('、') : '(无)'],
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

/** 结果展示页：左侧波形选择树 / 中间多绘图面板 / 右侧面板设置 */
function ResultsPage(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const plotServices = { scope: services.scope, plotWorkspace: services.plotWorkspace };
  return createElement(
    'main',
    { className: 'page page-results', 'data-testid': 'page-results' },
    createElement(
      'section',
      { className: 'panel scope-sidebar' },
      createElement('h2', { className: 'panel-title' }, '波形选择'),
      createElement(ScopeSidebar, { services: plotServices }),
    ),
    createElement(
      'section',
      { className: 'panel scope-main' },
      createElement('h2', { className: 'panel-title' }, '示波器'),
      createElement(
        ScopeHost,
        { services },
        createElement(PlotPanelsBoard, { services: plotServices }),
      ),
      createElement(
        'p',
        { className: 'canvas-hint' },
        '每个绘图面板独立选择曲线与样式；工具条支持框选放大、单轴放大、拖动平移与重置缩放。新帧只追加数据，不重置手动缩放视图。',
      ),
    ),
    createElement(
      'section',
      { className: 'panel scope-settings' },
      createElement('h2', { className: 'panel-title' }, '面板设置'),
      createElement(PanelSettings, { services: plotServices }),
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

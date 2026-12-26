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
  useMemo,
  useRef,
  useState,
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
  CanvasEdge,
  CanvasNode,
  CodegenConfig,
  Command,
  Diagnostic,
  JsonSchema,
  Line,
  ModelDocument,
  PortSpec,
  Semantic,
  SemanticBlock,
  SolverConfig,
  SubsystemDef,
  View,
} from '@ode/contracts';
import {
  blockRegistry,
  portLabelOrder,
  portLabelRank,
  reorderPortLabels,
} from '../../../packages/blockspecs/src/index';
import {
  buildCanvasModel,
  buildDuplicatePlan,
  createEditorAdapter,
  defaultNodeAppearance,
  defaultPortLabelsVisible,
  defaultNodeSize,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_COLUMNS,
  GRID_ORIGIN_X,
  GRID_ORIGIN_Y,
  GRID_SIZE,
  GRID_STEP_X,
  GRID_STEP_Y,
  THIN_NODE_HEIGHT,
  isCanvasMoveFeasible,
  isRoutingFeasible,
  isThinBlockType,
  nodePortAnchors,
  planAutoAdjust,
  planExpandSpacing,
  quantizeToGrid,
  type DuplicatePlan,
  type EditorAdapterHandle,
} from './adapter';
import {
  createRouteStore,
  isModelGroupRoute,
  MODEL_GROUP_TABS,
  primaryRouteOf,
  ROUTE_LINKS,
  type PageRoute,
  type RouteStore,
} from './route';
import {
  collectDefinitionClosure,
  collectMatchRefs,
  createAppStore,
  createScopeStore,
  findMatchingFroms,
  getAppStore,
  insertLibraryAssetCommand,
  nextSplitTag,
  selectionStore,
  validatePortLabelName,
  validateSubsystemDefinitionId,
  type AppStoreHandle,
  type MatchBlockType,
  type MatchRef,
  type ScopeFrame,
  type ScopeState,
  type ScopeStore,
  type SelectionState,
} from './store';
import {
  CollapsedPanelRail,
  CollapsiblePanelHead,
  PANEL_RAIL_WIDTH,
  PanelResizeHandle,
} from './ui/panelResize';
import { Palette, createPaletteItems, readBlockDrag, type DragTransferLike } from './ui/palette';
import { createNodeComponentMap, type NodeComponentMap } from './ui/nodes';
import { createInspector, resolveDiagnosticLocation, type Inspector } from './ui/inspector';
import { gotoRenameStore } from './ui/inspector/gotoRenameStore';
import {
  normalizeStatesWhenEnabling,
  subsystemEnableCommand,
  subsystemEnableOf,
  subsystemInspectorParams,
  subsystemParametersSignature,
  subsystemParameterValuesSchema,
  type SubsystemEnableConfig,
} from './ui/inspector/subsystemParameters';
import { createModelUiStore, type CompileStatus, type ModelUiState, type ModelUiStore } from './ui/diagnostics';
import { ScopeAddressBar, scopeCrumbs } from './ui/ScopeAddressBar';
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
  solverSupportsAdaptiveRollback,
  type AckResult,
  type RunControlPanel,
} from './ui/controls';
import {
  ODEM_FILE_EXTENSION,
  createBlankProject,
  normalizeProjectFilename,
  parseProjectByFormat,
  serializeProject,
  suggestProjectFilename,
} from './projectFile';
import { ODEM_FORMAT, serializeOdem } from './projectFormat';
import {
  createProjectFilePickers,
  writeProjectFile,
  type ProjectFileHandle,
} from './projectFiles';
import { ParamsPage } from './pages/ParamsPage';
import { LocalParamsPage } from './pages/LocalParamsPage';
import { SignalsPage } from './pages/SignalsPage';
import { CodegenPage } from './pages/CodegenPage';
import { LibraryPage, type LibraryPageProps } from './pages/LibraryPage';
import type { LibraryAssetRecord, LibraryAssetSummary } from './ui/library/types';
import {
  createCodegenStore,
  type CodegenFile,
  type CodegenReport,
  type CodegenStore,
} from './ui/codegen';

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
  /** 子模块作用域导航（临时 UI 状态，不写入 ModelDocument） */
  readonly navigation: ScopeStore;
  /** 检查器匹配项跳转：必要时先切作用域，再选中目标块并居中（不写历史与语义） */
  jumpToMatch(ref: MatchRef): void;
  /** 代码生成作业结果（临时 UI 状态，不写入 ModelDocument） */
  readonly codegen: CodegenStore;
  /** 当前作用域栈（根为空数组） */
  getScopeStack(): readonly ScopeFrame[];
  /** 进入子模块实例（父级当前作用域中的 Subsystem 块） */
  enterSubsystem(instanceId: string): boolean;
  /** 面包屑切换：0 为根，n 为保留前 n 层子模块 */
  jumpScope(depth: number): void;
  /** 将选中普通块打包为子模块（原子命令，一次撤销） */
  packSelection(): boolean;
  /** 解包子模块实例（原子命令，一次撤销） */
  unpackSubsystem(instanceId?: string): boolean;
  /** 重命名当前子模块内的接口标签；非法/重名返回 false 并给出可读提示 */
  renamePortLabel(blockId: string, rawName: string): boolean;
  addBlock(spec: BlockSpec): void;
  addBlockAt(spec: BlockSpec, position: { x: number; y: number }): string;
  duplicateBlock(id: string): string | undefined;
  /** 复制全部选中模块（多选整体复制：保留相对位置与内部连线，一步撤销；返回新副本 ID） */
  duplicateSelection(): string[];
  /** 删除全部选中模块与选中连线（整批一步撤销） */
  deleteSelection(): void;
  /** 将指定信号线拆分为 local Goto/From（原子命令，一步撤销；非法/不存在返回 false） */
  splitEdge(edgeId: string): boolean;
  /** 在当前作用域内小幅微调模块纵向位置以消除连线小弯折（单条视图命令，一步撤销） */
  autoAdjustCanvas(): boolean;
  /** 仅在模块粘连/间距不足时按间距比例扩大并拆开剩余粘连，相对方位与语义不变（单条视图命令，一步撤销） */
  expandSpacingCanvas(): boolean;
  compileModel(): Promise<AckResult>;
  selectDiagnostic(diagnostic: Diagnostic): void;
  /** 画布挂载后应用挂起的诊断定位（从仿真操作页点击诊断跳转建模页时使用） */
  applyPendingDiagnosticFocus(): void;
  undo(): void;
  redo(): void;
  clearNotice(): void;
  /** 画布重新挂载后将适配器作用域同步到当前导航栈 */
  syncAdapterScope(): void;
  /** 重新绑定适配器订阅（适配器 destroy 会清空订阅集合，重新 mount 后调用） */
  resubscribeAdapter(): void;
  /** 当前工程文件名（保存与另存为默认名） */
  getProjectFilename(): string;
  /** 当前工程是否已绑定本地可写文件句柄 */
  hasProjectFile(): boolean;
  /** 当前环境是否支持系统文件打开 / 另存为窗口 */
  supportsSystemFileDialog(): boolean;
  /** 新建空白工程：清空文件绑定、历史、选择与诊断，回到建模页 */
  newProject(): void;
  /** 保存工程：已绑定文件直接原地覆盖；新建/未绑定文件调用系统另存为窗口 */
  saveProject(): Promise<boolean>;
  /** 调用系统「另存为」窗口保存当前工程并绑定新文件 */
  saveProjectAsFile(): Promise<boolean>;
  /** 不支持系统文件窗口时的降级：以指定文件名另存为下载 */
  saveProjectAs(filename: string): boolean;
  /** 以给定文档替换当前工程（清空历史、选择与诊断，回到建模页） */
  loadProject(document: ModelDocument): void;
  /** 读取并加载用户选择的工程文件；失败时保留当前文档并提示，返回是否成功 */
  loadProjectFile(file: Blob): Promise<boolean>;
  /** 调用系统「打开」窗口加载工程并绑定可写文件句柄；不支持时返回 false */
  openProjectFile(): Promise<boolean>;
  /** 写入代码生成设置（语义原子命令，同值 no-op） */
  updateCodegenConfig(patch: Partial<CodegenConfig>): void;
  /** 同步模型 → 编译门禁 → 提交后端代码生成作业并回读结果 */
  generateCode(): Promise<boolean>;
  /** 下载代码生成产物（省略文件名时下载全部文件） */
  downloadCodegenFile(name?: string): boolean;
  /** 模型库：同源 /api/library CRUD 与放置/加载/收藏，失败经 notice 提示并抛出 */
  listLibraryAssets(): Promise<LibraryAssetSummary[]>;
  getLibraryAsset(id: string): Promise<LibraryAssetRecord>;
  createLibraryAsset(record: LibraryAssetRecord): Promise<LibraryAssetRecord>;
  updateLibraryAsset(id: string, record: LibraryAssetRecord): Promise<LibraryAssetRecord>;
  deleteLibraryAsset(id: string): Promise<void>;
  /** 放置子模块资产：插入独立定义树与实例，切回建模页并选中新实例 */
  placeLibraryAsset(id: string): Promise<void>;
  /** 加载模板资产：整份文档替换当前工程并切回建模页 */
  loadTemplateAsset(id: string): Promise<void>;
  /** 将当前选中模块打包为子模块定义并保存为模型库资产 */
  saveSelectionAsAsset(name: string, category?: string): Promise<LibraryAssetRecord>;
  dispose(): void;
}

/* --------------------------- 子模块作用域辅助（纯函数） --------------------------- */

interface ScopeProjection {
  readonly definitionId?: string;
  readonly blocks: SemanticBlock[];
  readonly lines: Line[];
  readonly view: View | undefined;
  /** 以当前作用域为 blocks/lines 的文档投影（用于画布/布局/检查器） */
  readonly projected: ModelDocument;
}

/** 文档 + 当前作用域定义 ID → 作用域投影（根作用域原样返回） */
function scopeProjection(document: ModelDocument, definitionId: string | undefined): ScopeProjection {
  if (!definitionId) {
    return {
      blocks: document.semantic.blocks,
      lines: document.semantic.lines,
      view: document.view,
      projected: document,
    };
  }
  const def = document.semantic.subsystems?.[definitionId];
  if (!def) {
    return {
      blocks: document.semantic.blocks,
      lines: document.semantic.lines,
      view: document.view,
      projected: document,
    };
  }
  const semantic: Semantic = { ...document.semantic, blocks: def.blocks, lines: def.lines };
  const view = document.view?.subsystems?.[definitionId];
  return {
    definitionId,
    blocks: def.blocks,
    lines: def.lines,
    view,
    projected: { ...document, semantic, view },
  };
}

function stackDefinitionId(stack: readonly ScopeFrame[]): string | undefined {
  return stack.length > 0 ? stack[stack.length - 1]?.definitionId : undefined;
}

/** 校验作用域栈：定义存在且实例链一致；返回可用的最长前缀 */
function validScopePrefix(document: ModelDocument, stack: readonly ScopeFrame[]): ScopeFrame[] {
  const valid: ScopeFrame[] = [];
  let blocks = document.semantic.blocks;
  for (const frame of stack) {
    const def = document.semantic.subsystems?.[frame.definitionId];
    if (!def) break;
    const instance = blocks.find((block) => block.id === frame.instanceId);
    if (!instance || instance.type !== 'Subsystem') break;
    const params = instance.params as Record<string, unknown> | undefined;
    if (String(params?.definition ?? '') !== frame.definitionId) break;
    valid.push(frame);
    blocks = def.blocks;
  }
  return valid;
}

function sameScopeStack(a: readonly ScopeFrame[], b: readonly ScopeFrame[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (frame, index) =>
        frame.definitionId === b[index]?.definitionId && frame.instanceId === b[index]?.instanceId,
    )
  );
}

/** 支持匹配检查器与红框高亮的块类型；其余块返回 undefined */
function matchBlockTypeOf(type: string): MatchBlockType | undefined {
  return type === 'Goto' || type === 'From' || type === 'SignalWrite' || type === 'SignalRead'
    ? type
    : undefined;
}

/** 定位块/连线所属作用域栈：根返回 []，子模块返回从根到该定义的完整栈 */
function locateBlockScopeStack(
  document: ModelDocument,
  targetId: string,
): readonly ScopeFrame[] | undefined {
  if (!targetId) return undefined;
  const search = (blocks: readonly SemanticBlock[], lines: readonly Line[], stack: ScopeFrame[]): ScopeFrame[] | undefined => {
    if (lines.some((line) => line.id === targetId)) return stack;
    for (const block of blocks) {
      if (block.id === targetId) return stack;
      if (block.type !== 'Subsystem') continue;
      const params = block.params as Record<string, unknown> | undefined;
      const defId = typeof params?.definition === 'string' ? params.definition : '';
      const def = defId ? document.semantic.subsystems?.[defId] : undefined;
      if (!def) continue;
      const found = search(def.blocks, def.lines, [...stack, { definitionId: defId, instanceId: block.id }]);
      if (found) return found;
    }
    return undefined;
  };
  return search(document.semantic.blocks, document.semantic.lines, []);
}

/** 当前作用域接口标签默认名称（in1/in2… 或 out1/out2…，在定义内输入输出合计唯一） */
function nextPortLabelName(blocks: readonly SemanticBlock[], type: string): string {
  const used = new Set<string>();
  for (const block of blocks) {
    if (block.type !== 'Inport' && block.type !== 'Outport') continue;
    const params = block.params as Record<string, unknown> | undefined;
    if (typeof params?.name === 'string') used.add(params.name.trim());
  }
  const prefix = type === 'Inport' ? 'in' : 'out';
  let index = 1;
  while (used.has(`${prefix}${String(index)}`)) index += 1;
  return `${prefix}${String(index)}`;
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
  /** 薄型节点（Goto/From/Inport/Outport）：允许几乎贴合，不强制 20px 净距 */
  thin?: boolean;
}

/** 两矩形是否重叠或相距不足净距：薄型与任意矩形之间净距为 0（仅禁止重叠），其余保持一个网格净距 */
function rectsConflict(a: RectLike, b: RectLike): boolean {
  const clearance = a.thin || b.thin ? 0 : GRID_SIZE;
  return !(
    a.x + a.w + clearance <= b.x ||
    a.x >= b.x + b.w + clearance ||
    a.y + a.h + clearance <= b.y ||
    a.y >= b.y + b.h + clearance
  );
}

function isSlotFree(
  x: number,
  y: number,
  w: number,
  h: number,
  occupied: readonly RectLike[],
  thin = false,
): boolean {
  const rect: RectLike = { x, y, w, h, ...(thin ? { thin: true } : {}) };
  return occupied.every((item) => !rectsConflict(rect, item));
}

/** 已有节点占位：语义块派生几何 + 未被语义覆盖的 view 节点 */
function occupiedRects(document: ModelDocument, registry: BlockRegistry): RectLike[] {
  const canvas = buildCanvasModel(document.semantic, document.view, registry);
  const byId = new Map<string, RectLike>();
  for (const node of canvas.nodes) {
    const data = (node.data ?? {}) as { type?: unknown; params?: Record<string, unknown> };
    const type = String(data.type ?? '');
    const fallback = defaultNodeSize(type, data.params);
    byId.set(node.id, {
      x: node.x,
      y: node.y,
      w: node.w ?? fallback.w,
      h: node.h ?? fallback.h,
      ...(isThinBlockType(type) ? { thin: true } : {}),
    });
  }
  for (const node of document.view?.nodes ?? []) {
    if (!node || typeof node.id !== 'string' || byId.has(node.id)) continue;
    const thin = node.h === THIN_NODE_HEIGHT;
    byId.set(node.id, {
      x: quantizeToGrid(node.x),
      y: thin ? node.y : quantizeToGrid(node.y),
      w: node.w !== undefined ? Math.max(GRID_SIZE, quantizeToGrid(node.w)) : DEFAULT_NODE_WIDTH,
      h: thin
        ? THIN_NODE_HEIGHT
        : node.h !== undefined
          ? Math.max(GRID_SIZE, quantizeToGrid(node.h))
          : DEFAULT_NODE_HEIGHT,
      ...(thin ? { thin: true } : {}),
    });
  }
  return [...byId.values()];
}

function usedBlockIds(document: ModelDocument): Set<string> {
  const ids = new Set<string>();
  // 块 ID 在整份文档（根 + 所有子模块定义）内全局唯一；视图节点 ID 一并避让
  for (const block of document.semantic.blocks) ids.add(block.id);
  for (const def of Object.values(document.semantic.subsystems ?? {})) {
    for (const block of def.blocks) ids.add(block.id);
  }
  for (const node of document.view?.nodes ?? []) {
    if (node && typeof node.id === 'string') ids.add(node.id);
  }
  for (const view of Object.values(document.view?.subsystems ?? {})) {
    for (const node of view?.nodes ?? []) {
      if (node && typeof node.id === 'string') ids.add(node.id);
    }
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
  thin = false,
): { x: number; y: number } {
  const startX = quantizeToGrid(desired.x);
  // 薄型候选的 y 已按中心格线定位（可为半格偏移），不再量化到整格
  const startY = thin ? desired.y : quantizeToGrid(desired.y);
  if (isSlotFree(startX, startY, w, h, occupied, thin)) return { x: startX, y: startY };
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
      if (isSlotFree(candidate.x, candidate.y, w, h, occupied, thin)) {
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
 * 新块初始参数：通用地从 BlockSpec.params 的 JSON Schema 属性默认值派生
 * （`properties.*.default`），不写块类型分支或端口名字面量。
 * alias 类块（Goto/From）的必填文本标签在 schema 未声明 default 时以语义默认 'A' 起步。
 */
function defaultParamsFromSpec(spec: BlockSpec): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const schema = spec.params;
  if (!schema || typeof schema !== 'object') return params;
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object') return params;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const aliasKind = String(spec.kind) === 'alias';
  for (const [key, property] of Object.entries(properties)) {
    if (!property || typeof property !== 'object') continue;
    if (property.default !== undefined) {
      params[key] = cloneValue(property.default);
      continue;
    }
    if (aliasKind && required.has(key) && property.type === 'string') {
      params[key] = 'A';
    }
  }
  return params;
}

/** 插入新块时的初始参数：schema 默认值 + 接口标签的作用域唯一默认名称 */
function initialParamsFor(
  spec: BlockSpec,
  blocks: readonly SemanticBlock[],
): Record<string, unknown> {
  const params = defaultParamsFromSpec(spec);
  if (spec.id === 'Inport' || spec.id === 'Outport') {
    // 接口标签默认名称在定义内输入输出合计唯一：in1/in2… 或 out1/out2…
    params.name = nextPortLabelName(blocks, spec.id);
    // 新增端口固定排在同向端口最后：位次取现有最大 order + 1
    let maxOrder = 0;
    for (const block of blocks) {
      if (block.type !== spec.id) continue;
      const order = portLabelOrder(block);
      if (order !== undefined && order > maxOrder) maxOrder = order;
    }
    params.order = maxOrder + 1;
  }
  return params;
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
  const codegenUi = createCodegenStore();
  const navigation = createScopeStore();
  /** 诊断列表在仿真页：点击后先切回建模页，待画布挂载再定位（见 applyPendingDiagnosticFocus） */
  let pendingDiagnosticFocus: Diagnostic | undefined;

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

  const currentScopeId = (): string | undefined => stackDefinitionId(navigation.getState().stack);
  const currentProjection = (document: ModelDocument = store.getDocument()): ScopeProjection =>
    scopeProjection(document, currentScopeId());

  const clearSelectionAndFocus = (): void => {
    adapter.setScope?.(currentScopeId());
    adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
    selectionStore.getState().clear();
  };

  /** 作用域切换后的统一重绘：更新适配器作用域、清空选择/检查器与激活诊断 */
  const applyScopeChange = (): void => {
    adapter.setScope?.(currentScopeId());
    adapter.render(store.getDocument());
    adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
    selectionStore.getState().clear();
    modelUi.setState({ activeDiagnostic: undefined, notice: undefined });
  };

  /** 文档变更后校验作用域栈：定义/实例被删除（删除、解包、撤销等）时安全回退根作用域 */
  const reconcileScope = (document: ModelDocument): void => {
    const stack = navigation.getState().stack;
    if (stack.length === 0) return;
    const valid = validScopePrefix(document, stack);
    if (valid.length !== stack.length) navigation.getState().setStack(valid);
  };

  /** 进入子模块实例：父级当前作用域中必须是有效 Subsystem 实例 */
  const enterSubsystem = (instanceId: string): boolean => {
    if (typeof instanceId !== 'string' || instanceId.length === 0) return false;
    const document = store.getDocument();
    const projection = currentProjection(document);
    const block = projection.blocks.find((item) => item.id === instanceId);
    if (!block || block.type !== 'Subsystem') return false;
    const params = block.params as Record<string, unknown> | undefined;
    const definitionId = typeof params?.definition === 'string' ? params.definition : '';
    if (!definitionId || !document.semantic.subsystems?.[definitionId]) return false;
    const before = navigation.getState().stack;
    navigation.getState().enter(definitionId, instanceId);
    if (sameScopeStack(before, navigation.getState().stack)) return false;
    return true;
  };

  /** 重命名当前子模块内的接口标签：轻量校验 + 原子命令（同步更新父级连线） */
  const renamePortLabel = (blockId: string, rawName: string): boolean => {
    const document = store.getDocument();
    let definitionId: string | undefined;
    for (const [defId, def] of Object.entries(document.semantic.subsystems ?? {})) {
      if (def.blocks.some((block) => block.id === blockId)) {
        definitionId = defId;
        break;
      }
    }
    if (!definitionId) {
      showNotice('只能重命名子模块内的输入/输出标签');
      return false;
    }
    const check = validatePortLabelName(document, definitionId, blockId, rawName);
    if (!check.ok || check.name === undefined) {
      showNotice(check.message ?? '端口名称非法');
      return false;
    }
    const existing = document.semantic.subsystems?.[definitionId]?.blocks.find((b) => b.id === blockId);
    const params = existing?.params as Record<string, unknown> | undefined;
    if (String(params?.name ?? '') === check.name) {
      clearNotice();
      return true;
    }
    store.dispatch({
      kind: 'set-port-label',
      target: 'semantic',
      scope: definitionId,
      payload: { blockId, name: check.name },
    });
    clearNotice();
    return true;
  };

  const packSelection = (): boolean => {
    const document = store.getDocument();
    const projection = currentProjection(document);
    const selectedIds = selectionStore.getState().selectedIds;
    const selected = selectedIds
      .map((id) => projection.blocks.find((block) => block.id === id))
      .filter((block): block is SemanticBlock => block !== undefined);
    if (selected.some((block) => block.type === 'Inport' || block.type === 'Outport')) {
      showNotice('输入/输出标签不能打包为子模块');
      return false;
    }
    const usedDefs = new Set(Object.keys(document.semantic.subsystems ?? {}));
    let index = 1;
    while (usedDefs.has(`sub-${String(index)}`)) index += 1;
    const definitionId = `sub-${String(index)}`;
    const instanceId = nextBlockId('Subsystem', document);
    const defId = projection.definitionId;
    const payload: Record<string, unknown> = {
      ids: selected.map((block) => block.id),
      definitionId,
      instanceId,
    };
    store.dispatch({
      kind: 'pack-subsystem',
      target: 'both',
      payload,
      ...(defId !== undefined ? { scope: defId } : {}),
    });
    syncSelection([instanceId]);
    clearNotice();
    return true;
  };

  const unpackSubsystem = (instanceId?: string): boolean => {
    const document = store.getDocument();
    const projection = currentProjection(document);
    const id = instanceId ?? selectionStore.getState().selectedIds[0];
    const block = id ? projection.blocks.find((item) => item.id === id) : undefined;
    if (!block || block.type !== 'Subsystem') {
      showNotice('请选择一个子模块实例');
      return false;
    }
    const defId = projection.definitionId;
    store.dispatch({
      kind: 'unpack-subsystem',
      target: 'both',
      payload: { id: block.id },
      ...(defId !== undefined ? { scope: defId } : {}),
    });
    syncSelection([]);
    clearNotice();
    return true;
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
  ): Promise<Diagnostic[]> => {
    modelUi.setState({
      compile: ack.ok ? 'compiled' : 'failed',
      diagnostics: [],
      activeDiagnostic: undefined,
    });
    const diagnostics = await fetchJobDiagnostics(compiledHash, ack);
    // await 期间语义被修改：保持 dirty + 空诊断，丢弃过期结果
    if (store.getSemanticHash() !== compiledHash) {
      modelUi.setState({ compile: 'dirty', diagnostics: [], activeDiagnostic: undefined });
      return [];
    }
    modelUi.setState({
      compile: ack.ok ? 'compiled' : 'failed',
      diagnostics,
      activeDiagnostic: undefined,
    });
    return diagnostics;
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
    beforeAction: async () => {
      await syncModel();
    },
    onDiagnostic: (diagnostic) => {
      // 非编译诊断（停止时间非法 / set_param 拒绝等）只作短暂提示；
      // 编译失败的完整列表由 applyCompileAck 接管。
      showNotice(diagnostic.message);
    },
    // 新的运行作业会从 t=0 重新计时；先清掉上一作业的滚动窗口，避免 x 列非单调
    onAction: (cmd, ack) => {
      if (cmd === 'run' && ack.ok) scope.reset();
    },
  });

  let lastSemanticHash = store.getSemanticHash();
  const off: Array<() => void> = [
    controller.onFrame((frame) => {
      scope.onFrame(frame);
    }),
    // 帧信号可能动态揭示向量/矩阵元素，目录变更时同步到绘图面板
    scope.subscribe(() => {
      plotWorkspace.syncCatalog(scope.getCatalog());
    }),
    store.subscribe((next) => {
      scope.configure(next.semantic);
      plotWorkspace.syncCatalog(scope.getCatalog());
    }),
    store.subscribe((next) => {
      // 文档变更后校验作用域栈：当前定义/实例被删除（撤销、解包等）时安全回退
      reconcileScope(next);
      // 任何成功的文档变更（如成功连线/移动/编辑）都清除旧提示
      clearNotice();
      const nextHash = store.getSemanticHash();
      if (nextHash === lastSemanticHash) return;
      lastSemanticHash = nextHash;
      // 语义变化：回到待编译并清空旧诊断/激活项（纯视图命令不触发）
      modelUi.setState({ compile: 'dirty', diagnostics: [], activeDiagnostic: undefined });
      // 代码生成结果按语义哈希失效，避免展示与当前模型不匹配的代码
      codegenUi.invalidate(nextHash);
    }),
  ];
  // 作用域导航（面包屑/双击/诊断定位）变化：重绘本作用域并清空选择与检查器
  off.push(
    navigation.subscribe(() => {
      applyScopeChange();
    }),
  );
  // 适配器 destroy 会清空订阅集合；画布每次挂载（含切页返回）都需重新绑定命令与提示通道
  let adapterCommandSubscription: (() => void) | undefined;
  let noticeSubscription: (() => void) | undefined;
  const resubscribeAdapter = (): void => {
    adapterCommandSubscription?.();
    adapterCommandSubscription = adapter.subscribe((cmd) => {
      if (cmd.kind !== 'enter-subsystem') return;
      const payload = (cmd.payload ?? {}) as Record<string, unknown>;
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (id) enterSubsystem(id);
    });
    noticeSubscription?.();
    noticeSubscription = adapter.subscribeNotice((message) => {
      showNotice(message);
    });
  };
  resubscribeAdapter();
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

  /** 检查器匹配项跳转：setStack 会同步清空旧选中，因此必须先切栈、后选中 */
  const jumpToMatch = (ref: MatchRef): void => {
    if (!sameScopeStack(ref.stack, navigation.getState().stack)) {
      navigation.getState().setStack(ref.stack);
    }
    syncSelection([ref.blockId]);
    adapter.centerOn?.(ref.blockId);
  };

  const addBlockAt = (spec: BlockSpec, position: { x: number; y: number }): string => {
    clearNotice();
    const current = store.getDocument();
    const projection = currentProjection(current);
    const id = nextBlockId(spec.id, current);
    const params = initialParamsFor(spec, projection.blocks);
    // 默认尺寸按块类型/参数派生（Constant 为 120×40，薄型 Goto/From/Inport/Outport 为 120×30，其余 160×80）
    const size = defaultNodeSize(spec.id, params);
    const thin = isThinBlockType(spec.id);
    const occupied = occupiedRects(projection.projected, registry);
    // 薄型节点纵向中心必须落在格线上：desired.y = center - h/2（默认 30 高时即 y ≡ 5 mod 20）
    const desired = thin
      ? {
          x: quantizeToGrid(position.x),
          y: quantizeToGrid(position.y + size.h / 2) - size.h / 2,
        }
      : { x: quantizeToGrid(position.x), y: quantizeToGrid(position.y) };
    const slot = nearestFreeSlot(
      desired,
      size.w,
      size.h,
      occupied,
      () => freeGridSlot(projection.projected, registry, size, thin),
      thin,
    );
    const defId = projection.definitionId;
    const cmd: Command = {
      kind: 'add-block',
      target: 'both',
      payload: {
        id,
        block: { id, type: spec.id, params },
        node: { x: slot.x, y: slot.y, w: size.w, h: size.h },
      },
      ...(defId !== undefined ? { scope: defId } : {}),
    };
    store.dispatch(cmd);
    syncSelection([id]);
    return id;
  };

  /** 当前作用域的复制计划（与右键拖动复制、foldEvent 共用同一纯函数 buildDuplicatePlan） */
  const planDuplicate = (
    sourceIds: readonly string[],
  ): { plan: DuplicatePlan; definitionId?: string } | undefined => {
    const current = store.getDocument();
    const projection = currentProjection(current);
    const plan = buildDuplicatePlan({
      document: current,
      semantic: projection.projected.semantic,
      view: projection.view,
      registry,
      sourceIds,
    });
    if (!plan || plan.blocks.length === 0) return undefined;
    return {
      plan,
      ...(projection.definitionId !== undefined ? { definitionId: projection.definitionId } : {}),
    };
  };

  /** 原子写入复制计划（一步撤销）并选中全部新副本 */
  const dispatchDuplicatePlan = (planned: {
    plan: DuplicatePlan;
    definitionId?: string;
  }): string[] => {
    const cmd: Command = {
      kind: 'duplicate-blocks',
      target: 'both',
      payload: { blocks: planned.plan.blocks, lines: planned.plan.lines },
      ...(planned.definitionId !== undefined ? { scope: planned.definitionId } : {}),
    };
    store.dispatch(cmd);
    const ids = planned.plan.blocks.map((block) => block.id);
    syncSelection(ids);
    clearNotice();
    return ids;
  };

  const duplicateBlock = (sourceId: string): string | undefined => {
    const planned = planDuplicate([sourceId]);
    if (!planned) return undefined;
    const [first] = dispatchDuplicatePlan(planned);
    return first;
  };

  /** 复制全部选中模块（整体相对位置 + 内部连线，一步撤销；单块与 duplicateBlock 等价） */
  const duplicateSelection = (): string[] => {
    const ids = [...selectionStore.getState().selectedIds];
    if (ids.length === 0) return [];
    if (ids.length === 1) {
      const id = duplicateBlock(ids[0]);
      return id === undefined ? [] : [id];
    }
    const planned = planDuplicate(ids);
    if (!planned) return [];
    return dispatchDuplicatePlan(planned);
  };

  /** 原子删除选中模块与选中连线（整批一步撤销；模块关联连线一并删除） */
  const deleteSelection = (): void => {
    const { selectedIds, selectedEdgeIds } = selectionStore.getState();
    if (selectedIds.length === 0 && selectedEdgeIds.length === 0) return;
    clearNotice();
    if (selectedIds.length > 0) {
      adapter.handleEvent({
        type: 'remove-blocks',
        ids: [...selectedIds],
        ...(selectedEdgeIds.length > 0 ? { edgeIds: [...selectedEdgeIds] } : {}),
      });
    } else {
      adapter.handleEvent({ type: 'remove-blocks', ids: [], edgeIds: [...selectedEdgeIds] });
    }
    adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
    clearNotice();
  };

  /**
   * 将选中信号线及其当前层级内同源（同一源模块 + 同一输出端口）的所有连线拆分为
   * 1 个共享 local Goto + 每条原线各 1 个 From（共用 tag），一步撤销。
   * Goto 编译器约束为单入，故同源输入线合并为 1 条（属性取选中线）。
   */
  const splitEdge = (edgeId: string): boolean => {
    clearNotice();
    const document = store.getDocument();
    const projection = currentProjection(document);
    const line = projection.lines.find((item) => item.id === edgeId);
    if (!line || !line.from?.block || !line.to?.block) return false;
    const gotoPort = registry.get('Goto')?.ports.find((port) => port.direction === 'in')?.name;
    const fromPort = registry.get('From')?.ports.find((port) => port.direction === 'out')?.name;
    if (!gotoPort || !fromPort) return false;

    // 选中线排首位（其 signal/type/dimension 决定共享 Goto 输入形状），其余同源线保持原顺序
    const coSourceLines = [
      line,
      ...projection.lines.filter((item) =>
        item.id !== edgeId &&
        item.from?.block === line.from.block &&
        item.from?.port === line.from.port &&
        item.to?.block,
      ),
    ];
    const usedBlockIdsSet = new Set<string>(usedBlockIds(document));
    const nextBlockIdIn = (prefix: string): string => {
      let index = 1;
      while (usedBlockIdsSet.has(`${prefix}-${String(index)}`)) index += 1;
      const id = `${prefix}-${String(index)}`;
      usedBlockIdsSet.add(id);
      return id;
    };
    const gotoId = nextBlockIdIn('Goto');
    const usedLineIds = new Set<string>([
      ...projection.lines.map((item) => item.id),
      ...(projection.view?.edges ?? []).map((edge) => edge.id),
    ]);
    const nextLineId = (prefix: string): string => {
      let index = 1;
      while (usedLineIds.has(`${prefix}-${String(index)}`)) index += 1;
      const id = `${prefix}-${String(index)}`;
      usedLineIds.add(id);
      return id;
    };
    const tag = nextSplitTag(document);

    // 直接移除被拆分的相关连线，改用「端点相邻」的短连线结构：
    // Goto 塞在源输出端口右侧相邻，每条 From 塞在各自目标输入端口左侧相邻；
    // 新连线只是紧贴端点的短接，不再沿原折线穿过其它连线通道。
    // 落点候选仍以与拖动同口径的 isCanvasMoveFeasible 校验，
    // 保证拆分后画布严格可路由，不会让全局移动门禁锁死所有模块。
    const canvas = adapter.getCanvas();
    const size = defaultNodeSize('Goto');
    const sourceNode = canvas.nodes.find((node) => node.id === line.from.block);
    const sourceRel = sourceNode ? nodePortAnchors(sourceNode)[line.from.port] : undefined;
    const sourceAnchor = {
      x: sourceNode ? sourceNode.x + (sourceRel?.x ?? (sourceNode.w ?? DEFAULT_NODE_WIDTH)) : 0,
      y: sourceNode
        ? sourceNode.y + (sourceRel?.y ?? (sourceNode.h ?? DEFAULT_NODE_HEIGHT) / 2)
        : 0,
    };
    const targetAnchorOf = (targetLine: (typeof coSourceLines)[number]) => {
      const targetNode = canvas.nodes.find((node) => node.id === targetLine.to.block);
      const rel = targetNode ? nodePortAnchors(targetNode)[targetLine.to.port] : undefined;
      return {
        x: targetNode ? targetNode.x + (rel?.x ?? 0) : 400,
        y: targetNode
          ? targetNode.y + (rel?.y ?? (targetNode.h ?? DEFAULT_NODE_HEIGHT) / 2)
          : 0,
      };
    };
    const items = coSourceLines.map((targetLine) => ({
      edgeId: targetLine.id,
      fromId: nextBlockIdIn('From'),
      outputLineId: nextLineId('line'),
    }));
    const inputLineId = nextLineId('line');

    // 端点相邻落点候选：从端口右侧（Goto）/左侧（From）起，按纵向偏移与水平间距逐格扩展
    const adjacentCandidates = (
      anchor: { x: number; y: number },
      side: 'right' | 'left',
    ): Array<RectLike & { score: number }> => {
      const centerY = quantizeToGrid(anchor.y, GRID_SIZE);
      const out: Array<RectLike & { score: number }> = [];
      const seen = new Set<string>();
      for (let dy = -8; dy <= 8; dy += 1) {
        for (let gap = 2; gap <= 10; gap += 1) {
          const rawX = side === 'right'
            ? anchor.x + gap * GRID_SIZE
            : anchor.x - gap * GRID_SIZE - size.w;
          const x = Math.max(0, rawX);
          const y = centerY + dy * GRID_SIZE - size.h / 2;
          if (y < 0) continue;
          const key = `${x},${y}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            x, y, w: size.w, h: size.h, thin: true,
            score: Math.abs(dy) + (gap - 2) * 0.5,
          });
        }
      }
      out.sort((a, b) => a.score - b.score || a.x - b.x || a.y - b.y);
      return out;
    };

    const splitEdgeIds = new Set(coSourceLines.map((item) => item.id));
    const baseEdges: CanvasEdge[] = canvas.edges.filter((edge) => !splitEdgeIds.has(edge.id));
    const gotoPorts: PortSpec[] = registry.get('Goto')?.ports ?? [];
    const fromPorts: PortSpec[] = registry.get('From')?.ports ?? [];
    const thinNodeOf = (id: string, rect: RectLike, ports: PortSpec[]): CanvasNode => ({
      id,
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      ports,
      data: { thin: true },
    });
    const inputEdge: CanvasEdge = {
      id: inputLineId,
      source: line.from.block,
      sourceHandle: line.from.port,
      target: gotoId,
      targetHandle: gotoPort,
      ...(line.signal !== undefined ? { signal: line.signal } : {}),
    };
    const outputEdges: CanvasEdge[] = items.map((item, index) => ({
      id: item.outputLineId,
      source: item.fromId,
      sourceHandle: fromPort,
      target: coSourceLines[index]!.to.block,
      targetHandle: coSourceLines[index]!.to.port,
      ...(coSourceLines[index]!.signal !== undefined
        ? { signal: coSourceLines[index]!.signal }
        : {}),
    }));
    const anchors = [sourceAnchor, ...coSourceLines.map((item) => targetAnchorOf(item))];
    const candidateSets: RectLike[][] = [
      adjacentCandidates(sourceAnchor, 'right'),
      ...coSourceLines.map((item) => adjacentCandidates(targetAnchorOf(item), 'left')),
    ];
    // 相邻候选均不可行时，退而搜索画布内离端点最近的其它空闲格点
    const broadCandidates = (anchor: { x: number; y: number }): Array<RectLike & { score: number }> => {
      const centerY = quantizeToGrid(anchor.y, GRID_SIZE);
      const out: Array<RectLike & { score: number }> = [];
      const seen = new Set<string>();
      for (const set of candidateSets) for (const rect of set) seen.add(`${rect.x},${rect.y}`);
      for (let dy = -12; dy <= 12; dy += 1) {
        for (let dx = -12; dx <= 12; dx += 1) {
          const x = Math.max(0, quantizeToGrid(anchor.x + dx * GRID_SIZE - size.w / 2, GRID_SIZE));
          const y = centerY + dy * GRID_SIZE - size.h / 2;
          if (y < 0) continue;
          const key = `${x},${y}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            x, y, w: size.w, h: size.h, thin: true,
            score: Math.hypot(dx, dy),
          });
        }
      }
      out.sort((a, b) => a.score - b.score || a.x - b.x || a.y - b.y);
      return out;
    };
    const chosen: RectLike[] = [];
    const searchPlacement = (
      sets: RectLike[][],
      budgetLimit: number,
    ): boolean => {
      let budget = budgetLimit;
      const visit = (depth: number, nodes: CanvasNode[], edges: CanvasEdge[]): boolean => {
        if (budget <= 0) return false;
        if (depth === sets.length) return true;
        const id = depth === 0 ? gotoId : items[depth - 1]!.fromId;
        const ports = depth === 0 ? gotoPorts : fromPorts;
        const newEdge = depth === 0 ? inputEdge : outputEdges[depth - 1]!;
        for (const rect of sets[depth]!) {
          if (budget <= 0) return false;
          const node = thinNodeOf(id, rect, ports);
          budget -= 1;
          const candidateNodes = [...nodes, node];
          const candidateEdges = [...edges, newEdge];
          if (
            !isCanvasMoveFeasible(
              { nodes: candidateNodes, edges: candidateEdges },
              [{ id: node.id, x: node.x, y: node.y, w: node.w, h: node.h }],
            )
          ) continue;
          chosen.push(rect);
          if (visit(depth + 1, candidateNodes, candidateEdges)) return true;
          chosen.pop();
        }
        return false;
      };
      chosen.length = 0;
      return visit(0, canvas.nodes, baseEdges);
    };
    const baselineFeasible = isRoutingFeasible(canvas.nodes, canvas.edges, { grid: GRID_SIZE });
    const found = baselineFeasible
      ? searchPlacement(candidateSets, 2000) ||
        searchPlacement(
          candidateSets.map((set, index) => [...set, ...broadCandidates(anchors[index]!)]),
          3000,
        )
      : (() => {
          // 拆分前画布已不可路由（例如同一输入端口多驱动）：保持最近空闲落点，
          // 不因既有布局问题阻断拆分。
          const occupied: RectLike[] = canvas.nodes.map((node) => ({
            x: node.x,
            y: node.y,
            w: node.w ?? DEFAULT_NODE_WIDTH,
            h: node.h ?? DEFAULT_NODE_HEIGHT,
            ...(node.data?.thin === true ? { thin: true } : {}),
          }));
          for (const set of candidateSets) {
            const rect = set.find((item) => isSlotFree(item.x, item.y, item.w, item.h, occupied, true))
              ?? set[0]!;
            chosen.push(rect);
            occupied.push(rect);
          }
          return true;
        })();
    if (!found) {
      showNotice('当前布局无可用的 Goto/From 落点，请先调整模块位置后再拆分');
      return false;
    }
    const gotoNode = chosen[0]!;
    const itemsWithNodes = items.map((item, index) => ({
      ...item,
      fromNode: chosen[index + 1]!,
    }));

    store.dispatch({
      kind: 'split-edge',
      target: 'both',
      payload: {
        gotoId,
        tag,
        gotoPort,
        fromPort,
        inputLineId,
        gotoNode,
        items: itemsWithNodes,
      },
      ...(projection.definitionId !== undefined ? { scope: projection.definitionId } : {}),
    });
    syncSelection([gotoId, ...itemsWithNodes.map((item) => item.fromId)]);
    clearNotice();
    return true;
  };

  /** 画布自动微调：不改语义与手工折点，仅以单条 view 命令写入小幅纵向位移 */
  const autoAdjustCanvas = (): boolean => {
    clearNotice();
    const projection = currentProjection(store.getDocument());
    const manualEdgeIds = new Set(
      (projection.view?.edges ?? [])
        .filter((edge) => Array.isArray(edge.points) && edge.points.length > 0)
        .map((edge) => edge.id),
    );
    const plan = planAutoAdjust(adapter.getCanvas(), { manualEdgeIds });
    if (!plan.changed) {
      showNotice('当前布局无需微调（或不存在可行的微调空间）');
      return false;
    }
    store.dispatch({
      kind: 'move-node',
      target: 'view',
      payload: { nodes: plan.patches },
      ...(projection.definitionId !== undefined ? { scope: projection.definitionId } : {}),
    });
    showNotice(
      `自动微调完成：移动 ${String(plan.patches.length)} 个模块，连线弯折 ${String(plan.bendsBefore)} → ${String(plan.bendsAfter)}`,
    );
    return true;
  };

  /** 按需扩大间距：仅在存在粘连时最小必要倍率放大，并拆开剩余粘连，相对方位与语义不变 */
  const expandSpacingCanvas = (): boolean => {
    clearNotice();
    const projection = currentProjection(store.getDocument());
    const plan = planExpandSpacing(adapter.getCanvas());
    if (!plan.changed) {
      showNotice('当前布局无需扩大间距（模块间距已满足要求）');
      return false;
    }
    store.dispatch({
      kind: 'move-node',
      target: 'view',
      payload: { nodes: plan.patches },
      ...(projection.definitionId !== undefined ? { scope: projection.definitionId } : {}),
    });
    showNotice(
      `扩大间距完成：倍率 ${String(plan.factor)} 倍，移动 ${String(plan.patches.length)} 个模块，粘连 ${String(plan.adhesionBefore)} → ${String(plan.adhesionAfter)} 对，最小净距 ${String(plan.minGapBefore)} → ${String(plan.minGapAfter)} px${plan.separated ? '（含局部拆开）' : ''}${plan.feasible ? '' : '（仍有连线不可严格布线）'}`,
    );
    return true;
  };

  /* --------------------------- 工程保存 / 加载 --------------------------- */

  /** 旧版 .json 后缀判定；其余统一走 .odem 新格式 */
  const isLegacyJsonFilename = (filename: string | undefined): boolean =>
    typeof filename === 'string' && /\.json$/i.test(filename.trim());
  /** 按文件名后缀保留实际扩展名，避免 .json 句柄被改名为 .odem */
  const targetExtensionOf = (filename: string | undefined): string =>
    isLegacyJsonFilename(filename) ? '.json' : ODEM_FILE_EXTENSION;
  /** 按目标文件名后缀选择序列化器：.odem 紧凑格式 / 旧 .json 格式化 JSON */
  const serializeByFilename = (document: ModelDocument, filename: string): string =>
    isLegacyJsonFilename(filename) ? serializeProject(document) : serializeOdem(document);
  /** 与目标格式匹配的 MIME */
  const mimeTypeOfFilename = (filename: string): string =>
    isLegacyJsonFilename(filename) ? 'application/json' : 'text/plain';
  /** 从系统文件句柄派生安全文件名（保留 .json 后缀） */
  const filenameOfHandle = (handle: ProjectFileHandle): string => {
    const base = handle.name ? handle.name.split(/[\\/]/).pop() : undefined;
    return normalizeProjectFilename(base, targetExtensionOf(base));
  };
  /** 加载告警：控制台逐条记录并覆盖「工程已加载」提示，避免静默丢弃 */
  const reportLoadedWarnings = (warnings: readonly string[] | undefined): void => {
    if (!warnings || warnings.length === 0) return;
    for (const warning of warnings) {
      console.warn(`[${ODEM_FORMAT}] ${warning}`);
    }
    showNotice(`工程已加载（${warnings.length} 条格式告警）：${warnings.join('；')}`);
  };

  /** 当前工程文件名：初始由模型名派生，默认 .odem；加载 / 另存为后跟随实际文件名 */
  let currentProjectFilename = suggestProjectFilename(store.getDocument());
  /** 系统文件选择器：Chromium 系浏览器原生打开 / 另存为 / 原地覆盖 */
  const projectPickers = createProjectFilePickers(doc.defaultView ?? globalThis);
  /** 当前绑定的本地工程文件句柄（新建工程或传统文件选择时为 undefined） */
  let currentProjectFile: ProjectFileHandle | undefined;

  /** 下载当前工程：按文件名后缀序列化 → Blob → 临时隐藏链接触发下载并释放 ObjectURL（降级路径） */
  const downloadProject = (filename: string): boolean => {
    const current = store.getDocument();
    let text: string;
    try {
      text = serializeByFilename(current, filename);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const BlobCtor = (globalThis as { Blob?: typeof Blob }).Blob;
    const UrlCtor = (globalThis as { URL?: typeof URL }).URL;
    if (
      typeof BlobCtor !== 'function' ||
      !UrlCtor ||
      typeof UrlCtor.createObjectURL !== 'function'
    ) {
      showNotice('保存工程失败：当前环境不支持文件下载');
      return false;
    }
    let objectUrl: string | undefined;
    let anchor: HTMLAnchorElement | undefined;
    try {
      const blob = new BlobCtor([text], { type: mimeTypeOfFilename(filename) });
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
      return true;
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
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

  /** 按句柄实际文件名序列化并写入磁盘；成功后绑定句柄与文件名 */
  const saveProjectToHandle = async (handle: ProjectFileHandle): Promise<boolean> => {
    const filename = filenameOfHandle(handle);
    let text: string;
    try {
      text = serializeByFilename(store.getDocument(), filename);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    try {
      await writeProjectFile(handle, text);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    currentProjectFile = handle;
    currentProjectFilename = filename;
    clearNotice();
    showNotice(`工程已保存：${currentProjectFilename}`);
    return true;
  };

  /** 另存为：调用系统文件保存窗口，用户取消返回 false 且不报错 */
  const saveProjectAsFile = async (): Promise<boolean> => {
    if (!projectPickers) return false;
    let handle: ProjectFileHandle | undefined;
    try {
      handle = await projectPickers.saveAs(currentProjectFilename);
    } catch (error) {
      showNotice(`保存工程失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (!handle) return false;
    return await saveProjectToHandle(handle);
  };

  /** 保存工程：已绑定文件原地覆盖；新建/未绑定文件弹出系统另存为窗口 */
  const saveProject = async (): Promise<boolean> => {
    if (!projectPickers) return downloadProject(currentProjectFilename);
    if (currentProjectFile) return await saveProjectToHandle(currentProjectFile);
    return await saveProjectAsFile();
  };

  /** 降级另存为：传统下载路径，清空文件绑定以免后续覆盖无关文件 */
  const saveProjectAs = (rawFilename: string): boolean => {
    const filename = normalizeProjectFilename(
      rawFilename,
      targetExtensionOf(rawFilename),
    );
    if (!downloadProject(filename)) return false;
    currentProjectFile = undefined;
    currentProjectFilename = filename;
    return true;
  };

  const newProject = (): void => {
    applyLoadedProject(createBlankProject());
    showNotice('已新建工程');
  };

  const resetSelectionForProject = (): void => {
    adapter.handleEvent({ type: 'select', ids: [], edgeIds: [] });
    selectionStore.getState().clear();
  };

  /** 加载工程后按 selector 同口径补齐缺失的 view.nodes（含子模块作用域）
   *  工程文件可只含 semantic.subsystems 而省略 view.subsystems[defId].nodes；
   *  此时画布按默认网格渲染节点，但 store 中无对应 view node，
   *  move-node 等视图命令会找不到节点而静默失效（表现为模块拖不动）。 */
  const materializeLoadedViewNodes = (doc: ModelDocument): ModelDocument => {
    const ensure = (semantic: Semantic, view: View | undefined): { view: View; added: boolean } => {
      const base: View = view ?? {};
      const canvas = buildCanvasModel(semantic, base, registry);
      const existing = new Set((base.nodes ?? []).map((node) => node.id));
      const missing = canvas.nodes
        .filter((node) => !existing.has(node.id))
        .map((node) => ({ id: node.id, x: node.x, y: node.y, w: node.w, h: node.h }));
      if (missing.length === 0) return { view: base, added: false };
      return { view: { ...base, nodes: [...(base.nodes ?? []), ...missing] }, added: true };
    };
    const root = ensure(doc.semantic, doc.view);
    const subsystems: Record<string, View> = { ...(doc.view?.subsystems ?? {}) };
    let changed = root.added;
    for (const [defId, def] of Object.entries(doc.semantic.subsystems ?? {})) {
      const scoped: Semantic = { ...doc.semantic, blocks: def.blocks, lines: def.lines };
      const next = ensure(scoped, subsystems[defId]);
      if (next.added) {
        subsystems[defId] = next.view;
        changed = true;
      }
    }
    if (!changed) return doc;
    return { ...doc, view: { ...root.view, subsystems } };
  };

  /** 应用新工程：替换文档、清空历史/选择/诊断、作废后端同步缓存并切回建模页 */
  const applyLoadedProject = (
    next: ModelDocument,
    filename?: string,
    handle?: ProjectFileHandle,
  ): void => {
    clearNotice();
    // 加载工程后回到主模型作用域（当前层级只是临时 UI 状态，不写入工程文件）
    navigation.getState().reset();
    adapter.setScope?.(undefined);
    resetSelectionForProject();
    const normalized = materializeLoadedViewNodes(next);
    store.reset(normalized);
    runPanel.syncSolverConfig(normalized.semantic.config?.solver);
    adapter.render(normalized);
    currentProjectFile = handle;
    const boundName = handle?.name ?? filename;
    const boundBase = boundName ? boundName.split(/[\\/]/).pop() : undefined;
    currentProjectFilename = boundBase
      ? normalizeProjectFilename(boundBase, targetExtensionOf(boundBase))
      : suggestProjectFilename(next);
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
    const parsed = parseProjectByFormat(text);
    if (!parsed.ok) {
      showNotice(`加载工程失败：${parsed.error}`);
      return false;
    }
    const named = file as Blob & { name?: unknown };
    const filename = typeof named.name === 'string' ? named.name : undefined;
    applyLoadedProject(parsed.document, filename);
    reportLoadedWarnings(parsed.warnings);
    return true;
  };

  /** 系统「打开」窗口：加载选中工程并持有可写句柄，后续保存直接覆盖该文件 */
  const openProjectFile = async (): Promise<boolean> => {
    if (!projectPickers) return false;
    let handle: ProjectFileHandle | undefined;
    try {
      handle = await projectPickers.open();
    } catch (error) {
      showNotice(`加载工程失败：${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
    if (!handle) return true;
    try {
      const parsed = parseProjectByFormat(await readProjectFile(await handle.getFile()));
      if (!parsed.ok) {
        showNotice(`加载工程失败：${parsed.error}`);
        return true;
      }
      applyLoadedProject(parsed.document, handle.name, handle);
      reportLoadedWarnings(parsed.warnings);
      return true;
    } catch (error) {
      showNotice(`加载工程失败：${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  };

  /** 在建模页画布上定位并聚焦诊断目标（需适配器已挂载且作用域已同步） */
  const focusDiagnosticOnCanvas = (diagnostic: Diagnostic): void => {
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
  };

  /* --------------------------- 代码生成设置与执行 --------------------------- */

  /** 写入代码生成设置：局部 patch 合并，同值 no-op，避免无谓触发语义哈希变更 */
  const updateCodegenConfig = (patch: Partial<CodegenConfig>): void => {
    const current = store.getDocument().semantic.config.codegen ?? { targets: [] };
    const next: CodegenConfig = {
      targets: patch.targets !== undefined ? [...patch.targets] : [...current.targets],
      ...(patch.defaultInt !== undefined
        ? { defaultInt: patch.defaultInt }
        : current.defaultInt !== undefined
          ? { defaultInt: current.defaultInt }
          : {}),
      ...(patch.defaultFloat !== undefined
        ? { defaultFloat: patch.defaultFloat }
        : current.defaultFloat !== undefined
          ? { defaultFloat: current.defaultFloat }
          : {}),
    };
    if (JSON.stringify(current) === JSON.stringify(next)) return;
    store.dispatch({ kind: 'set-codegen-config', target: 'semantic', payload: { config: next } });
  };

  /** 下载生成产物：支持单文件与全部文件，沿用工程下载的 Blob/ObjectURL 模式 */
  const downloadCodegenFile = (name?: string): boolean => {
    const { files } = codegenUi.getState();
    const chosen = name === undefined ? files : files.filter((file) => file.name === name);
    if (chosen.length === 0) {
      showNotice('没有可下载的代码生成文件');
      return false;
    }
    const BlobCtor = (globalThis as { Blob?: typeof Blob }).Blob;
    const UrlCtor = (globalThis as { URL?: typeof URL }).URL;
    if (
      typeof BlobCtor !== 'function' ||
      !UrlCtor ||
      typeof UrlCtor.createObjectURL !== 'function'
    ) {
      showNotice('下载失败：当前环境不支持文件下载');
      return false;
    }
    try {
      for (const file of chosen) {
        const blob = new BlobCtor([file.content], { type: 'text/plain;charset=utf-8' });
        const objectUrl = UrlCtor.createObjectURL(blob);
        try {
          const anchor = doc.createElement('a');
          anchor.href = objectUrl;
          anchor.download = file.name;
          anchor.style.display = 'none';
          const parent = doc.body ?? doc.documentElement;
          if (parent && typeof parent.appendChild === 'function') parent.appendChild(anchor);
          anchor.click();
          if (anchor.parentNode) anchor.parentNode.removeChild(anchor);
        } finally {
          if (typeof UrlCtor.revokeObjectURL === 'function') UrlCtor.revokeObjectURL(objectUrl);
        }
      }
      clearNotice();
      showNotice(chosen.length === 1 ? `文件已下载：${chosen[0]?.name ?? ''}` : `已下载 ${String(chosen.length)} 个文件`);
      return true;
    } catch (error) {
      showNotice(`下载失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  /** 同步模型 → 编译门禁 → 提交代码生成作业并回读权威结果 */
  const generateCode = async (): Promise<boolean> => {
    if (codegenUi.getState().status === 'generating') return false;
    const compiledHash = store.getSemanticHash();
    codegenUi.setGenerating(compiledHash);
    try {
      await syncModel();
      const ack = await controller.compile();
      const diagnostics = await applyCompileAck(ack, compiledHash);
      if (!ack.ok || diagnostics.some((item) => item.severity === 'error')) {
        const message = '编译失败，已阻断代码生成';
        codegenUi.setError(message, diagnostics);
        showNotice(message);
        return false;
      }
      const fetcher = (globalThis as { fetch?: typeof fetch }).fetch;
      if (typeof fetcher !== 'function') throw new Error('当前环境不支持提交代码生成作业');
      const submitResponse = await fetcher(`/models/${encodeURIComponent(modelId)}/codegen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ semanticHash: compiledHash }),
      });
      if (!submitResponse.ok) {
        let detail = '';
        try {
          const payload = (await submitResponse.json()) as { error?: unknown };
          if (typeof payload?.error === 'string') detail = payload.error;
        } catch {
          // 忽略响应体解析失败，仅报状态码
        }
        throw new Error(`提交代码生成作业失败(${String(submitResponse.status)})${detail ? `：${detail}` : ''}`);
      }
      const submitted = (await submitResponse.json()) as { jobId?: unknown };
      const jobId = typeof submitted.jobId === 'string' ? submitted.jobId : '';
      if (!jobId) throw new Error('代码生成作业缺少 jobId');
      let job: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const response = await fetcher(`/jobs/codegen/${encodeURIComponent(jobId)}`);
        if (!response.ok) throw new Error(`读取代码生成作业失败(${String(response.status)})`);
        job = (await response.json()) as Record<string, unknown>;
        if (job.status === 'succeeded' || job.status === 'failed') break;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      if (!job || (job.status !== 'succeeded' && job.status !== 'failed')) {
        throw new Error('代码生成作业未在预期时间内完成');
      }
      const ok = job.status === 'succeeded' && job.ok !== false;
      const skipped = job.skipped === true;
      codegenUi.applyResult({
        ok,
        skipped,
        files: Array.isArray(job.files) ? (job.files as CodegenFile[]) : [],
        diagnostics: Array.isArray(job.diagnostics) ? (job.diagnostics as Diagnostic[]) : [],
        report:
          typeof job.report === 'object' && job.report !== null
            ? (job.report as CodegenReport)
            : undefined,
        invariantIssues: Array.isArray(job.invariantIssues) ? (job.invariantIssues as string[]) : [],
        error: typeof job.error === 'string' ? job.error : undefined,
        semanticHash: compiledHash,
      });
      if (!ok) {
        showNotice(typeof job.error === 'string' ? job.error : '代码生成失败，请查看诊断');
        return false;
      }
      clearNotice();
      showNotice(skipped ? '未配置生成目标，已跳过' : 'C99 代码已生成');
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      codegenUi.setError(`生成失败：${message}`);
      showNotice(`生成失败：${message}`);
      return false;
    }
  };

  /* ----------------------------- 模型库 API ----------------------------- */

  /** 同源 /api/library 请求：HTTP 错误拆出 body.error，失败一律抛出 */
  const libraryFetch = async <T>(url: string, init?: RequestInit): Promise<T> => {
    const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
    if (typeof fetchFn !== 'function') throw new Error('当前环境不支持模型库请求');
    const response = await fetchFn(url, init);
    if (!response.ok) {
      let detail = '';
      try {
        const payload = (await response.json()) as { error?: unknown };
        if (typeof payload?.error === 'string') detail = payload.error;
      } catch {
        // 忽略响应体解析失败，仅报状态码
      }
      throw new Error(`HTTP ${String(response.status)}${detail ? `：${detail}` : ''}`);
    }
    return (await response.json()) as T;
  };

  /** 统一经 notice 给出明确提示；不吞异常，调用方仍可感知失败 */
  const libraryAction = async <T>(action: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showNotice(`${action}失败：${message}`);
      throw error;
    }
  };

  const listLibraryAssets = (): Promise<LibraryAssetSummary[]> =>
    libraryAction('读取模型库', async () => {
      const body = await libraryFetch<{ assets?: unknown }>('/api/library');
      return Array.isArray(body?.assets) ? (body.assets as LibraryAssetSummary[]) : [];
    });

  const getLibraryAsset = (id: string): Promise<LibraryAssetRecord> =>
    libraryAction('读取模型库资产', () =>
      libraryFetch<LibraryAssetRecord>(`/api/library/${encodeURIComponent(id)}`),
    );

  const createLibraryAsset = (record: LibraryAssetRecord): Promise<LibraryAssetRecord> =>
    libraryAction('创建模型库资产', () =>
      libraryFetch<LibraryAssetRecord>('/api/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      }),
    );

  const updateLibraryAsset = (id: string, record: LibraryAssetRecord): Promise<LibraryAssetRecord> =>
    libraryAction('更新模型库资产', () =>
      libraryFetch<LibraryAssetRecord>(`/api/library/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      }),
    );

  const deleteLibraryAsset = (id: string): Promise<void> =>
    libraryAction('删除模型库资产', async () => {
      await libraryFetch<unknown>(`/api/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
    });

  const placeLibraryAsset = async (id: string): Promise<void> => {
    await libraryAction('放置模型库子模块', async () => {
      const asset = await libraryFetch<LibraryAssetRecord>(`/api/library/${encodeURIComponent(id)}`);
      if (asset.kind !== 'subsystem') {
        throw new Error(`资产「${asset.name ?? id}」不是子模块`);
      }
      if (!asset.definition || !Array.isArray(asset.definition.blocks)) {
        throw new Error(`资产「${asset.name ?? id}」缺少子模块定义`);
      }
      const current = store.getDocument();
      const instanceId = nextBlockId('Subsystem', current);
      const usedDefs = new Set<string>([
        ...Object.keys(current.semantic.subsystems ?? {}),
        ...Object.keys(current.view?.subsystems ?? {}),
      ]);
      let defIndex = 1;
      while (usedDefs.has(`sub-${String(defIndex)}`)) defIndex += 1;
      const definitionId = `sub-${String(defIndex)}`;
      store.dispatch(
        insertLibraryAssetCommand(
          {
            definition: asset.definition,
            ...(asset.view ? { view: asset.view } : {}),
            ...(asset.document ? { document: asset.document } : {}),
            ...(asset.name ? { name: asset.name } : {}),
            instanceId,
            definitionId,
          },
          currentScopeId(),
        ),
      );
      route.set('model');
      syncSelection([instanceId]);
      clearNotice();
    });
  };

  const loadTemplateAsset = async (id: string): Promise<void> => {
    await libraryAction('加载模型库模板', async () => {
      const asset = await libraryFetch<LibraryAssetRecord>(`/api/library/${encodeURIComponent(id)}`);
      if (asset.kind !== 'template') {
        throw new Error(`资产「${asset.name ?? id}」不是模板`);
      }
      if (!asset.document?.semantic || !Array.isArray(asset.document.semantic.blocks)) {
        throw new Error(`资产「${asset.name ?? id}」缺少模板文档`);
      }
      loadProject(asset.document);
      route.set('model');
    });
  };

  const saveSelectionAsAsset = async (name: string, category?: string): Promise<LibraryAssetRecord> =>
    await libraryAction('保存选中模块为资产', async () => {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) throw new Error('资产名称不能为空');
      const document = store.getDocument();
      const projection = currentProjection(document);
      const selectedIds = selectionStore.getState().selectedIds;
      if (selectedIds.length === 0) throw new Error('请先选择要保存为资产的模块');
      const selected = selectedIds
        .map((blockId) => projection.blocks.find((block) => block.id === blockId))
        .filter((block): block is SemanticBlock => block !== undefined);
      if (selected.length === 0) throw new Error('请先选择要保存为资产的模块');
      if (selected.some((block) => block.type === 'Inport' || block.type === 'Outport')) {
        throw new Error('输入/输出标签不能打包为子模块');
      }
      const usedDefs = new Set(Object.keys(document.semantic.subsystems ?? {}));
      let index = 1;
      while (usedDefs.has(`sub-${String(index)}`)) index += 1;
      const definitionId = `sub-${String(index)}`;
      const instanceId = nextBlockId('Subsystem', document);
      const defId = projection.definitionId;
      // 复用 pack-subsystem 命令逻辑，在临时 store 中演算打包结果，不改动当前工程与撤销历史
      const scratch = createAppStore(document);
      scratch.dispatch({
        kind: 'pack-subsystem',
        target: 'both',
        payload: {
          ids: selected.map((block) => block.id),
          definitionId,
          instanceId,
          name: trimmed,
        },
        ...(defId !== undefined ? { scope: defId } : {}),
      });
      const packed = scratch.getDocument();
      const definition = packed.semantic.subsystems?.[definitionId];
      if (!definition) throw new Error('打包子模块失败');
      const view = packed.view?.subsystems?.[definitionId];
      const nestedIds = collectDefinitionClosure(packed, definitionId).filter(
        (candidate) => candidate !== definitionId,
      );
      const nestedDefs: Record<string, SubsystemDef> = {};
      const nestedViews: Record<string, View> = {};
      for (const nestedId of nestedIds) {
        const nested = packed.semantic.subsystems?.[nestedId];
        if (nested) nestedDefs[nestedId] = nested;
        const nestedView = packed.view?.subsystems?.[nestedId];
        if (nestedView) nestedViews[nestedId] = nestedView;
      }
      const id = `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const record: LibraryAssetRecord = {
        schemaVersion: 1,
        id,
        kind: 'subsystem',
        name: trimmed,
        ...(category && category.trim() !== '' ? { category: category.trim() } : {}),
        definition: { ...definition, name: trimmed },
        ...(view ? { view } : {}),
        ...(nestedIds.length > 0
          ? {
              document: {
                ...packed,
                semantic: { ...packed.semantic, subsystems: nestedDefs },
                view: { ...packed.view, subsystems: nestedViews },
              },
            }
          : {}),
      };
      return await libraryFetch<LibraryAssetRecord>('/api/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(record),
      });
    });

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
    navigation,
    codegen: codegenUi,
    jumpToMatch,
    getScopeStack() {
      return navigation.getState().stack;
    },
    enterSubsystem,
    jumpScope(depth: number) {
      navigation.getState().jumpToDepth(depth);
    },
    packSelection,
    unpackSubsystem,
    renamePortLabel,
    addBlock(spec) {
      const projection = currentProjection();
      const size = defaultNodeSize(spec.id, initialParamsFor(spec, projection.blocks));
      const slot = freeGridSlot(projection.projected, registry, size, isThinBlockType(spec.id));
      addBlockAt(spec, slot);
    },
    addBlockAt,
    duplicateBlock,
    duplicateSelection,
    deleteSelection,
    splitEdge,
    autoAdjustCanvas,
    expandSpacingCanvas,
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
      // 诊断回映到源作用域：目标位于子模块定义内部时自动切换面包屑层级后再定位
      if (targetId) {
        const located = locateBlockScopeStack(store.getDocument(), targetId);
        if (located && !sameScopeStack(located, navigation.getState().stack)) {
          navigation.getState().setStack(located);
        }
      }
      if (!adapter.isMounted()) {
        // 诊断列表位于仿真操作页：记录激活项并切回建模页，画布挂载后再聚焦
        pendingDiagnosticFocus = diagnostic;
        modelUi.setState({ activeDiagnostic: diagnostic, notice: undefined });
        route.set('model');
        return;
      }
      focusDiagnosticOnCanvas(diagnostic);
    },
    applyPendingDiagnosticFocus() {
      const pending = pendingDiagnosticFocus;
      if (!pending || !adapter.isMounted()) return;
      pendingDiagnosticFocus = undefined;
      // 挂载时适配器默认停在根作用域；按当前导航栈同步后再定位
      const scopeId = currentScopeId();
      if (adapter.getScope?.() !== scopeId) {
        adapter.setScope?.(scopeId);
        adapter.render(store.getDocument());
      }
      focusDiagnosticOnCanvas(pending);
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
    syncAdapterScope() {
      adapter.setScope?.(currentScopeId());
    },
    resubscribeAdapter,
    getProjectFilename: () => currentProjectFilename,
    hasProjectFile: () => currentProjectFile !== undefined,
    supportsSystemFileDialog: () => projectPickers !== undefined,
    newProject,
    saveProject,
    saveProjectAsFile,
    saveProjectAs,
    loadProject,
    loadProjectFile,
    openProjectFile,
    updateCodegenConfig,
    generateCode,
    downloadCodegenFile,
    listLibraryAssets,
    getLibraryAsset,
    createLibraryAsset,
    updateLibraryAsset,
    deleteLibraryAsset,
    placeLibraryAsset,
    loadTemplateAsset,
    saveSelectionAsAsset,
    route,
    dispose() {
      clearNoticeTimer();
      adapterCommandSubscription?.();
      adapterCommandSubscription = undefined;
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
      codegenUi.dispose();
    },
  };
}

/**
 * 格点定位：新增块落在网格上第一个与已有节点保持一个网格净距的空位。
 * 只读取 view 几何（显示数据），不参与语义推导；坐标与步长均为 GRID_SIZE 整数倍。
 * `size` 为待放入块的默认尺寸（薄型 120×30、紧凑块 120×40、其余 160×80），保证落位判定与实际占用一致。
 */
function freeGridSlot(
  current: ModelDocument,
  registry: BlockRegistry,
  size: { readonly w: number; readonly h: number } = {
    w: DEFAULT_NODE_WIDTH,
    h: DEFAULT_NODE_HEIGHT,
  },
  thin = false,
): { x: number; y: number } {
  const canvas = buildCanvasModel(current.semantic, current.view, registry);
  const occupied: RectLike[] = canvas.nodes.map((node) => {
    const data = (node.data ?? {}) as { type?: unknown; params?: Record<string, unknown> };
    const type = String(data.type ?? '');
    const fallback = defaultNodeSize(type, data.params);
    return {
      x: node.x,
      y: node.y,
      w: node.w ?? fallback.w,
      h: node.h ?? fallback.h,
      ...(isThinBlockType(type) ? { thin: true } : {}),
    };
  });
  for (let row = 0; row < 64; row += 1) {
    for (let column = 0; column < GRID_COLUMNS; column += 1) {
      const x = quantizeToGrid(GRID_ORIGIN_X + column * GRID_STEP_X);
      const baseY = quantizeToGrid(GRID_ORIGIN_Y + row * GRID_STEP_Y);
      // 薄型节点的行落点以格线为纵向中心
      const y = thin ? baseY - size.h / 2 : baseY;
      const free = occupied.every((rect) => {
        // 薄型参与时净距为 0（允许几乎贴合），其余保持一个网格净距
        const clearance = thin || rect.thin ? 0 : GRID_SIZE;
        return (
          x + size.w + clearance <= rect.x ||
          x >= rect.x + rect.w + clearance ||
          y + size.h + clearance <= rect.y ||
          y >= rect.y + rect.h + clearance
        );
      });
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

function useScopeState(services: AppServices): ScopeState {
  return useSyncExternalStore(services.navigation.subscribe, services.navigation.getState);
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
    services.syncAdapterScope();
    services.resubscribeAdapter();
    services.adapter.render(services.store.getDocument());
    services.applyPendingDiagnosticFocus();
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
      // 中心对齐鼠标：desired = quantize(pos - 该块默认尺寸一半)
      const dropSize = defaultNodeSize(spec.id, defaultParamsFromSpec(spec));
      services.addBlockAt(spec, {
        x: quantizeToGrid(position.x - dropSize.w / 2),
        y: quantizeToGrid(position.y - dropSize.h / 2),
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

/** 画布作用域地址栏：主模型 / 子模块 / …；点击任意一级切换当前编辑层级 */
function CanvasScopeAddressBar(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const scope = useScopeState(services);
  return createElement(ScopeAddressBar, {
    document: current,
    stack: scope.stack,
    onJump: (depth) => services.jumpScope(depth),
  });
}

/** 建模页工具条：撤销/重做/删除选中连线/拆分/自动微调/扩大间距/复制模块/子模块打包与解包（编译与诊断在仿真页） */
function ModelToolbar(props: { services: AppServices }): ReactElement {
  const { services } = props;
  // 订阅文档与选中态，确保按钮 disabled 随变化刷新
  const currentDocument = useCurrentDocument(services.store);
  const selection = useSelectionState();
  const scope = useScopeState(services);
  const history = services.store.getHistory();
  const canUndo = history.undo.length > 0;
  const canRedo = history.redo.length > 0;
  const canDelete = selection.selectedEdgeIds.length > 0 || selection.selectedIds.length > 0;
  const canSplitEdge = selection.selectedIds.length === 0 && selection.selectedEdgeIds.length === 1;
  const selectedBlockId = selection.selectedIds[0];
  const projection = scopeProjection(currentDocument, stackDefinitionId(scope.stack));
  const selectedBlocks = selection.selectedIds
    .map((id) => projection.blocks.find((block) => block.id === id))
    .filter((block): block is SemanticBlock => block !== undefined);
  const selectedHasLabel = selectedBlocks.some(
    (block) => block.type === 'Inport' || block.type === 'Outport',
  );
  // 未选中任何模块时也可点击，在空白位置创建空白子模块；选中接口标签时禁用
  const canPack = !selectedHasLabel && (selection.selectedIds.length === 0 || selectedBlocks.length > 0);
  const singleBlock = selection.selectedIds.length === 1 ? selectedBlocks[0] : undefined;
  const canEnter = singleBlock?.type === 'Subsystem';
  const canUnpack = canEnter;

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
        onClick: () => services.deleteSelection(),
      },
      '删除选中',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'split-edge-button',
        disabled: !canSplitEdge,
        title: '将选中信号线及同层级同源的所有连线拆分为一个局部 Goto 与各自的 From',
        onClick: () => services.splitEdge(selectionStore.getState().selectedEdgeIds[0] ?? ''),
      },
      '拆分为 Goto/From',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'auto-adjust-button',
        title: '在两格网格内微调模块纵向位置，消除连线的小弯折（一步可撤销）',
        onClick: () => services.autoAdjustCanvas(),
      },
      '自动微调',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'expand-spacing-button',
        title: '仅当模块粘连或间距不足时按间距比例扩大，并拆开剩余粘连（一步可撤销）',
        onClick: () => services.expandSpacingCanvas(),
      },
      '扩大间距',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'duplicate-button',
        disabled: !selectedBlockId,
        onClick: () => {
          services.duplicateSelection();
        },
      },
      '复制模块',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'pack-subsystem-button',
        disabled: !canPack,
        title: selectedHasLabel
          ? '输入/输出标签不能打包为子模块'
          : '将选中的模块与内部连线打包为子模块；未选中时在空白位置创建空白子模块',
        onClick: () => services.packSelection(),
      },
      '创建子模块',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'enter-subsystem-button',
        disabled: !canEnter,
        title: '进入选中的子模块内部编辑',
        onClick: () => {
          const id = selectionStore.getState().selectedIds[0];
          if (id) services.enterSubsystem(id);
        },
      },
      '进入子模块',
    ),
    createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'unpack-subsystem-button',
        disabled: !canUnpack,
        title: '解包选中的子模块，将内部块与连线还原到当前作用域',
        onClick: () => {
          const id = selectionStore.getState().selectedIds[0];
          if (id) services.unpackSubsystem(id);
        },
      },
      '解包子模块',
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

/** 仿真页「编译与诊断」面板：编译控制 + 状态/诊断计数 + 全局编译诊断列表 */
function CompileDiagnosticsPanel(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const ui = useModelUi(services);
  const compiling = ui.compile === 'compiling';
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
        diagnostic.severity === 'info' ? '提示' : diagnostic.severity === 'warning' ? '警告' : '错误',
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
    { className: 'panel compile-panel', 'data-testid': 'compile-panel' },
    createElement('h2', { className: 'panel-title' }, '编译与诊断'),
    createElement(
      'div',
      { className: 'compile-toolbar' },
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
    ),
    createElement(
      'div',
      {
        className: 'model-diagnostics',
        'data-testid': 'model-diagnostics',
        'data-compile-status': ui.compile,
      },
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
    ),
  );
}

/** 仅保留当前检查器表单声明的字段（避免被剥离的 name/definition 等触发额外属性校验） */
function pickFormFields(
  params: Record<string, unknown>,
  fields: readonly string[] | null,
): Record<string, unknown> {
  if (fields === null) return { ...params };
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in params) picked[field] = params[field];
  }
  return picked;
}

/** 接口标签检查器参数：order 归一为同向端口当前显示位次（1..N），供下拉选择 */
function portLabelInspectorParams(
  params: Record<string, unknown>,
  fields: readonly string[] | null,
  def: SubsystemDef | undefined,
  blockId: string,
  type: string,
): Record<string, unknown> {
  const picked = pickFormFields(params, fields);
  if (type !== 'Inport' && type !== 'Outport') return picked;
  const rank = portLabelRank(def, type, blockId);
  if (rank !== undefined && fields !== null && fields.includes('order')) picked.order = rank;
  return picked;
}

/** 子模块检查器「使能端口」独立段落的 DOM 引用（随 store 回写，不重建检查器） */
interface SubsystemEnableFields {
  readonly defId: string;
  readonly section: HTMLElement;
  readonly checkbox: HTMLInputElement;
  readonly select: HTMLSelectElement;
  readonly configRow: HTMLElement;
}

function syncSubsystemEnableFields(
  fields: SubsystemEnableFields | null,
  enable: SubsystemEnableConfig | undefined,
): void {
  if (!fields) return;
  const active = enable !== undefined;
  fields.checkbox.checked = active;
  fields.configRow.hidden = !active;
  fields.select.value = normalizeStatesWhenEnabling(enable?.statesWhenEnabling);
}

interface SubsystemDefinitionFields {
  readonly defId: string;
  readonly section: HTMLDivElement;
  readonly nameText: HTMLSpanElement;
  readonly input: HTMLInputElement;
}

/** 同步定义名称只读文本与定义 ID 输入框（仅非编辑态回写，避免打断输入） */
function syncSubsystemDefinitionFields(
  fields: SubsystemDefinitionFields | null,
  name: string,
  defId: string,
): void {
  if (!fields || fields.defId !== defId) return;
  fields.nameText.textContent = name || `未命名（默认 ${defId}）`;
  if (fields.input.ownerDocument.activeElement === fields.input) return;
  fields.input.value = defId;
}

/** 构造「子模块定义」区：定义名称只读文本；定义 ID 可编辑（失焦/回车提交、Esc 还原） */
function createSubsystemDefinitionSection(
  doc: Document,
  defId: string,
  name: string,
  getDocument: () => ModelDocument,
  onIdChange: (next: string) => void,
): SubsystemDefinitionFields {
  const section = doc.createElement('div');
  section.setAttribute('data-testid', 'subsystem-definition');
  section.style.cssText =
    'flex:0 0 auto;border-top:1px solid #dce3ef;padding:8px 10px;display:flex;flex-direction:column;gap:4px;';

  const title = doc.createElement('h3');
  title.className = 'match-panel-title';
  title.textContent = '子模块定义';
  section.appendChild(title);

  const nameRow = doc.createElement('div');
  nameRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:#7d8fb3;';
  nameRow.appendChild(doc.createTextNode('定义名称'));
  const nameText = doc.createElement('span');
  nameText.setAttribute('data-testid', 'subsystem-definition-name');
  nameText.style.cssText = 'font-size:12px;font-weight:650;color:#2b3a55;';
  nameText.textContent = name || `未命名（默认 ${defId}）`;
  nameRow.appendChild(nameText);
  section.appendChild(nameRow);

  const idRow = doc.createElement('label');
  idRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:11px;color:#7d8fb3;';
  idRow.appendChild(doc.createTextNode('定义 ID'));
  const input = doc.createElement('input');
  input.type = 'text';
  input.setAttribute('data-testid', 'subsystem-definition-id');
  input.setAttribute('aria-label', '子模块定义 ID');
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.style.cssText =
    'flex:1;min-width:0;padding:5px 7px;border:1px solid #dce3ef;border-radius:5px;font-size:12px;font-family:inherit;';
  input.value = defId;
  idRow.appendChild(input);
  section.appendChild(idRow);

  const error = doc.createElement('div');
  error.setAttribute('data-testid', 'subsystem-definition-id-error');
  error.setAttribute('role', 'alert');
  error.style.cssText = 'font-size:11px;color:#c2482c;';
  error.hidden = true;
  section.appendChild(error);

  let suppressBlur = false;
  const commit = (): void => {
    const check = validateSubsystemDefinitionId(getDocument(), defId, input.value);
    if (!check.ok || check.name === undefined) {
      error.textContent = check.message ?? '定义 ID 无效';
      error.hidden = false;
      input.value = defId;
      return;
    }
    error.hidden = true;
    error.textContent = '';
    if (check.name !== defId) onIdChange(check.name);
    else input.value = defId;
  };
  input.addEventListener('blur', () => {
    if (suppressBlur) {
      suppressBlur = false;
      return;
    }
    commit();
  });
  input.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      suppressBlur = true;
      commit();
      input.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      suppressBlur = true;
      error.hidden = true;
      error.textContent = '';
      input.value = defId;
      input.blur();
    }
  });
  return { defId, section, nameText, input };
}

/** 构造「使能端口」复选框 + 「禁用→使能时状态」下拉的独立 section */
function createSubsystemEnableSection(
  doc: Document,
  defId: string,
  enable: SubsystemEnableConfig | undefined,
  getEnable: () => SubsystemEnableConfig | undefined,
  onEnableChange: (next: SubsystemEnableConfig | undefined) => void,
): SubsystemEnableFields {
  const section = doc.createElement('section');
  section.setAttribute('data-testid', 'subsystem-enable-section');
  section.style.cssText = 'flex:0 0 auto;border-top:1px solid #dce3ef;padding:8px 10px;';

  const title = doc.createElement('h3');
  title.className = 'match-panel-title';
  title.textContent = '使能端口';
  section.appendChild(title);

  const checkLabel = doc.createElement('label');
  checkLabel.style.cssText =
    'display:flex;align-items:center;gap:6px;margin:0 0 6px;font-size:11px;color:#33415c;cursor:pointer;';
  const checkbox = doc.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.setAttribute('data-testid', 'subsystem-enable-checkbox');
  checkbox.style.cssText = 'width:auto;padding:0;margin:0;vertical-align:middle;';
  checkLabel.appendChild(checkbox);
  checkLabel.appendChild(doc.createTextNode('启用使能端口（默认禁止）'));
  section.appendChild(checkLabel);

  const configRow = doc.createElement('div');
  configRow.setAttribute('data-testid', 'subsystem-enable-config');
  configRow.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
  const selectLabel = doc.createElement('label');
  selectLabel.textContent = '禁用→使能时状态';
  selectLabel.style.cssText = 'margin:0 0 2px;font-size:11px;color:#7d8fb3;';
  const select = doc.createElement('select');
  select.setAttribute('data-testid', 'subsystem-enable-states');
  select.style.cssText =
    'width:100%;padding:5px 7px;border:1px solid #dce3ef;border-radius:5px;font-size:12px;font-family:inherit;';
  for (const [value, text] of [
    ['hold', '保持（hold，默认）'],
    ['reset', '复位（reset）'],
  ] as const) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = text;
    select.appendChild(option);
  }
  configRow.appendChild(selectLabel);
  configRow.appendChild(select);
  section.appendChild(configRow);

  const fields: SubsystemEnableFields = { defId, section, checkbox, select, configRow };
  syncSubsystemEnableFields(fields, enable);
  checkbox.addEventListener('change', () => {
    const current = getEnable();
    onEnableChange(
      checkbox.checked
        ? {
            ...(current ?? {}),
            statesWhenEnabling: normalizeStatesWhenEnabling(current?.statesWhenEnabling),
          }
        : undefined,
    );
  });
  select.addEventListener('change', () => {
    const current = getEnable();
    onEnableChange({
      ...(current ?? {}),
      statesWhenEnabling: normalizeStatesWhenEnabling(select.value),
    });
  });
  return fields;
}

/** 选中块 → 检查器；诊断激活时只做字段/字符高亮，不重建检查器 */
function InspectorHost(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const scope = useScopeState(services);
  const selected = useSelectedIds();
  const activeDiagnostic = useSyncExternalStore(
    services.modelUi.subscribe,
    () => services.modelUi.getState().activeDiagnostic,
  );
  const outerRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const enableFieldsRef = useRef<SubsystemEnableFields | null>(null);
  const definitionNameFieldsRef = useRef<SubsystemDefinitionFields | null>(null);
  /** 当前检查器表单可见字段；null 表示使用完整 schema 参数 */
  const formFieldsRef = useRef<readonly string[] | null>(null);
  const blockId = selected[0];
  const defId = stackDefinitionId(scope.stack);
  const projection = scopeProjection(current, defId);
  const block = blockId
    ? projection.blocks.find((item) => item.id === blockId)
    : undefined;
  const spec = block ? services.registry.get(String(block.type)) : undefined;
  const isSubsystemBlock = block?.type === 'Subsystem';
  const isGotoBlock = block?.type === 'Goto';
  const gotoTag =
    isGotoBlock && typeof (block?.params as Record<string, unknown> | undefined)?.tag === 'string'
      ? String((block?.params as Record<string, unknown>).tag)
      : '';
  const subsystemDefinitionId = isSubsystemBlock && block
    ? (() => {
        const raw = (block.params as Record<string, unknown> | undefined)?.definition;
        return typeof raw === 'string' ? raw : undefined;
      })()
    : undefined;
  const subsystemDeclarations = subsystemDefinitionId
    ? current.semantic.subsystems?.[subsystemDefinitionId]?.parameters
    : undefined;
  const subsystemParamSchema = isSubsystemBlock
    ? subsystemParameterValuesSchema(subsystemDeclarations, current.semantic.config)
    : undefined;
  const subsystemParamsKey = isSubsystemBlock
    ? subsystemParametersSignature(subsystemDeclarations)
    : '';
  const viewNode = blockId
    ? projection.view?.nodes?.find((node) => node.id === blockId)
    : undefined;
  const label = viewNode?.label ?? '';
  const portLabelsVisible = block
    ? typeof viewNode?.portLabelsVisible === 'boolean'
      ? viewNode.portLabelsVisible
      : defaultPortLabelsVisible(String(block.type), spec)
    : true;
  const appearance = viewNode?.appearance;
  const defaultAppearance = block ? defaultNodeAppearance(String(block.type)) : undefined;
  const latest = useRef<{
    params: Record<string, unknown>;
    label: string;
    gotoTag: string;
    hasBlock: boolean;
    appearance: typeof appearance;
  }>({
    params: {},
    label: '',
    gotoTag: '',
    hasBlock: false,
    appearance: undefined,
  });
  latest.current = {
    params: block?.params ?? {},
    label,
    gotoTag,
    hasBlock: block !== undefined,
    appearance,
  };
  /** 单选 Goto/From/SignalWrite/SignalRead 时收集匹配项；文档或作用域变化自动刷新 */
  const matchGroup = useMemo(() => {
    const matchKind = block ? matchBlockTypeOf(String(block.type)) : undefined;
    return matchKind && blockId
      ? collectMatchRefs(current, { kind: matchKind, blockId, stack: scope.stack })
      : undefined;
  }, [current, blockId, defId, scope.stack]);
  const matchPanel =
    selected.length === 1 && matchGroup
      ? createElement(
          'section',
          { className: 'match-panel', 'data-testid': 'match-panel' },
          createElement(
            'h3',
            { className: 'match-panel-title', 'data-testid': 'match-panel-title' },
            `${matchGroup.title} (${matchGroup.items.length})`,
          ),
          matchGroup.items.length === 0
            ? createElement(
                'div',
                { className: 'match-panel-empty', 'data-testid': 'match-panel-empty' },
                '无匹配项',
              )
            : createElement(
                'div',
                { className: 'match-panel-list' },
                ...matchGroup.items.map((item, index) =>
                  createElement(
                    'button',
                    {
                      key: `${item.blockId}-${String(index)}`,
                      type: 'button',
                      className: 'match-item',
                      'data-testid': 'match-item',
                      'data-target-block-id': item.blockId,
                      onClick: () => services.jumpToMatch(item),
                    },
                    createElement('span', { className: 'match-item-id' }, item.blockId),
                    createElement(
                      'span',
                      { className: 'match-item-scope' },
                      scopeCrumbs(current, item.stack)
                        .map((crumb) => crumb.label)
                        .join(' / '),
                    ),
                  ),
                ),
              ),
        )
      : null;

  // 仅在 services / blockId / spec 变化时创建或销毁检查器
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    const snapshot = latest.current;
    if (!snapshot.hasBlock || !spec || !blockId) {
      host.setAttribute('data-empty', 'true');
      outerRef.current?.setAttribute('data-empty', 'true');
      return;
    }
    host.removeAttribute('data-empty');
    outerRef.current?.removeAttribute('data-empty');
    const scopeField = defId !== undefined ? { scope: defId } : {};
    // 接口标签：name 作为普通表单字段放入「输入/输出标签参数」，但提交仍走专用原子命令
    // （重命名同步更新父级连线、重名校验提示）；Inport 另保留 dtype（Outport 类型由上游推断故无该字段），
    // 两者均提供 order 设置项以控制子模块封装上显示端口的排序；
    // Subsystem 的 definition 是内部引用，不暴露为可编辑设置。
    const isLabelBlock = block?.type === 'Inport' || block?.type === 'Outport';
    const isSubsystemBlock = block?.type === 'Subsystem';
    const isGotoBlock = block?.type === 'Goto';
    const labelProperties: Record<string, JsonSchema> =
      isLabelBlock && spec?.params.properties?.name !== undefined
        ? { name: spec.params.properties.name }
        : {};
    if (block?.type === 'Inport' && spec?.params.properties?.dtype !== undefined) {
      labelProperties.dtype = spec.params.properties.dtype;
    }
    if (isLabelBlock && spec?.params.properties?.order !== undefined && block) {
      const def = defId !== undefined ? current.semantic.subsystems?.[defId] : undefined;
      const count = def?.blocks.filter((item) => item.type === block.type).length ?? 0;
      const rank = portLabelRank(def, block.type === 'Inport' ? 'Inport' : 'Outport', blockId);
      // 下拉选项为当前同向端口的 1..N 位次（rjsf 由 enum 渲染 <select>）；
      // default 取当前位次，仅为消除 rjsf 的空占位项，初始值仍来自权威参数
      labelProperties.order =
        count > 0
          ? {
              ...spec.params.properties.order,
              enum: Array.from({ length: count }, (_, index) => index + 1),
              ...(rank !== undefined ? { default: rank } : {}),
            }
          : spec.params.properties.order;
    }
    const subsystemProperties: Record<string, JsonSchema> =
      isSubsystemBlock && subsystemParamSchema !== undefined
        ? { parameterValues: subsystemParamSchema }
        : {};
    const inspectorProperties: Record<string, JsonSchema> | undefined = isLabelBlock
      ? labelProperties
      : isSubsystemBlock
        ? subsystemProperties
        : undefined;
    const inspectorSpec =
      (isLabelBlock || isSubsystemBlock) && spec
        ? {
            ...spec,
            params: {
              ...spec.params,
              properties: inspectorProperties ?? {},
              required: [],
            },
          }
        : spec;
    if (!inspectorSpec) return;
    formFieldsRef.current = (isLabelBlock || isSubsystemBlock)
      ? Object.keys(inspectorSpec.params.properties ?? {})
      : null;
    const initialParams = isSubsystemBlock
      ? subsystemInspectorParams({ ...snapshot.params }, subsystemDeclarations)
      : portLabelInspectorParams(
          { ...snapshot.params },
          formFieldsRef.current,
          isLabelBlock && defId !== undefined ? current.semantic.subsystems?.[defId] : undefined,
          blockId,
          String(block?.type ?? ''),
        );
    /** 检查器权威请求：语法检查 / 外部脚本文件读取；失败抛出带 body.error 的 Error */
    const inspectorApiFetch = async <T>(url: string, init?: RequestInit): Promise<T> => {
      const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
      if (typeof fetchFn !== 'function') throw new Error('当前环境不支持检查器请求');
      const response = await fetchFn(url, init);
      if (!response.ok) {
        let detail = '';
        try {
          const payload = (await response.json()) as { error?: unknown };
          if (typeof payload?.error === 'string') detail = payload.error;
        } catch {
          // 忽略响应体解析失败
        }
        throw new Error(`HTTP ${String(response.status)}${detail ? `：${detail}` : ''}`);
      }
      return (await response.json()) as T;
    };
    const inspector = createInspector({
      spec: inspectorSpec,
      blockId,
      params: initialParams,
      adapter: services.adapter,
      dispatch: (cmd: Command) => {
        if (isLabelBlock && cmd.kind === 'set-param' && block) {
          const payload = (cmd.payload ?? {}) as Record<string, unknown>;
          const params = (payload.params ?? {}) as Record<string, unknown>;
          const type = block.type === 'Inport' ? 'Inport' : 'Outport';
          const def = defId !== undefined
            ? services.store.getDocument().semantic.subsystems?.[defId]
            : undefined;
          const nextName = typeof params.name === 'string' ? params.name : undefined;
          const currentName = String(latest.current.params.name ?? '');
          if (nextName !== undefined && nextName !== currentName) {
            const ok = services.renamePortLabel(blockId, nextName);
            const rest = { ...params };
            delete rest.name;
            delete rest.order;
            if (Object.keys(rest).length > 0) {
              services.store.dispatch({
                ...cmd,
                payload: { blockId, params: rest },
                ...scopeField,
              });
            }
            // 非法/重名未改 store，或仅去掉首尾空白后与原值相同：回写权威参数，避免表单停留在非法值
            if (!ok || nextName.trim() === currentName) {
              const authoritative = portLabelInspectorParams(
                { ...latest.current.params },
                formFieldsRef.current,
                def,
                blockId,
                type,
              );
              // 直接回写 paramPanel，绕过 Inspector 层的 lastParams 同值去重（store 未变）
              queueMicrotask(() => services.holder.inspector?.paramPanel.setParams(authoritative));
            }
            return;
          }
          // 端口排序：选择目标位次后按插入排序顺移同向端口，一条命令完成、一步撤销
          const nextOrder = typeof params.order === 'number' ? params.order : undefined;
          const currentRank = portLabelRank(def, type, blockId);
          if (
            nextOrder !== undefined &&
            currentRank !== undefined &&
            nextOrder !== currentRank &&
            defId !== undefined
          ) {
            const updates = reorderPortLabels(def, type, blockId, nextOrder);
            if (updates.length > 0) {
              services.store.dispatch({
                kind: 'set-port-order',
                target: 'semantic',
                scope: defId,
                payload: { definitionId: defId, updates },
              });
            }
            return;
          }
        }
        // Goto 的 tag 改名需弹窗询问是否同步所有匹配 From；字段仍留在参数表单内，
        // 这里仅拦截提交并走原子 set-goto-tag 命令，取消/空值时回写权威参数
        if (isGotoBlock && cmd.kind === 'set-param') {
          const payload = (cmd.payload ?? {}) as Record<string, unknown>;
          const params = (payload.params ?? {}) as Record<string, unknown>;
          const nextTag = typeof params.tag === 'string' ? params.tag : undefined;
          if (nextTag !== undefined && nextTag !== latest.current.gotoTag) {
            const oldTag = latest.current.gotoTag;
            const trimmed = nextTag.trim();
            const restore = (): void => {
              queueMicrotask(() =>
                services.holder.inspector?.paramPanel.setParams({ ...latest.current.params }),
              );
            };
            if (trimmed === '' || trimmed === oldTag || gotoRenameStore.getState().request) {
              restore();
              return;
            }
            const matches = findMatchingFroms(services.store.getDocument(), defId, blockId);
            gotoRenameStore.getState().open({
              blockId,
              ...(defId !== undefined ? { scopeId: defId } : {}),
              oldTag,
              newTag: trimmed,
              matchingFromCount: matches.length,
              onResolve: (syncFroms) => {
                if (syncFroms === undefined) {
                  restore();
                  return;
                }
                services.store.dispatch({
                  kind: 'set-goto-tag',
                  target: 'semantic',
                  payload: { blockId, tag: trimmed, syncFroms },
                  ...scopeField,
                });
              },
            });
            return;
          }
        }
        // 检查器位于子模块定义作用域时必须携带 scope，否则 set-param 找不到定义内块
        services.store.dispatch({ ...cmd, ...scopeField });
      },
      document: services.document,
      ...(isGotoBlock ? { commitOnBlurFields: { tag: 'goto-tag-input' } } : {}),
      label: snapshot.label,
      onLabelChange: (value: string) => {
        services.store.dispatch({
          kind: 'set-label',
          target: 'view',
          payload: { id: blockId, label: value },
          ...scopeField,
        });
      },
      portLabelsVisible,
      onPortLabelsChange: (visible: boolean) => {
        services.store.dispatch({
          kind: 'set-port-labels',
          target: 'view',
          payload: { id: blockId, visible },
          ...scopeField,
        });
      },
      ...(snapshot.appearance !== undefined ? { appearance: snapshot.appearance } : {}),
      ...(defaultAppearance !== undefined ? { defaultAppearance } : {}),
      onAppearanceChange: (next) => {
        services.store.dispatch({
          kind: 'set-appearance',
          target: 'view',
          payload: { id: blockId, appearance: next ?? null },
          ...scopeField,
        });
      },
      diagnostics: {
        checkSyntax: async (request) => {
          const doc = services.store.getDocument();
          const parameterNames = Array.from(new Set([
            ...Object.keys(doc.semantic.parameters ?? {}),
            ...(defId !== undefined
              ? Object.keys(doc.semantic.subsystems?.[defId]?.parameters ?? {})
              : []),
          ]));
          const payload = await inspectorApiFetch<{ ok: boolean; diagnostics?: Diagnostic[] }>(
            '/api/check-syntax',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                body: request.body,
                ...(request.language !== undefined ? { language: request.language } : {}),
                parameterNames,
              }),
            },
          );
          return {
            ok: payload.ok === true,
            diagnostics: Array.isArray(payload.diagnostics) ? payload.diagnostics : [],
          };
        },
      },
      loadScriptFile: async (path) => {
        const payload = await inspectorApiFetch<{ path?: string; content?: string }>(
          `/api/script-file?path=${encodeURIComponent(path)}`,
        );
        if (typeof payload.content !== 'string') throw new Error('响应未包含脚本内容');
        return { path: typeof payload.path === 'string' ? payload.path : path, content: payload.content };
      },
    });
    if (isSubsystemBlock) {
      const doc = services.document;
      if (subsystemDefinitionId && current.semantic.subsystems?.[subsystemDefinitionId]) {
        const defId = subsystemDefinitionId;
        const defName = current.semantic.subsystems[defId]?.name ?? '';
        definitionNameFieldsRef.current = createSubsystemDefinitionSection(
          doc,
          defId,
          defName,
          () => services.store.getDocument(),
          (nextId) => {
            services.store.dispatch({
              kind: 'rename-subsystem-definition',
              target: 'both',
              scope: defId,
              payload: { nextDefinitionId: nextId },
            });
            // 导航栈是当前 UI 状态（不写文档），级联同步其中的定义 ID
            const stack = services.navigation.getState().stack;
            if (stack.some((frame) => frame.definitionId === defId)) {
              services.navigation.getState().setStack(
                stack.map((frame) =>
                  frame.definitionId === defId ? { ...frame, definitionId: nextId } : frame,
                ),
              );
            }
          },
        );
        inspector.appendBeforeAppearance(definitionNameFieldsRef.current.section);
      }
      if (subsystemDefinitionId && current.semantic.subsystems?.[subsystemDefinitionId]) {
        const defId = subsystemDefinitionId;
        const getEnable = (): SubsystemEnableConfig | undefined =>
          subsystemEnableOf(services.store.getDocument().semantic.subsystems?.[defId]);
        enableFieldsRef.current = createSubsystemEnableSection(
          doc,
          defId,
          getEnable(),
          getEnable,
          (next) => services.store.dispatch(subsystemEnableCommand(defId, next)),
        );
        inspector.appendBeforeAppearance(enableFieldsRef.current.section);
      }
    }
    host.appendChild(inspector.element);
    services.holder.inspector = inspector;
    return () => {
      enableFieldsRef.current = null;
      definitionNameFieldsRef.current = null;
      const pendingRequest = gotoRenameStore.getState().request;
      if (pendingRequest?.blockId === blockId) {
        gotoRenameStore.getState().close();
        pendingRequest.onResolve(undefined);
      }
      if (services.holder.inspector === inspector) services.holder.inspector = undefined;
      inspector.dispose();
    };
  }, [services, blockId, spec, defId, subsystemDefinitionId, subsystemParamsKey]);

  // 外部回写参数：同值 no-op，不重建、不失焦
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !block) return;
    const nextParams = isSubsystemBlock
      ? subsystemInspectorParams(block.params, subsystemDeclarations)
      : portLabelInspectorParams(
          block.params,
          formFieldsRef.current,
          defId !== undefined ? current.semantic.subsystems?.[defId] : undefined,
          blockId,
          String(block.type),
        );
    inspector.setParams(nextParams);
  }, [services, block, blockId, subsystemParamsKey]);

  // 外部回写显示名称
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !blockId) return;
    inspector.setLabel(label);
  }, [services, blockId, label]);

  // 外部回写端口标签可见性（撤销/重做或切换模块）
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !blockId) return;
    inspector.setPortLabelsVisible(portLabelsVisible);
  }, [services, blockId, portLabelsVisible]);

  // 外部回写模块外观颜色（撤销/重做或切换模块）
  useEffect(() => {
    const inspector = services.holder.inspector;
    if (!inspector || !blockId) return;
    inspector.setAppearance(appearance);
  }, [services, blockId, appearance]);

  // 外部回写子模块定义名称与使能开关（撤销/重做/局部参数页改名/加载文档）
  useEffect(() => {
    const defNameFields = definitionNameFieldsRef.current;
    if (!defNameFields || !subsystemDefinitionId || defNameFields.defId !== subsystemDefinitionId) return;
    syncSubsystemDefinitionFields(
      defNameFields,
      current.semantic.subsystems?.[subsystemDefinitionId]?.name ?? '',
      subsystemDefinitionId,
    );
    const fields = enableFieldsRef.current;
    if (!fields || fields.defId !== subsystemDefinitionId) return;
    syncSubsystemEnableFields(
      fields,
      subsystemEnableOf(current.semantic.subsystems?.[subsystemDefinitionId]),
    );
  }, [current, subsystemDefinitionId]);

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

  return createElement(
    'div',
    {
      ref: outerRef,
      className: 'inspector-host',
      'data-testid': 'inspector-host',
    },
    // 原生检查器 DOM 挂在内层容器，外层保留布局与 data-empty 语义，其后追加匹配面板
    createElement('div', { ref: hostRef, className: 'inspector-native-host' }),
    matchPanel,
  );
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

/** 文件菜单：加载 / 保存 / 另存为工程，统一收口工程文件操作 */
function FileMenu(props: {
  services: AppServices;
  onSaveAs: () => void;
}): ReactElement {
  const { services, onSaveAs } = props;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const view =
      services.document.defaultView ??
      (typeof window !== 'undefined' ? window : undefined);
    if (!view) return;
    const onPointerDown = (event: Event): void => {
      const container = rootRef.current;
      const target = event.target as Node | null;
      if (container && target && container.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    view.addEventListener('pointerdown', onPointerDown);
    view.addEventListener('keydown', onKeyDown);
    return () => {
      view.removeEventListener('pointerdown', onPointerDown);
      view.removeEventListener('keydown', onKeyDown);
    };
  }, [open, services.document]);

  const run = (action: () => void): void => {
    setOpen(false);
    action();
  };

  return createElement(
    'div',
    { className: 'file-menu', ref: rootRef, 'data-testid': 'file-menu' },
    createElement(
      'button',
      {
        type: 'button',
        className: 'file-menu-trigger',
        'data-testid': 'file-menu-button',
        'aria-haspopup': 'menu',
        'aria-expanded': String(open),
        title: '工程文件操作',
        onClick: () => setOpen((value) => !value),
      },
      '文件',
    ),
    open
      ? createElement(
          'div',
          { className: 'file-menu-list', role: 'menu', 'data-testid': 'file-menu-list' },
          createElement(
            'div',
            { className: 'file-menu-caption', 'data-testid': 'file-menu-caption' },
            `当前文件：${services.getProjectFilename()}`,
          ),
          createElement(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'file-menu-item',
              'data-testid': 'new-project-button',
              title: '新建空白工程',
              onClick: () => run(() => services.newProject()),
            },
            '新建工程',
          ),
          createElement(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'file-menu-item',
              'data-testid': 'load-project-button',
              title: '从本地 .odem / .json 文件加载工程',
              onClick: () =>
                run(() => {
                  if (services.supportsSystemFileDialog()) void services.openProjectFile();
                  else fileInputRef.current?.click();
                }),
            },
            '加载工程',
          ),
          createElement(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'file-menu-item',
              'data-testid': 'save-project-button',
              title: '保存工程：已关联文件直接覆盖，新建工程调用系统另存为',
              onClick: () => run(() => void services.saveProject()),
            },
            '保存工程',
          ),
          createElement(
            'button',
            {
              type: 'button',
              role: 'menuitem',
              className: 'file-menu-item',
              'data-testid': 'save-as-project-button',
              title: '通过系统另存为窗口指定目标文件',
              onClick: () =>
                run(() => {
                  if (services.supportsSystemFileDialog()) void services.saveProjectAsFile();
                  else onSaveAs();
                }),
            },
            '另存为工程',
          ),
        )
      : null,
    createElement('input', {
      ref: fileInputRef,
      type: 'file',
      accept: '.odem,.json,text/plain,application/json',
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
  );
}

/** Goto 改名确认弹窗：询问是否同步修改所有匹配的 From */
function GotoRenameDialog(): ReactElement | null {
  const request = useSyncExternalStore(
    gotoRenameStore.subscribe,
    () => gotoRenameStore.getState().request,
  );
  if (!request) return null;
  const resolve = (syncFroms: boolean | undefined): void => {
    gotoRenameStore.getState().close();
    request.onResolve(syncFroms);
  };
  return createElement(
    'div',
    {
      className: 'save-as-overlay',
      'data-testid': 'goto-rename-overlay',
      onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
        if (event.target === event.currentTarget) resolve(undefined);
      },
    },
    createElement(
      'div',
      {
        className: 'save-as-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '是否同步修改所有匹配的from',
        'data-testid': 'goto-rename-dialog',
        onKeyDown: (event: { key: string; preventDefault(): void }) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            resolve(undefined);
          }
        },
      },
      createElement('h2', { className: 'save-as-title' }, '是否同步修改所有匹配的from'),
      createElement(
        'p',
        { className: 'save-as-label', 'data-testid': 'goto-rename-detail' },
        `Goto 标签「${request.oldTag}」→「${request.newTag}」，匹配 ${request.matchingFromCount} 个 From。`,
      ),
      createElement(
        'div',
        { className: 'save-as-actions' },
        createElement(
          'button',
          {
            type: 'button',
            className: 'save-as-cancel',
            'data-testid': 'goto-rename-cancel-button',
            onClick: () => resolve(undefined),
          },
          '取消',
        ),
        createElement(
          'button',
          {
            type: 'button',
            className: 'save-as-cancel',
            'data-testid': 'goto-rename-no-button',
            onClick: () => resolve(false),
          },
          '否（仅修改 Goto）',
        ),
        createElement(
          'button',
          {
            type: 'button',
            className: 'save-as-confirm',
            'data-testid': 'goto-rename-yes-button',
            onClick: () => resolve(true),
          },
          '是（同步修改 From）',
        ),
      ),
    ),
  );
}

/** 另存为对话框：输入目标文件名（可省略 .odem / .json），确认后下载并切换当前工程文件名 */
function SaveAsDialog(props: {
  initialFilename: string;
  onConfirm: (filename: string) => void;
  onCancel: () => void;
}): ReactElement {
  const { initialFilename, onConfirm, onCancel } = props;
  const [value, setValue] = useState(initialFilename);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  const submit = (): void => {
    if (value.trim() === '') return;
    onConfirm(value);
  };
  return createElement(
    'div',
    {
      className: 'save-as-overlay',
      'data-testid': 'save-as-overlay',
      onMouseDown: (event: { target: unknown; currentTarget: unknown }) => {
        if (event.target === event.currentTarget) onCancel();
      },
    },
    createElement(
      'div',
      {
        className: 'save-as-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '另存为工程',
        'data-testid': 'save-as-dialog',
        onKeyDown: (event: { key: string; preventDefault(): void }) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          } else if (event.key === 'Enter') {
            event.preventDefault();
            submit();
          }
        },
      },
      createElement('h2', { className: 'save-as-title' }, '另存为工程'),
      createElement(
        'label',
        { className: 'save-as-label', htmlFor: 'save-as-filename' },
        '文件名（可省略 .odem / .json 后缀）',
      ),
      createElement('input', {
        id: 'save-as-filename',
        ref: inputRef,
        type: 'text',
        className: 'save-as-input',
        'data-testid': 'save-as-filename-input',
        value,
        onChange: (event: ReactChangeEvent<HTMLInputElement>) => setValue(event.target.value),
      }),
      createElement(
        'div',
        { className: 'save-as-actions' },
        createElement(
          'button',
          {
            type: 'button',
            className: 'save-as-cancel',
            'data-testid': 'save-as-cancel-button',
            onClick: onCancel,
          },
          '取消',
        ),
        createElement(
          'button',
          {
            type: 'button',
            className: 'save-as-confirm',
            'data-testid': 'save-as-confirm-button',
            onClick: submit,
          },
          '保存',
        ),
      ),
    ),
  );
}

/** 页头：三个页面各自有独立 URL，切换不重建服务对象 */
function AppHeader(props: {
  services: AppServices;
  route: PageRoute;
  current: ModelDocument;
  typeCount: number;
  onSaveAs: () => void;
}): ReactElement {
  const { services, route, current, typeCount, onSaveAs } = props;
  const activePrimary = primaryRouteOf(route);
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
            ...(activePrimary === link.id ? { 'aria-current': 'page' } : {}),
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
    createElement(FileMenu, { services, onSaveAs }),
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
        title: '建立与后端求解运行时的 WebSocket 连接，用于编译、运行和接收示波器帧数据',
        onClick: () => services.controller.connect(),
      },
      '连接运行时',
    ),
  );
}

/** 建模页侧栏尺寸约束（px）：支持折叠与拖拽调宽 */
const MODEL_LEFT_DEFAULT_WIDTH = 220;
const MODEL_LEFT_MIN_WIDTH = 160;
const MODEL_LEFT_MAX_WIDTH = 480;
const MODEL_RIGHT_DEFAULT_WIDTH = 300;
const MODEL_RIGHT_MIN_WIDTH = 220;
const MODEL_RIGHT_MAX_WIDTH = 1200;

/** 建模页：块库 / 受控画布（工具条 + 悬浮提示 + 诊断） / 检查器 */
function ModelPage(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const scope = useScopeState(services);
  const selected = useSelectedIds();
  const inSubsystemScope = scope.stack.length > 0;
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftWidth, setLeftWidth] = useState(MODEL_LEFT_DEFAULT_WIDTH);
  const [rightWidth, setRightWidth] = useState(MODEL_RIGHT_DEFAULT_WIDTH);

  useEffect(() => {
    const view =
      services.document.defaultView ??
      (typeof window !== 'undefined' ? window : undefined);
    if (!view) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
      if (isEditableTarget(event.target)) return;
      if (!event.ctrlKey && !event.metaKey) {
        // 删除选中项：Delete / Backspace（模块连同其连线一并删除，整批一步撤销）
        if (key === 'delete' || key === 'backspace') {
          const { selectedIds, selectedEdgeIds } = selectionStore.getState();
          if (selectedIds.length === 0 && selectedEdgeIds.length === 0) return;
          event.preventDefault();
          services.deleteSelection();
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
        // 拦截浏览器默认的加入书签行为；复制全部选中模块（单块时与“复制模块”按钮等价）
        event.preventDefault();
        services.duplicateSelection();
      }
    };
    view.addEventListener('keydown', onKeyDown);
    return () => view.removeEventListener('keydown', onKeyDown);
  }, [services]);

  /** 单选可匹配块时，在当前作用域可见的匹配项上显示红框；切栈/选中变化后重设 */
  useEffect(() => {
    let ids: string[] = [];
    if (selected.length === 1) {
      const projection = scopeProjection(current, stackDefinitionId(scope.stack));
      const block = projection.blocks.find((item) => item.id === selected[0]);
      const matchKind = block ? matchBlockTypeOf(String(block.type)) : undefined;
      if (matchKind && block) {
        const group = collectMatchRefs(current, {
          kind: matchKind,
          blockId: block.id,
          stack: scope.stack,
        });
        ids = group.items
          .filter((item) => sameScopeStack(item.stack, scope.stack))
          .map((item) => item.blockId);
      }
    }
    services.adapter.setMatchHighlight?.(ids);
    return () => services.adapter.setMatchHighlight?.([]);
  }, [current, scope.stack, selected, services]);

  return createElement(
    'main',
    {
      className: 'page page-model',
      'data-testid': 'page-model',
      style: {
        gridTemplateColumns: `${String(leftCollapsed ? PANEL_RAIL_WIDTH : leftWidth)}px minmax(320px, 1fr) ${String(rightCollapsed ? PANEL_RAIL_WIDTH : rightWidth)}px`,
      },
    },
    leftCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '块库',
          expandLabel: '展开块库',
          testId: 'expand-left-panel-button',
          onExpand: () => setLeftCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column', 'data-testid': 'palette-panel' },
          createElement(
            'section',
            { className: 'panel' },
            createElement(CollapsiblePanelHead, {
              title: '块库',
              arrow: '«',
              collapseLabel: '折叠块库',
              testId: 'collapse-left-panel-button',
              onCollapse: () => setLeftCollapsed(true),
            }),
            createElement(Palette, {
              registry: services.registry,
              onAdd: services.addBlock,
              interfaceScope: inSubsystemScope,
              onAddInterface: (spec: BlockSpec) => services.addBlock(spec),
            }),
          ),
          createElement(PanelResizeHandle, {
            width: leftWidth,
            min: MODEL_LEFT_MIN_WIDTH,
            max: MODEL_LEFT_MAX_WIDTH,
            direction: 1,
            side: 'left',
            onResize: setLeftWidth,
          }),
        ),
    createElement(
      'section',
      { className: 'panel' },
      createElement('h2', { className: 'panel-title' }, '受控画布'),
      createElement(CanvasScopeAddressBar, { services }),
      createElement(ModelToolbar, { services }),
      createElement(
        'div',
        { className: 'canvas-stage' },
        createElement(CanvasHost, { services }),
        createElement(ModelNotice, { services }),
      ),
    ),
    rightCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '检查器',
          expandLabel: '展开检查器',
          testId: 'expand-right-panel-button',
          onExpand: () => setRightCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column', 'data-testid': 'inspector-panel' },
          createElement(
            'section',
            { className: 'panel' },
            createElement(CollapsiblePanelHead, {
              title: '检查器',
              arrow: '»',
              collapseLabel: '折叠检查器',
              testId: 'collapse-right-panel-button',
              onCollapse: () => setRightCollapsed(true),
            }),
            createElement(InspectorHost, { services }),
          ),
          createElement(PanelResizeHandle, {
            width: rightWidth,
            min: MODEL_RIGHT_MIN_WIDTH,
            max: MODEL_RIGHT_MAX_WIDTH,
            direction: -1,
            side: 'right',
            onResize: setRightWidth,
          }),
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
    ['自适应回退', !solverSupportsAdaptiveRollback(String(config?.solver?.type))
      ? '不适用（非自适应求解器）'
      : config?.solver?.adaptiveRollback === false
        ? '禁用（按 MaxStep 定步长推进）'
        : '启用'],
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

/** 仿真操作页：运行控制 / 编译与诊断 / 配置摘要 / 操作说明 */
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
    createElement(CompileDiagnosticsPanel, { services }),
    createElement(
      'div',
      { className: 'run-side' },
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
          createElement('li', null, '先点「编译」，确认「编译与诊断」面板无诊断错误。'),
          createElement('li', null, '设置「停止时间 t」（留空为不限），点「运行」开始仿真；「暂停 / 继续 / 单帧 / 停止」控制推进。'),
          createElement('li', null, '「设置参数」修改可调输入源，变更在帧边界生效。'),
          createElement('li', null, '切到「仿真结果」页查看示波器波形；波形保留全部数据，直到下一次运行，切换页面不丢失。'),
        ),
      ),
    ),
  );
}

/** 结果展示页侧栏宽度与约束（px）：与建模页一致支持折叠与拖拽调宽 */
const RESULTS_LEFT_DEFAULT_WIDTH = 220;
const RESULTS_LEFT_MIN_WIDTH = 160;
const RESULTS_LEFT_MAX_WIDTH = 480;
const RESULTS_RIGHT_DEFAULT_WIDTH = 280;
const RESULTS_RIGHT_MIN_WIDTH = 220;
const RESULTS_RIGHT_MAX_WIDTH = 520;

/** 结果展示页：左侧波形选择树 / 中间多绘图面板 / 右侧面板设置（两侧均可折叠、拖宽） */
function ResultsPage(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const plotServices = { scope: services.scope, plotWorkspace: services.plotWorkspace };
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [leftWidth, setLeftWidth] = useState(RESULTS_LEFT_DEFAULT_WIDTH);
  const [rightWidth, setRightWidth] = useState(RESULTS_RIGHT_DEFAULT_WIDTH);
  return createElement(
    'main',
    {
      className: 'page page-results',
      'data-testid': 'page-results',
      style: {
        gridTemplateColumns: `${String(leftCollapsed ? PANEL_RAIL_WIDTH : leftWidth)}px minmax(420px, 1fr) ${String(rightCollapsed ? PANEL_RAIL_WIDTH : rightWidth)}px`,
      },
    },
    leftCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '波形选择',
          expandLabel: '展开波形选择',
          testId: 'expand-results-left-panel-button',
          onExpand: () => setLeftCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column' },
          createElement(
            'section',
            { className: 'panel scope-sidebar' },
            createElement(CollapsiblePanelHead, {
              title: '波形选择',
              arrow: '«',
              collapseLabel: '折叠波形选择',
              testId: 'collapse-results-left-panel-button',
              onCollapse: () => setLeftCollapsed(true),
            }),
            createElement(ScopeSidebar, { services: plotServices }),
          ),
          createElement(PanelResizeHandle, {
            width: leftWidth,
            min: RESULTS_LEFT_MIN_WIDTH,
            max: RESULTS_LEFT_MAX_WIDTH,
            direction: 1,
            side: 'left',
            label: '调整波形选择宽度',
            testId: 'results-panel-resize-left',
            onResize: setLeftWidth,
          }),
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
    rightCollapsed
      ? createElement(CollapsedPanelRail, {
          label: '面板设置',
          expandLabel: '展开面板设置',
          testId: 'expand-results-right-panel-button',
          onExpand: () => setRightCollapsed(false),
        })
      : createElement(
          'div',
          { className: 'panel-column' },
          createElement(
            'section',
            { className: 'panel scope-settings' },
            createElement(CollapsiblePanelHead, {
              title: '面板设置',
              arrow: '»',
              collapseLabel: '折叠面板设置',
              testId: 'collapse-results-right-panel-button',
              onCollapse: () => setRightCollapsed(true),
            }),
            createElement(PanelSettings, { services: plotServices }),
          ),
          createElement(PanelResizeHandle, {
            width: rightWidth,
            min: RESULTS_RIGHT_MIN_WIDTH,
            max: RESULTS_RIGHT_MAX_WIDTH,
            direction: -1,
            side: 'right',
            label: '调整面板设置宽度',
            testId: 'results-panel-resize-right',
            onResize: setRightWidth,
          }),
        ),
  );
}

/** 建模分组子页标签：画布 / 全局参数 / 局部参数 / 信号表（页头不新增一级入口，子页各有独立路由） */
function ModelGroupTabs(props: { services: AppServices; route: PageRoute }): ReactElement {
  const { services, route } = props;
  return createElement(
    'nav',
    {
      className: 'app-subnav',
      'data-testid': 'model-group-nav',
      'aria-label': '建模子页',
    },
    createElement('span', { className: 'app-subnav-group' }, '建模'),
    ...MODEL_GROUP_TABS.map((tab) =>
      createElement(
        'a',
        {
          key: tab.id,
          href: tab.hash,
          className: 'app-subnav-link',
          title: tab.hint,
          'data-testid': `subnav-${tab.id}`,
          ...(route === tab.id ? { 'aria-current': 'page' } : {}),
          onClick: (event: { preventDefault(): void }) => {
            event.preventDefault();
            services.route.set(tab.id);
          },
        },
        tab.label,
      ),
    ),
  );
}

/** 应用外壳：页头 + 建模分组子页标签（仅建模分组页面）+ 当前路由对应的唯一页面 */
export function AppView(props: { services: AppServices }): ReactElement {
  const { services } = props;
  const current = useCurrentDocument(services.store);
  const items = createPaletteItems(services.registry);
  const needsCompile = useSyncExternalStore(services.store.subscribe, services.store.needsCompile);
  const route = useRoute(services);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const libraryPageProps: LibraryPageProps = {
    listAssets: services.listLibraryAssets,
    getAsset: services.getLibraryAsset,
    createAsset: services.createLibraryAsset,
    updateAsset: services.updateLibraryAsset,
    deleteAsset: services.deleteLibraryAsset,
    placeSubsystem: services.placeLibraryAsset,
    loadTemplate: services.loadTemplateAsset,
    saveSelectionAsAsset: services.saveSelectionAsAsset,
  };
  return createElement(
    'div',
    {
      className: 'app-shell',
      'data-testid': 'app-root',
      'data-page': route,
      'data-needs-compile': String(needsCompile),
    },
    createElement(AppHeader, {
      services,
      route,
      current,
      typeCount: items.length,
      onSaveAs: () => setSaveAsOpen(true),
    }),
    isModelGroupRoute(route)
      ? createElement(ModelGroupTabs, { services, route })
      : null,
    route === 'model'
      ? createElement(ModelPage, { services })
      : route === 'library'
        ? createElement(LibraryPage, libraryPageProps)
        : route === 'params'
          ? createElement(ParamsPage, { store: services.store })
          : route === 'local-params'
            ? createElement(LocalParamsPage, {
                store: services.store,
                navigation: services.navigation,
              })
            : route === 'signals'
              ? createElement(SignalsPage, { store: services.store })
              : route === 'run'
                ? createElement(RunPage, { services, current })
                : route === 'codegen'
                  ? createElement(CodegenPage, { services })
                  : createElement(ResultsPage, { services }),
    saveAsOpen
      ? createElement(SaveAsDialog, {
          initialFilename: services.getProjectFilename(),
          onConfirm: (filename: string) => {
            if (services.saveProjectAs(filename)) setSaveAsOpen(false);
          },
          onCancel: () => setSaveAsOpen(false),
        })
      : null,
    createElement(GotoRenameDialog, null),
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

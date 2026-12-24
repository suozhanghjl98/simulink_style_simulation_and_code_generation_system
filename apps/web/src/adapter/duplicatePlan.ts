/**
 * 批量复制计划（纯函数，供 toolbar/快捷键复制、右键拖动复制与 foldEvent 共用）。
 *
 * 约束：
 * - 新块 ID 全局唯一（扫描根 + 全部子模块定义 + 各作用域视图节点），沿用 `${type}-${n}` 规则；
 * - 新连线 ID 全局唯一（扫描全部作用域 lines 与 view.edges），沿用 `line-${n}` 规则；
 * - 单块复制时与原 `duplicateBlock` 行为逐字段一致：落点 = 原块右侧一格处的最近空闲网格位；
 * - 多块复制保持相对位置：以整体包围盒在右侧寻找空闲落点，整体平移；
 * - 显式 delta（右键拖动复制）直接整体偏移，不做空闲位搜索（可行性由调用方校验）；
 * - 仅复制选中块之间的内部连线（端点重映射到新块），与未选中块的外部连线不复制；
 * - 深拷贝 params 与视图属性（label 中旧 id 替换为新 id）；
 * - 复制计划只描述数据，不读写任何 store / 画布状态；Subsystem 的定义树深拷贝由
 *   `duplicate-blocks` 命令 recipe 复用 `cloneDefinitionTree` 完成。
 */
import type {
  BlockRegistry,
  CanvasNode,
  ModelDocument,
  NodeAppearance,
  Semantic,
  SemanticBlock,
  View,
  ViewNode,
} from '@ode/contracts';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  THIN_NODE_HEIGHT,
  defaultNodeSize,
  isThinBlockType,
  quantizeToGrid,
  thinNodeRect,
} from './geometry';
import { buildCanvasModel } from './selector';
import { sanitizeNodeAppearance } from './nodeAppearance';

export interface DuplicatePlanNode {
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
  style?: string;
  icon?: string;
  collapsed?: boolean;
  portLabelsVisible?: boolean;
  appearance?: NodeAppearance;
}

export interface DuplicatePlanBlock {
  /** 新块 ID（全局唯一） */
  id: string;
  /** 来源块 ID（当前作用域） */
  sourceId: string;
  /** 新节点几何与显示属性 */
  node: DuplicatePlanNode;
}

export interface DuplicatePlanLine {
  id: string;
  from: { block: string; port: string };
  to: { block: string; port: string };
  type?: string;
  dimension?: number;
  signal?: string;
}

export interface DuplicatePlan {
  blocks: DuplicatePlanBlock[];
  lines: DuplicatePlanLine[];
}

export interface DuplicatePlanInput {
  /** 完整文档：用于全局唯一 ID 扫描（根 + 全部子模块定义/视图） */
  document: ModelDocument;
  /** 当前作用域语义（根或子模块定义投影） */
  semantic: Semantic;
  /** 当前作用域视图（根 view 或 view.subsystems[defId]） */
  view: View | undefined;
  registry: BlockRegistry;
  sourceIds: readonly string[];
  /** 显式整体偏移（右键拖动复制）；缺省时按“右侧最近空闲位”自动落点 */
  delta?: { x: number; y: number };
  grid?: number;
}

interface RectLike {
  x: number;
  y: number;
  w: number;
  h: number;
  thin?: boolean;
}

interface PlannedItem {
  sourceId: string;
  id: string;
  originX: number;
  originY: number;
  width: number;
  height: number;
  thin: boolean;
  label?: string;
  style?: string;
  icon?: string;
  collapsed?: boolean;
  portLabelsVisible?: boolean;
  appearance?: NodeAppearance;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function addViewIds(used: Set<string>, view: View | undefined): void {
  if (!view) return;
  for (const node of view.nodes ?? []) {
    if (node && typeof node.id === 'string') used.add(node.id);
  }
}

/** 全文档已占用的块/节点 ID（与 app.usedBlockIds 同口径，另含子模块视图） */
export function collectUsedBlockIds(document: ModelDocument, semantic?: Semantic, view?: View): Set<string> {
  const used = new Set<string>();
  for (const block of document.semantic.blocks ?? []) {
    if (block && typeof block.id === 'string') used.add(block.id);
  }
  for (const def of Object.values(document.semantic.subsystems ?? {})) {
    for (const block of def?.blocks ?? []) {
      if (block && typeof block.id === 'string') used.add(block.id);
    }
  }
  addViewIds(used, document.view);
  for (const sub of Object.values(document.view?.subsystems ?? {})) addViewIds(used, sub);
  for (const block of semantic?.blocks ?? []) {
    if (block && typeof block.id === 'string') used.add(block.id);
  }
  addViewIds(used, view);
  return used;
}

/** 全文档已占用的连线/边 ID（跨作用域全局唯一，`line-N` 不重复） */
export function collectUsedLineIds(document: ModelDocument, semantic?: Semantic, view?: View): Set<string> {
  const used = new Set<string>();
  const addLines = (lines: ReadonlyArray<{ id?: string }> | undefined): void => {
    for (const line of lines ?? []) {
      if (line && typeof line.id === 'string') used.add(line.id);
    }
  };
  const addEdges = (target: View | undefined): void => {
    for (const edge of target?.edges ?? []) {
      if (edge && typeof edge.id === 'string') used.add(edge.id);
    }
  };
  addLines(document.semantic.lines);
  for (const def of Object.values(document.semantic.subsystems ?? {})) addLines(def?.lines);
  addEdges(document.view);
  for (const sub of Object.values(document.view?.subsystems ?? {})) addEdges(sub);
  addLines(semantic?.lines);
  addEdges(view);
  return used;
}

function nextUniqueId(prefix: string, used: Set<string>): string {
  let index = 1;
  while (used.has(`${prefix}-${String(index)}`)) index += 1;
  const id = `${prefix}-${String(index)}`;
  used.add(id);
  return id;
}

/** 两矩形是否重叠或净距不足（与 app/app.rectsConflict 同口径：薄型参与时间距为 0） */
function rectsConflict(a: RectLike, b: RectLike, grid: number): boolean {
  const clearance = a.thin || b.thin ? 0 : grid;
  return !(
    a.x + a.w + clearance <= b.x ||
    a.x >= b.x + b.w + clearance ||
    a.y + a.h + clearance <= b.y ||
    a.y >= b.y + b.h + clearance
  );
}

function slotFree(x: number, y: number, w: number, h: number, occupied: readonly RectLike[], thin: boolean, grid: number): boolean {
  const rect: RectLike = { x, y, w, h, ...(thin ? { thin: true } : {}) };
  return occupied.every((item) => !rectsConflict(rect, item, grid));
}

/**
 * 最近空闲矩形落点：按环形向外搜索，排序规则与既有 `nearestFreeSlot` 相同
 * （距离 → 同行优先 → 向右优先），保证确定性。
 * `desired.y` 不再二次量化：薄型/薄型组保持半格中心偏移（y ≡ 5 mod 20），普通节点调用方已量化。
 */
function nearestFreeSlot(
  desired: { x: number; y: number },
  w: number,
  h: number,
  occupied: readonly RectLike[],
  thin: boolean,
  grid: number,
): { x: number; y: number } {
  const startX = quantizeToGrid(desired.x, grid);
  const startY = finite(desired.y) ? desired.y : 0;
  if (slotFree(startX, startY, w, h, occupied, thin, grid)) return { x: startX, y: startY };
  for (let ring = 1; ring <= 64; ring += 1) {
    const candidates: Array<{ x: number; y: number; dx: number; dy: number }> = [];
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        candidates.push({ x: startX + dx * grid, y: startY + dy * grid, dx, dy });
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
      if (slotFree(candidate.x, candidate.y, w, h, occupied, thin, grid)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }
  // 搜索上限外回退：所有占位右侧之外必然空闲
  let right = startX + 65 * grid;
  for (const item of occupied) right = Math.max(right, item.x + item.w + grid);
  return { x: quantizeToGrid(right, grid), y: startY };
}

/** 当前作用域画布节点 + 孤儿视图节点占位（与 app.occupiedRects 同口径） */
function occupiedRects(semantic: Semantic, view: View | undefined, registry: BlockRegistry, grid: number): RectLike[] {
  const canvas = buildCanvasModel(semantic, view, registry, { grid });
  const byId = new Map<string, RectLike>();
  for (const node of canvas.nodes) {
    const data = (node.data ?? {}) as { type?: unknown; params?: Record<string, unknown> };
    const type = String(data.type ?? '');
    const fallback = defaultNodeSize(type, data.params, grid);
    byId.set(node.id, {
      x: node.x,
      y: node.y,
      w: node.w ?? fallback.w,
      h: node.h ?? fallback.h,
      ...(isThinBlockType(type) ? { thin: true } : {}),
    });
  }
  for (const node of view?.nodes ?? []) {
    if (!node || typeof node.id !== 'string' || byId.has(node.id)) continue;
    const thin = node.h === THIN_NODE_HEIGHT;
    byId.set(node.id, {
      x: quantizeToGrid(node.x, grid),
      y: thin ? node.y : quantizeToGrid(node.y, grid),
      w: node.w !== undefined ? Math.max(grid, quantizeToGrid(node.w, grid)) : DEFAULT_NODE_WIDTH,
      h: thin
        ? THIN_NODE_HEIGHT
        : node.h !== undefined
          ? Math.max(grid, quantizeToGrid(node.h, grid))
          : DEFAULT_NODE_HEIGHT,
      ...(thin ? { thin: true } : {}),
    });
  }
  return [...byId.values()];
}

function viewNodeIndex(view: View | undefined): Map<string, ViewNode> {
  const map = new Map<string, ViewNode>();
  for (const node of view?.nodes ?? []) {
    if (node && typeof node.id === 'string') map.set(node.id, node);
  }
  return map;
}

interface SourceGeometry {
  originX: number;
  originY: number;
  width: number;
  height: number;
  thin: boolean;
  label?: string;
  style?: string;
  icon?: string;
  collapsed?: boolean;
  portLabelsVisible?: boolean;
  appearance?: NodeAppearance;
}

/**
 * 来源块的视图几何与显示属性（与现 duplicateBlock 逐字段一致）：
 * 几何以 selector 画布节点为准（已按网格/薄型规则量化），显示属性优先 view 节点。
 */
function sourceGeometry(
  sourceId: string,
  blockType: string,
  params: Record<string, unknown>,
  canvasById: Map<string, CanvasNode>,
  viewById: Map<string, ViewNode>,
  newId: string,
  grid: number,
): SourceGeometry {
  const sourceNode = canvasById.get(sourceId);
  const viewNode = viewById.get(sourceId);
  const thin = isThinBlockType(blockType);
  const defaultSize = defaultNodeSize(blockType, params, grid);
  const rawX = sourceNode?.x ?? viewNode?.x ?? 0;
  const rawY = sourceNode?.y ?? viewNode?.y ?? 0;
  const rawW = sourceNode?.w ?? viewNode?.w ?? defaultSize.w;
  const rawH = sourceNode?.h ?? viewNode?.h ?? defaultSize.h;
  const aligned = thin ? thinNodeRect({ x: rawX, y: rawY, w: rawW, h: rawH }, grid) : undefined;
  const originX = aligned ? aligned.x : quantizeToGrid(rawX, grid);
  const originY = aligned ? aligned.y : quantizeToGrid(rawY, grid);
  const width = aligned ? aligned.w : Math.max(grid, quantizeToGrid(rawW, grid));
  const height = aligned ? aligned.h : Math.max(grid, quantizeToGrid(rawH, grid));

  let label: string | undefined;
  const rawLabel = viewNode?.label;
  if (typeof rawLabel === 'string' && rawLabel.length > 0) {
    const replaced = rawLabel.split(sourceId).join(newId);
    if (replaced.length > 0) label = replaced;
  }
  const canvasData = (sourceNode?.data ?? {}) as Record<string, unknown>;
  const style = viewNode?.style ?? (typeof canvasData.style === 'string' ? canvasData.style : undefined);
  const icon = viewNode?.icon ?? (typeof canvasData.icon === 'string' ? canvasData.icon : undefined);
  const collapsedRaw = viewNode?.collapsed ?? canvasData.collapsed;
  const collapsed = typeof collapsedRaw === 'boolean' ? collapsedRaw : undefined;
  const portLabelsVisible =
    typeof viewNode?.portLabelsVisible === 'boolean' ? viewNode.portLabelsVisible : undefined;
  const appearance =
    sanitizeNodeAppearance(viewNode?.appearance) ?? sanitizeNodeAppearance(canvasData.appearance);

  return {
    originX,
    originY,
    width,
    height,
    thin,
    ...(label !== undefined ? { label } : {}),
    ...(style !== undefined && style.length > 0 ? { style } : {}),
    ...(icon !== undefined && icon.length > 0 ? { icon } : {}),
    ...(collapsed !== undefined ? { collapsed } : {}),
    ...(portLabelsVisible !== undefined ? { portLabelsVisible } : {}),
    ...(appearance !== undefined ? { appearance } : {}),
  };
}

/**
 * 生成复制计划；无有效来源（不存在/类型未注册）时返回 undefined。
 * 纯函数：不修改入参文档，不访问全局状态。
 */
export function buildDuplicatePlan(input: DuplicatePlanInput): DuplicatePlan | undefined {
  const gridInput = input.grid;
  const grid = finite(gridInput) && gridInput > 0 ? gridInput : GRID_SIZE;
  const sourceIds: string[] = [];
  const seenSource = new Set<string>();
  for (const raw of input.sourceIds ?? []) {
    if (typeof raw !== 'string' || raw.length === 0 || seenSource.has(raw)) continue;
    seenSource.add(raw);
    sourceIds.push(raw);
  }
  if (sourceIds.length === 0) return undefined;

  const semantic = input.semantic;
  const blockById = new Map<string, SemanticBlock>();
  for (const block of semantic.blocks ?? []) {
    if (block && typeof block.id === 'string') blockById.set(block.id, block);
  }
  const usedBlockIds = collectUsedBlockIds(input.document, semantic, input.view);
  const usedLineIds = collectUsedLineIds(input.document, semantic, input.view);
  const canvas = buildCanvasModel(semantic, input.view, input.registry, { grid });
  const canvasById = new Map(canvas.nodes.map((node) => [node.id, node]));
  const viewById = viewNodeIndex(input.view);

  const items: PlannedItem[] = [];
  for (const sourceId of sourceIds) {
    const source = blockById.get(sourceId);
    if (!source) continue;
    const blockType = String(source.type);
    if (!input.registry.get(blockType)) continue;
    const params = (source.params ?? {}) as Record<string, unknown>;
    const newId = nextUniqueId(blockType, usedBlockIds);
    const geometry = sourceGeometry(sourceId, blockType, params, canvasById, viewById, newId, grid);
    items.push({ sourceId, id: newId, ...geometry });
  }
  if (items.length === 0) return undefined;

  // 目标偏移：显式 delta（右键拖动）或整体包围盒右侧最近空闲位
  let dx = 0;
  let dy = 0;
  if (input.delta) {
    dx = quantizeToGrid(finite(input.delta.x) ? input.delta.x : 0, grid);
    dy = quantizeToGrid(finite(input.delta.y) ? input.delta.y : 0, grid);
  } else {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const item of items) {
      minX = Math.min(minX, item.originX);
      minY = Math.min(minY, item.originY);
      maxX = Math.max(maxX, item.originX + item.width);
      maxY = Math.max(maxY, item.originY + item.height);
    }
    const boxW = maxX - minX;
    const boxH = maxY - minY;
    const single = items.length === 1;
    const slot = nearestFreeSlot(
      { x: maxX + grid, y: minY },
      boxW,
      boxH,
      occupiedRects(semantic, input.view, input.registry, grid),
      single ? items[0].thin : false,
      grid,
    );
    dx = slot.x - minX;
    dy = slot.y - minY;
  }

  const sourceToNew = new Map<string, string>();
  const blocks: DuplicatePlanBlock[] = items.map((item) => {
    sourceToNew.set(item.sourceId, item.id);
    return {
      id: item.id,
      sourceId: item.sourceId,
      node: {
        x: item.originX + dx,
        y: item.originY + dy,
        w: item.width,
        h: item.height,
        ...(item.label !== undefined ? { label: item.label } : {}),
        ...(item.style !== undefined ? { style: item.style } : {}),
        ...(item.icon !== undefined ? { icon: item.icon } : {}),
        ...(item.collapsed !== undefined ? { collapsed: item.collapsed } : {}),
        ...(item.portLabelsVisible !== undefined ? { portLabelsVisible: item.portLabelsVisible } : {}),
        ...(item.appearance !== undefined ? { appearance: item.appearance } : {}),
      },
    };
  });

  // 内部连线：两端都在本次被复制的块内才复制；端点重映射到新块，端口名不变
  const lines: DuplicatePlanLine[] = [];
  for (const line of semantic.lines ?? []) {
    if (!line || !line.from || !line.to) continue;
    const fromBlock = sourceToNew.get(line.from.block);
    const toBlock = sourceToNew.get(line.to.block);
    if (fromBlock === undefined || toBlock === undefined) continue;
    const id = nextUniqueId('line', usedLineIds);
    lines.push({
      id,
      from: { block: fromBlock, port: line.from.port },
      to: { block: toBlock, port: line.to.port },
      ...(line.type !== undefined ? { type: String(line.type) } : {}),
      ...(line.dimension !== undefined ? { dimension: line.dimension } : {}),
      ...(line.signal !== undefined ? { signal: line.signal } : {}),
    });
  }
  return { blocks, lines };
}

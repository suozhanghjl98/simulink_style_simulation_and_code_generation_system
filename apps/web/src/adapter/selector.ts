/**
 * T17 受控画布 selector：nodes / edges 一律由 `semantic + view` 派生。
 *
 * - 节点集合的唯一来源是 `semantic.blocks`；端口唯一来源是 `BlockSpec.ports`；
 * - 几何由 `view.nodes` 覆盖，缺失时按网格布局生成并量化到网格；
 * - `view` 中的孤儿节点/折点（语义里没有对应 ID）静默丢弃；
 * - 绝不读取/写入画布库内置 Graph 状态，也不产生任何自定义端口名。
 */
import type {
  BlockRegistry,
  BlockSpec,
  CanvasEdge,
  CanvasModel,
  CanvasNode,
  ModelDocument,
  NodeAppearance,
  PortSpec,
  Semantic,
  SemanticBlock,
  View,
  ViewEdge,
  ViewNode,
  ViewSelector,
} from '@ode/contracts';
import {
  defaultGridLayout,
  defaultNodeSize,
  isThinBlockType,
  minNodeHeightForPorts,
  normalizedRect,
  portAnchors,
  quantizePoints,
} from './geometry';
import type { Point } from './geometry';
import {
  createRoutingSnapshot,
  evaluateOrthogonalRouting,
  evaluateOrthogonalRoutingIncremental,
  type RoutingOptions,
  type RoutingSnapshot,
} from './routing';
import { sanitizeNodeAppearance } from './nodeAppearance';
import { resolveBlockPorts } from '../../../../packages/blockspecs/src/blockPorts';

/**
 * 按节点/边 ID 集合缓存最近几次 selector 派生的路由快照，供相邻帧几何微调增量复用。
 * 多作用域交替渲染时各自命中，避免单槽缓存抖动；上限 4 项防止长期持有旧布局。
 */
const routingSnapshots = new Map<string, RoutingSnapshot>();
const canvasSnapshots = new WeakMap<CanvasModel, RoutingSnapshot>();

/** 取某个 canvas 对应的路由快照（仅对 selector 产出的 canvas 有效） */
export function routingSnapshotOf(canvas: CanvasModel): RoutingSnapshot | undefined {
  return canvasSnapshots.get(canvas);
}

export interface SelectorOptions {
  /** 网格步长，默认 GRID_SIZE */
  grid?: number;
  /** 模块四周净距带宽度，默认由路由器取 grid；不传即走默认值 */
  margin?: number;
}

/** data 中的锚点、标签等只用于显示；相对坐标，不进入语义哈希 */
export interface CanvasNodeData extends Record<string, unknown> {
  type: string;
  /** 画布中心类型标签（UI 显示名；未配置时回退 type） */
  typeLabel?: string;
  /**
   * 画布中心主符号（语义派生）：
   * - Constant：常量数值字符串，非法时回退 'C'；
   * - Goto / From：`[tag]`（tag 为空时为空串，避免回退显示类型名）；
   * - Inport / Outport：接口端口名（params.name，去首尾空白，空时为空串）；
   * - 无输入源 Compute：'~'；其余块不派生，缺省用 typeLabel。
   */
  symbol?: string;
  /** 主符号旁的小字细节（仅无输入源 Compute 的 '源' 提示），纯显示数据 */
  detail?: string;
  label: string;
  params: Record<string, unknown>;
  anchors: Record<string, Point>;
  style?: string;
  icon?: string;
  collapsed?: boolean;
  /** 输入/输出端口名文字是否可见（已按 view 设置或类型默认值解析） */
  portLabelsVisible: boolean;
  /** 是否薄型节点（Goto / From / Inport / Outport / Constant / SignalWrite / SignalRead）：高 1.5 格、中心落在格线上 */
  thin?: boolean;
  /** 外观自定义颜色（仅含显式覆盖字段；缺省回退块类型默认配色） */
  appearance?: NodeAppearance;
  width: number;
  height: number;
}

/**
 * 端口名文字默认可见性：Compute 类模块与子模块（Subsystem）默认显示，其余模块默认隐藏。
 * 视图节点显式设置 `portLabelsVisible` 时以视图设置为准。
 */
export function defaultPortLabelsVisible(
  blockType: string,
  spec?: { kind?: string },
): boolean {
  return (
    spec?.kind === 'compute' ||
    spec?.kind === 'subsystem' ||
    blockType === 'Compute' ||
    blockType === 'Subsystem'
  );
}

const EMPTY_REGISTRY: BlockRegistry = {
  specs: {},
  get: () => undefined,
  has: () => false,
  list: () => [],
};

function trimmedText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 画布中心符号派生（纯显示数据，不引入端口名清单与几何/颜色字段）：
 * - constant 类别（Constant）：显示参数 value 的数值字符串，非法时回退 'C'；无 detail；
 * - alias 类别（Goto / From）：显示 `[tag]`（tag 为空时为空串），不显示类型名；无 detail；
 * - 信号读写块（SignalWrite / SignalRead）：显示变量名 params.name（去首尾空白，空时为空串），不显示类型名；
 * - 子模块接口标签（Inport / Outport）：显示接口端口名 params.name（去首尾空白），空时为 ''；
 * - compute 类别且端口派生为「0 输入 + 有输出」：无输入源模式，显示 '~' 与小字 '源'；
 * - 其余块不派生，沿用 typeLabel（displayName）/ blockType 既有外观。
 * 空串 symbol 也是有效返回值：渲染层用 `??` 回退，空串会阻止回退为类型名。
 */
function deriveBlockSymbol(
  blockType: string,
  spec: BlockSpec | undefined,
  params: Readonly<Record<string, unknown>>,
  ports: readonly PortSpec[],
): { readonly symbol?: string; readonly detail?: string } {
  const kind = String(spec?.kind ?? '');
  if (kind === 'constant' || blockType === 'Constant') {
    const value = params.value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return { symbol: String(value) };
    }
    const text = trimmedText(value);
    if (text.length > 0) return { symbol: text };
    return { symbol: 'C' };
  }
  if (blockType === 'Goto' || blockType === 'From') {
    const tag = trimmedText(params.tag);
    return { symbol: tag.length > 0 ? `[${tag}]` : '' };
  }
  if (blockType === 'SignalWrite' || blockType === 'SignalRead') {
    // 信号变量块居中显示变量标识符（params.name），空时保持空串不显示类型名
    return { symbol: trimmedText(params.name) };
  }
  if (blockType === 'Inport' || blockType === 'Outport') {
    return { symbol: trimmedText(params.name) };
  }
  if (kind === 'compute' || blockType === 'Compute') {
    const hasInput = ports.some((port) => port.direction === 'in');
    const hasOutput = ports.some((port) => port.direction === 'out');
    if (!hasInput && hasOutput) return { symbol: '~', detail: '源' };
  }
  return {};
}

function specsFor(
  registry: BlockRegistry | undefined,
  block: SemanticBlock,
  semantic: Semantic | undefined,
): PortSpec[] {
  // 端口统一由 resolveBlockPorts 派生：普通块走 BlockSpec / Compute 函数定义，
  // Subsystem 走目标定义标签，Inport/Outport 为固定静态端口；未知类型退化为无端口。
  return resolveBlockPorts(block, semantic, registry ?? EMPTY_REGISTRY);
}

function viewNodeIndex(view: View | undefined): Map<string, ViewNode> {
  const index = new Map<string, ViewNode>();
  for (const node of view?.nodes ?? []) {
    if (node && typeof node.id === 'string') index.set(node.id, node);
  }
  return index;
}

function viewEdgeIndex(view: View | undefined): Map<string, ViewEdge> {
  const index = new Map<string, ViewEdge>();
  for (const edge of view?.edges ?? []) {
    if (edge && typeof edge.id === 'string') index.set(edge.id, edge);
  }
  return index;
}

/** 冻结签名 `ViewSelector` 的默认实现 */
export const selectCanvasModel: ViewSelector = (semantic, view, registry) =>
  buildCanvasModel(semantic, view, registry);

export function buildCanvasModel(
  semantic: Semantic,
  view: View | undefined,
  registry: BlockRegistry,
  options: SelectorOptions = {},
): CanvasModel {
  const grid = options.grid;
  const defaults = defaultGridLayout(semantic, grid);
  const nodesById = viewNodeIndex(view);
  const edgesById = viewEdgeIndex(view);
  const blocks = [...semantic.blocks].sort((a, b) => a.id.localeCompare(b.id));

  const nodes: CanvasNode[] = blocks.map((block) => {
    const ports = specsFor(registry, block, semantic);
    const defaultSize = defaultNodeSize(
      String(block.type),
      (block.params ?? {}) as Readonly<Record<string, unknown>>,
      grid,
    );
    const fallback = defaults.get(block.id) ?? {
      x: 0,
      y: 0,
      w: defaultSize.w,
      h: defaultSize.h,
    };
    const viewNode = nodesById.get(block.id);
    const thin = isThinBlockType(String(block.type));
    // 薄型节点（Goto/From/Inport/Outport）：高固定 1.5 格、纵向中心锁在格线上（忽略旧 view h）
    const normalized = normalizedRect(viewNode, fallback, grid, thin);
    // 端口变多时按 2 格间隔需要更高节点：自动向上扩展（底边不动，保持与下方模块净距）；
    // 紧凑块（默认 40 高、单端口）以自身默认高度为下限，不会被强行拉回 80。
    const requiredH = thin ? normalized.h : minNodeHeightForPorts(ports, fallback.h);
    const rect =
      normalized.h < requiredH
        ? {
            ...normalized,
            y: normalized.y - (requiredH - normalized.h),
            h: requiredH,
          }
        : normalized;
    const spec = registry?.get(String(block.type));
    const params = (block.params ?? {}) as Readonly<Record<string, unknown>>;
    const symbolFields = deriveBlockSymbol(String(block.type), spec, params, ports);
    const appearance = sanitizeNodeAppearance(viewNode?.appearance);
    const data: CanvasNodeData = {
      type: String(block.type),
      ...(spec?.displayName !== undefined ? { typeLabel: spec.displayName } : {}),
      ...(symbolFields.symbol !== undefined ? { symbol: symbolFields.symbol } : {}),
      ...(symbolFields.detail !== undefined ? { detail: symbolFields.detail } : {}),
      label: viewNode?.label ?? block.id,
      params: { ...block.params },
      anchors: portAnchors(ports, rect.w, rect.h),
      width: rect.w,
      height: rect.h,
      ...(viewNode?.style !== undefined ? { style: viewNode.style } : {}),
      ...(viewNode?.icon !== undefined ? { icon: viewNode.icon } : {}),
      ...(viewNode?.collapsed !== undefined ? { collapsed: viewNode.collapsed } : {}),
      portLabelsVisible:
        typeof viewNode?.portLabelsVisible === 'boolean'
          ? viewNode.portLabelsVisible
          : defaultPortLabelsVisible(String(block.type), spec),
      ...(appearance !== undefined ? { appearance } : {}),
      ...(thin ? { thin: true } : {}),
    };
    return {
      id: block.id,
      x: rect.x,
      y: rect.y,
      w: rect.w,
      h: rect.h,
      ports,
      data: data as unknown as Record<string, unknown>,
    };
  });

  const known = new Set(nodes.map((node) => node.id));
  const lines = [...semantic.lines].sort((a, b) => a.id.localeCompare(b.id));
  const edges: CanvasEdge[] = [];
  for (const line of lines) {
    // 悬空语义连线不产生画布边，避免渲染层出现不存在的端口/节点
    if (!known.has(line.from.block) || !known.has(line.to.block)) continue;
    const points = quantizePoints(edgesById.get(line.id)?.points, grid);
    edges.push({
      id: line.id,
      source: line.from.block,
      sourceHandle: line.from.port,
      target: line.to.block,
      targetHandle: line.to.port,
      ...(points ? { points } : {}),
      ...(line.signal !== undefined ? { signal: line.signal } : {}),
    });
  }
  // 自动正交路由：折点由节点几何 + 边集合派生，节点移动后每次重绘自动重算；
  // view.edges[].points 若存在则作为用户手工折点的覆盖（仍是纯显示数据，不参与语义哈希）。
  // 只把显式给出的选项传给路由器：margin 未指定时由 routeOrthogonalEdges 取默认 grid，
  // 既有 grid 传参语义完全不变。
  const routingOptions: RoutingOptions = {
    ...(grid !== undefined ? { grid } : {}),
    ...(options.margin !== undefined ? { margin: options.margin } : {}),
  };
  const topologyKey = `${nodes.map((node) => node.id).join(',')}|${edges.map((edge) => edge.id).join(',')}`;
  const manualPointsKey = edges
    .map((edge) => edge.points ? `${edge.id}:${edge.points.map((p) => `${p[0]},${p[1]}`).join(';')}` : '')
    .filter(Boolean)
    .join('|');
  const cachedSnapshot = routingSnapshots.get(topologyKey);
  const routingResult = cachedSnapshot
    ? evaluateOrthogonalRoutingIncremental(nodes, edges, cachedSnapshot, routingOptions, manualPointsKey)
    : evaluateOrthogonalRouting(nodes, edges, routingOptions);
  const snapshot = createRoutingSnapshot(nodes, edges, routingOptions, routingResult, manualPointsKey);
  routingSnapshots.delete(topologyKey);
  routingSnapshots.set(topologyKey, snapshot);
  if (routingSnapshots.size > 4) {
    const oldest = routingSnapshots.keys().next().value;
    if (oldest !== undefined) routingSnapshots.delete(oldest);
  }
  const routed = new Map(
    routingResult.edges
      // 路由结果含首尾端口锚点；CanvasEdge.points 与 ViewEdge.points 只存中间折点，
      // 端点由渲染层用真实 handle 坐标补齐，节点尺寸变化时无需改写 view。
      .map((item) => [item.id, item.points.slice(1, -1)]),
  );
  for (const edge of edges) {
    edge.points = quantizePoints(edgesById.get(edge.id)?.points, grid) ?? routed.get(edge.id) ?? [];
  }
  const canvas: CanvasModel = { nodes, edges };
  canvasSnapshots.set(canvas, snapshot);
  return canvas;
}

export function createViewSelector(options: SelectorOptions = {}): ViewSelector {
  return (semantic, view, registry) => buildCanvasModel(semantic, view, registry, options);
}

/** 便捷入口：由完整文档派生（编译期不用，仅画布层） */
export function selectDocument(
  document: ModelDocument,
  registry: BlockRegistry,
  options: SelectorOptions = {},
): CanvasModel {
  return buildCanvasModel(document.semantic, document.view, registry, options);
}

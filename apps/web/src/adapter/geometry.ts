/**
 * T17 画布几何：网格量化、默认布局、端口锚点（相对坐标）。
 *
 * 本文件不涉及任何画布库 API；几何是 `View` 的纯显示数据，不参与语义哈希。
 * 端口锚点一律以节点左上角为原点的相对坐标表示，避免把屏幕/视口坐标
 * 写进 `ModelDocument.view`（I1 语义/视图分离、1.4.5 维护约束）。
 */
import type { CanvasNode, PortSpec, Semantic } from '@ode/contracts';
import { computePortsFromBody } from '../../../../packages/blockspecs/src/computePorts';

/** 所有默认几何与量化步长都是 GRID_SIZE 的整数倍 */
export const GRID_SIZE = 20;
export const DEFAULT_NODE_WIDTH = 160;
export const DEFAULT_NODE_HEIGHT = 80;
/** 紧凑节点（常量 / 无输入源模式）默认尺寸：2 个网格单位高、6 个网格单位宽 */
export const COMPACT_NODE_WIDTH = 120;
export const COMPACT_NODE_HEIGHT = 40;
/** 薄型紧凑节点（Goto / From / 子模块 Inport / Outport / Constant / Signal Write / Signal Read）绘制高度：1.5 个网格单位（30px） */
export const THIN_NODE_HEIGHT = GRID_SIZE * 1.5;
/** 薄型节点类型：纵向中心落在格线上，绘制高度 1.5 格，路由不设净距带 */
const THIN_NODE_TYPES: readonly string[] = Object.freeze([
  'Goto',
  'From',
  'Inport',
  'Outport',
  'Constant',
  'SignalWrite',
  'SignalRead',
]);
export const GRID_COLUMNS = 4;
export const GRID_STEP_X = DEFAULT_NODE_WIDTH + GRID_SIZE * 4;
export const GRID_STEP_Y = DEFAULT_NODE_HEIGHT + GRID_SIZE * 3;
export const GRID_ORIGIN_X = GRID_SIZE * 2;
export const GRID_ORIGIN_Y = GRID_SIZE * 2;

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  w: number;
  h: number;
}

/** 是否薄型节点类型（Goto / From / Inport / Outport） */
export function isThinBlockType(blockType: string | undefined | null): boolean {
  return THIN_NODE_TYPES.includes(String(blockType ?? ''));
}

/** 画布节点是否薄型：块类型存放在 data.type（selector）或 data.blockType（flow 节点） */
export function isThinCanvasNode(
  node: { data?: Record<string, unknown> } | undefined,
): boolean {
  const data = node?.data;
  if (!data) return false;
  const type = typeof data.type === 'string' ? data.type : data.blockType;
  return typeof type === 'string' && isThinBlockType(type);
}

export function quantizeToGrid(value: number, grid: number = GRID_SIZE): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value / grid) * grid;
}

export function quantizePoint(point: Point, grid: number = GRID_SIZE): Point {
  return { x: quantizeToGrid(point.x, grid), y: quantizeToGrid(point.y, grid) };
}

export function quantizePoints(
  points: readonly (readonly [number, number])[] | undefined,
  grid: number = GRID_SIZE,
): Array<[number, number]> | undefined {
  if (!points) return undefined;
  return points.map(([x, y]) => [quantizeToGrid(x, grid), quantizeToGrid(y, grid)]);
}

/** 默认尺寸：始终量化，且不小于一个网格 */
function quantizedSize(value: number | undefined, fallback: number, grid: number): number {
  const size = quantizeToGrid(value ?? quantizeToGrid(fallback, grid), grid);
  return Math.max(grid, size);
}

/** 有效网格步长：非法值回退到 GRID_SIZE */
function gridStep(grid: number | undefined): number {
  return Number.isFinite(grid) && (grid as number) > 0 ? (grid as number) : GRID_SIZE;
}

/**
 * 严格矩形对齐：把 x、y 与右下角 (x+w, y+h) 分别量化到网格点，
 * 再由四个网格点反推 w/h，因此矩形四角恰好落在网格点上（不存在圆角/变形）。
 */
export function gridAlignedRect(rect: Rect, grid: number = GRID_SIZE): Rect {
  const step = gridStep(grid);
  const x = quantizeToGrid(rect.x, step);
  const y = quantizeToGrid(rect.y, step);
  const right = quantizeToGrid(rect.x + rect.w, step);
  const bottom = quantizeToGrid(rect.y + rect.h, step);
  return {
    x,
    y,
    w: Math.max(step, right - x),
    h: Math.max(step, bottom - y),
  };
}

/**
 * 薄型节点矩形（Goto / From / Inport / Outport）：
 * - x / w 对齐网格；
 * - 绘制高度固定为 1.5 个网格单位（THIN_NODE_HEIGHT）；
 * - 纵向中心吸附到格线上（y = centerY - h/2，因此 y 可能带半格偏移）。
 */
export function thinNodeRect(rect: Rect, grid: number = GRID_SIZE): Rect {
  const step = gridStep(grid);
  const h = THIN_NODE_HEIGHT * (step / GRID_SIZE);
  const x = quantizeToGrid(rect.x, step);
  const w = Math.max(step, quantizeToGrid(rect.w, step));
  const centerY = quantizeToGrid(rect.y + rect.h / 2, step);
  return { x, y: centerY - h / 2, w, h };
}

/** 四角是否全部落在网格点上（供画布层与测试共用的纯判定） */
export function isGridAlignedRect(rect: Rect, grid: number = GRID_SIZE): boolean {
  const step = gridStep(grid);
  return [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h].every(
    (value) => Number.isFinite(value) && value % step === 0,
  );
}

export function normalizedRect(
  node: { x?: number; y?: number; w?: number; h?: number } | undefined,
  fallback: Rect,
  grid: number = GRID_SIZE,
  thin: boolean = false,
): Rect {
  const step = gridStep(grid);
  if (thin) {
    // 薄型节点（Goto/From/Inport/Outport）：高 1.5 格、纵向中心锁在格线上，x/w 对齐网格
    return thinNodeRect(
      {
        x: node?.x ?? fallback.x,
        y: node?.y ?? fallback.y,
        w: node?.w ?? fallback.w,
        h: node?.h ?? fallback.h,
      },
      step,
    );
  }
  return gridAlignedRect(
    {
      x: node?.x ?? fallback.x,
      y: node?.y ?? fallback.y,
      w: quantizedSize(node?.w, fallback.w, step),
      h: quantizedSize(node?.h, fallback.h, step),
    },
    step,
  );
}

/**
 * 无输入源模式 Compute：函数体可派生端口且 def 无输入参数（如 `def f(): return 1`）。
 * 端口派生复用 computePortsFromBody（与画布/编译同源），不在此维护端口名清单。
 */
function isSourceCompute(params: Readonly<Record<string, unknown>> | undefined): boolean {
  const body = params?.body;
  if (typeof body !== 'string') return false;
  const language = typeof params?.language === 'string' ? params.language : undefined;
  const derived = computePortsFromBody(body, language);
  return derived !== undefined && derived.inputs.length === 0 && derived.outputs.length > 0;
}

/**
 * 默认节点尺寸（纯函数，不依赖 store / registry）：按块类型与参数派生并量化到网格。
 * - 薄型节点（Goto / From / Inport / Outport / Constant / SignalWrite / SignalRead）：
 *   薄型尺寸 120×30（1.5 个网格单位高，纵向中心落在格线上）；
 * - 无输入源模式 Compute：紧凑尺寸 120×40（2 个网格单位高）；
 * - 其余块（Integrator / ZOH / UnitDelay / 有输入 Compute / Observer / Subsystem 等）：保持 160×80。
 * 显式 view 尺寸仍优先于这里的默认值（薄型节点的高度固定为 1.5 格）。
 */
export function defaultNodeSize(
  blockType: string,
  params?: Readonly<Record<string, unknown>> | undefined,
  grid: number = GRID_SIZE,
): { readonly w: number; readonly h: number } {
  const step = gridStep(grid);
  const type = String(blockType ?? '');
  const thin = isThinBlockType(type);
  const compact = type === 'Compute' && isSourceCompute(params);
  const fallbackH = thin
    ? THIN_NODE_HEIGHT * (step / GRID_SIZE)
    : compact
      ? COMPACT_NODE_HEIGHT
      : DEFAULT_NODE_HEIGHT;
  return {
    w: quantizedSize(undefined, thin || compact ? COMPACT_NODE_WIDTH : DEFAULT_NODE_WIDTH, step),
    h: thin ? fallbackH : quantizedSize(undefined, fallbackH, step),
  };
}

/**
 * 缺失 `view.nodes` 时按网格布局生成默认几何。
 * 以块 ID 排序后逐行排布，保证与 `view` 是否存在、键顺序无关；
 * 每个块使用其类型/参数派生的默认尺寸（薄型 120×30、紧凑 120×40、其余 160×80）。
 */
export function defaultGridLayout(
  semantic: Semantic,
  grid: number = GRID_SIZE,
): ReadonlyMap<string, Rect> {
  const blocks = [...semantic.blocks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const layout = new Map<string, Rect>();
  const step = gridStep(grid);
  blocks.forEach((block, index) => {
    const column = index % GRID_COLUMNS;
    const row = Math.floor(index / GRID_COLUMNS);
    const type = String(block.type);
    const size = defaultNodeSize(
      type,
      (block.params ?? {}) as Readonly<Record<string, unknown>>,
      grid,
    );
    const raw = {
      x: GRID_ORIGIN_X + column * GRID_STEP_X,
      y: GRID_ORIGIN_Y + row * GRID_STEP_Y,
      w: size.w,
      h: size.h,
    };
    layout.set(block.id, isThinBlockType(type) ? thinNodeRect(raw, step) : gridAlignedRect(raw, step));
  });
  return layout;
}

/** 多端口纵向外推的目标间隔：强制 2 个网格单位（40px） */
const PORT_SPACING = 2 * GRID_SIZE;

/**
 * 同侧端口纵向坐标（相对节点左上角）：位于 [0, h] 内，且绝对坐标恒落在格点上。
 * - 单端口取最接近节点垂直中心的格点（高度为奇数个网格时也不会落在两格之间）；
 * - 薄型节点（h=1.5 格）顶边不在格线上，按 `h/2 mod GRID_SIZE` 的相位补偿，
 *   单端口相对 y=15，配合节点中心落在格线上，绝对坐标仍为格点；
 * - 多端口优先采用 2 个网格单位间隔（40px）并按整体竖向居中（全部落在网格点上）：
 *   能放下时相邻端口间隔恒为 2*GRID_SIZE；
 * - 节点高度不足以按 2 格摆放时（极端多端口/被压矮），退化为
 *   整数倍网格间隔，仍保证端点在格点上且不越界。
 */
/**
 * 端口纵向相对偏移落在网格上的相位：
 * - 普通节点顶边对齐格线（h 为 GRID_SIZE 整数倍），相对偏移取 GRID_SIZE 整数倍；
 * - 薄型节点高 1.5 格（h 非整数倍），顶边 y = 中心格线 - h/2，故相对偏移需取
 *   h/2 (mod GRID_SIZE) 才能让绝对坐标落回格点（h=30 时相对偏移为 15）。
 */
function portPhase(h: number): number {
  if (h % GRID_SIZE === 0) return 0;
  return ((h / 2) % GRID_SIZE + GRID_SIZE) % GRID_SIZE;
}

function sidePortYs(count: number, h: number): number[] {
  if (count <= 0) return [];
  const phase = portPhase(h);
  // 可用格点槽位：phase + k*GRID_SIZE，且不超过节点底边
  const slotCount = Math.max(1, Math.floor((h - phase) / GRID_SIZE) + 1);
  if (count === 1) {
    // 取最接近垂直中心的格点，保证高度为奇数个网格时也不落到格点之间
    const centerSlot = Math.round((h / 2 - phase) / GRID_SIZE);
    const slot = Math.max(0, Math.min(slotCount - 1, centerSlot));
    return [phase + slot * GRID_SIZE];
  }
  const targetUnits = Math.round(PORT_SPACING / GRID_SIZE);
  const maxSlotStep = Math.floor((slotCount - 1) / (count - 1));
  const stepUnits = Math.min(targetUnits, maxSlotStep);
  if (stepUnits >= 1) {
    const spanUnits = (count - 1) * stepUnits;
    const slackUnits = slotCount - 1 - spanUnits;
    const startUnits = Math.max(0, Math.min(slackUnits, Math.round(slackUnits / 2)));
    return Array.from(
      { length: count },
      (_, index) => phase + (startUnits + index * stepUnits) * GRID_SIZE,
    );
  }
  // 极端情况下格点槽位少于端口数：按槽位索引均匀取样（仍保持格点与边界内）
  return Array.from(
    { length: count },
    (_, index) => phase + Math.round((index * (slotCount - 1)) / (count - 1)) * GRID_SIZE,
  );
}

/**
 * 端口布局所需的最小节点高度：单端口保持 baseHeight（薄型 30 / 紧凑 40 / 常规 80）；
 * 同侧多端口按 2 个网格单位（40px）间隔，高度至少为 端口数 × 40。输入/输出变多时节点自动长高。
 */
export function minNodeHeightForPorts(
  ports: readonly PortSpec[],
  baseHeight: number = DEFAULT_NODE_HEIGHT,
): number {
  let inCount = 0;
  let outCount = 0;
  for (const port of ports) {
    if (port.direction === 'in') inCount += 1;
    else if (port.direction === 'out') outCount += 1;
  }
  const maxSide = Math.max(1, inCount, outCount);
  if (maxSide <= 1) return baseHeight;
  return Math.max(baseHeight, maxSide * 2 * GRID_SIZE);
}

/**
 * 端口锚点：`BlockSpec.ports` 的单一来源，绝不自定义端口名。
 * 入口在左边界 (x=0)、出口在右边界 (x=w)，纵向坐标全部落在网格点上；
 * 多输入/多输出同侧端口按 2 个网格单位（40px）间隔居中排布，
 * 使端口端点与连线路由路径都落在同一套 20px 格点上。
 * 返回值是相对节点左上角的坐标，与缩放/平移无关。
 */
export function portAnchors(
  ports: readonly PortSpec[],
  w: number = DEFAULT_NODE_WIDTH,
  h: number = DEFAULT_NODE_HEIGHT,
): Record<string, Point> {
  const anchors: Record<string, Point> = {};
  for (const direction of ['in', 'out'] as const) {
    const side = ports.filter((port) => port.direction === direction);
    const ys = sidePortYs(side.length, h);
    side.forEach((port, index) => {
      anchors[port.name] = {
        x: direction === 'in' ? 0 : w,
        y: ys[index] ?? 0,
      };
    });
  }
  return anchors;
}

/** 由 CanvasNode 直接得到相对锚点表（诊断聚焦时用） */
export function nodePortAnchors(node: CanvasNode): Record<string, Point> {
  return portAnchors(node.ports, node.w, node.h);
}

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
/** 紧凑节点（常量 / 别名 / 无输入源模式 / 子模块输入输出标签）默认尺寸：2 个网格单位高、6 个网格单位宽 */
export const COMPACT_NODE_WIDTH = 120;
export const COMPACT_NODE_HEIGHT = 40;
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
): Rect {
  const step = gridStep(grid);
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
  const derived = computePortsFromBody(body);
  return derived !== undefined && derived.inputs.length === 0 && derived.outputs.length > 0;
}

/**
 * 默认节点尺寸（纯函数，不依赖 store / registry）：按块类型与参数派生并量化到网格。
 * - Constant / Goto / From / Inport / Outport 与无输入源模式 Compute：紧凑尺寸 120×40（2 个网格单位高）；
 * - 其余块（Integrator / ZOH / UnitDelay / 有输入 Compute / Observer / Subsystem 等）：保持 160×80。
 * 显式 view 尺寸仍优先于这里的默认值。
 */
export function defaultNodeSize(
  blockType: string,
  params?: Readonly<Record<string, unknown>> | undefined,
  grid: number = GRID_SIZE,
): { readonly w: number; readonly h: number } {
  const step = gridStep(grid);
  const type = String(blockType ?? '');
  const compact =
    type === 'Constant' ||
    type === 'Goto' ||
    type === 'From' ||
    type === 'Inport' ||
    type === 'Outport' ||
    (type === 'Compute' && isSourceCompute(params));
  return {
    w: quantizedSize(undefined, compact ? COMPACT_NODE_WIDTH : DEFAULT_NODE_WIDTH, step),
    h: quantizedSize(undefined, compact ? COMPACT_NODE_HEIGHT : DEFAULT_NODE_HEIGHT, step),
  };
}

/**
 * 缺失 `view.nodes` 时按网格布局生成默认几何。
 * 以块 ID 排序后逐行排布，保证与 `view` 是否存在、键顺序无关；
 * 每个块使用其类型/参数派生的默认尺寸（紧凑块 120×40，其余 160×80）。
 */
export function defaultGridLayout(
  semantic: Semantic,
  grid: number = GRID_SIZE,
): ReadonlyMap<string, Rect> {
  const blocks = [...semantic.blocks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const layout = new Map<string, Rect>();
  blocks.forEach((block, index) => {
    const column = index % GRID_COLUMNS;
    const row = Math.floor(index / GRID_COLUMNS);
    const size = defaultNodeSize(
      String(block.type),
      (block.params ?? {}) as Readonly<Record<string, unknown>>,
      grid,
    );
    layout.set(
      block.id,
      gridAlignedRect(
        {
          x: GRID_ORIGIN_X + column * GRID_STEP_X,
          y: GRID_ORIGIN_Y + row * GRID_STEP_Y,
          w: size.w,
          h: size.h,
        },
        gridStep(grid),
      ),
    );
  });
  return layout;
}

/** 多端口纵向外推的目标间隔：强制 2 个网格单位（40px） */
const PORT_SPACING = 2 * GRID_SIZE;

/**
 * 同侧端口纵向坐标：全部落在网格点（GRID_SIZE 整数倍）且位于 [0, h] 内。
 * - 单端口居中并吸附到最近网格点；
 * - 多端口优先采用 2 个网格单位间隔（40px）并按整体竖向居中：
 *   能放下时相邻端口间隔恒为 2*GRID_SIZE；
 * - 节点高度不足以按 2 格摆放时（极端多端口/被压矮），退化为
 *   `floor(h / (n-1))` 的整数倍网格间隔，仍保证端点在格点上且不越界。
 */
function sidePortYs(count: number, h: number): number[] {
  if (count <= 0) return [];
  const maxGridSteps = Math.max(0, Math.floor(h / GRID_SIZE));
  if (count === 1) {
    const centerUnits = Math.max(
      0,
      Math.min(maxGridSteps, Math.round(h / 2 / GRID_SIZE)),
    );
    return [centerUnits * GRID_SIZE];
  }
  const targetUnits = Math.round(PORT_SPACING / GRID_SIZE);
  const stepUnits = Math.min(targetUnits, Math.floor(maxGridSteps / (count - 1)));
  if (stepUnits >= 1) {
    const spanUnits = (count - 1) * stepUnits;
    const slackUnits = maxGridSteps - spanUnits;
    const startUnits = Math.max(0, Math.min(slackUnits, Math.round(slackUnits / 2)));
    return Array.from(
      { length: count },
      (_, index) => (startUnits + index * stepUnits) * GRID_SIZE,
    );
  }
  // 极端情况下格点槽位少于端口数：按网格索引均匀取样（仍保持格点与边界内）
  return Array.from(
    { length: count },
    (_, index) => Math.round((index * maxGridSteps) / (count - 1)) * GRID_SIZE,
  );
}

/**
 * 端口布局所需的最小节点高度：同侧端口按 2 个网格单位（40px）间隔并在上下各留
 * 一格内边距，即 max(默认高度 80, 同侧最大端口数 × 40)。输入/输出变多时节点可据此自动长高。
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

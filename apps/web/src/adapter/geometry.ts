/**
 * T17 画布几何：网格量化、默认布局、端口锚点（相对坐标）。
 *
 * 本文件不涉及任何画布库 API；几何是 `View` 的纯显示数据，不参与语义哈希。
 * 端口锚点一律以节点左上角为原点的相对坐标表示，避免把屏幕/视口坐标
 * 写进 `ModelDocument.view`（I1 语义/视图分离、1.4.5 维护约束）。
 */
import type { CanvasNode, PortSpec, Semantic } from '@ode/contracts';

/** 所有默认几何与量化步长都是 GRID_SIZE 的整数倍 */
export const GRID_SIZE = 20;
export const DEFAULT_NODE_WIDTH = 160;
export const DEFAULT_NODE_HEIGHT = 80;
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
 * 缺失 `view.nodes` 时按网格布局生成默认几何。
 * 以块 ID 排序后逐行排布，保证与 `view` 是否存在、键顺序无关。
 */
export function defaultGridLayout(
  semantic: Semantic,
  grid: number = GRID_SIZE,
): ReadonlyMap<string, Rect> {
  const ids = semantic.blocks.map((block) => block.id).sort();
  const layout = new Map<string, Rect>();
  ids.forEach((id, index) => {
    const column = index % GRID_COLUMNS;
    const row = Math.floor(index / GRID_COLUMNS);
    layout.set(
      id,
      gridAlignedRect(
        {
          x: GRID_ORIGIN_X + column * GRID_STEP_X,
          y: GRID_ORIGIN_Y + row * GRID_STEP_Y,
          w: quantizedSize(undefined, DEFAULT_NODE_WIDTH, gridStep(grid)),
          h: quantizedSize(undefined, DEFAULT_NODE_HEIGHT, gridStep(grid)),
        },
        gridStep(grid),
      ),
    );
  });
  return layout;
}

/**
 * 端口锚点：`BlockSpec.ports` 的单一来源，绝不自定义端口名。
 * 入口在左边界 (x=0)、出口在右边界 (x=w)，纵向按端口数均分。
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
    side.forEach((port, index) => {
      const y = Math.round(((index + 1) / (side.length + 1)) * h);
      anchors[port.name] = {
        x: direction === 'in' ? 0 : w,
        y,
      };
    });
  }
  return anchors;
}

/** 由 CanvasNode 直接得到相对锚点表（诊断聚焦时用） */
export function nodePortAnchors(node: CanvasNode): Record<string, Point> {
  return portAnchors(node.ports, node.w, node.h);
}

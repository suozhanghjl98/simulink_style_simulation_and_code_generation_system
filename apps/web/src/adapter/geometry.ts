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
  const size = quantizeToGrid(value ?? fallback, grid);
  return Math.max(grid, size);
}

export function normalizedRect(
  node: { x?: number; y?: number; w?: number; h?: number } | undefined,
  fallback: Rect,
  grid: number = GRID_SIZE,
): Rect {
  const position = quantizePoint(
    { x: node?.x ?? fallback.x, y: node?.y ?? fallback.y },
    grid,
  );
  return {
    ...position,
    w: quantizedSize(node?.w, fallback.w, grid),
    h: quantizedSize(node?.h, fallback.h, grid),
  };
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
    const point = quantizePoint(
      {
        x: GRID_ORIGIN_X + column * GRID_STEP_X,
        y: GRID_ORIGIN_Y + row * GRID_STEP_Y,
      },
      grid,
    );
    layout.set(id, {
      ...point,
      w: quantizedSize(undefined, DEFAULT_NODE_WIDTH, grid),
      h: quantizedSize(undefined, DEFAULT_NODE_HEIGHT, grid),
    });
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

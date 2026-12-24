/**
 * 画布自动微调（纯函数，不依赖画布库 API，不读写 store）。
 *
 * 目标：当输入/输出端口的垂直高度只有微小差异、导致正交连线出现小弯折时，
 * 通过微调相关模块的纵向位置消除弯折；不改动语义、不大幅移动模块。
 *
 * 口径（保守优先）：
 * - 只调整纵向、按网格量化；单模块相对原位置的累计位移不超过 maxShift（默认 2 格 = 40px）；
 * - 只处理自动路由且端口垂直偏差不超过 maxMismatch（默认 2 格 = 40px）的连线；
 * - 每个候选位置必须通过 `isCanvasMoveFeasible`（模块净距 + 全部连线严格可路由），
 *   因此微调后画布的拖动门禁与微调前完全一致，不会把布局锁死；
 * - 评分以「总弯折数」为主，端口偏差为辅，累计位移为代价；仅当评分严格下降时采纳，
 *   保证不会为了对齐而平白移动模块，且结果确定、可一步撤销。
 */
import type { CanvasEdge, CanvasModel, CanvasNode } from '@ode/contracts';
import {
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  THIN_NODE_HEIGHT,
  isThinCanvasNode,
  quantizeToGrid,
  thinNodeRect,
} from './geometry';
import { evaluateOrthogonalRouting, resolveAnchor } from './routing';
import { isCanvasMoveFeasible } from './xyflow';
import type { NodeGeometryPatch } from './events';

export interface AutoAdjustOptions {
  /** 网格步长，默认 GRID_SIZE */
  grid?: number;
  /** 参与对齐的最大端口垂直偏差，默认 2 个网格 */
  maxMismatch?: number;
  /** 单模块最大累计纵向位移，默认 2 个网格 */
  maxShift?: number;
  /** 迭代轮数上限，默认 6 */
  maxRounds?: number;
  /** 可行性校验次数上限，默认 240 */
  maxEvaluations?: number;
  /** 含手工折点的连线 ID：不参与对齐候选，也不计入端口偏差评分 */
  manualEdgeIds?: ReadonlySet<string>;
}

export interface AutoAdjustResult {
  /** 最终纵向位移补丁（仅含 y 变化的模块，按节点顺序排列） */
  patches: NodeGeometryPatch[];
  bendsBefore: number;
  bendsAfter: number;
  /**  eligible 连线的端口垂直偏差合计（px） */
  mismatchBefore: number;
  mismatchAfter: number;
  evaluations: number;
  changed: boolean;
}

const EPS = 1e-9;
const BEND_WEIGHT = 10;
const MISMATCH_WEIGHT = 0.5;
const MOVE_WEIGHT = 2;

interface Metrics {
  bends: number;
  mismatch: number;
  score: number;
}

function bendCount(points: readonly (readonly [number, number])[]): number {
  let count = 0;
  for (let i = 2; i < points.length; i += 1) {
    const [ax, ay] = points[i - 2]!;
    const [bx, by] = points[i - 1]!;
    const [cx, cy] = points[i]!;
    const h1 = Math.abs(ay - by) <= EPS;
    const v1 = Math.abs(ax - bx) <= EPS;
    const h2 = Math.abs(by - cy) <= EPS;
    const v2 = Math.abs(bx - cx) <= EPS;
    if ((h1 && v2) || (v1 && h2)) count += 1;
  }
  return count;
}

function offsetMapPatches(
  canvas: CanvasModel,
  offsets: ReadonlyMap<string, number>,
): NodeGeometryPatch[] {
  const patches: NodeGeometryPatch[] = [];
  for (const node of canvas.nodes) {
    const dy = offsets.get(node.id);
    if (dy !== undefined && Math.abs(dy) > EPS) patches.push({ id: node.id, y: node.y + dy });
  }
  return patches;
}

/** 与 isCanvasMoveFeasible 同口径的几何应用，供评分使用 */
function canvasWithOffsets(
  canvas: CanvasModel,
  offsets: ReadonlyMap<string, number>,
  grid: number,
): CanvasModel {
  const nodes: CanvasNode[] = canvas.nodes.map((node) => {
    const dy = offsets.get(node.id) ?? 0;
    if (Math.abs(dy) <= EPS) return node;
    if (isThinCanvasNode(node)) {
      return {
        ...node,
        ...thinNodeRect(
          {
            x: node.x,
            y: node.y + dy,
            w: node.w ?? DEFAULT_NODE_WIDTH,
            h: THIN_NODE_HEIGHT,
          },
          grid,
        ),
      };
    }
    return { ...node, y: quantizeToGrid(node.y + dy, grid) };
  });
  return { nodes, edges: canvas.edges };
}

function evaluateMetrics(
  canvas: CanvasModel,
  offsets: ReadonlyMap<string, number>,
  countedEdges: ReadonlySet<string>,
  eligibleEdges: ReadonlySet<string>,
  grid: number,
): Metrics {
  const routed = evaluateOrthogonalRouting(canvas.nodes, canvas.edges, { grid });
  const edgeById = new Map<string, CanvasEdge>(canvas.edges.map((edge) => [edge.id, edge]));
  const nodeById = new Map<string, CanvasNode>(canvas.nodes.map((node) => [node.id, node]));
  let bends = 0;
  let mismatch = 0;
  for (const item of routed.edges) {
    if (!countedEdges.has(item.id)) continue;
    bends += bendCount(item.points);
    if (!eligibleEdges.has(item.id)) continue;
    const edge = edgeById.get(item.id);
    if (!edge) continue;
    const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
    const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
    mismatch += Math.abs(to[1] - from[1]);
  }
  let move = 0;
  for (const dy of offsets.values()) move += Math.abs(dy) / grid;
  return {
    bends,
    mismatch,
    score: BEND_WEIGHT * bends + MISMATCH_WEIGHT * mismatch + MOVE_WEIGHT * move,
  };
}

function cloneOffsets(source: ReadonlyMap<string, number>): Map<string, number> {
  return new Map(source);
}

function setOffset(
  base: ReadonlyMap<string, number>,
  id: string,
  value: number,
  maxShift: number,
): Map<string, number> | undefined {
  if (Math.abs(value) > maxShift + EPS) return undefined;
  const next = cloneOffsets(base);
  if (Math.abs(value) <= EPS) next.delete(id);
  else next.set(id, value);
  const same = next.size === base.size && [...next].every(([k, v]) => base.get(k) === v);
  return same ? undefined : next;
}

/**
 * 规划小幅纵向位移以消除连线小弯折。
 * 返回空 `patches` 表示当前布局已无可行的改善（或本身已不可路由）。
 */
export function planAutoAdjust(
  canvas: CanvasModel,
  options: AutoAdjustOptions = {},
): AutoAdjustResult {
  const grid = options.grid ?? GRID_SIZE;
  const maxMismatch = options.maxMismatch ?? 2 * grid;
  const maxShift = options.maxShift ?? 2 * grid;
  const maxRounds = options.maxRounds ?? 6;
  const maxEvaluations = options.maxEvaluations ?? 240;
  const manualEdgeIds = options.manualEdgeIds;

  const nodeById = new Map<string, CanvasNode>(canvas.nodes.map((node) => [node.id, node]));
  const countedEdges = new Set<string>();
  const eligibleEdges = new Set<string>();
  for (const edge of canvas.edges) {
    if (manualEdgeIds?.has(edge.id)) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    countedEdges.add(edge.id);
    const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
    const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
    if (Math.abs(to[1] - from[1]) <= maxMismatch + EPS) {
      eligibleEdges.add(edge.id);
    }
  }

  const baseline = evaluateMetrics(canvas, new Map(), countedEdges, eligibleEdges, grid);
  let current = new Map<string, number>();
  let currentMetrics = baseline;
  let evaluations = 0;
  const incidentNodes = new Set<string>();

  for (let round = 0; round < maxRounds && evaluations < maxEvaluations; round += 1) {
    const candidates: Array<Map<string, number>> = [];
    const add = (next: Map<string, number> | undefined): void => {
      if (next) candidates.push(next);
    };

    for (const edge of canvas.edges) {
      if (!eligibleEdges.has(edge.id)) continue;
      incidentNodes.add(edge.source);
      incidentNodes.add(edge.target);
      if (edge.source === edge.target) continue;
      const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
      const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
      const deltaGrid = Math.round((to[1] - from[1]) / grid);
      if (deltaGrid === 0) continue;
      const sCur = current.get(edge.source) ?? 0;
      const tCur = current.get(edge.target) ?? 0;
      const delta = deltaGrid * grid;
      // 三种对齐策略：移动源、移动目标、两端各分担一部分
      const halfA = Math.trunc(deltaGrid / 2);
      const halfB = deltaGrid - halfA;
      add(setOffset(current, edge.source, sCur + delta, maxShift));
      add(setOffset(current, edge.target, tCur - delta, maxShift));
      if (halfA !== 0 || halfB !== 0) {
        const sNext = setOffset(current, edge.source, sCur + halfA * grid, maxShift);
        add(sNext && setOffset(sNext, edge.target, tCur - halfB * grid, maxShift));
        const sNext2 = setOffset(current, edge.source, sCur + halfB * grid, maxShift);
        add(sNext2 && setOffset(sNext2, edge.target, tCur - halfA * grid, maxShift));
      }
    }
    // 单模块 ±1 格探测：为被净距/通道阻挡的对齐提供过渡步
    for (const id of incidentNodes) {
      const v = current.get(id) ?? 0;
      add(setOffset(current, id, v + grid, maxShift));
      add(setOffset(current, id, v - grid, maxShift));
    }

    let bestOffsets: Map<string, number> | undefined;
    let bestMetrics = currentMetrics;
    for (const candidate of candidates) {
      if (evaluations >= maxEvaluations) break;
      const patches = offsetMapPatches(canvas, candidate);
      evaluations += 1;
      if (!isCanvasMoveFeasible(canvas, patches, grid)) continue;
      const metrics = evaluateMetrics(
        canvasWithOffsets(canvas, candidate, grid),
        candidate,
        countedEdges,
        eligibleEdges,
        grid,
      );
      if (metrics.score >= bestMetrics.score - EPS) continue;
      bestOffsets = candidate;
      bestMetrics = metrics;
    }
    if (!bestOffsets) break;
    current = bestOffsets;
    currentMetrics = bestMetrics;
  }

  const patches = offsetMapPatches(canvas, current);
  const finalMetrics = patches.length > 0
    ? currentMetrics
    : evaluateMetrics(canvas, new Map(), countedEdges, eligibleEdges, grid);
  return {
    patches,
    bendsBefore: baseline.bends,
    bendsAfter: finalMetrics.bends,
    mismatchBefore: baseline.mismatch,
    mismatchAfter: patches.length > 0 ? finalMetrics.mismatch : baseline.mismatch,
    evaluations,
    changed: patches.length > 0 && finalMetrics.bends < baseline.bends,
  };
}

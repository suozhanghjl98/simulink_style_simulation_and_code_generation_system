/**
 * 画布自动微调（纯函数，不依赖画布库 API，不读写 store）。
 *
 * 目标：当输入/输出端口的垂直高度只有微小差异、导致正交连线出现小弯折时，
 * 通过微调相关模块的纵向位置消除弯折；不改动语义、不大幅移动模块。
 *
 * 口径（保守优先）：
 * - 只调整纵向、按网格量化；单模块相对原位置的累计位移不超过 maxShift（默认 2 格 = 40px）；
 * - 只处理自动路由且端口垂直偏差不超过 maxMismatch（默认 2 格 = 40px）的连线；
 * - 每个候选位置必须通过 `evaluateCanvasMove`（模块净距 + 全部连线严格可路由），
 *   因此微调后画布的拖动门禁与微调前完全一致，不会把布局锁死；
 * - 评分以「总弯折数」为主，端口偏差为辅，累计位移为代价；仅当评分严格下降时采纳，
 *   且结果在一次评估预算内确定、可一步撤销。
 *
 * 性能策略：
 * 1. 连通区域筛除：按 eligible 连线求弱连通分量，筛除已对齐/无 eligible 连线的区域；
 *    候选只在单个分量内生成，分量之间不组合，避免跨区域噪声候选挤占预算；
 * 2. 复用可行性校验已算出的全量路由结果评分，避免同一几何路由两遍；
 * 3. 候选以规范化偏移键去重，并跨轮缓存已评估状态；
 * 4. 按「受影响边的端口偏差降幅」估计局部收益并排序，仅对高收益候选做全量校验；
 * 5. 评估次数随画布边数自适应，并设时间上限与零弯折/零偏差早停。
 *    严格可行性判定始终针对整个画布，不做近似；超时或预算耗尽时返回当前最优方案。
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
import { evaluateOrthogonalRouting, resolveAnchor, type RoutedEdge } from './routing';
import { evaluateCanvasMove } from './xyflow';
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
  /** 可行性校验次数上限（同时受规模自适应上限约束），默认不超过 240 */
  maxEvaluations?: number;
  /** 单分量单轮最多全量校验的高收益候选数，默认 6；留出预算给后续轮次与其余分量 */
  topK?: number;
  /** 时间预算上限（毫秒），默认 600；超时返回当前最优，避免大画布卡顿 */
  timeBudgetMs?: number;
  /** 含手工折点的连线 ID：不参与对齐候选，也不计入端口偏差评分 */
  manualEdgeIds?: ReadonlySet<string>;
}

export interface AutoAdjustResult {
  /** 最终纵向位移补丁（仅含 y 变化的模块，按节点顺序排列） */
  patches: NodeGeometryPatch[];
  bendsBefore: number;
  bendsAfter: number;
  /** eligible 连线的端口垂直偏差合计（px） */
  mismatchBefore: number;
  mismatchAfter: number;
  evaluations: number;
  /** 筛除后实际参与候选生成的连通区域数 */
  activeComponents: number;
  changed: boolean;
}

interface Component {
  key: string;
  nodeIds: Set<string>;
  edges: CanvasEdge[];
  mismatch: number;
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

interface Candidate {
  offsets: Map<string, number>;
  key: string;
  gain: number;
  move: number;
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

/** 与 isCanvasMoveFeasible 同口径的纵向位移后节点 y */
function shiftedY(node: CanvasNode, dy: number, grid: number): number {
  if (isThinCanvasNode(node)) {
    return thinNodeRect(
      {
        x: node.x,
        y: node.y + dy,
        w: node.w ?? DEFAULT_NODE_WIDTH,
        h: THIN_NODE_HEIGHT,
      },
      grid,
    ).y;
  }
  return quantizeToGrid(node.y + dy, grid);
}

function shiftedNode(node: CanvasNode, offsets: ReadonlyMap<string, number>, grid: number): CanvasNode {
  const dy = offsets.get(node.id);
  if (dy === undefined || Math.abs(dy) <= EPS) return node;
  return { ...node, y: shiftedY(node, dy, grid) };
}

function anchorMismatch(
  edge: CanvasEdge,
  nodeById: ReadonlyMap<string, CanvasNode>,
  offsets: ReadonlyMap<string, number>,
  grid: number,
): number {
  const source = nodeById.get(edge.source);
  const target = nodeById.get(edge.target);
  if (!source || !target) return 0;
  const from = resolveAnchor(shiftedNode(source, offsets, grid), edge.sourceHandle, true);
  const to = resolveAnchor(shiftedNode(target, offsets, grid), edge.targetHandle, false);
  return Math.abs(to[1] - from[1]);
}

/** 规范化键：以网格整数为单位、按 id 排序，保证等价偏移组合可被去重与缓存 */
function offsetKey(offsets: ReadonlyMap<string, number>, grid: number): string {
  const entries: Array<[string, number]> = [];
  for (const [id, dy] of offsets) {
    const steps = Math.round(dy / grid);
    if (steps !== 0) entries.push([id, steps]);
  }
  if (entries.length === 0) return '';
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.map(([id, steps]) => `${id}:${steps}`).join('|');
}

function moveCost(offsets: ReadonlyMap<string, number>, grid: number): number {
  let move = 0;
  for (const dy of offsets.values()) move += Math.abs(dy) / grid;
  return move;
}

function evaluateMetrics(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  routed: readonly RoutedEdge[],
  offsets: ReadonlyMap<string, number>,
  countedEdges: ReadonlySet<string>,
  eligibleEdges: ReadonlySet<string>,
  grid: number,
): Metrics {
  const nodeById = new Map<string, CanvasNode>(nodes.map((node) => [node.id, node]));
  const routedById = new Map<string, readonly (readonly [number, number])[]>(
    routed.map((item) => [item.id, item.points]),
  );
  let bends = 0;
  let mismatch = 0;
  for (const edge of edges) {
    if (!countedEdges.has(edge.id)) continue;
    const points = routedById.get(edge.id);
    if (points) bends += bendCount(points);
    if (!eligibleEdges.has(edge.id)) continue;
    const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
    const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
    mismatch += Math.abs(to[1] - from[1]);
  }
  return {
    bends,
    mismatch,
    score: BEND_WEIGHT * bends + MISMATCH_WEIGHT * mismatch + MOVE_WEIGHT * moveCost(offsets, grid),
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

/** 按 eligible 连线求弱连通分量；孤立节点与已对齐分量不产生候选 */
function buildComponents(
  canvas: CanvasModel,
  eligibleEdges: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, CanvasNode>,
  offsets: ReadonlyMap<string, number>,
  grid: number,
): Component[] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cursor = id;
    while (parent.get(cursor) !== cursor) {
      const next = parent.get(cursor)!;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const edge of canvas.edges) {
    if (!eligibleEdges.has(edge.id)) continue;
    if (edge.source === edge.target) continue;
    if (!parent.has(edge.source)) parent.set(edge.source, edge.source);
    if (!parent.has(edge.target)) parent.set(edge.target, edge.target);
    union(edge.source, edge.target);
  }
  const byRoot = new Map<string, Component>();
  for (const edge of canvas.edges) {
    if (!eligibleEdges.has(edge.id)) continue;
    const root = find(edge.source);
    let comp = byRoot.get(root);
    if (!comp) {
      comp = { key: root, nodeIds: new Set(), edges: [], mismatch: 0 };
      byRoot.set(root, comp);
    }
    comp.edges.push(edge);
    comp.nodeIds.add(edge.source);
    comp.nodeIds.add(edge.target);
    comp.mismatch += anchorMismatch(edge, nodeById, offsets, grid);
  }
  // 筛除已对齐分量（当前端口偏差全为 0）；按「单条边平均偏差」降序、边数升序优先处理，
  // 让高价值的小分量先获得预算，避免大分量独占评估次数
  return [...byRoot.values()]
    .filter((comp) => comp.mismatch > EPS)
    .sort(
      (a, b) =>
        b.mismatch / b.edges.length - a.mismatch / a.edges.length ||
        a.edges.length - b.edges.length ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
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
  const topK = options.topK ?? 6;
  const timeBudgetMs = options.timeBudgetMs ?? 600;
  const adaptiveEvaluations = Math.max(32, 16 + 4 * Math.min(canvas.edges.length, 64));
  const maxEvaluations = Math.min(options.maxEvaluations ?? 240, adaptiveEvaluations);
  const manualEdgeIds = options.manualEdgeIds;
  const start = performance.now();

  const nodeById = new Map<string, CanvasNode>(canvas.nodes.map((node) => [node.id, node]));
  const countedEdges = new Set<string>();
  const eligibleEdges = new Set<string>();
  const incidentEdgesByNode = new Map<string, CanvasEdge[]>();
  for (const edge of canvas.edges) {
    if (manualEdgeIds?.has(edge.id)) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    countedEdges.add(edge.id);
    const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
    const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
    if (Math.abs(to[1] - from[1]) <= maxMismatch + EPS) {
      eligibleEdges.add(edge.id);
      for (const id of [edge.source, edge.target]) {
        const list = incidentEdgesByNode.get(id);
        if (list) list.push(edge);
        else incidentEdgesByNode.set(id, [edge]);
      }
    }
  }

  const baselineRouted = evaluateOrthogonalRouting(canvas.nodes, canvas.edges, { grid });
  const initialComponents = buildComponents(canvas, eligibleEdges, nodeById, new Map(), grid);
  const baseline = evaluateMetrics(
    canvas.nodes,
    canvas.edges,
    baselineRouted.edges,
    new Map(),
    countedEdges,
    eligibleEdges,
    grid,
  );
  let current = new Map<string, number>();
  let currentMetrics = baseline;
  let evaluations = 0;
  const evaluatedKeys = new Set<string>(['']);
  const activeComponents = initialComponents.length;

  /** 局部收益估计：只重算偏移变化节点关联边的端口垂直偏差降幅 */
  const localGain = (candidate: ReadonlyMap<string, number>): number => {
    const affected = new Set<string>();
    for (const [id, dy] of candidate) {
      if ((current.get(id) ?? 0) !== dy) affected.add(id);
    }
    if (affected.size === 0) return 0;
    const seenEdges = new Set<string>();
    let gain = 0;
    for (const id of affected) {
      for (const edge of incidentEdgesByNode.get(id) ?? []) {
        if (seenEdges.has(edge.id)) continue;
        seenEdges.add(edge.id);
        gain +=
          anchorMismatch(edge, nodeById, current, grid) -
          anchorMismatch(edge, nodeById, candidate, grid);
      }
    }
    return gain;
  };

  for (let round = 0; round < maxRounds && evaluations < maxEvaluations; round += 1) {
    if (performance.now() - start > timeBudgetMs) break;
    const components = buildComponents(canvas, eligibleEdges, nodeById, current, grid);
    if (components.length === 0) break;
    let improved = false;

    for (const comp of components) {
      if (evaluations >= maxEvaluations || performance.now() - start > timeBudgetMs) break;
      const candidates = new Map<string, Candidate>();
      const add = (next: Map<string, number> | undefined): void => {
        if (!next) return;
        const key = offsetKey(next, grid);
        if (evaluatedKeys.has(key) || candidates.has(key)) return;
        candidates.set(key, { offsets: next, key, gain: 0, move: moveCost(next, grid) });
      };

      // 只在本连通分量内生成对齐候选与 ±1 格过渡步
      for (const edge of comp.edges) {
        if (edge.source === edge.target) continue;
        const from = resolveAnchor(shiftedNode(nodeById.get(edge.source)!, current, grid), edge.sourceHandle, true);
        const to = resolveAnchor(shiftedNode(nodeById.get(edge.target)!, current, grid), edge.targetHandle, false);
        const deltaGrid = Math.round((to[1] - from[1]) / grid);
        if (deltaGrid === 0) continue;
        const sCur = current.get(edge.source) ?? 0;
        const tCur = current.get(edge.target) ?? 0;
        const delta = deltaGrid * grid;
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
      for (const id of comp.nodeIds) {
        const v = current.get(id) ?? 0;
        add(setOffset(current, id, v + grid, maxShift));
        add(setOffset(current, id, v - grid, maxShift));
      }

      const ranked = [...candidates.values()];
      for (const candidate of ranked) candidate.gain = localGain(candidate.offsets);
      ranked.sort(
        (a, b) =>
          b.gain - a.gain ||
          a.move - b.move ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );

      let bestOffsets: Map<string, number> | undefined;
      let bestMetrics = currentMetrics;
      const limit = Math.min(ranked.length, topK);
      for (let i = 0; i < limit; i += 1) {
        if (evaluations >= maxEvaluations || performance.now() - start > timeBudgetMs) break;
        const candidate = ranked[i]!;
        evaluatedKeys.add(candidate.key);
        evaluations += 1;
        const patches = offsetMapPatches(canvas, candidate.offsets);
        const move = evaluateCanvasMove(canvas, patches, grid);
        if (!move.feasible) continue;
        const metrics = evaluateMetrics(
          move.nodes,
          canvas.edges,
          move.routed,
          candidate.offsets,
          countedEdges,
          eligibleEdges,
          grid,
        );
        if (metrics.score >= bestMetrics.score - EPS) continue;
        bestOffsets = candidate.offsets;
        bestMetrics = metrics;
      }
      if (bestOffsets) {
        current = bestOffsets;
        currentMetrics = bestMetrics;
        improved = true;
        if (bestMetrics.bends === 0 && bestMetrics.mismatch === 0) break;
      }
    }
    if (!improved) break;
  }

  const patches = offsetMapPatches(canvas, current);
  const finalMetrics = patches.length > 0
    ? currentMetrics
    : evaluateMetrics(
        canvas.nodes,
        canvas.edges,
        baselineRouted.edges,
        new Map(),
        countedEdges,
        eligibleEdges,
        grid,
      );
  return {
    patches,
    bendsBefore: baseline.bends,
    bendsAfter: finalMetrics.bends,
    mismatchBefore: baseline.mismatch,
    mismatchAfter: patches.length > 0 ? finalMetrics.mismatch : baseline.mismatch,
    evaluations,
    activeComponents,
    changed: patches.length > 0 && finalMetrics.bends < baseline.bends,
  };
}

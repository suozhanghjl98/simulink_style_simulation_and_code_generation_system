/**
 * 画布自动微调（纯函数，不依赖画布库 API，不读写 store）。
 *
 * 只调整纵向、按网格量化、单模块累计位移 <= maxShift；只处理自动路由且端口垂直偏差
 * <= maxMismatch 的连线；manualEdgeIds 完全忽略。任何采纳方案必须通过
 * `evaluateCanvasMove`（模块净距 + 全画布严格可路由），基线不可行时返回空补丁。
 *
 * 算法：对齐约束一次性求解 + 少量全画布严格校验（GD 2013 / HOLA 2015 对齐投影思想）。
 * 按端口共线等式建并查集对齐组，每组一次求出最小位移投影解；独立分量互不相交，
 * 将其候选按层级合并为联合候选做一次性严格校验，只采纳评分严格下降的最优方案。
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
import { evaluateCanvasMove, hasCanvasMoveClearanceConflict } from './xyflow';
import type { NodeGeometryPatch } from './events';

export interface AutoAdjustOptions {
  /** 网格步长，默认 GRID_SIZE */
  grid?: number;
  /** 参与对齐的最大端口垂直偏差，默认 2 个网格 */
  maxMismatch?: number;
  /** 单模块最大累计纵向位移，默认 2 个网格 */
  maxShift?: number;
  /** 兼容保留：一次性求解不再进行多轮搜索 */
  maxRounds?: number;
  /** 严格可行性校验次数上限（同时受一次性校验上限约束），默认不超过 240 */
  maxEvaluations?: number;
  /** 单分量校验名额基准，默认 4；用于确定一次性校验预算 */
  topK?: number;
  /** 兼容保留：一次性求解不再按时间预算提前退出，以保证确定性 */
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

const EPS = 1e-9;
const BEND_WEIGHT = 10;
const MISMATCH_WEIGHT = 0.5;
const MOVE_WEIGHT = 2;
/** 一次性严格校验的候选数上限区间 */
const MIN_VALIDATIONS = 8;
const MAX_VALIDATIONS = 12;
const NO_OFFSETS = new Map<string, number>();

function makeUnionFind() {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    for (let cur = id; parent.has(cur) && parent.get(cur) !== cur; ) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  return {
    find,
    union: (a: string, b: string): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    },
  };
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

function offsetMapPatches(canvas: CanvasModel, offsets: ReadonlyMap<string, number>): NodeGeometryPatch[] {
  const patches: NodeGeometryPatch[] = [];
  for (const node of canvas.nodes) {
    const dy = offsets.get(node.id);
    if (dy !== undefined && Math.abs(dy) > EPS) patches.push({ id: node.id, y: node.y + dy });
  }
  return patches;
}

/** 与 isCanvasMoveFeasible 同口径的纵向位移后节点 y */
function shiftedY(node: CanvasNode, dy: number, grid: number): number {
  return isThinCanvasNode(node)
    ? thinNodeRect({ x: node.x, y: node.y + dy, w: node.w ?? DEFAULT_NODE_WIDTH, h: THIN_NODE_HEIGHT }, grid).y
    : quantizeToGrid(node.y + dy, grid);
}

function anchorMismatch(
  edge: CanvasEdge, nodeById: ReadonlyMap<string, CanvasNode>,
  offsets: ReadonlyMap<string, number>, grid: number,
): number {
  const source = nodeById.get(edge.source);
  const target = nodeById.get(edge.target);
  if (!source || !target) return 0;
  const shifted = (node: CanvasNode, id: string): CanvasNode => {
    const dy = offsets.get(id) ?? 0;
    return Math.abs(dy) <= EPS ? node : { ...node, y: shiftedY(node, dy, grid) };
  };
  const from = resolveAnchor(shifted(source, edge.source), edge.sourceHandle, true);
  const to = resolveAnchor(shifted(target, edge.target), edge.targetHandle, false);
  return Math.abs(to[1] - from[1]);
}

/** 规范化键：以网格整数为单位、按 id 排序，保证等价偏移组合可被去重 */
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

function quantizeStep(value: number, grid: number, maxShift: number): number {
  const limit = Math.max(0, Math.floor(maxShift / grid + EPS));
  return Math.max(-limit, Math.min(limit, Math.round(value / grid))) * grid;
}

/** 目标 Y 量化到网格；半格平局向下取整，避免无谓上移 */
function quantizeTargetY(value: number, grid: number): number {
  return Math.floor(value / grid + 0.5 - EPS) * grid;
}

function moveCost(offsets: ReadonlyMap<string, number>, grid: number): number {
  let move = 0;
  for (const dy of offsets.values()) move += Math.abs(dy) / grid;
  return move;
}

function evaluateMetrics(
  nodes: readonly CanvasNode[], edges: readonly CanvasEdge[], routed: readonly RoutedEdge[],
  offsets: ReadonlyMap<string, number>, countedEdges: ReadonlySet<string>,
  eligibleEdges: ReadonlySet<string>, grid: number,
): Metrics {
  const nodeById = new Map<string, CanvasNode>(nodes.map((node) => [node.id, node]));
  const routedById = new Map(routed.map((item) => [item.id, item.points]));
  let bends = 0;
  let mismatch = 0;
  for (const edge of edges) {
    if (!countedEdges.has(edge.id)) continue;
    const points = routedById.get(edge.id);
    if (points) bends += bendCount(points);
    if (eligibleEdges.has(edge.id)) {
      const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true);
      const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false);
      mismatch += Math.abs(to[1] - from[1]);
    }
  }
  return {
    bends,
    mismatch,
    score: BEND_WEIGHT * bends + MISMATCH_WEIGHT * mismatch + MOVE_WEIGHT * moveCost(offsets, grid),
  };
}

function setOffset(
  base: ReadonlyMap<string, number>, id: string, value: number, maxShift: number,
): Map<string, number> | undefined {
  if (Math.abs(value) > maxShift + EPS) return undefined;
  const next = new Map(base);
  if (Math.abs(value) <= EPS) next.delete(id);
  else next.set(id, value);
  return next.size === base.size && [...next].every(([k, v]) => base.get(k) === v) ? undefined : next;
}

/** 按 eligible 连线求弱连通分量；孤立节点与已对齐分量不产生候选 */
function buildComponents(
  canvas: CanvasModel,
  eligibleEdges: ReadonlySet<string>,
  nodeById: ReadonlyMap<string, CanvasNode>,
  grid: number,
): Component[] {
  const uf = makeUnionFind();
  for (const edge of canvas.edges) {
    if (!eligibleEdges.has(edge.id) || edge.source === edge.target) continue;
    uf.union(edge.source, edge.target);
  }
  const byRoot = new Map<string, Component>();
  for (const edge of canvas.edges) {
    if (!eligibleEdges.has(edge.id)) continue;
    const root = uf.find(edge.source);
    let comp = byRoot.get(root);
    if (!comp) {
      comp = { key: root, nodeIds: new Set(), edges: [], mismatch: 0 };
      byRoot.set(root, comp);
    }
    comp.edges.push(edge);
    comp.nodeIds.add(edge.source);
    comp.nodeIds.add(edge.target);
    comp.mismatch += anchorMismatch(edge, nodeById, NO_OFFSETS, grid);
  }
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
 * 对齐约束一次性求解：并查集归并通过共线等式 `dy_dst - dy_src ≈ fromY - toY` 绑定的节点，
 * 对每组先求每节点受影响端口的平均 y，再按节点 eligible 边度数加权求目标 Y，
 * 量化并裁剪 dy 到 [-maxShift, maxShift]。
 */
function solveAlignmentGroup(
  edges: readonly CanvasEdge[],
  nodeById: ReadonlyMap<string, CanvasNode>,
  grid: number,
  maxShift: number,
): Map<string, number> {
  const uf = makeUnionFind();
  const nodes = new Map<string, { sum: number; count: number; degree: number }>();
  for (const edge of edges) {
    if (edge.source === edge.target) continue;
    uf.union(edge.source, edge.target);
    const from = resolveAnchor(nodeById.get(edge.source), edge.sourceHandle, true)[1];
    const to = resolveAnchor(nodeById.get(edge.target), edge.targetHandle, false)[1];
    for (const [id, y] of [[edge.source, from], [edge.target, to]] as const) {
      const acc = nodes.get(id) ?? { sum: 0, count: 0, degree: 0 };
      acc.sum += y;
      acc.count += 1;
      acc.degree += 1;
      nodes.set(id, acc);
    }
  }
  const groups = new Map<string, typeof nodes>();
  for (const [id, acc] of nodes) {
    const root = uf.find(id);
    const group = groups.get(root) ?? new Map();
    group.set(id, acc);
    groups.set(root, group);
  }
  const offsets = new Map<string, number>();
  for (const group of groups.values()) {
    let weightSum = 0;
    let ySum = 0;
    for (const acc of group.values()) {
      weightSum += acc.degree;
      ySum += acc.degree * (acc.sum / acc.count);
    }
    if (weightSum <= 0) continue;
    const targetY = quantizeTargetY(ySum / weightSum, grid);
    for (const [id, acc] of group) {
      const dy = quantizeStep(targetY - acc.sum / acc.count, grid, maxShift);
      if (Math.abs(dy) > EPS) offsets.set(id, dy);
    }
  }
  return offsets;
}

/** 候选的一阶评分改善估计（纯局部几何，不触发全量路由） */
function localGain(
  candidate: ReadonlyMap<string, number>,
  incidentEdgesByNode: ReadonlyMap<string, CanvasEdge[]>,
  nodeById: ReadonlyMap<string, CanvasNode>,
  grid: number,
): number {
  if (candidate.size === 0) return 0;
  const seenEdges = new Set<string>();
  let gain = 0;
  for (const id of candidate.keys()) {
    for (const edge of incidentEdgesByNode.get(id) ?? []) {
      if (seenEdges.has(edge.id)) continue;
      seenEdges.add(edge.id);
      const before = anchorMismatch(edge, nodeById, NO_OFFSETS, grid);
      const after = anchorMismatch(edge, nodeById, candidate, grid);
      gain += MISMATCH_WEIGHT * (before - after);
      if (before > EPS && after <= EPS) gain += BEND_WEIGHT * 2;
      else if (before <= EPS && after > EPS) gain -= BEND_WEIGHT * 2;
    }
  }
  return gain - MOVE_WEIGHT * moveCost(candidate, grid);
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
  const topK = options.topK ?? 4;
  const maxEvaluations = options.maxEvaluations ?? 240;
  const manualEdgeIds = options.manualEdgeIds;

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
  const components = buildComponents(canvas, eligibleEdges, nodeById, grid);
  const activeComponents = components.length;
  const baseline = evaluateMetrics(
    canvas.nodes, canvas.edges, baselineRouted.edges, NO_OFFSETS,
    countedEdges, eligibleEdges, grid,
  );
  if (!baselineRouted.feasible || activeComponents === 0 ||
      (baseline.bends === 0 && baseline.mismatch === 0)) {
    return {
      patches: [], bendsBefore: baseline.bends, bendsAfter: baseline.bends,
      mismatchBefore: baseline.mismatch, mismatchAfter: baseline.mismatch,
      evaluations: 0, activeComponents, changed: false,
    };
  }

  const candidatesByComp = new Map<string, Candidate[]>();
  const addCandidate = (compKey: string, offsets: Map<string, number> | undefined, seen: Set<string>): void => {
    if (!offsets) return;
    const key = offsetKey(offsets, grid);
    if (key === '' || seen.has(key)) return;
    if (hasCanvasMoveClearanceConflict(canvas, offsetMapPatches(canvas, offsets), grid)) return;
    seen.add(key);
    const candidate: Candidate = {
      offsets, key,
      gain: localGain(offsets, incidentEdgesByNode, nodeById, grid),
      move: moveCost(offsets, grid),
    };
    const list = candidatesByComp.get(compKey);
    if (list) list.push(candidate);
    else candidatesByComp.set(compKey, [candidate]);
  };

  for (const comp of components) {
    const seen = new Set<string>();
    // 每个对齐组 1 个主候选 + 少量 O(eligible 边数) 降级候选
    addCandidate(comp.key, solveAlignmentGroup(comp.edges, nodeById, grid, maxShift), seen);
    const fallback = new Map<string, Map<string, number>>();
    const addFallback = (next: Map<string, number> | undefined): void => {
      if (!next) return;
      const key = offsetKey(next, grid);
      if (key !== '' && !seen.has(key)) fallback.set(key, next);
    };
    for (const edge of comp.edges) {
      if (edge.source === edge.target) continue;
      const from = resolveAnchor(nodeById.get(edge.source)!, edge.sourceHandle, true);
      const to = resolveAnchor(nodeById.get(edge.target)!, edge.targetHandle, false);
      const deltaGrid = Math.round((to[1] - from[1]) / grid);
      if (deltaGrid === 0) continue;
      addFallback(setOffset(NO_OFFSETS, edge.source, deltaGrid * grid, maxShift));
      addFallback(setOffset(NO_OFFSETS, edge.target, -deltaGrid * grid, maxShift));
      const halfA = Math.trunc(deltaGrid / 2);
      const halfB = deltaGrid - halfA;
      for (const [a, b] of [[halfA, halfB], [halfB, halfA]]) {
        if (a === 0 && b === 0) continue;
        const s = setOffset(NO_OFFSETS, edge.source, a * grid, maxShift);
        addFallback(s && setOffset(s, edge.target, -b * grid, maxShift));
      }
    }
    for (const id of comp.nodeIds) {
      addFallback(setOffset(NO_OFFSETS, id, grid, maxShift));
      addFallback(setOffset(NO_OFFSETS, id, -grid, maxShift));
    }
    const ranked = [...fallback.values()]
      .map((offsets) => ({
        offsets, key: offsetKey(offsets, grid),
        gain: localGain(offsets, incidentEdgesByNode, nodeById, grid),
        move: moveCost(offsets, grid),
      }))
      .sort((a, b) => b.gain - a.gain || a.move - b.move || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const item of ranked.slice(0, 4)) addCandidate(comp.key, item.offsets, seen);
  }

  // 一次性全量校验：独立分量节点互不相交，按层级合并为联合候选，
  // 使每个分量都能在一次求解中同时获得改善，且预算不被靠前分量独占
  const budget = Math.min(
    Math.max(0, maxEvaluations),
    Math.max(MIN_VALIDATIONS, Math.min(MAX_VALIDATIONS, Math.max(1, topK) * activeComponents)),
  );
  const compOrder = components.map((comp) => comp.key).filter((key) => candidatesByComp.has(key));
  const chosen: Candidate[] = [];
  const chosenKeys = new Set<string>();
  const addCombined = (offsets: Map<string, number>): void => {
    const key = offsetKey(offsets, grid);
    if (key === '' || chosenKeys.has(key)) return;
    if (hasCanvasMoveClearanceConflict(canvas, offsetMapPatches(canvas, offsets), grid)) return;
    chosenKeys.add(key);
    chosen.push({ offsets, key, gain: 0, move: moveCost(offsets, grid) });
  };
  const unionAt = (pick: (list: Candidate[]) => Candidate | undefined): Map<string, number> => {
    const merged = new Map<string, number>();
    for (const compKey of compOrder) {
      const item = pick(candidatesByComp.get(compKey)!);
      if (item) for (const [id, dy] of item.offsets) merged.set(id, dy);
    }
    return merged;
  };
  const bestGain = (list: Candidate[]): Candidate =>
    list.reduce((best, cur) => cur.gain > best.gain || (cur.gain === best.gain && cur.move < best.move) ? cur : best);
  addCombined(unionAt((list) => list[0])); // 各分量主候选联合
  addCombined(unionAt(bestGain)); // 各分量最高局部收益联合
  const maxLevels = Math.min(4, Math.max(2, Math.ceil(budget / 2)));
  for (let level = 1; level < maxLevels && chosen.length < budget; level += 1) {
    addCombined(unionAt((list) => list[level]));
  }

  let bestOffsets: Map<string, number> | undefined;
  let bestMetrics = baseline;
  let evaluations = 0;
  for (const candidate of chosen) {
    if (evaluations >= budget) break;
    evaluations += 1;
    const patches = offsetMapPatches(canvas, candidate.offsets);
    const move = evaluateCanvasMove(canvas, patches, grid);
    if (!move.feasible) continue;
    const metrics = evaluateMetrics(
      move.nodes, canvas.edges, move.routed, candidate.offsets,
      countedEdges, eligibleEdges, grid,
    );
    if (metrics.score >= bestMetrics.score - EPS) continue;
    bestOffsets = candidate.offsets;
    bestMetrics = metrics;
    if (metrics.bends === 0 && metrics.mismatch === 0) break;
  }

  const patches = bestOffsets ? offsetMapPatches(canvas, bestOffsets) : [];
  return {
    patches,
    bendsBefore: baseline.bends,
    bendsAfter: patches.length > 0 ? bestMetrics.bends : baseline.bends,
    mismatchBefore: baseline.mismatch,
    mismatchAfter: patches.length > 0 ? bestMetrics.mismatch : baseline.mismatch,
    evaluations,
    activeComponents,
    changed: patches.length > 0 && bestMetrics.bends < baseline.bends,
  };
}

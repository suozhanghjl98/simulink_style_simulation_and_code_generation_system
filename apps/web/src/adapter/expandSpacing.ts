/**
 * 画布间距按需扩展与粘连拆分（纯函数，不依赖画布库 API，不读写 store）。
 *
 * 仅在存在「粘连」（普通模块净距小于一条布线通道，即 2 格）时才触发调整；
 * 先以包围盒中心为不动点，按最小必要倍率等比放大全部模块坐标并量化到网格，
 * 严格保持相对方位、模块尺寸、语义与连线；若全局放大后仍有粘连模块对，
 * 再沿其主要分离轴做局部拆开，直到粘连消除或无法在不破坏可编辑性的前提下继续。
 */
import type { CanvasModel, CanvasNode } from '@ode/contracts';
import { GRID_SIZE, isThinCanvasNode, quantizeToGrid } from './geometry';
import { applyNodeGeometryPatches, evaluateCanvasMove, hasCanvasMoveClearanceConflict } from './xyflow';
import type { NodeGeometryPatch } from './events';

export interface ExpandSpacingOptions {
  /** 网格步长，默认 GRID_SIZE */
  grid?: number;
  /** 从小到大尝试的放大倍率，默认 [1.5, 2, 3, 4] */
  factors?: readonly number[];
  /** 普通模块间期望的最小净距（留出一条布线通道），默认 2 * grid */
  minGap?: number;
  /** 局部拆开最多迭代轮数，默认 32 */
  maxSeparationRounds?: number;
}

export interface ExpandSpacingResult {
  /** 最终节点位置补丁（仅含实际变化的模块，按节点顺序排列） */
  patches: NodeGeometryPatch[];
  /** 本轮采纳的全局倍率；未采纳时为 1 */
  factor: number;
  /** 采纳方案是否通过全画布严格可路由校验 */
  feasible: boolean;
  /** strict 路由首个失败前通过的连线数（基线 / 采纳方案） */
  routedBeforeFailure: number;
  baselineRoutedBeforeFailure: number;
  /** 最小模块净距（px，基线 / 采纳方案） */
  minGapBefore: number;
  minGapAfter: number;
  /** 粘连模块对数量（基线 / 采纳方案） */
  adhesionBefore: number;
  adhesionAfter: number;
  /** 是否在全局放大后执行了局部拆开 */
  separated: boolean;
  changed: boolean;
}

interface AdhesionPair {
  a: CanvasNode;
  b: CanvasNode;
  /** 沿主轴的分离距离；相交或贴边为 0 */
  sep: number;
  gapX: number;
  gapY: number;
}

const EPS = 1e-9;
const DEFAULT_FACTORS: readonly number[] = Object.freeze([1.5, 2, 3, 4]);
const DEFAULT_MAX_ROUNDS = 32;

function isThin(node: CanvasNode): boolean {
  return node.data?.thin === true || isThinCanvasNode(node);
}

function rectsOverlap(a: CanvasNode, b: CanvasNode): boolean {
  const ax = a.x + (a.w ?? 0);
  const ay = a.y + (a.h ?? 0);
  const bx = b.x + (b.w ?? 0);
  const by = b.y + (b.h ?? 0);
  return a.x < bx && b.x < ax && a.y < by && b.y < ay;
}

function gapOf(a: CanvasNode, b: CanvasNode): { sep: number; gapX: number; gapY: number } {
  const ax = a.x + (a.w ?? 0);
  const ay = a.y + (a.h ?? 0);
  const gapX = Math.max(0, a.x - (b.x + (b.w ?? 0)), b.x - ax);
  const gapY = Math.max(0, a.y - (b.y + (b.h ?? 0)), b.y - ay);
  const sep = gapX > 0 || gapY > 0 ? Math.max(gapX, gapY) : 0;
  return { sep, gapX, gapY };
}

/**
 * 粘连口径与 `clearanceConflict` 对齐：薄型模块仅禁止相交；
 * 普通模块之间需留出至少 minGap（默认 2 格，即一条可布线通道）。
 */
function isAdhesion(a: CanvasNode, b: CanvasNode, sep: number, minGap: number): boolean {
  return isThin(a) || isThin(b) ? rectsOverlap(a, b) : sep < minGap - EPS;
}

function adhesionPairs(nodes: readonly CanvasNode[], minGap: number): AdhesionPair[] {
  const result: AdhesionPair[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]!;
      const { sep, gapX, gapY } = gapOf(a, b);
      if (isAdhesion(a, b, sep, minGap)) result.push({ a, b, sep, gapX, gapY });
    }
  }
  return result;
}

function minSeparation(nodes: readonly CanvasNode[], minGap: number): number {
  let min = Infinity;
  for (let i = 0; i < nodes.length; i += 1) {
    const a = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j += 1) {
      const b = nodes[j]!;
      if (isThin(a) || isThin(b)) {
        if (rectsOverlap(a, b)) return 0;
        continue;
      }
      min = Math.min(min, gapOf(a, b).sep);
    }
  }
  return Number.isFinite(min) ? min : 0;
}

/** 任意两模块中心的左/右、上/下关系不被翻转（原本完全重合的对允许拆开） */
function preservesRelativeOrder(
  before: readonly CanvasNode[],
  after: readonly CanvasNode[],
): boolean {
  for (let i = 0; i < before.length; i += 1) {
    for (let j = i + 1; j < before.length; j += 1) {
      const a = before[i]!;
      const b = before[j]!;
      const c = after[i]!;
      const d = after[j]!;
      const ox = Math.sign(a.x + (a.w ?? 0) / 2 - (b.x + (b.w ?? 0) / 2));
      const nx = Math.sign(c.x + (c.w ?? 0) / 2 - (d.x + (d.w ?? 0) / 2));
      if (ox !== 0 && nx !== ox) return false;
      const oy = Math.sign(a.y + (a.h ?? 0) / 2 - (b.y + (b.h ?? 0) / 2));
      const ny = Math.sign(c.y + (c.h ?? 0) / 2 - (d.y + (d.h ?? 0) / 2));
      if (oy !== 0 && ny !== oy) return false;
    }
  }
  return true;
}

function canvasWithNodes(canvas: CanvasModel, nodes: readonly CanvasNode[]): CanvasModel {
  return { ...canvas, nodes: [...nodes] };
}

function diffPatches(
  before: readonly CanvasNode[],
  after: readonly CanvasNode[],
): NodeGeometryPatch[] {
  const patches: NodeGeometryPatch[] = [];
  for (let i = 0; i < before.length; i += 1) {
    const a = before[i]!;
    const b = after[i]!;
    if (Math.abs(a.x - b.x) > EPS || Math.abs(a.y - b.y) > EPS) {
      patches.push({ id: a.id, x: b.x, y: b.y });
    }
  }
  return patches;
}

interface Candidate {
  patches: NodeGeometryPatch[];
  nodes: CanvasNode[];
  displacement: number;
}

/** 单对粘连模块的候选拆开位移：沿主要分离轴把两者推开，保持原有相对方向 */
function separationCandidates(
  pair: AdhesionPair,
  nodes: readonly CanvasNode[],
  grid: number,
  minGap: number,
): Candidate[] {
  const { a, b, gapX, gapY } = pair;
  const axes: Array<'x' | 'y'> = gapY >= gapX ? ['y', 'x'] : ['x', 'y'];
  const required = isThin(a) || isThin(b) ? grid : minGap;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const candidates: Candidate[] = [];
  const seen = new Set<string>();

  const add = (idA: string, dxA: number, dyA: number, idB: string, dxB: number, dyB: number) => {
    const patches: NodeGeometryPatch[] = [];
    const origA = byId.get(idA)!;
    const origB = byId.get(idB)!;
    const xA = quantizeToGrid(origA.x + dxA, grid);
    const yA = quantizeToGrid(origA.y + dyA, grid);
    const xB = quantizeToGrid(origB.x + dxB, grid);
    const yB = quantizeToGrid(origB.y + dyB, grid);
    if (Math.min(xA, yA, xB, yB) < 0) return;
    if (idA !== idB) patches.push({ id: idA, x: xA, y: yA });
    patches.push({ id: idB, x: xB, y: yB });
    const key = patches.map((p) => `${p.id}:${p.x},${p.y}`).sort().join('|');
    if (seen.has(key)) return;
    seen.add(key);
    const { nodes: trial } = applyNodeGeometryPatches(canvasOf(nodes), patches, grid);
    const displacement = patches.reduce((sum, p) => {
      const orig = byId.get(p.id)!;
      return sum + Math.abs((p.x ?? orig.x) - orig.x) + Math.abs((p.y ?? orig.y) - orig.y);
    }, 0);
    candidates.push({ patches, nodes: trial, displacement });
  };

  for (const axis of axes) {
    const aPos = axis === 'x' ? a.x : a.y;
    const bPos = axis === 'x' ? b.x : b.y;
    const aSize = axis === 'x' ? (a.w ?? 0) : (a.h ?? 0);
    const bSize = axis === 'x' ? (b.w ?? 0) : (b.h ?? 0);
    const ca = aPos + aSize / 2;
    const cb = bPos + bSize / 2;
    // dir 为 a 远离 b 的方向；对称情况按节点顺序确定，避免来回抖动
    const dir = ca <= cb ? -1 : 1;
    // 带符号净距：相交/贴边时为负值，推开所需位移 = 目标净距 - 带符号净距
    const signedGap = dir === -1 ? bPos - (aPos + aSize) : aPos - (bPos + bSize);
    const needed = Math.max(grid, required - signedGap);
    const step = Math.max(grid, Math.ceil(needed / grid) * grid);
    const half = Math.ceil(needed / (2 * grid)) * grid;
    add(
      a.id,
      axis === 'x' ? dir * step : 0,
      axis === 'y' ? dir * step : 0,
      b.id,
      0,
      0,
    );
    add(
      a.id,
      0,
      0,
      b.id,
      axis === 'x' ? -dir * step : 0,
      axis === 'y' ? -dir * step : 0,
    );
    if (half > 0 && half * 2 >= step) {
      add(
        a.id,
        axis === 'x' ? dir * half : 0,
        axis === 'y' ? dir * half : 0,
        b.id,
        axis === 'x' ? -dir * half : 0,
        axis === 'y' ? -dir * half : 0,
      );
    }
  }
  return candidates;
}

/** 仅为 applyNodeGeometryPatches 提供画布上下文（边不参与几何量化） */
function canvasOf(nodes: readonly CanvasNode[]): CanvasModel {
  return { nodes: [...nodes], edges: [] };
}

/** 纯几何贪心拆开：每轮选择使粘连对减少最多、位移最小的合法候选 */
function separateAdhesionGreedy(
  canvas: CanvasModel,
  startNodes: readonly CanvasNode[],
  grid: number,
  minGap: number,
  maxRounds: number,
): CanvasNode[][] {
  const snapshots: CanvasNode[][] = [[...startNodes]];
  let current = [...startNodes];
  for (let round = 0; round < maxRounds; round += 1) {
    const pairs = adhesionPairs(current, minGap);
    if (pairs.length === 0) break;
    let choice: { nodes: CanvasNode[]; adhesion: number; displacement: number } | undefined;
    for (const pair of pairs) {
      for (const cand of separationCandidates(pair, current, grid, minGap)) {
        if (!preservesRelativeOrder(canvas.nodes, cand.nodes)) continue;
        if (hasCanvasMoveClearanceConflict(canvasWithNodes(canvas, current), cand.patches, grid)) continue;
        const adhesion = adhesionPairs(cand.nodes, minGap).length;
        if (adhesion >= pairs.length) continue;
        if (
          !choice ||
          adhesion < choice.adhesion ||
          (adhesion === choice.adhesion && cand.displacement < choice.displacement)
        ) {
          choice = { nodes: cand.nodes, adhesion, displacement: cand.displacement };
        }
      }
    }
    if (!choice) break;
    current = choice.nodes;
    snapshots.push(current);
  }
  return snapshots;
}

type Evaluation = ReturnType<typeof evaluateCanvasMove>;

/** 候选不得破坏既有可编辑性：原本可路由则必须仍可路由，原本锁死则不得减少路由前缀 */
function acceptable(
  evaluation: Evaluation,
  currentFeasible: boolean,
  currentRouted: number,
): boolean {
  return currentFeasible ? evaluation.feasible : evaluation.routed.length >= currentRouted;
}

/**
 * 规划按需间距扩展与粘连拆分。
 * 返回空 `patches` 表示画布无粘连（无需调整），或不存在不恶化可编辑性的方案。
 */
export function planExpandSpacing(
  canvas: CanvasModel,
  options: ExpandSpacingOptions = {},
): ExpandSpacingResult {
  const grid = options.grid ?? GRID_SIZE;
  const minGap = options.minGap ?? 2 * grid;
  const factors = (options.factors ?? DEFAULT_FACTORS)
    .filter((factor) => Number.isFinite(factor) && factor > 1 + EPS)
    .sort((a, b) => a - b);
  const nodes = canvas.nodes;
  const adhesionBefore = adhesionPairs(nodes, minGap).length;
  const minGapBefore = minSeparation(nodes, minGap);
  const empty: ExpandSpacingResult = {
    patches: [], factor: 1, feasible: true,
    routedBeforeFailure: 0, baselineRoutedBeforeFailure: 0,
    minGapBefore, minGapAfter: minGapBefore,
    adhesionBefore, adhesionAfter: adhesionBefore,
    separated: false, changed: false,
  };
  // 必要调整门禁：无粘连模块对时一律不扩大
  if (nodes.length < 2 || adhesionBefore === 0 || factors.length === 0) return empty;

  const baseline = evaluateCanvasMove(canvas, [], grid);
  empty.feasible = baseline.feasible;
  empty.baselineRoutedBeforeFailure = baseline.routed.length;
  empty.routedBeforeFailure = baseline.routed.length;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + (node.w ?? 0));
    maxY = Math.max(maxY, node.y + (node.h ?? 0));
  }
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;

  interface Choice {
    patches: NodeGeometryPatch[];
    nodes: CanvasNode[];
    factor: number;
    evaluation: Evaluation;
    adhesion: number;
    gap: number;
  }
  let best: Choice | undefined;

  const consider = (choice: Choice): void => {
    if (!acceptable(choice.evaluation, best ? best.evaluation.feasible : baseline.feasible,
      best ? best.evaluation.routed.length : baseline.routed.length)) return;
    if (
      !best ||
      choice.adhesion < best.adhesion ||
      (choice.adhesion === best.adhesion &&
        (Number(choice.evaluation.feasible) > Number(best.evaluation.feasible) ||
          (choice.evaluation.feasible === best.evaluation.feasible &&
            (choice.evaluation.routed.length > best.evaluation.routed.length ||
              (choice.evaluation.routed.length === best.evaluation.routed.length &&
                (choice.factor < best.factor ||
                  (choice.factor === best.factor && choice.gap > best.gap)))))))
    ) {
      best = choice;
    }
  };

  for (const factor of factors) {
    const scaled = nodes.map((node) => ({
      id: node.id,
      x: quantizeToGrid(centerX + (node.x - centerX) * factor, grid),
      y: quantizeToGrid(centerY + (node.y - centerY) * factor, grid),
    }));
    // 中心不动点缩放可能使左上角越出画布原点，整体平移回非负坐标（不改变相对间距）
    const shiftX = Math.min(0, ...scaled.map((item) => item.x));
    const shiftY = Math.min(0, ...scaled.map((item) => item.y));
    const patches: NodeGeometryPatch[] = [];
    for (const item of scaled) {
      const x = item.x - shiftX;
      const y = item.y - shiftY;
      const original = nodes.find((node) => node.id === item.id)!;
      if (Math.abs(x - original.x) > EPS || Math.abs(y - original.y) > EPS) {
        patches.push({ id: item.id, x, y });
      }
    }
    if (patches.length === 0) continue;
    if (hasCanvasMoveClearanceConflict(canvas, patches, grid)) continue;
    const evaluation = evaluateCanvasMove(canvas, patches, grid);
    if (!acceptable(evaluation, baseline.feasible, baseline.routed.length)) continue;
    if (!preservesRelativeOrder(nodes, evaluation.nodes)) continue;
    const adhesion = adhesionPairs(evaluation.nodes, minGap).length;
    if (adhesion === 0 && !evaluation.feasible) continue;
    consider({
      patches,
      nodes: evaluation.nodes,
      factor,
      evaluation,
      adhesion,
      gap: minSeparation(evaluation.nodes, minGap),
    });
    // 已用最小必要倍率消除全部粘连且保持可编辑：不再无谓放大画布
    if (adhesion === 0 && evaluation.feasible) break;
  }
  // 全局倍率均无法产生位移（例如两模块完全重合、缩放中心不变）时，
  // 仍以当前布局为起点进入局部拆开阶段
  if (!best) {
    best = {
      patches: [], nodes: baseline.nodes, factor: 1, evaluation: baseline,
      adhesion: adhesionBefore, gap: minGapBefore,
    };
  }

  let chosen: Choice = best;
  let separated = false;
  const remaining = adhesionPairs(chosen.nodes, minGap).length;
  if (remaining > 0) {
    const maxRounds = Math.min(options.maxSeparationRounds ?? DEFAULT_MAX_ROUNDS, remaining * 2 + 4);
    const snapshots = separateAdhesionGreedy(canvas, chosen.nodes, grid, minGap, maxRounds);
    // 路由评估开销较高：仅检验末尾与中间快照，取不恶化可编辑性的最优者
    const trialIndices = Array.from(new Set([
      snapshots.length - 1,
      Math.floor(snapshots.length / 2),
    ])).filter((index) => index > 0);
    for (const index of trialIndices) {
      const trialNodes = snapshots[index]!;
      const patches = diffPatches(nodes, trialNodes);
      if (patches.length === 0) continue;
      if (hasCanvasMoveClearanceConflict(canvas, patches, grid)) continue;
      const evaluation = evaluateCanvasMove(canvas, patches, grid);
      if (!acceptable(evaluation, baseline.feasible, baseline.routed.length)) continue;
      const adhesion = adhesionPairs(evaluation.nodes, minGap).length;
      if (adhesion >= chosen.adhesion) continue;
      chosen = {
        patches, nodes: evaluation.nodes, factor: chosen.factor,
        evaluation, adhesion, gap: minSeparation(evaluation.nodes, minGap),
      };
      separated = true;
      break;
    }
  }

  return {
    patches: chosen.patches,
    factor: chosen.factor,
    feasible: chosen.evaluation.feasible,
    routedBeforeFailure: chosen.evaluation.routed.length,
    baselineRoutedBeforeFailure: baseline.routed.length,
    minGapBefore,
    minGapAfter: chosen.gap,
    adhesionBefore,
    adhesionAfter: chosen.adhesion,
    separated,
    changed: chosen.patches.length > 0,
  };
}

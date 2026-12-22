/**
 * 纯几何的网格化正交连线路由（不依赖任何画布库）。
 *
 * 输入是 selector 派生的 `CanvasModel` 节点/边，输出是与边一一对应的折点序列。
 * 核心思路：把画布离散成 grid 格点图，按 edge.id 稳定排序逐条跑 A*；
 * 已路由的边把它占用的单位网格段（无向）登记到占用表，后续边的搜索成本对
 * 被占用段施加远大于任何绕行成本的惩罚，从而把并行边分配到不同通道（lane）。
 *
 * 整个模块是纯函数：不修改入参、不读写全局可变状态、不依赖时间/随机数。
 */
import type { CanvasEdge, CanvasNode } from '@ode/contracts';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  portAnchors,
} from './geometry';

export interface RoutedEdge {
  id: string;
  /** 绝对画布坐标折点 [x, y][]，含起点与终点；中间折点全部量化到 grid，段正交 */
  points: Array<[number, number]>;
}

export interface RoutingOptions {
  /** 网格步长，默认 GRID_SIZE */
  grid?: number;
  /** 折线与节点矩形的最小净距，默认 grid */
  clearance?: number;
}

type Pt = readonly [number, number];
/** 0 = 无来向（零长桩线），1 = 水平，2 = 垂直 */
type Dir = 0 | 1 | 2;

interface RectLike {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Obstacle extends RectLike {
  id: string;
}

interface GridContext {
  grid: number;
  clearance: number;
  loX: number;
  hiX: number;
  loY: number;
  hiY: number;
  W: number;
  H: number;
  obstacles: readonly Obstacle[];
  /** 已被其它边占用的单位网格段 -> 占用次数 */
  occupancy: Map<string, number>;
  /** 已被其它边占用的桩线段（可能不在格点上），用于抑制锚点附近的共线重叠 */
  usedStubs: Array<[Pt, Pt]>;
  bendPenalty: number;
  overlapPenalty: number;
  /** 网格段落在起终节点「净距带」内的软成本，用于把绕行通道推离模块边界 */
  nearOwnPenalty: number;
}

interface Stub {
  /** 从锚点到格点（含两端）的点列 */
  points: Pt[];
  /** 以 grid 为单位的桩线长度 */
  cost: number;
  /** 桩线在格点处的来向 */
  dir: Dir;
}

interface EndCandidate {
  stub: Stub;
  penalty: number;
}

interface SearchResult {
  startStub: Stub;
  endStub: Stub;
  /** 依次相邻的格点索引 */
  gridPath: number[];
}

const EPS = 1e-9;
const MAX_MARGIN = 24;
const MAX_SPAN = 400;

/** 两个同向共线（都水平或都垂直且坐标相同）的段是否有正长度的重叠区间 */
export function segmentsOverlap(
  a: Pt,
  b: Pt,
  c: Pt,
  d: Pt,
  epsilon: number = EPS,
): boolean {
  const flat = (p: Pt, q: Pt): boolean => Math.abs(p[1] - q[1]) <= epsilon;
  const upright = (p: Pt, q: Pt): boolean => Math.abs(p[0] - q[0]) <= epsilon;
  const overlap1d = (lo1: number, hi1: number, lo2: number, hi2: number): boolean =>
    Math.min(hi1, hi2) - Math.max(lo1, lo2) > epsilon;
  if (flat(a, b) && flat(c, d)) {
    if (Math.abs(a[1] - c[1]) > epsilon) return false;
    return overlap1d(Math.min(a[0], b[0]), Math.max(a[0], b[0]), Math.min(c[0], d[0]), Math.max(c[0], d[0]));
  }
  if (upright(a, b) && upright(c, d)) {
    if (Math.abs(a[0] - c[0]) > epsilon) return false;
    return overlap1d(Math.min(a[1], b[1]), Math.max(a[1], b[1]), Math.min(c[1], d[1]), Math.max(c[1], d[1]));
  }
  return false;
}

/** 单个正交线段是否穿过矩形内部（边界相切不算穿过） */
export function segmentIntersectsRect(a: Pt, b: Pt, rect: RectLike): boolean {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.w;
  const y1 = rect.y + rect.h;
  if (Math.abs(a[1] - b[1]) <= EPS) {
    if (!(a[1] > y0 + EPS && a[1] < y1 - EPS)) return false;
    const lo = Math.min(a[0], b[0]);
    const hi = Math.max(a[0], b[0]);
    return hi > x0 + EPS && lo < x1 - EPS;
  }
  if (Math.abs(a[0] - b[0]) <= EPS) {
    if (!(a[0] > x0 + EPS && a[0] < x1 - EPS)) return false;
    const lo = Math.min(a[1], b[1]);
    const hi = Math.max(a[1], b[1]);
    return hi > y0 + EPS && lo < y1 - EPS;
  }
  // 非正交段视为冲突（正常情况下不会出现）
  return true;
}

/** 折线路径是否穿过矩形内部 */
export function pathIntersectsRect(
  points: readonly Pt[],
  rect: RectLike,
): boolean {
  for (let i = 1; i < points.length; i += 1) {
    if (segmentIntersectsRect(points[i - 1], points[i], rect)) return true;
  }
  return false;
}

function nodeRect(node: { x: number; y: number; w?: number; h?: number }): RectLike {
  return {
    x: node.x,
    y: node.y,
    w: node.w ?? DEFAULT_NODE_WIDTH,
    h: node.h ?? DEFAULT_NODE_HEIGHT,
  };
}

function finiteOrDefault(value: number | undefined, fallback: number, min: number): number {
  return value !== undefined && Number.isFinite(value) && value >= min ? value : fallback;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeContext(
  nodes: readonly CanvasNode[],
  edgeCount: number,
  grid: number,
  clearance: number,
): GridContext {
  const rects = nodes.map((node) => ({ ...nodeRect(node), id: node.id }));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of rects) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.w);
    maxY = Math.max(maxY, rect.y + rect.h);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = grid;
    maxY = grid;
  }
  // 上下左右各留出足够多的通道，保证并行边能被分配到不同 lane
  const margin = Math.max(4, Math.min(edgeCount + 3, MAX_MARGIN));
  let loX = Math.floor(minX / grid) - margin;
  let hiX = Math.ceil(maxX / grid) + margin;
  let loY = Math.floor(minY / grid) - margin;
  let hiY = Math.ceil(maxY / grid) + margin;
  // 极端稀疏/超远布局下限制搜索规模，退化为局部绕行
  if (hiX - loX > MAX_SPAN) {
    const center = Math.round((minX / grid + maxX / grid) / 2);
    loX = center - Math.floor(MAX_SPAN / 2);
    hiX = loX + MAX_SPAN;
  }
  if (hiY - loY > MAX_SPAN) {
    const center = Math.round((minY / grid + maxY / grid) / 2);
    loY = center - Math.floor(MAX_SPAN / 2);
    hiY = loY + MAX_SPAN;
  }
  const obstacles: Obstacle[] = rects;
  const span = (hiX - loX) + (hiY - loY) + 4;
  return {
    grid,
    clearance,
    loX,
    hiX,
    loY,
    hiY,
    W: hiX - loX + 1,
    H: hiY - loY + 1,
    obstacles,
    occupancy: new Map<string, number>(),
    usedStubs: [],
    bendPenalty: 0.4,
    // 远大于任何一次绕行的成本：宁可多走路也不与其它边共线重叠
    overlapPenalty: 12 * span,
    nearOwnPenalty: 4,
  };
}

function clampIx(ix: number, ctx: GridContext): number {
  return Math.max(ctx.loX, Math.min(ctx.hiX, ix));
}

function clampIy(iy: number, ctx: GridContext): number {
  return Math.max(ctx.loY, Math.min(ctx.hiY, iy));
}

function indexOf(ix: number, iy: number, ctx: GridContext): number {
  return (iy - ctx.loY) * ctx.W + (ix - ctx.loX);
}

function coordsOf(index: number, ctx: GridContext): [number, number] {
  const ix = ctx.loX + (index % ctx.W);
  const iy = ctx.loY + Math.floor(index / ctx.W);
  return [ix * ctx.grid, iy * ctx.grid];
}

function absolutePoint(index: number, ctx: GridContext): [number, number] {
  return coordsOf(index, ctx);
}

/**
 * 起终节点只按原始矩形阻挡（桩线必须能从锚点出发、边界相切允许），
 * 其它节点按 clearance 膨胀。
 * 额外给出起终节点按一个 grid 膨胀的「净距带」：不硬阻断，只在 A* 成本里加软惩罚，
 * 避免绕行线贴着模块底边/顶边被边框遮住（视觉上等同于与模块交叠）。
 */
function edgeObstacles(
  ctx: GridContext,
  sourceId: string,
  targetId: string,
): { rects: RectLike[]; softRects: RectLike[] } {
  const rects: RectLike[] = [];
  const softRects: RectLike[] = [];
  for (const rect of ctx.obstacles) {
    const own = rect.id === sourceId || rect.id === targetId;
    const pad = own ? 0 : ctx.clearance;
    rects.push({ x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad });
    if (own) {
      softRects.push({
        x: rect.x - ctx.grid,
        y: rect.y - ctx.grid,
        w: rect.w + 2 * ctx.grid,
        h: rect.h + 2 * ctx.grid,
      });
    }
  }
  return { rects, softRects };
}

/** 预计算被障碍阻断的单位网格段；H 段从 (ix,iy) 向右，V 段从 (ix,iy) 向下 */
function blockedSegments(ctx: GridContext, rects: readonly RectLike[]): {
  blockedH: Uint8Array;
  blockedV: Uint8Array;
} {
  const blockedH = new Uint8Array(ctx.W * ctx.H);
  const blockedV = new Uint8Array(ctx.W * ctx.H);
  for (const rect of rects) {
    const x1 = rect.x + rect.w;
    const y1 = rect.y + rect.h;
    const ixLo = Math.max(ctx.loX, Math.floor(rect.x / ctx.grid) - 1);
    const ixHi = Math.min(ctx.hiX, Math.ceil(x1 / ctx.grid) + 1);
    const iyLo = Math.max(ctx.loY, Math.floor(rect.y / ctx.grid) - 1);
    const iyHi = Math.min(ctx.hiY, Math.ceil(y1 / ctx.grid) + 1);
    for (let iy = iyLo; iy <= iyHi; iy += 1) {
      const y = iy * ctx.grid;
      for (let ix = ixLo; ix <= ixHi; ix += 1) {
        const x = ix * ctx.grid;
        const slot = indexOf(ix, iy, ctx);
        if (ix < ctx.hiX && y > rect.y + EPS && y < y1 - EPS && x < x1 - EPS && x + ctx.grid > rect.x + EPS) {
          blockedH[slot] = 1;
        }
        if (iy < ctx.hiY && x > rect.x + EPS && x < x1 - EPS && y < y1 - EPS && y + ctx.grid > rect.y + EPS) {
          blockedV[slot] = 1;
        }
      }
    }
  }
  return { blockedH, blockedV };
}

function stubIsBlocked(a: Pt, b: Pt, rects: readonly RectLike[]): boolean {
  for (const rect of rects) {
    if (segmentIntersectsRect(a, b, rect)) return true;
  }
  return false;
}

/**
 * 构造「锚点 -> 格点」的桩线。
 * 常规布局下锚点 x = node.x + w 是 grid 整数倍，桩线只有一段竖直短段，
 * 因此第一个折点天然落在格点上；仅 y 可能因为端口均分而偏离格点。
 */
function buildStub(
  anchor: Pt,
  columnX: number,
  rowY: number,
  grid: number,
  blocked: (a: Pt, b: Pt) => boolean,
): Stub | null {
  const points: Pt[] = [anchor];
  const mid: Pt = [columnX, anchor[1]];
  const end: Pt = [columnX, rowY];
  if (Math.abs(anchor[0] - columnX) > EPS) {
    if (blocked(points[points.length - 1], mid)) return null;
    points.push(mid);
  }
  if (Math.abs(anchor[1] - rowY) > EPS) {
    if (blocked(points[points.length - 1], end)) return null;
    points.push(end);
  }
  let dir: Dir = 0;
  if (points.length > 1) {
    const p = points[points.length - 2];
    const q = points[points.length - 1];
    dir = Math.abs(p[1] - q[1]) <= EPS ? 1 : 2;
  }
  return {
    points,
    // 略高于真实几何长度：等成本时优先走「登记在占用表里的网格段」而非长桩线
    cost: (1.25 * (Math.abs(anchor[0] - columnX) + Math.abs(anchor[1] - rowY))) / grid,
    dir,
  };
}

function stubSegments(stub: Stub): Array<[Pt, Pt]> {
  const result: Array<[Pt, Pt]> = [];
  for (let i = 1; i < stub.points.length; i += 1) {
    result.push([stub.points[i - 1], stub.points[i]]);
  }
  return result;
}

function stubOverlapPenalty(ctx: GridContext, stub: Stub): number {
  for (const [a, b] of stubSegments(stub)) {
    for (const [ua, ub] of ctx.usedStubs) {
      if (segmentsOverlap(a, b, ua, ub)) return ctx.overlapPenalty;
    }
  }
  return 0;
}

function segmentKey(ix: number, iy: number, dir: Dir): string {
  return dir === 1 ? `H:${ix}:${iy}` : `V:${ix}:${iy}`;
}

/** 稳定的二叉最小堆：(f, tie) 二元比较，tie 为单调递增序号 */
function createHeap(): {
  push: (state: number, priority: number) => void;
  pop: () => number;
  size: () => number;
} {
  const states: number[] = [];
  const priorities: number[] = [];
  const ties: number[] = [];
  let counter = 0;
  const less = (i: number, j: number): boolean =>
    priorities[i] < priorities[j] || (priorities[i] === priorities[j] && ties[i] < ties[j]);
  const swap = (i: number, j: number): void => {
    [states[i], states[j]] = [states[j], states[i]];
    [priorities[i], priorities[j]] = [priorities[j], priorities[i]];
    [ties[i], ties[j]] = [ties[j], ties[i]];
  };
  return {
    push(state: number, priority: number): void {
      states.push(state);
      priorities.push(priority);
      ties.push(counter);
      counter += 1;
      let i = states.length - 1;
      while (i > 0) {
        const parent = Math.floor((i - 1) / 2);
        if (!less(i, parent)) break;
        swap(i, parent);
        i = parent;
      }
    },
    pop(): number {
      const top = states[0];
      const last = states.length - 1;
      swap(0, last);
      states.pop();
      priorities.pop();
      ties.pop();
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let best = i;
        if (left < states.length && less(left, best)) best = left;
        if (right < states.length && less(right, best)) best = right;
        if (best === i) break;
        swap(i, best);
        i = best;
      }
      return top;
    },
    size: (): number => states.length,
  };
}

/**
 * 在 (格点 × 来向) 状态图上跑 A*：
 *  - 桩线作为多源起点 / 虚拟终点的接入成本；
 *  - 单位网格段成本 = 1 + 占用惩罚 + 转弯惩罚；
 *  - heuristic 为到目标锚点的曼哈顿距离（可采纳下界）。
 */
function searchPath(
  ctx: GridContext,
  start: Pt,
  end: Pt,
  rects: readonly RectLike[],
  softRects: readonly RectLike[],
  strict: boolean,
): SearchResult | null {
  const { grid, W, H, loX, hiX, loY, hiY } = ctx;
  const startIx = clampIx(Math.round(start[0] / grid), ctx);
  const endIx = clampIx(Math.round(end[0] / grid), ctx);
  const endIyApprox = end[1] / grid;
  const isBlocked = strict
    ? (a: Pt, b: Pt): boolean => stubIsBlocked(a, b, rects)
    : (): boolean => false;
  const { blockedH, blockedV } = strict
    ? blockedSegments(ctx, rects)
    : { blockedH: new Uint8Array(0), blockedV: new Uint8Array(0) };

  const startCandidates = new Map<number, { stub: Stub; penalty: number }>();
  for (let iy = loY; iy <= hiY; iy += 1) {
    const stub = buildStub(start, startIx * grid, iy * grid, grid, isBlocked);
    if (stub) {
      startCandidates.set(indexOf(startIx, iy, ctx), {
        stub,
        penalty: stubOverlapPenalty(ctx, stub),
      });
    }
  }
  const endCandidates = new Map<number, EndCandidate>();
  for (let iy = loY; iy <= hiY; iy += 1) {
    const stub = buildStub(end, endIx * grid, iy * grid, grid, isBlocked);
    if (stub) {
      endCandidates.set(indexOf(endIx, iy, ctx), { stub, penalty: stubOverlapPenalty(ctx, stub) });
    }
  }
  if (startCandidates.size === 0 || endCandidates.size === 0) return null;

  const goal = W * H * 3;
  const dist = new Float64Array(goal + 1).fill(Infinity);
  const prev = new Int32Array(goal + 1).fill(-1);
  const visited = new Uint8Array(goal + 1);
  const heap = createHeap();

  const heuristic = (index: number): number => {
    const ix = loX + (index % W);
    const iy = loY + Math.floor(index / W);
    return Math.abs(ix - endIx) + Math.abs(iy - endIyApprox);
  };
  const bend = (from: Dir, to: Dir): number =>
    from !== 0 && to !== 0 && from !== to ? ctx.bendPenalty : 0;

  for (const [index, candidate] of startCandidates) {
    const state = index * 3 + candidate.stub.dir;
    const initial = candidate.stub.cost + candidate.penalty;
    if (initial < dist[state]) {
      dist[state] = initial;
      heap.push(state, initial + heuristic(index));
    }
  }

  while (heap.size() > 0) {
    const state = heap.pop();
    if (visited[state]) continue;
    visited[state] = 1;
    if (state === goal) {
      const chain: number[] = [];
      let cursor = prev[goal];
      while (cursor >= 0) {
        chain.push(cursor);
        cursor = prev[cursor];
      }
      chain.reverse();
      if (chain.length === 0) return null;
      const first = Math.floor(chain[0] / 3);
      const last = Math.floor(chain[chain.length - 1] / 3);
      const startCandidate = startCandidates.get(first);
      const endCandidate = endCandidates.get(last);
      if (!startCandidate || !endCandidate) return null;
      return {
        startStub: startCandidate.stub,
        endStub: endCandidate.stub,
        gridPath: chain.map((s) => Math.floor(s / 3)),
      };
    }

    const index = Math.floor(state / 3);
    const dir = (state % 3) as Dir;
    const ix = loX + (index % W);
    const iy = loY + Math.floor(index / W);
    const g = dist[state];

    const terminal = endCandidates.get(index);
    if (terminal) {
      const ng = g + terminal.stub.cost + terminal.penalty + bend(dir, terminal.stub.dir);
      if (ng < dist[goal] - 1e-12) {
        dist[goal] = ng;
        prev[goal] = state;
        heap.push(goal, ng);
      }
    }

    const curDistance = Math.abs(ix - endIx) + Math.abs(iy - endIyApprox);
    const steps: Array<[number, number, Dir]> = [
      [1, 0, 1],
      [-1, 0, 1],
      [0, 1, 2],
      [0, -1, 2],
    ];
    const rank = (step: [number, number, Dir]): number => {
      const next = Math.abs(ix + step[0] - endIx) + Math.abs(iy + step[1] - endIyApprox);
      return (next < curDistance ? 0 : 2) + (step[2] === dir ? 0 : 1);
    };
    steps.sort((a, b) => rank(a) - rank(b));

    for (const [dx, dy, stepDir] of steps) {
      const nIx = ix + dx;
      const nIy = iy + dy;
      if (nIx < loX || nIx > hiX || nIy < loY || nIy > hiY) continue;
      const slot = stepDir === 1
        ? indexOf(Math.min(ix, nIx), iy, ctx)
        : indexOf(ix, Math.min(iy, nIy), ctx);
      if (strict && (stepDir === 1 ? blockedH[slot] : blockedV[slot])) continue;
      const key = stepDir === 1
        ? segmentKey(Math.min(ix, nIx), iy, 1)
        : segmentKey(ix, Math.min(iy, nIy), 2);
      const used = ctx.occupancy.get(key) ?? 0;
      const overlap = used > 0 ? ctx.overlapPenalty * (1 + Math.min(used - 1, 3) * 0.25) : 0;
      const near = strict && softRects.length > 0 &&
        softRects.some((rect) => segmentIntersectsRect(
          [ix * grid, iy * grid], [nIx * grid, nIy * grid], rect,
        )) ? ctx.nearOwnPenalty : 0;
      const ng = g + 1 + overlap + bend(dir, stepDir) + near;
      const nIndex = indexOf(nIx, nIy, ctx);
      const nState = nIndex * 3 + stepDir;
      if (ng < dist[nState] - 1e-12) {
        dist[nState] = ng;
        prev[nState] = state;
        heap.push(nState, ng + heuristic(nIndex));
      }
    }
  }
  return null;
}

/** 压缩格点路径：去重 + 去掉共线中间点，只保留方向变化点 */
function compress(points: readonly Pt[]): Array<[number, number]> {
  const unique: Pt[] = [];
  for (const point of points) {
    const last = unique[unique.length - 1];
    if (!last || Math.abs(last[0] - point[0]) > EPS || Math.abs(last[1] - point[1]) > EPS) {
      unique.push(point);
    }
  }
  const result: Array<[number, number]> = [];
  for (let i = 0; i < unique.length; i += 1) {
    if (i > 0 && i < unique.length - 1) {
      const a = unique[i - 1];
      const b = unique[i];
      const c = unique[i + 1];
      const horizontal = Math.abs(a[1] - b[1]) <= EPS && Math.abs(b[1] - c[1]) <= EPS;
      const vertical = Math.abs(a[0] - b[0]) <= EPS && Math.abs(b[0] - c[0]) <= EPS;
      if (horizontal || vertical) continue;
    }
    // 归一化 -0（负网格坐标取模时会出现），保证输出可被严格比较
    result.push([unique[i][0] === 0 ? 0 : unique[i][0], unique[i][1] === 0 ? 0 : unique[i][1]]);
  }
  return result;
}

function assemble(result: SearchResult, ctx: GridContext): Array<[number, number]> {
  const points: Pt[] = [...result.startStub.points];
  for (const index of result.gridPath.slice(1)) points.push(absolutePoint(index, ctx));
  const suffix = [...result.endStub.points].reverse();
  points.push(...suffix.slice(1));
  return compress(points);
}

function registerOccupancy(ctx: GridContext, result: SearchResult): void {
  const { gridPath } = result;
  for (let i = 1; i < gridPath.length; i += 1) {
    const [ax, ay] = coordsOf(gridPath[i - 1], ctx);
    const [bx, by] = coordsOf(gridPath[i], ctx);
    const ix = Math.min(ax, bx) / ctx.grid;
    const iy = Math.min(ay, by) / ctx.grid;
    const dir: Dir = ax === bx ? 2 : 1;
    const key = segmentKey(ix, iy, dir);
    ctx.occupancy.set(key, (ctx.occupancy.get(key) ?? 0) + 1);
  }
  ctx.usedStubs.push(...stubSegments(result.startStub), ...stubSegments(result.endStub));
}

/** 最终降级路径：锚点 -> 竖直桩线 -> 一条水平通道 -> 竖直桩线 -> 锚点 */
function degradedPath(start: Pt, end: Pt, grid: number): Array<[number, number]> {
  const sx = Math.round(start[0] / grid) * grid;
  const tx = Math.round(end[0] / grid) * grid;
  const gy = Math.round(start[1] / grid) * grid;
  return compress([start, [sx, gy], [tx, gy], end]);
}

function resolveAnchor(node: CanvasNode | undefined, handle: string | undefined, out: boolean): Pt {
  const w = node?.w ?? DEFAULT_NODE_WIDTH;
  const h = node?.h ?? DEFAULT_NODE_HEIGHT;
  const ports = node?.ports ?? [];
  const anchors = portAnchors(ports, w, h);
  const name = handle ?? ports.find((port) => port.direction === (out ? 'out' : 'in'))?.name;
  const relative = name !== undefined ? anchors[name] : undefined;
  return [
    (node?.x ?? 0) + (relative?.x ?? (out ? w : 0)),
    (node?.y ?? 0) + (relative?.y ?? h / 2),
  ];
}

/**
 * 纯函数：按 edge.id 稳定排序，逐条路由，返回与输入边一一对应的结果。
 * 找不到无冲突路径时按「忽略障碍 -> 简单三段通道」逐级降级，绝不抛错。
 */
export function routeOrthogonalEdges(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  options: RoutingOptions = {},
): RoutedEdge[] {
  const grid = finiteOrDefault(options.grid, GRID_SIZE, 1);
  const clearance = finiteOrDefault(options.clearance, grid, 0);
  const byId = new Map<string, CanvasNode>();
  for (const node of nodes) byId.set(node.id, node);
  const ctx = makeContext(nodes, edges.length, grid, clearance);
  const ordered = [...edges].sort((a, b) => compareId(a.id, b.id));

  return ordered.map((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    const start = resolveAnchor(source, edge.sourceHandle, true);
    const end = resolveAnchor(target, edge.targetHandle, false);
    const { rects, softRects } = edgeObstacles(ctx, edge.source, edge.target);

    const found = searchPath(ctx, start, end, rects, softRects, true)
      ?? searchPath(ctx, start, end, rects, softRects, false);
    const points = found ? assemble(found, ctx) : degradedPath(start, end, grid);
    if (found) registerOccupancy(ctx, found);
    return { id: edge.id, points };
  });
}

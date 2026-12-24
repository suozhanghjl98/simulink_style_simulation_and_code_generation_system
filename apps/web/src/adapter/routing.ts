/**
 * 纯几何的网格化正交连线路由（不依赖任何画布库）。
 *
 * 输入是 selector 派生的 `CanvasModel` 节点/边，输出是与边一一对应的折点序列。
 * 核心思路：把画布离散成 grid 格点图，按 edge.id 稳定排序逐条跑 A*；
 * 已路由的边把它占用的单位网格段（无向）与桩线段登记到占用表，后续边的搜索把
 * 被其它**信号**占用的段视为硬障碍（直接跳过该步 / 丢弃该桩线候选），从而保证
 * 不同信号的连线只允许在一点相交（垂直交叉、端点接触），绝不允许同向共线正长度
 * 重叠。同一信号（同一源端口分出的扇出分支，或显式 signal 名相同）之间不施加
 * 占用约束，允许共线重叠 / 共享主干。
 *
 * 净距带按节点生效：薄型节点（Goto / From / Inport / Outport，1.5 格高、中心落在
 * 格线上）有效 margin 恒为 0，信号可贴合其上下/左右格线通过；其余节点使用
 * options.margin（默认 grid）与 clearance 语义。
 *
 * 整个模块是纯函数：不修改入参、不读写全局可变状态、不依赖时间/随机数。
 */
import type { CanvasEdge, CanvasNode } from '@ode/contracts';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  isThinCanvasNode,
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
  /**
   * 非起终节点在模块 margin 之上额外叠加的净距（桩线与网格段均适用）。
   * 默认 0：路由只保留模块四周一格 margin 净距带，避免相邻模块间因额外 clearance
   * 把本可容纳引线/通道的间隙判为不可行；需要历史 clearance 语义时显式传入。
   */
  clearance?: number;
  /**
   * 模块四周的可见净距带宽度，默认 grid（一个网格）。
   * 正交网格段不得进入任何非薄型节点（含起终节点）的净距带；薄型节点
   * （Goto / From / Inport / Outport）有效 margin 恒为 0，允许信号贴合其格线通过。
   * 端口桩线不受此约束。设为 0 可关闭净距带。
   */
  margin?: number;
  /**
   * 仅用于可行性判定：遇到第一条严格搜索失败的连线即停止，避免继续为其余连线做 A* 搜索。
   * 开启后返回的 `edges` 可能不完整（长度小于输入边数），不得用于渲染或评分；
   * `feasible` 语义不变。`evaluateOrthogonalRouting` 默认关闭，保持一一对应契约。
   */
  stopOnInfeasible?: boolean;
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
  /** 该节点自己的有效净距带宽度：薄型节点恒为 0，其余节点为 options.margin */
  margin: number;
  /** 是否薄型节点（不加 nearOwnPenalty 软缓冲） */
  thin: boolean;
}

interface GridContext {
  grid: number;
  clearance: number;
  /** 全局净距带宽度（薄型节点除外；用于桩线候选列外推与降级路径） */
  margin: number;
  loX: number;
  hiX: number;
  loY: number;
  hiY: number;
  W: number;
  H: number;
  obstacles: readonly Obstacle[];
  /** 已被占用的单位网格段 -> 占用该段的信号分组集合（不同分组之间为硬冲突，同组允许重叠） */
  occupancy: Map<string, Set<number>>;
  /** 已被占用的桩线段（含非格点锚点，兼容非格点几何）；anchor 为该桩线所接端口锚点 */
  usedStubs: Array<{ a: Pt; b: Pt; group: number; anchor: Pt }>;
  bendPenalty: number;
  /** 同信号 X 形交叉惩罚（crossingPenalty），也是历史 overlap 软成本量级 */
  overlapPenalty: number;
  /** 网格段落在起终节点「净距带 + 一个 grid 软缓冲」内的软成本，用于把绕行通道推离模块边界 */
  nearOwnPenalty: number;
  /** 沿端口所在边界列长距离竖直贴边走的桩线软成本，鼓励桩线先离开模块再走通道 */
  edgeHugPenalty: number;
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
/** 端口法线方向：源出口向右、目标入口向左（CanvasEdge 始终 out -> in） */
const START_OUTWARD = 1;
const END_OUTWARD = -1;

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

function inflateRect(rect: RectLike, pad: number): RectLike {
  return {
    x: rect.x - pad,
    y: rect.y - pad,
    w: rect.w + 2 * pad,
    h: rect.h + 2 * pad,
  };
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
  margin: number,
): GridContext {
  const rects: Obstacle[] = nodes.map((node) => {
    const thin = isThinCanvasNode(node);
    return { ...nodeRect(node), id: node.id, margin: thin ? 0 : margin, thin };
  });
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
  const searchMargin = Math.max(4, Math.min(edgeCount + 3, MAX_MARGIN));
  let loX = Math.floor(minX / grid) - searchMargin;
  let hiX = Math.ceil(maxX / grid) + searchMargin;
  let loY = Math.floor(minY / grid) - searchMargin;
  let hiY = Math.ceil(maxY / grid) + searchMargin;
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
    margin,
    loX,
    hiX,
    loY,
    hiY,
    W: hiX - loX + 1,
    H: hiY - loY + 1,
    obstacles,
    occupancy: new Map<string, Set<number>>(),
    usedStubs: [],
    bendPenalty: 0.4,
    // 同信号 X 形自我交叉惩罚：远大于任何一次绕行的成本
    overlapPenalty: 12 * span,
    nearOwnPenalty: 4,
    edgeHugPenalty: 4,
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

interface StubObstacles {
  /** 该侧锚点所属模块：仅端口法向引线可穿越，其余桩线段保持 margin 净距 */
  own: RectLike[];
  /** 其它模块：对侧端点保持 margin，非端点叠加 clearance + margin */
  others: RectLike[];
}

interface EdgeObstacles {
  /** 起点（源端口）桩线专用障碍 */
  startStub: StubObstacles;
  /** 终点（目标端口）桩线专用障碍 */
  endStub: StubObstacles;
  /** A* 单位网格段专用障碍 */
  gridRects: RectLike[];
  /** 只加软成本的额外缓冲 */
  softRects: RectLike[];
}

/**
 * 障碍按用途分类，净距规则（每个节点按自己的有效 margin 膨胀：薄型节点恒为 0，
 * 其余节点为 options.margin）：
 * - startStub / endStub（端口桩线）：
 *   · 仅「锚点 -> 第一格外推拐点」的法向引线可穿越锚点所属模块自身的 margin 带
 *     （否则引线无法从端口出发）；该侧其余桩线段对锚点模块同样按 margin 膨胀，
 *     避免长距离贴边竖直走。
 *   · 对侧端点模块按 margin 膨胀（输入/输出引线不得穿入或紧贴对侧模块的净距带），
 *     非端点模块按 clearance + margin 膨胀，与网格段保持同一净距语义。
 * - gridRects（网格段）：**所有节点**（含起终节点）按各自 margin 膨胀，使正交网格段
 *   不进入模块四周的可见净距带；非起终节点再叠加 clearance，膨胀量取
 *   `clearance + margin` 而不是两者取大——既有 clearance 缓冲与模块净距带是两层
 *   独立约束，取和才不会互相削弱，网格段到非起终节点的净距至少 clearance + margin。
 * - softRects：起终节点中非薄型节点按 `margin + grid` 膨胀的额外软缓冲，不硬阻断，
 *   只在 A* 成本里加 nearOwnPenalty，把并行通道推到净距带之外；薄型节点不加软缓冲，
 *   否则仍会被推离其贴合格线。
 */
function edgeObstacles(
  ctx: GridContext,
  sourceId: string,
  targetId: string,
): EdgeObstacles {
  const startStub: StubObstacles = { own: [], others: [] };
  const endStub: StubObstacles = { own: [], others: [] };
  const gridRects: RectLike[] = [];
  const softRects: RectLike[] = [];
  for (const rect of ctx.obstacles) {
    const isSource = rect.id === sourceId;
    const isTarget = rect.id === targetId;
    const own = isSource || isTarget;
    const ownMargin = rect.margin;
    if (isSource) startStub.own.push(inflateRect(rect, ownMargin));
    else startStub.others.push(inflateRect(rect, isTarget ? rect.margin : ctx.clearance + rect.margin));
    if (isTarget) endStub.own.push(inflateRect(rect, ownMargin));
    else endStub.others.push(inflateRect(rect, isSource ? rect.margin : ctx.clearance + rect.margin));
    gridRects.push(inflateRect(rect, own ? ownMargin : ctx.clearance + rect.margin));
    if (own && !rect.thin) softRects.push(inflateRect(rect, rect.margin + ctx.grid));
  }
  return { startStub, endStub, gridRects, softRects };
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
  blocked: (a: Pt, b: Pt, lead: boolean) => boolean,
): Stub | null {
  const points: Pt[] = [anchor];
  const mid: Pt = [columnX, anchor[1]];
  const end: Pt = [columnX, rowY];
  if (Math.abs(anchor[0] - columnX) > EPS) {
    if (blocked(points[points.length - 1], mid, true)) return null;
    points.push(mid);
  }
  if (Math.abs(anchor[1] - rowY) > EPS) {
    if (blocked(points[points.length - 1], end, false)) return null;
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

/**
 * 无水平离开段的纯竖直桩线若超过一个 grid，必然沿模块左右边界列贴边上下走，
 * 加软成本让 A* 优先选择「先水平离开端口到净距带外列、再竖直走通道」的桩线。
 * 只是软约束：真正无路可走时仍可沿边界列接入端口，不会退化。
 */
function stubEdgePenalty(ctx: GridContext, stub: Stub): number {
  const points = stub.points;
  if (points.length !== 2) return 0;
  return Math.abs(points[0][1] - points[1][1]) > ctx.grid ? ctx.edgeHugPenalty : 0;
}

/** 占用集合里是否存在其它信号组（同组重叠允许，任何其它组即硬冲突） */
function hasOtherGroup(owners: Set<number> | undefined, group: number): boolean {
  if (!owners || owners.size === 0) return false;
  if (!owners.has(group)) return true;
  return owners.size > 1;
}

/**
 * 轴对齐线段是否与其它信号组已登记的单位网格段共线正长度重叠。
 * 线段不在格线上时 occupancy 无对应单位段（由 usedStubs 兜底检查）。
 */
function occupancyConflictsOtherGroup(
  ctx: GridContext,
  a: Pt,
  b: Pt,
  group: number,
): boolean {
  const { grid } = ctx;
  if (Math.abs(a[1] - b[1]) <= EPS) {
    if (Math.abs(a[1] / grid - Math.round(a[1] / grid)) > EPS) return false;
    const iy = Math.round(a[1] / grid);
    if (iy < ctx.loY || iy > ctx.hiY) return false;
    const lo = Math.min(a[0], b[0]);
    const hi = Math.max(a[0], b[0]);
    if (hi - lo <= EPS) return false;
    const ixLo = Math.max(ctx.loX, Math.floor(lo / grid));
    const ixHi = Math.min(ctx.hiX - 1, Math.ceil(hi / grid) - 1);
    for (let ix = ixLo; ix <= ixHi; ix += 1) {
      if (Math.min((ix + 1) * grid, hi) - Math.max(ix * grid, lo) <= EPS) continue;
      if (hasOtherGroup(ctx.occupancy.get(segmentKey(ix, iy, 1)), group)) return true;
    }
    return false;
  }
  if (Math.abs(a[0] - b[0]) <= EPS) {
    if (Math.abs(a[0] / grid - Math.round(a[0] / grid)) > EPS) return false;
    const ix = Math.round(a[0] / grid);
    if (ix < ctx.loX || ix > ctx.hiX) return false;
    const lo = Math.min(a[1], b[1]);
    const hi = Math.max(a[1], b[1]);
    if (hi - lo <= EPS) return false;
    const iyLo = Math.max(ctx.loY, Math.floor(lo / grid));
    const iyHi = Math.min(ctx.hiY - 1, Math.ceil(hi / grid) - 1);
    for (let iy = iyLo; iy <= iyHi; iy += 1) {
      if (Math.min((iy + 1) * grid, hi) - Math.max(iy * grid, lo) <= EPS) continue;
      if (hasOtherGroup(ctx.occupancy.get(segmentKey(ix, iy, 2)), group)) return true;
    }
    return false;
  }
  return false;
}

/** 线段是否与其它信号组已占用的任意线段（网格段或桩线段）共线正长度重叠 */
function segmentConflictsOtherGroup(
  ctx: GridContext,
  a: Pt,
  b: Pt,
  group: number,
): boolean {
  if (occupancyConflictsOtherGroup(ctx, a, b, group)) return true;
  for (const used of ctx.usedStubs) {
    if (used.group === group) continue;
    if (segmentsOverlap(a, b, used.a, used.b)) return true;
  }
  return false;
}

/** 桩线（含法向引线与竖直段）与其它信号组已占用线段共线重叠即丢弃该候选 */
function stubConflictsOtherGroup(ctx: GridContext, stub: Stub, group: number): boolean {
  for (const [a, b] of stubSegments(stub)) {
    if (segmentConflictsOtherGroup(ctx, a, b, group)) return true;
  }
  return false;
}

/** A* 单位网格段（H: ix..ix+1 / V: iy..iy+1）是否与其它信号组已占用线段冲突 */
function gridStepConflictsOtherGroup(
  ctx: GridContext,
  ix: number,
  iy: number,
  dir: Dir,
  group: number,
): boolean {
  const key = segmentKey(ix, iy, dir);
  if (hasOtherGroup(ctx.occupancy.get(key), group)) return true;
  if (ctx.usedStubs.length === 0) return false;
  const { grid } = ctx;
  const a: Pt = [ix * grid, iy * grid];
  const b: Pt = dir === 1 ? [(ix + 1) * grid, iy * grid] : [ix * grid, (iy + 1) * grid];
  for (const used of ctx.usedStubs) {
    if (used.group === group) continue;
    if (segmentsOverlap(a, b, used.a, used.b)) return true;
  }
  return false;
}

/** 把一条落在格线上的线段拆成单位网格段登记到 occupancy（非格点线段忽略，由 usedStubs 兜底） */
function registerSegmentOccupancy(
  ctx: GridContext,
  a: Pt,
  b: Pt,
  group: number,
): void {
  const { grid } = ctx;
  const add = (key: string): void => {
    const owners = ctx.occupancy.get(key);
    if (owners) owners.add(group);
    else ctx.occupancy.set(key, new Set([group]));
  };
  if (Math.abs(a[1] - b[1]) <= EPS) {
    if (Math.abs(a[1] / grid - Math.round(a[1] / grid)) > EPS) return;
    const iy = Math.round(a[1] / grid);
    if (iy < ctx.loY || iy > ctx.hiY) return;
    const lo = Math.min(a[0], b[0]);
    const hi = Math.max(a[0], b[0]);
    if (hi - lo <= EPS) return;
    const ixLo = Math.max(ctx.loX, Math.floor(lo / grid));
    const ixHi = Math.min(ctx.hiX - 1, Math.ceil(hi / grid) - 1);
    for (let ix = ixLo; ix <= ixHi; ix += 1) {
      if (Math.min((ix + 1) * grid, hi) - Math.max(ix * grid, lo) <= EPS) continue;
      add(segmentKey(ix, iy, 1));
    }
    return;
  }
  if (Math.abs(a[0] - b[0]) <= EPS) {
    if (Math.abs(a[0] / grid - Math.round(a[0] / grid)) > EPS) return;
    const ix = Math.round(a[0] / grid);
    if (ix < ctx.loX || ix > ctx.hiX) return;
    const lo = Math.min(a[1], b[1]);
    const hi = Math.max(a[1], b[1]);
    if (hi - lo <= EPS) return;
    const iyLo = Math.max(ctx.loY, Math.floor(lo / grid));
    const iyHi = Math.min(ctx.hiY - 1, Math.ceil(hi / grid) - 1);
    for (let iy = iyLo; iy <= iyHi; iy += 1) {
      if (Math.min((iy + 1) * grid, hi) - Math.max(iy * grid, lo) <= EPS) continue;
      add(segmentKey(ix, iy, 2));
    }
  }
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
 * 桩线可落的竖直列（格点索引）。从端口边界向外至少跨出一格（k>=1），
 * 再按 margin 净距带继续外推并额外留出并行通道：
 * - 每个输入/输出端口的引线都先沿端口方向直行至少一格，再允许转弯；
 * - 同一端口的多条边因此能把接入桩线分到不同列，避免共线重叠，也让桩线本身
 *   尽量走在模块净距带之外。
 * 端口锚点 y 不在格点上时，引出拐点允许保留锚点 y（x 仍在格点列上）。
 */
function stubColumns(ctx: GridContext, baseIx: number, outward: number): number[] {
  const extra = Math.ceil(ctx.margin / ctx.grid) + 4;
  const result: number[] = [];
  for (let k = 1; k <= extra; k += 1) {
    const ix = clampIx(baseIx + outward * k, ctx);
    if (!result.includes(ix)) result.push(ix);
  }
  return result;
}

/**
 * 同一信号组内已路由边的「直穿」网格顶点：在某个顶点上，已有边沿某轴
 * 直穿而过（左+右=水平直穿，上+下=垂直直穿）。新边若在该顶点沿另一轴
 * 直穿，就会与同信号分支形成 X 形自我交叉；共线重叠（共用主干）或 T 形
 * 分叉不受影响。
 */
interface GroupStraight {
  h: Set<number>;
  v: Set<number>;
}

function straightVertexPenalty(
  straight: GroupStraight | undefined,
  index: number,
  axis: Dir,
  penalty: number,
): number {
  if (!straight || penalty <= 0) return 0;
  if (axis === 1) return straight.v.has(index) ? penalty : 0;
  if (axis === 2) return straight.h.has(index) ? penalty : 0;
  return 0;
}

/** 桩线内部格点穿过同组已有直穿段（垂直方向）时的代价 */
function stubCrossPenalty(
  ctx: GridContext,
  stub: Stub,
  straight: GroupStraight | undefined,
  penalty: number,
): number {
  if (!straight || penalty <= 0) return 0;
  const { grid } = ctx;
  let total = 0;
  const checkH = (y: number, x0: number, x1: number): void => {
    if (Math.abs(y / grid - Math.round(y / grid)) > EPS) return;
    const iy = Math.round(y / grid);
    const lo = Math.ceil(Math.min(x0, x1) / grid + EPS);
    const hi = Math.floor(Math.max(x0, x1) / grid - EPS);
    for (let ix = lo; ix <= hi; ix += 1) {
      if (ix < ctx.loX || ix > ctx.hiX || iy < ctx.loY || iy > ctx.hiY) continue;
      const idx = indexOf(ix, iy, ctx);
      if (straight.v.has(idx)) total += penalty;
    }
  };
  const checkV = (x: number, y0: number, y1: number): void => {
    if (Math.abs(x / grid - Math.round(x / grid)) > EPS) return;
    const ix = Math.round(x / grid);
    const lo = Math.ceil(Math.min(y0, y1) / grid + EPS);
    const hi = Math.floor(Math.max(y0, y1) / grid - EPS);
    for (let iy = lo; iy <= hi; iy += 1) {
      if (ix < ctx.loX || ix > ctx.hiX || iy < ctx.loY || iy > ctx.hiY) continue;
      const idx = indexOf(ix, iy, ctx);
      if (straight.h.has(idx)) total += penalty;
    }
  };
  for (let i = 1; i < stub.points.length; i += 1) {
    const a = stub.points[i - 1];
    const b = stub.points[i];
    if (Math.abs(a[1] - b[1]) <= EPS) checkH(a[1], a[0], b[0]);
    else if (Math.abs(a[0] - b[0]) <= EPS) checkV(a[0], a[1], b[1]);
  }
  return total;
}

/** 登记一条已路由折线中所有「直穿」网格顶点，供同组后续边避让 */
function recordStraightVertices(
  straight: GroupStraight,
  points: readonly Pt[],
  ctx: GridContext,
): void {
  const { grid } = ctx;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.abs(a[1] - b[1]) <= EPS) {
      if (Math.abs(a[1] / grid - Math.round(a[1] / grid)) > EPS) continue;
      const iy = Math.round(a[1] / grid);
      const lo = Math.ceil(Math.min(a[0], b[0]) / grid + EPS);
      const hi = Math.floor(Math.max(a[0], b[0]) / grid - EPS);
      for (let ix = lo; ix <= hi; ix += 1) {
        if (ix < ctx.loX || ix > ctx.hiX || iy < ctx.loY || iy > ctx.hiY) continue;
        straight.h.add(indexOf(ix, iy, ctx));
      }
    } else if (Math.abs(a[0] - b[0]) <= EPS) {
      if (Math.abs(a[0] / grid - Math.round(a[0] / grid)) > EPS) continue;
      const ix = Math.round(a[0] / grid);
      const lo = Math.ceil(Math.min(a[1], b[1]) / grid + EPS);
      const hi = Math.floor(Math.max(a[1], b[1]) / grid - EPS);
      for (let iy = lo; iy <= hi; iy += 1) {
        if (ix < ctx.loX || ix > ctx.hiX || iy < ctx.loY || iy > ctx.hiY) continue;
        straight.v.add(indexOf(ix, iy, ctx));
      }
    }
  }
}

/**
 * 在 (格点 × 来向) 状态图上跑 A*：
 *  - 桩线作为多源起点 / 虚拟终点的接入成本；与其它信号组已占用线段共线重叠的
 *    桩线候选直接丢弃（硬约束）；
 *  - 单位网格段成本 = 1 + 转弯惩罚 + 净距软惩罚；与其它信号组已占用线段冲突的
 *    单位步直接跳过（硬约束，不进入松弛）；
 *  - heuristic 为到目标锚点的曼哈顿距离（可采纳下界）。
 */
function searchPath(
  ctx: GridContext,
  start: Pt,
  end: Pt,
  obstacles: EdgeObstacles,
  strict: boolean,
  group: number,
  straight?: GroupStraight,
): SearchResult | null {
  const { grid, W, H, loX, hiX, loY, hiY } = ctx;
  const startIx = clampIx(Math.round(start[0] / grid), ctx);
  const endIx = clampIx(Math.round(end[0] / grid), ctx);
  const endIyApprox = end[1] / grid;
  // 桩线：法向引线可穿越锚点自身模块，其余段对锚点模块与所有其它模块保持净距；
  // 网格段只被 gridRects 阻挡（所有节点含 margin 净距带）。二者分开，才能让桩线
  // 抵达锚点的同时把连线推离模块。
  const startBlocked = (a: Pt, b: Pt, lead: boolean): boolean => {
    if (!strict) return false;
    if (stubIsBlocked(a, b, obstacles.startStub.others)) return true;
    return !lead && stubIsBlocked(a, b, obstacles.startStub.own);
  };
  const endBlocked = (a: Pt, b: Pt, lead: boolean): boolean => {
    if (!strict) return false;
    if (stubIsBlocked(a, b, obstacles.endStub.others)) return true;
    return !lead && stubIsBlocked(a, b, obstacles.endStub.own);
  };
  const { blockedH, blockedV } = strict
    ? blockedSegments(ctx, obstacles.gridRects)
    : { blockedH: new Uint8Array(0), blockedV: new Uint8Array(0) };
  // 同信号分支 X 形自我交叉：远大于绕行成本，优先选可避免交叉的路径
  const crossingPenalty = ctx.overlapPenalty;

  const startCandidates = new Map<number, { stub: Stub; penalty: number }>();
  for (const columnIx of stubColumns(ctx, startIx, START_OUTWARD)) {
    for (let iy = loY; iy <= hiY; iy += 1) {
      const stub = buildStub(start, columnIx * grid, iy * grid, grid, startBlocked);
      if (!stub) continue;
      if (stubConflictsOtherGroup(ctx, stub, group)) continue;
      const index = indexOf(columnIx, iy, ctx);
      if (!startCandidates.has(index)) {
        startCandidates.set(index, {
          stub,
          penalty:
            stubEdgePenalty(ctx, stub) +
            stubCrossPenalty(ctx, stub, straight, crossingPenalty),
        });
      }
    }
  }
  const endCandidates = new Map<number, EndCandidate>();
  for (const columnIx of stubColumns(ctx, endIx, END_OUTWARD)) {
    for (let iy = loY; iy <= hiY; iy += 1) {
      const stub = buildStub(end, columnIx * grid, iy * grid, grid, endBlocked);
      if (!stub) continue;
      if (stubConflictsOtherGroup(ctx, stub, group)) continue;
      const index = indexOf(columnIx, iy, ctx);
      if (!endCandidates.has(index)) {
        endCandidates.set(index, {
          stub,
          penalty:
            stubEdgePenalty(ctx, stub) +
            stubCrossPenalty(ctx, stub, straight, crossingPenalty),
        });
      }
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
      // 网格段直行进入同方向出口桩线：在终点格点直穿同组垂直走向的已有边
      const exitCross =
        dir !== 0 && dir === terminal.stub.dir
          ? straightVertexPenalty(straight, index, dir, crossingPenalty)
          : 0;
      const ng =
        g + terminal.stub.cost + terminal.penalty + bend(dir, terminal.stub.dir) + exitCross;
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
      const stepIx = stepDir === 1 ? Math.min(ix, nIx) : ix;
      const stepIy = stepDir === 2 ? Math.min(iy, nIy) : iy;
      // 不同信号硬约束：与其它信号组已占用段（网格段或桩线段）共线重叠的单位步不可通行
      if (gridStepConflictsOtherGroup(ctx, stepIx, stepIy, stepDir, group)) continue;
      const near = strict && obstacles.softRects.length > 0 &&
        obstacles.softRects.some((rect) => segmentIntersectsRect(
          [ix * grid, iy * grid], [nIx * grid, nIy * grid], rect,
        )) ? ctx.nearOwnPenalty : 0;
      // 沿同轴直行穿过当前格点：若该格点是同组已有边的垂直直穿点，则形成 X 交叉
      const cross =
        dir !== 0 && dir === stepDir
          ? straightVertexPenalty(straight, index, dir, crossingPenalty)
          : 0;
      const ng = g + 1 + bend(dir, stepDir) + near + cross;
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

function registerOccupancy(ctx: GridContext, result: SearchResult, group: number): void {
  const { gridPath } = result;
  for (let i = 1; i < gridPath.length; i += 1) {
    const [ax, ay] = coordsOf(gridPath[i - 1], ctx);
    const [bx, by] = coordsOf(gridPath[i], ctx);
    registerSegmentOccupancy(ctx, [ax, ay], [bx, by], group);
  }
  // 桩线段同样登记占用：落在格线上的拆成单位网格段写入 occupancy（不同信号不可共线重叠），
  // 同时保留 usedStubs 以覆盖非格点锚点（如半格端口 y）的桩线。
  const startAnchor = result.startStub.points[0];
  const endAnchor = result.endStub.points[0];
  for (const [a, b] of stubSegments(result.startStub)) {
    ctx.usedStubs.push({ a, b, group, anchor: startAnchor });
    registerSegmentOccupancy(ctx, a, b, group);
  }
  for (const [a, b] of stubSegments(result.endStub)) {
    ctx.usedStubs.push({ a, b, group, anchor: endAnchor });
    registerSegmentOccupancy(ctx, a, b, group);
  }
}

/**
 * 最终降级路径：锚点 -> 沿端口方向直行一格 -> 模块上方网格通道 -> 反向接入锚点。
 * 即使主搜索完全失败 (含反向反馈边)，输入/输出引线仍满足「按端口方向至少延伸一格」，
 * 且不会因共线压缩把引线并入直穿线。
 */
function degradedPath(start: Pt, end: Pt, grid: number, margin: number): Array<[number, number]> {
  // 引出/接入距离至少覆盖端口方向一格，并尽量让出模块 margin 净距带（取整到网格列）
  const span = Math.max(grid, Math.ceil((margin - 1e-9) / grid) * grid);
  const sx = start[0] + span;
  const tx = end[0] - span;
  // 通道放在锚点行上方，留出 margin 与一个纵向半高缓冲（典型端口位于模块中部），取整到格点
  const lift = margin + 2 * grid;
  const lane = Math.floor((Math.min(start[1], end[1]) - lift) / grid) * grid;
  return compress([
    start,
    [sx, start[1]],
    [sx, lane],
    [tx, lane],
    [tx, end[1]],
    end,
  ]);
}

/**
 * 兜底路径是否仍遵守模块 margin 净距带：仅允许首段（源端口法向引线）穿越源模块、
 * 末段（目标端口法向引线）穿越目标模块，其余线段不得进入任何节点按各自有效 margin
 * 膨胀后的内部（薄型节点有效 margin 为 0）。
 */
function pathRespectsMargin(
  points: readonly Pt[],
  ctx: GridContext,
  sourceId: string,
  targetId: string,
): boolean {
  if (points.length < 2) return true;
  const rects = ctx.obstacles.map((rect) => ({ id: rect.id, rect: inflateRect(rect, rect.margin) }));
  const lastSegment = points.length - 1;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    for (const item of rects) {
      if (i === 1 && item.id === sourceId) continue;
      if (i === lastSegment && item.id === targetId) continue;
      if (segmentIntersectsRect(a, b, item.rect)) return false;
    }
  }
  return true;
}

/** 端口引线样式：输出先向右、输入从左侧接入，均至少沿端口方向延伸一格 */
function hasLeadExtensions(points: readonly Pt[], grid: number): boolean {
  if (points.length < 2) return false;
  const start = points[0];
  const afterStart = points[1];
  if (Math.abs(afterStart[1] - start[1]) > EPS || afterStart[0] - start[0] < grid - EPS) {
    return false;
  }
  const end = points[points.length - 1];
  const beforeEnd = points[points.length - 2];
  return Math.abs(beforeEnd[1] - end[1]) <= EPS && end[0] - beforeEnd[0] >= grid - EPS;
}

export function resolveAnchor(
  node: CanvasNode | undefined,
  handle: string | undefined,
  out: boolean,
): Pt {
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

function effectiveSourcePort(node: CanvasNode | undefined, handle: string | undefined): string {
  return handle ?? node?.ports.find((port) => port.direction === 'out')?.name ?? '';
}

/**
 * 信号分组：同组边视为同一信号，允许共线重叠；不同组之间仍排斥。
 * 同一信号 = 同一源端口（source + 有效 sourceHandle，即同一输出信号的扇出分支），
 * 或显式 `signal` 名相同。用并查集取并，组号取组内最靠前的边下标（边已按 id 排序）。
 */
function signalGroups(
  ordered: readonly CanvasEdge[],
  nodes: ReadonlyMap<string, CanvasNode>,
): Map<string, number> {
  const parent = ordered.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    let cursor = index;
    while (parent[cursor] !== cursor) {
      const next = parent[cursor];
      parent[cursor] = root;
      cursor = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };
  const bySource = new Map<string, number>();
  const byName = new Map<string, number>();
  ordered.forEach((edge, index) => {
    const port = effectiveSourcePort(nodes.get(edge.source), edge.sourceHandle);
    const sourceKey = `${edge.source}\u0000${port}`;
    const sameSource = bySource.get(sourceKey);
    if (sameSource !== undefined) union(sameSource, index);
    else bySource.set(sourceKey, index);
    if (edge.signal !== undefined && edge.signal !== '') {
      const sameName = byName.get(edge.signal);
      if (sameName !== undefined) union(sameName, index);
      else byName.set(edge.signal, index);
    }
  });
  const groups = new Map<string, number>();
  ordered.forEach((edge, index) => groups.set(edge.id, find(index)));
  return groups;
}

/** 同一信号组中，各分支离开共用主干的分支点（同组连线 T 形分叉处） */
function pathContainsPoint(points: readonly Pt[], point: Pt): boolean {
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    if (Math.abs(a[1] - b[1]) <= EPS) {
      if (Math.abs(point[1] - a[1]) > EPS) continue;
      const lo = Math.min(a[0], b[0]);
      const hi = Math.max(a[0], b[0]);
      if (point[0] >= lo - EPS && point[0] <= hi + EPS) return true;
    } else if (Math.abs(a[0] - b[0]) <= EPS) {
      if (Math.abs(point[0] - a[0]) > EPS) continue;
      const lo = Math.min(a[1], b[1]);
      const hi = Math.max(a[1], b[1]);
      if (point[1] >= lo - EPS && point[1] <= hi + EPS) return true;
    }
  }
  return false;
}

/** 同组所有路径在指定点处向外延伸的单位方向集合（L/R/U/D），用于判定分支点 */
function incidentDirections(paths: readonly (readonly Pt[])[], point: Pt): Set<string> {
  const dirs = new Set<string>();
  for (const points of paths) {
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1];
      const b = points[i];
      if (Math.abs(a[1] - b[1]) <= EPS) {
        if (Math.abs(point[1] - a[1]) > EPS) continue;
        const lo = Math.min(a[0], b[0]);
        const hi = Math.max(a[0], b[0]);
        if (point[0] < lo - EPS || point[0] > hi + EPS) continue;
        if (point[0] > lo + EPS) dirs.add('L');
        if (point[0] < hi - EPS) dirs.add('R');
      } else if (Math.abs(a[0] - b[0]) <= EPS) {
        if (Math.abs(point[0] - a[0]) > EPS) continue;
        const lo = Math.min(a[1], b[1]);
        const hi = Math.max(a[1], b[1]);
        if (point[1] < lo - EPS || point[1] > hi + EPS) continue;
        if (point[1] > lo + EPS) dirs.add('U');
        if (point[1] < hi - EPS) dirs.add('D');
      }
    }
  }
  return dirs;
}

/**
 * 同一信号（同源输出端口或相同 signal 名）分支点的圆点位置，按承载渲染的边 id 分组。
 * 仅当至少两条同组边都经过某点、且该点在并集路径上的入射方向数 >= 3（T 形分叉，
 * 共用主干 + 至少一条分支离开）时才算分支点；共线重叠的直线段内部、不同信号之间的
 * 汇合点、单纯端点都不产生圆点。每个分支点只归属同组中 id 最小的经过边，避免重复绘制。
 * 入参 edges 为画布边：`points` 为不含首尾锚点的中间折点（同 buildCanvasModel 的输出）。
 */
export function sameSignalJunctionPoints(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
): Map<string, Array<[number, number]>> {
  const byId = new Map<string, CanvasNode>();
  for (const node of nodes) byId.set(node.id, node);
  const ordered = [...edges].sort((a, b) => compareId(a.id, b.id));
  const groups = signalGroups(ordered, byId);
  const fullPaths = new Map<string, Pt[]>();
  for (const edge of ordered) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    const start = resolveAnchor(source, edge.sourceHandle, true);
    const end = resolveAnchor(target, edge.targetHandle, false);
    const path: Pt[] = [start];
    for (const point of edge.points ?? []) {
      const last = path[path.length - 1];
      if (Math.abs(last[0] - point[0]) > EPS || Math.abs(last[1] - point[1]) > EPS) {
        path.push(point);
      }
    }
    const last = path[path.length - 1];
    if (Math.abs(last[0] - end[0]) > EPS || Math.abs(last[1] - end[1]) > EPS) path.push(end);
    fullPaths.set(edge.id, path);
  }

  const groupMembers = new Map<number, CanvasEdge[]>();
  for (const edge of ordered) {
    const group = groups.get(edge.id) ?? 0;
    const list = groupMembers.get(group);
    if (list) list.push(edge);
    else groupMembers.set(group, [edge]);
  }

  const result = new Map<string, Array<[number, number]>>();
  for (const members of groupMembers.values()) {
    if (members.length < 2) continue;
    const paths = members.map((edge) => fullPaths.get(edge.id)!);
    const candidates: Array<[number, number]> = [];
    const seen = new Set<string>();
    for (const points of paths) {
      for (const point of points) {
        const key = `${point[0]},${point[1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push([point[0], point[1]]);
      }
    }
    for (const point of candidates) {
      const containing = members.filter((edge) => pathContainsPoint(fullPaths.get(edge.id)!, point));
      if (containing.length < 2) continue;
      const dirs = incidentDirections(paths, point);
      if (dirs.size < 3) continue;
      const owner = containing[0].id;
      const list = result.get(owner);
      if (list) list.push(point);
      else result.set(owner, [point]);
    }
  }
  for (const list of result.values()) {
    list.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  }
  return result;
}

export interface RoutingResult {
  /** 与输入边一一对应的路由结果（边按 id 排序） */
  edges: RoutedEdge[];
  /**
   * 是否所有边都在完整约束下（节点障碍 + 净距带 + 端口至少一格引出 + 不同信号零共线
   * 重叠）找到了严格路径。任一严格搜索失败（落到忽略障碍/降级通道）即为 false。
   */
  feasible: boolean;
}

/**
 * 纯函数：按 edge.id 稳定排序，逐条路由。
 * 找不到无冲突路径时按「忽略障碍 -> 简单通道」逐级降级，绝不抛错；
 * 同时以 `feasible` 报告是否存在任何降级，供交互层拒绝不可行布局。
 */
export function evaluateOrthogonalRouting(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  options: RoutingOptions = {},
): RoutingResult {
  const grid = finiteOrDefault(options.grid, GRID_SIZE, 1);
  const clearance = finiteOrDefault(options.clearance, 0, 0);
  const margin = finiteOrDefault(options.margin, grid, 0);
  const byId = new Map<string, CanvasNode>();
  for (const node of nodes) byId.set(node.id, node);
  const ctx = makeContext(nodes, edges.length, grid, clearance, margin);
  const ordered = [...edges].sort((a, b) => compareId(a.id, b.id));
  const groups = signalGroups(ordered, byId);
  const straightByGroup = new Map<number, GroupStraight>();
  const groupStraight = (group: number): GroupStraight => {
    let straight = straightByGroup.get(group);
    if (!straight) {
      straight = { h: new Set<number>(), v: new Set<number>() };
      straightByGroup.set(group, straight);
    }
    return straight;
  };
  let feasible = true;

  const routed: RoutedEdge[] = [];
  for (const edge of ordered) {
    const group = groups.get(edge.id) ?? 0;
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    const start = resolveAnchor(source, edge.sourceHandle, true);
    const end = resolveAnchor(target, edge.targetHandle, false);
    const obstacles = edgeObstacles(ctx, edge.source, edge.target);

    const straight = straightByGroup.get(group);
    const strict = searchPath(ctx, start, end, obstacles, true, group, straight);
    if (!strict) {
      feasible = false;
      if (options.stopOnInfeasible) break;
    }
    const found = strict ?? searchPath(ctx, start, end, obstacles, false, group, straight);
    let points: Array<[number, number]>;
    let usedFound = false;
    if (found) {
      const candidate = assemble(found, ctx);
      // 严格路径必然满足引线与 margin；忽略障碍的兜底路径若折返覆盖引线或侵入
      // 任一模块的 margin 净距带，则退回四周留距的降级通道（margin 始终生效）。
      const styled = hasLeadExtensions(candidate, grid);
      const marginOk = strict || pathRespectsMargin(candidate, ctx, edge.source, edge.target);
      if (styled && marginOk) {
        points = candidate;
        usedFound = true;
      } else {
        points = degradedPath(start, end, grid, margin);
      }
    } else {
      points = degradedPath(start, end, grid, margin);
    }
    if (usedFound) registerOccupancy(ctx, found!, group);
    // 登记本边所有直穿顶点，供同信号后续分支避免 X 形自我交叉
    recordStraightVertices(groupStraight(group), points, ctx);
    routed.push({ id: edge.id, points });
  }
  return { edges: routed, feasible };
}

/** 纯函数：按 edge.id 稳定排序，逐条路由，返回与输入边一一对应的结果 */
export function routeOrthogonalEdges(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  options: RoutingOptions = {},
): RoutedEdge[] {
  return evaluateOrthogonalRouting(nodes, edges, options).edges;
}

/** 当前布局下所有连线能否在完整约束内严格塞下（不降级、不穿模块净距带） */
export function isRoutingFeasible(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  options: RoutingOptions = {},
): boolean {
  return evaluateOrthogonalRouting(nodes, edges, { ...options, stopOnInfeasible: true }).feasible;
}

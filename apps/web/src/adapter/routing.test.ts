import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, PortSpec } from '@ode/contracts';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  THIN_NODE_HEIGHT,
  portAnchors,
} from './geometry';
import {
  evaluateOrthogonalRouting,
  isRoutingFeasible,
  pathIntersectsRect,
  routeOrthogonalEdges,
  sameSignalJunctionPoints,
  segmentsOverlap,
} from './routing';
import type { RoutedEdge } from './routing';
import { isCanvasMoveFeasible } from './xyflow';

type Pt = readonly [number, number];

const PORTS: PortSpec[] = [
  { name: 'u', direction: 'in', type: 'real' },
  { name: 'y', direction: 'out', type: 'real' },
];

function node(id: string, x: number, y: number, overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id,
    x,
    y,
    w: DEFAULT_NODE_WIDTH,
    h: DEFAULT_NODE_HEIGHT,
    ports: PORTS.map((port) => ({ ...port })),
    ...overrides,
  };
}

function edge(
  id: string,
  source: string,
  target: string,
  overrides: Partial<CanvasEdge> = {},
): CanvasEdge {
  return { id, source, sourceHandle: 'y', target, targetHandle: 'u', ...overrides };
}

/** 薄型节点（Goto / From / Inport / Outport）：120×30，纵向中心落在格线上（y 可为 5 mod 20） */
function thinNode(id: string, type: string, x: number, centerY: number, w: number = 120): CanvasNode {
  return {
    id,
    x,
    y: centerY - THIN_NODE_HEIGHT / 2,
    w,
    h: THIN_NODE_HEIGHT,
    ports: PORTS.map((port) => ({ ...port })),
    data: { type },
  };
}

function segments(points: readonly Pt[]): Array<[Pt, Pt]> {
  const result: Array<[Pt, Pt]> = [];
  for (let i = 1; i < points.length; i += 1) result.push([points[i - 1], points[i]]);
  return result;
}

function assertOrthogonal(points: readonly Pt[]): void {
  expect(points.length).toBeGreaterThanOrEqual(2);
  for (const [a, b] of segments(points)) {
    const horizontal = Math.abs(a[1] - b[1]) < 1e-9;
    const vertical = Math.abs(a[0] - b[0]) < 1e-9;
    expect(horizontal || vertical).toBe(true);
    expect(horizontal && vertical).toBe(false); // 不允许连续重复点
  }
}

/**
 * 中间折点网格对齐：端口引线拐点（紧邻起终锚点的第 2/倒数第 2 点）允许保留
 * 端口的非格点 y（x 仍须在网格列上），其余中间折点必须全部落在格点。
 */
function assertGridInterior(points: readonly Pt[], grid: number = GRID_SIZE): void {
  const last = points.length - 1;
  for (let i = 1; i < last; i += 1) {
    const leadCorner =
      (i === 1 && Math.abs(points[i][1] - points[0][1]) < 1e-9) ||
      (i === last - 1 && Math.abs(points[i][1] - points[last][1]) < 1e-9);
    expect(Math.abs(points[i][0] % grid)).toBe(0);
    if (!leadCorner) expect(Math.abs(points[i][1] % grid)).toBe(0);
  }
}

/** 端口引线：输出锚点先向右、输入锚点从左侧接入，均至少沿端口方向延伸一格 */
function assertLeadExtensions(points: readonly Pt[], grid: number = GRID_SIZE): void {
  expect(points.length).toBeGreaterThanOrEqual(2);
  const start = points[0];
  const afterStart = points[1];
  expect(Math.abs(afterStart[1] - start[1])).toBeLessThan(1e-9);
  expect(afterStart[0] - start[0]).toBeGreaterThanOrEqual(grid - 1e-9);
  const end = points[points.length - 1];
  const beforeEnd = points[points.length - 2];
  expect(Math.abs(beforeEnd[1] - end[1])).toBeLessThan(1e-9);
  expect(end[0] - beforeEnd[0]).toBeGreaterThanOrEqual(grid - 1e-9);
}

function assertNoOverlap(a: RoutedEdge, b: RoutedEdge): void {
  for (const [p1, p2] of segments(a.points)) {
    for (const [q1, q2] of segments(b.points)) {
      expect(segmentsOverlap(p1, p2, q1, q2)).toBe(false);
    }
  }
}

/**
 * 非端口引线段与所有模块保持至少 margin 净距：跳过首段（源端口法向引线）对源模块、
 * 末段对目标模块的检查（端口引线必须抵达锚点），其余线段含桩线竖直段一律检查。
 */
function assertMarginClear(
  points: readonly Pt[],
  nodes: readonly CanvasNode[],
  margin: number,
  sourceId: string,
  targetId: string,
): void {
  const lastSegment = points.length - 1;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    for (const n of nodes) {
      if (i === 1 && n.id === sourceId) continue;
      if (i === lastSegment && n.id === targetId) continue;
      expect(segmentDistance(a, b, plainRect(n))).toBeGreaterThanOrEqual(margin - 1e-9);
    }
  }
}

function anchorOf(n: CanvasNode, handle: string | undefined, out: boolean): [number, number] {
  const anchors = portAnchors(n.ports, n.w, n.h);
  const name = handle ?? n.ports.find((port) => port.direction === (out ? 'out' : 'in'))?.name;
  const relative = name ? anchors[name] : undefined;
  return [
    n.x + (relative?.x ?? (out ? (n.w ?? DEFAULT_NODE_WIDTH) : 0)),
    n.y + (relative?.y ?? (n.h ?? DEFAULT_NODE_HEIGHT) / 2),
  ];
}

function inflatedRect(n: CanvasNode, clearance: number = GRID_SIZE): {
  x: number; y: number; w: number; h: number;
} {
  return {
    x: n.x - clearance,
    y: n.y - clearance,
    w: (n.w ?? DEFAULT_NODE_WIDTH) + 2 * clearance,
    h: (n.h ?? DEFAULT_NODE_HEIGHT) + 2 * clearance,
  };
}

function plainRect(n: CanvasNode): { x: number; y: number; w: number; h: number } {
  return { x: n.x, y: n.y, w: n.w ?? DEFAULT_NODE_WIDTH, h: n.h ?? DEFAULT_NODE_HEIGHT };
}

/**
 * A* 网格段（首尾桩线除外）：桩线最多由首尾各 2 段组成
 * （[anchor, [columnX, anchorY], [columnX, rowY]]），因此先去掉首尾各 2 段；
 * 剩余段必须两端都在格点上，且不落在端口锚点行/端口边界列上（那些只可能是
 * 桩线，桩线允许贴着端口边界接入、不受 margin 约束）。端口锚点行与边界列都在
 * margin 膨胀矩形内部，真正的网格段不可能落在那里，此过滤不会放宽约束。
 */
function gridSegmentsOf(
  points: readonly Pt[],
  nodes: readonly CanvasNode[],
): Array<[Pt, Pt]> {
  const onGrid = (p: Pt): boolean =>
    Math.abs(p[0] % GRID_SIZE) < 1e-9 && Math.abs(p[1] % GRID_SIZE) < 1e-9;
  const boundaryColumns = nodes.flatMap((n) => [n.x, n.x + (n.w ?? DEFAULT_NODE_WIDTH)]);
  const anchorRows = nodes.map((n) => n.y + (n.h ?? DEFAULT_NODE_HEIGHT) / 2);
  const isStubLine = (a: Pt, b: Pt): boolean =>
    Math.abs(a[1] - b[1]) < 1e-9
      ? anchorRows.some((y) => Math.abs(a[1] - y) < 1e-9)
      : boundaryColumns.some((x) => Math.abs(a[0] - x) < 1e-9);
  const segs = segments(points);
  return segs.filter(([a, b], i) =>
    i >= 2 && i < segs.length - 2 && onGrid(a) && onGrid(b) && !isStubLine(a, b));
}

/** 轴对齐线段到矩形的最小净距（相交为 0） */
function segmentDistance(
  a: Pt,
  b: Pt,
  rect: { x: number; y: number; w: number; h: number },
): number {
  const dx = Math.max(rect.x - Math.max(a[0], b[0]), Math.min(a[0], b[0]) - (rect.x + rect.w), 0);
  const dy = Math.max(rect.y - Math.max(a[1], b[1]), Math.min(a[1], b[1]) - (rect.y + rect.h), 0);
  return Math.hypot(dx, dy);
}

function minGridDistance(result: readonly RoutedEdge[], nodes: readonly CanvasNode[]): number {
  let min = Infinity;
  for (const routed of result) {
    for (const [a, b] of gridSegmentsOf(routed.points, nodes)) {
      for (const n of nodes) min = Math.min(min, segmentDistance(a, b, plainRect(n)));
    }
  }
  return min;
}

/** 绕行水平通道：节点纵向范围之外、长于一个 grid 的水平网格段所在 y */
function horizontalLanes(result: readonly RoutedEdge[], nodes: readonly CanvasNode[]): number[] {
  const top = Math.min(...nodes.map((n) => n.y));
  const bottom = Math.max(...nodes.map((n) => n.y + (n.h ?? DEFAULT_NODE_HEIGHT)));
  const lanes: number[] = [];
  for (const routed of result) {
    for (const [a, b] of gridSegmentsOf(routed.points, nodes)) {
      if (Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[0] - b[0]) > GRID_SIZE
        && (a[1] < top || a[1] > bottom)) lanes.push(a[1]);
    }
  }
  return lanes;
}

/** 复刻 demo 布局：x = 40/260/480/700/920/1140、y=200、w=160、h=80 */
function demoLayout(): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const nodes = [40, 260, 480, 700, 920, 1140].map((x, i) =>
    node(['cc', 'i1', 'z1', 'c1', 'd1', 'd2'][i], x, 200));
  const edges = [
    edge('L0', 'i1', 'cc'),
    edge('L1', 'cc', 'i1'),
    edge('L2', 'i1', 'z1'),
    edge('L3', 'z1', 'c1'),
    edge('L4', 'c1', 'd1'),
    edge('L5', 'd1', 'd2'),
    edge('L6', 'd2', 'c1'),
  ];
  return { nodes, edges };
}

/**
 * demoLayout 去掉 L6 后的可行布局：L6（d2 -> c1）与 L3（z1 -> c1）不同源却争用同一
 * 目标端口 c1.u，新规则下入口引线必然共线重叠而严格不可行；去掉 L6 后所有目标端口
 * 唯一（或同信号共享），可严格无重叠路由。
 */
function feasibleDemoLayout(): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const { nodes, edges } = demoLayout();
  return { nodes, edges: edges.filter((item) => item.id !== 'L6') };
}

describe('routeOrthogonalEdges', () => {
  it('单条前向边：锚点精确、正交、中间折点格点对齐', () => {
    const a = node('a', 40, 40);
    const b = node('b', 400, 40);
    const result = routeOrthogonalEdges([a, b], [edge('e1', 'a', 'b')]);
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('e1');
    expect(result[0].points[0]).toEqual(anchorOf(a, 'y', true));
    expect(result[0].points[result[0].points.length - 1]).toEqual(anchorOf(b, 'u', false));
    assertOrthogonal(result[0].points);
    assertGridInterior(result[0].points);
    assertLeadExtensions(result[0].points);
    expect(pathIntersectsRect(result[0].points, plainRect(a))).toBe(false);
    expect(pathIntersectsRect(result[0].points, plainRect(b))).toBe(false);
  });

  it('多端口锚点：端点全部落在格点、同侧间隔两格，路由折点全部对齐', () => {
    const ports: PortSpec[] = [
      { name: 'u1', direction: 'in', type: 'real' },
      { name: 'u2', direction: 'in', type: 'real' },
      { name: 'y1', direction: 'out', type: 'real' },
      { name: 'y2', direction: 'out', type: 'real' },
    ];
    const a = node('a', 40, 40, { ports });
    const b = node('b', 400, 40, { ports });
    const anchors = portAnchors(ports, a.w!, a.h!);
    expect(Object.values(anchors).every((anchor) => anchor.y % GRID_SIZE === 0)).toBe(true);
    expect(anchors.y2.y - anchors.y1.y).toBe(2 * GRID_SIZE);
    expect(anchors.u2.y - anchors.u1.y).toBe(2 * GRID_SIZE);
    const result = routeOrthogonalEdges(
      [a, b],
      [edge('e1', 'a', 'b', { sourceHandle: 'y2', targetHandle: 'u2' })],
    );
    expect(result[0].points[0]).toEqual(anchorOf(a, 'y2', true));
    expect(result[0].points[result[0].points.length - 1]).toEqual(anchorOf(b, 'u2', false));
    expect(result[0].points[0][1] % GRID_SIZE).toBe(0);
    assertOrthogonal(result[0].points);
    assertGridInterior(result[0].points);
    assertLeadExtensions(result[0].points);
  });

  it('同一信号扇出分支不得 X 形自我交叉：sin_th 输出分为 gain_k 与 obs_sin 两支时共用主干后再分叉', () => {
    // 复现上传布局：sin_th (40,160) 输出同时接 gain_k (260,200) 与 obs_sin (280,320)。
    // 旧路由 L0 在 (220,240) 进入 gain_k，L6 沿 x=240 下行，两分支在 (240,240) 十字交叉。
    const sin = node('sin_th', 40, 160);
    const gain = node('gain_k', 260, 200);
    const obs = node('obs_sin', 280, 320);
    const result = routeOrthogonalEdges(
      [sin, gain, obs],
      [edge('L0', 'sin_th', 'gain_k'), edge('L6', 'sin_th', 'obs_sin')],
    );
    for (const routed of result) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      assertLeadExtensions(routed.points);
    }
    const crossings: string[] = [];
    for (const [a, b] of segments(result[0].points)) {
      for (const [c, d] of segments(result[1].points)) {
        const aH = Math.abs(a[1] - b[1]) < 1e-9;
        const cH = Math.abs(c[1] - d[1]) < 1e-9;
        if (aH === cH) continue;
        const h = aH ? [a, b] as const : [c, d] as const;
        const v = aH ? [c, d] as const : [a, b] as const;
        const x = v[0][0];
        const y = h[0][1];
        const hLo = Math.min(h[0][0], h[1][0]);
        const hHi = Math.max(h[0][0], h[1][0]);
        const vLo = Math.min(v[0][1], v[1][1]);
        const vHi = Math.max(v[0][1], v[1][1]);
        if (x > hLo + 1e-9 && x < hHi - 1e-9 && y > vLo + 1e-9 && y < vHi - 1e-9) {
          crossings.push(`(${x},${y})`);
        }
      }
    }
    expect(crossings).toEqual([]);
    // 同信号分支仍应共用主干（L6 沿 L0 的输出引线/竖段重叠后继续下行），不是完全不沾边
    expect(
      segments(result[0].points).some(([a, b]) =>
        segments(result[1].points).some(([c, d]) => segmentsOverlap(a, b, c, d))),
    ).toBe(true);
    expect(isRoutingFeasible([sin, gain, obs], [
      edge('L0', 'sin_th', 'gain_k'),
      edge('L6', 'sin_th', 'obs_sin'),
    ])).toBe(true);
  });

  it('同信号分支点：仅同源分叉处给出圆点，不同信号汇入同一端口不产生圆点', () => {
    const sin = node('sin_th', 40, 200);
    const gain = node('gain_k', 260, 200);
    const obs = node('obs_sin', 40, 320);
    const edges = [edge('L0', 'sin_th', 'gain_k'), edge('L6', 'sin_th', 'obs_sin')];
    const routes = routeOrthogonalEdges([sin, gain, obs], edges);
    const withPoints = edges.map((item, index) => ({
      ...item,
      points: routes[index].points.slice(1, -1),
    }));
    const junctions = sameSignalJunctionPoints([sin, gain, obs], withPoints);
    // L0/L6 同源 sin_th.y：共用输出主干后在 (220,240) 分叉，归属 id 较小的 L0
    expect(junctions.get('L0')).toEqual([[220, 240]]);
    expect(junctions.get('L6')).toBeUndefined();

    // 不同信号（不同源端口）即使汇入同一目标端口，也不画分支圆点
    const a1 = node('a1', 40, 80);
    const a2 = node('a2', 40, 280);
    const c = node('c', 600, 180);
    const diffEdges = [edge('e1', 'a1', 'c'), edge('e2', 'a2', 'c')];
    const diffRoutes = routeOrthogonalEdges([a1, a2, c], diffEdges);
    const diffWithPoints = diffEdges.map((item, index) => ({
      ...item,
      points: diffRoutes[index].points.slice(1, -1),
    }));
    const diffJunctions = sameSignalJunctionPoints([a1, a2, c], diffWithPoints);
    expect([...diffJunctions.entries()]).toEqual([]);
  });

  it('同一信号（同源端口）的两条边：不互相排斥，允许共线重叠', () => {
    const a = node('a', 40, 40);
    const b = node('b', 400, 40);
    const nodes = [a, b];
    const edges = [edge('e1', 'a', 'b'), edge('e2', 'a', 'b')];
    const result = routeOrthogonalEdges(nodes, edges);
    expect(result.map((item) => item.id)).toEqual(['e1', 'e2']);
    for (const routed of result) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
    }
    // 同一信号不施加占用惩罚：两条边走同一条路径，重叠被允许
    expect(result[1].points).toEqual(result[0].points);
    expect(
      segments(result[0].points).some(([p1, p2]) =>
        segments(result[1].points).some(([q1, q2]) => segmentsOverlap(p1, p2, q1, q2))),
    ).toBe(true);
  });

  it('不同信号在网格上共享一段会被硬性避开：可行时零共线重叠（只允许点相交）', () => {
    // 两堵墙在 y=200 只留一条水平网格通道：两个不同信号都必须从左穿到右。
    // 先路由的边占用该通道后，后路由的边必须整体绕行，绝不允许共线重叠。
    const nodes = [
      node('a1', 40, 40),
      node('a2', 40, 200),
      node('c1', 760, 40),
      node('c2', 760, 200),
      node('wallTop', 340, -300, { w: 120, h: 480 }),
      node('wallBot', 340, 220, { w: 120, h: 480 }),
    ];
    const edges = [edge('e1', 'a1', 'c1'), edge('e2', 'a2', 'c2')];
    const evaluated = evaluateOrthogonalRouting(nodes, edges);
    expect(evaluated.feasible).toBe(true);
    expect(isRoutingFeasible(nodes, edges)).toBe(true);
    expect(evaluated.edges.map((item) => item.id)).toEqual(['e1', 'e2']);
    const byId = new Map(nodes.map((item) => [item.id, item]));
    expect(evaluated.edges[0].points[0]).toEqual(anchorOf(byId.get('a1')!, 'y', true));
    expect(evaluated.edges[0].points[evaluated.edges[0].points.length - 1])
      .toEqual(anchorOf(byId.get('c1')!, 'u', false));
    expect(evaluated.edges[1].points[0]).toEqual(anchorOf(byId.get('a2')!, 'y', true));
    expect(evaluated.edges[1].points[evaluated.edges[1].points.length - 1])
      .toEqual(anchorOf(byId.get('c2')!, 'u', false));
    for (const routed of evaluated.edges) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      assertLeadExtensions(routed.points);
    }
    // 不同信号：任意两条边的任意线段都不得同向共线正长度重叠（交叉/端点接触允许）
    assertNoOverlap(evaluated.edges[0], evaluated.edges[1]);
  });

  it('不同信号汇入同一目标端口：严格路由不可行，降级路径仍正交合法且保持引线', () => {
    // 三条不同源的边汇入同一端口 c.u：入口水平引线必然共线重叠，新规则下严格不可行，
    // 但仍须返回正交合法、带端口引线的降级路径，并以 feasible=false 报告。
    const c = node('c', 700, 200);
    const nodes = [node('a1', 40, 40), node('a2', 40, 200), node('a3', 40, 360), c];
    const edges = [edge('e1', 'a1', 'c'), edge('e2', 'a2', 'c'), edge('e3', 'a3', 'c')];
    expect(isRoutingFeasible(nodes, edges)).toBe(false);
    const evaluated = evaluateOrthogonalRouting(nodes, edges);
    expect(evaluated.feasible).toBe(false);
    expect(evaluated.edges).toHaveLength(3);
    for (const routed of evaluated.edges) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      assertLeadExtensions(routed.points);
    }
  });

  it('显式 signal 名相同视为同一信号：不同源端口也可共用通道', () => {
    const nodes = [
      node('a1', 40, 40),
      node('a2', 40, 200),
      node('b1', 700, 40),
      node('b2', 700, 200),
      node('wall', 300, 120, { w: 200, h: 300 }),
    ];
    const edgesNamed = [
      edge('e1', 'a1', 'b1', { signal: 'shared' }),
      edge('e2', 'a2', 'b2', { signal: 'shared' }),
    ];
    const shared = routeOrthogonalEdges(nodes, edgesNamed, { clearance: GRID_SIZE });
    expect(shared.map((item) => item.id)).toEqual(['e1', 'e2']);
    for (const routed of shared) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
    }
    const overlaps = shared[0].points.slice(1).some((p1, i) => {
      const q1 = shared[0].points[i];
      return shared[1].points.slice(1).some((p2, j) => {
        const q2 = shared[1].points[j];
        return segmentsOverlap(q1, p1, q2, p2);
      });
    });
    expect(overlaps).toBe(true);
    // 对照：去掉信号名后成为两个不同信号，必须错开通道、不共线重叠
    const separate = routeOrthogonalEdges(
      nodes,
      edgesNamed.map((item) => ({ ...item, signal: undefined })),
      { clearance: GRID_SIZE },
    );
    assertNoOverlap(separate[0], separate[1]);
  });

  it('中间存在障碍节点：不穿过其 clearance 膨胀矩形', () => {
    const a = node('a', 40, 40);
    const blocker = node('m', 300, 20, { w: 160, h: 160 });
    const b = node('b', 600, 40);
    const result = routeOrthogonalEdges([a, blocker, b], [edge('e1', 'a', 'b')]);
    const points = result[0].points;
    expect(points.length).toBeGreaterThan(2);
    assertOrthogonal(points);
    assertGridInterior(points);
    expect(pathIntersectsRect(points, inflatedRect(blocker))).toBe(false);
    expect(pathIntersectsRect(points, plainRect(a))).toBe(false);
    expect(pathIntersectsRect(points, plainRect(b))).toBe(false);
  });

  it('多个障碍与多条边：所有结果均不穿矩形，不同信号零共线重叠、同信号可共享路径', () => {
    const nodes = [
      node('a', 40, 40),
      node('b', 40, 200),
      node('m1', 300, 20, { w: 160, h: 160 }),
      node('m2', 300, 220, { w: 160, h: 160 }),
      node('c', 600, 40),
      node('d', 600, 200),
    ];
    const edges = [
      edge('e1', 'a', 'c'),
      edge('e2', 'b', 'd'),
      edge('e3', 'a', 'c'),
    ];
    const result = routeOrthogonalEdges(nodes, edges);
    expect(result.map((item) => item.id)).toEqual(['e1', 'e2', 'e3']);
    expect(isRoutingFeasible(nodes, edges)).toBe(true);
    for (const routed of result) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      for (const obstacle of nodes) {
        expect(pathIntersectsRect(routed.points, plainRect(obstacle))).toBe(false);
        if (obstacle.id === 'm1' || obstacle.id === 'm2') {
          expect(pathIntersectsRect(routed.points, inflatedRect(obstacle))).toBe(false);
        }
      }
    }
    // e1 与 e3 同为源端口 a:y 的同一信号（允许共线重叠/共享路径）；e2 为另一信号，
    // 与 e1/e3 之间必须零共线重叠（只允许垂直交叉或端点接触）
    assertNoOverlap(result[0], result[1]);
    assertNoOverlap(result[2], result[1]);
    expect(
      segments(result[0].points).some(([p1, p2]) =>
        segments(result[2].points).some(([q1, q2]) => segmentsOverlap(p1, p2, q1, q2))),
    ).toBe(true);
  });

  it('反向反馈边：从出口绕到目标左侧，路径非平凡且不穿起终节点', () => {
    const a = node('a', 400, 40);
    const b = node('b', 40, 40);
    const result = routeOrthogonalEdges([a, b], [edge('fb', 'a', 'b')]);
    const points = result[0].points;
    expect(points[0]).toEqual(anchorOf(a, 'y', true));
    expect(points[points.length - 1]).toEqual(anchorOf(b, 'u', false));
    expect(points.length).toBeGreaterThan(2);
    assertOrthogonal(points);
    assertGridInterior(points);
    expect(pathIntersectsRect(points, plainRect(a))).toBe(false);
    expect(pathIntersectsRect(points, plainRect(b))).toBe(false);
    // 必须从源出口先向右/上下绕行，而不是直接横穿源节点
    expect(points[1][0]).toBeGreaterThanOrEqual(points[0][0]);
    assertLeadExtensions(points);
  });

  it('确定性：两次调用深度相等，且入参未被修改', () => {
    const nodes = [
      node('a', 40, 40),
      node('b', 40, 200),
      node('m', 300, 20, { w: 160, h: 160 }),
      node('c', 600, 40),
    ];
    const edges = [edge('e2', 'b', 'c'), edge('e1', 'a', 'c'), edge('e3', 'c', 'b')];
    const snapshot = JSON.stringify({ nodes, edges });
    const first = routeOrthogonalEdges(nodes, edges);
    const second = routeOrthogonalEdges(nodes, edges);
    expect(first).toEqual(second);
    expect(JSON.stringify({ nodes, edges })).toBe(snapshot);
    expect(first.map((item) => item.id)).toEqual(['e1', 'e2', 'e3']);
  });

  it('自定义 grid / clearance 生效', () => {
    const a = node('a', 50, 50, { w: 150, h: 75 });
    const b = node('b', 450, 50, { w: 150, h: 75 });
    const result = routeOrthogonalEdges([a, b], [edge('e1', 'a', 'b')], { grid: 25, clearance: 25 });
    assertOrthogonal(result[0].points);
    assertGridInterior(result[0].points, 25);
  });

  it('极端密集布局：无可行通道时降级但仍返回合法正交路径，不抛错', () => {
    const a = node('a', 40, 40);
    const b = node('b', 400, 40);
    // 一堵跨越整个画布的墙，使严格搜索没有可用桩线通道
    const wall = node('wall', 180, -800, { w: 40, h: 2000 });
    expect(() => routeOrthogonalEdges([a, b, wall], [edge('e1', 'a', 'b')])).not.toThrow();
    const result = routeOrthogonalEdges([a, b, wall], [edge('e1', 'a', 'b')]);
    expect(result).toHaveLength(1);
    expect(result[0].points[0]).toEqual(anchorOf(a, 'y', true));
    expect(result[0].points[result[0].points.length - 1]).toEqual(anchorOf(b, 'u', false));
    assertOrthogonal(result[0].points);
    assertGridInterior(result[0].points);
  });

  it('降级与边界输入：空边集、悬空节点、无端口节点均返回合法路径', () => {
    expect(routeOrthogonalEdges([], [])).toEqual([]);
    const a = node('a', 40, 40, { ports: [] });
    const b = node('b', 400, 40, { ports: [] });
    const result = routeOrthogonalEdges([a, b], [
      edge('e1', 'a', 'b', { sourceHandle: undefined, targetHandle: undefined }),
      edge('e2', 'missing', 'b'),
    ]);
    expect(result).toHaveLength(2);
    for (const routed of result) {
      expect(routed.points.length).toBeGreaterThanOrEqual(2);
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
    }
    // 无端口退化为右/左边界中点
    expect(result[0].points[0]).toEqual([a.x + (a.w ?? 0), a.y + (a.h ?? 0) / 2]);
    expect(result[0].points[result[0].points.length - 1]).toEqual([b.x, b.y + (b.h ?? 0) / 2]);
  });

  it('反向边的绕行通道与起终节点保持净距，且不占用已有反馈通道', () => {
    // 复刻 demo 布局的关键部分：i1 -> cc 为反向边，d2 -> c1 为另一条反馈边
    const cc = node('cc', 40, 200);
    const i1 = node('i1', 260, 200);
    const c1 = node('c1', 700, 200);
    const d2 = node('d2', 1140, 200);
    const result = routeOrthogonalEdges([cc, i1, c1, d2], [
      edge('L0', 'i1', 'cc'),
      edge('L6', 'd2', 'c1'),
    ]);
    const l0 = result.find((item) => item.id === 'L0')!;
    const l6 = result.find((item) => item.id === 'L6')!;
    assertOrthogonal(l0.points);
    assertGridInterior(l0.points);
    // 节点 y=200、h=80：顶边 200、底边 280；绕行水平通道不得贴这两条边
    const l0Lanes = segments(l0.points)
      .filter(([a, b]) => Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[0] - b[0]) > GRID_SIZE)
      .map(([a]) => a[1]);
    const l6Lanes = segments(l6.points)
      .filter(([a, b]) => Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[0] - b[0]) > GRID_SIZE)
      .map(([a]) => a[1]);
    expect(l0Lanes.length).toBeGreaterThan(0);
    expect(l0Lanes.every((y) => y !== 200 && y !== 280)).toBe(true);
    expect(l6Lanes.every((y) => y !== 200 && y !== 280)).toBe(true);
    assertNoOverlap(l0, l6);
  });

  it('默认 margin：网格段与所有节点保持至少一个 grid 净距，桩线仍抵达锚点', () => {
    const { nodes, edges } = demoLayout();
    const result = routeOrthogonalEdges(nodes, edges);
    expect(result).toHaveLength(7);
    const rects = nodes.map(plainRect);
    for (const routed of result) {
      const source = nodes.find((n) => n.id === edges.find((e) => e.id === routed.id)!.source)!;
      const target = nodes.find((n) => n.id === edges.find((e) => e.id === routed.id)!.target)!;
      // 桩线必须精确起止于端口锚点（margin 只约束网格段，不阻断端口接入）
      expect(routed.points[0]).toEqual(anchorOf(source, 'y', true));
      expect(routed.points[routed.points.length - 1]).toEqual(anchorOf(target, 'u', false));
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      for (const [a, b] of gridSegmentsOf(routed.points, nodes)) {
        for (const rect of rects) {
          expect(segmentDistance(a, b, rect)).toBeGreaterThanOrEqual(GRID_SIZE - 1e-9);
        }
      }
      // 任何段都不穿过节点矩形，也没有退化成三段直通道
      expect(pathIntersectsRect(routed.points, plainRect(source))).toBe(false);
      expect(pathIntersectsRect(routed.points, plainRect(target))).toBe(false);
    }
    // 反向边仍走非平凡绕行，且通道在净距带之外
    const l6 = result.find((item) => item.id === 'L6')!;
    expect(l6.points.length).toBeGreaterThan(4);
    const lanes = horizontalLanes(result, nodes);
    expect(lanes.length).toBeGreaterThan(0);
    expect(lanes.every((y) => y <= 200 - GRID_SIZE || y >= 280 + GRID_SIZE)).toBe(true);
    expect(Number.isFinite(minGridDistance(result, nodes))).toBe(true);
    expect(minGridDistance(result, nodes)).toBeGreaterThanOrEqual(GRID_SIZE - 1e-9);
  });

  it('demo 布局中不同信号汇入同一目标端口 c1.u：严格路由不可行，降级路径仍正交合法且保持净距', () => {
    const { nodes, edges } = demoLayout();
    expect(isRoutingFeasible(nodes, edges)).toBe(false);
    const evaluated = evaluateOrthogonalRouting(nodes, edges);
    expect(evaluated.feasible).toBe(false);
    expect(evaluated.edges).toHaveLength(edges.length);
    const l6 = evaluated.edges.find((item) => item.id === 'L6')!;
    assertOrthogonal(l6.points);
    assertGridInterior(l6.points);
    assertLeadExtensions(l6.points);
    for (const [x, y] of l6.points) {
      expect(Math.abs(x % GRID_SIZE)).toBe(0);
      expect(Math.abs(y % GRID_SIZE)).toBe(0);
    }
    assertMarginClear(l6.points, nodes, GRID_SIZE, 'd2', 'c1');
    expect(pathIntersectsRect(l6.points, plainRect(nodes.find((n) => n.id === 'c1')!))).toBe(false);
  });

  it('反馈边严格路由：从 margin 外网格列接入目标端口，不贴节点边界列', () => {
    const { nodes } = demoLayout();
    const edges = [edge('L6', 'd2', 'c1')];
    expect(isRoutingFeasible(nodes, edges)).toBe(true);
    const l6 = routeOrthogonalEdges(nodes, edges)[0];
    assertOrthogonal(l6.points);
    assertGridInterior(l6.points);
    assertLeadExtensions(l6.points);
    assertMarginClear(l6.points, nodes, GRID_SIZE, 'd2', 'c1');
    // c1 位于 x=700..860；L6 从上方接入 c1.u，竖直段应落在 c1 左侧 margin 列 x=680，而非贴节点边界列 x=700
    const verticalXs = segments(l6.points)
      .filter(([a, b]) => Math.abs(a[0] - b[0]) < 1e-9)
      .map(([a]) => a[0]);
    expect(verticalXs).toContain(680);
    expect(verticalXs).not.toContain(700);
    expect(pathIntersectsRect(l6.points, plainRect(nodes.find((n) => n.id === 'c1')!))).toBe(false);
  });

  it('margin 可配置：更大 margin 把绕行通道推得更远', () => {
    const { nodes, edges } = demoLayout();
    const small = routeOrthogonalEdges(nodes, edges, { margin: GRID_SIZE });
    const large = routeOrthogonalEdges(nodes, edges, { margin: 3 * GRID_SIZE });
    const smallestLane = (result: RoutedEdge[]): number =>
      Math.min(...horizontalLanes(result, nodes).map((y) => Math.min(Math.abs(y - 200), Math.abs(y - 280))));
    const smallGap = smallestLane(small);
    const largeGap = smallestLane(large);
    expect(horizontalLanes(small, nodes).length).toBeGreaterThan(0);
    expect(horizontalLanes(large, nodes).length).toBeGreaterThan(0);
    expect(smallGap).toBeGreaterThanOrEqual(GRID_SIZE);
    expect(largeGap).toBeGreaterThan(smallGap);
    expect(minGridDistance(large, nodes)).toBeGreaterThanOrEqual(3 * GRID_SIZE - 1e-9);
    for (const routed of large) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      expect(routed.points.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('输入/输出引线至少沿端口方向延伸一格（含多端口与降级路径）', () => {
    const { nodes, edges } = demoLayout();
    const result = routeOrthogonalEdges(nodes, edges);
    for (const routed of result) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      assertLeadExtensions(routed.points);
    }
    const ports: PortSpec[] = [
      { name: 'u1', direction: 'in', type: 'real' },
      { name: 'u2', direction: 'in', type: 'real' },
      { name: 'y1', direction: 'out', type: 'real' },
      { name: 'y2', direction: 'out', type: 'real' },
    ];
    const multiPort = routeOrthogonalEdges(
      [node('a', 40, 40, { ports }), node('b', 400, 40, { ports })],
      [edge('e1', 'a', 'b', { sourceHandle: 'y2', targetHandle: 'u2' })],
    );
    // 多端口端点本身在格点上，整条路径（含端点）均落在网格
    expect(multiPort[0].points.every(([x, y]) => x % GRID_SIZE === 0 && y % GRID_SIZE === 0)).toBe(true);
    assertOrthogonal(multiPort[0].points);
    assertGridInterior(multiPort[0].points);
    assertLeadExtensions(multiPort[0].points);
    // 降级路径也必须保留至少一格的端口引线
    const degraded = routeOrthogonalEdges(
      [
        node('a', 40, 40),
        node('b', 400, 40),
        node('wall', 180, -800, { w: 40, h: 2000 }),
      ],
      [edge('e1', 'a', 'b')],
    );
    assertOrthogonal(degraded[0].points);
    assertGridInterior(degraded[0].points);
    assertLeadExtensions(degraded[0].points);
  });

  it('sin_th 右移一格仍可严格路由：模块间留出两格即可容纳输出引线与净距', () => {
    const obs = node('obs_sin', 40, 320, {
      ports: [{ name: 'u', direction: 'in', type: 'real' }],
    });
    const baseNodes = [node('sin_th', 40, 200), node('gain_k', 260, 200), obs];
    const edges: CanvasEdge[] = [
      edge('L0', 'sin_th', 'gain_k'),
      edge('L6', 'sin_th', 'obs_sin'),
    ];
    const canvas = { nodes: baseNodes, edges };
    // x=40 -> 60：sin_th 与 gain_k 间距 60 -> 40（两侧各留一格 margin）
    expect(isCanvasMoveFeasible(canvas, [{ id: 'sin_th', x: 60 }])).toBe(true);
    const moved = baseNodes.map((item) => item.id === 'sin_th' ? { ...item, x: 60 } : item);
    expect(isRoutingFeasible(moved, edges)).toBe(true);
    const l6 = routeOrthogonalEdges(moved, edges).find((item) => item.id === 'L6')!;
    assertOrthogonal(l6.points);
    assertGridInterior(l6.points);
    assertLeadExtensions(l6.points);
    assertMarginClear(l6.points, moved, GRID_SIZE, 'sin_th', 'obs_sin');
    // 再右移一格到 x=80：与 gain_k 仅剩一格间隙，非端点净距带挤占输出引线 → 不可行
    expect(isCanvasMoveFeasible(canvas, [{ id: 'sin_th', x: 80 }])).toBe(false);
  });

  it('桩线竖直段也遵守模块 margin：观测器输入线不贴无输出观测器的右边缘', () => {
    // 源模块右边缘 x=620 距观测器右边缘 x=640 仅 20：若桩线只按对侧原始矩形判定，
    // 会在 x=640 沿观测器右边缘长距离贴边走；新规则要求竖直段至少留出一格 margin。
    const source = node('src', 460, 200);
    const observer = node('obs', 480, 320, {
      ports: [{ name: 'u', direction: 'in', type: 'real' }],
    });
    const result = routeOrthogonalEdges([source, observer], [edge('e1', 'src', 'obs')]);
    const points = result[0].points;
    expect(isRoutingFeasible([source, observer], [edge('e1', 'src', 'obs')])).toBe(true);
    assertOrthogonal(points);
    assertGridInterior(points);
    assertLeadExtensions(points);
    assertMarginClear(points, [source, observer], GRID_SIZE, source.id, observer.id);
    // 明确不得存在贴着观测器右边缘 x=640 的竖段
    for (let i = 1; i < points.length; i += 1) {
      const [a, b] = [points[i - 1], points[i]];
      if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[0] - 640) < 1e-9) {
        const lo = Math.min(a[1], b[1]);
        const hi = Math.max(a[1], b[1]);
        expect(hi <= 320 || lo >= 400).toBe(true);
      }
    }
    // 更大 margin 时桩线竖直段同样外推（而非贴模块一格走）
    const farA = node('a', 40, 40);
    const farB = node('b', 600, 200);
    const big = routeOrthogonalEdges([farA, farB], [edge('e1', 'a', 'b')], {
      margin: 3 * GRID_SIZE,
    });
    expect(isRoutingFeasible([farA, farB], [edge('e1', 'a', 'b')], { margin: 3 * GRID_SIZE })).toBe(true);
    assertOrthogonal(big[0].points);
    assertGridInterior(big[0].points);
    assertLeadExtensions(big[0].points);
    assertMarginClear(big[0].points, [farA, farB], 3 * GRID_SIZE, farA.id, farB.id);
  });

  it('兜底路由也不得让引线折返覆盖端口方向（输出仍先向右至少一格）', () => {
    // 加宽后的 a 右边界 x=240 紧邻上方模块 b 的净距带左侧 x=240：严格搜索无可用起点桩线，
    // 只能走忽略障碍兜底；仍必须保持输出向右、输入从左侧接入至少一格。
    const wide = node('a', 40, 200, { w: 200, h: 120 });
    const blocker = node('b', 260, 200);
    const target = node('c', 40, 320);
    const result = routeOrthogonalEdges([wide, blocker, target], [edge('e1', 'a', 'c')]);
    const points = result[0].points;
    assertOrthogonal(points);
    assertGridInterior(points);
    assertLeadExtensions(points);
    expect(points[1][0] - points[0][0]).toBeGreaterThanOrEqual(GRID_SIZE);
  });

  it('evaluateOrthogonalRouting / isRoutingFeasible：可行布局为真，堵塞/争用同一端口的布局为假', () => {
    const okNodes = [node('a', 40, 40), node('b', 400, 40)];
    const okEdges = [edge('e1', 'a', 'b')];
    const ok = evaluateOrthogonalRouting(okNodes, okEdges);
    expect(ok.feasible).toBe(true);
    expect(ok.edges.map((item) => item.id)).toEqual(['e1']);
    expect(isRoutingFeasible(okNodes, okEdges)).toBe(true);

    // demo 布局中 L3 与 L6 不同源却同为目标端口 c1.u：严格无重叠不可行，但结果仍合法
    const { nodes, edges } = demoLayout();
    const demo = evaluateOrthogonalRouting(nodes, edges);
    expect(demo.feasible).toBe(false);
    expect(demo.edges.map((item) => item.id)).toEqual(['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6']);
    expect(isRoutingFeasible(nodes, edges)).toBe(false);
    for (const routed of demo.edges) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
      assertLeadExtensions(routed.points);
    }

    // 一堵跨越整个画布的墙：主搜索无可用通道 → 降级但仍返回合法路径
    const dense = [
      node('a', 40, 40),
      node('b', 400, 40),
      node('wall', 180, -800, { w: 40, h: 2000 }),
    ];
    expect(isRoutingFeasible(dense, [edge('e1', 'a', 'b')])).toBe(false);
    const degraded = routeOrthogonalEdges(dense, [edge('e1', 'a', 'b')]);
    expect(degraded[0].points.length).toBeGreaterThanOrEqual(2);
    assertOrthogonal(degraded[0].points);
    assertLeadExtensions(degraded[0].points);
  });

  it('isCanvasMoveFeasible：保留净距且可严格路由的移动可接受，挤压/阻塞布局被拒绝', () => {
    const { nodes, edges } = feasibleDemoLayout();
    const canvas = { nodes, edges };
    // 单节点上移一格（下方留出净距且连线仍严格可路由）→ 接受
    expect(isCanvasMoveFeasible(canvas, [{ id: 'i1', x: 260, y: 180 }])).toBe(true);
    // 与相邻模块重叠/净距不足一格 → 拒绝
    expect(isCanvasMoveFeasible(canvas, [{ id: 'i1', x: 40, y: 140 }])).toBe(false);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'i1', x: 200, y: 200 }])).toBe(false);
    // 缩放候选同样校验：观测器增大后仍有净距且可严格路由 → 接受
    const pair = {
      nodes: [node('src', 460, 200), node('obs', 480, 320, {
        ports: [{ name: 'u', direction: 'in', type: 'real' }],
      })],
      edges: [edge('e1', 'src', 'obs')],
    };
    expect(isCanvasMoveFeasible(pair, [{ id: 'obs', w: 200, h: 120 }])).toBe(true);
    // 源模块加高到与下方观测器贴死（净距不足一格）→ 拒绝
    expect(isCanvasMoveFeasible(pair, [{ id: 'src', h: 120 }])).toBe(false);
    // 布局中已有连线被阻塞（整墙挡住唯一通道）→ 严格路由不可行，拖动被拒绝
    const walled = {
      nodes: [
        node('a', 40, 40),
        node('b', 400, 40),
        node('c', 400, 300),
        node('wall', 180, -800, { w: 40, h: 2000 }),
      ],
      edges: [edge('e1', 'a', 'b')],
    };
    // 被移动节点本身与其它节点保持了净距，但既有连线无法在完整约束内塞下
    expect(isCanvasMoveFeasible(walled, [{ id: 'c', x: 400, y: 260 }])).toBe(false);
  });

  it('净距叠加：非起终节点的网格段净距至少 clearance + margin，且不退化', () => {
    const a = node('a', 40, 40);
    const m = node('m', 300, 20, { w: 160, h: 160 });
    const b = node('b', 600, 40);
    const result = routeOrthogonalEdges([a, m, b], [edge('e1', 'a', 'b')], {
      clearance: GRID_SIZE,
      margin: 2 * GRID_SIZE,
    });
    const points = result[0].points;
    expect(points[0]).toEqual(anchorOf(a, 'y', true));
    expect(points[points.length - 1]).toEqual(anchorOf(b, 'u', false));
    expect(points.length).toBeGreaterThan(2); // 严格搜索成功，未落到三段降级路径
    assertOrthogonal(points);
    assertGridInterior(points);
    expect(gridSegmentsOf(points, [a, m, b]).length).toBeGreaterThan(0);
    for (const [p, q] of gridSegmentsOf(points, [a, m, b])) {
      expect(segmentDistance(p, q, plainRect(m))).toBeGreaterThanOrEqual(3 * GRID_SIZE - 1e-9);
      expect(segmentDistance(p, q, plainRect(a))).toBeGreaterThanOrEqual(2 * GRID_SIZE - 1e-9);
      expect(segmentDistance(p, q, plainRect(b))).toBeGreaterThanOrEqual(2 * GRID_SIZE - 1e-9);
    }
  });

  it('薄型节点有效 margin 为 0：上下相距 40px 的 Goto/From 之间格线可直线穿过', () => {
    // 两个薄型节点中心 y=200/240（相距 40px，盒 [185,215] 与 [225,255]），
    // 中间格线 y=220 到两盒各 5px：margin=0 时信号可沿该格线直线穿过。
    const thinA = thinNode('g', 'Goto', 300, 200);
    const thinB = thinNode('f', 'From', 300, 240);
    expect(thinA.y).toBe(185);
    expect(thinB.y).toBe(225);
    const src = node('src', 40, 180);
    const dst = node('dst', 700, 180);
    const nodes = [src, thinA, thinB, dst];
    const edges = [edge('e1', 'src', 'dst')];
    expect(isRoutingFeasible(nodes, edges)).toBe(true);
    const points = routeOrthogonalEdges(nodes, edges)[0].points;
    expect(points[0]).toEqual(anchorOf(src, 'y', true));
    expect(points[points.length - 1]).toEqual(anchorOf(dst, 'u', false));
    assertOrthogonal(points);
    assertGridInterior(points);
    assertLeadExtensions(points);
    // 沿 y=220 的直线段跨过两个薄型节点的 x 范围 [300,420]
    const gapSegment = segments(points).find(([a, b]) =>
      Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[1] - 220) < 1e-9 &&
      Math.min(a[0], b[0]) <= 300 + 1e-9 && Math.max(a[0], b[0]) >= 420 - 1e-9);
    expect(gapSegment).toBeDefined();
    // 到薄型节点盒的距离仅 5px（远小于 grid margin 20），证明薄型节点未被膨胀
    expect(segmentDistance(gapSegment![0], gapSegment![1], plainRect(thinA))).toBe(5);
    expect(pathIntersectsRect(points, plainRect(thinA))).toBe(false);
    expect(pathIntersectsRect(points, plainRect(thinB))).toBe(false);
  });

  it('薄型节点有效 margin 为 0：信号可贴着其上方格线（center-20）通过', () => {
    // 薄型节点盒顶 185，格线 y=180 仅高 5px；margin=0 时允许通过。
    const thinA = thinNode('ip', 'Inport', 300, 200);
    const thinB = thinNode('op', 'Outport', 300, 240);
    const src = node('src', 40, 140);
    const dst = node('dst', 700, 140);
    const nodes = [src, thinA, thinB, dst];
    const edges = [edge('e1', 'src', 'dst')];
    expect(isRoutingFeasible(nodes, edges)).toBe(true);
    const points = routeOrthogonalEdges(nodes, edges)[0].points;
    expect(points[0]).toEqual(anchorOf(src, 'y', true));
    expect(points[points.length - 1]).toEqual(anchorOf(dst, 'u', false));
    assertOrthogonal(points);
    assertGridInterior(points);
    assertLeadExtensions(points);
    const topSegment = segments(points).find(([a, b]) =>
      Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[1] - 180) < 1e-9 &&
      Math.min(a[0], b[0]) <= 300 + 1e-9 && Math.max(a[0], b[0]) >= 420 - 1e-9);
    expect(topSegment).toBeDefined();
    expect(segmentDistance(topSegment![0], topSegment![1], plainRect(thinA))).toBe(5);
  });

  it('对照：普通节点（含 80 高节点）在同样位置仍保持 grid margin，不贴边穿过', () => {
    // 同尺寸 120×30 但非薄型类型：有效 margin 仍为 grid，中间格线 y=220 被净距带阻断，必须绕行
    const src = node('src', 40, 180);
    const dst = node('dst', 700, 180);
    const normalA = thinNode('n1', 'Compute', 300, 200);
    const normalB = thinNode('n2', 'Compute', 300, 240);
    const control = [src, normalA, normalB, dst];
    const edges = [edge('e1', 'src', 'dst')];
    expect(isRoutingFeasible(control, edges)).toBe(true);
    const points = routeOrthogonalEdges(control, edges)[0].points;
    assertOrthogonal(points);
    assertGridInterior(points);
    assertLeadExtensions(points);
    assertMarginClear(points, control, GRID_SIZE, 'src', 'dst');
    const throughGap = segments(points).some(([a, b]) =>
      Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[1] - 220) < 1e-9 &&
      Math.min(a[0], b[0]) <= 300 + 1e-9 && Math.max(a[0], b[0]) >= 420 - 1e-9);
    expect(throughGap).toBe(false);

    // 同样中心（200/240，相距 40px）的两个普通 80 高节点：y=220 落在其净距/实体范围内，必须绕行
    const tallA = node('t1', 300, 160, { w: 120, h: 80 });
    const tallB = node('t2', 300, 200, { w: 120, h: 80 });
    const tallNodes = [src, tallA, tallB, dst];
    expect(isRoutingFeasible(tallNodes, edges)).toBe(true);
    const tallPoints = routeOrthogonalEdges(tallNodes, edges)[0].points;
    assertOrthogonal(tallPoints);
    assertGridInterior(tallPoints);
    assertLeadExtensions(tallPoints);
    assertMarginClear(tallPoints, tallNodes, GRID_SIZE, 'src', 'dst');
    const tallThroughGap = segments(tallPoints).some(([a, b]) =>
      Math.abs(a[1] - b[1]) < 1e-9 && Math.abs(a[1] - 220) < 1e-9 &&
      Math.min(a[0], b[0]) <= 300 + 1e-9 && Math.max(a[0], b[0]) >= 420 - 1e-9);
    expect(tallThroughGap).toBe(false);
  });
});

describe('几何辅助函数', () => {
  it('segmentsOverlap 只报告同向共线且区间相交的情况', () => {
    expect(segmentsOverlap([0, 0], [100, 0], [50, 0], [150, 0])).toBe(true);
    expect(segmentsOverlap([0, 0], [100, 0], [0, 20], [100, 20])).toBe(false);
    expect(segmentsOverlap([0, 0], [100, 0], [100, 0], [200, 0])).toBe(false);
    expect(segmentsOverlap([20, 0], [20, 100], [20, 50], [20, 150])).toBe(true);
    expect(segmentsOverlap([20, 0], [20, 100], [40, 0], [40, 100])).toBe(false);
    expect(segmentsOverlap([0, 0], [100, 0], [20, 0], [40, 100])).toBe(false);
  });

  it('pathIntersectsRect 边界相切不算穿过', () => {
    const rect = { x: 100, y: 100, w: 100, h: 100 };
    expect(pathIntersectsRect([[0, 100], [300, 100]], rect)).toBe(false);
    expect(pathIntersectsRect([[0, 150], [300, 150]], rect)).toBe(true);
    expect(pathIntersectsRect([[150, 0], [150, 300]], rect)).toBe(true);
    expect(pathIntersectsRect([[0, 80], [300, 80], [300, 300]], rect)).toBe(false);
  });
});

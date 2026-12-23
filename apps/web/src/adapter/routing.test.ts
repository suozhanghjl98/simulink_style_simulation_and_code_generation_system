import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, PortSpec } from '@ode/contracts';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, GRID_SIZE, portAnchors } from './geometry';
import {
  pathIntersectsRect,
  routeOrthogonalEdges,
  segmentsOverlap,
} from './routing';
import type { RoutedEdge } from './routing';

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

function assertGridInterior(points: readonly Pt[], grid: number = GRID_SIZE): void {
  for (let i = 1; i < points.length - 1; i += 1) {
    expect(Math.abs(points[i][0] % grid)).toBe(0);
    expect(Math.abs(points[i][1] % grid)).toBe(0);
  }
}

function assertNoOverlap(a: RoutedEdge, b: RoutedEdge): void {
  for (const [p1, p2] of segments(a.points)) {
    for (const [q1, q2] of segments(b.points)) {
      expect(segmentsOverlap(p1, p2, q1, q2)).toBe(false);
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
    expect(pathIntersectsRect(result[0].points, plainRect(a))).toBe(false);
    expect(pathIntersectsRect(result[0].points, plainRect(b))).toBe(false);
  });

  it('多端口锚点：y 不在格点上时首末端点仍精确，中间折点全部对齐', () => {
    const ports: PortSpec[] = [
      { name: 'u1', direction: 'in', type: 'real' },
      { name: 'u2', direction: 'in', type: 'real' },
      { name: 'y1', direction: 'out', type: 'real' },
      { name: 'y2', direction: 'out', type: 'real' },
    ];
    const a = node('a', 40, 40, { ports });
    const b = node('b', 400, 40, { ports });
    const result = routeOrthogonalEdges(
      [a, b],
      [edge('e1', 'a', 'b', { sourceHandle: 'y2', targetHandle: 'u2' })],
    );
    expect(result[0].points[0]).toEqual(anchorOf(a, 'y2', true));
    expect(result[0].points[result[0].points.length - 1]).toEqual(anchorOf(b, 'u2', false));
    expect(result[0].points[0][1] % GRID_SIZE).not.toBe(0);
    assertOrthogonal(result[0].points);
    assertGridInterior(result[0].points);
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

  it('不同信号的并行边：主干通道分开，仅允许在共同目标端口的入口桩线汇合', () => {
    const c = node('c', 700, 200);
    const nodes = [node('a1', 40, 40), node('a2', 40, 200), node('a3', 40, 360), c];
    const result = routeOrthogonalEdges(nodes, [
      edge('e1', 'a1', 'c'),
      edge('e2', 'a2', 'c'),
      edge('e3', 'a3', 'c'),
    ]);
    expect(result).toHaveLength(3);
    for (const routed of result) {
      assertOrthogonal(routed.points);
      assertGridInterior(routed.points);
    }
    // 三条边均汇入同一锚点 c.u(700,240)：重叠只允许出现在目标入口段 [660..700]×y=240，
    // 主干竖直/水平通道仍分开（不同信号）
    const overlaps: Array<{ y: number; lo: number; hi: number }> = [];
    for (let i = 0; i < result.length; i += 1) {
      for (let j = i + 1; j < result.length; j += 1) {
        for (const [p1, p2] of segments(result[i].points)) {
          for (const [q1, q2] of segments(result[j].points)) {
            if (!segmentsOverlap(p1, p2, q1, q2)) continue;
            expect(Math.abs(p1[1] - p2[1])).toBeLessThan(1e-9);
            overlaps.push({
              y: p1[1],
              lo: Math.max(Math.min(p1[0], p2[0]), Math.min(q1[0], q2[0])),
              hi: Math.min(Math.max(p1[0], p2[0]), Math.max(q1[0], q2[0])),
            });
          }
        }
      }
    }
    expect(overlaps.length).toBeGreaterThan(0);
    for (const item of overlaps) {
      expect(item.y).toBe(240);
      expect(item.lo).toBeGreaterThanOrEqual(660);
      expect(item.hi).toBeLessThanOrEqual(700);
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
    const shared = routeOrthogonalEdges(nodes, edgesNamed);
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
    const separate = routeOrthogonalEdges(nodes, edgesNamed.map((item) => ({ ...item, signal: undefined })));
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

  it('多个障碍与多条边：所有结果均不穿矩形且互不共线重叠', () => {
    const nodes = [
      node('a', 40, 40),
      node('b', 40, 200),
      node('m1', 300, 20, { w: 160, h: 160 }),
      node('m2', 300, 220, { w: 160, h: 160 }),
      node('c', 600, 40),
      node('d', 600, 200),
    ];
    const result = routeOrthogonalEdges(nodes, [
      edge('e1', 'a', 'c'),
      edge('e2', 'b', 'd'),
      edge('e3', 'a', 'd'),
    ]);
    expect(result.map((item) => item.id)).toEqual(['e1', 'e2', 'e3']);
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
    // e1 与 e3 同为源端口 a:y 的同一信号（允许重叠）；e2 与 e3 虽信号不同但同为目标端口 d:u，
    // 仅允许最后入口桩线重叠；除此之外不同信号主干不得共线
    assertNoOverlap(result[0], result[1]);
    const withoutEntry = (item: RoutedEdge): RoutedEdge => ({
      id: item.id,
      points: item.points.slice(0, -1),
    });
    assertNoOverlap(withoutEntry(result[1]), withoutEntry(result[2]));
    const last = (item: RoutedEdge): [Pt, Pt] => [
      item.points[item.points.length - 2],
      item.points[item.points.length - 1],
    ];
    expect(segmentsOverlap(...last(result[1]), ...last(result[2]))).toBe(true);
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

  it('不同信号汇入同一目标端口：共享入口桩线允许重叠，绕行边仍走 margin 外网格列', () => {
    const { nodes, edges } = demoLayout();
    const result = routeOrthogonalEdges(nodes, edges);
    const l3 = result.find((item) => item.id === 'L3')!;
    const l6 = result.find((item) => item.id === 'L6')!;
    assertOrthogonal(l6.points);
    assertGridInterior(l6.points);
    for (const [x, y] of l6.points) {
      expect(Math.abs(x % GRID_SIZE)).toBe(0);
      expect(Math.abs(y % GRID_SIZE)).toBe(0);
    }
    // c1 位于 x=700..860；L6 从上方接入 c1.u，竖直段应落在 c1 左侧 margin 列 x=680，而非贴节点边界列 x=700
    const verticalXs = segments(l6.points)
      .filter(([a, b]) => Math.abs(a[0] - b[0]) < 1e-9)
      .map(([a]) => a[0]);
    expect(verticalXs).toContain(680);
    expect(verticalXs).not.toContain(700);
    // 与 L3 同为目标端口 c1.u：入口水平段在锚点前一小段重叠属允许的汇入
    const lastOf = (r: RoutedEdge): [Pt, Pt] => [
      r.points[r.points.length - 2],
      r.points[r.points.length - 1],
    ];
    expect(segmentsOverlap(...lastOf(l3), ...lastOf(l6))).toBe(true);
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

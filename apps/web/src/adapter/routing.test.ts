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

  it('两条共享同一水平走廊的边：无同向共线重叠段', () => {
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
    assertNoOverlap(result[0], result[1]);
    // 第二条边必须被分配到不同的水平通道
    const lanes = result.map((item) =>
      segments(item.points)
        .filter(([p, q]) => Math.abs(p[1] - q[1]) < 1e-9)
        .map(([p]) => p[1]),
    );
    expect(new Set(lanes.flat()).size).toBeGreaterThan(1);
  });

  it('三条并行边各占不同通道，两两不重叠', () => {
    const a = node('a', 40, 40);
    const b = node('b', 400, 40);
    const result = routeOrthogonalEdges(
      [a, b],
      [edge('e1', 'a', 'b'), edge('e2', 'a', 'b'), edge('e3', 'a', 'b')],
    );
    expect(result).toHaveLength(3);
    for (let i = 0; i < result.length; i += 1) {
      assertOrthogonal(result[i].points);
      assertGridInterior(result[i].points);
      for (let j = i + 1; j < result.length; j += 1) assertNoOverlap(result[i], result[j]);
    }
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
    for (let i = 0; i < result.length; i += 1) {
      for (let j = i + 1; j < result.length; j += 1) assertNoOverlap(result[i], result[j]);
    }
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

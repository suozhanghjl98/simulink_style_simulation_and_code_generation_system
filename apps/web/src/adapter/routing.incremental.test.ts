import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, PortSpec, View } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { parseOdem } from '../projectFormat';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, GRID_SIZE, isThinCanvasNode } from './geometry';
import { applyNodeGeometryPatches, evaluateCanvasMove, isCanvasMoveFeasible } from './xyflow';
import { planExpandSpacing } from './expandSpacing';
import {
  createRoutingSnapshot,
  evaluateOrthogonalRouting,
  evaluateOrthogonalRoutingIncremental,
  isRoutingFeasible,
  segmentsOverlap,
  segmentIntersectsRect,
} from './routing';
import { buildCanvasModel, routingSnapshotOf } from './selector';

const PORTS: PortSpec[] = [
  { name: 'u', direction: 'in', type: 'real' },
  { name: 'y', direction: 'out', type: 'real' },
];

function node(id: string, x: number, y: number, overrides: Partial<CanvasNode> = {}): CanvasNode {
  return {
    id, x, y, w: DEFAULT_NODE_WIDTH, h: DEFAULT_NODE_HEIGHT,
    ports: PORTS.map((port) => ({ ...port })),
    ...overrides,
  };
}

function edge(id: string, source: string, target: string): CanvasEdge {
  return { id, source, sourceHandle: 'y', target, targetHandle: 'u' };
}

function routePoints(
  routed: readonly { id: string; points: Array<[number, number]> }[],
): Map<string, Array<[number, number]>> {
  return new Map(routed.map((item) => [item.id, item.points]));
}

function assertStrictPaths(
  nodes: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  paths: Map<string, Array<[number, number]>>,
): void {
  // 不同信号之间不得共线正长度重叠（同源自成一组，允许共用主干）
  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) {
      if (edges[i]!.source === edges[j]!.source) continue;
      const pa = paths.get(edges[i]!.id)!;
      const pb = paths.get(edges[j]!.id)!;
      for (let a = 1; a < pa.length; a += 1) {
        for (let b = 1; b < pb.length; b += 1) {
          expect(segmentsOverlap(pa[a - 1]!, pa[a]!, pb[b - 1]!, pb[b]!)).toBe(false);
        }
      }
    }
  }
  // 网格段不得侵入任何节点的 margin 净距带（首末段是端口法向引线）
  for (const points of paths.values()) {
    for (let i = 2; i < points.length - 1; i += 1) {
      for (const n of nodes) {
        const pad = isThinCanvasNode(n) ? 0 : GRID_SIZE;
        const rect = { x: n.x - pad, y: n.y - pad, w: n.w! + 2 * pad, h: n.h! + 2 * pad };
        expect(segmentIntersectsRect(points[i - 1]!, points[i]!, rect)).toBe(false);
      }
    }
  }
}

describe('增量正交路由', () => {
  it('几何微调时复用缓存路径，且可行性判定与全量路由一致', () => {
    const nodes = [node('a', 40, 100), node('b', 320, 100), node('c', 600, 100)];
    const edges = [edge('L1', 'a', 'b'), edge('L2', 'b', 'c')];
    const base = evaluateOrthogonalRouting(nodes, edges);
    expect(base.feasible).toBe(true);
    const snapshot = createRoutingSnapshot(nodes, edges, {}, base);

    for (const patch of [
      { id: 'b', x: 340, y: 120 },
      { id: 'b', x: 300, y: 80 },
      { id: 'a', x: 60, y: 140 },
      { id: 'c', x: 620, y: 160 },
    ]) {
      const moved = applyNodeGeometryPatches({ nodes, edges }, [patch], GRID_SIZE).nodes;
      const inc = evaluateOrthogonalRoutingIncremental(moved, edges, snapshot);
      const full = evaluateOrthogonalRouting(moved, edges);
      expect(inc.feasible).toBe(full.feasible);
    }
  });

  it('增量路径满足严格约束：不同信号零共线重叠且不侵入模块净距带', () => {
    const nodes = [node('a', 40, 100), node('b', 320, 100), node('c', 600, 100), node('d', 320, 320)];
    const edges = [edge('L1', 'a', 'b'), edge('L2', 'b', 'c'), edge('L3', 'a', 'd')];
    const base = evaluateOrthogonalRouting(nodes, edges);
    expect(base.feasible).toBe(true);
    const snapshot = createRoutingSnapshot(nodes, edges, {}, base);
    const moved = applyNodeGeometryPatches({ nodes, edges }, [{ id: 'b', x: 340, y: 140 }], GRID_SIZE).nodes;
    const inc = evaluateOrthogonalRoutingIncremental(moved, edges, snapshot);
    expect(inc.feasible).toBe(true);
    assertStrictPaths(moved, edges, routePoints(inc.edges));
  });

  it('边集合、参数或手工折点变化时回退全量路由', () => {
    const nodes = [node('a', 40, 100), node('b', 320, 100)];
    const edges = [edge('L1', 'a', 'b')];
    const base = evaluateOrthogonalRouting(nodes, edges);
    const snapshot = createRoutingSnapshot(nodes, edges, {}, base);
    const moved = applyNodeGeometryPatches({ nodes, edges }, [{ id: 'b', x: 340, y: 120 }], GRID_SIZE).nodes;

    expect(evaluateOrthogonalRoutingIncremental(moved, [...edges, edge('L2', 'a', 'b')], snapshot).feasible)
      .toBe(isRoutingFeasible(moved, [...edges, edge('L2', 'a', 'b')]));
    expect(evaluateOrthogonalRoutingIncremental(moved, edges, snapshot, { margin: 2 * GRID_SIZE }).feasible)
      .toBe(isRoutingFeasible(moved, edges, { margin: 2 * GRID_SIZE }));
    expect(evaluateOrthogonalRoutingIncremental(moved, edges, snapshot, {}, 'manual:10,20').feasible)
      .toBe(isRoutingFeasible(moved, edges));
  });

  it('demo-array-ops.odem 扩大间距后单次拖动布线低于 50ms', () => {
    const parsed = parseOdem(readFileSync(resolve(process.cwd(), 'examples/demo-array-ops.odem'), 'utf8'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const rawCanvas = buildCanvasModel(parsed.document.semantic, parsed.document.view, blockRegistry);
    const plan = planExpandSpacing(rawCanvas);
    expect(plan.feasible).toBe(true);
    const expandedView: View = {
      ...parsed.document.view,
      nodes: parsed.document.view?.nodes?.map((n) => {
        const patch = plan.patches.find((item) => item.id === n.id);
        return patch ? { ...n, x: patch.x ?? n.x, y: patch.y ?? n.y } : n;
      }),
    };
    const canvas = buildCanvasModel(parsed.document.semantic, expandedView, blockRegistry);
    expect(isRoutingFeasible(canvas.nodes, canvas.edges)).toBe(true);

    const target = canvas.nodes[10]!;
    const patches = [{ id: target.id, x: target.x + GRID_SIZE, y: target.y }];
    // 预热 JIT，再取多次测量的中位数，避免冷启动抖动
    for (let i = 0; i < 3; i += 1) expect(isCanvasMoveFeasible(canvas, patches)).toBe(true);
    const dragTimes: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const t0 = performance.now();
      const ok = isCanvasMoveFeasible(canvas, patches);
      dragTimes.push(performance.now() - t0);
      expect(ok).toBe(true);
    }
    dragTimes.sort((a, b) => a - b);
    expect(dragTimes[3]).toBeLessThan(50);

    const movedView: View = {
      ...expandedView,
      nodes: expandedView.nodes?.map((n) =>
        n.id === target.id ? { ...n, x: n.x + GRID_SIZE } : n),
    };
    const selectTimes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      buildCanvasModel(parsed.document.semantic, movedView, blockRegistry);
      selectTimes.push(performance.now() - t0);
    }
    selectTimes.sort((a, b) => a - b);
    expect(selectTimes[2]).toBeLessThan(50);
  });

  it('拖动模块压住既有信号线时级联调整冲突连线，严格可行性与全量一致', () => {
    const nodes = [
      node('a', 40, 100), node('s2', 40, 460), node('b', 320, 1200),
      node('c', 760, 100), node('e', 760, 460), node('f', 760, 820),
    ];
    const edges = [edge('L1', 'a', 'c'), edge('L2', 's2', 'e'), edge('L3', 'a', 'f')];
    const base = evaluateOrthogonalRouting(nodes, edges);
    expect(base.feasible).toBe(true);
    const snapshot = createRoutingSnapshot(nodes, edges, {}, base);

    // b 并非任何连线的端点：移入主干通道后，必须级联调整被压住的连线
    for (const patch of [
      { id: 'b', x: 320, y: 100 },
      { id: 'b', x: 320, y: 140 },
      { id: 'b', x: 340, y: 460 },
      { id: 'b', x: 300, y: 820 },
    ]) {
      const moved = applyNodeGeometryPatches({ nodes, edges }, [patch], GRID_SIZE).nodes;
      const inc = evaluateOrthogonalRoutingIncremental(moved, edges, snapshot);
      const full = evaluateOrthogonalRouting(moved, edges);
      if (inc.feasible) {
        expect(full.feasible).toBe(true);
        assertStrictPaths(moved, edges, routePoints(inc.edges));
      } else {
        expect(full.feasible).toBe(false);
      }
    }
  });

  it('demo-array-ops.odem 多节点压线拖动：级联结果与全量等价且单次低于 50ms', () => {
    const parsed = parseOdem(readFileSync(resolve(process.cwd(), 'examples/demo-array-ops.odem'), 'utf8'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const rawCanvas = buildCanvasModel(parsed.document.semantic, parsed.document.view, blockRegistry);
    const plan = planExpandSpacing(rawCanvas);
    expect(plan.feasible).toBe(true);
    const expandedView: View = {
      ...parsed.document.view,
      nodes: parsed.document.view?.nodes?.map((n) => {
        const patch = plan.patches.find((item) => item.id === n.id);
        return patch ? { ...n, x: patch.x ?? n.x, y: patch.y ?? n.y } : n;
      }),
    };
    const canvas = buildCanvasModel(parsed.document.semantic, expandedView, blockRegistry);
    const snapshot = routingSnapshotOf(canvas);
    expect(snapshot?.result.feasible).toBe(true);

    const targets = ['src_A', 'src_v', 'ml_elem', 'ud_py_index_a']
      .map((id) => canvas.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      for (const [dx, dy] of [[0, 1], [1, 0]]) {
        const patches = [{ id: target.id, x: target.x + dx * GRID_SIZE, y: target.y + dy * GRID_SIZE }];
        const t0 = performance.now();
        const move = evaluateCanvasMove(canvas, patches);
        const ms = performance.now() - t0;
        expect(ms).toBeLessThan(50);
        const inc = evaluateOrthogonalRoutingIncremental(move.nodes, canvas.edges, snapshot!, { grid: GRID_SIZE });
        const full = evaluateOrthogonalRouting(move.nodes, canvas.edges, { stopOnInfeasible: true });
        if (inc.feasible) {
          assertStrictPaths(move.nodes, canvas.edges, routePoints(inc.edges));
        } else {
          expect(full.feasible).toBe(false);
        }
      }
    }
  });
});

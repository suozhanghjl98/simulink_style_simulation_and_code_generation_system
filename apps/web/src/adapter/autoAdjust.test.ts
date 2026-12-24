import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, ModelDocument, PortSpec } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { buildCanvasModel } from './selector';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, GRID_SIZE, portAnchors } from './geometry';
import { evaluateOrthogonalRouting, isRoutingFeasible } from './routing';
import { isCanvasMoveFeasible } from './xyflow';
import { planAutoAdjust } from './autoAdjust';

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

function edge(id: string, source: string, target: string): CanvasEdge {
  return { id, source, sourceHandle: 'y', target, targetHandle: 'u' };
}

function bendsOf(points: readonly Pt[]): number {
  let count = 0;
  for (let i = 2; i < points.length; i += 1) {
    const [ax, ay] = points[i - 2]!;
    const [bx, by] = points[i - 1]!;
    const [cx, cy] = points[i]!;
    const h1 = Math.abs(ay - by) <= 1e-9;
    const v1 = Math.abs(ax - bx) <= 1e-9;
    const h2 = Math.abs(by - cy) <= 1e-9;
    const v2 = Math.abs(bx - cx) <= 1e-9;
    if ((h1 && v2) || (v1 && h2)) count += 1;
  }
  return count;
}

function totalBends(nodes: readonly CanvasNode[], edges: readonly CanvasEdge[]): number {
  return evaluateOrthogonalRouting(nodes, edges).edges.reduce((sum, item) => sum + bendsOf(item.points), 0);
}

function applyPatches(
  nodes: readonly CanvasNode[],
  patches: readonly { id: string; y?: number }[],
): CanvasNode[] {
  const map = new Map(patches.map((item) => [item.id, item.y ?? 0]));
  return nodes.map((item) => {
    const y = map.get(item.id);
    return y === undefined ? item : { ...item, y };
  });
}

describe('planAutoAdjust', () => {
  it('微调单模块纵向位置以消除 1 格高度差引起的小弯折', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 220)];
    const edges = [edge('L0', 'src', 'dst')];
    const before = totalBends(nodes, edges);
    expect(before).toBeGreaterThan(0);

    const plan = planAutoAdjust({ nodes, edges });
    expect(plan.changed).toBe(true);
    expect(plan.patches.length).toBeGreaterThan(0);
    expect(plan.bendsAfter).toBeLessThan(plan.bendsBefore);
    for (const patch of plan.patches) {
      expect(Math.abs(patch.y! - nodes.find((n) => n.id === patch.id)!.y)).toBeLessThanOrEqual(2 * GRID_SIZE);
    }
    const next = applyPatches(nodes, plan.patches);
    expect(isCanvasMoveFeasible({ nodes, edges }, plan.patches)).toBe(true);
    expect(totalBends(next, edges)).toBe(plan.bendsAfter);
    // 源输出端口与目的输入端口对齐
    const s = nodePortY(next[0]!, 'y');
    const t = nodePortY(next[1]!, 'u');
    expect(s).toBe(t);
  });

  it('端口已对齐时不移动任何模块', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 200)];
    const edges = [edge('L0', 'src', 'dst')];
    const plan = planAutoAdjust({ nodes, edges });
    expect(plan.changed).toBe(false);
    expect(plan.patches).toEqual([]);
  });

  it('高度差超过阈值时不移动模块，避免大幅调整', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 300)];
    const edges = [edge('L0', 'src', 'dst')];
    const plan = planAutoAdjust({ nodes, edges });
    expect(plan.changed).toBe(false);
    expect(plan.patches).toEqual([]);
  });

  it('始终维持严格可路由与模块净距，且结果确定', () => {
    const nodes = [
      node('a', 40, 200),
      node('b', 260, 220),
      node('c', 480, 200),
      node('d', 260, 320),
    ];
    const edges = [edge('L0', 'a', 'b'), edge('L1', 'b', 'c'), edge('L2', 'a', 'd')];
    const plan = planAutoAdjust({ nodes, edges });
    const again = planAutoAdjust({ nodes, edges });
    expect(plan).toEqual(again);
    expect(plan.bendsAfter).toBeLessThanOrEqual(plan.bendsBefore);
    expect(isCanvasMoveFeasible({ nodes, edges }, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(nodes, plan.patches), edges)).toBe(true);
    for (const patch of plan.patches) {
      expect(Math.abs(patch.y! - nodes.find((n) => n.id === patch.id)!.y)).toBeLessThanOrEqual(2 * GRID_SIZE);
    }
  });

  it('忽略含手工折点的连线，不因手工折点产生位移', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 220)];
    const edges: CanvasEdge[] = [{ ...edge('L0', 'src', 'dst'), points: [[200, 100]] }];
    const plan = planAutoAdjust({ nodes, edges }, { manualEdgeIds: new Set(['L0']) });
    expect(plan.changed).toBe(false);
    expect(plan.patches).toEqual([]);
  });

  it('真实 demo 模型上微调幅度受限且保持严格可路由', () => {
    const doc = JSON.parse(
      readFileSync(resolve(process.cwd(), 'examples/demo-model.json'), 'utf8'),
    ) as ModelDocument;
    const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
    const plan = planAutoAdjust(canvas);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(plan.bendsAfter).toBeLessThanOrEqual(plan.bendsBefore);
    for (const patch of plan.patches) {
      expect(Math.abs(patch.y! - canvas.nodes.find((n) => n.id === patch.id)!.y))
        .toBeLessThanOrEqual(2 * GRID_SIZE);
    }
  });
});

function nodePortY(n: CanvasNode, port: string): number {
  return n.y + portAnchors(n.ports, n.w, n.h)[port]!.y;
}

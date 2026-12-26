import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, PortSpec } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { buildCanvasModel } from './selector';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, GRID_SIZE, quantizeToGrid } from './geometry';
import { evaluateCanvasMove, isCanvasMoveFeasible } from './xyflow';
import { planExpandSpacing } from './expandSpacing';
import { parseOdem } from '../projectFormat';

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

function applyPatches(
  nodes: readonly CanvasNode[],
  patches: readonly { id: string; x?: number; y?: number }[],
): CanvasNode[] {
  const byId = new Map(patches.map((item) => [item.id, item]));
  return nodes.map((item) => {
    const patch = byId.get(item.id);
    return patch ? { ...item, x: patch.x ?? item.x, y: patch.y ?? item.y } : item;
  });
}

describe('planExpandSpacing', () => {
  it('布局已留出布线通道时不扩大（仅必要时调整）', () => {
    const nodes = [node('src', 40, 200), node('dst', 280, 200)];
    const edges = [edge('L0', 'src', 'dst')];
    const plan = planExpandSpacing({ nodes, edges });
    expect(plan.changed).toBe(false);
    expect(plan.patches).toEqual([]);
    expect(plan.adhesionBefore).toBe(0);
    expect(plan.adhesionAfter).toBe(0);
  });

  it('按最小可行倍率等比拉开粘连模块间距，保持相对方位与网格对齐', () => {
    const nodes = [node('src', 40, 200), node('dst', 220, 200)];
    const edges = [edge('L0', 'src', 'dst')];
    const plan = planExpandSpacing({ nodes, edges });
    expect(plan.changed).toBe(true);
    expect(plan.feasible).toBe(true);
    expect(plan.factor).toBe(1.5);
    expect(plan.adhesionBefore).toBe(1);
    expect(plan.adhesionAfter).toBe(0);
    expect(plan.minGapAfter).toBeGreaterThanOrEqual(2 * GRID_SIZE);
    expect(isCanvasMoveFeasible({ nodes, edges }, plan.patches)).toBe(true);

    const next = applyPatches(nodes, plan.patches);
    const dx = next[1]!.x - next[0]!.x;
    const beforeDx = nodes[1]!.x - nodes[0]!.x;
    expect(Math.abs(dx - 1.5 * beforeDx)).toBeLessThanOrEqual(GRID_SIZE);
    expect(next[1]!.y).toBe(next[0]!.y);
    for (const item of next) {
      expect(item.x % GRID_SIZE).toBe(0);
      expect(item.y % GRID_SIZE).toBe(0);
    }
  });

  it('二维粘连模块扩展后所有相对方位与距离比例保持一致', () => {
    const nodes = [
      node('a', 40, 40),
      node('b', 220, 40),
      node('c', 40, 140),
      node('d', 220, 140),
    ];
    const edges = [edge('L0', 'a', 'b'), edge('L1', 'c', 'd')];
    const plan = planExpandSpacing({ nodes, edges }, { factors: [2] });
    expect(plan.changed).toBe(true);
    expect(plan.feasible).toBe(true);
    expect(plan.adhesionAfter).toBe(0);
    const next = applyPatches(nodes, plan.patches);
    const byId = new Map(next.map((item) => [item.id, item]));
    for (const left of ['a', 'c']) {
      const right = left === 'a' ? 'b' : 'd';
      expect(byId.get(right)!.x - byId.get(left)!.x)
        .toBeCloseTo(2 * (nodes.find((n) => n.id === right)!.x - nodes.find((n) => n.id === left)!.x), 6);
      expect(byId.get(right)!.y).toBe(byId.get(left)!.y);
    }
    for (const top of ['a', 'b']) {
      const bottom = top === 'a' ? 'c' : 'd';
      expect(byId.get(bottom)!.y - byId.get(top)!.y)
        .toBeCloseTo(2 * (nodes.find((n) => n.id === bottom)!.y - nodes.find((n) => n.id === top)!.y), 6);
      expect(byId.get(bottom)!.x).toBe(byId.get(top)!.x);
    }
  });

  it('倍率不合法或空画布时不产生补丁', () => {
    expect(planExpandSpacing({ nodes: [], edges: [] }).changed).toBe(false);
    const nodes = [node('a', 40, 40), node('b', 220, 40)];
    const edges = [edge('L0', 'a', 'b')];
    expect(planExpandSpacing({ nodes, edges }, { factors: [1, 0.5] }).changed).toBe(false);
    expect(planExpandSpacing({ nodes, edges }, { factors: [1.5] }).patches
      .every((p) => quantizeToGrid(p.x ?? 0, GRID_SIZE) === p.x)).toBe(true);
  });

  it('完全重合的模块在等比放大无效时通过局部拆开分离', () => {
    const nodes = [node('a', 40, 200), node('b', 40, 200)];
    const edges = [edge('L0', 'a', 'b')];
    const plan = planExpandSpacing({ nodes, edges });
    expect(plan.changed).toBe(true);
    expect(plan.adhesionAfter).toBe(0);
    expect(plan.separated).toBe(true);
    expect(plan.minGapAfter).toBeGreaterThanOrEqual(2 * GRID_SIZE);
    expect(isCanvasMoveFeasible({ nodes, edges }, plan.patches)).toBe(true);
    const next = applyPatches(nodes, plan.patches);
    expect(next[0]!.x).toBe(next[1]!.x);
    expect(Math.abs(next[0]!.y - next[1]!.y)).toBeGreaterThanOrEqual(2 * GRID_SIZE);
  });

  it('demo-array-ops.odem 单次扩大后粘连清零、严格可路由且可继续拖动模块', () => {
    const parsed = parseOdem(readFileSync(resolve(process.cwd(), 'examples/demo-array-ops.odem'), 'utf8'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const canvas = buildCanvasModel(parsed.document.semantic, parsed.document.view, blockRegistry);
    const baseline = evaluateCanvasMove(canvas, [], GRID_SIZE);
    expect(baseline.feasible).toBe(false);

    const plan = planExpandSpacing(canvas);
    expect(plan.changed).toBe(true);
    expect(plan.adhesionBefore).toBeGreaterThan(0);
    expect(plan.adhesionAfter).toBe(0);
    expect(plan.minGapAfter).toBeGreaterThanOrEqual(2 * GRID_SIZE);
    expect(plan.feasible).toBe(true);
    expect(plan.routedBeforeFailure).toBe(canvas.edges.length);

    const moved = applyPatches(canvas.nodes, plan.patches);
    expect(moved.every((item) => item.w === canvas.nodes.find((n) => n.id === item.id)!.w)).toBe(true);
    expect(moved.every((item) => item.h === canvas.nodes.find((n) => n.id === item.id)!.h)).toBe(true);
    // 相对方位不变：任意两模块中心连线的符号在扩展前后一致
    for (let i = 0; i < canvas.nodes.length; i += 1) {
      for (let j = i + 1; j < canvas.nodes.length; j += 1) {
        const a = canvas.nodes[i]!;
        const b = canvas.nodes[j]!;
        const a2 = moved[i]!;
        const b2 = moved[j]!;
        expect(Math.sign(a.x - b.x)).toBe(Math.sign(a2.x - b2.x));
        expect(Math.sign(a.y - b.y)).toBe(Math.sign(a2.y - b2.y));
      }
    }
    // 单次扩大后单个模块仍可拖动（全画布严格路由门禁通过）
    const first = moved[0]!;
    expect(isCanvasMoveFeasible(canvas, [
      ...plan.patches,
      { id: first.id, x: first.x + GRID_SIZE, y: first.y },
    ])).toBe(true);
  });
});

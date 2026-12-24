import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CanvasEdge, CanvasNode, ModelDocument, PortSpec } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { buildCanvasModel } from './selector';
import { DEFAULT_NODE_HEIGHT, DEFAULT_NODE_WIDTH, GRID_SIZE, portAnchors } from './geometry';
import { evaluateOrthogonalRouting, isRoutingFeasible } from './routing';
import {
  evaluateCanvasMove,
  hasCanvasMoveClearanceConflict,
  isCanvasMoveFeasible,
} from './xyflow';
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

  it('evaluateCanvasMove 与拖动门禁同口径，并复用一次完整路由结果', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 220)];
    const edges = [edge('L0', 'src', 'dst')];
    const canvas = { nodes, edges };
    const patches = [{ id: 'dst', y: 200 }];
    const evalResult = evaluateCanvasMove(canvas, patches);
    expect(evalResult.feasible).toBe(true);
    expect(evalResult.routed).toHaveLength(1);
    expect(evalResult.routed[0]?.id).toBe('L0');
    expect(evalResult.routed[0]?.points).toEqual(
      evaluateOrthogonalRouting(evalResult.nodes, edges).edges[0]?.points,
    );
    expect(isCanvasMoveFeasible(canvas, patches)).toBe(true);

    // 净距冲突时应快速拒绝，且不返回路由结果
    const stacked = { nodes: [node('src', 40, 200), node('dst', 40, 320)], edges: [edge('L0', 'src', 'dst')] };
    const conflict = evaluateCanvasMove(stacked, [{ id: 'dst', y: 210 }]);
    expect(conflict.feasible).toBe(false);
    expect(conflict.routed).toEqual([]);
    expect(isCanvasMoveFeasible(stacked, [{ id: 'dst', y: 210 }])).toBe(false);
  });

  it('路由短路选项不改变可行性判定语义', () => {
    const nodes = [node('src', 40, 200), node('dst', 260, 220)];
    const edges = [edge('L0', 'src', 'dst')];
    const full = isRoutingFeasible(nodes, edges);
    const short = isRoutingFeasible(nodes, edges, { stopOnInfeasible: true });
    expect(short).toBe(full);
    expect(evaluateOrthogonalRouting(nodes, edges, { stopOnInfeasible: true }).feasible).toBe(full);
  });

  it('优化布线演示模型：基线严格可路由，微调后弯折下降且已对齐/超阈值区域不动', () => {
    const doc = JSON.parse(
      readFileSync(resolve(process.cwd(), 'examples/demo-auto-adjust.json'), 'utf8'),
    ) as ModelDocument;
    const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
    expect(isRoutingFeasible(canvas.nodes, canvas.edges)).toBe(true);
    const plan = planAutoAdjust(canvas);
    expect(plan.changed).toBe(true);
    expect(plan.bendsAfter).toBeLessThan(plan.bendsBefore);
    expect(plan.mismatchAfter).toBeLessThan(plan.mismatchBefore);
    expect(plan.patches.find((patch) => patch.id === 'a1')?.y).toBe(200);
    expect(plan.patches.find((patch) => patch.id === 'b1')?.y).toBe(400);
    expect(plan.patches.some((patch) => patch.id.startsWith('c') || patch.id.startsWith('e'))).toBe(false);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
  });

  it('连通区域筛除：已对齐区域不参与候选生成，仅微调存在高度差的分量', () => {
    const nodes = [
      node('a0', 40, 100), node('a1', 260, 100), node('a2', 480, 100),
      node('b0', 40, 300), node('b1', 260, 320), node('b2', 480, 300),
    ];
    const edges = [
      edge('LA0', 'a0', 'a1'), edge('LA1', 'a1', 'a2'),
      edge('LB0', 'b0', 'b1'), edge('LB1', 'b1', 'b2'),
    ];
    const canvas = { nodes, edges };
    const plan = planAutoAdjust(canvas);
    expect(plan.activeComponents).toBe(1);
    expect(plan.changed).toBe(true);
    expect(plan.patches.every((patch) => patch.id.startsWith('b'))).toBe(true);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(plan.bendsAfter).toBeLessThan(plan.bendsBefore);
  });

  it('净距预筛与候选评估同口径：冲突候选被剪除且不触发全量路由', () => {
    const canvas = {
      nodes: [node('src', 40, 100), node('dst', 200, 300)],
      edges: [edge('L0', 'src', 'dst')],
    };
    const patches = [{ id: 'dst', y: 100 }]; // 与 src 同 y 且横向净距不足一格
    expect(hasCanvasMoveClearanceConflict(canvas, patches)).toBe(true);
    const evaluated = evaluateCanvasMove(canvas, patches);
    expect(evaluated.feasible).toBe(false);
    expect(evaluated.routed).toEqual([]);
    expect(hasCanvasMoveClearanceConflict(canvas, [{ id: 'dst', y: 220 }])).toBe(false);
  });

  it('多个独立分量在一次求解中均获得改善，且严格可路由', () => {
    const nodes: CanvasNode[] = [];
    const edges: CanvasEdge[] = [];
    for (let g = 0; g < 3; g += 1) {
      nodes.push(node(`g${g}_0`, 40, 100 + g * 160));
      nodes.push(node(`g${g}_1`, 260, 120 + g * 160));
      nodes.push(node(`g${g}_2`, 480, 100 + g * 160));
      edges.push(edge(`L${g}_0`, `g${g}_0`, `g${g}_1`));
      edges.push(edge(`L${g}_1`, `g${g}_1`, `g${g}_2`));
    }
    const canvas = { nodes, edges };
    const plan = planAutoAdjust(canvas);
    expect(plan.activeComponents).toBe(3);
    expect(plan.patches.map((patch) => patch.id).sort()).toEqual(['g0_1', 'g1_1', 'g2_1']);
    expect(plan.bendsAfter).toBe(0);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(nodes, plan.patches), edges)).toBe(true);
  });

  it('较大画布受简化评估预算约束，且结果仍保持严格可路由与位移上限', () => {
    const nodes: CanvasNode[] = [];
    const edges: CanvasEdge[] = [];
    for (let c = 0; c < 6; c += 1) {
      for (let r = 0; r < 5; r += 1) {
        nodes.push(node(`n_${c}_${r}`, 40 + c * 260, 100 + r * 160 + (c % 2 === 1 ? 20 : 0)));
      }
    }
    let k = 0;
    for (let c = 0; c + 1 < 6; c += 1) {
      for (let r = 0; r < 5; r += 1) {
        edges.push(edge(`L${k++}`, `n_${c}_${r}`, `n_${c + 1}_${r}`));
      }
    }
    const canvas = { nodes, edges };
    const plan = planAutoAdjust(canvas);
    expect(plan.evaluations).toBeLessThanOrEqual(16);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(nodes, plan.patches), edges)).toBe(true);
    expect(plan.bendsAfter).toBeLessThanOrEqual(plan.bendsBefore);
    for (const patch of plan.patches) {
      expect(Math.abs(patch.y! - nodes.find((n) => n.id === patch.id)!.y))
        .toBeLessThanOrEqual(2 * GRID_SIZE);
    }
  });

  it('对齐约束一次求解：4 节点串联交替 20px 偏差，少量评估内弯折归零', () => {
    const nodes = [
      node('n0', 40, 200),
      node('n1', 260, 220),
      node('n2', 480, 200),
      node('n3', 700, 220),
    ];
    const edges = [edge('L0', 'n0', 'n1'), edge('L1', 'n1', 'n2'), edge('L2', 'n2', 'n3')];
    const canvas = { nodes, edges };
    expect(totalBends(nodes, edges)).toBeGreaterThan(0);

    const plan = planAutoAdjust(canvas);
    expect(plan.changed).toBe(true);
    expect(plan.bendsAfter).toBe(0);
    expect(plan.mismatchAfter).toBe(0);
    expect(plan.evaluations).toBeLessThanOrEqual(6);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(nodes, plan.patches), edges)).toBe(true);
    for (const patch of plan.patches) {
      expect(Math.abs(patch.y! - nodes.find((n) => n.id === patch.id)!.y))
        .toBeLessThanOrEqual(2 * GRID_SIZE);
    }
  });

  it('共享源扇出不被恶化：对齐不会抬高二分支总弯折', () => {
    const nodes = [node('src', 40, 200), node('t1', 260, 200), node('t2', 480, 220)];
    const edges = [edge('L0', 'src', 't1'), edge('L1', 'src', 't2')];
    const canvas = { nodes, edges };
    const bendsBefore = totalBends(nodes, edges);

    const plan = planAutoAdjust(canvas);
    expect(plan.bendsBefore).toBe(bendsBefore);
    expect(plan.bendsAfter).toBeLessThanOrEqual(bendsBefore);
    expect(totalBends(applyPatches(nodes, plan.patches), edges)).toBe(plan.bendsAfter);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(nodes, plan.patches), edges)).toBe(true);
  });

  it('性能回归：演示画布一次性求解，评估次数与耗时均受控', () => {
    const doc = JSON.parse(
      readFileSync(resolve(process.cwd(), 'examples/demo-auto-adjust.json'), 'utf8'),
    ) as ModelDocument;
    const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
    expect(canvas.nodes.length).toBeGreaterThanOrEqual(24);
    expect(canvas.edges.length).toBeGreaterThanOrEqual(20);

    const start = performance.now();
    const plan = planAutoAdjust(canvas);
    const elapsed = performance.now() - start;

    expect(plan.evaluations).toBeLessThanOrEqual(16);
    expect(elapsed).toBeLessThan(1000);
    expect(isCanvasMoveFeasible(canvas, plan.patches)).toBe(true);
    expect(isRoutingFeasible(applyPatches(canvas.nodes, plan.patches), canvas.edges)).toBe(true);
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

/**
 * 多选整体复制/右键拖动复制（纯函数层）自测：
 * - `buildDuplicatePlan`：新 ID 全局唯一、单块/多块落点、相对位置、内部连线重映射、显式 delta 量化；
 * - `planDuplicateGhost`：右键拖动 ghost 预览计划（原块不动、内部 ghost 边、可行性同“移动”口径）；
 * - `canvasNodesInRect`：框选命中（相交即选中、接触不算、顺序稳定）；
 * - `foldEvent`：`remove-blocks` / `duplicate-blocks` 折成原子 Command 与选中命令。
 * 仅用真实块注册表（端口名来自 BlockSpec）与自建文档，不访问 DOM。
 */
import { describe, expect, it } from 'vitest';
import type { BlockRegistry, CanvasModel, ModelDocument, View } from '@ode/contracts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import { GRID_SIZE } from './geometry';
import { buildCanvasModel } from './selector';
import { buildDuplicatePlan, collectUsedBlockIds, collectUsedLineIds } from './duplicatePlan';
import { canvasNodesInRect, planDuplicateGhost, DUPLICATE_GHOST_PREFIX } from './xyflow';
import { foldEvent, type FoldContext } from './events';

const registry: BlockRegistry = blockRegistry;

const COMPUTE = registry.get('Compute')!;
const INTEGRATOR = registry.get('Integrator')!;

function view(nodes: View['nodes'] = [], edges: View['edges'] = []): View {
  return { nodes: nodes ?? [], edges: edges ?? [] };
}

/** 三块 + 一条内部连线（a→b）+ 一条外部连线（b→c）+ 一条回到 a 的外部连线（c→a） */
function groupDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'doc-dup',
    name: 'dup',
    semantic: {
      blocks: [
        { id: 'a', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'b', type: 'Integrator', params: { x0: 1 } },
        { id: 'c', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'a', port: 'y' }, to: { block: 'b', port: 'dx/dt' }, signal: 'sig_ab', dimension: 1 },
        { id: 'l2', from: { block: 'b', port: 'x' }, to: { block: 'c', port: 'u' } },
        { id: 'l0', from: { block: 'c', port: 'y' }, to: { block: 'a', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: {
      nodes: [
        {
          id: 'a',
          x: 40,
          y: 200,
          w: 160,
          h: 80,
          label: '主计算 a',
          style: 'accent',
          icon: '★',
          collapsed: true,
          portLabelsVisible: false,
        },
        { id: 'b', x: 260, y: 200, w: 160, h: 80 },
        { id: 'c', x: 100, y: 400, w: 160, h: 80 },
      ],
      edges: [{ id: 'l1' }, { id: 'l2' }, { id: 'l0' }],
    },
  };
}

function planFor(
  document: ModelDocument,
  sourceIds: readonly string[],
  extra: { delta?: { x: number; y: number }; semantic?: ModelDocument['semantic']; view?: View } = {},
) {
  return buildDuplicatePlan({
    document,
    semantic: extra.semantic ?? document.semantic,
    view: extra.view ?? document.view,
    registry,
    sourceIds,
    ...(extra.delta !== undefined ? { delta: extra.delta } : {}),
  });
}

/* ------------------------------- 框选命中 ------------------------------- */

describe('canvasNodesInRect：框选命中', () => {
  const canvas: CanvasModel = {
    nodes: [
      { id: 'a', x: 40, y: 200, w: 160, h: 80, ports: [] },
      { id: 'b', x: 260, y: 200, w: 160, h: 80, ports: [] },
      { id: 'c', x: 480, y: 200, w: 160, h: 80, ports: [] },
    ],
    edges: [],
  };

  it('与矩形相交（部分包含即可）的节点按 canvas.nodes 顺序返回', () => {
    expect(canvasNodesInRect(canvas, { x: 30, y: 190, w: 420, h: 100 })).toEqual(['a', 'b']);
    expect(canvasNodesInRect(canvas, { x: 190, y: 270, w: 20, h: 10 })).toEqual(['a']);
    expect(canvasNodesInRect(canvas, { x: 0, y: 0, w: 2000, h: 2000 })).toEqual(['a', 'b', 'c']);
  });

  it('仅边缘接触不算命中；零面积矩形不命中任何节点', () => {
    // 间隙 200..260 正好不碰 a 右缘与 b 左缘
    expect(canvasNodesInRect(canvas, { x: 200, y: 200, w: 60, h: 80 })).toEqual([]);
    // 矩形底边恰在节点顶边
    expect(canvasNodesInRect(canvas, { x: 0, y: 100, w: 100, h: 100 })).toEqual([]);
    expect(canvasNodesInRect(canvas, { x: 50, y: 210, w: 0, h: 40 })).toEqual([]);
    expect(canvasNodesInRect(canvas, { x: 50, y: 210, w: 40, h: -5 })).toEqual([]);
  });

  it('节点缺省宽高时按默认尺寸参与命中', () => {
    const bare: CanvasModel = { nodes: [{ id: 'n', x: 100, y: 100, ports: [] }], edges: [] };
    expect(canvasNodesInRect(bare, { x: 0, y: 0, w: 120, h: 120 })).toEqual(['n']);
    expect(canvasNodesInRect(bare, { x: 0, y: 0, w: 50, h: 50 })).toEqual([]);
  });
});

/* ------------------------------ 复制计划 ------------------------------- */

describe('buildDuplicatePlan：整组复制计划', () => {
  it('单块自动落点：原块右侧一格处的最近空闲位（与既有 duplicateBlock 逐字段一致）', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'doc-single',
      name: 'single',
      semantic: {
        blocks: [{ id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return u' } }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      },
      view: view([
        { id: 'c1', x: 100, y: 100, w: 180, h: 100, label: '主计算 c1', style: 'accent', icon: '★', collapsed: true },
      ]),
    };
    const plan = planFor(doc, ['c1'])!;
    expect(plan.blocks).toEqual([
      {
        id: 'Compute-1',
        sourceId: 'c1',
        node: {
          x: 300,
          y: 100,
          w: 180,
          h: 100,
          label: '主计算 Compute-1',
          style: 'accent',
          icon: '★',
          collapsed: true,
        },
      },
    ]);
    expect(plan.lines).toEqual([]);
  });

  it('多块整组复制：新 ID 唯一递增、保持相对位置、仅复制内部连线并重映射端点、label 替换为新 ID', () => {
    const doc = groupDocument();
    const before = structuredClone(doc);
    const plan = planFor(doc, ['a', 'b', 'a'])!;
    expect(plan.blocks.map((block) => [block.sourceId, block.id])).toEqual([
      ['a', 'Compute-1'],
      ['b', 'Integrator-1'],
    ]);
    const [copyA, copyB] = plan.blocks;
    // 落点：整体包围盒右侧一格（440,200）处空闲 → 平移 (+400, 0)
    expect(copyA.node).toMatchObject({
      x: 440,
      y: 200,
      w: 160,
      h: 80,
      label: '主计算 Compute-1',
      style: 'accent',
      icon: '★',
      collapsed: true,
      portLabelsVisible: false,
    });
    expect(copyB.node).toMatchObject({ x: 660, y: 200, w: 160, h: 80 });
    // 相对位置保持
    expect(copyB.node.x - copyA.node.x).toBe(260 - 40);
    expect(copyB.node.y - copyA.node.y).toBe(200 - 200);
    // view 没有 label 的块不凭空产生 label
    expect('label' in copyB.node).toBe(false);
    // 仅内部连线 l1 被复制，端点重映射到新块，信号/维度沿用
    expect(plan.lines).toEqual([
      {
        id: 'line-1',
        from: { block: 'Compute-1', port: 'y' },
        to: { block: 'Integrator-1', port: 'dx/dt' },
        dimension: 1,
        signal: 'sig_ab',
      },
    ]);
    // 纯函数：不改动入参文档
    expect(doc).toEqual(before);
  });

  it('未选中的中间块不复制；仅两端都在源集合内的连线才复制（跨出源集合的 a→b、b→c 不复制）', () => {
    const doc = groupDocument();
    // 只选 a 与 c：a→b、b→c 均跨出源集合不复制；c→a 两端都在源集合内 → 复制并重映射到 Compute-2 → Compute-1
    const plan = planFor(doc, ['a', 'c'])!;
    expect(plan.blocks.map((block) => [block.sourceId, block.id])).toEqual([
      ['a', 'Compute-1'],
      ['c', 'Compute-2'],
    ]);
    expect(plan.lines).toEqual([
      {
        id: 'line-1',
        from: { block: 'Compute-2', port: 'y' },
        to: { block: 'Compute-1', port: 'u' },
      },
    ]);
    // 只选 a：任何连线都跨出源集合 → 不复制连线
    expect(planFor(doc, ['a'])!.lines).toEqual([]);
  });

  it('显式 delta（右键拖动）：按网格量化后整体平移，不做空闲位搜索', () => {
    const doc = groupDocument();
    const up = planFor(doc, ['a', 'b'], { delta: { x: 0, y: -120 } })!;
    expect(up.blocks.map((block) => [block.node.x, block.node.y])).toEqual([
      [40, 80],
      [260, 80],
    ]);
    // 非格点 delta 量化：13 → 20，-113 → -120
    const snapped = planFor(doc, ['a', 'b'], { delta: { x: 13, y: -113 } })!;
    expect(snapped.blocks.map((block) => [block.node.x, block.node.y])).toEqual([
      [60, 80],
      [280, 80],
    ]);
    // delta 为 0：副本与原块同位置（是否可落库由调用方校验，计划层只如实平移）
    const zero = planFor(doc, ['a'], { delta: { x: 0, y: 0 } })!;
    expect([zero.blocks[0].node.x, zero.blocks[0].node.y]).toEqual([40, 200]);
  });

  it('新块/新连线 ID 全局唯一：扫描根与全部子模块定义、视图节点与视图边', () => {
    const doc = groupDocument();
    // 其它作用域已占用 Compute-1 / Integrator-1 / line-1
    doc.semantic.subsystems = {
      d1: {
        blocks: [
          { id: 'Compute-1', type: 'Compute', params: {} },
          { id: 'Integrator-1', type: 'Integrator', params: {} },
        ],
        lines: [{ id: 'line-1', from: { block: 'Compute-1', port: 'y' }, to: { block: 'Integrator-1', port: 'dx/dt' } }],
      },
    };
    doc.view = {
      ...doc.view!,
      subsystems: {
        d1: { nodes: [{ id: 'Compute-1', x: 0, y: 0 }], edges: [{ id: 'line-1' }] },
      },
    };
    const usedBlocks = collectUsedBlockIds(doc);
    expect(usedBlocks.has('Compute-1')).toBe(true);
    expect(usedBlocks.has('Integrator-1')).toBe(true);
    const usedLines = collectUsedLineIds(doc);
    expect(usedLines.has('line-1')).toBe(true);

    const plan = planFor(doc, ['a', 'b'])!;
    expect(plan.blocks.map((block) => block.id)).toEqual(['Compute-2', 'Integrator-2']);
    expect(plan.lines.map((line) => line.id)).toEqual(['line-2']);
  });

  it('无有效来源（空/不存在/类型未注册）返回 undefined；注册表缺类型时跳过该块', () => {
    const doc = groupDocument();
    expect(planFor(doc, [])).toBeUndefined();
    expect(planFor(doc, ['', 'missing'])).toBeUndefined();
    // 注册表缺少某类型（此处 Goto）时跳过该块；其余仍可复制
    const withoutGoto: BlockRegistry = {
      ...registry,
      get: (id) => (id === 'Goto' ? undefined : registry.get(id)),
    };
    const withGoto: ModelDocument = {
      ...doc,
      semantic: {
        ...doc.semantic,
        blocks: [...doc.semantic.blocks, { id: 'x', type: 'Goto', params: { tag: 'A' } }],
      },
      view: view([...(doc.view?.nodes ?? []), { id: 'x', x: 0, y: 0 }]),
    };
    const run = (registryImpl: BlockRegistry, ids: string[]) =>
      buildDuplicatePlan({
        document: withGoto,
        semantic: withGoto.semantic,
        view: withGoto.view,
        registry: registryImpl,
        sourceIds: ids,
      });
    expect(run(withoutGoto, ['x'])).toBeUndefined();
    expect(run(withoutGoto, ['x', 'a'])!.blocks.map((block) => block.sourceId)).toEqual(['a']);
    // 类型已注册时照常生成复制计划
    expect(run(registry, ['x'])!.blocks[0].id).toBe('Goto-1');
    const noRegistry: BlockRegistry = { specs: {}, get: () => undefined, has: () => false, list: () => [] };
    expect(
      buildDuplicatePlan({
        document: doc,
        semantic: doc.semantic,
        view: doc.view,
        registry: noRegistry,
        sourceIds: ['a'],
      }),
    ).toBeUndefined();
  });

  it('薄型节点（Goto/From）复制：保持 30 高与半格中心（y ≡ 5 mod 20），落点同行优先', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'doc-thin',
      name: 'thin',
      semantic: {
        blocks: [
          { id: 'g1', type: 'Goto', params: { tag: 'A' } },
          { id: 'c1', type: 'Compute', params: {} },
        ],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      },
      view: view(
        [
          { id: 'g1', x: 60, y: 185, w: 120, h: 30 },
          { id: 'c1', x: 100, y: 400, w: 160, h: 80 },
        ],
        [],
      ),
    };
    const canvas = buildCanvasModel(doc.semantic, doc.view, registry, { grid: GRID_SIZE });
    const thin = canvas.nodes.find((node) => node.id === 'g1')!;
    // 起点几何已符合薄型规则（x/w 对齐网格，y 中心落在格线）
    const thinH = thin.h ?? 0;
    expect(thinH).toBe(30);
    expect((thin.y + thinH / 2) % GRID_SIZE).toBe(0);
    const plan = planFor(doc, ['g1'])!;
    expect(plan.blocks[0].id).toBe('Goto-1');
    expect(plan.blocks[0].node).toMatchObject({ w: 120, h: 30, y: thin.y });
    expect((plan.blocks[0].node.y + 15) % GRID_SIZE).toBe(0);
    expect(plan.blocks[0].node.x % GRID_SIZE).toBe(0);
    // 不与原块/其他块重叠
    const placed = { x: plan.blocks[0].node.x, y: plan.blocks[0].node.y, w: 120, h: 30 };
    expect(placed.x).toBeGreaterThanOrEqual(60 + 120);
  });
});

/* --------------------------- 右键拖动 ghost 预览 --------------------------- */

/** 七块演示布局：上行 sin_th/gain_k/i_omega/i_theta，下行 obs_sin/obs_omega/obs_theta */
function demoDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'doc-demo',
    name: 'demo',
    semantic: {
      blocks: [
        { id: 'sin_th', type: 'Compute', params: { body: 'def f(u):\n    return sin(u)' } },
        { id: 'gain_k', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, k)' } },
        { id: 'i_omega', type: 'Integrator', params: { x0: 0 } },
        { id: 'i_theta', type: 'Integrator', params: { x0: 1 } },
        { id: 'obs_sin', type: 'Observer', params: { name: 'sin(theta)' } },
        { id: 'obs_omega', type: 'Observer', params: { name: 'omega' } },
        { id: 'obs_theta', type: 'Observer', params: { name: 'theta' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'sin_th', port: 'y' }, to: { block: 'gain_k', port: 'u' } },
        { id: 'L1', from: { block: 'gain_k', port: 'y' }, to: { block: 'i_omega', port: 'dx/dt' } },
        { id: 'L2', from: { block: 'i_omega', port: 'x' }, to: { block: 'i_theta', port: 'dx/dt' } },
        { id: 'L3', from: { block: 'i_theta', port: 'x' }, to: { block: 'sin_th', port: 'u' } },
        { id: 'L4', from: { block: 'i_theta', port: 'x' }, to: { block: 'obs_theta', port: 'u' } },
        { id: 'L5', from: { block: 'i_omega', port: 'x' }, to: { block: 'obs_omega', port: 'u' } },
        { id: 'L6', from: { block: 'sin_th', port: 'y' }, to: { block: 'obs_sin', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
    view: view(
      [
        { id: 'sin_th', x: 40, y: 200, w: 160, h: 80 },
        { id: 'gain_k', x: 260, y: 200, w: 160, h: 80 },
        { id: 'i_omega', x: 480, y: 200, w: 160, h: 80 },
        { id: 'i_theta', x: 700, y: 200, w: 160, h: 80 },
        { id: 'obs_theta', x: 700, y: 320, w: 160, h: 80 },
        { id: 'obs_omega', x: 480, y: 320, w: 160, h: 80 },
        { id: 'obs_sin', x: 40, y: 320, w: 160, h: 80 },
      ],
      [{ id: 'L0' }, { id: 'L1' }, { id: 'L2' }, { id: 'L3' }, { id: 'L4' }, { id: 'L5' }, { id: 'L6' }],
    ),
  };
}

function demoCanvas(): CanvasModel {
  const doc = demoDocument();
  return buildCanvasModel(doc.semantic, doc.view, registry, { grid: GRID_SIZE });
}

describe('planDuplicateGhost：右键拖动复制预览计划', () => {
  const canvas = demoCanvas();

  it('ghost 节点 = 原块几何 + 网格化 delta（原块保持不动）；内部连线生成重映射 ghost 边且无折点', () => {
    const plan = planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: -160 })!;
    expect(plan.ghostNodeIds).toEqual([
      `${DUPLICATE_GHOST_PREFIX}gain_k`,
      `${DUPLICATE_GHOST_PREFIX}i_omega`,
    ]);
    expect(plan.ghostEdgeIds).toEqual([`${DUPLICATE_GHOST_PREFIX}L1`]);
    const originals = plan.synthetic.nodes.slice(0, canvas.nodes.length);
    expect(originals).toEqual(canvas.nodes);
    const ghostGain = plan.synthetic.nodes.find((node) => node.id === `${DUPLICATE_GHOST_PREFIX}gain_k`)!;
    const ghostOmega = plan.synthetic.nodes.find((node) => node.id === `${DUPLICATE_GHOST_PREFIX}i_omega`)!;
    expect([ghostGain.x, ghostGain.y]).toEqual([260, 40]);
    expect([ghostOmega.x, ghostOmega.y]).toEqual([480, 40]);
    const ghostEdge = plan.synthetic.edges.find((edge) => edge.id === `${DUPLICATE_GHOST_PREFIX}L1`)!;
    expect(ghostEdge.source).toBe(`${DUPLICATE_GHOST_PREFIX}gain_k`);
    expect(ghostEdge.target).toBe(`${DUPLICATE_GHOST_PREFIX}i_omega`);
    expect(ghostEdge.sourceHandle).toBe('y');
    expect(ghostEdge.targetHandle).toBe('dx/dt');
    expect(ghostEdge.points ?? []).toEqual([]);
    // 原边集合不被污染
    expect(plan.synthetic.edges.filter((edge) => !edge.id.startsWith(DUPLICATE_GHOST_PREFIX))).toEqual(
      canvas.edges,
    );
  });

  it('可行性沿用“移动”口径：与任一原块净距不足（含贴住原行）或严格路由不可行即不可行', () => {
    // 上移 160：副本在 y=40..120，与上行 y=200 保留 80 净距 → 可行
    const up = planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: -160 })!;
    expect(up.feasible).toBe(true);
    // 上移 120：副本在 y=80..160，与上行净距 40 → 可行（合理落点）
    const near = planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: -120 })!;
    expect(near.feasible).toBe(true);
    // 下移 120：副本压到 obs_omega 行 → 重叠，不可行
    const down = planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: 120 })!;
    expect(down.feasible).toBe(false);
    // 上移 80：副本底边 y=200 恰好贴住原块顶边（净距 0 < 一格）→ 不可行
    const flush = planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: -80 })!;
    expect(flush.feasible).toBe(false);
    // 正落在原块上（delta=0）→ 不可行
    expect(planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: 0, y: 0 })!.feasible).toBe(false);
    // 左移到 sin_th 上 → 不可行；单块移到左侧通道（x=40 已被 sin_th 占）→ 不可行
    expect(planDuplicateGhost(canvas, ['gain_k', 'i_omega'], { x: -240, y: 0 })!.feasible).toBe(false);
  });

  it('无内部连线时 ghost 边为空；非网格 delta 量化后与网格化结果一致', () => {
    const plan = planDuplicateGhost(canvas, ['gain_k'], { x: 3, y: -157 })!;
    expect(plan.ghostNodeIds).toEqual([`${DUPLICATE_GHOST_PREFIX}gain_k`]);
    expect(plan.ghostEdgeIds).toEqual([]);
    const ghost = plan.synthetic.nodes.find((node) => node.id === `${DUPLICATE_GHOST_PREFIX}gain_k`)!;
    // quantize(3)=0, quantize(-157)=-160
    expect([ghost.x, ghost.y]).toEqual([260, 40]);
    expect(plan.feasible).toBe(true);
  });

  it('来源为空/不存在时返回 undefined', () => {
    expect(planDuplicateGhost(canvas, [], { x: 0, y: -120 })).toBeUndefined();
    expect(planDuplicateGhost(canvas, ['missing'], { x: 0, y: -120 })).toBeUndefined();
  });
});

/* ------------------------------ foldEvent ------------------------------- */

describe('foldEvent：原子批量删除/复制折成 Command', () => {
  const doc = groupDocument();
  const context: FoldContext = {
    document: doc,
    registry,
    rootDocument: doc,
  };

  it('remove-blocks：去重过滤后折成单条 both 命令（块 + 关联连线 + 显式选中连线同批）', () => {
    const commands = foldEvent(
      { type: 'remove-blocks', ids: ['a', 'b', 'a', ''], edgeIds: ['l0', 'l0', ''] },
      { context },
    );
    expect(commands).toEqual([
      {
        kind: 'remove-blocks',
        target: 'both',
        payload: { ids: ['a', 'b'], edgeIds: ['l0'] },
      },
    ]);
    // 仅选中连线也可删除
    expect(foldEvent({ type: 'remove-blocks', ids: [], edgeIds: ['l1'] }, { context })).toEqual([
      { kind: 'remove-blocks', target: 'both', payload: { ids: [], edgeIds: ['l1'] } },
    ]);
    // 全空 → 不产生任何命令
    expect(foldEvent({ type: 'remove-blocks', ids: [], edgeIds: [] }, { context })).toEqual([]);
    expect(foldEvent({ type: 'remove-blocks', ids: [''] }, { context })).toEqual([]);
  });

  it('duplicate-blocks：无 delta 时落到右侧空闲位，折成 duplicate-blocks + select(新副本) 两条命令', () => {
    const commands = foldEvent({ type: 'duplicate-blocks', ids: ['a', 'b'] }, { context });
    expect(commands).toHaveLength(2);
    const [duplicate, select] = commands;
    expect(duplicate.kind).toBe('duplicate-blocks');
    expect(duplicate.target).toBe('both');
    const payload = duplicate.payload as {
      blocks: Array<{ id: string; sourceId: string; node: { x: number; y: number } }>;
      lines: Array<{ id: string }>;
    };
    expect(payload.blocks.map((block) => [block.id, block.sourceId])).toEqual([
      ['Compute-1', 'a'],
      ['Integrator-1', 'b'],
    ]);
    expect(payload.blocks.map((block) => [block.node.x, block.node.y])).toEqual([
      [440, 200],
      [660, 200],
    ]);
    expect(payload.lines.map((line) => line.id)).toEqual(['line-1']);
    expect(select).toEqual({
      kind: 'select',
      target: 'view',
      payload: { ids: ['Compute-1', 'Integrator-1'], edgeIds: [] },
    });
  });

  it('duplicate-blocks：显式 delta 原样进入计划（按网格量化）；无上下文或无有效来源不产生命令', () => {
    const commands = foldEvent({ type: 'duplicate-blocks', ids: ['a', 'b'], delta: { x: 0, y: -160 } }, { context });
    const payload = commands[0].payload as { blocks: Array<{ node: { x: number; y: number } }> };
    expect(payload.blocks.map((block) => [block.node.x, block.node.y])).toEqual([
      [40, 40],
      [260, 40],
    ]);
    expect(foldEvent({ type: 'duplicate-blocks', ids: ['a'] })).toEqual([]);
    expect(foldEvent({ type: 'duplicate-blocks', ids: [] }, { context })).toEqual([]);
    expect(foldEvent({ type: 'duplicate-blocks', ids: ['missing'] }, { context })).toEqual([]);
  });

  it('duplicate-blocks：全局唯一 ID 以 rootDocument 为准（子模块作用域内复制也不与其它作用域撞号）', () => {
    const root: ModelDocument = {
      ...groupDocument(),
      semantic: {
        ...groupDocument().semantic,
        subsystems: {
          d1: {
            blocks: [
              { id: 'Compute-1', type: 'Compute', params: {} },
              { id: 'Integrator-1', type: 'Integrator', params: {} },
            ],
            lines: [{ id: 'line-1', from: { block: 'Compute-1', port: 'y' }, to: { block: 'Integrator-1', port: 'dx/dt' } }],
          },
        },
      },
    };
    const def = root.semantic.subsystems!.d1;
    // 进入子模块作用域后的投影文档：语义只含该定义的块/连线，视图为空
    const projected: ModelDocument = {
      ...root,
      semantic: {
        ...root.semantic,
        blocks: def.blocks,
        lines: def.lines,
        subsystems: {},
      },
      view: view([], []),
    };
    const scoped: FoldContext = {
      document: projected,
      rootDocument: root,
      registry,
      scope: 'd1',
    };
    const commands = foldEvent({ type: 'duplicate-blocks', ids: ['Compute-1', 'Integrator-1'] }, { context: scoped });
    expect(commands.map((cmd) => cmd.kind)).toEqual(['duplicate-blocks', 'select']);
    const payload = commands[0].payload as {
      blocks: Array<{ id: string; node: { x: number; y: number } }>;
      lines: Array<{ id: string }>;
    };
    // 子模块内复制同样避开其它作用域已占用的 Compute-1 / line-1
    expect(payload.blocks.map((block) => block.id)).toEqual(['Compute-2', 'Integrator-2']);
    expect(payload.lines.map((line) => line.id)).toEqual(['line-2']);
    expect(payload.blocks.every((block) => block.node.x % GRID_SIZE === 0 && block.node.y % GRID_SIZE === 0)).toBe(
      true,
    );
    expect(commands[1].payload).toEqual({ ids: ['Compute-2', 'Integrator-2'], edgeIds: [] });
  });
});

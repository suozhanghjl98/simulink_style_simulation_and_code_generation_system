/**
 * 模块外观纪律测试：严格矩形网格对齐 + 端口黑三角 + 端口名文字。
 *
 * 全部为纯函数与源码/CSS 结构断言，node 环境即可运行，不引入新的测试依赖。
 * 端口名只由 BlockSpec.ports / demo-model 语义派生，本文件不内置端口名清单。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { blockRegistry, portsForBlock } from '../../../../packages/blockspecs/src/index';
import {
  COMPACT_NODE_HEIGHT,
  COMPACT_NODE_WIDTH,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  THIN_NODE_HEIGHT,
  defaultGridLayout,
  defaultNodeSize,
  gridAlignedRect,
  isGridAlignedRect,
  isThinBlockType,
  normalizedRect,
  portAnchors,
  quantizeToGrid,
  thinNodeRect,
} from './geometry';
import type { Rect } from './geometry';
import { buildCanvasModel } from './selector';
import {
  defaultNodeAppearance,
  normalizeNodeColor,
  resolveNodeAppearance,
  sanitizeNodeAppearance,
} from './nodeAppearance';
import { foldEvent, isValidConnection } from './events';
import {
  applyFlowDragPreview,
  isCanvasMoveFeasible,
  thinShapePoints,
  toFlowEdges,
  toFlowNodes,
} from './xyflow';

const DEMO_PATH = fileURLToPath(new URL('../../../../examples/demo-model.json', import.meta.url));
const HTML_PATH = fileURLToPath(new URL('../../index.html', import.meta.url));
const XYFLOW_PATH = fileURLToPath(new URL('./xyflow.ts', import.meta.url));
const FACE_PATH = fileURLToPath(new URL('../ui/nodes/OdeBlockFace.ts', import.meta.url));
/** 画板外观由 xyflow.ts 与共用 OdeBlockFace.ts 共同构成 */
function canvasDrawingSource(): string {
  return `${readFileSync(XYFLOW_PATH, 'utf8')}\n${readFileSync(FACE_PATH, 'utf8')}`;
}
const demo = JSON.parse(readFileSync(DEMO_PATH, 'utf8')) as ModelDocument;

function expectGridAligned(rect: Rect): void {
  expect(isGridAlignedRect(rect)).toBe(true);
  for (const corner of [rect.x, rect.y, rect.x + rect.w, rect.y + rect.h]) {
    expect(corner % GRID_SIZE).toBe(0);
  }
}

describe('默认类型显示名与 Compute 动态端口', () => {
  it('画布中心显示 func / ∫ / ZOH / 1/z，Compute 端口由函数定义动态派生', () => {
    const body = ['def split(u, v):', '    s = add(u, v)', '    d = sub(u, v)', '    return s, d'].join('\n');
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'm',
      name: 'names',
      semantic: {
        blocks: [
          { id: 'i', type: 'Integrator', params: { x0: 0 } },
          { id: 'z', type: 'ZOH', params: { ts: 'default' } },
          { id: 'd', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
          { id: 'c', type: 'Compute', params: { body } },
        ],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      },
    };
    const canvas = buildCanvasModel(doc.semantic, undefined, blockRegistry);
    const labelOf = (type: string): unknown =>
      canvas.nodes.find((node) => node.data?.type === type)?.data?.typeLabel;
    expect(labelOf('Integrator')).toBe('∫');
    expect(labelOf('ZOH')).toBe('ZOH');
    expect(labelOf('UnitDelay')).toBe('1/z');
    expect(labelOf('Compute')).toBe('func');
    const compute = canvas.nodes.find((node) => node.id === 'c')!;
    expect(compute.ports.map((port) => `${port.direction}:${port.name}`)).toEqual([
      'in:u', 'in:v', 'out:s', 'out:d',
    ]);
    const flowCompute = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] }).find((node) => node.id === 'c')!;
    expect(flowCompute.data.typeLabel).toBe('func');
    expect(flowCompute.data.ports.map((port) => port.name)).toEqual(['u', 'v', 's', 'd']);
    const ctx = { document: doc, registry: blockRegistry };
    expect(isValidConnection({ source: 'c', sourceHandle: 'd', target: 'd', targetHandle: 'u' }, ctx)).toBe(true);
    expect(isValidConnection({ source: 'c', sourceHandle: 'ghost', target: 'd', targetHandle: 'u' }, ctx)).toBe(false);
    expect(isValidConnection({ source: 'c', sourceHandle: 's', target: 'c', targetHandle: 'u' }, ctx)).toBe(true);
    expect(isValidConnection({ source: 'c', sourceHandle: 's', target: 'c', targetHandle: 's' }, ctx)).toBe(false);
  });

  it('输入端口单驱动：连接折合拒绝第二条入线，改接排除原线', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'm',
      name: 'single-drive',
      semantic: {
        blocks: [
          { id: 'i', type: 'Integrator', params: { x0: 0 } },
          { id: 'z', type: 'ZOH', params: { ts: 'default' } },
          { id: 'c', type: 'Compute', params: { body: 'def f(u, v):\n    return add(u, v)' } },
        ],
        lines: [{ id: 'L1', from: { block: 'i', port: 'y' }, to: { block: 'c', port: 'u' } }],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      },
    };
    const options = { context: { document: doc, registry: blockRegistry } };
    expect(
      foldEvent(
        { type: 'connect', connection: { source: 'z', sourceHandle: 'y', target: 'c', targetHandle: 'u' } },
        options,
      ),
    ).toEqual([]);
    expect(
      foldEvent(
        { type: 'connect', connection: { source: 'z', sourceHandle: 'y', target: 'c', targetHandle: 'v' } },
        options,
      ),
    ).toHaveLength(1);
    expect(
      foldEvent(
        { type: 'reconnect', id: 'L1', connection: { source: 'z', sourceHandle: 'y', target: 'c', targetHandle: 'u' } },
        options,
      ),
    ).toHaveLength(1);
    expect(
      isValidConnection(
        { source: 'z', sourceHandle: 'y', target: 'c', targetHandle: 'u' },
        options.context,
      ),
    ).toBe(false);
    expect(
      isValidConnection(
        { source: 'z', sourceHandle: 'y', target: 'c', targetHandle: 'u' },
        options.context,
        'L1',
      ),
    ).toBe(true);
  });
});

describe('模块矩形：四角恰好落在网格点', () => {
  it('defaultGridLayout / normalizedRect / gridAlignedRect 与 demo-model 的全部 view 节点对齐', () => {
    const viewNodes = demo.view?.nodes ?? [];
    const blockCount = demo.semantic.blocks.length;
    expect(viewNodes).toHaveLength(blockCount);

    const defaults = defaultGridLayout(demo.semantic);
    expect(defaults.size).toBe(blockCount);
    for (const rect of defaults.values()) expectGridAligned(rect);

    for (const node of viewNodes) {
      expectGridAligned(gridAlignedRect({
        x: node.x,
        y: node.y,
        w: node.w ?? DEFAULT_NODE_WIDTH,
        h: node.h ?? DEFAULT_NODE_HEIGHT,
      }));
      expectGridAligned(normalizedRect(node, { x: 0, y: 0, w: GRID_SIZE, h: GRID_SIZE }));
    }

    // selector 派生的画布几何是最终渲染输入，也必须四角对齐
    const canvas = buildCanvasModel(demo.semantic, demo.view, blockRegistry);
    expect(canvas.nodes).toHaveLength(blockCount);
    for (const node of canvas.nodes) {
      expectGridAligned({ x: node.x, y: node.y, w: node.w ?? 0, h: node.h ?? 0 });
    }

    // 非网格输入被强制收敛到网格点（含右下角）
    expect(gridAlignedRect({ x: 41, y: 58, w: 163, h: 83 })).toEqual({ x: 40, y: 60, w: 160, h: 80 });
    expectGridAligned(gridAlignedRect({ x: 137, y: 93, w: 157, h: 77 }));
    expect(quantizeToGrid(41 + 163)).toBe(200);
  });

  it('自定义网格步长同样保证四角对齐', () => {
    for (const grid of [10, 20, 25]) {
      const rects = [...defaultGridLayout(demo.semantic, grid).values()];
      for (const rect of rects) {
        expect(isGridAlignedRect(rect, grid)).toBe(true);
      }
    }
  });
});

describe('端口锚点：x 为 0/w，y 落在 [0,h]', () => {
  it('所有注册表块的锚点同名且位于左右边界', () => {
    const specs = blockRegistry.list();
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      const anchors = portAnchors(spec.ports, DEFAULT_NODE_WIDTH, DEFAULT_NODE_HEIGHT);
      expect(Object.keys(anchors).sort()).toEqual(spec.ports.map((port) => port.name).sort());
      for (const port of spec.ports) {
        const anchor = anchors[port.name];
        expect(anchor.x).toBe(port.direction === 'out' ? DEFAULT_NODE_WIDTH : 0);
        expect(anchor.y).toBeGreaterThanOrEqual(0);
        expect(anchor.y).toBeLessThanOrEqual(DEFAULT_NODE_HEIGHT);
      }
    }
  });

  it('多个同侧端口按 2 个网格单位间隔分布在格点上且不越界', () => {
    const anchors = portAnchors(
      [
        { name: 'a', direction: 'in', type: 'real' },
        { name: 'b', direction: 'in', type: 'real' },
        { name: 'c', direction: 'out', type: 'real' },
      ],
      DEFAULT_NODE_WIDTH,
      DEFAULT_NODE_HEIGHT,
    );
    expect(anchors.a).toEqual({ x: 0, y: 20 });
    expect(anchors.b).toEqual({ x: 0, y: 60 });
    expect(anchors.c).toEqual({ x: DEFAULT_NODE_WIDTH, y: 40 });
    expect(anchors.b.y - anchors.a.y).toBe(2 * GRID_SIZE);
    for (const anchor of Object.values(anchors)) {
      expect(anchor.y % GRID_SIZE).toBe(0);
      expect(anchor.y).toBeGreaterThanOrEqual(0);
      expect(anchor.y).toBeLessThanOrEqual(DEFAULT_NODE_HEIGHT);
    }
  });

  it('多输入多输出端点的 y 全部在格点上，相邻间隔 2 个网格单位（40px）', () => {
    const ports = [
      { name: 'a', direction: 'in' as const, type: 'real' as const },
      { name: 'b', direction: 'in' as const, type: 'real' as const },
      { name: 'c', direction: 'in' as const, type: 'real' as const },
      { name: 's', direction: 'out' as const, type: 'real' as const },
      { name: 'd', direction: 'out' as const, type: 'real' as const },
      { name: 'q', direction: 'out' as const, type: 'real' as const },
    ];
    // 高 120：3 个端口按 40px 间隔居中于 [20, 60, 100]
    const anchors = portAnchors(ports, DEFAULT_NODE_WIDTH, 120);
    expect(['a', 'b', 'c'].map((name) => anchors[name].y)).toEqual([20, 60, 100]);
    expect(['s', 'd', 'q'].map((name) => anchors[name].y)).toEqual([20, 60, 100]);
    for (const anchor of Object.values(anchors)) {
      expect(anchor.y % GRID_SIZE).toBe(0);
      expect(anchor.y).toBeGreaterThanOrEqual(0);
      expect(anchor.y).toBeLessThanOrEqual(120);
    }
    // 默认高 80 的 2 进 2 出：上下间隔均为 40px 且落在格点
    const twoByTwo = portAnchors(ports.slice(0, 2).concat(ports.slice(3, 5)), DEFAULT_NODE_WIDTH, DEFAULT_NODE_HEIGHT);
    expect([twoByTwo.a.y, twoByTwo.b.y]).toEqual([20, 60]);
    expect([twoByTwo.s.y, twoByTwo.d.y]).toEqual([20, 60]);
    expect(twoByTwo.b.y - twoByTwo.a.y).toBe(2 * GRID_SIZE);
    // 3 进/3 出在默认 80 高下贴边但不越界、仍在格点（极端紧凑时放宽间隔）
    const compact = portAnchors(ports, DEFAULT_NODE_WIDTH, DEFAULT_NODE_HEIGHT);
    for (const anchor of Object.values(compact)) {
      expect(anchor.y % GRID_SIZE).toBe(0);
      expect(anchor.y).toBeGreaterThanOrEqual(0);
      expect(anchor.y).toBeLessThanOrEqual(DEFAULT_NODE_HEIGHT);
    }
  });

  it('奇数个网格高度与薄型节点的端口绝对坐标仍在格点上', () => {
    const single = [
      { name: 'in', direction: 'in' as const, type: 'real' as const },
      { name: 'out', direction: 'out' as const, type: 'real' as const },
    ];
    for (const h of [60, 100, 140]) {
      const anchors = portAnchors(single, DEFAULT_NODE_WIDTH, h);
      for (const anchor of Object.values(anchors)) {
        expect(anchor.y % GRID_SIZE).toBe(0);
        expect(anchor.y).toBeGreaterThanOrEqual(0);
        expect(anchor.y).toBeLessThanOrEqual(h);
      }
    }
    // 薄型节点 30 高：顶边 y 带非整格偏移（中心格线 - 15），相对 y=15 后绝对坐标落回格点
    const thin = portAnchors(single, COMPACT_NODE_WIDTH, THIN_NODE_HEIGHT);
    expect(thin.in.y).toBe(15);
    expect(thin.in.y % GRID_SIZE).toBe(15);
    expect((100 - THIN_NODE_HEIGHT / 2 + thin.in.y) % GRID_SIZE).toBe(0);
  });
});

describe('受控画布节点：量化几何 + 注册表端口', () => {
  it('toFlowNodes 的 position/width/height/measured 保持量化，data.ports 来自注册表', () => {
    const canvas = buildCanvasModel(demo.semantic, demo.view, blockRegistry);
    const nodes = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(nodes).toHaveLength(demo.semantic.blocks.length);
    for (const node of nodes) {
      const w = node.width ?? 0;
      const h = node.height ?? 0;
      expectGridAligned({ x: node.position.x, y: node.position.y, w, h });
      expect(node.measured?.width).toBe(w);
      expect(node.measured?.height).toBe(h);
      expect(node.data.width).toBe(w);
      expect(node.data.height).toBe(h);
      const block = demo.semantic.blocks.find((item) => item.id === node.id)!;
      const spec = blockRegistry.get(String(block.type))!;
      const expectedPorts = portsForBlock(spec, block.params ?? {});
      expect(node.data.ports).toEqual(expectedPorts);
      expect(node.data.anchors).toEqual(portAnchors(expectedPorts, w, h));
      expect(node.data.ports.map((port) => port.name)).toEqual(
        canvas.nodes.find((item) => item.id === node.id)!.ports.map((port) => port.name),
      );
    }
    const edges = toFlowEdges(canvas, { nodeIds: [], edgeIds: [] });
    expect(new Set(edges.map((edge) => edge.sourceHandle))).toEqual(
      new Set(demo.semantic.lines.map((line) => line.from.port)),
    );
    // 语义线显式 signal 名（单摆反馈信号 theta）透传到画布边，供路由按信号分组与探针绑定
    const probeLine = demo.semantic.lines.find((line) => line.signal === 'theta')!;
    expect(probeLine.signal).toBe('theta');
    expect(canvas.edges.find((edge) => edge.id === probeLine.id)?.signal).toBe('theta');
    expect(canvas.edges.find((edge) => edge.id === 'L1')?.signal).toBeUndefined();
    // 同信号分支点圆点：默认布局三处 T 形分叉（sin_theta、i_omega 输出、theta 反馈）
    const edgeById = new Map(edges.map((edge) => [edge.id, edge]));
    expect(edgeById.get('L0')!.data!.junctionPoints).toEqual([[220, 240]]);
    expect(edgeById.get('L2')!.data!.junctionPoints).toEqual([[660, 240]]);
    expect(edgeById.get('L3')!.data!.junctionPoints).toEqual([[680, 160]]);
    expect(edgeById.get('L1')!.data!.junctionPoints).toBeUndefined();
    expect(edgeById.get('L4')!.data!.junctionPoints).toBeUndefined();
    expect(edgeById.get('L5')!.data!.junctionPoints).toBeUndefined();
    expect(edgeById.get('L6')!.data!.junctionPoints).toBeUndefined();
    // 自定义边首尾使用与路由同源的精确端口锚点：所有端点/折点落在 20px 网格上
    const probeEdge = edges.find((edge) => edge.id === probeLine.id)!;
    const sourceNode = canvas.nodes.find((node) => node.id === probeLine.from.block)!;
    const targetNode = canvas.nodes.find((node) => node.id === probeLine.to.block)!;
    expect(probeEdge.data!.sourcePoint).toEqual([
      sourceNode.x + (sourceNode.w ?? 0),
      sourceNode.y +
        portAnchors(
          sourceNode.ports,
          sourceNode.w ?? DEFAULT_NODE_WIDTH,
          sourceNode.h ?? DEFAULT_NODE_HEIGHT,
        )[probeLine.from.port]!.y,
    ]);
    expect(probeEdge.data!.targetPoint![0]).toBe(targetNode.x);
    for (const edge of edges) {
      const data = edge.data!;
      for (const point of [data.sourcePoint!, data.targetPoint!, ...data.points]) {
        expect(Math.abs(point[0] % GRID_SIZE)).toBe(0);
        expect(Math.abs(point[1] % GRID_SIZE)).toBe(0);
      }
    }
  });
});

describe('外观结构：矩形、黑三角端口、端口名文字', () => {
  const css = readFileSync(HTML_PATH, 'utf8');
  const source = canvasDrawingSource();

  it('CSS：严格矩形 + 黑色小三角 + 端口名标签样式', () => {
    expect(css).toMatch(/\.ode-block\s*\{[^}]*border-radius:\s*0\s*;/);
    expect(css).toMatch(/\.ode-block\s*\{[^}]*border:\s*1px solid/);
    expect(css).toMatch(/\.ode-port\.ode-port-in[\s\S]*\.ode-port\.ode-port-out\s*\{/);
    expect(css).toMatch(/clip-path:\s*polygon\(0 0,\s*100% 50%,\s*0 100%\)/);
    expect(css).toMatch(/background:\s*#111/);
    expect(css).toMatch(/border-radius:\s*0/);
    expect(css).toMatch(/transform:\s*translate\(-50%,\s*-50%\)/);
    expect(css).toMatch(/\.ode-port-label\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.ode-port-label\s*\{[^}]*transform:\s*translateY\(-50%\)/);
    expect(css).toMatch(/\.ode-port-label-in\s*\{\s*left:\s*6px/);
    expect(css).toMatch(/\.ode-port-label-out\s*\{\s*right:\s*6px/);
    expect(css).not.toMatch(/\.react-flow__handle\s*\{[^}]*border-radius:\s*50%/);
  });

  it('CSS/组件：模块名称在底部、衬线体、小一号字号；选中模块提供缩放控制', () => {
    expect(css).toMatch(/\.ode-block-type\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.ode-block-type\s*\{[^}]*top:\s*50%/);
    expect(source).toContain("className: 'ode-block-type'");
    expect(source).toContain('symbol: flow.symbol ?? flow.typeLabel,');
    expect(source).toContain('const centerSymbol = symbol ?? blockType;');
    expect(source).toContain("className: 'ode-block-detail'");
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*bottom:\s*2px/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*font-family:[^;}]*serif/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*font-size:\s*11px/);
    // 底部名称背景透明且层级低于中心文本，避免 Goto 标签含 g 等下伸字符时被遮挡
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*background:\s*transparent/);
    expect(css).toMatch(/\.ode-block-type\s*\{[^}]*background:\s*transparent/);
    expect(css).toMatch(/\.ode-block-type\s*\{[^}]*z-index:\s*2/);
    expect(source).toMatch(/NodeResizer/);
    expect(source).toMatch(/isVisible:\s*selected === true/);
    expect(source).toMatch(/minWidth:\s*RESIZE_MIN_WIDTH/);
    expect(source).toMatch(
      /minHeight:\s*Math\.max\(\s*resizeBaseHeight,\s*minNodeHeightForPorts\(ports,\s*resizeBaseHeight\),\s*\)/,
    );
    // 默认高度 80 的节点最小高度仍为 80；紧凑 40 / 薄型 30 按自身高度作为下限
    expect(source).toMatch(
      /const resizeBaseHeight = thin\s*\?\s*THIN_NODE_HEIGHT\s*:\s*Math\.min\(RESIZE_MIN_HEIGHT, flow\.height\)/,
    );
    // 薄型（30px）节点缩放下限/上限都锁定为 THIN_NODE_HEIGHT
    expect(source).toContain('maxHeight: THIN_NODE_HEIGHT');
    expect(source).toContain("...(thin ? { 'data-thin': 'true' } : {})");
  });

  it('非法拖动预览：仅本地改节点几何与 dragInvalid 标记，不清空原模型与连线', () => {
    const canvas = buildCanvasModel(demo.semantic, demo.view, blockRegistry);
    const selection = { nodeIds: [], edgeIds: [] };
    const nodes = toFlowNodes(canvas, selection);
    const edges = toFlowEdges(canvas, selection);
    const preview = applyFlowDragPreview(nodes, [{ id: 'sin_th', x: 300, y: 260 }]);
    const target = preview.find((node) => node.id === 'sin_th')!;
    expect(target.position).toEqual({ x: 300, y: 260 });
    expect(target.data.dragInvalid).toBe(true);
    expect(target.data.anchors).toEqual(
      portAnchors(target.data.ports, target.data.width, target.data.height),
    );
    expect(nodes.find((node) => node.id === 'sin_th')!.data.dragInvalid).toBeUndefined();
    expect(toFlowEdges(canvas, selection)).toEqual(edges);
    expect(applyFlowDragPreview(nodes, undefined).every((node) => node.data.dragInvalid === undefined)).toBe(true);
    // 缩放预览同步更新锚点与尺寸
    const resized = applyFlowDragPreview(nodes, [{ id: 'obs_theta', w: 220, h: 120 }]);
    const grown = resized.find((node) => node.id === 'obs_theta')!;
    expect(grown.width).toBe(220);
    expect(grown.height).toBe(120);
    expect(grown.data.anchors).toEqual(portAnchors(grown.data.ports, 220, 120));
    expect(css).toContain('.ode-block-drag-invalid');
    expect(css).toContain('background: rgba(217, 48, 37, .36)');
    expect(css).toContain('pointer-events: none');
    expect(source).toContain("'data-drag-invalid': 'true'");
    // 同信号分支圆点样式与渲染元素
    expect(css).toContain('.ode-edge-junction');
    expect(source).toContain("className: 'ode-edge-junction'");
    expect(source).toContain('JUNCTION_RADIUS');
  });

  it('组件：端口类名/data-port-name/文字全由 flow.ports 派生，锚点 inline top/left 不变', () => {
    expect(source).toMatch(/ode-port ode-port-\$\{isOut \? 'out' : 'in'\}/);
    expect(source).toMatch(/className: `ode-port-label ode-port-label-/);
    expect(source).toMatch(/'data-port-name': port\.name/);
    expect(source).toMatch(/port\.name,\s*\)/);
    expect(source).toMatch(/style: \{ top: anchor\.y, left: anchor\.x \}/);
    expect(source).toMatch(/style: \{ top: anchor\.y, \.\.\.\(isOut/);
    expect(source).toContain('gridAlignedRect');
    // 不得内置端口名清单 / 端口名字面量
    expect(source).not.toMatch(/\[\s*'[udy]',\s*'[udy]'\s*\]/);
    expect(source).toContain('flow.ports');
  });

  it('CSS：匹配项红框与选中蓝框同形态，检查器匹配面板样式齐备', () => {
    expect(css).toMatch(
      /\.react-flow__node\.selected \.ode-block\s*\{\s*outline:\s*2px solid var\(--accent\);\s*outline-offset:\s*2px;\s*\}/,
    );
    expect(css).toMatch(
      /\.react-flow__node \.ode-block\[data-match-highlight="true"\]\s*\{\s*outline:\s*2px solid #d93025;\s*outline-offset:\s*2px;\s*\}/,
    );
    expect(css.indexOf('.react-flow__node.selected .ode-block')).toBeLessThan(
      css.indexOf('[data-match-highlight="true"]'),
    );
    for (const selector of [
      '.match-panel {',
      '.match-panel-title {',
      '.match-panel-empty {',
      '.match-item {',
      '.match-item:hover {',
      '.match-item-scope {',
    ]) {
      expect(css).toContain(selector);
    }
  });
});

/**
 * 复刻 `Background` Lines 变体的 pattern 几何：纯函数，用于断言网格线相位与间距。
 * Lines: patternDimensions = scaledGap，LinePattern 路径 `Mg/2 0 Vg M0 g/2 Hg`，
 * 故竖线在 pattern 局部 x=g/2、横线在 y=g/2。
 */
function backgroundPattern(
  translate: readonly [number, number],
  zoom: number,
  gap: number = GRID_SIZE,
  offset: number = 0,
): { origin: [number, number]; size: [number, number]; transform: [number, number]; line: [number, number] } {
  const scaledGap: [number, number] = [gap * zoom, gap * zoom];
  const scaledOffset: [number, number] = [
    offset * zoom + scaledGap[0] / 2,
    offset * zoom + scaledGap[1] / 2,
  ];
  const transform: [number, number] = [-scaledOffset[0], -scaledOffset[1]];
  const origin: [number, number] = [translate[0] % scaledGap[0], translate[1] % scaledGap[1]];
  return {
    origin,
    size: scaledGap,
    transform,
    // pattern 原点经 patternTransform 平移后，线身再偏移半个 pattern 尺寸
    line: [origin[0] + transform[0] + scaledGap[0] / 2, origin[1] + transform[1] + scaledGap[1] / 2],
  };
}

function congruent(a: number, b: number, modulus: number): boolean {
  const residue = (((a - b) % modulus) + modulus) % modulus;
  return residue < 1e-9 || Math.abs(residue - modulus) < 1e-9;
}

/** RGB 平均值，用于断言网格线颜色足够浅 */
function brightness(hex: string): number {
  return [1, 3, 5].reduce((sum, i) => sum + parseInt(hex.slice(i, i + 2), 16), 0) / 3;
}

describe('浅色网格线：由 viewport 变换驱动，线身穿过实际 flow 网格点', () => {
  const css = readFileSync(HTML_PATH, 'utf8');
  const source = canvasDrawingSource();

  it('结构：使用库的 Background/Lines，参数与 GRID_SIZE 同源且颜色浅', () => {
    expect(source).toMatch(/createElement\(Background,\s*\{/);
    expect(source).toContain('BackgroundVariant.Lines');
    expect(source).not.toContain('BackgroundVariant.Dots');
    expect(source).toMatch(/gap:\s*GRID_SIZE\b/);
    expect(source).toMatch(/offset:\s*0\b/);
    expect(source).toMatch(/lineWidth:\s*1\b/);
    expect(source).not.toMatch(/size:\s*1\b/);
    const color = source.match(/color:\s*'(#[0-9a-fA-F]{6})'/)?.[1] ?? '';
    expect(color).not.toBe('');
    expect(brightness(color)).toBeGreaterThan(brightness('#dbe3f0'));
    expect(source).toMatch(/snapGrid:\s*\[GRID_SIZE,\s*GRID_SIZE\]/);
    expect(source).toMatch(/fitViewOptions: \{ padding: 0\.12, maxZoom: 1 \}/);
    expect(source).toMatch(/const MIN_ZOOM = 0\.5 \/ 3;/);
    expect(source).toMatch(/minZoom: MIN_ZOOM,/);
  });

  it('CSS：固定 CSS 点阵/网格已移除，底色/边框/圆角/overflow 保留', () => {
    expect(css).not.toMatch(/background-image:\s*(?:radial|linear|repeating-linear)-gradient/);
    expect(css).not.toMatch(/background-size:\s*20px/);
    // 仅匹配独立的 .editor-canvas 规则（排除 .canvas-stage > .editor-canvas 等组合选择器）
    const block = css.match(/(?:^|\n)\s*\.editor-canvas\s*\{[^}]*\}/)?.[0] ?? '';
    expect(block).toContain('background: #fbfcff');
    expect(block).toContain('border: 1px solid var(--line)');
    expect(block).toContain('border-radius: 6px');
    expect(block).toContain('overflow: hidden');
  });

  it('对齐公式：offset=0 → scaledOffset=g/2 → 线身与 flow 网格点同余', () => {
    const offset = 0;
    const zooms = [1, 0.788889, 0.5, 1.5];
    const translates: Array<readonly [number, number]> = [
      [0, 0],
      [-31.5556, 182.667],
      [47.3, -205.75],
      [1000.25, -1000.25],
    ];
    for (const zoom of zooms) {
      const g = GRID_SIZE * zoom;
      // patternDimensions = scaledGap，故 scaledOffset = offset*zoom + g/2 = g/2
      expect(offset * zoom + g / 2).toBe(g / 2);
      for (const translate of translates) {
        const pattern = backgroundPattern(translate, zoom);
        // patternTransform = translate(-g/2, -g/2)
        expect(pattern.transform[0]).toBeCloseTo(-g / 2, 12);
        expect(pattern.transform[1]).toBeCloseTo(-g / 2, 12);
        expect(pattern.size).toEqual([g, g]);
        // 线身 = origin - g/2 + g/2 = origin ≡ transform[0..1] (mod g)
        expect(pattern.line[0]).toBeCloseTo(pattern.origin[0], 12);
        expect(pattern.line[1]).toBeCloseTo(pattern.origin[1], 12);
        for (const k of [-7, -3, -1, 0, 1, 2, 7]) {
          // flow 网格点 k*GRID_SIZE 在屏幕上的坐标 = translate + k*GRID_SIZE*zoom
          const gridX = translate[0] + k * GRID_SIZE * zoom;
          const gridY = translate[1] + k * GRID_SIZE * zoom;
          expect(congruent(pattern.line[0], gridX, g)).toBe(true);
          expect(congruent(pattern.line[1], gridY, g)).toBe(true);
        }
      }
      if (zoom !== 1) expect(g).not.toBe(GRID_SIZE);
    }
  });
});

describe('输入输出端口标签文字隐藏', () => {
  const base: ModelDocument = {
    schemaVersion: '0.2',
    id: 'labels',
    name: 'labels',
    semantic: {
      blocks: [
        { id: 'c', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'i', type: 'Integrator', params: { x0: 0 } },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
  };

  it('默认仅 Compute 显示端口标签，其余模块默认隐藏', () => {
    const canvas = buildCanvasModel(base.semantic, undefined, blockRegistry);
    const byId = new Map(canvas.nodes.map((node) => [node.id, node]));
    expect(byId.get('c')!.data?.portLabelsVisible).toBe(true);
    expect(byId.get('i')!.data?.portLabelsVisible).toBe(false);
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(flow.find((node) => node.id === 'c')!.data.portLabelsVisible).toBe(true);
    expect(flow.find((node) => node.id === 'i')!.data.portLabelsVisible).toBe(false);
  });

  it('Subsystem 默认显示端口标签，视图显式隐藏时优先', () => {
    const semantic: ModelDocument['semantic'] = {
      ...base.semantic,
      blocks: [...base.semantic.blocks, { id: 'sub', type: 'Subsystem', params: { definition: 'd' } }],
      subsystems: {
        d: {
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [],
        },
      },
    };
    const canvas = buildCanvasModel(semantic, undefined, blockRegistry);
    expect(canvas.nodes.find((n) => n.id === 'sub')!.data?.portLabelsVisible).toBe(true);
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(flow.find((n) => n.id === 'sub')!.data.portLabelsVisible).toBe(true);

    const hidden = buildCanvasModel(
      semantic,
      { nodes: [{ id: 'sub', x: 40, y: 40, portLabelsVisible: false }], edges: [] },
      blockRegistry,
    );
    expect(hidden.nodes.find((n) => n.id === 'sub')!.data?.portLabelsVisible).toBe(false);
  });

  it('view 节点可显式设置显示/隐藏，覆盖类型默认值', () => {
    const view = {
      nodes: [
        { id: 'c', x: 40, y: 40, portLabelsVisible: false },
        { id: 'i', x: 200, y: 40, portLabelsVisible: true },
      ],
    };
    const canvas = buildCanvasModel(base.semantic, view, blockRegistry);
    const byId = new Map(canvas.nodes.map((node) => [node.id, node]));
    expect(byId.get('c')!.data?.portLabelsVisible).toBe(false);
    expect(byId.get('i')!.data?.portLabelsVisible).toBe(true);
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(flow.find((node) => node.id === 'c')!.data.portLabelsVisible).toBe(false);
    expect(flow.find((node) => node.id === 'i')!.data.portLabelsVisible).toBe(true);
  });

  it('渲染组件按 portLabelsVisible 决定是否输出端口名文字，端口手柄与锚点不变', () => {
    const xyflowSource = canvasDrawingSource();
    expect(xyflowSource).toContain('flow.portLabelsVisible !== false');
    expect(xyflowSource).toContain('...(portLabel ? [portLabel] : [])');
  });
});

describe('多端口节点自动扩大尺寸', () => {
  it('Compute 输入变多时按 40px 间隔自动向上扩高（底边不动），端口在格点且仍可拖动', () => {
    const doc = structuredClone(demo);
    const block = doc.semantic.blocks.find((item) => item.id === 'sin_th')!;
    block.params = { body: 'def f(u, v, w, z):\n    return sin(u)' };
    const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
    const node = canvas.nodes.find((item) => item.id === 'sin_th')!;
    // 4 输入 × 40px = 160 高；原底边 y=280 保持，顶边从 200 上移到 120
    expect(node.h).toBe(160);
    expect(node.y).toBe(120);
    expect(node.y + (node.h ?? 0)).toBe(280);
    const anchors = portAnchors(node.ports, node.w!, node.h!);
    expect(
      node.ports.filter((port) => port.direction === 'in').map((port) => anchors[port.name].y),
    ).toEqual([20, 60, 100, 140]);
    expect(Object.values(anchors).every((anchor) => anchor.y % GRID_SIZE === 0)).toBe(true);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'sin_th', x: 60, y: 120 }])).toBe(true);
  });
});

describe('紧凑节点：Constant / Goto / From / 无输入源 Compute', () => {
  const compactSemantic: ModelDocument['semantic'] = {
    blocks: [
      { id: 'c', type: 'Constant', params: { value: 2.5 } },
      { id: 'g', type: 'Goto', params: { tag: 'A' } },
      { id: 'f', type: 'From', params: { tag: 'A' } },
      { id: 'src', type: 'Compute', params: { body: 'def f():\n    return 1' } },
      { id: 'norm', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      { id: 'integ', type: 'Integrator', params: { x0: 0 } },
    ],
    lines: [],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
  };

  it('默认尺寸派生：无输入源 Compute 120×40，薄型（含 Constant/Signal 读写）120×30，其余块保持 160×80', () => {
    const compact = { w: COMPACT_NODE_WIDTH, h: COMPACT_NODE_HEIGHT };
    const thin = { w: COMPACT_NODE_WIDTH, h: THIN_NODE_HEIGHT };
    expect(compact).toEqual({ w: 120, h: 40 });
    expect(thin).toEqual({ w: 120, h: 30 });
    // 薄型类型（Goto / From / Inport / Outport / Constant / SignalWrite / SignalRead）：高 1.5 格 = 30
    for (const type of [
      'Goto',
      'From',
      'Inport',
      'Outport',
      'Constant',
      'SignalWrite',
      'SignalRead',
    ]) {
      expect(isThinBlockType(type)).toBe(true);
      expect(defaultNodeSize(type, { tag: 'A', name: 'v', value: 1 })).toEqual(thin);
    }
    expect(defaultNodeSize('Compute', { body: 'def f():\n    return 1' })).toEqual(compact);
    // 有输入 Compute、状态块与空 Compute 保持既有默认 160×80
    expect(defaultNodeSize('Compute', { body: 'def f(u):\n    return u' })).toEqual({
      w: DEFAULT_NODE_WIDTH,
      h: DEFAULT_NODE_HEIGHT,
    });
    expect(defaultNodeSize('Compute', {})).toEqual({
      w: DEFAULT_NODE_WIDTH,
      h: DEFAULT_NODE_HEIGHT,
    });
    expect(defaultNodeSize('Integrator', { x0: 0 })).toEqual({
      w: DEFAULT_NODE_WIDTH,
      h: DEFAULT_NODE_HEIGHT,
    });
    expect(defaultNodeSize('Observer', {})).toEqual({
      w: DEFAULT_NODE_WIDTH,
      h: DEFAULT_NODE_HEIGHT,
    });
    // 自定义网格步长仍量化对齐（薄型高度按网格等比 1.5 格）
    for (const grid of [10, 20]) {
      const size = defaultNodeSize('Goto', { tag: 'A' }, grid);
      expect(size.w % grid).toBe(0);
      expect(size.h).toBe(GRID_SIZE * 1.5 * (grid / GRID_SIZE));
    }
    // 显式 view 尺寸优先，不因默认紧凑尺寸被改写；薄型高度固定 30、中心吸附格线
    const view = {
      nodes: [
        { id: 'c', x: 40, y: 40, w: 180, h: 80 },
        { id: 'g', x: 260, y: 40 },
        { id: 'f', x: 460, y: 40, w: 120, h: 40 },
        { id: 'norm', x: 40, y: 200, w: 180, h: 80 },
      ],
    };
    const canvas = buildCanvasModel(compactSemantic, view, blockRegistry);
    const byId = new Map(canvas.nodes.map((node) => [node.id, node]));
    // 普通块显式 view 尺寸优先
    expect(byId.get('norm')).toMatchObject({ w: 180, h: 80 });
    // Constant 为薄型：保留 x/w，高度统一 30；中心 = quantize(40+40) = 80 → y = 65
    expect(byId.get('c')).toMatchObject({ w: 180, h: 30, y: 65 });
    // 薄型：忽略旧 view h=40/缺省 h，统一为 30 高；中心 = quantize(y + h/2) = 60 → y = 45
    expect(byId.get('g')).toMatchObject({ w: 120, h: 30, y: 45 });
    expect(byId.get('f')).toMatchObject({ w: 120, h: 30, y: 45 });
    expect((byId.get('f')!.y + 30 / 2) % GRID_SIZE).toBe(0);
  });

  it('缺 view 时默认布局与画布节点：薄型 120×30 中心落格线、紧凑 120×40 四角对齐、单端口锚点在格线', () => {
    const layout = defaultGridLayout(compactSemantic);
    const expected = new Map([
      ['c', { w: 120, h: 30, thin: true }],
      ['g', { w: 120, h: 30, thin: true }],
      ['f', { w: 120, h: 30, thin: true }],
      ['src', { w: 120, h: 40, thin: false }],
      ['norm', { w: 160, h: 80, thin: false }],
      ['integ', { w: 160, h: 80, thin: false }],
    ]);
    for (const [id, size] of expected) {
      const rect = layout.get(id)!;
      expect(rect.w).toBe(size.w);
      expect(rect.h).toBe(size.h);
      if (size.thin) {
        // 薄型：x/w 对齐网格、高 1.5 格、纵向中心恰在格线上（y 可能 ≡ 5 mod 20）
        expect(rect.x % GRID_SIZE).toBe(0);
        expect(rect.w % GRID_SIZE).toBe(0);
        expect((rect.y + rect.h / 2) % GRID_SIZE).toBe(0);
      } else {
        expectGridAligned(rect);
      }
    }
    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    for (const node of canvas.nodes) {
      const size = expected.get(node.id)!;
      expect({ w: node.w, h: node.h }).toEqual({ w: size.w, h: size.h });
      if (size.thin) {
        expect(node.data?.thin).toBe(true);
        expect((node.y + node.h! / 2) % GRID_SIZE).toBe(0);
        expect(node.x % GRID_SIZE).toBe(0);
      } else {
        expect(node.data?.thin).toBeUndefined();
        expectGridAligned({ x: node.x, y: node.y, w: node.w!, h: node.h! });
      }
      const anchors = portAnchors(node.ports, node.w!, node.h!);
      for (const [name, anchor] of Object.entries(anchors)) {
        if (size.thin) {
          // 薄型单端口相对 y = h/2 = 15，绝对 y 与节点中心重合落在格线上
          expect(anchor.y).toBe(15);
          expect((node.y + anchor.y) % GRID_SIZE).toBe(0);
          expect(node.data?.anchors).toEqual(anchors);
          expect(name.length).toBeGreaterThan(0);
        } else {
          expect(anchor.y % GRID_SIZE).toBe(0);
          expect(anchor.y).toBeGreaterThanOrEqual(0);
          expect(anchor.y).toBeLessThanOrEqual(node.h!);
        }
      }
      if (!size.thin && size.h === COMPACT_NODE_HEIGHT && node.ports.length === 1) {
        // 40px 高单端口：锚点位于节点垂直中心且仍在 20px 格点上（y=20）
        expect(Object.values(anchors)[0].y).toBe(20);
      }
    }
    const compactNode = canvas.nodes.find((node) => node.id === 'c')!;
    expect(compactNode.ports.map((port) => port.name)).toEqual(['y']);
    expect(compactNode.data?.anchors).toEqual(portAnchors(compactNode.ports, 120, 30));
  });

  it('中心符号派生：常量值 / [tag] / 接口端口名，无 detail；源模式与普通块保持既有', () => {
    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    const dataOf = (id: string): Record<string, unknown> =>
      (canvas.nodes.find((node) => node.id === id)!.data ?? {}) as Record<string, unknown>;
    // Constant：数值字符串、不再带 detail 'C'
    expect(dataOf('c').symbol).toBe('2.5');
    expect(dataOf('c').detail).toBeUndefined();
    // Goto / From：显示 [tag]，不再显示类型名与 detail
    expect(dataOf('g').symbol).toBe('[A]');
    expect(dataOf('g').detail).toBeUndefined();
    expect(dataOf('f').symbol).toBe('[A]');
    expect(dataOf('f').detail).toBeUndefined();
    expect(dataOf('src')).toMatchObject({ symbol: '~', detail: '源' });
    expect(dataOf('norm').symbol).toBeUndefined();
    expect(dataOf('norm').detail).toBeUndefined();
    expect(dataOf('norm').typeLabel).toBe('func');
    expect(dataOf('integ').symbol).toBeUndefined();
    expect(dataOf('integ').typeLabel).toBe('∫');

    // 常量值非法时回退 'C'（无 detail）
    const fallbackDoc = structuredClone(compactSemantic);
    fallbackDoc.blocks[0] = { id: 'c', type: 'Constant', params: {} };
    const fallback = buildCanvasModel(fallbackDoc, undefined, blockRegistry);
    const fallbackNode = fallback.nodes.find((node) => node.id === 'c')!;
    expect(fallbackNode.data).toMatchObject({ symbol: 'C' });
    expect((fallbackNode.data ?? {}).detail).toBeUndefined();

    // Goto / From：tag 为空时 symbol 为空串（不设为 undefined，避免回退显示类型名）
    const emptyTagDoc = structuredClone(compactSemantic);
    emptyTagDoc.blocks[1] = { id: 'g', type: 'Goto', params: { tag: '   ' } };
    emptyTagDoc.blocks[2] = { id: 'f', type: 'From', params: {} };
    const emptyTag = buildCanvasModel(emptyTagDoc, undefined, blockRegistry);
    for (const id of ['g', 'f']) {
      const node = emptyTag.nodes.find((item) => item.id === id)!;
      expect(node.data?.symbol).toBe('');
      expect(node.data?.detail).toBeUndefined();
    }

    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    const flowOf = (id: string): Record<string, unknown> =>
      flow.find((node) => node.id === id)!.data as unknown as Record<string, unknown>;
    expect(flowOf('c')).toMatchObject({ symbol: '2.5', width: 120, height: 30, thin: true });
    expect(flowOf('c').detail).toBeUndefined();
    expect(flowOf('g')).toMatchObject({ symbol: '[A]', width: 120, height: 30, thin: true });
    expect(flowOf('g').detail).toBeUndefined();
    expect(flowOf('f')).toMatchObject({ symbol: '[A]', width: 120, height: 30, thin: true });
    expect(flowOf('src')).toMatchObject({ symbol: '~', detail: '源', width: 120, height: 40 });
    expect(flowOf('norm')).toMatchObject({ typeLabel: 'func', width: 160, height: 80 });
    // 空串 symbol 经过 toFlowNodes 仍被保留（?? 不会回退）
    const emptyFlow = toFlowNodes(emptyTag, { nodeIds: [], edgeIds: [] });
    expect(emptyFlow.find((node) => node.id === 'g')!.data.symbol).toBe('');
  });

  it('薄型节点（Inport / Outport / Goto / From）：30 高、中心格线、中心显示接口端口名', () => {
    const thinSemantic: ModelDocument['semantic'] = {
      blocks: [
        { id: 'i1', type: 'Inport', params: { name: '  in1  ' } },
        { id: 'o1', type: 'Outport', params: { name: 'y' } },
        { id: 'g', type: 'Goto', params: { tag: 'A' } },
        { id: 'f', type: 'From', params: { tag: 'A' } },
        { id: 'i2', type: 'Inport', params: {} },
        { id: 'o2', type: 'Outport', params: { name: '   ' } },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    };
    const layout = defaultGridLayout(thinSemantic);
    for (const id of ['i1', 'o1', 'g', 'f', 'i2', 'o2']) {
      const rect = layout.get(id)!;
      expect(rect.w).toBe(120);
      expect(rect.h).toBe(THIN_NODE_HEIGHT);
      expect(rect.x % GRID_SIZE).toBe(0);
      expect((rect.y + rect.h / 2) % GRID_SIZE).toBe(0);
    }
    const canvas = buildCanvasModel(thinSemantic, undefined, blockRegistry);
    const dataOf = (id: string): Record<string, unknown> =>
      (canvas.nodes.find((node) => node.id === id)!.data ?? {}) as Record<string, unknown>;
    expect(dataOf('i1')).toMatchObject({ symbol: 'in1', thin: true });
    expect(dataOf('i1').detail).toBeUndefined();
    expect(dataOf('o1')).toMatchObject({ symbol: 'y', thin: true });
    expect(dataOf('o1').detail).toBeUndefined();
    expect(dataOf('g').symbol).toBe('[A]');
    expect(dataOf('f').symbol).toBe('[A]');
    // 空接口名 symbol 为空串（不回退为类型名）
    expect(dataOf('i2').symbol).toBe('');
    expect(dataOf('o2').symbol).toBe('');
    expect(dataOf('i2').detail).toBeUndefined();

    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    for (const id of ['i1', 'o1', 'g', 'f', 'i2', 'o2']) {
      const node = flow.find((item) => item.id === id)!;
      expect(node.height).toBe(THIN_NODE_HEIGHT);
      expect(node.width).toBe(120);
      // 不能用 gridAlignedRect：y 可以 ≡ 5 mod 20，但纵向中心必须落格线
      expect((node.position.y + node.height! / 2) % GRID_SIZE).toBe(0);
      expect(node.data.thin).toBe(true);
      expect(node.data.anchors).toEqual(portAnchors(node.data.ports, 120, THIN_NODE_HEIGHT));
      for (const anchor of Object.values(node.data.anchors)) expect(anchor.y).toBe(15);
    }
    expect(flow.find((node) => node.id === 'i1')!.data.symbol).toBe('in1');
    expect(flow.find((node) => node.id === 'o1')!.data.symbol).toBe('y');
  });

  it('钢笔形标签：Goto 左尖 / From 右尖五边形，SVG polygon 填充描边，容器透明去边框', () => {
    const css = readFileSync(HTML_PATH, 'utf8');
    const source = canvasDrawingSource();
    // 顶点公式：h=30 → 尖角偏移 15
    expect(thinShapePoints('Goto', 120, 30)).toBe('15,0 120,0 120,30 15,30 0,15');
    expect(thinShapePoints('From', 120, 30)).toBe('0,0 105,0 120,15 105,30 0,30');
    expect(thinShapePoints('Inport', 120, 30)).toBeUndefined();
    expect(thinShapePoints('Constant', 120, 40)).toBeUndefined();
    // 组件：内联 SVG polygon，viewBox 铺满节点，绝对定位不拦截指针
    expect(source).toContain("className: 'ode-node-shape'");
    expect(source).toMatch(/viewBox: `0 0 \$\{width\} \$\{height\}`/);
    expect(source).toContain('fill: colors.background');
    expect(source).toContain('stroke: colors.border');
    expect(source).toContain('strokeWidth: 1');
    expect(source).toContain("'aria-hidden': 'true'");
    // CSS：SVG 绝对定位铺满、pointer-events none；Goto/From 容器背景透明、无矩形边框
    expect(css).toMatch(/\.ode-node-shape\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.ode-node-shape\s*\{[^}]*pointer-events:\s*none/);
    expect(css).toMatch(/\.ode-node-shape\s*\{[^}]*z-index:\s*0/);
    expect(css).toMatch(
      /\.ode-block\[data-block-type="Goto"\],\s*\.ode-block\[data-block-type="From"\]\s*\{[^}]*background:\s*transparent/,
    );
    expect(css).toMatch(
      /\.ode-block\[data-block-type="Goto"\],\s*\.ode-block\[data-block-type="From"\]\s*\{[^}]*border:\s*0/,
    );
    expect(css).not.toMatch(/\.ode-block\[data-block-type="Goto"\]\s*\{[^}]*border-color/);
    // Inport / Outport 保持圆角矩形与既有配色
    expect(css).toMatch(/\.ode-block\[data-block-type="Inport"\]\s*\{[^}]*background:\s*#e6fcf5/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Inport"\]\s*\{[^}]*border-radius:\s*8px/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Outport"\]\s*\{[^}]*background:\s*#fff0f6/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Outport"\]\s*\{[^}]*border-radius:\s*8px/);
  });

  it('紧凑/薄型排版：40px 紧凑与 30px 薄型使用独立 CSS 作用域；拖拽预览与放置判定遵守薄型规则', () => {
    const css = readFileSync(HTML_PATH, 'utf8');
    const source = canvasDrawingSource();
    expect(css).toMatch(/\.ode-block\[data-compact="true"\]\s+\.ode-block-type\s*\{[^}]*font-size:\s*13px/);
    expect(css).toMatch(/\.ode-block\[data-compact="true"\]\s+\.ode-block-label\s*\{[^}]*opacity:/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Constant"\]\s*\{/);
    // 薄型紧凑排版：中心约 11px、底部名称约 8px，位于 compact 规则之后覆盖
    expect(css).toMatch(/\.ode-block\[data-thin="true"\]\s+\.ode-block-type\s*\{[^}]*font-size:\s*11px/);
    expect(css).toMatch(/\.ode-block\[data-thin="true"\]\s+\.ode-block-label\s*\{[^}]*font-size:\s*8px/);
    // 中心 [tag] 的下伸字符（如 g）不被 line-height:1 行盒垂直裁掉，同时保留水平省略
    expect(css).toMatch(/\.ode-block\[data-compact="true"\]\s+\.ode-block-type\s*\{[^}]*overflow:\s*clip;\s*overflow-clip-margin:\s*4px;\s*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.ode-block\[data-thin="true"\]\s+\.ode-block-type\s*\{[^}]*overflow:\s*clip;\s*overflow-clip-margin:\s*4px;\s*text-overflow:\s*ellipsis/);
    expect(css.indexOf('[data-thin="true"] .ode-block-type')).toBeGreaterThan(
      css.indexOf('[data-compact="true"] .ode-block-type'),
    );
    expect(css).toMatch(/\.ode-block\[data-block-type="Goto"\]\[data-thin="true"\]\s+\.ode-block-type/);
    expect(css).toMatch(/\.ode-block\[data-block-type="From"\]\[data-thin="true"\]\s+\.ode-block-type/);
    expect(source).toContain('const thin = flow.thin === true || isThinBlockType(flow.blockType);');
    expect(source).toContain('const compact = thin || flow.height <= COMPACT_NODE_HEIGHT;');
    expect(source).toContain("...(compact ? { 'data-compact': 'true' } : {})");
    expect(source).toContain("...(thin ? { 'data-thin': 'true' } : {})");
    expect(source).toContain("className: 'ode-block-detail'");
    expect(source).toContain('const centerSymbol = symbol ?? blockType;');

    // 拖拽预览：无输入源 Compute（40 高）保持紧凑高度；Constant / Goto（30 高薄型）保持 30 高且中心吸附格线
    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    const nodes = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    const compact = nodes.find((node) => node.id === 'src')!;
    expect(compact.height).toBe(40);
    const moved = applyFlowDragPreview(nodes, [{ id: 'src', x: 200, y: 100 }]).find(
      (node) => node.id === 'src',
    )!;
    expect(moved.position).toEqual({ x: 200, y: 100 });
    // 移动紧凑节点不应被抬回 80 高
    expect(moved.height).toBe(COMPACT_NODE_HEIGHT);
    expect(moved.width).toBe(COMPACT_NODE_WIDTH);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'src', x: 200, y: 100 }])).toBe(true);

    const constant = nodes.find((node) => node.id === 'c')!;
    expect(constant.height).toBe(THIN_NODE_HEIGHT);
    expect(constant.data.thin).toBe(true);
    expect((constant.position.y + constant.height! / 2) % GRID_SIZE).toBe(0);
    const nodeSource = canvasDrawingSource();
    expect(nodeSource).toContain('resolveNodeAppearance(blockType, appearance)');
    expect(nodeSource).toContain('backgroundColor: colors.background');
    expect(nodeSource).toContain('borderColor: colors.border');

    const goto = nodes.find((node) => node.id === 'g')!;
    expect(goto.height).toBe(THIN_NODE_HEIGHT);
    expect((goto.position.y + goto.height! / 2) % GRID_SIZE).toBe(0);
    const thinMoved = applyFlowDragPreview(nodes, [{ id: 'g', x: 300, y: 80, h: 90 }]).find(
      (node) => node.id === 'g',
    )!;
    expect(thinMoved.width).toBe(120);
    // 高度锁定 30（忽略 patch.h），y 以纵向中心吸附格线：center=quantize(80+15)=100 → y=85
    expect(thinMoved.height).toBe(THIN_NODE_HEIGHT);
    expect(thinMoved.position.x).toBe(300);
    expect(thinMoved.position.y).toBe(85);
    expect((thinMoved.position.y + thinMoved.height! / 2) % GRID_SIZE).toBe(0);
    expect(thinMoved.data.anchors).toEqual(portAnchors(thinMoved.data.ports, 120, THIN_NODE_HEIGHT));

    // thinNodeRect 纯函数语义：x/w 网格对齐、高 30、纵向中心吸附格线
    expect(thinNodeRect({ x: 41, y: 58, w: 163, h: 80 })).toEqual({ x: 40, y: 85, w: 160, h: 30 });
    expect(thinNodeRect({ x: 41, y: 58, w: 163, h: 80 }).y % GRID_SIZE).toBe(5);
  });

  it('放置判定：薄型节点几乎贴合可行（额外间距 0），普通节点之间仍保持一格净距', () => {
    const pairDoc: ModelDocument['semantic'] = {
      blocks: [
        { id: 'a', type: 'Integrator', params: { x0: 0 } },
        { id: 'b', type: 'Integrator', params: { x0: 0 } },
        { id: 'g', type: 'Goto', params: { tag: 'A' } },
        { id: 'f', type: 'From', params: { tag: 'A' } },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    };
    const view = {
      nodes: [
        { id: 'a', x: 40, y: 40 },
        { id: 'b', x: 400, y: 40 },
        { id: 'g', x: 40, y: 200 },
        { id: 'f', x: 400, y: 200 },
      ],
    };
    const canvas = buildCanvasModel(pairDoc, view, blockRegistry);
    // 普通节点 a（x=40..200）：b 移到 x=200 时净距不足一格 → 不可行；x=220 → 恰好一格净距可行
    expect(isCanvasMoveFeasible(canvas, [{ id: 'b', x: 200, y: 40 }])).toBe(false);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'b', x: 220, y: 40 }])).toBe(true);
    // 薄型之间（同一行 y=200，中心 220）：From 移到 x=160 与 Goto 右边界恰好贴合（gap=0）→ 可行；重叠则不可行
    expect(isCanvasMoveFeasible(canvas, [{ id: 'f', x: 160, y: 200 }])).toBe(true);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'f', x: 140, y: 200 }])).toBe(false);
    // 薄型与普通节点：g 移到 x=200 贴住 a 右边界（y 中心 60，在 a 的 40..120 内）→ 可行；x=180 重叠 → 不可行
    expect(isCanvasMoveFeasible(canvas, [{ id: 'g', x: 200, y: 40 }])).toBe(true);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'g', x: 180, y: 40 }])).toBe(false);
  });
});

describe('Signal Write / Signal Read：薄型双线矩形 + 居中显示变量标识符', () => {
  const doc: ModelDocument = {
    schemaVersion: '0.2',
    id: 'm',
    name: 'signal-store-style',
    semantic: {
      blocks: [
        { id: 'w', type: 'SignalWrite', params: { name: 'v_ctrl' } },
        { id: 'r', type: 'SignalRead', params: { name: '  v_ctrl  ' } },
        { id: 'r0', type: 'SignalRead', params: {} },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    },
  };

  it('默认 120×30 薄型、纵向中心落格线；中心显示变量标识符（空时为空串不回退类型名）', () => {
    const layout = defaultGridLayout(doc.semantic);
    for (const id of ['w', 'r', 'r0']) {
      const rect = layout.get(id)!;
      expect(rect.w).toBe(120);
      expect(rect.h).toBe(THIN_NODE_HEIGHT);
      expect(rect.x % GRID_SIZE).toBe(0);
      expect((rect.y + rect.h / 2) % GRID_SIZE).toBe(0);
    }
    const canvas = buildCanvasModel(doc.semantic, undefined, blockRegistry);
    const dataOf = (id: string): Record<string, unknown> =>
      (canvas.nodes.find((node) => node.id === id)!.data ?? {}) as Record<string, unknown>;
    expect(dataOf('w')).toMatchObject({ symbol: 'v_ctrl', thin: true });
    expect(dataOf('r')).toMatchObject({ symbol: 'v_ctrl', thin: true });
    expect(dataOf('r0').symbol).toBe('');
    expect(dataOf('r0').detail).toBeUndefined();
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    for (const id of ['w', 'r', 'r0']) {
      const node = flow.find((item) => item.id === id)!;
      expect(node.height).toBe(THIN_NODE_HEIGHT);
      expect(node.width).toBe(120);
      expect(node.data.thin).toBe(true);
      expect((node.position.y + node.height! / 2) % GRID_SIZE).toBe(0);
    }
    expect(flow.find((node) => node.id === 'w')!.data.symbol).toBe('v_ctrl');
  });

  it('双线边框 CSS 与按块类型默认配色；自定义颜色经 view 透传到画布节点', () => {
    const css = readFileSync(HTML_PATH, 'utf8');
    // 双线边框由内缩伪元素绘制、模块盒 border 为 0，端口锚点/标签不被边框挤偏
    expect(css).toMatch(
      /\.ode-block\[data-block-type="SignalWrite"\],\s*\.ode-block\[data-block-type="SignalRead"\]\s*\{\s*border:\s*0;\s*\}/,
    );
    expect(css).toMatch(
      /\.ode-block\[data-block-type="SignalWrite"\]::before,\s*\.ode-block\[data-block-type="SignalRead"\]::before\s*\{[^}]*border:\s*3px\s+double/,
    );
    expect(css).toMatch(/\.ode-block\[data-block-type="SignalWrite"\]\s*\{[^}]*background:\s*#e8f5e9/);
    expect(css).toMatch(/\.ode-block\[data-block-type="SignalRead"\]\s*\{[^}]*background:\s*#e3f2fd/);
    const view = {
      nodes: [
        { id: 'w', x: 40, y: 40, appearance: { background: '#112233', border: '#445566' } },
        { id: 'r', x: 240, y: 40 },
      ],
    };
    const canvas = buildCanvasModel(doc.semantic, view, blockRegistry);
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(flow.find((node) => node.id === 'w')!.data.appearance).toEqual({
      background: '#112233',
      border: '#445566',
    });
    expect(flow.find((node) => node.id === 'r')!.data.appearance).toBeUndefined();
  });
});

describe('模块外观颜色', () => {
  it('默认配色由块类型决定，自定义颜色覆盖缺省字段并规范化校验', () => {
    expect(defaultNodeAppearance('Integrator')).toEqual({
      background: '#eaf3ff',
      border: '#4b83d6',
      text: '#24324c',
    });
    expect(defaultNodeAppearance('Constant')).toEqual({
      background: '#fff9db',
      border: '#d4a72c',
      text: '#24324c',
    });
    expect(defaultNodeAppearance('SignalWrite').background).toBe('#e8f5e9');
    expect(defaultNodeAppearance('SignalRead').background).toBe('#e3f2fd');
    expect(defaultNodeAppearance('UnknownType').background).toBe('#ffffff');
    expect(resolveNodeAppearance('Integrator', { background: '#112233', text: '#aabbcc' })).toEqual({
      background: '#112233',
      border: '#4b83d6',
      text: '#aabbcc',
    });
    expect(normalizeNodeColor('#ABC')).toBe('#aabbcc');
    expect(normalizeNodeColor('red')).toBeUndefined();
    expect(sanitizeNodeAppearance({ background: '#FF0000', border: 'bad', text: 3 })).toEqual({
      background: '#ff0000',
    });
    expect(sanitizeNodeAppearance({})).toBeUndefined();
    expect(sanitizeNodeAppearance(null)).toBeUndefined();
  });

  it('自定义颜色写入 view 后经 selector 与 toFlowNodes 透传，非法颜色被忽略', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'm',
      name: 'appearance',
      semantic: {
        blocks: [{ id: 'i', type: 'Integrator', params: { x0: 0 } }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      },
      view: {
        nodes: [{ id: 'i', x: 40, y: 40, appearance: { background: '#ABCDEF', text: '#123456' } }],
      },
    };
    const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
    const node = canvas.nodes.find((item) => item.id === 'i')!;
    expect(node.data?.appearance).toEqual({ background: '#abcdef', text: '#123456' });
    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(flow[0].data.appearance).toEqual({ background: '#abcdef', text: '#123456' });
    const source = canvasDrawingSource();
    expect(source).toContain('backgroundColor: colors.background');
    expect(source).toContain('borderColor: colors.border');
    expect(source).toContain('color: colors.text');
  });

  it('func 检查器代码框自动换行、默认撑满剩余高度、仅纵向拖动且左侧行号与文本行高一致', () => {
    const html = readFileSync(HTML_PATH, 'utf8');
    const bodyInput = html.match(/\.inspector-host \[data-testid="body-input"\] \{([^}]*)\}/)?.[1] ?? '';
    expect(bodyInput).toContain('resize: vertical');
    expect(bodyInput).not.toMatch(/resize:\s*(both|horizontal|none)/);
    expect(bodyInput).toContain('white-space: pre-wrap');
    expect(bodyInput).toContain('overflow-wrap: break-word');
    expect(bodyInput).toContain('flex: 1 1 auto');
    expect(bodyInput).not.toContain('max-height:');
    expect(bodyInput).toContain('font: 12px\/18px');
    const nativeHost = html.match(/\.inspector-host \.inspector-native-host \{([^}]*)\}/)?.[1] ?? '';
    expect(nativeHost).toContain('flex: 1 1 auto');
    expect(nativeHost).toContain('min-height: 0');
    expect(nativeHost).toContain('display: flex');
    const codeWrap = html.match(/\.inspector-host \.body-code-wrap \{([^}]*)\}/)?.[1] ?? '';
    expect(codeWrap).toContain('flex: 1 1 auto');
    expect(html).toContain('.inspector-host .body-line-measure {');
    const gutter = html.match(/\.inspector-host \.body-line-numbers \{([^}]*)\}/)?.[1] ?? '';
    expect(gutter).toContain('position: absolute');
    expect(gutter).toContain('overflow: hidden');
    expect(gutter).toContain('font: 12px\/18px');
    expect(html).toContain('.inspector-host .body-line-numbers-inner > div { height: 18px; line-height: 18px; }');
  });
});

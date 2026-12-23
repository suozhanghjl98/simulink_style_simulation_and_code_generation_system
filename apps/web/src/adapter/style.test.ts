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
  defaultGridLayout,
  defaultNodeSize,
  gridAlignedRect,
  isGridAlignedRect,
  normalizedRect,
  portAnchors,
  quantizeToGrid,
} from './geometry';
import type { Rect } from './geometry';
import { buildCanvasModel } from './selector';
import { isValidConnection } from './events';
import { applyFlowDragPreview, isCanvasMoveFeasible, toFlowEdges, toFlowNodes } from './xyflow';

const DEMO_PATH = fileURLToPath(new URL('../../../../examples/demo-model.json', import.meta.url));
const HTML_PATH = fileURLToPath(new URL('../../index.html', import.meta.url));
const XYFLOW_PATH = fileURLToPath(new URL('./xyflow.ts', import.meta.url));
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
  const source = readFileSync(XYFLOW_PATH, 'utf8');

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
    expect(source).toContain(
      'const centerSymbol = flow.symbol ?? flow.typeLabel ?? flow.blockType;',
    );
    expect(source).toContain("className: 'ode-block-detail'");
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*bottom:\s*2px/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*font-family:[^;}]*serif/);
    expect(css).toMatch(/\.ode-block-label\s*\{[^}]*font-size:\s*11px/);
    expect(source).toMatch(/NodeResizer/);
    expect(source).toMatch(/isVisible:\s*selected === true/);
    expect(source).toMatch(/minWidth:\s*RESIZE_MIN_WIDTH/);
    // 默认高度 80 的节点最小高度仍为 80；高度 40 的紧凑节点允许保持 2 格高度
    expect(source).toMatch(
      /minHeight:\s*Math\.max\(\s*resizeBaseHeight,\s*minNodeHeightForPorts\(ports,\s*resizeBaseHeight\),\s*\)/,
    );
    expect(source).toMatch(/const resizeBaseHeight = Math\.min\(RESIZE_MIN_HEIGHT, flow\.height\)/);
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
    expect(source).toMatch(/className: `ode-port ode-port-/);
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
  const source = readFileSync(XYFLOW_PATH, 'utf8');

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
  });

  it('CSS：固定 CSS 点阵/网格已移除，底色/边框/圆角/overflow 保留', () => {
    expect(css).not.toMatch(/background-image:\s*(?:radial|linear|repeating-linear)-gradient/);
    expect(css).not.toMatch(/background-size:\s*20px/);
    const block = css.match(/\.editor-canvas\s*\{[^}]*\}/)?.[0] ?? '';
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
    const xyflowSource = readFileSync(XYFLOW_PATH, 'utf8');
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

  it('默认尺寸派生：常量/别名/无输入源为 120×40，其余块保持 160×80', () => {
    const compact = { w: COMPACT_NODE_WIDTH, h: COMPACT_NODE_HEIGHT };
    expect(compact).toEqual({ w: 120, h: 40 });
    expect(defaultNodeSize('Constant', { value: 1 })).toEqual(compact);
    expect(defaultNodeSize('Goto', { tag: 'A' })).toEqual(compact);
    expect(defaultNodeSize('From', { tag: 'A' })).toEqual(compact);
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
    // 自定义网格步长仍量化对齐
    for (const grid of [10, 20]) {
      const size = defaultNodeSize('Goto', { tag: 'A' }, grid);
      expect(size.w % grid).toBe(0);
      expect(size.h % grid).toBe(0);
    }
    // 显式 view 尺寸优先，不因默认紧凑尺寸被改写
    const view = {
      nodes: [
        { id: 'c', x: 40, y: 40, w: 180, h: 80 },
        { id: 'g', x: 260, y: 40 },
      ],
    };
    const canvas = buildCanvasModel(compactSemantic, view, blockRegistry);
    const byId = new Map(canvas.nodes.map((node) => [node.id, node]));
    expect(byId.get('c')).toMatchObject({ w: 180, h: 80 });
    expect(byId.get('g')).toMatchObject({ w: 120, h: 40 });
  });

  it('缺 view 时默认布局与画布节点：120×40、四角对齐网格、单端口锚点仍落在格点', () => {
    const layout = defaultGridLayout(compactSemantic);
    const expected = new Map([
      ['c', { w: 120, h: 40 }],
      ['g', { w: 120, h: 40 }],
      ['f', { w: 120, h: 40 }],
      ['src', { w: 120, h: 40 }],
      ['norm', { w: 160, h: 80 }],
      ['integ', { w: 160, h: 80 }],
    ]);
    for (const [id, size] of expected) {
      const rect = layout.get(id)!;
      expect(rect.w).toBe(size.w);
      expect(rect.h).toBe(size.h);
      expectGridAligned(rect);
    }
    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    for (const node of canvas.nodes) {
      expectGridAligned({ x: node.x, y: node.y, w: node.w!, h: node.h! });
      const size = expected.get(node.id)!;
      expect({ w: node.w, h: node.h }).toEqual(size);
      const anchors = portAnchors(node.ports, node.w!, node.h!);
      for (const anchor of Object.values(anchors)) {
        expect(anchor.y % GRID_SIZE).toBe(0);
        expect(anchor.y).toBeGreaterThanOrEqual(0);
        expect(anchor.y).toBeLessThanOrEqual(node.h!);
      }
      if (size.h === COMPACT_NODE_HEIGHT && node.ports.length === 1) {
        // 40px 高单端口：锚点位于节点垂直中心且仍在 20px 格点上（y=20）
        expect(Object.values(anchors)[0].y).toBe(20);
      }
    }
    const compactNode = canvas.nodes.find((node) => node.id === 'c')!;
    expect(compactNode.ports.map((port) => port.name)).toEqual(['y']);
    expect(compactNode.data?.anchors).toEqual(portAnchors(compactNode.ports, 120, 40));
  });

  it('中心符号派生：常量值/别名 tag/源模式，普通 Compute 保持原有 typeLabel', () => {
    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    const dataOf = (id: string): Record<string, unknown> =>
      (canvas.nodes.find((node) => node.id === id)!.data ?? {}) as Record<string, unknown>;
    expect(dataOf('c')).toMatchObject({ symbol: '2.5', detail: 'C' });
    expect(dataOf('g')).toMatchObject({ symbol: 'Goto', detail: '[A]' });
    expect(dataOf('f')).toMatchObject({ symbol: 'From', detail: '[A]' });
    expect(dataOf('src')).toMatchObject({ symbol: '~', detail: '源' });
    expect(dataOf('norm').symbol).toBeUndefined();
    expect(dataOf('norm').detail).toBeUndefined();
    expect(dataOf('norm').typeLabel).toBe('func');
    expect(dataOf('integ').symbol).toBeUndefined();
    expect(dataOf('integ').typeLabel).toBe('∫');

    // 常量值非法时回退 'C'
    const fallbackDoc = structuredClone(compactSemantic);
    fallbackDoc.blocks[0] = { id: 'c', type: 'Constant', params: {} };
    const fallback = buildCanvasModel(fallbackDoc, undefined, blockRegistry);
    const fallbackNode = fallback.nodes.find((node) => node.id === 'c')!;
    expect(fallbackNode.data).toMatchObject({ symbol: 'C' });
    expect((fallbackNode.data ?? {}).detail).toBeUndefined();

    const flow = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    const flowOf = (id: string): Record<string, unknown> =>
      flow.find((node) => node.id === id)!.data as unknown as Record<string, unknown>;
    expect(flowOf('c')).toMatchObject({ symbol: '2.5', detail: 'C', width: 120, height: 40 });
    expect(flowOf('g')).toMatchObject({ symbol: 'Goto', detail: '[A]', width: 120, height: 40 });
    expect(flowOf('src')).toMatchObject({ symbol: '~', detail: '源', width: 120, height: 40 });
    expect(flowOf('norm')).toMatchObject({ typeLabel: 'func', width: 160, height: 80 });
  });

  it('紧凑排版：40px 节点使用独立 CSS 作用域，不改变 80px 节点样式；拖拽预览保持 40 高', () => {
    const css = readFileSync(HTML_PATH, 'utf8');
    expect(css).toMatch(/\.ode-block\[data-compact="true"\]\s+\.ode-block-type\s*\{[^}]*font-size:\s*13px/);
    expect(css).toMatch(/\.ode-block\[data-compact="true"\]\s+\.ode-block-label\s*\{[^}]*opacity:/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Constant"\]\s*\{/);
    expect(css).toMatch(/\.ode-block\[data-block-type="Goto"\]\s*\{/);
    expect(css).toMatch(/\.ode-block\[data-block-type="From"\]\s*\{/);
    const source = readFileSync(XYFLOW_PATH, 'utf8');
    expect(source).toContain('const compact = flow.height <= COMPACT_NODE_HEIGHT;');
    expect(source).toContain("...(compact ? { 'data-compact': 'true' } : {})");
    expect(source).toContain("className: 'ode-block-detail'");
    expect(source).toContain('const centerSymbol = flow.symbol ?? flow.typeLabel ?? flow.blockType;');

    const canvas = buildCanvasModel(compactSemantic, undefined, blockRegistry);
    const nodes = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    const compact = nodes.find((node) => node.id === 'c')!;
    expect(compact.height).toBe(40);
    const moved = applyFlowDragPreview(nodes, [{ id: 'c', x: 200, y: 100 }]).find(
      (node) => node.id === 'c',
    )!;
    expect(moved.position).toEqual({ x: 200, y: 100 });
    // 移动紧凑节点不应被抬回 80 高
    expect(moved.height).toBe(COMPACT_NODE_HEIGHT);
    expect(moved.width).toBe(COMPACT_NODE_WIDTH);
    expect(isCanvasMoveFeasible(canvas, [{ id: 'c', x: 200, y: 100 }])).toBe(true);
  });
});

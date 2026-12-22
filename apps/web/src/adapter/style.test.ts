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
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  defaultGridLayout,
  gridAlignedRect,
  isGridAlignedRect,
  normalizedRect,
  portAnchors,
  quantizeToGrid,
} from './geometry';
import type { Rect } from './geometry';
import { buildCanvasModel } from './selector';
import { toFlowEdges, toFlowNodes } from './xyflow';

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

describe('模块矩形：四角恰好落在网格点', () => {
  it('defaultGridLayout / normalizedRect / gridAlignedRect 与 demo-model 的 6 个 view 节点全部对齐', () => {
    const viewNodes = demo.view?.nodes ?? [];
    expect(viewNodes).toHaveLength(6);

    const defaults = defaultGridLayout(demo.semantic);
    expect(defaults.size).toBe(demo.semantic.blocks.length);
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
    expect(canvas.nodes).toHaveLength(6);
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

  it('多个同侧端口纵向均分且不越界', () => {
    const anchors = portAnchors(
      [
        { name: 'a', direction: 'in', type: 'real' },
        { name: 'b', direction: 'in', type: 'real' },
        { name: 'c', direction: 'out', type: 'real' },
      ],
      DEFAULT_NODE_WIDTH,
      DEFAULT_NODE_HEIGHT,
    );
    expect(anchors.a).toEqual({ x: 0, y: 27 });
    expect(anchors.b).toEqual({ x: 0, y: 53 });
    expect(anchors.c).toEqual({ x: DEFAULT_NODE_WIDTH, y: 40 });
    for (const anchor of Object.values(anchors)) {
      expect(anchor.y).toBeGreaterThanOrEqual(0);
      expect(anchor.y).toBeLessThanOrEqual(DEFAULT_NODE_HEIGHT);
    }
  });
});

describe('受控画布节点：量化几何 + 注册表端口', () => {
  it('toFlowNodes 的 position/width/height/measured 保持量化，data.ports 来自注册表', () => {
    const canvas = buildCanvasModel(demo.semantic, demo.view, blockRegistry);
    const nodes = toFlowNodes(canvas, { nodeIds: [], edgeIds: [] });
    expect(nodes).toHaveLength(6);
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
      expect(node.data.ports).toEqual(spec.ports);
      expect(node.data.anchors).toEqual(portAnchors(spec.ports, w, h));
      expect(node.data.ports.map((port) => port.name)).toEqual(
        canvas.nodes.find((item) => item.id === node.id)!.ports.map((port) => port.name),
      );
    }
    const edges = toFlowEdges(canvas, { nodeIds: [], edgeIds: [] });
    expect(new Set(edges.map((edge) => edge.sourceHandle))).toEqual(
      new Set(demo.semantic.lines.map((line) => line.from.port)),
    );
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

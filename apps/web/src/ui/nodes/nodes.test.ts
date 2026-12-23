// @vitest-environment jsdom
/** T19 自定义节点：端口由 BlockSpec.ports 派生、拖入 mock 画布、渲染快照。 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { BlockSpec, PortSpec } from '@ode/contracts';
import {
  BLOCK_SPEC_LIST,
  blockRegistry,
  createBlockRegistry,
} from '../../../../../packages/blockspecs/src/index';
import { canvasPortsMatchSpec } from '../palette/ports';
import { defaultIconFor } from '../palette/paletteItems';
import type { DragTransferLike } from '../palette/dnd';
import { Palette } from '../palette/Palette';
import { BlockNode } from './BlockNode';
import { createMockCanvasModel, MockCanvas } from './MockCanvas';
import {
  BLOCK_NODE_COMPONENTS,
  createNodeComponentMap,
  makeBlockNodeComponent,
  resolveNodeComponent,
  withNodeComponent,
} from './nodeComponents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));
const PALETTE_DIR = join(HERE, '..', 'palette');

let container: HTMLDivElement;
let root: Root;

function render(element: ReactElement): void {
  act(() => root.render(element));
}

function makeTransfer(): DragTransferLike {
  const store = new Map<string, string>();
  return {
    effectAllowed: '',
    dropEffect: '',
    setData: (format, data) => store.set(format, data),
    getData: (format) => store.get(format) ?? '',
  };
}

function fireDrag(target: Element, type: string, transfer: DragTransferLike): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  act(() => {
    target.dispatchEvent(event);
  });
}

function portNamesOf(el: Element): string[] {
  return Array.from(el.querySelectorAll('[data-port-name]')).map((p) =>
    String(p.getAttribute('data-port-name')),
  );
}

function implementationSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
    .map((entry) =>
      readFileSync(join(dir, entry.name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, ''),
    );
}

function mockSpec(id: string, ports: PortSpec[]): BlockSpec {
  return {
    id,
    kind: 'alias',
    ports,
    params: { type: 'object', properties: {} },
    isStateElement: false,
    codegen: { enabled: false, role: 'alias-forward' },
  };
}

beforeEach(() => {
  document.body.replaceChildren();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('自定义节点', () => {
  it('全部块节点显示的端口名与 BlockSpec.ports 完全一致，且快照稳定', () => {
    const components = createNodeComponentMap(blockRegistry);
    const model = createMockCanvasModel(blockRegistry, BLOCK_SPEC_LIST.map((s) => s.id));
    expect(Object.keys(BLOCK_NODE_COMPONENTS)).toEqual(BLOCK_SPEC_LIST.map((s) => s.id));
    render(
      createElement(
        'div',
        null,
        ...model.nodes.map((node) => {
          const spec = blockRegistry.get(String(node.data?.blockType)) as BlockSpec;
          const Component = resolveNodeComponent(components, spec.id) as typeof BlockNode;
          return createElement(Component, {
            key: node.id,
            spec,
            node,
            icon: defaultIconFor(spec),
          });
        }),
      ),
    );
    const nodes = Array.from(container.querySelectorAll('[data-testid="block-node"]'));
    expect(nodes).toHaveLength(BLOCK_SPEC_LIST.length);
    for (const el of nodes) {
      const spec = blockRegistry.get(String(el.getAttribute('data-block-type')));
      expect(spec).toBeDefined();
      expect(portNamesOf(el)).toEqual(spec?.ports.map((p) => p.name));
      const dirs = Array.from(el.querySelectorAll('[data-direction]')).map((p) =>
        p.getAttribute('data-direction'),
      );
      expect(dirs).toEqual(spec?.ports.map((p) => p.direction));
      expect(el.querySelector('.block-node-label')?.textContent).toBe(spec?.displayName ?? spec?.id);
    }
    expect(container.innerHTML).toMatchSnapshot();
  });

  it('全部块均可从块库拖入 mock 画布并正确显示端口', () => {
    const dropped: Array<{ type: string; ports: string[] }> = [];
    render(
      createElement(
        'div',
        null,
        createElement(Palette, { registry: blockRegistry }),
        createElement(MockCanvas, {
          registry: blockRegistry,
          onDropBlock: (spec, node) =>
            dropped.push({ type: spec.id, ports: node.ports.map((p) => p.name) }),
        }),
      ),
    );
    const canvas = container.querySelector('[data-testid="mock-canvas"]');
    expect(canvas).not.toBeNull();
    const items = Array.from(container.querySelectorAll('[data-testid="palette-item"]'));
    expect(items).toHaveLength(BLOCK_SPEC_LIST.length);
    for (const item of items) {
      const transfer = makeTransfer();
      fireDrag(item, 'dragstart', transfer);
      fireDrag(canvas as Element, 'dragover', transfer);
      fireDrag(canvas as Element, 'drop', transfer);
    }
    const hosts = Array.from(container.querySelectorAll('[data-testid="canvas-node-host"]'));
    expect(hosts).toHaveLength(BLOCK_SPEC_LIST.length);
    expect(hosts.map((host) => host.querySelector('[data-block-type]')?.getAttribute('data-block-type')))
      .toEqual(BLOCK_SPEC_LIST.map((s) => s.id));
    for (const host of hosts) {
      const node = host.querySelector('[data-testid="block-node"]') as Element;
      const spec = blockRegistry.get(String(node.getAttribute('data-block-type')));
      expect(portNamesOf(node)).toEqual(spec?.ports.map((p) => p.name));
    }
    expect(dropped).toEqual(
      BLOCK_SPEC_LIST.map((spec) => ({
        type: spec.id,
        ports: spec.ports.map((p) => p.name),
      })),
    );
  });

  it('mock 画布模型的 CanvasNode.ports 由 BlockSpec.ports 派生', () => {
    const model = createMockCanvasModel(blockRegistry, BLOCK_SPEC_LIST.map((s) => s.id));
    expect(model.edges).toEqual([]);
    expect(model.nodes).toHaveLength(BLOCK_SPEC_LIST.length);
    model.nodes.forEach((node, index) => {
      const spec = BLOCK_SPEC_LIST[index];
      expect(canvasPortsMatchSpec(spec, node.ports)).toBe(true);
      expect(node.data?.blockType).toBe(spec.id);
      expect(spec.ports.every((port, i) => port.name === node.ports[i].name)).toBe(true);
    });
    expect(createMockCanvasModel(blockRegistry, ['Unknown']).nodes).toEqual([]);
  });

  it('新增块类型只需一个 React 节点组件，端口仍来自新 BlockSpec', () => {
    const custom = mockSpec('Alias', [
      { name: 'src', direction: 'in', type: 'real' },
      { name: 'dst', direction: 'out', type: 'real' },
    ]);
    const registry = createBlockRegistry([...BLOCK_SPEC_LIST, custom]);
    const auto = createNodeComponentMap(registry);
    expect(resolveNodeComponent(auto, custom.id)).toBeDefined();
    // 只增加一个节点组件即可给出专属外观
    const components = withNodeComponent(auto, custom, makeBlockNodeComponent('custom-alias'));
    const model = createMockCanvasModel(registry, [custom.id]);
    render(
      createElement(MockCanvas, {
        registry,
        components,
        initialBlockTypes: [custom.id],
      }),
    );
    const node = container.querySelector('[data-testid="block-node"]') as Element;
    expect(node.getAttribute('data-variant')).toBe('custom-alias');
    expect(portNamesOf(node)).toEqual(['src', 'dst']);
    expect(canvasPortsMatchSpec(custom, model.nodes[0].ports)).toBe(true);
  });

  it('UI 实现层不硬编码端口名，也不 import @xyflow/react', () => {
    const sources = [...implementationSources(HERE), ...implementationSources(PALETTE_DIR)];
    expect(sources.length).toBeGreaterThan(0);
    const portNames = new Set(BLOCK_SPEC_LIST.flatMap((spec) => spec.ports.map((p) => p.name)));
    for (const name of portNames) {
      for (const source of sources) {
        expect(source).not.toMatch(new RegExp(`['"\`]${name}['"\`]`));
      }
    }
    for (const source of sources) {
      expect(source).not.toContain('@xyflow/react');
    }
  });
});

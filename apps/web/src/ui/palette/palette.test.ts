// @vitest-environment jsdom
/** T19 块库：由 BlockSpec 注册表生成、渲染快照、拖拽载荷、无硬编码端口名。 */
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
import { decodeBlockDrag, encodeBlockDrag, PALETTE_DND_MIME } from './dnd';
import { Palette } from './Palette';
import { createPaletteItems, defaultIconFor, groupPaletteItems } from './paletteItems';
import type { DragTransferLike } from './dnd';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = dirname(fileURLToPath(import.meta.url));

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

/** 实现源码（排除测试与快照、去掉注释），用于静态检查端口名是否被硬编码 */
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
    kind: 'compute',
    ports,
    params: { type: 'object', properties: {} },
    isStateElement: false,
    codegen: { enabled: true },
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

describe('块库由 BlockSpec 生成', () => {
  it('全部块的类型名、端口名、默认图标均取自注册表', () => {
    const items = createPaletteItems(blockRegistry);
    expect(items.map((item) => item.id)).toEqual(BLOCK_SPEC_LIST.map((spec) => spec.id));
    expect(items.map((item) => item.label)).toEqual(BLOCK_SPEC_LIST.map((spec) => spec.displayName ?? spec.id));
    expect(items).toHaveLength(BLOCK_SPEC_LIST.length);
    for (const item of items) {
      expect(item.ports.map((port) => port.name)).toEqual(item.spec.ports.map((p) => p.name));
      expect(item.ports.map((port) => port.direction)).toEqual(item.spec.ports.map((p) => p.direction));
      expect(item.icon).toBe(defaultIconFor(item.spec));
      expect(item.icon.length).toBeGreaterThan(0);
    }
    expect(groupPaletteItems(items).map((g) => g.group)).toEqual([
      '状态元件',
      '计算块',
      '常量与源',
      '观测',
      '连接别名',
      '变量存储',
    ]);
    // 信号变量存储块归入「变量存储」分组，图标为写入/读取方向箭头
    const storageGroup = groupPaletteItems(items).find((g) => g.group === '变量存储');
    expect(storageGroup?.items.map((item) => item.id)).toEqual(['SignalWrite', 'SignalRead']);
    expect(storageGroup?.items.map((item) => item.icon)).toEqual(['↓', '↑']);
    // Simulink 风格图标：常量 'C'，Goto/From 语义箭头，普通 Compute 保持 'ƒ'
    const iconOf = (id: string): string | undefined =>
      items.find((item) => item.id === id)?.icon;
    expect(iconOf('Constant')).toBe('C');
    expect(iconOf('Goto')).toBe('→');
    expect(iconOf('From')).toBe('←');
    expect(iconOf('Compute')).toBe('ƒ');
    expect(iconOf('SignalWrite')).toBe('↓');
    expect(iconOf('SignalRead')).toBe('↑');
  });

  it('Palette 渲染出每个类型名与端口名，且快照稳定', () => {
    render(createElement(Palette, { registry: blockRegistry }));
    const panel = container.querySelector('[data-testid="block-palette"]');
    expect(panel).not.toBeNull();
    const items = Array.from(container.querySelectorAll('[data-testid="palette-item"]'));
    expect(items.map((el) => el.getAttribute('data-block-type'))).toEqual(
      BLOCK_SPEC_LIST.map((spec) => spec.id),
    );
    for (const el of items) {
      const spec = blockRegistry.get(String(el.getAttribute('data-block-type')));
      expect(spec).toBeDefined();
      const shown = Array.from(el.querySelectorAll('[data-port-name]')).map((p) =>
        p.getAttribute('data-port-name'),
      );
      expect(shown).toEqual(spec?.ports.map((p) => p.name));
      expect(el.querySelector('.palette-label')?.textContent).toBe(spec?.displayName ?? spec?.id);
      expect(el.querySelector('.palette-icon')?.textContent).toBe(defaultIconFor(spec as BlockSpec));
    }
    expect(container.innerHTML).toMatchSnapshot();
  });

  it('拖拽载荷只带块类型 ID，落点可解回同一 BlockSpec', () => {
    const drags: string[] = [];
    render(
      createElement(Palette, {
        registry: blockRegistry,
        onDragStart: (spec) => drags.push(spec.id),
      }),
    );
    const items = Array.from(container.querySelectorAll('[data-testid="palette-item"]'));
    for (const item of items) {
      const transfer = makeTransfer();
      fireDrag(item, 'dragstart', transfer);
      const raw = transfer.getData(PALETTE_DND_MIME);
      const spec = decodeBlockDrag(raw, blockRegistry);
      expect(spec?.id).toBe(item.getAttribute('data-block-type'));
      expect(raw).toBe(encodeBlockDrag(spec as BlockSpec));
      expect(raw).not.toContain('ports');
      expect(decodeBlockDrag('not-json', blockRegistry)).toBeUndefined();
      expect(decodeBlockDrag(JSON.stringify({ blockType: 'Unknown' }), blockRegistry)).toBeUndefined();
    }
    expect(drags).toEqual(BLOCK_SPEC_LIST.map((spec) => spec.id));
  });

  it('新增一条 BlockSpec 即自动出现条目与端口，无 UI 分支', () => {
    const custom = mockSpec('Gain', [
      { name: 'in0', direction: 'in', type: 'real' },
      { name: 'out0', direction: 'out', type: 'real' },
    ]);
    const registry = createBlockRegistry([...BLOCK_SPEC_LIST, custom]);
    const items = createPaletteItems(registry);
    expect(items).toHaveLength(BLOCK_SPEC_LIST.length + 1);
    const customItem = items[items.length - 1];
    expect(customItem.label).toBe('Gain');
    expect(customItem.ports.map((p) => p.name)).toEqual(['in0', 'out0']);
    render(createElement(Palette, { registry }));
    const el = container.querySelector('[data-block-type="Gain"]');
    expect(
      Array.from(el?.querySelectorAll('[data-port-name]') ?? []).map((p) =>
        p.getAttribute('data-port-name'),
      ),
    ).toEqual(['in0', 'out0']);
  });

  it('UI 实现层不硬编码任何端口名，也不 import @xyflow/react', () => {
    const sources = implementationSources(HERE);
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

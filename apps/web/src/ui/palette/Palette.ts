/**
 * 块库面板 React 组件（T19）。
 *
 * 组件本身不持有块类型清单：条目由注入的 BlockRegistry 经 createPaletteItems 生成。
 * 不 import '@xyflow/react'；不写任何端口名字面量，端口名一律取自 BlockSpec.ports。
 */
import { createElement } from 'react';
import type { DragEvent, ReactElement, ReactNode } from 'react';
import type { BlockSpec } from '@ode/contracts';
import { writeBlockDrag, type DragTransferLike } from './dnd';
import {
  createInterfacePaletteItems,
  createPaletteItems,
  groupPaletteItems,
} from './paletteItems';
import type { PaletteItem, PalettePortView, PaletteProps } from './types';

function portBadge(port: PalettePortView): ReactNode {
  return createElement(
    'span',
    {
      key: port.handleId,
      'data-testid': `palette-port-${port.direction}`,
      'data-port-name': port.name,
      'data-direction': port.direction,
      'data-handle-id': port.handleId,
      'data-value-type': port.type,
      className: `palette-port palette-port-${port.direction}`,
    },
    port.name,
  );
}

function interfaceItemView(item: PaletteItem, props: PaletteProps): ReactNode {
  const spec: BlockSpec = item.spec;
  return createElement(
    'div',
    {
      key: item.id,
      'data-testid': 'palette-interface-item',
      'data-block-type': item.id,
      'data-kind': item.kind,
      className: 'palette-item palette-interface-item',
      title: `${item.label}：点击添加到当前子模块定义`,
      onClick: () => props.onAddInterface?.(spec),
      onDoubleClick: () => props.onAddInterface?.(spec),
    },
    createElement('span', { className: 'palette-icon', 'aria-hidden': true }, item.icon),
    createElement('span', { className: 'palette-label' }, item.label),
    createElement(
      'span',
      { className: 'palette-ports' },
      item.ports.map(portBadge),
    ),
  );
}

function interfaceGroup(props: PaletteProps): ReactNode {
  const items = createInterfacePaletteItems(props.registry);
  if (!props.interfaceScope || !props.onAddInterface || items.length === 0) return null;
  return createElement(
    'section',
    {
      key: '子模块接口',
      'data-testid': 'subsystem-interface-palette',
      'data-group': '子模块接口',
      className: 'palette-group palette-group-interface',
    },
    createElement('h3', { className: 'palette-group-title' }, '子模块接口'),
    createElement(
      'div',
      { className: 'palette-group-items' },
      items.map((item) => interfaceItemView(item, props)),
    ),
  );
}

function itemView(item: PaletteItem, props: PaletteProps): ReactNode {
  const spec: BlockSpec = item.spec;
  return createElement(
    'div',
    {
      key: item.id,
      'data-testid': 'palette-item',
      'data-block-type': item.id,
      'data-kind': item.kind,
      'data-state-element': String(item.stateElement),
      draggable: true,
      className: 'palette-item',
      title: `${item.label} (${item.group})`,
      onDragStart: (event: DragEvent<HTMLDivElement>) => {
        const transfer = event.dataTransfer as unknown as DragTransferLike | null;
        if (transfer) writeBlockDrag(transfer, spec);
        props.onDragStart?.(spec);
      },
      onDoubleClick: () => props.onAdd?.(spec),
    },
    createElement('span', { className: 'palette-icon', 'aria-hidden': true }, item.icon),
    createElement('span', { className: 'palette-label' }, item.label),
    createElement(
      'span',
      { className: 'palette-ports' },
      item.ports.map(portBadge),
    ),
  );
}

/** 块库面板：显示类型名、端口名与默认图标；按语义类别分组 */
export function Palette(props: PaletteProps): ReactElement {
  const groups = groupPaletteItems(createPaletteItems(props.registry));
  return createElement(
    'aside',
    { 'data-testid': 'block-palette', className: 'block-palette' },
    ...groups.map((group) =>
      createElement(
        'section',
        { key: group.group, 'data-group': group.group, className: 'palette-group' },
        createElement('h3', { className: 'palette-group-title' }, group.group),
        createElement(
          'div',
          { className: 'palette-group-items' },
          group.items.map((item) => itemView(item, props)),
        ),
      ),
    ),
    interfaceGroup(props),
  );
}

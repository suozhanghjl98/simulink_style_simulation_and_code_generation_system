/**
 * 通用自定义节点 React 组件（T19）。
 *
 * 端口行完全由 `spec.ports` 经 `portsByDirection` / `portHandleId` 派生，
 * 组件内没有任何端口名字面量，也不接受自定义端口名参数。
 */
import { createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { PortSpec } from '@ode/contracts';
import { portHandleId } from '../palette/ports';
import { defaultIconFor } from '../palette/paletteItems';
import type { BlockNodeProps } from './types';

function portHandle(port: PortSpec, visible: boolean): ReactNode {
  return createElement(
    'div',
    {
      key: portHandleId(port),
      'data-testid': `node-port-${port.direction}`,
      'data-port-name': port.name,
      'data-direction': port.direction,
      'data-handle-id': portHandleId(port),
      'data-value-type': port.type,
      className: `node-port node-port-${port.direction}`,
    },
    createElement('span', { className: 'node-port-dot', 'aria-hidden': true }),
    visible ? createElement('span', { className: 'node-port-label' }, port.name) : null,
  );
}

/** 四类块共用的节点渲染器：图标 + 类型名 + 输入/输出端口行 */
export function BlockNode(props: BlockNodeProps): ReactElement {
  const { spec, node } = props;
  const ports = node.ports ?? spec.ports;
  const inputs = ports.filter((port) => port.direction === 'in');
  const outputs = ports.filter((port) => port.direction === 'out');
  const variant = props.variant ?? spec.kind;
  const showPortLabels =
    typeof node.data?.portLabelsVisible === 'boolean'
      ? node.data.portLabelsVisible
      : spec.kind === 'compute' || String(spec.id) === 'Compute';
  return createElement(
    'div',
    {
      'data-testid': 'block-node',
      'data-block-type': spec.id,
      'data-node-id': node.id,
      'data-variant': variant,
      'data-selected': String(props.selected ?? false),
      className: `block-node block-node-${variant}`,
    },
    createElement(
      'header',
      { className: 'block-node-header' },
      createElement(
        'span',
        { className: 'block-node-icon', 'aria-hidden': true },
        props.icon ?? defaultIconFor(spec),
      ),
      createElement('span', { className: 'block-node-label' }, spec.displayName ?? spec.id),
      createElement('span', { className: 'block-node-role' }, spec.codegen.role ?? ''),
    ),
    createElement(
      'div',
      { className: 'block-node-ports' },
      createElement(
        'div',
        { 'data-testid': 'node-port-group-in', className: 'node-port-group node-port-group-in' },
        inputs.map((port) => portHandle(port, showPortLabels)),
      ),
      createElement(
        'div',
        { 'data-testid': 'node-port-group-out', className: 'node-port-group node-port-group-out' },
        outputs.map((port) => portHandle(port, showPortLabels)),
      ),
    ),
  );
}

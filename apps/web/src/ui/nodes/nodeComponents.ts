/**
 * 块类型 → React 节点组件（T19）。
 *
 * 设计口径（02 号文档 1.4.1）：新增块类型只需增加一条 `BlockSpec` 与一个节点组件。
 * 端口名不在组件里定义，也不按块类型分支推导；一律由通用 `BlockNode` 从
 * `BlockSpec.ports` 派生。未被显式注册的块类型由 `createNodeComponentMap`
 * 自动装配通用组件，保证新 BlockSpec 落进画布即可显示端口。
 */
import { createElement } from 'react';
import type { BlockRegistry, BlockSpec } from '@ode/contracts';
import { BlockNode } from './BlockNode';
import type { BlockNodeComponent, NodeComponentMap } from './types';

/** 外观变体：只影响 className，不携带任何端口信息 */
export function makeBlockNodeComponent(variant: string): BlockNodeComponent {
  const Component: BlockNodeComponent = (props) =>
    createElement(BlockNode, { ...props, variant });
  Component.displayName = `BlockNode(${variant})`;
  return Component;
}

/** 四类块各一个薄组件；真正的端口渲染都在通用 BlockNode 里 */
export const IntegratorNode = makeBlockNodeComponent('state-continuous');
export const ZOHNode = makeBlockNodeComponent('state-latch');
export const UnitDelayNode = makeBlockNodeComponent('state-discrete');
export const ComputeNode = makeBlockNodeComponent('stateless');
export const ObserverNode = makeBlockNodeComponent('observer');
export const ConstantNode = makeBlockNodeComponent('constant');
export const GotoNode = makeBlockNodeComponent('alias-goto');
export const FromNode = makeBlockNodeComponent('alias-from');
export const SignalWriteNode = makeBlockNodeComponent('signal-store-write');
export const SignalReadNode = makeBlockNodeComponent('signal-store-read');

export const BLOCK_NODE_COMPONENTS: NodeComponentMap = Object.freeze({
  Integrator: IntegratorNode,
  ZOH: ZOHNode,
  UnitDelay: UnitDelayNode,
  Compute: ComputeNode,
  Constant: ConstantNode,
  Observer: ObserverNode,
  Goto: GotoNode,
  From: FromNode,
  SignalWrite: SignalWriteNode,
  SignalRead: SignalReadNode,
});

/**
 * 由注册表装配组件表：
 * `overrides[spec.id] ?? BLOCK_NODE_COMPONENTS[spec.id] ?? 通用组件`。
 * 新增块类型时提供一个 override 组件即可（或直接用通用组件）。
 */
export function createNodeComponentMap(
  registry: BlockRegistry,
  overrides: NodeComponentMap = {},
): NodeComponentMap {
  const map: Record<string, BlockNodeComponent> = {};
  for (const spec of registry.list()) {
    map[spec.id] = overrides[spec.id] ?? BLOCK_NODE_COMPONENTS[spec.id] ?? makeBlockNodeComponent('generic');
  }
  return Object.freeze(map);
}

export function resolveNodeComponent(
  components: NodeComponentMap,
  blockType: string,
): BlockNodeComponent | undefined {
  return Object.prototype.hasOwnProperty.call(components, blockType)
    ? components[blockType]
    : undefined;
}

/** 新增块类型时，仅需把新组件登记到 overrides；端口仍来自 spec.ports */
export function withNodeComponent(
  components: NodeComponentMap,
  spec: BlockSpec,
  component: BlockNodeComponent,
): NodeComponentMap {
  return Object.freeze({ ...components, [spec.id]: component });
}

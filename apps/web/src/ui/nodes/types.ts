/**
 * T19 自定义节点（显示层）类型。
 *
 * 节点是 React 组件，与 BlockSpec 注册表同构；端口名只来自 `BlockSpec.ports`，
 * 画布节点 `CanvasNode`（T00 冻结契约）只提供 ID、几何与派生出的端口签名。
 */
import type { ComponentType } from 'react';
import type { BlockRegistry, BlockSpec, CanvasNode } from '@ode/contracts';

export interface BlockNodeProps {
  /** 语义契约：端口名的唯一来源 */
  spec: BlockSpec;
  /** 视图/画布派生信息，不参与语义 */
  node: CanvasNode;
  icon?: string;
  selected?: boolean;
  /** 外观变体，仅影响 className，不影响端口 */
  variant?: string;
}

export type BlockNodeComponent = ComponentType<BlockNodeProps>;
export type NodeComponentMap = Readonly<Record<string, BlockNodeComponent>>;

export interface MockCanvasProps {
  registry: BlockRegistry;
  /** 自定义节点组件表；新增块类型只需在其中增加一个组件 */
  components?: NodeComponentMap;
  initialBlockTypes?: readonly string[];
  onDropBlock?: (spec: BlockSpec, node: CanvasNode) => void;
}

export type { BlockRegistry, BlockSpec, CanvasNode };

/**
 * Mock 画布挂载点（T19 自测用，不 import '@xyflow/react'）。
 *
 * 只负责接收块库拖拽载荷、由 BlockRegistry 查回 BlockSpec 生成 CanvasNode，
 * 再把节点交给自定义 React 节点组件渲染；端口来自 spec.ports。
 * 真实画布（EditorAdapter）在 W4 集成，此处不引用同批其他卡实现。
 */
import { createElement, useState } from 'react';
import type { DragEvent, ReactElement, ReactNode } from 'react';
import type { BlockRegistry, BlockSpec, CanvasModel, CanvasNode } from '@ode/contracts';
import { readBlockDrag, type DragTransferLike } from '../palette/dnd';
import { defaultIconFor } from '../palette/paletteItems';
import { BlockNode } from './BlockNode';
import { createNodeComponentMap, resolveNodeComponent } from './nodeComponents';
import type { MockCanvasProps } from './types';

const MOCK_CANVAS_ORIGIN = { x: 40, y: 40 } as const;
const MOCK_CANVAS_STEP = { x: 180, y: 110 } as const;

/** 由块类型序列 + BlockSpec.ports 派生受控画布模型（纯函数） */
export function createMockCanvasModel(
  registry: BlockRegistry,
  blockTypes: readonly string[],
): CanvasModel {
  const nodes: CanvasNode[] = [];
  blockTypes.forEach((blockType, index) => {
    const spec = registry.get(blockType);
    if (!spec) return;
    nodes.push({
      id: `${spec.id}-${String(index)}`,
      x: MOCK_CANVAS_ORIGIN.x + (index % 3) * MOCK_CANVAS_STEP.x,
      y: MOCK_CANVAS_ORIGIN.y + Math.floor(index / 3) * MOCK_CANVAS_STEP.y,
      ports: spec.ports.map((port) => ({ ...port })),
      data: { blockType: spec.id },
    });
  });
  return { nodes, edges: [] };
}

function nodeView(
  node: CanvasNode,
  registry: BlockRegistry,
  components: ReturnType<typeof createNodeComponentMap>,
): ReactNode {
  const blockType = String(node.data?.blockType ?? '');
  const spec: BlockSpec | undefined = registry.get(blockType);
  if (!spec) return null;
  const Component = resolveNodeComponent(components, spec.id) ?? BlockNode;
  return createElement(
    'div',
    {
      key: node.id,
      'data-testid': 'canvas-node-host',
      'data-node-id': node.id,
      className: 'canvas-node-host',
    },
    createElement(Component, { spec, node, icon: defaultIconFor(spec) }),
  );
}

/** React 组件形态的 mock 画布挂载点 */
export function MockCanvas(props: MockCanvasProps): ReactElement {
  const [blockTypes, setBlockTypes] = useState<readonly string[]>(
    () => props.initialBlockTypes ?? [],
  );
  const components = props.components ?? createNodeComponentMap(props.registry);
  const model = createMockCanvasModel(props.registry, blockTypes);

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
  };
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const spec = readBlockDrag(
      event.dataTransfer as unknown as DragTransferLike | null,
      props.registry,
    );
    if (!spec) return;
    const nextTypes = [...blockTypes, spec.id];
    setBlockTypes(nextTypes);
    const node = createMockCanvasModel(props.registry, nextTypes).nodes[nextTypes.length - 1];
    if (node) props.onDropBlock?.(spec, node);
  };

  return createElement(
    'div',
    {
      'data-testid': 'mock-canvas',
      className: 'mock-canvas',
      onDragOver,
      onDrop,
    },
    createElement(
      'div',
      { 'data-testid': 'mock-canvas-nodes', className: 'mock-canvas-nodes' },
      model.nodes.map((node) => nodeView(node, props.registry, components)),
    ),
  );
}

/**
 * T17 唯一允许 `import '@xyflow/react'` 的文件。
 *
 * 职责边界（1.4.5 维护约束）：
 * - 把 selector 派生出的 `CanvasModel` 单向映射成受控 `nodes` / `edges`；
 * - 把库的 change/connection/selection 事件翻译为 adapter 自有 `AdapterEvent`；
 * - 绝不调用 `setNodes` / `useNodesState`，绝不把库内置 Graph 当第二份真相。
 *
 * 端口锚点通过 `Handle` 的 style 以节点内相对坐标给出，端口 id/name
 * 只来自 `BlockSpec.ports`（由 `CanvasNode.data.anchors` 传入）。
 * 浅色网格线用库的 `Background` 组件绘制：由 viewport 变换驱动，与实际
 * `GRID_SIZE` flow 网格同源，缩放/平移时同步跟随（不再用固定 CSS 点阵/网格）。
 * 冻结根 tsconfig 未开启 jsx，故用 createElement 而非 JSX。
 */
import { createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Handle,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeChangeset,
  type NodeProps,
  type NodeTypes,
  type OnEdgesChange,
  type OnNodesChange,
  type OnSelectionChangeFunc,
  type ReactFlowProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasModel, CanvasNode, PortSpec } from '@ode/contracts';
import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  gridAlignedRect,
  portAnchors,
} from './geometry';
import type { Point } from './geometry';
import type { AdapterEvent, NodeGeometryPatch } from './events';

export interface FlowNodeData extends Record<string, unknown> {
  label: string;
  blockType: string;
  /** selector 的 CanvasNodeData 用 `type` 承载块类型，此处做兼容读取 */
  type?: string;
  ports: PortSpec[];
  anchors: Record<string, Point>;
  width: number;
  height: number;
  style?: string;
  icon?: string;
  collapsed?: boolean;
}

export interface FlowEdgeData extends Record<string, unknown> {
  points: Array<[number, number]>;
  /** 首尾精确端口锚点（节点几何 + portAnchors 派生，与自动路由同源），避免库的 handle 外沿测量偏移 */
  sourcePoint?: [number, number];
  targetPoint?: [number, number];
}

export type FlowNode = Node<FlowNodeData, 'ode-block'>;
export type FlowEdge = Edge<FlowEdgeData>;

export interface CanvasSelection {
  nodeIds: readonly string[];
  edgeIds: readonly string[];
}

/**
 * 端口名、方向、锚点与端口文字全部来自 `flow.ports`（BlockSpec.ports 的派生），
 * 绝不内置端口名清单。矩形严格由 `.ode-block` 的无圆角边框 + 量化尺寸保证。
 */
function OdeBlockNode({ data }: NodeProps): ReactElement {
  const flow = data as unknown as FlowNodeData;
  const ports = flow.ports ?? [];
  // selector 给出的相对锚点为准，缺失时用同一纯函数从端口签名补齐
  const anchors: Record<string, Point> = {
    ...portAnchors(ports, flow.width, flow.height),
    ...(flow.anchors ?? {}),
  };
  return createElement(
    'div',
    {
      className: 'ode-block',
      style: {
        width: flow.width,
        height: flow.height,
        position: 'relative',
        boxSizing: 'border-box',
      },
      'data-block-type': flow.blockType,
    },
    createElement(
      'span',
      { className: 'ode-block-label' },
      flow.icon ? `${flow.icon} ` : '',
      flow.label,
    ),
    ...ports.flatMap((port) => {
      const isOut = port.direction === 'out';
      const anchor = anchors[port.name] ?? { x: 0, y: 0 };
      return [
        // 内部紧邻端口的端口名文字
        createElement(
          'span',
          {
            key: `label:${port.direction}:${port.name}`,
            className: `ode-port-label ode-port-label-${isOut ? 'out' : 'in'}`,
            style: { top: anchor.y, ...(isOut ? { right: 6 } : { left: 6 }) },
            'data-port-name': port.name,
          },
          port.name,
        ),
        // 明显的黑色小三角；inline top/left 让三角中心落在锚点上
        createElement(Handle as unknown as (props: Record<string, unknown>) => ReactElement, {
          key: `handle:${port.direction}:${port.name}`,
          id: port.name,
          type: isOut ? 'source' : 'target',
          position: isOut ? Position.Right : Position.Left,
          className: `ode-port ode-port-${isOut ? 'out' : 'in'}`,
          'data-port-name': port.name,
          style: { top: anchor.y, left: anchor.x },
        }),
      ];
    }),
  );
}

const NODE_TYPES: NodeTypes = { 'ode-block': OdeBlockNode };

/**
 * 自定义边：中间折点由 selector 的网格化正交路由派生（绝对画布坐标），
 * 首尾优先使用 selector 按节点几何 + `portAnchors` 派生的精确锚点（与路由输入同源），
 * 使整条路径落在网格坐标上；旧调用方未带端点时才回退到库的 handle 坐标。
 * 相邻两点若同时改变 x 与 y，插入一个拐点保证整条线严格正交。
 */
function OdeEdge(props: EdgeProps<FlowEdge>): ReactElement {
  const { id, data, sourceX, sourceY, targetX, targetY } = props;
  const bends = (data?.points ?? []) as Array<[number, number]>;
  const start: [number, number] = data?.sourcePoint ?? [sourceX, sourceY];
  const end: [number, number] = data?.targetPoint ?? [targetX, targetY];
  const chain: Array<[number, number]> = [start, ...bends, end];
  const points: Array<[number, number]> = [chain[0]];
  const push = (point: [number, number]): void => {
    const last = points[points.length - 1];
    if (last[0] !== point[0] || last[1] !== point[1]) points.push(point);
  };
  for (const next of chain.slice(1)) {
    const current = points[points.length - 1];
    if (next[0] !== current[0] && next[1] !== current[1]) push([next[0], current[1]]);
    push(next);
  }
  const path = points.map(([x, y], index) => `${index === 0 ? 'M' : 'L'} ${x} ${y}`).join(' ');
  return createElement(BaseEdge, { id, path });
}

const EDGE_TYPES: EdgeTypes = { 'ode-edge': OdeEdge };
type FlowComponent = (props: ReactFlowProps<FlowNode, FlowEdge>) => ReactElement;
const Flow = ReactFlow as unknown as FlowComponent;

/**
 * 与 snapGrid / gridAlignedRect 同用 `GRID_SIZE`（flow 单位）。
 * Lines 变体下 `patternDimensions = scaledGap = gap*zoom`，故
 * `scaledOffset = offset*zoom + scaledGap/2`，`patternTransform = translate(-scaledOffset)`；
 * 线身在 pattern 内的坐标为 `g/2`（`Mg/2 0 Vg M0 g/2 Hg`）。
 * 要让线身落在 `patternOrigin - scaledOffset + g/2 ≡ patternOrigin (mod g)`，
 * 需 `scaledOffset = g/2`，即 `offset = 0`（默认值，此处显式写出便于断言）。
 * pattern 原点为 `transform[0..1] % g`，因此竖/横网格线恰好穿过
 * 屏幕上 `transform[0..1] + k*g` 的 flow 网格点（节点四角），并随缩放/平移同步。
 * 浅蓝灰色在 `#fbfcff` 底色上可见但不抢眼（比旧的 `#dbe3f0` 更浅）。
 */
const GRID_BACKGROUND = createElement(Background, {
  variant: BackgroundVariant.Lines,
  gap: GRID_SIZE,
  offset: 0,
  lineWidth: 1,
  color: '#e6ecf7',
});

/** CanvasModel → 受控 Node[]；不产生任何库内部状态 */
export function toFlowNodes(canvas: CanvasModel, selection: CanvasSelection): FlowNode[] {
  const selected = new Set(selection.nodeIds);
  return canvas.nodes.map((node): FlowNode => {
    const data = (node.data ?? {}) as unknown as Partial<FlowNodeData>;
    // 最后一道网格约束：position/width/height/measured 全部由量化矩形给出，
    // 保证矩形四角落在网格点上，且与 portAnchors 使用的 w/h 完全一致。
    const rect = gridAlignedRect({
      x: node.x,
      y: node.y,
      w: node.w ?? data.width ?? DEFAULT_NODE_WIDTH,
      h: node.h ?? data.height ?? DEFAULT_NODE_HEIGHT,
    });
    return {
      id: node.id,
      type: 'ode-block',
      position: { x: rect.x, y: rect.y },
      width: rect.w,
      height: rect.h,
      // React Flow 13 以 measured 判定 nodesInitialized；未初始化时边渲染器不输出连线
      measured: { width: rect.w, height: rect.h },
      selected: selected.has(node.id),
      data: {
        label: data.label ?? node.id,
        blockType: data.blockType ?? data.type ?? '',
        ports: node.ports,
        anchors: portAnchors(node.ports, rect.w, rect.h),
        width: rect.w,
        height: rect.h,
        ...(data.style !== undefined ? { style: data.style } : {}),
        ...(data.icon !== undefined ? { icon: data.icon } : {}),
        ...(data.collapsed !== undefined ? { collapsed: data.collapsed } : {}),
      },
    };
  });
}

/** 端口锚点的绝对坐标：与路由 resolveAnchor 使用同一节点几何与 portAnchors 派生规则 */
function edgeAnchorPoint(node: CanvasNode, handle: string | undefined, isOut: boolean): [number, number] {
  const w = node.w ?? DEFAULT_NODE_WIDTH;
  const h = node.h ?? DEFAULT_NODE_HEIGHT;
  const anchors = portAnchors(node.ports, w, h);
  const name = handle ?? node.ports.find((port) => port.direction === (isOut ? 'out' : 'in'))?.name;
  const relative = name !== undefined ? anchors[name] : undefined;
  return [
    node.x + (relative?.x ?? (isOut ? w : 0)),
    node.y + (relative?.y ?? h / 2),
  ];
}

/** CanvasModel → 受控 Edge[]；句柄名严格来自 Semantic.lines */
export function toFlowEdges(canvas: CanvasModel, selection: CanvasSelection): FlowEdge[] {
  const selected = new Set(selection.edgeIds);
  const nodesById = new Map(canvas.nodes.map((node) => [node.id, node]));
  return canvas.edges.map((edge): FlowEdge => {
    const sourceNode = nodesById.get(edge.source);
    const targetNode = nodesById.get(edge.target);
    return {
      id: edge.id,
      type: 'ode-edge',
      source: edge.source,
      target: edge.target,
      sourceHandle: edge.sourceHandle ?? null,
      targetHandle: edge.targetHandle ?? null,
      selected: selected.has(edge.id),
      data: {
        points: edge.points ?? [],
        ...(sourceNode
          ? { sourcePoint: edgeAnchorPoint(sourceNode, edge.sourceHandle, true) }
          : {}),
        ...(targetNode
          ? { targetPoint: edgeAnchorPoint(targetNode, edge.targetHandle, false) }
          : {}),
      },
    };
  });
}

function isDomContainer(container: unknown): container is Element {
  return (
    typeof container === 'object' &&
    container !== null &&
    (container as { nodeType?: unknown }).nodeType === 1 &&
    typeof (container as { appendChild?: unknown }).appendChild === 'function'
  );
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 库的 NodeChangeset → adapter 自有事件；库 API 不外泄到本包之外 */
export function flowEventsFromNodeChanges(changes: NodeChangeset<FlowNode>): AdapterEvent[] {
  const moves: NodeGeometryPatch[] = [];
  const removed: string[] = [];
  for (const change of changes.toArray()) {
    if (change.type === 'position' && change.position) {
      const patch: NodeGeometryPatch = { id: change.id };
      if (finite(change.position.x)) patch.x = change.position.x;
      if (finite(change.position.y)) patch.y = change.position.y;
      moves.push(patch);
    } else if (change.type === 'dimensions' && change.dimensions) {
      const patch: NodeGeometryPatch = { id: change.id };
      if (finite(change.dimensions.width)) patch.w = change.dimensions.width;
      if (finite(change.dimensions.height)) patch.h = change.dimensions.height;
      if (Object.keys(patch).length > 1) moves.push(patch);
    } else if (change.type === 'remove') {
      removed.push(change.id);
    }
  }
  const events: AdapterEvent[] = [];
  if (moves.length) events.push({ type: 'move-node', nodes: moves });
  if (removed.length) events.push({ type: 'remove-node', ids: removed });
  return events;
}

/** 库的 EdgeChangeset → adapter 自有事件（删除连线） */
export function flowEventsFromEdgeChanges(changes: EdgeChangeset<FlowEdge>): AdapterEvent[] {
  const removed = changes
    .toArray()
    .filter((change) => change.type === 'remove')
    .map((change) => change.id);
  return removed.length ? [{ type: 'remove-edge', ids: removed }] : [];
}

/** 库的 Connection → adapter 自有事件 */
export function flowEventFromConnection(connection: Connection): AdapterEvent {
  return {
    type: 'connect',
    connection: {
      source: connection.source,
      sourceHandle: connection.sourceHandle,
      target: connection.target,
      targetHandle: connection.targetHandle,
    },
  };
}

export interface FlowBridge {
  mount(container: unknown): void;
  update(canvas: CanvasModel, selection: CanvasSelection): void;
  destroy(): void;
  isMounted(): boolean;
}

/**
 * 创建库桥接。非 DOM 容器或缺 ResizeObserver 的环境（如 node 环境单测）
 * 自动退化为 headless：事件折叠与 selector 派生照常工作，只是不挂 React 树。
 */
export function createFlowBridge(onEvent: (event: AdapterEvent) => void): FlowBridge {
  let root: Root | undefined;

  const handleNodesChange: OnNodesChange<FlowNode> = (changes) => {
    for (const event of flowEventsFromNodeChanges(changes)) onEvent(event);
  };

  const handleEdgesChange: OnEdgesChange<FlowEdge> = (changes) => {
    for (const event of flowEventsFromEdgeChanges(changes)) onEvent(event);
  };

  const handleConnect = (connection: Connection): void => {
    onEvent(flowEventFromConnection(connection));
  };

  const handleSelectionChange: OnSelectionChangeFunc<FlowNode, FlowEdge> = ({ nodes, edges }) => {
    onEvent({
      type: 'select',
      ids: nodes.map((node) => node.id),
      edgeIds: edges.map((edge) => edge.id),
    });
  };

  return {
    mount(container: unknown): void {
      if (!isDomContainer(container)) return;
      if (typeof (globalThis as { ResizeObserver?: unknown }).ResizeObserver === 'undefined') return;
      try {
        root = createRoot(container);
      } catch {
        root = undefined;
      }
    },
    update(canvas: CanvasModel, selection: CanvasSelection): void {
      if (!root) return;
      const nodes = toFlowNodes(canvas, selection);
      const edges = toFlowEdges(canvas, selection);
      root.render(
        createElement(Flow, {
          nodes,
          edges,
          defaultEdges: edges,
          nodeTypes: NODE_TYPES,
          edgeTypes: EDGE_TYPES,
          onNodesChange: handleNodesChange,
          onEdgesChange: handleEdgesChange,
          onConnect: handleConnect,
          onSelectionChange: handleSelectionChange,
          snapToGrid: true,
          snapGrid: [GRID_SIZE, GRID_SIZE],
          fitView: true,
          fitViewOptions: { padding: 0.12, maxZoom: 1 },
        }, GRID_BACKGROUND),
      );
    },
    destroy(): void {
      if (root) {
        root.unmount();
        root = undefined;
      }
    },
    isMounted(): boolean {
      return root !== undefined;
    },
  };
}

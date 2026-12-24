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
  NodeChangeset,
  NodeResizer,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type EdgeChangeset,
  type EdgeProps,
  type EdgeTypes,
  type FinalConnectionState,
  type Node,
  type NodeProps,
  type NodeTypes,
  type OnConnect,
  type OnConnectEnd,
  type OnEdgesChange,
  type OnNodesChange,
  type OnReconnect,
  type OnSelectionChangeFunc,
  type ReactFlowInstance,
  type ReactFlowProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasModel, CanvasNode, PortSpec } from '@ode/contracts';
import {
  COMPACT_NODE_HEIGHT,
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  GRID_SIZE,
  THIN_NODE_HEIGHT,
  gridAlignedRect,
  isThinBlockType,
  isThinCanvasNode,
  minNodeHeightForPorts,
  portAnchors,
  quantizeToGrid,
  thinNodeRect,
} from './geometry';
import type { Point, Rect } from './geometry';
import { isRoutingFeasible, sameSignalJunctionPoints } from './routing';
import type { AdapterEvent, NodeGeometryPatch } from './events';

export interface FlowNodeData extends Record<string, unknown> {
  label: string;
  blockType: string;
  /** 画布中心类型标签（UI 显示名） */
  typeLabel?: string;
  /** 画布中心主符号（语义派生：常量值 / Goto / From / 无输入源 Compute） */
  symbol?: string;
  /** 主符号旁的小字细节（常量标记 / 别名 tag / 源模式提示） */
  detail?: string;
  /** selector 的 CanvasNodeData 用 `type` 承载块类型，此处做兼容读取 */
  type?: string;
  ports: PortSpec[];
  anchors: Record<string, Point>;
  width: number;
  height: number;
  style?: string;
  icon?: string;
  collapsed?: boolean;
  /** 诊断/定位聚焦：节点根节点输出 data-node-focused="true" */
  focused?: boolean;
  /** 聚焦端口名（与 port.name 匹配）：Handle/label 输出聚焦标记 */
  focusedPort?: string;
  /** 拖动/缩放到非法位置时的预览标记：节点渲染半透明红色覆盖层，不写入 store */
  dragInvalid?: boolean;
  /** 是否显示输入/输出端口名文字（缺省仅 Compute 显示） */
  portLabelsVisible?: boolean;
  /** 是否薄型节点（Goto / From / Inport / Outport）：高 1.5 格、中心落在格线上 */
  thin?: boolean;
}

export interface FlowEdgeData extends Record<string, unknown> {
  points: Array<[number, number]>;
  /** 首尾精确端口锚点（节点几何 + portAnchors 派生，与自动路由同源），避免库的 handle 外沿测量偏移 */
  sourcePoint?: [number, number];
  targetPoint?: [number, number];
  /** 本边承载绘制的同信号分支圆点位置（绝对画布坐标） */
  junctionPoints?: Array<[number, number]>;
}

export type FlowNode = Node<FlowNodeData, 'ode-block'>;
export type FlowEdge = Edge<FlowEdgeData>;

/** 模块缩放最小尺寸（均与 20px 网格对齐），保证端口名与底部名称仍可读 */
const RESIZE_MIN_WIDTH = 100;
const RESIZE_MIN_HEIGHT = 80;

export interface CanvasSelection {
  nodeIds: readonly string[];
  edgeIds: readonly string[];
}

/**
 * Goto / From 五边形标签顶点（SVG polygon points 字符串）：
 * - Goto：左侧等腰直角三角形尖角，(h/2,0) → (w,0) → (w,h) → (h/2,h) → (0,h/2)；
 * - From：右侧等腰直角三角形尖角，(0,0) → (w-h/2,0) → (w,h/2) → (w-h/2,h) → (0,h)；
 * 其余类型返回 undefined（保持矩形外观）。
 */
export function thinShapePoints(
  blockType: string,
  w: number,
  h: number,
): string | undefined {
  if (blockType === 'Goto') {
    return `${h / 2},0 ${w},0 ${w},${h} ${h / 2},${h} 0,${h / 2}`;
  }
  if (blockType === 'From') {
    return `0,0 ${w - h / 2},0 ${w},${h / 2} ${w - h / 2},${h} 0,${h}`;
  }
  return undefined;
}

/**
 * 端口名、方向、锚点与端口文字全部来自 `flow.ports`（BlockSpec.ports 的派生），
 * 绝不内置端口名清单。矩形严格由 `.ode-block` 的无圆角边框 + 量化尺寸保证。
 */
function OdeBlockNode({ data, selected }: NodeProps): ReactElement {
  const flow = data as unknown as FlowNodeData;
  const ports = flow.ports ?? [];
  const focused = flow.focused === true;
  const focusedPort = focused ? flow.focusedPort : undefined;
  const dragInvalid = flow.dragInvalid === true;
  // selector 给出的相对锚点为准，缺失时用同一纯函数从端口签名补齐
  const anchors: Record<string, Point> = {
    ...portAnchors(ports, flow.width, flow.height),
    ...(flow.anchors ?? {}),
  };
  const showPortLabels = flow.portLabelsVisible !== false;
  // 薄型节点（Goto / From / Inport / Outport）：绘制高度 1.5 格（30px），中心落在格线上
  const thin = flow.thin === true || isThinBlockType(flow.blockType);
  // 高度不超过 2 个网格单位（40px，含 30px 薄型）的节点启用紧凑排版（符号居中、弱化下方名称）
  const compact = thin || flow.height <= COMPACT_NODE_HEIGHT;
  // Goto / From 五边形背景（尖角在左/右边界中点，端口三角尖端恰好落在尖角处）
  const shapePoints = thinShapePoints(flow.blockType, flow.width, flow.height);
  // 中心主符号：派生符号（常量值 / `[tag]` / 接口名 / 源模式）优先，否则沿用类型显示名；
  // 用 `??` 保留空串（tag/端口名为空时显示空串而非回退类型名）
  const centerSymbol = flow.symbol ?? flow.typeLabel ?? flow.blockType;
  const centerDetail = typeof flow.detail === 'string' && flow.detail.length > 0 ? flow.detail : undefined;
  // 缩放最小高度：80px 节点保持既有下限 80；紧凑节点按自身高度放宽到 40（薄型锁 30），
  // 但仍不低于端口数决定的最小高度（端口多时自动抬高）。
  const resizeBaseHeight = thin
    ? THIN_NODE_HEIGHT
    : Math.min(RESIZE_MIN_HEIGHT, flow.height);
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
      ...(compact ? { 'data-compact': 'true' } : {}),
      ...(thin ? { 'data-thin': 'true' } : {}),
      ...(focused ? { 'data-node-focused': 'true' } : {}),
      ...(dragInvalid ? { 'data-drag-invalid': 'true' } : {}),
    },
    // 选中模块后显示缩放控制点；拖拽产生的尺寸/位置变化经 onNodesChange 写回 view
    createElement(NodeResizer as unknown as (props: Record<string, unknown>) => ReactElement, {
      isVisible: selected === true,
      minWidth: RESIZE_MIN_WIDTH,
      minHeight: Math.max(
        resizeBaseHeight,
        minNodeHeightForPorts(ports, resizeBaseHeight),
      ),
      ...(thin ? { maxHeight: THIN_NODE_HEIGHT } : {}),
      keepAspectRatio: false,
      handleClassName: 'ode-resize-handle',
      lineClassName: 'ode-resize-line',
    }),
    // Goto / From 五边形标签：内联 SVG polygon（填充+描边），绝对定位铺满、不拦截指针、位于文字下层
    ...(shapePoints !== undefined
      ? [
          createElement(
            'svg',
            {
              key: 'shape',
              className: 'ode-node-shape',
              viewBox: `0 0 ${flow.width} ${flow.height}`,
              width: flow.width,
              height: flow.height,
              'aria-hidden': 'true',
            },
            createElement('polygon', {
              points: shapePoints,
              fill: '#f3f0ff',
              stroke: '#7c5cd6',
              strokeWidth: 1,
            }),
          ),
        ]
      : []),
    // 模块自身的固有标签（类型/符号）居中，可带小字细节；用户设置的显示名称在最下方
    createElement(
      'span',
      { className: 'ode-block-type' },
      centerSymbol,
      ...(centerDetail !== undefined
        ? [createElement('span', { key: 'detail', className: 'ode-block-detail' }, centerDetail)]
        : []),
    ),
    createElement('span', { className: 'ode-block-label' }, flow.label),
    ...ports.flatMap((port) => {
      const isOut = port.direction === 'out';
      const anchor = anchors[port.name] ?? { x: 0, y: 0 };
      // 聚焦端口按 port.name 匹配（端口清单只来自 BlockSpec.ports）
      const portFocused = focusedPort !== undefined && focusedPort === port.name;
      const portLabel = showPortLabels
        ? createElement(
            'span',
            {
              key: `label:${port.direction}:${port.name}`,
              className: `ode-port-label ode-port-label-${isOut ? 'out' : 'in'}`,
              style: { top: anchor.y, ...(isOut ? { right: 6 } : { left: 6 }) },
              'data-port-name': port.name,
              ...(portFocused ? { 'data-port-focused': 'true' } : {}),
            },
            port.name,
          )
        : null;
      return [
        // 内部紧邻端口的端口名文字（隐藏时仅不渲染文字，端口与锚点不变）
        ...(portLabel ? [portLabel] : []),
        // 明显的黑色小三角；inline top/left 让三角中心落在锚点上
        createElement(Handle as unknown as (props: Record<string, unknown>) => ReactElement, {
          key: `handle:${port.direction}:${port.name}`,
          id: port.name,
          type: isOut ? 'source' : 'target',
          position: isOut ? Position.Right : Position.Left,
          className: `ode-port ode-port-${isOut ? 'out' : 'in'}${portFocused ? ' ode-port-focused' : ''}`,
          'data-port-name': port.name,
          ...(portFocused ? { 'data-port-focused': 'true' } : {}),
          style: { top: anchor.y, left: anchor.x },
        }),
      ];
    }),
    ...(dragInvalid
      ? [
          createElement('span', {
            key: 'drag-invalid-overlay',
            className: 'ode-block-drag-invalid',
            'aria-hidden': 'true',
          }),
        ]
      : []),
  );
}

const NODE_TYPES: NodeTypes = { 'ode-block': OdeBlockNode };
/** 同信号分支圆点半径（px，flow 坐标） */
const JUNCTION_RADIUS = 4;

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
  const junctionPoints = (data?.junctionPoints ?? []) as Array<[number, number]>;
  const children: ReactElement[] = [createElement(BaseEdge, { key: 'base', id, path })];
  for (let index = 0; index < junctionPoints.length; index += 1) {
    const [x, y] = junctionPoints[index];
    children.push(
      createElement('circle', {
        key: `junction:${index}`,
        className: 'ode-edge-junction',
        cx: x,
        cy: y,
        r: JUNCTION_RADIUS,
        'data-edge-id': id,
        'data-junction-x': x,
        'data-junction-y': y,
        'aria-hidden': 'true',
      }),
    );
  }
  return createElement('g', { className: 'ode-edge-root' }, ...children);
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

/** 聚焦目标：节点 id + 可选端口名（供 toFlowNodes/update 标记聚焦态） */
export interface FlowFocus {
  id?: string;
  port?: string;
}

/** CanvasModel → 受控 Node[]；不产生任何库内部状态 */
export function toFlowNodes(
  canvas: CanvasModel,
  selection: CanvasSelection,
  focus?: FlowFocus,
): FlowNode[] {
  const selected = new Set(selection.nodeIds);
  const focusedId = focus?.id;
  const focusedPort = focus?.port;
  return canvas.nodes.map((node): FlowNode => {
    const data = (node.data ?? {}) as unknown as Partial<FlowNodeData>;
    const isFocused = focusedId !== undefined && focusedId === node.id;
    const blockType = data.blockType ?? data.type ?? '';
    const thin = data.thin === true || isThinBlockType(blockType);
    // 最后一道网格约束：
    // - 普通节点四角落在网格点上，与 portAnchors 使用的 w/h 完全一致；
    // - 薄型节点（Goto/From/Inport/Outport）走 thinNodeRect：x/w 对齐网格、高恒为
    //   THIN_NODE_HEIGHT（1.5 格）、纵向中心吸附格线（不能用 gridAlignedRect，否则 30 会被量化成 40）。
    const rawRect = {
      x: node.x,
      y: node.y,
      w: node.w ?? data.width ?? DEFAULT_NODE_WIDTH,
      h: node.h ?? data.height ?? DEFAULT_NODE_HEIGHT,
    };
    const rect = thin ? thinNodeRect(rawRect) : gridAlignedRect(rawRect);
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
        blockType,
        ...(thin ? { thin: true } : {}),
        ...(typeof data.typeLabel === 'string' ? { typeLabel: data.typeLabel } : {}),
        ...(typeof data.symbol === 'string' ? { symbol: data.symbol } : {}),
        ...(typeof data.detail === 'string' ? { detail: data.detail } : {}),
        ports: node.ports,
        anchors: portAnchors(node.ports, rect.w, rect.h),
        width: rect.w,
        height: rect.h,
        ...(data.style !== undefined ? { style: data.style } : {}),
        ...(data.icon !== undefined ? { icon: data.icon } : {}),
        ...(data.collapsed !== undefined ? { collapsed: data.collapsed } : {}),
        portLabelsVisible:
          typeof data.portLabelsVisible === 'boolean'
            ? data.portLabelsVisible
            : data.blockType === 'Compute' || data.type === 'Compute',
        ...(isFocused ? { focused: true } : {}),
        ...(isFocused && focusedPort !== undefined && focusedPort.length > 0
          ? { focusedPort }
          : {}),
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
  // 同信号分支点圆点：只在同一信号组真正分叉（T 形）处标记，按边分配避免重复
  const junctions = sameSignalJunctionPoints(canvas.nodes, canvas.edges);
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
        ...(junctions.get(edge.id)?.length
          ? { junctionPoints: junctions.get(edge.id)! }
          : {}),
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
export function flowEventsFromNodeChanges(
  changes: NodeChangeset<FlowNode>,
  coalesce?: string,
): AdapterEvent[] {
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
  if (moves.length) {
    events.push({
      type: 'move-node',
      nodes: moves,
      ...(typeof coalesce === 'string' && coalesce.length > 0 ? { coalesce } : {}),
    });
  }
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

/** 连接结构的最小形状（库 Connection/Edge 均满足） */
export interface FlowConnectionLike {
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
}

/**
 * 画布连接合法性：sourceHandle 必须是 source 节点的 out 端口、targetHandle 必须是
 * target 节点的 in 端口；节点不存在或无端口数据时一律为 false。
 */
export function isValidFlowConnection(
  canvas: CanvasModel,
  connection: FlowConnectionLike,
): boolean {
  const sourceHandle = connection.sourceHandle ?? undefined;
  const targetHandle = connection.targetHandle ?? undefined;
  if (!connection.source || !connection.target || !sourceHandle || !targetHandle) return false;
  const sourceNode = canvas.nodes.find((node) => node.id === connection.source);
  const targetNode = canvas.nodes.find((node) => node.id === connection.target);
  if (!sourceNode || !targetNode) return false;
  const outPort = (sourceNode.ports ?? []).find((port) => port.name === sourceHandle);
  const inPort = (targetNode.ports ?? []).find((port) => port.name === targetHandle);
  return outPort?.direction === 'out' && inPort?.direction === 'in';
}

export interface FlowBridge {
  mount(container: unknown): void;
  update(canvas: CanvasModel, selection: CanvasSelection, focus?: FlowFocus): void;
  /** 屏幕坐标 → flow 坐标（块库拖入落点）；实例未就绪/headless 时返回 undefined */
  toFlowPosition(clientX: number, clientY: number): { x: number; y: number } | undefined;
  /** 居中显示节点；实例未就绪/headless 时静默 no-op */
  focusNode(id: string): void;
  destroy(): void;
  isMounted(): boolean;
}

const INVALID_CONNECTION_NOTICE = '只能从输出端口连接到输入端口';

/**
 * 两节点矩形是否重叠或相距不足 `gap` 净距：
 * - 普通节点之间 gap = grid（至少保留一个网格净距，既有权衡不变）；
 * - 任一参与方为薄型节点时 gap = 0（允许几乎贴合，仅禁止矩形实际相交）。
 */
function rectsConflict(
  a: { x: number; y: number; w?: number; h?: number },
  b: { x: number; y: number; w?: number; h?: number },
  gap: number,
): boolean {
  const aw = a.w ?? DEFAULT_NODE_WIDTH;
  const ah = a.h ?? DEFAULT_NODE_HEIGHT;
  const bw = b.w ?? DEFAULT_NODE_WIDTH;
  const bh = b.h ?? DEFAULT_NODE_HEIGHT;
  return !(
    a.x + aw + gap <= b.x ||
    a.x >= b.x + bw + gap ||
    a.y + ah + gap <= b.y ||
    a.y >= b.y + bh + gap
  );
}

/** CanvasNode 是否薄型（selector 的 data.thin 或块类型判定） */
function nodeIsThin(node: CanvasNode): boolean {
  return node.data?.thin === true || isThinCanvasNode(node);
}

/**
 * 候选拖动是否可接受：
 * - 被移动模块与其它模块至少保持一个网格净距（不重叠、不贴死）；
 * - 在候选几何下，全部连线仍能在完整路由约束（节点障碍、净距带、端口至少一格
 *   引出、通道占用）内找到严格路径，不能落到忽略障碍或降级通道。
 * 纯函数，不读写画布库状态；位置按网格量化，与真正写入 view 的坐标一致。
 */
export function isCanvasMoveFeasible(
  canvas: CanvasModel,
  patches: readonly NodeGeometryPatch[],
  grid: number = GRID_SIZE,
): boolean {
  if (patches.length === 0) return true;
  const byId = new Map<string, NodeGeometryPatch>();
  for (const patch of patches) byId.set(patch.id, patch);
  const moved = new Set<string>();
  const nodes: CanvasNode[] = canvas.nodes.map((node) => {
    const patch = byId.get(node.id);
    if (!patch) return node;
    moved.add(node.id);
    const thin = nodeIsThin(node);
    if (thin) {
      // 薄型节点：高恒为 THIN_NODE_HEIGHT、x/w 对齐网格、y 按纵向中心吸附格线；
      // 忽略 patch.h（缩放手柄锁定 30），也不按端口最小高度抬到 40/80。
      const baseW = finite(node.w) ? node.w : DEFAULT_NODE_WIDTH;
      const rect = thinNodeRect(
        {
          x: finite(patch.x) ? patch.x : node.x,
          y: finite(patch.y) ? patch.y : node.y,
          w: finite(patch.w) ? Math.max(grid, patch.w) : baseW,
          h: THIN_NODE_HEIGHT,
        },
        grid,
      );
      return { ...node, ...rect };
    }
    const baseH = finite(node.h) ? node.h : DEFAULT_NODE_HEIGHT;
    // 80px 节点沿用既有最小高度 80；40px 紧凑节点按自身高度作为端口下限基准
    const minHeight = minNodeHeightForPorts(node.ports, Math.min(RESIZE_MIN_HEIGHT, baseH));
    const nextH = finite(patch.h) ? Math.max(grid, quantizeToGrid(patch.h, grid)) : baseH;
    return {
      ...node,
      ...(finite(patch.x) ? { x: quantizeToGrid(patch.x, grid) } : {}),
      ...(finite(patch.y) ? { y: quantizeToGrid(patch.y, grid) } : {}),
      ...(finite(patch.w) ? { w: Math.max(grid, quantizeToGrid(patch.w, grid)) } : {}),
      h: Math.max(minHeight, nextH),
    };
  });
  for (const node of nodes) {
    if (!moved.has(node.id)) continue;
    const nodeThin = nodeIsThin(node);
    for (const other of nodes) {
      if (other.id === node.id) continue;
      // 薄型参与的冲突判定额外间距为 0（仅禁止矩形相交）；普通节点之间仍保留一格净距
      const gap = nodeThin || nodeIsThin(other) ? 0 : grid;
      if (rectsConflict(node, other, gap)) return false;
    }
  }
  return isRoutingFeasible(nodes, canvas.edges, { grid });
}

/**
 * 非法拖动/缩放的本地预览：只改节点渲染位置/尺寸并标记 `dragInvalid`，
 * 不触碰 store、不重算连线（边仍由调用方的最近合法 canvas 派生，保持冻结）。
 * 位置/尺寸按与 toFlowNodes 相同的网格规则量化，保证预览也落在格点上。
 */
export function applyFlowDragPreview(
  nodes: readonly FlowNode[],
  patches: readonly NodeGeometryPatch[] | undefined,
  grid: number = GRID_SIZE,
): FlowNode[] {
  if (!patches || patches.length === 0) return [...nodes];
  const byId = new Map<string, NodeGeometryPatch>();
  for (const patch of patches) byId.set(patch.id, patch);
  return nodes.map((node) => {
    const patch = byId.get(node.id);
    if (!patch) return node;
    const nodeData = node.data;
    const baseW = nodeData.width ?? DEFAULT_NODE_WIDTH;
    const baseH = nodeData.height ?? DEFAULT_NODE_HEIGHT;
    const thin = nodeData.thin === true || isThinCanvasNode({ data: nodeData });
    let rect: Rect;
    if (thin) {
      // 薄型节点预览：高恒为 THIN_NODE_HEIGHT、中心吸附格线、x/w 对齐网格
      rect = thinNodeRect(
        {
          x: finite(patch.x) ? patch.x : node.position.x,
          y: finite(patch.y) ? patch.y : node.position.y,
          w: finite(patch.w) ? Math.max(grid, patch.w) : baseW,
          h: THIN_NODE_HEIGHT,
        },
        grid,
      );
    } else {
      const minHeight = minNodeHeightForPorts(
        nodeData.ports,
        Math.min(RESIZE_MIN_HEIGHT, baseH),
      );
      rect = gridAlignedRect(
        {
          x: finite(patch.x) ? patch.x : node.position.x,
          y: finite(patch.y) ? patch.y : node.position.y,
          w: finite(patch.w) ? Math.max(grid, patch.w) : baseW,
          h: Math.max(
            minHeight,
            finite(patch.h) ? Math.max(grid, patch.h) : baseH,
          ),
        },
        grid,
      );
    }
    return {
      ...node,
      position: { x: rect.x, y: rect.y },
      width: rect.w,
      height: rect.h,
      measured: { width: rect.w, height: rect.h },
      data: {
        ...nodeData,
        width: rect.w,
        height: rect.h,
        anchors: portAnchors(nodeData.ports, rect.w, rect.h),
        dragInvalid: true,
      },
    };
  });
}

/**
 * 创建库桥接。非 DOM 容器或缺 ResizeObserver 的环境（如 node 环境单测）
 * 自动退化为 headless：事件折叠与 selector 派生照常工作，只是不挂 React 树。
 *
 * 交互约束全部在桥内完成：
 * - 连接有效性：sourceHandle 必须是 source 节点的 out 端口、targetHandle 必须是
 *   target 节点的 in 端口（端口数据只来自 CanvasNode.ports）；
 * - 非法连接/非法改接仅经 onNotice 发提示，不产生 AdapterEvent（不写 store）；
 * - 每次拖拽在 onNodeDragStart 分配新 token，随该次 position change 透传 coalesce；
 * - 改接（onReconnect）把 oldEdge.id + 新 Connection 折成 reconnect 事件。
 */
export function createFlowBridge(
  onEvent: (event: AdapterEvent) => void,
  onNotice?: (message: string) => void,
): FlowBridge {
  let root: Root | undefined;
  let instance: ReactFlowInstance<FlowNode, FlowEdge> | undefined;
  let latestCanvas: CanvasModel = { nodes: [], edges: [] };
  let latestSelection: CanvasSelection = { nodeIds: [], edgeIds: [] };
  let latestFocus: FlowFocus | undefined;
  let dragSeq = 0;
  let activeDragToken: string | undefined;
  let reconnecting = false;
  let resizing = false;
  let handledConnectionState: unknown;
  /** 当前非法拖动/缩放候选的本地预览；为空表示跟随最新合法 canvas */
  let dragPreviewPatches: NodeGeometryPatch[] | undefined;

  const notify = (message: string): void => {
    if (!onNotice) return;
    try {
      onNotice(message);
    } catch {
      // 提示通道异常不得影响画布交互
    }
  };

  /** 连接合法性只由当前 canvas 的端口方向决定；无端口数据一律拒绝 */
  const connectionIsValid = (connection: Connection | FlowEdge): boolean =>
    isValidFlowConnection(latestCanvas, connection);

  const handleNodesChange: OnNodesChange<FlowNode> = (changes) => {
    const list = changes.toArray();
    const resizeActive = list.some(
      (change) => change.type === 'dimensions' && change.resizing === true,
    );
    const resizeEnded = list.some(
      (change) => change.type === 'dimensions' && change.resizing === false,
    );
    if (resizeActive && !resizing) {
      resizing = true;
      dragSeq += 1;
      activeDragToken = `resize-${dragSeq}`;
    }
    // 模块拖动/缩放：位置与尺寸变化先合并为候选布局做净距 + 严格可路由校验，
    // 任一候选不满足则整次几何变更拒绝（不写 store、不产生历史）。
    const patchesById = new Map<string, NodeGeometryPatch>();
    for (const change of list) {
      if (change.type === 'position' && change.position != null) {
        const position = change.position as { x?: unknown; y?: unknown };
        const patch = patchesById.get(change.id) ?? { id: change.id };
        if (finite(position.x)) patch.x = position.x;
        if (finite(position.y)) patch.y = position.y;
        patchesById.set(change.id, patch);
      } else if (change.type === 'dimensions' && change.dimensions != null) {
        const dimensions = change.dimensions as { width?: unknown; height?: unknown };
        const patch = patchesById.get(change.id) ?? { id: change.id };
        if (finite(dimensions.width)) patch.w = dimensions.width;
        if (finite(dimensions.height)) patch.h = dimensions.height;
        patchesById.set(change.id, patch);
      }
    }
    let emitted: typeof changes | undefined = changes;
    let invalidPreview: NodeGeometryPatch[] | undefined;
    if (patchesById.size > 0) {
      const patches = [...patchesById.values()];
      if (!isCanvasMoveFeasible(latestCanvas, patches)) {
        // 非法候选：不写 store、不重算连线；仅本地预览红色半透明节点，
        // 几何变更丢弃，松手后由 dragStop/resizeEnd 清除预览回到最近合法位置。
        invalidPreview = patches;
        const remaining = list.filter((change) => {
          if (change.type === 'position' && change.position != null) return false;
          if (change.type === 'dimensions' && change.dimensions != null) return false;
          return true;
        });
        emitted =
          remaining.length > 0 ? new NodeChangeset<FlowNode>(remaining) : undefined;
      }
    }
    const hadPreview = dragPreviewPatches !== undefined;
    dragPreviewPatches = invalidPreview;
    if (emitted !== undefined) {
      for (const event of flowEventsFromNodeChanges(emitted, activeDragToken)) onEvent(event);
    }
    if (invalidPreview !== undefined || hadPreview) renderFlow();
    if (resizeEnded && resizing) {
      resizing = false;
      activeDragToken = undefined;
      if (dragPreviewPatches !== undefined) {
        dragPreviewPatches = undefined;
        renderFlow();
      }
    }
  };

  const handleEdgesChange: OnEdgesChange<FlowEdge> = (changes) => {
    for (const event of flowEventsFromEdgeChanges(changes)) onEvent(event);
  };

  const handleConnect: OnConnect = (connection) => {
    // React Flow 已由 isValidConnection 拦截非法连接；此处再守卫一次避免写入 store
    if (!connectionIsValid(connection)) {
      notify(INVALID_CONNECTION_NOTICE);
      return;
    }
    onEvent(flowEventFromConnection(connection));
  };

  const isRejectedHandleDrop = (state: FinalConnectionState): boolean =>
    state.isValid === false && state.toHandle != null;

  /** 取指针事件的视口坐标（鼠标/触摸事件均可） */
  const clientPointOf = (event: unknown): { x: number; y: number } | undefined => {
    if (!event || typeof event !== 'object') return undefined;
    const e = event as {
      clientX?: unknown;
      clientY?: unknown;
      touches?: ArrayLike<{ clientX?: unknown; clientY?: unknown }>;
      changedTouches?: ArrayLike<{ clientX?: unknown; clientY?: unknown }>;
    };
    if (finite(e.clientX) && finite(e.clientY)) return { x: e.clientX, y: e.clientY };
    const touch = e.changedTouches?.[0] ?? e.touches?.[0];
    if (touch && finite(touch.clientX) && finite(touch.clientY)) {
      return { x: touch.clientX, y: touch.clientY };
    }
    return undefined;
  };

  /**
   * 松手时落在端子上但连接非法才提示（落在空白画布视为取消）。
   * 方向不匹配时库可能不填 state.toHandle（例如拖到 src 型 handle），
   * 因而用 elementFromPoint 兜底判断指针下方是否确为端口 handle。
   * 改接拖拽期间先由 onConnectEnd 记录，再交给 onReconnectEnd 决定，避免同一次拖放提示两次。
   */
  const handleConnectEnd: OnConnectEnd = (event, state) => {
    if (reconnecting) return;
    if (state === handledConnectionState) return;
    handledConnectionState = state;
    if (isRejectedHandleDrop(state)) {
      notify(INVALID_CONNECTION_NOTICE);
      return;
    }
    if (state.isValid === false) {
      const point = clientPointOf(event);
      const element =
        point && typeof document !== 'undefined'
          ? document.elementFromPoint(point.x, point.y)
          : null;
      const handle = element?.closest?.('.react-flow__handle');
      if (handle && handle.closest('.react-flow__node')) notify(INVALID_CONNECTION_NOTICE);
    }
  };

  const handleReconnectStart: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onReconnectStart']> =
    () => {
      reconnecting = true;
    };

  const handleReconnect: OnReconnect<FlowEdge> = (oldEdge, connection) => {
    if (!connectionIsValid(connection)) {
      notify(INVALID_CONNECTION_NOTICE);
      return;
    }
    onEvent({
      type: 'reconnect',
      id: oldEdge.id,
      connection: {
        source: connection.source,
        sourceHandle: connection.sourceHandle,
        target: connection.target,
        targetHandle: connection.targetHandle,
      },
    });
  };

  const handleReconnectEnd: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onReconnectEnd']> = (
    _event,
    edge,
    handleType,
    state,
  ) => {
    reconnecting = false;
    if (state === handledConnectionState) return;
    handledConnectionState = state;
    if (!isRejectedHandleDrop(state)) return;
    const toHandle = state.toHandle;
    // 拖回原端点（未改变连接）不算非法改接
    if (toHandle) {
      const sameEndpoint =
        handleType === 'target'
          ? toHandle.nodeId === edge.target && (toHandle.id ?? null) === (edge.targetHandle ?? null)
          : toHandle.nodeId === edge.source && (toHandle.id ?? null) === (edge.sourceHandle ?? null);
      if (sameEndpoint) return;
    }
    notify(INVALID_CONNECTION_NOTICE);
  };

  const handleNodeDragStart: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onNodeDragStart']> =
    () => {
      dragSeq += 1;
      activeDragToken = `drag-${dragSeq}`;
    };

  const handleNodeDragStop: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onNodeDragStop']> =
    () => {
      activeDragToken = undefined;
      if (dragPreviewPatches !== undefined) {
        // 松手回到最近合法位置：丢弃非法预览，重新渲染最新合法 canvas（连线已冻结在该处）
        dragPreviewPatches = undefined;
        renderFlow();
      }
    };

  const handleInit: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onInit']> = (next) => {
    instance = next as unknown as ReactFlowInstance<FlowNode, FlowEdge>;
  };

  const handleSelectionChange: OnSelectionChangeFunc<FlowNode, FlowEdge> = ({ nodes, edges }) => {
    onEvent({
      type: 'select',
      ids: nodes.map((node) => node.id),
      edgeIds: edges.map((edge) => edge.id),
    });
  };

  // 受控模式下库通过 onNodesChange/onEdgesChange 发出 select change（本适配层只处理几何/删除），
  // 不会自行维护内部选中态；因此单击节点/连线/空白画布的选中语义必须由点击回调显式折成 select 事件，
  // 再经 store 回写受控节点的 selected 属性，保证检查器/工具条/诊断聚焦与画布选中一致。
  const handleNodeClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onNodeClick']> = (
    _event,
    node,
  ) => {
    onEvent({ type: 'select', ids: [node.id], edgeIds: [] });
  };

  // 双击子模块实例进入其内部作用域（事件折成 enter-subsystem，由装配层切换临时 UI 状态）
  const handleNodeDoubleClick: NonNullable<
    ReactFlowProps<FlowNode, FlowEdge>['onNodeDoubleClick']
  > = (_event, node) => {
    onEvent({ type: 'enter-subsystem', id: node.id });
  };

  const handleEdgeClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onEdgeClick']> = (
    _event,
    edge,
  ) => {
    onEvent({ type: 'select', ids: [], edgeIds: [edge.id] });
  };

  const handlePaneClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onPaneClick']> = () => {
    const current = latestSelection;
    if (current.nodeIds.length === 0 && current.edgeIds.length === 0) return;
    onEvent({ type: 'select', ids: [], edgeIds: [] });
  };

  const handleIsValidConnection: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['isValidConnection']> =
    (connection) => connectionIsValid(connection);

  const renderFlow = (): void => {
    if (!root) return;
    const baseNodes = toFlowNodes(latestCanvas, latestSelection, latestFocus);
    const nodes = applyFlowDragPreview(baseNodes, dragPreviewPatches);
    // 边始终按最新合法 canvas 派生：非法拖动预览期间连接线保持冻结不更新
    const edges = toFlowEdges(latestCanvas, latestSelection);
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
        onConnectEnd: handleConnectEnd,
        onReconnect: handleReconnect,
        onReconnectStart: handleReconnectStart,
        onReconnectEnd: handleReconnectEnd,
        onInit: handleInit,
        onNodeDragStart: handleNodeDragStart,
        onNodeDragStop: handleNodeDragStop,
        onNodeClick: handleNodeClick,
        onNodeDoubleClick: handleNodeDoubleClick,
        onEdgeClick: handleEdgeClick,
        onPaneClick: handlePaneClick,
        isValidConnection: handleIsValidConnection,
        edgesReconnectable: true,
        onSelectionChange: handleSelectionChange,
        snapToGrid: true,
        snapGrid: [GRID_SIZE, GRID_SIZE],
        fitView: true,
        fitViewOptions: { padding: 0.12, maxZoom: 1 },
      }, GRID_BACKGROUND),
    );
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
    update(canvas: CanvasModel, selection: CanvasSelection, focus?: FlowFocus): void {
      latestCanvas = canvas;
      latestSelection = selection;
      latestFocus = focus;
      dragPreviewPatches = undefined;
      renderFlow();
    },
    toFlowPosition(clientX: number, clientY: number): { x: number; y: number } | undefined {
      if (!instance || !finite(clientX) || !finite(clientY)) return undefined;
      try {
        const position = instance.screenToFlowPosition({ x: clientX, y: clientY });
        if (!finite(position.x) || !finite(position.y)) return undefined;
        return { x: position.x, y: position.y };
      } catch {
        return undefined;
      }
    },
    focusNode(id: string): void {
      if (!instance || typeof id !== 'string' || id.length === 0) return;
      const node = latestCanvas.nodes.find((item) => item.id === id);
      if (!node) return;
      const width = node.w ?? DEFAULT_NODE_WIDTH;
      const height = node.h ?? DEFAULT_NODE_HEIGHT;
      try {
        const current = instance.getZoom();
        const zoom = finite(current) ? Math.max(current, 0.75) : 1;
        instance.setCenter(node.x + width / 2, node.y + height / 2, { zoom, duration: 0 });
      } catch {
        // 实例未就绪（headless/jsdom）时静默 no-op
      }
    },
    destroy(): void {
      if (root) {
        root.unmount();
        root = undefined;
      }
      instance = undefined;
      latestCanvas = { nodes: [], edges: [] };
      latestSelection = { nodeIds: [], edgeIds: [] };
      latestFocus = undefined;
      activeDragToken = undefined;
      resizing = false;
      reconnecting = false;
      handledConnectionState = undefined;
      dragPreviewPatches = undefined;
    },
    isMounted(): boolean {
      return root !== undefined;
    },
  };
}

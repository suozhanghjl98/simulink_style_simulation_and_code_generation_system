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
import { createElement, useEffect, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Handle,
  useUpdateNodeInternals,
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
  type OnConnectStart,
  type OnEdgesChange,
  type OnNodesChange,
  type OnReconnect,
  type ReactFlowInstance,
  type ReactFlowProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { CanvasEdge, CanvasModel, CanvasNode, NodeAppearance, PortSpec } from '@ode/contracts';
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
import {
  evaluateOrthogonalRouting,
  isRoutingFeasible,
  sameSignalJunctionPoints,
  type RoutedEdge,
} from './routing';
import { resolveNodeAppearance } from './nodeAppearance';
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
  /** 匹配项红框高亮：未选中的对应节点输出 data-match-highlight="true" */
  matchHighlight?: boolean;
  /** 诊断/定位聚焦：节点根节点输出 data-node-focused="true" */
  focused?: boolean;
  /** 聚焦端口名（与 port.name 匹配）：Handle/label 输出聚焦标记 */
  focusedPort?: string;
  /** 拖动/缩放到非法位置时的预览标记：节点渲染半透明红色覆盖层，不写入 store */
  dragInvalid?: boolean;
  /** 是否显示输入/输出端口名文字（缺省仅 Compute 显示） */
  portLabelsVisible?: boolean;
  /** 是否薄型节点（Goto / From / Inport / Outport / Constant / SignalWrite / SignalRead）：高 1.5 格、中心落在格线上 */
  thin?: boolean;
  /** 外观自定义颜色：缺省字段回退到块类型默认配色 */
  appearance?: NodeAppearance;
  /** 右键拖动复制预览副本（不写入文档；仅本地 ghost 渲染） */
  ghost?: boolean;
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
function OdeBlockNode({ id, data, selected }: NodeProps): ReactElement {
  const flow = data as unknown as FlowNodeData;
  const ports = flow.ports ?? [];
  // React Flow 13 以缓存的 handleBounds 判定边端点是否存在；端口集合变化（如勾选使能端口
  // 新增 en）后必须显式重测，否则指向新端口的边在本次会话内被边渲染器跳过，直到重挂载才出现。
  const updateNodeInternals = useUpdateNodeInternals();
  const portSignature = ports.map((port) => `${port.direction}:${port.name}`).join('\u0000');
  useEffect(() => {
    updateNodeInternals(id);
  }, [id, portSignature, updateNodeInternals]);
  const focused = flow.focused === true;
  const focusedPort = focused ? flow.focusedPort : undefined;
  const dragInvalid = flow.dragInvalid === true;
  const ghost = flow.ghost === true;
  const matchHighlight = flow.matchHighlight === true;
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
  // 外观配色：自定义颜色优先，缺省按块类型默认配色
  const colors = resolveNodeAppearance(flow.blockType, flow.appearance);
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
        color: colors.text,
        // Goto / From 容器透明，填充与描边交给内联 SVG 五边形
        ...(shapePoints === undefined
          ? { backgroundColor: colors.background, borderColor: colors.border }
          : {}),
      },
      'data-block-type': flow.blockType,
      ...(compact ? { 'data-compact': 'true' } : {}),
      ...(thin ? { 'data-thin': 'true' } : {}),
      ...(focused ? { 'data-node-focused': 'true' } : {}),
      ...(matchHighlight ? { 'data-match-highlight': 'true' } : {}),
      ...(dragInvalid ? { 'data-drag-invalid': 'true' } : {}),
      ...(ghost ? { 'data-ghost': 'true' } : {}),
    },
    // 选中模块后显示缩放控制点；拖拽产生的尺寸/位置变化经 onNodesChange 写回 view
    createElement(NodeResizer as unknown as (props: Record<string, unknown>) => ReactElement, {
      isVisible: selected === true && !ghost,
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
              fill: colors.background,
              stroke: colors.border,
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
  matchIds?: ReadonlySet<string>,
): FlowNode[] {
  const selected = new Set(selection.nodeIds);
  const focusedId = focus?.id;
  const focusedPort = focus?.port;
  return canvas.nodes.map((node): FlowNode => {
    const data = (node.data ?? {}) as unknown as Partial<FlowNodeData>;
    const isFocused = focusedId !== undefined && focusedId === node.id;
    // 匹配红框只给未选中节点：选中节点保留蓝框，不叠加红框
    const matchHighlight = matchIds?.has(node.id) === true && !selected.has(node.id);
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
        ...(data.appearance !== undefined ? { appearance: data.appearance } : {}),
        portLabelsVisible:
          typeof data.portLabelsVisible === 'boolean'
            ? data.portLabelsVisible
            : data.blockType === 'Compute' || data.type === 'Compute',
        ...(matchHighlight ? { matchHighlight: true } : {}),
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

/** 目标输入端口是否已被其它连线占用（excludeEdgeId 用于改接时排除正在拖动的原线） */
export function isTargetPortOccupied(
  canvas: CanvasModel,
  connection: FlowConnectionLike,
  excludeEdgeId?: string,
): boolean {
  const targetHandle = connection.targetHandle ?? undefined;
  return canvas.edges.some(
    (edge) =>
      edge.id !== excludeEdgeId &&
      edge.target === connection.target &&
      (edge.targetHandle ?? undefined) === targetHandle,
  );
}

/**
 * 画布连接合法性：sourceHandle 必须是 source 节点的 out 端口、targetHandle 必须是
 * target 节点的 in 端口，且目标输入端口不得已有其它入线（单驱动）；
 * 节点不存在或无端口数据时一律为 false。
 */
export function isValidFlowConnection(
  canvas: CanvasModel,
  connection: FlowConnectionLike,
  excludeEdgeId?: string,
): boolean {
  const sourceHandle = connection.sourceHandle ?? undefined;
  const targetHandle = connection.targetHandle ?? undefined;
  if (!connection.source || !connection.target || !sourceHandle || !targetHandle) return false;
  const sourceNode = canvas.nodes.find((node) => node.id === connection.source);
  const targetNode = canvas.nodes.find((node) => node.id === connection.target);
  if (!sourceNode || !targetNode) return false;
  const outPort = (sourceNode.ports ?? []).find((port) => port.name === sourceHandle);
  const inPort = (targetNode.ports ?? []).find((port) => port.name === targetHandle);
  if (outPort?.direction !== 'out' || inPort?.direction !== 'in') return false;
  return !isTargetPortOccupied(canvas, connection, excludeEdgeId);
}

/**
 * 从输入端口拖到某条信号线上时的连接解析：
 * 取该信号线原源端（source 块及其输出端口）作为新连线的源，输入端口作为目标，
 * 从而在同一输出端口上形成分支；沿用端口方向与目标端口单驱动校验。
 */
export function resolveConnectionFromEdgeDrop(
  canvas: CanvasModel,
  edgeId: string,
  fromTarget: { nodeId: string; handleId: string },
): FlowConnectionLike | undefined {
  const edge = canvas.edges.find((item) => item.id === edgeId);
  if (!edge) return undefined;
  const sourceNode = canvas.nodes.find((node) => node.id === edge.source);
  const sourceHandle =
    edge.sourceHandle ?? sourceNode?.ports.find((port) => port.direction === 'out')?.name;
  if (!sourceHandle) return undefined;
  const connection: FlowConnectionLike = {
    source: edge.source,
    sourceHandle,
    target: fromTarget.nodeId,
    targetHandle: fromTarget.handleId,
  };
  return isValidFlowConnection(canvas, connection) ? connection : undefined;
}

export interface FlowBridge {
  mount(container: unknown): void;
  update(
    canvas: CanvasModel,
    selection: CanvasSelection,
    focus?: FlowFocus,
    matchIds?: ReadonlySet<string>,
  ): void;
  /** 屏幕坐标 → flow 坐标（块库拖入落点）；实例未就绪/headless 时返回 undefined */
  toFlowPosition(clientX: number, clientY: number): { x: number; y: number } | undefined;
  /** 居中显示节点；实例未就绪/headless 时静默 no-op */
  focusNode(id: string): void;
  destroy(): void;
  isMounted(): boolean;
}

const INVALID_CONNECTION_NOTICE = '只能从输出端口连接到输入端口';
const MULTI_DRIVE_CONNECTION_NOTICE = '输入端口只能连接一条信号线';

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

/** 按与 toFlowNodes / 拖动门禁完全一致的规则应用几何补丁，返回量化后的节点几何 */
export function applyNodeGeometryPatches(
  canvas: CanvasModel,
  patches: readonly NodeGeometryPatch[],
  grid: number = GRID_SIZE,
): { nodes: CanvasNode[]; moved: Set<string> } {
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
  return { nodes, moved };
}

export interface CanvasMoveEvaluation {
  feasible: boolean;
  /** 量化后的节点几何；仅 feasible 为 true 时用于评分 */
  nodes: CanvasNode[];
  /** 已求得的路由结果；仅 feasible 为 true 时与输入边一一对应且完整 */
  routed: readonly RoutedEdge[];
}

function clearanceConflict(
  nodes: readonly CanvasNode[],
  moved: ReadonlySet<string>,
  grid: number,
): boolean {
  for (const node of nodes) {
    if (!moved.has(node.id)) continue;
    const nodeThin = nodeIsThin(node);
    for (const other of nodes) {
      if (other.id === node.id) continue;
      // 薄型参与的冲突判定额外间距为 0（仅禁止矩形相交）；普通节点之间仍保留一格净距
      const gap = nodeThin || nodeIsThin(other) ? 0 : grid;
      if (rectsConflict(node, other, gap)) return true;
    }
  }
  return false;
}

/**
 * 候选几何是否存在模块净距冲突（与 evaluateCanvasMove 同口径，不触发全量路由）。
 * 供自动微调在候选排序阶段做廉价预筛，避免必败候选消耗路由预算。
 */
export function hasCanvasMoveClearanceConflict(
  canvas: CanvasModel,
  patches: readonly NodeGeometryPatch[],
  grid: number = GRID_SIZE,
): boolean {
  const { nodes, moved } = applyNodeGeometryPatches(canvas, patches, grid);
  return clearanceConflict(nodes, moved, grid);
}

/**
 * 候选拖动评估：净距 + 全部连线严格可路由，并复用同一次路由结果供评分使用。
 * 与 `isCanvasMoveFeasible` 完全同口径，避免「校验一遍、评分再算一遍」的重复全量路由。
 */
export function evaluateCanvasMove(
  canvas: CanvasModel,
  patches: readonly NodeGeometryPatch[],
  grid: number = GRID_SIZE,
): CanvasMoveEvaluation {
  const { nodes, moved } = applyNodeGeometryPatches(canvas, patches, grid);
  if (clearanceConflict(nodes, moved, grid)) {
    return { feasible: false, nodes, routed: [] };
  }
  const routed = evaluateOrthogonalRouting(nodes, canvas.edges, {
    grid,
    stopOnInfeasible: true,
  });
  return { feasible: routed.feasible, nodes, routed: routed.edges };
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
  return evaluateCanvasMove(canvas, patches, grid).feasible;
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

/** 右键拖动复制预览用的合成节点/边 ID 前缀（仅本地渲染，不写入文档） */
export const DUPLICATE_GHOST_PREFIX = '__duplicate_ghost__';

export interface FlowRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 框选命中：返回与 flow 矩形相交（部分包含即可）的节点 ID，顺序与 `canvas.nodes` 一致。
 * 纯函数；矩形宽高非正时返回空数组。
 */
export function canvasNodesInRect(canvas: CanvasModel, rect: FlowRect): string[] {
  if (!(rect.w > 0) || !(rect.h > 0)) return [];
  const ids: string[] = [];
  for (const node of canvas.nodes) {
    const w = finite(node.w) ? node.w : DEFAULT_NODE_WIDTH;
    const h = finite(node.h) ? node.h : DEFAULT_NODE_HEIGHT;
    const overlaps =
      node.x < rect.x + rect.w &&
      node.x + w > rect.x &&
      node.y < rect.y + rect.h &&
      node.y + h > rect.y;
    if (overlaps) ids.push(node.id);
  }
  return ids;
}

export interface DuplicateGhostPlan {
  /** 原画布 + 预览副本节点 + 副本内部连线（用于派生 ghost 节点/边） */
  readonly synthetic: CanvasModel;
  readonly ghostNodeIds: readonly string[];
  readonly ghostEdgeIds: readonly string[];
  /** 副本落点是否满足与“移动”同口径的净距 + 严格可路由校验 */
  readonly feasible: boolean;
}

/**
 * 右键拖动复制的预览计划（纯函数）：
 * - 副本保持原块几何并整体平移 `delta`（按网格量化），原块保持不动；
 * - 选中块之间的内部连线一并复制为新 ghost 边（端点重映射到 ghost 节点）；
 * - 可行性校验：把副本与副本内部连线加入合成画布，复用 `isCanvasMoveFeasible`
 *   检查副本与所有原块/副本的净距（含原块占位，避免副本落回原块位置）及严格可路由。
 */
export function planDuplicateGhost(
  canvas: CanvasModel,
  sourceIds: readonly string[],
  delta: { x: number; y: number },
  grid: number = GRID_SIZE,
): DuplicateGhostPlan | undefined {
  const sourceSet = new Set(sourceIds.filter((id) => typeof id === 'string' && id.length > 0));
  const originals = canvas.nodes.filter((node) => sourceSet.has(node.id));
  if (originals.length === 0) return undefined;
  const dx = quantizeToGrid(finite(delta.x) ? delta.x : 0, grid);
  const dy = quantizeToGrid(finite(delta.y) ? delta.y : 0, grid);
  const ghostId = (id: string): string => `${DUPLICATE_GHOST_PREFIX}${id}`;
  const copies: CanvasNode[] = originals.map((node) => ({
    ...node,
    id: ghostId(node.id),
    x: node.x + dx,
    y: node.y + dy,
  }));
  const internalEdges = canvas.edges.filter(
    (edge) => sourceSet.has(edge.source) && sourceSet.has(edge.target),
  );
  const ghostEdges: CanvasEdge[] = internalEdges.map((edge) => {
    const { points: _points, ...rest } = edge;
    void _points;
    return {
      ...rest,
      id: `${DUPLICATE_GHOST_PREFIX}${edge.id}`,
      source: ghostId(edge.source),
      target: ghostId(edge.target),
    };
  });
  const synthetic: CanvasModel = {
    nodes: [...canvas.nodes, ...copies],
    edges: [...canvas.edges, ...ghostEdges],
  };
  const patches: NodeGeometryPatch[] = copies.map((copy) => ({
    id: copy.id,
    x: copy.x,
    y: copy.y,
  }));
  const feasible = isCanvasMoveFeasible(synthetic, patches, grid);
  return {
    synthetic,
    ghostNodeIds: copies.map((copy) => copy.id),
    ghostEdgeIds: ghostEdges.map((edge) => edge.id),
    feasible,
  };
}

/** 右键拖动：在选中模块上拖动 → 整组副本预览；在信号线上拖动 → 从原线源端拉新连线 */
interface DuplicateRightGesture {
  kind: 'duplicate';
  startX: number;
  startY: number;
  nodeIds: string[];
  moved: boolean;
  delta: { x: number; y: number };
  plan?: DuplicateGhostPlan;
}

interface ConnectRightGesture {
  kind: 'connect';
  startX: number;
  startY: number;
  edgeId: string;
  source: string;
  sourceHandle: string;
  moved: boolean;
  target?: { nodeId: string; handleId: string; handleEl: Element };
}

type RightGesture = DuplicateRightGesture | ConnectRightGesture;

/** 左键空白处拖动框选（自实现，不依赖库的受控 select changes） */
interface BoxGesture {
  startX: number;
  startY: number;
  moved: boolean;
  boxEl?: HTMLDivElement;
}

const RIGHT_DRAG_THRESHOLD = 4;
const BOX_DRAG_THRESHOLD = 4;
const NOTICE_DUPLICATE_INVALID = '目标位置不可用，未创建副本';
const NOTICE_CONNECTION_EXISTS = '该连接已存在';

/**
 * 创建库桥接。非 DOM 容器或缺 ResizeObserver 的环境（如 node 环境单测）
 * 自动退化为 headless：事件折叠与 selector 派生照常工作，只是不挂 React 树。
 *
 * 交互约束全部在桥内完成：
 * - 连接有效性：sourceHandle 必须是 source 节点的 out 端口、targetHandle 必须是
 *   target 节点的 in 端口（端口数据只来自 CanvasNode.ports），且目标输入端口单驱动；
 * - 非法连接/非法改接仅经 onNotice 发提示，不产生 AdapterEvent（不写 store）；
 * - 每次拖拽在 onNodeDragStart 分配新 token，随该次 position change 透传 coalesce；
 * - 改接（onReconnect）把 oldEdge.id + 新 Connection 折成 reconnect 事件；
 * - 左键空白拖动自绘选择框并框选模块；右键在选中模块/信号线上拖动分别触发
 *   整组副本预览（松手创建副本）与从原线源端拉新连线（松手连接到输入端口）。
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
  let latestMatchIds: ReadonlySet<string> | undefined;
  let dragSeq = 0;
  let activeDragToken: string | undefined;
  let reconnecting = false;
  let reconnectingEdgeId: string | undefined;
  let resizing = false;
  let handledConnectionState: unknown;
  /** 当前非法拖动/缩放候选的本地预览；为空表示跟随最新合法 canvas */
  let dragPreviewPatches: NodeGeometryPatch[] | undefined;

  /* ------------------- 本地交互状态（框选 / 右键拖动） ------------------- */
  let hostElement: HTMLElement | undefined;
  let spacePressed = false;
  let suppressContextUntil = 0;
  let suppressPaneClickUntil = 0;
  let highlightedHandle: Element | undefined;
  let highlightedEdge: Element | undefined;
  /** 从输入端口（target handle）发起的连线拖拽起点，用于识别拖到信号线的分支连接 */
  let connectFromTarget: { nodeId: string; handleId: string } | undefined;
  let previewSvg: SVGSVGElement | undefined;
  let previewPath: SVGPathElement | undefined;
  let selectionBoxEl: HTMLDivElement | undefined;
  let rightGesture: RightGesture | undefined;
  let boxGesture: BoxGesture | undefined;

  const notify = (message: string): void => {
    if (!onNotice) return;
    try {
      onNotice(message);
    } catch {
      // 提示通道异常不得影响画布交互
    }
  };

  /** 连接合法性由当前 canvas 的端口方向与目标端口单驱动决定；改接时排除原线 */
  const connectionIsValid = (
    connection: Connection | FlowEdge,
    excludeEdgeId?: string,
  ): boolean => isValidFlowConnection(latestCanvas, connection, excludeEdgeId ?? reconnectingEdgeId);

  const rejectionNoticeOf = (
    connection: FlowConnectionLike,
    excludeEdgeId?: string,
  ): string =>
    isTargetPortOccupied(latestCanvas, connection, excludeEdgeId ?? reconnectingEdgeId)
      ? MULTI_DRIVE_CONNECTION_NOTICE
      : INVALID_CONNECTION_NOTICE;

  const rejectionNoticeForHandle = (
    handle: { nodeId: string; id?: string | null } | null | undefined,
    excludeEdgeId?: string,
  ): string =>
    handle &&
    isTargetPortOccupied(
      latestCanvas,
      { source: '', target: handle.nodeId, targetHandle: handle.id ?? undefined },
      excludeEdgeId ?? reconnectingEdgeId,
    )
      ? MULTI_DRIVE_CONNECTION_NOTICE
      : INVALID_CONNECTION_NOTICE;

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
      notify(rejectionNoticeOf(connection));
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

  const handleConnectStart: OnConnectStart = (_event, params) => {
    connectFromTarget =
      params.handleType === 'target' && params.nodeId && params.handleId
        ? { nodeId: params.nodeId, handleId: params.handleId }
        : undefined;
  };

  const clearHighlightedEdge = (): void => {
    if (highlightedEdge) {
      highlightedEdge.classList.remove('ode-edge-drop-target');
      highlightedEdge = undefined;
    }
  };

  /** 指针正下方的信号线元素（端口在节点层、位于连线层之上，故命中端口时不会误判为信号线） */
  const edgeElementAt = (point: { x: number; y: number }): Element | undefined => {
    const element = ownerDocument()?.elementFromPoint(point.x, point.y);
    const edgeEl =
      element && typeof element.closest === 'function'
        ? element.closest('.react-flow__edge')
        : null;
    return edgeEl && hostElement?.contains(edgeEl) ? edgeEl : undefined;
  };

  /** 从输入端口拖线期间，悬停可分支的信号线时高亮该线 */
  const updateEdgeDropHighlight = (point: { x: number; y: number }): void => {
    const fromTarget = connectFromTarget;
    const edgeEl = fromTarget ? edgeElementAt(point) : undefined;
    const next =
      edgeEl &&
      fromTarget &&
      resolveConnectionFromEdgeDrop(
        latestCanvas,
        edgeEl.getAttribute('data-id') ?? '',
        fromTarget,
      )
        ? edgeEl
        : undefined;
    if (highlightedEdge === next) return;
    clearHighlightedEdge();
    if (next) {
      next.classList.add('ode-edge-drop-target');
      highlightedEdge = next;
    }
  };

  /**
   * 松手时落在端子上但连接非法才提示（落在空白画布视为取消）。
   * 从输入端口拖到信号线上时，取该线原源端作为新连线源端形成分支（库中无合法 handle 的落点）；
   * 方向不匹配时库可能不填 state.toHandle（例如拖到 src 型 handle），
   * 因而用 elementFromPoint 兜底判断指针下方是否确为端口 handle。
   * 改接拖拽期间先由 onConnectEnd 记录，再交给 onReconnectEnd 决定，避免同一次拖放提示两次。
   */
  const handleConnectEnd: OnConnectEnd = (event, state) => {
    const fromTarget = connectFromTarget;
    connectFromTarget = undefined;
    clearHighlightedEdge();
    if (reconnecting) return;
    if (state === handledConnectionState) return;
    handledConnectionState = state;
    const point = clientPointOf(event);
    if (point && fromTarget && state.isValid !== true) {
      const edgeEl = edgeElementAt(point);
      if (edgeEl) {
        const connection = resolveConnectionFromEdgeDrop(
          latestCanvas,
          edgeEl.getAttribute('data-id') ?? '',
          fromTarget,
        );
        if (connection) {
          onEvent({ type: 'connect', connection });
          return;
        }
        notify(rejectionNoticeForHandle({ nodeId: fromTarget.nodeId, id: fromTarget.handleId }));
        return;
      }
    }
    if (isRejectedHandleDrop(state)) {
      notify(rejectionNoticeForHandle(state.toHandle));
      return;
    }
    if (state.isValid === false) {
      const element =
        point && typeof document !== 'undefined'
          ? document.elementFromPoint(point.x, point.y)
          : null;
      const handle = element?.closest?.('.react-flow__handle');
      if (handle && handle.closest('.react-flow__node')) {
        notify(
          rejectionNoticeForHandle({
            nodeId: handle.closest('.react-flow__node')?.getAttribute('data-id') ?? '',
            id:
              handle.getAttribute('data-handleid') ??
              handle.getAttribute('data-handle') ??
              null,
          }),
        );
      }
    }
  };

  const handleReconnectStart: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onReconnectStart']> =
    (_event, edge) => {
      reconnecting = true;
      reconnectingEdgeId = edge.id;
      connectFromTarget = undefined;
      clearHighlightedEdge();
    };

  const handleReconnect: OnReconnect<FlowEdge> = (oldEdge, connection) => {
    if (!connectionIsValid(connection, oldEdge.id)) {
      notify(rejectionNoticeOf(connection, oldEdge.id));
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
    reconnectingEdgeId = undefined;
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
    notify(
      handleType === 'target'
        ? rejectionNoticeForHandle(toHandle, edge.id)
        : INVALID_CONNECTION_NOTICE,
    );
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

  // 选中语义全部由本桥显式折成 select 事件（节点/连线点击、组合键多选、空白框选），
  // 不订阅库的 onSelectionChange：受控模式下库内部仍会按自己的规则（普通单选、Ctrl 前置、
  // 不认识 Shift）维护一份选中态并回调，既会改变选中顺序，也会覆盖 Shift 追加多选的结果。

  const handleNodeClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onNodeClick']> = (
    event,
    node,
  ) => {
    // Ctrl/Cmd/Shift 点击：切换多选（保留其余已选模块/连线）
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      const current = latestSelection.nodeIds;
      const next = current.includes(node.id)
        ? current.filter((id) => id !== node.id)
        : [...current, node.id];
      onEvent({ type: 'select', ids: next, edgeIds: [...latestSelection.edgeIds] });
      return;
    }
    onEvent({ type: 'select', ids: [node.id], edgeIds: [] });
  };

  // 双击子模块实例进入其内部作用域（事件折成 enter-subsystem，由装配层切换临时 UI 状态）
  const handleNodeDoubleClick: NonNullable<
    ReactFlowProps<FlowNode, FlowEdge>['onNodeDoubleClick']
  > = (_event, node) => {
    onEvent({ type: 'enter-subsystem', id: node.id });
  };

  const handleEdgeClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onEdgeClick']> = (
    event,
    edge,
  ) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      const current = latestSelection.edgeIds;
      const next = current.includes(edge.id)
        ? current.filter((id) => id !== edge.id)
        : [...current, edge.id];
      onEvent({ type: 'select', ids: [...latestSelection.nodeIds], edgeIds: next });
      return;
    }
    onEvent({ type: 'select', ids: [], edgeIds: [edge.id] });
  };

  const handlePaneClick: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['onPaneClick']> = () => {
    // 框选/右键拖动结束后的瞬时 pane click 不覆盖刚写入的选中态
    if (Date.now() < suppressPaneClickUntil) return;
    const current = latestSelection;
    if (current.nodeIds.length === 0 && current.edgeIds.length === 0) return;
    onEvent({ type: 'select', ids: [], edgeIds: [] });
  };

  const handleIsValidConnection: NonNullable<ReactFlowProps<FlowNode, FlowEdge>['isValidConnection']> =
    (connection) => connectionIsValid(connection);

  /* ------------------------- 视图坐标与 DOM 工具 ------------------------- */

  const ownerDocument = (): Document | undefined => {
    const fromHost = hostElement?.ownerDocument;
    if (fromHost) return fromHost;
    return typeof document !== 'undefined' ? document : undefined;
  };

  const currentViewport = (): { x: number; y: number; zoom: number } => {
    try {
      const raw = instance?.getViewport();
      if (raw && finite(raw.x) && finite(raw.y) && finite(raw.zoom) && raw.zoom > 0) {
        return { x: raw.x, y: raw.y, zoom: raw.zoom };
      }
    } catch {
      // 实例未就绪时使用默认视口
    }
    return { x: 0, y: 0, zoom: 1 };
  };

  const currentZoom = (): number => currentViewport().zoom;

  const clientToFlow = (clientX: number, clientY: number): { x: number; y: number } | undefined => {
    if (instance) {
      try {
        const position = instance.screenToFlowPosition({ x: clientX, y: clientY });
        if (finite(position.x) && finite(position.y)) return position;
      } catch {
        // 回退到手工换算
      }
    }
    if (!hostElement) return undefined;
    const viewport = currentViewport();
    const rect = hostElement.getBoundingClientRect();
    return {
      x: (clientX - rect.left - viewport.x) / viewport.zoom,
      y: (clientY - rect.top - viewport.y) / viewport.zoom,
    };
  };

  const clientToFlowDelta = (dx: number, dy: number): { x: number; y: number } => {
    const zoom = currentZoom();
    return { x: dx / zoom, y: dy / zoom };
  };

  const flowPointToClient = (x: number, y: number): { x: number; y: number } | undefined => {
    if (!hostElement) return undefined;
    const viewport = currentViewport();
    const rect = hostElement.getBoundingClientRect();
    return {
      x: rect.left + x * viewport.zoom + viewport.x,
      y: rect.top + y * viewport.zoom + viewport.y,
    };
  };

  /** 右键复制预览副本（ghost 节点 + 副本内部连线）；非复制拖动期间返回空 */
  const duplicateGhostOverlay = (): { nodes: FlowNode[]; edges: FlowEdge[] } => {
    const gesture = rightGesture;
    if (!gesture || gesture.kind !== 'duplicate' || !gesture.moved || !gesture.plan) {
      return { nodes: [], edges: [] };
    }
    const plan = gesture.plan;
    const ghostNodeSet = new Set(plan.ghostNodeIds);
    const ghostEdgeSet = new Set(plan.ghostEdgeIds);
    const nodes: FlowNode[] = toFlowNodes(plan.synthetic, latestSelection, latestFocus)
      .filter((node) => ghostNodeSet.has(node.id))
      .map((node) => ({
        ...node,
        className: 'ode-ghost-node',
        selectable: false,
        draggable: false,
        connectable: false,
        focusable: false,
        zIndex: 1000,
        data: {
          ...node.data,
          ghost: true,
          ...(plan.feasible ? {} : { dragInvalid: true }),
        },
      }));
    const edges: FlowEdge[] = toFlowEdges(plan.synthetic, latestSelection)
      .filter((edge) => ghostEdgeSet.has(edge.id))
      .map((edge) => {
        const data = edge.data ?? { points: [] };
        return {
          ...edge,
          className: 'ode-ghost-edge',
          selectable: false,
          focusable: false,
          data: {
            points: [],
            ...(data.sourcePoint ? { sourcePoint: data.sourcePoint } : {}),
            ...(data.targetPoint ? { targetPoint: data.targetPoint } : {}),
          },
        };
      });
    return { nodes, edges };
  };

  const renderFlow = (): void => {
    if (!root) return;
    const baseNodes = toFlowNodes(latestCanvas, latestSelection, latestFocus, latestMatchIds);
    const nodes = applyFlowDragPreview(baseNodes, dragPreviewPatches);
    // 边始终按最新合法 canvas 派生：非法拖动预览期间连接线保持冻结不更新
    const edges = toFlowEdges(latestCanvas, latestSelection);
    const ghost = duplicateGhostOverlay();
    root.render(
      createElement(Flow, {
        nodes: ghost.nodes.length > 0 ? [...nodes, ...ghost.nodes] : nodes,
        edges: ghost.edges.length > 0 ? [...edges, ...ghost.edges] : edges,
        defaultEdges: edges,
        nodeTypes: NODE_TYPES,
        edgeTypes: EDGE_TYPES,
        onNodesChange: handleNodesChange,
        onEdgesChange: handleEdgesChange,
        onConnect: handleConnect,
        onConnectStart: handleConnectStart,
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
        snapToGrid: true,
        snapGrid: [GRID_SIZE, GRID_SIZE],
        // 左键留给框选/拖拽：仅中键平移（空格+左键仍可平移）；右键拖动用于复制/拉线，不允许平移
        panOnDrag: [1],
        // 自带框选/删除键全部关闭：框选由桥内自绘实现（避免受控 select changes 的陈旧选中态），
        // 删除由装配层全局 keydown 统一折成原子批量删除（避免与库内置删除重复触发）
        selectionOnDrag: false,
        selectionKeyCode: null,
        deleteKeyCode: null,
        fitView: true,
        fitViewOptions: { padding: 0.12, maxZoom: 1 },
      }, GRID_BACKGROUND),
    );
  };

  /* ----------------------------- 左键空白框选 ----------------------------- */

  const removeSelectionBox = (): void => {
    if (selectionBoxEl) {
      selectionBoxEl.remove();
      selectionBoxEl = undefined;
    }
  };

  /** 指针是否落在可开始框选的空白区域（画布内、非节点/连线/端口/面板） */
  const isPaneDragTarget = (target: EventTarget | null): boolean => {
    if (!target || typeof (target as Element).closest !== 'function') return false;
    const element = target as Element;
    if (!hostElement || !hostElement.contains(element)) return false;
    if (!element.closest('.react-flow')) return false;
    return (
      element.closest(
        '.react-flow__node, .react-flow__edge, .react-flow__handle, .react-flow__panel, ' +
          '.react-flow__controls, .react-flow__minimap, .react-flow__connection, ' +
          '.react-flow__resize-control, .react-flow__selection, .nopan, .nodrag, ' +
          'input, textarea, select, button, a',
      ) === null
    );
  };

  const updateBoxGesture = (event: PointerEvent): void => {
    const gesture = boxGesture;
    if (!gesture) return;
    if (!gesture.moved) {
      if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < BOX_DRAG_THRESHOLD) {
        return;
      }
      gesture.moved = true;
      const doc = ownerDocument();
      if (doc?.body) {
        const box = doc.createElement('div');
        box.className = 'ode-selection-box';
        box.setAttribute('data-testid', 'ode-selection-box');
        box.setAttribute('aria-hidden', 'true');
        doc.body.appendChild(box);
        gesture.boxEl = box;
        selectionBoxEl = box;
      }
    }
    const el = gesture.boxEl;
    if (!el) return;
    el.style.left = `${Math.min(gesture.startX, event.clientX)}px`;
    el.style.top = `${Math.min(gesture.startY, event.clientY)}px`;
    el.style.width = `${Math.abs(event.clientX - gesture.startX)}px`;
    el.style.height = `${Math.abs(event.clientY - gesture.startY)}px`;
  };

  const finishBoxGesture = (event: PointerEvent): void => {
    const gesture = boxGesture;
    if (!gesture) return;
    boxGesture = undefined;
    removeSelectionBox();
    suppressPaneClickUntil = Date.now() + 300;
    if (!gesture.moved) {
      // 空白处单击：清空选中（与原 onPaneClick 语义一致）
      if (latestSelection.nodeIds.length > 0 || latestSelection.edgeIds.length > 0) {
        onEvent({ type: 'select', ids: [], edgeIds: [] });
      }
      return;
    }
    const left = Math.min(gesture.startX, event.clientX);
    const top = Math.min(gesture.startY, event.clientY);
    const right = Math.max(gesture.startX, event.clientX);
    const bottom = Math.max(gesture.startY, event.clientY);
    const a = clientToFlow(left, top);
    const b = clientToFlow(right, bottom);
    if (!a || !b) return;
    const ids = canvasNodesInRect(latestCanvas, { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
    const same =
      ids.length === latestSelection.nodeIds.length &&
      latestSelection.edgeIds.length === 0 &&
      ids.every((id, index) => latestSelection.nodeIds[index] === id);
    if (!same) onEvent({ type: 'select', ids, edgeIds: [] });
  };

  /* ------------------------- 右键拖动：复制 / 拉线 ------------------------- */

  const clearHighlightedHandle = (): void => {
    if (highlightedHandle) {
      highlightedHandle.classList.remove('ode-port-drop-target');
      highlightedHandle = undefined;
    }
  };

  const removeConnectPreview = (): void => {
    if (previewSvg) {
      previewSvg.remove();
      previewSvg = undefined;
      previewPath = undefined;
    }
  };

  const ensureConnectPreview = (): SVGSVGElement | undefined => {
    const doc = ownerDocument();
    if (!doc?.body) return undefined;
    if (previewSvg && previewSvg.isConnected) return previewSvg;
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ode-right-connect-preview');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'ode-right-connect-preview-path');
    svg.appendChild(path);
    doc.body.appendChild(svg);
    previewSvg = svg;
    previewPath = path;
    return svg;
  };

  const cancelRightGesture = (): void => {
    if (!rightGesture) return;
    rightGesture = undefined;
    clearHighlightedHandle();
    removeConnectPreview();
    suppressContextUntil = 0;
    renderFlow();
  };

  /**
   * 右键按下：
   * - 已选中的模块 → 整组复制拖动（未选中节点不触发，保持现有选择不变）；
   * - 信号线 → 从原线 source 端拉出一条新连接预览。
   */
  const handleRightPointerDown = (event: PointerEvent): void => {
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    const nodeEl = target.closest('.react-flow__node');
    if (nodeEl) {
      const nodeId = nodeEl.getAttribute('data-id') ?? '';
      if (!nodeId || nodeId.startsWith(DUPLICATE_GHOST_PREFIX)) return;
      if (!latestSelection.nodeIds.includes(nodeId)) return;
      rightGesture = {
        kind: 'duplicate',
        startX: event.clientX,
        startY: event.clientY,
        nodeIds: [...latestSelection.nodeIds],
        moved: false,
        delta: { x: 0, y: 0 },
      };
      suppressContextUntil = Date.now() + 1000;
      return;
    }
    const edgeEl = target.closest('.react-flow__edge');
    const edgeId = edgeEl?.getAttribute('data-id') ?? '';
    if (!edgeId) return;
    const edge = latestCanvas.edges.find((item) => item.id === edgeId);
    if (!edge) return;
    const sourceNode = latestCanvas.nodes.find((node) => node.id === edge.source);
    const sourceHandle =
      edge.sourceHandle ?? sourceNode?.ports.find((port) => port.direction === 'out')?.name;
    if (!sourceNode || !sourceHandle) return;
    rightGesture = {
      kind: 'connect',
      startX: event.clientX,
      startY: event.clientY,
      edgeId,
      source: edge.source,
      sourceHandle,
      moved: false,
    };
    suppressContextUntil = Date.now() + 1000;
  };

  const updateDuplicateGesture = (gesture: DuplicateRightGesture, event: PointerEvent): void => {
    const flowDelta = clientToFlowDelta(event.clientX - gesture.startX, event.clientY - gesture.startY);
    gesture.delta = {
      x: quantizeToGrid(flowDelta.x),
      y: quantizeToGrid(flowDelta.y),
    };
    gesture.plan = planDuplicateGhost(latestCanvas, gesture.nodeIds, gesture.delta);
    renderFlow();
  };

  const updateConnectGesture = (gesture: ConnectRightGesture, event: PointerEvent): void => {
    const doc = ownerDocument();
    // 命中检测：仅接受与当前画布端口方向合法（in 端口）的 handle
    let nextTarget: ConnectRightGesture['target'];
    const element = doc?.elementFromPoint(event.clientX, event.clientY);
    const handleEl =
      element && typeof element.closest === 'function'
        ? element.closest('.react-flow__handle')
        : null;
    if (handleEl && hostElement?.contains(handleEl)) {
      const nodeEl = handleEl.closest('.react-flow__node');
      const nodeId = nodeEl?.getAttribute('data-id') ?? '';
      const handleId =
        handleEl.getAttribute('data-handleid') ?? handleEl.getAttribute('data-handle') ?? '';
      if (
        nodeId &&
        handleId &&
        isValidFlowConnection(latestCanvas, {
          source: gesture.source,
          sourceHandle: gesture.sourceHandle,
          target: nodeId,
          targetHandle: handleId,
        })
      ) {
        nextTarget = { nodeId, handleId, handleEl };
      }
    }
    gesture.target = nextTarget;
    if (highlightedHandle !== nextTarget?.handleEl) {
      clearHighlightedHandle();
      if (nextTarget) {
        nextTarget.handleEl.classList.add('ode-port-drop-target');
        highlightedHandle = nextTarget.handleEl;
      }
    }
    // 预览线：从原线 source 端锚点出发的正交折线；悬停合法输入端口时吸附到端口中心
    const sourceNode = latestCanvas.nodes.find((node) => node.id === gesture.source);
    if (!sourceNode) return;
    const nodeW = sourceNode.w ?? DEFAULT_NODE_WIDTH;
    const nodeH = sourceNode.h ?? DEFAULT_NODE_HEIGHT;
    const anchors = portAnchors(sourceNode.ports, nodeW, nodeH);
    const anchor = anchors[gesture.sourceHandle] ?? { x: nodeW, y: nodeH / 2 };
    const start = flowPointToClient(sourceNode.x + anchor.x, sourceNode.y + anchor.y);
    if (!start) return;
    let end = { x: event.clientX, y: event.clientY };
    if (nextTarget) {
      const rect = nextTarget.handleEl.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        end = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
    }
    const svg = ensureConnectPreview();
    if (!svg || !previewPath) return;
    const lead = start.x + Math.max(12, 20 * currentZoom());
    previewPath.setAttribute(
      'd',
      `M ${start.x} ${start.y} H ${lead} V ${end.y} H ${end.x}`,
    );
    svg.setAttribute(
      'data-target',
      nextTarget ? `${nextTarget.nodeId}:${nextTarget.handleId}` : '',
    );
  };

  const finishRightGesture = (event: PointerEvent): void => {
    const gesture = rightGesture;
    if (!gesture) return;
    rightGesture = undefined;
    clearHighlightedHandle();
    removeConnectPreview();
    if (!gesture.moved) {
      suppressContextUntil = 0;
      return;
    }
    // 右键拖动结束：阻止随后的 contextmenu / pane click 干扰
    suppressContextUntil = Date.now() + 500;
    suppressPaneClickUntil = Date.now() + 300;
    if (gesture.kind === 'duplicate') {
      const plan = gesture.plan;
      if (plan && plan.feasible) {
        onEvent({
          type: 'duplicate-blocks',
          ids: [...gesture.nodeIds],
          delta: { x: gesture.delta.x, y: gesture.delta.y },
        });
      } else {
        // 非法落点（重叠 / 严格路由不可行）：不落库，给出提示
        notify(NOTICE_DUPLICATE_INVALID);
      }
      renderFlow();
      return;
    }
    const target = gesture.target;
    if (target) {
      const duplicate = latestCanvas.edges.some(
        (edge) =>
          edge.source === gesture.source &&
          (edge.sourceHandle ?? null) === gesture.sourceHandle &&
          edge.target === target.nodeId &&
          (edge.targetHandle ?? null) === target.handleId,
      );
      if (duplicate) {
        notify(NOTICE_CONNECTION_EXISTS);
        return;
      }
      onEvent({
        type: 'connect',
        connection: {
          source: gesture.source,
          sourceHandle: gesture.sourceHandle,
          target: target.nodeId,
          targetHandle: target.handleId,
        },
      });
      return;
    }
    // 松手在空白处：静默取消；落在端口/模块上：沿用既有非法连接提示
    const element = ownerDocument()?.elementFromPoint(event.clientX, event.clientY);
    if (
      element &&
      typeof element.closest === 'function' &&
      element.closest('.react-flow__handle, .react-flow__node')
    ) {
      const handleEl = element.closest('.react-flow__handle');
      const nodeEl = element.closest('.react-flow__node');
      notify(
        handleEl && nodeEl
          ? rejectionNoticeForHandle({
              nodeId: nodeEl.getAttribute('data-id') ?? '',
              id: handleEl.getAttribute('data-handleid') ?? handleEl.getAttribute('data-handle') ?? null,
            })
          : INVALID_CONNECTION_NOTICE,
      );
    }
  };

  /* ------------------------------ window 监听 ------------------------------ */

  const handleHostPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (event.button === 2) {
      if (rightGesture || boxGesture) return;
      handleRightPointerDown(event);
      return;
    }
    if (event.button === 0) {
      // 右键手势期间不框选；按住空格时左键交给库平移
      if (rightGesture || boxGesture || spacePressed) return;
      if (!isPaneDragTarget(event.target)) return;
      boxGesture = { startX: event.clientX, startY: event.clientY, moved: false };
    }
  };

  const handleWindowPointerMove = (event: PointerEvent): void => {
    if (boxGesture) {
      updateBoxGesture(event);
      return;
    }
    if (connectFromTarget) {
      updateEdgeDropHighlight({ x: event.clientX, y: event.clientY });
    }
    const gesture = rightGesture;
    if (!gesture) return;
    if (!gesture.moved) {
      if (
        Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) <
        RIGHT_DRAG_THRESHOLD
      ) {
        return;
      }
      gesture.moved = true;
    }
    if (gesture.kind === 'duplicate') updateDuplicateGesture(gesture, event);
    else updateConnectGesture(gesture, event);
  };

  const handleWindowPointerUp = (event: PointerEvent): void => {
    if (boxGesture) {
      if (event.button === 0) finishBoxGesture(event);
      return;
    }
    if (rightGesture && event.button === 2) finishRightGesture(event);
  };

  const handleWindowPointerCancel = (): void => {
    if (boxGesture) {
      boxGesture = undefined;
      removeSelectionBox();
    }
    cancelRightGesture();
  };

  const handleWindowContextMenu = (event: MouseEvent): void => {
    if (rightGesture || Date.now() <= suppressContextUntil) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (event.code === 'Space' || event.key === ' ') spacePressed = true;
    if (event.key === 'Escape' && rightGesture) {
      event.preventDefault();
      cancelRightGesture();
      suppressContextUntil = Date.now() + 300;
    }
  };

  const handleWindowKeyUp = (event: KeyboardEvent): void => {
    if (event.code === 'Space' || event.key === ' ') spacePressed = false;
  };

  const handleWindowBlur = (): void => {
    spacePressed = false;
    if (boxGesture) {
      boxGesture = undefined;
      removeSelectionBox();
    }
    cancelRightGesture();
  };

  let listenerWindow: Window | undefined;

  const detachDomListeners = (): void => {
    if (hostElement) {
      hostElement.removeEventListener('pointerdown', handleHostPointerDown as EventListener, true);
    }
    if (listenerWindow) {
      listenerWindow.removeEventListener('pointermove', handleWindowPointerMove as EventListener, true);
      listenerWindow.removeEventListener('pointerup', handleWindowPointerUp as EventListener, true);
      listenerWindow.removeEventListener('pointercancel', handleWindowPointerCancel as EventListener, true);
      listenerWindow.removeEventListener('contextmenu', handleWindowContextMenu as EventListener, true);
      listenerWindow.removeEventListener('keydown', handleWindowKeyDown as EventListener, true);
      listenerWindow.removeEventListener('keyup', handleWindowKeyUp as EventListener, true);
      listenerWindow.removeEventListener('blur', handleWindowBlur);
    }
    listenerWindow = undefined;
  };

  const resetLocalInteractions = (): void => {
    detachDomListeners();
    hostElement = undefined;
    spacePressed = false;
    suppressContextUntil = 0;
    suppressPaneClickUntil = 0;
    clearHighlightedHandle();
    clearHighlightedEdge();
    connectFromTarget = undefined;
    removeConnectPreview();
    removeSelectionBox();
    rightGesture = undefined;
    boxGesture = undefined;
    dragPreviewPatches = undefined;
  };

  const attachDomListeners = (host: HTMLElement): void => {
    resetLocalInteractions();
    hostElement = host;
    const view =
      host.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : undefined);
    host.addEventListener('pointerdown', handleHostPointerDown as EventListener, true);
    listenerWindow = view ?? undefined;
    if (view) {
      view.addEventListener('pointermove', handleWindowPointerMove as EventListener, true);
      view.addEventListener('pointerup', handleWindowPointerUp as EventListener, true);
      view.addEventListener('pointercancel', handleWindowPointerCancel as EventListener, true);
      view.addEventListener('contextmenu', handleWindowContextMenu as EventListener, true);
      view.addEventListener('keydown', handleWindowKeyDown as EventListener, true);
      view.addEventListener('keyup', handleWindowKeyUp as EventListener, true);
      view.addEventListener('blur', handleWindowBlur);
    }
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
      if (root) attachDomListeners(container as HTMLElement);
    },
    update(
      canvas: CanvasModel,
      selection: CanvasSelection,
      focus?: FlowFocus,
      matchIds?: ReadonlySet<string>,
    ): void {
      latestCanvas = canvas;
      latestSelection = selection;
      latestFocus = focus;
      latestMatchIds = matchIds;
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
      resetLocalInteractions();
      if (root) {
        root.unmount();
        root = undefined;
      }
      instance = undefined;
      latestCanvas = { nodes: [], edges: [] };
      latestSelection = { nodeIds: [], edgeIds: [] };
      latestFocus = undefined;
      latestMatchIds = undefined;
      activeDragToken = undefined;
      resizing = false;
      reconnecting = false;
      handledConnectionState = undefined;
    },
    isMounted(): boolean {
      return root !== undefined;
    },
  };
}

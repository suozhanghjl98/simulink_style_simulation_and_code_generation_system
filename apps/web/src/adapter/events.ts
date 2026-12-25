/**
 * T17 交互事件 → `Command` 折叠层。
 *
 * 与画布库解耦：这里只认 adapter 自己的 `AdapterEvent` 结构，
 * 由 `xyflow.tsx`（唯一库调用点）把库事件翻译成这些结构。
 * 所有交互一律产出 T00 冻结签名的 `Command`，绝不直接写 ModelDocument，
 * 也不持有任何画布库内置 Graph 状态。
 */
import type {
  BlockRegistry,
  Command,
  CommandKind,
  CommandTarget,
  ModelDocument,
  SemanticBlock,
} from '@ode/contracts';
import {
  defaultNodeSize,
  isThinBlockType,
  quantizePoints,
  quantizeToGrid,
} from './geometry';
import { resolveBlockPorts } from '../../../../packages/blockspecs/src/blockPorts';
import { buildDuplicatePlan } from './duplicatePlan';

export interface NodeGeometryPatch {
  id: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface ConnectionEvent {
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
  id?: string;
}

export type AdapterEvent =
  | {
      type: 'move-node';
      nodes: readonly NodeGeometryPatch[];
      /** 同一次拖拽的合并 token：连续 move-node 在 store 历史中折叠为一步撤销 */
      coalesce?: string;
    }
  | { type: 'move-edge'; id: string; points: Array<[number, number]> }
  | { type: 'connect'; connection: ConnectionEvent }
  | { type: 'reconnect'; id: string; connection: ConnectionEvent }
  | { type: 'disconnect'; ids: readonly string[] }
  | { type: 'add-block'; id: string; blockType: string; params?: Record<string, unknown>; x?: number; y?: number }
  | { type: 'remove-node'; ids: readonly string[] }
  | { type: 'remove-edge'; ids: readonly string[] }
  /** 原子批量删除：模块（连同其连线）与显式选中的连线一次删除、一步撤销 */
  | { type: 'remove-blocks'; ids: readonly string[]; edgeIds?: readonly string[] }
  /**
   * 原子批量复制：`ids` 中每个块生成一个新副本（内部连线一并复制、端点重映射）。
   * 缺省 `delta` 时落到右侧最近空闲位；给出 `delta`（右键拖动复制）时按网格量化后整体偏移。
   */
  | {
      type: 'duplicate-blocks';
      ids: readonly string[];
      delta?: { x: number; y: number };
    }
  /** 进入子模块作用域（双击 Subsystem 实例或工具条入口；仅临时 UI 状态） */
  | { type: 'enter-subsystem'; id: string }
  | { type: 'select'; ids: readonly string[]; edgeIds?: readonly string[] };

export interface FoldContext {
  document: ModelDocument;
  registry: BlockRegistry;
  grid?: number;
  /** 当前作用域定义 ID（缺省根作用域）；仅用于 enter-subsystem 事件回传 */
  scope?: string;
  /**
   * 完整文档（未投影到子模块作用域）；用于复制命令的全局唯一 ID 扫描。
   * 缺省时退化为 `document`。
   */
  rootDocument?: ModelDocument;
}

export interface FoldOptions {
  context?: FoldContext;
}

const EMPTY_DOCUMENT: ModelDocument = {
  schemaVersion: '0.2',
  id: '',
  name: '',
  semantic: {
    blocks: [],
    lines: [],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
  },
};

const EMPTY_REGISTRY: BlockRegistry = {
  specs: {},
  get: () => undefined,
  has: () => false,
  list: () => [],
};

function command(
  kind: CommandKind,
  target: CommandTarget,
  payload: Record<string, unknown>,
): Command {
  return { kind, target, payload };
}

function blockTypes(document: ModelDocument): Map<string, string> {
  return new Map(document.semantic.blocks.map((block) => [block.id, String(block.type)]));
}

/** 确定性 ID：扫描已有语义/视图 ID，不使用时间或随机数（纯函数优先） */
export function nextLineId(document: ModelDocument, prefix = 'line'): string {
  const used = new Set<string>([
    ...document.semantic.lines.map((line) => line.id),
    ...(document.view?.edges ?? []).map((edge) => edge.id),
  ]);
  let index = 1;
  while (used.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

/**
 * 连接合法性：端口名必须由 `BlockSpec.ports` 提供、方向必须匹配，且输入端口单驱动。
 * 这里只做"不自行编造端口名、不产生多驱动"的守卫，其余权威拓扑校验仍由编译器负责。
 */
export function isValidConnection(
  connection: ConnectionEvent,
  context: FoldContext,
  excludeLineId?: string,
): boolean {
  const { document, registry } = context;
  if (!connection.source || !connection.target) return false;
  if (!connection.sourceHandle || !connection.targetHandle) return false;
  const types = blockTypes(document);
  const sourceType = types.get(connection.source);
  const targetType = types.get(connection.target);
  if (sourceType === undefined || targetType === undefined) return false;
  // 结构块（Subsystem/Inport/Outport）由 resolveBlockPorts 直接识别，不要求注册表条目
  const isKnown = (type: string): boolean =>
    registry.has(type) || type === 'Subsystem' || type === 'Inport' || type === 'Outport';
  if (!isKnown(sourceType) || !isKnown(targetType)) return false;
  const blockOf = (id: string): SemanticBlock | undefined =>
    document.semantic.blocks.find((block) => block.id === id);
  const sourcePorts = resolveBlockPorts(blockOf(connection.source), document.semantic, registry);
  const targetPorts = resolveBlockPorts(blockOf(connection.target), document.semantic, registry);
  const directionsValid =
    sourcePorts.some(
      (port) => port.name === connection.sourceHandle && port.direction === 'out',
    ) &&
    targetPorts.some(
      (port) => port.name === connection.targetHandle && port.direction === 'in',
    );
  if (!directionsValid) return false;
  return !document.semantic.lines.some(
    (line) =>
      line.id !== excludeLineId &&
      line.to.block === connection.target &&
      line.to.port === connection.targetHandle,
  );
}

/**
 * 薄型节点（Goto / From / Inport / Outport）纵向中心吸附到格线：
 * 绘制高度固定 1.5 格（默认 30），由当前高度推出中心后反算左上角 y。
 */
function thinCenterY(y: number, currentHeight: number, grid: number | undefined): number {
  return quantizeToGrid(y + currentHeight / 2, grid);
}

function moveNodesCommand(
  event: Extract<AdapterEvent, { type: 'move-node' }>,
  context: FoldContext | undefined,
  grid: number | undefined,
): Command[] {
  const types = context ? blockTypes(context.document) : new Map<string, string>();
  const viewNodes = new Map<string, { h?: number }>();
  for (const node of context?.document.view?.nodes ?? []) {
    if (node && typeof node.id === 'string') viewNodes.set(node.id, node);
  }
  const nodes = event.nodes
    .filter((node) => typeof node.id === 'string' && node.id.length > 0)
    .map((node) => {
      const blockType = types.get(node.id);
      if (!isThinBlockType(blockType)) {
        return {
          id: node.id,
          ...(node.x !== undefined ? { x: quantizeToGrid(node.x, grid) } : {}),
          ...(node.y !== undefined ? { y: quantizeToGrid(node.y, grid) } : {}),
          ...(node.w !== undefined ? { w: quantizeToGrid(node.w, grid) } : {}),
          ...(node.h !== undefined ? { h: quantizeToGrid(node.h, grid) } : {}),
        };
      }
      // 薄型节点：高度恒为 1.5 格（30），x/w 对齐网格，y 满足纵向中心落在格线上
      const hasGeometry =
        node.x !== undefined || node.y !== undefined || node.w !== undefined || node.h !== undefined;
      if (!hasGeometry) return { id: node.id };
      const thinHeight = defaultNodeSize(String(blockType), undefined, grid).h;
      const rawViewH = viewNodes.get(node.id)?.h;
      const candidate = node.h ?? rawViewH;
      const currentH =
        typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : thinHeight;
      const patch: NodeGeometryPatch = { id: node.id };
      if (node.x !== undefined) patch.x = quantizeToGrid(node.x, grid);
      if (node.y !== undefined) patch.y = thinCenterY(node.y, currentH, grid) - thinHeight / 2;
      if (node.w !== undefined) patch.w = quantizeToGrid(node.w, grid);
      patch.h = thinHeight;
      return patch;
    })
    .filter((node) => Object.keys(node).length > 1);
  const coalesce =
    typeof event.coalesce === 'string' && event.coalesce.length > 0 ? event.coalesce : undefined;
  return nodes.length
    ? [command('move-node', 'view', { nodes, ...(coalesce !== undefined ? { coalesce } : {}) })]
    : [];
}

/** 单个交互事件折成 0..n 条 Command；target 严格区分 semantic / view / both */
export function foldEvent(event: AdapterEvent, options: FoldOptions = {}): Command[] {
  const context = options.context;
  const grid = context?.grid;
  switch (event.type) {
    case 'move-node':
      return moveNodesCommand(event, context, grid);
    case 'move-edge': {
      const points = quantizePoints(event.points, grid) ?? [];
      return [command('move-node', 'view', { id: event.id, edgeId: event.id, points })];
    }
    case 'connect': {
      const connection = event.connection;
      if (context && !isValidConnection(connection, context)) return [];
      const id = connection.id ?? (context ? nextLineId(context.document) : 'line-1');
      return [
        command('connect', 'both', {
          id,
          line: {
            id,
            from: { block: connection.source, port: connection.sourceHandle },
            to: { block: connection.target, port: connection.targetHandle },
          },
          edge: { id },
        }),
      ];
    }
    case 'reconnect': {
      // 改接：沿用原连线 id 复用 connect（upsert），非法改接不产生任何 Command
      const id = event.id;
      if (typeof id !== 'string' || id.length === 0) return [];
      const connection = event.connection;
      if (!context || !isValidConnection(connection, context, id)) return [];
      return [
        command('connect', 'both', {
          id,
          line: {
            id,
            from: { block: connection.source, port: connection.sourceHandle },
            to: { block: connection.target, port: connection.targetHandle },
          },
          edge: { id },
        }),
      ];
    }
    case 'disconnect':
    case 'remove-edge':
      return event.ids
        .filter((id) => typeof id === 'string' && id.length > 0)
        .map((id) => command('disconnect', 'both', { id, lineId: id, edgeId: id }));
    case 'remove-node':
      return event.ids
        .filter((id) => typeof id === 'string' && id.length > 0)
        .map((id) => command('remove-block', 'both', { id, blockId: id }));
    case 'remove-blocks': {
      const ids = [...new Set(event.ids.filter((id) => typeof id === 'string' && id.length > 0))];
      const edgeIds = [
        ...new Set((event.edgeIds ?? []).filter((id) => typeof id === 'string' && id.length > 0)),
      ];
      if (ids.length === 0 && edgeIds.length === 0) return [];
      return [command('remove-blocks', 'both', { ids, edgeIds })];
    }
    case 'duplicate-blocks': {
      // 复制计划需要文档上下文（全局唯一 ID / 落点 / 内部连线）；无上下文不产生命令
      if (!context) return [];
      const delta =
        event.delta &&
        Number.isFinite(event.delta.x) &&
        Number.isFinite(event.delta.y)
          ? { x: event.delta.x, y: event.delta.y }
          : undefined;
      const plan = buildDuplicatePlan({
        document: context.rootDocument ?? context.document,
        semantic: context.document.semantic,
        view: context.document.view,
        registry: context.registry,
        sourceIds: event.ids,
        ...(delta !== undefined ? { delta } : {}),
        ...(grid !== undefined ? { grid } : {}),
      });
      if (!plan || plan.blocks.length === 0) return [];
      return [
        command('duplicate-blocks', 'both', { blocks: plan.blocks, lines: plan.lines }),
        // 新副本全部选中（选中态独立，不进文档与历史）
        command('select', 'view', { ids: plan.blocks.map((block) => block.id), edgeIds: [] }),
      ];
    }
    case 'add-block': {
      if (context && !context.registry.get(event.blockType)) return [];
      const thin = isThinBlockType(event.blockType);
      if (thin) {
        // 薄型默认 120×30，纵向中心落在格线上（y 缺省时不写入，由 selector 默认布局处理）
        const thinHeight = defaultNodeSize(event.blockType, event.params, grid).h;
        return [
          command('add-block', 'both', {
            id: event.id,
            block: { id: event.id, type: event.blockType, params: event.params ?? {} },
            ...(event.x !== undefined ? { x: quantizeToGrid(event.x, grid) } : {}),
            ...(event.y !== undefined
              ? { y: thinCenterY(event.y, thinHeight, grid) - thinHeight / 2 }
              : {}),
            h: thinHeight,
          }),
        ];
      }
      return [
        command('add-block', 'both', {
          id: event.id,
          block: { id: event.id, type: event.blockType, params: event.params ?? {} },
          ...(event.x !== undefined ? { x: quantizeToGrid(event.x, grid) } : {}),
          ...(event.y !== undefined ? { y: quantizeToGrid(event.y, grid) } : {}),
        }),
      ];
    }
    case 'enter-subsystem':
      // 仅临时 UI 状态：折成 view 目标命令，由装配层切换作用域（不写 ModelDocument）
      return [
        command('enter-subsystem', 'view', {
          id: event.id,
          ...(context?.scope !== undefined ? { scope: context.scope } : {}),
        }),
      ];
    case 'select':
      // 选中态不写 ModelDocument（T18 走独立 ephemeral store），故 target=view 且不产生 patch
      return [
        command('select', 'view', {
          ids: [...event.ids],
          edgeIds: [...(event.edgeIds ?? [])],
        }),
      ];
  }
}

/** 把多条事件按顺序折叠，便于一次批处理 */
export function foldEvents(
  events: readonly AdapterEvent[],
  options: FoldOptions = {},
): Command[] {
  return events.flatMap((event) => foldEvent(event, options));
}

/** 仅供无文档上下文的调用点（例如 mount 之前的自检） */
export function emptyFoldContext(
  document: ModelDocument = EMPTY_DOCUMENT,
  registry: BlockRegistry = EMPTY_REGISTRY,
): FoldContext {
  return { document, registry };
}

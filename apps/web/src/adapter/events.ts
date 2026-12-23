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
import { quantizePoints, quantizeToGrid } from './geometry';
import { resolveBlockPorts } from '../../../../packages/blockspecs/src/blockPorts';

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
  /** 进入子模块作用域（双击 Subsystem 实例或工具条入口；仅临时 UI 状态） */
  | { type: 'enter-subsystem'; id: string }
  | { type: 'select'; ids: readonly string[]; edgeIds?: readonly string[] };

export interface FoldContext {
  document: ModelDocument;
  registry: BlockRegistry;
  grid?: number;
  /** 当前作用域定义 ID（缺省根作用域）；仅用于 enter-subsystem 事件回传 */
  scope?: string;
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
 * 连接合法性：端口名必须由 `BlockSpec.ports` 提供，方向也必须匹配。
 * 这里只做"不自行编造端口名"的守卫，权威拓扑校验仍由编译器负责。
 */
export function isValidConnection(
  connection: ConnectionEvent,
  context: FoldContext,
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
  return (
    sourcePorts.some(
      (port) => port.name === connection.sourceHandle && port.direction === 'out',
    ) &&
    targetPorts.some(
      (port) => port.name === connection.targetHandle && port.direction === 'in',
    )
  );
}

function moveNodesCommand(
  event: Extract<AdapterEvent, { type: 'move-node' }>,
  grid: number | undefined,
): Command[] {
  const nodes = event.nodes
    .filter((node) => typeof node.id === 'string' && node.id.length > 0)
    .map((node) => ({
      id: node.id,
      ...(node.x !== undefined ? { x: quantizeToGrid(node.x, grid) } : {}),
      ...(node.y !== undefined ? { y: quantizeToGrid(node.y, grid) } : {}),
      ...(node.w !== undefined ? { w: quantizeToGrid(node.w, grid) } : {}),
      ...(node.h !== undefined ? { h: quantizeToGrid(node.h, grid) } : {}),
    }))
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
      return moveNodesCommand(event, grid);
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
      if (!context || !isValidConnection(connection, context)) return [];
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
    case 'add-block': {
      if (context && !context.registry.get(event.blockType)) return [];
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

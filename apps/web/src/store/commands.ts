/**
 * Command → ModelDocument 的分流应用（T18 + 子模块作用域扩展）。
 *
 * 规则：`Command.target` 决定 recipe 允许写 `semantic` / `view` / 两段；
 * `Command.scope`（定义 ID，缺省根作用域）决定写入路由到根还是
 * `semantic.subsystems[defId]` / `view.subsystems[defId]`；Immer patch 根仍为
 * `semantic` / `view`，由 `assertTargetPatches` 硬校验，撤销/重做天然跨层级统一。
 *
 * 新增原子命令：`pack-subsystem`、`unpack-subsystem`、`clone-subsystem`、
 * `insert-library-asset`、`set-port-label`。本文件只依赖冻结契约与纯工具函数，
 * 不引入全局可变状态。
 */
import type {
  CodegenConfig,
  Command,
  CommandTarget,
  Line,
  ModelDocument,
  PortSpec,
  Semantic,
  SemanticBlock,
  SubsystemDef,
  View,
  ViewNode,
} from '@ode/contracts';
import type { Draft, Patch } from 'immer';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  isStructuralBlockType,
  orderedPortLabelIds,
  portLabelName,
  resolveBlockPorts,
  subsystemEnableSpec,
} from '../../../../packages/blockspecs/src/blockPorts';
import { computePortsFromBody } from '../../../../packages/blockspecs/src/computePorts';
import { blockRegistry } from '../../../../packages/blockspecs/src/index';
import {
  defaultNodeSize,
  isThinBlockType,
  minNodeHeightForPorts,
  normalizedRect,
  portAnchors,
} from '../adapter/geometry';
import { sanitizeNodeAppearance } from '../adapter/nodeAppearance';
import { findMatchingFroms } from './gotoFrom';

export type CommandRecipe = (draft: Draft<ModelDocument>) => void;

/** `insert-library-asset` 的 payload：资产定义树 + 可选视图/文档/显示名/预分配 ID */
export interface InsertLibraryAssetPayload {
  definition: SubsystemDef;
  view?: View;
  document?: ModelDocument;
  subsystemViews?: Record<string, View>;
  name?: string;
  instanceId?: string;
  definitionId?: string;
  node?: { x?: number; y?: number };
}

const GRID = 20;
const NODE_W = 160;
const NODE_H = 80;

function quantize(value: number): number {
  return Math.round(value / GRID) * GRID;
}

function toIntOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 深拷贝纯 JSON 数据（数组/嵌套对象不共享引用） */
function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneValue(item);
    }
    return out as T;
  }
  return value;
}

export function writesSemantic(target: CommandTarget): boolean {
  return target === 'semantic' || target === 'both';
}

export function writesView(target: CommandTarget): boolean {
  return target === 'view' || target === 'both';
}

export function isSelectionCommand(cmd: Command): boolean {
  return cmd.kind === 'select';
}

const BOTH_ONLY_KINDS = new Set([
  'pack-subsystem',
  'unpack-subsystem',
  'clone-subsystem',
  'remove-blocks',
  'duplicate-blocks',
  'insert-library-asset',
  'split-edge',
  'rename-subsystem-definition',
]);

/** 某些 kind 的写入段是固有的：与 target 不符时直接拒绝，避免静默丢弃交互 */
export function assertKindTarget(cmd: Command): void {
  const viewOnly =
    cmd.kind === 'move-node' ||
    cmd.kind === 'set-label' ||
    cmd.kind === 'set-port-labels' ||
    cmd.kind === 'set-appearance';
  const semanticOnly =
    cmd.kind === 'set-param' || cmd.kind === 'set-function-body' || cmd.kind === 'set-signal' ||
    cmd.kind === 'set-probe' ||
    cmd.kind === 'set-solver-config' || cmd.kind === 'set-codegen-config' ||
    cmd.kind === 'set-port-label' || cmd.kind === 'set-port-order' ||
    cmd.kind === 'set-goto-tag' ||
    cmd.kind === 'set-parameters' || cmd.kind === 'set-subsystem-parameters' ||
    cmd.kind === 'set-subsystem-enable';
  if (viewOnly && !writesView(cmd.target)) {
    throw new Error(
      `[T18] Command(kind=${cmd.kind}, target=${cmd.target}) illegally writes "view": ` +
        `${cmd.kind} requires target "view" or "both"`,
    );
  }
  if (semanticOnly && !writesSemantic(cmd.target)) {
    throw new Error(
      `[T18] Command(kind=${cmd.kind}, target=${cmd.target}) illegally writes "semantic": ` +
        'semantic commands require target "semantic" or "both"',
    );
  }
  if (BOTH_ONLY_KINDS.has(cmd.kind) && cmd.target !== 'both') {
    throw new Error(
      `[T18] Command(kind=${cmd.kind}, target=${cmd.target}) must write both "semantic" and "view"`,
    );
  }
}

/** 命令产生的 patch 必须落在 target 允许的段内（且只能是 semantic / view） */
export function assertTargetPatches(patches: readonly Patch[], cmd: Command): void {
  const target = cmd.target;
  const allowed = new Set<string>(
    target === 'both' ? ['semantic', 'view'] : target === 'semantic' ? ['semantic'] : ['view'],
  );
  for (const patch of patches) {
    const root = String(patch.path[0] ?? '');
    if (!allowed.has(root)) {
      throw new Error(
        `[T18] Command(kind=${cmd.kind}, target=${target}) illegally writes "${root}" ` +
          `at /${patch.path.join('/')}; allowed: ${[...allowed].join(', ')}`,
      );
    }
  }
}

/* --------------------------- payload 读取工具 ---------------------------- */

type Rec = Record<string, unknown>;

export function asRecord(value: unknown): Rec | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function stringField(payload: Rec, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(payload[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function recordField(payload: Rec, ...keys: string[]): Rec | undefined {
  for (const key of keys) {
    const value = asRecord(payload[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/* ------------------------------ 作用域访问 ------------------------------- */

type WritableView = Draft<View>;
type SemanticDraft = Draft<ModelDocument>['semantic'];
type BlockDraft = Draft<SemanticBlock>;
type LineDraft = Draft<Line>;

interface ScopeAccess {
  readonly defId?: string;
  readonly root: boolean;
  readonly blocks: BlockDraft[];
  readonly lines: LineDraft[];
  /** 当前作用域视图（ensure：必要时创建 view / view.subsystems[defId] 及数组字段） */
  view(): WritableView;
  /** 根视图（父级）；ensure */
  parentView(): WritableView;
}

interface InternalScope {
  defId?: string;
  blocks: BlockDraft[];
  lines: LineDraft[];
  view?: WritableView;
}

function writableRecord(value: unknown): Rec {
  return value as Rec;
}

function ensureRootView(draft: Draft<ModelDocument>): WritableView {
  if (!draft.view) draft.view = {};
  const view = draft.view;
  if (!view.nodes) view.nodes = [];
  if (!view.edges) view.edges = [];
  if (!view.annotations) view.annotations = [];
  return view;
}

function ensureScopeView(draft: Draft<ModelDocument>, defId: string): WritableView | undefined {
  const defs = writableRecord(draft.semantic).subsystems as Rec | undefined;
  if (!defs || !defs[defId]) return undefined;
  if (!draft.view) draft.view = {};
  const rootView = draft.view;
  if (!rootView.subsystems) rootView.subsystems = {};
  const map = rootView.subsystems as Record<string, View>;
  if (!map[defId]) map[defId] = {};
  const view = map[defId] as WritableView;
  if (!view.nodes) view.nodes = [];
  if (!view.edges) view.edges = [];
  if (!view.annotations) view.annotations = [];
  return view;
}

function resolveScope(draft: Draft<ModelDocument>, defId: string | undefined): ScopeAccess | undefined {
  if (!defId) {
    return {
      root: true,
      blocks: draft.semantic.blocks as unknown as BlockDraft[],
      lines: draft.semantic.lines as unknown as LineDraft[],
      view: () => ensureRootView(draft),
      parentView: () => ensureRootView(draft),
    };
  }
  const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
  if (!defs || !defs[defId]) return undefined;
  const def = defs[defId] as unknown as { blocks: BlockDraft[]; lines: LineDraft[] };
  return {
    defId,
    root: false,
    blocks: def.blocks,
    lines: def.lines,
    view: () => ensureScopeView(draft, defId) as WritableView,
    parentView: () => ensureRootView(draft),
  };
}

/** 遍历根作用域 + 所有已定义子模块作用域（Immer draft 上的只读/可写视图） */
function allScopes(draft: Draft<ModelDocument>): InternalScope[] {
  const list: InternalScope[] = [
    {
      blocks: draft.semantic.blocks as unknown as BlockDraft[],
      lines: draft.semantic.lines as unknown as LineDraft[],
      view: draft.view as WritableView | undefined,
    },
  ];
  const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
  if (!defs) return list;
  const views = draft.view?.subsystems as Record<string, View> | undefined;
  for (const key of Object.keys(defs).sort()) {
    const def = defs[key] as unknown as { blocks: BlockDraft[]; lines: LineDraft[] };
    if (!def || !Array.isArray(def.blocks)) continue;
    list.push({
      defId: key,
      blocks: def.blocks,
      lines: def.lines,
      view: views?.[key] as WritableView | undefined,
    });
  }
  return list;
}

function scopeOfBlock(draft: Draft<ModelDocument>, blockId: string): InternalScope | undefined {
  return allScopes(draft).find((scope) => scope.blocks.some((block) => block.id === blockId));
}

function commandScope(cmd: Command): string | undefined {
  return typeof cmd.scope === 'string' && cmd.scope.length > 0 ? cmd.scope : undefined;
}

/** 整份文档已使用的块/节点 ID（全局唯一，根 + 所有定义 + 视图） */
function allUsedIds(draft: Draft<ModelDocument>): Set<string> {
  const used = new Set<string>();
  const addView = (view: View | undefined): void => {
    if (!view) return;
    for (const node of view.nodes ?? []) {
      if (node && typeof node.id === 'string') used.add(node.id);
    }
  };
  for (const scope of allScopes(draft)) {
    for (const block of scope.blocks) {
      if (block && typeof block.id === 'string') used.add(block.id);
    }
    addView(scope.view as unknown as View | undefined);
  }
  addView(draft.view as unknown as View | undefined);
  const subViews = draft.view?.subsystems as Record<string, View> | undefined;
  if (subViews) for (const view of Object.values(subViews)) addView(view as unknown as View);
  return used;
}

function uniqueId(prefix: string, used: Set<string>): string {
  let index = 1;
  while (used.has(`${prefix}-${String(index)}`)) index += 1;
  const id = `${prefix}-${String(index)}`;
  used.add(id);
  return id;
}

function uniqueLineId(used: Set<string>, prefix = 'line'): string {
  let index = 1;
  while (used.has(`${prefix}-${String(index)}`)) index += 1;
  const id = `${prefix}-${String(index)}`;
  used.add(id);
  return id;
}

interface SlotRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function slotFree(
  x: number,
  y: number,
  w: number,
  h: number,
  occupied: readonly SlotRect[],
): boolean {
  return occupied.every(
    (item) =>
      x + w + GRID <= item.x ||
      x >= item.x + item.w + GRID ||
      y + h + GRID <= item.y ||
      y >= item.y + item.h + GRID,
  );
}

/**
 * 最近空闲网格位：与 app.ts / adapter/duplicatePlan.ts 同口径
 * （距离 → 同行优先 → 向右优先），保证确定性；搜索上限外回退到所有占位右侧。
 */
function nearestFreeSlot(
  desired: { x: number; y: number },
  w: number,
  h: number,
  occupied: readonly SlotRect[],
  bounds?: { minX?: number; minY?: number },
): { x: number; y: number } {
  const startX = quantize(desired.x);
  const startY = quantize(desired.y);
  const inBounds = (x: number, y: number): boolean =>
    (bounds?.minX === undefined || x >= bounds.minX) &&
    (bounds?.minY === undefined || y >= bounds.minY);
  if (inBounds(startX, startY) && slotFree(startX, startY, w, h, occupied)) {
    return { x: startX, y: startY };
  }
  for (let ring = 1; ring <= 64; ring += 1) {
    const candidates: Array<{ x: number; y: number; dx: number; dy: number }> = [];
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        candidates.push({ x: startX + dx * GRID, y: startY + dy * GRID, dx, dy });
      }
    }
    candidates.sort((a, b) => {
      const da = a.dx * a.dx + a.dy * a.dy;
      const db = b.dx * b.dx + b.dy * b.dy;
      if (da !== db) return da - db;
      const ha = Math.abs(a.dy);
      const hb = Math.abs(b.dy);
      if (ha !== hb) return ha - hb;
      if (a.dx !== b.dx) return b.dx - a.dx;
      return a.dy - b.dy;
    });
    for (const candidate of candidates) {
      if (inBounds(candidate.x, candidate.y) && slotFree(candidate.x, candidate.y, w, h, occupied)) {
        return { x: candidate.x, y: candidate.y };
      }
    }
  }
  let right = startX + 65 * GRID;
  for (const item of occupied) right = Math.max(right, item.x + item.w + GRID);
  return { x: quantize(right), y: startY };
}

function endpointKeyOf(endpoint: { block?: string; port?: string } | undefined): string {
  return `${endpoint?.block ?? ''}\u0000${endpoint?.port ?? ''}`;
}

/** 块的默认几何（紧凑块 120×40，其余 160×80），与画布 selector 同源；含子模块输入/输出标签 */
function defaultSizeOf(block: { type?: unknown; params?: unknown } | undefined): {
  readonly w: number;
  readonly h: number;
} {
  const params = isRecordLike(block?.params) ? block.params : {};
  return defaultNodeSize(String(block?.type ?? ''), params, GRID);
}

/**
 * 端口数决定的最小节点高度（与 adapter/geometry.minNodeHeightForPorts 同口径）：
 * 单端口保持基础高度（薄型 30，紧凑 / 常量 / 无输入源 Compute 为 40，其余 80）；
 * 同侧多端口按 2 个网格单位（40px）间隔，高度至少为 端口数 × 40。
 */
function requiredNodeHeight(block: SemanticBlock, semantic: Semantic): number {
  const type = String(block?.type ?? '');
  const baseHeight = defaultSizeOf(block).h;
  let maxSide = 1;
  if (type === 'Compute') {
    const params = isRecordLike(block.params) ? block.params : {};
    if (typeof params.body === 'string') {
      const language = typeof params.language === 'string' ? params.language : undefined;
      const derived = computePortsFromBody(params.body, language);
      if (derived) maxSide = Math.max(1, derived.inputs.length, derived.outputs.length);
    }
  } else if (type === 'Subsystem') {
    const params = isRecordLike(block.params) ? block.params : {};
    const defId = typeof params.definition === 'string' ? params.definition : '';
    const def = defId ? semantic.subsystems?.[defId] : undefined;
    if (def) {
      let inputs = subsystemEnableSpec(def) ? 1 : 0;
      let outputs = 0;
      for (const inner of def.blocks ?? []) {
        if (inner?.type === 'Inport') inputs += 1;
        else if (inner?.type === 'Outport') outputs += 1;
      }
      maxSide = Math.max(1, inputs, outputs);
    }
  }
  if (maxSide <= 1) return baseHeight;
  return Math.max(baseHeight, maxSide * 2 * GRID);
}

/** 语义/参数变化后按端口数自动扩高节点，并保持底边不动（必要时上移） */
function growViewNodeForBlock(
  draft: Draft<ModelDocument>,
  scope: ScopeAccess,
  block: SemanticBlock,
  node: { h?: number; y?: number } | undefined,
): void {
  if (!node) return;
  const required = requiredNodeHeight(block, draft.semantic as unknown as Semantic);
  const oldH = toIntOr(node.h, defaultSizeOf(block).h);
  if (required > oldH) {
    const bottom = toIntOr(node.y, 0) + oldH;
    node.h = required;
    node.y = bottom - required;
  }
}

function viewNodeIndex(view: WritableView, id: string): number {
  return (view.nodes ?? []).findIndex((node) => node.id === id);
}

function removeById(items: unknown[] | undefined, id: string): void {
  // 直接在 Immer draft 数组上倒序删除，patch 是精确的 replace/remove 序列
  const list = items as Draft<Array<{ id?: string }>> | undefined;
  if (!list || !id) return;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.id === id) list.splice(i, 1);
  }
}

function removeEdgeIds(view: WritableView, ids: ReadonlySet<string>): void {
  if (!view.edges || ids.size === 0) return;
  for (let i = view.edges.length - 1; i >= 0; i -= 1) {
    const edgeId = view.edges[i]?.id;
    if (edgeId !== undefined && ids.has(edgeId)) view.edges.splice(i, 1);
  }
}

function mergeInto(target: Rec, source: Rec): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = value;
  }
}

/* ----------------------- 子模块辅助：定义树与标签 ----------------------- */

interface ClonedTree {
  defs: Record<string, SubsystemDef>;
  views: Record<string, View>;
}

/**
 * 深拷贝一个定义及其内部嵌套定义与视图，并按新实例路径重映射所有块/连线/视图 ID。
 * 用于复制子模块实例与插入模型库资产（P0：每个定义只属于一个实例，
 * 复制品/放置品必须拥有独立定义）。`external` 用于来源定义不在当前文档中的场景。
 */
function cloneDefinitionTree(
  draft: Draft<ModelDocument>,
  oldDefId: string,
  newInstancePath: string,
  newDefId: string,
  external?: { defs: Record<string, SubsystemDef>; views?: Record<string, View> },
): ClonedTree | undefined {
  const allDefs: Record<string, SubsystemDef> | undefined =
    external?.defs ??
    (writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined);
  const allViews: Record<string, View> | undefined =
    external?.views ?? (draft.view?.subsystems as Record<string, View> | undefined);
  if (!allDefs || !allDefs[oldDefId]) return undefined;
  const result: ClonedTree = { defs: {}, views: {} };

  const cloneOne = (
    fromDefId: string,
    instancePath: string,
    toDefId: string,
    visiting: ReadonlySet<string>,
  ): void => {
    if (visiting.has(fromDefId)) return;
    const source = allDefs[fromDefId] as unknown as SubsystemDef;
    const nextVisiting = new Set(visiting);
    nextVisiting.add(fromDefId);
    const blockIdMap = new Map<string, string>();
    const lineIdMap = new Map<string, string>();
    for (const block of source.blocks ?? []) {
      blockIdMap.set(block.id, `${instancePath}/${block.id}`);
    }
    for (const line of source.lines ?? []) {
      lineIdMap.set(line.id, `${instancePath}/${line.id}`);
    }
    const blocks: SemanticBlock[] = (source.blocks ?? []).map((block) => {
      const newId = blockIdMap.get(block.id)!;
      const params = cloneValue(isRecordLike(block.params) ? block.params : {});
      if (String(block.type) === 'Subsystem') {
        const nestedOld = typeof params.definition === 'string' ? params.definition : '';
        if (nestedOld && allDefs[nestedOld]) {
          const nestedNewDefId = `${toDefId}/${nestedOld}`;
          cloneOne(nestedOld, newId, nestedNewDefId, nextVisiting);
          params.definition = nestedNewDefId;
        }
      }
      return {
        id: newId,
        type: block.type,
        params,
        ...(Array.isArray(block.ports) ? { ports: cloneValue(block.ports) } : {}),
      };
    });
    const remapRef = (ref: { block: string; port: string }): { block: string; port: string } => ({
      block: blockIdMap.get(ref.block) ?? ref.block,
      port: ref.port,
    });
    const lines: Line[] = (source.lines ?? []).map((line) => ({
      ...cloneValue(line),
      id: lineIdMap.get(line.id)!,
      from: remapRef(line.from),
      to: remapRef(line.to),
    }));
    const enable = subsystemEnableSpec(source);
    result.defs[toDefId] = {
      ...(typeof source.name === 'string' ? { name: source.name } : {}),
      ...(source.parameters && typeof source.parameters === 'object'
        ? { parameters: cloneValue(source.parameters) }
        : {}),
      ...(enable ? { enable: cloneValue(enable) } : {}),
      blocks,
      lines,
    };
    const sourceView = allViews?.[fromDefId];
    if (sourceView) {
      const nodes: ViewNode[] = (sourceView.nodes ?? [])
        .filter((node) => blockIdMap.has(node.id))
        .map((node) => ({ ...cloneValue(node), id: blockIdMap.get(node.id)! }));
      const edges = (sourceView.edges ?? [])
        .filter((edge) => lineIdMap.has(edge.id))
        .map((edge) => ({
          ...cloneValue(edge),
          id: lineIdMap.get(edge.id)!,
        }));
      const annotations = cloneValue(sourceView.annotations ?? []);
      result.views[toDefId] = { nodes, edges, annotations };
    }
  };

  cloneOne(oldDefId, newInstancePath, newDefId, new Set());
  return result;
}

/**
 * 从资产携带的完整文档中收集 definition 引用的嵌套定义闭包（含定义视图），
 * 供 `cloneDefinitionTree` 以外部来源方式深拷贝。
 */
function collectExternalDefinitionTree(
  definition: SubsystemDef,
  document: ModelDocument | undefined,
  rootKey: string,
): { defs: Record<string, SubsystemDef>; views: Record<string, View> } {
  const defs: Record<string, SubsystemDef> = { [rootKey]: definition };
  const views: Record<string, View> = {};
  const sourceDefs = document?.semantic?.subsystems ?? {};
  const sourceViews = document?.view?.subsystems ?? {};
  const seen = new Set<string>();
  const visit = (def: SubsystemDef): void => {
    for (const block of def.blocks ?? []) {
      if (block?.type !== 'Subsystem') continue;
      const params = isRecordLike(block.params) ? block.params : {};
      const nestedId = typeof params.definition === 'string' ? params.definition : '';
      if (!nestedId || seen.has(nestedId)) continue;
      const nested = sourceDefs[nestedId];
      if (!nested) continue;
      seen.add(nestedId);
      defs[nestedId] = nested;
      if (sourceViews[nestedId]) views[nestedId] = sourceViews[nestedId];
      visit(nested);
    }
  };
  visit(definition);
  return { defs, views };
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 找到引用指定定义 ID 的父作用域与 Subsystem 实例块。
 * P0 每个定义只属于一个实例，但这里遍历全部作用域以稳妥处理历史文档。
 */
function instancesOfDefinition(
  draft: Draft<ModelDocument>,
  definitionId: string,
): Array<{ scope: InternalScope; instance: BlockDraft }> {
  const out: Array<{ scope: InternalScope; instance: BlockDraft }> = [];
  for (const scope of allScopes(draft)) {
    for (const block of scope.blocks) {
      if (!block || block.type !== 'Subsystem') continue;
      const params = isRecordLike(block.params) ? block.params : {};
      if (params.definition === definitionId) out.push({ scope, instance: block });
    }
  }
  return out;
}

/** 级联收集一个定义及其内部引用到的嵌套定义 ID */
export function collectDefinitionClosure(
  draft: Pick<ModelDocument, 'semantic'>,
  rootDefId: string,
): string[] {
  const defs = draft.semantic.subsystems as Record<string, SubsystemDef> | undefined;
  if (!defs) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (defId: string): void => {
    if (seen.has(defId) || !defs[defId]) return;
    seen.add(defId);
    out.push(defId);
    const def = defs[defId];
    for (const block of def.blocks ?? []) {
      if (block?.type !== 'Subsystem') continue;
      const params = isRecordLike(block.params) ? block.params : {};
      if (typeof params.definition === 'string') visit(params.definition);
    }
  };
  visit(rootDefId);
  return out;
}

export interface DefinitionIdCheck {
  readonly ok: boolean;
  readonly name?: string;
  readonly message?: string;
}

/** 定义 ID 改名校验：非空、去首尾空白后不与已有定义 ID 重复 */
export function validateSubsystemDefinitionId(
  document: Pick<ModelDocument, 'semantic'>,
  definitionId: string,
  rawId: unknown,
): DefinitionIdCheck {
  const defs = document.semantic.subsystems;
  if (!defs || !Object.prototype.hasOwnProperty.call(defs, definitionId)) {
    return { ok: false, message: '子模块定义不存在' };
  }
  if (typeof rawId !== 'string') return { ok: false, message: '定义 ID 必须为文本' };
  const next = rawId.trim();
  if (next === '') return { ok: false, message: '定义 ID 不能为空' };
  if (next !== definitionId && Object.prototype.hasOwnProperty.call(defs, next)) {
    return { ok: false, message: `定义 ID「${next}」已存在` };
  }
  return { ok: true, name: next };
}

/** 标签改名校验：非空、去首尾空白后在该定义全部标签（输入+输出合计）内唯一 */
export interface PortLabelCheck {
  readonly ok: boolean;
  readonly name?: string;
  readonly message?: string;
}

export function validatePortLabelName(
  document: Pick<ModelDocument, 'semantic'>,
  definitionId: string,
  blockId: string,
  rawName: unknown,
): PortLabelCheck {
  const def = document.semantic.subsystems?.[definitionId];
  if (!def) return { ok: false, message: '子模块定义不存在' };
  const target = def.blocks.find((block) => block.id === blockId);
  if (!target || (target.type !== 'Inport' && target.type !== 'Outport')) {
    return { ok: false, message: '目标块不是输入/输出标签' };
  }
  if (typeof rawName !== 'string') return { ok: false, message: '端口名称必须为文本' };
  const name = rawName.trim();
  if (name === '') return { ok: false, message: '端口名称不能为空' };
  for (const block of def.blocks) {
    if (!block || block.id === blockId) continue;
    if (block.type !== 'Inport' && block.type !== 'Outport') continue;
    if (portLabelName(block) === name) {
      return { ok: false, message: `端口名称「${name}」已存在（输入输出合计唯一）` };
    }
  }
  return { ok: true, name };
}

/* ------------------------------ recipe ------------------------------- */

function findBlockIndex(blocks: ReadonlyArray<{ id: string }>, id: string): number {
  return blocks.findIndex((block) => block.id === id);
}

/** 通用 payload：`{ semanticPatch: {...}, viewPatch: {...} }` 或 `{ document: { semantic, view } }` 浅合并 */
function applyGenericPatch(draft: Draft<ModelDocument>, cmd: Command): void {
  const payload = cmd.payload ?? {};
  const doc = recordField(payload, 'document') ?? payload;
  const semanticPatch = recordField(payload, 'semanticPatch') ?? asRecord(doc.semantic);
  const viewPatch = recordField(payload, 'viewPatch') ?? asRecord(doc.view);
  if (writesSemantic(cmd.target) && semanticPatch) {
    mergeInto(writableRecord(draft.semantic), semanticPatch);
  }
  if (writesView(cmd.target) && viewPatch) {
    mergeInto(writableRecord(ensureRootView(draft)), viewPatch);
  }
}

/** 空命令 recipe（用于作用域无效时 no-op，不产生任何 patch） */
function noop(): void {
  // 无作用域或非法目标：静默不写
}

/**
 * 单个块的级联删除（remove-block / remove-blocks 共用）：
 * 语义块 + 其入/出连线、视图节点 + 关联视图边；Subsystem 实例同步删除其定义树，
 * 接口标签同步删除父级实例上引用该端口的连线。
 */
function removeBlockCascade(
  draft: Draft<ModelDocument>,
  scope: ScopeAccess,
  id: string,
  sem: boolean,
  view: boolean,
): void {
  const blockIndex = findBlockIndex(scope.blocks, id);
  const removedBlock = blockIndex >= 0 ? scope.blocks[blockIndex] : undefined;
  const lineIds = scope.lines
    .filter((line) => line.from.block === id || line.to.block === id)
    .map((line) => line.id);
  const removedEdgeIds = new Set<string>([id, ...lineIds]);

  if (sem) {
    if (blockIndex >= 0) scope.blocks.splice(blockIndex, 1);
    for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
      const line = scope.lines[i];
      if (line.from.block === id || line.to.block === id) scope.lines.splice(i, 1);
    }
    if (removedBlock) {
      const params = isRecordLike(removedBlock.params) ? removedBlock.params : {};
      const type = String(removedBlock.type);
      // 删除 Subsystem 实例：同步删除其定义（含嵌套定义）与 view.subsystems，可一次撤销恢复
      if (type === 'Subsystem' && typeof params.definition === 'string') {
        const defIds = collectDefinitionClosure(draft, params.definition);
        const defs = writableRecord(draft.semantic).subsystems as Rec | undefined;
        if (defs) {
          for (const defId of defIds) delete defs[defId];
        }
        if (view && draft.view?.subsystems) {
          const subViews = draft.view.subsystems as Rec;
          for (const defId of defIds) delete subViews[defId];
        }
      }
      // 删除接口标签：同步删除父级实例上引用该端口的连线与视图折点
      if ((type === 'Inport' || type === 'Outport') && scope.defId) {
        const labelName = portLabelName(removedBlock as unknown as SemanticBlock);
        const labelPort = type === 'Inport' ? INPORT_OUTPUT_PORT : OUTPORT_INPUT_PORT;
        void labelPort;
        for (const { scope: parent, instance } of instancesOfDefinition(draft, scope.defId)) {
          if (parent.defId === scope.defId) continue;
          const removed = new Set<string>();
          for (let i = parent.lines.length - 1; i >= 0; i -= 1) {
            const line = parent.lines[i];
            const touchesFrom = line.from.block === instance.id && line.from.port === labelName;
            const touchesTo = line.to.block === instance.id && line.to.port === labelName;
            if (touchesFrom || touchesTo) {
              removed.add(line.id);
              parent.lines.splice(i, 1);
            }
          }
          if (parent.view && removed.size > 0) {
            removeEdgeIds(parent.view, removed);
          }
        }
      }
    }
  }
  if (view) {
    const v = scope.view();
    const index = viewNodeIndex(v, id);
    if (index >= 0) v.nodes!.splice(index, 1);
    removeEdgeIds(v, removedEdgeIds);
  }
}

/** 单条 Command 的 Immer recipe；不直接触碰历史与哈希 */
export function commandRecipe(cmd: Command): CommandRecipe {
  return (draft) => {
    const payload: Rec = cmd.payload ?? {};
    const sem = writesSemantic(cmd.target);
    const view = writesView(cmd.target);
    const scopeId = commandScope(cmd);
    const scope = resolveScope(draft, scopeId);
    if (!scope) return;

    switch (cmd.kind) {
      case 'add-block': {
        const block = recordField(payload, 'block') ?? payload;
        const id = stringField(payload, 'id', 'blockId') ?? asString(block.id) ?? '';
        if (sem) {
          scope.blocks.push({
            id,
            type: (asString(block.type) ?? 'Compute') as BlockDraft['type'],
            params: (recordField(block, 'params') ?? {}) as BlockDraft['params'],
          });
        }
        if (view) {
          const node = recordField(payload, 'node') ?? {};
          const w = asNumber(node.w) ?? asNumber(payload.w);
          const h = asNumber(node.h) ?? asNumber(payload.h);
          const v = scope.view();
          v.nodes!.push({
            id,
            x: asNumber(node.x) ?? asNumber(payload.x) ?? 0,
            y: asNumber(node.y) ?? asNumber(payload.y) ?? 0,
            ...(w !== undefined ? { w } : {}),
            ...(h !== undefined ? { h } : {}),
            ...(asString(node.label) ? { label: asString(node.label) } : {}),
            ...(asString(node.style) ? { style: asString(node.style) } : {}),
            ...(asString(node.icon) ? { icon: asString(node.icon) } : {}),
            ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {}),
            ...(typeof node.portLabelsVisible === 'boolean'
              ? { portLabelsVisible: node.portLabelsVisible }
              : {}),
            ...(sanitizeNodeAppearance(node.appearance) !== undefined
              ? { appearance: sanitizeNodeAppearance(node.appearance)! }
              : {}),
          });
        }
        break;
      }
      case 'remove-block': {
        const id = stringField(payload, 'id', 'blockId') ?? '';
        removeBlockCascade(draft, scope, id, sem, view);
        break;
      }
      case 'remove-blocks': {
        // 原子批量删除：所有选中模块（连同其连线）与显式选中的连线在同一个 recipe 内完成，
        // 只产生一组 patches → 整批操作一步撤销/重做。
        const blockIds = asArray(payload.ids).filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        for (const id of blockIds) removeBlockCascade(draft, scope, id, sem, view);
        const edgeIds = new Set(
          asArray(payload.edgeIds).filter(
            (value): value is string => typeof value === 'string' && value.length > 0,
          ),
        );
        if (edgeIds.size > 0) {
          if (sem) {
            for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
              if (edgeIds.has(scope.lines[i].id)) scope.lines.splice(i, 1);
            }
          }
          if (view) removeEdgeIds(scope.view(), edgeIds);
        }
        break;
      }
      case 'duplicate-blocks': {
        // 原子批量复制：按复制计划逐个写入新块（深拷贝 params；Subsystem 独立定义树）与
        // 视图节点，再写入内部连线与视图边；新 ID 来自计划（全局唯一）。
        if (!sem || !view) break;
        const rawBlocks = asArray(payload.blocks);
        const semanticRec = writableRecord(draft.semantic);
        const created = new Set<string>();
        const createdLabels: Array<{ id: string; type: 'Inport' | 'Outport' }> = [];
        // 视图惰性 ensure：全部候选都被跳过时不触碰 view（不产生 annotations 等空 patch）
        let viewRef: WritableView | undefined;
        const peekView = (): View | undefined =>
          scope.defId
            ? (draft.view?.subsystems as Record<string, View> | undefined)?.[scope.defId]
            : (draft.view as View | undefined);
        for (const raw of rawBlocks) {
          const item = asRecord(raw);
          if (!item) continue;
          const sourceId = stringField(item, 'sourceId') ?? '';
          const newId = stringField(item, 'id') ?? '';
          const node = recordField(item, 'node');
          if (!sourceId || !newId || !node || created.has(newId)) continue;
          // 新 ID 不得与当前作用域已有块/视图节点冲突（防御性校验，计划本应保证）
          if (scope.blocks.some((block) => block.id === newId)) continue;
          if ((peekView()?.nodes ?? []).some((viewNode) => viewNode.id === newId)) continue;
          const source = scope.blocks.find((block) => block.id === sourceId);
          if (!source) continue;
          const params = cloneValue(isRecordLike(source.params) ? source.params : {});
          // 接口标签复制后必须保持定义内端口名唯一（输入输出合计），否则父级端口与连线冲突
          if (String(source.type) === 'Inport' || String(source.type) === 'Outport') {
            const base =
              portLabelName(source as unknown as SemanticBlock) ||
              (String(source.type) === 'Inport' ? 'in' : 'out');
            const usedNames = new Set<string>();
            for (const block of scope.blocks) {
              if (block.type !== 'Inport' && block.type !== 'Outport') continue;
              usedNames.add(portLabelName(block as unknown as SemanticBlock));
            }
            let suffix = 1;
            let unique = base;
            while (usedNames.has(unique)) unique = `${base}_${String(suffix++)}`;
            params.name = unique;
            // 位次由下方统一重排写入同向最后一位
            delete params.order;
          }
          if (String(source.type) === 'Subsystem') {
            const oldDefId = typeof params.definition === 'string' ? params.definition : '';
            const defsAny = semanticRec.subsystems;
            const hasDef =
              oldDefId.length > 0 && isRecordLike(defsAny) && isRecordLike((defsAny as Rec)[oldDefId]);
            if (!hasDef) continue;
            if (!isRecordLike(semanticRec.subsystems)) semanticRec.subsystems = {};
            const defs = semanticRec.subsystems as Record<string, SubsystemDef>;
            let n = 1;
            while (defs[`sub-${String(n)}`]) n += 1;
            const newDefId = `sub-${String(n)}`;
            // 复制品必须拥有独立定义树（P0 每个定义只属于一个实例），嵌套定义一并重映射
            const cloned = cloneDefinitionTree(draft, oldDefId, newId, newDefId);
            if (!cloned) continue;
            for (const [defId, def] of Object.entries(cloned.defs)) defs[defId] = def;
            const rootView = ensureRootView(draft);
            if (!rootView.subsystems) rootView.subsystems = {};
            const subViews = rootView.subsystems as Record<string, View>;
            for (const [defId, defView] of Object.entries(cloned.views)) subViews[defId] = defView;
            params.definition = newDefId;
          }
          scope.blocks.push({
            id: newId,
            type: source.type,
            params: params as BlockDraft['params'],
          });
          created.add(newId);
          if (source.type === 'Inport' || source.type === 'Outport') {
            createdLabels.push({ id: newId, type: source.type });
          }
          const w = asNumber(node.w);
          const h = asNumber(node.h);
          const label = stringField(node, 'label');
          const style = stringField(node, 'style');
          const icon = stringField(node, 'icon');
          viewRef ??= scope.view();
          viewRef.nodes!.push({
            id: newId,
            x: asNumber(node.x) ?? 0,
            y: asNumber(node.y) ?? 0,
            ...(w !== undefined ? { w: Math.max(GRID, w) } : {}),
            ...(h !== undefined ? { h: Math.max(GRID, h) } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(style !== undefined ? { style } : {}),
            ...(icon !== undefined ? { icon } : {}),
            ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {}),
            ...(typeof node.portLabelsVisible === 'boolean'
              ? { portLabelsVisible: node.portLabelsVisible }
              : {}),
            ...(sanitizeNodeAppearance(node.appearance) !== undefined
              ? { appearance: sanitizeNodeAppearance(node.appearance)! }
              : {}),
          });
        }
        if (created.size === 0) break;
        // 复制出的接口标签按复制顺序固定排在同向端口最后：既有标签保持当前显示顺序，整体稠密写入 1..N
        for (const type of ['Inport', 'Outport'] as const) {
          const labels = createdLabels.filter((label) => label.type === type);
          if (labels.length === 0) continue;
          const defLike = { blocks: scope.blocks } as unknown as SubsystemDef;
          const ordered = orderedPortLabelIds(defLike, type).filter((id) => !created.has(id));
          for (const label of labels) ordered.push(label.id);
          ordered.forEach((id, index) => {
            const target = scope.blocks.find((block) => block.id === id);
            if (target && (target.type === 'Inport' || target.type === 'Outport')) {
              writableRecord(target.params).order = index + 1;
            }
          });
        }
        const targetView = viewRef ?? scope.view();
        const usedLineIds = new Set<string>();
        for (const line of scope.lines) usedLineIds.add(line.id);
        for (const edge of targetView.edges ?? []) usedLineIds.add(edge.id);
        for (const raw of asArray(payload.lines)) {
          const item = asRecord(raw);
          if (!item) continue;
          const from = recordField(item, 'from');
          const to = recordField(item, 'to');
          const fromBlock = stringField(from ?? {}, 'block') ?? '';
          const toBlock = stringField(to ?? {}, 'block') ?? '';
          const fromPort = stringField(from ?? {}, 'port') ?? '';
          const toPort = stringField(to ?? {}, 'port') ?? '';
          if (!fromBlock || !toBlock || !fromPort || !toPort) continue;
          if (!created.has(fromBlock) || !created.has(toBlock)) continue;
          const requested = stringField(item, 'id');
          const lineId =
            requested !== undefined && requested.length > 0 && !usedLineIds.has(requested)
              ? requested
              : uniqueLineId(usedLineIds, 'line');
          usedLineIds.add(lineId);
          const nextLine: Rec = {
            id: lineId,
            from: { block: fromBlock, port: fromPort },
            to: { block: toBlock, port: toPort },
          };
          const valueType = stringField(item, 'type');
          const dimension = asNumber(item.dimension);
          const signal = stringField(item, 'signal');
          if (valueType !== undefined) nextLine.type = valueType;
          if (dimension !== undefined) nextLine.dimension = dimension;
          if (signal !== undefined) nextLine.signal = signal;
          scope.lines.push(nextLine as unknown as LineDraft);
          if (!(targetView.edges ?? []).some((edge) => edge.id === lineId)) {
            targetView.edges!.push({ id: lineId });
          }
        }
        break;
      }
      case 'move-node': {
        const nodes = Array.isArray(payload.nodes) ? payload.nodes : [payload];
        const points = Array.isArray(payload.points) ? payload.points : undefined;
        if (!view) break;
        const v = scope.view();
        for (const raw of nodes) {
          const item = asRecord(raw);
          if (!item) continue;
          const id = stringField(item, 'id', 'nodeId');
          if (!id) continue;
          const index = viewNodeIndex(v, id);
          if (index < 0) continue;
          const node = v.nodes![index];
          const x = asNumber(item.x);
          const y = asNumber(item.y);
          if (x !== undefined) node.x = x;
          if (y !== undefined) node.y = y;
          const w = asNumber(item.w);
          const h = asNumber(item.h);
          if (w !== undefined) node.w = w;
          if (h !== undefined) node.h = h;
          // 端口数决定的最小高度：旧视图高度不足时同步扩高（不主动缩小）
          const block = scope.blocks.find((entry) => entry.id === id);
          if (block) {
            const required = requiredNodeHeight(block, draft.semantic as unknown as Semantic);
            const effectiveH = asNumber(node.h) ?? defaultSizeOf(block).h;
            if (required > effectiveH) node.h = required;
          }
        }
        if (points && stringField(payload, 'id', 'edgeId')) {
          const edgeId = stringField(payload, 'id', 'edgeId')!;
          const edge = (v.edges ?? []).find((e) => e.id === edgeId);
          if (edge) {
            edge.points = points as Array<[number, number]>;
          }
        }
        break;
      }
      case 'connect': {
        const line = recordField(payload, 'line') ?? payload;
        const id = stringField(payload, 'id', 'lineId') ?? asString(line.id) ?? '';
        if (sem) {
          const from = recordField(line, 'from') ?? {};
          const to = recordField(line, 'to') ?? {};
          const nextFrom = { block: asString(from.block) ?? '', port: asString(from.port) ?? '' };
          const nextTo = { block: asString(to.block) ?? '', port: asString(to.port) ?? '' };
          // 按 id 幂等 upsert：改接只更新端点，保留原 line 的 signal/type 等语义字段
          const existing = scope.lines.find((item) => item.id === id);
          if (existing) {
            existing.from = nextFrom;
            existing.to = nextTo;
          } else {
            scope.lines.push({ id, from: nextFrom, to: nextTo });
          }
        }
        if (view) {
          const edge = recordField(payload, 'edge') ?? {};
          const edgeId = asString(edge.id) ?? id;
          // 已有同 id 的视图边：替换为最小 `{ id }`（清空旧手工折点，保持数组顺序）
          const edges = scope.view().edges!;
          const existingIndex = edges.findIndex((item) => item.id === edgeId);
          if (existingIndex >= 0) {
            edges[existingIndex] = { id: edgeId };
          } else {
            edges.push({
              id: edgeId,
              ...(Array.isArray(edge.points)
                ? { points: edge.points as Array<[number, number]> }
                : {}),
            });
          }
        }
        break;
      }
      case 'set-label': {
        if (!view) break;
        const id = stringField(payload, 'id', 'nodeId') ?? '';
        const v = scope.view();
        const nodes = v.nodes;
        if (!nodes) break;
        const node = nodes.find((item) => item.id === id);
        if (!node) break;
        const label = asString(payload.label) ?? '';
        if (label.trim().length > 0) {
          node.label = label;
        } else {
          delete node.label;
        }
        break;
      }
      case 'set-port-labels': {
        if (!view) break;
        const id = stringField(payload, 'id', 'nodeId') ?? '';
        const visible = payload.visible;
        if (typeof visible !== 'boolean') break;
        const nodes = scope.view().nodes;
        if (!nodes) break;
        const node = nodes.find((item) => item.id === id);
        if (!node) break;
        node.portLabelsVisible = visible;
        break;
      }
      case 'set-appearance': {
        if (!view) break;
        const id = stringField(payload, 'id', 'nodeId') ?? '';
        const nodes = scope.view().nodes;
        if (!nodes) break;
        const node = nodes.find((item) => item.id === id);
        if (!node) break;
        const appearance = sanitizeNodeAppearance(payload.appearance);
        if (appearance) {
          node.appearance = appearance;
        } else {
          delete node.appearance;
        }
        break;
      }
      case 'disconnect': {
        const id = stringField(payload, 'id', 'lineId', 'edgeId') ?? '';
        if (sem) {
          for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
            if (scope.lines[i].id === id) scope.lines.splice(i, 1);
          }
        }
        if (view) {
          removeById(scope.view().edges as unknown[] | undefined, id);
        }
        break;
      }
      case 'split-edge': {
        // 将选中信号线及其同层级同源（同一 from.block + from.port）的所有连线拆分为
        // 1 个共享 local Goto + 每条原线各 1 个 From（共用同一 tag）：
        // 合并后的 源 → Goto.u，以及每条 From.y → 各自原目标。
        // 编译器对 Goto 施加单入约束，故同源输入线合并为 1 条；
        // 全部在同一 recipe 内完成，一步撤销即可完整还原。
        if (!sem || !view) break;
        const tag = stringField(payload, 'tag')?.trim() ?? '';
        const gotoId = stringField(payload, 'gotoId') ?? '';
        const gotoPort = stringField(payload, 'gotoPort') ?? '';
        const fromPort = stringField(payload, 'fromPort') ?? '';
        const inputLineId = stringField(payload, 'inputLineId') ?? '';
        const gotoNode = recordField(payload, 'gotoNode');
        const rawItems = asArray(payload.items);
        const singleItem = (): Rec[] => {
          const edgeId = stringField(payload, 'edgeId', 'id', 'lineId') ?? '';
          const fromId = stringField(payload, 'fromId') ?? '';
          const outputLineId = stringField(payload, 'outputLineId') ?? '';
          const fromNode = recordField(payload, 'fromNode');
          return edgeId !== '' && fromId !== '' && outputLineId !== '' && fromNode
            ? [{ edgeId, fromId, outputLineId, fromNode }]
            : [];
        };
        const items = rawItems.length > 0 ? rawItems.map(asRecord) : singleItem();
        if (
          tag === '' || gotoId === '' || gotoPort === '' || fromPort === '' ||
          inputLineId === '' || !gotoNode || items.length === 0 ||
          items.some((item) => !item)
        ) break;
        const splitItems = items.map((item) => ({
          edgeId: stringField(item!, 'edgeId', 'id', 'lineId') ?? '',
          fromId: stringField(item!, 'fromId') ?? '',
          outputLineId: stringField(item!, 'outputLineId') ?? '',
          fromNode: recordField(item!, 'fromNode'),
        }));
        if (splitItems.some((item) =>
          item.edgeId === '' || item.fromId === '' || item.outputLineId === '' || !item.fromNode
        )) break;

        const lineIndexById = new Map<string, number>();
        scope.lines.forEach((line, index) => lineIndexById.set(line.id, index));
        const indices = splitItems.map((item) => lineIndexById.get(item.edgeId));
        if (indices.some((index) => index === undefined)) break;
        const originals = indices.map((index) => scope.lines[index!]!);
        if (originals.some((line) => !line.from?.block || !line.to?.block)) break;
        const sourceBlock = originals[0]!.from.block;
        const sourcePort = originals[0]!.from.port;
        // 同源判定：同一源模块 + 同一输出端口
        if (originals.some((line) =>
          line.from.block !== sourceBlock || line.from.port !== sourcePort
        )) break;

        const newBlockIds = [gotoId, ...splitItems.map((item) => item.fromId)];
        const newLineIds = [inputLineId, ...splitItems.map((item) => item.outputLineId)];
        if (
          new Set(newBlockIds).size !== newBlockIds.length ||
          new Set(newLineIds).size !== newLineIds.length
        ) break;
        if (scope.blocks.some((block) => newBlockIds.includes(block.id))) break;
        if (scope.lines.some((line) => newLineIds.includes(line.id))) break;
        const v = scope.view();
        if ((v.nodes ?? []).some((node) => newBlockIds.includes(node.id))) break;
        if ((v.edges ?? []).some((edge) => newLineIds.includes(edge.id))) break;

        const inputLine = {
          ...cloneValue(originals[0] as unknown as Line),
          id: inputLineId,
          from: { block: sourceBlock, port: sourcePort },
          to: { block: gotoId, port: gotoPort },
        } as unknown as LineDraft;
        const outputLines = splitItems.map((item, index) => {
          const original = originals[index]!;
          return {
            ...cloneValue(original as unknown as Line),
            id: item.outputLineId,
            from: { block: item.fromId, port: fromPort },
            to: { block: original.to.block, port: original.to.port },
          } as unknown as LineDraft;
        });
        // 按原位置从后往前逐条替换，保持连线顺序稳定
        const orderedLines = indices
          .map((index, i) => ({
            index: index!,
            replacement: i === 0 ? [inputLine, outputLines[i]!] : [outputLines[i]!],
          }))
          .sort((a, b) => b.index - a.index);
        for (const entry of orderedLines) {
          scope.lines.splice(entry.index, 1, ...entry.replacement);
        }

        scope.blocks.push(
          { id: gotoId, type: 'Goto', params: { tag, scope: 'local' } } as unknown as BlockDraft,
          ...splitItems.map((item) =>
            ({ id: item.fromId, type: 'From', params: { tag } } as unknown as BlockDraft),
          ),
        );

        if (!v.edges) v.edges = [];
        const edgeIndexById = new Map<string, number>();
        v.edges.forEach((edge, index) => edgeIndexById.set(edge.id, index));
        const edgeIndices = splitItems.map((item) => edgeIndexById.get(item.edgeId));
        const orderedEdges = edgeIndices
          .map((index, i) => ({
            index,
            replacement: i === 0
              ? [{ id: inputLineId }, { id: splitItems[i]!.outputLineId }]
              : [{ id: splitItems[i]!.outputLineId }],
          }))
          .filter((entry): entry is { index: number; replacement: Array<{ id: string }> } =>
            entry.index !== undefined,
          )
          .sort((a, b) => b.index - a.index);
        for (const entry of orderedEdges) {
          v.edges.splice(entry.index, 1, ...entry.replacement);
        }
        edgeIndices.forEach((index, i) => {
          if (index !== undefined) return;
          if (i === 0) v.edges!.push({ id: inputLineId });
          v.edges!.push({ id: splitItems[i]!.outputLineId });
        });

        if (!v.nodes) v.nodes = [];
        v.nodes.push(
          {
            id: gotoId,
            x: toIntOr(gotoNode.x, 0),
            y: toIntOr(gotoNode.y, 0),
            w: toIntOr(gotoNode.w, 120),
            h: toIntOr(gotoNode.h, 30),
          },
          ...splitItems.map((item) => ({
            id: item.fromId,
            x: toIntOr(item.fromNode!.x, 0),
            y: toIntOr(item.fromNode!.y, 0),
            w: toIntOr(item.fromNode!.w, 120),
            h: toIntOr(item.fromNode!.h, 30),
          })),
        );
        break;
      }
      case 'set-goto-tag': {
        // Goto 标签改名：按 payload.syncFroms 决定是否在同一原子命令内同步匹配到的 From。
        if (!sem) break;
        const blockId = stringField(payload, 'blockId', 'id') ?? '';
        const nextTag = stringField(payload, 'tag')?.trim() ?? '';
        if (blockId === '' || nextTag === '') break;
        let gotoBlock: BlockDraft | undefined;
        let gotoOwnerDefId = scopeId;
        const scoped = resolveScope(draft, scopeId);
        gotoBlock = scoped?.blocks.find((block) => block.id === blockId && block.type === 'Goto');
        if (!gotoBlock) {
          for (const candidate of allScopes(draft)) {
            const found = candidate.blocks.find((block) => block.id === blockId && block.type === 'Goto');
            if (found) {
              gotoBlock = found;
              gotoOwnerDefId = candidate.defId;
              break;
            }
          }
        }
        if (!gotoBlock) break;
        const gotoParams = writableRecord(gotoBlock.params);
        const prevTag = asString(gotoParams.tag)?.trim() ?? '';
        if (prevTag === nextTag) break;
        // 必须在改写 Goto.tag 之前求出匹配 From（全局 Goto 的 owner 由 tag 派生）
        const matched =
          payload.syncFroms === true
            ? findMatchingFroms(draft as unknown as ModelDocument, gotoOwnerDefId, blockId)
            : [];
        gotoParams.tag = nextTag;
        for (const ref of matched) {
          const fromScope = resolveScope(draft, ref.scopeId);
          const fromBlock = fromScope?.blocks.find((block) => block.id === ref.blockId && block.type === 'From');
          if (fromBlock) writableRecord(fromBlock.params).tag = nextTag;
        }
        break;
      }
      case 'set-param':
      case 'set-function-body': {
        const id = stringField(payload, 'id', 'blockId') ?? '';
        if (!sem) break;
        const index = findBlockIndex(scope.blocks, id);
        if (index < 0) break;
        const block = scope.blocks[index];
        const params = recordField(payload, 'params');
        if (params) mergeInto(writableRecord(block.params), params);
        const key = stringField(payload, 'key', 'name');
        if (key !== undefined) {
          writableRecord(block.params)[key] =
            cmd.kind === 'set-function-body'
              ? (asString(payload.body) ?? asString(payload.value) ?? '')
              : payload.value;
        }
        if (cmd.kind === 'set-function-body' && payload.body !== undefined && key === undefined) {
          writableRecord(block.params).body = payload.body;
        }
        if (view) {
          const v = scope.view();
          const node = v.nodes?.find((item) => item.id === id);
          growViewNodeForBlock(draft, scope, block as unknown as SemanticBlock, node as { h?: number; y?: number } | undefined);
        }
        break;
      }
      case 'set-signal': {
        // 信号表编辑：写端 SignalWrite 块（name/dtype/x0）作为唯一语义来源；
        // 改名时同一原子命令内同步所有同名 SignalRead 块，保证一步撤销且不产生断链中间态。
        // 写端/读端可位于根作用域或任意子模块定义，按块 ID 定位，不依赖 cmd.scope。
        if (!sem) break;
        const blockId = stringField(payload, 'blockId', 'id') ?? '';
        if (blockId === '') break;
        const scopes = allScopes(draft);
        let write: BlockDraft | undefined;
        for (const scopeItem of scopes) {
          const found = scopeItem.blocks.find(
            (candidate) => candidate.id === blockId && candidate.type === 'SignalWrite',
          );
          if (found) {
            write = found;
            break;
          }
        }
        if (!write) break;
        const writeParams = writableRecord(write.params);
        const prevName = asString(writeParams.name)?.trim() ?? '';
        const nextNameRaw = asString(payload.name);
        if (nextNameRaw !== undefined && nextNameRaw.trim() !== '') {
          writeParams.name = nextNameRaw.trim();
        }
        if (Object.prototype.hasOwnProperty.call(payload, 'dtype')) {
          const dtype = asString(payload.dtype);
          if (dtype === undefined || dtype === '') delete writeParams.dtype;
          else writeParams.dtype = dtype;
        }
        if (Object.prototype.hasOwnProperty.call(payload, 'x0')) {
          const x0 = payload.x0;
          if (typeof x0 === 'number' && Number.isFinite(x0)) writeParams.x0 = x0;
          else if (typeof x0 === 'string' && x0.trim() !== '') writeParams.x0 = x0.trim();
          else delete writeParams.x0;
        }
        const nextName = asString(writeParams.name)?.trim() ?? '';
        if (prevName !== '' && nextName !== '' && prevName !== nextName) {
          for (const scopeItem of scopes) {
            for (const block of scopeItem.blocks) {
              if (block.type !== 'SignalRead') continue;
              const readParams = writableRecord(block.params);
              if (asString(readParams.name)?.trim() === prevName) readParams.name = nextName;
            }
          }
        }
        break;
      }
      case 'set-parameters': {
        // 全局参数表整表替换（新增/编辑/删除行统一为一条可撤销命令）：
        // 深拷贝 payload 防止与外部对象共享引用；空表删除字段保持模型干净，undo 由 patches 恢复。
        if (!sem) break;
        const next = cloneValue(recordField(payload, 'parameters') ?? {});
        const semantic = writableRecord(draft.semantic);
        if (Object.keys(next).length === 0) {
          if (Object.prototype.hasOwnProperty.call(semantic, 'parameters')) {
            delete semantic.parameters;
          }
        } else {
          semantic.parameters = next;
        }
        break;
      }
      case 'set-subsystem-parameters': {
        // 子模块定义局部参数声明表整表替换（作用域=定义 ID；空表删除字段）
        if (!sem) break;
        const defId = typeof cmd.scope === 'string' && cmd.scope.length > 0
          ? cmd.scope
          : (stringField(payload, 'definitionId') ?? '');
        const defs = (draft.semantic as Rec).subsystems;
        if (!isRecordLike(defs)) break;
        const def = (defs as Record<string, unknown>)[defId];
        if (!isRecordLike(def)) break;
        const next = cloneValue(recordField(payload, 'parameters') ?? {});
        const defRec = writableRecord(def);
        if (Object.keys(next).length === 0) {
          if (Object.prototype.hasOwnProperty.call(defRec, 'parameters')) delete defRec.parameters;
        } else {
          defRec.parameters = next;
        }
        break;
      }
      case 'rename-subsystem-definition': {
        // 定义 ID 重命名（target='both'）：级联更新 semantic.subsystems 键、
        // view.subsystems 键与所有 Subsystem 实例的 params.definition，作为一条可撤销命令。
        if (!sem || !view) break;
        const oldId = scopeId ?? stringField(payload, 'definitionId') ?? '';
        const check = validateSubsystemDefinitionId(draft as unknown as ModelDocument, oldId, payload.nextDefinitionId);
        if (!check.ok || check.name === undefined || check.name === oldId) break;
        const nextId = check.name;
        const instances = instancesOfDefinition(draft, oldId);
        const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef>;
        const nextDefs: Record<string, SubsystemDef> = {};
        for (const [key, value] of Object.entries(defs)) {
          nextDefs[key === oldId ? nextId : key] = value;
        }
        writableRecord(draft.semantic).subsystems = nextDefs;
        const viewDefs = draft.view?.subsystems as Record<string, View> | undefined;
        if (viewDefs && Object.prototype.hasOwnProperty.call(viewDefs, oldId)) {
          const nextViewDefs: Record<string, View> = {};
          for (const [key, value] of Object.entries(viewDefs)) {
            nextViewDefs[key === oldId ? nextId : key] = value;
          }
          writableRecord(draft.view).subsystems = nextViewDefs;
        }
        for (const { instance } of instances) {
          writableRecord(instance.params).definition = nextId;
        }
        break;
      }
      case 'set-subsystem-enable': {
        // 子模块定义使能开关（作用域=定义 ID）：enable 为 undefined/null 时删除该字段（默认禁止）
        if (!sem) break;
        const defId = scopeId ?? stringField(payload, 'definitionId') ?? '';
        const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
        const def = defs?.[defId];
        if (!def) break;
        const defRec = writableRecord(def);
        const enable = payload.enable;
        if (enable === undefined || enable === null) {
          const prevEnable = isRecordLike(defRec.enable) ? defRec.enable : undefined;
          const portName =
            (typeof prevEnable?.portName === 'string' && prevEnable.portName.trim()) || 'en';
          if (Object.prototype.hasOwnProperty.call(defRec, 'enable')) delete defRec.enable;
          // 禁用使能端口时实际断开所有引用该定义的实例上指向使能端口的连线与视图折点
          for (const { scope: parent, instance } of instancesOfDefinition(draft, defId)) {
            const removed = new Set<string>();
            for (let i = parent.lines.length - 1; i >= 0; i -= 1) {
              const line = parent.lines[i];
              if (line.to.block === instance.id && line.to.port === portName) {
                removed.add(line.id);
                parent.lines.splice(i, 1);
              }
            }
            if (parent.view && removed.size > 0) removeEdgeIds(parent.view, removed);
          }
        } else if (isRecordLike(enable)) {
          defRec.enable = cloneValue(enable);
        }
        break;
      }
      case 'set-solver-config': {
        if (!sem) break;
        const cfg = recordField(payload, 'config') ?? payload;
        const current = draft.semantic.config.solver;
        const patch = asRecord(cfg) ?? {};
        const next = {
          ...current,
          ...patch,
        } as Draft<ModelDocument>['semantic']['config']['solver'];
        // 界面不再手工设置 h：未携带 h/step 时清除旧值，让编译器按离散模块自动推导
        if (!Object.prototype.hasOwnProperty.call(patch, 'h')) delete next.h;
        if (!Object.prototype.hasOwnProperty.call(patch, 'step')) delete next.step;
        // 停止时间清空时显式下发 stop: undefined，删除旧值而非保留
        if (Object.prototype.hasOwnProperty.call(patch, 'stop') && patch.stop === undefined) {
          delete next.stop;
        }
        draft.semantic.config.solver = next;
        break;
      }
      case 'set-codegen-config': {
        if (!sem) break;
        const patch = recordField(payload, 'config') ?? payload;
        const current: CodegenConfig = draft.semantic.config.codegen ?? { targets: [] };
        const next: CodegenConfig = { ...current };
        if (Array.isArray(patch.targets)) {
          next.targets = patch.targets.filter(
            (item): item is string => typeof item === 'string' && item.length > 0,
          );
        }
        // 枚举合法性由生成器按权威诊断裁决；命令层只做类型保护
        if (typeof patch.defaultInt === 'string') {
          next.defaultInt = patch.defaultInt as CodegenConfig['defaultInt'];
        } else if (
          patch.defaultInt === undefined &&
          Object.prototype.hasOwnProperty.call(patch, 'defaultInt')
        ) {
          delete next.defaultInt;
        }
        if (typeof patch.defaultFloat === 'string') {
          next.defaultFloat = patch.defaultFloat as CodegenConfig['defaultFloat'];
        } else if (
          patch.defaultFloat === undefined &&
          Object.prototype.hasOwnProperty.call(patch, 'defaultFloat')
        ) {
          delete next.defaultFloat;
        }
        draft.semantic.config.codegen = next;
        break;
      }
      case 'set-probe': {
        if (!sem) break;
        const cfg = draft.semantic.config;
        if (!cfg.probes) cfg.probes = [];
        const probe = recordField(payload, 'probe') ?? payload;
        const name = stringField(probe, 'name', 'signal') ?? '';
        const existing = cfg.probes.find((p) => p.name === name);
        if (existing) {
          if (asString(probe.signal) !== undefined) existing.signal = asString(probe.signal)!;
          if (typeof probe.enabled === 'boolean') existing.enabled = probe.enabled;
          if (asString(probe.id) !== undefined) existing.id = asString(probe.id);
        } else {
          cfg.probes.push({
            name,
            signal: asString(probe.signal) ?? name,
            ...(asString(probe.id) ? { id: asString(probe.id) } : {}),
            ...(typeof probe.enabled === 'boolean' ? { enabled: probe.enabled } : {}),
          });
        }
        break;
      }
      case 'set-port-label': {
        if (!sem) break;
        const blockId = stringField(payload, 'blockId', 'id') ?? '';
        let defId = scopeId ?? stringField(payload, 'definitionId');
        if (!defId) {
          const owner = scopeOfBlock(draft, blockId);
          defId = owner?.defId;
        }
        if (!defId) break;
        const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
        const def = defs?.[defId] as unknown as { blocks: BlockDraft[]; lines: LineDraft[] } | undefined;
        if (!def || !Array.isArray(def.blocks)) break;
        const target = def.blocks.find((block) => block.id === blockId);
        if (!target) break;
        const type = String(target.type);
        if (type !== 'Inport' && type !== 'Outport') break;
        const rawName = payload.name !== undefined ? payload.name : payload.value;
        if (typeof rawName !== 'string') break;
        const nextName = rawName.trim();
        if (nextName === '') break;
        const duplicate = def.blocks.some((block) => {
          if (!block || block.id === blockId) return false;
          if (block.type !== 'Inport' && block.type !== 'Outport') return false;
          return portLabelName(block as unknown as SemanticBlock) === nextName;
        });
        if (duplicate) break;
        const targetParams = writableRecord(target.params);
        const oldName = typeof targetParams.name === 'string' ? targetParams.name.trim() : '';
        if (oldName === nextName && targetParams.name === nextName) break;
        targetParams.name = nextName;
        // 原子更新父级实例上引用旧端口名的连线；旧名仍被其它标签占用时说明另有同名端口承接，不改动父级
        const oldNameStillUsed =
          oldName !== '' &&
          def.blocks.some((block) => {
            if (!block || block.id === blockId) return false;
            if (block.type !== 'Inport' && block.type !== 'Outport') return false;
            return portLabelName(block as unknown as SemanticBlock) === oldName;
          });
        if (oldName !== '' && oldName !== nextName && !oldNameStillUsed) {
          for (const { scope: parent, instance } of instancesOfDefinition(draft, defId)) {
            if (parent.defId === defId) continue;
            for (const line of parent.lines) {
              if (line.from.block === instance.id && line.from.port === oldName) {
                line.from.port = nextName;
              }
              if (line.to.block === instance.id && line.to.port === oldName) {
                line.to.port = nextName;
              }
            }
          }
        }
        break;
      }
      case 'set-port-order': {
        // 原子写入同向接口标签的稠密位次（1..N），保证一次撤销恢复整次重排
        if (!sem) break;
        const defId = scopeId ?? stringField(payload, 'definitionId');
        if (!defId) break;
        const defs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
        const def = defs?.[defId] as unknown as { blocks: BlockDraft[] } | undefined;
        if (!def || !Array.isArray(def.blocks)) break;
        for (const raw of asArray(payload.updates)) {
          if (!isRecordLike(raw)) continue;
          const blockId = stringField(raw, 'blockId', 'id');
          const order = raw.order;
          if (!blockId || typeof order !== 'number' || !Number.isInteger(order) || order < 1) continue;
          const target = def.blocks.find((block) => block.id === blockId);
          if (!target || (target.type !== 'Inport' && target.type !== 'Outport')) continue;
          writableRecord(target.params).order = order;
        }
        break;
      }
      case 'pack-subsystem': {
        if (!sem || !view) break;
        const requestedIds = asArray(payload.ids).filter(
          (value): value is string => typeof value === 'string' && value.length > 0,
        );
        const idSet = new Set(requestedIds);
        const selected = scope.blocks.filter((block) => idSet.has(block.id));
        // 选中了当前作用域的接口标签：禁止打包（保持原状，不产生任何 patch）
        if (
          selected.some((block) => block.type === 'Inport' || block.type === 'Outport')
        ) {
          break;
        }
        const selectedIds = new Set(selected.map((block) => block.id));
        const viewRef = scope.view();
        const scopeSemantic = draft.semantic as unknown as Semantic;

        // 计算选中块在父级中的几何（缺视图节点时按顺序网格占位）；
        // 与 selector 同口径（网格对齐 + 薄型相位 + 端口最小高度），供精确端口锚点计算
        interface Rect { x: number; y: number; w: number; h: number }
        const rects = new Map<string, Rect>();
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxRight = Number.NEGATIVE_INFINITY;
        let maxBottom = Number.NEGATIVE_INFINITY;
        selected.forEach((block, index) => {
          const node = (viewRef.nodes ?? []).find((item) => item.id === block.id);
          const fallbackX = quantize(index * (NODE_W + GRID));
          const defaultSize = defaultSizeOf(block as unknown as { type?: unknown; params?: unknown });
          const raw: Rect = {
            x: quantize(node ? toIntOr(node.x, fallbackX) : fallbackX),
            y: quantize(node ? toIntOr(node.y, 0) : 0),
            w: Math.max(GRID, quantize(node ? toIntOr(node.w, defaultSize.w) : defaultSize.w)),
            h: Math.max(GRID, quantize(node ? toIntOr(node.h, defaultSize.h) : defaultSize.h)),
          };
          const thin = isThinBlockType(String(block.type));
          const normalized = normalizedRect(raw, raw, GRID, thin);
          const ports = resolveBlockPorts(block, scopeSemantic, blockRegistry);
          const requiredH = thin ? normalized.h : minNodeHeightForPorts(ports, defaultSize.h);
          const rect: Rect =
            normalized.h < requiredH
              ? { ...normalized, y: normalized.y - (requiredH - normalized.h), h: requiredH }
              : normalized;
          rects.set(block.id, rect);
          minX = Math.min(minX, rect.x);
          minY = Math.min(minY, rect.y);
          maxRight = Math.max(maxRight, rect.x + rect.w);
          maxBottom = Math.max(maxBottom, rect.y + rect.h);
        });
        void maxBottom;

        /** 原画板中某块端口的绝对锚点（与 adapter/routing.resolveAnchor 同口径） */
        const anchorOf = (
          blockId: string,
          port: string,
          isOut: boolean,
        ): { x: number; y: number } => {
          const rect = rects.get(blockId);
          const block = scope.blocks.find((item) => item.id === blockId);
          if (!rect || !block) return { x: minX, y: minY };
          const ports = resolveBlockPorts(block, scopeSemantic, blockRegistry);
          const anchors = portAnchors(ports, rect.w, rect.h);
          const relative = anchors[port] ?? { x: isOut ? rect.w : 0, y: rect.h / 2 };
          return { x: rect.x + relative.x, y: rect.y + relative.y };
        };

        // 跨界连线分组：入界按外部源端点归并；出界按内部源端点归并
        interface IncomingGroup { source: { block: string; port: string }; targets: Array<{ block: string; port: string }> }
        interface OutgoingGroup { source: { block: string; port: string }; targets: Array<{ block: string; port: string }> }
        const incoming = new Map<string, IncomingGroup>();
        const incomingOrder: string[] = [];
        const outgoing = new Map<string, OutgoingGroup>();
        const outgoingOrder: string[] = [];
        const internalLines: Line[] = [];
        const removedLineIds = new Set<string>();
        for (const line of scope.lines) {
          const fromIn = selectedIds.has(line.from.block);
          const toIn = selectedIds.has(line.to.block);
          if (fromIn && toIn) {
            internalLines.push(cloneValue(line as unknown as Line));
            removedLineIds.add(line.id);
          } else if (!fromIn && toIn) {
            const key = endpointKeyOf(line.from);
            if (!incoming.has(key)) {
              incoming.set(key, { source: { ...line.from }, targets: [] });
              incomingOrder.push(key);
            }
            const group = incoming.get(key)!;
            if (!group.targets.some((t) => t.block === line.to.block && t.port === line.to.port)) {
              group.targets.push({ ...line.to });
            }
            removedLineIds.add(line.id);
          } else if (fromIn && !toIn) {
            const key = endpointKeyOf(line.from);
            if (!outgoing.has(key)) {
              outgoing.set(key, { source: { ...line.from }, targets: [] });
              outgoingOrder.push(key);
            }
            const group = outgoing.get(key)!;
            if (!group.targets.some((t) => t.block === line.to.block && t.port === line.to.port)) {
              group.targets.push({ ...line.to });
            }
            removedLineIds.add(line.id);
          }
        }

        const usedIds = allUsedIds(draft);
        const requestedDefId = stringField(payload, 'definitionId');
        const existingDefs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
        let definitionId = requestedDefId && requestedDefId.length > 0 ? requestedDefId : '';
        if (!definitionId) {
          let n = 1;
          while ((existingDefs && existingDefs[`sub-${String(n)}`]) || usedIds.has(`sub-${String(n)}`)) n += 1;
          definitionId = `sub-${String(n)}`;
          usedIds.add(definitionId);
        }
        let instanceId = stringField(payload, 'instanceId') ?? '';
        if (!instanceId || usedIds.has(instanceId)) instanceId = uniqueId('Subsystem', usedIds);

        const usedLines = new Set<string>();
        for (const line of scope.lines) if (!removedLineIds.has(line.id)) usedLines.add(line.id);
        const defLineIds = new Set<string>();
        for (const line of internalLines) defLineIds.add(line.id);

        const defBlocks: SemanticBlock[] = selected.map((block) => ({
          id: block.id,
          type: block.type,
          params: cloneValue(block.params ?? {}),
          ...(Array.isArray(block.ports) ? { ports: cloneValue(block.ports) } : {}),
        }));
        const defLines: Line[] = internalLines;

        const parentNewLines: Line[] = [];
        const inLabelNodes: ViewNode[] = [];
        const outLabelNodes: ViewNode[] = [];
        // 接口标签为薄型节点：宽 120、高 30，纵向中心落在格线上（输出/输入锚点 y = node.y + 15）
        const LABEL_W = 120;
        const LABEL_H = 30;
        const LABEL_CENTER = LABEL_H / 2;
        const LABEL_GAP = 2 * GRID;
        // 输入标签统一置于选区左侧、输出标签置于选区右侧，与内部块端口保留 2 格通道，
        // 使新连线在内部块一侧的端点保持打包前的绝对坐标，且严格路由可用
        const inColumnX = quantize(minX - LABEL_GAP - LABEL_W);
        const outColumnX = quantize(maxRight + LABEL_GAP);
        const usedInYs: number[] = [];
        const usedOutYs: number[] = [];
        const nextLabelAnchorY = (desired: number, used: number[]): number => {
          const base = quantize(desired);
          for (let step = 0; step <= 80; step += 1) {
            const candidates = step === 0 ? [base] : [base + step * GRID, base - step * GRID];
            for (const candidate of candidates) {
              if (used.every((y) => Math.abs(y - candidate) >= 2 * GRID)) {
                used.push(candidate);
                return candidate;
              }
            }
          }
          const fallback = base + (used.length + 1) * 2 * GRID;
          used.push(fallback);
          return fallback;
        };

        incomingOrder.forEach((key, index) => {
          const group = incoming.get(key)!;
          const name = `in${String(index + 1)}`;
          const labelId = uniqueId('Inport', usedIds);
          defBlocks.push({
            id: labelId,
            type: 'Inport',
            params: { name, dtype: 'defaultFloat' },
          });
          // 对齐原跨界连线在内部目标端口一侧的绝对纵坐标
          const targetAnchors = group.targets
            .map((target) => anchorOf(target.block, target.port, false))
            .sort((a, b) => a.x - b.x || a.y - b.y);
          const anchorY = nextLabelAnchorY(targetAnchors[0]?.y ?? minY + NODE_H / 2, usedInYs);
          inLabelNodes.push({
            id: labelId,
            x: inColumnX,
            y: anchorY - LABEL_CENTER,
            w: LABEL_W,
            h: LABEL_H,
          });
          for (const target of group.targets) {
            defLines.push({
              id: uniqueLineId(defLineIds, 'line'),
              from: { block: labelId, port: INPORT_OUTPUT_PORT },
              to: { ...target },
            });
          }
          parentNewLines.push({
            id: uniqueLineId(usedLines, 'line'),
            from: { ...group.source },
            to: { block: instanceId, port: name },
          });
        });

        outgoingOrder.forEach((key, index) => {
          const group = outgoing.get(key)!;
          const name = `out${String(index + 1)}`;
          const labelId = uniqueId('Outport', usedIds);
          defBlocks.push({
            id: labelId,
            type: 'Outport',
            params: { name },
          });
          // 对齐原跨界连线在内部源端口一侧的绝对纵坐标
          const sourceAnchor = anchorOf(group.source.block, group.source.port, true);
          const anchorY = nextLabelAnchorY(sourceAnchor.y, usedOutYs);
          outLabelNodes.push({
            id: labelId,
            x: outColumnX,
            y: anchorY - LABEL_CENTER,
            w: LABEL_W,
            h: LABEL_H,
          });
          defLines.push({
            id: uniqueLineId(defLineIds, 'line'),
            from: { ...group.source },
            to: { block: labelId, port: OUTPORT_INPUT_PORT },
          });
          for (const target of group.targets) {
            parentNewLines.push({
              id: uniqueLineId(usedLines, 'line'),
              from: { block: instanceId, port: name },
              to: { ...target },
            });
          }
        });

        // 定义视图：内部块保持打包前在画板中的绝对位置不变
        const innerNodes: ViewNode[] = [];
        for (const block of selected) {
          const rect = rects.get(block.id)!;
          const oldNode = (viewRef.nodes ?? []).find((item) => item.id === block.id);
          const innerNode: ViewNode = {
            id: block.id,
            x: rect.x,
            y: rect.y,
            w: rect.w,
            h: rect.h,
            ...(oldNode?.label !== undefined ? { label: oldNode.label } : {}),
            ...(oldNode?.style !== undefined ? { style: oldNode.style } : {}),
            ...(oldNode?.icon !== undefined ? { icon: oldNode.icon } : {}),
            ...(oldNode?.collapsed !== undefined ? { collapsed: oldNode.collapsed } : {}),
            ...(typeof oldNode?.portLabelsVisible === 'boolean'
              ? { portLabelsVisible: oldNode.portLabelsVisible }
              : {}),
            ...(sanitizeNodeAppearance(oldNode?.appearance) !== undefined
              ? { appearance: sanitizeNodeAppearance(oldNode?.appearance)! }
              : {}),
          };
          innerNodes.push(innerNode);
        }
        const innerEdges = defLines.map((line) => ({ id: line.id }));
        const defView: View = {
          nodes: [...innerNodes, ...inLabelNodes, ...outLabelNodes],
          edges: innerEdges,
          annotations: [],
        };

        // 父级：移除选中块/跨界连线，插入新实例与重连后的父级连线
        for (let i = scope.blocks.length - 1; i >= 0; i -= 1) {
          if (selectedIds.has(scope.blocks[i].id)) scope.blocks.splice(i, 1);
        }
        for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
          if (removedLineIds.has(scope.lines[i].id)) scope.lines.splice(i, 1);
        }
        scope.blocks.push({
          id: instanceId,
          type: 'Subsystem' as BlockDraft['type'],
          params: { definition: definitionId },
        });
        for (const line of parentNewLines) scope.lines.push(line as unknown as LineDraft);

        for (const id of selectedIds) {
          const index = viewNodeIndex(viewRef, id);
          if (index >= 0) viewRef.nodes!.splice(index, 1);
        }
        removeEdgeIds(viewRef, removedLineIds);
        let instanceX = quantize(minX);
        let instanceY = quantize(minY);
        if (selected.length === 0) {
          // 未选中任何模块：在当前作用域的空白位置放置空白子模块实例
          const occupied: SlotRect[] = (viewRef.nodes ?? []).map((node) => {
            const block = scope.blocks.find((item) => item.id === node.id);
            const fallback = defaultSizeOf(block as unknown as { type?: unknown; params?: unknown });
            return {
              x: quantize(toIntOr(node.x, 0)),
              y: quantize(toIntOr(node.y, 0)),
              w: Math.max(GRID, quantize(toIntOr(node.w, fallback.w))),
              h: Math.max(GRID, quantize(toIntOr(node.h, fallback.h))),
            };
          });
          const slot = nearestFreeSlot(
            { x: 2 * GRID, y: 2 * GRID },
            NODE_W,
            NODE_H,
            occupied,
            { minX: 0, minY: 0 },
          );
          instanceX = slot.x;
          instanceY = slot.y;
        }
        viewRef.nodes!.push({
          id: instanceId,
          x: instanceX,
          y: instanceY,
          w: NODE_W,
          h: NODE_H,
        });

        const semantic = writableRecord(draft.semantic);
        if (!isRecordLike(semantic.subsystems)) semantic.subsystems = {};
        const name = stringField(payload, 'name');
        (semantic.subsystems as Record<string, SubsystemDef>)[definitionId] = {
          ...(name && name.trim() !== '' ? { name: name.trim() } : {}),
          blocks: defBlocks,
          lines: defLines,
        };
        const rootView = scope.parentView();
        if (!rootView.subsystems) rootView.subsystems = {};
        (rootView.subsystems as Record<string, View>)[definitionId] = defView;
        break;
      }
      case 'clone-subsystem': {
        if (!sem || !view) break;
        const sourceId = stringField(payload, 'sourceId', 'from') ?? '';
        const source = scope.blocks.find((block) => block.id === sourceId);
        if (!source || source.type !== 'Subsystem') break;
        const sourceParams = isRecordLike(source.params) ? source.params : {};
        const oldDefId = typeof sourceParams.definition === 'string' ? sourceParams.definition : '';
        if (!oldDefId) break;
        const usedIds = allUsedIds(draft);
        const requestedId = stringField(payload, 'id');
        const instanceId =
          requestedId && !usedIds.has(requestedId) ? requestedId : uniqueId('Subsystem', usedIds);
        const semantic = writableRecord(draft.semantic);
        if (!isRecordLike(semantic.subsystems)) semantic.subsystems = {};
        const defs = semantic.subsystems as Record<string, SubsystemDef>;
        const requestedDefId = stringField(payload, 'definitionId');
        let newDefId = requestedDefId && requestedDefId.length > 0 ? requestedDefId : '';
        if (!newDefId || defs[newDefId]) {
          let n = 1;
          while (defs[`sub-${String(n)}`]) n += 1;
          newDefId = `sub-${String(n)}`;
        }
        const cloned = cloneDefinitionTree(draft, oldDefId, instanceId, newDefId);
        if (!cloned) break;
        for (const [defId, def] of Object.entries(cloned.defs)) {
          defs[defId] = def;
        }
        const rootView = scope.parentView();
        if (!rootView.subsystems) rootView.subsystems = {};
        const subViews = rootView.subsystems as Record<string, View>;
        for (const [defId, defView] of Object.entries(cloned.views)) {
          subViews[defId] = defView;
        }

        scope.blocks.push({
          id: instanceId,
          type: 'Subsystem' as BlockDraft['type'],
          params: { definition: newDefId },
        });
        const node = recordField(payload, 'node') ?? {};
        const parentView = scope.view();
        parentView.nodes!.push({
          id: instanceId,
          x: quantize(asNumber(node.x) ?? 0),
          y: quantize(asNumber(node.y) ?? 0),
          w: Math.max(GRID, quantize(asNumber(node.w) ?? NODE_W)),
          h: Math.max(GRID, quantize(asNumber(node.h) ?? NODE_H)),
          ...(asString(node.label) ? { label: asString(node.label) } : {}),
          ...(asString(node.style) ? { style: asString(node.style) } : {}),
          ...(asString(node.icon) ? { icon: asString(node.icon) } : {}),
          ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {}),
          ...(typeof node.portLabelsVisible === 'boolean'
            ? { portLabelsVisible: node.portLabelsVisible }
            : {}),
          ...(sanitizeNodeAppearance(node.appearance) !== undefined
            ? { appearance: sanitizeNodeAppearance(node.appearance)! }
            : {}),
        });
        break;
      }
      case 'insert-library-asset': {
        // 模型库资产放置：外部定义树经 cloneDefinitionTree 深拷贝并重映射全部块/连线/嵌套 defId，
        // 与实例块、视图节点、定义视图在同一次 recipe 中写入，一步撤销即可完整还原。
        if (!sem || !view) break;
        const sourceDef = recordField(payload, 'definition') as unknown as SubsystemDef | undefined;
        if (!sourceDef || !Array.isArray(sourceDef.blocks)) break;
        const rootKey = '__library_root__';
        const externalDoc = recordField(payload, 'document') as unknown as ModelDocument | undefined;
        const external = collectExternalDefinitionTree(sourceDef, externalDoc, rootKey);
        const rootView = recordField(payload, 'view') as unknown as View | undefined;
        if (rootView) external.views[rootKey] = rootView;
        const customSubsystemViews = asRecord(payload.subsystemViews);
        if (customSubsystemViews) {
          for (const [key, value] of Object.entries(customSubsystemViews)) {
            if (isRecordLike(value) && !external.views[key]) {
              external.views[key] = value as unknown as View;
            }
          }
        }
        const usedIds = allUsedIds(draft);
        const semanticRec = writableRecord(draft.semantic);
        const usedDefIds = new Set<string>([
          ...Object.keys(isRecordLike(semanticRec.subsystems) ? semanticRec.subsystems : {}),
          ...Object.keys(draft.view?.subsystems ?? {}),
        ]);
        const requestedInstanceId = stringField(payload, 'instanceId') ?? '';
        const instanceId =
          requestedInstanceId.length > 0 && !usedIds.has(requestedInstanceId)
            ? requestedInstanceId
            : uniqueId('Subsystem', usedIds);
        const requestedDefId = stringField(payload, 'definitionId') ?? '';
        const newDefId =
          requestedDefId.length > 0 && !usedDefIds.has(requestedDefId)
            ? requestedDefId
            : uniqueId('sub', usedDefIds);
        const cloned = cloneDefinitionTree(draft, rootKey, instanceId, newDefId, external);
        if (!cloned) break;
        const name =
          stringField(payload, 'name') ??
          (typeof sourceDef.name === 'string' && sourceDef.name.trim() !== ''
            ? sourceDef.name
            : undefined);
        if (name && cloned.defs[newDefId]) {
          cloned.defs[newDefId] = { ...cloned.defs[newDefId], name };
        }
        if (!isRecordLike(semanticRec.subsystems)) semanticRec.subsystems = {};
        const defs = semanticRec.subsystems as Record<string, SubsystemDef>;
        for (const [defId, def] of Object.entries(cloned.defs)) defs[defId] = def;
        const rootViewDraft = ensureRootView(draft);
        if (!rootViewDraft.subsystems) rootViewDraft.subsystems = {};
        const subViews = rootViewDraft.subsystems as Record<string, View>;
        for (const [defId, defView] of Object.entries(cloned.views)) subViews[defId] = defView;

        scope.blocks.push({
          id: instanceId,
          type: 'Subsystem' as BlockDraft['type'],
          params: { definition: newDefId },
        });
        const size = defaultSizeOf({ type: 'Subsystem', params: {} });
        let inputs = 0;
        let outputs = 0;
        for (const block of cloned.defs[newDefId]?.blocks ?? []) {
          if (block.type === 'Inport') inputs += 1;
          else if (block.type === 'Outport') outputs += 1;
        }
        const maxSide = Math.max(1, inputs, outputs);
        const nodeH = maxSide > 1 ? Math.max(size.h, maxSide * 2 * GRID) : size.h;
        const targetView = scope.view();
        const occupied: SlotRect[] = (targetView.nodes ?? []).map((node) => {
          const block = scope.blocks.find((item) => item.id === node.id);
          const fallback = defaultSizeOf(block);
          return {
            x: quantize(toIntOr(node.x, 0)),
            y: quantize(toIntOr(node.y, 0)),
            w: Math.max(GRID, quantize(toIntOr(node.w, fallback.w))),
            h: Math.max(GRID, quantize(toIntOr(node.h, fallback.h))),
          };
        });
        const desired = recordField(payload, 'node') ?? {};
        const slot = nearestFreeSlot(
          { x: asNumber(desired.x) ?? 0, y: asNumber(desired.y) ?? 0 },
          size.w,
          nodeH,
          occupied,
        );
        targetView.nodes!.push({
          id: instanceId,
          x: slot.x,
          y: slot.y,
          w: size.w,
          h: nodeH,
          ...(name ? { label: name } : {}),
        });
        break;
      }
      case 'unpack-subsystem': {
        if (!sem || !view) break;
        const instanceId = stringField(payload, 'id', 'instanceId', 'blockId') ?? '';
        const instanceIndex = findBlockIndex(scope.blocks, instanceId);
        if (instanceIndex < 0) break;
        const instance = scope.blocks[instanceIndex];
        if (instance.type !== 'Subsystem') break;
        const instanceParams = isRecordLike(instance.params) ? instance.params : {};
        const defId = typeof instanceParams.definition === 'string' ? instanceParams.definition : '';
        const allDefs = writableRecord(draft.semantic).subsystems as Record<string, SubsystemDef> | undefined;
        const def = defId ? allDefs?.[defId] : undefined;
        if (!def) break;

        const labelNameOf = (block: SemanticBlock | undefined): { kind: 'in' | 'out'; name: string } | undefined => {
          if (!block) return undefined;
          if (block.type === 'Inport') return { kind: 'in', name: portLabelName(block) };
          if (block.type === 'Outport') return { kind: 'out', name: portLabelName(block) };
          return undefined;
        };
        const blockById = new Map<string, SemanticBlock>();
        for (const block of def.blocks ?? []) blockById.set(block.id, block);
        const labels = new Set<string>();
        for (const block of def.blocks ?? []) {
          if (block.type === 'Inport' || block.type === 'Outport') labels.add(block.id);
        }
        const inputTargets = new Map<string, Array<{ block: string; port: string }>>();
        const outputSources = new Map<string, Array<{ block: string; port: string }>>();
        const directPairs = new Map<string, Set<string>>();
        const internalLines: Line[] = [];
        for (const line of def.lines ?? []) {
          const fromLabel = labelNameOf(blockById.get(line.from.block));
          const toLabel = labelNameOf(blockById.get(line.to.block));
          const fromIn = fromLabel?.kind === 'in' ? fromLabel.name : undefined;
          const toOut = toLabel?.kind === 'out' ? toLabel.name : undefined;
          if (fromIn !== undefined && toOut !== undefined) {
            const set = directPairs.get(fromIn) ?? new Set<string>();
            set.add(toOut);
            directPairs.set(fromIn, set);
          } else if (fromIn !== undefined) {
            const list = inputTargets.get(fromIn) ?? [];
            list.push({ ...line.to });
            inputTargets.set(fromIn, list);
          } else if (toOut !== undefined) {
            const list = outputSources.get(toOut) ?? [];
            list.push({ ...line.from });
            outputSources.set(toOut, list);
          } else if (!labels.has(line.from.block) && !labels.has(line.to.block)) {
            internalLines.push(cloneValue(line));
          }
        }

        const incoming = scope.lines.filter((line) => line.to.block === instanceId);
        const outgoing = scope.lines.filter((line) => line.from.block === instanceId);
        const removedLineIds = new Set<string>([...incoming, ...outgoing].map((line) => line.id));

        const usedLines = new Set<string>();
        for (const line of scope.lines) if (!removedLineIds.has(line.id)) usedLines.add(line.id);
        const addedLines: Line[] = [];
        const pushLine = (from: { block: string; port: string }, to: { block: string; port: string }): void => {
          addedLines.push({
            id: uniqueLineId(usedLines, 'line'),
            from: { ...from },
            to: { ...to },
          });
        };
        for (const inLine of incoming) {
          const name = inLine.to.port;
          for (const target of inputTargets.get(name) ?? []) pushLine(inLine.from, target);
          for (const outName of directPairs.get(name) ?? []) {
            for (const outLine of outgoing) {
              if (outLine.from.port === outName) pushLine(inLine.from, outLine.to);
            }
          }
        }
        for (const outLine of outgoing) {
          const name = outLine.from.port;
          for (const source of outputSources.get(name) ?? []) pushLine(source, outLine.to);
        }
        const internalLineEdgeMap = new Map<string, string>();
        for (const line of internalLines) {
          const newId = uniqueLineId(usedLines, 'line');
          internalLineEdgeMap.set(line.id, newId);
          addedLines.push({
            ...line,
            id: newId,
            from: { ...line.from },
            to: { ...line.to },
          });
        }

        const innerBlocks: SemanticBlock[] = (def.blocks ?? [])
          .filter((block) => block.type !== 'Inport' && block.type !== 'Outport')
          .map((block) => cloneValue(block));

        // 父级语义：移除实例块与关联线，写入内部块与新连线
        scope.blocks.splice(instanceIndex, 1);
        for (let i = scope.lines.length - 1; i >= 0; i -= 1) {
          if (removedLineIds.has(scope.lines[i].id)) scope.lines.splice(i, 1);
        }
        for (const block of innerBlocks) scope.blocks.push(block as unknown as BlockDraft);
        for (const line of addedLines) scope.lines.push(line as unknown as LineDraft);

        // 父级视图：实例位置作为还原落点，内部几何整体平移
        const parentView = scope.view();
        const instNode = (parentView.nodes ?? []).find((node) => node.id === instanceId);
        const instX = quantize(instNode ? toIntOr(instNode.x, 0) : 0);
        const instY = quantize(instNode ? toIntOr(instNode.y, 0) : 0);
        const rootView = scope.parentView();
        const defView = rootView.subsystems?.[defId] as View | undefined;
        const defNodes = defView?.nodes ?? [];
        let innerMinX = Number.POSITIVE_INFINITY;
        let innerMinY = Number.POSITIVE_INFINITY;
        for (const block of innerBlocks) {
          const node = defNodes.find((item) => item.id === block.id);
          if (!node) continue;
          innerMinX = Math.min(innerMinX, toIntOr(node.x, 0));
          innerMinY = Math.min(innerMinY, toIntOr(node.y, 0));
        }
        if (!Number.isFinite(innerMinX)) innerMinX = 0;
        if (!Number.isFinite(innerMinY)) innerMinY = 0;
        const dx = instX - quantize(innerMinX);
        const dy = instY - quantize(innerMinY);
        for (let i = parentView.nodes!.length - 1; i >= 0; i -= 1) {
          if (parentView.nodes![i].id === instanceId) parentView.nodes!.splice(i, 1);
        }
        removeEdgeIds(parentView, removedLineIds);
        innerBlocks.forEach((block, index) => {
          const node = defNodes.find((item) => item.id === block.id);
          if (node) {
            parentView.nodes!.push({
              ...cloneValue(node),
              x: quantize(toIntOr(node.x, 0) + dx),
              y: quantize(toIntOr(node.y, 0) + dy),
            });
          } else {
            const defaultSize = defaultSizeOf(block as unknown as { type?: unknown; params?: unknown });
            parentView.nodes!.push({
              id: block.id,
              x: quantize(instX + (index % 4) * (NODE_W + GRID)),
              y: quantize(instY + Math.floor(index / 4) * (NODE_H + GRID)),
              w: defaultSize.w,
              h: defaultSize.h,
            });
          }
        });
        // 内部连线视图折点迁移（若定义视图记录了折点）
        for (const [oldId, newId] of internalLineEdgeMap) {
          const edge = defView?.edges?.find((item) => item.id === oldId);
          if (!edge) continue;
          const nextEdge: { id: string; points?: Array<[number, number]> } = { id: newId };
          if (Array.isArray(edge.points)) {
            nextEdge.points = edge.points.map(([px, py]) => [
              quantize(px + dx),
              quantize(py + dy),
            ]);
          }
          parentView.edges!.push(nextEdge);
        }

        // 删除实例定义与定义视图
        if (allDefs) delete allDefs[defId];
        if (rootView.subsystems) delete (rootView.subsystems as Record<string, View>)[defId];
        break;
      }
      default:
        applyGenericPatch(draft, cmd);
        break;
    }
  };
}

/** 供测试/工具使用：读取端口规格类型（仅类型导出，不参与运行期） */
export type { PortSpec };
export { isStructuralBlockType };
export { noop as noopRecipe };

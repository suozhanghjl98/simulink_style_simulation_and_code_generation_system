/**
 * Command → ModelDocument 的分流应用（T18）。
 *
 * 规则：`Command.target` 决定 recipe 允许写 `semantic` / `view` / 两段；
 * 应用后由 `assertTargetPatches` 以 Immer patch 的第一段路径做硬校验，
 * 任何越界写入都会抛错且不提交，保证语义/视图不会串写。
 *
 * 本文件不 import 任何同波次其他卡的实现：端口/参数/节点结构全部来自
 * T00 冻结的契约类型，payload 是 `Record<string, unknown>` 的结构化数据。
 */
import type { Command, CommandTarget, ModelDocument, View } from '@ode/contracts';
import type { Draft, Patch } from 'immer';
import { DEFAULT_NODE_HEIGHT, minNodeHeightForPorts } from '../adapter/geometry';
import {
  computePortsFromBody,
  computePortSpecs,
} from '../../../../packages/blockspecs/src/computePorts';

/** Compute 函数体派生的端口所需最小节点高度（用于输入/输出变多时自动扩高） */
function computeMinHeight(block: unknown): number | undefined {
  const rec = asRecord(block);
  if (!rec || asString(rec.type) !== 'Compute') return undefined;
  const params = asRecord(rec.params);
  const body = params ? asString(params.body) : undefined;
  if (body === undefined) return undefined;
  const derived = computePortsFromBody(body);
  if (!derived) return undefined;
  return minNodeHeightForPorts(computePortSpecs(derived));
}

/** 仅当现有高度不足时向上扩展节点（底边保持不动，避免压到下方模块）；同步写入 view */
function fitViewNodeToMinHeight(node: unknown, minHeight: number | undefined): void {
  if (minHeight === undefined) return;
  const rec = node as { h?: number; y?: number } | undefined;
  if (!rec) return;
  const oldH = typeof rec.h === 'number' && Number.isFinite(rec.h) ? rec.h : DEFAULT_NODE_HEIGHT;
  if (minHeight <= oldH) return;
  const oldY = typeof rec.y === 'number' && Number.isFinite(rec.y) ? rec.y : 0;
  rec.h = minHeight;
  rec.y = oldY - (minHeight - oldH);
}

export type CommandRecipe = (draft: Draft<ModelDocument>) => void;

export function writesSemantic(target: CommandTarget): boolean {
  return target === 'semantic' || target === 'both';
}

export function writesView(target: CommandTarget): boolean {
  return target === 'view' || target === 'both';
}

export function isSelectionCommand(cmd: Command): boolean {
  return cmd.kind === 'select';
}

/** 某些 kind 的写入段是固有的：与 target 不符时直接拒绝，避免静默丢弃交互 */
export function assertKindTarget(cmd: Command): void {
  const viewOnly = cmd.kind === 'move-node' || cmd.kind === 'set-label';
  const semanticOnly =
    cmd.kind === 'set-param' || cmd.kind === 'set-function-body' || cmd.kind === 'set-probe' ||
    cmd.kind === 'set-solver-config';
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

/* ------------------------------ recipe ------------------------------- */

type WritableView = Draft<View>;

function ensureView(draft: Draft<ModelDocument>): WritableView {
  if (!draft.view) draft.view = {};
  const view = draft.view;
  if (!view.nodes) view.nodes = [];
  if (!view.edges) view.edges = [];
  if (!view.annotations) view.annotations = [];
  return view;
}

function mergeInto(target: Rec, source: Rec): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = value;
  }
}

function asWritableRecord(value: unknown): Rec {
  return value as Rec;
}

function semanticRecord(draft: Draft<ModelDocument>): Rec {
  return asWritableRecord(draft.semantic);
}

function viewRecord(draft: Draft<ModelDocument>): Rec {
  return asWritableRecord(ensureView(draft));
}

function idOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  return asString(asRecord(value)?.id);
}

function removeById(items: unknown[] | undefined, id: string): void {
  // 直接在 Immer draft 数组上倒序删除，patch 是精确的 replace/remove 序列
  const list = items as Draft<Array<{ id?: string }>> | undefined;
  if (!list || !id) return;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.id === id) list.splice(i, 1);
  }
}

function findBlockIndex(draft: Draft<ModelDocument>, id: string): number {
  return draft.semantic.blocks.findIndex((block) => block.id === id);
}

function findViewNodeIndex(view: WritableView, id: string): number {
  return (view.nodes ?? []).findIndex((node) => node.id === id);
}

/** 通用 payload：`{ semanticPatch: {...}, viewPatch: {...} }` 或 `{ document: { semantic, view } }` 浅合并 */
function applyGenericPatch(draft: Draft<ModelDocument>, cmd: Command): void {
  const payload = cmd.payload ?? {};
  const doc = recordField(payload, 'document') ?? payload;
  const semanticPatch = recordField(payload, 'semanticPatch') ?? asRecord(doc.semantic);
  const viewPatch = recordField(payload, 'viewPatch') ?? asRecord(doc.view);
  if (writesSemantic(cmd.target) && semanticPatch) {
    mergeInto(semanticRecord(draft), semanticPatch);
  }
  if (writesView(cmd.target) && viewPatch) {
    mergeInto(viewRecord(draft), viewPatch);
  }
}

/** 单条 Command 的 Immer recipe；不直接触碰历史与哈希 */
export function commandRecipe(cmd: Command): CommandRecipe {
  return (draft) => {
    const payload: Rec = cmd.payload ?? {};
    const sem = writesSemantic(cmd.target);
    const view = writesView(cmd.target);

    switch (cmd.kind) {
      case 'add-block': {
        const block = recordField(payload, 'block') ?? payload;
        const id = stringField(payload, 'id', 'blockId') ?? asString(block.id) ?? '';
        if (sem) {
          draft.semantic.blocks.push({
            id,
            type: (asString(block.type) ?? 'Compute') as Draft<ModelDocument>['semantic']['blocks'][number]['type'],
            params: (recordField(block, 'params') ?? {}) as Draft<ModelDocument>['semantic']['blocks'][number]['params'],
          });
        }
        if (view) {
          const node = recordField(payload, 'node') ?? {};
          const v = ensureView(draft);
          v.nodes!.push({
            id,
            x: asNumber(node.x) ?? asNumber(payload.x) ?? 0,
            y: asNumber(node.y) ?? asNumber(payload.y) ?? 0,
            ...(asNumber(node.w) !== undefined ? { w: asNumber(node.w) } : {}),
            ...(asNumber(node.h) !== undefined ? { h: asNumber(node.h) } : {}),
            ...(asString(node.label) ? { label: asString(node.label) } : {}),
            ...(asString(node.style) ? { style: asString(node.style) } : {}),
            ...(asString(node.icon) ? { icon: asString(node.icon) } : {}),
            ...(typeof node.collapsed === 'boolean' ? { collapsed: node.collapsed } : {}),
          });
          fitViewNodeToMinHeight(v.nodes![v.nodes!.length - 1], computeMinHeight(block));
        }
        break;
      }
      case 'remove-block': {
        const id = stringField(payload, 'id', 'blockId') ?? '';
        const lineIds = draft.semantic.lines
          .filter((line) => line.from.block === id || line.to.block === id)
          .map((line) => line.id);
        if (sem) {
          const index = findBlockIndex(draft, id);
          if (index >= 0) draft.semantic.blocks.splice(index, 1);
          for (let i = draft.semantic.lines.length - 1; i >= 0; i -= 1) {
            const line = draft.semantic.lines[i];
            if (line.from.block === id || line.to.block === id) draft.semantic.lines.splice(i, 1);
          }
        }
        if (view) {
          const v = ensureView(draft);
          const index = findViewNodeIndex(v, id);
          if (index >= 0) v.nodes!.splice(index, 1);
          // 同步移除该模块的视图连线（view.edges 以语义 line.id 为 id）
          const edges = v.edges as unknown[] | undefined;
          if (edges) {
            const removed = new Set<string>([id, ...lineIds]);
            v.edges = v.edges!.filter((edge) => {
              const record = asRecord(edge);
              const edgeId = record ? stringField(record, 'id') : undefined;
              return edgeId === undefined || !removed.has(edgeId);
            });
          }
        }
        break;
      }
      case 'move-node': {
        const nodes = Array.isArray(payload.nodes) ? payload.nodes : [payload];
        const points = Array.isArray(payload.points) ? payload.points : undefined;
        if (!view) break;
        const v = ensureView(draft);
        for (const raw of nodes) {
          const item = asRecord(raw);
          if (!item) continue;
          const id = stringField(item, 'id', 'nodeId');
          if (!id) continue;
          const index = findViewNodeIndex(v, id);
          if (index < 0) continue;
          const node = v.nodes![index];
          const beforeH =
            typeof node.h === 'number' && Number.isFinite(node.h)
              ? node.h
              : DEFAULT_NODE_HEIGHT;
          const beforeY =
            typeof node.y === 'number' && Number.isFinite(node.y) ? node.y : 0;
          const x = asNumber(item.x);
          const y = asNumber(item.y);
          if (x !== undefined) node.x = x;
          if (y !== undefined) node.y = y;
          const w = asNumber(item.w);
          const h = asNumber(item.h);
          if (w !== undefined) node.w = w;
          if (h !== undefined) node.h = h;
          // 端口变多而 view.h 尚未同步的旧节点：首次拖动/缩放时把高度扩到最小需求，
          // 并把来自画布显示坐标的 y 对齐，避免选择器向上扩展导致拖动跳变。
          const blockIndex = findBlockIndex(draft, id);
          const minH =
            blockIndex >= 0 ? computeMinHeight(draft.semantic.blocks[blockIndex]) : undefined;
          if (minH !== undefined && (beforeH < minH || (h !== undefined && h < minH))) {
            const oldDisplayY = beforeY - Math.max(0, minH - beforeH);
            const displayY = y !== undefined ? y : oldDisplayY;
            node.h = Math.max(minH, h ?? beforeH);
            node.y = displayY;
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
          const existing = draft.semantic.lines.find((item) => item.id === id);
          if (existing) {
            existing.from = nextFrom;
            existing.to = nextTo;
          } else {
            draft.semantic.lines.push({ id, from: nextFrom, to: nextTo });
          }
        }
        if (view) {
          const edge = recordField(payload, 'edge') ?? {};
          const edgeId = asString(edge.id) ?? id;
          // 已有同 id 的视图边：替换为最小 `{ id }`（清空旧手工折点，保持数组顺序）
          const edges = ensureView(draft).edges!;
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
        const nodes = draft.view?.nodes;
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
      case 'disconnect': {
        const id = stringField(payload, 'id', 'lineId', 'edgeId') ?? '';
        if (sem) {
          for (let i = draft.semantic.lines.length - 1; i >= 0; i -= 1) {
            if (draft.semantic.lines[i].id === id) draft.semantic.lines.splice(i, 1);
          }
        }
        if (view) {
          removeById(ensureView(draft).edges as unknown[] | undefined, id);
        }
        break;
      }
      case 'set-param':
      case 'set-function-body': {
        const id = stringField(payload, 'id', 'blockId') ?? '';
        if (!sem) break;
        const index = findBlockIndex(draft, id);
        if (index < 0) break;
        const block = draft.semantic.blocks[index];
        const params = recordField(payload, 'params');
        if (params) mergeInto(asWritableRecord(block.params), params);
        const key = stringField(payload, 'key', 'name');
        if (key !== undefined) {
          asWritableRecord(block.params)[key] =
            cmd.kind === 'set-function-body'
              ? (asString(payload.body) ?? asString(payload.value) ?? '')
              : payload.value;
        }
        if (cmd.kind === 'set-function-body' && payload.body !== undefined && key === undefined) {
          asWritableRecord(block.params).body = payload.body;
        }
        if (view) {
          const v = ensureView(draft);
          const viewIndex = findViewNodeIndex(v, id);
          if (viewIndex >= 0) {
            fitViewNodeToMinHeight(v.nodes![viewIndex], computeMinHeight(block));
          }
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
        draft.semantic.config.solver = next;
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
      default:
        applyGenericPatch(draft, cmd);
        break;
    }
  };
}

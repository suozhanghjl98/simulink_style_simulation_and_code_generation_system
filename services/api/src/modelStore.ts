/**
 * 模型版本存取：semantic 与 view 两段分别持久化、分别 diff。
 *
 * - 语义哈希只由冻结的 semanticHash(semantic) 计算，绝不读取 view；
 * - 纯视图变更（节点拖动、几何扰动、删除 view）只写 view 段，语义段版本号内容不变，
 *   因而语义哈希不变、不产生编译作业；
 * - 哈希/规范化/校验全部委托冻结契约，API 层不做语义计算。
 */
import {
  semanticHash,
  stableStringify,
  type ModelDocument,
  type Semantic,
  type View,
} from '@ode/contracts';
import type { DiffEntry, SaveResult, SegmentedDiff, VersionMeta } from './types';

interface SemanticSegment {
  semantic: Semantic;
  hash: string;
}
interface VersionRecord extends VersionMeta {
  diff: SegmentedDiff;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointer(base: string, key: string | number): string {
  const escaped = String(key).replace(/~/g, '~0').replace(/\//g, '~1');
  return `${base}/${escaped}`;
}

/** 稳定 JSON 的字段级 diff；JSON Pointer 路径，semantic / view 各自独立调用 */
export function diffValues(
  before: unknown,
  after: unknown,
  base = '',
  out: DiffEntry[] = [],
): DiffEntry[] {
  if (stableStringify(before) === stableStringify(after)) return out;
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      diffValues(before[key], after[key], pointer(base, key), out);
    }
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (let i = 0; i < before.length; i += 1) {
      diffValues(before[i], after[i], pointer(base, i), out);
    }
    return out;
  }
  if (before === undefined) {
    out.push({ op: 'add', path: base, after });
  } else if (after === undefined) {
    out.push({ op: 'remove', path: base, before });
  } else {
    out.push({ op: 'replace', path: base, before, after });
  }
  return out;
}

function segmentKey(modelId: string, version: number): string {
  return `${modelId}:${version}`;
}

export class ModelStore {
  /** 语义段与视图段是两份独立存储，互不覆盖 */
  private readonly semanticSegments = new Map<string, SemanticSegment>();
  private readonly viewSegments = new Map<string, View | undefined>();
  private readonly versions = new Map<string, VersionRecord[]>();
  /** 最近一次成功编译的语义哈希（按模型） */
  private readonly compiledHash = new Map<string, string>();

  save(modelId: string, document: ModelDocument): SaveResult {
    const semantic = clone(document.semantic);
    const view = document.view === undefined ? undefined : clone(document.view);
    const hash = semanticHash(semantic);
    return this.persist(modelId, semantic, view, hash);
  }

  /** 只写视图段：拖动 / 几何扰动 / 删除 view，不触碰语义段与语义哈希 */
  updateView(modelId: string, view: View | undefined): SaveResult {
    const current = this.latest(modelId);
    if (!current) throw new Error(`unknown model: ${modelId}`);
    const semantic = this.getSemantic(modelId, current.version);
    if (!semantic) throw new Error(`missing semantic segment: ${modelId}`);
    return this.persist(modelId, semantic, view === undefined ? undefined : clone(view), current.semanticHash);
  }

  private persist(
    modelId: string,
    semantic: Semantic,
    view: View | undefined,
    hash: string,
  ): SaveResult {
    const list = this.versions.get(modelId) ?? [];
    const previous = list.at(-1);
    const version = (previous?.version ?? 0) + 1;
    const key = segmentKey(modelId, version);

    const semanticChanged = previous ? previous.semanticHash !== hash : true;
    const semanticDiff = previous
      ? diffValues(this.getSemantic(modelId, previous.version), semantic, '/semantic')
      : diffValues(undefined, semantic, '/semantic');
    const viewDiff = previous
      ? diffValues(this.getView(modelId, previous.version), view, '/view')
      : diffValues(undefined, view, '/view');
    const viewChanged = viewDiff.length > 0;

    // 分别持久化两段
    this.semanticSegments.set(key, { semantic: clone(semantic), hash });
    this.viewSegments.set(key, view === undefined ? undefined : clone(view));
    const meta: VersionMeta = { version, semanticHash: hash, semanticChanged, viewChanged };
    const diff: SegmentedDiff = { semantic: semanticDiff, view: viewDiff };
    list.push({ ...meta, diff });
    this.versions.set(modelId, list);

    return {
      modelId,
      ...meta,
      needsCompile: this.compiledHash.get(modelId) !== hash,
      diff,
    };
  }

  /** 分别 diff：返回 { semantic, view }，不把两段混在一个列表里 */
  diffVersions(modelId: string, from: number, to: number): SegmentedDiff {
    return {
      semantic: diffValues(this.getSemantic(modelId, from), this.getSemantic(modelId, to), '/semantic'),
      view: diffValues(this.getView(modelId, from), this.getView(modelId, to), '/view'),
    };
  }

  diffOf(modelId: string, version: number): SegmentedDiff {
    const record = this.versions.get(modelId)?.find((v) => v.version === version);
    return record ? { semantic: [...record.diff.semantic], view: [...record.diff.view] } : { semantic: [], view: [] };
  }

  getSemantic(modelId: string, version?: number): Semantic | undefined {
    const v = version ?? this.latest(modelId)?.version;
    if (v === undefined) return undefined;
    const segment = this.semanticSegments.get(segmentKey(modelId, v));
    return segment ? clone(segment.semantic) : undefined;
  }

  getView(modelId: string, version?: number): View | undefined {
    const v = version ?? this.latest(modelId)?.version;
    if (v === undefined) return undefined;
    const stored = this.viewSegments.get(segmentKey(modelId, v));
    return stored === undefined ? undefined : clone(stored);
  }

  getDocument(modelId: string, version?: number): ModelDocument | undefined {
    const v = version ?? this.latest(modelId)?.version;
    if (v === undefined) return undefined;
    const semantic = this.getSemantic(modelId, v);
    if (!semantic) return undefined;
    const view = this.getView(modelId, v);
    return {
      schemaVersion: '0.2',
      id: modelId,
      name: modelId,
      semantic,
      ...(view === undefined ? {} : { view }),
    };
  }

  listVersions(modelId: string): VersionMeta[] {
    return (this.versions.get(modelId) ?? []).map(
      ({ version, semanticHash: hash, semanticChanged, viewChanged }) => ({
        version,
        semanticHash: hash,
        semanticChanged,
        viewChanged,
      }),
    );
  }

  latest(modelId: string): VersionMeta | undefined {
    return this.versions.get(modelId)?.at(-1);
  }

  currentSemanticHash(modelId: string): string | undefined {
    return this.latest(modelId)?.semanticHash;
  }

  needsCompile(modelId: string): boolean {
    const hash = this.currentSemanticHash(modelId);
    return hash !== undefined && this.compiledHash.get(modelId) !== hash;
  }

  markCompiled(modelId: string, hash: string): void {
    this.compiledHash.set(modelId, hash);
  }

  /** 供编译执行器按哈希解析语义段（执行器侧计算，API 层不推导语义） */
  semanticByHash(modelId: string, hash: string): Semantic | undefined {
    const list = this.versions.get(modelId) ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const record = list[i];
      if (record.semanticHash === hash) {
        return this.getSemantic(modelId, record.version);
      }
    }
    return undefined;
  }
}

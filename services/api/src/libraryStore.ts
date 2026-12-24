/**
 * 模型库落盘存储：一条资产记录对应 <id>.json，目录默认为 <ROOT>/data/model-library。
 *
 * - ID 白名单 /^[A-Za-z0-9_-]{1,64}$/ 保证文件路径恒定在库目录内；
 * - 写入采用临时文件 + rename 原子替换，失败时清理临时文件；
 * - 列表逐文件读取并独立容错，损坏 JSON 不阻断整列表，而是给出 validation 诊断；
 * - 种子导入仅在目录不存在或没有任何 .json 文件时执行，已存在资产绝不覆盖。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { ModelDocument, SubsystemDef, View } from '@ode/contracts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const DEFAULT_LIBRARY_DIR = path.join(ROOT, 'data', 'model-library');
export const LIBRARY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCHEMA_VERSION = 1;

export type LibraryAssetKind = 'subsystem' | 'template';

export interface LibraryValidation {
  ok: boolean;
  diagnostics: string[];
}

export interface LibraryAsset {
  schemaVersion: 1;
  id: string;
  kind: LibraryAssetKind;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
  definition?: SubsystemDef;
  view?: View;
  document?: ModelDocument;
  createdAt?: string;
  updatedAt?: string;
}

/** POST/PUT 请求体：createdAt / updatedAt 由服务端生成 */
export type LibraryAssetInput = Omit<LibraryAsset, 'createdAt' | 'updatedAt'> & {
  createdAt?: string;
  updatedAt?: string;
};

export interface LibraryAssetSummary {
  id: string;
  kind: LibraryAssetKind;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
  blocks: number;
  lines: number;
  ports: string[];
  parameters: number;
  updatedAt?: string;
  validation: LibraryValidation;
}

/** 带 HTTP 状态码语义的存储错误，供 API 层直接映射 */
export class LibraryStoreError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'LibraryStoreError';
    this.statusCode = statusCode;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isValidLibraryId(id: unknown): id is string {
  return typeof id === 'string' && LIBRARY_ID_PATTERN.test(id);
}

/** 结构校验：返回全部诊断，ok 表示无诊断 */
export function checkLibraryAsset(input: unknown, expectedId?: string): LibraryValidation {
  const diagnostics: string[] = [];
  if (!isRecord(input)) {
    return { ok: false, diagnostics: ['asset must be a JSON object'] };
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    diagnostics.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (!isValidLibraryId(input.id)) {
    diagnostics.push(`id must match ${LIBRARY_ID_PATTERN.source}`);
  } else if (expectedId !== undefined && input.id !== expectedId) {
    diagnostics.push(`id must equal "${expectedId}"`);
  }
  if (input.kind !== 'subsystem' && input.kind !== 'template') {
    diagnostics.push('kind must be "subsystem" or "template"');
  }
  if (!isNonEmptyString(input.name)) {
    diagnostics.push('name must be a non-empty string');
  }
  if (input.description !== undefined && typeof input.description !== 'string') {
    diagnostics.push('description must be a string');
  }
  if (input.category !== undefined && typeof input.category !== 'string') {
    diagnostics.push('category must be a string');
  }
  if (input.tags !== undefined && (!Array.isArray(input.tags) || !input.tags.every((tag) => typeof tag === 'string'))) {
    diagnostics.push('tags must be an array of strings');
  }
  if (input.createdAt !== undefined && typeof input.createdAt !== 'string') {
    diagnostics.push('createdAt must be a string');
  }
  if (input.updatedAt !== undefined && typeof input.updatedAt !== 'string') {
    diagnostics.push('updatedAt must be a string');
  }
  if (input.view !== undefined && !isRecord(input.view)) {
    diagnostics.push('view must be an object');
  }
  if (input.kind === 'subsystem') {
    if (!isRecord(input.definition)) {
      diagnostics.push('definition must be an object when kind="subsystem"');
    } else {
      if (!Array.isArray(input.definition.blocks)) diagnostics.push('definition.blocks must be an array');
      if (!Array.isArray(input.definition.lines)) diagnostics.push('definition.lines must be an array');
      if (input.definition.parameters !== undefined && !isRecord(input.definition.parameters)) {
        diagnostics.push('definition.parameters must be an object');
      }
    }
  } else if (input.kind === 'template') {
    if (!isRecord(input.document)) {
      diagnostics.push('document must be an object when kind="template"');
    } else if (!isRecord(input.document.semantic) || !Array.isArray(input.document.semantic.blocks)) {
      diagnostics.push('document.semantic.blocks must be an array');
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

/** 从块列表的 Inport / Outport params.name 派生端口字符串 */
function extractPorts(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  const ports: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type !== 'Inport' && block.type !== 'Outport') continue;
    const name = isRecord(block.params) && typeof block.params.name === 'string' ? block.params.name.trim() : '';
    if (!name) continue;
    const port = `${block.type === 'Inport' ? 'in' : 'out'}:${name}`;
    if (!ports.includes(port)) ports.push(port);
  }
  return ports;
}

/** 由资产记录（含损坏记录）生成列表摘要；摘要始终附带结构校验结果 */
export function summarizeLibraryAsset(input: unknown, expectedId?: string): LibraryAssetSummary {
  const validation = checkLibraryAsset(input, expectedId);
  const raw = isRecord(input) ? input : {};
  const definition = isRecord(raw.definition) ? raw.definition : undefined;
  const document = isRecord(raw.document) ? raw.document : undefined;
  const semantic = isRecord(document?.semantic) ? document.semantic : undefined;
  const source = raw.kind === 'template' ? semantic : definition;
  const params = isRecord(source?.parameters) ? source.parameters : undefined;
  const kind: LibraryAssetKind = raw.kind === 'template' ? 'template' : 'subsystem';
  const id = typeof raw.id === 'string' ? raw.id : (expectedId ?? '');
  return {
    id,
    kind,
    name: typeof raw.name === 'string' ? raw.name : (expectedId ?? ''),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(typeof raw.category === 'string' ? { category: raw.category } : {}),
    ...(Array.isArray(raw.tags) ? { tags: raw.tags.filter((tag): tag is string => typeof tag === 'string') } : {}),
    blocks: Array.isArray(source?.blocks) ? source.blocks.length : 0,
    lines: Array.isArray(source?.lines) ? source.lines.length : 0,
    ports: extractPorts(source?.blocks),
    parameters: params ? Object.keys(params).length : 0,
    ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    validation,
  };
}

/** 从 examples 构造种子资产（未写盘） */
export function buildSeedAssets(examplesDir: string = path.join(ROOT, 'examples')): LibraryAssetInput[] {
  const seeds: LibraryAssetInput[] = [];
  const subsystemFile = path.join(examplesDir, 'demo-pi-subsystems.json');
  if (existsSync(subsystemFile)) {
    const demo = JSON.parse(readFileSync(subsystemFile, 'utf8')) as {
      semantic?: { subsystems?: Record<string, SubsystemDef> };
      view?: { subsystems?: Record<string, View> };
    };
    const definitions = demo.semantic?.subsystems ?? {};
    const views = demo.view?.subsystems ?? {};
    for (const [defId, definition] of Object.entries(definitions)) {
      if (!isRecord(definition) || !Array.isArray(definition.blocks)) continue;
      const blocks = definition.blocks;
      const hasInport = blocks.some((b) => isRecord(b) && b.type === 'Inport');
      const hasOutport = blocks.some((b) => isRecord(b) && b.type === 'Outport');
      if (!hasInport || !hasOutport) continue;
      const id = `sub_${defId}`;
      if (!isValidLibraryId(id)) continue;
      seeds.push({
        schemaVersion: SCHEMA_VERSION,
        id,
        kind: 'subsystem',
        name: isNonEmptyString(definition.name) ? definition.name : defId,
        description: `由示例 demo-pi-subsystems.json 导入的子模块定义 ${defId}`,
        category: 'subsystem',
        tags: ['seed', 'subsystem'],
        definition,
        ...(isRecord(views[defId]) ? { view: views[defId] } : {}),
      });
    }
  }
  if (existsSync(examplesDir)) {
    const files = readdirSync(examplesDir).filter((name) => name.endsWith('.json')).sort();
    for (const file of files) {
      const base = file.slice(0, -'.json'.length);
      const id = `tpl_${base}`;
      if (!isValidLibraryId(id)) continue;
      const document = JSON.parse(readFileSync(path.join(examplesDir, file), 'utf8')) as ModelDocument;
      const name = isNonEmptyString(document?.name) ? document.name : base;
      seeds.push({
        schemaVersion: SCHEMA_VERSION,
        id,
        kind: 'template',
        name,
        description: `由示例 ${file} 导入的模板`,
        category: 'template',
        tags: ['seed', 'template'],
        document,
      });
    }
  }
  return seeds;
}

export class LibraryStore {
  readonly dir: string;

  constructor(dir: string = DEFAULT_LIBRARY_DIR) {
    this.dir = dir;
  }

  ensureDir(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  private filePath(id: string): string {
    if (!isValidLibraryId(id)) throw new LibraryStoreError(`invalid library asset id: ${id}`, 400);
    return path.join(this.dir, `${id}.json`);
  }

  /** 临时文件 + rename 原子替换；任何失败都清理临时文件 */
  private writeAtomic(id: string, record: LibraryAsset): void {
    const target = this.filePath(id);
    const tmp = path.join(this.dir, `.${id}.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
      renameSync(tmp, target);
    } catch (error) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // 清理失败时保留原始错误
      }
      throw error;
    }
  }

  private readAsset(id: string): LibraryAsset | undefined {
    const target = this.filePath(id);
    if (!existsSync(target)) return undefined;
    try {
      return JSON.parse(readFileSync(target, 'utf8')) as LibraryAsset;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new LibraryStoreError(`failed to parse library asset "${id}.json": ${detail}`, 500);
    }
  }

  list(): LibraryAssetSummary[] {
    this.ensureDir();
    const files = readdirSync(this.dir).filter((name) => name.endsWith('.json')).sort();
    return files.map((file) => {
      const id = file.slice(0, -'.json'.length);
      if (!isValidLibraryId(id)) {
        return {
          id,
          kind: 'subsystem' as const,
          name: id,
          blocks: 0,
          lines: 0,
          ports: [],
          parameters: 0,
          validation: { ok: false, diagnostics: [`id must match ${LIBRARY_ID_PATTERN.source}`] },
        };
      }
      try {
        return summarizeLibraryAsset(this.readAsset(id), id);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          id,
          kind: id.startsWith('tpl_') ? ('template' as const) : ('subsystem' as const),
          name: id,
          blocks: 0,
          lines: 0,
          ports: [],
          parameters: 0,
          validation: { ok: false, diagnostics: [detail] },
        };
      }
    });
  }

  get(id: string): LibraryAsset | undefined {
    return this.readAsset(id);
  }

  create(input: unknown): LibraryAsset {
    const validation = checkLibraryAsset(input);
    if (!validation.ok) throw new LibraryStoreError(validation.diagnostics.join('; '), 400);
    const asset = input as LibraryAssetInput;
    const id = asset.id;
    this.ensureDir();
    if (existsSync(this.filePath(id))) {
      throw new LibraryStoreError(`library asset "${id}" already exists`, 400);
    }
    const now = new Date().toISOString();
    const record: LibraryAsset = {
      ...asset,
      schemaVersion: SCHEMA_VERSION,
      createdAt: now,
      updatedAt: now,
    };
    this.writeAtomic(id, record);
    return record;
  }

  update(id: string, input: unknown): LibraryAsset {
    this.filePath(id); // ID 白名单校验
    const validation = checkLibraryAsset(input, id);
    if (!validation.ok) throw new LibraryStoreError(validation.diagnostics.join('; '), 400);
    const existing = this.get(id);
    if (!existing) throw new LibraryStoreError(`library asset not found: ${id}`, 404);
    const asset = input as LibraryAssetInput;
    const record: LibraryAsset = {
      ...asset,
      schemaVersion: SCHEMA_VERSION,
      createdAt: existing.createdAt ?? asset.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.writeAtomic(id, record);
    return record;
  }

  delete(id: string): void {
    const target = this.filePath(id);
    if (!existsSync(target)) throw new LibraryStoreError(`library asset not found: ${id}`, 404);
    unlinkSync(target);
  }

  /** 仅当目录不存在或目录内无任何 .json 文件时导入种子；已存在资产绝不覆盖 */
  importSeedIfEmpty(examplesDir?: string): number {
    const entries = existsSync(this.dir) ? readdirSync(this.dir) : [];
    if (entries.some((name) => name.endsWith('.json'))) return 0;
    this.ensureDir();
    let written = 0;
    for (const seed of buildSeedAssets(examplesDir)) {
      if (existsSync(this.filePath(seed.id))) continue;
      this.create(seed);
      written += 1;
    }
    return written;
  }
}

/** serve-demo 等启动入口调用：按默认目录或指定目录执行首次种子导入 */
export function seedLibraryStore(dir: string = DEFAULT_LIBRARY_DIR, examplesDir?: string): number {
  return new LibraryStore(dir).importSeedIfEmpty(examplesDir);
}

/**
 * 工程文件（ModelDocument）的序列化 / 解析 / 文件名生成。
 *
 * 纯函数模块：不依赖 React、store 或浏览器全局对象，便于单测与复用。
 * 工程文件与 examples/demo-model.json 同构：完整保留 semantic 与 view，
 * 加载后可直接作为当前工作台文档使用。
 */
import type { ModelDocument } from '@ode/contracts';

/** 工程文件扩展名 */
export const PROJECT_FILE_EXTENSION = '.json';
/** 无法从文档名称 / ID 派生时的默认文件名主体 */
export const PROJECT_FILENAME_FALLBACK = 'project';

/** 解析成功 / 失败结果（失败时给出可读中文错误，调用方负责展示） */
export type ParseProjectResult =
  | { readonly ok: true; readonly document: ModelDocument }
  | { readonly ok: false; readonly error: string };

/** Windows / POSIX 文件名非法字符 + 控制字符 */
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILENAME_BASE_LENGTH = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 当前文档 → 格式化 JSON（2 空格缩进） */
export function serializeProject(document: ModelDocument): string {
  const text = JSON.stringify(document, null, 2);
  if (typeof text !== 'string') throw new Error('无法序列化工程文档');
  return text;
}

/**
 * 工程文件文本 → ModelDocument。
 * 最低结构校验：顶层必须是对象，`semantic` 为对象，且 `semantic.blocks` /
 * `semantic.lines` 均为数组；任何失败都不抛出，而是返回可读错误。
 */
export function parseProject(text: string): ParseProjectResult {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: '工程文件内容为空' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `不是有效的 JSON：${detail}` };
  }
  if (!isRecord(value)) {
    return { ok: false, error: '工程文档必须是 JSON 对象' };
  }
  const semantic = value.semantic;
  if (!isRecord(semantic)) {
    return { ok: false, error: '工程文档缺少 semantic 字段' };
  }
  if (!Array.isArray(semantic.blocks)) {
    return { ok: false, error: '工程文档的 semantic.blocks 必须是数组' };
  }
  if (!Array.isArray(semantic.lines)) {
    return { ok: false, error: '工程文档的 semantic.lines 必须是数组' };
  }
  return { ok: true, document: value as unknown as ModelDocument };
}

function sanitizeBaseName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let base = raw
    .replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (base.length > MAX_FILENAME_BASE_LENGTH) {
    base = base.slice(0, MAX_FILENAME_BASE_LENGTH).replace(/[. ]+$/g, '');
  }
  if (base === '' || /^\.+$/.test(base)) return '';
  if (RESERVED_WINDOWS_NAMES.test(base)) base = `_${base}`;
  return base;
}

/**
 * 依据模型名称（回退 id / 默认值）生成安全下载文件名：
 * 清理非法字符与首尾点号空格，规避 Windows 保留名，始终以 `.json` 结尾。
 */
export function suggestProjectFilename(
  document: Pick<ModelDocument, 'name' | 'id'> | { name?: unknown; id?: unknown },
): string {
  const record = (isRecord(document) ? document : {}) as { name?: unknown; id?: unknown };
  const base =
    sanitizeBaseName(record.name) ||
    sanitizeBaseName(record.id) ||
    PROJECT_FILENAME_FALLBACK;
  return `${base}${PROJECT_FILE_EXTENSION}`;
}

/**
 * 工程文件（ModelDocument）的序列化 / 解析 / 文件名生成。
 *
 * 纯函数模块：不依赖 React、store 或浏览器全局对象，便于单测与复用。
 * 工程文件与 examples/demo-model.json 同构：完整保留 semantic 与 view，
 * 加载后可直接作为当前工作台文档使用。
 */
import { schemaVersion, type ModelDocument } from '@ode/contracts';
import { ODEM_FILE_EXTENSION, ODEM_FORMAT, parseOdem } from './projectFormat';

export { ODEM_FILE_EXTENSION, ODEM_FORMAT };

/** 旧版工程文件扩展名（保留兼容） */
export const PROJECT_FILE_EXTENSION = '.json';
/** 无法从文档名称 / ID 派生时的默认文件名主体 */
export const PROJECT_FILENAME_FALLBACK = 'project';

/** 解析成功 / 失败结果（失败时给出可读中文错误，调用方负责展示） */
export type ParseProjectResult =
  | { readonly ok: true; readonly document: ModelDocument; readonly warnings?: string[] }
  | { readonly ok: false; readonly error: string };

/** Windows / POSIX 文件名非法字符 + 控制字符 */
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILENAME_BASE_LENGTH = 100;
/** 可剥离的工程文件扩展名（大小写不敏感） */
const PROJECT_EXTENSION_SUFFIX = /\.(?:odem|json)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 新建工程：空白画布、空语义与默认求解器配置，满足 ModelDocument 契约及 parseProject 校验 */
export function createBlankProject(name = '未命名工程'): ModelDocument {
  return {
    schemaVersion,
    id: 'mdl_new_project',
    name,
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', stop: 2 } },
    },
    view: { nodes: [], edges: [] },
  };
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
  // 可选子模块定义表：最小结构校验（旧工程无 subsystems 字段直接兼容）
  if (semantic.subsystems !== undefined) {
    if (!isRecord(semantic.subsystems)) {
      return { ok: false, error: '工程文档的 semantic.subsystems 必须是对象' };
    }
    for (const [defId, def] of Object.entries(semantic.subsystems)) {
      if (!isRecord(def)) {
        return { ok: false, error: `子模块定义 semantic.subsystems[${defId}] 必须是对象` };
      }
      if (!Array.isArray(def.blocks)) {
        return { ok: false, error: `子模块定义 semantic.subsystems[${defId}].blocks 必须是数组` };
      }
      if (!Array.isArray(def.lines)) {
        return { ok: false, error: `子模块定义 semantic.subsystems[${defId}].lines 必须是数组` };
      }
      if (def.name !== undefined && typeof def.name !== 'string') {
        return { ok: false, error: `子模块定义 semantic.subsystems[${defId}].name 必须是字符串` };
      }
      if (def.parameters !== undefined) {
        if (!isRecord(def.parameters)) {
          return { ok: false, error: `子模块定义 semantic.subsystems[${defId}].parameters 必须是对象` };
        }
        for (const [paramName, entry] of Object.entries(def.parameters)) {
          if (!isRecord(entry)) {
            return {
              ok: false,
              error: `子模块局部参数 semantic.subsystems[${defId}].parameters[${paramName}] 必须是对象`,
            };
          }
        }
      }
    }
  }
  // 可选全局参数表：最小结构校验（参数名与数值/类型的语义诊断由编译器权威给出）
  if (semantic.parameters !== undefined) {
    if (!isRecord(semantic.parameters)) {
      return { ok: false, error: '工程文档的 semantic.parameters 必须是对象' };
    }
    for (const [name, entry] of Object.entries(semantic.parameters)) {
      if (!isRecord(entry)) {
        return { ok: false, error: `全局参数 semantic.parameters[${name}] 必须是对象` };
      }
      if (entry.kind !== undefined && entry.kind !== 'constant' && entry.kind !== 'parameter') {
        return { ok: false, error: `全局参数 semantic.parameters[${name}].kind 仅允许 constant / parameter` };
      }
    }
  }
  // 可选子模块内部视图：view.subsystems[defId] 必须为对象，nodes/edges 若存在必须为数组
  if (value.view !== undefined) {
    if (!isRecord(value.view)) {
      return { ok: false, error: '工程文档的 view 必须是对象' };
    }
    const subViews = value.view.subsystems;
    if (subViews !== undefined) {
      if (!isRecord(subViews)) {
        return { ok: false, error: '工程文档的 view.subsystems 必须是对象' };
      }
      for (const [defId, subView] of Object.entries(subViews)) {
        if (!isRecord(subView)) {
          return { ok: false, error: `子模块视图 view.subsystems[${defId}] 必须是对象` };
        }
        if (subView.nodes !== undefined && !Array.isArray(subView.nodes)) {
          return { ok: false, error: `子模块视图 view.subsystems[${defId}].nodes 必须是数组` };
        }
        if (subView.edges !== undefined && !Array.isArray(subView.edges)) {
          return { ok: false, error: `子模块视图 view.subsystems[${defId}].edges 必须是数组` };
        }
        if (subView.subsystems !== undefined && !isRecord(subView.subsystems)) {
          return { ok: false, error: `子模块视图 view.subsystems[${defId}].subsystems 必须是对象` };
        }
      }
    }
  }
  return { ok: true, document: value as unknown as ModelDocument };
}

/**
 * 按顶层 `format` 标签分派解析（规划正本 §3.1）：
 * - `"odem-1"` → `parseOdem`
 * - 无 `format` → `parseProject`（兼容旧 `.json`）
 * - 其他值 → 明确中文「格式版本」错误，不静默按旧格式解析
 */
export function parseProjectByFormat(text: string): ParseProjectResult {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: '工程文件内容为空' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `不是有效的 JSON：${detail}` };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: '工程文档必须是 JSON 对象' };
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'format')) {
    return parseProject(text);
  }
  if (raw.format === ODEM_FORMAT) {
    return parseOdem(text);
  }
  const shown = typeof raw.format === 'string' ? raw.format : JSON.stringify(raw.format);
  return { ok: false, error: `不支持的工程格式版本：${shown}` };
}

/** 剥离尾部 `.json` / `.odem`（大小写不敏感，可去重复扩展名） */
function stripProjectExtension(raw: string): string {
  let base = raw.trim();
  while (PROJECT_EXTENSION_SUFFIX.test(base)) {
    base = base.replace(PROJECT_EXTENSION_SUFFIX, '').trim();
  }
  return base.replace(/[. ]+$/g, '').trim();
}

/** 目标后缀规范化：默认 `.odem`，允许省略前导点号 */
function resolveExtension(extension: string): string {
  const trimmed = extension.trim();
  if (!trimmed) return ODEM_FILE_EXTENSION;
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function sanitizeBaseName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let base = raw
    .replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  base = stripProjectExtension(base);
  if (base.length > MAX_FILENAME_BASE_LENGTH) {
    base = base.slice(0, MAX_FILENAME_BASE_LENGTH).replace(/[. ]+$/g, '');
  }
  if (base === '' || /^\.+$/.test(base)) return '';
  if (RESERVED_WINDOWS_NAMES.test(base)) base = `_${base}`;
  return base;
}

/**
 * 依据模型名称（回退 id / 默认值）生成安全下载文件名：
 * 清理非法字符与首尾点号空格，规避 Windows 保留名，默认以 `.odem` 结尾，
 * 可指定 `.json` 以保留旧格式导出。
 */
export function suggestProjectFilename(
  document: Pick<ModelDocument, 'name' | 'id'> | { name?: unknown; id?: unknown },
  extension: string = ODEM_FILE_EXTENSION,
): string {
  const record = (isRecord(document) ? document : {}) as { name?: unknown; id?: unknown };
  const base =
    sanitizeBaseName(record.name) ||
    sanitizeBaseName(record.id) ||
    PROJECT_FILENAME_FALLBACK;
  return `${base}${resolveExtension(extension)}`;
}

/**
 * 用户在「另存为」对话框输入的文件名 → 安全工程文件名。
 * 允许带或不带 `.odem` / `.json` 后缀（大小写不敏感），剥离尾部重复扩展名后再清理非法字符；
 * 目标后缀默认 `.odem`，传入 `.json` 可保留旧格式；`foo.odem` 不会被改写为 `foo.odem.json`。
 */
export function normalizeProjectFilename(
  raw: unknown,
  extension: string = ODEM_FILE_EXTENSION,
): string {
  const base = typeof raw === 'string' ? stripProjectExtension(raw) : '';
  return suggestProjectFilename({ name: base }, extension);
}

/**
 * 浏览器 File System Access API 封装：工程文件的原生打开 / 另存为 / 原地覆盖。
 *
 * 仅依赖最小结构化接口，便于注入替身单测；API 不存在时返回 undefined，
 * 由调用方降级到传统 <input type=file> / <a download> 路径。
 */
import { normalizeProjectFilename } from './projectFile';

/** createWritable() 返回的可写流（最小接口） */
export interface ProjectFileWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

/** 原生文件句柄（最小接口） */
export interface ProjectFileHandle {
  readonly name: string;
  getFile(): Promise<Blob>;
  createWritable(): Promise<ProjectFileWritable>;
}

/** 当前环境可用的系统文件选择器 */
export interface ProjectFilePickers {
  /** 打开本地工程文件，返回可写句柄；用户取消返回 undefined */
  open(): Promise<ProjectFileHandle | undefined>;
  /** 弹出系统「另存为」窗口，返回目标文件句柄；用户取消返回 undefined */
  saveAs(suggestedName: string): Promise<ProjectFileHandle | undefined>;
}

interface FilePickerOptions {
  multiple?: boolean;
  suggestedName?: string;
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}

interface FilePickerWindow {
  showOpenFilePicker?: (options?: FilePickerOptions) => Promise<unknown[]>;
  showSaveFilePicker?: (options?: FilePickerOptions) => Promise<unknown>;
}

const FILE_TYPES: Array<{ description?: string; accept: Record<string, string[]> }> = [
  { description: 'ODE 工程文件（.odem）', accept: { 'text/plain': ['.odem'] } },
  { description: 'ODE 工程文件（.json）', accept: { 'application/json': ['.json'] } },
];

/** 用户取消选择器（AbortError）不视为失败 */
export function isProjectPickerAbort(error: unknown): boolean {
  return (
    error instanceof Error
      ? error.name
      : typeof error === 'object' && error !== null && 'name' in error
        ? String((error as { name?: unknown }).name)
        : ''
  ) === 'AbortError';
}

/** 探测系统文件选择器；两个 API 均可用时才启用原生文件读写链路 */
export function createProjectFilePickers(view?: unknown): ProjectFilePickers | undefined {
  if (!view || typeof view !== 'object') return undefined;
  const candidate = view as FilePickerWindow;
  if (typeof candidate.showOpenFilePicker !== 'function' || typeof candidate.showSaveFilePicker !== 'function') {
    return undefined;
  }
  return {
    async open(): Promise<ProjectFileHandle | undefined> {
      try {
        const handles = await candidate.showOpenFilePicker!({
          multiple: false,
          types: FILE_TYPES,
        });
        const handle = handles[0];
        return handle && typeof handle === 'object' ? (handle as ProjectFileHandle) : undefined;
      } catch (error) {
        if (isProjectPickerAbort(error)) return undefined;
        throw error;
      }
    },
    async saveAs(suggestedName: string): Promise<ProjectFileHandle | undefined> {
      try {
        const handle = await candidate.showSaveFilePicker!({
          suggestedName: normalizeProjectFilename(suggestedName),
          types: FILE_TYPES,
        });
        return handle && typeof handle === 'object' ? (handle as ProjectFileHandle) : undefined;
      } catch (error) {
        if (isProjectPickerAbort(error)) return undefined;
        throw error;
      }
    },
  };
}

/** 将工程文本原样写入已授权文件句柄（直接覆盖原文件，不触发浏览器下载） */
export async function writeProjectFile(handle: ProjectFileHandle, text: string): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (error) {
    try {
      await writable.abort?.();
    } catch {
      // 写入已失败，放弃 abort 不影响原始错误上报
    }
    throw error;
  }
}

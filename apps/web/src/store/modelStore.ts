/**
 * 单一 Zustand vanilla store：ModelDocument 唯一真相（T18）。
 * 不含选中态、运行态、波形数据（见 ephemeralStore.ts）。
 */
import { enablePatches } from 'immer';
import { createStore } from 'zustand/vanilla';
import { semanticHash, schemaVersion } from './contracts';
import type { Command, ModelDocument } from './contracts';
import type { InsertLibraryAssetPayload } from './commands';
import type { AppStoreOptions, ModelState, ModelStore } from './types';

// Immer patches 是可选插件，必须在使用 produceWithPatches 前启用
enablePatches();

/** 空文档（headless 可编译：view 整段缺失） */
export function emptyModelDocument(): ModelDocument {
  return {
    schemaVersion,
    id: 'model',
    name: 'Untitled',
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
    },
  };
}

/** 构造模型库资产放置命令：单条 both 命令，语义与视图一起写入、一步撤销 */
export function insertLibraryAssetCommand(
  payload: InsertLibraryAssetPayload,
  scope?: string,
): Command {
  return {
    kind: 'insert-library-asset',
    target: 'both',
    payload: payload as unknown as Record<string, unknown>,
    ...(scope !== undefined && scope.length > 0 ? { scope } : {}),
  };
}

export function createModelStateStore(
  initialDocument: ModelDocument = emptyModelDocument(),
  options: Pick<AppStoreOptions, 'hash'> = {},
): ModelStore {
  const hash = options.hash ?? semanticHash;
  const initial: ModelState = {
    document: initialDocument,
    semanticHash: hash(initialDocument.semantic),
    // 尚未产出 ComputePlan：初始即需要编译
    needsCompile: true,
    computePlan: undefined,
    undoStack: [],
    redoStack: [],
    lastCommand: undefined,
  };
  return createStore<ModelState>(() => initial);
}

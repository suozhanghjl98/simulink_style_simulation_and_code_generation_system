/**
 * T18 对外主入口：实现 T00 冻结的 `AppStore` 十方法签名。
 *
 * - `dispatch(cmd)`：Immer `produceWithPatches` 一次生成整条 Command 的
 *   patches / inversePatches；按 `Command.target` 校验写入段；语义段有变更
 *   才重算 `semanticHash` 并标记"需编译"。
 * - `undo()` / `redo()`：`applyPatches` 一次回滚/重放整条 Command（两段 +
 *   哈希 + 编译标记 + ComputePlan 缓存快照一并恢复）。
 * - 选中态走独立 store，不进入 `ModelDocument.view`、不进 Command 栈。
 */
import { applyPatches, produceWithPatches } from 'immer';
import type { Command, ComputePlan, ModelDocument, StoreListener } from './contracts';
import { semanticHash } from './contracts';
import { assertKindTarget, assertTargetPatches, commandRecipe, isSelectionCommand } from './commands';
import { createModelStateStore, emptyModelDocument } from './modelStore';
import { selectionStore } from './ephemeralStore';
import type { AppStoreHandle, AppStoreOptions, CompileSnapshot, HistoryEntry, ModelStore } from './types';

const DEFAULT_MAX_HISTORY = 200;

function snapshot(state: {
  semanticHash: string;
  needsCompile: boolean;
  computePlan?: ComputePlan;
}): CompileSnapshot {
  return {
    semanticHash: state.semanticHash,
    needsCompile: state.needsCompile,
    computePlan: state.computePlan,
  };
}

function selectionIds(payload: Record<string, unknown>): string[] {
  if (Array.isArray(payload.ids)) {
    return payload.ids.filter((value): value is string => typeof value === 'string');
  }
  return typeof payload.id === 'string' ? [payload.id] : [];
}

/** 工厂：每个实例持有独立 ModelDocument 与独立 Command 栈 */
export function createAppStore(
  initialDocument: ModelDocument = emptyModelDocument(),
  options: AppStoreOptions = {},
): AppStoreHandle {
  const state: ModelStore = createModelStateStore(initialDocument, options);
  const hash = options.hash ?? semanticHash;
  const selection = options.selectionStore ?? selectionStore;
  const maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY);
  const limited = (entries: HistoryEntry[]): HistoryEntry[] =>
    entries.length > maxHistory ? entries.slice(entries.length - maxHistory) : entries;

  const handle: AppStoreHandle = {
    getDocument: () => state.getState().document,
    getSemantic: () => state.getState().document.semantic,
    getView: () => state.getState().document.view,
    getSemanticHash: () => state.getState().semanticHash,
    needsCompile: () => state.getState().needsCompile,
    getComputePlan: () => state.getState().computePlan,
    getStateStore: () => state,
    getHistory: () => ({
      undo: state.getState().undoStack,
      redo: state.getState().redoStack,
    }),

    markCompiled(plan) {
      state.setState({ computePlan: plan, needsCompile: false, lastCommand: undefined });
    },

    reset(document) {
      state.setState({
        document,
        semanticHash: hash(document.semantic),
        needsCompile: true,
        computePlan: undefined,
        undoStack: [],
        redoStack: [],
        lastCommand: undefined,
      });
    },

    dispatch(cmd: Command): void {
      // 选中态完全独立：不产生 ModelDocument 变更，也不占 Command 栈
      if (isSelectionCommand(cmd)) {
        selection.getState().setSelection(selectionIds(cmd.payload ?? {}));
        return;
      }

      assertKindTarget(cmd);
      const current = state.getState();
      const [document, patches, inversePatches] = produceWithPatches(
        current.document,
        commandRecipe(cmd),
      );
      // 越界写入（如 move-node 被标为 semantic）必须拒绝，且不提交任何变更
      assertTargetPatches(patches, cmd);
      assertTargetPatches(inversePatches, cmd);
      if (patches.length === 0) return;

      const semanticChanged = patches.some((patch) => patch.path[0] === 'semantic');
      const nextHash = semanticChanged ? hash(document.semantic) : current.semanticHash;
      const invalidated = semanticChanged && nextHash !== current.semanticHash;
      const before = snapshot(current);
      const after: CompileSnapshot = {
        semanticHash: nextHash,
        // 纯视图命令：哈希、需编译标记、ComputePlan 全部原样保留
        needsCompile: invalidated ? true : current.needsCompile,
        computePlan: invalidated ? undefined : current.computePlan,
      };
      const entry: HistoryEntry = {
        cmd,
        target: cmd.target,
        patches,
        inversePatches,
        before,
        after,
      };
      state.setState({
        document,
        ...after,
        undoStack: limited([...current.undoStack, entry]),
        redoStack: [],
        lastCommand: cmd,
      });
    },

    undo(): void {
      const current = state.getState();
      const entry = current.undoStack[current.undoStack.length - 1];
      if (!entry) return;
      const document = applyPatches(current.document, entry.inversePatches);
      state.setState({
        document,
        ...entry.before,
        undoStack: current.undoStack.slice(0, -1),
        redoStack: [...current.redoStack, entry],
        lastCommand: { kind: 'undo', target: entry.target, payload: {}, seq: entry.cmd.seq },
      });
    },

    redo(): void {
      const current = state.getState();
      const entry = current.redoStack[current.redoStack.length - 1];
      if (!entry) return;
      const document = applyPatches(current.document, entry.patches);
      state.setState({
        document,
        ...entry.after,
        undoStack: [...current.undoStack, entry],
        redoStack: current.redoStack.slice(0, -1),
        lastCommand: { kind: 'redo', target: entry.target, payload: {}, seq: entry.cmd.seq },
      });
    },

    subscribe(listener: StoreListener) {
      return state.subscribe((next, previous) => {
        if (next === previous) return;
        listener(next.document, next.lastCommand);
      });
    },
  };
  return handle;
}

/* ---------------------- 单例：供 T17/T19–T22 直接使用 ---------------------- */

let singleton: AppStoreHandle | undefined;

/** 全局单一真相；所有 UI/adapter 卡共用同一实例 */
export function getAppStore(): AppStoreHandle {
  if (!singleton) singleton = createAppStore();
  return singleton;
}

/** 载入新文档（保留同一 store 对象，React hook 订阅不失效） */
export function resetAppStore(document: ModelDocument = emptyModelDocument()): AppStoreHandle {
  const store = getAppStore();
  store.reset(document);
  return store;
}

/** 底层 Zustand vanilla store，供 `useStore` / selector 订阅 */
export function getModelStateStore(): ModelStore {
  return getAppStore().getStateStore();
}

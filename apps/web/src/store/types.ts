/**
 * T18 内部状态类型。对外只暴露 T00 冻结的 `AppStore` 签名（appStore.ts）。
 */
import type { AppStore, Command, CommandTarget, ComputePlan, ModelDocument } from '@ode/contracts';
import type { Patch } from 'immer';
import type { StoreApi } from 'zustand/vanilla';
import type { SemanticHashFn } from './contracts';
import type { SelectionState } from './ephemeralStore';

/** 与编译缓存相关的快照：语义命令前后各存一份，整条 Command 一起回滚 */
export interface CompileSnapshot {
  semanticHash: string;
  needsCompile: boolean;
  computePlan?: ComputePlan;
}

/** 一条 Command 的全部回滚信息：Immer patches 覆盖 semantic + view 两段 */
export interface HistoryEntry {
  cmd: Command;
  target: CommandTarget;
  patches: readonly Patch[];
  inversePatches: readonly Patch[];
  before: CompileSnapshot;
  after: CompileSnapshot;
}

/** Zustand 单一真相：ModelDocument 及语义编译状态，不含选中/运行/波形 */
export interface ModelState extends CompileSnapshot {
  document: ModelDocument;
  undoStack: readonly HistoryEntry[];
  redoStack: readonly HistoryEntry[];
  /** 最近一次引起 ModelDocument 变化的 Command（undo/redo 用标记命令） */
  lastCommand?: Command;
}

export type ModelStore = StoreApi<ModelState>;

export interface AppStoreOptions {
  /** 语义哈希注入点；默认 T00 冻结的 semanticHash */
  hash?: SemanticHashFn;
  /** 选中态独立 store 注入点；默认单例 */
  selectionStore?: StoreApi<SelectionState>;
  /** Command 栈容量上限（默认 200） */
  maxHistory?: number;
}

/** T18 额外导出的方法；不改变 T00 冻结的 AppStore 十方法签名 */
export interface AppStoreHandle extends AppStore {
  /** 供 UI 用 zustand `useStore` 订阅底层 vanilla store */
  getStateStore(): ModelStore;
  /** 只读历史快照（调试 / 验收用） */
  getHistory(): { undo: readonly HistoryEntry[]; redo: readonly HistoryEntry[] };
  /** T24 集成：编译成功后登记 ComputePlan 并清除"需编译"标记 */
  markCompiled(plan: ComputePlan): void;
  /** 当前缓存的编译产物；语义变更时自动失效 */
  getComputePlan(): ComputePlan | undefined;
  /** 载入新文档并清空 Command 栈 */
  reset(document: ModelDocument): void;
}

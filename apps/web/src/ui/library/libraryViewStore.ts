/**
 * 模型库页临时视图状态：搜索词 / 来源类型筛选 / 分类筛选 / 选中资产。
 *
 * 与 ModelDocument 解耦（不进入 Command 栈、不影响 semanticHash），
 * 但与组件生命周期解耦：切换一级菜单（#/library ↔ #/model 等）导致
 * LibraryPage 卸载重挂时，筛选条件与选中项仍然保留。
 * 仅保存可观察的不变快照，React 侧用 useSyncExternalStore 读取。
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { LibraryAssetKind } from './types';

export type LibraryKindFilter = 'all' | LibraryAssetKind;

export interface LibraryViewState {
  readonly query: string;
  readonly kindFilter: LibraryKindFilter;
  readonly categoryFilter: string;
  readonly selectedId: string | null;
  setQuery(query: string): void;
  setKindFilter(kindFilter: LibraryKindFilter): void;
  setCategoryFilter(categoryFilter: string): void;
  setSelectedId(selectedId: string | null): void;
  reset(): void;
}

export type LibraryViewStore = StoreApi<LibraryViewState>;

export function createLibraryViewStore(): LibraryViewStore {
  return createStore<LibraryViewState>((set) => ({
    query: '',
    kindFilter: 'all',
    categoryFilter: 'all',
    selectedId: null,
    setQuery: (query) => set({ query }),
    setKindFilter: (kindFilter) => set({ kindFilter }),
    setCategoryFilter: (categoryFilter) => set({ categoryFilter }),
    setSelectedId: (selectedId) => set({ selectedId }),
    reset: () => set({ query: '', kindFilter: 'all', categoryFilter: 'all', selectedId: null }),
  }));
}

/** 单例：LibraryPage 直接订阅；`createLibraryViewStore` 用于测试隔离 */
export const libraryViewStore = createLibraryViewStore();

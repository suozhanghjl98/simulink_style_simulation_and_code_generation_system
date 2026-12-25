/**
 * 模型库页临时视图状态：搜索词 / 来源类型筛选 / 分类筛选 / 选中资产 / 详情面板宽度与折叠状态。
 *
 * 与 ModelDocument 解耦（不进入 Command 栈、不影响 semanticHash），
 * 但与组件生命周期解耦：切换一级菜单（#/library ↔ #/model 等）导致
 * LibraryPage 卸载重挂时，筛选条件与选中项仍然保留。
 * 仅保存可观察的不变快照，React 侧用 useSyncExternalStore 读取。
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { LibraryAssetKind } from './types';

export type LibraryKindFilter = 'all' | LibraryAssetKind;

export const LIB_DETAIL_MIN_WIDTH = 280;
export const LIB_DETAIL_MAX_WIDTH = 720;
export const LIB_DETAIL_DEFAULT_WIDTH = 380;

export function clampLibraryDetailWidth(width: number): number {
  if (!Number.isFinite(width)) return LIB_DETAIL_DEFAULT_WIDTH;
  return Math.round(Math.max(LIB_DETAIL_MIN_WIDTH, Math.min(LIB_DETAIL_MAX_WIDTH, width)));
}

export interface LibraryViewState {
  readonly query: string;
  readonly kindFilter: LibraryKindFilter;
  readonly categoryFilter: string;
  readonly selectedId: string | null;
  readonly detailWidth: number;
  readonly detailCollapsed: boolean;
  setQuery(query: string): void;
  setKindFilter(kindFilter: LibraryKindFilter): void;
  setCategoryFilter(categoryFilter: string): void;
  setSelectedId(selectedId: string | null): void;
  setDetailWidth(width: number): void;
  setDetailCollapsed(collapsed: boolean): void;
  toggleDetailCollapsed(): void;
  reset(): void;
}

export type LibraryViewStore = StoreApi<LibraryViewState>;

export function createLibraryViewStore(): LibraryViewStore {
  return createStore<LibraryViewState>((set) => ({
    query: '',
    kindFilter: 'all',
    categoryFilter: 'all',
    selectedId: null,
    detailWidth: LIB_DETAIL_DEFAULT_WIDTH,
    detailCollapsed: false,
    setQuery: (query) => set({ query }),
    setKindFilter: (kindFilter) => set({ kindFilter }),
    setCategoryFilter: (categoryFilter) => set({ categoryFilter }),
    setSelectedId: (selectedId) => set({ selectedId }),
    setDetailWidth: (width) => set({ detailWidth: clampLibraryDetailWidth(width) }),
    setDetailCollapsed: (detailCollapsed) => set({ detailCollapsed }),
    toggleDetailCollapsed: () => set((state) => ({ detailCollapsed: !state.detailCollapsed })),
    reset: () =>
      set({
        query: '',
        kindFilter: 'all',
        categoryFilter: 'all',
        selectedId: null,
        detailWidth: LIB_DETAIL_DEFAULT_WIDTH,
        detailCollapsed: false,
      }),
  }));
}

/** 单例：LibraryPage 直接订阅；`createLibraryViewStore` 用于测试隔离 */
export const libraryViewStore = createLibraryViewStore();

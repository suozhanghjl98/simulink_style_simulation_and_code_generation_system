/**
 * Goto 改名确认弹窗的临时 UI 状态（不写入 ModelDocument，不进入 Command 栈）。
 * 检查器为原生 DOM 组件，弹窗在 React 应用外壳中渲染，故通过独立 store 通信。
 */
import { createStore, type StoreApi } from 'zustand/vanilla';

export interface GotoRenameRequest {
  readonly blockId: string;
  readonly scopeId?: string;
  readonly oldTag: string;
  readonly newTag: string;
  readonly matchingFromCount: number;
  /** true=同步所有匹配 From，false=仅修改 Goto，undefined=取消本次改名 */
  readonly onResolve: (syncFroms: boolean | undefined) => void;
}

export interface GotoRenameState {
  readonly request?: GotoRenameRequest;
  open(request: GotoRenameRequest): void;
  close(): void;
}

export function createGotoRenameStore(): StoreApi<GotoRenameState> {
  return createStore<GotoRenameState>((set) => ({
    open: (request) => set({ request }),
    close: () => set({ request: undefined }),
  }));
}

export const gotoRenameStore = createGotoRenameStore();

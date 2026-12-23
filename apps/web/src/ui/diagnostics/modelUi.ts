/**
 * 建模页应用级 UI 状态：编译状态 / 全局诊断列表 / 激活诊断 / 短暂提示。
 *
 * 与 ModelDocument 解耦（不进 Command 栈、不影响语义哈希）：
 * - 仅保存可观察的不变快照，React 侧用 useSyncExternalStore 读取；
 * - 诊断内容一律来自后端权威结果，本 store 不做任何模型推导。
 */
import type { Diagnostic } from '@ode/contracts';

export type CompileStatus = 'dirty' | 'compiling' | 'compiled' | 'failed';

export interface ModelUiState {
  readonly compile: CompileStatus;
  readonly diagnostics: readonly Diagnostic[];
  readonly activeDiagnostic?: Diagnostic;
  readonly notice?: string;
}

export interface ModelUiStore {
  /** 当前不可变快照（未变化时返回同一引用） */
  getState(): ModelUiState;
  subscribe(listener: () => void): () => void;
  /** 浅合并补丁；显式 undefined 清除可选字段 */
  setState(patch: Partial<ModelUiState>): void;
  setNotice(notice?: string): void;
  clearNotice(): void;
  dispose(): void;
}

export function createModelUiStore(initial: Partial<ModelUiState> = {}): ModelUiStore {
  let state: ModelUiState = { compile: 'dirty', diagnostics: [], ...initial };
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const store: ModelUiStore = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState(patch) {
      const next = { ...state, ...patch } as {
        compile: CompileStatus;
        diagnostics: readonly Diagnostic[];
        activeDiagnostic?: Diagnostic;
        notice?: string;
      };
      if (next.activeDiagnostic === undefined) delete next.activeDiagnostic;
      if (next.notice === undefined) delete next.notice;
      state = next;
      emit();
    },
    setNotice(notice) {
      if (state.notice === notice) return;
      store.setState({ notice });
    },
    clearNotice() {
      if (state.notice === undefined) return;
      store.setState({ notice: undefined });
    },
    dispose() {
      listeners.clear();
    },
  };
  return store;
}

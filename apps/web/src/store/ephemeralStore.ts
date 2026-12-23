/**
 * 选中态 / 运行态 / 波形数据：三个独立 Zustand store（T18）。
 * 这些状态一律不写入 `ModelDocument.view`，也不进入 Command 栈，
 * 因此不会影响 semanticHash 与 ComputePlan。
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { Diagnostic, FrameState, ProbeValues } from '@ode/contracts';
import type { CharacterRange } from '@ode/contracts';

export interface SelectionState {
  readonly selectedIds: readonly string[];
  readonly selectedEdgeIds: readonly string[];
  readonly focusedId?: string;
  readonly focusOffset?: CharacterRange;
  setSelection(ids: readonly string[], edgeIds?: readonly string[]): void;
  toggle(id: string): void;
  focus(id?: string, offset?: CharacterRange): void;
  clear(): void;
}

export function createSelectionStore(): StoreApi<SelectionState> {
  return createStore<SelectionState>((set, get) => ({
    selectedIds: [],
    selectedEdgeIds: [],
    setSelection: (ids, edgeIds = []) =>
      set({ selectedIds: [...ids], selectedEdgeIds: [...edgeIds] }),
    toggle: (id) => {
      const current = get().selectedIds;
      set({
        selectedIds: current.includes(id)
          ? current.filter((value) => value !== id)
          : [...current, id],
      });
    },
    focus: (id, offset) => set({ focusedId: id, focusOffset: offset }),
    clear: () => set({ selectedIds: [], selectedEdgeIds: [], focusedId: undefined, focusOffset: undefined }),
  }));
}

export interface RuntimeState {
  readonly status: FrameState;
  readonly handle?: string;
  readonly compiledHash?: string;
  readonly t: number;
  readonly frame: number;
  readonly diagnostics: readonly Diagnostic[];
  setStatus(status: FrameState): void;
  setHandle(handle?: string, compiledHash?: string): void;
  setProgress(t: number, frame: number): void;
  setDiagnostics(diagnostics: readonly Diagnostic[]): void;
  reset(): void;
}

export function createRuntimeStore(): StoreApi<RuntimeState> {
  return createStore<RuntimeState>((set) => ({
    status: 'idle',
    t: 0,
    frame: 0,
    diagnostics: [],
    setStatus: (status) => set({ status }),
    setHandle: (handle, compiledHash) => set({ handle, compiledHash }),
    setProgress: (t, frame) => set({ t, frame }),
    setDiagnostics: (diagnostics) => set({ diagnostics: [...diagnostics] }),
    reset: () =>
      set({ status: 'idle', handle: undefined, compiledHash: undefined, t: 0, frame: 0, diagnostics: [] }),
  }));
}

export interface WaveformState {
  /** probeId → 采样序列；与 ModelDocument.view 完全解耦 */
  readonly series: Readonly<Record<string, ProbeValues>>;
  setSeries(id: string, values: ProbeValues): void;
  append(id: string, values: number[], t?: number[]): void;
  reset(): void;
}

export function createWaveformStore(): StoreApi<WaveformState> {
  return createStore<WaveformState>((set, get) => ({
    series: {},
    setSeries: (id, values) => set({ series: { ...get().series, [id]: values } }),
    append: (id, values, t) => {
      const previous = get().series[id];
      const next: ProbeValues = {
        id,
        values: [...(previous?.values ?? []), ...values],
        ...(t !== undefined || previous?.t !== undefined
          ? { t: [...(previous?.t ?? []), ...(t ?? [])] }
          : {}),
      };
      set({ series: { ...get().series, [id]: next } });
    },
    reset: () => set({ series: {} }),
  }));
}

/** 单例：T17/T19–T22 可直接订阅；`createXxxStore` 用于独立实例与测试 */
export const selectionStore = createSelectionStore();
export const runtimeStore = createRuntimeStore();
export const waveformStore = createWaveformStore();


/* ------------------------- 子模块作用域导航（临时 UI 状态） ------------------------ */

/** 作用域栈帧：进入的子模块定义与父级画布中的实例 ID */
export interface ScopeFrame {
  readonly definitionId: string;
  readonly instanceId: string;
}

export interface ScopeState {
  /** 根作用域为空栈；栈顶为当前子模块作用域 */
  readonly stack: readonly ScopeFrame[];
  readonly revision: number;
  /** 进入子模块（追加到栈顶） */
  enter(definitionId: string, instanceId: string): void;
  /** 切换到指定深度：0 为根，n 为保留前 n 帧 */
  jumpToDepth(depth: number): void;
  /** 直接设置完整栈（诊断跨层级定位用；非法深度自动截断） */
  setStack(stack: readonly ScopeFrame[]): void;
  reset(): void;
}

export type ScopeStore = StoreApi<ScopeState>;

export function createScopeStore(): ScopeStore {
  return createStore<ScopeState>((set, get) => ({
    stack: [],
    revision: 0,
    enter: (definitionId, instanceId) => {
      if (typeof definitionId !== 'string' || definitionId.length === 0) return;
      if (typeof instanceId !== 'string' || instanceId.length === 0) return;
      const current = get();
      const next = [...current.stack, { definitionId, instanceId }];
      set({ stack: next, revision: current.revision + 1 });
    },
    jumpToDepth: (depth) => {
      const current = get();
      const count = Number.isFinite(depth) ? Math.max(0, Math.min(current.stack.length, Math.trunc(depth))) : 0;
      if (count === current.stack.length) return;
      set({ stack: current.stack.slice(0, count), revision: current.revision + 1 });
    },
    setStack: (stack) => {
      const current = get();
      const next = stack
        .filter((frame) => frame && typeof frame.definitionId === 'string' && typeof frame.instanceId === 'string')
        .map((frame) => ({ definitionId: frame.definitionId, instanceId: frame.instanceId }));
      const same =
        next.length === current.stack.length &&
        next.every(
          (frame, index) =>
            frame.definitionId === current.stack[index]?.definitionId &&
            frame.instanceId === current.stack[index]?.instanceId,
        );
      if (same) return;
      set({ stack: next, revision: current.revision + 1 });
    },
    reset: () => {
      const current = get();
      if (current.stack.length === 0) return;
      set({ stack: [], revision: current.revision + 1 });
    },
  }));
}

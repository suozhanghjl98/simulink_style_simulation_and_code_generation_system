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

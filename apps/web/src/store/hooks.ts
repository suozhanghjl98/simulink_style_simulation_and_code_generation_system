/**
 * React 侧订阅助手（T18 导出，供 T17/T19–T22 使用）。
 * 只做 selector 订阅，不持有任何额外状态；UI 层不得直接修改 ModelDocument。
 */
import { useStore } from 'zustand';
import type { ModelDocument } from './contracts';
import { getModelStateStore } from './appStore';
import {
  selectionStore,
  runtimeStore,
  waveformStore,
  type RuntimeState,
  type SelectionState,
  type WaveformState,
} from './ephemeralStore';
import type { ModelState } from './types';

export function useModelState<T>(selector: (state: ModelState) => T): T {
  return useStore(getModelStateStore(), selector);
}

export function useModelDocument(): ModelDocument {
  return useModelState((state) => state.document);
}

export function useSemanticHash(): string {
  return useModelState((state) => state.semanticHash);
}

export function useNeedsCompile(): boolean {
  return useModelState((state) => state.needsCompile);
}

export function useSelection<T>(selector: (state: SelectionState) => T): T {
  return useStore(selectionStore, selector);
}

export function useRuntime<T>(selector: (state: RuntimeState) => T): T {
  return useStore(runtimeStore, selector);
}

export function useWaveform<T>(selector: (state: WaveformState) => T): T {
  return useStore(waveformStore, selector);
}

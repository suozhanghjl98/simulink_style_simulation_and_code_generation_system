/**
 * 代码生成页 UI 状态：生成作业结果 / 文件预览 / 报告与诊断。
 *
 * 与 ModelDocument 解耦（不进 Command 栈、不影响语义哈希）：
 * - 仅保存不可变快照，React 侧用 useSyncExternalStore 读取；
 * - 文件、报告与诊断一律来自后端权威作业，本 store 不生成代码、不推导语义。
 */
import type { Diagnostic } from '@ode/contracts';

export type CodegenStatus = 'idle' | 'generating' | 'success' | 'failed';

export interface CodegenFile {
  readonly name: string;
  readonly content: string;
}

export interface CodegenReport {
  targetId?: string;
  definitionId?: string;
  partition?: string;
  entryPoints?: string[];
  generatedFiles?: string[];
  multiRate?: boolean;
  basePeriod?: number;
  lcm?: number;
  warnings?: string[];
  [key: string]: unknown;
}

export interface CodegenState {
  readonly status: CodegenStatus;
  readonly semanticHash?: string;
  readonly files: readonly CodegenFile[];
  readonly activeFile: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly report?: CodegenReport;
  readonly invariantIssues: readonly string[];
  readonly skipped: boolean;
  readonly error?: string;
}

export interface CodegenJobPayload {
  ok: boolean;
  skipped?: boolean;
  files?: readonly CodegenFile[];
  diagnostics?: readonly Diagnostic[];
  report?: CodegenReport;
  invariantIssues?: readonly string[];
  error?: string;
  semanticHash?: string;
}

export interface CodegenStore {
  getState(): CodegenState;
  subscribe(listener: () => void): () => void;
  setActiveFile(name: string): void;
  setGenerating(hash: string): void;
  applyResult(payload: CodegenJobPayload): void;
  setError(message: string, diagnostics?: readonly Diagnostic[]): void;
  /** 语义哈希变化时作废旧结果，避免展示与当前模型不匹配的代码 */
  invalidate(hash: string): void;
  dispose(): void;
}

const INITIAL_STATE: CodegenState = {
  status: 'idle',
  files: [],
  activeFile: '',
  diagnostics: [],
  invariantIssues: [],
  skipped: false,
};

export function createCodegenStore(): CodegenStore {
  let state: CodegenState = INITIAL_STATE;
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const setState = (patch: Partial<CodegenState>): void => {
    const next: {
      status: CodegenStatus;
      semanticHash?: string;
      files: readonly CodegenFile[];
      activeFile: string;
      diagnostics: readonly Diagnostic[];
      report?: CodegenReport;
      invariantIssues: readonly string[];
      skipped: boolean;
      error?: string;
    } = { ...state, ...patch };
    if (next.error === undefined) delete next.error;
    if (next.report === undefined) delete next.report;
    if (next.semanticHash === undefined) delete next.semanticHash;
    state = next;
    emit();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setActiveFile(name) {
      if (state.activeFile === name) return;
      setState({ activeFile: name });
    },
    setGenerating(hash) {
      setState({
        status: 'generating',
        semanticHash: hash,
        files: [],
        activeFile: '',
        diagnostics: [],
        invariantIssues: [],
        skipped: false,
        error: undefined,
        report: undefined,
      });
    },
    applyResult(payload) {
      const files = [...(payload.files ?? [])].map((file) => ({
        name: file.name,
        content: file.content,
      }));
      setState({
        status: payload.ok ? 'success' : 'failed',
        semanticHash: payload.semanticHash ?? state.semanticHash,
        files,
        activeFile: files[0]?.name ?? '',
        diagnostics: [...(payload.diagnostics ?? [])],
        report: payload.report,
        invariantIssues: [...(payload.invariantIssues ?? [])],
        skipped: payload.skipped === true,
        error: payload.error,
      });
    },
    setError(message, diagnostics = []) {
      setState({
        status: 'failed',
        diagnostics: [...diagnostics],
        error: message,
      });
    },
    invalidate(hash) {
      if (state.status === 'generating') return;
      if (state.status === 'idle' && state.semanticHash === hash) return;
      setState({ ...INITIAL_STATE, semanticHash: hash });
    },
    dispose() {
      listeners.clear();
    },
  };
}

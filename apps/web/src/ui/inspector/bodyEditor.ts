/**
 * 受限函数体轻量文本编辑器（原生 textarea）。
 *
 * 每次修改：① 发 set-function-body Command（target=both，params.body + view 自动扩高）；② 请求后端权威编译诊断并回显。
 * 前端不解析函数体、不判断语法/类型、不生成诊断；诊断完全来自 DiagnosticSource。
 */
import type { CharacterRange, Diagnostic } from '@ode/contracts';
import type { CommandSink, DiagnosticSource } from './types';

export interface BodyEditorOptions {
  blockId: string;
  body: string;
  dispatch: CommandSink;
  diagnostics?: DiagnosticSource;
  onDiagnostics?: (diagnostics: readonly Diagnostic[], body: string) => void;
  document?: Document;
  /** 函数体语言（缺省 python-subset），仅用于诊断请求与 label 文案 */
  language?: string;
}

export interface BodyEditor {
  readonly element: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  readonly highlight: HTMLElement;
  getBody(): string;
  /** 外部 store 回写，不触发 Command 与后端请求 */
  setBody(body: string): void;
  /** 更新语言（仅影响诊断请求参数与 label 文案） */
  setLanguage(language?: string): void;
  /** 诊断 offset 字符区间高亮（含 textarea 选区） */
  highlightRange(range?: CharacterRange): void;
  dispose(): void;
}

function labelForLanguage(language?: string): string {
  return language === 'odepy'
    ? 'ODEPy 函数定义 (params.body)'
    : 'Python 函数定义 (params.body)';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function createBodyEditor(options: BodyEditorOptions): BodyEditor {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createBodyEditor requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'body-editor');
  element.setAttribute('data-block-id', options.blockId);

  let language = options.language;
  const label = doc.createElement('label');
  label.textContent = labelForLanguage(language);
  const textarea = doc.createElement('textarea');
  textarea.value = options.body;
  textarea.setAttribute('data-testid', 'body-input');
  textarea.setAttribute('name', 'body');
  label.appendChild(textarea);
  element.appendChild(label);

  const highlight = doc.createElement('div');
  highlight.setAttribute('data-testid', 'body-offset');
  element.appendChild(highlight);

  let requestSeq = 0;
  let disposed = false;

  /** 只回显最新一次请求的后端权威结果，避免异步乱序覆盖 */
  const requestDiagnostics = (body: string): void => {
    if (!options.diagnostics) return;
    const seq = ++requestSeq;
    void Promise.resolve(
      options.diagnostics.compile({
        blockId: options.blockId,
        body,
        ...(language !== undefined ? { language } : {}),
      }),
    ).then(
      (result) => {
        if (disposed || seq !== requestSeq) return;
        options.onDiagnostics?.(result, body);
      },
    );
  };

  const onInput = (): void => {
    const body = textarea.value;
    options.dispatch({
      kind: 'set-function-body',
      target: 'both',
      payload: { blockId: options.blockId, body },
    });
    requestDiagnostics(body);
  };
  textarea.addEventListener('input', onInput);

  return {
    element,
    textarea,
    highlight,
    getBody: () => textarea.value,
    setBody(body) {
      if (textarea.value === body) return;
      const start = textarea.selectionStart ?? body.length;
      const end = textarea.selectionEnd ?? start;
      textarea.value = body;
      const nextStart = clamp(start, 0, body.length);
      const nextEnd = clamp(end, nextStart, body.length);
      try {
        textarea.setSelectionRange(nextStart, nextEnd);
      } catch {
        // 某些环境不支持 selection API；值已同步即可
      }
    },
    setLanguage(next) {
      language = next;
      label.textContent = labelForLanguage(language);
    },
    highlightRange(range) {
      highlight.replaceChildren();
      if (!range) {
        highlight.removeAttribute('data-offset');
        return;
      }
      const text = textarea.value;
      const start = clamp(Math.trunc(range.start), 0, text.length);
      const end = clamp(Math.trunc(range.end), start, text.length);
      textarea.setSelectionRange(start, end);
      highlight.setAttribute('data-offset', `${start}:${end}`);
      highlight.appendChild(doc.createTextNode(text.slice(0, start)));
      const mark = doc.createElement('mark');
      mark.setAttribute('data-testid', 'body-offset-highlight');
      mark.textContent = text.slice(start, end);
      highlight.appendChild(mark);
      highlight.appendChild(doc.createTextNode(text.slice(end)));
    },
    dispose() {
      disposed = true;
      textarea.removeEventListener('input', onInput);
      element.replaceChildren();
    },
  };
}

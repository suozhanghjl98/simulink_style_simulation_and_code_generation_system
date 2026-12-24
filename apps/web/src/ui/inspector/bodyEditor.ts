/**
 * 受限函数体轻量代码编辑器（原生 textarea + 行号栏）。
 *
 * 每次修改：① 发 set-function-body Command（target=both，params.body + view 自动扩高）；② 请求后端权威编译诊断并回显。
 * 前端不解析函数体、不判断语法/类型、不生成诊断；诊断完全来自 DiagnosticSource。
 * 「语法检查」按钮同样委托后端权威检查接口；「外部脚本文件」模式只负责文件内容载入，
 * 载入结果仍写入 params.body，保持模型文档自包含与引擎/代码生成口径不变。
 */
import type { CharacterRange, Diagnostic } from '@ode/contracts';
import type { CommandSink, DiagnosticSource, SyntaxCheckResult } from './types';

export interface BodyEditorOptions {
  blockId: string;
  body: string;
  dispatch: CommandSink;
  diagnostics?: DiagnosticSource;
  onDiagnostics?: (diagnostics: readonly Diagnostic[], body: string) => void;
  document?: Document;
  /** 函数体语言（缺省 python-subset），仅用于诊断请求与 label 文案 */
  language?: string;
  /** 函数定义来源：inline（缺省）| file */
  bodySource?: string;
  /** 外部脚本文件路径 */
  scriptFile?: string;
  /** 来源下拉切换回调（由外部写语义） */
  onBodySourceChange?: (source: 'inline' | 'file') => void;
  /** 外部脚本文件路径变更回调（由外部写语义） */
  onScriptFileChange?: (path: string) => void;
  /** 从服务端工作区路径载入脚本内容，并回传解析后的相对路径 */
  loadScriptFile?: (path: string) => Promise<{ path: string; content: string }>;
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
  /** 外部回写函数定义来源（inline | file），同值 no-op */
  setSource(source?: string): void;
  /** 外部回写外部脚本文件路径，同值 no-op */
  setScriptFile(path?: string): void;
  /** 执行语法检查并回显结果 */
  checkSyntax(): Promise<SyntaxCheckResult>;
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

function normalizeSource(source?: string): 'inline' | 'file' {
  return source === 'file' ? 'file' : 'inline';
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

export function createBodyEditor(options: BodyEditorOptions): BodyEditor {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createBodyEditor requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'body-editor');
  element.setAttribute('data-block-id', options.blockId);

  const head = doc.createElement('div');
  head.className = 'body-editor-head';
  const label = doc.createElement('label');
  label.className = 'body-editor-label';
  label.textContent = labelForLanguage(options.language);
  head.appendChild(label);

  const actions = doc.createElement('div');
  actions.className = 'body-editor-actions';
  const sourceSelect = doc.createElement('select');
  sourceSelect.setAttribute('data-testid', 'body-source-select');
  sourceSelect.setAttribute('name', 'bodySource');
  sourceSelect.title = '函数定义来源';
  for (const [value, text] of [
    ['inline', '内联函数定义'],
    ['file', '外部脚本文件'],
  ] as const) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = text;
    sourceSelect.appendChild(option);
  }
  actions.appendChild(sourceSelect);

  const checkButton = doc.createElement('button');
  checkButton.type = 'button';
  checkButton.className = 'body-editor-check';
  checkButton.setAttribute('data-testid', 'body-syntax-check');
  checkButton.textContent = '语法检查';
  actions.appendChild(checkButton);
  head.appendChild(actions);
  element.appendChild(head);

  const fileRow = doc.createElement('div');
  fileRow.className = 'body-file-row';
  fileRow.setAttribute('data-testid', 'body-file-row');
  const fileInput = doc.createElement('input');
  fileInput.type = 'text';
  fileInput.setAttribute('data-testid', 'body-script-file');
  fileInput.setAttribute('name', 'scriptFile');
  fileInput.placeholder = '工作区内文件路径，如 funcs/pi.py';
  fileInput.value = options.scriptFile ?? '';
  fileRow.appendChild(fileInput);

  const pickButton = doc.createElement('button');
  pickButton.type = 'button';
  pickButton.className = 'body-editor-check';
  pickButton.setAttribute('data-testid', 'body-script-pick');
  pickButton.textContent = '选择文件';
  fileRow.appendChild(pickButton);

  const loadButton = doc.createElement('button');
  loadButton.type = 'button';
  loadButton.className = 'body-editor-check';
  loadButton.setAttribute('data-testid', 'body-script-load');
  loadButton.textContent = '从路径载入';
  fileRow.appendChild(loadButton);

  const nativeFileInput = doc.createElement('input');
  nativeFileInput.type = 'file';
  nativeFileInput.accept = '.py,.txt';
  nativeFileInput.hidden = true;
  nativeFileInput.setAttribute('data-testid', 'body-script-file-input');
  fileRow.appendChild(nativeFileInput);
  element.appendChild(fileRow);

  const status = doc.createElement('div');
  status.className = 'body-syntax-status';
  status.setAttribute('data-testid', 'body-syntax-status');
  status.hidden = true;
  element.appendChild(status);

  const codeWrap = doc.createElement('div');
  codeWrap.className = 'body-code-wrap';
  const gutter = doc.createElement('div');
  gutter.className = 'body-line-numbers';
  gutter.setAttribute('data-testid', 'body-line-numbers');
  gutter.setAttribute('aria-hidden', 'true');
  const gutterInner = doc.createElement('div');
  gutterInner.className = 'body-line-numbers-inner';
  gutter.appendChild(gutterInner);
  codeWrap.appendChild(gutter);

  // 与 textarea 同宽同字体的隐藏镜像，用于测量自动换行后每个逻辑行占据的视觉高度
  const measure = doc.createElement('div');
  measure.className = 'body-line-measure';
  measure.setAttribute('aria-hidden', 'true');
  codeWrap.appendChild(measure);

  const textarea = doc.createElement('textarea');
  textarea.value = options.body;
  textarea.setAttribute('data-testid', 'body-input');
  textarea.setAttribute('name', 'body');
  textarea.setAttribute('spellcheck', 'false');
  textarea.setAttribute('wrap', 'soft');
  codeWrap.appendChild(textarea);
  element.appendChild(codeWrap);

  const highlight = doc.createElement('div');
  highlight.setAttribute('data-testid', 'body-offset');
  element.appendChild(highlight);

  let language = options.language;
  let source = normalizeSource(options.bodySource);
  let lineCount = 0;
  let requestSeq = 0;
  let disposed = false;

  /** 行号按逻辑行编号（1..N，不随软换行增加）；行高按镜像测得的实际视觉行数分配 */
  const renderLineNumbers = (): void => {
    const lines = textarea.value.split('\n');
    const count = Math.max(1, lines.length);
    measure.replaceChildren();
    const heights: number[] = [];
    for (const line of lines) {
      const probe = doc.createElement('div');
      probe.textContent = line.length > 0 ? line : '\u200b';
      measure.appendChild(probe);
      heights.push(Math.max(18, Math.round(probe.offsetHeight || 18)));
    }
    if (count !== lineCount) {
      lineCount = count;
      const fragment = doc.createDocumentFragment();
      for (let i = 0; i < count; i += 1) {
        const row = doc.createElement('div');
        row.textContent = String(i + 1);
        row.style.height = `${heights[i] ?? 18}px`;
        fragment.appendChild(row);
      }
      gutterInner.replaceChildren(fragment);
    } else {
      const rows = gutterInner.children;
      for (let i = 0; i < count; i += 1) {
        (rows[i] as HTMLElement | undefined)?.style.setProperty('height', `${heights[i] ?? 18}px`);
      }
    }
    gutterInner.style.transform = `translateY(${-textarea.scrollTop}px)`;
  };

  const applySource = (next: 'inline' | 'file'): void => {
    source = next;
    sourceSelect.value = next;
    fileRow.hidden = next !== 'file';
    textarea.readOnly = next === 'file';
    textarea.setAttribute('aria-readonly', next === 'file' ? 'true' : 'false');
  };
  applySource(source);
  renderLineNumbers();

  // 检查器拖宽或容器尺寸变化会改变软换行位置，需重算行号行高
  const lineResizeObserver =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver(() => {
          if (!disposed) renderLineNumbers();
        });
  lineResizeObserver?.observe(textarea);

  const applyHighlightRange = (range?: CharacterRange): void => {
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
  };

  const showStatus = (
    text: string,
    kind: 'ok' | 'error' | 'pending' | 'unavailable',
    diagnostics: readonly Diagnostic[] = [],
  ): void => {
    status.hidden = false;
    status.setAttribute('data-status', kind);
    status.replaceChildren();
    status.appendChild(doc.createTextNode(text));
    for (const diagnostic of diagnostics) {
      const item = doc.createElement('button');
      item.type = 'button';
      item.className = 'body-syntax-status-item';
      item.setAttribute('data-testid', 'body-syntax-status-item');
      item.textContent = `[${diagnostic.code}] ${diagnostic.message}`;
      item.addEventListener('click', () => {
        if (diagnostic.offset) applyHighlightRange(diagnostic.offset);
      });
      status.appendChild(item);
    }
  };

  /** 只回显最新一次请求的后端权威结果，避免异步乱序覆盖 */
  const requestDiagnostics = (body: string): void => {
    if (!options.diagnostics?.compile) return;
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
    renderLineNumbers();
    const body = textarea.value;
    options.dispatch({
      kind: 'set-function-body',
      target: 'both',
      payload: { blockId: options.blockId, body },
    });
    requestDiagnostics(body);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (textarea.readOnly || textarea.disabled) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    textarea.value = `${textarea.value.slice(0, start)}    ${textarea.value.slice(end)}`;
    const caret = start + 4;
    try {
      textarea.setSelectionRange(caret, caret);
    } catch {
      // 某些环境不支持 selection API；值已同步即可
    }
    onInput();
  };

  const onScroll = (): void => {
    gutterInner.style.transform = `translateY(${-textarea.scrollTop}px)`;
  };

  const onSourceSelectChange = (): void => {
    const next = normalizeSource(sourceSelect.value);
    if (next === source) return;
    applySource(next);
    options.onBodySourceChange?.(next);
  };

  const applyLoadedBody = (content: string): void => {
    textarea.value = content;
    const caret = content.length;
    try {
      textarea.setSelectionRange(caret, caret);
    } catch {
      // 忽略 selection API 不支持的环境
    }
    onInput();
  };

  const syncScriptFilePath = (nextPath: string): void => {
    if (fileInput.value === nextPath) return;
    fileInput.value = nextPath;
    options.onScriptFileChange?.(nextPath);
  };

  const onFileInputChange = (): void => {
    const file = nativeFileInput.files?.[0];
    nativeFileInput.value = '';
    if (!file) return;
    void Promise.resolve(readFileText(file)).then(
      async (content) => {
        if (disposed) return;
        // 浏览器 File API 不暴露目录，尝试由服务端按裸文件名找回工作区相对路径
        let path = file.name;
        if (options.loadScriptFile) {
          try {
            const resolved = await options.loadScriptFile(file.name);
            if (disposed) return;
            path = resolved.path || file.name;
          } catch {
            // 本地文件不在工作区可解析范围内，保留文件名（内容已直接载入）
          }
        }
        if (disposed) return;
        syncScriptFilePath(path);
        applyLoadedBody(content);
        showStatus(`已载入 ${path}`, 'ok');
      },
      (error: unknown) => {
        if (disposed) return;
        showStatus(`读取文件失败：${error instanceof Error ? error.message : String(error)}`, 'error');
      },
    );
  };

  const onLoadButtonClick = (): void => {
    const path = fileInput.value.trim();
    if (!path) {
      showStatus('请先填写文件路径或选择本地文件', 'error');
      return;
    }
    if (!options.loadScriptFile) {
      showStatus('当前环境不支持从服务端路径载入，请使用「选择文件」', 'unavailable');
      return;
    }
    showStatus(`正在载入 ${path} ...`, 'pending');
    void Promise.resolve(options.loadScriptFile(path)).then(
      (result) => {
        if (disposed) return;
        syncScriptFilePath(result.path || path);
        applyLoadedBody(result.content);
        showStatus(`已载入 ${result.path || path}`, 'ok');
      },
      (error: unknown) => {
        if (disposed) return;
        showStatus(`载入失败：${error instanceof Error ? error.message : String(error)}`, 'error');
      },
    );
  };

  const checkSyntax = async (): Promise<SyntaxCheckResult> => {
    const checker = options.diagnostics?.checkSyntax;
    if (!checker) {
      const result: SyntaxCheckResult = { ok: false, diagnostics: [] };
      showStatus('语法检查不可用（缺少权威检查服务）', 'unavailable');
      return result;
    }
    const body = textarea.value;
    checkButton.disabled = true;
    showStatus('正在检查语法...', 'pending');
    try {
      const result = await checker({
        body,
        ...(language !== undefined ? { language } : {}),
      });
      if (disposed || body !== textarea.value) return result;
      const errors = result.diagnostics.filter((item) => item.severity === 'error');
      if (result.ok && errors.length === 0) {
        showStatus('语法正确', 'ok');
      } else {
        showStatus(`语法错误：${Math.max(1, errors.length)} 项`, 'error', result.diagnostics);
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showStatus(`语法检查失败：${message}`, 'error');
      return { ok: false, diagnostics: [] };
    } finally {
      checkButton.disabled = false;
    }
  };

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keydown', onKeyDown);
  textarea.addEventListener('scroll', onScroll);
  sourceSelect.addEventListener('change', onSourceSelectChange);
  fileInput.addEventListener('input', () => options.onScriptFileChange?.(fileInput.value));
  pickButton.addEventListener('click', () => nativeFileInput.click());
  nativeFileInput.addEventListener('change', onFileInputChange);
  loadButton.addEventListener('click', onLoadButtonClick);
  checkButton.addEventListener('click', () => void checkSyntax());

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
      renderLineNumbers();
    },
    setLanguage(next) {
      language = next;
      label.textContent = labelForLanguage(language);
    },
    setSource(next) {
      const normalized = normalizeSource(next);
      if (normalized === source) return;
      applySource(normalized);
    },
    setScriptFile(path) {
      const next = path ?? '';
      if (fileInput.value === next) return;
      fileInput.value = next;
    },
    checkSyntax,
    highlightRange: applyHighlightRange,
    dispose() {
      disposed = true;
      lineResizeObserver?.disconnect();
      textarea.removeEventListener('input', onInput);
      textarea.removeEventListener('keydown', onKeyDown);
      textarea.removeEventListener('scroll', onScroll);
      sourceSelect.removeEventListener('change', onSourceSelectChange);
      nativeFileInput.removeEventListener('change', onFileInputChange);
      loadButton.removeEventListener('click', onLoadButtonClick);
      element.replaceChildren();
    },
  };
}

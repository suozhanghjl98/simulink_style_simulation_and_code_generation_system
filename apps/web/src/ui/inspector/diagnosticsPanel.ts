/**
 * 诊断列表：只回显后端权威诊断（mock 数据 / 后端结果），不做本地推导。
 * 点击条目交给 focusDiagnostic 走 EditorAdapter 定位并高亮。
 */
import type { Diagnostic } from '@ode/contracts';

export interface DiagnosticsPanelOptions {
  onSelect?: (diagnostic: Diagnostic) => void;
  document?: Document;
}

export interface DiagnosticsPanel {
  readonly element: HTMLElement;
  readonly list: HTMLElement;
  setDiagnostics(diagnostics: readonly Diagnostic[]): void;
  getDiagnostics(): readonly Diagnostic[];
  select(index: number): Diagnostic | undefined;
  active(): Diagnostic | undefined;
  dispose(): void;
}

export function createDiagnosticsPanel(
  options: DiagnosticsPanelOptions = {},
): DiagnosticsPanel {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createDiagnosticsPanel requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'diagnostics-panel');
  const list = doc.createElement('ul');
  list.setAttribute('data-testid', 'diagnostics-list');
  element.appendChild(list);

  let diagnostics: readonly Diagnostic[] = [];
  let activeIndex = -1;

  const render = (): void => {
    list.replaceChildren();
    diagnostics.forEach((diagnostic, index) => {
      const item = doc.createElement('li');
      item.setAttribute('data-testid', 'diagnostic-item');
      item.setAttribute('data-code', diagnostic.code);
      item.setAttribute('data-severity', diagnostic.severity);
      item.setAttribute('data-path', diagnostic.path);
      if (diagnostic.origin?.blockId) {
        item.setAttribute('data-node-id', diagnostic.origin.blockId);
      }
      if (diagnostic.origin?.port) item.setAttribute('data-port', diagnostic.origin.port);
      if (diagnostic.offset) {
        item.setAttribute('data-offset', `${diagnostic.offset.start}:${diagnostic.offset.end}`);
      }
      if (index === activeIndex) item.setAttribute('data-active', 'true');
      const code = doc.createElement('span');
      code.className = 'diagnostic-code';
      code.textContent = diagnostic.code;
      const message = doc.createElement('span');
      message.className = 'diagnostic-message';
      message.textContent = diagnostic.message;
      item.append(code, message);
      item.addEventListener('click', () => {
        activeIndex = index;
        render();
        options.onSelect?.(diagnostic);
      });
      list.appendChild(item);
    });
  };

  return {
    element,
    list,
    setDiagnostics(next) {
      diagnostics = [...next];
      activeIndex = -1;
      render();
    },
    getDiagnostics: () => diagnostics,
    select(index) {
      const diagnostic = diagnostics[index];
      if (!diagnostic) return undefined;
      activeIndex = index;
      render();
      options.onSelect?.(diagnostic);
      return diagnostic;
    },
    active: () => diagnostics[activeIndex],
    dispose() {
      diagnostics = [];
      list.replaceChildren();
    },
  };
}

/**
 * T20 检查器组合入口：Schema 驱动参数面板 + 受限函数体编辑器 + 诊断列表。
 *
 * 依赖关系全部由注入提供：EditorAdapter（定位 mock）、CommandSink（store mock）、
 * DiagnosticSource（后端权威诊断 mock）；不 import 同批其它卡的任何实现。
 */
import type { Diagnostic } from '@ode/contracts';
import { createBodyEditor, type BodyEditor } from './bodyEditor';
import { createDiagnosticsPanel, type DiagnosticsPanel } from './diagnosticsPanel';
import { focusDiagnostic, type DiagnosticLocation } from './diagnosticLocator';
import { createParamPanel, type ParamPanel } from './paramPanel';
import type { InspectorOptions } from './types';

export * from './appearance';
export * from './bodyEditor';
export * from './diagnosticLocator';
export * from './diagnosticsPanel';
export * from './paramPanel';
export * from './types';

export interface Inspector {
  readonly element: HTMLElement;
  readonly paramPanel: ParamPanel;
  readonly diagnosticsPanel: DiagnosticsPanel;
  readonly bodyEditor?: BodyEditor;
  /** 后端权威编译诊断回显入口 */
  showDiagnostics(diagnostics: readonly Diagnostic[]): void;
  /** 诊断列表点击后的统一定位（含 offset 字符区间高亮） */
  focus(diagnostic: Diagnostic): DiagnosticLocation;
  dispose(): void;
}

export function createInspector(options: InspectorOptions): Inspector {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createInspector requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'inspector');
  element.setAttribute('data-block-id', options.blockId);

  const paramPanel = createParamPanel({
    spec: options.spec,
    blockId: options.blockId,
    params: options.params,
    dispatch: options.dispatch,
    ...(options.uiSchema ? { uiSchema: options.uiSchema } : {}),
    document: doc,
  });
  element.appendChild(paramPanel.element);

  let bodyEditor: BodyEditor | undefined;
  const properties = options.spec.params.properties ?? {};
  if (Object.prototype.hasOwnProperty.call(properties, 'body')) {
    const body = typeof options.params.body === 'string' ? options.params.body : '';
    bodyEditor = createBodyEditor({
      blockId: options.blockId,
      body,
      dispatch: options.dispatch,
      ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
      onDiagnostics: (diagnostics) => diagnosticsPanel.setDiagnostics(diagnostics),
      document: doc,
    });
    element.appendChild(bodyEditor.element);
  }

  const diagnosticsPanel = createDiagnosticsPanel({
    document: doc,
    onSelect: (diagnostic) => {
      focusDiagnostic(diagnostic, {
        adapter: options.adapter,
        paramPanel,
        ...(bodyEditor ? { bodyEditor } : {}),
      });
    },
  });
  element.appendChild(diagnosticsPanel.element);

  return {
    element,
    paramPanel,
    diagnosticsPanel,
    ...(bodyEditor ? { bodyEditor } : {}),
    showDiagnostics(diagnostics) {
      diagnosticsPanel.setDiagnostics(diagnostics);
    },
    focus(diagnostic) {
      return focusDiagnostic(diagnostic, {
        adapter: options.adapter,
        paramPanel,
        ...(bodyEditor ? { bodyEditor } : {}),
      });
    },
    dispose() {
      paramPanel.dispose();
      bodyEditor?.dispose();
      diagnosticsPanel.dispose();
      element.replaceChildren();
    },
  };
}

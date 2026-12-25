/**
 * T20 检查器组合入口：身份/显示名称 + Schema 驱动参数面板 + 受限函数体编辑器 + 诊断列表。
 *
 * 依赖关系全部由注入提供：EditorAdapter（定位 mock）、CommandSink（store mock）、
 * DiagnosticSource（后端权威诊断 mock）；不 import 同批其它卡的任何实现。
 */
import type { Diagnostic, NodeAppearance } from '@ode/contracts';
import { createBodyEditor, type BodyEditor } from './bodyEditor';
import { createDiagnosticsPanel, type DiagnosticsPanel } from './diagnosticsPanel';
import { focusDiagnostic, type DiagnosticLocation } from './diagnosticLocator';
import { createParamPanel, sameParams, type ParamPanel } from './paramPanel';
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
  /** 外部 store 回写参数（含 body）时同步表单与函数体编辑器；同值 no-op，不重建/不失焦 */
  setParams(params: Record<string, unknown>): void;
  /** 外部回写显示名称到标签输入框；同值 no-op */
  setLabel(label: string): void;
  /** 外部回写端口标签可见性开关；同值 no-op */
  setPortLabelsVisible(visible: boolean): void;
  /** 外部回写模块外观自定义颜色（撤销/重做或切换模块）；同值 no-op */
  setAppearance(appearance: NodeAppearance | undefined): void;
  /** 在「外观」折叠区之前插入模块专属设置，保证外观始终位于检查器最末 */
  appendBeforeAppearance(node: HTMLElement): void;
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

  // 只读身份信息：块 ID 与类型（来自注入的 spec，不做语义改写）
  const identity = doc.createElement('div');
  identity.setAttribute('data-testid', 'block-identity');
  identity.textContent = `块 ID：${options.blockId} · 类型：${options.spec.displayName ?? options.spec.id}`;
  element.appendChild(identity);

  // 显示名称：仅在外部提供 onLabelChange 时显示，输入事件只回调，不自行写语义
  let labelInput: HTMLInputElement | undefined;
  if (options.onLabelChange) {
    const onLabelChange = options.onLabelChange;
    const labelField = doc.createElement('label');
    labelField.setAttribute('data-testid', 'block-label');
    labelField.textContent = '显示名称';
    const input = doc.createElement('input');
    input.type = 'text';
    input.setAttribute('data-testid', 'block-label-input');
    input.setAttribute('name', 'label');
    input.placeholder = options.blockId;
    input.value = options.label ?? '';
    input.addEventListener('input', () => {
      onLabelChange(input.value);
    });
    labelField.appendChild(input);
    element.appendChild(labelField);
    labelInput = input;
  }

  // 输入/输出端口名文字开关：只回调外部写入 view，不自行改语义
  let portLabelsInput: HTMLInputElement | undefined;
  if (options.onPortLabelsChange) {
    const onPortLabelsChange = options.onPortLabelsChange;
    const portLabelsField = doc.createElement('label');
    portLabelsField.setAttribute('data-testid', 'block-port-labels');
    portLabelsField.textContent = '显示输入/输出标签';
    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('data-testid', 'block-port-labels-input');
    input.setAttribute('name', 'portLabelsVisible');
    input.checked = options.portLabelsVisible ?? false;
    input.addEventListener('change', () => {
      onPortLabelsChange(input.checked);
    });
    portLabelsField.appendChild(input);
    element.appendChild(portLabelsField);
    portLabelsInput = input;
  }

  // 模块外观颜色设置：只回调外部写入 view，不自行改语义；
  // 位于检查器最底部，用 <details> 默认折叠（无 open 属性），避免占用首屏空间
  let appearanceSection: HTMLDetailsElement | undefined;
  type AppearanceKey = 'background' | 'border' | 'text';
  const appearanceFields: ReadonlyArray<{ key: AppearanceKey; label: string; testId: string }> = [
    { key: 'background', label: '填充色', testId: 'block-appearance-background' },
    { key: 'border', label: '边框色', testId: 'block-appearance-border' },
    { key: 'text', label: '文字色', testId: 'block-appearance-text' },
  ];
  const cloneAppearance = (value: NodeAppearance | undefined): NodeAppearance => ({
    ...(typeof value?.background === 'string' ? { background: value.background } : {}),
    ...(typeof value?.border === 'string' ? { border: value.border } : {}),
    ...(typeof value?.text === 'string' ? { text: value.text } : {}),
  });
  const hasAppearance = (value: NodeAppearance): boolean =>
    value.background !== undefined || value.border !== undefined || value.text !== undefined;
  const defaultAppearanceColor = (key: AppearanceKey): string => {
    const value = options.defaultAppearance?.[key];
    return typeof value === 'string' && value.length > 0 ? value : '#ffffff';
  };
  let currentAppearance: NodeAppearance = cloneAppearance(options.appearance);
  const appearanceInputs: Partial<Record<AppearanceKey, HTMLInputElement>> = {};
  let resetAppearanceButton: HTMLButtonElement | undefined;
  const syncAppearanceInputs = (): void => {
    for (const field of appearanceFields) {
      const input = appearanceInputs[field.key];
      if (!input) continue;
      const next = currentAppearance[field.key] ?? defaultAppearanceColor(field.key);
      if (input.value !== next) input.value = next;
    }
    if (resetAppearanceButton) resetAppearanceButton.disabled = !hasAppearance(currentAppearance);
  };
  if (options.onAppearanceChange) {
    const onAppearanceChange = options.onAppearanceChange;
    const section = doc.createElement('details');
    section.setAttribute('data-testid', 'block-appearance');
    section.className = 'inspector-appearance';
    const title = doc.createElement('summary');
    title.className = 'inspector-appearance-title';
    title.textContent = '外观';
    section.appendChild(title);
    const row = doc.createElement('div');
    row.className = 'inspector-appearance-row';
    for (const field of appearanceFields) {
      const label = doc.createElement('label');
      label.className = 'inspector-appearance-field';
      label.textContent = field.label;
      const input = doc.createElement('input');
      input.type = 'color';
      input.setAttribute('data-testid', field.testId);
      input.setAttribute('name', `appearance-${field.key}`);
      input.value = currentAppearance[field.key] ?? defaultAppearanceColor(field.key);
      input.addEventListener('change', () => {
        const next: NodeAppearance = { ...currentAppearance };
        const value = input.value.toLowerCase();
        if (value === defaultAppearanceColor(field.key).toLowerCase()) {
          delete next[field.key];
        } else {
          next[field.key] = value;
        }
        currentAppearance = hasAppearance(next) ? next : {};
        syncAppearanceInputs();
        onAppearanceChange(hasAppearance(currentAppearance) ? { ...currentAppearance } : undefined);
      });
      label.appendChild(input);
      row.appendChild(label);
      appearanceInputs[field.key] = input;
    }
    section.appendChild(row);
    const reset = doc.createElement('button');
    reset.type = 'button';
    reset.className = 'inspector-appearance-reset';
    reset.setAttribute('data-testid', 'block-appearance-reset');
    reset.textContent = '恢复默认';
    reset.addEventListener('click', () => {
      currentAppearance = {};
      syncAppearanceInputs();
      onAppearanceChange(undefined);
    });
    section.appendChild(reset);
    resetAppearanceButton = reset;
    syncAppearanceInputs();
    appearanceSection = section;
  }

  const paramPanel = createParamPanel({
    spec: options.spec,
    blockId: options.blockId,
    params: options.params,
    dispatch: options.dispatch,
    ...(options.uiSchema ? { uiSchema: options.uiSchema } : {}),
    ...(options.commitOnBlurFields ? { commitOnBlurFields: options.commitOnBlurFields } : {}),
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
        ...(typeof options.params.language === 'string'
          ? { language: options.params.language }
          : {}),
        dispatch: options.dispatch,
      ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
      onDiagnostics: (diagnostics) => diagnosticsPanel.setDiagnostics(diagnostics),
      bodySource: typeof options.params.bodySource === 'string' ? options.params.bodySource : undefined,
      scriptFile: typeof options.params.scriptFile === 'string' ? options.params.scriptFile : undefined,
      onBodySourceChange: (source) => {
        options.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: options.blockId, params: { bodySource: source } },
        });
      },
      onScriptFileChange: (path) => {
        options.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: options.blockId, params: { scriptFile: path } },
        });
      },
      ...(options.loadScriptFile ? { loadScriptFile: options.loadScriptFile } : {}),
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

  // 外观设置位于检查器最下面（默认折叠）
  if (appearanceSection) element.appendChild(appearanceSection);

  // 上次同步成功的参数快照（用于 bodyEditor 同值 no-op）
  let lastParams: Record<string, unknown> = { ...options.params };

  return {
    element,
    paramPanel,
    diagnosticsPanel,
    ...(bodyEditor ? { bodyEditor } : {}),
    setParams(params) {
      if (sameParams(lastParams, params)) {
        // 自身 onChange 引起的 store 同值回写：不重渲染、不触碰焦点
        return;
      }
      lastParams = { ...params };
      paramPanel.setParams(params);
      if (bodyEditor) {
        const body = typeof params.body === 'string' ? params.body : '';
        if (bodyEditor.getBody() !== body) bodyEditor.setBody(body);
        bodyEditor.setSource(typeof params.bodySource === 'string' ? params.bodySource : 'inline');
        bodyEditor.setScriptFile(typeof params.scriptFile === 'string' ? params.scriptFile : '');
        bodyEditor.setLanguage(typeof params.language === 'string' ? params.language : undefined);
      }
    },
    setLabel(label) {
      if (!labelInput) return;
      if (labelInput.value === label) return;
      labelInput.value = label;
    },
    setPortLabelsVisible(visible) {
      if (!portLabelsInput) return;
      if (portLabelsInput.checked === visible) return;
      portLabelsInput.checked = visible;
    },
    setAppearance(appearance) {
      const next = cloneAppearance(appearance);
      const same =
        next.background === currentAppearance.background &&
        next.border === currentAppearance.border &&
        next.text === currentAppearance.text;
      if (same) return;
      currentAppearance = next;
      syncAppearanceInputs();
    },
    appendBeforeAppearance(node) {
      if (appearanceSection) element.insertBefore(node, appearanceSection);
      else element.appendChild(node);
    },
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

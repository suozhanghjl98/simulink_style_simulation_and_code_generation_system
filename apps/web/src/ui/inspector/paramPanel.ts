/**
 * 参数面板：rjsf 直接由 BlockSpec.params（draft-07 JSON Schema）生成表单。
 *
 * - schema 不做任何改写；uiSchema 仅用于外观（见 appearance.ts）。
 * - 每次表单变化只发一条纯语义 Command（target: "semantic"），payload 不含 view/几何。
 * - 参数合法性、函数体语法与类型诊断全部由后端权威结果提供，前端不推导。
 */
import type { BlockSpec, Command } from '@ode/contracts';
import Form from '@rjsf/core';
import type { IChangeEvent } from '@rjsf/core';
import type { RJSFSchema, UiSchema } from '@rjsf/utils';
import validator from '@rjsf/validator-ajv8';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { appearanceUiSchema, assertAppearanceOnlyUiSchema } from './appearance';
import type { CommandSink } from './types';

export interface ParamPanelOptions {
  spec: BlockSpec;
  blockId: string;
  params: Record<string, unknown>;
  dispatch: CommandSink;
  uiSchema?: UiSchema;
  document?: Document;
}

export interface ParamPanel {
  readonly element: HTMLElement;
  /** 与 BlockSpec.params 同一对象（未改写） */
  readonly schema: RJSFSchema;
  readonly uiSchema: UiSchema;
  /** 外部 store 回写时同步表单，不产生 Command */
  setParams(params: Record<string, unknown>): void;
  /** 诊断 JSON Pointer → 表单字段高亮 */
  highlightField(path: string): string | undefined;
  clearHighlight(): void;
  dispose(): void;
}

/** 从诊断的 JSON Pointer 中取出参数字段名；只做指针解析，不做语义推导 */
export function fieldFromDiagnosticPath(
  path: string,
  fieldNames: readonly string[],
): string | undefined {
  const tokens = path
    .replace(/^\//, '')
    .split('/')
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'))
    .filter((token) => token.length > 0);
  const paramsAt = tokens.lastIndexOf('params');
  const candidates = paramsAt >= 0 ? tokens.slice(paramsAt + 1) : tokens;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const token = candidates[i];
    if (fieldNames.includes(token)) return token;
  }
  return undefined;
}

export function createParamPanel(options: ParamPanelOptions): ParamPanel {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createParamPanel requires a DOM document');

  assertAppearanceOnlyUiSchema(options.uiSchema);
  const schema = options.spec.params as unknown as RJSFSchema;
  const uiSchema = options.uiSchema ?? appearanceUiSchema(options.spec);
  assertAppearanceOnlyUiSchema(uiSchema);

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'param-panel');
  element.setAttribute('data-block-id', options.blockId);
  const root: Root = createRoot(element);
  let current: Record<string, unknown> = { ...options.params };
  let version = 0;
  let disposed = false;

  const onChange = (event: IChangeEvent): void => {
    const next = (event.formData ?? {}) as Record<string, unknown>;
    current = next;
    // 纯语义 Command：不触碰 view，payload 只带 blockId 与 params
    const cmd: Command = {
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: options.blockId, params: { ...next } },
    };
    options.dispatch(cmd);
  };

  const render = (): void => {
    if (disposed) return;
    root.render(
      createElement(Form, {
        key: version,
        schema,
        uiSchema,
        validator,
        formData: current,
        onChange,
        noHtml5Validate: true,
        showErrorList: false,
      }),
    );
  };
  render();

  const fieldNames = Object.keys(options.spec.params.properties ?? {});
  const marked: HTMLElement[] = [];

  return {
    element,
    schema,
    uiSchema,
    setParams(params) {
      current = { ...params };
      version += 1;
      render();
    },
    highlightField(path) {
      const field = fieldFromDiagnosticPath(path, fieldNames);
      this.clearHighlight();
      if (field === undefined) return undefined;
      const controls = Array.from(element.querySelectorAll<HTMLElement>('[id], [name]'));
      const matched = controls.filter(
        (node) =>
          node.id === `root_${field}` ||
          node.getAttribute('name') === field ||
          node.id === `root_${field}_input`,
      );
      for (const node of matched) {
        node.setAttribute('data-diagnostic-highlight', 'true');
        marked.push(node);
      }
      element.setAttribute('data-highlight-field', field);
      return field;
    },
    clearHighlight() {
      for (const node of marked) node.removeAttribute('data-diagnostic-highlight');
      marked.length = 0;
      element.removeAttribute('data-highlight-field');
    },
    dispose() {
      disposed = true;
      root.unmount();
    },
  };
}

/**
 * 参数面板：rjsf 直接由 BlockSpec.params（draft-07 JSON Schema）生成表单。
 *
 * - schema 不做任何改写；uiSchema 仅用于外观（见 appearance.ts）。
 * - 每次表单变化只发一条纯语义 Command（target: "semantic"），payload 不含 view/几何。
 * - 参数合法性、函数体语法与类型诊断全部由后端权威结果提供，前端不推导。
 * - liveValidate 仅做字段级 Schema 回显；非法输入不提交 Command，也不回写 props 覆盖用户输入。
 */
import { inferArrayShape, type BlockSpec, type Command } from '@ode/contracts';
import Form from '@rjsf/core';
import type { IChangeEvent } from '@rjsf/core';
import type { RJSFSchema, UiSchema, WidgetProps } from '@rjsf/utils';
import validator from '@rjsf/validator-ajv8';
import { Fragment, createElement, useEffect, useRef, useState, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { appearanceUiSchema, assertAppearanceOnlyUiSchema } from './appearance';
import type { ArrayLiteralParseResult, CommandSink } from './types';

export interface ParamPanelOptions {
  spec: BlockSpec;
  blockId: string;
  params: Record<string, unknown>;
  dispatch: CommandSink;
  uiSchema?: UiSchema;
  document?: Document;
  /** 仅外观：指定在失焦/回车时才提交、输入过程中不派发 Command 的字段（字段名 → data-testid） */
  commitOnBlurFields?: Readonly<Record<string, string>>;
}

const COMMIT_ON_BLUR_WIDGET = 'inspector-commit-on-blur';

/**
 * 延迟提交文本框：输入过程只更新本地草稿，失焦/回车才向 rjsf 提交值；
 * Esc 或空值还原为权威值。用于 Goto.tag 这类需弹窗确认的字段，避免逐字符弹窗。
 */
function CommitOnBlurWidget(props: WidgetProps): ReactElement {
  const { id, value, disabled, readonly, placeholder, autofocus, options, onChange, onFocus } = props;
  const authoritative = typeof value === 'string' ? value : '';
  const [draft, setDraft] = useState(authoritative);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    setDraft(authoritative);
  }, [authoritative]);
  // 监听原生 blur（React 合成 onBlur 基于冒泡的 focusout，不响应直接派发的 blur）
  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    const handleBlur = (): void => {
      const trimmed = draft.trim();
      if (trimmed === '' || trimmed === authoritative) {
        setDraft(authoritative);
        return;
      }
      if (draft !== authoritative) onChange(draft);
    };
    node.addEventListener('blur', handleBlur);
    return () => node.removeEventListener('blur', handleBlur);
  }, [draft, authoritative, onChange]);
  return createElement('input', {
    id,
    ref: inputRef,
    type: 'text',
    name: props.htmlName || id,
    className: 'form-control',
    ...(typeof options.testId === 'string' ? { 'data-testid': options.testId } : {}),
    readOnly: readonly,
    disabled,
    autoFocus: autofocus,
    placeholder,
    value: draft,
    onChange: (event: { target: { value: string } }) => setDraft(event.target.value),
    onFocus: (event: { target: { value: string } }) => onFocus(id, event.target.value),
    onKeyDown: (event: { key: string; preventDefault(): void }) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        inputRef.current?.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setDraft(authoritative);
      }
    },
  });
}

const COMMIT_ON_BLUR_WIDGETS = { [COMMIT_ON_BLUR_WIDGET]: CommitOnBlurWidget };

const ARRAY_LITERAL_WIDGET = 'inspector-array-literal';
const ARRAY_LITERAL_FIELDS = ['x0', 'value'] as const;

/** 定长 JSON 数组字面值解析：仅一维/二维行主序有限数值，非法时给出表单提示 */
export function parseArrayLiteral(text: string): ArrayLiteralParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `JSON 数组字面量非法：${detail}` };
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: '请输入定长 JSON 数组字面量，如 [1,2,3] 或 [[1,0],[0,1]]' };
  }
  try {
    inferArrayShape(parsed);
  } catch (error) {
    return {
      ok: false,
      error: `数组字面量非法：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, value: parsed as number[] | number[][] };
}

function formatArrayLiteral(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value) || typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** 悬停显示由数组初值推导的 ShapeSpec（R19；只写 title，不改变视觉布局） */
function shapeTooltip(value: unknown): string {
  try {
    return `ShapeSpec: ${inferArrayShape(value)}（行主序 JSON 数组字面量）`;
  } catch {
    return '定长 JSON 数组字面量（行主序，一维/二维）';
  }
}

/**
 * 数组字面量文本框：输入过程只维护草稿与本地错误提示；
 * 仅当 JSON 合法且形状合规时向 rjsf 提交数组值，非法输入不派发 Command、不抛异常。
 */
function ArrayLiteralWidget(props: WidgetProps): ReactElement {
  const { id, value, disabled, readonly, placeholder, autofocus, options, onChange, onFocus } = props;
  const authoritative = formatArrayLiteral(value);
  const [draft, setDraft] = useState(authoritative);
  const [error, setError] = useState<string | undefined>(undefined);
  const lastEmitted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (authoritative !== lastEmitted.current) {
      setDraft(authoritative);
      setError(undefined);
    }
    lastEmitted.current = undefined;
  }, [authoritative]);
  const handleChange = (text: string): void => {
    setDraft(text);
    const parsed = parseArrayLiteral(text);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError(undefined);
    lastEmitted.current = JSON.stringify(parsed.value);
    onChange(parsed.value);
  };
  return createElement(
    Fragment,
    null,
    createElement('input', {
      id,
      type: 'text',
      name: props.htmlName || id,
      className: 'form-control',
      ...(typeof options.testId === 'string' ? { 'data-testid': options.testId } : {}),
      readOnly: readonly,
      disabled,
      autoFocus: autofocus,
      placeholder,
      title: shapeTooltip(value),
      value: draft,
      onChange: (event: { target: { value: string } }) => handleChange(event.target.value),
      onFocus: (event: { target: { value: string } }) => onFocus(id, event.target.value),
    }),
    error === undefined
      ? null
      : createElement(
          'div',
          { id: `${id}__error`, className: 'error-detail', role: 'alert', 'data-array-literal-error': 'true' },
          error,
        ),
  );
}

const ARRAY_LITERAL_WIDGETS = { [ARRAY_LITERAL_WIDGET]: ArrayLiteralWidget };

/** 仅给 x0 / value 的 oneOf 数组分支挂数组字面量控件，不改 Schema 与标量分支外观 */
function attachArrayLiteralWidgets(schema: RJSFSchema, uiSchema: UiSchema): void {
  const properties = schema.properties ?? {};
  for (const field of ARRAY_LITERAL_FIELDS) {
    const property = properties[field];
    if (!property || typeof property !== 'object' || Array.isArray(property)) continue;
    const fieldUi: Record<string, unknown> = {
      ...((uiSchema[field] as Record<string, unknown> | undefined) ?? {}),
    };
    const branches = property.oneOf ?? property.anyOf;
    if (Array.isArray(branches)) {
      const branchKey = property.oneOf ? 'oneOf' : 'anyOf';
      const existing = Array.isArray(fieldUi[branchKey])
        ? [...(fieldUi[branchKey] as Record<string, unknown>[])]
        : branches.map(() => ({}));
      branches.forEach((branch, index) => {
        if (branch && typeof branch === 'object' && !Array.isArray(branch) && branch.type === 'array') {
          existing[index] = {
            ...(existing[index] ?? {}),
            'ui:widget': ARRAY_LITERAL_WIDGET,
          };
        }
      });
      fieldUi[branchKey] = existing;
    } else if (property.type === 'array') {
      fieldUi['ui:widget'] = ARRAY_LITERAL_WIDGET;
    } else {
      continue;
    }
    uiSchema[field] = fieldUi;
  }
}

export interface ParamPanel {
  readonly element: HTMLElement;
  /** 与 BlockSpec.params 同一对象（未改写） */
  readonly schema: RJSFSchema;
  readonly uiSchema: UiSchema;
  /** 外部 store 回写时同步表单，不产生 Command；同值 no-op（不重渲染） */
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

/** 稳定序列化：对象键排序、忽略 undefined；用于参数同值判定（JSON 语义） */
function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' ? String(value) : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/** 参数是否同值（深度、与键顺序无关） */
export function sameParams(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function cloneParams(params: Record<string, unknown>): Record<string, unknown> {
  return { ...params };
}

/** uiSchema 是否把字段完全隐藏（如 Compute 的 body 交给专用函数体编辑器） */
function hiddenByUiSchema(ui: UiSchema | undefined): boolean {
  if (!ui || typeof ui !== 'object') return false;
  return ui['ui:widget'] === 'hidden' || ui['ui:field'] === 'hidden';
}

/** Schema 中是否存在至少一个可见的参数字段 */
function hasVisibleFields(schema: RJSFSchema, uiSchema: UiSchema): boolean {
  const properties = schema.properties ?? {};
  return Object.keys(properties).some((name) => !hiddenByUiSchema(uiSchema[name]));
}

export function createParamPanel(options: ParamPanelOptions): ParamPanel {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createParamPanel requires a DOM document');

  assertAppearanceOnlyUiSchema(options.uiSchema);
  const schema = options.spec.params as unknown as RJSFSchema;
  const uiSchema: UiSchema = { ...(options.uiSchema ?? appearanceUiSchema(options.spec)) };
  attachArrayLiteralWidgets(schema, uiSchema);
  const properties = options.spec.params.properties ?? {};
  for (const [field, testId] of Object.entries(options.commitOnBlurFields ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(properties, field)) continue;
    uiSchema[field] = {
      ...(uiSchema[field] as Record<string, unknown> | undefined),
      'ui:widget': COMMIT_ON_BLUR_WIDGET,
      'ui:options': { testId },
    };
  }
  assertAppearanceOnlyUiSchema(uiSchema);

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'param-panel');
  element.setAttribute('data-block-id', options.blockId);
  // 无可见参数字段时整体隐藏（如 Compute 的 body 在专用编辑器、无外部局部参数的 Subsystem），
  // 避免检查器出现只有「xxx 参数」标题的空参数框；DOM 仍保留供诊断字段高亮定位
  element.hidden = !hasVisibleFields(schema, uiSchema);
  const root: Root = createRoot(element);
  /** 最后一次被接受（合法）并同步到表单/外部的参数值 */
  let current: Record<string, unknown> = cloneParams(options.params);
  let disposed = false;
  /** 当前诊断高亮字段（供外部同步重渲染后保持，不破坏已有高亮） */
  let highlightedField: string | undefined;
  const marked: HTMLElement[] = [];
  /**
   * rjsf 在首次挂载/外部回写缺省字段时可能自动补默认值并触发 onChange；
   * 那不是用户编辑，绝不能落成 set-param Command（否则新加块多出一条历史并改动语义）。
   * 只有真实 input/change 事件（捕获阶段先于 React/rjsf 回调）之后才接受 onChange。
   */
  let userInteracted = false;
  const markUserInteraction = (): void => {
    userInteracted = true;
  };
  element.addEventListener('input', markUserInteraction, true);
  element.addEventListener('change', markUserInteraction, true);

  const onChange = (event: IChangeEvent): void => {
    if (!userInteracted) return;
    const next = (event.formData ?? {}) as Record<string, unknown>;
    const errors = event.errors ?? [];
    if (errors.length > 0) {
      // 非法输入：不 dispatch、不更新已提交 current；rjsf 自身保留用户输入并显示字段错误
      return;
    }
    current = cloneParams(next);
    // 纯语义 Command：不触碰 view，payload 只带 blockId 与 params
    const cmd: Command = {
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: options.blockId, params: { ...next } },
    };
    options.dispatch(cmd);
    // 把本次表单值答复给 rjsf（受控回显）：使其记录的最新 props.formData 跟随用户输入，
    // 否则后续外部把参数改回旧值（如撤销）时，rjsf 会误以为 props 未变化而忽略回写。
    render();
  };

  function render(): void {
    if (disposed) return;
    root.render(
      createElement(Form, {
        schema,
        uiSchema,
        validator,
        widgets: { ...COMMIT_ON_BLUR_WIDGETS, ...ARRAY_LITERAL_WIDGETS },
        formData: current,
        onChange,
        liveValidate: true,
        noHtml5Validate: true,
        showErrorList: false,
      }),
    );
  }
  render();

  const fieldNames = Object.keys(options.spec.params.properties ?? {});

  const removeMarks = (): void => {
    for (const node of marked) node.removeAttribute('data-diagnostic-highlight');
    marked.length = 0;
  };

  const applyHighlight = (field: string): boolean => {
    removeMarks();
    const controls = Array.from(element.querySelectorAll<HTMLElement>('[id], [name]'));
    const matched = controls.filter(
      (node) =>
        node.id === `root_${field}` ||
        node.getAttribute('name') === field ||
        node.id === `root_${field}_input`,
    );
    if (matched.length === 0) return false;
    for (const node of matched) {
      node.setAttribute('data-diagnostic-highlight', 'true');
      marked.push(node);
    }
    element.setAttribute('data-highlight-field', field);
    return true;
  };

  const clearHighlight = (): void => {
    highlightedField = undefined;
    removeMarks();
    element.removeAttribute('data-highlight-field');
  };

  return {
    element,
    schema,
    uiSchema,
    setParams(params) {
      if (disposed) return;
      if (sameParams(current, params)) return;
      current = cloneParams(params);
      // 不更换 key：表单 DOM 不重挂载，保留输入焦点；liveValidate 会重新计算字段错误
      render();
      if (highlightedField !== undefined && !applyHighlight(highlightedField)) {
        highlightedField = undefined;
        element.removeAttribute('data-highlight-field');
      }
    },
    highlightField(path) {
      const field = fieldFromDiagnosticPath(path, fieldNames);
      clearHighlight();
      if (field === undefined) return undefined;
      if (!applyHighlight(field)) return undefined;
      highlightedField = field;
      return field;
    },
    clearHighlight,
    dispose() {
      disposed = true;
      element.removeEventListener('input', markUserInteraction, true);
      element.removeEventListener('change', markUserInteraction, true);
      clearHighlight();
      root.unmount();
    },
  };
}

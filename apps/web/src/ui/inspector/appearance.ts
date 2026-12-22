/**
 * uiSchema 只管外观：字段顺序、提交按钮、函数体字段隐藏。
 * 参数字段、类型、约束、必填一律来自 BlockSpec.params 的 draft-07 Schema，
 * rjsf 只负责把 Schema 渲染成表单；这里绝不复写任何语义键。
 */
import type { BlockSpec } from '@ode/contracts';
import type { UiSchema } from '@rjsf/utils';

/** 出现这些键意味着 uiSchema 试图改写 Schema 语义，直接拒绝 */
export const SCHEMA_SEMANTIC_KEYS: readonly string[] = Object.freeze([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'oneOf',
  'anyOf',
  'allOf',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'default',
  '$ref',
  'definitions',
]);

/** 断言 uiSchema 仅含 `ui:*` 外观项与字段组织节点（递归） */
export function assertAppearanceOnlyUiSchema(uiSchema: UiSchema | undefined): void {
  if (uiSchema === undefined) return;
  const visit = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const at = `${path}/${key}`;
      if (key.startsWith('ui:')) continue;
      if (SCHEMA_SEMANTIC_KEYS.includes(key)) {
        throw new Error(`[T20] uiSchema 不得改写 Schema 语义键：${at}`);
      }
      // 其余键只能作为字段组织节点（例如 { body: { 'ui:widget': 'hidden' } }）
      visit(value, at);
    }
  };
  visit(uiSchema, '');
}

/**
 * 由 BlockSpec.params 派生纯外观 uiSchema。
 * `params.body` 交给受限函数体轻量编辑器，故在表单里仅作外观隐藏（不改 schema）。
 */
export function appearanceUiSchema(spec: BlockSpec): UiSchema {
  const properties = spec.params.properties ?? {};
  const ui: UiSchema = {
    'ui:order': Object.keys(properties),
    'ui:submitButtonOptions': { norender: true },
  };
  if (Object.prototype.hasOwnProperty.call(properties, 'body')) {
    ui.body = { 'ui:widget': 'hidden' };
  }
  return ui;
}

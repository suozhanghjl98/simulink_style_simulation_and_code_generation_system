/**
 * uiSchema 只管外观：字段顺序、提交按钮、函数体字段隐藏、dtype 选项显示名、
 * oneOf 固定值分支隐藏控件。
 * 参数字段、类型、约束、必填一律来自 BlockSpec.params 的 draft-07 Schema，
 * rjsf 只负责把 Schema 渲染成表单；这里绝不复写任何语义键。
 */
import type { BlockSpec } from '@ode/contracts';
import { DTYPE_CHOICE_LABELS } from '@ode/contracts';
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
      // oneOf 分支外观覆盖（rjsf uiSchema.oneOf）：仅允许分支对象内出现外观键
      if (key === 'oneOf' && Array.isArray(value)) {
        for (const [index, branch] of value.entries()) {
          if (branch === null || typeof branch !== 'object' || Array.isArray(branch)) {
            throw new Error(`[T20] uiSchema 不得改写 Schema 语义键：${at}/${index}`);
          }
          visit(branch, `${at}/${index}`);
        }
        continue;
      }
      if (SCHEMA_SEMANTIC_KEYS.includes(key)) {
        throw new Error(`[T20] uiSchema 不得改写 Schema 语义键：${at}`);
      }
      // 其余键只能作为字段组织节点（例如 { body: { 'ui:widget': 'hidden' } }）
      visit(value, at);
    }
  };
  visit(uiSchema, '');
}

function dtypeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return Object.prototype.hasOwnProperty.call(DTYPE_CHOICE_LABELS, value)
    ? DTYPE_CHOICE_LABELS[value as keyof typeof DTYPE_CHOICE_LABELS]
    : undefined;
}

/**
 * 由 BlockSpec.params 派生纯外观 uiSchema。
 * - `params.body` / `bodySource` / `scriptFile` 交给受限函数体轻量编辑器，故在表单里仅作外观隐藏（不改 schema）；
 * - dtype 类枚举选项使用 `ui:enumNames` 显示中文标签（浮点 default / 整型 default）；
 * - `oneOf` 中只含单个固定值的分支（如 ts 的 "default"）隐藏其冗余控件。
 */
export function appearanceUiSchema(spec: BlockSpec): UiSchema {
  const properties = spec.params.properties ?? {};
  const ui: UiSchema = {
    'ui:order': Object.keys(properties),
    'ui:submitButtonOptions': { norender: true },
  };
  for (const [name, raw] of Object.entries(properties)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const property = raw as Record<string, unknown>;
    const fieldUi: Record<string, unknown> = {};
    if (Array.isArray(property.enum)) {
      const enumValues = property.enum;
      const names = enumValues.map((value) => dtypeLabel(value) ?? String(value));
      if (names.some((label, index) => label !== String(enumValues[index]))) {
        fieldUi['ui:enumNames'] = names;
      }
      // 数值枚举（如端口排序 1..N）下拉值直接用真实数值，而非 rjsf 默认的选项下标
      if (property.type === 'integer') {
        fieldUi['ui:options'] = { optionValueFormat: 'realValue' };
      }
    }
    if (Array.isArray(property.oneOf)) {
      fieldUi.oneOf = property.oneOf.map((branch) => {
        if (branch === null || typeof branch !== 'object' || Array.isArray(branch)) return {};
        const b = branch as Record<string, unknown>;
        const fixed = b.const !== undefined || (Array.isArray(b.enum) && b.enum.length === 1);
        return fixed ? { 'ui:widget': 'hidden' } : {};
      });
    }
    if (Object.keys(fieldUi).length > 0) ui[name] = fieldUi;
  }
  for (const field of ['body', 'bodySource', 'scriptFile']) {
    if (Object.prototype.hasOwnProperty.call(properties, field)) {
      ui[field] = { 'ui:widget': 'hidden' };
    }
  }
  return ui;
}

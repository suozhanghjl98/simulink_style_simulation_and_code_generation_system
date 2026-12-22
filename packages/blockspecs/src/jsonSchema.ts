/**
 * draft-07 JSON Schema 子集的纯校验器（T01 内部工具）。
 * 只依赖冻结的 JsonSchema 类型；不引入除 @ode/contracts 之外的运行时依赖。
 * 用于 BlockSpec.params 的正例/反例/边界值校验，以及注册表完整性自检。
 */
import type { JsonSchema } from '@ode/contracts';

export interface SchemaIssue {
  /** JSON Pointer 风格路径 */
  path: string;
  keyword: string;
  message: string;
}

export interface SchemaCheckResult {
  valid: boolean;
  errors: SchemaIssue[];
}

const SCHEMA_TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number',
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
};

function pointer(path: string, token: string | number): string {
  const escaped = String(token).replace(/~/g, '~0').replace(/\//g, '~1');
  return `${path}${path.endsWith('/') ? '' : '/'}${escaped}`;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    return (
      ak.length === bk.length &&
      ak.every((k, i) => k === bk[i]) &&
      ak.every((k) =>
        jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
      )
    );
  }
  return false;
}

function typeMatches(schemaType: string | string[], value: unknown): boolean {
  const types = typeof schemaType === 'string' ? [schemaType] : schemaType;
  return types.some((t) => SCHEMA_TYPE_CHECKS[t]?.(value) ?? true);
}

/** 递归校验；issues 就地累积，函数本身不读写任何外部状态 */
function walk(schema: JsonSchema, value: unknown, path: string, issues: SchemaIssue[]): void {
  const fail = (keyword: string, message: string): void => {
    issues.push({ path, keyword, message: `${path} ${message}` });
  };

  if (schema.type !== undefined && !typeMatches(schema.type, value)) {
    fail('type', `expected ${JSON.stringify(schema.type)}, got ${typeof value}`);
  }
  if (schema.enum !== undefined && !schema.enum.some((item) => jsonEqual(item, value))) {
    fail('enum', `value not in enum ${JSON.stringify(schema.enum)}`);
  }
  if (schema.const !== undefined && !jsonEqual(schema.const, value)) {
    fail('const', `value must equal ${JSON.stringify(schema.const)}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail('minimum', `${value} < ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail('maximum', `${value} > ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      fail('exclusiveMinimum', `${value} <= ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMinimum === true && schema.minimum !== undefined && value <= schema.minimum) {
      fail('exclusiveMinimum', `${value} <= ${schema.minimum} (exclusive)`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      fail('exclusiveMaximum', `${value} >= ${schema.exclusiveMaximum}`);
    }
    if (schema.exclusiveMaximum === true && schema.maximum !== undefined && value >= schema.maximum) {
      fail('exclusiveMaximum', `${value} >= ${schema.maximum} (exclusive)`);
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail('minLength', `length ${value.length} < ${schema.minLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      fail('pattern', `does not match ${schema.pattern}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail('minItems', `length ${value.length} < ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail('maxItems', `length ${value.length} > ${schema.maxItems}`);
    }
    if (schema.items !== undefined) {
      const itemSchemas = Array.isArray(schema.items) ? schema.items : [];
      value.forEach((item, i) => {
        const sub = Array.isArray(schema.items) ? itemSchemas[i] : (schema.items as JsonSchema);
        if (sub) walk(sub, item, pointer(path, i), issues);
      });
    }
  }

  if (schema.type === 'object' || (schema.properties !== undefined && typeof value === 'object' && value !== null && !Array.isArray(value))) {
    const obj = (typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value
      : {}) as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) {
        issues.push({
          path: pointer(path, key),
          keyword: 'required',
          message: `${pointer(path, key)} missing property ${key}`,
        });
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, item] of Object.entries(obj)) {
      const sub = properties[key];
      if (sub) {
        walk(sub, item, pointer(path, key), issues);
      } else if (schema.additionalProperties === false) {
        issues.push({
          path: pointer(path, key),
          keyword: 'additionalProperties',
          message: `${pointer(path, key)} unexpected property ${key}`,
        });
      } else if (typeof schema.additionalProperties === 'object') {
        walk(schema.additionalProperties, item, pointer(path, key), issues);
      }
    }
  }

  if (schema.oneOf !== undefined) {
    const matches = schema.oneOf.filter(
      (sub) => collect(sub, value, path).length === 0,
    ).length;
    if (matches !== 1) fail('oneOf', `expected exactly one match, got ${matches}`);
  }
  if (schema.anyOf !== undefined) {
    const matches = schema.anyOf.filter(
      (sub) => collect(sub, value, path).length === 0,
    ).length;
    if (matches === 0) fail('anyOf', 'no branch matched');
  }
  for (const sub of schema.allOf ?? []) walk(sub, value, path, issues);
}

function collect(schema: JsonSchema, value: unknown, path: string): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  walk(schema, value, path, issues);
  return issues;
}

/** 对给定 JSON Schema 校验一个值；纯函数，返回可定位的错误列表 */
export function checkJsonSchema(schema: JsonSchema, value: unknown): SchemaCheckResult {
  const errors = collect(schema, value, '/');
  return { valid: errors.length === 0, errors };
}

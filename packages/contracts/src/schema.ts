/**
 * 四份 JSON Schema 的校验工具（T00 冻结）。
 * 使用 ajv（draft-07，allErrors）；createValidator 每次自建 Ajv 实例，
 * 不引入模块级可变状态；返回的 validator 是纯函数，可由调用方复用。
 */
import Ajv, { type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv';
import modelDocumentSchema from '../schema/ModelDocument.schema.json';
import computePlanSchema from '../schema/ComputePlan.schema.json';
import executablePlanSchema from '../schema/ExecutablePlan.schema.json';
import frameSchema from '../schema/Frame.schema.json';
import type { JsonSchema, ModelDocument } from './model';
import type { ComputePlan, ExecutablePlan, Frame } from './plans';

/** 跨层唯一来源；T25 用它做字段级一致性检查 */
export const SCHEMAS = {
  ModelDocument: modelDocumentSchema,
  ComputePlan: computePlanSchema,
  ExecutablePlan: executablePlanSchema,
  Frame: frameSchema,
} as const;

export type SchemaName = keyof typeof SCHEMAS;

export const SCHEMA_IDS: Record<SchemaName, string> = {
  ModelDocument: 'https://ode-contracts.local/schema/ModelDocument.schema.json',
  ComputePlan: 'https://ode-contracts.local/schema/ComputePlan.schema.json',
  ExecutablePlan: 'https://ode-contracts.local/schema/ExecutablePlan.schema.json',
  Frame: 'https://ode-contracts.local/schema/Frame.schema.json',
};

export const SCHEMA_NAMES: readonly SchemaName[] = [
  'ModelDocument',
  'ComputePlan',
  'ExecutablePlan',
  'Frame',
];

export interface SchemaViolation {
  /** 明确路径（JSON Pointer）；required 错误会追加缺失字段名 */
  path: string;
  /** ajv 原始实例路径 */
  instancePath: string;
  schemaPath: string;
  keyword: string;
  message: string;
  params: Record<string, unknown>;
}

export interface SchemaValidationReport {
  valid: boolean;
  schema: SchemaName;
  errors: SchemaViolation[];
}

export type SchemaValidator = (value: unknown) => SchemaValidationReport;

function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function toViolation(error: ErrorObject): SchemaViolation {
  const instancePath = error.instancePath ?? '';
  const params = (error.params ?? {}) as Record<string, unknown>;
  const missing =
    error.keyword === 'required' && typeof params.missingProperty === 'string'
      ? (params.missingProperty as string)
      : '';
  const path = missing
    ? `${instancePath}/${escapePointerToken(missing)}`
    : instancePath || '/';
  return {
    path,
    instancePath,
    schemaPath: error.schemaPath ?? '',
    keyword: error.keyword ?? '',
    message: `${path} ${error.message ?? 'validation failed'}`,
    params,
  };
}

/** 工厂：注册四份 Schema（支持跨文件 $ref），返回可复用的纯校验函数 */
export function createValidator(name: SchemaName): SchemaValidator {
  const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
  for (const schema of Object.values(SCHEMAS)) {
    ajv.addSchema(schema as AnySchema);
  }
  const compiled: ValidateFunction | undefined = ajv.getSchema(SCHEMA_IDS[name]);
  if (!compiled) {
    throw new Error(`Schema not registered: ${name} (${SCHEMA_IDS[name]})`);
  }
  return (value: unknown): SchemaValidationReport => {
    const valid = compiled(value) as boolean;
    return {
      valid,
      schema: name,
      errors: valid ? [] : (compiled.errors ?? []).map(toViolation),
    };
  };
}

/** 一次性校验（自带 Ajv 实例，方便测试与 headless 使用） */
export function validateSchema(name: SchemaName, value: unknown): SchemaValidationReport {
  return createValidator(name)(value);
}

export function validateModelDocument(value: unknown): SchemaValidationReport {
  return validateSchema('ModelDocument', value);
}
export function validateComputePlan(value: unknown): SchemaValidationReport {
  return validateSchema('ComputePlan', value);
}
export function validateExecutablePlan(value: unknown): SchemaValidationReport {
  return validateSchema('ExecutablePlan', value);
}
export function validateFrame(value: unknown): SchemaValidationReport {
  return validateSchema('Frame', value);
}

/** 可读格式化，便于诊断与 GAP 报告 */
export function formatViolations(report: SchemaValidationReport): string[] {
  return report.errors.map((error) => `[${report.schema}] ${error.message}`);
}

/** 断言式入口，失败时抛出带明确路径的错误 */
export function assertValid(name: SchemaName, value: unknown): void {
  const report = validateSchema(name, value);
  if (!report.valid) {
    throw new Error(`Schema validation failed (${name}):\n${formatViolations(report).join('\n')}`);
  }
}

/** 取某份 Schema 的原始定义（T25 / 审计用），返回只读 JSON Schema 视图 */
export function getSchema(name: SchemaName): JsonSchema {
  return SCHEMAS[name] as unknown as JsonSchema;
}

/** 取 Schema 的顶层必填字段（T25 字段级一致性检查用） */
export function requiredFields(name: SchemaName): readonly string[] {
  return (SCHEMAS[name] as { required?: string[] }).required ?? [];
}

export type { ModelDocument, ComputePlan, ExecutablePlan, Frame };

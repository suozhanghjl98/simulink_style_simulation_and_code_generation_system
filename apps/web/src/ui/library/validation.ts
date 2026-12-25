/**
 * 模型库资产结构校验与摘要派生。
 *
 * 校验优先复用 @ode/contracts 的 createValidator('ModelDocument')，
 * 对子模块定义与模板文档给出带 JSON 字段路径的诊断；
 * 资产记录自身字段（schemaVersion / id / kind / name / tags 等）做轻量结构检查。
 */
import { createValidator, type SchemaValidator } from '@ode/contracts';
import type { LibraryAssetRecord, LibraryAssetSummary } from './types';

export interface AssetValidationResult {
  ok: boolean;
  diagnostics: string[];
}

export type ParseAssetResult =
  | { ok: true; record: LibraryAssetRecord }
  | { ok: false; diagnostics: string[] };

let modelValidator: SchemaValidator | null = null;

function getModelValidator(): SchemaValidator {
  if (!modelValidator) modelValidator = createValidator('ModelDocument');
  return modelValidator;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function checkOptionalString(
  value: unknown,
  field: string,
  diagnostics: string[],
): void {
  if (value !== undefined && typeof value !== 'string') {
    diagnostics.push(`${field}: 必须为字符串`);
  }
}

/** 校验资产记录结构；诊断字符串均带字段路径，便于直接展示。 */
export function validateAssetRecord(value: unknown): AssetValidationResult {
  const diagnostics: string[] = [];
  if (!isPlainObject(value)) {
    return { ok: false, diagnostics: ['/: 资产记录必须为 JSON 对象'] };
  }

  if (value.schemaVersion !== 1) {
    diagnostics.push('/schemaVersion: 必须为 1');
  }
  if (!isNonEmptyString(value.id)) {
    diagnostics.push('/id: 必须为非空字符串');
  }
  if (value.kind !== 'subsystem' && value.kind !== 'template') {
    diagnostics.push('/kind: 必须为 subsystem 或 template');
  }
  if (!isNonEmptyString(value.name)) {
    diagnostics.push('/name: 必须为非空字符串');
  }
  checkOptionalString(value.description, '/description', diagnostics);
  checkOptionalString(value.category, '/category', diagnostics);
  checkOptionalString(value.createdAt, '/createdAt', diagnostics);
  checkOptionalString(value.updatedAt, '/updatedAt', diagnostics);

  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags)) {
      diagnostics.push('/tags: 必须为字符串数组');
    } else {
      value.tags.forEach((tag, index) => {
        if (typeof tag !== 'string') diagnostics.push(`/tags/${String(index)}: 必须为字符串`);
      });
    }
  }

  if (value.view !== undefined && !isPlainObject(value.view)) {
    diagnostics.push('/view: 必须为对象');
  }

  if (value.kind === 'subsystem') {
    if (value.definition === undefined) {
      diagnostics.push('/definition: kind="subsystem" 时必须提供 definition');
    } else if (!isPlainObject(value.definition)) {
      diagnostics.push('/definition: 必须为对象');
    } else {
      const def = value.definition;
      if (!Array.isArray(def.blocks)) diagnostics.push('/definition/blocks: 必须为数组');
      if (!Array.isArray(def.lines)) diagnostics.push('/definition/lines: 必须为数组');
      checkOptionalString(def.name, '/definition/name', diagnostics);
      if (def.parameters !== undefined) {
        if (!isPlainObject(def.parameters)) {
          diagnostics.push('/definition/parameters: 必须为对象');
        } else {
          for (const [paramName, decl] of Object.entries(def.parameters)) {
            const path = `/definition/parameters/${paramName}`;
            if (!isPlainObject(decl)) {
              diagnostics.push(`${path}: 必须为对象`);
              continue;
            }
            if (typeof decl.type !== 'string') diagnostics.push(`${path}/type: 必须为字符串`);
            if (decl.default !== undefined && typeof decl.default !== 'number') {
              diagnostics.push(`${path}/default: 必须为数字`);
            }
            if (decl.external !== undefined && typeof decl.external !== 'boolean') {
              diagnostics.push(`${path}/external: 必须为布尔值`);
            }
          }
        }
      }
      // 用冻结契约 Schema 校验内部块与连线，获得字段级诊断
      if (Array.isArray(def.blocks) || Array.isArray(def.lines)) {
        const wrapper = {
          schemaVersion: '0.2',
          id: isNonEmptyString(value.id) ? value.id : 'library-asset',
          name: isNonEmptyString(value.name) ? value.name : 'library-asset',
          semantic: {
            blocks: def.blocks ?? [],
            lines: def.lines ?? [],
            boundaries: { inputs: [], constants: {} },
            config: { solver: { type: 'fixed-step-euler' } },
          },
        };
        const report = getModelValidator()(wrapper);
        for (const violation of report.errors) {
          diagnostics.push(violation.message.replace(/^\/semantic/, '/definition'));
        }
      }
    }
  }

  if (value.kind === 'template') {
    if (value.document === undefined) {
      diagnostics.push('/document: kind="template" 时必须提供 document');
    } else {
      const report = getModelValidator()(value.document);
      for (const violation of report.errors) {
        diagnostics.push(`/document${violation.message}`);
      }
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
}

/** 解析 JSON 文本并校验资产记录；解析失败时返回明确诊断且不产生记录。 */
export function parseAssetRecordJson(text: string): ParseAssetResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, diagnostics: [`JSON 解析失败：${message}`] };
  }
  const validation = validateAssetRecord(parsed);
  if (!validation.ok) return { ok: false, diagnostics: validation.diagnostics };
  return { ok: true, record: parsed as LibraryAssetRecord };
}

/** 从资产记录派生列表与详情所需的摘要信息。 */
export function summarizeAsset(record: LibraryAssetRecord): LibraryAssetSummary {
  const def = record.definition;
  const semantic = record.document?.semantic;
  let blocks = 0;
  let lines = 0;
  let ports: string[] = [];
  let inputPorts: string[] | undefined;
  let outputPorts: string[] | undefined;
  let parameters = 0;

  if (record.kind === 'subsystem') {
    blocks = def?.blocks?.length ?? 0;
    lines = def?.lines?.length ?? 0;
    inputPorts = [];
    outputPorts = [];
    for (const block of def?.blocks ?? []) {
      if (block.type !== 'Inport' && block.type !== 'Outport') continue;
      const name = typeof block.params?.name === 'string' && block.params.name.length > 0
        ? block.params.name
        : block.id;
      ports.push(name);
      if (block.type === 'Inport') inputPorts.push(name);
      else outputPorts.push(name);
    }
    parameters = Object.keys(def?.parameters ?? {}).length;
  } else {
    blocks = semantic?.blocks?.length ?? 0;
    lines = semantic?.lines?.length ?? 0;
    ports = [
      ...(semantic?.boundaries?.inputs ?? []).map((input) => input.name),
      ...(semantic?.outputs ?? []).map((output) => output.name),
    ];
    parameters = Object.keys(semantic?.parameters ?? {}).length;
  }

  return {
    id: record.id,
    kind: record.kind,
    name: record.name,
    ...(record.description !== undefined ? { description: record.description } : {}),
    ...(record.category !== undefined ? { category: record.category } : {}),
    ...(record.tags !== undefined ? { tags: [...record.tags] } : {}),
    blocks,
    lines,
    ports,
    ...(inputPorts !== undefined ? { inputPorts } : {}),
    ...(outputPorts !== undefined ? { outputPorts } : {}),
    parameters,
    ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
    validation: validateAssetRecord(record),
  };
}

export function formatAssetJson(record: LibraryAssetRecord): string {
  return JSON.stringify(record, null, 2);
}

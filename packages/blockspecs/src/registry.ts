/**
 * 注册表查询 API 与完整性自检（T01 / W1）。
 *
 * 对外提供可被 T10（解释执行）与 T13（C99 代码生成）以只读方式导入的单例
 * `compilerRegistry` / `functionRegistry` / `blockRegistry`；所有对象均冻结，
 * 不携带任何可变全局状态（I3）。
 */
import type {
  BlockRegistry,
  BlockSpec,
  CompilerRegistry,
  FunctionRegistry,
  FunctionSpec,
  ValueType,
} from '@ode/contracts';
import { BLOCK_SPEC_LIST, findGeometryColorKeys } from './blocks';
import { STRUCTURAL_SPEC_LIST } from './structural';
import { FUNCTION_SPECS, FUNCTION_SPEC_LIST, checkTemplateArity } from './functions';

const VALUE_TYPE_SET: readonly string[] = ['real', 'vector', 'boolean'];

export type RegistryIssueKind =
  | 'duplicate-id'
  | 'id-mismatch'
  | 'spec-map-mismatch'
  | 'geometry-color-field'
  | 'duplicate-port'
  | 'invalid-port'
  | 'invalid-params-schema'
  | 'arity-mismatch'
  | 'template-placeholder'
  | 'invalid-numeric-rule'
  | 'missing-eval';

export interface RegistryIssue {
  kind: RegistryIssueKind;
  id: string;
  message: string;
}

export interface RegistryIntegrityReport {
  ok: boolean;
  issues: RegistryIssue[];
}

/** 递归冻结，保证下游（T10/T13）只能只读消费注册表 */
function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen);
  return Object.freeze(value);
}

/** 通用冻结注册表工厂：get/has/list 均为纯查询，不修改内部状态 */
function makeRegistry<T extends { id: string }>(items: readonly T[]): {
  readonly specs: Readonly<Record<string, T>>;
  get(id: string): T | undefined;
  has(id: string): boolean;
  list(): readonly T[];
} {
  const list: readonly T[] = Object.freeze([...items].map((item) => deepFreeze(item)));
  const specs: Readonly<Record<string, T>> = Object.freeze(
    Object.fromEntries(list.map((item) => [item.id, item])),
  );
  return Object.freeze({
    specs,
    get: (id: string): T | undefined =>
      Object.prototype.hasOwnProperty.call(specs, id) ? specs[id] : undefined,
    has: (id: string): boolean => Object.prototype.hasOwnProperty.call(specs, id),
    list: (): readonly T[] => list,
  });
}

/**
 * BlockRegistry 工厂。
 * `hidden` 为可解析但不进入 list()/specs 的结构块（Subsystem/Inport/Outport）：
 * 画布/校验可 `get`/`has`，块库只遍历 list() 故只暴露普通块。
 */
export function createBlockRegistry(
  specs: readonly BlockSpec[],
  hidden: readonly BlockSpec[] = [],
): BlockRegistry {
  const base = makeRegistry(specs);
  const hiddenMap: Readonly<Record<string, BlockSpec>> = Object.freeze(
    Object.fromEntries(hidden.map((spec) => [spec.id, deepFreeze(spec)])),
  );
  const hasHidden = (id: string): boolean =>
    Object.prototype.hasOwnProperty.call(hiddenMap, id);
  return Object.freeze({
    specs: base.specs,
    get: (id: string): BlockSpec | undefined => base.get(id) ?? (hasHidden(id) ? hiddenMap[id] : undefined),
    has: (id: string): boolean => base.has(id) || hasHidden(id),
    list: (): readonly BlockSpec[] => base.list(),
  });
}

export function createFunctionRegistry(specs: readonly FunctionSpec[]): FunctionRegistry {
  return makeRegistry(specs);
}

/* ------------------------------- 完整性自检 ------------------------------- */

function duplicateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dup.add(id);
    seen.add(id);
  }
  return [...dup];
}

function checkCommon<T extends { id: string }>(
  registry: { readonly specs: Readonly<Record<string, T>>; get(id: string): T | undefined; has(id: string): boolean; list(): readonly T[] },
  label: string,
  issues: RegistryIssue[],
): void {
  const list = registry.list();
  for (const id of duplicateIds(list.map((item) => item.id))) {
    issues.push({ kind: 'duplicate-id', id, message: `${label}: duplicate id "${id}" in list()` });
  }
  const listedIds = new Set(list.map((item) => item.id));
  for (const key of Object.keys(registry.specs)) {
    if (!listedIds.has(key)) {
      issues.push({
        kind: 'spec-map-mismatch',
        id: key,
        message: `${label}: specs has "${key}" but list() does not`,
      });
    }
    const spec = registry.specs[key];
    if (spec.id !== key) {
      issues.push({
        kind: 'id-mismatch',
        id: key,
        message: `${label}: specs["${key}"].id = "${spec.id}"`,
      });
    }
    if (registry.get(key) !== spec || !registry.has(key)) {
      issues.push({
        kind: 'spec-map-mismatch',
        id: key,
        message: `${label}: get()/has() disagree with specs for "${key}"`,
      });
    }
  }
  for (const item of list) {
    if (registry.get(item.id) === undefined) {
      issues.push({
        kind: 'spec-map-mismatch',
        id: item.id,
        message: `${label}: list() has "${item.id}" but get() returns undefined`,
      });
    }
  }
}

/** 检查 BlockSpec 侧：ID 唯一、无几何/颜色字段、端口签名与参数 Schema 合法 */
export function checkBlockRegistry(registry: BlockRegistry): RegistryIntegrityReport {
  const issues: RegistryIssue[] = [];
  checkCommon(registry, 'BlockRegistry', issues);
  for (const spec of registry.list()) {
    const geometry = findGeometryColorKeys(spec);
    for (const path of geometry) {
      issues.push({
        kind: 'geometry-color-field',
        id: spec.id,
        message: `BlockSpec "${spec.id}" contains geometry/color field at ${path} (I1)`,
      });
    }
    const seenPorts = new Set<string>();
    for (const port of spec.ports) {
      const key = `${port.direction}:${port.name}`;
      if (seenPorts.has(key)) {
        issues.push({
          kind: 'duplicate-port',
          id: spec.id,
          message: `BlockSpec "${spec.id}" has duplicate port ${key}`,
        });
      }
      seenPorts.add(key);
      if (port.direction !== 'in' && port.direction !== 'out') {
        issues.push({
          kind: 'invalid-port',
          id: spec.id,
          message: `BlockSpec "${spec.id}" port ${port.name} has invalid direction`,
        });
      }
      if (!VALUE_TYPE_SET.includes(port.type)) {
        issues.push({
          kind: 'invalid-port',
          id: spec.id,
          message: `BlockSpec "${spec.id}" port ${port.name} has invalid type ${String(port.type)}`,
        });
      }
    }
    if (!['compute', 'observer', 'constant', 'alias', 'signal-store', 'typespec', 'convert'].includes(spec.kind) && (!spec.ports.some((p) => p.direction === 'in') || !spec.ports.some((p) => p.direction === 'out'))) {
      issues.push({
        kind: 'invalid-port',
        id: spec.id,
        message: `BlockSpec "${spec.id}" must declare at least one in and one out port`,
      });
    }
    if (spec.params.type !== 'object') {
      issues.push({
        kind: 'invalid-params-schema',
        id: spec.id,
        message: `BlockSpec "${spec.id}".params must be an object JSON Schema`,
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

/** 检查 FunctionSpec 侧：ID 唯一、签名 arity 与模板占位符个数一致、数值类型规则合法 */
export function checkFunctionRegistry(registry: FunctionRegistry): RegistryIntegrityReport {
  const issues: RegistryIssue[] = [];
  checkCommon(registry, 'FunctionRegistry', issues);
  for (const spec of registry.list()) {
    const { params, arity } = spec.signature;
    if (params.length !== arity) {
      issues.push({
        kind: 'arity-mismatch',
        id: spec.id,
        message: `FunctionSpec "${spec.id}": signature.params.length ${params.length} != arity ${arity}`,
      });
    }
    const template = checkTemplateArity(spec);
    if (!template.ok) {
      issues.push({ kind: 'template-placeholder', id: spec.id, message: template.message });
    }
    if (typeof spec.eval !== 'function') {
      issues.push({
        kind: 'missing-eval',
        id: spec.id,
        message: `FunctionSpec "${spec.id}" has no pure eval function`,
      });
    }
    const rules = spec.numericRules;
    const input: ValueType | string = rules?.input;
    const output: ValueType | string = rules?.output;
    if (!VALUE_TYPE_SET.includes(String(input)) || !VALUE_TYPE_SET.includes(String(output))) {
      issues.push({
        kind: 'invalid-numeric-rule',
        id: spec.id,
        message: `FunctionSpec "${spec.id}" numericRules invalid: ${String(input)} -> ${String(output)}`,
      });
    }
    for (const param of params) {
      if (!VALUE_TYPE_SET.includes(param.type)) {
        issues.push({
          kind: 'invalid-numeric-rule',
          id: spec.id,
          message: `FunctionSpec "${spec.id}" param ${param.name} has invalid type ${String(param.type)}`,
        });
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

/** 编译器注册表总自检；纯函数，不修改传入对象 */
export function checkRegistryIntegrity(registry: CompilerRegistry): RegistryIntegrityReport {
  const blocks = checkBlockRegistry(registry.blocks);
  const functions = checkFunctionRegistry(registry.functions);
  const issues = [...blocks.issues, ...functions.issues];
  return { ok: issues.length === 0, issues };
}

/** 断言式入口：注册表单例装配失败时立即暴露问题 */
export function assertRegistryIntegrity(registry: CompilerRegistry): void {
  const report = checkRegistryIntegrity(registry);
  if (!report.ok) {
    throw new Error(`Registry integrity failed:\n${report.issues.map((i) => i.message).join('\n')}`);
  }
}

/* ------------------------------ 单例与查询 API ----------------------------- */

/** BlockSpec 注册表单例（冻结，可被 T10/T13 只读导入） */
export const blockRegistry: BlockRegistry = createBlockRegistry(BLOCK_SPEC_LIST, STRUCTURAL_SPEC_LIST);

/** FunctionSpec 注册表单例（冻结；slots[node.out] = get(op).eval(...)） */
export const functionRegistry: FunctionRegistry = createFunctionRegistry(FUNCTION_SPEC_LIST);

/** 编译器阶段统一注入的注册表集合（冻结） */
export const compilerRegistry: CompilerRegistry = Object.freeze({
  blocks: blockRegistry,
  functions: functionRegistry,
});

// 装配期自检：单例必须满足 ID 唯一、签名/模板参数个数一致、无几何颜色字段
assertRegistryIntegrity(compilerRegistry);

export function getBlockSpec(id: string): BlockSpec | undefined {
  return blockRegistry.get(id);
}
export function hasBlockSpec(id: string): boolean {
  return blockRegistry.has(id);
}
export function listBlockSpecs(): readonly BlockSpec[] {
  return blockRegistry.list();
}
export function getFunctionSpec(id: string): FunctionSpec | undefined {
  return functionRegistry.get(id);
}
export function hasFunctionSpec(id: string): boolean {
  return functionRegistry.has(id);
}
export function listFunctionSpecs(): readonly FunctionSpec[] {
  return functionRegistry.list();
}
export function getCompilerRegistry(): CompilerRegistry {
  return compilerRegistry;
}

/** 便于 T09 以 CompileOptions.registry 注入的默认注册表（别名） */
export const defaultCompilerRegistry = compilerRegistry;

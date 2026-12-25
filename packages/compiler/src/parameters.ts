/**
 * 全局参数（编译期带类型常量）的共享校验/解析工具。
 *
 * 供整模型编译器（validate 之后）与子模块组件代码生成共用：
 *  - 标识符/数据类型/取值范围校验；`defaultInt` / `defaultFloat` 按
 *    config.codegen.defaultInt/defaultFloat 解析为具体类型；
 *  - 模块参数引用（整值标识符）解析；采样周期引用参数必须不可调（tunable=false）；
 *  - C 代码生成参数结构体字段名安全化。
 * 纯函数、无全局状态。
 */
import type {
  DataType,
  Diagnostic,
  DtypeChoice,
  ParameterDecl,
  ResolvedParameter,
} from '@ode/contracts';
import {
  checkShapeLimits,
  DATA_TYPES,
  DTYPE_CHOICES,
  equivalentShape,
  EXTENDED_DIAGNOSTIC_CODES,
  formatShape,
  inferArrayShape,
  makeDiagnostic,
  parseShape,
  ShapeError,
  shapeSize,
} from '@ode/contracts';
import {
  resolveDefaultTypes,
  resolveDtypeChoice,
  valueFits,
  type DefaultTypes,
} from './typeRules';

export const PARAM_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 标识符保留字：与 Compute 解析器/采样周期关键字冲突 */
const RESERVED_PARAM_NAMES = new Set([
  'def', 'if', 'elif', 'else', 'for', 'in', 'return', 'and', 'or', 'not',
  'True', 'False', 'true', 'false', 'const', 'range', 'None', 'default',
  'continuous', 'constant',
]);

/** 采样周期参数键（与 rates.ts 的 PERIOD_PARAM_KEYS 一致） */
export const SAMPLE_RATE_PARAM_KEYS: readonly string[] = [
  'ts', 'Ts', 'TS', 'T', 'sampleTime', 'samplePeriod', 'sample_time', 'period',
];

export function isSampleRateParamKey(key: string): boolean {
  return SAMPLE_RATE_PARAM_KEYS.includes(key);
}

export function isParameterIdentifier(name: string): boolean {
  return PARAM_IDENTIFIER_RE.test(name) && !RESERVED_PARAM_NAMES.has(name);
}

export function isValidParameterType(type: unknown): type is DtypeChoice {
  return typeof type === 'string' && (DTYPE_CHOICES as readonly string[]).includes(type);
}

export function isConcreteDataType(type: unknown): type is DataType {
  return typeof type === 'string' && (DATA_TYPES as readonly string[]).includes(type);
}

/** 按声明类型归一化数值：float32 取最近可表示单精度值，其余保持原值 */
export function normalizeParameterValue(value: number, type: DataType): number {
  if (type === 'float32') return Math.fround(value);
  return value;
}

type NumericParameterValue = number | number[] | number[][];

function shapeErrorCode(error: unknown): 'E_SHAPE' | 'E_SHAPE_RANGE' {
  return error instanceof ShapeError && error.code === 'E_SHAPE_RANGE'
    ? EXTENDED_DIAGNOSTIC_CODES.E_SHAPE_RANGE
    : EXTENDED_DIAGNOSTIC_CODES.E_SHAPE;
}

/** 数组参数逐元素按声明类型归一化（保留一维/二维嵌套层次） */
function normalizeArrayParameterValue(
  value: number[] | number[][],
  type: DataType,
): number[] | number[][] {
  if (value.length > 0 && Array.isArray(value[0])) {
    return (value as number[][]).map((row) =>
      row.map((cell) => normalizeParameterValue(cell, type)),
    );
  }
  return (value as number[]).map((item) => normalizeParameterValue(item, type));
}

/** 行主序展开数值/一维/二维数组为标量叶子，供类型取值范围检查 */
function flattenNumericLeaves(value: NumericParameterValue): number[] {
  if (typeof value === 'number') return [value];
  return value.flatMap((item) => (Array.isArray(item) ? item : [item]));
}

export interface ParameterValidationResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  parameters: Record<string, ResolvedParameter>;
  /** name → 数值（并入编译器常量表的视图） */
  constants: Record<string, number>;
}

export interface ParameterValidationOptions {
  defaults?: DefaultTypes;
  /** 旧常量表（boundaries.constants + semantic.constants）；与参数重名报 E_PARAM */
  legacyConstants?: Record<string, unknown>;
  /** 诊断路径前缀（缺省 /semantic/parameters） */
  pathPrefix?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapePointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * 校验并解析全局参数表。
 * `raw` 为 semantic.parameters；非法条目产生带路径诊断，不抛异常。
 */
export function validateAndResolveParameters(
  raw: unknown,
  options: ParameterValidationOptions = {},
): ParameterValidationResult {
  const defaults = options.defaults ?? resolveDefaultTypes(undefined);
  const prefix = options.pathPrefix ?? '/semantic/parameters';
  const diagnostics: Diagnostic[] = [];
  const parameters: Record<string, ResolvedParameter> = {};
  if (raw === undefined) return { ok: true, diagnostics, parameters, constants: {} };
  if (!isRecord(raw)) {
    diagnostics.push(
      makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_PARAM, `${prefix} 全局参数表必须为对象`, prefix),
    );
    return { ok: false, diagnostics, parameters, constants: {} };
  }
  const legacy = options.legacyConstants ?? {};
  for (const name of Object.keys(raw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const path = `${prefix}/${escapePointer(name)}`;
    if (!isParameterIdentifier(name)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path} 全局参数名非法：${JSON.stringify(name)}（需为标识符且不能是保留字）`,
          path,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(legacy, name)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path} 全局参数名与已有编译器常量重名：${name}`,
          path,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    const entry = raw[name];
    if (!isRecord(entry)) {
      diagnostics.push(
        makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_PARAM, `${path} 全局参数条目必须为对象`, path, {
          origin: { signal: name },
        }),
      );
      continue;
    }
    const decl = entry as Partial<ParameterDecl> & Record<string, unknown>;
    // 只接受 value/type/tunable/shape/kind，拒绝未知键，避免拼写错误静默失效
    for (const key of Object.keys(decl)) {
      if (key !== 'value' && key !== 'type' && key !== 'tunable' && key !== 'shape' && key !== 'kind') {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${path}/${key} 未知的全局参数字段：${key}`,
            `${path}/${key}`,
            { origin: { signal: name } },
          ),
        );
      }
    }
    const rawValue: unknown = decl.value;
    const isScalarValue = typeof rawValue === 'number';
    if (!isScalarValue && !Array.isArray(rawValue)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/value 全局参数值必须为有限数值：${String(rawValue)}`,
          `${path}/value`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    if (isScalarValue && !Number.isFinite(rawValue as number)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/value 全局参数值必须为有限数值：${String(rawValue)}`,
          `${path}/value`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    let valueShape: string = 'scalar';
    if (Array.isArray(rawValue)) {
      try {
        valueShape = inferArrayShape(rawValue);
        checkShapeLimits({ romElements: shapeSize(valueShape) });
      } catch (err) {
        diagnostics.push(
          makeDiagnostic(
            shapeErrorCode(err),
            `${path}/value ${(err as Error).message}`,
            `${path}/value`,
            { origin: { signal: name } },
          ),
        );
        continue;
      }
    }
    if (decl.shape !== undefined) {
      let declaredShape: string;
      try {
        declaredShape = formatShape(parseShape(decl.shape as string));
        checkShapeLimits({ romElements: shapeSize(declaredShape) });
      } catch (err) {
        diagnostics.push(
          makeDiagnostic(
            shapeErrorCode(err),
            `${path}/shape ${(err as Error).message}`,
            `${path}/shape`,
            { origin: { signal: name } },
          ),
        );
        continue;
      }
      if (!equivalentShape(valueShape, declaredShape)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_SHAPE,
            `${path}/shape 全局参数 ${name} 声明形状 ${declaredShape} 与初值推导形状 ${valueShape} 冲突`,
            `${path}/shape`,
            { origin: { signal: name } },
          ),
        );
        continue;
      }
    }
    const numericValue = rawValue as NumericParameterValue;
    if (!isValidParameterType(decl.type)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/type 全局参数类型非法：${String(decl.type)}`,
          `${path}/type`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    const declaredType = decl.type;
    const resolvedType = resolveDtypeChoice(declaredType, defaults);
    if (resolvedType === undefined) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/type 无法解析全局参数类型：${String(declaredType)}`,
          `${path}/type`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    if (decl.kind !== undefined && decl.kind !== 'constant' && decl.kind !== 'parameter') {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/kind 类别非法：${String(decl.kind)}（仅允许 constant / parameter）`,
          `${path}/kind`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    if (decl.tunable !== undefined && typeof decl.tunable !== 'boolean') {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/tunable 可调性必须为布尔值`,
          `${path}/tunable`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    if (decl.kind === 'constant' && decl.tunable === true) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path} 常数（kind='constant'）不可设为可调（tunable=true）`,
          `${path}/tunable`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    const outOfRangeLeaf = flattenNumericLeaves(numericValue).find(
      (leaf) => !valueFits(leaf, resolvedType),
    );
    if (outOfRangeLeaf !== undefined) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
          `${path}/value 全局参数 ${name}=${String(isScalarValue ? numericValue : outOfRangeLeaf)} 不能表示为 ${resolvedType}`,
          `${path}/value`,
          { origin: { signal: name } },
        ),
      );
      continue;
    }
    const normalizedValue: NumericParameterValue =
      typeof numericValue === 'number'
        ? normalizeParameterValue(numericValue, resolvedType)
        : normalizeArrayParameterValue(numericValue, resolvedType);
    // ResolvedParameter.value 在契约类型中仍标为 number，但 plan.ts / c99.ts 已按数组值消费
    parameters[name] = {
      value: normalizedValue,
      type: resolvedType,
      tunable: decl.tunable === true,
      declaredType,
      kind: decl.kind === 'constant' ? 'constant' : 'parameter',
    } as ResolvedParameter;
  }
  const constants: Record<string, number> = {};
  for (const [name, param] of Object.entries(parameters)) {
    if (typeof param.value === 'number') constants[name] = param.value;
  }
  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
    parameters,
    constants,
  };
}

export type ParamRefLookup =
  | { kind: 'literal'; value: number }
  | { kind: 'ref'; name: string; param: ResolvedParameter }
  | { kind: 'unknown-ref'; name: string }
  | { kind: 'non-identifier'; raw: string };

/** 判定模块参数值：数字字面量 / 全局参数标识符 / 其它（如 "default"） */
export function lookupParamValue(
  raw: unknown,
  parameters: Readonly<Record<string, ResolvedParameter>>,
): ParamRefLookup | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) return { kind: 'literal', value: raw };
  if (typeof raw !== 'string') return { kind: 'non-identifier', raw: String(raw) };
  if (!PARAM_IDENTIFIER_RE.test(raw) || RESERVED_PARAM_NAMES.has(raw)) {
    return { kind: 'non-identifier', raw };
  }
  const param = parameters[raw];
  if (param !== undefined) return { kind: 'ref', name: raw, param };
  return { kind: 'unknown-ref', name: raw };
}

/** C 关键字：参数结构体字段名需规避 */
const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', '_Bool',
  '_Complex', '_Imaginary', 'bool', 'true', 'false', 'NULL',
]);

/** 参数名 → 安全 C 标识符（结构体字段）；关键字前缀 `k_` */
export function parameterCIdentifier(name: string): string {
  let out = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  if (!out || /^[0-9]/.test(out)) out = `p_${out}`;
  if (C_KEYWORDS.has(out)) out = `k_${out}`;
  return out;
}

export default validateAndResolveParameters;

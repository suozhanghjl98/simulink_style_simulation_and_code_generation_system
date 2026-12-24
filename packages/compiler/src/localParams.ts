/**
 * 子模块局部参数（定义内声明的带类型参数）的共享校验/解析工具。
 *
 * 语义：
 *  - 定义 `SubsystemDef.parameters` 声明 name → { type, default?, external? }，类型由定义内部固定；
 *  - 全部局部参数在定义内部可见，可遮蔽同名全局参数；嵌套实例只拥有自己定义的局部参数；
 *  - 仅 external=true（勾选外部设置）的参数允许实例在 `Subsystem.params.parameterValues` 中给定数值；
 *    未勾选者只能取定义内缺省值，故必须有 default；实例若赋值则报 E_PARAM；
 *  - 局部参数是每实例编译期常量：展开时解析为数值并内联，不进入 C 参数结构体。
 *
 * 纯函数：供整模型编译器（resolveParams / expandSubsystems）与子模块组件代码生成共用。
 */
import type {
  DataType,
  Diagnostic,
  DtypeChoice,
  IRExpr,
  IRStatement,
  ResolvedParameter,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES, makeDiagnostic } from '@ode/contracts';
import {
  isParameterIdentifier,
  isValidParameterType,
  normalizeParameterValue,
} from './parameters';
import { resolveDtypeChoice, valueFits, type DefaultTypes } from './typeRules';

export interface ResolvedLocalParameterDecl {
  name: string;
  declaredType: DtypeChoice;
  type: DataType;
  hasDefault: boolean;
  defaultValue?: number;
  /** 是否允许实例在外部（检查器 parameterValues）设置；false 表示仅定义内局部可见 */
  external: boolean;
}

export interface LocalDeclarationResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  declarations: Record<string, ResolvedLocalParameterDecl>;
}

export interface LocalValuesResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  /** name → 归一化数值（float32 已取单精度） */
  values: Record<string, number>;
  /** name → 与全局参数同构的已解析元数据（tunable 恒 false） */
  resolved: Record<string, ResolvedParameter>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapePointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function originOf(blockId?: string): { origin?: { blockId: string } } {
  return blockId === undefined ? {} : { origin: { blockId } };
}

/** 校验定义内的局部参数声明表；非法条目不抛异常，返回带路径诊断 */
export function resolveLocalParameterDeclarations(
  raw: unknown,
  defaults: DefaultTypes,
  pathPrefix: string,
): LocalDeclarationResult {
  const diagnostics: Diagnostic[] = [];
  const declarations: Record<string, ResolvedLocalParameterDecl> = {};
  if (raw === undefined) return { ok: true, diagnostics, declarations };
  if (!isRecord(raw)) {
    diagnostics.push(
      makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_PARAM, `${pathPrefix} 局部参数表必须为对象`, pathPrefix),
    );
    return { ok: false, diagnostics, declarations };
  }
  const names = Object.keys(raw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const path = `${pathPrefix}/${escapePointer(name)}`;
    if (!isParameterIdentifier(name)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path} 局部参数名非法：${JSON.stringify(name)}（需为标识符且不能是保留字）`,
          path,
          {},
        ),
      );
      continue;
    }
    const entry = raw[name];
    if (!isRecord(entry)) {
      diagnostics.push(
        makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_PARAM, `${path} 局部参数条目必须为对象`, path, {}),
      );
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'type' && key !== 'default' && key !== 'external') {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${path}/${key} 未知的局部参数字段：${key}`,
            `${path}/${key}`,
            {},
          ),
        );
      }
    }
    if (entry.external !== undefined && typeof entry.external !== 'boolean') {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/external 局部参数外部设置标记必须为布尔值：${String(entry.external)}`,
          `${path}/external`,
          {},
        ),
      );
      continue;
    }
    const external = entry.external === true;
    if (!isValidParameterType(entry.type)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/type 局部参数类型非法：${String(entry.type)}`,
          `${path}/type`,
          {},
        ),
      );
      continue;
    }
    const declaredType = entry.type;
    const resolvedType = resolveDtypeChoice(declaredType, defaults);
    if (resolvedType === undefined) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path}/type 无法解析局部参数类型：${String(declaredType)}`,
          `${path}/type`,
          {},
        ),
      );
      continue;
    }
    let hasDefault = false;
    let defaultValue: number | undefined;
    if (entry.default !== undefined) {
      if (typeof entry.default !== 'number' || !Number.isFinite(entry.default)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${path}/default 局部参数缺省值必须为有限数值：${String(entry.default)}`,
            `${path}/default`,
            {},
          ),
        );
        continue;
      }
      if (!valueFits(entry.default, resolvedType)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
            `${path}/default 局部参数 ${name}=${String(entry.default)} 不能表示为 ${resolvedType}`,
            `${path}/default`,
            {},
          ),
        );
        continue;
      }
      hasDefault = true;
      defaultValue = normalizeParameterValue(entry.default, resolvedType);
    }
    if (!external && !hasDefault) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${path} 局部参数 "${name}" 未勾选外部设置，须提供 default 作为定义内缺省值`,
          `${path}/default`,
          {},
        ),
      );
      continue;
    }
    declarations[name] = {
      name,
      declaredType,
      type: resolvedType,
      hasDefault,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      external,
    };
  }
  const ok = !diagnostics.some((d) => d.severity === 'error');
  return { ok, diagnostics, declarations };
}

/**
 * 解析某个子模块实例的局部参数值：未知键 / 未勾选外部设置却在实例赋值 / 类型范围 /
 * 缺必填值均报 E_PARAM/E_TYPE_RANGE。
 * 实例只为 external=true 的参数提供数值；类型取自定义声明，未勾选者取定义内缺省值。
 */
export function resolveInstanceParameterValues(
  declarations: Readonly<Record<string, ResolvedLocalParameterDecl>>,
  rawValues: unknown,
  pathPrefix: string,
  blockId?: string,
): LocalValuesResult {
  const diagnostics: Diagnostic[] = [];
  const values: Record<string, number> = {};
  const resolved: Record<string, ResolvedParameter> = {};
  const origin = originOf(blockId);
  if (rawValues !== undefined && !isRecord(rawValues)) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
        `${pathPrefix} 局部参数值必须为对象（参数名 → 数值）`,
        pathPrefix,
        origin,
      ),
    );
    return { ok: false, diagnostics, values, resolved };
  }
  const provided = (rawValues ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(provided).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!Object.prototype.hasOwnProperty.call(declarations, key)) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${pathPrefix}/${escapePointer(key)} 未在子模块定义中声明的局部参数：${key}`,
          `${pathPrefix}/${escapePointer(key)}`,
          origin,
        ),
      );
    } else if (!declarations[key]!.external) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${pathPrefix}/${escapePointer(key)} 局部参数 "${key}" 未勾选外部设置，不可在实例中赋值`,
          `${pathPrefix}/${escapePointer(key)}`,
          origin,
        ),
      );
    }
  }
  const names = Object.keys(declarations).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const decl = declarations[name]!;
    const path = `${pathPrefix}/${escapePointer(name)}`;
    if (!decl.external) {
      // 未勾选外部设置：定义阶段已保证有缺省值；实例赋值在上面的键检查中已报诊断
      if (decl.hasDefault && decl.defaultValue !== undefined) {
        values[name] = decl.defaultValue;
        resolved[name] = {
          value: decl.defaultValue,
          type: decl.type,
          tunable: false,
          declaredType: decl.declaredType,
        };
      }
      continue;
    }
    const raw = provided[name];
    let value: number;
    if (raw === undefined) {
      if (!decl.hasDefault || decl.defaultValue === undefined) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${path} 局部参数 "${name}" 没有缺省值，必须在子模块检查器中给定`,
            path,
            origin,
          ),
        );
        continue;
      }
      value = decl.defaultValue;
    } else {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${path} 局部参数 "${name}" 的值必须为有限数值：${String(raw)}`,
            path,
            origin,
          ),
        );
        continue;
      }
      if (!valueFits(raw, decl.type)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
            `${path} 局部参数 ${name}=${String(raw)} 不能表示为 ${decl.type}`,
            path,
            origin,
          ),
        );
        continue;
      }
      value = normalizeParameterValue(raw, decl.type);
    }
    values[name] = value;
    resolved[name] = {
      value,
      type: decl.type,
      tunable: false,
      declaredType: decl.declaredType,
    };
  }
  const ok = !diagnostics.some((d) => d.severity === 'error');
  return { ok, diagnostics, values, resolved };
}

/* ------------------------- IR 常量名重写（局部→命名空间） ------------------------- */

function rewriteExpr(expr: IRExpr, map: Readonly<Record<string, string>>): IRExpr {
  switch (expr.kind) {
    case 'constant':
      return Object.prototype.hasOwnProperty.call(map, expr.name)
        ? { ...expr, name: map[expr.name]! }
        : expr;
    case 'unary':
      return { ...expr, arg: rewriteExpr(expr.arg, map) };
    case 'binary':
      return { ...expr, left: rewriteExpr(expr.left, map), right: rewriteExpr(expr.right, map) };
    case 'call':
      return { ...expr, args: expr.args.map((arg) => rewriteExpr(arg, map)) };
    default:
      return expr;
  }
}

function rewriteStatement(statement: IRStatement, map: Readonly<Record<string, string>>): IRStatement {
  switch (statement.kind) {
    case 'local_assign':
      return { ...statement, expr: rewriteExpr(statement.expr, map) };
    case 'if_else':
      return {
        ...statement,
        condition: rewriteExpr(statement.condition, map),
        then: statement.then.map((item) => rewriteStatement(item, map)),
        else: statement.else.map((item) => rewriteStatement(item, map)),
      };
    case 'for_loop':
      return {
        ...statement,
        bound: rewriteExpr(statement.bound, map),
        body: statement.body.map((item) => rewriteStatement(item, map)),
      };
    case 'return':
      return { ...statement, values: statement.values.map((value) => rewriteExpr(value, map)) };
    case 'expr':
      return { ...statement, expr: rewriteExpr(statement.expr, map) };
  }
}

/**
 * 将解析后 IR 中仍使用局部名的常量节点改写为实例唯一命名空间键。
 * 返回新的语句数组（不原地修改入参）；无映射时原样返回。
 */
export function rewriteIRConstants(
  statements: readonly IRStatement[],
  map: Readonly<Record<string, string>>,
): IRStatement[] {
  if (Object.keys(map).length === 0) return [...statements];
  return statements.map((statement) => rewriteStatement(statement, map));
}

/**
 * 参数解析阶段（validate 之后、lowerTypedLabels/expandSubsystems 之前）。
 *
 * - 校验 semantic.parameters 并以 config.codegen.defaultInt/defaultFloat 解析默认类型；
 * - 将参数值并入编译器常量表（boundaries.constants / constants），供 Compute 与各阶段使用；
 * - 校验各子模块定义内的局部参数声明与实例 `parameterValues`（类型由定义内部固定）；
 * - 解析根作用域模块参数中的整值标识符引用（x0 / value / ts 等），把数值写回块参数，
 *   并在块参数中保留内部 `__paramRefs` 映射（键 → 参数名）供代码生成识别结构体访问；
 * - 采样周期引用的全局参数必须 tunable=false，否则报 E_PARAM；
 * - Constant.value 引用参数且块未声明 dtype 时，以参数声明类型作为块 dtype（严格类型锚点）。
 * - 子模块定义内部的块参数引用延迟到 expandSubsystems 按实例作用域（全局 + 局部）解析。
 *
 * 纯函数：不修改入参，返回带 resolvedParameters 的新规范化语义。
 */
import type {
  Diagnostic,
  DtypeChoice,
  NormalizedSemantic,
  ResolvedParameter,
  SemanticBlock,
  SubsystemDef,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES, makeDiagnostic } from '@ode/contracts';
import type { DefaultTypes } from './typeRules';
import { resolveDefaultTypes, resolveDtypeChoice, valueFits } from './typeRules';
import {
  isSampleRateParamKey,
  lookupParamValue,
  validateAndResolveParameters,
} from './parameters';
import {
  resolveInstanceParameterValues,
  resolveLocalParameterDeclarations,
  type ResolvedLocalParameterDecl,
} from './localParams';

export interface ResolveParamsResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  semantic?: NormalizedSemantic;
  parameters: Record<string, ResolvedParameter>;
}

/** 作用域内可解析的参数：全局参数（local 缺省/false）或当前实例局部参数（local: true） */
export interface ScopedParameter extends ResolvedParameter {
  readonly local?: boolean;
}

/** 各块允许引用参数的数值型参数键（ts 单独处理） */
const PARAM_KEYS_BY_TYPE: Record<string, readonly string[]> = {
  Integrator: ['x0'],
  UnitDelay: ['x0', 'ts'],
  ZOH: ['ts'],
  Constant: ['value'],
  SignalWrite: ['x0'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapePointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

interface ResolveBlocksResult {
  blocks: SemanticBlock[];
  diagnostics: Diagnostic[];
}

/** SignalWrite / SignalRead 变量名校验（根与定义块统一） */
export function validateSignalVariableNames(
  blocks: readonly SemanticBlock[],
  basePath: string,
  diagnostics: Diagnostic[],
): void {
  blocks.forEach((block, index) => {
    const params = isRecord(block.params) ? block.params : {};
    const type = String(block.type);
    if (type !== 'SignalWrite' && type !== 'SignalRead') return;
    const pathBase = `${basePath}/${index}/params`;
    const rawName = params.name;
    if (typeof rawName !== 'string' || rawName.trim() === '') {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_NAME,
          `${pathBase}/name ${type} 块缺少有效的变量名 name`,
          `${pathBase}/name`,
          { origin: { blockId: block.id } },
        ),
      );
    } else if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawName) || rawName !== rawName.trim()) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_NAME,
          `${pathBase}/name ${type} 变量名非法：${JSON.stringify(rawName)}（需为标识符）`,
          `${pathBase}/name`,
          { origin: { blockId: block.id } },
        ),
      );
    }
  });
}

/**
 * 在给定参数作用域（全局 / 全局 + 实例局部）下解析单个块的参数引用。
 * 局部参数：写回数值、不记入 `__paramRefs`（展开后内联为常量）；全局参数：保留 `__paramRefs`。
 */
export function resolveBlockParameterRefs(
  block: SemanticBlock,
  pathBase: string,
  parameters: Readonly<Record<string, ScopedParameter>>,
  defaults: DefaultTypes,
  diagnostics: Diagnostic[],
): SemanticBlock {
  const params = isRecord(block.params) ? { ...block.params } : {};
  const type = String(block.type);
  const keys = PARAM_KEYS_BY_TYPE[type];
  if (!keys) return { ...block, params };
  const refs: Record<string, string> = {};
  const existingRefs = isRecord(params.__paramRefs) ? params.__paramRefs : {};
  for (const [k, v] of Object.entries(existingRefs)) {
    if (typeof v === 'string') refs[k] = v;
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
    const raw = params[key];
    const lookup = lookupParamValue(raw, parameters);
    if (lookup === undefined || lookup.kind === 'literal' || lookup.kind === 'non-identifier') {
      if (
        lookup?.kind === 'non-identifier' &&
        !(type === 'UnitDelay' || type === 'ZOH') &&
        key !== 'ts' &&
        !Array.isArray(raw)
      ) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `${pathBase}/${key} 参数必须为数值或参数标识符：${JSON.stringify(raw)}`,
            `${pathBase}/${key}`,
            { origin: { blockId: block.id } },
          ),
        );
      }
      continue;
    }
    if (lookup.kind === 'unknown-ref') {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${pathBase}/${key} 引用了未定义的参数 "${lookup.name}"`,
          `${pathBase}/${key}`,
          { origin: { blockId: block.id } },
        ),
      );
      continue;
    }
    const param = lookup.param as ScopedParameter;
    if (isSampleRateParamKey(key) && param.local !== true && param.tunable) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${pathBase}/${key} 采样周期引用的全局参数 "${lookup.name}" 必须不可调（tunable=false）`,
          `${pathBase}/${key}`,
          { origin: { blockId: block.id } },
        ),
      );
    }
    params[key] = param.value;
    if (param.local !== true) refs[key] = lookup.name;
    if (type === 'Constant' && key === 'value') {
      const explicitDtype = params.dtype;
      if (explicitDtype === undefined) {
        params.dtype = param.type;
      } else {
        const resolved = resolveDtypeChoice(explicitDtype as DtypeChoice, defaults);
        if (resolved !== undefined && resolved !== param.type) {
          diagnostics.push(
            makeDiagnostic(
              EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
              `${pathBase}/dtype Constant 块 ${block.id} 的 dtype=${String(explicitDtype)} 与参数 "${lookup.name}" 类型 ${param.type} 不一致（跨类型需插入 Convert 块）`,
              `${pathBase}/dtype`,
              { origin: { blockId: block.id } },
            ),
          );
        }
      }
    }
    if (type === 'SignalWrite' && key === 'x0' && typeof params.dtype === 'string') {
      const resolved = resolveDtypeChoice(params.dtype as DtypeChoice, defaults);
      if (resolved !== undefined && !valueFits(param.value, resolved)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
            `${pathBase}/x0 Signal Write 块 ${block.id} 的初值 ${String(param.value)} 不能表示为 ${resolved}`,
            `${pathBase}/x0`,
            { origin: { blockId: block.id } },
          ),
        );
      }
    }
  }
  if (Object.keys(refs).length > 0) params.__paramRefs = refs;
  return { ...block, params };
}

function resolveRootBlocks(
  blocks: readonly SemanticBlock[],
  basePath: string,
  parameters: Record<string, ResolvedParameter>,
  defaults: DefaultTypes,
  diagnostics: Diagnostic[],
): SemanticBlock[] {
  return blocks.map((block, index) =>
    resolveBlockParameterRefs(block, `${basePath}/${index}/params`, parameters, defaults, diagnostics),
  );
}

/**
 * 解析全局参数、局部参数声明与实例值，并解析根作用域块参数。
 */
export function resolveSemanticParameters(
  normalized: NormalizedSemantic,
  defaults: DefaultTypes = resolveDefaultTypes(undefined),
): ResolveParamsResult {
  const diagnostics: Diagnostic[] = [];
  const legacy: Record<string, number> = {
    ...((isRecord(normalized.boundaries?.constants) ? normalized.boundaries.constants : {}) as Record<string, number>),
    ...((isRecord(normalized.constants) ? normalized.constants : {}) as Record<string, number>),
  };
  const table = validateAndResolveParameters(normalized.parameters, {
    defaults,
    legacyConstants: legacy,
  });
  diagnostics.push(...table.diagnostics);
  const parameters = table.parameters;
  if (!table.ok) {
    return { ok: false, diagnostics, parameters };
  }

  // 1) 子模块定义局部参数声明校验
  const localDecls: Record<string, Record<string, ResolvedLocalParameterDecl>> = {};
  if (normalized.subsystems) {
    for (const [defId, def] of Object.entries(normalized.subsystems)) {
      const declResult = resolveLocalParameterDeclarations(
        (def as SubsystemDef).parameters,
        defaults,
        `/semantic/subsystems/${escapePointer(defId)}/parameters`,
      );
      diagnostics.push(...declResult.diagnostics);
      localDecls[defId] = declResult.declarations;
    }
  }

  // 2) 所有作用域（根 + 各定义）中 Subsystem 实例的 parameterValues 校验
  const validateInstances = (blocks: readonly SemanticBlock[], basePath: string): void => {
    blocks.forEach((block, index) => {
      if (!block || String(block.type) !== 'Subsystem') return;
      const params = isRecord(block.params) ? block.params : {};
      const defId = typeof params.definition === 'string' ? params.definition : '';
      const decls = localDecls[defId];
      if (!decls) return; // 不存在的定义由 validate 报 E_SUBSYSTEM
      const r = resolveInstanceParameterValues(
        decls,
        params.parameterValues,
        `${basePath}/${index}/params/parameterValues`,
        String(block.id ?? ''),
      );
      diagnostics.push(...r.diagnostics);
    });
  };
  validateInstances(normalized.blocks ?? [], '/semantic/blocks');
  if (normalized.subsystems) {
    for (const [defId, def] of Object.entries(normalized.subsystems)) {
      validateInstances(
        (def as SubsystemDef).blocks ?? [],
        `/semantic/subsystems/${escapePointer(defId)}/blocks`,
      );
    }
  }

  // 3) 根作用域块参数解析（全局参数）；定义内块参数在 expandSubsystems 按实例解析
  const blocks = resolveRootBlocks(normalized.blocks ?? [], '/semantic/blocks', parameters, defaults, diagnostics);
  const subsystems: Record<string, SubsystemDef> | undefined = normalized.subsystems
    ? Object.fromEntries(
        Object.entries(normalized.subsystems).map(([defId, def]) => {
          validateSignalVariableNames(
            def.blocks ?? [],
            `/semantic/subsystems/${escapePointer(defId)}/blocks`,
            diagnostics,
          );
          return [defId, { ...def }];
        }),
      )
    : undefined;

  const mergedConstants = { ...legacy, ...table.constants };
  const next: NormalizedSemantic = {
    ...normalized,
    blocks,
    boundaries: { ...normalized.boundaries, constants: mergedConstants },
    constants: mergedConstants,
    ...(subsystems ? { subsystems } : {}),
    ...(Object.keys(parameters).length > 0 ? { resolvedParameters: parameters } : {}),
  };
  const ok = !diagnostics.some((d) => d.severity === 'error');
  return ok ? { ok, diagnostics, semantic: next, parameters } : { ok, diagnostics, parameters };
}

export default resolveSemanticParameters;

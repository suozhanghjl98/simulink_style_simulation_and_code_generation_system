/**
 * 全局参数解析阶段（validate 之后、lowerTypedLabels/expandSubsystems 之前）。
 *
 * - 校验 semantic.parameters 并以 config.codegen.defaultInt/defaultFloat 解析默认类型；
 * - 将参数值并入编译器常量表（boundaries.constants / constants），供 Compute 与各阶段使用；
 * - 解析模块参数中的整值标识符引用（x0 / value / ts 等），把数值写回块参数，
 *   并在块参数中保留内部 `__paramRefs` 映射（键 → 参数名）供代码生成识别结构体访问；
 * - 采样周期引用的参数必须 tunable=false，否则报 E_PARAM；
 * - Constant.value 引用参数且块未声明 dtype 时，以参数声明类型作为块 dtype（严格类型锚点）。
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

export interface ResolveParamsResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  semantic?: NormalizedSemantic;
  parameters: Record<string, ResolvedParameter>;
}

/** 各块允许引用全局参数的数值型参数键（ts 单独处理） */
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

function resolveBlocks(
  blocks: readonly SemanticBlock[],
  basePath: string,
  parameters: Record<string, ResolvedParameter>,
  defaults: DefaultTypes,
  diagnostics: Diagnostic[],
): SemanticBlock[] {
  return blocks.map((block, index) => {
    const params = isRecord(block.params) ? { ...block.params } : {};
    const type = String(block.type);
    const pathBase = `${basePath}/${index}/params`;
    if (type === 'SignalWrite' || type === 'SignalRead') {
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
    }
    const keys = PARAM_KEYS_BY_TYPE[type];
    if (!keys) return { ...block, params };
    const refs: Record<string, string> = {};
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
      const raw = params[key];
      const lookup = lookupParamValue(raw, parameters);
      if (lookup === undefined || lookup.kind === 'literal' || lookup.kind === 'non-identifier') {
        if (
          lookup?.kind === 'non-identifier' &&
          !(type === 'UnitDelay' || type === 'ZOH') &&
          key !== 'ts'
        ) {
          diagnostics.push(
            makeDiagnostic(
              EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
              `${pathBase}/${key} 参数必须为数值或全局参数标识符：${JSON.stringify(raw)}`,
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
            `${pathBase}/${key} 引用了未定义的全局参数 "${lookup.name}"`,
            `${pathBase}/${key}`,
            { origin: { blockId: block.id } },
          ),
        );
        continue;
      }
      const param = lookup.param;
      if (isSampleRateParamKey(key) && param.tunable) {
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
      refs[key] = lookup.name;
      if (type === 'Constant' && key === 'value') {
        const explicitDtype = params.dtype;
        if (explicitDtype === undefined) {
          params.dtype = param.type;
        } else {
          const resolved = resolveDtypeChoice(explicitDtype, defaults);
          if (resolved !== undefined && resolved !== param.type) {
            diagnostics.push(
              makeDiagnostic(
                EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
                `${pathBase}/dtype Constant 块 ${block.id} 的 dtype=${String(explicitDtype)} 与全局参数 "${lookup.name}" 类型 ${param.type} 不一致（跨类型需插入 Convert 块）`,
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
  });
}

/**
 * 解析全局参数与模块参数引用。
 * 输入为 validate 产出的规范化语义；无参数时原样返回（仅补齐空 resolvedParameters 省略）。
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

  const blocks = resolveBlocks(normalized.blocks ?? [], '/semantic/blocks', parameters, defaults, diagnostics);
  const subsystems: Record<string, SubsystemDef> | undefined = normalized.subsystems
    ? Object.fromEntries(
        Object.entries(normalized.subsystems).map(([defId, def]) => [
          defId,
          {
            ...def,
            blocks: resolveBlocks(
              def.blocks ?? [],
              `/semantic/subsystems/${escapePointer(defId)}/blocks`,
              parameters,
              defaults,
              diagnostics,
            ),
          },
        ]),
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

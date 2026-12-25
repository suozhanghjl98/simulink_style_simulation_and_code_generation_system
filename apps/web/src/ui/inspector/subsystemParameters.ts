/**
 * 子模块检查器的局部参数表单辅助（纯函数）。
 *
 * 局部参数的类型由子模块定义内部固定（SubsystemDef.parameters），
 * 所有参数在定义内部可见，但仅勾选 external（外部设置）的参数暴露到实例检查器，
 * 按声明类型生成输入控件并编辑块参数 params.parameterValues：
 *  - 数值/整型按类型给出整数约束与取值范围提示；
 *  - bool 以 0/1 数值选择呈现（与语义层数值存储一致）；
 *  - 定义提供 default 时预填缺省值；勾选外部设置且无缺省值的参数必填。
 */
import type {
  Command,
  DtypeChoice,
  EnableSpec,
  JsonSchema,
  LocalParameterDecl,
  SemanticConfig,
  SubsystemDef,
} from '@ode/contracts';
import { DTYPE_CHOICE_LABELS } from '@ode/contracts';

/** 前端只做控件约束展示（与编译期类型范围同口径；不引入编译器实现） */
const INT_RANGE_BY_TYPE: Readonly<Record<string, readonly [number, number]>> = {
  int8: [-128, 127],
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
  uint8: [0, 255],
  uint16: [0, 65535],
  uint32: [0, 4294967295],
};
const FLOAT32_MAX_VALUE = 3.4028234663852886e38;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveLocalType(
  choice: DtypeChoice,
  config: SemanticConfig | undefined,
): string | undefined {
  if (choice === 'defaultFloat') return config?.codegen?.defaultFloat ?? 'float64';
  if (choice === 'defaultInt') return config?.codegen?.defaultInt ?? 'int32';
  if (choice === 'bool' || choice === 'float32' || choice === 'float64') return choice;
  if (Object.prototype.hasOwnProperty.call(INT_RANGE_BY_TYPE, choice)) return choice;
  return undefined;
}

function typeLabel(choice: DtypeChoice): string {
  return DTYPE_CHOICE_LABELS[choice] ?? String(choice);
}

/** 定义局部参数表 → 仅 external=true 的参数生成 params.parameterValues 表单 Schema */
export function subsystemParameterValuesSchema(
  declarations: Record<string, LocalParameterDecl> | undefined,
  config: SemanticConfig | undefined,
): JsonSchema | undefined {
  if (!declarations) return undefined;
  const names = Object.keys(declarations).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (names.length === 0) return undefined;
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const name of names) {
    const decl = declarations[name];
    if (!decl || typeof decl !== 'object' || decl.external !== true) continue;
    const declaredType = decl.type as DtypeChoice;
    const resolved = resolveLocalType(declaredType, config) ?? 'float64';
    const hasDefault = typeof decl.default === 'number' && Number.isFinite(decl.default);
    const title = `${name} · ${typeLabel(declaredType)}`;
    let prop: JsonSchema;
    if (resolved === 'bool') {
      prop = {
        title,
        type: 'number',
        enum: [0, 1],
        ...(hasDefault ? { default: decl.default } : {}),
      };
    } else if (resolved === 'float32' || resolved === 'float64') {
      prop = {
        title,
        type: 'number',
        ...(resolved === 'float32' ? { maximum: FLOAT32_MAX_VALUE } : {}),
        ...(hasDefault ? { default: decl.default } : {}),
      };
    } else {
      const range = INT_RANGE_BY_TYPE[resolved];
      prop = {
        title,
        type: 'integer',
        ...(range ? { minimum: range[0], maximum: range[1] } : {}),
        ...(hasDefault ? { default: decl.default } : {}),
      };
    }
    properties[name] = prop;
    if (!hasDefault) required.push(name);
  }
  if (Object.keys(properties).length === 0) return undefined;
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: '局部参数',
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  };
}

/**
 * 块参数 → 检查器表单初值：仅保留勾选外部设置的参数，补入定义缺省值
 * （未显式给定的参数才补），以匹配局部参数表单 Schema。
 */
export function subsystemInspectorParams(
  blockParams: Record<string, unknown>,
  declarations: Record<string, LocalParameterDecl> | undefined,
): Record<string, unknown> {
  if (!declarations) return {};
  const names = Object.keys(declarations);
  if (names.length === 0) return {};
  const raw = isRecord(blockParams.parameterValues) ? blockParams.parameterValues : {};
  const parameterValues: Record<string, unknown> = {};
  for (const name of names) {
    const decl = declarations[name];
    if (!decl || decl.external !== true) continue;
    if (raw[name] !== undefined) {
      parameterValues[name] = raw[name];
    } else if (typeof decl.default === 'number' && Number.isFinite(decl.default)) {
      parameterValues[name] = decl.default;
    }
  }
  return { parameterValues };
}

/** 定义局部参数表签名：用于检查器在定义参数变更时重建 */
export function subsystemParametersSignature(
  declarations: Record<string, LocalParameterDecl> | undefined,
): string {
  if (!declarations) return '';
  return Object.keys(declarations)
    .sort()
    .map((name) => `${name}:${String(declarations[name]?.type)}:${String(declarations[name]?.default ?? '')}:${declarations[name]?.external === true ? '1' : '0'}`)
    .join('|');
}

/** §3.0 已裁定契约 EnableSpec 的读取视图（允许透传其它配置字段） */
export type SubsystemEnableConfig = EnableSpec & Record<string, unknown>;

/** 读取定义使能配置；未配置即禁止使能端口 */
export function subsystemEnableOf(def: SubsystemDef | undefined): SubsystemEnableConfig | undefined {
  if (!isRecord(def)) return undefined;
  const enable = (def as unknown as Record<string, unknown>).enable;
  return isRecord(enable) ? (enable as SubsystemEnableConfig) : undefined;
}

/** 归一化「禁用→使能时状态」：默认 'hold' */
export function normalizeStatesWhenEnabling(value: unknown): 'hold' | 'reset' {
  return value === 'reset' ? 'reset' : 'hold';
}

/** 构造检查器统一命令：enable 为 undefined/null 时删除 SubsystemDef.enable */
export function subsystemEnableCommand(
  definitionId: string,
  enable: SubsystemEnableConfig | undefined | null,
): Command {
  return {
    kind: 'set-subsystem-enable',
    // 禁用时需级联删除指向使能端口的连线与视图折点，故同时写 semantic/view
    target: 'both',
    scope: definitionId,
    payload: { enable: enable ?? undefined },
  };
}

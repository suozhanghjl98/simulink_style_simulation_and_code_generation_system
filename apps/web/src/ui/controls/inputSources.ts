/**
 * T22 `set_param` 目标白名单：只作用于可调输入源。
 *
 * 冻结契约语义（03 号 2.6 / 4 节、02 号 1.2.5）：
 *  - `constants` / `semantic.constants` 是编译器常量表，编译期内联，不可调；
 *  - `ExecutablePlan.inputSources` 是"作为函数输入传入的可调量"，生成代码中
 *    位于 `ModelIn`；`InputSourceDef.tunable === false` 表示该输入源不可在线修改；
 *  - 改 `h` 会触发 `k_min = T_min/h` 与 `rateGroups` 重算，不满足整除由后端报
 *    `E_RATE`；本卡只做目标合法性检查，不做任何前端语义计算。
 */
import type { Diagnostic, ExecutablePlan, InputDecl, InputSourceDef } from '@ode/contracts';

/**
 * 冻结契约 `EXTENDED_DIAGNOSTIC_CODES.E_PARAM`（constants.ts）与
 * `makeDiagnostic`（diagnostics.ts）的本地纯函数等价实现：根 vitest 配置未
 * 给 `@ode/contracts` 配 resolve.alias，值导入无法在测试中解析，故此处只做
 * type-only 契约导入 + 与冻结常量同值的本地构造，绝不改动契约目录。
 */
const E_PARAM = 'E_PARAM' as const;

function paramDiagnostic(message: string, path: string, signal: string): Diagnostic {
  return {
    code: E_PARAM,
    severity: 'error', // DIAGNOSTIC_SEVERITY.E_PARAM === 'error'
    message,
    path,
    origin: { signal },
  };
}

export interface TunableInput {
  name: string;
  tunable: boolean;
  defaultValue?: number;
  type?: string;
  blockId?: string;
}

/** 允许注入 plan 片段 / inputSources 表 / boundaries.inputs / 名称集合。 */
export type InputSourceSpec =
  | Pick<ExecutablePlan, 'inputSources'>
  | Record<string, InputSourceDef>
  | readonly InputDecl[]
  | ReadonlyMap<string, TunableInput>
  | readonly string[]
  | undefined;

/** `tunable` 缺省即视为可调（inputSources 本身即"可调量"集合）。 */
function isTunable(flag: boolean | undefined): boolean {
  return flag !== false;
}

export function normalizeInputSources(spec: InputSourceSpec): Map<string, TunableInput> {
  const result = new Map<string, TunableInput>();
  if (!spec) return result;

  if (spec instanceof Map) {
    for (const [name, def] of spec) {
      if (isTunable(def.tunable)) result.set(name, { ...def, name, tunable: true });
    }
    return result;
  }
  if (Array.isArray(spec)) {
    for (const entry of spec) {
      if (typeof entry === 'string') {
        result.set(entry, { name: entry, tunable: true });
      } else {
        const decl = entry as InputDecl;
        if (isTunable(decl.tunable)) {
          result.set(decl.name, {
            name: decl.name,
            tunable: true,
            // 数组默认值待初值展开阶段（P1/P3）支持，P0 仅接受标量
            ...(typeof decl.default === 'number' ? { defaultValue: decl.default } : {}),
            ...(decl.type !== undefined ? { type: decl.type } : {}),
          });
        }
      }
    }
    return result;
  }
  // `'inputSources' in spec` 在联合类型上会同时命中 Record 的索引键，故显式收窄。
  const table: Record<string, InputSourceDef> =
    'inputSources' in spec && spec.inputSources
      ? (spec.inputSources as Record<string, InputSourceDef>)
      : (spec as Record<string, InputSourceDef>);
  for (const [key, def] of Object.entries(table ?? {})) {
    const name = def?.name ?? key;
    if (!isTunable(def?.tunable)) continue;
    result.set(name, {
      name,
      tunable: true,
      ...(def?.defaultValue !== undefined ? { defaultValue: def.defaultValue } : {}),
      ...(def?.type !== undefined ? { type: def.type } : {}),
      ...(def?.blockId !== undefined ? { blockId: def.blockId } : {}),
    });
    // 键与 def.name 都可作为 set_param 的名字（生成代码中位于 ModelIn）。
    if (key !== name) result.set(key, { ...result.get(name) as TunableInput, name: key });
  }
  return result;
}

function pointerSegment(name: string): string {
  return name.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * 本地非法目标拒绝：不发送命令、不消耗 seq。
 * 返回诊断（E_PARAM / error）而非抛异常，便于 UI 直接回显。
 */
export function validateSetParamTarget(
  name: string,
  value: number,
  allowed: ReadonlyMap<string, TunableInput>,
): Diagnostic | undefined {
  const basePath = `/solver/set_param/${pointerSegment(name)}`;
  if (!allowed.has(name)) {
    const names = [...allowed.keys()].sort();
    return paramDiagnostic(
      `set_param 只作用于可调输入源（inputSources / ModelIn）："${name}" 不是可调输入源；可用：${names.join(', ') || '(无)'}。编译器常量、状态初值、探针与未声明的 h 均不可调。`,
      basePath,
      name,
    );
  }
  if (!Number.isFinite(value)) {
    return paramDiagnostic(
      `set_param 只作用于可调输入源："${name}" 需要有限数值，收到 ${String(value)}。`,
      `${basePath}/value`,
      name,
    );
  }
  return undefined;
}

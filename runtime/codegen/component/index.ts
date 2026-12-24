/**
 * 子模块 → C99 组件代码生成入口。
 *
 * 流程（任一阶段出现错误即停止且不产出任何文件）：
 *   1. 目标校验：semantic.config.codegen.targets 至多一个根层 Subsystem；
 *   2. 提取：嵌套子模块 / Goto-From / 接口标签展平，检测连续内容（Integrator/ZOH）；
 *   3. 类型推定：9 种标量类型、状态/端口必填 dtype、Constant 上下文适配与缺省、
 *      TypeSpec 恒等断言、Convert 显式转换、算子类型矩阵；
 *   4. 调度：组合块拓扑序（无状态环报错）、1/z 周期倍率与多速率计数周期 LCM；
 *   5. 发射：固定接口 `void init(State *state)` 与
 *      `void step(State *state, const In *in, Out *out)`。
 *
 * 纯函数；输入 semantic 不被修改，不读写任何全局可变状态。
 */
import type {
  DataType,
  Diagnostic,
  FunctionRegistry,
  Semantic,
} from '../../../packages/contracts/src/index';
import { functionRegistry as defaultFunctionRegistry } from '../../../packages/blockspecs/src/index';
import {
  checkComponentInvariants,
  detectLocalNameCollisions,
  emitComponentC,
  planComponentSchedule,
  type ComponentCodegenReport,
  type ComponentEmitResult,
} from './emit';
import { extractComponentGraph, selectTarget } from './extract';
import { inferComponentTypes } from './infer';
import { resolveDefaultTypes } from './types';

export interface ComponentCodegenOptions {
  /** 生成文件/头文件保护前缀；缺省取目标块 ID */
  name?: string;
  registry?: FunctionRegistry;
}

export interface ComponentCodegenResult {
  ok: boolean;
  files: { name: string; content: string }[];
  diagnostics: Diagnostic[];
  /** targets 缺省或为空：未配置生成目标，不产出文件且不算失败 */
  skipped?: boolean;
  header?: string;
  source?: string;
  code?: string;
  report?: ComponentCodegenReport;
  invariantIssues: string[];
}

function failure(diagnostics: Diagnostic[]): ComponentCodegenResult {
  return { ok: false, files: [], diagnostics, invariantIssues: [] };
}

/** 组件代码生成主入口：验证 → 提取 → 类型推定 → 调度 → 发射 */
export function generateSubsystemC99(
  semantic: Semantic,
  options: ComponentCodegenOptions = {},
): ComponentCodegenResult {
  const registry = options.registry ?? defaultFunctionRegistry;
  const target = selectTarget(semantic);
  if (!target.ok) return failure(target.diagnostics);
  if (target.skipped || !target.targetId || !target.defId || !target.def) {
    return { ok: true, files: [], diagnostics: [], skipped: true, invariantIssues: [] };
  }

  const defaults = resolveDefaultTypes(semantic.config?.codegen);
  const extracted = extractComponentGraph(semantic, {
    targetId: target.targetId,
    defId: target.defId,
    def: target.def,
    registry,
    defaults,
  });
  if (!extracted.ok || !extracted.graph) {
    return failure([...target.diagnostics, ...extracted.diagnostics]);
  }
  const graph = extracted.graph;

  const inferred = inferComponentTypes(graph, { defaults, registry });
  // 调度（含组合环/多速率校验）不依赖类型推定结果：先判定结构错误，
  // 使未经类型锚定的组合环仍能报 E_CODEGEN_LOOP 而非仅报类型未定。
  const schedule = planComponentSchedule(graph, graph.blocks);
  if (!schedule.ok) {
    return failure([...inferred.diagnostics, ...schedule.diagnostics]);
  }
  if (!inferred.ok) {
    return failure([...target.diagnostics, ...extracted.diagnostics, ...graph.warnings, ...inferred.diagnostics]);
  }
  const identifierDiagnostics = detectLocalNameCollisions(graph, inferred);
  if (identifierDiagnostics.length > 0) {
    return failure([...inferred.diagnostics, ...identifierDiagnostics]);
  }

  let emitted: ComponentEmitResult;
  try {
    emitted = emitComponentC(graph, inferred, schedule, { name: options.name, defaults });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure([
      ...inferred.diagnostics,
      {
        code: 'E_CODEGEN_UNSUPPORTED',
        severity: 'error',
        message: `组件代码发射失败：${message}`,
        path: '/semantic/config/codegen',
      },
    ]);
  }
  const invariantIssues = checkComponentInvariants(emitted.code);
  if (invariantIssues.length > 0) {
    return failure([
      ...inferred.diagnostics,
      ...invariantIssues.map((message) => ({
        code: 'E_CODEGEN_UNSUPPORTED',
        severity: 'error' as const,
        message: `生成代码违反组件不变式：${message}`,
        path: '/semantic/config/codegen',
      })),
    ]);
  }
  return {
    ok: true,
    files: emitted.files,
    diagnostics: [
      ...inferred.diagnostics,
      ...schedule.diagnostics,
      ...graph.warnings,
      ...extracted.diagnostics.filter((d) => d.severity === 'info'),
    ],
    header: emitted.header,
    source: emitted.source,
    code: emitted.code,
    report: emitted.report,
    invariantIssues: [],
  };
}

/** 便捷别名：与旧 generateC99 命名空间区分 */
export const generateComponentC99 = generateSubsystemC99;

export { checkComponentInvariants } from './emit';
export { inferComponentTypes } from './infer';
export { extractComponentGraph, selectTarget } from './extract';
export { planComponentSchedule } from './emit';
export type { ComponentGraph } from './extract';
export type { InferenceResult } from './infer';
export type { ComponentCodegenReport } from './emit';
export { DEFAULT_FLOAT_TYPE, DEFAULT_INT_TYPE } from './types';
export { DATA_TYPES } from '../../../packages/contracts/src/index';
export type { DataType };

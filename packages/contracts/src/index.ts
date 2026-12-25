/**
 * @ode/contracts —— T00 冻结契约统一入口（W0 之后只读）。
 * 后续任务可直接 `import type { ComputePlan, Diagnostic, SolverRuntime } from '@ode/contracts'`
 * （tsconfig.paths 已映射），或按相对路径从 `packages/contracts/src/` 导入子模块。
 *
 * 覆盖：四份 JSON Schema 对应 TS 类型、BlockSpec/FunctionSpec、Diagnostic、
 * 中间 IR、编译阶段签名、SolverRuntime/Command/AppStore/EditorAdapter、
 * 诊断码与版本常量、语义哈希与 Schema 校验工具。
 */
export * from './constants';
export * from './model';
export * from './plans';
export * from './registry';
export * from './diagnostics';
export * from './ir';
export * from './pipeline';
export * from './runtime';
export * from './schema';
export * from './semanticHash';
export * from './shape';

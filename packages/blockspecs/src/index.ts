/**
 * @ode/blockspecs —— T01 公开入口（W2 的 T10/T13 只读消费）。
 *
 * 用法：
 *   import { functionRegistry, getFunctionSpec, compilerRegistry } from
 *     '<repo>/packages/blockspecs/src/index.ts';
 *   const spec = getFunctionSpec('add');       // FunctionSpec | undefined
 *   spec?.eval(...args);                       // 纯函数
 *   applyCodegenTemplate(spec, ['v[0]', 'v[1]']); // C99 表达式
 *
 * 所有导出的注册表均为冻结单例；不含几何/颜色字段，不含可变全局状态。
 */
export * from './blocks';
export * from './blockPorts';
export * from './computePorts';
export * from './structural';
export * from './functions';
export * from './jsonSchema';
export * from './registry';

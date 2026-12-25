/**
 * matlab-subset 方言前端统一入口（供后续 dispatch.ts 与张量 IR 层接入）。
 * 仅含纯函数，不修改既有 odepy v1 标量路径。
 */
export * from './ast';
export * from './diagnostics';
export * from './lexer';
export * from './header';
export * from './parser';
export * from './interp';

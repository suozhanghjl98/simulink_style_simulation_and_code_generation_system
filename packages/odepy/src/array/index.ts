/**
 * 双方言共用张量层统一入口（纯 TypeScript，无全局可变状态）。
 *
 * 接入顺序：前端 AST → ShapeTable + TExpr/TStmt 构造器 → expandStatements / expandProgram
 * → 既有标量 IRExpr / IRStatement（packages/contracts/src/ir.ts）→ compiler/body → C99。
 */
export * from './diagnostics';
export * from './shapeTable';
export * from './tensor';
export * from './unroll';

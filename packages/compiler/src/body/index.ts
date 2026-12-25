/**
 * T04 受限函数体解析与流程静态展开分析（统一出口）。
 * 冻结签名实现：elaborateBody(flattened, registry) -> ElaborateBodyResult。
 */
export { elaborateBody } from './elaborateBody';
export { default } from './elaborateBody';
export type { ShapedFunctionBodyIR, ShapedElaborateBodyResult } from './elaborateBody';
export { parseBody, normalizeStatements, inferExprType } from './parser';
export type {
  BodyViolation,
  BodyViolationCode,
  ParseContext,
  ParsedBody,
  StatementRange,
} from './parser';
export { analyzeFlow, unrollStatements, loopBodySlotDemand, MAX_STATIC_UNROLL } from './flow';
export type { FlowAnalysis, FlowWarningSeed } from './flow';
export { staticValue, exprTempCount } from './staticEval';
export type { StaticContext } from './staticEval';
export { emitOpNodes, DEFAULT_BODY_PERIOD } from './nodes';
export type { NodeEmitContext } from './nodes';
export { tokenize, BodySyntaxError, BODY_KEYWORDS } from './lexer';
export type { Token, TokenKind } from './lexer';
export { createMockFunctionRegistry, MOCK_FUNCTION_SPECS } from './mockRegistry';

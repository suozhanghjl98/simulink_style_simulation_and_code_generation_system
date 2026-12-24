/**
 * Compute 函数体语言分发（冻结契约）。
 *
 * language !== 'odepy' 时直接委托既有 parseBody；language === 'odepy' 时
 * 走 ODEPy 前端并返回同类型 ParsedBody。类型一律从 '../../compiler/src/body/parser'
 * 相对引入（Vitest 未注册 @ode/* 别名）。
 */
import { parseBody, type ParseContext, type ParsedBody } from '../../compiler/src/body/parser';
import { lowerOdePy } from './lower';
import { parseOdePyProgram } from './parser';

export function parseBodyForLanguage(
  source: string,
  language: string | undefined,
  ctx: ParseContext,
): ParsedBody {
  if (language !== 'odepy') return parseBody(source, ctx);
  const { ast, diagnostics } = parseOdePyProgram(source);
  return lowerOdePy(ast, diagnostics, ctx);
}

export type { ParseContext, ParsedBody };

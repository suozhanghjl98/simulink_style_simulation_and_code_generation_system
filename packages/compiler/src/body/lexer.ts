/**
 * T04 受限函数体词法分析（独占写 packages/compiler/src/body/**）。
 *
 * 只识别受限子集所需的 token；每个 token 带函数体内字符区间 [start, end)，
 * 供 T20 按 Diagnostic.offset 高亮。词法层不做语义判定，纯函数、无全局状态。
 */
export type TokenKind = 'number' | 'ident' | 'keyword' | 'symbol' | 'eof';

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
}

/** 语法错误带字符区间；由 parser 转成 E_BODY_SYNTAX 诊断 */
export class BodySyntaxError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = 'BodySyntaxError';
    this.start = start;
    this.end = end;
  }
}

/** 受限子集保留字；其余一律作为标识符处理 */
export const BODY_KEYWORDS: ReadonlySet<string> = new Set([
  'let',
  'const',
  'if',
  'else',
  'for',
  'return',
  'true',
  'false',
  // 受限子集明令禁止的结构；保留字便于给出准确的 E_COMPUTE_STATE 诊断
  'static',
  'persistent',
  'global',
  'var',
  'function',
  'while',
  'do',
  'switch',
  'class',
  'new',
  'delete',
  'try',
  'throw',
  'async',
  'await',
  'import',
  'export',
]);

/** 多字符符号按最长匹配；单字符符号在 punctuation 中 */
const MULTI_CHAR_SYMBOLS = ['<=', '>=', '==', '!=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '=>', '**'];
const PUNCTUATION = new Set([
  '(', ')', '{', '}', '[', ']', ';', ',', '.', ':', '?',
  '+', '-', '*', '/', '%', '^', '!', '=', '<', '>', '&', '|', '~',
]);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}
function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}
function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/** 词法分析；注释（// 与 /* *\/）与空白被丢弃，不产生 token */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // 行注释 / 块注释
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      if (i >= n) throw new BodySyntaxError('未闭合的块注释', start, n);
      i += 2;
      continue;
    }

    const start = i;
    if (isDigit(ch) || (ch === '.' && isDigit(source[i + 1] ?? ''))) {
      if (ch === '.') i += 1;
      while (i < n && isDigit(source[i]!)) i += 1;
      if (source[i] === '.') {
        i += 1;
        while (i < n && isDigit(source[i]!)) i += 1;
      }
      if (source[i] === 'e' || source[i] === 'E') {
        const expStart = i;
        i += 1;
        if (source[i] === '+' || source[i] === '-') i += 1;
        if (!isDigit(source[i] ?? '')) {
          throw new BodySyntaxError('指数部分缺少数字', expStart, i);
        }
        while (i < n && isDigit(source[i]!)) i += 1;
      }
      tokens.push({ kind: 'number', text: source.slice(start, i), start, end: i });
      continue;
    }
    if (isIdentStart(ch)) {
      i += 1;
      while (i < n && isIdentPart(source[i]!)) i += 1;
      const text = source.slice(start, i);
      tokens.push({ kind: BODY_KEYWORDS.has(text) ? 'keyword' : 'ident', text, start, end: i });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (MULTI_CHAR_SYMBOLS.includes(two)) {
      i += 2;
      tokens.push({ kind: 'symbol', text: two, start, end: i });
      continue;
    }
    if (PUNCTUATION.has(ch)) {
      i += 1;
      tokens.push({ kind: 'symbol', text: ch, start, end: i });
      continue;
    }
    throw new BodySyntaxError(`非法字符 "${ch}"`, start, start + 1);
  }
  tokens.push({ kind: 'eof', text: '', start: n, end: n });
  return tokens;
}

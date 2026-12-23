/**
 * 受限 Python 子集词法分析（独占写 packages/compiler/src/body/lexer.ts）。
 *
 * 生成带字符区间的 token（供 T20 按 Diagnostic.offset 高亮），并合成
 * newline / indent / dedent 供缩进块解析；纯函数、无全局状态。
 */
export type TokenKind =
  | 'number'
  | 'ident'
  | 'keyword'
  | 'symbol'
  | 'newline'
  | 'indent'
  | 'dedent'
  | 'eof';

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

/** 受限 Python 子集保留字；其余一律作为标识符处理 */
export const BODY_KEYWORDS: ReadonlySet<string> = new Set([
  'def',
  'if',
  'elif',
  'else',
  'for',
  'in',
  'return',
  'and',
  'or',
  'not',
  'True',
  'False',
  'true',
  'false',
  // 明确禁止的结构（给出准确的 E_COMPUTE_STATE 诊断）
  'static',
  'persistent',
  'global',
  'nonlocal',
  'var',
  'let',
  'function',
  'while',
  'do',
  'switch',
  'class',
  'lambda',
  'with',
  'try',
  'except',
  'finally',
  'yield',
  'async',
  'await',
  'import',
  'from',
  'new',
  'delete',
  'throw',
]);

const MULTI_CHAR_SYMBOLS = ['**', '<=', '>=', '==', '!='];
const PUNCTUATION = new Set([
  '(', ')', '[', ']', '{', '}', ';', ',', '.', ':',
  '+', '-', '*', '/', '%', '^', '!', '=', '<', '>', '&', '|', '~', '?',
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

/** 词法分析：注释（#）与空行被跳过；缩进仅允许空格 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const indents: number[] = [0];
  const n = source.length;
  let i = 0;
  let atLineStart = true;
  let parenDepth = 0;

  const pushDedents = (lineStart: number, spaces: number): void => {
    while (indents.length > 1 && spaces < indents[indents.length - 1]!) {
      indents.pop();
      tokens.push({ kind: 'dedent', text: '', start: lineStart, end: lineStart + spaces });
    }
    if (spaces !== indents[indents.length - 1]!) {
      throw new BodySyntaxError('缩进不一致：dedent 必须回到已有缩进层级', lineStart, lineStart + spaces);
    }
  };

  while (i < n) {
    if (atLineStart) {
      if (parenDepth > 0) {
        // 括号内换行视为续行：跳过缩进与空白
        while (i < n && (source[i] === ' ' || source[i] === '\t')) i += 1;
        if (i < n && source[i] !== '\n' && source[i] !== '\r') atLineStart = false;
        continue;
      }
      const lineStart = i;
      let spaces = 0;
      while (i < n && (source[i] === ' ' || source[i] === '\t')) {
        if (source[i] === '\t') {
          throw new BodySyntaxError('缩进仅允许空格（不允许 Tab）', i, i + 1);
        }
        spaces += 1;
        i += 1;
      }
      if (i >= n) break;
      // 空行 / 纯注释行不影响缩进
      if (source[i] === '\n' || source[i] === '\r') {
        if (source[i] === '\r' && source[i + 1] === '\n') i += 2;
        else i += 1;
        continue;
      }
      if (source[i] === '#') {
        while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
        if (i < n) {
          if (source[i] === '\r' && source[i + 1] === '\n') i += 2;
          else i += 1;
        }
        continue;
      }
      const current = indents[indents.length - 1]!;
      if (spaces > current) {
        indents.push(spaces);
        tokens.push({ kind: 'indent', text: '', start: lineStart, end: lineStart + spaces });
      } else if (spaces < current) {
        pushDedents(lineStart, spaces);
      }
      atLineStart = false;
    }

    const ch = source[i]!;
    if (ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      const start = i;
      if (ch === '\r' && source[i + 1] === '\n') i += 2;
      else i += 1;
      if (parenDepth === 0) {
        tokens.push({ kind: 'newline', text: '\n', start, end: i });
        atLineStart = true;
      }
      continue;
    }
    // 行注释与块注释兼容：// 行注释、/* ... */ 块注释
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
      if (ch === '(' || ch === '[') parenDepth += 1;
      if (ch === ')' || ch === ']') parenDepth = Math.max(0, parenDepth - 1);
      tokens.push({ kind: 'symbol', text: ch, start, end: i });
      continue;
    }
    throw new BodySyntaxError(`非法字符 "${ch}"`, start, start + 1);
  }

  // EOF：补齐 dedent 并结束
  while (indents.length > 1) {
    indents.pop();
    tokens.push({ kind: 'dedent', text: '', start: n, end: n });
  }
  tokens.push({ kind: 'eof', text: '', start: n, end: n });
  return tokens;
}

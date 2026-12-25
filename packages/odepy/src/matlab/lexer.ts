/**
 * matlab-subset 词法分析器（docs/15 §5.1）。
 *
 * 产出带 start/end 字符区间的 Token；缩进不参与语法，% 至行尾为注释，
 * 行首 %#pragma 单独成 token。支持 1-based 下标与切片所需的 ':'，
 * 逐元素算子 .* ./ .^ 与转置 '。输入偏移相对 Compute.params.body。
 */
import { pushDiagnostic, type MatlabDiagnostic } from './diagnostics';

export type MatlabTokenKind =
  | 'number'
  | 'ident'
  | 'keyword'
  | 'symbol'
  | 'pragma'
  | 'newline'
  | 'eof';

export interface MatlabToken {
  kind: MatlabTokenKind;
  text: string;
  start: number;
  end: number;
}

export class MatlabSyntaxError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = 'MatlabSyntaxError';
    this.start = start;
    this.end = end;
  }
}

/** MATLAB 子集关键字；跨方言关键字保留为 keyword 以便定向诊断 */
export const MATLAB_KEYWORDS: ReadonlySet<string> = new Set([
  'function', 'if', 'elseif', 'else', 'for', 'end', 'true', 'false',
  'def', 'elif', 'import', 'from', 'as', 'return', 'and', 'or', 'not',
  'True', 'False', 'None', 'while', 'class', 'lambda', 'global', 'static',
  'persistent', 'yield', 'pass', 'try', 'except', 'with', 'in', 'range',
]);

const MULTI_CHAR_SYMBOLS = [
  '.*', './', '.^', '~=', '==', '<=', '>=', '&&', '||',
] as const;

const PUNCTUATION = new Set([
  '(', ')', '[', ']', ';', ',', ':', '.',
  '+', '-', '*', '/', '^', '=', '<', '>', '~', '@', "'",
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

/** 词法分析；非法字符记录诊断并就地替换为空格以保持后续 offset 不变 */
export function tokenizeMatlab(
  source: string,
  diagnostics?: MatlabDiagnostic[],
): MatlabToken[] {
  const tokens: MatlabToken[] = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ kind: 'newline', text: '\n', start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (ch === '%') {
      const start = i;
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
      const text = source.slice(start, i);
      if (/^%#pragma\b/i.test(text)) {
        tokens.push({ kind: 'pragma', text, start, end: i });
      }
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
          const message = '科学计数法指数部分缺少数字';
          if (diagnostics) pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', message, { start: expStart, end: i });
          else throw new MatlabSyntaxError(message, expStart, i);
          continue;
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
      tokens.push({
        kind: MATLAB_KEYWORDS.has(text) ? 'keyword' : 'ident',
        text,
        start,
        end: i,
      });
      continue;
    }
    const two = source.slice(i, i + 2);
    if ((MULTI_CHAR_SYMBOLS as readonly string[]).includes(two)) {
      i += 2;
      tokens.push({ kind: 'symbol', text: two, start, end: i });
      continue;
    }
    if (PUNCTUATION.has(ch)) {
      i += 1;
      tokens.push({ kind: 'symbol', text: ch, start, end: i });
      continue;
    }
    const message = `非法字符 "${ch}"`;
    if (diagnostics) {
      pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', message, { start, end: start + 1 });
      i += 1;
    } else {
      throw new MatlabSyntaxError(message, start, start + 1);
    }
  }

  tokens.push({ kind: 'eof', text: '', start: n, end: n });
  return tokens;
}

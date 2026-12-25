/**
 * ODEPy v1 词法分析器。
 *
 * 产出带 start/end 字符区间的 Token，并合成 newline / indent / dedent / pragma。
 * 仅允许空格缩进（Tab 报错）；# 为注释，行首 #pragma 单独成 token。
 * 数值支持十进制、小数与科学计数法；布尔字面量 True/False/true/false。
 */
export type OdePyTokenKind =
  | 'number'
  | 'ident'
  | 'keyword'
  | 'symbol'
  | 'pragma'
  | 'newline'
  | 'indent'
  | 'dedent'
  | 'eof';

export interface OdePyToken {
  kind: OdePyTokenKind;
  text: string;
  start: number;
  end: number;
}

export class OdePySyntaxError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = 'OdePySyntaxError';
    this.start = start;
    this.end = end;
  }
}

/** ODEPy 保留字（含显式禁止的结构；其余标识符按普通名字处理） */
export const ODEPY_KEYWORDS: ReadonlySet<string> = new Set([
  'def', 'if', 'elif', 'else', 'for', 'in', 'return', 'and', 'or', 'not',
  'True', 'False', 'true', 'false', 'const', 'range', 'None',
  'static', 'persistent', 'global', 'nonlocal', 'var', 'let',
  'function', 'while', 'do', 'switch', 'class', 'lambda', 'with', 'try',
  'except', 'finally', 'yield', 'async', 'await', 'import', 'from', 'new',
  'delete', 'throw',
]);

/** 禁止出现在类型注解中的保留字 */
const MULTI_CHAR_SYMBOLS = [
  '**', '//', '<<', '>>', '<=', '>=', '==', '!=', '->',
];

const PUNCTUATION = new Set([
  '(', ')', '[', ']', '{', '}', ';', ',', '.', ':',
  '+', '-', '*', '/', '%', '^', '!', '=', '<', '>', '&', '|', '~',
]);

/** odepy 数组方言扩展标点：新增矩阵乘 '@'（docs/15 §4.2） */
const ARRAY_PUNCTUATION = new Set([...PUNCTUATION, '@']);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}
function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}
function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/** 词法分析；缩进栈不一致或非法字符抛 OdePySyntaxError（带字符区间） */
export function tokenizeOdePy(source: string): OdePyToken[] {
  return tokenizeOdePyWithPunctuation(source, PUNCTUATION);
}

/** odepy 数组方言词法（在 v1 基础上开放 '@' 矩阵乘，其余词法口径一致） */
export function tokenizeOdePyArray(source: string): OdePyToken[] {
  return tokenizeOdePyWithPunctuation(source, ARRAY_PUNCTUATION);
}

function tokenizeOdePyWithPunctuation(
  source: string,
  punctuation: ReadonlySet<string>,
): OdePyToken[] {
  const tokens: OdePyToken[] = [];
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
      throw new OdePySyntaxError('缩进不一致：dedent 必须回到已有缩进层级', lineStart, lineStart + spaces);
    }
  };

  while (i < n) {
    if (atLineStart) {
      if (parenDepth > 0) {
        // 括号内换行视为续行：跳过缩进与空白
        while (i < n && (source[i] === ' ' || source[i] === '\t')) {
          if (source[i] === '\t') throw new OdePySyntaxError('ODEPy 缩进仅允许空格（不允许 Tab）', i, i + 1);
          i += 1;
        }
        if (i < n && source[i] !== '\n' && source[i] !== '\r') atLineStart = false;
        continue;
      }
      const lineStart = i;
      let spaces = 0;
      while (i < n && (source[i] === ' ' || source[i] === '\t')) {
        if (source[i] === '\t') {
          throw new OdePySyntaxError('ODEPy 缩进仅允许空格（不允许 Tab）', i, i + 1);
        }
        spaces += 1;
        i += 1;
      }
      if (i >= n) break;
      // 空行与纯注释行不影响缩进栈
      if (source[i] === '\n' || source[i] === '\r') {
        if (source[i] === '\r' && source[i + 1] === '\n') i += 2;
        else i += 1;
        continue;
      }
      if (source[i] === '#') {
        const start = i;
        const hash = source.slice(i, i + 7).toLowerCase();
        if (hash === '#pragma') {
          while (i < n && source[i] !== '\n' && source[i] !== '\r') i += 1;
          tokens.push({ kind: 'pragma', text: source.slice(start, i).trim(), start, end: i });
        }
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
      if (ch === '\t') throw new OdePySyntaxError('ODEPy 不允许 Tab', i, i + 1);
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
          throw new OdePySyntaxError('科学计数法指数部分缺少数字', expStart, i);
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
        kind: ODEPY_KEYWORDS.has(text) ? 'keyword' : 'ident',
        text,
        start,
        end: i,
      });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (MULTI_CHAR_SYMBOLS.includes(two)) {
      i += 2;
      tokens.push({ kind: 'symbol', text: two, start, end: i });
      continue;
    }
    if (punctuation.has(ch)) {
      i += 1;
      if (ch === '(' || ch === '[') parenDepth += 1;
      if (ch === ')' || ch === ']') parenDepth = Math.max(0, parenDepth - 1);
      tokens.push({ kind: 'symbol', text: ch, start, end: i });
      continue;
    }
    throw new OdePySyntaxError(`非法字符 "${ch}"`, start, start + 1);
  }

  while (indents.length > 1) {
    indents.pop();
    tokens.push({ kind: 'dedent', text: '', start: n, end: n });
  }
  tokens.push({ kind: 'eof', text: '', start: n, end: n });
  return tokens;
}

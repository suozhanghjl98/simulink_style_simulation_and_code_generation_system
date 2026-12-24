/**
 * T15：生成 C99 代码的**表达式子集解释器**（无 C 编译器时执行生成代码侧的语义）。
 *
 * 支持 T13 生成的全部表达式形态：
 *   real_t 数字字面量、v[N] / s->x_d[N] / s->zoh[N] / s->n / in->field / out->field、
 *   一元 +-!、二元 + - * / < > <= >= == != && ||、三元 ?:、括号，
 *   以及 FunctionSpec.codegenTemplate 用到的 <math.h> 函数
 *   (fmin/fmax/fabs/pow/floor/sin/cos/tan/atan/atan2/sqrt/exp/log/tanh)。
 *
 * 全部按 JS number（IEEE-754 binary64）求值，与 -ffp-contract=off -O0 -fno-fast-math
 * 的 C double 严格口径一致：不做 FMA 收缩、不做常量重排。
 */

export interface CEnv {
  v: number[];
  x_d: number[];
  zoh: number[];
  in: Readonly<Record<string, number>>;
  out: Record<string, number>;
  n: number;
  due: number;
  maxLoop: number;
  loopVars: Record<string, number>;
}

type TokenKind = 'num' | 'ident' | 'op' | 'lparen' | 'rparen' | 'lbracket' | 'rbracket'
  | 'question' | 'colon' | 'comma' | 'arrow';

interface Token {
  kind: TokenKind;
  text: string;
  value?: number;
}

const NUMBER = /^(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uUlLfF]*/;
const IDENT = /^[A-Za-z_]\w*/;
const TWO_CHAR = /^(<=|>=|==|!=|->|&&|\|\|)/;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let rest = source;
  while (rest.length > 0) {
    const whitespace = /^\s+/.exec(rest);
    if (whitespace) { rest = rest.slice(whitespace[0].length); continue; }
    const num = NUMBER.exec(rest);
    if (num) {
      const text = num[0];
      tokens.push({ kind: 'num', text, value: Number(text.replace(/[uUlLfF]+$/, '')) });
      rest = rest.slice(text.length);
      continue;
    }
    const ident = IDENT.exec(rest);
    if (ident) {
      tokens.push({ kind: 'ident', text: ident[0] });
      rest = rest.slice(ident[0].length);
      continue;
    }
    const pair = TWO_CHAR.exec(rest);
    if (pair) {
      tokens.push(pair[0] === '->'
        ? { kind: 'arrow', text: pair[0] }
        : { kind: 'op', text: pair[0] });
      rest = rest.slice(2);
      continue;
    }
    const ch = rest[0];
    const single: Record<string, TokenKind> = {
      '(': 'lparen', ')': 'rparen', '[': 'lbracket', ']': 'rbracket',
      '?': 'question', ':': 'colon', ',': 'comma',
    };
    tokens.push(single[ch]
      ? { kind: single[ch], text: ch }
      : { kind: 'op', text: ch });
    rest = rest.slice(1);
  }
  return tokens;
}

/** C99 fmin / fmax 的 NaN 语义（与 FunctionSpec 的 eval 一致） */
function cFmin(a: number, b: number): number {
  if (Number.isNaN(a)) return Number.isNaN(b) ? NaN : b;
  if (Number.isNaN(b)) return a;
  return Math.min(a, b);
}
function cFmax(a: number, b: number): number {
  if (Number.isNaN(a)) return Number.isNaN(b) ? NaN : b;
  if (Number.isNaN(b)) return a;
  return Math.max(a, b);
}

const MATH_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  fmin: cFmin,
  fmax: cFmax,
  fabs: Math.abs,
  pow: Math.pow,
  floor: Math.floor,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  atan: Math.atan,
  atan2: Math.atan2,
  sqrt: Math.sqrt,
  exp: Math.exp,
  log: Math.log,
  tanh: Math.tanh,
};

const BINARY_BP: Record<string, number> = {
  '||': 2, '&&': 3, '==': 4, '!=': 4,
  '<': 5, '>': 5, '<=': 5, '>=': 5,
  '+': 6, '-': 6, '*': 7, '/': 7,
};
const CONDITIONAL_BP = 1;
const UNARY_BP = 8;

function binaryOp(op: string, a: number, b: number): number {
  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/': return a / b;
    case '<': return a < b ? 1 : 0;
    case '>': return a > b ? 1 : 0;
    case '<=': return a <= b ? 1 : 0;
    case '>=': return a >= b ? 1 : 0;
    case '==': return a === b ? 1 : 0;
    case '!=': return a !== b ? 1 : 0;
    case '&&': return a !== 0 && b !== 0 ? 1 : 0;
    case '||': return a !== 0 || b !== 0 ? 1 : 0;
    default: throw new Error(`T15 C 表达式不支持的二元运算: ${op}`);
  }
}

class Parser {
  private pos = 0;
  private readonly tokens: readonly Token[];
  private readonly env: CEnv;

  constructor(tokens: readonly Token[], env: CEnv) {
    this.tokens = tokens;
    this.env = env;
  }

  private peek(): Token | undefined { return this.tokens[this.pos]; }
  private take(): Token {
    const token = this.tokens[this.pos];
    if (!token) throw new Error('T15 C 表达式意外结束');
    this.pos += 1;
    return token;
  }
  private expect(kind: TokenKind, text?: string): Token {
    const token = this.take();
    if (token.kind !== kind || (text !== undefined && token.text !== text)) {
      throw new Error(`T15 C 表达式期望 ${text ?? kind}，实际 ${token.text}`);
    }
    return token;
  }

  parse(): number {
    const value = this.expression(0);
    return value;
  }

  private expression(minBp: number): number {
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      if (!token) break;
      if (token.kind === 'question' && CONDITIONAL_BP >= minBp) {
        this.take();
        const whenTrue = this.expression(0);
        this.expect('colon');
        const whenFalse = this.expression(CONDITIONAL_BP);
        left = left !== 0 ? whenTrue : whenFalse;
        continue;
      }
      if (token.kind === 'op' && BINARY_BP[token.text] !== undefined) {
        const bp = BINARY_BP[token.text];
        if (bp < minBp) break;
        this.take();
        const right = this.expression(bp + 1);
        left = binaryOp(token.text, left, right);
        continue;
      }
      break;
    }
    return left;
  }

  private unary(): number {
    const token = this.peek();
    if (token && token.kind === 'op' && (token.text === '-' || token.text === '+' || token.text === '!')) {
      this.take();
      const value = this.expression(UNARY_BP);
      if (token.text === '-') return -value;
      if (token.text === '!') return value === 0 ? 1 : 0;
      return value;
    }
    return this.primary();
  }

  private index(): number {
    this.expect('lbracket');
    const token = this.take();
    const index = token.kind === 'num' ? (token.value ?? 0)
      : token.kind === 'ident' ? (this.env.loopVars[token.text] ?? 0) : 0;
    this.expect('rbracket');
    return index;
  }

  private primary(): number {
    const token = this.take();
    if (token.kind === 'num') return token.value ?? 0;
    if (token.kind === 'lparen') {
      const value = this.expression(0);
      this.expect('rparen');
      return value;
    }
    if (token.kind !== 'ident') throw new Error(`T15 C 表达式意外的记号: ${token.text}`);
    const name = token.text;
    const next = this.peek();

    if (next?.kind === 'arrow') {
      this.take();
      const field = this.expect('ident').text;
      const arrayIndex = this.peek()?.kind === 'lbracket' ? this.index() : -1;
      return this.readMember(name, field, arrayIndex);
    }
    if (next?.kind === 'lbracket') {
      const index = this.index();
      if (name === 'v') return this.env.v[index] ?? 0;
      return this.env.loopVars[`${name}[${index}]`] ?? 0;
    }
    if (next?.kind === 'lparen') {
      this.take();
      const args: number[] = [];
      if (this.peek()?.kind !== 'rparen') {
        for (;;) {
          args.push(this.expression(0));
          if (this.peek()?.kind === 'comma') { this.take(); continue; }
          break;
        }
      }
      this.expect('rparen');
      const fn = MATH_FUNCTIONS[name];
      if (!fn) throw new Error(`T15 C 表达式不支持的函数: ${name}`);
      return fn(...args);
    }
    if (name === 'MODEL_MAX_LOOP') return this.env.maxLoop;
    if (name === 'due') return this.env.due;
    if (name === 'n') return this.env.n;
    if (name in this.env.loopVars) return this.env.loopVars[name];
    return 0;
  }

  private readMember(object: string, field: string, index: number): number {
    switch (object) {
      case 's':
        if (field === 'x_d') return this.env.x_d[index] ?? 0;
        if (field === 'zoh') return this.env.zoh[index] ?? 0;
        if (field === 'n') return this.env.n;
        return 0;
      case 'in': return this.env.in[field] ?? 0;
      case 'out': return this.env.out[field] ?? 0;
      default: return 0;
    }
  }
}

/** 求值单个 C99 表达式（不含分号） */
export function evalCExpression(expression: string, env: CEnv): number {
  return new Parser(tokenize(expression), env).parse();
}

export function makeCEnv(options: {
  slots: number; x_d: number; zoh: number; inputs: Readonly<Record<string, number>>;
  maxLoop?: number;
}): CEnv {
  return {
    v: new Array<number>(Math.max(1, options.slots)).fill(0),
    x_d: new Array<number>(Math.max(1, options.x_d)).fill(0),
    zoh: new Array<number>(Math.max(1, options.zoh)).fill(0),
    in: options.inputs,
    out: {},
    n: 0,
    due: 0,
    maxLoop: options.maxLoop ?? 1024,
    loopVars: {},
  };
}

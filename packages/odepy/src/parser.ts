/**
 * ODEPy v1 递归下降解析器（带错误恢复）。
 *
 * 优先级（Python 口径）：
 *   or < and < 比较(含链式) < | < ^ < & < << >> < + - < * / // % < 一元 + - ~ not < **
 * 其中 not 低于比较、高于 and；^ 为按位异或，幂用 **（右结合）。
 * 解析出错时使用 skipLine / skipLineAndBlock 尽量收集多条诊断，不首错即停。
 */
import type {
  OdePyExpr,
  OdePyPragma,
  OdePyProgram,
  OdePyStatement,
  OdePyTypeNode,
  Span,
} from './ast';
import { parseDefHeaderAt, parseTypeAt } from './header';
import { OdePySyntaxError, tokenizeOdePy, type OdePyToken } from './lexer';
import { SCALAR_TYPE_SET } from './types';

export type OdePyDiagnosticCode =
  | 'E_BODY_SYNTAX'
  | 'E_BODY_OPERATOR'
  | 'E_COMPUTE_STATE'
  | 'E_TYPE_CONFLICT'
  | 'E_TYPE_RANGE';

export interface OdePyDiagnostic {
  code: OdePyDiagnosticCode;
  message: string;
  start: number;
  end: number;
  port?: string;
}

export interface ParseOdePyResult {
  ast: OdePyProgram;
  diagnostics: OdePyDiagnostic[];
}

const FORBIDDEN_STATEMENT_KEYWORDS = new Set([
  'static', 'persistent', 'global', 'nonlocal', 'var', 'let',
  'function', 'while', 'do', 'switch', 'class', 'lambda', 'with', 'try',
  'except', 'finally', 'yield', 'async', 'await', 'import', 'from', 'new',
  'delete', 'throw',
]);

const COMPARISON_OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);
const AUGMENTED_ASSIGN_OPS = new Set([
  '+', '-', '*', '/', '//', '%', '**', '&', '|', '^', '<<', '>>',
]);

/** 词法错误恢复：记录诊断并就地修复单字符（保持后续字符偏移不变） */
function tokenizeWithRecovery(source: string, diagnostics: OdePyDiagnostic[]): OdePyToken[] {
  let text = source;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    try {
      return tokenizeOdePy(text);
    } catch (error) {
      if (!(error instanceof OdePySyntaxError)) throw error;
      diagnostics.push({
        code: error.message.includes('非法字符 "@"') ? 'E_BODY_OPERATOR' : 'E_BODY_SYNTAX',
        message: error.message,
        start: error.start,
        end: error.end,
      });
      if (error.message.includes('缩进不一致') || error.start >= text.length) {
        text = text.slice(0, error.start);
        break;
      }
      const chars = text.split('');
      chars[error.start] = ' ';
      text = chars.join('');
    }
  }
  return tokenizeOdePy(text);
}

class Parser {
  private readonly tokens: OdePyToken[];
  private pos = 0;
  readonly diagnostics: OdePyDiagnostic[] = [];
  private readonly pragmas: OdePyPragma[] = [];

  constructor(source: string) {
    this.tokens = tokenizeWithRecovery(source, this.diagnostics);
    for (const token of this.tokens) {
      if (token.kind === 'pragma') {
        const match = /^#pragma\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+([^\s#]+))?/i.exec(token.text);
        this.pragmas.push({
          kind: 'pragma',
          directive: match?.[1] ?? '',
          value: match?.[2] ?? '',
          raw: token.text,
          start: token.start,
          end: token.end,
        });
      }
    }
  }

  parse(): OdePyProgram {
    this.skipLayout();
    const start = this.peek().start;
    let functionDef: OdePyProgram['function'];
    if (!this.atKeyword('def')) {
      const t = this.peek();
      this.syntax('ODEPy 函数体必须以 "def 名称(参数: 类型...) [-> 返回注解]:" 开头', t);
    } else {
      try {
        const header = parseDefHeaderAt(this.tokens, this.pos);
        this.pos = header.headerEnd;
        const body = this.parseSuite();
        const end = this.lastEnd();
        functionDef = {
          kind: 'function_def',
          name: header.name,
          params: header.params,
          returnAnnotation: header.returnAnnotation,
          body,
          start: header.span.start,
          end,
        };
      } catch (error) {
        this.recordError(error);
        this.skipLineAndBlock();
      }
    }
    this.skipLayout();
    if (!this.isEof()) {
      const t = this.peek();
      this.syntax(`函数定义之后出现多余内容 "${t.text || '<EOF>'}"（顶层只允许一个函数定义）`, t);
      this.skipLineAndBlock();
    }
    return {
      kind: 'program',
      pragmas: this.pragmas,
      ...(functionDef ? { function: functionDef } : {}),
      start,
      end: this.lastEnd(),
    };
  }

  /* ------------------------------ 基础工具 ------------------------------ */

  private peek(offset = 0): OdePyToken {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private isEof(): boolean {
    return this.peek().kind === 'eof';
  }
  private at(text: string): boolean {
    return this.peek().text === text;
  }
  private atKeyword(text: string): boolean {
    return this.peek().kind === 'keyword' && this.peek().text === text;
  }
  private take(): OdePyToken {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }
  private lastEnd(): number {
    return this.tokens[Math.max(0, this.pos - 1)]?.end ?? 0;
  }
  private expect(text: string): OdePyToken {
    if (!this.at(text)) {
      const t = this.peek();
      throw new OdePySyntaxError(`期望 "${text}"，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    return this.take();
  }
  private syntax(message: string, token: TokenLike = this.peek()): void {
    this.diagnostics.push({ code: 'E_BODY_SYNTAX', message, start: token.start, end: token.end });
  }
  private violation(
    code: OdePyDiagnosticCode,
    message: string,
    token: TokenLike = this.peek(),
    port?: string,
  ): void {
    this.diagnostics.push({ code, message, start: token.start, end: token.end, ...(port ? { port } : {}) });
  }
  private recordError(error: unknown): void {
    if (error instanceof OdePySyntaxError) {
      this.syntax(error.message, error);
    } else {
      this.syntax(error instanceof Error ? error.message : 'ODEPy 解析失败', this.peek());
    }
  }
  /** 括号内续行/函数头场景：可跨缩进与换行 */
  private skipLayout(): void {
    while (
      this.peek().kind === 'newline' ||
      this.peek().kind === 'indent' ||
      this.peek().kind === 'dedent' ||
      this.peek().kind === 'pragma'
    ) {
      this.take();
    }
  }
  /** 语句块内部：只跳过空行与 pragma，绝不吞掉 indent/dedent */
  private skipBlankAndPragma(): void {
    while (this.peek().kind === 'newline' || this.peek().kind === 'pragma') {
      this.take();
    }
  }
  private skipLine(): void {
    while (!this.isEof() && this.peek().kind !== 'newline' && this.peek().kind !== 'dedent') {
      this.take();
    }
    if (this.peek().kind === 'newline') this.take();
  }
  private skipLineAndBlock(): void {
    this.skipLine();
    if (this.peek().kind === 'indent') {
      this.take();
      let depth = 1;
      while (!this.isEof() && depth > 0) {
        const t = this.take();
        if (t.kind === 'indent') depth += 1;
        else if (t.kind === 'dedent') depth -= 1;
      }
    }
  }
  private expectEndOfLine(label: string): void {
    const t = this.peek();
    if (t.kind === 'newline') {
      this.take();
      return;
    }
    if (t.kind === 'eof' || t.kind === 'dedent') return;
    if (t.text === ';') {
      this.syntax('ODEPy 函数体不使用分号', t);
    } else {
      this.syntax(`${label}后需要换行（实际 "${t.text || '<EOF>'}"）`, t);
    }
    this.skipLine();
  }

  /* ------------------------------ 语句块 ------------------------------ */

  private parseSuite(): OdePyStatement[] {
    if (this.peek().kind === 'newline') {
      this.take();
      if (this.peek().kind !== 'indent') {
        this.syntax('冒号后需要缩进的函数体');
        this.skipLine();
        return [];
      }
      this.take();
      const body = this.parseStatements();
      if (this.peek().kind === 'dedent') this.take();
      return body;
    }
    if (this.isEof()) {
      this.syntax('冒号后缺少函数体');
      return [];
    }
    try {
      return [this.parseSimpleStatement()];
    } catch (error) {
      this.recordError(error);
      this.skipLineAndBlock();
      return [];
    }
  }

  private parseStatements(): OdePyStatement[] {
    const out: OdePyStatement[] = [];
    let guard = 0;
    while (guard < 10000) {
      guard += 1;
      this.skipBlankAndPragma();
      if (this.isEof() || this.peek().kind === 'dedent') break;
      if (this.peek().kind === 'indent') {
        this.syntax('意外的缩进');
        this.take();
        continue;
      }
      const before = this.pos;
      try {
        const statement = this.parseStatement();
        if (statement) out.push(statement);
      } catch (error) {
        this.recordError(error);
        this.skipLineAndBlock();
      }
      if (this.pos === before) this.take();
    }
    return out;
  }

  /* ------------------------------ 语句 ------------------------------ */

  private parseStatement(): OdePyStatement | undefined {
    const t = this.peek();
    if (t.text === ';' || t.text === '{' || t.text === '}') {
      this.syntax('ODEPy 函数体使用缩进块而非花括号/分号', t);
      this.take();
      this.skipLine();
      return undefined;
    }
    if (t.kind === 'keyword' && FORBIDDEN_STATEMENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `受限函数体禁止结构 "${t.text}"（持久变量 / 递归 / 副作用 / 非定界流程）`, t);
      this.skipLineAndBlock();
      return undefined;
    }
    if (t.kind === 'keyword' && t.text === 'def') {
      this.violation('E_COMPUTE_STATE', '禁止嵌套函数定义与递归调用', t);
      this.skipLineAndBlock();
      return undefined;
    }
    if (t.kind === 'keyword' && t.text === 'if') return this.parseIf();
    if (t.kind === 'keyword' && t.text === 'for') return this.parseFor();
    if (t.kind === 'keyword' && t.text === 'return') return this.parseReturn();
    if (t.kind === 'keyword' && (t.text === 'elif' || t.text === 'else')) {
      this.syntax(`意外的 "${t.text}"`, t);
      this.skipLine();
      return undefined;
    }
    return this.parseSimpleStatement();
  }

  private parseSimpleStatement(): OdePyStatement {
    const t = this.peek();
    if (t.kind === 'keyword' && (t.text === 'if' || t.text === 'for' || t.text === 'def')) {
      if (t.text === 'def') {
        this.violation('E_COMPUTE_STATE', '禁止嵌套函数定义与递归调用', t);
      } else {
        this.syntax(`"${t.text}" 需要缩进代码块`, t);
      }
      this.skipLine();
      return { kind: 'expr_stmt', expr: this.literalZero(t), span: { start: t.start, end: t.end } };
    }
    if (t.kind === 'keyword' && FORBIDDEN_STATEMENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `受限函数体禁止结构 "${t.text}"`, t);
      this.skipLine();
      return { kind: 'expr_stmt', expr: this.literalZero(t), span: { start: t.start, end: t.end } };
    }
    if (t.kind === 'keyword' && t.text === 'return') return this.parseReturn();
    if (t.kind === 'ident' && this.peek(1).text === '=') {
      return this.parseAssign();
    }
    if (t.kind === 'ident' && this.peek(1).text === ':' && AUGMENTED_ASSIGN_OPS.has(this.peek(2).text)) {
      this.syntax('不支持增强赋值运算符（受限子集仅允许 "="）', this.peek(2));
      this.skipLine();
      return { kind: 'expr_stmt', expr: this.literalZero(t), span: { start: t.start, end: t.end } };
    }
    if (t.kind === 'ident' && this.peek(1).text === ':') {
      return this.parseAssign();
    }
    const expr = this.parseExpr();
    this.expectEndOfLine('表达式语句');
    return { kind: 'expr_stmt', expr, span: { start: t.start, end: this.lastEnd() } };
  }

  private parseAssign(): OdePyStatement {
    const nameToken = this.take();
    let type: OdePyTypeNode | undefined;
    if (this.at(':')) {
      this.take();
      const parsed = parseTypeAt(this.tokens, this.pos);
      type = parsed.type;
      this.pos = parsed.end;
    }
    this.expect('=');
    const expr = this.parseExpr();
    this.expectEndOfLine('赋值语句');
    return {
      kind: 'assign',
      name: nameToken.text,
      ...(type ? { type } : {}),
      expr,
      span: { start: nameToken.start, end: this.lastEnd() },
    };
  }

  private parseReturn(): OdePyStatement {
    const token = this.take();
    const t = this.peek();
    if (t.kind === 'newline' || t.kind === 'dedent' || t.kind === 'eof') {
      this.syntax('return 至少需要一个返回值', token);
      this.expectEndOfLine('return 语句');
      return { kind: 'return', values: [], span: { start: token.start, end: this.lastEnd() } };
    }
    const values = this.parseReturnValues();
    this.expectEndOfLine('return 语句');
    return { kind: 'return', values, span: { start: token.start, end: this.lastEnd() } };
  }

  private isParenTuple(): boolean {
    let j = this.pos;
    if (this.tokens[j]?.text !== '(') return false;
    let depth = 0;
    for (; j < this.tokens.length; j += 1) {
      const text = this.tokens[j]!.text;
      if (text === '(') depth += 1;
      else if (text === ')') {
        depth -= 1;
        if (depth === 0) return false;
      } else if (text === ',' && depth === 1) {
        return true;
      }
    }
    return false;
  }

  private parseReturnValues(): OdePyExpr[] {
    if (this.at('(') && this.isParenTuple()) {
      this.take();
      const values: OdePyExpr[] = [];
      if (!this.at(')')) {
        for (;;) {
          values.push(this.parseExpr());
          if (this.at(',')) {
            this.take();
            if (this.at(')')) break;
            continue;
          }
          break;
        }
      }
      this.expect(')');
      return values;
    }
    const values: OdePyExpr[] = [this.parseExpr()];
    while (this.at(',')) {
      this.take();
      if (this.peek().kind === 'newline' || this.peek().kind === 'dedent' || this.isEof()) break;
      values.push(this.parseExpr());
    }
    return values;
  }

  private parseIf(): OdePyStatement {
    const ifToken = this.take();
    const branches: Array<{ condition: OdePyExpr; body: OdePyStatement[]; span: Span }> = [];
    const condition = this.parseExpr();
    this.expect(':');
    const body = this.parseSuite();
    branches.push({ condition, body, span: { start: ifToken.start, end: this.lastEnd() } });
    let elseBody: OdePyStatement[] | undefined;
    this.skipBlankAndPragma();
    while (this.atKeyword('elif')) {
      const elifToken = this.take();
      const elifCond = this.parseExpr();
      this.expect(':');
      const elifBody = this.parseSuite();
      branches.push({
        condition: elifCond,
        body: elifBody,
        span: { start: elifToken.start, end: this.lastEnd() },
      });
      this.skipBlankAndPragma();
    }
    if (this.atKeyword('else')) {
      this.take();
      this.expect(':');
      elseBody = this.parseSuite();
    }
    return {
      kind: 'if',
      branches,
      ...(elseBody ? { elseBody } : {}),
      span: { start: ifToken.start, end: this.lastEnd() },
    };
  }

  private parseFor(): OdePyStatement {
    const forToken = this.take();
    const indexToken = this.peek();
    if (indexToken.kind !== 'ident') {
      this.violation('E_BODY_SYNTAX', 'for 头部缺少循环索引', indexToken);
      this.skipLineAndBlock();
      return {
        kind: 'for',
        index: 'i',
        bound: this.literalZero(indexToken),
        body: [],
        span: { start: forToken.start, end: this.lastEnd() },
      };
    }
    this.take();
    if (!(this.peek().kind === 'keyword' && this.peek().text === 'in')) {
      this.violation('E_BODY_SYNTAX', `for 循环仅支持 "for ${indexToken.text} in range(上界):"`, this.peek());
      this.skipLineAndBlock();
      return {
        kind: 'for',
        index: indexToken.text,
        bound: this.literalZero(indexToken),
        body: [],
        span: { start: forToken.start, end: this.lastEnd() },
      };
    }
    this.take(); // in
    const rangeToken = this.peek();
    if (!((rangeToken.kind === 'ident' || rangeToken.kind === 'keyword') && rangeToken.text === 'range')) {
      this.violation('E_BODY_SYNTAX', 'for 循环仅支持 range(编译期常量上界)', rangeToken);
      this.skipLineAndBlock();
      return {
        kind: 'for',
        index: indexToken.text,
        bound: this.literalZero(rangeToken),
        body: [],
        span: { start: forToken.start, end: this.lastEnd() },
      };
    }
    this.take(); // range
    this.expect('(');
    let bound: OdePyExpr;
    try {
      bound = this.parseExpr();
    } catch (error) {
      this.recordError(error);
      while (!this.isEof() && !this.at(')')) this.take();
      bound = this.literalZero(rangeToken);
    }
    if (this.at(',')) {
      this.violation('E_BODY_SYNTAX', 'range 仅支持 1 个参数（上界）', this.peek());
      while (!this.isEof() && !this.at(')')) this.take();
    }
    this.expect(')');
    this.expect(':');
    const body = this.parseSuite();
    return {
      kind: 'for',
      index: indexToken.text,
      bound,
      body,
      span: { start: forToken.start, end: this.lastEnd() },
    };
  }

  /* ------------------------------ 表达式 ------------------------------ */

  private parseExpr(): OdePyExpr {
    return this.parseOr();
  }

  private parseOr(): OdePyExpr {
    let left = this.parseAnd();
    while (this.atKeyword('or')) {
      const op = this.take();
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'or', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }

  private parseAnd(): OdePyExpr {
    let left = this.parseNot();
    while (this.atKeyword('and')) {
      const op = this.take();
      const right = this.parseNot();
      left = { kind: 'binary', op: 'and', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }

  /** Python：not 低于比较、高于 and，故 `not a == b` 等价于 not (a == b) */
  private parseNot(): OdePyExpr {
    if (this.atKeyword('not')) {
      const op = this.take();
      const arg = this.parseCompare();
      return { kind: 'unary', op: 'not', arg, span: { start: op.start, end: arg.span.end } };
    }
    return this.parseCompare();
  }

  private parseCompare(): OdePyExpr {
    const first = this.parseBitOr();
    const comparisons: Array<{ op: string; right: OdePyExpr; span: Span }> = [];
    while (COMPARISON_OPS.has(this.peek().text)) {
      const op = this.take();
      const right = this.parseBitOr();
      comparisons.push({ op: op.text, right, span: { start: op.start, end: right.span.end } });
    }
    if (comparisons.length === 0) return first;
    return {
      kind: 'compare_chain',
      first,
      comparisons,
      span: { start: first.span.start, end: comparisons[comparisons.length - 1]!.span.end },
    };
  }

  private parseLeftAssoc(
    next: () => OdePyExpr,
    ops: ReadonlySet<string>,
  ): OdePyExpr {
    let left = next();
    while (ops.has(this.peek().text)) {
      const op = this.take();
      const right = next();
      left = {
        kind: 'binary',
        op: op.text,
        left,
        right,
        span: { start: left.span.start, end: right.span.end },
      };
    }
    return left;
  }

  private parseBitOr(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseBitXor(), new Set(['|']));
  }
  private parseBitXor(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseBitAnd(), new Set(['^']));
  }
  private parseBitAnd(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseShift(), new Set(['&']));
  }
  private parseShift(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseAdd(), new Set(['<<', '>>']));
  }
  private parseAdd(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseMul(), new Set(['+', '-']));
  }
  private parseMul(): OdePyExpr {
    return this.parseLeftAssoc(() => this.parseUnary(), new Set(['*', '/', '//', '%']));
  }

  private parseUnary(): OdePyExpr {
    const t = this.peek();
    if (t.text === '+' || t.text === '-' || t.text === '~') {
      this.take();
      const arg = this.parseUnary();
      return { kind: 'unary', op: t.text, arg, span: { start: t.start, end: arg.span.end } };
    }
    return this.parsePower();
  }

  /** 幂运算：右结合且优先级高于一元负号（-2 ** 2 == -4，2 ** -1 == 0.5） */
  private parsePower(): OdePyExpr {
    const base = this.parsePrimary();
    if (this.at('**')) {
      this.take();
      const exponent = this.parseUnary();
      return {
        kind: 'binary',
        op: '**',
        left: base,
        right: exponent,
        span: { start: base.span.start, end: exponent.span.end },
      };
    }
    return base;
  }

  private literalZero(token: TokenLike): OdePyExpr {
    return {
      kind: 'literal',
      value: 0,
      isBool: false,
      raw: '0',
      span: { start: token.start, end: token.end },
    };
  }

  private parseCallArgs(close: string): OdePyExpr[] {
    this.expect('(');
    const args: OdePyExpr[] = [];
    this.skipLayout();
    if (!this.at(close)) {
      for (;;) {
        args.push(this.parseExpr());
        this.skipLayout();
        if (this.at(',')) {
          this.take();
          this.skipLayout();
          continue;
        }
        break;
      }
    }
    this.expect(close);
    return args;
  }

  private parsePrimary(): OdePyExpr {
    const t = this.take();
    if (t.text === '(') {
      const inner = this.parseExpr();
      this.expect(')');
      return inner;
    }
    if (t.kind === 'number') {
      const value = Number(t.text);
      if (!Number.isFinite(value)) this.syntax(`非法数值字面量 "${t.text}"`, t);
      return {
        kind: 'literal',
        value: Number.isFinite(value) ? value : 0,
        isBool: false,
        raw: t.text,
        span: { start: t.start, end: t.end },
      };
    }
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'True' || t.text === 'false' || t.text === 'False')) {
      const boolValue = t.text === 'true' || t.text === 'True';
      return {
        kind: 'literal',
        value: boolValue ? 1 : 0,
        isBool: true,
        raw: t.text,
        span: { start: t.start, end: t.end },
      };
    }
    if (t.kind === 'ident') {
      if (t.text === 'const' && this.at('.')) {
        this.take();
        const name = this.take();
        if (name.kind !== 'ident') {
          throw new OdePySyntaxError('const. 后需要编译器常量名', name.start, name.end);
        }
        return {
          kind: 'name',
          name: name.text,
          constRef: true,
          span: { start: t.start, end: name.end },
        };
      }
      if (this.at('(')) {
        if (SCALAR_TYPE_SET.has(t.text)) {
          const args = this.parseCallArgs(')');
          return {
            kind: 'cast',
            typeName: t.text,
            arg: args[0] ?? this.literalZero(t),
            span: { start: t.start, end: this.lastEnd() },
          };
        }
        const args = this.parseCallArgs(')');
        return {
          kind: 'call',
          name: t.text,
          args,
          span: { start: t.start, end: this.lastEnd() },
        };
      }
      if (this.at('[') || this.at('.')) {
        const bad = this.take();
        if (bad.text === '.') {
          if (this.peek().kind === 'ident') this.take();
        } else {
          while (!this.isEof() && !this.at(']')) this.take();
          if (this.at(']')) this.take();
        }
        const span = { start: t.start, end: this.lastEnd() };
        this.syntax(`暂未支持下标/成员访问 "${t.text}${bad.text}…"（v1 仅支持标量）`, span);
        return { kind: 'unsupported', text: `${t.text}${bad.text}…`, span };
      }
      return { kind: 'name', name: t.text, constRef: false, span: { start: t.start, end: t.end } };
    }
    const span = { start: t.start, end: t.end };
    this.syntax(`意外的符号 "${t.text || '<EOF>'}"`, t);
    return { kind: 'unsupported', text: t.text, span };
  }
}

interface TokenLike {
  start: number;
  end: number;
}

/** 解析 ODEPy 源文本为 AST 与诊断（不首错即停） */
export function parseOdePyProgram(source: string): ParseOdePyResult {
  const parser = new Parser(source);
  const ast = parser.parse();
  return { ast, diagnostics: parser.diagnostics };
}

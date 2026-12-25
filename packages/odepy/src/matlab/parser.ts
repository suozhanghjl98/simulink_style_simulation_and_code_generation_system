/**
 * matlab-subset 递归下降解析器（docs/15 §5.2 EBNF）。
 *
 * 产出带 Span 的 AST 与带 offset 的诊断列表；命中 odepy/NumPy 标记时给出
 * 定向跨方言提示（V16），并尽量按行恢复以收集多条诊断。
 */
import type {
  MatlabExpr,
  MatlabFunctionDef,
  MatlabIndexPart,
  MatlabIndexSuffix,
  MatlabPragma,
  MatlabProgram,
  MatlabStatement,
  Span,
} from './ast';
import {
  collectMatlabPragmas,
  parseMatlabHeaderAt,
  validateMatlabHeaderNames,
  validateMatlabPragmas,
  type MatlabHeaderOptions,
} from './header';
import {
  MATLAB_RETURN_HINT,
  MATLAB_TO_ODEPY_HINT,
  pushDiagnostic,
  type MatlabDiagnostic,
} from './diagnostics';
import { MatlabSyntaxError, tokenizeMatlab, type MatlabToken } from './lexer';

export type ParseMatlabResult = {
  ast: MatlabProgram;
  diagnostics: MatlabDiagnostic[];
};

const CROSS_DIALECT_KEYWORDS = new Set([
  'def', 'elif', 'import', 'from', 'as', 'and', 'or', 'not',
  'True', 'False', 'None', 'while', 'class', 'lambda', 'global',
  'static', 'persistent', 'yield', 'pass', 'try', 'except', 'with',
  'in', 'range',
]);

const COMPARISON_OPS = new Set(['<', '<=', '>', '>=', '==', '~=']);
const MUL_OPS = new Set(['*', '/', '.*', './', '.^', '@']);

interface TokenLike {
  start: number;
  end: number;
}

class Parser {
  private readonly tokens: MatlabToken[];
  private pos = 0;
  readonly diagnostics: MatlabDiagnostic[] = [];
  readonly pragmas: MatlabPragma[];
  private readonly boundNames: Set<string>;

  constructor(source: string, options: MatlabHeaderOptions) {
    this.tokens = tokenizeMatlab(source, this.diagnostics);
    this.pragmas = collectMatlabPragmas(this.tokens);
    this.boundNames = new Set(Object.keys(options.parameters ?? {}));
  }

  /* ------------------------------ token 工具 ------------------------------ */

  private rawPeek(offset = 0): MatlabToken {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private skipTrivia(): void {
    while (this.rawPeek().kind === 'newline') this.pos += 1;
  }
  private peek(offset = 0): MatlabToken {
    this.skipTrivia();
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private isEof(): boolean {
    return this.peek().kind === 'eof';
  }
  private at(text: string): boolean {
    return this.peek().text === text;
  }
  private atKeyword(text: string): boolean {
    const t = this.peek();
    return t.kind === 'keyword' && t.text === text;
  }
  private take(): MatlabToken {
    this.skipTrivia();
    const t = this.tokens[this.pos]!;
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }
  private accept(text: string): MatlabToken | undefined {
    if (this.at(text)) return this.take();
    return undefined;
  }
  private expect(text: string): MatlabToken {
    if (!this.at(text)) {
      const t = this.peek();
      throw new MatlabSyntaxError(`期望 "${text}"，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    return this.take();
  }
  private syntax(message: string, token: TokenLike = this.peek(), hint?: string): void {
    pushDiagnostic(this.diagnostics, 'E_BODY_SYNTAX', message, token, hint);
  }
  private operator(message: string, token: TokenLike = this.peek(), hint?: string): void {
    pushDiagnostic(this.diagnostics, 'E_BODY_OPERATOR', message, token, hint);
  }
  private recordError(error: unknown): void {
    if (error instanceof MatlabSyntaxError) {
      this.syntax(error.message, error);
    } else {
      this.syntax(error instanceof Error ? error.message : 'matlab-subset 解析失败', this.peek());
    }
  }
  private skipLine(): void {
    while (this.rawPeek().kind !== 'eof' && this.rawPeek().kind !== 'newline') this.pos += 1;
    if (this.rawPeek().kind === 'newline') this.pos += 1;
  }
  private lastEnd(): number {
    for (let i = Math.min(this.pos, this.tokens.length - 1); i >= 0; i -= 1) {
      const t = this.tokens[i]!;
      if (t.kind !== 'newline') return t.end;
    }
    return 0;
  }
  private expectLineEnd(): void {
    // 表达式解析的 skipTrivia 可能已经越过行尾换行
    if (this.pos > 0 && this.tokens[this.pos - 1]?.kind === 'newline') return;
    const raw = this.rawPeek();
    if (raw.kind === 'newline') {
      this.pos += 1;
      return;
    }
    if (raw.text === ';') {
      this.take();
      return;
    }
    if (raw.kind === 'eof') return;
    if (raw.text === '[') {
      this.syntax('0-based 方括号下标在 matlab-subset 中不合法', raw, MATLAB_TO_ODEPY_HINT);
      this.skipLine();
      return;
    }
    this.syntax(`语句后需要换行或分号，实际 "${raw.text || '<EOF>'}"`, raw);
    this.skipLine();
  }

  /* ------------------------------ 顶层与语句块 ------------------------------ */

  parse(options: MatlabHeaderOptions): MatlabProgram {
    this.skipTrivia();
    while (this.rawPeek().kind === 'pragma') this.pos += 1;
    const start = this.peek().start;
    let functionDef: MatlabFunctionDef | undefined;
    if (!this.atKeyword('function')) {
      const t = this.peek();
      const hint = this.looksLikeOdePyTopLevel() ? MATLAB_TO_ODEPY_HINT : undefined;
      this.syntax(
        `函数体必须以 "function [o1, ...] = name(p1, ...)" 开头，实际 "${t.text || '<EOF>'}"`,
        t,
        hint,
      );
      return { kind: 'program', pragmas: this.pragmas, start, end: this.lastEnd() };
    }
    try {
      const header = parseMatlabHeaderAt(this.tokens, this.pos);
      this.pos = header.headerEnd;
      for (const p of header.params) this.boundNames.add(p.name);
      for (const o of header.outputs) this.boundNames.add(o.name);
      validateMatlabPragmas(this.pragmas, options, header.params.map((p) => p.name), this.diagnostics);
      validateMatlabHeaderNames(header, options, this.diagnostics);
      const body = this.parseStatements();
      if (this.atKeyword('end')) this.take();
      else this.syntax('函数定义缺少结束关键字 "end"', this.peek());
      functionDef = {
        kind: 'function_def',
        name: header.name,
        outputs: header.outputs,
        params: header.params,
        body,
        start: header.span.start,
        end: this.lastEnd(),
      };
    } catch (error) {
      this.recordError(error);
      this.skipLine();
    }
    this.skipTrivia();
    if (!this.isEof()) {
      const t = this.peek();
      if (t.kind === 'pragma') {
        this.syntax('编译指令必须置于 function 之前', t);
      } else {
        this.syntax(`函数定义之后出现多余内容 "${t.text || '<EOF>'}"`, t);
      }
      this.skipLine();
    }
    return {
      kind: 'program',
      pragmas: this.pragmas,
      ...(functionDef ? { function: functionDef } : {}),
      start,
      end: this.lastEnd(),
    };
  }

  private looksLikeOdePyTopLevel(): boolean {
    return this.tokens.some(
      (t) =>
        (t.kind === 'keyword' && (t.text === 'def' || t.text === 'import' || t.text === 'from')) ||
        (t.text === 'np' && this.tokens[this.tokens.indexOf(t) + 1]?.text === '.'),
    );
  }

  private parseStatements(): MatlabStatement[] {
    const out: MatlabStatement[] = [];
    let guard = 0;
    while (guard < 10000) {
      guard += 1;
      this.skipTrivia();
      while (this.rawPeek().kind === 'pragma') this.pos += 1;
      const t = this.peek();
      if (t.kind === 'eof' || t.text === 'end' || t.text === 'elseif' || t.text === 'else') break;
      const before = this.pos;
      try {
        const stmt = this.parseStatement();
        if (stmt) out.push(stmt);
      } catch (error) {
        this.recordError(error);
        this.skipLine();
      }
      if (this.pos === before) this.take();
    }
    return out;
  }

  private parseStatement(): MatlabStatement | undefined {
    const t = this.peek();
    if (t.kind === 'keyword' && CROSS_DIALECT_KEYWORDS.has(t.text)) {
      this.syntax(`matlab-subset 中不允许 Python 结构 "${t.text}"`, t, MATLAB_TO_ODEPY_HINT);
      this.skipLine();
      return undefined;
    }
    if (t.kind === 'keyword' && t.text === 'return') {
      this.syntax('禁止在 matlab-subset 中使用 return', t, MATLAB_RETURN_HINT);
      this.skipLine();
      return undefined;
    }
    if (t.kind === 'keyword' && t.text === 'function') {
      this.syntax('禁止嵌套函数定义', t, MATLAB_TO_ODEPY_HINT);
      this.skipLine();
      return undefined;
    }
    if (t.kind === 'keyword' && t.text === 'if') return this.parseIf();
    if (t.kind === 'keyword' && t.text === 'for') return this.parseFor();
    if (t.text === ';' || t.text === '{' || t.text === '}') {
      this.syntax(`意外的符号 "${t.text}"`, t);
      this.take();
      return undefined;
    }
    return this.parseAssign();
  }

  private parseIf(): MatlabStatement {
    const start = this.take().start; // if
    const branches: Array<{ condition: MatlabExpr; body: MatlabStatement[]; span: Span }> = [];
    let condition = this.parseExpr();
    this.expectLineEnd();
    branches.push({ condition, body: this.parseStatements(), span: { start, end: this.lastEnd() } });
    while (this.atKeyword('elseif')) {
      const branchStart = this.take().start;
      condition = this.parseExpr();
      this.expectLineEnd();
      branches.push({
        condition,
        body: this.parseStatements(),
        span: { start: branchStart, end: this.lastEnd() },
      });
    }
    let elseBody: MatlabStatement[] | undefined;
    if (this.atKeyword('else')) {
      this.take();
      this.expectLineEnd();
      elseBody = this.parseStatements();
    }
    const endToken = this.accept('end');
    if (!endToken) {
      this.syntax('if 语句缺少结束关键字 "end"', this.peek());
    }
    return {
      kind: 'if',
      branches,
      ...(elseBody ? { elseBody } : {}),
      span: { start, end: endToken?.end ?? this.lastEnd() },
    };
  }

  private parseFor(): MatlabStatement {
    const start = this.take().start; // for
    const indexToken = this.peek();
    if (indexToken.kind !== 'ident') {
      throw new MatlabSyntaxError('for 循环索引必须是合法标识符', indexToken.start, indexToken.end);
    }
    this.take();
    this.expect('=');
    const from = this.parseConstExpr();
    this.expect(':');
    const to = this.parseConstExpr();
    this.expectLineEnd();
    this.boundNames.add(indexToken.text);
    const body = this.parseStatements();
    const endToken = this.accept('end');
    if (!endToken) this.syntax('for 语句缺少结束关键字 "end"', this.peek());
    return {
      kind: 'for',
      index: indexToken.text,
      from,
      to,
      body,
      span: { start, end: endToken?.end ?? this.lastEnd() },
    };
  }

  private parseAssign(): MatlabStatement {
    const nameToken = this.peek();
    if (nameToken.kind !== 'ident') {
      throw new MatlabSyntaxError(`期望赋值目标，实际 "${nameToken.text || '<EOF>'}"`, nameToken.start, nameToken.end);
    }
    this.take();
    const targetIndices: MatlabIndexSuffix[] = [];
    while (this.at('(')) {
      targetIndices.push(this.parseIndexSuffix());
    }
    if (this.at('[')) {
      this.syntax('0-based 方括号下标在 matlab-subset 中不合法', this.peek(), MATLAB_TO_ODEPY_HINT);
      this.skipLine();
      return {
        kind: 'assign',
        target: nameToken.text,
        expr: { kind: 'unsupported', text: '', span: { start: nameToken.start, end: this.lastEnd() } },
        span: { start: nameToken.start, end: this.lastEnd() },
      };
    }
    this.expect('=');
    const expr = this.parseExpr();
    this.expectLineEnd();
    if (targetIndices.length > 0) {
      pushDiagnostic(
        this.diagnostics,
        'E_COMPUTE_STATE',
        `禁止原地元素赋值 "${nameToken.text}(...)"`,
        { start: nameToken.start, end: targetIndices[targetIndices.length - 1]!.span.end },
        '向量值不可变，请构造新变量',
      );
    }
    this.boundNames.add(nameToken.text);
    return {
      kind: 'assign',
      target: nameToken.text,
      ...(targetIndices.length > 0 ? { targetIndices } : {}),
      expr,
      span: { start: nameToken.start, end: this.lastEnd() },
    };
  }

  /** constexpr = constAdd；用于 for 上下界（允许 Name / 整数 / 四则运算） */
  private parseConstExpr(): MatlabExpr {
    const start = this.peek().start;
    const expr = this.parseExpr();
    return { ...expr, span: { start, end: expr.span.end } };
  }

  /* ------------------------------ 表达式 ------------------------------ */

  private parseExpr(): MatlabExpr {
    return this.parseOrTest();
  }
  private parseOrTest(): MatlabExpr {
    let left = this.parseAndTest();
    while (this.at('||')) {
      const op = this.take();
      const right = this.parseAndTest();
      left = { kind: 'binary', op: '||', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseAndTest(): MatlabExpr {
    let left = this.parseNotTest();
    while (this.at('&&')) {
      const op = this.take();
      const right = this.parseNotTest();
      left = { kind: 'binary', op: '&&', left, right, span: { start: left.span.start, end: right.span.end } };
    }
    return left;
  }
  private parseNotTest(): MatlabExpr {
    if (this.at('~')) {
      const op = this.take();
      const arg = this.parseNotTest();
      return { kind: 'unary', op: '~', arg, span: { start: op.start, end: arg.span.end } };
    }
    return this.parseComparison();
  }
  private parseComparison(): MatlabExpr {
    const first = this.parseAddExpr();
    const comparisons: Array<{ op: string; right: MatlabExpr; span: Span }> = [];
    while (COMPARISON_OPS.has(this.peek().text)) {
      const op = this.take();
      const right = this.parseAddExpr();
      comparisons.push({ op: op.text, right, span: { start: op.start, end: right.span.end } });
    }
    if (comparisons.length === 0) return first;
    const span = { start: first.span.start, end: comparisons[comparisons.length - 1]!.span.end };
    if (comparisons.length === 1) {
      const only = comparisons[0]!;
      return { kind: 'binary', op: only.op, left: first, right: only.right, span };
    }
    this.syntax('禁止链式比较', span);
    return { kind: 'compare_chain', first, comparisons, span };
  }
  private parseAddExpr(): MatlabExpr {
    let left = this.parseMulExpr();
    while (this.at('+') || this.at('-')) {
      const op = this.take();
      const right = this.parseMulExpr();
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
  private parseMulExpr(): MatlabExpr {
    let left = this.parseUnaryExpr();
    while (MUL_OPS.has(this.peek().text)) {
      const op = this.take();
      if (op.text === '@') {
        this.operator(
          'matlab-subset 不允许 "@" 矩阵乘运算符',
          op,
          'MATLAB 风格请写 `*`；如需 NumPy 写法请将 `language` 改为 `odepy`',
        );
      }
      const right = this.parseUnaryExpr();
      left = {
        kind: 'binary',
        op: op.text === '@' ? '*' : op.text,
        left,
        right,
        span: { start: left.span.start, end: right.span.end },
      };
    }
    return left;
  }
  private parseUnaryExpr(): MatlabExpr {
    if (this.at('+') || this.at('-')) {
      const op = this.take();
      const arg = this.parseUnaryExpr();
      return {
        kind: 'unary',
        op: op.text as '+' | '-',
        arg,
        span: { start: op.start, end: arg.span.end },
      };
    }
    return this.parsePowerExpr();
  }
  private parsePowerExpr(): MatlabExpr {
    const base = this.parsePostfix();
    if (this.at('^')) {
      const op = this.take();
      const exp = this.parseUnaryExpr();
      return { kind: 'binary', op: '^', left: base, right: exp, span: { start: base.span.start, end: exp.span.end } };
    }
    return base;
  }
  private parsePostfix(): MatlabExpr {
    let expr = this.parsePrimary();
    while (true) {
      if (this.at('(')) {
        const suffix = this.parseIndexSuffix();
        expr = { kind: 'index', base: expr, suffix, span: { start: expr.span.start, end: suffix.span.end } };
      } else if (this.at("'")) {
        const quote = this.take();
        expr = { kind: 'transpose', arg: expr, span: { start: expr.span.start, end: quote.end } };
      } else {
        break;
      }
    }
    return expr;
  }
  private parsePrimary(): MatlabExpr {
    const t = this.peek();
    if (t.kind === 'number') {
      this.take();
      return {
        kind: 'literal',
        value: Number(t.text),
        isBool: false,
        raw: t.text,
        span: { start: t.start, end: t.end },
      };
    }
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'false')) {
      this.take();
      return {
        kind: 'literal',
        value: t.text === 'true' ? 1 : 0,
        isBool: true,
        raw: t.text,
        span: { start: t.start, end: t.end },
      };
    }
    if (t.kind === 'keyword') {
      this.syntax(`matlab-subset 中不允许关键字 "${t.text}" 作为表达式`, t, MATLAB_TO_ODEPY_HINT);
      this.take();
      return { kind: 'unsupported', text: t.text, span: { start: t.start, end: t.end } };
    }
    if (t.text === '[') return this.parseMatrixLiteral();
    if (t.text === '(') {
      const open = this.take();
      const inner = this.parseExpr();
      const close = this.expect(')');
      return { ...inner, span: { start: open.start, end: close.end } };
    }
    if (t.kind === 'ident') {
      const nameToken = this.take();
      // np. / 任意 dottedName：跨方言定向诊断
      if (this.at('.')) {
        const dot = this.take();
        const member = this.peek();
        const span = { start: nameToken.start, end: member.kind === 'ident' ? member.end : dot.end };
        this.syntax(
          `matlab-subset 不允许点号成员访问 "${nameToken.text}.${member.text}"`,
          span,
          MATLAB_TO_ODEPY_HINT,
        );
        if (member.kind === 'ident') this.take();
        if (this.at('(')) {
          const open = this.take();
          let depth = 1;
          while (!this.isEof() && depth > 0) {
            const tk = this.take();
            if (tk.text === '(') depth += 1;
            else if (tk.text === ')') depth -= 1;
          }
        }
        return { kind: 'unsupported', text: `${nameToken.text}.`, span };
      }
      if (this.at('(')) {
        // 符号表消歧（docs/15 §5.2）：已绑定数组变量按 indexExpr，否则按 callExpr
        if (this.boundNames.has(nameToken.text)) {
          const suffix = this.parseIndexSuffix();
          const span = { start: nameToken.start, end: suffix.span.end };
          return {
            kind: 'index',
            base: { kind: 'name', name: nameToken.text, span: { start: nameToken.start, end: nameToken.end } },
            suffix,
            span,
          };
        }
        const open = this.take();
        const args: MatlabExpr[] = [];
        if (!this.at(')')) {
          args.push(this.parseExpr());
          while (this.at(',')) {
            this.take();
            args.push(this.parseExpr());
          }
        }
        const close = this.expect(')');
        return { kind: 'call', name: nameToken.text, args, span: { start: nameToken.start, end: close.end } };
      }
      return {
        kind: 'name',
        name: nameToken.text,
        span: { start: nameToken.start, end: nameToken.end },
      };
    }
    throw new MatlabSyntaxError(`期望表达式，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
  }

  private parseMatrixLiteral(): MatlabExpr {
    const open = this.take(); // [
    const rows: MatlabExpr[][] = [[]];
    while (!this.at(']')) {
      if (this.at(';')) {
        this.take();
        rows.push([]);
        continue;
      }
      const expr = this.parseExpr();
      rows[rows.length - 1]!.push(expr);
      if (this.at(',')) {
        this.take();
        continue;
      }
      if (this.at(';') || this.at(']')) continue;
      // 空格分隔同行元素：若下一个 token 可起始表达式则继续读
      if (this.canStartExpr()) continue;
      const t = this.peek();
      throw new MatlabSyntaxError(`数组字面量中意外的记号 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    const close = this.expect(']');
    if (rows.length > 1 && rows[rows.length - 1]!.length === 0) rows.pop();
    if (rows.length === 0 || rows.every((r) => r.length === 0)) {
      this.syntax('空数组字面量禁止', { start: open.start, end: close.end });
    }
    return { kind: 'matrix_literal', rows, span: { start: open.start, end: close.end } };
  }

  private canStartExpr(): boolean {
    const t = this.peek();
    if (t.kind === 'number' || t.kind === 'ident') return true;
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'false')) return true;
    return ['(', '[', '-', '+', '~'].includes(t.text);
  }

  private parseIndexSuffix(): MatlabIndexSuffix {
    const open = this.expect('(');
    const parts: MatlabIndexPart[] = [];
    if (this.at(')')) {
      this.syntax('空下标禁止', { start: open.start, end: this.peek().end });
    } else {
      parts.push(this.parseIndexPart());
      while (this.at(',')) {
        this.take();
        parts.push(this.parseIndexPart());
      }
    }
    const close = this.expect(')');
    return { kind: 'index_suffix', parts, span: { start: open.start, end: close.end } };
  }

  private parseIndexPart(): MatlabIndexPart {
    const start = this.peek().start;
    if (this.atKeyword('end')) {
      const t = this.peek();
      this.syntax('禁止 end 索引', t, '请使用编译期常量下标（1-based）');
      this.take();
      return { colon: false, start: { kind: 'unsupported', text: 'end', span: { start: t.start, end: t.end } }, span: { start: t.start, end: t.end } };
    }
    if (this.at(':')) {
      const colon = this.take();
      let stop: MatlabExpr | undefined;
      if (this.canStartExpr() && !this.at(',') && !this.at(')')) stop = this.parseExpr();
      return {
        colon: true,
        ...(stop ? { stop } : {}),
        span: { start, end: stop?.span.end ?? colon.end },
      };
    }
    const first = this.parseExpr();
    if (first.kind === 'literal' && !first.isBool && first.value === 0) {
      this.syntax('0-based 下标在 matlab-subset 中不合法', first.span, MATLAB_TO_ODEPY_HINT);
    }
    if (this.at(':')) {
      this.take();
      let stop: MatlabExpr | undefined;
      if (this.canStartExpr() && !this.at(',') && !this.at(')')) stop = this.parseExpr();
      return {
        colon: true,
        start: first,
        ...(stop ? { stop } : {}),
        span: { start, end: stop?.span.end ?? first.span.end },
      };
    }
    return { colon: false, start: first, span: { start, end: first.span.end } };
  }
}

/** 解析 matlab-subset 源文本，返回 AST 与全部诊断（带 offset 字符区间） */
export function parseMatlabProgram(
  source: string,
  options: MatlabHeaderOptions = {},
): ParseMatlabResult {
  const parser = new Parser(source, options);
  const ast = parser.parse(options);
  return { ast, diagnostics: parser.diagnostics };
}

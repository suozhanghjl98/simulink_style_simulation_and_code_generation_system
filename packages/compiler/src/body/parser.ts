/**
 * T04 受限函数体语法/语义解析（独占写 packages/compiler/src/body/**）。
 *
 * 输入：Compute 块 params 中的受限函数体文本（或结构化 IRStatement[]）。
 * 输出：冻结契约的 IRExpr / IRStatement 树 + 违规清单（违规不抛异常，IR 仍可继续编译）。
 *
 * 规则（03 号 2.2 / 2.4）：内部只含编译器常量（字面量或 constants 表）与输入端口；
 * 任何可调量必须声明为输入端口；禁止持久变量、递归、I/O、副作用、隐式时间访问；
 * 局部临时变量每次求值重建，不是状态。算子调用按 T00 冻结的 FunctionSpec 签名校验。
 */
import type { FunctionRegistry, IRExpr, IRStatement, ValueType } from '@ode/contracts';
import { tokenize, BodySyntaxError, type Token } from './lexer';

/** 语义违规用冻结码；语法/签名用本模块私有码，severity 由 codeSeverity 兜底为 error */
export type BodyViolationCode = 'E_COMPUTE_STATE' | 'E_BODY_SYNTAX' | 'E_BODY_OPERATOR';

export interface BodyViolation {
  code: BodyViolationCode;
  message: string;
  start: number;
  end: number;
  port?: string;
}

export interface StatementRange {
  statement: IRStatement;
  start: number;
  end: number;
}

export interface ParseContext {
  blockId: string;
  /** 编译器常量表（扁平化模型的 flattened.constants） */
  constants: Readonly<Record<string, number>>;
  /** 显式声明的输入端口 */
  inputs: readonly string[];
  /** 可调量名（boundaries.inputs）；引用它们必须显式声明为输入端口 */
  tunableNames: readonly string[];
  registry: FunctionRegistry;
}

export interface ParsedBody {
  statements: IRStatement[];
  violations: BodyViolation[];
  ranges: StatementRange[];
  /** 实际引用的 FunctionSpec.id（已去重） */
  operators: string[];
  /** 实际引用的编译器常量名（已去重） */
  constantsUsed: string[];
  /** 实际引用的输入端口（已去重） */
  inputsUsed: string[];
  /** 不符合受限 for 头语法的循环，静态展开分析必须视为不可展开 */
  nonStandardFor: IRStatement[];
}

/* --------------------------------- 名单 --------------------------------- */

/** 持久变量 / 跨步状态声明 */
const PERSISTENT_KEYWORDS = new Set(['static', 'persistent', 'global', 'var']);
/** 超出受限子集的语句结构（递归、非定界循环、异常、动态分配……） */
const FORBIDDEN_STATEMENT_KEYWORDS = new Set([
  'function', 'while', 'do', 'switch', 'class', 'try', 'throw',
  'async', 'await', 'import', 'export', 'new', 'delete',
]);
/** 隐式时间访问（未声明为输入端口时） */
const TIME_NAMES = new Set([
  't', 'T', 'time', 'now', 'clock', 'tick', 'simTime', 'sim_time',
  'currentTime', 'current_time', 'timestamp', 'Date', 'performance',
  'gettime', 'gettimeofday', 'elapsed',
]);
/** I/O 与副作用（含动态内存与全局对象） */
const SIDE_EFFECT_NAMES = new Set([
  'printf', 'print', 'puts', 'scanf', 'read', 'write', 'fopen', 'fclose',
  'fprintf', 'fread', 'fwrite', 'console', 'log', 'io', 'process', 'require',
  'malloc', 'free', 'calloc', 'realloc', 'exit', 'abort', 'setTimeout',
  'setInterval', 'random', 'rand', 'srand', 'eval',
]);
/** 疑似自递归的调用名 */
const RECURSION_NAMES = new Set(['self', 'recurse', 'recursive', 'call']);

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  '||': 1, '&&': 2,
  '==': 3, '!=': 3,
  '<': 4, '<=': 4, '>': 4, '>=': 4,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '%': 6,
  '^': 7, '**': 7,
};

const COMPARISON_OPS = new Set(['==', '!=', '<', '<=', '>', '>=', '&&', '||']);

/** 仅用于签名类型检查的静态类型推断；无类型信息时按 real 处理，避免误报 */
export function inferExprType(expr: IRExpr, registry: FunctionRegistry): ValueType {
  switch (expr.kind) {
    case 'literal':
    case 'constant':
    case 'input':
    case 'local':
      return 'real';
    case 'unary':
      return expr.op === '!' ? 'boolean' : inferExprType(expr.arg, registry);
    case 'binary':
      return COMPARISON_OPS.has(expr.op) ? 'boolean' : 'real';
    case 'call':
      return registry.get(expr.op)?.signature.returns ?? 'real';
  }
}

/* ------------------------------- 作用域栈 -------------------------------- */

type Binding = 'input' | 'local' | 'index';

class Scope {
  private readonly stack: Array<Map<string, Binding>> = [];

  constructor(inputs: readonly string[]) {
    const root = new Map<string, Binding>();
    for (const name of inputs) root.set(name, 'input');
    this.stack.push(root);
  }

  push(): void {
    this.stack.push(new Map());
  }

  pop(): void {
    if (this.stack.length > 1) this.stack.pop();
  }

  declare(name: string, kind: Binding): void {
    this.stack[this.stack.length - 1]!.set(name, kind);
  }

  kindOf(name: string): Binding | undefined {
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      const found = this.stack[i]!.get(name);
      if (found) return found;
    }
    return undefined;
  }
}

/* -------------------------------- 解析器 --------------------------------- */

class Parser {
  private readonly tokens: Token[];
  private pos = 0;
  private readonly scope: Scope;
  readonly violations: BodyViolation[] = [];
  readonly ranges: StatementRange[] = [];
  readonly operators = new Set<string>();
  readonly constantsUsed = new Set<string>();
  readonly inputsUsed = new Set<string>();
  readonly nonStandardFor: IRStatement[] = [];

  constructor(source: string, private readonly ctx: ParseContext) {
    this.tokens = tokenize(source);
    this.scope = new Scope(ctx.inputs);
  }

  parse(): ParsedBody {
    let statements: IRStatement[] = [];
    try {
      statements = this.parseStatements('eof');
      if (!this.isEof()) {
        const t = this.peek();
        this.violations.push({
          code: 'E_BODY_SYNTAX',
          message: `意外符号 "${t.text}"`,
          start: t.start,
          end: t.end,
        });
      }
    } catch (error) {
      if (error instanceof BodySyntaxError) {
        this.violations.push({
          code: 'E_BODY_SYNTAX',
          message: error.message,
          start: error.start,
          end: error.end,
        });
      } else {
        const t = this.peek();
        this.violations.push({
          code: 'E_BODY_SYNTAX',
          message: error instanceof Error ? error.message : '函数体解析失败',
          start: t.start,
          end: t.end,
        });
      }
    }
    return {
      statements,
      violations: this.violations,
      ranges: this.ranges,
      operators: [...this.operators].sort(),
      constantsUsed: [...this.constantsUsed].sort(),
      inputsUsed: [...this.inputsUsed].sort(),
      nonStandardFor: this.nonStandardFor,
    };
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private isEof(): boolean {
    return this.peek().kind === 'eof';
  }
  private at(text: string): boolean {
    return this.peek().text === text;
  }
  private take(): Token {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }
  private expect(text: string): Token {
    if (!this.at(text)) {
      const t = this.peek();
      throw new BodySyntaxError(`期望 "${text}"，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    return this.take();
  }
  private syntax(message: string, token: Token = this.peek()): void {
    this.violations.push({ code: 'E_BODY_SYNTAX', message, start: token.start, end: token.end });
  }
  private violation(
    code: BodyViolationCode,
    message: string,
    token: Token = this.peek(),
    port?: string,
  ): void {
    this.violations.push({ code, message, start: token.start, end: token.end, ...(port ? { port } : {}) });
  }

  private parseStatements(terminator: 'eof' | '}'): IRStatement[] {
    const out: IRStatement[] = [];
    while (true) {
      if (terminator === 'eof' ? this.isEof() : this.at('}') || this.isEof()) break;
      const before = this.pos;
      const list = this.parseStatement();
      for (const s of list) {
        this.ranges.push({ statement: s, start: this.tokens[before]!.start, end: this.tokens[this.pos - 1]!.end });
        out.push(s);
      }
      if (this.pos === before) this.take(); // 防止死循环
    }
    return out;
  }

  /** 跳到语句结束，用于违规语句后的错误恢复 */
  private skipStatement(): void {
    let depth = 0;
    while (!this.isEof()) {
      const t = this.take();
      if (t.text === '{' || t.text === '(') depth += 1;
      if (t.text === '}' || t.text === ')') depth -= 1;
      if (t.text === ';' && depth <= 0) return;
      if (t.text === '}' && depth < 0) return;
    }
  }

  private parseStatement(): IRStatement[] {
    const t = this.peek();
    if (t.text === ';') {
      this.take();
      return [];
    }
    if (t.text === '{') {
      this.take();
      const inner = this.parseStatements('}');
      this.expect('}');
      return inner;
    }
    if (t.kind === 'keyword' && PERSISTENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `禁止持久变量/跨步状态声明 "${t.text}"`, t);
      this.skipStatement();
      return [];
    }
    if (t.kind === 'keyword' && FORBIDDEN_STATEMENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `受限函数体禁止结构 "${t.text}"（递归 / 副作用 / 非定界流程）`, t);
      this.skipStatement();
      return [];
    }
    if (t.text === 'let' || t.text === 'const') {
      return this.parseLocalAssign(true, t);
    }
    if (t.text === 'if') return [this.parseIf()];
    if (t.text === 'for') return [this.parseFor()];
    if (t.text === 'return') {
      this.take();
      const expr = this.parseExpr();
      if (this.at(';')) this.take();
      else this.syntax('return 语句缺少 ";"');
      return [{ kind: 'return', expr }];
    }
    // 局部赋值（仅 "name = expr;"）/ 表达式语句
    if (t.kind === 'ident' && this.peek(1).text === '=') {
      return this.parseLocalAssign(false, t);
    }
    const expr = this.parseExpr();
    if (this.at(';')) this.take();
    else this.syntax('语句缺少 ";"');
    return [{ kind: 'expr', expr }];
  }

  private parseLocalAssign(declare: boolean, head: Token): IRStatement[] {
    if (declare) {
      this.take(); // let / const
    }
    const nameToken = this.peek();
    if (nameToken.kind !== 'ident') {
      this.violation('E_COMPUTE_STATE', '赋值目标必须是局部临时变量', nameToken);
      this.skipStatement();
      return [];
    }
    this.take();
    const name = nameToken.text;
    const binding = this.scope.kindOf(name);

    if (declare) {
      if (binding === 'input' || binding === 'index') {
        this.violation('E_COMPUTE_STATE', `局部临时变量 "${name}" 与输入端口/循环索引重名`, nameToken, name);
      }
      if (this.ctx.constants[name] !== undefined) {
        this.violation('E_COMPUTE_STATE', `局部临时变量 "${name}" 与编译器常量重名`, nameToken, name);
      }
      this.scope.declare(name, 'local');
    } else if (binding === 'input') {
      this.violation('E_COMPUTE_STATE', `禁止对输入端口 "${name}" 赋值（副作用）`, nameToken, name);
    } else if (binding === 'index') {
      this.violation('E_COMPUTE_STATE', `禁止对循环索引 "${name}" 赋值`, nameToken, name);
    } else if (binding === undefined) {
      this.violation('E_COMPUTE_STATE', `未声明的赋值目标 "${name}"；可调量必须声明为输入端口`, nameToken, name);
      this.scope.declare(name, 'local');
    }

    const opToken = this.peek();
    if (opToken.text !== '=') {
      this.violation('E_BODY_SYNTAX', `不支持的赋值运算符 "${opToken.text}"（受限子集仅允许 "="）`, opToken);
      this.skipStatement();
      return [];
    }
    this.take();
    const expr = this.parseExpr();
    if (this.at(';')) this.take();
    else this.syntax('赋值语句缺少 ";"');
    return [{ kind: 'local_assign', name, expr }];
  }

  private parseIf(): IRStatement {
    this.take(); // if
    this.expect('(');
    const condition = this.parseExpr();
    this.expect(')');
    this.expect('{');
    this.scope.push();
    const then = this.parseStatements('}');
    this.scope.pop();
    this.expect('}');
    let elseBranch: IRStatement[] = [];
    if (this.at('else')) {
      this.take();
      if (this.at('if')) {
        elseBranch = [this.parseIf()];
      } else {
        this.expect('{');
        this.scope.push();
        elseBranch = this.parseStatements('}');
        this.scope.pop();
        this.expect('}');
      }
    }
    return { kind: 'if_else', condition, then, else: elseBranch };
  }

  private parseFor(): IRStatement {
    this.take(); // for
    this.expect('(');
    let standard = true;
    if (this.at('let')) this.take();
    else if (this.at('const')) {
      this.take();
      standard = false;
    }
    const indexToken = this.peek();
    if (indexToken.kind !== 'ident') {
      this.violation('E_BODY_SYNTAX', 'for 头部缺少循环索引', indexToken);
      this.skipStatement();
      return { kind: 'for_loop', index: 'i', bound: { kind: 'literal', value: 0 }, body: [], staticallyBounded: false };
    }
    this.take();
    const index = indexToken.text;
    if (!this.at('=')) standard = false;
    else this.take();
    const start = this.parseExpr();
    if (!(start.kind === 'literal' && start.value === 0)) standard = false;
    this.expect(';');
    // 比较段：<index> < <bound>
    if (this.peek().kind === 'ident' && this.peek().text === index) this.take();
    else standard = false;
    const cmp = this.take();
    if (cmp.text !== '<') standard = false;
    const bound = this.parseExpr();
    this.expect(';');
    const increment = this.parseIncrement(index);
    if (!increment) standard = false;
    this.expect(')');
    this.expect('{');
    this.scope.push();
    this.scope.declare(index, 'index');
    const body = this.parseStatements('}');
    this.scope.pop();
    this.expect('}');
    const statement: IRStatement = { kind: 'for_loop', index, bound, body, staticallyBounded: false };
    if (!standard) this.nonStandardFor.push(statement);
    return statement;
  }

  /** 只接受 i++ / i = i + 1 / i += 1，其余视为通用 for 头 */
  private parseIncrement(index: string): boolean {
    if (this.at(index) && this.peek(1).text === '++') {
      this.take();
      this.take();
      return true;
    }
    if (this.at(index) && this.peek(1).text === '+=' && this.peek(2).text === '1') {
      this.take(); this.take(); this.take();
      return true;
    }
    if (this.at(index) && this.peek(1).text === '=' && this.peek(2).text === index
      && this.peek(3).text === '+' && this.peek(4).text === '1') {
      for (let k = 0; k < 5; k += 1) this.take();
      return true;
    }
    // 恢复到 ')'，忽略无法识别的增量段
    while (!this.isEof() && !this.at(')')) this.take();
    return false;
  }

  /* ------------------------------ 表达式 ------------------------------ */

  private parseExpr(minPrec = 0): IRExpr {
    let left = this.parseUnary();
    while (true) {
      const op = this.peek().text;
      const prec = BINARY_PRECEDENCE[op];
      if (prec === undefined || prec < minPrec) break;
      this.take();
      const right = this.parseExpr(prec + 1);
      left = { kind: 'binary', op: op === '**' ? '^' : op, left, right };
    }
    return left;
  }

  private parseUnary(): IRExpr {
    const t = this.peek();
    if (t.text === '-' || t.text === '+' || t.text === '!') {
      this.take();
      return { kind: 'unary', op: t.text, arg: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): IRExpr {
    const t = this.take();
    if (t.text === '(') {
      const inner = this.parseExpr();
      this.expect(')');
      return inner;
    }
    if (t.kind === 'number') {
      const value = Number(t.text);
      if (!Number.isFinite(value)) this.violation('E_BODY_SYNTAX', `非法数值字面量 "${t.text}"`, t);
      return { kind: 'literal', value: Number.isFinite(value) ? value : 0 };
    }
    if (t.text === 'true' || t.text === 'false') {
      return { kind: 'literal', value: t.text === 'true' ? 1 : 0 };
    }
    if (t.kind === 'ident' || t.text === 'const') {
      return this.parseIdentifierExpression(t);
    }
    this.violation('E_BODY_SYNTAX', `意外的符号 "${t.text || '<EOF>'}"`, t);
    return { kind: 'literal', value: 0 };
  }

  private parseIdentifierExpression(t: Token): IRExpr {
    // const.<name>：显式访问编译器常量表
    if (t.text === 'const' && this.at('.')) {
      this.take();
      const nameToken = this.take();
      const name = nameToken.text;
      if (this.ctx.constants[name] === undefined) {
        this.violation('E_COMPUTE_STATE', `引用非编译器常量 "const.${name}"`, t, name);
      } else {
        this.constantsUsed.add(name);
      }
      return { kind: 'constant', name };
    }
    const name = t.text;
    // 函数调用
    if (this.at('(')) {
      return this.parseCall(t);
    }
    // 成员访问 / 下标：受限子集不支持，视为副作用或持久数组
    if (this.at('.') || this.at('[')) {
      const bad = this.take();
      if (bad.text === '.') {
        if (this.peek().kind === 'ident') this.take();
      } else {
        while (!this.isEof() && !this.at(']')) this.take();
        if (this.at(']')) this.take();
      }
      this.violation('E_COMPUTE_STATE', `禁止成员/下标访问 "${name}${bad.text}…"（I/O、副作用或持久变量）`, t, name);
      return { kind: 'local', name };
    }
    const binding = this.scope.kindOf(name);
    if (binding === 'input') {
      this.inputsUsed.add(name);
      return { kind: 'input', port: name };
    }
    if (binding === 'local' || binding === 'index') {
      return { kind: 'local', name };
    }
    if (this.ctx.constants[name] !== undefined) {
      this.constantsUsed.add(name);
      return { kind: 'constant', name };
    }
    // 未声明标识符：区分隐式时间访问、I/O/副作用、可调量、普通非编译器常量
    if (TIME_NAMES.has(name)) {
      this.violation('E_COMPUTE_STATE', `隐式时间访问 "${name}"；时间只能作为显式输入端口注入`, t, name);
    } else if (SIDE_EFFECT_NAMES.has(name)) {
      this.violation('E_COMPUTE_STATE', `禁止 I/O 或副作用 "${name}"`, t, name);
    } else if (this.ctx.tunableNames.includes(name)) {
      this.violation('E_COMPUTE_STATE', `可调量 "${name}" 必须声明为输入端口后才能引用`, t, name);
    } else {
      this.violation('E_COMPUTE_STATE', `引用非编译器常量 "${name}"；内部只含编译器常量与输入端口`, t, name);
    }
    return { kind: 'local', name };
  }

  private parseCall(nameToken: Token): IRExpr {
    const name = nameToken.text;
    this.take(); // (
    const args: IRExpr[] = [];
    if (!this.at(')')) {
      for (;;) {
        args.push(this.parseExpr());
        if (this.at(',')) {
          this.take();
          continue;
        }
        break;
      }
    }
    this.expect(')');
    return this.checkCall(name, args, nameToken);
  }

  /** 按 T00 冻结的 FunctionSpec 签名校验注册算子调用 */
  private checkCall(name: string, args: IRExpr[], token: Token): IRExpr {
    const spec = this.ctx.registry.get(name);
    if (!spec) {
      const reason = RECURSION_NAMES.has(name.toLowerCase()) || name === this.ctx.blockId
        ? '递归调用'
        : SIDE_EFFECT_NAMES.has(name) || TIME_NAMES.has(name)
          ? 'I/O、副作用或隐式时间访问'
          : '未注册的算子调用';
      this.violation('E_COMPUTE_STATE', `${reason} "${name}"；只允许 FunctionSpec 注册表中的纯函数`, token, name);
      return { kind: 'call', op: name, args };
    }
    const arity = spec.signature.arity;
    const params = spec.signature.params ?? [];
    if (args.length !== arity || (params.length > 0 && args.length !== params.length)) {
      this.violation(
        'E_BODY_OPERATOR',
        `算子 "${spec.id}" 需要 ${arity} 个参数，实际 ${args.length} 个`,
        token,
      );
    } else {
      params.forEach((param, i) => {
        const actual = inferExprType(args[i]!, this.ctx.registry);
        if (param.type !== actual) {
          this.violation(
            'E_BODY_OPERATOR',
            `算子 "${spec.id}" 第 ${i + 1} 个参数需要 ${param.type}，实际推断为 ${actual}`,
            token,
          );
        }
      });
    }
    this.operators.add(spec.id);
    return { kind: 'call', op: spec.id, args };
  }
}

/** 解析受限函数体文本 */
export function parseBody(source: string, ctx: ParseContext): ParsedBody {
  return new Parser(source, ctx).parse();
}

/* --------------------- 结构化 IRStatement[] 输入 --------------------- */

/**
 * 兼容 params.statements 的结构化输入（T23 夹具可直接写冻结 IR 形状）。
 * 走与文本解析同一套受限检查与算子签名校验，字符区间退化为 [0,0)。
 */
export function normalizeStatements(raw: unknown, ctx: ParseContext): ParsedBody {
  const violations: BodyViolation[] = [];
  const ranges: StatementRange[] = [];
  const operators = new Set<string>();
  const constantsUsed = new Set<string>();
  const inputsUsed = new Set<string>();
  const nonStandardFor: IRStatement[] = [];
  const scope = new Map<string, Binding>(ctx.inputs.map((n) => [n, 'input']));

  const fail = (code: BodyViolationCode, message: string, port?: string): void => {
    violations.push({ code, message, start: 0, end: 0, ...(port ? { port } : {}) });
  };

  const expr = (node: unknown): IRExpr => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      fail('E_BODY_SYNTAX', '非法 IRExpr 节点');
      return { kind: 'literal', value: 0 };
    }
    const e = node as Record<string, unknown>;
    switch (e.kind) {
      case 'literal':
        return { kind: 'literal', value: typeof e.value === 'number' && Number.isFinite(e.value) ? e.value : 0 };
      case 'constant': {
        const name = String(e.name ?? '');
        if (ctx.constants[name] === undefined) fail('E_COMPUTE_STATE', `引用非编译器常量 "${name}"`, name);
        else constantsUsed.add(name);
        return { kind: 'constant', name };
      }
      case 'input': {
        const port = String(e.port ?? '');
        if (!ctx.inputs.includes(port)) fail('E_COMPUTE_STATE', `未声明的输入端口 "${port}"`, port);
        else inputsUsed.add(port);
        return { kind: 'input', port };
      }
      case 'local': {
        const name = String(e.name ?? '');
        if (!scope.has(name) && ctx.constants[name] === undefined) {
          fail('E_COMPUTE_STATE', `引用非编译器常量 "${name}"`, name);
        }
        return { kind: 'local', name };
      }
      case 'unary':
        return { kind: 'unary', op: String(e.op ?? '+'), arg: expr(e.arg) };
      case 'binary':
        return { kind: 'binary', op: String(e.op ?? '+'), left: expr(e.left), right: expr(e.right) };
      case 'call': {
        const op = String(e.op ?? '');
        const args = Array.isArray(e.args) ? e.args.map(expr) : [];
        const spec = ctx.registry.get(op);
        if (!spec) {
          fail('E_COMPUTE_STATE', `未注册的算子调用 / 递归 / I/O 副作用 "${op}"`, op);
          return { kind: 'call', op, args };
        }
        const arity = spec.signature.arity;
        const params = spec.signature.params ?? [];
        if (args.length !== arity || (params.length > 0 && args.length !== params.length)) {
          fail('E_BODY_OPERATOR', `算子 "${spec.id}" 需要 ${arity} 个参数，实际 ${args.length} 个`);
        } else {
          params.forEach((param, i) => {
            const actual = inferExprType(args[i]!, ctx.registry);
            if (param.type !== actual) {
              fail('E_BODY_OPERATOR', `算子 "${spec.id}" 第 ${i + 1} 个参数类型不符：${param.type} ≠ ${actual}`);
            }
          });
        }
        operators.add(spec.id);
        return { kind: 'call', op: spec.id, args };
      }
      default:
        fail('E_BODY_SYNTAX', `未知 IRExpr.kind "${String(e.kind)}"`);
        return { kind: 'literal', value: 0 };
    }
  };

  const statements = (nodes: unknown): IRStatement[] => {
    if (!Array.isArray(nodes)) {
      fail('E_BODY_SYNTAX', 'statements 必须是数组');
      return [];
    }
    const out: IRStatement[] = [];
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) {
        fail('E_BODY_SYNTAX', '非法 IRStatement 节点');
        continue;
      }
      const s = node as Record<string, unknown>;
      let statement: IRStatement;
      switch (s.kind) {
        case 'local_assign': {
          const name = String(s.name ?? '');
          if (scope.get(name) === 'input') fail('E_COMPUTE_STATE', `禁止对输入端口 "${name}" 赋值`, name);
          scope.set(name, 'local');
          statement = { kind: 'local_assign', name, expr: expr(s.expr) };
          break;
        }
        case 'if_else':
          statement = {
            kind: 'if_else',
            condition: expr(s.condition),
            then: statements(s.then),
            else: statements(s.else),
          };
          break;
        case 'for_loop': {
          const index = String(s.index ?? 'i');
          const prev = scope.get(index);
          scope.set(index, 'index');
          statement = {
            kind: 'for_loop',
            index,
            bound: expr(s.bound),
            body: statements(s.body),
            staticallyBounded: s.staticallyBounded === true,
            ...(typeof s.boundValue === 'number' ? { boundValue: s.boundValue } : {}),
          };
          if (prev === undefined) scope.delete(index);
          else scope.set(index, prev);
          if (s.staticallyBounded !== true) nonStandardFor.push(statement);
          break;
        }
        case 'return':
          statement = { kind: 'return', expr: expr(s.expr) };
          break;
        case 'expr':
          statement = { kind: 'expr', expr: expr(s.expr) };
          break;
        default:
          fail('E_BODY_SYNTAX', `未知 IRStatement.kind "${String(s.kind)}"`);
          continue;
      }
      ranges.push({ statement, start: 0, end: 0 });
      out.push(statement);
    }
    return out;
  };

  return {
    statements: statements(raw),
    violations,
    ranges,
    operators: [...operators].sort(),
    constantsUsed: [...constantsUsed].sort(),
    inputsUsed: [...inputsUsed].sort(),
    nonStandardFor,
  };
}

/**
 * T04 受限 Python 子集解析（独占写 packages/compiler/src/body/**）。
 *
 * 输入：Compute 块 params 中的函数定义文本（或结构化 IRStatement[]）。
 * 文本形态必须为 Python 风格显式函数定义：
 *   def f(a, b):
 *       y1 = a + b
 *       if y1 > 0:
 *           y2 = y1 ** 2
 *       else:
 *           y2 = -y1
 *       for i in range(const.N):
 *           y2 = y2 + i
 *       return y1, y2
 * 输入端口 = def 参数名；输出端口 = return 值列表（标识符返回名优先，否则 y / y1..）。
 * 内部依然只允许编译器常量、输入端口、局部临时变量与注册算子；禁止持久变量、
 * 递归、I/O、副作用与隐式时间访问。算子调用按 FunctionSpec 签名校验。
 *
 * 运算符按 Python 语义解析：+ - * / // % **（右结合、优先于一元负号）、
 * 比较 == != < <= > >=（支持 a < b < c 链式）、and/or/not（not 低于比较）、
 * 一元 + -；运算符符号到 FunctionSpec.id 的映射见 operators.ts。
 */
import type { DiagnosticCode, FunctionRegistry, IRExpr, IRStatement, ValueType } from '@ode/contracts';
import { assignOutputNames } from '../../../blockspecs/src/computePorts';
import { tokenize, BodySyntaxError, type Token } from './lexer';

/** 语义违规用冻结码；语法/签名用本模块私有码，severity 由 codeSeverity 兜底为 error；
 *  数组方言的 E_SHAPE / E_TYPE_RANGE / 跨方言定向诊断等沿用契约诊断码表 */
export type BodyViolationCode =
  | 'E_COMPUTE_STATE' | 'E_BODY_SYNTAX' | 'E_BODY_OPERATOR' | DiagnosticCode;

export interface BodyViolation {
  code: BodyViolationCode;
  message: string;
  start: number;
  end: number;
  port?: string;
  /** 定向提示（如跨方言诊断指明正确写法或应切换的 language） */
  hint?: string;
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
  /** 结构化 IR 输入使用的输入端口（文本形态由 def 参数派生） */
  inputs: readonly string[];
  /** 结构化 IR 输入使用的输出端口（文本形态由 return 派生） */
  outputs?: readonly string[];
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
  /** 函数定义名（文本形态） */
  functionName?: string;
  /** 函数定义导出的输入端口（def 参数顺序） */
  inputs: string[];
  /** 函数定义导出的输出端口（return 值顺序） */
  outputs: string[];
  /** 数组方言推导的输入端口形状（ShapeSpec，键为端口名）；标量路径不出现 */
  inputShapes?: Record<string, string>;
  /** 数组方言推导的输出端口形状（ShapeSpec，键为端口名）；标量路径不出现 */
  outputShapes?: Record<string, string>;
  /** 数组方言提取的编译期常量数组 ROM（行主序扁平数值）；标量路径不出现 */
  romConstants?: Record<string, number[]>;
}

/* --------------------------------- 名单 --------------------------------- */

/** 持久变量 / 跨步状态声明 */
const PERSISTENT_KEYWORDS = new Set(['static', 'persistent', 'global', 'nonlocal', 'var', 'let']);
/** 超出受限子集的语句结构（递归、非定界循环、异常、动态分配……） */
const FORBIDDEN_STATEMENT_KEYWORDS = new Set([
  'function', 'while', 'do', 'switch', 'class', 'lambda', 'with', 'try',
  'except', 'finally', 'yield', 'async', 'await', 'import', 'from', 'new',
  'delete', 'throw',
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

const PREC_COMPARISON = 3;
/** 二元运算符优先级（与 Python 对齐：or < and < 比较 < 加减 < 乘除余；** 由 parsePower 右结合处理） */
const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  '||': 1, 'or': 1,
  '&&': 2, 'and': 2,
  '==': 3, '!=': 3,
  '<': 3, '<=': 3, '>': 3, '>=': 3,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '//': 6, '%': 6,
};

/** 可链式书写（Python `a < b < c`）的比较运算符 */
const CHAINED_COMPARISON_OPS = new Set(['==', '!=', '<', '<=', '>', '>=']);

/** 参与比较结果的类型推断（含逻辑运算） */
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
  private readonly root: Map<string, Binding>;
  private readonly stack: Array<Map<string, Binding>> = [];

  constructor(inputs: readonly string[]) {
    this.root = new Map();
    for (const name of inputs) this.root.set(name, 'input');
    this.stack.push(this.root);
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

  /** Python 函数体内的局部变量在函数作用域声明（if/else 分支外可见） */
  declareLocal(name: string): void {
    if (this.root.has(name) && this.root.get(name) === 'input') return;
    this.root.set(name, 'local');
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

interface ReturnRecord {
  values: IRExpr[];
  token: Token;
}

class Parser {
  private readonly tokens: Token[];
  private pos = 0;
  private scope = new Scope([]);
  private readonly returns: ReturnRecord[] = [];
  private signatureInputs: string[] = [];
  private signatureOutputs: string[] = [];
  private functionName: string | undefined;
  private defToken: Token | undefined;
  private defParsed = false;
  readonly violations: BodyViolation[] = [];
  readonly ranges: StatementRange[] = [];
  readonly operators = new Set<string>();
  readonly constantsUsed = new Set<string>();
  readonly inputsUsed = new Set<string>();
  readonly nonStandardFor: IRStatement[] = [];

  private readonly ctx: ParseContext;

  constructor(source: string, ctx: ParseContext) {
    this.ctx = ctx;
    this.tokens = tokenize(source);
  }

  parse(): ParsedBody {
    let statements: IRStatement[] = [];
    try {
      this.skipNewlines();
      if (!this.atKeyword('def')) {
        const t = this.peek();
        this.violations.push({
          code: 'E_BODY_SYNTAX',
          message: '函数体必须使用 Python 风格显式函数定义：以 "def 名称(参数...):" 开头',
          start: t.start,
          end: t.end,
        });
        return this.result(statements);
      }
      this.parseDefHeader();
      statements = this.parseSuite();
      this.skipNewlines();
      if (!this.isEof()) {
        const t = this.peek();
        this.violations.push({
          code: 'E_BODY_SYNTAX',
          message: `函数定义之后出现多余内容 "${t.text || '<EOF>'}"（顶层只允许一个函数定义）`,
          start: t.start,
          end: t.end,
        });
      }
      this.finalizeOutputs();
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
    return this.result(statements);
  }

  private result(statements: IRStatement[]): ParsedBody {
    return {
      statements,
      violations: this.violations,
      ranges: this.ranges,
      operators: [...this.operators].sort(),
      constantsUsed: [...this.constantsUsed].sort(),
      inputsUsed: [...this.inputsUsed].sort(),
      nonStandardFor: this.nonStandardFor,
      ...(this.functionName !== undefined ? { functionName: this.functionName } : {}),
      inputs: this.signatureInputs,
      outputs: this.signatureOutputs,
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
  private atKeyword(text: string): boolean {
    return this.peek().kind === 'keyword' && this.peek().text === text;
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
  private skipNewlines(): void {
    while (this.peek().kind === 'newline') this.take();
  }

  /* ----------------------------- 函数定义头 ----------------------------- */

  private parseDefHeader(): void {
    this.defToken = this.take(); // def
    const nameToken = this.peek();
    if (nameToken.kind !== 'ident') {
      this.syntax('def 后缺少函数名', nameToken);
      throw new BodySyntaxError('def 后缺少函数名', nameToken.start, nameToken.end);
    }
    this.take();
    this.functionName = nameToken.text;
    this.expect('(');
    const inputs: string[] = [];
    const seen = new Set<string>();
    if (!this.at(')')) {
      for (;;) {
        const param = this.peek();
        if (param.kind !== 'ident' || param.text === 'const' || param.text === 'range') {
          this.violation('E_BODY_SYNTAX', `def 参数必须是合法标识符（实际 "${param.text || '<EOF>'}"）`, param);
          throw new BodySyntaxError(`def 参数必须是合法标识符（实际 "${param.text || '<EOF>'}"）`, param.start, param.end);
        }
        this.take();
        if (seen.has(param.text)) {
          this.violation('E_BODY_SYNTAX', `def 参数 "${param.text}" 重复`, param);
        } else {
          seen.add(param.text);
          inputs.push(param.text);
        }
        if (this.at(',')) {
          this.take();
          if (this.at(')')) break;
          continue;
        }
        break;
      }
    }
    this.expect(')');
    this.expect(':');
    this.signatureInputs = inputs;
    this.scope = new Scope(inputs);
    this.defParsed = true;
  }

  /** 函数体（必须缩进；支持 def 后同行单语句形式） */
  private parseSuite(): IRStatement[] {
    if (this.peek().kind === 'newline') {
      this.take();
      if (this.peek().kind !== 'indent') {
        this.syntax('冒号后需要缩进的函数体');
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
    return this.parseSimpleStatement();
  }

  private parseStatements(): IRStatement[] {
    const out: IRStatement[] = [];
    while (true) {
      this.skipNewlines();
      if (this.isEof() || this.peek().kind === 'dedent') break;
      if (this.peek().kind === 'indent') {
        this.syntax('意外的缩进');
        this.take();
        continue;
      }
      const startToken = this.peek();
      const before = this.pos;
      const list = this.parseStatement();
      const endToken = this.tokens[Math.max(0, this.pos - 1)] ?? startToken;
      for (const s of list) {
        this.ranges.push({ statement: s, start: startToken.start, end: endToken.end });
        out.push(s);
      }
      if (this.pos === before) this.take();
    }
    return out;
  }

  /* ------------------------------- 语句 -------------------------------- */

  private parseStatement(): IRStatement[] {
    const t = this.peek();
    if (t.text === ';') {
      this.syntax('Python 风格函数体不使用分号');
      this.take();
      this.skipLine();
      return [];
    }
    if (t.text === '{' || t.text === '}') {
      this.syntax('Python 风格函数体使用缩进块而非花括号');
      this.take();
      this.skipBlock();
      return [];
    }
    if (t.kind === 'keyword' && PERSISTENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `禁止持久变量/跨步状态声明或非 Python 结构 "${t.text}"`, t);
      this.skipLineAndBlock();
      return [];
    }
    if (t.kind === 'keyword' && FORBIDDEN_STATEMENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `受限函数体禁止结构 "${t.text}"（递归 / 副作用 / 非定界流程）`, t);
      this.skipLineAndBlock();
      return [];
    }
    if (t.kind === 'keyword' && t.text === 'def') {
      this.violation('E_COMPUTE_STATE', '禁止嵌套函数定义与递归调用', t);
      this.skipLineAndBlock();
      return [];
    }
    if (t.kind === 'keyword' && t.text === 'if') return [this.parseIf()];
    if (t.kind === 'keyword' && t.text === 'for') return [this.parseFor()];
    if (t.kind === 'keyword' && t.text === 'return') return this.parseReturn();
    if (t.kind === 'keyword' && (t.text === 'elif' || t.text === 'else')) {
      this.syntax(`意外的 "${t.text}"`, t);
      this.skipLine();
      return [];
    }
    return this.parseSimpleStatement();
  }

  private parseSimpleStatement(): IRStatement[] {
    const t = this.peek();
    if (t.kind === 'keyword' && (t.text === 'if' || t.text === 'for' || t.text === 'def')) {
      if (t.text === 'def') {
        this.violation('E_COMPUTE_STATE', '禁止嵌套函数定义与递归调用', t);
      } else {
        this.syntax(`"${t.text}" 需要缩进代码块`, t);
      }
      this.skipLine();
      return [];
    }
    if (t.kind === 'keyword' && PERSISTENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `禁止持久变量/跨步状态声明或非 Python 结构 "${t.text}"`, t);
      this.skipLine();
      return [];
    }
    if (t.kind === 'keyword' && FORBIDDEN_STATEMENT_KEYWORDS.has(t.text)) {
      this.violation('E_COMPUTE_STATE', `受限函数体禁止结构 "${t.text}"（递归 / 副作用 / 非定界流程）`, t);
      this.skipLine();
      return [];
    }
    if (t.kind === 'keyword' && t.text === 'return') return this.parseReturn();
    if (t.kind === 'keyword' && (t.text === 'elif' || t.text === 'else')) {
      this.syntax(`意外的 "${t.text}"`, t);
      this.skipLine();
      return [];
    }
    if (t.kind === 'ident' && this.peek(1).text === '=') {
      return this.parseAssign();
    }
    if (t.text === ';') {
      this.syntax('Python 风格函数体不使用分号', t);
      this.take();
      this.skipLine();
      return [];
    }
    const expr = this.parseExpr();
    this.expectEndOfLine('表达式语句');
    return [{ kind: 'expr', expr }];
  }

  /** 跳到当前行结束（用于错误恢复） */
  private skipLine(): void {
    while (!this.isEof() && this.peek().kind !== 'newline' && this.peek().kind !== 'dedent') {
      this.take();
    }
    if (this.peek().kind === 'newline') this.take();
  }

  /** 跳到当前行结束；若下一行是同块缩进则整块跳过 */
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

  private skipBlock(): void {
    let depth = 1;
    while (!this.isEof() && depth > 0) {
      const t = this.take();
      if (t.text === '{') depth += 1;
      else if (t.text === '}') depth -= 1;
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
      this.syntax('Python 风格函数体不使用分号', t);
    } else {
      this.syntax(`${label}后需要换行（实际 "${t.text || '<EOF>'}"）`, t);
    }
    this.skipLine();
  }

  private parseAssign(): IRStatement[] {
    const nameToken = this.take();
    const name = nameToken.text;
    const binding = this.scope.kindOf(name);
    if (binding === 'input') {
      this.violation('E_COMPUTE_STATE', `禁止对输入端口 "${name}" 赋值（副作用）`, nameToken, name);
    } else if (binding === 'index') {
      this.violation('E_COMPUTE_STATE', `禁止对循环索引 "${name}" 赋值`, nameToken, name);
    } else if (binding === undefined) {
      if (this.ctx.constants[name] !== undefined) {
        this.violation('E_COMPUTE_STATE', `局部临时变量 "${name}" 与编译器常量重名`, nameToken, name);
      }
      this.scope.declareLocal(name);
    }
    if (!this.at('=')) {
      const opToken = this.peek();
      this.violation('E_BODY_SYNTAX', `不支持的赋值运算符 "${opToken.text}"（受限子集仅允许 "="）`, opToken);
      this.skipLine();
      return [];
    }
    this.take();
    const expr = this.parseExpr();
    this.expectEndOfLine('赋值语句');
    return [{ kind: 'local_assign', name, expr }];
  }

  private parseReturn(): IRStatement[] {
    const token = this.take(); // return
    if (
      this.peek().kind === 'newline' ||
      this.peek().kind === 'dedent' ||
      this.isEof()
    ) {
      this.violation('E_BODY_SYNTAX', 'return 至少需要一个返回值', token);
      this.expectEndOfLine('return 语句');
      return [];
    }
    const values = this.parseReturnValues();
    this.expectEndOfLine('return 语句');
    this.returns.push({ values, token });
    return [{ kind: 'return', values }];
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

  private parseReturnValues(): IRExpr[] {
    if (this.at('(') && this.isParenTuple()) {
      this.take();
      const values: IRExpr[] = [];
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
    const values: IRExpr[] = [this.parseExpr()];
    while (this.at(',')) {
      this.take();
      if (this.peek().kind === 'newline' || this.peek().kind === 'dedent' || this.isEof()) break;
      values.push(this.parseExpr());
    }
    return values;
  }

  private parseIf(): IRStatement {
    this.take(); // if
    const condition = this.parseExpr();
    this.expect(':');
    const then = this.parseSuite();
    const elseBranch = this.parseElseChain();
    return { kind: 'if_else', condition, then, else: elseBranch };
  }

  private parseElseChain(): IRStatement[] {
    if (this.atKeyword('elif')) {
      const token = this.take();
      void token;
      const condition = this.parseExpr();
      this.expect(':');
      const then = this.parseSuite();
      const elseBranch = this.parseElseChain();
      return [{ kind: 'if_else', condition, then, else: elseBranch }];
    }
    if (this.atKeyword('else')) {
      this.take();
      this.expect(':');
      return this.parseSuite();
    }
    return [];
  }

  private parseFor(): IRStatement {
    this.take(); // for
    const indexToken = this.peek();
    if (indexToken.kind !== 'ident') {
      this.violation('E_BODY_SYNTAX', 'for 头部缺少循环索引', indexToken);
      this.skipLineAndBlock();
      return { kind: 'for_loop', index: 'i', bound: { kind: 'literal', value: 0 }, body: [], staticallyBounded: false };
    }
    this.take();
    const index = indexToken.text;
    if (!(this.peek().kind === 'keyword' && this.peek().text === 'in')) {
      this.violation('E_BODY_SYNTAX', `for 循环仅支持 "for ${index} in range(上界):"`, this.peek());
      this.skipLineAndBlock();
      return { kind: 'for_loop', index, bound: { kind: 'literal', value: 0 }, body: [], staticallyBounded: false };
    }
    this.take(); // in
    const rangeToken = this.peek();
    if (!(rangeToken.kind === 'ident' && rangeToken.text === 'range')) {
      this.violation('E_BODY_SYNTAX', 'for 循环仅支持 range(上界)：上界为编译器常量或输入表达式', rangeToken);
      this.skipLineAndBlock();
      return { kind: 'for_loop', index, bound: { kind: 'literal', value: 0 }, body: [], staticallyBounded: false };
    }
    this.take(); // range
    this.expect('(');
    const bound = this.parseExpr();
    if (this.at(',')) {
      this.violation('E_BODY_SYNTAX', 'range 仅支持 1 个参数（上界）', this.peek());
      while (!this.isEof() && !this.at(')')) this.take();
    }
    this.expect(')');
    this.expect(':');
    if (this.scope.kindOf(index) === 'input') {
      this.violation('E_COMPUTE_STATE', `循环索引 "${index}" 与输入端口重名`, indexToken, index);
    }
    if (this.ctx.constants[index] !== undefined) {
      this.violation('E_COMPUTE_STATE', `循环索引 "${index}" 与编译器常量重名`, indexToken, index);
    }
    this.scope.push();
    this.scope.declare(index, 'index');
    const body = this.parseSuite();
    this.scope.pop();
    return { kind: 'for_loop', index, bound, body, staticallyBounded: false };
  }

  /* ------------------------------ 表达式 ------------------------------ */

  private parseExpr(minPrec = 0): IRExpr {
    let left = this.parseUnary();
    while (true) {
      const token = this.peek();
      const op = token.text;
      const prec = BINARY_PRECEDENCE[op];
      if (prec === undefined || prec < minPrec) break;
      if (prec === PREC_COMPARISON && CHAINED_COMPARISON_OPS.has(op)) {
        // Python 链式比较：a < b < c 等价于 (a < b) and (b < c)
        left = this.parseComparisonChain(left);
        continue;
      }
      this.take();
      const right = this.parseExpr(prec + 1);
      let mapped = op;
      if (op === 'and') mapped = '&&';
      else if (op === 'or') mapped = '||';
      left = { kind: 'binary', op: mapped, left, right };
    }
    return left;
  }

  private parseComparisonChain(first: IRExpr): IRExpr {
    let previous = first;
    let combined: IRExpr | undefined;
    while (CHAINED_COMPARISON_OPS.has(this.peek().text)) {
      const op = this.take().text;
      const right = this.parseExpr(PREC_COMPARISON + 1);
      const compare: IRExpr = { kind: 'binary', op, left: previous, right };
      combined = combined === undefined
        ? compare
        : { kind: 'binary', op: '&&', left: combined, right: compare };
      previous = right;
    }
    return combined ?? first;
  }

  private parseUnary(): IRExpr {
    const t = this.peek();
    if (t.text === 'not') {
      // Python 优先级：not 低于比较、高于 and/or；`not a == b` 即 not (a == b)
      this.take();
      return { kind: 'unary', op: '!', arg: this.parseExpr(PREC_COMPARISON) };
    }
    if (t.text === '-' || t.text === '+' || t.text === '!') {
      this.take();
      return { kind: 'unary', op: t.text, arg: this.parseUnary() };
    }
    return this.parsePower();
  }

  /** 幂运算：右结合且优先级高于一元负号（`-2 ** 2 == -4`，`2 ** -1 == 0.5`） */
  private parsePower(): IRExpr {
    const base = this.parsePrimary();
    if (this.at('**') || this.at('^')) {
      this.take();
      const exponent = this.parseUnary();
      return { kind: 'binary', op: '^', left: base, right: exponent };
    }
    return base;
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
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'false' || t.text === 'True' || t.text === 'False')) {
      const truthy = t.text === 'true' || t.text === 'True';
      return { kind: 'literal', value: truthy ? 1 : 0 };
    }
    if (t.kind === 'ident') {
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

  /* ---------------------------- 输出端口派生 ---------------------------- */

  private finalizeOutputs(): void {
    if (!this.defParsed) return;
    if (this.returns.length === 0) {
      if (this.violations.length === 0) {
        const token = this.defToken ?? this.peek();
        this.violation('E_BODY_SYNTAX', '函数体缺少 return 语句', token);
      }
      this.signatureOutputs = [];
      return;
    }
    const first = this.returns[0]!;
    const arity = first.values.length;
    for (const record of this.returns.slice(1)) {
      if (record.values.length !== arity) {
        this.violation(
          'E_BODY_SYNTAX',
          `return 的值个数应与首次 return 一致（应为 ${arity} 个，实际 ${record.values.length} 个）`,
          record.token,
        );
      }
    }
    const candidates = first.values.map((expr) => {
      if (expr.kind === 'local' && this.scope.kindOf(expr.name) !== undefined) return expr.name;
      if (expr.kind === 'input') return expr.port;
      return undefined;
    });
    this.signatureOutputs = assignOutputNames(candidates, this.signatureInputs);
  }
}

/** 解析受限函数体文本（保留旧调用签名） */
export function parseBody(source: string, ctx: ParseContext): ParsedBody {
  try {
    return new Parser(source, ctx).parse();
  } catch (error) {
    if (error instanceof BodySyntaxError) {
      return {
        statements: [],
        violations: [{ code: 'E_BODY_SYNTAX', message: error.message, start: error.start, end: error.end }],
        ranges: [],
        operators: [],
        constantsUsed: [],
        inputsUsed: [],
        nonStandardFor: [],
        inputs: [],
        outputs: [],
      };
    }
    throw error;
  }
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
        case 'return': {
          const rawValues = Array.isArray(s.values)
            ? s.values
            : (s.expr !== undefined ? [s.expr] : []);
          statement = { kind: 'return', values: rawValues.map(expr) };
          break;
        }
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

  const parsedStatements = statements(raw);
  let outputs = ctx.outputs !== undefined ? [...ctx.outputs] : [];
  if (ctx.outputs === undefined) {
    const firstReturn = parsedStatements.find((s): s is Extract<IRStatement, { kind: 'return' }> => s.kind === 'return');
    if (firstReturn) {
      const candidates = firstReturn.values.map((e) => {
        if (e.kind === 'local') return e.name;
        if (e.kind === 'input') return e.port;
        return undefined;
      });
      outputs = assignOutputNames(candidates, ctx.inputs);
    }
  }

  return {
    statements: parsedStatements,
    violations,
    ranges,
    operators: [...operators].sort(),
    constantsUsed: [...constantsUsed].sort(),
    inputsUsed: [...inputsUsed].sort(),
    nonStandardFor,
    inputs: [...ctx.inputs],
    outputs,
  };
}

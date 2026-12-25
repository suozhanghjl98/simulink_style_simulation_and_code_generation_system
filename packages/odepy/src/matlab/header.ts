/**
 * matlab-subset 函数头与编译期常量表达式解析（docs/15 §5.2、§2.1、R24/R29）。
 *
 * 形式：function [o1, o2] = name(p1, p2: vec[3,float64])
 * 维度与循环上界支持编译期常量表达式 constexpr；自由符号自动从 parameters 推定。
 */
import { formatShape, parseShape, type ShapeSpec } from '../../../contracts/src/shape';
import type {
  MatlabPragma,
  MatlabTypeNode,
  ScalarTypeName,
  Span,
} from './ast';
import { SCALAR_TYPE_NAMES } from './ast';
import {
  MATLAB_TO_ODEPY_HINT,
  pushDiagnostic,
  type MatlabDiagnostic,
} from './diagnostics';
import { MatlabSyntaxError, tokenizeMatlab, type MatlabToken } from './lexer';

export interface MatlabConstantInfo {
  /** number 为标量；一维数组为 vec[N]；二维行主序数组按 inferArrayShape 推导 */
  value: number | number[] | number[][];
  shape?: ShapeSpec;
  dtype?: string;
}

export interface MatlabHeaderOptions {
  /** 全局参数表 parameters（R24 自由常量自动推定、R29 %#pragma const 校验） */
  parameters?: Readonly<Record<string, MatlabConstantInfo>>;
  /** 已知输入端口形状（未提供类型注解时用于 checkMatlabHeaders） */
  inputShapes?: Readonly<Record<string, ShapeSpec>>;
  defaultFloat?: string;
}

export interface MatlabHeaderResult {
  name?: string;
  inputs: string[];
  outputs: string[];
  inputShapes: Record<string, ShapeSpec>;
  outputShapes: Record<string, ShapeSpec>;
  diagnostics: MatlabDiagnostic[];
}

export interface MatlabParsedHeader {
  name: string;
  outputs: Array<{ name: string; type?: MatlabTypeNode; span: Span }>;
  params: Array<{ name: string; type?: MatlabTypeNode; span: Span }>;
  /** 右括号之后的 token 下标 */
  headerEnd: number;
  span: Span;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set([
  'function', 'if', 'elseif', 'else', 'for', 'end', 'true', 'false',
  'def', 'elif', 'import', 'from', 'as', 'return', 'and', 'or', 'not',
  'True', 'False', 'None', 'while', 'class', 'lambda', 'global', 'static',
  'persistent', 'yield', 'pass', 'try', 'except', 'with', 'in', 'range',
]);

export function isPlainMatlabName(value: string): boolean {
  return IDENT.test(value) && !RESERVED.has(value);
}

/** 编译期常量表达式求值（仅整数/浮点字面量与 parameters 中的数值常量） */
export function evalConstexpr(
  text: string,
  constants?: Readonly<Record<string, number>>,
): number | undefined {
  const tokens = text.match(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z0-9_]*|[()+\-*/]/g);
  if (!tokens || tokens.join('') !== text.replace(/\s+/g, '')) return undefined;
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const parseAtom = (): number | undefined => {
    const t = peek();
    if (t === undefined) return undefined;
    if (t === '(') {
      pos += 1;
      const inner = parseAdd();
      if (peek() !== ')') return undefined;
      pos += 1;
      return inner;
    }
    if (/^\d/.test(t)) {
      pos += 1;
      return Number(t);
    }
    if (IDENT.test(t)) {
      pos += 1;
      return constants?.[t];
    }
    return undefined;
  };
  const parseMul = (): number | undefined => {
    let value = parseAtom();
    while (value !== undefined && (peek() === '*' || peek() === '/')) {
      const op = tokens[pos++]!;
      const rhs = parseAtom();
      if (rhs === undefined) return undefined;
      value = op === '*' ? value * rhs : rhs === 0 ? undefined : value / rhs;
    }
    return value;
  };
  const parseAdd = (): number | undefined => {
    let value = parseMul();
    while (value !== undefined && (peek() === '+' || peek() === '-')) {
      const op = tokens[pos++]!;
      const rhs = parseMul();
      if (rhs === undefined) return undefined;
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  };
  const result = parseAdd();
  return pos === tokens.length && result !== undefined && Number.isFinite(result)
    ? result
    : undefined;
}

class HeaderCursor {
  private pos: number;
  private readonly tokens: MatlabToken[];

  constructor(tokens: MatlabToken[], start: number) {
    this.tokens = tokens;
    this.pos = start;
  }

  get index(): number {
    return this.pos;
  }

  peek(offset = 0): MatlabToken {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  take(): MatlabToken {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }

  at(text: string): boolean {
    return this.peek().text === text;
  }

  expect(text: string): MatlabToken {
    if (!this.at(text)) {
      const t = this.peek();
      throw new MatlabSyntaxError(`期望 "${text}"，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    return this.take();
  }

  skipNewlines(): void {
    while (this.peek().kind === 'newline') this.take();
  }

  parseType(): MatlabTypeNode {
    const first = this.peek();
    if (first.kind !== 'ident') {
      throw new MatlabSyntaxError(`期望类型名，实际 "${first.text || '<EOF>'}"`, first.start, first.end);
    }
    const name = first.text;
    if (name === 'vec' || name === 'mat') {
      this.take();
      this.expect('[');
      const dims: string[] = [];
      const expected = name === 'vec' ? 1 : 2;
      for (let i = 0; i < expected; i += 1) {
        const parts: string[] = [];
        let depth = 0;
        while (true) {
          const t = this.peek();
          if (t.kind === 'eof' || t.kind === 'newline') {
            throw new MatlabSyntaxError('vec/mat 维度缺少结束符 "]"', t.start, t.end);
          }
          if (t.text === '(') depth += 1;
          else if (t.text === ')') depth -= 1;
          if (depth === 0 && (t.text === ',' || t.text === ']') && parts.length > 0) break;
          parts.push(this.take().text);
        }
        dims.push(parts.join(''));
        if (i < expected - 1) this.expect(',');
      }
      let element: MatlabTypeNode | undefined;
      if (this.at(',')) {
        this.take();
        element = this.parseType();
      }
      const close = this.expect(']');
      const span: Span = { start: first.start, end: close.end };
      const elem: MatlabTypeNode = element ?? {
        kind: 'scalar',
        name: 'float64',
        span: { start: close.start, end: close.end },
      };
      return name === 'vec'
        ? { kind: 'vector', size: dims[0]!, element: elem, span }
        : { kind: 'matrix', rows: dims[0]!, cols: dims[1]!, element: elem, span };
    }
    if (!(SCALAR_TYPE_NAMES as readonly string[]).includes(name)) {
      throw new MatlabSyntaxError(`未知标量类型 "${name}"`, first.start, first.end);
    }
    this.take();
    return {
      kind: 'scalar',
      name: name as ScalarTypeName,
      span: { start: first.start, end: first.end },
    };
  }
}

/** 从 token 列表的 function 位置解析函数头 */
export function parseMatlabHeaderAt(
  tokens: MatlabToken[],
  start: number,
): MatlabParsedHeader {
  const cur = new HeaderCursor(tokens, start);
  const fnToken = cur.expect('function');
  const outputs: MatlabParsedHeader['outputs'] = [];
  if (cur.at('[')) {
    const open = cur.take();
    while (!cur.at(']')) {
      const nameToken = cur.peek();
      if (nameToken.kind !== 'ident') {
        throw new MatlabSyntaxError('输出变量必须是合法标识符', nameToken.start, nameToken.end);
      }
      cur.take();
      let type: MatlabTypeNode | undefined;
      if (cur.at(':')) {
        cur.take();
        type = cur.parseType();
      }
      outputs.push({
        name: nameToken.text,
        type,
        span: { start: nameToken.start, end: type?.span.end ?? nameToken.end },
      });
      if (cur.at(',')) {
        cur.take();
        continue;
      }
      break;
    }
    const close = cur.expect(']');
    if (outputs.length === 0) {
      throw new MatlabSyntaxError('输出变量列表不能为空', open.start, close.end);
    }
    cur.expect('=');
  }
  const nameToken = cur.peek();
  if (nameToken.kind !== 'ident') {
    throw new MatlabSyntaxError('function 后缺少函数名', nameToken.start, nameToken.end);
  }
  cur.take();
  cur.expect('(');
  const params: MatlabParsedHeader['params'] = [];
  while (!cur.at(')')) {
    const paramToken = cur.peek();
    if (paramToken.kind !== 'ident') {
      throw new MatlabSyntaxError('形参必须是合法标识符', paramToken.start, paramToken.end);
    }
    cur.take();
    let type: MatlabTypeNode | undefined;
    if (cur.at(':')) {
      cur.take();
      type = cur.parseType();
    }
    params.push({
      name: paramToken.text,
      type,
      span: { start: paramToken.start, end: type?.span.end ?? paramToken.end },
    });
    if (cur.at(',')) {
      cur.take();
      continue;
    }
    break;
  }
  const closeParen = cur.expect(')');
  return {
    name: nameToken.text,
    outputs,
    params,
    headerEnd: cur.index,
    span: { start: fnToken.start, end: closeParen.end },
  };
}

/** 提取 %#pragma 指令与参数 */
export function collectMatlabPragmas(tokens: readonly MatlabToken[]): MatlabPragma[] {
  const pragmas: MatlabPragma[] = [];
  for (const token of tokens) {
    if (token.kind !== 'pragma') continue;
    const match = /^%#pragma\s+([A-Za-z_][A-Za-z0-9_]*)\s*(.*)$/i.exec(token.text);
    const directive = (match?.[1] ?? '').toLowerCase();
    const value = (match?.[2] ?? '').trim();
    pragmas.push({
      kind: 'pragma',
      directive,
      value,
      ...(directive === 'const'
        ? { names: value.split(/[\s,]+/).filter((s) => s !== '') }
        : {}),
      raw: token.text,
      start: token.start,
      end: token.end,
    });
  }
  return pragmas;
}

/** 校验指令：overflow 值、废弃的 %#pragma const（R29 / V25） */
export function validateMatlabPragmas(
  pragmas: readonly MatlabPragma[],
  options: MatlabHeaderOptions,
  inputs: readonly string[],
  diagnostics: MatlabDiagnostic[],
): void {
  const parameters = options.parameters ?? {};
  for (const pragma of pragmas) {
    if (pragma.directive === 'overflow') {
      if (pragma.value !== 'wrap' && pragma.value !== 'sat') {
        pushDiagnostic(
          diagnostics,
          'E_BODY_SYNTAX',
          `overflow 指令仅支持 wrap|sat，实际 "${pragma.value}"`,
          pragma,
          '请写 %#pragma overflow wrap 或 %#pragma overflow sat',
        );
      }
      continue;
    }
    if (pragma.directive === 'const') {
      const prefix = /^%#pragma\s+const\b/i.exec(pragma.raw)?.[0].length ?? 0;
      let searchFrom = prefix;
      for (const name of pragma.names ?? []) {
        const at = pragma.raw.indexOf(name, searchFrom);
        const start = pragma.start + (at >= 0 ? at : prefix);
        const nameSpan: Span = { start, end: start + name.length };
        searchFrom = (at >= 0 ? at + name.length : prefix);
        if (inputs.includes(name)) {
          pushDiagnostic(
            diagnostics,
            'E_BODY_SYNTAX',
            `已废弃的 %#pragma const 名字 "${name}" 与输入形参同名`,
            nameSpan,
            '请移除 %#pragma const；函数体引用 parameters 中的自由符号将自动推定为编译期常量',
          );
        } else if (!(name in parameters)) {
          pushDiagnostic(
            diagnostics,
            'E_BODY_SYNTAX',
            `已废弃的 %#pragma const 名字 "${name}" 不在 parameters 中`,
            nameSpan,
            '请移除 %#pragma const；函数体引用 parameters 中的自由符号将自动推定为编译期常量',
          );
        }
      }
      continue;
    }
    pushDiagnostic(
      diagnostics,
      'E_BODY_SYNTAX',
      `未知编译指令 "${pragma.directive}"`,
      pragma,
    );
  }
}

/** 校验函数头名字、重名与自由常量/输入端口撞名（R24） */
export function validateMatlabHeaderNames(
  header: MatlabParsedHeader,
  options: MatlabHeaderOptions,
  diagnostics: MatlabDiagnostic[],
): void {
  const parameters = options.parameters ?? {};
  const seenInputs = new Set<string>();
  for (const p of header.params) {
    if (!isPlainMatlabName(p.name)) {
      pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', `非法形参名 "${p.name}"`, p.span);
    } else if (seenInputs.has(p.name)) {
      pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', `形参 "${p.name}" 重复`, p.span);
    } else if (p.name in parameters) {
      pushDiagnostic(
        diagnostics,
        'E_BODY_SYNTAX',
        `自由常量 "${p.name}" 与输入端口同名`,
        p.span,
        '请为输入端口或全局参数改名，不做静默优先取常量',
      );
    }
    seenInputs.add(p.name);
  }
  const seenOutputs = new Set<string>();
  for (const o of header.outputs) {
    if (!isPlainMatlabName(o.name)) {
      pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', `非法输出变量名 "${o.name}"`, o.span);
    } else if (seenOutputs.has(o.name)) {
      pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', `输出变量 "${o.name}" 重复`, o.span);
    }
    seenOutputs.add(o.name);
  }
  if (!isPlainMatlabName(header.name)) {
    pushDiagnostic(diagnostics, 'E_BODY_SYNTAX', `非法函数名 "${header.name}"`, header.span);
  }
}

/** 类型注解转 ShapeSpec（维度支持 constexpr 与 parameters 中的整数常量） */
export function typeNodeToShape(
  node: MatlabTypeNode,
  constants?: Readonly<Record<string, number>>,
  diagnostics?: MatlabDiagnostic[],
): ShapeSpec {
  const dim = (text: string, span: Span): number => {
    const value = evalConstexpr(text, constants);
    if (value === undefined || !Number.isInteger(value) || value <= 0) {
      const message = `维度 "${text}" 不是正整数编译期常量`;
      if (diagnostics) pushDiagnostic(diagnostics, 'E_TYPE_RANGE', message, span);
      throw new MatlabSyntaxError(message, span.start, span.end);
    }
    return value;
  };
  try {
    if (node.kind === 'scalar') return 'scalar';
    if (node.kind === 'vector') {
      const rows = dim(node.size, node.span);
      return formatShape({ rows, cols: 1 });
    }
    return formatShape({
      rows: dim(node.rows, node.span),
      cols: dim(node.cols, node.span),
    });
  } catch {
    // 维度非法时回退为 scalar，避免级联崩溃；诊断已由 dim 记录
    return 'scalar';
  }
}

function numericConstants(
  parameters?: Readonly<Record<string, MatlabConstantInfo>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (parameters) {
    for (const [name, info] of Object.entries(parameters)) {
      if (typeof info.value === 'number') out[name] = info.value;
    }
  }
  return out;
}

/** 静态检查 MATLAB 函数头并派生输入/输出端口名与形状 */
export function checkMatlabHeaders(
  source: string,
  options: MatlabHeaderOptions = {},
): MatlabHeaderResult {
  const diagnostics: MatlabDiagnostic[] = [];
  const tokens = tokenizeMatlab(source, diagnostics);
  const pragmas = collectMatlabPragmas(tokens);
  const fnIndex = tokens.findIndex((t) => t.kind === 'keyword' && t.text === 'function');
  if (fnIndex < 0) {
    pushDiagnostic(
      diagnostics,
      'E_BODY_SYNTAX',
      '函数体必须以 "function [o1, ...] = name(p1, ...)" 开头',
      { start: 0, end: 0 },
      MATLAB_TO_ODEPY_HINT,
    );
    return {
      inputs: [], outputs: [], inputShapes: {}, outputShapes: {}, diagnostics,
    };
  }
  let header: MatlabParsedHeader;
  try {
    header = parseMatlabHeaderAt(tokens, fnIndex);
  } catch (error) {
    const e = error as Error & { start?: number; end?: number };
    pushDiagnostic(
      diagnostics,
      'E_BODY_SYNTAX',
      e.message,
      { start: e.start ?? 0, end: e.end ?? 0 },
      MATLAB_TO_ODEPY_HINT,
    );
    return {
      inputs: [], outputs: [], inputShapes: {}, outputShapes: {}, diagnostics,
    };
  }
  validateMatlabPragmas(pragmas, options, header.params.map((p) => p.name), diagnostics);
  validateMatlabHeaderNames(header, options, diagnostics);
  const constants = numericConstants(options.parameters);
  const inputShapes: Record<string, ShapeSpec> = {};
  for (const p of header.params) {
    const spec = p.type
      ? typeNodeToShape(p.type, constants, diagnostics)
      : (options.inputShapes?.[p.name] ?? 'scalar');
    try {
      inputShapes[p.name] = formatShape(parseShape(spec));
    } catch {
      inputShapes[p.name] = 'scalar';
    }
  }
  const outputShapes: Record<string, ShapeSpec> = {};
  for (const o of header.outputs) {
    outputShapes[o.name] = o.type ? typeNodeToShape(o.type, constants, diagnostics) : 'scalar';
  }
  return {
    name: header.name,
    inputs: header.params.map((p) => p.name),
    outputs: header.outputs.map((o) => o.name),
    inputShapes,
    outputShapes,
    diagnostics,
  };
}

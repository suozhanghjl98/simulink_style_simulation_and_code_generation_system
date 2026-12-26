/**
 * ODEPy 函数头解析（parser.ts 与端口派生共用唯一口径）。
 *
 * 形式：
 *   def name(p: T, ..., k: const T) -> (o: T, ...):
 *   def name(p: T) -> T:
 *   def name(p: T):                       # 无返回注解，退化为旧规则
 * T ∈ { bool, int8..uint32, float32, float64 }，并预留 vec[N,T] / mat[N,M,T]。
 */
import type {
  OdePyParam,
  OdePyReturnAnnotation,
  OdePyTypeNode,
  Span,
} from './ast';
import { OdePySyntaxError, tokenizeOdePy, tokenizeOdePyArray, type OdePyToken } from './lexer';
import { SCALAR_TYPE_SET } from './types';

export interface ParsedHeader {
  name: string;
  params: OdePyParam[];
  returnAnnotation?: OdePyReturnAnnotation;
  /** 冒号之后的 token 下标 */
  headerEnd: number;
  span: Span;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set([
  'def', 'if', 'elif', 'else', 'for', 'in', 'return', 'and', 'or', 'not',
  'True', 'False', 'true', 'false', 'const', 'range', 'None',
]);

function isPlainName(value: string): boolean {
  return IDENT.test(value) && !RESERVED.has(value);
}

function stripComment(line: string): string {
  const at = line.indexOf('#');
  return at >= 0 ? line.slice(0, at) : line;
}

/** 与 computePorts.ts 一致的确定性输出命名（避免循环依赖而本地实现） */
function assignOutputNames(
  candidates: ReadonlyArray<string | undefined>,
  inputs: readonly string[],
): string[] {
  const used = new Set(inputs);
  const total = candidates.length;
  const names: string[] = [];
  candidates.forEach((candidate, index) => {
    let name: string | undefined;
    if (typeof candidate === 'string' && isPlainName(candidate) && !used.has(candidate)) {
      name = candidate;
    }
    if (name === undefined) {
      const fallback = total === 1 ? 'y' : `y${index + 1}`;
      name = fallback;
      if (used.has(name)) {
        let next = 1;
        while (used.has(`${fallback}_${next}`)) next += 1;
        name = `${fallback}_${next}`;
      }
    }
    used.add(name);
    names.push(name);
  });
  return names;
}

function splitReturnList(raw: string): string[] {
  let text = raw.trim();
  if (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < text.length - 1) {
          wraps = false;
          break;
        }
      }
    }
    if (wraps) text = text.slice(1, -1);
  }
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      items.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail !== '') items.push(tail);
  else if (items.length > 0 && text.trim() !== '') items.push('');
  return items;
}

/** 无返回注解时从 return 语句反推输出端口（旧规则，容错） */
function inferReturnOutputs(body: string, inputs: readonly string[]): string[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripComment(lines[i] ?? '').trim();
    if (code === '' || code.toLowerCase().startsWith('#pragma') || /^import\s+/.test(code)) continue;
    if (/^def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(code)) {
      headerIndex = i;
      break;
    }
    return [];
  }
  if (headerIndex < 0) return [];
  const assigned = new Set<string>();
  for (const line of lines.slice(headerIndex + 1)) {
    const code = stripComment(line);
    const pattern = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) assigned.add(match[1]!);
  }
  const inputSet = new Set(inputs);
  let candidates: Array<string | undefined> | undefined;
  for (const line of lines.slice(headerIndex + 1)) {
    const code = stripComment(line);
    const at = /\breturn\b/.exec(code);
    if (!at) continue;
    const rest = code.slice(at.index + 'return'.length);
    if (rest.trim() === '') continue;
    const items = splitReturnList(rest);
    if (items.length === 0) continue;
    candidates = items.map((item) =>
      isPlainName(item) && (inputSet.has(item) || assigned.has(item)) ? item : undefined,
    );
    break;
  }
  return candidates === undefined ? [] : assignOutputNames(candidates, inputs);
}

class HeaderCursor {
  private pos: number;
  private readonly tokens: OdePyToken[];

  constructor(tokens: OdePyToken[], start: number) {
    this.tokens = tokens;
    this.pos = start;
  }

  get index(): number {
    return this.pos;
  }

  peek(offset = 0): OdePyToken {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }

  take(): OdePyToken {
    const t = this.peek();
    if (t.kind !== 'eof') this.pos += 1;
    return t;
  }

  at(text: string): boolean {
    return this.peek().text === text;
  }

  isEof(): boolean {
    return this.peek().kind === 'eof';
  }

  expect(text: string): OdePyToken {
    if (!this.at(text)) {
      const t = this.peek();
      throw new OdePySyntaxError(`期望 "${text}"，实际 "${t.text || '<EOF>'}"`, t.start, t.end);
    }
    return this.take();
  }

  skipLayout(): void {
    while (
      this.peek().kind === 'newline' ||
      this.peek().kind === 'indent' ||
      this.peek().kind === 'dedent'
    ) {
      this.take();
    }
  }

  /** 收集 constexpr 片段直到顶层 ',' 或 ']'，支持 N-1 / (N+1)/2 等常量表达式 */
  private parseConstexprFragment(): string {
    let depth = 0;
    let text = '';
    while (!this.isEof()) {
      const t = this.peek();
      if (depth === 0 && (t.text === ',' || t.text === ']')) break;
      if (t.text === '(' || t.text === '[') depth += 1;
      else if (t.text === ')' || t.text === ']') depth = Math.max(0, depth - 1);
      text += this.take().text;
    }
    return text;
  }

  private defaultElement(span: Span): OdePyTypeNode {
    return { kind: 'scalar', name: 'float64', span };
  }

  parseType(): OdePyTypeNode {
    this.skipLayout();
    const first = this.peek();
    if (first.kind !== 'ident') {
      throw new OdePySyntaxError(`期望类型名，实际 "${first.text || '<EOF>'}"`, first.start, first.end);
    }
    const name = first.text;
    if (name === 'vec' || name === 'mat' || name === 'np.ndarray') {
      this.take();
      this.expect('[');
      const dims: string[] = [];
      let element: OdePyTypeNode | undefined;
      const expected = name === 'mat' ? 2 : 1;
      for (let i = 0; i < expected; i += 1) {
        this.skipLayout();
        const fragment = this.parseConstexprFragment();
        if (fragment === '') {
          const t = this.peek();
          throw new OdePySyntaxError('vec/mat 维度应为整数常量表达式', t.start, t.end);
        }
        dims.push(fragment);
        this.skipLayout();
        if (this.at(',')) {
          this.take();
          this.skipLayout();
          // 可选元素类型：标量类型名即元素类型，否则为下一个维度
          if (dims.length >= expected && SCALAR_TYPE_SET.has(this.peek().text)) {
            element = this.parseType();
            break;
          }
        }
      }
      if (!element && dims.length >= expected && this.at(',')) {
        this.take();
        this.skipLayout();
        element = this.parseType();
      }
      const close = this.expect(']');
      const span: Span = { start: first.start, end: close.end };
      const elem = element ?? this.defaultElement({ start: close.start, end: close.end });
      if (name === 'mat' || (name === 'np.ndarray' && dims.length === 2)) {
        return {
          kind: 'matrix',
          rows: dims[0]!,
          cols: dims[1] ?? dims[0]!,
          element: elem,
          span,
        };
      }
      return { kind: 'vector', size: dims[0]!, element: elem, span };
    }
    this.take();
    return { kind: 'scalar', name, span: { start: first.start, end: first.end } };
  }
}

/** 从 token 列表的指定位置解析类型注解，返回节点与结束下标 */
export function parseTypeAt(
  tokens: OdePyToken[],
  start: number,
): { type: OdePyTypeNode; end: number } {
  const cur = new HeaderCursor(tokens, start);
  const type = cur.parseType();
  return { type, end: cur.index };
}

/** 从 token 列表的 def 位置解析函数头；失败抛 OdePySyntaxError */
export function parseDefHeaderAt(tokens: OdePyToken[], start: number): ParsedHeader {
  const cur = new HeaderCursor(tokens, start);
  const defToken = cur.expect('def');
  const nameToken = cur.peek();
  if (nameToken.kind !== 'ident') {
    throw new OdePySyntaxError('def 后缺少函数名', nameToken.start, nameToken.end);
  }
  cur.take();
  cur.expect('(');
  const params: OdePyParam[] = [];
  const seen = new Set<string>();
  cur.skipLayout();
  while (!cur.at(')')) {
    let isConst = false;
    const maybeConst = cur.peek();
    if (maybeConst.text === 'const') {
      isConst = true;
      cur.take();
      cur.skipLayout();
    }
    const paramToken = cur.peek();
    if (paramToken.kind !== 'ident' || isPlainName(paramToken.text) === false) {
      throw new OdePySyntaxError(
        `def 参数必须是合法标识符（实际 "${paramToken.text || '<EOF>'}"）`,
        paramToken.start,
        paramToken.end,
      );
    }
    cur.take();
    if (seen.has(paramToken.text)) {
      throw new OdePySyntaxError(`def 参数 "${paramToken.text}" 重复`, paramToken.start, paramToken.end);
    }
    seen.add(paramToken.text);
    cur.expect(':');
    cur.skipLayout();
    if (cur.peek().text === 'const') {
      isConst = true;
      cur.take();
    }
    const type = cur.parseType();
    params.push({
      name: paramToken.text,
      type,
      isConst,
      span: { start: maybeConst.start, end: type.span.end },
    });
    cur.skipLayout();
    if (cur.at(',')) {
      cur.take();
      cur.skipLayout();
      continue;
    }
    break;
  }
  const closeParen = cur.expect(')');
  let returnAnnotation: OdePyReturnAnnotation | undefined;
  cur.skipLayout();
  if (cur.at('->')) {
    const arrow = cur.take();
    cur.skipLayout();
    if (cur.at('(')) {
      cur.take();
      const types: OdePyTypeNode[] = [];
      const names: Array<string | undefined> = [];
      let named = false;
      cur.skipLayout();
      while (!cur.at(')')) {
        const item = cur.peek();
        if (item.kind === 'ident' && cur.peek(1).text === ':') {
          const nameToken = cur.take();
          cur.take(); // :
          types.push(cur.parseType());
          names.push(nameToken.text);
          named = true;
        } else {
          types.push(cur.parseType());
          names.push(undefined);
        }
        cur.skipLayout();
        if (cur.at(',')) {
          cur.take();
          cur.skipLayout();
          continue;
        }
        break;
      }
      const close = cur.expect(')');
      returnAnnotation = { named, types, names, span: { start: arrow.start, end: close.end } };
    } else {
      const type = cur.parseType();
      returnAnnotation = {
        named: false,
        types: [type],
        names: [undefined],
        span: { start: arrow.start, end: type.span.end },
      };
    }
  }
  const colon = cur.expect(':');
  return {
    name: nameToken.text,
    params,
    returnAnnotation,
    headerEnd: cur.index,
    span: { start: defToken.start, end: colon.end },
  };
}

/** 提取 ODEPy 函数头文本（首个有效 def 行；支持跨行函数头） */
function extractHeaderText(body: string): string | undefined {
  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let offset = 0;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const code = stripComment(line).trim();
    if (code === '' || code.toLowerCase().startsWith('#pragma') || /^import\s+/.test(code)) {
      offset += line.length + 1;
      continue;
    }
    if (!/^def\s+/.test(code)) return undefined;
    start = offset;
    break;
  }
  if (start < 0) return undefined;
  // 逐行累积，直到括号平衡且该行包含冒号（处理跨行参数与返回注解）
  let depth = 0;
  let end = start;
  for (let i = start; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === '\n') break;
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    end = i + 1;
  }
  let lineEnd = end;
  while (depth > 0 && lineEnd < normalized.length) {
    const nl = normalized.indexOf('\n', lineEnd);
    const nextEnd = nl < 0 ? normalized.length : nl + 1;
    const segment = normalized.slice(lineEnd, nextEnd);
    for (const ch of segment) {
      if (ch === '(' || ch === '[') depth += 1;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    }
    lineEnd = nextEnd;
    end = nextEnd;
    if (depth === 0 && segment.includes(':')) break;
  }
  return normalized.slice(start, end);
}

/**
 * 由 ODEPy 函数头提取输入/输出端口。
 * 无法识别 ODEPy def 头时返回 undefined（交由旧规则解析）。
 * 返回注解优先；无返回注解时退化为旧 return 表达式反推规则。
 */
export function parseOdePyHeader(body: string): { inputs: string[]; outputs: string[] } | undefined {
  if (typeof body !== 'string' || body.trim() === '') return undefined;
  const headerText = extractHeaderText(body);
  if (headerText === undefined) return undefined;
  let tokens: OdePyToken[];
  try {
    tokens = tokenizeOdePy(headerText);
  } catch {
    return undefined;
  }
  const defIndex = tokens.findIndex((t) => t.kind === 'keyword' && t.text === 'def');
  if (defIndex < 0) return undefined;
  let header: ParsedHeader;
  try {
    header = parseDefHeaderAt(tokens, defIndex);
  } catch {
    return undefined;
  }
  const inputs = header.params.filter((p) => !p.isConst).map((p) => p.name);
  const annotation = header.returnAnnotation;
  if (annotation === undefined) {
    return { inputs, outputs: inferReturnOutputs(body, inputs) };
  }
  if (annotation.named) {
    return { inputs, outputs: annotation.names.map((name) => name ?? 'y') };
  }
  return { inputs, outputs: assignOutputNames(annotation.types.map(() => undefined), inputs) };
}

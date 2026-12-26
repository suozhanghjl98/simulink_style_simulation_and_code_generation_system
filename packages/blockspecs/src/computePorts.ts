/**
 * Compute 函数定义 → 端口派生（纯函数，UI / 校验 / 编译器共用命名口径）。
 *
 * 语法约定：函数体以 Python 风格 `def 名称(参数...):` 开头；
 *  - 输入端口名 = def 参数名，顺序与参数列表一致；
 *  - 输出端口名 = return 值列表：简单变量/参数名优先作为端口名，
 *    表达式或重名位置退化为 y（单输出）/ y1, y2…（多输出）。
 */
import type { BlockSpec, PortSpec } from '@ode/contracts';
import { formatShape, parseShape } from '../../contracts/src/shape';
import { parseDefHeaderAt, parseOdePyHeader } from '../../odepy/src/header';
import { tokenizeOdePy } from '../../odepy/src/lexer';
import { checkMatlabHeaders, evalConstexpr } from '../../odepy/src/matlab/header';

export interface ComputePorts {
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  /** 可选：与 inputs 一一对应的 ShapeSpec；仅方言前端显式提供时出现 */
  readonly inputShapes?: readonly (string | undefined)[];
  /** 可选：与 outputs 一一对应的 ShapeSpec；仅方言前端显式提供时出现 */
  readonly outputShapes?: readonly (string | undefined)[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set([
  'def', 'if', 'elif', 'else', 'for', 'in', 'return', 'and', 'or', 'not',
  'True', 'False', 'true', 'false', 'const', 'range', 'None',
]);

function isPlainName(value: string): boolean {
  return IDENT.test(value) && !RESERVED.has(value);
}

/**
 * 由返回项候选名 + 输入参数名确定唯一输出端口名（确定性、无状态）。
 * 候选名有效且不与输入/已用端口冲突时优先采用；否则按位置回退 y / yN。
 */
export function assignOutputNames(
  candidates: ReadonlyArray<string | undefined>,
  inputs: readonly string[],
): string[] {
  const used = new Set(inputs);
  const total = candidates.length;
  const names: string[] = [];
  candidates.forEach((candidate, index) => {
    let name: string | undefined;
    if (
      typeof candidate === 'string' &&
      isPlainName(candidate) &&
      !used.has(candidate)
    ) {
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

function stripComment(line: string): string {
  const at = line.indexOf('#');
  return at >= 0 ? line.slice(0, at) : line;
}

/** 解析 def 参数列表；非法/重名返回 undefined */
export function parseDefParams(raw: string): string[] | undefined {
  const text = raw.trim();
  if (text === '') return [];
  const parts = text.split(',').map((part) => part.trim());
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  const inputs: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!isPlainName(part)) return undefined;
    if (seen.has(part)) return undefined;
    seen.add(part);
    inputs.push(part);
  }
  return inputs;
}

/** 拆分 return 后的顶层逗号列表（支持 return (a, b)） */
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

/** 类型注解 → ShapeSpec（仅返回非标量形状；维度为编译期整数常量表达式） */
function shapeOfTypeNode(node: {
  kind: 'scalar' | 'vector' | 'matrix';
  size?: string;
  rows?: string;
  cols?: string;
}): string | undefined {
  const dim = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const value = evalConstexpr(raw);
    return Number.isInteger(value) && value! > 0 ? value : undefined;
  };
  try {
    if (node.kind === 'scalar') return undefined;
    if (node.kind === 'vector') {
      const n = dim(node.size);
      return n !== undefined && n > 1 ? formatShape(parseShape(`vec[${n}]`)) : undefined;
    }
    const rows = dim(node.rows);
    const cols = dim(node.cols);
    if (rows === undefined || cols === undefined) return undefined;
    const spec = formatShape(parseShape(`mat[${rows},${cols}]`));
    return spec === 'scalar' ? undefined : spec;
  } catch {
    return undefined;
  }
}

/** 提取 ODEPy 函数头文本（首个有效 def 行，支持跨行函数头） */
function extractOdePyHeaderText(body: string): string | undefined {
  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let offset = 0;
  let start = -1;
  for (const line of lines) {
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

/** 只读消费 ODEPy 头解析，派生带非标量形状的 ComputePorts */
function odePyPortsWithShapes(body: string): ComputePorts | undefined {
  const base = parseOdePyHeader(body);
  if (base === undefined) return undefined;
  const headerText = extractOdePyHeaderText(body);
  if (headerText === undefined) return base;
  let tokens;
  try {
    tokens = tokenizeOdePy(headerText);
  } catch {
    return base;
  }
  const defIndex = tokens.findIndex((t) => t.kind === 'keyword' && t.text === 'def');
  if (defIndex < 0) return base;
  let header;
  try {
    header = parseDefHeaderAt(tokens, defIndex);
  } catch {
    return base;
  }
  const inputShapes = header.params.map((p) => shapeOfTypeNode(p.type));
  const annotation = header.returnAnnotation;
  if (annotation === undefined) return base;
  const outputShapes = annotation.types.map((t) => shapeOfTypeNode(t));
  if (![...inputShapes, ...outputShapes].some((s) => s !== undefined)) return base;
  return {
    inputs: base.inputs,
    outputs: base.outputs,
    ...(inputShapes.some((s) => s !== undefined) ? { inputShapes } : {}),
    ...(outputShapes.some((s) => s !== undefined) ? { outputShapes } : {}),
  };
}

/** 只读消费 matlab-subset 头解析，派生带非标量形状的 ComputePorts */
function matlabPortsWithShapes(body: string): ComputePorts | undefined {
  const header = checkMatlabHeaders(body);
  if (header.diagnostics.some((d) => d.severity === 'error')) return undefined;
  const inputShapes = header.inputs.map((name) => {
    const spec = header.inputShapes[name];
    return spec !== undefined && spec !== 'scalar' ? spec : undefined;
  });
  const outputShapes = header.outputs.map((name) => {
    const spec = header.outputShapes[name];
    return spec !== undefined && spec !== 'scalar' ? spec : undefined;
  });
  if (![...inputShapes, ...outputShapes].some((s) => s !== undefined)) return undefined;
  return {
    inputs: header.inputs,
    outputs: header.outputs,
    ...(inputShapes.some((s) => s !== undefined) ? { inputShapes } : {}),
    ...(outputShapes.some((s) => s !== undefined) ? { outputShapes } : {}),
  };
}

/**
 * 从函数定义文本提取端口（轻量、容错：用于 UI 实时渲染与校验阶段端口表）。
 * 无法识别 def 头时返回 undefined。
 */
export function computePortsFromBody(body: string, language?: string): ComputePorts | undefined {
  if (typeof body !== 'string' || body.trim() === '') return undefined;
  if (language === 'odepy') {
    const derived = parseOdePyHeader(body);
    if (derived !== undefined) return derived;
  }
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let headerIndex = -1;
  let inputs: string[] | undefined;
  let inlineSuite = '';
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripComment(lines[i] ?? '').trim();
    if (code === '' || code.toLowerCase().startsWith('#pragma') || /^import\s+/.test(code)) continue;
    const match = /^def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*:(.*)$/.exec(code);
    if (!match) return undefined;
    inputs = parseDefParams(match[2] ?? '');
    if (inputs === undefined) return undefined;
    headerIndex = i;
    inlineSuite = (match[3] ?? '').trim();
    break;
  }
  if (headerIndex < 0 || inputs === undefined) return undefined;

  // 函数体内被赋值的局部变量名（用于判定 return 标识符是否可作为端口名）
  const assigned = new Set<string>();
  for (const line of lines.slice(headerIndex + 1)) {
    const code = stripComment(line);
    const pattern = /\b([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(code)) !== null) assigned.add(match[1]!);
  }
  const inputSet = new Set(inputs);
  let candidates: Array<string | undefined> | undefined;
  const scan = (line: string): void => {
    if (candidates !== undefined) return;
    const code = stripComment(line);
    const at = /\breturn\b/.exec(code);
    if (!at) return;
    const rest = code.slice(at.index + 'return'.length);
    if (rest.trim() === '') return;
    const items = splitReturnList(rest);
    if (items.length === 0) return;
    candidates = items.map((item) =>
      isPlainName(item) && (inputSet.has(item) || assigned.has(item)) ? item : undefined,
    );
  };
  if (inlineSuite !== '') scan(inlineSuite);
  for (let i = headerIndex + 1; i < lines.length && candidates === undefined; i += 1) {
    scan(lines[i] ?? '');
  }
  const outputs = candidates === undefined ? [] : assignOutputNames(candidates, inputs);
  return { inputs, outputs };
}

/** 仅当显式提供对应 shape 时透传；缺省逐字段保持既有 scalar 口径 */
export function computePortSpecs(ports: ComputePorts): PortSpec[] {
  return [
    ...ports.inputs.map((name, index): PortSpec => {
      const shape = ports.inputShapes?.[index];
      return {
        name,
        direction: 'in',
        type: 'real',
        ...(typeof shape === 'string' && shape !== '' ? { shape } : {}),
      };
    }),
    ...ports.outputs.map((name, index): PortSpec => {
      const shape = ports.outputShapes?.[index];
      return {
        name,
        direction: 'out',
        type: 'real',
        ...(typeof shape === 'string' && shape !== '' ? { shape } : {}),
      };
    }),
  ];
}

/** 从 params.inputShapes / outputShapes（Record 或按端口顺序数组）提取形状表 */
function shapeArrayOf(
  value: unknown,
  names: readonly string[],
): Array<string | undefined> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: Array<string | undefined> = names.map(() => undefined);
  if (Array.isArray(value)) {
    names.forEach((_, i) => {
      const shape = value[i];
      if (typeof shape === 'string' && shape !== '') out[i] = shape;
    });
  } else {
    const record = value as Record<string, unknown>;
    names.forEach((name, i) => {
      const shape = record[name];
      if (typeof shape === 'string' && shape !== '') out[i] = shape;
    });
  }
  return out.some((s) => s !== undefined) ? out : undefined;
}

/** 从 params.inputs / params.outputs 端口声明对象中提取 shape 字段 */
function shapesFromPortDecls(
  raw: unknown,
  names: readonly string[],
): Array<string | undefined> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byName = new Map<string, string>();
  for (const item of raw) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.name === 'string' && typeof rec.shape === 'string' && rec.shape !== '') {
        byName.set(rec.name, rec.shape);
      }
    }
  }
  if (byName.size === 0) return undefined;
  const out = names.map((name) => byName.get(name));
  return out.some((s) => s !== undefined) ? out : undefined;
}

function mergeShapeArrays(
  ...sources: Array<Array<string | undefined> | undefined>
): Array<string | undefined> | undefined {
  let result: Array<string | undefined> | undefined;
  for (const source of sources) {
    if (source === undefined) continue;
    if (result === undefined) result = [...source];
    else source.forEach((shape, i) => { if (shape !== undefined) result![i] = shape; });
  }
  return result;
}

/** 由 Compute.params / FunctionBodyIR 派生完整 ComputePorts（含可选非标量形状） */
export function computePortsForParams(
  params: Readonly<Record<string, unknown>>,
  bodyIR?: {
    inputs?: readonly string[];
    outputs?: readonly string[];
    inputShapes?: Readonly<Record<string, string>>;
    outputShapes?: Readonly<Record<string, string>>;
  },
): ComputePorts | undefined {
  const body = typeof params.body === 'string' ? params.body : undefined;
  const language = typeof params.language === 'string' ? params.language : undefined;
  const derived = body !== undefined
    ? computePortsFromBody(body, language)
    : undefined;
  const matlab = derived === undefined && body !== undefined && language === 'matlab-subset'
    ? matlabPortsWithShapes(body)
    : undefined;
  const inputs = derived?.inputs ?? matlab?.inputs ?? bodyIR?.inputs ?? asNameListOf(params.inputs);
  const outputs = derived?.outputs ?? matlab?.outputs ?? bodyIR?.outputs ?? asNameListOf(params.outputs);
  if (inputs.length === 0 && outputs.length === 0) return undefined;
  const header = body !== undefined
    ? (language === 'odepy'
        ? odePyPortsWithShapes(body)
        : language === 'matlab-subset'
          ? matlabPortsWithShapes(body)
          : undefined)
    : undefined;
  const inputShapes = mergeShapeArrays(
    shapeArrayOf(header?.inputShapes, inputs),
    shapeArrayOf(bodyIR?.inputShapes, inputs),
    shapesFromPortDecls(params.inputs, inputs),
    shapeArrayOf(params.inputShapes, inputs),
  );
  const outputShapes = mergeShapeArrays(
    shapeArrayOf(header?.outputShapes, outputs),
    shapeArrayOf(bodyIR?.outputShapes, outputs),
    shapesFromPortDecls(params.outputs, outputs),
    shapeArrayOf(params.outputShapes, outputs),
  );
  return {
    inputs,
    outputs,
    ...(inputShapes ? { inputShapes } : {}),
    ...(outputShapes ? { outputShapes } : {}),
  };
}

function asNameListOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = (item as Record<string, unknown>).name;
      if (typeof name === 'string') out.push(name);
    }
  }
  return out;
}

/**
 * 块的显示端口：计算块按函数定义派生；解析失败时回退 BlockSpec.ports
 * （真实 Compute 的静态端口为空；测试注册表可显式给出静态端口）。
 * Compute.params 显式形状（inputShapes/outputShapes/端口声明）优先于函数头派生形状。
 */
export function portsForBlock(
  spec: BlockSpec,
  params: Readonly<Record<string, unknown>>,
): PortSpec[] {
  if (spec.kind === 'compute' && typeof params.body === 'string') {
    const derived = computePortsForParams(params);
    if (derived !== undefined) return computePortSpecs(derived);
  }
  return spec.ports.map((port) => ({ ...port }));
}

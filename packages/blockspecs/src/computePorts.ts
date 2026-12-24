/**
 * Compute 函数定义 → 端口派生（纯函数，UI / 校验 / 编译器共用命名口径）。
 *
 * 语法约定：函数体以 Python 风格 `def 名称(参数...):` 开头；
 *  - 输入端口名 = def 参数名，顺序与参数列表一致；
 *  - 输出端口名 = return 值列表：简单变量/参数名优先作为端口名，
 *    表达式或重名位置退化为 y（单输出）/ y1, y2…（多输出）。
 */
import type { BlockSpec, PortSpec } from '@ode/contracts';
import { parseOdePyHeader } from '../../odepy/src/header';

export interface ComputePorts {
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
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
    if (code === '') continue;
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

export function computePortSpecs(ports: ComputePorts): PortSpec[] {
  return [
    ...ports.inputs.map((name): PortSpec => ({ name, direction: 'in', type: 'real' })),
    ...ports.outputs.map((name): PortSpec => ({ name, direction: 'out', type: 'real' })),
  ];
}

/**
 * 块的显示端口：计算块按函数定义派生；解析失败时回退 BlockSpec.ports
 * （真实 Compute 的静态端口为空；测试注册表可显式给出静态端口）。
 */
export function portsForBlock(
  spec: BlockSpec,
  params: Readonly<Record<string, unknown>>,
): PortSpec[] {
  if (spec.kind === 'compute' && typeof params.body === 'string') {
    const derived = computePortsFromBody(
      params.body,
      typeof params.language === 'string' ? params.language : undefined,
    );
    if (derived !== undefined) return computePortSpecs(derived);
  }
  return spec.ports.map((port) => ({ ...port }));
}

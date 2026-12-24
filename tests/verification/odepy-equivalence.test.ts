/**
 * ODEPy 端到端四路逐位一致性验证。
 *
 * 覆盖链路：
 *   1) packages/odepy/src/interp.ts 的 evaluateOdePy（语言级解释器）
 *   2) runtime/solver/interp.ts 的算子 DAG 解释执行（真实 compile / validate / elaborateBody / plan）
 *   3) runtime/codegen/c99.ts 整模型 C99（有 C 编译器时编译驱动实跑，否则解析生成 C 文本求值）
 *   4) runtime/codegen/component/emit.ts 组件级 C99（generateSubsystemC99 / emitComponentC）
 *
 * 另有 legacy python-subset 回归：^ / ** 仍映射到 pow，不受 operators.ts 位运算扩展影响。
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { DataType, IRExpr, IRStatement, Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { functionRegistry } from '../../packages/blockspecs/src/index';
import {
  applyCodegenTemplate,
  FUNCTION_SPECS,
} from '../../packages/blockspecs/src/functions';
import { evaluateOdePy } from '../../packages/odepy/src/interp';
import { parseBodyForLanguage } from '../../packages/odepy/src/dispatch';
import { createInterpreter } from '../../runtime/solver/interp';
import { generateC99 } from '../../runtime/codegen/c99';
import { parseGeneratedModel } from '../../runtime/codegen/harness/cSide';
import { bitwiseEqual, bitsOf } from '../../runtime/codegen/harness/compare';
import { compileModelStep, probeCCompiler } from '../../runtime/codegen/harness/compiler';
import { parseDriverTrace } from '../../runtime/codegen/equivalence';
import {
  checkComponentInvariants,
  emitComponentC,
  planComponentSchedule,
} from '../../runtime/codegen/component/emit';
import type { ComponentGraph } from '../../runtime/codegen/component/extract';
import type { ComputeInfo, InferenceResult } from '../../runtime/codegen/component/infer';
import { resolveDefaultTypes } from '../../runtime/codegen/component/types';

/* ------------------------------ ODEPy 模型 ------------------------------ */

const BITWISE_BODY = [
  'def f(u: int32, k: const int32, sh: const int32) -> (o: float64):',
  '    acc: int32 = 0',
  '    if u > 10:',
  '        acc = (u & k) ^ int32(-3)',
  '    elif u < -10:',
  '        acc = (~u) | (u >> sh)',
  '    else:',
  '        acc = (u << sh) + (u % 7)',
  '    for i in range(3):',
  '        acc = acc + i',
  '    bits: int32 = (acc ^ k) >> 33',
  '    y: float64 = sqrt(float64(9)) + clamp(float64(bits), -100.5, 100.5)',
  '    return y',
].join('\n');

const NUMERIC_BODY = [
  'def f(u: float64, bias: const float64) -> (o: float64):',
  '    acc: float64 = 0.0',
  '    if u > 10.5:',
  '        acc = u // 3 + bias',
  '    elif u < -10.5:',
  '        acc = u % 4 - bias',
  '    else:',
  '        acc = u * 2 + bias',
  '    for i in range(3):',
  '        acc = acc + float64(i)',
  '    o = clamp(acc + sqrt(float64(9)), -100.5, 100.5)',
  '    return o',
].join('\n');

interface OdePyCase {
  id: string;
  body: string;
  constants: Record<string, number>;
  inputs: readonly number[];
  bitwise: boolean;
}

const CASES: readonly OdePyCase[] = [
  {
    id: 'bitwise-branch',
    body: BITWISE_BODY,
    constants: { k: 0x5a5, sh: 35 },
    inputs: [-2147483648, -1234567, -11, -3, 0, 7, 11, 1024, 2147483647],
    bitwise: true,
  },
  {
    id: 'numeric-branch',
    body: NUMERIC_BODY,
    constants: { bias: 2.5 },
    inputs: [-17.5, -10, -3.25, 0, 4.5, 11.75, 42],
    bitwise: false,
  },
];

function wholeModel(
  body: string,
  constants: Record<string, number>,
  x0: number,
  language = 'odepy',
  outPort = 'o',
): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 0.1, x0 } },
      { id: 'c1', type: 'Compute', params: { body, language } },
      { id: 'd2', type: 'UnitDelay', params: { ts: 0.1, x0: 0 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: outPort }, to: { block: 'd2', port: 'u' } },
    ],
    boundaries: { inputs: [], constants, outputs: [{ name: outPort }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: outPort }],
  };
}

/* ------------------ 生成 C99 的逐位表达式求值（无编译器兜底） ------------------ */

interface CEnv {
  v: number[];
  x_d: number[];
  zoh: number[];
  in: Record<string, number>;
  out: Record<string, number>;
  vars: Record<string, number>;
}

interface CToken {
  kind: 'num' | 'ident' | 'op' | 'lparen' | 'rparen' | 'lbracket' | 'rbracket'
    | 'question' | 'colon' | 'comma' | 'arrow' | 'dot';
  text: string;
  value?: number;
}

const C_NUMBER = /^(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uUlLfF]*/;
const C_IDENT = /^[A-Za-z_]\w*/;
const C_TWO = /^(<=|>=|==|!=|&&|\|\||<<|>>|->)/;
const C_SINGLE: Record<string, CToken['kind']> = {
  '(': 'lparen', ')': 'rparen', '[': 'lbracket', ']': 'rbracket',
  '?': 'question', ':': 'colon', ',': 'comma', '.': 'dot',
};
const C_INT_TYPES = new Set([
  'int', 'int8_t', 'int16_t', 'int32_t', 'int64_t',
  'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
]);
const C_UNSIGNED_TYPES = new Set(['uint8_t', 'uint16_t', 'uint32_t', 'uint64_t']);
const C_BP: Record<string, number> = {
  '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5,
  '==': 6, '!=': 6, '<': 7, '<=': 7, '>': 7, '>=': 7,
  '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10,
};
const C_MATH: Record<string, (...args: number[]) => number> = {
  fmin: (a, b) => (Number.isNaN(a) ? (Number.isNaN(b) ? NaN : b) : Number.isNaN(b) ? a : Math.min(a, b)),
  fmax: (a, b) => (Number.isNaN(a) ? (Number.isNaN(b) ? NaN : b) : Number.isNaN(b) ? a : Math.max(a, b)),
  fabs: Math.abs,
  pow: Math.pow,
  floor: Math.floor,
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  atan: Math.atan, atan2: Math.atan2,
  sqrt: Math.sqrt, exp: Math.exp, log: Math.log, tanh: Math.tanh,
};

function tokenizeC(text: string): CToken[] {
  const out: CToken[] = [];
  let rest = text;
  while (rest.length > 0) {
    const ws = /^\s+/.exec(rest);
    if (ws) { rest = rest.slice(ws[0].length); continue; }
    const num = C_NUMBER.exec(rest);
    if (num) {
      out.push({ kind: 'num', text: num[0], value: Number(num[0].replace(/[uUlLfF]+$/, '')) });
      rest = rest.slice(num[0].length);
      continue;
    }
    const ident = C_IDENT.exec(rest);
    if (ident) {
      out.push({ kind: 'ident', text: ident[0] });
      rest = rest.slice(ident[0].length);
      continue;
    }
    const two = C_TWO.exec(rest);
    if (two) {
      out.push(two[0] === '->'
        ? { kind: 'arrow', text: two[0] }
        : { kind: 'op', text: two[0] });
      rest = rest.slice(2);
      continue;
    }
    const ch = rest[0]!;
    out.push({ kind: C_SINGLE[ch] ?? 'op', text: ch });
    rest = rest.slice(1);
  }
  return out;
}

function toInt32(value: number): number {
  return Math.trunc(Number.isFinite(value) ? value : 0) | 0;
}

/** C 值及其无符号 32 位语义（uint32_t 右移为逻辑右移、算术按 2^32 回绕） */
interface CVal {
  n: number;
  unsigned: boolean;
}

const signed = (n: number): CVal => ({ n, unsigned: false });
const unsigned = (n: number): CVal => ({ n: n >>> 0, unsigned: true });
const wrapU32 = (n: number): number => (Number.isFinite(n) ? n : 0) >>> 0;

function applyCCast(type: string, value: CVal): CVal {
  if (!C_INT_TYPES.has(type)) return signed(value.n);
  const trunc = toInt32(value.n);
  return C_UNSIGNED_TYPES.has(type) ? unsigned(trunc) : signed(trunc);
}

/** 独立于 FunctionSpec.eval 的 C99 表达式子集求值器（含位运算模板与 uint32_t 语义） */
function evalC99(text: string, env: CEnv): number {
  const tokens = tokenizeC(text);
  let pos = 0;
  const peek = (): CToken | undefined => tokens[pos];
  const take = (): CToken => {
    const token = tokens[pos];
    if (!token) throw new Error(`C99 表达式意外结束: ${text}`);
    pos += 1;
    return token;
  };
  const expect = (kind: CToken['kind'], literal?: string): CToken => {
    const token = take();
    if (token.kind !== kind || (literal !== undefined && token.text !== literal)) {
      throw new Error(`C99 期望 ${literal ?? kind}，实际 ${token.text}: ${text}`);
    }
    return token;
  };

  const parseUnary = (): CVal => {
    const token = peek();
    if (token && token.kind === 'op' &&
        (token.text === '-' || token.text === '+' || token.text === '!' || token.text === '~')) {
      take();
      const op = token.text;
      const value = parseUnary();
      if (op === '-') return value.unsigned ? unsigned(wrapU32(0 - value.n)) : signed(-value.n);
      if (op === '!') return signed(value.n === 0 ? 1 : 0);
      if (op === '~') return value.unsigned ? unsigned(~toInt32(value.n)) : signed(~toInt32(value.n));
      return value;
    }
    // (int32_t)(x) / (uint32_t)(int32_t)(x) / (real_t)(x) / (double)(x)
    if (token?.kind === 'lparen' && tokens[pos + 1]?.kind === 'ident' &&
        (C_INT_TYPES.has(tokens[pos + 1]!.text) ||
          tokens[pos + 1]!.text === 'bool' || tokens[pos + 1]!.text === 'float' ||
          tokens[pos + 1]!.text === 'real_t' || tokens[pos + 1]!.text === 'double')) {
      const save = pos;
      take();
      const type = take().text;
      if (peek()?.kind === 'rparen') {
        take();
        return applyCCast(type === 'real_t' || type === 'double' ? 'double' : type, parseUnary());
      }
      pos = save;
    }
    return parsePrimary();
  };

  const parse = (minBp: number): CVal => {
    let left = parseUnary();
    for (;;) {
      const token = peek();
      if (!token) break;
      if (token.kind === 'question' && minBp <= 0) {
        take();
        const whenTrue = parse(0);
        expect('colon');
        const whenFalse = parse(0);
        left = left.n !== 0 ? whenTrue : whenFalse;
        continue;
      }
      if (token.kind === 'op' && C_BP[token.text] !== undefined && C_BP[token.text]! >= minBp) {
        const op = take().text;
        const right = parse(C_BP[op]! + 1);
        const u = left.unsigned || right.unsigned;
        const a = u ? wrapU32(left.n) : left.n;
        const b = u ? wrapU32(right.n) : right.n;
        const sh = toInt32(right.n) & 31;
        switch (op) {
          case '+': left = u ? unsigned(a + b) : signed(a + b); break;
          case '-': left = u ? unsigned(a - b) : signed(a - b); break;
          case '*': left = u ? unsigned(a * b) : signed(a * b); break;
          case '/': left = u ? unsigned(Math.floor(a / b)) : signed(a / b); break;
          case '<': left = signed(a < b ? 1 : 0); break;
          case '<=': left = signed(a <= b ? 1 : 0); break;
          case '>': left = signed(a > b ? 1 : 0); break;
          case '>=': left = signed(a >= b ? 1 : 0); break;
          case '==': left = signed(a === b ? 1 : 0); break;
          case '!=': left = signed(a !== b ? 1 : 0); break;
          case '&&': left = signed(left.n !== 0 && right.n !== 0 ? 1 : 0); break;
          case '||': left = signed(left.n !== 0 || right.n !== 0 ? 1 : 0); break;
          case '&': left = u ? unsigned(wrapU32(a) & wrapU32(b)) : signed(toInt32(a) & toInt32(b)); break;
          case '|': left = u ? unsigned(wrapU32(a) | wrapU32(b)) : signed(toInt32(a) | toInt32(b)); break;
          case '^': left = u ? unsigned(wrapU32(a) ^ wrapU32(b)) : signed(toInt32(a) ^ toInt32(b)); break;
          case '<<': left = u ? unsigned(wrapU32(a) << sh) : signed(toInt32(a) << sh); break;
          // uint32_t 右移为逻辑右移；int32_t 右移为算术右移
          case '>>': left = u ? unsigned(wrapU32(a) >>> sh) : signed(toInt32(a) >> sh); break;
          default: throw new Error(`不支持的 C99 二元算子 ${op}`);
        }
        continue;
      }
      break;
    }
    return left;
  };

  const parsePrimary = (): CVal => {
    const token = take();
    if (token.kind === 'num') {
      const value = token.value ?? 0;
      return /[uU]/.test(token.text) ? unsigned(value) : signed(value);
    }
    if (token.kind === 'lparen') {
      const value = parse(0);
      expect('rparen');
      return value;
    }
    if (token.kind !== 'ident') throw new Error(`C99 意外记号 ${token.text}: ${text}`);
    const name = token.text;
    const next = peek();
    if (next?.kind === 'arrow' || next?.kind === 'dot') {
      take();
      const field = expect('ident').text;
      let index = -1;
      if (peek()?.kind === 'lbracket') {
        take();
        index = Number(expect('num').value ?? 0);
        expect('rbracket');
      }
      if (name === 'in') return signed(env.in[field] ?? 0);
      if (name === 'out') return signed(env.out[field] ?? 0);
      if (name === 'model_params') return signed(env.in[field] ?? 0);
      if (name === 's') {
        if (field === 'x_d') return signed(env.x_d[index] ?? 0);
        if (field === 'zoh') return signed(env.zoh[index] ?? 0);
      }
      return signed(0);
    }
    if (next?.kind === 'lbracket') {
      take();
      const index = Number(expect('num').value ?? 0);
      expect('rbracket');
      if (name === 'v') return signed(env.v[index] ?? 0);
      return signed(0);
    }
    if (next?.kind === 'lparen') {
      take();
      const args: number[] = [];
      if (peek()?.kind !== 'rparen') {
        for (;;) {
          args.push(parse(0).n);
          if (peek()?.kind === 'comma') { take(); continue; }
          break;
        }
      }
      expect('rparen');
      const fn = C_MATH[name];
      if (!fn) throw new Error(`C99 不支持的函数 ${name}`);
      return signed(fn(...args));
    }
    return signed(env.vars[name] ?? 0);
  };

  const result = parse(0);
  if (pos !== tokens.length) throw new Error(`C99 表达式未完全消费: ${text}`);
  return result.n;
}

/** 从整模型生成 C99 文本执行 model_init + model_compute 的赋值序列 */
function runC99Generated(code: string, inputValue: number, outField: string): number {
  const model = parseGeneratedModel({ code } as Parameters<typeof parseGeneratedModel>[0]);
  const env: CEnv = {
    v: new Array<number>(model.slots).fill(0),
    x_d: new Array<number>(model.x_dSize).fill(0),
    zoh: new Array<number>(model.zohSize).fill(0),
    in: { u: inputValue },
    out: {},
    vars: {},
  };
  const assign = /\b(v\[\d+\]|s->x_d\[\d+\]|s->zoh\[\d+\]|out->\w+)\s*=\s*([^;]+);/g;
  const execute = (text: string): void => {
    assign.lastIndex = 0;
    for (const match of text.matchAll(assign)) {
      const value = evalC99(match[2].trim(), env);
      const lhs = match[1];
      if (lhs.startsWith('v[')) env.v[Number(/^v\[(\d+)\]$/.exec(lhs)![1])] = value;
      else if (lhs.startsWith('s->x_d[')) env.x_d[Number(/^s->x_d\[(\d+)\]$/.exec(lhs)![1])] = value;
      else if (lhs.startsWith('s->zoh[')) env.zoh[Number(/^s->zoh\[(\d+)\]$/.exec(lhs)![1])] = value;
      else env.out[lhs.slice('out->'.length)] = value;
    }
  };
  for (const item of model.init) {
    const value = evalC99(item.expr, env);
    if (item.target === 'x_d') env.x_d[item.index] = value;
    else env.zoh[item.index] = value;
  }
  // d1 为输入锁存单元：每步把当前输入 u 装入 x_d[0]
  env.x_d[0] = inputValue;
  const due = 1; // 单一 rateGroup，首拍到期
  for (const line of model.computeLines) {
    if (line.maskBit !== null && (due & (1 << line.maskBit)) === 0) continue;
    execute(line.text);
  }
  return env.out[outField];
}

/** 从组件级 C99 的 step() 文本顺序执行赋值、分支与定界循环 */
function runComponentC99(code: string, u: number): number {
  const stepBody = /void\s+step\s*\([^)]*\)\s*\{([\s\S]*)\n\}/.exec(code)?.[1] ?? '';
  const env: CEnv = { v: [], x_d: [], zoh: [], in: { u }, out: {}, vars: {} };
  const assign = /\b([A-Za-z_]\w*|out->\w+)\s*=\s*([^;]+);/g;
  const runAssignments = (text: string): void => {
    assign.lastIndex = 0;
    for (const match of text.matchAll(assign)) {
      const value = evalC99(match[2].trim(), env);
      if (match[1].startsWith('out->')) env.out[match[1].slice('out->'.length)] = value;
      else env.vars[match[1]] = value;
    }
  };
  // 把多行 for 块折叠为单行 `for (...) { body }`，便于按行解释执行
  const rawLines = stepBody.split('\n').map((l) => l.trim());
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (/^for\s*\(.+\)\s*\{$/.test(line)) {
      const body: string[] = [];
      let depth = 1;
      while (depth > 0 && i + 1 < rawLines.length) {
        i += 1;
        const next = rawLines[i]!;
        depth += (next.match(/\{/g)?.length ?? 0) - (next.match(/\}/g)?.length ?? 0);
        if (depth > 0) body.push(next);
      }
      lines.push(`${line} ${body.join(' ')} }`);
    } else lines.push(line);
  }
  const stack: Array<{ active: boolean; parent: boolean; cond: number }> = [];
  const active = (): boolean => stack.length === 0 ? true : stack[stack.length - 1]!.active;
  for (const line of lines) {
    if (!line || line.startsWith('/*') || line.startsWith('//') ||
        line === '{' || line.startsWith('void ') || line.includes('(void)')) continue;
    if (line === '}') { if (stack.length > 0) stack.pop(); continue; }
    if (line.startsWith('} else {')) {
      const top = stack[stack.length - 1]!;
      top.active = top.parent && top.cond === 0;
      continue;
    }
    const ifMatch = /^if\s*\((.+)\)\s*\{$/.exec(line);
    if (ifMatch) {
      const parent = active();
      const cond = parent ? evalC99(ifMatch[1], env) : 0;
      stack.push({ active: parent && cond !== 0, parent, cond });
      continue;
    }
    const loop = /^for\s*\(\s*(\w+)\s*=\s*0\s*;\s*\1\s*<\s*(.+?)\s*;[^)]*\)\s*\{([^}]*)\}$/.exec(line);
    if (loop) {
      if (active()) {
        const limit = Math.trunc(evalC99(loop[2], env));
        for (let k = 0; k < limit; k += 1) {
          env.vars[loop[1]] = k;
          runAssignments(loop[3]);
        }
      }
      continue;
    }
    if (active()) runAssignments(line);
  }
  return env.out.o;
}

/* ----------------- 组件级 C99：按 ODEPy 降级 IR 构造 ComponentGraph ----------------- */

const BITWISE_IDS = new Set(['band', 'bor', 'bxor', 'bnot', 'shl', 'shr']);
const BOOL_IDS = new Set(['lt', 'le', 'gt', 'ge', 'eq', 'ne', 'not', 'and', 'or']);
const FLOAT_IDS = new Set(['sin', 'cos', 'tan', 'atan', 'atan2', 'sqrt', 'exp', 'log', 'tanh', 'pow', 'floor', 'fmin', 'fmax', 'fabs', 'clamp', 'sat']);

interface TypeEnv {
  locals: Record<string, DataType>;
  loops: Record<string, DataType>;
}

function annotateIR(expr: IRExpr, env: TypeEnv, inputType: DataType, constants: Record<string, number>,
  exprTypes: Map<IRExpr, DataType>): DataType {
  let type: DataType;
  switch (expr.kind) {
    case 'literal':
      type = Number.isInteger(expr.value) ? 'int32' : 'float64';
      break;
    case 'constant':
      type = Number.isInteger(constants[expr.name] ?? 0) ? 'int32' : 'float64';
      break;
    case 'input':
      type = inputType;
      break;
    case 'local':
      type = env.loops[expr.name] ?? env.locals[expr.name] ?? inputType;
      break;
    case 'unary': {
      const argType = annotateIR(expr.arg, env, inputType, constants, exprTypes);
      type = expr.op === '!' ? 'bool' : expr.op === '~' ? 'int32' : argType;
      break;
    }
    case 'binary': {
      const left = annotateIR(expr.left, env, inputType, constants, exprTypes);
      const right = annotateIR(expr.right, env, inputType, constants, exprTypes);
      type = BOOL_IDS.has(expr.op) ? 'bool'
        : (['&', '|', 'xor', '<<', '>>'].includes(expr.op) ? 'int32'
          : left === 'float64' || right === 'float64' ? 'float64' : left);
      break;
    }
    case 'call': {
      const argTypes = expr.args.map((a) => annotateIR(a, env, inputType, constants, exprTypes));
      type = BITWISE_IDS.has(expr.op) ? 'int32'
        : BOOL_IDS.has(expr.op) ? 'bool'
          : FLOAT_IDS.has(expr.op) || expr.op === 'identity' && argTypes[0] === 'float64'
            ? 'float64' : (argTypes[0] ?? 'float64');
      break;
    }
  }
  exprTypes.set(expr, type);
  return type;
}

function annotateStatements(stmts: readonly IRStatement[], env: TypeEnv,
  inputType: DataType, constants: Record<string, number>, exprTypes: Map<IRExpr, DataType>): void {
  for (const st of stmts) {
    switch (st.kind) {
      case 'local_assign':
        env.locals[st.name] = annotateIR(st.expr, env, inputType, constants, exprTypes);
        break;
      case 'expr':
        annotateIR(st.expr, env, inputType, constants, exprTypes);
        break;
      case 'return':
        st.values.forEach((v) => annotateIR(v, env, inputType, constants, exprTypes));
        break;
      case 'if_else':
        annotateIR(st.condition, env, inputType, constants, exprTypes);
        annotateStatements(st.then, env, inputType, constants, exprTypes);
        annotateStatements(st.else, env, inputType, constants, exprTypes);
        break;
      case 'for_loop':
        env.loops[st.index] = 'int32';
        annotateIR(st.bound, env, inputType, constants, exprTypes);
        annotateStatements(st.body, env, inputType, constants, exprTypes);
        break;
    }
  }
}

function buildComponentC99(
  body: string,
  constants: Record<string, number>,
  statements: readonly IRStatement[],
  inputType: DataType,
  outputType: DataType = 'float64',
) {
  const defaults = resolveDefaultTypes({});
  const graph: ComponentGraph = {
    targetId: 'ctrl',
    targetDefId: 'def_ctrl',
    inputs: [{ name: 'u', dtype: inputType, blockId: 'in_u', path: '/in_u' }],
    outputs: [{ name: 'o', blockId: 'out_o', path: '/out_o', source: 'c1:y' }],
    blocks: [{
      id: 'c1',
      type: 'Compute',
      params: { body, language: 'odepy' },
      path: '/c1',
      defId: 'def_ctrl',
      inputPorts: ['u'],
      outputPorts: ['y'],
      inputs: { u: 'in:u' },
      statements: [...statements],
    }],
    constants,
    parameters: {},
    localParameterTypes: {},
    labelConstraints: [],
    warnings: [],
  };
  const env: TypeEnv = { locals: {}, loops: {} };
  const exprTypes = new Map<IRExpr, DataType>();
  annotateStatements(statements, env, inputType, constants, exprTypes);
  const info: ComputeInfo = {
    blockId: 'c1',
    inputTypes: { u: inputType },
    outputTypes: { y: outputType },
    localTypes: env.locals,
    loopIndexTypes: env.loops,
    exprTypes,
  };
  const inference: InferenceResult = {
    ok: true,
    diagnostics: [],
    signalTypes: new Map([['c1:y', outputType]]),
    stateTypes: {},
    convertInputTypes: {},
    inputTypes: { u: inputType },
    outputTypes: { o: outputType },
    compute: { c1: info },
    storeTypes: {},
  };
  const schedule = planComponentSchedule(graph, graph.blocks);
  expect(schedule.ok).toBe(true);
  return emitComponentC(graph, inference, schedule, { name: 'comp', defaults });
}

/* --------------------------------- 测试用例 --------------------------------- */

describe('ODEPy 端到端四路逐位一致性', () => {
  const compiler = probeCCompiler();

  for (const item of CASES) {
    it(`${item.id}：evaluateOdePy / DAG 解释 / 整模型 C99 / 组件级 C99 逐位相等`, () => {
      // wholeModel 中 d1 为无输入驱动的 UnitDelay，其 x0 即当前拍输入。
      // 真实 C 驱动只能从 model_init 读取 x0，故按每个 u 重新编译以与其余三路同初值。
      const buildWhole = (x0: number) => {
        const compiled = compile(wholeModel(item.body, item.constants, x0), { cache: false });
        expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
        const plan = compiled.computePlan!;
        expect(compiled.executable).toBeDefined();
        // 真实编译链路的 plan.nodes 必须全部是注册算子（不含 binary:& / unary:~ 等未映射符号）
        const planOps = new Set(plan.nodes.map((n) => n.op));
        expect([...planOps].every((op) => functionRegistry.has(op))).toBe(true);
        if (item.bitwise) {
          for (const op of ['band', 'bor', 'bxor', 'bnot', 'shl', 'shr']) {
            expect(planOps.has(op), `缺失位运算算子 ${op}`).toBe(true);
          }
          expect(compiled.executable!.globalParameters ?? {}).toEqual({});
        }

        const generatedC99 = generateC99(plan, compiled.executable!);
        expect(generatedC99.invariantIssues).toEqual([]);
        if (item.bitwise) {
          expect(generatedC99.source).toContain('#include <stdint.h>');
        } else {
          // 无类型化全局参数且无位运算算子时不得无条件包含 <stdint.h>
          expect(generatedC99.source).not.toContain('#include <stdint.h>');
        }

        // 可选：真实 C 编译器路径（本机不可用时走生成代码文本求值）
        let compiledDriver: string | undefined;
        if (compiler) {
          const build = compileModelStep(generatedC99.files, { modelName: 'model', compiler });
          if (build.status === 'ok') compiledDriver = build.driver;
        }
        return { plan, generatedC99, compiledDriver };
      };

      for (const u of item.inputs) {
        const { plan, generatedC99, compiledDriver } = buildWhole(u);
        // 1) 语言级解释器
        const lang = evaluateOdePy(item.body, { u }, item.constants, functionRegistry);
        expect(lang.diagnostics, JSON.stringify(lang.diagnostics)).toEqual([]);
        expect(lang.outputs).toHaveLength(1);
        const fromLang = lang.outputs[0]!;

        const outName = plan.outputs![0]!.name;

        // 2) 算子 DAG 解释执行
        const fromDag = createInterpreter(plan).step(
          { continuous: [], discrete: [u, 0], zoh: [] },
          0,
          {},
        ).outputs[outName];

        // 3) 整模型 C99
        const fromC99 = compiledDriver !== undefined
          ? runCompiledC99(compiledDriver, generatedC99.header, u, outName)
          : runC99Generated(generatedC99.code, u, outName);

        // 4) 组件级 C99（emitComponentC，注解与 ODEPy 降级 IR 同源）
        const parsed = parseBodyForLanguage(item.body, 'odepy', {
          blockId: 'c1',
          constants: item.constants,
          inputs: [],
          tunableNames: [],
          registry: functionRegistry,
        });
        expect(parsed.violations).toEqual([]);
        const component = buildComponentC99(
          item.body,
          item.constants,
          parsed.statements,
          item.bitwise ? 'int32' : 'float64',
        );
        expect(checkComponentInvariants(component.code)).toEqual([]);
        if (item.bitwise) {
          expect(component.header).toContain('#include <stdint.h>');
        } else {
          // 纯数值模型含定界 for，组件生成器对 (int32_t) 循环上界按需包含 <stdint.h>
          expect(component.header).toContain('#include <stdint.h>');
        }

        if (item.bitwise) {
          // 组件级生成代码必须包含位运算表达式（int32_t / uint32_t 强转 + 移位掩码），
          // 不得退化为 emitOperator 的 default: wrap(a0) 单操作数形式
          expect(component.code).toMatch(/\(int32_t\)\(\(int32_t\)[^;]*[&|^]/);
          expect(component.code).toContain('~(int32_t)');
          expect(component.code).toContain('31u');
          expect(component.code).toContain('<<');
          expect(component.code).toContain('>>');
        }

        const fromComponent = runComponentC99(component.code, u);
        expect(Object.is(fromDag, fromLang), `u=${u} DAG vs ODEPy`).toBe(true);
        expect(Object.is(fromC99, fromLang), `u=${u} C99 vs ODEPy`).toBe(true);
        expect(Object.is(fromComponent, fromLang), `u=${u} 组件 C99 vs ODEPy`).toBe(true);
        expect(bitwiseEqual(fromDag, fromLang), `u=${u} 位模式 DAG`).toBe(true);
        expect(bitwiseEqual(fromC99, fromLang), `u=${u} 位模式 C99`).toBe(true);
        expect(bitwiseEqual(fromComponent, fromLang), `u=${u} 位模式组件 C99`).toBe(true);
        expect(bitsOf(fromDag)).toBe(bitsOf(fromLang));
        expect(bitsOf(fromC99)).toBe(bitsOf(fromLang));
        expect(bitsOf(fromComponent)).toBe(bitsOf(fromLang));
      }
    });
  }

  it('位运算链：组件级 C99 按需包含 <stdint.h>，纯浮点组件不无条件包含', () => {
    const parsed = parseBodyForLanguage(BITWISE_BODY, 'odepy', {
      blockId: 'c1',
      constants: { k: 0x5a5, sh: 35 },
      inputs: [],
      tunableNames: [],
      registry: functionRegistry,
    });
    expect(parsed.violations).toEqual([]);
    const bitwiseEmit = buildComponentC99(
      BITWISE_BODY,
      { k: 0x5a5, sh: 35 },
      parsed.statements,
      'int32',
    );
    expect(bitwiseEmit.header).toContain('#include <stdint.h>');
    expect(checkComponentInvariants(bitwiseEmit.code)).toEqual([]);
    // 注册位运算模板 (applyCodegenTemplate) 与语言级解释器 / DAG 解释逐位等价
    const bitwiseCases: Array<[string, number[], number]> = [
      ['band', [-1234567, 0x5a5], -1234567 & 0x5a5],
      ['bor', [-1234567, 0x5a5], -1234567 | 0x5a5],
      ['bxor', [-1234567, 0x5a5], -1234567 ^ 0x5a5],
      ['bnot', [-1234567], ~-1234567],
      ['shl', [-7, 35], (-7) << 3],
      ['shr', [-1234567, 35], (-1234567) >> 3],
    ];
    for (const [op, operands, expected] of bitwiseCases) {
      const expr = applyCodegenTemplate(FUNCTION_SPECS[op]!, operands.map(String));
      expect(evalC99(expr, { v: [], x_d: [], zoh: [], in: {}, out: {}, vars: {} }), op).toBe(expected);
      expect(FUNCTION_SPECS[op]!.eval(...operands), op).toBe(expected);
    }

    // 纯浮点组件：无类型化整数、无循环、无位运算时不应包含 <stdint.h>
    const floatExpr: IRStatement = { kind: 'return', values: [{ kind: 'literal', value: 1.5 }] };
    const floatEmit = buildComponentC99('def f(u: float64) -> (o: float64):\n    return 1.5', {}, [floatExpr], 'float64');
    expect(floatEmit.header).not.toContain('#include <stdint.h>');
  });

  it('legacy python-subset 等价脚本不受 operators.ts 位运算扩展影响（^ 仍为幂）', () => {
    const legacyBody = 'def f(u):\n    r = u ^ 3 + 0 * u\n    return r';
    const compiled = compile(wholeModel(legacyBody, {}, 2, 'python-subset', 'r'), { cache: false });
    expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
    const plan = compiled.computePlan!;
    expect(plan.nodes.map((n) => n.op)).toContain('pow');
    expect(plan.nodes.map((n) => n.op)).not.toContain('bxor');
    const fromDag = createInterpreter(plan).step(
      { continuous: [], discrete: [2, 0], zoh: [] },
      0,
      {},
    ).outputs.r;
    const fromC99 = runC99Generated(generateC99(plan, compiled.executable!).code, 2, 'r');
    expect(fromDag).toBe(8);
    expect(fromC99).toBe(8);
  });
});

/** 有编译器时直接运行 harness 生成的 CLI 驱动器并按 %a 逐位还原输出 */
function runCompiledC99(driver: string, header: string, u: number, outField: string): number {
  const fields = [...header.matchAll(/\breal_t\s+(\w+)\s*;/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('_reserved'));
  const input = `STEPS 1\n${fields.map((field) => (field === 'u' ? String(u) : '0')).join(' ')}\n`;
  const result = spawnSync(driver, [], { input, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`compiled C99 driver failed: ${result.error?.message ?? result.stderr ?? ''}`);
  }
  const trace = parseDriverTrace(result.stdout ?? '');
  return trace.steps[0]!.outputs[outField];
}

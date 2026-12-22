/**
 * T15：生成代码侧的解释执行（statement-interpreter 后端）。
 *
 * 不依赖 C 编译器：直接解析 T13 生成的 model.h/model.c 文本，按 model_init →
 * model_step（due 掩码）→ model_compute 唯一线性语句序列逐条解释执行。
 * 每条 `v[N] = expr;` 的 expr 由 cExpression.ts 的 C99 子集求值器计算，
 * 因此"生成代码侧"的观测值来自**生成代码文本本身**，与解释执行侧
 * （createInterpreter 的紧凑指令表）是两条独立路径。
 */
import type { C99GenerationResult } from '../c99';
import { evalCExpression, makeCEnv, type CEnv } from './cExpression';
import { computeBody } from './statementModel';
import type { EquivalenceCase, ExecutionTrace, TraceStep } from './types';

export interface MaskedLine {
  line: number;
  text: string;
  maskBit: number | null;
}

export interface ParsedGeneratedModel {
  modelInFields: string[];
  modelOutFields: string[];
  x_dSize: number;
  zohSize: number;
  slots: number;
  maxLoop: number;
  /** 从 model_step 中提取的 due 规则：k → mask 位 */
  dueGroups: readonly { k: number; bit: number }[];
  init: readonly { target: 'x_d' | 'zoh'; index: number; expr: string }[];
  computeLines: readonly MaskedLine[];
}

function stripComments(line: string): string {
  return line.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

function braceDelta(line: string): number {
  let delta = 0;
  for (const ch of line) {
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

function structFields(header: string, name: string): string[] {
  const match = new RegExp(`typedef\\s+struct\\s*\\{([\\s\\S]*?)\\}\\s*${name}\\s*;`).exec(header);
  if (!match) return [];
  return [...match[1].matchAll(/\breal_t\s+(\w+)\s*;/g)]
    .map((m) => m[1])
    .filter((field) => !field.startsWith('_reserved'));
}

function stateArraySize(header: string, name: string): number {
  const state = /typedef\s+struct\s*\{([\s\S]*?)\}\s*ModelState\s*;/.exec(header);
  const match = new RegExp(`\\breal_t\\s+${name}\\s*\\[(\\d+)\\]`).exec(state?.[1] ?? '');
  return match ? Number(match[1]) : 1;
}

/** 提取顶层函数**定义**的函数体（跳过 header 中的同名原型声明） */
function functionBody(code: string, name: string): string {
  const match = new RegExp(`void\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(code);
  if (!match) return '';
  const open = code.indexOf('{', match.index);
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }
  return '';
}

/** 按 due 掩码包裹的开闭花括号切分 model_compute 的行序列 */
export function splitMaskedLines(code: string): MaskedLine[] {
  const body = computeBody(code);
  const raw = body.split('\n');
  const lines = raw.map(stripComments);
  const result: MaskedLine[] = [];
  const maskPattern = /if\s*\(\(due\s*&\s*\(1u\s*<<\s*(\d+)\)\)\s*!=\s*0u\)\s*\{/;
  for (let i = 0; i < lines.length; i += 1) {
    const match = maskPattern.exec(lines[i]);
    if (!match) {
      result.push({ line: i + 1, text: lines[i].trim(), maskBit: null });
      continue;
    }
    const bit = Number(match[1]);
    const opened = lines[i].indexOf('{', match.index);
    const inline = lines[i].slice(opened + 1);
    let depth = braceDelta(lines[i]);
    const block: MaskedLine[] = [];
    if (inline.trim()) block.push({ line: i + 1, text: inline.replace(/\}\s*$/, '').trim(), maskBit: bit });
    let end = i;
    while (depth > 0 && end + 1 < lines.length) {
      end += 1;
      const text = lines[end].trim();
      depth += braceDelta(lines[end]);
      // 去掉关闭本掩码块的最后一个右花括号
      const cleaned = depth === 0 ? text.replace(/\}\s*$/, '').trim() : text;
      if (cleaned) block.push({ line: end + 1, text: cleaned, maskBit: bit });
    }
    result.push(...block);
    i = end;
  }
  return result;
}

/** 解析生成代码的结构、初值、due 规则与语句序列 */
export function parseGeneratedModel(generated: C99GenerationResult): ParsedGeneratedModel {
  const code = generated.code;
  const header = generated.header;
  const slotsMatch = /\breal_t\s+v\s*\[(\d+)\]/.exec(code);
  const maxLoop = /#define\s+MODEL_MAX_LOOP\s+(\d+)/.exec(header);
  const stepText = functionBody(code, 'model_step');
  const dueGroups = [...stepText.matchAll(/if\s*\(n\s*%\s*(\d+)u\s*==\s*0u\)\s*\{\s*due\s*\|=\s*\(1u\s*<<\s*(\d+)\)/g)]
    .map((match) => ({ k: Number(match[1]), bit: Number(match[2]) }));
  const initText = functionBody(code, 'model_init');
  const init = [...initText.matchAll(/\bs->(x_d|zoh)\[(\d+)\]\s*=\s*([^;]+);/g)]
    .map((match) => ({
      target: match[1] as 'x_d' | 'zoh',
      index: Number(match[2]),
      expr: match[3].trim(),
    }));
  return {
    modelInFields: structFields(header, 'ModelIn'),
    modelOutFields: structFields(header, 'ModelOut'),
    x_dSize: stateArraySize(header, 'x_d'),
    zohSize: stateArraySize(header, 'zoh'),
    slots: slotsMatch ? Number(slotsMatch[1]) : 1,
    maxLoop: maxLoop ? Number(maxLoop[1]) : 1024,
    dueGroups,
    init,
    computeLines: splitMaskedLines(code),
  };
}

/** 写入赋值语句的左值 */
function writeTarget(lhs: string, value: number, env: CEnv): void {
  const slot = /^v\[(\d+)\]$/.exec(lhs);
  if (slot) { env.v[Number(slot[1])] = value; return; }
  const xd = /^s->x_d\[(\d+)\]$/.exec(lhs);
  if (xd) { env.x_d[Number(xd[1])] = value; return; }
  const zoh = /^s->zoh\[(\d+)\]$/.exec(lhs);
  if (zoh) { env.zoh[Number(zoh[1])] = value; return; }
  const out = /^out->(\w+)$/.exec(lhs);
  if (out) { env.out[out[1]] = value; return; }
  if (lhs === 's->n') { env.n = value; return; }
  if (/^_loop_[ni]_\d+$/.test(lhs)) { env.loopVars[lhs] = value; return; }
}

const ASSIGNMENT = /\b(v\[\d+\]|s->x_d\[\d+\]|s->zoh\[\d+\]|s->n|out->\w+|_loop_[ni]_\d+)\s*=\s*([^;]+);/g;

function runAssignments(text: string, env: CEnv): void {
  for (const match of text.matchAll(ASSIGNMENT)) {
    const value = evalCExpression(match[2].trim(), env);
    writeTarget(match[1], value, env);
  }
}

/** 执行一条（已被掩码筛选过的）语句行 */
export function runLine(text: string, env: CEnv): void {
  const line = text.trim();
  if (!line || line.startsWith('/*') || line.startsWith('(void)') ||
      line.startsWith('real_t v[') || line.startsWith('static void') || line === '{' || line === '}') return;

  // 循环计数变量：int _loop_n_X = (int)(bound);
  const count = /\bint\s+(_loop_n_\d+)\s*=\s*\(int\)\(([^)]*)\)/.exec(line);
  if (count) {
    env.loopVars[count[1]] = Math.trunc(evalCExpression(count[2], env));
  }
  // 截断：if (_loop_n_X > MODEL_MAX_LOOP) { _loop_n_X = MODEL_MAX_LOOP; } / < 0
  const cap = /if\s*\((_loop_n_\d+)\s*>\s*MODEL_MAX_LOOP\)\s*\{[^}]*\}/.exec(line);
  if (cap) env.loopVars[cap[1]] = Math.min(env.loopVars[cap[1]] ?? 0, env.maxLoop);
  const floor = /if\s*\((_loop_n_\d+)\s*<\s*0\)\s*\{[^}]*\}/.exec(line);
  if (floor) env.loopVars[floor[1]] = Math.max(env.loopVars[floor[1]] ?? 0, 0);

  // 定界/通用 for 循环：for (i = 0; i < LIMIT; ++i) { v[out] = expr; }
  const loop = /for\s*\(\s*(?:int\s+)?(\w+)\s*=\s*0\s*;\s*\1\s*<\s*([^;]+)\s*;[^)]*\)\s*\{([^}]*)\}/.exec(line);
  if (loop) {
    if (loop[1] === '_vinit') return; // v[] 已在每步开头清零
    const raw = evalCExpression(loop[2].trim(), env);
    const iterations = Math.min(
      env.maxLoop,
      Math.max(0, Number.isFinite(raw) ? Math.floor(raw) : 0),
    );
    for (let k = 0; k < iterations; k += 1) runAssignments(loop[3], env);
    return;
  }
  if (count || cap || floor) return;

  // 条件语句节点：if ((cond) != 0.0) { v[out] = expr; }
  const conditional = /if\s*\(\((.+)\)\s*!=\s*0\.0\)\s*\{([^}]*)\}/.exec(line);
  if (conditional) {
    if (evalCExpression(conditional[1], env) !== 0) runAssignments(conditional[2], env);
    return;
  }
  runAssignments(line, env);
}

/** 输入向量 → ModelIn 字段值（字段名由生成代码 header 决定） */
function mapInputs(
  fields: readonly string[],
  vector: Readonly<Record<string, number>>,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const field of fields) result[field] = vector[field] ?? 0;
  return result;
}

/** 从生成代码文本解释执行 model_init + model_step，产出逐 seq 观测轨迹 */
export function runGeneratedModel(
  generated: C99GenerationResult,
  testCase: EquivalenceCase,
): ExecutionTrace {
  const model = parseGeneratedModel(generated);
  const env = makeCEnv({
    slots: model.slots,
    x_d: model.x_dSize,
    zoh: model.zohSize,
    inputs: {},
    maxLoop: model.maxLoop,
  });
  for (const assignment of model.init) {
    const value = evalCExpression(assignment.expr, env);
    if (assignment.target === 'x_d') env.x_d[assignment.index] = value;
    else env.zoh[assignment.index] = value;
  }
  env.n = 0;

  const steps: TraceStep[] = [];
  for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
    env.in = mapInputs(model.modelInFields, testCase.inputVectors[seq]);
    env.n = seq;
    env.due = 0;
    for (const group of model.dueGroups) {
      if (seq % group.k === 0) env.due |= 1 << group.bit;
    }
    env.v.fill(0);
    env.loopVars = {};
    for (const statement of model.computeLines) {
      if (statement.maskBit !== null && (env.due & (1 << statement.maskBit)) === 0) continue;
      runLine(statement.text, env);
    }
    // model_step 末尾：s->n = n + 1u
    env.n = seq + 1;
    steps.push({
      seq,
      outputs: { ...env.out },
      x_d: [...env.x_d],
      zoh: [...env.zoh],
      slots: [...env.v],
    });
  }
  return { side: 'generated-c', backend: 'statement-interpreter', steps };
}

/**
 * T15：生成代码静态结构与语句序列比对（无 C 编译器时的可复现证据主来源）。
 *
 * 独立于 c99.ts 的实现重算期望语句文本：
 *  - 由 FunctionSpec.codegenTemplate + 冻结的 ComputePlan 操作数映射重算每条
 *    `v[out] = expr;`，与生成代码文本逐条比对（CSE/常量折叠同序、无重排）；
 *  - 由块 ID 注释（形如 block: ... 竖线 node: ...）提取块 ID / 节点 ID 序列，
 *    断言与 plan.nodes 拓扑序完全一致；
 *  - 复用 report.ts 的 checkC99Invariants / checkCodegenOrder / classifyStatements
 *    做静态数组大小与固定顺序断言。
 */
import type { ComputePlan, ExecutablePlan, Operand, PlanNode, Source } from '@ode/contracts';
import { applyCodegenTemplate, functionRegistry } from '../../../packages/blockspecs/src/index';
import type { C99GenerationResult } from '../c99';
import { checkC99Invariants, checkCodegenOrder, classifyStatements } from '../report';
import type { StatementEvidence } from './types';

/** 与 c99.ts sanitize / formatReal 同口径的独立实现（用于重算期望文本） */
export function sanitizeIdentifier(raw: string): string {
  let out = String(raw).replace(/[^A-Za-z0-9_]/g, '_');
  if (!out || /^[0-9]/.test(out)) out = `f_${out}`;
  return out;
}

export function formatRealLiteral(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`非常数浮点字面量: ${String(value)}`);
  const text = Object.is(value, -0) ? '-0.0' : String(value);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

/** 提取唯一的线性语句序列 model_compute 的函数体 */
export function computeBody(code: string): string {
  const clean = code.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length));
  const at = clean.indexOf('static void model_compute');
  if (at < 0) return '';
  const open = clean.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < clean.length; i += 1) {
    if (clean[i] === '{') depth += 1;
    else if (clean[i] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open, i + 1);
    }
  }
  return '';
}

/** 固定源 → C 表达式（与 c99.ts sourceExpression 的分配口径对齐） */
function sourceExpressionMap(plan: ComputePlan, executable: ExecutablePlan): Map<number, string> {
  const map = new Map<number, string>();
  const discrete = executable.stateLayout?.discrete ?? [];
  const zoh = executable.stateLayout?.zoh ?? [];
  const delays = (plan.sources ?? [])
    .filter((source) => source.kind === 'unitdelay-state')
    .sort((a, b) => a.slot - b.slot);
  const latches = (plan.sources ?? [])
    .filter((source) => source.kind === 'zoh-latch')
    .sort((a, b) => a.slot - b.slot);
  const indexOf = (
    entries: readonly { id: string; index: number; slot?: number }[],
    source: Source,
    ordinal: number,
  ): number => {
    const bySlot = entries.find((entry) => entry.slot === source.slot);
    if (bySlot) return bySlot.index;
    const byId = entries.find((entry) => entry.id === source.id || entry.id === source.name);
    return byId ? byId.index : ordinal;
  };
  for (const [ordinal, source] of delays.entries()) {
    map.set(source.slot, `s->x_d[${indexOf(discrete, source, ordinal)}]`);
  }
  for (const [ordinal, source] of latches.entries()) {
    map.set(source.slot, `s->zoh[${indexOf(zoh, source, ordinal)}]`);
  }
  for (const source of plan.sources ?? []) {
    if (map.has(source.slot)) continue;
    switch (source.kind) {
      case 'input':
      case 'boundary':
        map.set(source.slot, `in->${sanitizeIdentifier(source.name ?? source.id)}`);
        break;
      case 'constant': {
        // 与 c99.ts sourceExpression 同口径：优先常量表，其次把数值型 id 当作字面量
        // （Constant 块 / 按需分配的字面量源以数值字符串为 id，不进入 constants 表）
        const fromTable = plan.constants?.[source.id] ?? plan.constants?.[source.name ?? ''];
        const numeric = Number(source.id);
        const value = fromTable ?? (Number.isFinite(numeric) ? numeric : 0);
        map.set(source.slot, formatRealLiteral(value));
        break;
      }
      default:
        map.set(source.slot, '0.0');
    }
  }
  return map;
}

function operandExpression(
  operand: Operand,
  plan: ComputePlan,
  byId: Map<string, string>,
): string {
  if (typeof operand === 'number') return `v[${operand}]`;
  const text = String(operand);
  if (text.startsWith('lit:')) return formatRealLiteral(Number(text.slice(4)));
  const key = text
    .replace(/^const\./, '')
    .replace(/^const:/, '')
    .replace(/^constants\./, '');
  if (Object.prototype.hasOwnProperty.call(plan.constants ?? {}, key)) {
    return formatRealLiteral((plan.constants as Record<string, number>)[key]);
  }
  const sourceExpr = byId.get(text);
  if (sourceExpr) return sourceExpr;
  return `in->${sanitizeIdentifier(text)}`;
}

/** 由 FunctionSpec 模板重算某节点的期望赋值语句文本 */
export function expectedNodeAssignment(
  plan: ComputePlan,
  executable: ExecutablePlan,
  node: PlanNode,
): string | undefined {
  const spec = functionRegistry.get(node.op);
  if (!spec) return undefined;
  const expressions = sourceExpressionMap(plan, executable);
  const byId = new Map<string, string>();
  for (const source of plan.sources ?? []) {
    const expr = expressions.get(source.slot);
    if (expr === undefined) continue;
    byId.set(source.id, expr);
    if (source.name) byId.set(source.name, expr);
  }
  const operands = node.kind === 'if' && node.in.length - 1 === spec.signature.arity
    ? node.in.slice(1)
    : node.in;
  if (operands.length !== spec.signature.arity) return undefined;
  const expr = applyCodegenTemplate(spec, operands.map((o) => operandExpression(o, plan, byId)));
  return `v[${node.out}] = ${expr};`;
}

/** 从生成代码中提取节点语句（含块 ID 注释与行号） */
export function nodeStatements(code: string): {
  blockId: string; nodeId: string; text: string; line: number;
}[] {
  const body = computeBody(code);
  const result: { blockId: string; nodeId: string; text: string; line: number }[] = [];
  const lines = body.split('\n');
  const startLine = code.slice(0, code.indexOf(body)).split('\n').length;
  lines.forEach((line, index) => {
    const match = /\/\*\s*block:\s*([^|*]+?)\s*\|\s*node:\s*([^|*]+?)\s*\|/.exec(line);
    if (!match) return;
    // 注释与赋值分处相邻行（循环节点可能跨多行），向后查找该节点的 v[out] 赋值
    let text = line.trim();
    for (let look = 1; look <= 6 && index + look < lines.length; look += 1) {
      const assignment = /\bv\[\d+\]\s*=[^;]*;/.exec(lines[index + look]);
      if (assignment) { text = assignment[0].trim(); break; }
      if (/^\s*\/\*\s*block:/.test(lines[index + look])) break;
    }
    result.push({
      blockId: match[1].trim(),
      nodeId: match[2].trim(),
      text,
      line: startLine + index,
    });
  });
  return result;
}

/** 汇总静态结构与语句序列证据 */
export function collectStatementEvidence(
  generated: C99GenerationResult,
  plan: ComputePlan,
  executable: ExecutablePlan,
): StatementEvidence {
  const code = generated.code;
  const body = computeBody(code);
  const declared = /\breal_t\s+v\s*\[(\d+)\]/.exec(code);
  const statements = nodeStatements(code);
  const classify = classifyStatements(body);
  return {
    staticArraySize: generated.report.staticArraySize,
    declaredArraySize: declared ? Number(declared[1]) : -1,
    blockIdSequence: statements.map((statement) => statement.blockId),
    expectedBlockIdSequence: (plan.nodes ?? []).map((node) => node.blockId ?? node.id),
    nodeStatements: statements,
    templateMatches: (plan.nodes ?? []).map((node) => {
      const expected = expectedNodeAssignment(plan, executable, node);
      const statement = statements.find((item) => item.nodeId === node.id);
      return {
        nodeId: node.id,
        expected: expected ?? '',
        found: expected !== undefined && statement !== undefined && statement.text.includes(expected),
      };
    }),
    invariantIssues: checkC99Invariants(code).map((issue) => `${issue.code}: ${issue.message}`),
    orderIssues: checkCodegenOrder(code).map((issue) => `${issue.code}: ${issue.message}`),
    warnings: generated.report.warnings,
    entryPoints: generated.report.entryPoints,
  };
}

/** 顺序证据的数值化摘要（锁存 < 槽位赋值 < 写回 < 输出赋值） */
export function orderSummary(code: string): {
  latch: number; slotAssign: number; writeback: number; output: number;
} {
  const body = computeBody(code);
  const groups = classifyStatements(body);
  const last = (xs: number[]): number => (xs.length ? xs[xs.length - 1] : -1);
  const first = (xs: number[]): number => (xs.length ? xs[0] : -1);
  return {
    latch: last(groups.latch),
    slotAssign: last(groups.slotAssign),
    writeback: first(groups.writeback),
    output: first(groups.output),
  };
}

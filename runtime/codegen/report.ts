/**
 * T13 代码生成报告（CodegenReport）与生成代码的静态不变式检查。
 *
 * 依据：
 * - 02 号文档 1.2.7：flow.warnings / W_DYNAMIC_FLOW 写入代码报告，块 ID 注释保留以便追溯；
 *   生成代码无 malloc、无递归、无隐式全局状态、无未定界循环。
 * - 03 号文档 2.6 / 2.8：固定顺序 采样边界锁存 → nodes → sinks → outputs。
 * - packages/contracts/src/ir.ts 的 CodegenReport / BlockStatementMapping 冻结类型。
 *
 * 本模块是纯函数集合：不持有状态、不读取时间、不写文件。
 * 本机无 C 编译器时，checkC99Invariants / checkCodegenOrder 提供语法结构与约束的静态断言。
 */
import { createHash } from 'node:crypto';
import { COMPILER_VERSION, DIAGNOSTIC_CODES } from '@ode/contracts';
import type {
  BlockStatementMapping,
  CodegenReport,
  ComputePlan,
  PartitionKind,
} from '@ode/contracts';

/** 静态不变式检查发现的问题 */
export interface InvariantIssue {
  code: string;
  message: string;
}

export interface CodegenReportOptions {
  compilerVersion?: string;
  planHash?: string;
  entryPoints?: readonly string[];
  generatedFiles?: readonly string[];
  blockStatements?: readonly BlockStatementMapping[];
  warnings?: readonly string[];
  invariants?: readonly string[];
}

/** 稳定序列化：键按字典序排序，运行时注入的 eval 不参与哈希 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => key !== 'eval')
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

/** ComputePlan 的 SHA-256（用于代码报告的 planHash，键顺序与 eval 无关） */
export function hashComputePlan(plan: ComputePlan): string {
  return createHash('sha256').update(stableStringify(plan), 'utf8').digest('hex');
}

/**
 * 汇总代码报告警告：flow.warnings 原样保留；不可静态展开流程
 * （flow.unrolled=false 或存在 general-for 节点）必须带 W_DYNAMIC_FLOW。
 */
export function collectCodegenWarnings(plan: ComputePlan): string[] {
  const warnings: string[] = [];
  for (const warning of plan.flow?.warnings ?? []) {
    if (typeof warning === 'string' && warning.length > 0 && !warnings.includes(warning)) {
      warnings.push(warning);
    }
  }
  const dynamic =
    plan.flow?.unrolled === false ||
    (plan.nodes ?? []).some((node) => node.kind === 'general-for');
  if (dynamic && !warnings.includes(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW)) {
    warnings.push(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW);
  }
  return warnings;
}

/** I1–I7 不变式在代码生成侧的证据（T25 审计报告可引用） */
export const CODEGEN_INVARIANTS: readonly string[] = Object.freeze([
  'I1: 生成输入只含语义 ComputePlan/ExecutablePlan，不读取 view 与几何/颜色字段',
  'I2: 仅离散分区；ModelState 不含连续状态 x_c，输出不含探针/Scope',
  'I3: 语句为无状态赋值，状态显式放于 ModelState，步序号 s->n 为显式状态',
  'I4: 按 plan.nodes 拓扑序打印直线代码/定界循环/通用循环，无组合环',
  'I5: 离散分区源仅为 1/z 状态、ZOH 锁存值、编译器常量与显式 ModelIn 输入',
  'I6: model_init/model_step/model_task_* 入口稳定，等价性 harness 可独立编译',
  'I7: 生成代码无 malloc/递归/隐式全局状态/未定界循环，静态数组 real_t v[slots]；仅允许显式只读参数结构体 model_params 与信号存储结构体 g_signal_store',
]);

/**
 * 唯一允许的文件作用域 static 对象（显式白名单，其余 static 可变对象仍判 E_GLOBAL_STATE）：
 *  - `static const ModelParams model_params = { ... };`：编译期只读全局参数结构体；
 *  - `static SignalStore g_signal_store;`：信号变量存储（先读后写，运行期显式状态）。
 */
const STATIC_OBJECT_ALLOWLIST: readonly RegExp[] = [
  /^static\s+const\s+ModelParams\s+model_params\s*=/,
  /^static\s+SignalStore\s+g_signal_store\s*;/,
];

/** 查找第一个不在白名单内的文件作用域 static 对象声明（函数定义/原型不算对象） */
function findDisallowedStaticObject(clean: string): string | undefined {
  const pattern = /\bstatic\b/g;
  for (let match = pattern.exec(clean); match; match = pattern.exec(clean)) {
    const start = match.index;
    const semi = clean.indexOf(';', start);
    const paren = clean.indexOf('(', start);
    const beforeParen = paren >= 0 ? clean.slice(start, paren) : '';
    // 函数定义/原型（如 static void model_compute(...)）不是对象声明
    const looksLikeFunction =
      paren >= 0 && (semi < 0 || paren < semi) && !/[={]/.test(beforeParen);
    if (looksLikeFunction) continue;
    if (semi < 0) continue; // 残缺声明交给语法检查
    const decl = clean.slice(start, semi + 1).replace(/\s+/g, ' ').trim();
    if (STATIC_OBJECT_ALLOWLIST.some((allowed) => allowed.test(decl))) continue;
    return decl;
  }
  return undefined;
}

/** 构造冻结契约要求的 CodegenReport */
export function buildCodegenReport(
  plan: ComputePlan,
  options: CodegenReportOptions = {},
): CodegenReport {
  const partition: PartitionKind = plan.partition;
  return {
    source: {
      partition,
      compilerVersion: options.compilerVersion ?? COMPILER_VERSION,
      ...(options.planHash !== undefined ? { planHash: options.planHash } : {}),
    },
    entryPoints: [...(options.entryPoints ?? ['model_init', 'model_step'])],
    warnings: options.warnings ? [...options.warnings] : collectCodegenWarnings(plan),
    blockStatements: (options.blockStatements ?? []).map((entry) => ({
      blockId: entry.blockId,
      statements: [...entry.statements],
      ...(entry.line !== undefined ? { line: entry.line } : {}),
    })),
    staticArraySize: plan.totalSlots ?? plan.slots,
    invariants: [...(options.invariants ?? CODEGEN_INVARIANTS)],
    generatedFiles: [...(options.generatedFiles ?? ['model.h', 'model.c'])],
  };
}

/* --------------------------- 静态语法/不变式断言 --------------------------- */

/** 去掉 C 注释与字符串/字符字面量，仅保留用于括号配平与结构扫描的代码 */
function stripCommentsAndLiterals(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");
}

const REQUIRED_SYMBOLS: readonly (readonly [RegExp, string])[] = [
  [/typedef\s+double\s+real_t\s*;/, 'typedef double real_t'],
  [/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelState\s*;/, 'ModelState'],
  [/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelIn\s*;/, 'ModelIn'],
  [/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelOut\s*;/, 'ModelOut'],
  [/\bvoid\s+model_init\s*\(/, 'model_init'],
  [/\bvoid\s+model_step\s*\(/, 'model_step'],
  [/\breal_t\s+v\s*\[/, 'real_t v[N]'],
];

const FORBIDDEN_ALLOCATORS =
  /\b(malloc|calloc|realloc|free|alloca|new|delete|VLA|goto|while)\s*\(/;

/** 提取顶层函数定义的名字与其函数体（按花括号配平，不做完整 C 解析） */
function extractFunctions(
  clean: string,
): { name: string; body: string }[] {
  const result: { name: string; body: string }[] = [];
  const pattern = /(?:^|\n)\s*(?:static\s+)?(?:inline\s+)?void\s+(\w+)\s*\([^)]*\)\s*\{/g;
  for (let match = pattern.exec(clean); match; match = pattern.exec(clean)) {
    const open = clean.indexOf('{', match.index);
    let depth = 0;
    let end = open;
    for (; end < clean.length; end += 1) {
      if (clean[end] === '{') depth += 1;
      else if (clean[end] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    result.push({ name: match[1], body: clean.slice(open, end + 1) });
    pattern.lastIndex = end + 1;
  }
  return result;
}

/**
 * 生成代码的静态不变式检查（无 C 编译器时的语法结构替代断言）。
 * 返回空数组表示通过；每条问题带稳定的 code 便于测试定位。
 */
export function checkC99Invariants(code: string): InvariantIssue[] {
  const issues: InvariantIssue[] = [];
  const clean = stripCommentsAndLiterals(code);
  const push = (id: string, message: string): void => {
    issues.push({ code: id, message });
  };

  for (const [pattern, label] of REQUIRED_SYMBOLS) {
    if (!pattern.test(clean)) push('E_MISSING_SYMBOL', `缺少生成契约符号: ${label}`);
  }

  // 括号/花括号/方括号配平（C99 语法结构的必要非充分条件）
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const stack: string[] = [];
  for (const ch of clean) {
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch);
    else if (ch in pairs) {
      if (stack.pop() !== pairs[ch]) {
        push('E_UNBALANCED', `括号不配平: ${ch}`);
        break;
      }
    }
  }
  if (stack.length > 0) push('E_UNBALANCED', '存在未闭合的括号/花括号');

  const forbidden = FORBIDDEN_ALLOCATORS.exec(clean);
  if (forbidden) push('E_DYNAMIC_OR_UNBOUNDED', `禁止的构造: ${forbidden[1]}`);
  // 离散分区隔离（I2/I5）：C99 产物不得携带连续侧状态、积分器源或探针读取。
  // 这里检查的是去掉注释/字面量后的代码，避免把追溯注释误判为泄漏。
  const continuousLeak = /\bx_c\b|integrator-state|read_probe|PROBE|Scope/.exec(clean);
  if (continuousLeak) push('E_CONTINUOUS_LEAK', `生成代码泄漏连续侧信息: ${continuousLeak[0]}`);
  const disallowedStatic = findDisallowedStaticObject(clean);
  if (disallowedStatic !== undefined) {
    push(
      'E_GLOBAL_STATE',
      `存在文件作用域的 static 可变对象（隐式全局状态）: ${disallowedStatic.slice(0, 80)}`,
    );
  }
  if (/\b(?:extern|global)\s+(?:real_t|double|int)\b/.test(clean)) {
    push('E_GLOBAL_STATE', '存在 extern/global 变量声明');
  }

  // 递归：自调用与函数间调用图上的环
  const functions = extractFunctions(clean);
  const names = new Set(functions.map((fn) => fn.name));
  const graph = new Map<string, string[]>();
  for (const fn of functions) {
    const calls: string[] = [];
    for (const match of fn.body.matchAll(/\b(\w+)\s*\(/g)) {
      if (names.has(match[1]) && !calls.includes(match[1])) calls.push(match[1]);
    }
    if (calls.includes(fn.name)) push('E_RECURSION', `函数 ${fn.name} 直接递归调用自身`);
    graph.set(fn.name, calls);
  }
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (name: string): boolean => {
    if (state.get(name) === 1) return true;
    if (state.get(name) === 2) return false;
    state.set(name, 1);
    for (const next of graph.get(name) ?? []) if (visit(next)) return true;
    state.set(name, 2);
    return false;
  };
  for (const name of names) {
    if (visit(name)) {
      push('E_RECURSION', `检测到互递归调用环（起点 ${name}）`);
      break;
    }
    state.clear();
  }

  // 循环必须有编译期可见的上界：字面量、MODEL_MAX_LOOP，或被 MODEL_MAX_LOOP 截断的计数变量
  for (const match of clean.matchAll(/\bfor\s*\(([^;]*;[^;]*;[^)]*)\)/g)) {
    const header = match[1];
    const boundVar = /\b_loop_n_\d+\s*(?:=|;)|<\s*(_loop_n_\d+)\b/.exec(header);
    const capped =
      boundVar !== null &&
      new RegExp(`if\\s*\\(\\s*${boundVar[1] ?? boundVar[0]}\\s*>\\s*MODEL_MAX_LOOP`).test(clean);
    const literalBound = /<\s*\d+\b/.test(header);
    if (!literalBound && !capped) {
      push('E_UNBOUNDED_LOOP', `循环缺少编译期上界: for (${header})`);
    }
  }

  // 简单语句必须以分号结尾（排除预处理、块括号、注释行、case/label）
  for (const [index, raw] of clean.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line === '{' || line === '}' ||
        line.endsWith('{') || line.endsWith('}') || line.endsWith(';') ||
        line.endsWith(':') || line.startsWith('typedef')) continue;
    // 白名单 model_params 结构体的指定初始化器字段行（`.field = value,`）
    if (/^\.[A-Za-z_]\w*\s*=/.test(line) && (line.endsWith(',') || line.endsWith(';'))) continue;
    push('E_SYNTAX', `第 ${index + 1} 行语句缺少分号或块括号: ${line.slice(0, 80)}`);
  }
  return issues;
}

/** 语句分类，用于顺序断言 */
export interface OrderedStatements {
  latch: number[];
  slotAssign: number[];
  writeback: number[];
  output: number[];
}

export function classifyStatements(code: string): OrderedStatements {
  const result: OrderedStatements = { latch: [], slotAssign: [], writeback: [], output: [] };
  stripCommentsAndLiterals(code)
    .split('\n')
    .forEach((raw, index) => {
      const line = raw.trim();
      if (!line) return;
      const at = index + 1;
      if (/\bs->zoh\[[^\]]*\]\s*=/.test(line)) result.latch.push(at);
      if (/\bv\[[^\]]*\]\s*=/.test(line)) result.slotAssign.push(at);
      if (/\bs->x_d\[[^\]]*\]\s*=/.test(line) || /\bg_signal_store\.\w+\s*=/.test(line)) {
        result.writeback.push(at);
      }
      if (/\bout->\w+(?:\[[^\]]*\])?\s*=/.test(line)) result.output.push(at);
    });
  return result;
}

/**
 * 固定执行顺序断言：采样边界锁存 → v 赋值 → 1/z 统一写回 → 输出赋值。
 * 特别是「写回语句在所有 v[...] 赋值之后」。
 */
export function checkCodegenOrder(code: string): InvariantIssue[] {
  const issues: InvariantIssue[] = [];
  const clean = stripCommentsAndLiterals(code);
  // 只看唯一的线性语句序列（model_compute），排除 model_init 的初值写入
  const compute = extractFunctions(clean).find((fn) => fn.name === 'model_compute');
  const { latch, slotAssign, writeback, output } = classifyStatements(compute?.body ?? clean);
  const last = (xs: number[]): number => (xs.length ? xs[xs.length - 1] : -1);
  const first = (xs: number[]): number => (xs.length ? xs[0] : Infinity);
  const push = (id: string, message: string): void => {
    issues.push({ code: id, message });
  };
  // 锁存必须整体先于任何槽位赋值（含 real_t v[] 的零初始化），不能只比较首个锁存。
  if (latch.length && slotAssign.length && last(latch) > first(slotAssign)) {
    push('E_ORDER_LATCH', '槽位赋值早于采样边界锁存');
  }
  if (writeback.length && last(slotAssign) > first(writeback)) {
    push('E_ORDER_WRITEBACK', '1/z 写回语句没有位于所有 v[...] 赋值之后');
  }
  if (output.length && last(writeback) > first(output)) {
    push('E_ORDER_OUTPUT', '输出赋值早于 1/z 状态写回');
  }
  return issues;
}

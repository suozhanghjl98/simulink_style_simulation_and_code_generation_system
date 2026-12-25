/**
 * 组件代码生成：调度（拓扑序 + 多速率计数）与 C99 发射。
 *
 * 产物固定为两个函数：`void init(State *state)` 与
 * `void step(State *state, const In *in, Out *out)`。
 * 单速率时 State 只含各 1/z 状态；多速率时增加计数器 n 并按 LCM 回零，
 * 1/z 状态在 n % k == 0 的节拍采样（组合逻辑每拍求值）。
 * 无动态内存、无递归、无全局可变状态；类型化算式显式转换结果类型。
 */
import type {
  DataType,
  Diagnostic,
  IRExpr,
  IRStatement,
} from '../../../packages/contracts/src/index';
import { EXTENDED_DIAGNOSTIC_CODES, makeDiagnostic } from '../../../packages/contracts/src/index';
import { DEFAULT_SOLVER_H, gcdSampleTimes } from '../../../packages/compiler/src/rates';
import { resolveBinaryOperatorId, resolveUnaryOperatorId } from '../../../packages/compiler/src/body/operators';
import { parameterCIdentifier } from '../../../packages/compiler/src/parameters';
import { constantSourceOf, type ComponentBlock, type ComponentGraph, type ComponentGuard } from './extract';
import type { ComputeInfo, InferenceResult } from './infer';
import {
  C_TYPE,
  type DefaultTypes,
  formatLiteral,
  isFloatType,
  isIntType,
  isSignedInt,
  valueFits,
  zeroLiteral,
} from './types';

export interface UnitDelayRate {
  blockId: string;
  period: number;
  k: number;
  explicit: boolean;
}

export interface ComponentSchedule {
  ok: boolean;
  diagnostics: Diagnostic[];
  /** 组合块（Compute/Convert/TypeSpec/Constant）的拓扑序 */
  order: ComponentBlock[];
  /** 全部 1/z 状态块，按块 ID 排序 */
  states: ComponentBlock[];
  rates: Record<string, UnitDelayRate>;
  basePeriod: number;
  multiRate: boolean;
  lcm: number;
}

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else',
  'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register',
  'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'typedef',
  'union', 'unsigned', 'void', 'volatile', 'while', '_Bool', '_Complex', '_Imaginary',
  'bool', 'true', 'false', 'NULL',
]);

function gcdInt(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcmInt(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return Math.abs((a / gcdInt(a, b)) * b);
}

function sanitize(raw: string): string {
  let out = String(raw).replace(/[^A-Za-z0-9_]/g, '_');
  if (!out || /^[0-9]/.test(out)) out = `m_${out}`;
  if (C_KEYWORDS.has(out)) out = `k_${out}`;
  return out;
}

class NameTable {
  private readonly used = new Set<string>();
  private readonly mapped = new Map<string, string>();
  private readonly prefix: string;
  constructor(prefix = '') {
    this.prefix = prefix;
  }
  take(key: string, fallbackBase?: string): string {
    const existing = this.mapped.get(key);
    if (existing) return existing;
    const base = sanitize(fallbackBase ?? `${this.prefix}${key}`);
    let candidate = base;
    let suffix = 2;
    while (this.used.has(candidate)) candidate = `${base}_${suffix++}`;
    this.used.add(candidate);
    this.mapped.set(key, candidate);
    return candidate;
  }
  get(key: string): string | undefined {
    return this.mapped.get(key);
  }
}

/** §3.0：守卫状态字段统一前缀 g_<sanitizedInstanceId> */
function guardIdent(instanceId: string): string {
  return `g_${sanitize(instanceId)}`;
}

function guardVarOf(
  guardActiveVars: ReadonlyMap<string, string>,
  guardKey: string | undefined,
): string | undefined {
  if (!guardKey) return undefined;
  return guardActiveVars.get(guardKey) ??
    guardActiveVars.get(guardKey.replace(/\//g, '\u0000')) ??
    guardActiveVars.get(guardKey.split(/[\u0000/]/).pop() ?? '');
}

/** 按实例路径前缀推断块所属最内层守卫键（GuardKey） */
function inferGuardKeyFromId(
  id: string,
  guards: readonly ComponentGuard[],
): string | undefined {
  if (!id || guards.length === 0) return undefined;
  const matches = guards
    .filter((decl) => {
      const path = (decl.guard || decl.instanceId).replace(/\u0000/g, '/');
      return id === path || id.startsWith(`${path}/`) || id.startsWith(`${path}.`) ||
        id.startsWith(`${path}:`);
    })
    .sort((a, b) => b.guard.length - a.guard.length);
  return matches[0]?.guard;
}

function blockOfSignal(signal: string): { blockId: string; port: string } | undefined {
  if (signal.startsWith('in:')) return undefined;
  const sep = signal.lastIndexOf(':');
  if (sep <= 0) return undefined;
  return { blockId: signal.slice(0, sep), port: signal.slice(sep + 1) };
}

/** 计算拓扑序、1/z 采样倍率与计数器回零周期 */
export function planComponentSchedule(
  graph: ComponentGraph,
  blocks: readonly ComponentBlock[],
): ComponentSchedule {
  const diagnostics: Diagnostic[] = [];
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const states = blocks.filter((b) => b.type === 'UnitDelay').sort((a, b) => (a.id < b.id ? -1 : 1));
  const comb = blocks
    .filter((b) => b.type !== 'UnitDelay' && b.type !== 'SignalWrite' && b.type !== 'SignalRead')
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // ---- 采样倍率 ----
  const rateSpecs: { block: ComponentBlock; period?: number; explicit: boolean }[] = [];
  const numericPeriods: number[] = [];
  for (const block of states) {
    const raw = block.params.ts;
    if (raw === undefined || raw === 'default') {
      rateSpecs.push({ block, explicit: false });
      continue;
    }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_RATE,
          `UnitDelay 块 ${block.id} 的采样周期 ts 非法：${String(raw)}（需正数或 "default"）`,
          `${block.path}/params/ts`,
          { origin: { blockId: block.id } },
        ),
      );
      continue;
    }
    numericPeriods.push(raw);
    rateSpecs.push({ block, period: raw, explicit: true });
  }
  let basePeriod = DEFAULT_SOLVER_H;
  if (numericPeriods.length > 0) {
    let base = numericPeriods[0]!;
    for (let i = 1; i < numericPeriods.length; i += 1) base = gcdSampleTimes(base, numericPeriods[i]!);
    basePeriod = base;
  }
  const rates: Record<string, UnitDelayRate> = {};
  let multiRate = false;
  let lcm = 1;
  for (const spec of rateSpecs) {
    let k = 1;
    if (spec.explicit && spec.period !== undefined) {
      const ratio = spec.period / basePeriod;
      k = Math.round(ratio);
      const tol = 1e-6 * Math.max(1, Math.abs(ratio));
      if (k < 1 || Math.abs(ratio - k) > tol) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_RATE,
            `UnitDelay 块 ${spec.block.id} 的周期 ${spec.period} 不是基础周期 ${basePeriod} 的整数倍`,
            `${spec.block.path}/params/ts`,
            { origin: { blockId: spec.block.id } },
          ),
        );
        continue;
      }
    }
    rates[spec.block.id] = {
      blockId: spec.block.id,
      period: spec.period ?? basePeriod,
      k,
      explicit: spec.explicit,
    };
    if (k > 1) multiRate = true;
    lcm = lcmInt(lcm, k);
  }
  if (lcm > 1_000_000) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_RATE,
        `多速率计数周期 LCM=${lcm} 过大（上限 1000000）`,
        '/semantic/config/solver',
      ),
    );
  }

  // ---- 组合块拓扑序（出边：生产者 → 消费者） ----
  const index = new Map(comb.map((b, i) => [b.id, i]));
  const indegree = new Array<number>(comb.length).fill(0);
  const consumers = new Map<string, string[]>();
  for (const block of comb) {
    for (const port of block.inputPorts) {
      const signal = block.inputs[port];
      if (!signal) continue;
      const producer = blockOfSignal(signal);
      if (!producer) continue;
      const producerBlock = byId.get(producer.blockId);
      if (!producerBlock || producerBlock.type === 'UnitDelay') continue;
      if (!index.has(producerBlock.id)) continue;
      indegree[index.get(block.id)!] += 1;
      const list = consumers.get(producerBlock.id) ?? [];
      list.push(block.id);
      consumers.set(producerBlock.id, list);
    }
  }
  const available = comb.filter((_, i) => indegree[i] === 0).map((b) => b.id);
  const orderIds: string[] = [];
  while (available.length > 0) {
    available.sort();
    const id = available.shift()!;
    orderIds.push(id);
    for (const next of consumers.get(id) ?? []) {
      const idx = index.get(next)!;
      indegree[idx] -= 1;
      if (indegree[idx] === 0) available.push(next);
    }
  }
  if (orderIds.length !== comb.length) {
    const stuck = comb.filter((b) => !orderIds.includes(b.id)).map((b) => b.id);
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_LOOP,
        `组合逻辑存在不经过 1/z 状态的环：${stuck.join(', ')}`,
        '/semantic/blocks',
        { origin: { blockId: stuck[0] } },
      ),
    );
  }
  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
    order: orderIds.map((id) => byId.get(id)!),
    states,
    rates,
    basePeriod,
    multiRate,
    lcm,
  };
}

/* ------------------------------ 类型化表达式发射 ------------------------------ */

interface ExprEnv {
  inputs: Record<string, string>;
  locals: Map<string, string>;
  loops: Map<string, string>;
}

interface EmitCtx {
  graph: ComponentGraph;
  inference: InferenceResult;
  schedule: ComponentSchedule;
  defaults: DefaultTypes;
  infoByBlock: Map<string, ComputeInfo>;
  signalVars: Map<string, string>;
  stateFields: Map<string, string>;
  inFields: Map<string, string>;
  outFields: Map<string, string>;
  storeFields: Map<string, string>;
  helpers: Map<string, { name: string; from: DataType; to: DataType }>;
  /** GuardKey / instanceId → g_<id>_active */
  guardActiveVars: Map<string, string>;
  /** `${instanceId}:${outportName}` → State 保持寄存器字段名 */
  guardOutFields: Map<string, string>;
  /** 守卫域 Outport 信号 → 保持寄存器读取表达式 */
  holdBySignal: Map<string, string>;
}

const BITWISE_OPS = new Set<string>(['band', 'bor', 'bxor', 'bnot', 'shl', 'shr']);

function exprUsesBitwise(expr: IRExpr): boolean {
  switch (expr.kind) {
    case 'literal':
    case 'constant':
    case 'input':
    case 'local':
      return false;
    case 'unary': {
      const op = resolveUnaryOperatorId(expr.op);
      return (op !== undefined && BITWISE_OPS.has(op)) || exprUsesBitwise(expr.arg);
    }
    case 'binary': {
      const op = resolveBinaryOperatorId(expr.op);
      return (op !== undefined && BITWISE_OPS.has(op)) ||
        exprUsesBitwise(expr.left) || exprUsesBitwise(expr.right);
    }
    case 'call':
      return BITWISE_OPS.has(expr.op) || expr.args.some(exprUsesBitwise);
  }
}

function statementsUseBitwise(statements: readonly IRStatement[]): boolean {
  return statements.some((st) => {
    switch (st.kind) {
      case 'local_assign':
      case 'expr':
        return exprUsesBitwise(st.expr);
      case 'return':
        return st.values.some(exprUsesBitwise);
      case 'if_else':
        return exprUsesBitwise(st.condition) || statementsUseBitwise(st.then) ||
          statementsUseBitwise(st.else);
      case 'for_loop':
        return exprUsesBitwise(st.bound) || statementsUseBitwise(st.body);
    }
  });
}

const FLOAT_FUNC: Readonly<Record<string, string>> = {
  sin: 'sin',
  cos: 'cos',
  tan: 'tan',
  atan: 'atan',
  atan2: 'atan2',
  sqrt: 'sqrt',
  exp: 'exp',
  log: 'log',
  tanh: 'tanh',
  pow: 'pow',
  floor: 'floor',
  fmin: 'fmin',
  fmax: 'fmax',
  fabs: 'fabs',
};

function cmath(name: string, type: DataType): string {
  const base = FLOAT_FUNC[name] ?? name;
  return type === 'float32' ? `${base}f` : base;
}

function castTo(type: DataType, expr: string): string {
  return `((${C_TYPE[type]})(${expr}))`;
}

function emitOperator(
  op: string,
  args: readonly string[],
  argTypes: readonly DataType[],
  resultType: DataType,
): string {
  const a0 = args[0] ?? '0';
  const a1 = args[1] ?? '0';
  const a2 = args[2] ?? '0';
  const wrap = (expr: string): string => castTo(resultType, expr);
  switch (op) {
    case 'add':
      return wrap(`(${a0}) + (${a1})`);
    case 'sub':
      return wrap(`(${a0}) - (${a1})`);
    case 'mul':
    case 'gain':
      return wrap(`(${a0}) * (${a1})`);
    case 'div':
      return wrap(`(${a0}) / (${a1})`);
    case 'neg':
      return wrap(`-(${a0})`);
    case 'identity':
      return wrap(a0);
    case 'and':
      return wrap(`(${a0}) != 0 ? (${a1}) : (${a0})`);
    case 'or':
      return wrap(`(${a0}) != 0 ? (${a0}) : (${a1})`);
    case 'not':
      return castTo('bool', `(${a0}) != 0 ? false : true`);
    case 'min':
      if (isFloatType(resultType)) return wrap(`${cmath('fmin', resultType)}((${a0}), (${a1}))`);
      return wrap(`(${a0}) < (${a1}) ? (${a0}) : (${a1})`);
    case 'max':
      if (isFloatType(resultType)) return wrap(`${cmath('fmax', resultType)}((${a0}), (${a1}))`);
      return wrap(`(${a0}) > (${a1}) ? (${a0}) : (${a1})`);
    case 'sat':
    case 'clamp':
      return wrap(`(${a0}) < (${a1}) ? (${a1}) : ((${a0}) > (${a2}) ? (${a2}) : (${a0}))`);
    case 'abs':
      if (isFloatType(resultType)) return wrap(`${cmath('fabs', resultType)}((${a0}))`);
      if (!isSignedInt(resultType)) return wrap(a0);
      return wrap(`(${a0}) < 0 ? -(${a0}) : (${a0})`);
    case 'sign':
      return wrap(
        `(${a0}) < 0 ? ${formatLiteral(-1, resultType)} : ((${a0}) > 0 ? ${formatLiteral(1, resultType)} : ${formatLiteral(0, resultType)})`,
      );
    case 'mux':
      return wrap(`(${a0}) != 0 ? (${a1}) : (${a2})`);
    case 'demux':
      return wrap(`(${a1}) != 0 ? (${a0}) : ${zeroLiteral(resultType)}`);
    case 'lt':
      return castTo('bool', `(${a0}) < (${a1})`);
    case 'le':
      return castTo('bool', `(${a0}) <= (${a1})`);
    case 'gt':
      return castTo('bool', `(${a0}) > (${a1})`);
    case 'ge':
      return castTo('bool', `(${a0}) >= (${a1})`);
    case 'eq':
      return castTo('bool', `(${a0}) == (${a1})`);
    case 'ne':
      return castTo('bool', `(${a0}) != (${a1})`);
    case 'sin':
    case 'cos':
    case 'tan':
    case 'atan':
    case 'sqrt':
    case 'exp':
    case 'log':
    case 'tanh':
      return wrap(`${cmath(op, resultType)}((${a0}))`);
    case 'atan2':
    case 'pow':
      return wrap(`${cmath(op, resultType)}((${a0}), (${a1}))`);
    case 'floordiv':
      return wrap(`${cmath('floor', resultType)}((${a0}) / (${a1}))`);
    case 'mod':
      return wrap(`(${a0}) - (${a1}) * ${cmath('floor', resultType)}((${a0}) / (${a1}))`);
    // 位运算：先截断 int32 并按位运算，再按 resultType 承载；与 blockspecs functions.ts 模板逐位一致
    case 'band':
      return wrap(`(int32_t)((int32_t)(${a0}) & (int32_t)(${a1}))`);
    case 'bor':
      return wrap(`(int32_t)((int32_t)(${a0}) | (int32_t)(${a1}))`);
    case 'bxor':
      return wrap(`(int32_t)((int32_t)(${a0}) ^ (int32_t)(${a1}))`);
    case 'bnot':
      return wrap(`(int32_t)(~(int32_t)(${a0}))`);
    // 左移在 uint32_t 上执行，避免 C99 对有符号数左移的 UB
    case 'shl':
      return wrap(`(int32_t)((uint32_t)(int32_t)(${a0}) << ((uint32_t)(int32_t)(${a1}) & 31u))`);
    // 算术右移：uint32_t 逻辑右移 + 符号位扩展掩码（s == 0 时掩码为 0，避开移位 32 位的 UB）
    case 'shr':
      return wrap(
        `(int32_t)(((uint32_t)(int32_t)(${a0}) >> ((uint32_t)(int32_t)(${a1}) & 31u)) | ((0u - (((uint32_t)(int32_t)(${a0}) >> 31) & 1u)) & (~((~(uint32_t)0) >> ((uint32_t)(int32_t)(${a1}) & 31u)))))`,
      );
    default:
      return wrap(a0);
  }
}

function emitExpr(expr: IRExpr, env: ExprEnv, ctx: EmitCtx, info: ComputeInfo): string {
  const type = info.exprTypes.get(expr) ?? ctx.defaults.float;
  switch (expr.kind) {
    case 'literal':
      return formatLiteral(expr.value, type);
    case 'constant': {
      if (ctx.graph.parameters && ctx.graph.parameters[expr.name]) {
        return `model_params.${parameterCIdentifier(expr.name)}`;
      }
      const value = ctx.graph.constants[expr.name];
      return formatLiteral(typeof value === 'number' ? value : 0, type);
    }
    case 'input':
      return env.inputs[expr.port] ?? `in->${ctx.inFields.get(expr.port) ?? sanitize(expr.port)}`;
    case 'local':
      return env.loops.get(expr.name) ?? env.locals.get(expr.name) ?? sanitize(expr.name);
    case 'unary':
    case 'binary':
    case 'call': {
      let op: string | undefined;
      let children: IRExpr[];
      if (expr.kind === 'unary') {
        op = resolveUnaryOperatorId(expr.op);
        children = [expr.arg];
      } else if (expr.kind === 'binary') {
        op = resolveBinaryOperatorId(expr.op);
        children = [expr.left, expr.right];
      } else {
        op = expr.op;
        children = expr.args;
      }
      const args = children.map((child) => emitExpr(child, env, ctx, info));
      const argTypes = children.map((child) => info.exprTypes.get(child) ?? type);
      return emitOperator(op ?? 'identity', args, argTypes, type);
    }
  }
}

function computeInfoOf(ctx: EmitCtx, blockId: string): ComputeInfo {
  return (
    ctx.infoByBlock.get(blockId) ?? {
      blockId,
      inputTypes: {},
      outputTypes: {},
      localTypes: {},
      loopIndexTypes: {},
      exprTypes: new Map(),
    }
  );
}

/* ------------------------------ 转换辅助函数 ------------------------------ */

function intLimits(type: DataType): { macro: string; value: number } | undefined {
  const table: Partial<Record<DataType, [string, number]>> = {
    int8: ['INT8_MIN', -128],
    int16: ['INT16_MIN', -32768],
    int32: ['INT32_MIN', -2147483648],
    uint8: ['0', 0],
    uint16: ['0', 0],
    uint32: ['0', 0],
  };
  const entry = table[type];
  return entry ? { macro: entry[0], value: entry[1] } : undefined;
}

function intMax(type: DataType): { macro: string; value: number } {
  const table: Partial<Record<DataType, [string, number]>> = {
    int8: ['INT8_MAX', 127],
    int16: ['INT16_MAX', 32767],
    int32: ['INT32_MAX', 2147483647],
    uint8: ['UINT8_MAX', 255],
    uint16: ['UINT16_MAX', 65535],
    uint32: ['UINT32_MAX', 4294967295],
  };
  const entry = table[type]!;
  return { macro: entry[0], value: entry[1] };
}

function emitConvertHelper(from: DataType, to: DataType, name: string): string[] {
  const fromC = C_TYPE[from];
  const toC = C_TYPE[to];
  const lines: string[] = [];
  lines.push(`static inline ${toC} ${name}(${fromC} x) {`);
  if (from === to) {
    lines.push('  return x;');
  } else if (to === 'bool') {
    lines.push('  return x != 0;');
  } else if (from === 'bool') {
    if (isFloatType(to)) lines.push(`  return x ? ${formatLiteral(1, to)} : ${formatLiteral(0, to)};`);
    else lines.push(`  return x ? (${toC})1 : (${toC})0;`);
  } else if (isFloatType(to)) {
    // 整数/浮点 → 浮点：C 规则就近舍入（double→float 就近偶数）
    lines.push(`  return (${toC})x;`);
  } else if (isFloatType(from)) {
    // 浮点 → 整数：NaN→0，向零截断后饱和
    const min = intLimits(to)!;
    const max = intMax(to);
    const raw = toC;
    lines.push('  if (!(x == x)) return 0;');
    lines.push(`  if (x <= (${fromC})(${min.macro})) return (${raw})(${min.macro});`);
    lines.push(`  if (x >= (${fromC})(${max.macro})) return (${raw})(${max.macro});`);
    lines.push(`  return (${raw})x;`);
  } else {
    // 整数 → 整数：64 位中间值饱和
    const min = intLimits(to)!;
    const max = intMax(to);
    lines.push('  const int64_t v = (int64_t)x;');
    lines.push(`  if (v < (int64_t)(${min.macro})) return (${toC})(${min.macro});`);
    lines.push(`  if (v > (int64_t)(${max.macro})) return (${toC})(${max.macro});`);
    lines.push(`  return (${toC})v;`);
  }
  lines.push('}');
  return lines;
}

/* ------------------------------ 语句发射 ------------------------------ */

function emitStatements(
  statements: readonly IRStatement[],
  env: ExprEnv,
  info: ComputeInfo,
  ctx: EmitCtx,
  outputVar: Record<string, string>,
  indent: string,
  out: string[],
): void {
  for (const st of statements) {
    switch (st.kind) {
      case 'local_assign': {
        const name = env.locals.get(st.name) ?? sanitize(st.name);
        out.push(`${indent}${name} = ${emitExpr(st.expr, env, ctx, info)};`);
        break;
      }
      case 'expr':
        out.push(`${indent}(void)(${emitExpr(st.expr, env, ctx, info)});`);
        break;
      case 'return': {
        st.values.forEach((value, index) => {
          const port = info.blockId ? ctx.graph.blocks.find((b) => b.id === info.blockId)?.outputPorts[index] : undefined;
          if (!port) return;
          const target = outputVar[port];
          if (!target) return;
          out.push(`${indent}${target} = ${emitExpr(value, env, ctx, info)};`);
        });
        break;
      }
      case 'if_else': {
        out.push(`${indent}if ((${emitExpr(st.condition, env, ctx, info)}) != 0) {`);
        emitStatements(st.then, env, info, ctx, outputVar, `${indent}  `, out);
        if (st.else.length > 0) {
          out.push(`${indent}} else {`);
          emitStatements(st.else, env, info, ctx, outputVar, `${indent}  `, out);
        }
        out.push(`${indent}}`);
        break;
      }
      case 'for_loop': {
        const idx = env.loops.get(st.index) ?? sanitize(st.index);
        const bound = emitExpr(st.bound, env, ctx, info);
        out.push(`${indent}for (${idx} = 0; ${idx} < (int32_t)(${bound}); ++${idx}) {`);
        emitStatements(st.body, env, info, ctx, outputVar, `${indent}  `, out);
        out.push(`${indent}}`);
        break;
      }
    }
  }
}

/* ------------------------------ 主发射流程 ------------------------------ */

export interface ComponentCodegenOptions {
  /** 文件名/头文件保护前缀；缺省使用目标块 ID */
  name?: string;
  defaults: DefaultTypes;
  compilerVersion?: string;
}

export interface ComponentBlockStatement {
  blockId: string;
  statements: string[];
}

export interface ComponentCodegenReport {
  targetId: string;
  definitionId: string;
  partition: 'discrete';
  entryPoints: string[];
  generatedFiles: string[];
  multiRate: boolean;
  basePeriod: number;
  lcm: number;
  rates: Record<string, UnitDelayRate>;
  inputTypes: Record<string, DataType>;
  outputTypes: Record<string, DataType>;
  stateTypes: Record<string, DataType>;
  /** 全局参数名 → 具体数据类型 */
  parameters: Record<string, DataType>;
  /** Signal Write 变量名 → 存储数据类型 */
  signalStores: Record<string, DataType>;
  warnings: string[];
  blockStatements: ComponentBlockStatement[];
}

export interface ComponentEmitResult {
  header: string;
  source: string;
  code: string;
  files: { name: string; content: string }[];
  report: ComponentCodegenReport;
}

/**
 * 发射前检查 Compute 局部变量的 C 标识符唯一性。
 * `loc_<sanitize(block.id)>_<sanitize(local)>` 直接拼接、不经 NameTable 去重，
 * 块 ID 中的 `-` / `.` 等非标识符字符与 `_` 折叠后可能碰撞，此处以确定性诊断阻断。
 */
export function detectLocalNameCollisions(
  graph: ComponentGraph,
  inference: InferenceResult,
): Diagnostic[] {
  const infoByBlock = new Map<string, ComputeInfo>(Object.entries(inference.compute));
  const used = new Map<string, { blockId: string; local: string }>();
  const diagnostics: Diagnostic[] = [];
  // §3.0 E_ENABLE_IDENTIFIER：内部 g_* 标识符不得与用户块 ID / 局部变量冲突
  const guards = graph.guards ?? [];
  const reserved = new Map<string, string>();
  for (const decl of guards) {
    const id = guardIdent(decl.instanceId);
    for (const name of [`${id}_active`, `${id}_prev_active`]) {
      const prev = reserved.get(name);
      if (prev && prev !== decl.instanceId) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_IDENTIFIER,
            `守卫内部标识符 "${name}" 冲突：${prev} 与 ${decl.instanceId}`,
            decl.path,
            { origin: { blockId: decl.instanceId } },
          ),
        );
      } else if (!prev) reserved.set(name, decl.instanceId);
    }
    for (const out of decl.outportSignals) {
      const name = `${id}_out_${sanitize(out.name)}`;
      reserved.set(name, decl.instanceId);
    }
  }
  if (guards.length > 0) {
    for (const block of graph.blocks) {
      const localId = block.id.split('/').pop() ?? '';
      const hit = [block.id, localId].find((id) => /^g_/.test(id) && reserved.has(id));
      if (hit) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_IDENTIFIER,
            `用户块 ID "${block.id}" 与守卫内部标识符 "${hit}" 冲突（保留前缀 g_）`,
            `${block.path}/id`,
            { origin: { blockId: block.id } },
          ),
        );
      }
    }
  }
  for (const block of graph.blocks) {
    if (block.type !== 'Compute') continue;
    const info = infoByBlock.get(block.id);
    if (!info) continue;
    const names = [...new Set([...Object.keys(info.localTypes), ...Object.keys(info.loopIndexTypes)])].sort();
    for (const local of names) {
      const varName = `loc_${sanitize(block.id)}_${sanitize(local)}`;
      if (reserved.has(varName)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_IDENTIFIER,
            `局部变量 C 标识符 "${varName}" 与守卫内部标识符冲突（${block.id}.${local}）`,
            `${block.path}/params/body`,
            { origin: { blockId: block.id } },
          ),
        );
      }
      const prev = used.get(varName);
      if (prev) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_IDENTIFIER,
            `局部变量 C 标识符 "${varName}" 冲突：${prev.blockId}.${prev.local} 与 ${block.id}.${local}`,
            `${block.path}/params/body`,
            { origin: { blockId: block.id } },
          ),
        );
      } else {
        used.set(varName, { blockId: block.id, local });
      }
    }
  }
  return diagnostics;
}

export function emitComponentC(
  graph: ComponentGraph,
  inference: InferenceResult,
  schedule: ComponentSchedule,
  options: ComponentCodegenOptions,
): ComponentEmitResult {
  const name = sanitize(options.name ?? graph.targetId);
  const guard = `${name.toUpperCase()}_H`;
  const blocks = [...graph.blocks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const infoByBlock = new Map<string, ComputeInfo>(Object.entries(inference.compute));

  // 标识符分配
  const inFields = new Map<string, string>();
  const outFields = new Map<string, string>();
  const inTable = new NameTable('in_');
  const outTable = new NameTable('out_');
  for (const input of graph.inputs) inFields.set(input.name, inTable.take(input.name, sanitize(input.name)));
  for (const output of graph.outputs) outFields.set(output.name, outTable.take(output.name, sanitize(output.name)));

  const stateTable = new NameTable('x_');
  const stateFields = new Map<string, string>();
  for (const state of schedule.states) stateFields.set(state.id, stateTable.take(state.id, `x_${sanitize(state.id)}`));

  // 守卫活动位与保持寄存器字段（无 guards 时不分配，保证旧模型逐字节不变）
  const guards = graph.guards ?? [];
  const guardActiveVars = new Map<string, string>();
  const guardOutFields = new Map<string, string>();
  const holdBySignal = new Map<string, string>();
  for (const decl of guards) {
    const id = guardIdent(decl.instanceId);
    guardActiveVars.set(decl.guard, `${id}_active`);
    guardActiveVars.set(decl.instanceId, `${id}_active`);
    for (const out of decl.outportSignals) {
      const field = `${id}_out_${sanitize(out.name)}`;
      guardOutFields.set(`${decl.instanceId}:${out.name}`, field);
      holdBySignal.set(out.signal, `state->${field}`);
    }
  }

  // 全局参数结构体（按名称排序保证输出稳定）
  const parameters = graph.parameters ?? {};
  const parameterNames = Object.keys(parameters).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parameterField = (paramName: string): string => parameterCIdentifier(paramName);
  const paramExpr = (paramName: string): string => `model_params.${parameterField(paramName)}`;

  // Signal Write 变量存储（同一变量只允许一个写者）
  const writeName = (block: ComponentBlock): string =>
    typeof block.params.name === 'string' ? block.params.name.trim() : '';
  const writeBlocks = blocks
    .filter((b) => b.type === 'SignalWrite')
    .sort((a, b) => {
      const an = writeName(a);
      const bn = writeName(b);
      return an < bn ? -1 : an > bn ? 1 : a.id < b.id ? -1 : 1;
    });
  const storeTable = new NameTable();
  const storeFields = new Map<string, string>();
  for (const block of writeBlocks) {
    const variable = writeName(block);
    if (!variable || storeFields.has(variable)) continue;
    storeFields.set(variable, storeTable.take(variable, sanitize(variable)));
  }
  const storeDtype = (variable: string): DataType => inference.storeTypes[variable] ?? options.defaults.float;
  const constantInitSource = new Map<string, ComponentBlock>();
  for (const block of writeBlocks) {
    const source = constantSourceOf(block, blocks);
    if (source) constantInitSource.set(block.id, source);
  }
  // 仅服务于常值初值写块的 Constant：不分配信号变量、不逐拍赋值（避免未使用变量）
  const constantInitSignals = new Set<string>();
  for (const source of constantInitSource.values()) constantInitSignals.add(`${source.id}:y`);
  const otherwiseUsedSignals = new Set<string>();
  for (const block of blocks) {
    if (block.type === 'SignalWrite' && constantInitSource.has(block.id)) continue;
    for (const port of block.inputPorts) {
      const signal = block.inputs[port];
      if (signal) otherwiseUsedSignals.add(signal);
    }
  }
  for (const output of graph.outputs) otherwiseUsedSignals.add(output.source);
  for (const label of graph.labelConstraints) otherwiseUsedSignals.add(label.signal);
  const elidedConstantSignals = new Set<string>();
  for (const signal of constantInitSignals) {
    if (!otherwiseUsedSignals.has(signal)) elidedConstantSignals.add(signal);
  }

  const signalTable = new NameTable('sig_');
  const signalVars = new Map<string, string>();
  const signalDecls: { signal: string; varName: string; type: DataType }[] = [];
  for (const block of blocks) {
    if (block.type === 'UnitDelay' || block.type === 'SignalWrite' || block.type === 'SignalRead') continue;
    if (block.type === 'Constant' && elidedConstantSignals.has(`${block.id}:y`)) continue;
    for (const port of block.outputPorts) {
      const signal = `${block.id}:${port}`;
      const type = inference.signalTypes.get(signal) ?? options.defaults.float;
      const varName = signalTable.take(signal, `sig_${sanitize(block.id)}_${sanitize(port)}`);
      signalVars.set(signal, varName);
      signalDecls.push({ signal, varName, type });
    }
  }

  const ctx: EmitCtx = {
    graph,
    inference,
    schedule,
    defaults: options.defaults,
    infoByBlock,
    signalVars,
    stateFields,
    inFields,
    outFields,
    storeFields,
    helpers: new Map(),
    guardActiveVars,
    guardOutFields,
    holdBySignal,
  };

  /** 原始信号表达式（不经保持寄存器替换，供使能判据与保持寄存器更新使用） */
  const rawSignalExpr = (signal: string): string => {
    if (signal.startsWith('store:')) {
      const variable = signal.slice('store:'.length);
      const field = storeFields.get(variable);
      if (field) return `g_signal_store.${field}`;
      const type = inference.signalTypes.get(signal) ?? options.defaults.float;
      return zeroLiteral(type);
    }
    if (signal.startsWith('in:')) {
      const field = inFields.get(signal.slice(3)) ?? sanitize(signal.slice(3));
      return `in->${field}`;
    }
    const parsed = blockOfSignal(signal);
    if (!parsed) return '0';
    const block = blocks.find((b) => b.id === parsed.blockId);
    if (block?.type === 'UnitDelay') {
      const field = stateFields.get(block.id) ?? `x_${sanitize(block.id)}`;
      return `state->${field}`;
    }
    return signalVars.get(signal) ?? '0';
  };

  const signalExpr = (signal: string): string => holdBySignal.get(signal) ?? rawSignalExpr(signal);

  // 转换辅助函数收集（按首次使用 order 排序去重）
  const convertCalls = new Map<string, { name: string; from: DataType; to: DataType }>();
  for (const block of blocks) {
    if (block.type !== 'Convert') continue;
    const from = inference.convertInputTypes[block.id] ?? options.defaults.float;
    const to = inference.signalTypes.get(`${block.id}:y`) ?? options.defaults.float;
    const key = `${from}->${to}`;
    if (!convertCalls.has(key)) {
      convertCalls.set(key, { name: `conv_${from}_${to}`, from, to });
    }
  }

  const blockStatements: ComponentBlockStatement[] = [];

  // 按需包含 <stdint.h>：仅当类型/转换辅助/循环/位运算表达式引用定宽整数时发射
  const emittedTypes: DataType[] = [
    ...Object.values(inference.inputTypes),
    ...Object.values(inference.outputTypes),
    ...Object.values(inference.stateTypes),
    ...Object.values(inference.convertInputTypes),
    ...Object.values(inference.storeTypes),
    ...Object.values(inference.guardOutputTypes ?? {}),
    ...Object.values(inference.enableTypes ?? {}),
    ...inference.signalTypes.values(),
    ...parameterNames.map((paramName) => parameters[paramName]!.type),
    ...Object.values(inference.compute).flatMap((info) => [
      ...Object.values(info.inputTypes),
      ...Object.values(info.outputTypes),
      ...Object.values(info.localTypes),
      ...Object.values(info.loopIndexTypes),
      ...info.exprTypes.values(),
    ]),
  ];
  const needsStdint = convertCalls.size > 0 ||
    emittedTypes.some((type) => /\b(?:u?int(?:8|16|32|64)_t)\b/.test(C_TYPE[type])) ||
    schedule.order.some((block) => block.type === 'Compute' && (
      (block.statements ?? []).some((st) => st.kind === 'for_loop') ||
      statementsUseBitwise(block.statements ?? [])
    ));

  // ---------------- header ----------------
  const headerLines: string[] = [];
  headerLines.push(`/* Generated by component C99 codegen; target: ${graph.targetId}; DO NOT EDIT. */`);
  headerLines.push(`/* partition: discrete | definition: ${graph.targetDefId} */`);
  headerLines.push(`#ifndef ${guard}`);
  headerLines.push(`#define ${guard}`);
  headerLines.push('');
  headerLines.push('#include <stdbool.h>');
  if (needsStdint) headerLines.push('#include <stdint.h>');
  headerLines.push('#include <math.h>');
  headerLines.push('');
  if (graph.inputs.length === 0) {
    headerLines.push('typedef struct {');
    headerLines.push('  bool _reserved;');
    headerLines.push('} In;');
  } else {
    headerLines.push('typedef struct {');
    for (const input of graph.inputs) {
      const type = inference.inputTypes[input.name] ?? options.defaults.float;
      headerLines.push(`  ${C_TYPE[type]} ${inFields.get(input.name)}; /* ${sanitize(input.name)} */`);
    }
    headerLines.push('} In;');
  }
  headerLines.push('');
  headerLines.push('typedef struct {');
  for (const output of graph.outputs) {
    const type = inference.outputTypes[output.name] ?? options.defaults.float;
    headerLines.push(`  ${C_TYPE[type]} ${outFields.get(output.name)}; /* ${sanitize(output.name)} */`);
  }
  headerLines.push('} Out;');
  headerLines.push('');
  headerLines.push('typedef struct {');
  if (schedule.states.length === 0 && !schedule.multiRate && guards.length === 0) {
    headerLines.push('  unsigned char _reserved;');
  }
  for (const state of schedule.states) {
    const type = inference.stateTypes[state.id] ?? options.defaults.float;
    const rate = schedule.rates[state.id];
    headerLines.push(
      `  ${C_TYPE[type]} ${stateFields.get(state.id)}; /* UnitDelay ${sanitize(state.id)}${rate ? ` | k=${rate.k}` : ''} */`,
    );
  }
  if (guards.length > 0) {
    headerLines.push('  /* 使能守卫活动位与保持寄存器（§3.0） */');
    for (const decl of guards) {
      const id = guardIdent(decl.instanceId);
      headerLines.push(`  bool ${id}_active;`);
      headerLines.push(`  bool ${id}_prev_active;`);
      for (const out of decl.outportSignals) {
        const key = `${decl.instanceId}:${out.name}`;
        const field = guardOutFields.get(key)!;
        const type = inference.guardOutputTypes?.[key] ?? options.defaults.float;
        headerLines.push(`  ${C_TYPE[type]} ${field}; /* guard out ${sanitize(out.name)} */`);
      }
    }
  }
  if (schedule.multiRate) {
    headerLines.push(`  unsigned int n; /* multi-rate counter: base period, wrap at ${schedule.lcm} */`);
  }
  headerLines.push('} State;');
  headerLines.push('');
  headerLines.push('void init(State *state);');
  headerLines.push('void step(State *state, const In *in, Out *out);');
  headerLines.push('');
  headerLines.push(`#endif /* ${guard} */`);
  const header = `${headerLines.join('\n')}\n`;

  // ---------------- source ----------------
  const src: string[] = [];
  src.push(`#include "${name}.h"`);
  src.push('');
  if (parameterNames.length > 0) {
    src.push('typedef struct {');
    for (const paramName of parameterNames) {
      const param = parameters[paramName]!;
      src.push(`  ${C_TYPE[param.type]} ${parameterField(paramName)}; /* 全局参数 ${sanitize(paramName)} */`);
    }
    src.push('} ModelParams;');
    src.push('static const ModelParams model_params = {');
    for (const paramName of parameterNames) {
      const param = parameters[paramName]!;
      src.push(`  .${parameterField(paramName)} = ${formatLiteral(param.value, param.type)},`);
    }
    src.push('};');
    src.push('');
  }
  if (storeFields.size > 0) {
    src.push('typedef struct {');
    for (const [variable, field] of storeFields) {
      src.push(`  ${C_TYPE[storeDtype(variable)]} ${field}; /* Signal Write ${sanitize(variable)} */`);
    }
    src.push('} SignalStore;');
    src.push('static SignalStore g_signal_store = {0};');
    src.push('');
  }
  for (const helper of convertCalls.values()) {
    src.push(...emitConvertHelper(helper.from, helper.to, helper.name));
    src.push('');
  }

  // init
  src.push('void init(State *state) {');
  src.push('  (void)state;');
  if (parameterNames.length > 0) src.push('  (void)model_params;');
  if (schedule.states.length === 0 && !schedule.multiRate && guards.length === 0) {
    src.push('  /* 无 1/z 状态与计数器 */');
  }
  for (const state of schedule.states) {
    const type = inference.stateTypes[state.id] ?? options.defaults.float;
    const rawX0 = state.params.x0;
    let x0 = rawX0 === undefined ? 0 : typeof rawX0 === 'number' ? rawX0 : Number(rawX0);
    if (!Number.isFinite(x0) || !valueFits(x0, type)) x0 = 0;
    const field = stateFields.get(state.id)!;
    const ref = state.paramRefs?.x0;
    const initExpr = ref ? castTo(type, paramExpr(ref)) : formatLiteral(x0, type);
    src.push(`  state->${field} = ${initExpr}; /* ${sanitize(state.id)} */`);
  }
  if (guards.length > 0) {
    src.push('  /* ---- 使能守卫活动位（初值 false）与保持寄存器初值 ---- */');
    for (const decl of guards) {
      const id = guardIdent(decl.instanceId);
      src.push(`  state->${id}_active = false;`);
      src.push(`  state->${id}_prev_active = false;`);
      for (const out of decl.outportSignals) {
        const key = `${decl.instanceId}:${out.name}`;
        const field = guardOutFields.get(key)!;
        const type = inference.guardOutputTypes?.[key] ?? options.defaults.float;
        src.push(`  state->${field} = ${formatLiteral(out.initialOutput, type)}; /* ${sanitize(out.name)} */`);
      }
    }
  }
  if (schedule.multiRate) src.push('  state->n = 0u;');
  if (writeBlocks.length > 0) {
    src.push('  /* ---- 信号变量初值（Signal Write） ---- */');
    for (const block of writeBlocks) {
      const variable = writeName(block);
      const field = storeFields.get(variable);
      if (!field) continue;
      const dtype = storeDtype(variable);
      const constSource = constantInitSource.get(block.id);
      let initExpr: string;
      if (constSource) {
        // 常值源充当初值（x0 忽略）；来自全局参数时读参数结构体字段
        const ref = constSource.paramRefs?.value;
        if (ref) {
          initExpr = castTo(dtype, paramExpr(ref));
        } else {
          const raw = constSource.params.value;
          const value = typeof raw === 'number' ? raw : Number(raw);
          initExpr = formatLiteral(Number.isFinite(value) && valueFits(value, dtype) ? value : 0, dtype);
        }
      } else {
        const ref = block.paramRefs?.x0;
        if (ref) {
          initExpr = castTo(dtype, paramExpr(ref));
        } else {
          const raw = block.params.x0;
          let x0 = raw === undefined ? 0 : typeof raw === 'number' ? raw : Number(raw);
          if (!Number.isFinite(x0) || !valueFits(x0, dtype)) x0 = 0;
          initExpr = formatLiteral(x0, dtype);
        }
      }
      src.push(`  g_signal_store.${field} = ${initExpr}; /* ${sanitize(variable)} */`);
    }
  }
  src.push('}');
  src.push('');

  // step
  src.push('void step(State *state, const In *in, Out *out) {');
  src.push('  (void)state; (void)in; (void)out;');
  src.push('  /* ---- 局部信号与临时变量（全部静态分配、零初始化） ---- */');
  for (const decl of signalDecls) {
    src.push(`  ${C_TYPE[decl.type]} ${decl.varName} = ${zeroLiteral(decl.type)};`);
  }
  const localDecls: string[] = [];
  for (const block of schedule.order) {
    if (block.type !== 'Compute') continue;
    const info = computeInfoOf(ctx, block.id);
    const localNames = [...new Set([...Object.keys(info.localTypes), ...Object.keys(info.loopIndexTypes)])].sort();
    for (const local of localNames) {
      const type = info.localTypes[local] ?? info.loopIndexTypes[local] ?? options.defaults.int;
      const varName = `loc_${sanitize(block.id)}_${sanitize(local)}`;
      localDecls.push(`  ${C_TYPE[type]} ${varName} = ${zeroLiteral(type)};`);
    }
  }
  src.push(...localDecls);
  src.push('');

  // 守卫活动位求值（外层到内层）与激活重置
  if (guards.length > 0) {
    src.push('  /* ---- 使能判据（外层到内层，active = parent_active && (enable > 0)） ---- */');
    for (const decl of guards) {
      const activeVar = guardActiveVars.get(decl.guard)!;
      const parentVar = decl.parentGuard
        ? guardActiveVars.get(decl.parentGuard) ??
          guardIdent(decl.parentGuard.split('\u0000').pop() ?? '')
        : undefined;
      const enableExpr = rawSignalExpr(decl.enableSignal);
      src.push(`  bool ${activeVar} = ${parentVar ? `(${parentVar}) && ` : ''}((${enableExpr}) > 0);`);
    }
    src.push('');
    src.push('  /* ---- 激活重置（statesWhenEnabling = reset） ---- */');
    for (const decl of guards) {
      if (decl.statesWhenEnabling !== 'reset') continue;
      const activeVar = guardActiveVars.get(decl.guard)!;
      const id = guardIdent(decl.instanceId);
      const lines: string[] = [];
      for (const state of schedule.states) {
        const stateGuard = state.guard ?? inferGuardKeyFromId(state.id, guards);
        if (stateGuard !== decl.guard) continue;
        const type = inference.stateTypes[state.id] ?? options.defaults.float;
        const rawX0 = state.params.x0;
        let x0 = rawX0 === undefined ? 0 : typeof rawX0 === 'number' ? rawX0 : Number(rawX0);
        if (!Number.isFinite(x0) || !valueFits(x0, type)) x0 = 0;
        const field = stateFields.get(state.id)!;
        const ref = state.paramRefs?.x0;
        const initExpr = ref ? castTo(type, paramExpr(ref)) : formatLiteral(x0, type);
        lines.push(`    state->${field} = ${initExpr}; /* ${sanitize(state.id)} */`);
      }
      if (lines.length === 0) continue;
      src.push(`  if (${activeVar} && !state->${id}_prev_active) {`);
      src.push(...lines);
      src.push('  }');
    }
    src.push('');
  }
  src.push('  /* ---- 组合块（拓扑序，每拍求值） ---- */');
  for (const block of schedule.order) {
    if (block.type === 'Constant' && elidedConstantSignals.has(`${block.id}:y`)) continue;
    const statements: string[] = [];
    if (block.type === 'Constant') {
      const type = inference.signalTypes.get(`${block.id}:y`) ?? options.defaults.float;
      const varName = signalVars.get(`${block.id}:y`) ?? 'sig_const';
      const ref = block.paramRefs?.value;
      if (ref) {
        statements.push(`${varName} = ${paramExpr(ref)};`);
      } else {
        const raw = block.params.value;
        const value = typeof raw === 'number' ? raw : Number(raw);
        statements.push(`${varName} = ${formatLiteral(Number.isFinite(value) ? value : 0, type)};`);
      }
    } else if (block.type === 'TypeSpec') {
      const source = block.inputs.u ? signalExpr(block.inputs.u) : '0';
      const varName = signalVars.get(`${block.id}:y`) ?? 'sig_typespec';
      statements.push(`${varName} = ${castTo(inference.signalTypes.get(`${block.id}:y`) ?? options.defaults.float, source)};`);
    } else if (block.type === 'Convert') {
      const from = inference.convertInputTypes[block.id] ?? options.defaults.float;
      const to = inference.signalTypes.get(`${block.id}:y`) ?? options.defaults.float;
      const helper = convertCalls.get(`${from}->${to}`)!;
      const source = block.inputs.u ? signalExpr(block.inputs.u) : `${zeroLiteral(from)}`;
      const varName = signalVars.get(`${block.id}:y`) ?? 'sig_convert';
      statements.push(`${varName} = ${helper.name}(${source});`);
    } else if (block.type === 'Compute') {
      const info = computeInfoOf(ctx, block.id);
      const env: ExprEnv = {
        inputs: {},
        locals: new Map(),
        loops: new Map(),
      };
      for (const port of block.inputPorts) {
        const signal = block.inputs[port];
        env.inputs[port] = signal ? signalExpr(signal) : '0';
      }
      const localNames = [...new Set([...Object.keys(info.localTypes), ...Object.keys(info.loopIndexTypes)])].sort();
      for (const local of localNames) {
        const varName = `loc_${sanitize(block.id)}_${sanitize(local)}`;
        if (info.loopIndexTypes[local] !== undefined) env.loops.set(local, varName);
        else env.locals.set(local, varName);
      }
      const outputVar: Record<string, string> = {};
      for (const port of block.outputPorts) {
        const v = signalVars.get(`${block.id}:${port}`);
        if (v) outputVar[port] = v;
      }
      const bodyLines: string[] = [];
      emitStatements(block.statements ?? [], env, info, ctx, outputVar, '  ', bodyLines);
      statements.push(...bodyLines.map((line) => line.trimStart()));
    }
    src.push(`  /* block: ${sanitize(block.id)} (${block.type}) */`);
    const blockGuard = guardVarOf(guardActiveVars, block.guard ?? inferGuardKeyFromId(block.id, guards));
    if (blockGuard) {
      src.push(`  if (${blockGuard}) {`);
      for (const st of statements) src.push(`    ${st}`);
      src.push('  }');
    } else {
      for (const st of statements) src.push(`  ${st}`);
    }
    blockStatements.push({ blockId: block.id, statements });
  }
  src.push('');
  src.push('  /* ---- 1/z 次态（在任何状态写回之前求值） ---- */');
  const nextDecls: { field: string; nextName: string; type: DataType; value: string }[] = [];
  for (const state of schedule.states) {
    const type = inference.stateTypes[state.id] ?? options.defaults.float;
    const field = stateFields.get(state.id)!;
    const nextName = `next_${field}`;
    const rawSource = state.inputs.u ? signalExpr(state.inputs.u) : '0';
    const value = castTo(type, rawSource);
    nextDecls.push({ field, nextName, type, value });
    src.push(`  ${C_TYPE[type]} ${nextName} = ${value}; /* ${sanitize(state.id)} */`);
  }
  src.push('');
  src.push('  /* ---- 1/z 写回（按采样倍率门控） ---- */');
  for (const decl of nextDecls) {
    const state = schedule.states.find((s) => stateFields.get(s.id) === decl.field)!;
    const rate = schedule.rates[state.id];
    const k = rate?.k ?? 1;
    let writeLine: string;
    if (schedule.multiRate && k > 1) {
      writeLine = `  if ((state->n % ${k}u) == 0u) { state->${decl.field} = ${decl.nextName}; }`;
    } else {
      writeLine = `  state->${decl.field} = ${decl.nextName};`;
    }
    const stateGuard = guardVarOf(
      guardActiveVars,
      state.guard ?? inferGuardKeyFromId(state.id, guards),
    );
    if (stateGuard) {
      src.push(`  if (${stateGuard}) { ${writeLine.trim()} }`);
    } else {
      src.push(writeLine);
    }
  }
  if (guards.length > 0) {
    src.push('');
    src.push('  /* ---- 守卫输出保持寄存器（held 保持；reset 回到 initialOutput） ---- */');
    for (const decl of guards) {
      if (decl.outportSignals.length === 0) continue;
      const activeVar = guardActiveVars.get(decl.guard)!;
      const id = guardIdent(decl.instanceId);
      for (const out of decl.outportSignals) {
        const key = `${decl.instanceId}:${out.name}`;
        const field = guardOutFields.get(key)!;
        const type = inference.guardOutputTypes?.[key] ?? options.defaults.float;
        const expr = castTo(type, rawSignalExpr(out.signal));
        src.push(`  if (${activeVar}) { state->${field} = ${expr}; }`);
        if (decl.disabledOutput === 'reset') {
          const local = `${id}_out_${sanitize(out.name)}`;
          src.push(
            `  else { ${C_TYPE[type]} ${local} = ${formatLiteral(out.initialOutput, type)}; state->${field} = ${local}; }`,
          );
        }
      }
    }
  }
  src.push('');
  src.push('  /* ---- 输出端口 ---- */');
  for (const output of graph.outputs) {
    const field = outFields.get(output.name)!;
    const expr = castTo(
      inference.outputTypes[output.name] ?? options.defaults.float,
      signalExpr(output.source),
    );
    src.push(`  out->${field} = ${expr};`);
  }
  if (schedule.multiRate) {
    src.push('');
    src.push(`  /* ---- 多速率计数：基础 tick 计数，每 ${schedule.lcm} 拍回零 ---- */`);
    src.push('  state->n = state->n + 1u;');
    src.push(`  if (state->n >= ${schedule.lcm}u) { state->n = 0u; }`);
  }
  const runtimeWrites = writeBlocks.filter((block) => !constantInitSource.has(block.id));
  if (runtimeWrites.length > 0) {
    src.push('');
    src.push('  /* ---- 信号变量写回（先读后写：先基于旧值求全部次值，再统一提交） ---- */');
    const pending: { blockId: string; field: string; temp: string; tempStmt: string; commitStmt: string }[] = [];
    for (const block of runtimeWrites) {
      const variable = writeName(block);
      const field = storeFields.get(variable);
      if (!field) continue;
      const dtype = storeDtype(variable);
      const source = block.inputs.u ? signalExpr(block.inputs.u) : zeroLiteral(dtype);
      const temp = `next_store_${field}`;
      const tempStmt = `const ${C_TYPE[dtype]} ${temp} = ${castTo(dtype, source)};`;
      const commitStmt = `g_signal_store.${field} = ${temp};`;
      pending.push({ blockId: block.id, field, temp, tempStmt, commitStmt });
    }
    for (const item of pending) src.push(`  ${item.tempStmt}`);
    for (const item of pending) src.push(`  ${item.commitStmt}`);
    for (const item of pending) {
      blockStatements.push({ blockId: item.blockId, statements: [item.tempStmt, item.commitStmt] });
    }
  }
  if (guards.length > 0) {
    src.push('');
    src.push('  /* ---- 守卫活动位步末提交 ---- */');
    for (const decl of guards) {
      const id = guardIdent(decl.instanceId);
      const activeVar = guardActiveVars.get(decl.guard)!;
      src.push(`  state->${id}_prev_active = ${activeVar};`);
      src.push(`  state->${id}_active = ${activeVar};`);
    }
  }
  src.push('}');
  const source = `${src.join('\n')}\n`;
  const code = `${header}\n${source.replace(`#include "${name}.h"\n`, '')}`;

  const report: ComponentCodegenReport = {
    targetId: graph.targetId,
    definitionId: graph.targetDefId,
    partition: 'discrete',
    entryPoints: ['init', 'step'],
    generatedFiles: [`${name}.h`, `${name}.c`],
    multiRate: schedule.multiRate,
    basePeriod: schedule.basePeriod,
    lcm: schedule.lcm,
    rates: schedule.rates,
    inputTypes: { ...inference.inputTypes },
    outputTypes: { ...inference.outputTypes },
    stateTypes: { ...inference.stateTypes },
    parameters: Object.fromEntries(parameterNames.map((paramName) => [paramName, parameters[paramName]!.type])),
    signalStores: Object.fromEntries(writeBlocks.map((block) => [writeName(block), storeDtype(writeName(block))])),
    warnings: graph.warnings.map((w) => w.code),
    blockStatements: blockStatements.sort((a, b) => (a.blockId < b.blockId ? -1 : 1)),
  };
  return {
    header,
    source,
    code,
    files: [
      { name: `${name}.h`, content: header },
      { name: `${name}.c`, content: source },
    ],
    report,
  };
}

/**
 * 生成代码静态不变式：无动态内存、无递归、无 goto。
 * 文件级 static 仅允许两处白名单：全局参数只读结构体 `model_params` 与
 * Signal Write 变量存储结构体 `g_signal_store`；其余 static 一律拒绝。
 */
export function checkComponentInvariants(code: string): string[] {
  const issues: string[] = [];
  if (/\b(malloc|calloc|realloc|free)\s*\(/.test(code)) issues.push('禁用动态内存函数');
  if (/\bgoto\b/.test(code)) issues.push('禁用 goto');
  const allowedStatics: readonly RegExp[] = [
    /^static\s+const\s+ModelParams\s+model_params\b/,
    /^static\s+SignalStore\s+g_signal_store\b/,
  ];
  const staticNonInline = code
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        /^static\b/.test(line) &&
        !/^static\s+inline\b/.test(line) &&
        !allowedStatics.some((pattern) => pattern.test(line)),
    );
  if (staticNonInline.length > 0) issues.push(`禁用文件级静态变量/函数：${staticNonInline[0]}`);
  return issues;
}

export type { ComponentGraph, IRStatement };

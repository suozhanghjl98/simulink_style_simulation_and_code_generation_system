/**
 * T15 等价性 harness 公共类型。
 *
 * 只依赖 T00 冻结契约；不导入同波次其它卡的实现。
 * 术语：seq = 步序号（= ModelState.n），slot = ComputePlan 槽位下标，
 * signal = 输出信号名 / 状态信号名（首个不一致定位信息的三要素）。
 */
import type {
  ComputePlan,
  EvalInputs,
  ExecutablePlan,
  RateGroup,
} from '@ode/contracts';

/** 归一化的速率组（与 c99.ts normalizeGroups 的 k 升序 + mask = 1u << index 口径一致） */
export interface HarnessRateGroup {
  period: string;
  k: number;
  /** mask 位序，排序后的下标 */
  bit: number;
  tasks: readonly string[];
}

/** 单个用例：fixture + 输入向量序列 */
export interface EquivalenceCase {
  id: string;
  title: string;
  plan: ComputePlan;
  executable: ExecutablePlan;
  /** 每步一组输入向量；长度即推进步数 */
  inputVectors: readonly EvalInputs[];
  h: number;
  /** 期望的代码报告警告（W_DYNAMIC_FLOW 等） */
  expectedWarnings?: readonly string[];
}

/** 一侧在单个 seq 上记录的可比观测值 */
export interface TraceStep {
  seq: number;
  /** 输出信号名 → 值 */
  outputs: Readonly<Record<string, number>>;
  /** 1/z 离散状态（按 stateLayout.discrete 的 index） */
  x_d: readonly number[];
  /** ZOH 锁存值（按 stateLayout.zoh 的 index） */
  zoh: readonly number[];
  /** 求值时槽位向量，仅定位用 */
  slots?: readonly number[];
}

export interface ExecutionTrace {
  side: 'interpreter' | 'generated-c';
  steps: readonly TraceStep[];
  /** 生成代码侧为语句序列解释执行，或主机 C 可执行文件 */
  backend: 'statement-interpreter' | 'compiled-driver';
}

/** 首个不一致的定位信息 */
export interface Mismatch {
  seq: number;
  /** 槽位下标或状态索引；输出信号时为 undefined */
  slot?: number;
  /** 信号名（输出名 / x_d[i] / zoh[i] / v[i]） */
  signal: string;
  category: 'output' | 'state' | 'slots';
  interpreterValue: number;
  generatedValue: number;
  interpreterBits: string;
  generatedBits: string;
  message: string;
}

export interface ComparisonResult {
  equal: boolean;
  comparedSteps: number;
  /** 逐位比对的值对数量（输出 + 状态 + 槽位） */
  comparedValues: number;
  firstMismatch?: Mismatch;
}

/** 生成代码静态结构与语句序列的证据 */
export interface StatementEvidence {
  staticArraySize: number;
  declaredArraySize: number;
  blockIdSequence: readonly string[];
  expectedBlockIdSequence: readonly string[];
  nodeStatements: readonly { blockId: string; nodeId: string; text: string; line: number }[];
  /** 由 FunctionSpec.codegenTemplate 重算的语句文本与生成代码逐条一致 */
  templateMatches: readonly { nodeId: string; expected: string; found: boolean }[];
  invariantIssues: readonly string[];
  orderIssues: readonly string[];
  warnings: readonly string[];
  entryPoints: readonly string[];
}

export interface CompilerProbe {
  cmd: string;
  kind: 'gnu' | 'msvc';
  version: string;
}

export type CompileStatus = 'ok' | 'skip' | 'error';

export interface CompileResult {
  status: CompileStatus;
  compiler?: CompilerProbe;
  /** 探测过的编译器命令 */
  probed: readonly string[];
  /** 严格数值口径的编译参数（-ffp-contract=off、禁 fast-math） */
  flags: readonly string[];
  reason: string;
  sharedLibrary?: string;
  driver?: string;
  workDir?: string;
}

/** 单用例的完整结果 */
export interface EquivalenceResult {
  caseId: string;
  compiler: CompileResult;
  interpreter: ExecutionTrace;
  generated: ExecutionTrace;
  comparison: ComparisonResult;
  evidence: StatementEvidence;
}

/** 从冻结契约派生速率组（k 升序、去重、bit = 下标） */
export function harnessRateGroups(
  plan: ComputePlan,
  executable: ExecutablePlan,
): HarnessRateGroup[] {
  const raw: readonly RateGroup[] =
    plan.rateGroups && plan.rateGroups.length > 0
      ? plan.rateGroups
      : (executable.tick?.rateGroups ?? executable.tickTable?.rateGroups ?? []);
  const groups = raw.length > 0 ? [...raw] : [{ period: plan.period || 'T_min', k: 1 }];
  groups.sort((a, b) => a.k - b.k || a.period.localeCompare(b.period));
  const seen = new Set<number>();
  const result: HarnessRateGroup[] = [];
  for (const group of groups) {
    if (!Number.isInteger(group.k) || group.k < 1 || seen.has(group.k)) continue;
    seen.add(group.k);
    result.push({
      period: group.period,
      k: group.k,
      bit: result.length,
      tasks: group.tasks ?? [],
    });
  }
  return result;
}

/** 语句/源/写回所属速率组的 bit（与 c99.ts groupIndex 同口径） */
export function groupBit(
  groups: readonly HarnessRateGroup[],
  keys: { period?: string; id?: string; blockId?: string },
): number {
  if (groups.length === 0) return 0;
  if (keys.period) {
    const byPeriod = groups.find((group) => group.period === keys.period);
    if (byPeriod) return byPeriod.bit;
  }
  const ids = [keys.id, keys.blockId].filter((key): key is string => !!key);
  const byTask = groups.find((group) => ids.some((id) => group.tasks.includes(id)));
  return byTask ? byTask.bit : 0;
}

/** n mod k_i == 0 到期掩码（与生成代码 model_step 的 due 计算一致） */
export function dueMask(groups: readonly HarnessRateGroup[], n: number): number {
  let due = 0;
  for (const group of groups) {
    if (n % group.k === 0) due |= 1 << group.bit;
  }
  return due;
}

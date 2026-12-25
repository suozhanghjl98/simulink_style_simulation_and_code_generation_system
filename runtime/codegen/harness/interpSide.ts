/**
 * T15：解释执行侧驱动（T10 createInterpreter 的只读消费）。
 *
 * 与生成代码 model_step 的 due 掩码语义逐项对齐：
 *  1) 节拍开头 ZOH 锁存：到期组的 zoh-latch 源写入 stage 快照的 zoh（当拍可见）；
 *  2) 用「掩码后的 ComputePlan」（只保留到期组的 nodes 与 sinks）调用
 *     createInterpreter(...).step，固定顺序 boundary-latch → nodes → sinks → outputs；
 *  3) 1/z 写回在整张 DAG 之后，节拍内只读旧状态；
 *  4) 步序号 seq = n，每步 +1，与 s->n 一致。
 *
 * 掩码后的计划只在每步构造一次浅拷贝，不修改冻结 fixture。
 */
import type { ComputePlan, EvalInputs, StateLayoutEntry, StateSnapshot } from '@ode/contracts';
import { shapeSize } from '@ode/contracts';
import { createInterpreter } from '../../solver/interp';
import type { EquivalenceCase, ExecutionTrace, HarnessRateGroup, TraceStep } from './types';
import { dueMask, groupBit, harnessRateGroups } from './types';

/** 行主序展开扁平初值数组；不足补 0、超出截断 */
function initialSpanOf(raw: unknown, size: number): number[] {
  const flat: number[] = [];
  const push = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) push(child);
    } else if (typeof item === 'number') {
      flat.push(item);
    }
  };
  push(raw);
  const span = new Array<number>(Math.max(1, size));
  for (let k = 0; k < span.length; k += 1) span[k] = flat[k] ?? 0;
  return span;
}

/** 布局条目的标量元素数（size 优先，shape 兜底；缺省 1） */
function spanSizeOf(entry: { size?: number; shape?: string }): number {
  if (Number.isInteger(entry.size) && entry.size! > 0) return entry.size!;
  if (entry.shape && entry.shape !== 'scalar') {
    try {
      return shapeSize(entry.shape);
    } catch {
      return 1;
    }
  }
  return 1;
}

/** ZOH 锁存源的目标状态布局条目（与 c99.ts StateAllocator / interp.ts sourceBindings 对齐） */
export function zohStateEntry(
  testCase: EquivalenceCase,
  slot: number,
  id: string,
): StateLayoutEntry | undefined {
  const entries = testCase.executable.stateLayout?.zoh ?? [];
  return entries.find((entry) => entry.slot === slot) ?? entries.find((entry) => entry.id === id);
}

/** ZOH 锁存源的目标状态索引（与 c99.ts StateAllocator / interp.ts sourceBindings 对齐） */
export function zohStateIndex(testCase: EquivalenceCase, slot: number, id: string): number {
  const entry = zohStateEntry(testCase, slot, id);
  if (entry) return entry.index;
  const latches = (testCase.plan.sources ?? [])
    .filter((source) => source.kind === 'zoh-latch')
    .sort((a, b) => a.slot - b.slot);
  return latches.findIndex((source) => source.slot === slot);
}

/** 初始 stage 快照：来自 ExecutablePlan.initialValues 与紧凑状态布局 */
export function initialSnapshot(testCase: EquivalenceCase): StateSnapshot {
  const initial = testCase.executable.initialValues ?? {};
  const build = (entries: readonly StateLayoutEntry[]): number[] => {
    const values: number[] = [];
    for (const entry of entries) {
      const raw = initial[entry.id] ?? (entry.blockId !== undefined ? initial[entry.blockId] : undefined);
      const span = initialSpanOf(raw, spanSizeOf(entry));
      for (let k = 0; k < span.length; k += 1) values[entry.index + k] = span[k];
    }
    return values;
  };
  return {
    continuous: build(testCase.executable.stateLayout?.continuous ?? []),
    discrete: build(testCase.executable.stateLayout?.discrete ?? []),
    zoh: build(testCase.executable.stateLayout?.zoh ?? []),
  };
}

/** 掩码后的 ComputePlan：只保留到期组的 nodes / sinks（sources 与 outputs 原样） */
export function maskedPlan(
  testCase: EquivalenceCase,
  groups: readonly HarnessRateGroup[],
  due: number,
): ComputePlan {
  const active = (keys: { period?: string; id?: string; blockId?: string }): boolean =>
    (due & (1 << groupBit(groups, keys))) !== 0;
  return {
    ...testCase.plan,
    nodes: (testCase.plan.nodes ?? []).filter((node) =>
      active({ period: node.period, id: node.id, blockId: node.blockId })),
    sinks: (testCase.plan.sinks ?? []).filter((sink) =>
      active({ period: sink.period, id: sink.name, blockId: sink.blockId })),
  };
}

/** 采样边界锁存：到期组的 ZOH 输入写入 stage 快照（不修改原快照） */
export function latchZoh(
  snapshot: StateSnapshot,
  testCase: EquivalenceCase,
  groups: readonly HarnessRateGroup[],
  due: number,
  inputs: EvalInputs,
): StateSnapshot {
  const zoh = snapshot.zoh.slice();
  for (const source of testCase.plan.sources ?? []) {
    if (source.kind !== 'zoh-latch') continue;
    const bit = groupBit(groups, { period: source.period, id: source.id });
    if ((due & (1 << bit)) === 0) continue;
    const entry = zohStateEntry(testCase, source.slot, source.id);
    const index = entry?.index ?? zohStateIndex(testCase, source.slot, source.id);
    if (index < 0) continue;
    const field = (source.name ?? source.id).replace(/[^A-Za-z0-9_]/g, '_');
    const shape = testCase.plan.slotShapes?.[source.slot];
    const span = Math.max(spanSizeOf(entry ?? {}), shape !== undefined ? spanSizeOf({ shape }) : 1);
    const values = initialSpanOf(
      Array.isArray((inputs as Record<string, unknown>)[field])
        ? (inputs as Record<string, unknown>)[field]
        : Array.from({ length: span }, (_unused, k) =>
            inputs[`${field}[${k}]`] ?? inputs[`${field}_${k}`] ?? (k === 0 ? inputs[field] : 0),
          ),
      span,
    );
    for (let k = 0; k < span; k += 1) zoh[index + k] = values[k];
  }
  return { ...snapshot, zoh };
}

/** 由 ComputePlan + ExecutablePlan 解释执行，产出逐 seq 观测轨迹 */
export function runInterpreter(testCase: EquivalenceCase): ExecutionTrace {
  const groups = harnessRateGroups(testCase.plan, testCase.executable);
  let state = initialSnapshot(testCase);
  const steps: TraceStep[] = [];
  for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
    const inputs = testCase.inputVectors[seq];
    const due = dueMask(groups, seq);
    // 1) 采样边界锁存（节拍开头，当拍可见）
    state = latchZoh(state, testCase, groups, due, inputs);
    // 2) 掩码后的固定顺序：boundary-latch → nodes → sinks → outputs
    const interpreter = createInterpreter(maskedPlan(testCase, groups, due), {
      stateLayout: testCase.executable.stateLayout,
    });
    const step = interpreter.step(state, seq * testCase.h, inputs);
    state = step.state;
    steps.push({
      seq,
      outputs: { ...step.outputs },
      x_d: [...state.discrete],
      zoh: [...state.zoh],
      slots: [...step.slots],
    });
  }
  return { side: 'interpreter', backend: 'statement-interpreter', steps };
}

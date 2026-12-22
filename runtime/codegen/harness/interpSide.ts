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
import type { ComputePlan, EvalInputs, StateSnapshot } from '@ode/contracts';
import { createInterpreter } from '../../solver/interp';
import type { EquivalenceCase, ExecutionTrace, HarnessRateGroup, TraceStep } from './types';
import { dueMask, groupBit, harnessRateGroups } from './types';

/** ZOH 锁存源的目标状态索引（与 c99.ts StateAllocator / interp.ts sourceBindings 对齐） */
export function zohStateIndex(testCase: EquivalenceCase, slot: number, id: string): number {
  const entries = testCase.executable.stateLayout?.zoh ?? [];
  const bySlot = entries.find((entry) => entry.slot === slot);
  if (bySlot) return bySlot.index;
  const byId = entries.find((entry) => entry.id === id);
  if (byId) return byId.index;
  const latches = (testCase.plan.sources ?? [])
    .filter((source) => source.kind === 'zoh-latch')
    .sort((a, b) => a.slot - b.slot);
  return latches.findIndex((source) => source.slot === slot);
}

/** 初始 stage 快照：来自 ExecutablePlan.initialValues 与紧凑状态布局 */
export function initialSnapshot(testCase: EquivalenceCase): StateSnapshot {
  const initial = testCase.executable.initialValues ?? {};
  const build = (entries: readonly { id: string; index: number }[]): number[] => {
    const values: number[] = [];
    for (const entry of entries) values[entry.index] = initial[entry.id] ?? 0;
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
    const index = zohStateIndex(testCase, source.slot, source.id);
    if (index < 0) continue;
    const field = (source.name ?? source.id).replace(/[^A-Za-z0-9_]/g, '_');
    zoh[index] = inputs[field] ?? 0;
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
    const interpreter = createInterpreter(maskedPlan(testCase, groups, due));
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

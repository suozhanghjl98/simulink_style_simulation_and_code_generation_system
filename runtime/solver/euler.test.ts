/**
 * 多速率离散域向量探针与 ZOH 离散输入采样口径回归。
 *
 * 同一张图存在 T_min 快组与 2*T_min ZOH 慢组时，偶数步两组都到期，
 * 慢组在快组 sinks 写回之后求值；奇数步仅快组到期，求值发生在 sinks 写回之前。
 * 1) 向量离散状态探针必须每拍与同拍真实离散状态一致，不随「最后一个到期速率组」
 *    在拍前/拍后之间隔步抖动；标量历史路径与非状态离散探针口径保持不变。
 * 2) ZOH 输入链指向离散分区槽位（如 u.zoh_v2:y 实为 ud_v2_a:y）时，
 *    必须按离散槽位读同拍已就绪值，不得从 continuousSlots 读到 0。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseOdem } from '../../apps/web/src/projectFormat';
import { compile } from '../../packages/compiler/src/index';
import { compilerRegistry } from '../../packages/blockspecs/src/index';
import { createInterpreter } from './interp';
import { createEulerSolver } from './euler';

function solverOfDemo(path: string) {
  const parsed = parseOdem(readFileSync(path, 'utf8'));
  if (!parsed.ok) throw new Error(parsed.error);
  const compiled = compile(parsed.document.semantic, { cache: false, registry: compilerRegistry });
  expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
  const executable = compiled.executable!;
  const interp = createInterpreter(executable.discretePlan);
  const cont = createInterpreter(executable.continuousPlan);
  return {
    executable,
    solver: createEulerSolver(executable, {
      continuousEval: cont.eval,
      discreteEval: interp.eval,
    }),
  };
}

describe('多速率离散域向量探针与 ZOH 输入采样', () => {
  it('demo-vector-matrix.odem：向量离散状态探针逐拍等于同拍真实离散状态，无隔步重复', () => {
    const { executable, solver } = solverOfDemo('examples/demo-vector-matrix.odem');
    const entryOf = (blockId: string) => executable.stateLayout.discrete.find((e) => e.blockId === blockId)!;
    const ringInit = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ];
    const v2Init = [
      [1, 2],
      [3, 4],
      [5, 6],
    ];
    const steps: Array<ReturnType<typeof solver.step>> = [];
    const states: number[][] = [];
    for (let k = 0; k < 12; k += 1) {
      steps.push(solver.step());
      states.push(Array.from(solver.state.discrete));
    }
    for (let k = 0; k < steps.length; k += 1) {
      const spans = steps[k].probeSpans!;
      const state = states[k];
      for (const [probeId, blockId] of [
        ['obs_ring_a', 'ud_ring_a'],
        ['obs_ring_b', 'ud_ring_b'],
        ['obs_ring_c', 'ud_ring_c'],
        ['obs_const', 'ud_const'],
        ['obs_mat_a', 'ud_mat_a'],
        ['obs_v2_a', 'ud_v2_a'],
      ] as const) {
        const entry = entryOf(blockId);
        const expected = Array.from(state.slice(entry.index, entry.index + (entry.size ?? 1)));
        expect(spans[probeId], `${probeId}@${k}`).toEqual(expected);
        expect(steps[k].probes[probeId], `${probeId}[0]@${k}`).toBe(expected[0]);
      }
      // 3 级 vec[3] 环形逐拍移一位，与真实状态同步
      const shift = k % 3;
      expect(spans.obs_ring_a).toEqual(ringInit[(2 - shift + 3) % 3]);
      expect(spans.obs_ring_b).toEqual(ringInit[(3 - shift + 3) % 3]);
      expect(spans.obs_ring_c).toEqual(ringInit[(4 - shift + 3) % 3]);
      // 标量离散状态探针保持原口径
      expect(steps[k].probes.obs_s).toBe(0.5);
      // ZOH 从离散状态 ud_v2_a:y 锁存：每 2 拍更新一次，区间内两元素恒定
      const latchTick = Math.floor(k / 2);
      expect(spans.obs_zoh_v2).toEqual(v2Init[(2 + latchTick) % 3]);
    }
  });
});

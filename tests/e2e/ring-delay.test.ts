/**
 * T24 / 1.1 口径 9、1.4.7「1/z 环形串联」。
 * 链路：T23 unitdelay-ring 夹具 → compile → interp/Euler → Frame；
 * 并接 T15 ring-delay 等价性用例做解释执行与生成代码逐位比对（单脉冲）。
 */
import { describe, expect, it } from 'vitest';
import { bits, compiled, fixture, solverOf } from './support';
import { createInterpreter, INTERP_EXECUTION_ORDER } from '../../runtime/solver/interp';
import { runEquivalenceCase } from '../../runtime/codegen/equivalence';
import { findEquivalenceCase } from '../../runtime/codegen/harness/fixtures';

describe('T24-A09 环形 1/z 无同拍穿透（口径 9）', () => {
  it('T24-A09 每拍只移一位、N=3 拍回起点、无同拍穿透，写回在整张 DAG 之后', () => {
    const c = compiled(fixture('unitdelay-ring'));
    expect(c.computePlan.sinks.map((s) => s.kind)).toEqual(['unitdelay', 'unitdelay', 'unitdelay']);
    expect(c.executable.stateLayout.discrete).toHaveLength(3);
    const interp = createInterpreter(c.computePlan);
    const step = interp.step(
      { continuous: [], discrete: [1, 0, 0], zoh: [] },
      0,
      {},
    );
    expect(step.phases).toEqual([...INTERP_EXECUTION_ORDER]);
    const solver = solverOf(c);
    expect(Array.from(solver.snapshot.discrete)).toEqual([1, 0, 0]);
    const states: number[][] = [];
    const outputs: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const s = solver.step();
      states.push(Array.from(solver.snapshot.discrete));
      outputs.push(s.outputs.y);
      expect(s.trace.filter((e) => e.kind === 'sinks')).toHaveLength(3);
      expect(s.trace.indexOf(s.trace.find((e) => e.kind === 'sinks')!))
        .toBeLessThan(s.trace.findIndex((e) => e.kind === 'outputs'));
    }
    expect(states).toEqual([
      [0, 1, 0], // 同拍穿透会出现 [1,1,0] 之类
      [0, 0, 1],
      [1, 0, 0], // N=3 拍回到起点
      [0, 1, 0],
    ]);
    expect(outputs).toEqual([1, 0, 0, 1]);
    expect(bits(solverOf(compiled(fixture('unitdelay-ring'))).run(4).map((s) => s.outputs.y)))
      .toBe(bits(outputs));
  });

  it('T24-C07 注入单脉冲后解释执行与生成代码逐位一致、N 拍回起点', () => {
    const testCase = findEquivalenceCase('ring-delay')!;
    const result = runEquivalenceCase(testCase);
    expect(result.comparison.equal).toBe(true);
    let state = [1, 2, 3];
    for (let seq = 0; seq < testCase.inputVectors.length; seq += 1) {
      const seed = testCase.inputVectors[seq].seed;
      const expected = [state[2] + seed, state[0], state[1]];
      for (const trace of [result.interpreter, result.generated]) {
        const s = trace.steps[seq];
        expect(s.outputs.y1).toBe(state[0]);
        expect(s.outputs.y2).toBe(state[1]);
        expect(s.outputs.y3).toBe(expected[0]);
        expect([...s.x_d]).toEqual(expected);
      }
      state = expected;
      if (seq === 0) expect(testCase.inputVectors[seq].seed).not.toBe(0);
    }
    expect(bits(result.interpreter.steps.map((s) => s.outputs.y1)))
      .not.toBe(''); // 两侧不是平凡零解
  });
});

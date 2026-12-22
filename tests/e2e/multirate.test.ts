/**
 * T24 / 1.1 口径 7、1.4.7「多周期与 gcd 传播」。
 * 链路：T23 夹具 → T09 compile（T05 inferRates）→ T11 Euler 的 dueGroups 实测。
 */
import { describe, expect, it } from 'vitest';
import { bits, compileSemantic, compiled, fixture, solverOf, withStep } from './support';

describe('T24-A07 多周期 gcd、整数倍与 default 推断（口径 7）', () => {
  it('T24-A07 T_min / 2T_min / 3T_min 的 gcd 结果周期、到期顺序与重复运行逐位一致', () => {
    const f = fixture('multi-rate-gcd');
    const c = compiled(f);
    expect(c.executable.tick).toMatchObject({ h: 0.01, T_min: 0.01, k_min: 1 });
    expect(c.computePlan.rateGroups).toEqual([
      { period: 'T_min', k: 1, m: 1, tasks: ['c1', 'd1', 'd4'] },
      { period: '2*T_min', k: 2, m: 2, tasks: ['d2'] },
      { period: '3*T_min', k: 3, m: 3, tasks: ['d3'] },
    ]);
    expect(c.computePlan.sources.map((s) => s.period)).toEqual([
      'T_min', '2*T_min', '3*T_min', 'T_min',
    ]);
    const solver = solverOf(c);
    const due: number[][] = [];
    const outputs: number[] = [];
    for (let n = 0; n < 7; n += 1) {
      const step = solver.step();
      due.push(step.dueGroups.map((g) => g.k));
      outputs.push(step.outputs.y);
      // 到期组按 k 从小到大执行
      expect(step.trace.filter((e) => e.kind === 'group-eval').map((e) => e.k))
        .toEqual([...step.dueGroups.map((g) => g.k)].sort((a, b) => a - b));
    }
    expect(due).toEqual([[1, 2, 3], [1], [1, 2], [1, 3], [1, 2], [1], [1, 2, 3]]);
    expect(bits(solverOf(compiled(f)).run(7).map((s) => s.outputs.y))).toBe(bits(outputs));
  });

  it('T24-C06 default 推断、改 h 后 k_min 重算且非整数倍周期报 E_RATE', () => {
    const f = fixture('zoh-unitdelay-hybrid');
    const base = compiled(f);
    // ZOH 显式 ts=0.02，UnitDelay ts='default' 取输入分析周期 T_min=0.02
    expect(base.executable.tick).toMatchObject({ h: 0.01, T_min: 0.02, k_min: 2 });
    expect(base.computePlan.rateGroups.map((g) => g.k)).toEqual([2]);
    // h 减半 → k_min=4，rateGroups 同步重算
    const half = withStep(f, 0.005);
    expect(half.executable.tick).toMatchObject({ h: 0.005, T_min: 0.02, k_min: 4 });
    expect(half.computePlan.rateGroups.map((g) => g.k)).toEqual([4]);
    // 非整数倍周期：编译期阻断并定位
    for (const [caseId, h] of [['multi-rate-invalid', undefined], ['zoh-unitdelay-hybrid', 0.007]] as const) {
      const g = fixture(caseId);
      const result = h === undefined
        ? compileSemantic(g.document.semantic as never, g)
        : compileSemantic(
            { ...g.document.semantic, config: { ...g.document.semantic.config, solver: { ...g.document.semantic.config.solver, h } } } as never,
            g,
          );
      expect(result.ok, caseId).toBe(false);
      const error = result.diagnostics.find((d) => d.code === 'E_RATE');
      expect(error, caseId).toBeDefined();
      expect(error!.path.startsWith('/')).toBe(true);
      expect(error!.origin?.blockId).toBeDefined();
    }
  });
});

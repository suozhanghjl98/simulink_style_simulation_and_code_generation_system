/**
 * T24 / 1.1 口径 4、1.4.7「组合环」「离散分区引用连续状态」。
 * 断言编译期阻断诊断码 + JSON Pointer path + origin 可定位；被拒夹具不校验 golden 哈希。
 */
import { describe, expect, it } from 'vitest';
import { FIXTURES, compileFixture, fixture } from './support';

function rejected(caseId: string, code: string) {
  const f = fixture(caseId);
  const result = compileFixture(f);
  expect(result.ok, `${caseId}: ${JSON.stringify(result.diagnostics)}`).toBe(false);
  expect(result.computePlan, caseId).toBeUndefined();
  expect(result.executable, caseId).toBeUndefined();
  expect(f.goldenApplicable, caseId).toBe(false);
  expect(f.golden.computePlanHash, caseId).toBe('<pending>');
  expect(f.golden.executablePlanHash, caseId).toBe('<pending>');
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  expect(errors.map((d) => d.code), caseId).toContain(code);
  expect(errors.every((d) => typeof d.path === 'string' && d.path.startsWith('/')), caseId).toBe(true);
  expect(errors.every((d) => d.origin !== undefined), caseId).toBe(true);
  return errors;
}

describe('T24-A04 组合环报错并定位（口径 4）', () => {
  it('T24-A04 不经状态元件的组合环在编译期报 E_LOOP_NO_STATE，无隐式代数环求解', () => {
    const errors = rejected('combinational-loop', 'E_LOOP_NO_STATE');
    const target = errors.find((d) => d.code === 'E_LOOP_NO_STATE')!;
    expect(target.origin).toBeDefined();
    expect(target.path.length).toBeGreaterThan(1);
    expect(target.message.length).toBeGreaterThan(0);
  });

  it('T24-C08 全部被拒夹具的诊断码与 golden 占位口径一致', () => {
    const rejectedFixtures = FIXTURES.filter((f) => f.goldenApplicable === false);
    expect(rejectedFixtures.length).toBeGreaterThanOrEqual(5);
    for (const f of rejectedFixtures) {
      const result = compileFixture(f);
      expect(result.ok, f.caseId).toBe(false);
      const codes = [...new Set(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code))].sort();
      expect(codes, f.caseId).toEqual([...f.expectedDiagnostics].sort());
      expect(f.golden.computePlanHash, f.caseId).toBe('<pending>');
    }
    // 5 类冻结错误码全覆盖
    expect(new Set(FIXTURES.flatMap((f) => f.expectedDiagnostics))).toEqual(
      new Set(['E_LOOP_NO_STATE', 'E_DISCRETE_SRC', 'E_GOTO_TAG', 'E_COMPUTE_STATE', 'E_RATE']),
    );
  });

  it('T24-C09 离散分区引用连续状态报 E_DISCRETE_SRC 且定位到块/端口', () => {
    const errors = rejected('discrete-references-continuous', 'E_DISCRETE_SRC');
    const target = errors.find((d) => d.code === 'E_DISCRETE_SRC')!;
    expect(JSON.stringify(target.origin)).toMatch(/blockId|port|signal/);
    expect(target.origin).toMatchObject({ blockId: 'i1', port: 'y', partition: 'discrete' });
    expect(target.path).toBe('/graph/E/e2/from');
    expect(target.message).toContain('Integrator');
  });
});

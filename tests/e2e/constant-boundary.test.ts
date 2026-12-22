/**
 * T24 / 1.1 口径 10「Compute 函数体内只允许编译器常量」。
 * 链路：T23 夹具 → T09 compile（T04 边界）→ T13 generateC99（ModelIn 只含可调输入源）。
 */
import { describe, expect, it } from 'vitest';
import { compiled, compileFixture, fixture } from './support';
import { generateC99 } from '../../runtime/codegen/c99';
import { modelInFields } from '../../runtime/codegen/harness/compiler';

describe('T24-A10 编译器常量边界（口径 10）', () => {
  it('T24-A10 可调量未声明为输入端口报 E_COMPUTE_STATE 且可定位到函数体字符区间', () => {
    const f = fixture('compute-state-error');
    expect(f.goldenApplicable).toBe(false);
    expect(f.golden.computePlanHash).toBe('<pending>');
    const result = compileFixture(f);
    expect(result.ok).toBe(false);
    const error = result.diagnostics.find((d) => d.code === 'E_COMPUTE_STATE');
    expect(error).toBeDefined();
    expect(error!.path).toContain('/params/body');
    expect(error!.origin?.blockId).toBeDefined();
    expect(error!.offset!.end).toBeGreaterThan(error!.offset!.start);
  });

  it('T24-A10 编译器常量内联、可调量只出现在 ModelIn，set_param 只作用于 inputSources', () => {
    const c = compiled(fixture('integrator-compute-feedback'));
    expect(c.executable.inputSources.ref).toMatchObject({ tunable: true, defaultValue: 1 });
    expect(c.computePlan.constants).toEqual({ kp: 2, bias: 0.1 });
    expect(c.computePlan.sources.filter((s) => s.kind === 'input').map((s) => s.id)).toEqual(['ref']);
    const gen = generateC99(c.computePlan, c.executable);
    const fields = modelInFields(gen.header);
    expect(fields).toContain('ref');
    expect(fields).not.toContain('kp');
    expect(fields).not.toContain('bias');
    expect(gen.code).not.toContain('malloc');
  });
});

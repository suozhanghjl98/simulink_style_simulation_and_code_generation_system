/**
 * T24 / 1.1 口径 3、1.4.7「Goto-From 与直接连线对照」。
 * Goto/From 已进入默认注册表；历史 alias-extended 夹具与默认注册表产出等价。
 */
import { describe, expect, it } from 'vitest';
import { hashCanonicalJson } from '@ode/contracts';
import { bits, compiled, compileFixture, fixture, registryOf, solverOf } from './support';
import { compilerRegistry } from '../../packages/blockspecs/src/index';
import { compilerPipeline, normalizeSemantic } from '../../packages/compiler/src/index';
import { validate } from '../../packages/compiler/src/validate';

const HEX64 = /^[0-9a-f]{64}$/;

describe('T24-A03 Goto-From 与直接连线等价（口径 3）', () => {
  it('T24-A03 展平后 ComputePlan / ExecutablePlan / 诊断逐字段相同，求解轨迹逐位一致', () => {
    const a = fixture('goto-from-vs-direct');
    const b = fixture('goto-from-direct-wired');
    expect(a.registry).toBe('alias-extended');
    expect(b.registry).toBeUndefined();
    const ca = compiled(a);
    const cb = compiled(b);
    expect(ca.computePlan).toEqual(cb.computePlan);
    expect(ca.executable).toEqual(cb.executable);
    expect(ca.result.plans).toEqual(cb.result.plans);
    expect(ca.result.diagnostics).toEqual(cb.result.diagnostics);
    expect(hashCanonicalJson(ca.computePlan)).toBe(hashCanonicalJson(cb.computePlan));
    expect(hashCanonicalJson(ca.executable)).toBe(hashCanonicalJson(cb.executable));
    expect(a.goldenApplicable).toBe(true);
    expect(a.golden.computePlanHash).toMatch(HEX64);
    expect(hashCanonicalJson(ca.computePlan)).toBe(a.golden.computePlanHash);

    const run = (c: ReturnType<typeof compiled>): number[] => {
      const solver = solverOf(c);
      return solver.run(8).map((s) => s.outputs.y);
    };
    expect(bits(run(ca))).toBe(bits(run(cb)));
    expect(run(ca)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('T24-C04 flatten 展平后逐字段相同、gotoTags 恒空，E_GOTO_TAG 可定位', () => {
    const a = fixture('goto-from-vs-direct');
    const b = fixture('goto-from-direct-wired');
    const fa = compilerPipeline.flatten(normalizeSemantic(a.document.semantic));
    const fb = compilerPipeline.flatten(normalizeSemantic(b.document.semantic));
    expect(fa.ok && fb.ok).toBe(true);
    expect(fa.flattened?.gotoTags).toEqual({});
    expect(fa.flattened).toEqual(fb.flattened);
    // 扩展注册表是 Goto/From 能被 validate 接受的前置，默认注册表报 E_BLOCK_TYPE
    expect(validate(a.document.semantic, registryOf(a).blocks).ok).toBe(true);
    // 默认注册表已内置 Goto/From：直接连线对照模型与 alias-extended 夹具均通过 validate
    expect(validate(a.document.semantic, compilerRegistry.blocks).ok).toBe(true);
    expect(validate(b.document.semantic, compilerRegistry.blocks).ok).toBe(true);

    const bad = fixture('goto-tag-error');
    expect(bad.goldenApplicable).toBe(false);
    expect(bad.golden.computePlanHash).toBe('<pending>');
    const result = compileFixture(bad);
    expect(result.ok).toBe(false);
    const errors = result.diagnostics.filter((d) => d.code === 'E_GOTO_TAG');
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every((d) => typeof d.path === 'string' && d.path.length > 0)).toBe(true);
    expect(errors.every((d) => d.origin !== undefined)).toBe(true);
  });
});

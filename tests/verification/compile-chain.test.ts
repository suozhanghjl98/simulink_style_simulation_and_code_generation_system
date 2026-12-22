/**
 * T26 第 1/2 组：真实 compile 产物 + createValidator 字段级校验、view 无关；
 * Goto/From 与等价直接连线模型逐字段等价（扩展注册表口径，与编排层裁决一致）。
 */
import { describe, expect, it } from 'vitest';
import {
  createValidator,
  formatViolations,
  hashCanonicalJson,
  semanticCacheKey,
  semanticHash,
  type CompilationResult,
} from '@ode/contracts';
import {
  compile,
  compilerPipeline,
  normalizeSemantic,
} from '../../packages/compiler/src/index';
import {
  baseSemantic,
  directSemantic,
  document,
  extendedRegistry,
  gotoFromSemantic,
  samplePeriodSemantic,
} from './models';

const pure = (semantic: Parameters<typeof compile>[0], registry = extendedRegistry): CompilationResult =>
  compile(semantic, { cache: false, registry });

describe('T26-G1 compile 产物 → createValidator 字段级校验', () => {
  it('G1.1 compile(semantic) 产出 ComputePlan/ExecutablePlan 且通过冻结 Schema 字段级校验', () => {
    const r = pure(baseSemantic());
    expect(r.ok).toBe(true);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.computePlan).toBeDefined();
    expect(r.executable).toBeDefined();
    expect(r.computePlan).toBe(r.plans?.discrete);
    expect(r.executable?.discretePlan).toBe(r.computePlan);

    const cp = createValidator('ComputePlan')(r.computePlan);
    const ep = createValidator('ExecutablePlan')(r.executable);
    expect(formatViolations(cp)).toEqual([]);
    expect(formatViolations(ep)).toEqual([]);
    expect(cp.valid).toBe(true);
    expect(ep.valid).toBe(true);
    // 字段级：嵌套两份分区也必须满足 ComputePlan 契约
    for (const plan of [r.executable!.continuousPlan, r.executable!.discretePlan]) {
      expect(formatViolations(createValidator('ComputePlan')(plan))).toEqual([]);
    }
  });

  it('G1.2 同一语义两份不同 view / 删除 view 产物哈希相同', () => {
    const docA = document(baseSemantic(), {
      nodes: [{ id: 'c1', x: 10, y: 20, w: 64, h: 48, style: 'compute' }],
    });
    const docB = document(baseSemantic(), {
      nodes: [{ id: 'c1', x: 900, y: 700, w: 200, h: 120, style: 'alt' }],
      annotations: [{ text: 'different view' }],
    });
    const docC = document(baseSemantic());
    expect(semanticHash(docA)).toBe(semanticHash(docB));
    expect(semanticHash(docA)).toBe(semanticHash(docC));
    expect(semanticCacheKey(docA)).toBe(semanticCacheKey(docC));

    const a = pure(docA.semantic);
    const b = pure(docB.semantic);
    const c = pure(docC.semantic);
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    expect([a.semanticHash, b.semanticHash, c.semanticHash]).toEqual([
      a.semanticHash, a.semanticHash, a.semanticHash,
    ]);
    expect(hashCanonicalJson(a.computePlan)).toBe(hashCanonicalJson(b.computePlan));
    expect(hashCanonicalJson(a.computePlan)).toBe(hashCanonicalJson(c.computePlan));
    expect(hashCanonicalJson(a.executable)).toBe(hashCanonicalJson(c.executable));
    expect(a.cacheKey).toBe(c.cacheKey);
  });

  it('G1.3 周期字段口径：params.ts 可编译，params.samplePeriod 被 params Schema 拒绝', () => {
    const ok = pure(directSemantic());
    expect(ok.ok).toBe(true);
    expect(directSemantic().blocks[1].params).toHaveProperty('ts');

    const bad = pure(samplePeriodSemantic());
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === 'E_PARAM' && d.path.endsWith('/params/samplePeriod'))).toBe(true);
  });
});

describe('T26-G2 Goto/From 与等价直接连线模型编译产物逐字段相同', () => {
  it('G2.1 展平后 gotoTags 恒 {} 且 FlattenedModel 逐字段相同', () => {
    const direct = compilerPipeline.flatten(normalizeSemantic(directSemantic()));
    const goto = compilerPipeline.flatten(normalizeSemantic(gotoFromSemantic()));
    expect(goto.ok).toBe(true);
    expect(goto.flattened?.gotoTags).toEqual({});
    expect(goto.flattened).toEqual(direct.flattened);
    expect(goto.flattened?.blockOrder).toEqual(['c1', 'd1']);
  });

  it('G2.2 扩展注册表下两份编译产物 ComputePlan/ExecutablePlan 逐字段相同', () => {
    const direct = pure(directSemantic());
    const goto = pure(gotoFromSemantic());
    expect(direct.ok).toBe(true);
    expect(goto.ok).toBe(true);
    expect(goto.computePlan).toEqual(direct.computePlan);
    expect(goto.executable).toEqual(direct.executable);
    expect(goto.plans).toEqual(direct.plans);
    expect(goto.diagnostics).toEqual(direct.diagnostics);
    expect(hashCanonicalJson(goto.computePlan)).toBe(hashCanonicalJson(direct.computePlan));
    expect(hashCanonicalJson(goto.executable)).toBe(hashCanonicalJson(direct.executable));
  });
});

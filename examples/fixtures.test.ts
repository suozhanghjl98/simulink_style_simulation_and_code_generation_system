/**
 * T23 示例模型与测试夹具自检。
 *
 * 唯一数据源：`packages/contracts/fixtures/*.json`（10 组模型 + 对照/反例夹具）。
 * golden 由 T09 `compile(semantic)` 结果按 `fixtures.md` §4 口径回填：
 *   semanticHash = semanticHash(document.semantic)
 *   computePlanHash = hashCanonicalJson(compile(...).computePlan)
 *   executablePlanHash = hashCanonicalJson(compile(...).executable)
 * 本测试双向校验：夹具 golden 与重新编译结果相等，且重复编译 / 缓存命中不改产物。
 *
 * 注册表口径：默认四类块用 `compilerRegistry`；含 Goto/From 的夹具按冻结的
 * `CompileOptions.registry` 注入含 alias 规格的扩展注册表（fixture.registry 标记）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BlockSpec, CompilerRegistry, ModelDocument, Semantic } from '@ode/contracts';
import {
  COMPILER_VERSION,
  DIAGNOSTIC_CODES,
  compilerCacheKey,
  formatViolations,
  hashCanonicalJson,
  semanticHash,
  validateComputePlan,
  validateExecutablePlan,
  validateModelDocument,
} from '@ode/contracts';
import { compile, createCompilationCache } from '../packages/compiler/src/index';
import { validate } from '../packages/compiler/src/validate';
import { flatten } from '../packages/compiler/src/flatten';
import { compilerRegistry, createBlockRegistry } from '../packages/blockspecs/src/index';

const ROOT = process.cwd();
const FIXTURE_DIR = join(ROOT, 'packages', 'contracts', 'fixtures');

interface FixtureGolden {
  semanticHash: string;
  computePlanHash: string;
  executablePlanHash: string;
  compilerVersion: string;
  acceptanceIds: string[];
}

interface Fixture {
  caseId: string;
  description?: string;
  document: ModelDocument;
  expectedDiagnostics: string[];
  expectedWarnings?: string[];
  registry?: 'alias-extended';
  goldenApplicable: boolean;
  golden: FixtureGolden;
}

const aliasSpec = (id: string, inPort: string, outPort: string): BlockSpec => ({
  id,
  kind: 'alias',
  ports: [
    { name: inPort, direction: 'in', type: 'real' },
    { name: outPort, direction: 'out', type: 'real' },
  ],
  params: {
    type: 'object',
    properties: { tag: { type: 'string', minLength: 1 } },
    required: ['tag'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  codegen: { enabled: false },
});

/** 与生成夹具时一致的扩展注册表：四类块 + 两个连接别名规格 */
const aliasRegistry: CompilerRegistry = {
  blocks: createBlockRegistry([
    ...compilerRegistry.blocks.list(),
    aliasSpec('Goto', 'u', 'y'),
    aliasSpec('From', 'y', 'y'),
  ]),
  functions: compilerRegistry.functions,
};

function loadFixtures(): Fixture[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as Fixture);
}

const fixtures = loadFixtures();
const byId = new Map(fixtures.map((f) => [f.caseId, f]));
const registryOf = (f: Fixture): CompilerRegistry =>
  f.registry === 'alias-extended' ? aliasRegistry : compilerRegistry;
const compileFixture = (f: Fixture) => compile(f.document.semantic as Semantic, {
  cache: false, registry: registryOf(f),
});
const HEX64 = /^[0-9a-f]{64}$/;

describe('T23 夹具顶层格式与 Schema 校验', () => {
  it('10 组模型全部落盘，caseId 与文件名一致，且都含 semantic', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    for (const name of readdirSync(FIXTURE_DIR).filter((n) => n.endsWith('.json'))) {
      const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as Fixture;
      expect(fixture.caseId, name).toBe(name.replace(/\.json$/, ''));
      expect(fixture.document.semantic, name).toBeDefined();
      expect(fixture.golden, name).toBeDefined();
      expect(fixture.golden.acceptanceIds.length, name).toBeGreaterThan(0);
    }
    for (const id of [
      'second-order-ode', 'integrator-compute-feedback', 'zoh-unitdelay-hybrid',
      'goto-from-vs-direct', 'multi-rate-gcd', 'unitdelay-ring', 'combinational-loop',
      'discrete-references-continuous', 'static-flow-expand', 'two-views-a',
    ]) {
      expect(byId.has(id), id).toBe(true);
    }
  });

  it('至少一组夹具缺 view，且 view 只承载显示数据', () => {
    const headless = fixtures.filter((f) => f.document.view === undefined);
    expect(headless.length).toBeGreaterThan(0);
    expect(headless.map((f) => f.caseId)).toContain('goto-from-direct-wired');
    for (const f of fixtures.filter((x) => x.document.view !== undefined)) {
      const view = f.document.view as Record<string, unknown>;
      expect(Object.keys(view).every((k) => ['nodes', 'edges', 'annotations'].includes(k))).toBe(true);
    }
  });

  it.each(fixtures.map((f) => [f.caseId, f] as const))('%s 通过 validateModelDocument 与 validate', (_id, f) => {
    const report = validateModelDocument(f.document);
    expect(formatViolations(report), f.caseId).toEqual([]);
    const v = validate(f.document.semantic as Semantic, registryOf(f).blocks);
    expect(v.diagnostics, f.caseId).toEqual([]);
    expect(v.ok, f.caseId).toBe(true);
  });

  it('期望诊断码均在冻结常量表内，golden 版本为 COMPILER_VERSION', () => {
    const frozen = new Set<string>(Object.values(DIAGNOSTIC_CODES));
    for (const f of fixtures) {
      for (const code of [...f.expectedDiagnostics, ...(f.expectedWarnings ?? [])]) {
        expect(frozen.has(code), `${f.caseId}: ${code}`).toBe(true);
      }
      expect(f.golden.compilerVersion, f.caseId).toBe(COMPILER_VERSION);
      expect(f.golden.semanticHash, f.caseId).toMatch(HEX64);
    }
  });
});

describe('T23 golden 哈希：由 compile 结果回填并双向一致', () => {
  it.each(fixtures.map((f) => [f.caseId, f] as const))('%s 编译结果与 golden 一致', (_id, f) => {
    const result = compileFixture(f);
    const rejected = f.expectedDiagnostics.length > 0;
    expect(result.ok, f.caseId).toBe(!rejected);
    expect(result.semanticHash, f.caseId).toBe(f.golden.semanticHash);
    expect(semanticHash(f.document.semantic), f.caseId).toBe(f.golden.semanticHash);
    // semanticHash 绝不读取 view
    expect(semanticHash(f.document), f.caseId).toBe(f.golden.semanticHash);
    expect(result.cacheKey, f.caseId).toBe(compilerCacheKey(f.golden.semanticHash, COMPILER_VERSION));

    const errorCodes = [...new Set(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code))].sort();
    expect(errorCodes, `${f.caseId}: ${JSON.stringify(result.diagnostics)}`).toEqual([...f.expectedDiagnostics].sort());
    if (rejected) {
      expect(result.computePlan, f.caseId).toBeUndefined();
      expect(result.executable, f.caseId).toBeUndefined();
      expect(f.goldenApplicable, f.caseId).toBe(false);
      expect(f.golden.computePlanHash, f.caseId).toBe('<pending>');
      expect(f.golden.executablePlanHash, f.caseId).toBe('<pending>');
      const errors = result.diagnostics.filter((d) => d.severity === 'error');
      expect(errors.every((d) => typeof d.path === 'string' && d.path.length > 0), f.caseId).toBe(true);
      expect(errors.every((d) => d.origin !== undefined), f.caseId).toBe(true);
      return;
    }

    expect(f.goldenApplicable, f.caseId).toBe(true);
    expect(f.golden.computePlanHash, f.caseId).toMatch(HEX64);
    expect(f.golden.executablePlanHash, f.caseId).toMatch(HEX64);
    expect(hashCanonicalJson(result.computePlan), f.caseId).toBe(f.golden.computePlanHash);
    expect(hashCanonicalJson(result.executable), f.caseId).toBe(f.golden.executablePlanHash);
    expect(result.computePlan, f.caseId).toBe(result.plans?.discrete);
    expect(formatViolations(validateComputePlan(result.computePlan)), f.caseId).toEqual([]);
    expect(formatViolations(validateExecutablePlan(result.executable)), f.caseId).toEqual([]);

    const warningCodes = [...new Set(result.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code))].sort();
    expect(warningCodes, f.caseId).toEqual([...(f.expectedWarnings ?? [])].sort());
    if (f.expectedWarnings) {
      for (const code of f.expectedWarnings) expect(result.computePlan?.flow.warnings, f.caseId).toContain(code);
    } else {
      expect(result.computePlan?.flow.warnings, f.caseId).toEqual([]);
    }
    // 反向：重复编译与缓存命中都不得改变产物
    expect(hashCanonicalJson(compileFixture(f).computePlan), f.caseId).toBe(f.golden.computePlanHash);
    const cache = createCompilationCache();
    const first = compile(f.document.semantic as Semantic, { registry: registryOf(f), cache });
    const second = compile(f.document.semantic as Semantic, { registry: registryOf(f), cache });
    expect(second.fromCache, f.caseId).toBe(true);
    expect(hashCanonicalJson(second.computePlan), f.caseId).toBe(hashCanonicalJson(first.computePlan));
    expect(hashCanonicalJson(second.executable), f.caseId).toBe(f.golden.executablePlanHash);
  });
});

describe('T23 等价性与验收口径', () => {
  it('Goto-From 与直接连线展平后 ComputePlan 完全一致', () => {
    const a = byId.get('goto-from-vs-direct')!;
    const b = byId.get('goto-from-direct-wired')!;
    expect(a.golden.computePlanHash).toBe(b.golden.computePlanHash);
    expect(a.golden.executablePlanHash).toBe(b.golden.executablePlanHash);
    const fa = flatten(validate(a.document.semantic as Semantic, aliasRegistry.blocks).normalized!);
    const fb = flatten(validate(b.document.semantic as Semantic, compilerRegistry.blocks).normalized!);
    expect(fa.ok && fb.ok).toBe(true);
    expect(fa.flattened).toEqual(fb.flattened);
    expect(fa.flattened?.gotoTags).toEqual({});
    for (const edge of fa.flattened?.edges ?? []) {
      expect(edge.from).toHaveProperty('id');
      expect(edge.to).toHaveProperty('port');
    }
    expect(compileFixture(a).computePlan).toEqual(compileFixture(b).computePlan);
  });

  it('两份不同 view 与删除 view 的语义哈希 / 产物哈希相同', () => {
    const ids = ['two-views-a', 'two-views-b', 'two-views-headless'];
    const group = ids.map((id) => byId.get(id)!);
    expect(group[0]!.document.view).not.toEqual(group[1]!.document.view);
    expect(group[2]!.document.view).toBeUndefined();
    for (const f of group) {
      expect(f.golden.semanticHash).toBe(group[0]!.golden.semanticHash);
      expect(f.golden.computePlanHash).toBe(group[0]!.golden.computePlanHash);
      expect(f.golden.executablePlanHash).toBe(group[0]!.golden.executablePlanHash);
      expect(hashCanonicalJson(compileFixture(f).computePlan)).toBe(group[0]!.golden.computePlanHash);
    }
  });

  it('可静态展开流程无告警；不可静态展开流程只发 W_DYNAMIC_FLOW', () => {
    expect(compileFixture(byId.get('static-flow-expand')!).diagnostics).toEqual([]);
    const dynamic = compileFixture(byId.get('dynamic-flow-expand')!);
    expect(dynamic.ok).toBe(true);
    expect(dynamic.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODES.W_DYNAMIC_FLOW).length).toBeGreaterThan(0);
    expect(dynamic.computePlan?.flow.warnings).toContain(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW);
  });

  it('阻断诊断覆盖全部五类冻结错误码', () => {
    const codes = new Set(fixtures.flatMap((f) => f.expectedDiagnostics));
    expect([...codes].sort()).toEqual([
      DIAGNOSTIC_CODES.E_COMPUTE_STATE,
      DIAGNOSTIC_CODES.E_DISCRETE_SRC,
      DIAGNOSTIC_CODES.E_GOTO_TAG,
      DIAGNOSTIC_CODES.E_LOOP_NO_STATE,
      DIAGNOSTIC_CODES.E_RATE,
    ].sort());
  });
});

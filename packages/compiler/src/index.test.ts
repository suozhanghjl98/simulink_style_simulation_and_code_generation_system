/**
 * T09：编译器总装与缓存单测。
 *
 * 夹具为自建 `Semantic`（T23 稍后回填正式夹具），覆盖：
 *  - 示例编译成功、golden ComputePlan 哈希可复现、Schema 字段级校验
 *  - 缓存键 = semanticHash + COMPILER_VERSION；命中不改变产物
 *  - 同一语义两份不同 view / 删除 view 产物哈希相同；headless 可调用
 *  - 组合环与 E_RATE 阻断且诊断可定位；W_DYNAMIC_FLOW 只告警
 */
import { describe, expect, it } from 'vitest';
import type {
  ModelDocument,
  Semantic,
} from '@ode/contracts';
import {
  COMPILER_VERSION,
  DIAGNOSTIC_CODES,
  compilerCacheKey,
  hashCanonicalJson,
  semanticCacheKey,
} from '@ode/contracts';
import { validateComputePlan } from '@ode/contracts';
import {
  compile,
  compilerPipeline,
  createCompilationCache,
  defaultCompilationCache,
  semanticHash,
} from './index';

/* ------------------------------ 自建 semantic 夹具 ------------------------------ */

function baseSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'let t = add(u, const.k); let y = mul(t, 2); return y;', inputs: ['u'], outputs: ['y'] },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: {
      inputs: [{ name: 'ref', type: 'real', default: 1, tunable: true }],
      constants: { k: 2 },
      outputs: [{ name: 'y' }],
    },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 },
      probes: [{ id: 'p1', signal: 'l1', name: 'feedback' }],
    },
    outputs: [{ name: 'y' }],
  };
}

function document(view?: ModelDocument['view']): ModelDocument {
  const doc: ModelDocument = {
    schemaVersion: '0.2',
    id: 'mdl_t09',
    name: 't09-base',
    semantic: baseSemantic(),
  };
  if (view !== undefined) doc.view = view;
  return doc;
}

/** 只含两个 Compute 的无状态反馈环：C1 组合环 */
function combinationalLoop(): Semantic {
  return {
    blocks: [
      { id: 'a1', type: 'Compute', params: { body: 'return add(u, 1);', inputs: ['u'], outputs: ['y'] } },
      { id: 'a2', type: 'Compute', params: { body: 'return mul(u, 2);', inputs: ['u'], outputs: ['y'] } },
    ],
    lines: [
      { id: 'x0', from: { block: 'a1', port: 'y' }, to: { block: 'a2', port: 'u' } },
      { id: 'x1', from: { block: 'a2', port: 'y' }, to: { block: 'a1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
  };
}

/** ts 非 h 整数倍 / T_min 整数倍：E_RATE */
function badRate(): Semantic {
  const s = baseSemantic();
  const d = s.blocks.find((b) => b.id === 'd1')!;
  d.params = { ts: 0.025, x0: 0.5 };
  return s;
}

/** 上界依赖输入端口的通用 for：W_DYNAMIC_FLOW */
function dynamicFlow(): Semantic {
  const s = baseSemantic();
  const c = s.blocks.find((b) => b.id === 'c1')!;
  c.params = {
    body: 'for (let i = 0; i < u; i++) { let t = add(u, 1); let s = mul(t, 2); } return 0;',
    inputs: ['u'],
    outputs: ['y'],
  };
  return s;
}

const productHash = (value: unknown): string => hashCanonicalJson(value);

/* --------------------------------- 用例 --------------------------------- */

describe('T09 compile：十步串联与 golden ComputePlan', () => {
  it('示例夹具编译成功，产出可复现的 golden ComputePlan 与 ExecutablePlan 哈希', () => {
    defaultCompilationCache.clear();
    const result = compile(baseSemantic(), { cache: false });
    expect(result.ok).toBe(true);
    expect(result.fromCache).toBe(false);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(result.computePlan).toBe(result.plans?.discrete);
    expect(result.computePlan?.partition).toBe('discrete');
    expect(result.executable?.discretePlan).toBe(result.computePlan);
    expect(validateComputePlan(result.computePlan!).valid).toBe(true);

    // 可复现哈希（T23 回填夹具时以此为基线）
    const computePlanHash = productHash(result.computePlan);
    const executablePlanHash = productHash(result.executable);
    expect(computePlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(executablePlanHash).toMatch(/^[0-9a-f]{64}$/);
    // golden 基线（T23 回填正式夹具时可复用此口径）
    expect({
      semanticHash: result.semanticHash,
      computePlanHash,
      executablePlanHash,
      compilerVersion: COMPILER_VERSION,
    }).toEqual({
      semanticHash: 'ed1a71929a5313d213b3864b71f8c4b9f7acc8f23e32e003ad268cb63ba015be',
      computePlanHash: '686aea401b5d304a62c38a6db67f150e4151227c9b3c1dff571fd4dc885157c3',
      executablePlanHash: '9d0be11e27a0988c7e9eece234736868bac0cd1f2af0867ba1c8aed321364568',
      compilerVersion: '1.0.0-stage1',
    });
    expect(compile(baseSemantic(), { cache: false }).computePlan).toEqual(result.computePlan);
    expect(productHash(compile(baseSemantic(), { cache: false }).executable)).toBe(executablePlanHash);
    expect(semanticHash(baseSemantic())).toBe(result.semanticHash);
    expect(result.cacheKey).toBe(compilerCacheKey(result.semanticHash!, COMPILER_VERSION));
    expect(result.cacheKey).toBe(`${result.semanticHash}:${COMPILER_VERSION}`);
  });

  it('阶段签名总表按 1.4.2 顺序覆盖 W1 全部阶段', () => {
    expect(Object.keys(compilerPipeline)).toEqual([
      'validate', 'flatten', 'elaborateBody', 'inferRates',
      'buildGraph', 'optimize', 'makePlan', 'compile',
    ]);
    expect(compilerPipeline.compile).toBeInstanceOf(Function);
  });

  it('不做数值积分：产物不含运行时注入的 eval，且不读取时钟/全局状态', () => {
    const result = compile(baseSemantic(), { cache: false });
    expect(result.computePlan?.eval).toBeUndefined();
    expect(result.executable?.tick.n).toBe(0);
    expect(result.executable?.solverConfig.h).toBe(0.01);
    expect(result.executable?.inputSources.ref).toBeDefined();
    expect(result.executable?.probes.length).toBeGreaterThan(0);
  });
});

describe('T09 缓存', () => {
  it('命中直接返回 ComputePlan / ExecutablePlan 且产物哈希不变', () => {
    const cache = createCompilationCache();
    const first = compile(baseSemantic(), { cache });
    const hash = semanticHash(baseSemantic());
    const key = compilerCacheKey(hash, COMPILER_VERSION);
    expect(cache.has(key)).toBe(true);
    expect(first.cacheKey).toBe(key);
    expect(first.fromCache).toBe(false);

    const second = compile(baseSemantic(), { cache });
    expect(second.fromCache).toBe(true);
    expect(second.cacheKey).toBe(key);
    expect(second.computePlan).toEqual(first.computePlan);
    expect(second.executable).toEqual(first.executable);
    expect(productHash(second.computePlan)).toBe(productHash(first.computePlan));
    expect(productHash(second.executable)).toBe(productHash(first.executable));
    expect(second.diagnostics).toEqual(first.diagnostics);
    expect(cache.size).toBe(1);
    cache.clear();
    expect(cache.has(key)).toBe(false);
  });

  it('缓存键随 compilerVersion / 显式 cacheKey 变化；cache:false 不写缓存', () => {
    const cache = createCompilationCache({ maxEntries: 2 });
    const plain = compile(baseSemantic(), { cache });
    const other = compile(baseSemantic(), { cache, compilerVersion: 'test-version' });
    expect(other.fromCache).toBe(false);
    expect(other.cacheKey).toBe(compilerCacheKey(semanticHash(baseSemantic()), 'test-version'));
    const custom = compile(baseSemantic(), { cache, cacheKey: 'custom:key' });
    expect(custom.cacheKey).toBe('custom:key');
    expect(custom.fromCache).toBe(false);
    expect(cache.size).toBe(2); // maxEntries 淘汰最旧条目
    expect(cache.has(plain.cacheKey!)).toBe(false);

    const pure = compile(baseSemantic(), { cache: false });
    expect(pure.fromCache).toBe(false);
    expect(pure.ok).toBe(true);
  });

  it('失败结果不进入缓存，修正诊断后可重新编译成功', () => {
    const cache = createCompilationCache();
    const bad = compile(combinationalLoop(), { cache });
    expect(bad.ok).toBe(false);
    expect(cache.has(bad.cacheKey!)).toBe(false);
    const good = compile(baseSemantic(), { cache });
    expect(good.ok).toBe(true);
  });
});

describe('T09 I1：view 无关与 headless', () => {
  it('同一语义的两份 view 与删除整段 view 产物哈希相同', () => {
    const docA = document({ nodes: [{ id: 'c1', x: 10, y: 20, w: 64, h: 48, style: 'compute' }] });
    const docB = document({ nodes: [{ id: 'c1', x: 900, y: 700, w: 200, h: 120, style: 'alt' }], annotations: [{ text: 'different view' }] });
    const docC = document();
    expect(semanticCacheKey(docA)).toBe(semanticCacheKey(docB));
    expect(semanticCacheKey(docA)).toBe(semanticCacheKey(docC));

    const a = compile(docA.semantic, { cache: false });
    const b = compile(docB.semantic, { cache: false });
    const c = compile(docC.semantic, { cache: false });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(c.ok).toBe(true);
    expect(a.semanticHash).toBe(b.semanticHash);
    expect(a.semanticHash).toBe(c.semanticHash);
    expect(productHash(a.computePlan)).toBe(productHash(b.computePlan));
    expect(productHash(a.computePlan)).toBe(productHash(c.computePlan));
    expect(productHash(a.executable)).toBe(productHash(c.executable));
    expect(a.cacheKey).toBe(c.cacheKey);
  });

  it('键顺序不同但语义相同的输入得到同一缓存键', () => {
    const reordered: Semantic = {
      config: baseSemantic().config,
      boundaries: baseSemantic().boundaries,
      lines: [...baseSemantic().lines].reverse(),
      blocks: [...baseSemantic().blocks].reverse(),
      outputs: baseSemantic().outputs,
    };
    expect(semanticHash(reordered)).toBe(semanticHash(baseSemantic()));
    const a = compile(baseSemantic(), { cache: false });
    const b = compile(reordered, { cache: false });
    expect(b.cacheKey).toBe(a.cacheKey);
    expect(productHash(b.computePlan)).toBe(productHash(a.computePlan));
  });
});

describe('T09 阻断诊断与警告', () => {
  it('组合环阻断并返回可定位的 E_LOOP_NO_STATE 诊断', () => {
    const result = compile(combinationalLoop(), { cache: false });
    expect(result.ok).toBe(false);
    expect(result.computePlan).toBeUndefined();
    expect(result.executable).toBeUndefined();
    expect(result.plans).toBeUndefined();
    const loop = result.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODES.E_LOOP_NO_STATE);
    expect(loop.length).toBeGreaterThan(0);
    expect(loop.every((d) => d.severity === 'error')).toBe(true);
    expect(loop.every((d) => typeof d.path === 'string' && d.path.length > 0)).toBe(true);
    expect(loop.some((d) => d.origin !== undefined)).toBe(true);
    expect(result.semanticHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('E_RATE 阻断并返回可定位诊断（含块 ID 与 params 路径）', () => {
    const result = compile(badRate(), { cache: false });
    expect(result.ok).toBe(false);
    const rate = result.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODES.E_RATE);
    expect(rate.length).toBeGreaterThan(0);
    expect(rate.every((d) => d.severity === 'error')).toBe(true);
    expect(rate.some((d) => d.path.includes('/params/') || d.path.includes('/semantic/config/'))).toBe(true);
    expect(rate.some((d) => d.origin?.blockId === 'd1')).toBe(true);
    expect(result.plans).toBeUndefined();
  });

  it('W_DYNAMIC_FLOW 进入诊断列表与 flow.warnings，不阻断编译', () => {
    const result = compile(dynamicFlow(), { cache: false });
    expect(result.ok).toBe(true);
    const warnings = result.diagnostics.filter((d) => d.severity === 'warning');
    expect(warnings.some((d) => d.code === DIAGNOSTIC_CODES.W_DYNAMIC_FLOW)).toBe(true);
    expect(result.computePlan?.flow.warnings).toContain(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW);
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });
});

/**
 * 零点检测 demo（examples/demo-zero-cross.json）+ Compute 非连续函数 sign(x) 全链路：
 * 编译（含 arity/类型校验）→ 解释执行 / Euler 仿真 → 会话流式零检测 → C99 代码生成。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createValidator,
  formatViolations,
  validateModelDocument,
  type Frame,
  type ModelDocument,
  type Semantic,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { applyCodegenTemplate, getFunctionSpec } from '../../packages/blockspecs/src/index';
import { evalCExpression, makeCEnv } from '../../runtime/codegen/harness/cExpression';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createSolverRuntimeCore } from '../../runtime/solver/stdio';
import {
  analyzeZeroCrossings,
  detectZeroCrossings,
  type ZeroCrossingEvent,
} from '../../runtime/solver/zeroCrossing';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';

const DEMO_PATH = fileURLToPath(new URL('../../examples/demo-zero-cross.json', import.meta.url));
const validateFrame = createValidator('Frame');

function loadDemo(): ModelDocument {
  return JSON.parse(readFileSync(DEMO_PATH, 'utf8')) as ModelDocument;
}

/** 离散反馈：1/z + Compute(sign) */
function signSemantic(body = 'def f(u):\n    return sign(u)'): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 0.1, x0: 0.5 } },
      { id: 'c1', type: 'Compute', params: { body } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 0.3 } },
    outputs: [{ name: 'y' }],
  };
}

describe('Compute 非连续函数 sign(x)', () => {
  it('编译：def f(u): return sign(u) 生成 sign 节点并成功仿真', () => {
    const result = compile(signSemantic(), { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.computePlan!.nodes.map((n) => n.op)).toContain('sign');

    const interp = createInterpreter(result.computePlan!);
    const solver = createEulerSolver(result.executable!, {
      continuousEval: createInterpreter(result.executable!.continuousPlan).eval,
      discreteEval: interp.eval,
    });
    expect(solver.run(3).map((s) => s.outputs.y)).toEqual([1, 1, 1]);
  });

  it('C99：sign 模板进入生成代码且通过静态不变式 / 顺序检查', () => {
    const result = compile(signSemantic(), { cache: false });
    expect(result.ok).toBe(true);
    const gen = generateC99(result.computePlan!, result.executable!);
    expect(gen.code).toContain('< 0.0 ? -1.0 :');
    expect(gen.code).toContain('> 0.0 ? 1.0 : 0.0');
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    expect(gen.invariantIssues).toEqual([]);
  });

  it('C99 模板表达式与 eval 在 ±Infinity / ±0 / NaN 上逐分支一致', () => {
    const spec = getFunctionSpec('sign')!;
    expect(spec.signature.arity).toBe(1);
    expect(spec.signature.returns).toBe('real');
    const expr = applyCodegenTemplate(spec, ['v[0]']);
    const env = makeCEnv({ slots: 1, x_d: 1, zoh: 1, inputs: {} });
    for (const x of [-Infinity, -2.5, -0, 0, 2.5, Infinity, NaN]) {
      env.v[0] = x;
      const fromC = evalCExpression(expr, env);
      const fromEval = spec.eval(x);
      expect(
        Object.is(fromC, fromEval) || (Number.isNaN(fromC) && Number.isNaN(fromEval)),
        `x=${String(x)}: c=${String(fromC)} eval=${String(fromEval)}`,
      ).toBe(true);
    }
  });

  it('arity 与输入类型校验：sign 需要 1 个 real 参数', () => {
    const tooMany = compile(signSemantic('def f(u):\n    return sign(u, u)'), { cache: false });
    expect(tooMany.ok).toBe(false);
    expect(tooMany.diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);

    const missing = compile(signSemantic('def f(u):\n    return sign()'), { cache: false });
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);

    const wrongType = compile(signSemantic('def f(u):\n    return sign(lt(u, 1))'), { cache: false });
    expect(wrongType.ok).toBe(false);
    expect(wrongType.diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);
  });
});

describe('示例模型 examples/demo-zero-cross.json', () => {
  it('通过 ModelDocument Schema 与编译；含 sign 节点与 Observer 探针分组', () => {
    const doc = loadDemo();
    const schemaReport = validateModelDocument(doc);
    expect(formatViolations(schemaReport), JSON.stringify(schemaReport)).toEqual([]);

    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    // 纯连续模型：sign / neg 节点位于连续分区
    expect(result.executable!.continuousPlan.nodes.map((n) => n.op)).toEqual(
      expect.arrayContaining(['sign', 'neg']),
    );
    const probes = result.executable!.probes;
    expect(probes.map((p) => p.id).sort()).toEqual(['obs_relay', 'obs_x1', 'obs_x2']);
    expect(probes.find((p) => p.id === 'obs_x1')).toMatchObject({ name: '位置 x1', group: '状态' });
    expect(probes.find((p) => p.id === 'obs_relay')).toMatchObject({ group: '中间量' });

    // view 坐标 / 标签完整覆盖所有块，仅作显示数据
    expect(doc.view?.nodes?.map((n) => n.id).sort()).toEqual(
      ['i_x1', 'i_x2', 'obs_relay', 'obs_x1', 'obs_x2', 'relay'],
    );
  });

  it('运行 demo：x1 产生 3 次过零（falling/rising/falling），时刻接近 √2, 3√2, 5√2', async () => {
    const doc = loadDemo();
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);

    const core = createSolverRuntimeCore({ pixelWidth: 256, maxPoints: 20000 });
    const handle = await core.create(result.executable!, result.executable!.solverConfig);
    core.init(handle);

    let lastFrame: Frame | undefined;
    for (let i = 0; i < 32; i += 1) {
      lastFrame = core.advance(handle, { n_steps: 1000 });
      if (lastFrame.state === 'finished') break;
    }
    expect(lastFrame?.state).toBe('finished');
    expect(validateFrame(lastFrame).valid).toBe(true);
    expect(lastFrame!.t1).toBeCloseTo(8, 9);

    const probe = core.read_probe(handle, 'obs_x1');
    expect(probe.values).toHaveLength(8000);
    expect(probe.t).toHaveLength(8000);
    expect(probe.t![0]).toBeCloseTo(0.001, 12);
    expect(probe.t![7999]).toBeCloseTo(8, 9);
    expect(probe.values.some((v) => v > 0)).toBe(true);
    expect(probe.values.some((v) => v < 0)).toBe(true);

    // 批量检测
    const analysis = analyzeZeroCrossings(probe.t!, probe.values);
    const events = analysis.events;
    expect(events.map((e) => e.direction)).toEqual(['falling', 'rising', 'falling']);
    const expected = [Math.SQRT2, 3 * Math.SQRT2, 5 * Math.SQRT2];
    events.forEach((event, i) => {
      // 显式 Euler（h=0.001）存在 O(h) 幅值/相位漂移，末次过零偏差约 0.013 s
      expect(Math.abs(event.tZero - expected[i]!), `event ${i}`).toBeLessThan(0.02);
      expect(event.tZero).toBeGreaterThanOrEqual(event.t0);
      expect(event.tZero).toBeLessThanOrEqual(event.t1);
      expect(event.method).toBe('linear');
      expect(event.y0 * event.y1).toBeLessThan(0);
    });
    expect(analysis.stats.skippedNonFinite).toBe(0);
    expect(analysis.stats.skippedOutOfOrder).toBe(0);

    // 会话侧流式零检测（探针入历史时同步完成）与批量结果逐字段一致
    const streamed: ZeroCrossingEvent[] = core.readZeroCrossings(handle, 'obs_x1');
    expect(streamed).toEqual(events);
    expect(core.info(handle).zeroCrossings.obs_x1).toBe(3);
    expect(detectZeroCrossings(probe.t!, probe.values)).toEqual(events);

    // 非连续 relay = -sign(x1) 输出同样被检测到 3 次跳变（方向与 x1 相反）
    const relayEvents = core.readZeroCrossings(handle, 'obs_relay');
    expect(relayEvents.map((e) => e.direction)).toEqual(['rising', 'falling', 'rising']);
    expect(relayEvents).toHaveLength(3);

    core.close(handle);
  });

  it('会话零检测支持死区 / 去抖选项且不破坏 Frame Schema', async () => {
    const doc = loadDemo();
    const result = compile(doc.semantic, { cache: false });
    const core = createSolverRuntimeCore({
      pixelWidth: 64,
      maxPoints: 4000,
      zeroCrossing: { threshold: 0.05, minInterval: 0.5 },
    });
    const handle = await core.create(result.executable!, result.executable!.solverConfig);
    core.init(handle);
    const frame = core.advance(handle, { n_steps: 2000 });
    expect(validateFrame(frame).valid).toBe(true);
    // 前 2 秒只穿越一次（√2 ≈ 1.414）
    const events = core.readZeroCrossings(handle, 'obs_x1');
    expect(events).toHaveLength(1);
    expect(events[0]!.direction).toBe('falling');
    expect(Math.abs(events[0]!.tZero - Math.SQRT2)).toBeLessThan(0.02);
    core.close(handle);
  });
});

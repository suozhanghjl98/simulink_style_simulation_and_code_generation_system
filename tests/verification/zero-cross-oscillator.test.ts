/**
 * 过零检测验证工程 examples/demo-zero-cross-oscillator.json：
 * 简谐振荡器 x1'=x2, x2'=-x1 的解析解为 x1=cos t、x2=-sin t；
 * 用 ode45 高精度求解（maxStep=0.002），验证连续信号解析过零与
 * sign(x1) 非连续跳变的检测结果、方向和误差。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatViolations,
  validateModelDocument,
  type Frame,
  type ModelDocument,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createSolverRuntimeCore } from '../../runtime/solver/stdio';
import { detectZeroCrossings, type ZeroCrossingEvent } from '../../runtime/solver/zeroCrossing';

const DEMO_PATH = fileURLToPath(
  new URL('../../examples/demo-zero-cross-oscillator.json', import.meta.url),
);

function loadDemo(): ModelDocument {
  return JSON.parse(readFileSync(DEMO_PATH, 'utf8')) as ModelDocument;
}

function errorsOf(events: readonly ZeroCrossingEvent[], expected: readonly number[]): number[] {
  return events.map((event, index) =>
    expected[index] === undefined ? Number.NaN : Math.abs(event.tZero - expected[index]),
  );
}

async function runDemo(): Promise<{
  doc: ModelDocument;
  core: ReturnType<typeof createSolverRuntimeCore>;
  handle: string;
  last: Frame;
}> {
  const doc = loadDemo();
  const result = compile(doc.semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const core = createSolverRuntimeCore({ pixelWidth: 256, maxPoints: 20000 });
  const handle = await core.create(result.executable!, result.executable!.solverConfig);
  core.init(handle);
  let last: Frame | undefined;
  for (let i = 0; i < 12; i += 1) {
    last = core.advance(handle, { n_steps: 1000 });
    if (last.state === 'finished') break;
  }
  expect(last?.state).toBe('finished');
  return { doc, core, handle, last: last! };
}

describe('过零检测验证工程：简谐振荡器 + sign 开关', () => {
  it('模型通过 Schema 与编译，ode45 以 maxStep=0.002 运行到 stop=10', async () => {
    const doc = loadDemo();
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.probes.map((p) => p.id).sort()).toEqual([
      'obs_relay',
      'obs_x1',
      'obs_x2',
    ]);

    const { core, handle, last } = await runDemo();
    expect(last.t1).toBeCloseTo(10, 6);
    const probe = core.read_probe(handle, 'obs_x1');
    expect(probe.t!.length).toBeGreaterThan(4900);
    expect(probe.t![0]).toBeGreaterThan(0);
    expect(probe.t!.at(-1)).toBeCloseTo(10, 3);
    for (let i = 1; i < Math.min(probe.t!.length, 100); i += 1) {
      expect(probe.t![i]).toBeGreaterThan(probe.t![i - 1]);
    }
    core.close(handle);
  });

  it('检测 x1、x2 连续信号与 sign(x1) 非连续信号的过零点及误差', async () => {
    const { core, handle } = await runDemo();
    const p1 = core.read_probe(handle, 'obs_x1');
    const p2 = core.read_probe(handle, 'obs_x2');
    const pr = core.read_probe(handle, 'obs_relay');

    const events1 = core.readZeroCrossings(handle, 'obs_x1');
    const events2 = core.readZeroCrossings(handle, 'obs_x2');
    const eventsRelay = core.readZeroCrossings(handle, 'obs_relay');

    // 流式会话检测与批量检测逐字段一致
    expect(events1).toEqual(detectZeroCrossings(p1.t!, p1.values));
    expect(events2).toEqual(detectZeroCrossings(p2.t!, p2.values));
    expect(eventsRelay).toEqual(detectZeroCrossings(pr.t!, pr.values));

    // relay 探针确实是 sign(x1) 的 ±1 跳变（不是误读到 x1 连续值）
    expect(new Set(pr.values)).toEqual(new Set([-1, 1]));

    const exp1 = [Math.PI / 2, (3 * Math.PI) / 2, (5 * Math.PI) / 2];
    const exp2 = [Math.PI, 2 * Math.PI, 3 * Math.PI];

    expect(events1.map((e) => e.direction)).toEqual(['falling', 'rising', 'falling']);
    expect(events2.map((e) => e.direction)).toEqual(['rising', 'falling', 'rising']);
    expect(eventsRelay.map((e) => e.direction)).toEqual(['falling', 'rising', 'falling']);
    expect(events1).toHaveLength(3);
    expect(events2).toHaveLength(3);
    expect(eventsRelay).toHaveLength(3);

    const err1 = errorsOf(events1, exp1);
    const err2 = errorsOf(events2, exp2);
    const errR = errorsOf(eventsRelay, exp1);

    // 连续信号：ode45 高精度 + 线性插值，误差应远小于采样步长 0.002
    for (const error of err1) expect(error).toBeLessThan(1e-3);
    for (const error of err2) expect(error).toBeLessThan(1e-3);
    // 非连续 sign 信号：线性插值取跨越区间中点，误差不超过相邻采样间隔 0.002
    for (const error of errR) expect(error).toBeLessThan(2e-3);

    // 所有事件区间合法、端点异号（精确 0 除外）
    for (const event of [...events1, ...events2, ...eventsRelay]) {
      expect(event.tZero).toBeGreaterThanOrEqual(event.t0);
      expect(event.tZero).toBeLessThanOrEqual(event.t1);
      expect(event.t0).toBeLessThan(event.t1);
      expect(event.y0 * event.y1).toBeLessThanOrEqual(0);
    }
    expect(core.info(handle).zeroCrossings).toMatchObject({
      obs_x1: 3,
      obs_x2: 3,
      obs_relay: 3,
    });

    console.log(
      JSON.stringify({
        samples: p1.values.length,
        x1: events1.map((e, i) => ({ tZero: e.tZero, expected: exp1[i], error: err1[i] })),
        x2: events2.map((e, i) => ({ tZero: e.tZero, expected: exp2[i], error: err2[i] })),
        relay: eventsRelay.map((e, i) => ({
          tZero: e.tZero,
          expected: exp1[i],
          error: errR[i],
          bracket: [e.t0, e.t1],
          y: [e.y0, e.y1],
        })),
      }),
    );
    core.close(handle);
  });
});

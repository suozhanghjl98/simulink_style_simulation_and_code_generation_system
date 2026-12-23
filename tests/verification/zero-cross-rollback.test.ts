/**
 * 过零检测回退验证工程 examples/demo-zero-cross-relay-rollback.json：
 * 两状态继电反馈振荡器 x1'=x2, x2'=-sign(x1), x1(0)=1, x2(0)=0。
 *
 * 分段解析解（T=√2）：
 *  - [0, T]：x1 = 1 - t²/2，x2 = -t；
 *  - t >= T：令 u=t-T，k=floor(u/(2T))，r=u-2kT，v0=(-1)^(k+1)·T，a=(-1)^k，
 *    x1 = v0·r + a·r²/2，x2 = v0 + a·r；
 *  - x1 过零：T, 3T, 5T, 7T；x2 过零（转向点）：2T, 4T, 6T。
 *
 * 非连续 sign(x1) 切换处，ode45 会拒绝试探步并回退重算；本测试同时检查：
 *  1) 自适应求解器的 rejectedSteps > 0（确实发生回退）；
 *  2) 所有接受步上的状态 x1/x2 与解析解一致（回退未污染已接受状态/时间）；
 *  3) 两状态与 relay 的过零事件数量、方向、时刻误差。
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
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createSolverRuntimeCore } from '../../runtime/solver/stdio';
import { detectZeroCrossings, type ZeroCrossingEvent } from '../../runtime/solver/zeroCrossing';

const DEMO_PATH = fileURLToPath(
  new URL('../../examples/demo-zero-cross-relay-rollback.json', import.meta.url),
);
const T = Math.SQRT2;
const STOP = 10;

function loadDemo(): ModelDocument {
  return JSON.parse(readFileSync(DEMO_PATH, 'utf8')) as ModelDocument;
}

/** 继电反馈振荡器分段解析解（t ∈ [0, 10]） */
function analytic(t: number): { x1: number; x2: number } {
  if (t <= T) return { x1: 1 - 0.5 * t * t, x2: -t };
  const u = t - T;
  const k = Math.floor(u / (2 * T));
  const r = u - 2 * k * T;
  const v0 = k % 2 === 0 ? -T : T;
  const a = k % 2 === 0 ? 1 : -1;
  return { x1: v0 * r + 0.5 * a * r * r, x2: v0 + a * r };
}

function errorsOf(events: readonly ZeroCrossingEvent[], expected: readonly number[]): number[] {
  return events.map((event, index) =>
    expected[index] === undefined ? Number.NaN : Math.abs(event.tZero - expected[index]),
  );
}

async function runCore(doc: ModelDocument): Promise<{
  core: ReturnType<typeof createSolverRuntimeCore>;
  handle: string;
}> {
  const result = compile(doc.semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const core = createSolverRuntimeCore({ pixelWidth: 256, maxPoints: 20000 });
  const handle = await core.create(result.executable!, result.executable!.solverConfig);
  core.init(handle);
  let last: Frame | undefined;
  for (let i = 0; i < 16; i += 1) {
    last = core.advance(handle, { n_steps: 1000 });
    if (last.state === 'finished') break;
  }
  expect(last?.state).toBe('finished');
  return { core, handle };
}

describe('过零检测回退验证工程：两状态继电反馈振荡器', () => {
  it('模型合法；ode45 在 sign 切换处发生步长拒绝/回退，接受步状态与解析解一致', () => {
    const doc = loadDemo();
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);

    const solver = createEulerSolver(result.executable!, {
      continuousEval: createInterpreter(result.executable!.continuousPlan).eval,
      discreteEval: createInterpreter(result.executable!.discretePlan).eval,
    });
    let maxErrX1 = 0;
    let maxErrX2 = 0;
    let maxState = 0;
    let steps = 0;
    while (solver.state.time < STOP - 1e-12 && steps < 200000) {
      solver.step();
      steps += 1;
      const t = solver.state.time;
      const exact = analytic(Math.min(t, STOP));
      const [x1, x2] = solver.state.continuous;
      maxErrX1 = Math.max(maxErrX1, Math.abs(x1! - exact.x1));
      maxErrX2 = Math.max(maxErrX2, Math.abs(x2! - exact.x2));
      maxState = Math.max(maxState, Math.abs(x1!), Math.abs(x2!));
    }
    const stats = solver.solverStats;
    console.log(
      JSON.stringify({
        steps,
        accepted: stats.acceptedSteps,
        rejected: stats.rejectedSteps,
        substeps: stats.substeps,
        maxErrX1,
        maxErrX2,
        maxState,
      }),
    );
    expect(steps).toBeGreaterThan(0);
    // sign(x1) 在 x1=0 处跳变：自适应步长应至少发生一次拒绝回退
    expect(stats.rejectedSteps).toBeGreaterThan(0);
    // 回退后已接受状态不得被试探步污染：两状态轨迹与解析解吻合
    expect(maxErrX1).toBeLessThan(5e-3);
    expect(maxErrX2).toBeLessThan(5e-3);
    // 能量守恒边界：|x1|≤1, |x2|≤√2（容许很小数值误差）
    expect(maxState).toBeLessThan(1.5);
  });

  it('关闭自适应回退：不再拒绝试探步，按 maxStep 定步长推进到 stop', () => {
    const doc = loadDemo();
    const disabledDoc: ModelDocument = {
      ...doc,
      semantic: {
        ...doc.semantic,
        config: {
          ...doc.semantic.config,
          solver: { ...doc.semantic.config.solver, adaptiveRollback: false },
        },
      },
    };
    const result = compile(disabledDoc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.solverConfig.adaptiveRollback).toBe(false);
    const solver = createEulerSolver(result.executable!, {
      continuousEval: createInterpreter(result.executable!.continuousPlan).eval,
      discreteEval: createInterpreter(result.executable!.discretePlan).eval,
    });
    let steps = 0;
    while (solver.state.time < STOP - 1e-12 && steps < 200000) {
      solver.step();
      steps += 1;
    }
    expect(solver.solverStats.rejectedSteps).toBe(0);
    expect(solver.solverStats.acceptedSteps).toBeGreaterThanOrEqual(5000);
    expect(solver.solverStats.acceptedSteps).toBeLessThanOrEqual(5001);
    expect(solver.state.time).toBeCloseTo(STOP, 9);
    expect(solver.state.continuous.every((value) => Number.isFinite(value))).toBe(true);
  });

  it('两状态与 relay 的过零事件方向、区间与解析时刻一致（流式=批量）', async () => {
    const doc = loadDemo();
    const { core, handle } = await runCore(doc);
    const p1 = core.read_probe(handle, 'obs_x1');
    const p2 = core.read_probe(handle, 'obs_x2');
    const pr = core.read_probe(handle, 'obs_relay');

    const events1 = core.readZeroCrossings(handle, 'obs_x1');
    const events2 = core.readZeroCrossings(handle, 'obs_x2');
    const eventsRelay = core.readZeroCrossings(handle, 'obs_relay');
    expect(events1).toEqual(detectZeroCrossings(p1.t!, p1.values));
    expect(events2).toEqual(detectZeroCrossings(p2.t!, p2.values));
    expect(eventsRelay).toEqual(detectZeroCrossings(pr.t!, pr.values));

    // relay = -sign(x1) 在 x1 过零处跳变
    expect(pr.values.every((v) => v === -1 || v === 0 || v === 1)).toBe(true);
    expect(pr.values.some((v) => v > 0)).toBe(true);
    expect(pr.values.some((v) => v < 0)).toBe(true);

    const exp1 = [T, 3 * T, 5 * T, 7 * T];
    const exp2 = [2 * T, 4 * T, 6 * T];
    expect(events1.map((e) => e.direction)).toEqual(['falling', 'rising', 'falling', 'rising']);
    expect(events2.map((e) => e.direction)).toEqual(['rising', 'falling', 'rising']);
    expect(eventsRelay.map((e) => e.direction)).toEqual(['rising', 'falling', 'rising', 'falling']);
    expect(events1).toHaveLength(4);
    expect(events2).toHaveLength(3);
    expect(eventsRelay).toHaveLength(4);

    const err1 = errorsOf(events1, exp1);
    const err2 = errorsOf(events2, exp2);
    const errR = errorsOf(eventsRelay, exp1);
    console.log(
      JSON.stringify({
        samples: p1.t!.length,
        x1: events1.map((e, i) => ({ tZero: e.tZero, expected: exp1[i], error: err1[i] })),
        x2: events2.map((e, i) => ({ tZero: e.tZero, expected: exp2[i], error: err2[i] })),
        relay: eventsRelay.map((e, i) => ({
          tZero: e.tZero,
          expected: exp1[i],
          error: errR[i],
          bracket: [e.t0, e.t1],
        })),
      }),
    );

    // 连续状态解析误差（ode45 + 线性插值）
    for (const error of err1) expect(error).toBeLessThan(5e-3);
    for (const error of err2) expect(error).toBeLessThan(5e-3);
    // relay 非连续跳变：线性插值取跨越区间中点，误差受局部采样步长限制
    for (const error of errR) expect(error).toBeLessThan(2e-3);

    for (const event of [...events1, ...events2, ...eventsRelay]) {
      expect(event.tZero).toBeGreaterThanOrEqual(event.t0);
      expect(event.tZero).toBeLessThanOrEqual(event.t1);
      expect(event.t0).toBeLessThan(event.t1);
      expect(event.y0 * event.y1).toBeLessThanOrEqual(0);
    }
    core.close(handle);
  });
});

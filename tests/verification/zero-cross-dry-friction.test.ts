/**
 * 高切换频率干摩擦（库仑摩擦）振子回退/过零验证工程：
 * examples/demo-zero-cross-dry-friction.json。
 *
 * 方程：x1' = x2，x2' = -ω²·x1 - μ·sign(x2)，初值 x1(0)=1, x2(0)=0。
 * 取 ω=4, μ=0.2, stop=30, maxStep=0.005：
 *  - 半周期 τ=π/ω=π/4；x2 在 t=kτ (k=1..38) 换向，共 38 次 sign 切换；
 *  - 每半周期幅值衰减 2μ/ω²=0.025，x1 每半周期过零一次，共 38 次；
 *  - 启用自适应回退时 ode45 在切换点反复拒绝试探步（约 988 次），
 *    关闭回退后固定按 maxStep 推进（约 6000 步、0 次拒绝）。
 *
 * 分段解析解（k = floor(t/τ)，s = t-kτ，θ = ω·s，c = μ/ω²，A_k = 1-2kμ/ω²）：
 *  k 偶数：x1 =  c + (A_k-c)·cos θ，x2 = -ω(A_k-c)·sin θ；
 *  k 奇数：x1 = -c - (A_k-c)·cos θ，x2 =  ω(A_k-c)·sin θ。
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
  new URL('../../examples/demo-zero-cross-dry-friction.json', import.meta.url),
);
const OMEGA = 4;
const MU = 0.2;
const STOP = 30;
const HALF = Math.PI / OMEGA;
const C = MU / (OMEGA * OMEGA);
const SWITCHES = 38;

function loadDemo(): ModelDocument {
  return JSON.parse(readFileSync(DEMO_PATH, 'utf8')) as ModelDocument;
}

/** 分段解析解（t ∈ [0, 38·τ] 且尚未进入粘着） */
function analytic(t: number): { x1: number; x2: number } {
  const k = Math.floor(t / HALF + 1e-12);
  const s = t - k * HALF;
  const theta = OMEGA * s;
  const amp = 1 - (2 * k * MU) / (OMEGA * OMEGA);
  if (k % 2 === 0) {
    return {
      x1: C + (amp - C) * Math.cos(theta),
      x2: -OMEGA * (amp - C) * Math.sin(theta),
    };
  }
  return {
    x1: -C - (amp - C) * Math.cos(theta),
    x2: OMEGA * (amp - C) * Math.sin(theta),
  };
}

function withRollback(doc: ModelDocument, adaptiveRollback: boolean): ModelDocument {
  return {
    ...doc,
    semantic: {
      ...doc.semantic,
      config: {
        ...doc.semantic.config,
        solver: { ...doc.semantic.config.solver, adaptiveRollback },
      },
    },
  };
}

function runDirect(doc: ModelDocument): {
  steps: number;
  rejected: number;
  accepted: number;
  time: number;
  maxErrX1: number;
  maxErrX2: number;
  last: { x1: number; x2: number };
} {
  const result = compile(doc.semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const solver = createEulerSolver(result.executable!, {
    continuousEval: createInterpreter(result.executable!.continuousPlan).eval,
    discreteEval: createInterpreter(result.executable!.discretePlan).eval,
  });
  let steps = 0;
  let maxErrX1 = 0;
  let maxErrX2 = 0;
  while (solver.state.time < STOP - 1e-12 && steps < 200000) {
    solver.step();
    steps += 1;
    const t = solver.state.time;
    const exact = analytic(t);
    const [x1, x2] = solver.state.continuous;
    maxErrX1 = Math.max(maxErrX1, Math.abs(x1! - exact.x1));
    maxErrX2 = Math.max(maxErrX2, Math.abs(x2! - exact.x2));
  }
  return {
    steps,
    rejected: solver.solverStats.rejectedSteps,
    accepted: solver.solverStats.acceptedSteps,
    time: solver.state.time,
    maxErrX1,
    maxErrX2,
    last: { x1: solver.state.continuous[0]!, x2: solver.state.continuous[1]! },
  };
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
  for (let i = 0; i < 20; i += 1) {
    last = core.advance(handle, { n_steps: 1000 });
    if (last.state === 'finished') break;
  }
  expect(last?.state).toBe('finished');
  return { core, handle };
}

/** 第 k 个半周期 [kτ, (k+1)τ] 内 x1 的过零时刻 */
function x1ZeroTime(k: number): number {
  const amp = 1 - (2 * k * MU) / (OMEGA * OMEGA);
  return k * HALF + Math.acos(-C / (amp - C)) / OMEGA;
}

describe('高切换频率干摩擦振子：自适应回退与过零检测压力验证', () => {
  it('模型合法；启用回退时发生大量步长拒绝，分段解析解误差满足容差', () => {
    const doc = loadDemo();
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.executable!.probes.map((p) => p.id).sort()).toEqual(['obs_x1', 'obs_x2']);
    const run = runDirect(doc);
    console.log(JSON.stringify({ mode: 'enabled', ...run }));
    expect(run.time).toBeCloseTo(STOP, 9);
    expect(run.rejected).toBeGreaterThan(500); // 实测约 988 次，远高于继电器的 18 次
    expect(run.maxErrX1).toBeLessThan(1e-4);
    expect(run.maxErrX2).toBeLessThan(1e-4);
  });

  it('关闭自适应回退：rejectedSteps=0，按 maxStep 定步长推进，误差明显增大', () => {
    const doc = withRollback(loadDemo(), false);
    const run = runDirect(doc);
    console.log(JSON.stringify({ mode: 'disabled', ...run }));
    expect(run.time).toBeCloseTo(STOP, 9);
    expect(run.rejected).toBe(0);
    expect(run.accepted).toBeGreaterThanOrEqual(6000);
    expect(run.accepted).toBeLessThanOrEqual(6002);
    expect(run.maxErrX1).toBeGreaterThan(0);
    expect(run.maxErrX2).toBeGreaterThan(1e-4);
    // 关闭回退后误差应显著高于启用回退（实测约两个数量级）
    const enabled = runDirect(loadDemo());
    expect(run.maxErrX2).toBeGreaterThan(enabled.maxErrX2 * 10);
  });

  it('x1 / x2 过零检测：38 次换向、方向、时刻与流式/批量一致', async () => {
    const doc = loadDemo();
    const { core, handle } = await runCore(doc);
    const p1 = core.read_probe(handle, 'obs_x1');
    const p2 = core.read_probe(handle, 'obs_x2');

    const events1 = core.readZeroCrossings(handle, 'obs_x1');
    const events2 = core.readZeroCrossings(handle, 'obs_x2');
    expect(events1).toEqual(detectZeroCrossings(p1.t!, p1.values));
    expect(events2).toEqual(detectZeroCrossings(p2.t!, p2.values));

    expect(events1).toHaveLength(SWITCHES);
    expect(events2).toHaveLength(SWITCHES);
    const alternating = (first: 'rising' | 'falling'): string[] =>
      Array.from({ length: SWITCHES }, (_, i) =>
        (i % 2 === 0 ? first : first === 'rising' ? 'falling' : 'rising'),
      );
    expect(events1.map((e) => e.direction)).toEqual(alternating('falling'));
    expect(events2.map((e) => e.direction)).toEqual(alternating('rising'));

    const expX1 = Array.from({ length: SWITCHES }, (_, k) => x1ZeroTime(k));
    const expX2 = Array.from({ length: SWITCHES }, (_, k) => (k + 1) * HALF);
    const errorStats = (events: readonly ZeroCrossingEvent[], expected: readonly number[]): {
      max: number;
    } => {
      const errors = events.map((e, i) => Math.abs(e.tZero - expected[i]!));
      return { max: Math.max(...errors) };
    };
    const err1 = errorStats(events1, expX1);
    const err2 = errorStats(events2, expX2);
    console.log(
      JSON.stringify({
        samples: p1.t!.length,
        maxErr: { x1: err1.max, x2: err2.max },
        first: { x1: events1[0]!.tZero, x2: events2[0]!.tZero },
        last: { x1: events1.at(-1)!.tZero, x2: events2.at(-1)!.tZero },
      }),
    );

    // 连续状态过零时刻由线性插值定位，误差受局部采样步长约束
    expect(err1.max).toBeLessThan(5e-3);
    expect(err2.max).toBeLessThan(5e-3);

    for (const event of [...events1, ...events2]) {
      expect(event.tZero).toBeGreaterThanOrEqual(event.t0);
      expect(event.tZero).toBeLessThanOrEqual(event.t1);
      expect(event.t0).toBeLessThan(event.t1);
      expect(event.y0 * event.y1).toBeLessThanOrEqual(0);
    }
    core.close(handle);
  });
});

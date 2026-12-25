/**
 * 连续二阶对象 + 离散采样 PI 跟踪控制器 demo（examples/demo-pi-subsystems.json）：
 * 控制器接收外部参考 r 与测量 y，被控对象为连续二阶系统；阶跃指令由“积分器得到时间 t
 * + Compute 比较 t >= t_step”产生，经 ZOH(ts=0.05) 采样保持后送入控制器。
 *
 * 验证：Schema/编译/状态与速率布局；阶跃指令在采样节拍生效；闭环响应稳定跟踪；
 * 自阶跃生效后的轨迹与“t=0 直接给单位阶跃”的扁平 PI 模型逐位一致。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatViolations,
  validateModelDocument,
  type ModelDocument,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';

function loadExample(fileName: string): ModelDocument {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL(`../../examples/${fileName}`, import.meta.url)), 'utf8'),
  ) as ModelDocument;
}

interface Trace {
  /** 第 i 项对应 t = (i+1)*h，全部为求解器真实探头输出 */
  t: number[];
  r: number[];
  y: number[];
  u: number[];
  h: number;
}

function simulate(doc: ModelDocument): Trace {
  const result = compile(doc.semantic, { cache: false });
  expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(result.ok).toBe(true);
  const executable = result.executable!;
  const plan = result.computePlan!;
  const solver = createEulerSolver(executable, {
    continuousEval: createInterpreter(executable.continuousPlan).eval,
    discreteEval: createInterpreter(plan).eval,
  });
  const h = executable.tick?.h;
  expect(h).toBeGreaterThan(0);
  const stop = doc.semantic.config.solver.stop ?? 4;
  const steps = Math.round(stop / h!);
  const t: number[] = [];
  const r: number[] = [];
  const y: number[] = [];
  const u: number[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const snap = solver.step();
    const probes = (snap as { probes?: Record<string, number> }).probes ?? {};
    t.push(i * h!);
    r.push(probes.obs_r ?? 0);
    y.push(probes.obs_y ?? 0);
    u.push(probes.obs_u ?? 0);
  }
  return { t, r, y, u, h: h! };
}

describe('demo：连续二阶对象 + 离散 PI 跟踪（参考输入 + 阶跃指令）', () => {
  const doc = loadExample('demo-pi-subsystems.json');
  const constants = Object.fromEntries(
    Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value as number]),
  );
  // 阶跃时刻由无输入 Compute 发生器给出（def f(): return 1.0），从其函数体读取设定值
  const stepGen = doc.semantic.blocks.find((block) => block.id === 'const_tstep');
  const tStep = Number(
    /return\s+([0-9.]+)/.exec(String((stepGen?.params as Record<string, unknown>)?.body))?.[1],
  );
  expect(tStep).toBe(1);
  const ts = constants.Ts!;

  it('根模型由两个 Subsystem 与阶跃指令源组成，控制器具备 r/y 输入与 u 输出', () => {
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    expect(doc.semantic.blocks.filter((b) => b.type === 'Subsystem').map((b) => b.id).sort()).toEqual([
      'ctrl',
      'plant',
    ]);
    const controller = doc.semantic.subsystems?.def_controller;
    expect(controller?.blocks.filter((b) => b.type === 'Inport').map((b) => b.params.name)).toEqual(['r', 'y']);
    expect(controller?.blocks.filter((b) => b.type === 'Outport').map((b) => b.params.name)).toEqual(['u']);

    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const executable = result.executable!;
    expect(executable.tick).toMatchObject({ h: 0.00025, T_min: 0.05, k_min: 200 });
    expect(executable.tick?.rateGroups?.[0]?.tasks).toEqual(
      expect.arrayContaining([
        'ctrl/ctrl_pi_integral',
        'ctrl/ctrl_pi_output',
        'ctrl/ctrl_hold_i',
        'ctrl/ctrl_hold_u',
        'plant/plant_dyn',
      ]),
    );
    expect(executable.stateLayout.continuous.map((e) => e.blockId).sort()).toEqual([
      'plant/plant_i_v',
      'plant/plant_i_x',
      'step_clock',
    ]);
    expect(executable.stateLayout.zoh.map((e) => e.blockId).sort()).toEqual([
      'ctrl/ctrl_hold_i',
      'ctrl/ctrl_hold_u',
      'step_hold',
    ]);
    expect(executable.probes.map((p) => p.id).sort()).toEqual(['obs_r', 'obs_u', 'obs_y']);
  });

  it('阶跃指令由“积分时间 + Compute 比较”产生，在离散采样节拍变为 1，且接到控制器 r', () => {
    const trace = simulate(doc);
    const firstOne = trace.r.findIndex((value) => value >= 0.5);
    expect(firstOne).toBeGreaterThan(0);
    expect(trace.r.slice(0, firstOne).every((value) => value === 0)).toBe(true);
    expect(trace.r.slice(firstOne).every((value) => value === 1)).toBe(true);
    // t_step=1s，参考经 ZOH 在下一个采样沿生效：1s + Ts = 1.05s
    expect(trace.t[firstOne]).toBeGreaterThanOrEqual(tStep);
    expect(trace.t[firstOne]).toBeLessThanOrEqual(tStep + ts + trace.h);
    // 指令未生效前对象静止
    expect(trace.y.slice(0, firstOne).every((value) => value === 0)).toBe(true);
    expect(trace.u.slice(0, firstOne).every((value) => value === 0)).toBe(true);
  });

  it('单位阶跃跟踪：稳定收敛到 1、有限超调、控制量有界；阶跃生效后与扁平 PI 模型逐位一致', () => {
    const trace = simulate(doc);
    const flatTrace = simulate(loadExample('demo-pi-controller.json'));

    // 阶跃指令 1s 经参考 ZOH（1.05s）与控制器输出 ZOH（下一拍 1.1s）后作用于对象
    const shiftSteps = Math.round((tStep + 2 * ts) / trace.h);
    expect(trace.t[shiftSteps - 1]).toBeCloseTo(tStep + 2 * ts, 10);
    expect(trace.y.slice(0, shiftSteps).every((value) => value === 0)).toBe(true);
    for (let i = 0; i < trace.y.length - shiftSteps; i += 1) {
      expect(trace.y[i + shiftSteps]).toBe(flatTrace.y[i]);
      expect(trace.u[i + shiftSteps]).toBe(flatTrace.u[i]);
    }

    const start = shiftSteps;
    const yAfter = trace.y.slice(start);
    const uAfter = trace.u.slice(start);
    const peak = Math.max(...yAfter);
    const peakTime = trace.t[start + yAfter.indexOf(peak)]!;
    const overshoot = peak - 1;
    expect(overshoot).toBeGreaterThan(0.05);
    expect(overshoot).toBeLessThan(0.2);
    expect(peakTime).toBeGreaterThan(tStep + 0.55);
    expect(peakTime).toBeLessThan(tStep + 0.7);
    expect(Math.abs(yAfter.at(-1)! - 1)).toBeLessThan(2e-3);
    expect(uAfter[0]).toBe(flatTrace.u[0]);
    expect(uAfter[0]).toBeCloseTo(1.65, 12);
    expect(Math.max(...uAfter)).toBeLessThan(2);
    expect(Math.min(...uAfter)).toBeGreaterThan(0.4);
    expect(Math.abs(uAfter.at(-1)! - 1)).toBeLessThan(5e-3);
  });
});

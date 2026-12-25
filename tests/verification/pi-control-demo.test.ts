/**
 * 连续二阶系统 + 离散采样 PI 控制器 demo（examples/demo-pi-controller.json）回归：
 * Schema 校验 → 编译（ZOH 采样保持 + 连续对象）→ Euler 求解器闭环仿真 →
 * 与独立参考实现（精确 ZOH 采样 PI + RK4 对象积分）逐采样点比对 → 闭环指标检查。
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

const MODEL_PATH = fileURLToPath(new URL('../../examples/demo-pi-controller.json', import.meta.url));

function loadDemo(): ModelDocument {
  return JSON.parse(readFileSync(MODEL_PATH, 'utf8')) as ModelDocument;
}

interface SimResult {
  y: number[];
  i: number[];
  u: number[];
  ticks: number;
  Ts: number;
  h: number;
  kmin: number;
}

function simulate(doc: ModelDocument): SimResult {
  const result = compile(doc.semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const plan = result.computePlan!;
  const exe = result.executable!;
  const c = Object.fromEntries(
    Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value as number]),
  );
  const Ts = c.Ts!;
  const h = exe.tick!.h!;
  const kmin = exe.tick!.k_min!;
  const stop = doc.semantic.config.solver.stop!;
  const ticks = Math.round(stop / Ts);
  expect(kmin * h).toBeCloseTo(Ts, 12);

  const posIdx = exe.stateLayout.continuous.find((e) => e.blockId === 'plant_i_x')!.index;
  const iIdx = exe.stateLayout.zoh.find((e) => e.blockId === 'hold_i')!.index;
  const uIdx = exe.stateLayout.zoh.find((e) => e.blockId === 'hold_u')!.index;
  const solver = createEulerSolver(exe, {
    continuousEval: createInterpreter(exe.continuousPlan).eval,
    discreteEval: createInterpreter(plan).eval,
  });
  const y = [solver.snapshot.continuous[posIdx]!];
  const i: number[] = [];
  const u: number[] = [];
  for (let k = 0; k < ticks; k += 1) {
    for (let s = 0; s < kmin; s += 1) {
      solver.step();
      if (s === 0) {
        i.push(solver.snapshot.zoh[iIdx]!);
        u.push(solver.snapshot.zoh[uIdx]!);
      }
    }
    y.push(solver.snapshot.continuous[posIdx]!);
  }
  return { y, i, u, ticks, Ts, h, kmin };
}

/** 独立参考：精确 ZOH 采样 PI + RK4 细步长积分二阶对象 */
function reference(doc: ModelDocument, ticks: number): { y: number[]; i: number[]; u: number[] } {
  const c = Object.fromEntries(
    Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value as number]),
  );
  const wn2 = c.wn2!;
  const twoZetaWn = c.two_zeta_wn!;
  const r = c.r!;
  const kp = c.kp!;
  const ki = c.ki!;
  const Ts = c.Ts!;
  const accel = (y: number, v: number, u: number): number => wn2 * (u - y) - twoZetaWn * v;
  const rk4 = (y: number, v: number, u: number, dt: number): [number, number] => {
    const k1y = v;
    const k1v = accel(y, v, u);
    const k2y = v + 0.5 * dt * k1v;
    const k2v = accel(y + 0.5 * dt * k1y, v + 0.5 * dt * k1v, u);
    const k3y = v + 0.5 * dt * k2v;
    const k3v = accel(y + 0.5 * dt * k2y, v + 0.5 * dt * k2v, u);
    const k4y = v + dt * k3v;
    const k4v = accel(y + dt * k3y, v + dt * k3v, u);
    return [
      y + (dt / 6) * (k1y + 2 * k2y + 2 * k3y + k4y),
      v + (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v),
    ];
  };
  const y = [0];
  const i: number[] = [];
  const u: number[] = [];
  let py = 0;
  let pv = 0;
  let I = 0;
  for (let k = 0; k < ticks; k += 1) {
    const e = r - py;
    I += ki * Ts * e;
    const uu = kp * e + I;
    i.push(I);
    u.push(uu);
    const sub = 200;
    const dt = Ts / sub;
    for (let s = 0; s < sub; s += 1) {
      [py, pv] = rk4(py, pv, uu, dt);
    }
    y.push(py);
  }
  return { y, i, u };
}

describe('demo：连续二阶系统 + 离散采样 PI 控制器', () => {
  it('ModelDocument 通过 Schema 校验且编译成功：连续对象 + 两个 ZOH 采样保持寄存器', () => {
    const doc = loadDemo();
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const exe = result.executable!;
    expect(exe.stateLayout.continuous.map((e) => e.blockId)).toEqual(['plant_i_v', 'plant_i_x']);
    expect(exe.stateLayout.zoh.map((e) => e.blockId)).toEqual(['hold_i', 'hold_u']);
    expect(exe.tick).toMatchObject({ h: 0.00025, T_min: 0.05, k_min: 200 });
    // 控制器离散更新与对象动力学都在连续/边界计划中求值（ZOH 作为节拍寄存器）
    const ops = result.computePlan!.nodes.map((n) => n.op);
    expect(ops).toEqual([]);
    expect(exe.continuousPlan.nodes.length).toBeGreaterThan(0);
  });

  it('闭环采样值、积分状态与控制量均与独立参考一致，且离散 PI 更新律精确成立', () => {
    const doc = loadDemo();
    const c = Object.fromEntries(
    Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value as number]),
  );
    const sim = simulate(doc);
    const ref = reference(doc, sim.ticks);

    let maxYErr = 0;
    let maxIErr = 0;
    let maxUErr = 0;
    let maxUpdateResidual = 0;
    let maxOutputResidual = 0;
    for (let k = 0; k <= sim.ticks; k += 1) {
      maxYErr = Math.max(maxYErr, Math.abs(sim.y[k]! - ref.y[k]!));
    }
    for (let k = 0; k < sim.ticks; k += 1) {
      maxIErr = Math.max(maxIErr, Math.abs(sim.i[k]! - ref.i[k]!));
      maxUErr = Math.max(maxUErr, Math.abs(sim.u[k]! - ref.u[k]!));
      const e = c.r! - sim.y[k]!;
      const prevI = k === 0 ? 0 : sim.i[k - 1]!;
      maxUpdateResidual = Math.max(maxUpdateResidual, Math.abs(sim.i[k]! - (prevI + c.ki! * c.Ts! * e)));
      maxOutputResidual = Math.max(maxOutputResidual, Math.abs(sim.u[k]! - (c.kp! * e + sim.i[k]!)));
    }
    expect(maxYErr).toBeLessThan(2e-3);
    expect(maxIErr).toBeLessThan(5e-3);
    expect(maxUErr).toBeLessThan(5e-3);
    expect(maxUpdateResidual).toBeLessThan(1e-12);
    expect(maxOutputResidual).toBeLessThan(1e-12);

    // 闭环性能：稳定收敛、有限超调、峰值时刻与调节时间符合设计预期
    const peak = Math.max(...sim.y);
    const tPeak = sim.y.indexOf(peak) * sim.Ts;
    const overshoot = (peak - c.r!) / c.r!;
    expect(overshoot).toBeGreaterThan(0.04);
    expect(overshoot).toBeLessThan(0.2);
    expect(tPeak).toBeGreaterThan(0.5);
    expect(tPeak).toBeLessThan(0.7);
    expect(Math.abs(sim.y[sim.ticks]! - c.r!)).toBeLessThan(5e-3);
  });

  it('重复运行逐位一致，且 h 加倍后与参考的偏差按一阶 Euler 预期增大', () => {
    const doc = loadDemo();
    const a = simulate(doc);
    const b = simulate(doc);
    expect(b.y).toEqual(a.y);
    expect(b.i).toEqual(a.i);
    expect(b.u).toEqual(a.u);

    const coarseDoc: ModelDocument = {
      ...doc,
      semantic: {
        ...doc.semantic,
        config: {
          solver: { ...doc.semantic.config.solver, h: doc.semantic.config.solver.h! * 2 },
        },
      },
    };
    const coarse = simulate(coarseDoc);
    const ref = reference(doc, a.ticks);
    const fineErr = Math.max(...a.y.map((y, k) => Math.abs(y - ref.y[k]!)));
    const coarseErr = Math.max(...coarse.y.map((y, k) => Math.abs(y - ref.y[k]!)));
    expect(coarseErr).toBeGreaterThan(fineErr * 1.6);
    expect(coarseErr).toBeLessThan(fineErr * 2.4);
  });
});

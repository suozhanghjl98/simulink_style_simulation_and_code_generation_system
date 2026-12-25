#!/usr/bin/env node
/**
 * 连续二阶系统 + 离散采样 PI 控制器 demo 验证脚本：
 *
 *   node --experimental-transform-types scripts/demo-pi-control.mjs
 *
 * 模型：examples/demo-pi-controller.json
 *  - 连续被控对象：G(s)=ωn²/(s²+2ζωn·s+ωn²)，ωn=4 rad/s，ζ=0.7（两个 1/s 状态 y、v）；
 *  - 离散 PI：采样周期 Ts=0.05 s，e[k]=r−y(kTs)，I[k]=I[k−1]+Ki·Ts·e[k]，
 *    u[k]=Kp·e[k]+I[k]，ZOH 在 k·Ts 锁存积分状态与控制量并保持到下一拍；
 *  - 连续侧固定步长 Euler h=0.25 ms（每个采样周期 200 步）。
 *
 * 验证流程：Schema 校验 → 编译 → 真实 Euler 求解器运行 → 与独立参考实现
 * （精确 ZOH 采样 PI + RK4 细步长积分对象）逐采样点比对 → 闭环性能指标检查。
 */
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@ode/contracts') {
      return {
        url: pathToFileURL(path.join(ROOT, 'packages', 'contracts', 'src', 'index.ts')).href,
        shortCircuit: true,
      };
    }
    if (specifier.startsWith('.') && context.parentURL !== undefined) {
      const parent = fileURLToPath(context.parentURL);
      let candidate = path.resolve(path.dirname(parent), specifier);
      if (path.extname(candidate) === '' && fs.existsSync(`${candidate}.ts`)) {
        candidate = `${candidate}.ts`;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const raw = fs.readFileSync(fileURLToPath(url), 'utf8');
      const source = raw.replace(
        /(from\s+['"][^'"]+\.json['"])(?!\s+with)/g,
        "$1 with { type: 'json' }",
      );
      return { format: 'module-typescript', source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { validateModelDocument, formatViolations } = await import('../packages/contracts/src/index.ts');
const { compile } = await import('../packages/compiler/src/index.ts');
const { createInterpreter } = await import('../runtime/solver/interp.ts');
const { createEulerSolver } = await import('../runtime/solver/euler.ts');

const MODEL_PATH = path.join(ROOT, 'examples', 'demo-pi-controller.json');
const doc = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));

/* ---------------- 1) Schema 校验与编译 ---------------- */
const schemaReport = validateModelDocument(doc);
if (schemaReport.length > 0) {
  console.error('Schema 校验失败:\n' + formatViolations(schemaReport));
  process.exit(1);
}
const result = compile(doc.semantic, { cache: false });
if (!result.ok || !result.computePlan || !result.executable) {
  console.error('编译失败:');
  for (const d of result.diagnostics) console.error(`  ${d.code} ${d.message}`);
  process.exit(1);
}
const plan = result.computePlan;
const exe = result.executable;
const c = Object.fromEntries(Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value]));
const { wn2, two_zeta_wn, r, kp, ki, Ts } = c;
const h = exe.tick?.h ?? doc.semantic.config.solver.h;
const kmin = exe.tick?.k_min ?? Math.round(Ts / h);
const stop = doc.semantic.config.solver.stop;
const steps = Math.round(stop / h);
const ticks = Math.round(stop / Ts);
if (Math.abs(kmin * h - Ts) > 1e-12) {
  console.error(`采样周期不一致: k_min*h=${kmin * h} Ts=${Ts}`);
  process.exit(1);
}
const contId = (blockId) => {
  const entry = exe.stateLayout.continuous.find((e) => e.blockId === blockId);
  if (!entry) throw new Error(`找不到连续状态 ${blockId}`);
  return entry.index;
};
const zohId = (blockId) => {
  const entry = exe.stateLayout.zoh.find((e) => e.blockId === blockId);
  if (!entry) throw new Error(`找不到 ZOH 状态 ${blockId}`);
  return entry.index;
};
const posIdx = contId('plant_i_x');
const velIdx = contId('plant_i_v');
const iIdx = zohId('hold_i');
const uIdx = zohId('hold_u');

console.log(`[compile] ok  blocks=${doc.semantic.blocks.map((b) => `${b.id}:${b.type}`).join(', ')}`);
console.log(`[tick]    h=${h} s  Ts=${Ts} s  k_min=${kmin}  stop=${stop} s`);
console.log(`[plan]    continuous nodes=${exe.continuousPlan.nodes.length}  discrete nodes=${plan.nodes.length}  zoh=${exe.stateLayout.zoh.map((e) => e.id).join(', ')}`);

/* ---------------- 2) 独立参考实现（精确 ZOH 采样 PI + RK4 对象） ---------------- */
function plantAccel(y, v, u) {
  return wn2 * (u - y) - two_zeta_wn * v;
}
function rk4(y, v, u, dt) {
  const k1y = v;
  const k1v = plantAccel(y, v, u);
  const k2y = v + 0.5 * dt * k1v;
  const k2v = plantAccel(y + 0.5 * dt * k1y, v + 0.5 * dt * k1v, u);
  const k3y = v + 0.5 * dt * k2v;
  const k3v = plantAccel(y + 0.5 * dt * k2y, v + 0.5 * dt * k2v, u);
  const k4y = v + dt * k3v;
  const k4v = plantAccel(y + dt * k3y, v + dt * k3v, u);
  return [
    y + (dt / 6) * (k1y + 2 * k2y + 2 * k3y + k4y),
    v + (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v),
  ];
}

const yRef = [0];
const iRef = [];
const uRef = [];
{
  let y = 0;
  let v = 0;
  let I = 0;
  const sub = 200;
  const dt = Ts / sub;
  for (let k = 0; k < ticks; k += 1) {
    const e = r - y;
    I += ki * Ts * e;
    const u = kp * e + I;
    iRef.push(I);
    uRef.push(u);
    for (let s = 0; s < sub; s += 1) {
      [y, v] = rk4(y, v, u, dt);
    }
    yRef.push(y);
  }
}

/* ---------------- 3) 真实内核仿真并逐采样点采集 ---------------- */
const solver = createEulerSolver(exe, {
  continuousEval: createInterpreter(exe.continuousPlan).eval,
  discreteEval: createInterpreter(plan).eval,
});
const simY = [solver.snapshot.continuous[posIdx]];
const simI = [];
const simU = [];
for (let k = 0; k < ticks; k += 1) {
  for (let s = 0; s < kmin; s += 1) {
    solver.step();
    if (s === 0) {
      // 节拍开头 ZOH 锁存完成：此时保持值即本拍控制器更新结果 I[k]、u[k]
      simI.push(solver.snapshot.zoh[iIdx]);
      simU.push(solver.snapshot.zoh[uIdx]);
    }
  }
  simY.push(solver.snapshot.continuous[posIdx]);
}

/* ---------------- 4) 比对与指标 ---------------- */
let maxYErr = 0;
let tMax = 0;
let maxIErr = 0;
let maxUErr = 0;
let maxUpdateResidual = 0;
let maxOutputResidual = 0;
let peak = -Infinity;
let tPeak = 0;
for (let k = 0; k <= ticks; k += 1) {
  const err = Math.abs(simY[k] - yRef[k]);
  if (err > maxYErr) {
    maxYErr = err;
    tMax = k * Ts;
  }
  if (simY[k] > peak) {
    peak = simY[k];
    tPeak = k * Ts;
  }
}
for (let k = 0; k < ticks; k += 1) {
  maxIErr = Math.max(maxIErr, Math.abs(simI[k] - iRef[k]));
  maxUErr = Math.max(maxUErr, Math.abs(simU[k] - uRef[k]));
  const e = r - simY[k];
  const prevI = k === 0 ? 0 : simI[k - 1];
  maxUpdateResidual = Math.max(maxUpdateResidual, Math.abs(simI[k] - (prevI + ki * Ts * e)));
  maxOutputResidual = Math.max(maxOutputResidual, Math.abs(simU[k] - (kp * e + simI[k])));
}
let settleTime = stop;
{
  let lastOut = 0;
  for (let k = 0; k <= ticks; k += 1) {
    if (Math.abs(simY[k] - r) > 0.02 * Math.abs(r)) lastOut = k * Ts;
  }
  settleTime = lastOut === 0 ? 0 : lastOut + Ts;
}
const overshoot = (peak - r) / r;
const finalError = Math.abs(simY[ticks] - r);

console.log('\n[t]     y(sim)      y(ref)       e=r-y       I[k]        u[k]');
for (let k = 0; k <= ticks; k += 4) {
  const y = simY[k];
  const I = k < ticks ? simI[k] : NaN;
  const u = k < ticks ? simU[k] : NaN;
  console.log(
    `${(k * Ts).toFixed(2).padStart(4)}   ` +
    `${y.toFixed(6).padStart(10)}  ${yRef[k].toFixed(6).padStart(10)}  ` +
    `${(r - y).toFixed(6).padStart(10)}  ` +
    `${(Number.isNaN(I) ? '   -    ' : I.toFixed(6).padStart(9))}  ` +
    `${(Number.isNaN(u) ? '   -    ' : u.toFixed(6).padStart(9))}`,
  );
}

console.log('\n[指标]');
console.log(`  与独立参考最大偏差 max|y_sim-y_ref| = ${maxYErr.toExponential(3)}（t=${tMax.toFixed(2)} s，h=${h} s Euler）`);
console.log(`  控制器状态偏差 max|I_sim-I_ref| = ${maxIErr.toExponential(3)}，max|u_sim-u_ref| = ${maxUErr.toExponential(3)}`);
console.log(`  控制器离散更新残差 = ${maxUpdateResidual.toExponential(3)}，输出律残差 = ${maxOutputResidual.toExponential(3)}`);
console.log(`  峰值 y_max = ${peak.toFixed(6)} @ t=${tPeak.toFixed(2)} s，超调 = ${(overshoot * 100).toFixed(2)}%`);
console.log(`  2% 调节时间 ≈ ${settleTime.toFixed(2)} s，终值误差 |y(${stop})-r| = ${finalError.toExponential(3)}`);
console.log(`  ZOH 保持采样点数 = ${ticks}，每采样周期连续步数 = ${kmin}`);

const PASS = {
  '与独立参考一致（< 2e-3）': maxYErr < 2e-3,
  '控制器状态与参考一致（< 5e-3）': maxIErr < 5e-3 && maxUErr < 5e-3,
  '离散 PI 更新律精确成立（< 1e-12）': maxUpdateResidual < 1e-12 && maxOutputResidual < 1e-12,
  '闭环稳定收敛（终值误差 < 5e-3）': finalError < 5e-3,
  '存在有限超调（4%..20%）': overshoot > 0.04 && overshoot < 0.2,
  '峰值时刻在 0.5..0.7 s': tPeak > 0.5 && tPeak < 0.7,
};
let ok = true;
console.log('\n[check]');
for (const [name, pass] of Object.entries(PASS)) {
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) ok = false;
}
if (!ok) {
  console.error('\nDEMO 检查失败');
  process.exit(1);
}
console.log('\nDEMO 检查通过');

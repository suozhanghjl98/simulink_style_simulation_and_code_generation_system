#!/usr/bin/env node
/**
 * 连续二阶系统 + 离散采样 PI + Compute PWM 调制 demo 验证脚本：
 *
 *   node --experimental-transform-types scripts/demo-pwm-control.mjs
 *
 * 模型：examples/demo-pwm-controller.json
 *  - 连续被控对象：G(s)=ωn²/(s²+2ζωn·s+ωn²)，ωn=4 rad/s，ζ=0.7（状态 y、v）；
 *  - 给定参考 r(t) 为阶跃指令序列（Compute + 时间积分器 t=∫1dt）：
 *      0（t<0.2 s）→ 1.0（0.2 s≤t<3.4 s）→ −0.5（t≥3.4 s），
 *      r(t)=r0+(r1−r0)·1[t≥t_step1]+(r2−r1)·1[t≥t_step2]；
 *  - 离散 PI：采样周期 Ts=0.05 s，e[k]=r(kTs)−y(kTs)，I[k]=I[k−1]+Ki·Ts·e[k]，
 *    u_cmd[k]=Kp·e[k]+I[k]，ZOH 在 k·Ts 锁存积分状态与控制指令；
 *  - PWM 调制（Compute 实现）：
 *      时间积分器 t=∫1dt（clock_t，x'=1, x0=0）→ 三角载波
 *      tri(t)=Vdc·(1−4|frac(fpwm·t)−0.5|)，fpwm=60 Hz，±Vdc=3 V；
 *      调制余量 m=u_cmd−tri（mod_res）；开关电压 v_pwm=Vdc·sign(m)（pwm_sw）；
 *  - 过零点检测：对三角载波（观测探针 obs_carrier，即 PWM 比较所用载波）做
 *    运行时零检测器 ZeroCrossingDetector / detectZeroCrossings 流式/批量检测，
 *    验证载波相位与对称性；PWM 输出边沿与解析载波–u_cmd 交点逐次比对
 *    （不再比较调制余量 m）；
 *  - 连续侧固定步长 Euler h=0.025 ms（每个 PWM 周期 666.67 步，每个采样周期 2000 步），
 *    仿真 0–6.8 s，覆盖正向阶跃（0→1）与反向阶跃（1→−0.5）两段跟踪测试。
 *
 * 验证流程：Schema 校验 → 编译 → 真实 Euler 求解器运行 → 与独立参考实现
 * （精确 ZOH 采样 PI + 细步长连续 PWM 对象积分）逐采样点比对 →
 * 过零点事件/方向/时刻比对 → 闭环性能指标检查。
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
const { detectZeroCrossings, ZeroCrossingDetector } = await import('../runtime/solver/zeroCrossing.ts');

const MODEL_PATH = path.join(ROOT, 'examples', 'demo-pwm-controller.json');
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
const { wn2, two_zeta_wn, r0, r1, r2, t_step1, t_step2, kp, ki, Ts, fpwm, vdc } = c;
/** 给定参考阶跃指令（与模型 Compute 体同构；模型加 t_eps 仅用于对齐离散步边界） */
const refAt = (t) =>
  r0 + (r1 - r0) * (t >= t_step1 ? 1 : 0) + (r2 - r1) * (t >= t_step2 ? 1 : 0);
const kStep1 = Math.round(t_step1 / Ts);
const kStep2 = Math.round(t_step2 / Ts);
const h = exe.tick?.h ?? doc.semantic.config.solver.h;
const kmin = exe.tick?.k_min ?? Math.round(Ts / h);
const stop = doc.semantic.config.solver.stop;
const steps = Math.round(stop / h);
const ticks = Math.round(stop / Ts);
const Tc = 1 / fpwm;
const periodsPerTick = Math.round(Ts / Tc);
if (Math.abs(kmin * h - Ts) > 1e-12) {
  console.error(`采样周期不一致: k_min*h=${kmin * h} Ts=${Ts}`);
  process.exit(1);
}
if (Math.abs(periodsPerTick * Tc - Ts) > 1e-12) {
  console.error(`载波周期与采样周期不整除: Ts/Tc=${Ts / Tc}`);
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

const bodyOf = (id) => doc.semantic.blocks.find((b) => b.id === id)?.params?.body ?? '';
console.log(`[compile] ok  blocks=${doc.semantic.blocks.length}  probes=${exe.probes.length}`);
console.log(`[tick]    h=${h} s  Ts=${Ts} s  k_min=${kmin}  pwm Tc=${Tc.toFixed(6)} s (${(Tc / h).toFixed(2)} 步/周期)  stop=${stop} s`);
console.log(`[plan]    continuous nodes=${exe.continuousPlan.nodes.length}  discrete nodes=${plan.nodes.length}  zoh=${exe.stateLayout.zoh.map((e) => e.id).join(', ')}`);
console.log(`[pwm]     time=counter(∫1dt)  carrier=${JSON.stringify(bodyOf('carrier'))}`);
console.log(`          residual=${JSON.stringify(bodyOf('mod_res'))}  switch=${JSON.stringify(bodyOf('pwm_sw'))}`);
console.log(`[ref]     step=${JSON.stringify(bodyOf('ref_cmd'))}`);
console.log(`          r0=${r0} → r1=${r1} @${t_step1}s → r2=${r2} @${t_step2}s（Tick k=${kStep1}, ${kStep2}）`);
console.log(`[probes]  ${exe.probes.map((p) => `${p.id}(${p.group})`).join(', ')}`);

/* ---------------- 2) 真实内核仿真并采集 ---------------- */
const solver = createEulerSolver(exe, {
  continuousEval: createInterpreter(exe.continuousPlan).eval,
  discreteEval: createInterpreter(plan).eval,
});
const probeIds = exe.probes.map((p) => p.id);
const series = Object.fromEntries(probeIds.map((id) => [id, new Float64Array(steps)]));
const tGrid = new Float64Array(steps);
const simY = [solver.snapshot.continuous[posIdx]];
const simI = [];
const simU = [];
let n = 0;
for (let k = 0; k < ticks; k += 1) {
  for (let s = 0; s < kmin; s += 1) {
    const st = solver.step();
    tGrid[n] = n * h;
    for (const id of probeIds) series[id][n] = st.probes[id];
    n += 1;
    if (s === 0) {
      // 节拍开头 ZOH 锁存完成：保持值即本拍控制器更新结果 I[k]、u_cmd[k]
      simI.push(solver.snapshot.zoh[iIdx]);
      simU.push(solver.snapshot.zoh[uIdx]);
    }
  }
  simY.push(solver.snapshot.continuous[posIdx]);
}

/* ---------------- 3) 独立参考实现（精确 ZOH 采样 PI + 细步长连续 PWM 对象） ---------------- */
function carrierAt(t) {
  const ph = t * fpwm - Math.floor(t * fpwm);
  return vdc * (1 - 4 * Math.abs(ph - 0.5));
}
function accel(y, v, vpwm) {
  return wn2 * (vpwm - y) - two_zeta_wn * v;
}
function rk4(y, v, vpwm, dt) {
  const k1y = v;
  const k1v = accel(y, v, vpwm);
  const k2y = v + 0.5 * dt * k1v;
  const k2v = accel(y + 0.5 * dt * k1y, v + 0.5 * dt * k1v, vpwm);
  const k3y = v + 0.5 * dt * k2v;
  const k3v = accel(y + 0.5 * dt * k2y, v + 0.5 * dt * k2v, vpwm);
  const k4y = v + dt * k3v;
  const k4v = accel(y + dt * k3y, v + dt * k3v, vpwm);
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
  const sub = 2000; // 25 us 细步长，连续 PWM 边沿量化误差 ≤ 25 us
  const dt = Ts / sub;
  for (let k = 0; k < ticks; k += 1) {
    const e = refAt(k * Ts) - y;
    I += ki * Ts * e;
    const u = kp * e + I;
    iRef.push(I);
    uRef.push(u);
    for (let s = 0; s < sub; s += 1) {
      const tau = k * Ts + s * dt;
      const tri = carrierAt(tau);
      const vpwm = vdc * Math.sign(u - tri);
      [y, v] = rk4(y, v, vpwm, dt);
    }
    yRef.push(y);
  }
}

/* ---------------- 4) 闭环比对与阶跃跟踪指标 ---------------- */
let maxYErr = 0;
let tMax = 0;
let maxUErr = 0;
for (let k = 0; k <= ticks; k += 1) {
  const err = Math.abs(simY[k] - yRef[k]);
  if (err > maxYErr) {
    maxYErr = err;
    tMax = k * Ts;
  }
}
for (let k = 0; k < ticks; k += 1) {
  maxUErr = Math.max(maxUErr, Math.abs(simU[k] - uRef[k]));
}
let maxUAbs = 0;
for (let k = 0; k < ticks; k += 1) maxUAbs = Math.max(maxUAbs, Math.abs(simU[k]));

/** 单段阶跃指标：kStart..kEnd（t=k·Ts），rPrev 为阶跃前值，rTgt 为目标值，tStep 为阶跃时刻 */
function stepMetrics(kStart, kEnd, rPrev, rTgt, tStep) {
  const amp = rTgt - rPrev;
  const band = 0.02 * Math.abs(amp);
  let extreme = simY[kStart];
  let tExt = kStart * Ts;
  for (let k = kStart; k <= kEnd; k += 1) {
    const val = simY[k];
    if (amp > 0 ? val > extreme : val < extreme) {
      extreme = val;
      tExt = k * Ts;
    }
  }
  // (极值 − 目标值)/阶跃幅值：正向阶跃为超调率，负向阶跃为下冲率，均以正数表示
  const overshoot = (extreme - rTgt) / amp;
  let lastOut = -1;
  for (let k = kStart; k <= kEnd; k += 1) {
    if (Math.abs(simY[k] - rTgt) > band) lastOut = k;
  }
  const settleTime = lastOut < 0 ? 0 : (lastOut + 1) * Ts - tStep;
  return {
    extreme,
    tPeak: tExt - tStep,
    overshoot,
    settleTime,
    settledInSegment: lastOut >= 0 && lastOut < kEnd,
    finalError: Math.abs(simY[kEnd] - rTgt),
  };
}
const step1 = stepMetrics(kStep1, kStep2, r0, r1, t_step1);
const step2 = stepMetrics(kStep2, ticks, r1, r2, t_step2);
let tailError2 = 0;
for (let k = ticks - 10; k <= ticks; k += 1) tailError2 = Math.max(tailError2, Math.abs(simY[k] - r2));

/* 参考探针 obs_r 与阶跃指令序列一致性（边界 ±2 步外精确；切换时刻在 ±2 步内落在名义时刻） */
const refSeries = series.obs_r;
let refProbeMaxDev = 0;
for (let i = 0; i < steps; i += 1) {
  const t = tGrid[i];
  if (Math.abs(t - t_step1) <= 2 * h || Math.abs(t - t_step2) <= 2 * h) continue;
  refProbeMaxDev = Math.max(refProbeMaxDev, Math.abs(refSeries[i] - refAt(t)));
}
let idxSw1 = -1;
let idxSw2 = -1;
for (let i = 0; i < steps; i += 1) {
  if (idxSw1 < 0 && Math.abs(refSeries[i] - r1) < 1e-12) {
    idxSw1 = i;
  } else if (idxSw1 >= 0 && Math.abs(refSeries[i] - r2) < 1e-12) {
    idxSw2 = i;
    break;
  }
}
const sw1Err = idxSw1 >= 0 ? Math.abs(tGrid[idxSw1] - t_step1) : NaN;
const sw2Err = idxSw2 >= 0 ? Math.abs(tGrid[idxSw2] - t_step2) : NaN;
const refProbeOK =
  idxSw1 >= 0 && idxSw2 >= 0 && sw1Err <= 2 * h && sw2Err <= 2 * h && refProbeMaxDev < 1e-12;

/* ---------------- 5) 载波探针、过零检测与 PWM 开关边沿 ---------------- */
const carrierSeries = series.obs_carrier;
const pwmSeries = series.obs_pwm;

// 5a) 载波探针与解析三角载波一致（图上画出的 tri 即调制所用载波）
let carrierProbeMaxDev = 0;
for (let i = 0; i < steps; i += 1) {
  carrierProbeMaxDev = Math.max(carrierProbeMaxDev, Math.abs(carrierSeries[i] - carrierAt(tGrid[i])));
}

// 5b) 载波过零检测：理想相位为 (k+0.25)/fpwm 上升、(k+0.75)/fpwm 下降
const carrierEvents = detectZeroCrossings(tGrid, carrierSeries);
const carrErrMax = { value: 0, time: NaN };
const carrIdeal = [];
for (let k = 0; k < Math.round(stop * fpwm); k += 1) {
  carrIdeal.push({ direction: 'rising', t: (k + 0.25) / fpwm });
  carrIdeal.push({ direction: 'falling', t: (k + 0.75) / fpwm });
}
let carrDirOK = carrierEvents.length === carrIdeal.length;
for (let i = 0; i < Math.min(carrierEvents.length, carrIdeal.length); i += 1) {
  const ev = carrierEvents[i];
  const ideal = carrIdeal[i];
  if (ev.direction !== ideal.direction) carrDirOK = false;
  const err = Math.abs(ev.tZero - ideal.t);
  if (err > carrErrMax.value) {
    carrErrMax.value = err;
    carrErrMax.time = ev.tZero;
  }
}

// 5c) 流式 ZeroCrossingDetector 与批量检测逐字段一致（对载波）
const streamDetector = new ZeroCrossingDetector();
for (let i = 0; i < steps; i += 1) streamDetector.push(tGrid[i], carrierSeries[i]);
const streamEvents = streamDetector.events;
const streamEqual = streamEvents.length === carrierEvents.length &&
  streamEvents.every((ev, i) => {
    const ref = carrierEvents[i];
    return ev.index === ref.index && ev.direction === ref.direction &&
      ev.tZero === ref.tZero && ev.t0 === ref.t0 && ev.t1 === ref.t1;
  });

// 5d) PWM 开关边沿（由 pwmSeries 电平跳变提取）与解析载波–u_cmd 交点比较
//     每个 tick 内 u_cmd 保持 simU[k]；|u_cmd|<Vdc 时每个载波周期穿越 2 次：
//     tri 上升沿穿越 u（m: +→−，PWM +Vdc→−Vdc，falling）t=base+(1+u/Vdc)·Tc/4
//     tri 下降沿穿越 u（m: −→+，PWM −Vdc→+Vdc，rising） t=base+(3−u/Vdc)·Tc/4
const pwmIdeal = [];
for (let k = 0; k < ticks; k += 1) {
  const u = simU[k];
  for (let j = 0; j < periodsPerTick; j += 1) {
    const base = k * Ts + j * Tc;
    pwmIdeal.push({ direction: 'falling', t: base + (1 + u / vdc) * Tc * 0.25 });
    pwmIdeal.push({ direction: 'rising', t: base + (3 - u / vdc) * Tc * 0.25 });
  }
}
pwmIdeal.sort((a, b) => a.t - b.t || (a.direction === b.direction ? 0 : a.direction === 'falling' ? -1 : 1));
const pwmEdges = [];
{
  let lastLevel = pwmSeries[0];
  for (let i = 1; i < steps; i += 1) {
    const level = pwmSeries[i];
    if (level === 0) continue; // sign(0)=0 的孤立零采样不构成电平切换
    if (level !== lastLevel) {
      pwmEdges.push({
        direction: level > lastLevel ? 'rising' : 'falling',
        t: tGrid[i],
        tPrev: tGrid[i - 1],
      });
      lastLevel = level;
    }
  }
}
let pwmDirOK = pwmEdges.length === pwmIdeal.length;
let pwmTimingOK = pwmEdges.length === pwmIdeal.length;
let pwmEdgeLagMax = 0;
for (let i = 0; i < Math.min(pwmEdges.length, pwmIdeal.length); i += 1) {
  const ev = pwmEdges[i];
  const ideal = pwmIdeal[i];
  if (ev.direction !== ideal.direction) pwmDirOK = false;
  // 理想交点应落在发生电平切换的相邻两个采样点之间
  if (ideal.t < ev.tPrev - 1e-12 || ideal.t > ev.t + 1e-12) pwmTimingOK = false;
  pwmEdgeLagMax = Math.max(pwmEdgeLagMax, ev.t - ideal.t);
}

/* ---------------- 6) 打印摘要 ---------------- */
console.log('\n[载波] tri(t)=Vdc·(1−4|frac(fpwm·t)−0.5|)，Vdc=' + String(vdc) + ' V，fpwm=' + String(fpwm) + ' Hz，Tc=' + (Tc * 1000).toFixed(3) + ' ms（每周期 ' + (Tc / h).toFixed(2) + ' 步）');
const wfSamples = 16;
const wfIdx = [];
for (let j = 0; j <= wfSamples; j += 1) {
  wfIdx.push(Math.min(steps - 1, Math.round((j * Tc) / (wfSamples * h))));
}
console.log('  首周期实测波形（探针 obs_carrier / obs_pwm 采样）：');
console.log('    t(ms)   :' + wfIdx.map((n) => (tGrid[n] * 1000).toFixed(3).padStart(8)).join(''));
console.log('    tri(V)  :' + wfIdx.map((n) => carrierSeries[n].toFixed(3).padStart(8)).join(''));
console.log('    v_pwm(V):' + wfIdx.map((n) => pwmSeries[n].toFixed(1).padStart(8)).join(''));

console.log('\n[t]     r(t)        y(sim)      y(ref)       e=r-y       I[k]        u_cmd');
for (let k = 0; k <= ticks; k += 4) {
  const t = k * Ts;
  const r = refAt(t);
  const y = simY[k];
  const yRefVal = yRef[k];
  const I = k < ticks ? simI[k] : NaN;
  const u = k < ticks ? simU[k] : NaN;
  console.log(
    `${t.toFixed(2).padStart(4)}   ` +
    `${r.toFixed(3).padStart(6)}  ` +
    `${y.toFixed(6).padStart(10)}  ${yRefVal.toFixed(6).padStart(10)}  ` +
    `${(r - y).toFixed(6).padStart(10)}  ` +
    `${(Number.isNaN(I) ? '    -     ' : I.toFixed(6).padStart(9))}  ` +
    `${(Number.isNaN(u) ? '    -     ' : u.toFixed(6).padStart(9))}`,
  );
}

console.log('\n[PWM 载波与开关]');
console.log(`  载波探针与解析 tri(t) 最大偏差 = ${carrierProbeMaxDev.toExponential(3)} V`);
console.log(`  三角载波 tri：过零事件 ${carrierEvents.length} / 期望 ${carrIdeal.length}，方向序列 ${carrDirOK ? '一致' : '不一致'}，最大时刻误差 ${carrErrMax.value.toExponential(3)} s`);
console.log(`  流式/批量载波过零检测一致：${streamEqual ? '是' : '否'}`);
console.log(`  PWM 输出电压边沿 ${pwmEdges.length} 次 / 期望 ${pwmIdeal.length}，方向序列 ${pwmDirOK ? '一致' : '不一致'}，交点落在切换采样区间内：${pwmTimingOK ? '是' : '否'}，最大采样滞后 ${pwmEdgeLagMax.toExponential(3)} s`);
const firstFallEdges = pwmEdges.filter((e) => e.direction === 'falling').slice(0, 3);
const firstRiseEdges = pwmEdges.filter((e) => e.direction === 'rising').slice(0, 3);
console.log(`  前 3 个 PWM 下降沿（+Vdc→−Vdc）：${firstFallEdges.map((e) => e.t.toFixed(6)).join(', ')} s`);
console.log(`  前 3 个 PWM 上升沿（−Vdc→+Vdc）：${firstRiseEdges.map((e) => e.t.toFixed(6)).join(', ')} s`);
console.log(`  |u_cmd| 最大 = ${maxUAbs.toFixed(4)} V < Vdc=${String(vdc)} V（线性调制区，未饱和）`);

console.log('\n[闭环与阶跃跟踪]');
console.log(`  与独立参考最大偏差 max|y_sim-y_ref| = ${maxYErr.toExponential(3)}（t=${tMax.toFixed(2)} s）`);
console.log(`  控制指令偏差 max|u_sim-u_ref| = ${maxUErr.toExponential(3)}`);
console.log(`  阶跃 1（r: ${r0}→${r1} @ t=${t_step1} s）：峰值 y_max=${step1.extreme.toFixed(6)} @ 阶跃后 +${step1.tPeak.toFixed(2)} s，超调=${(step1.overshoot * 100).toFixed(2)}%，2% 调节时间≈${step1.settleTime.toFixed(2)} s，段末误差=${step1.finalError.toExponential(3)}`);
console.log(`  阶跃 2（r: ${r1}→${r2} @ t=${t_step2} s）：谷值 y_min=${step2.extreme.toFixed(6)} @ 阶跃后 +${step2.tPeak.toFixed(2)} s，下冲=${(step2.overshoot * 100).toFixed(2)}%，2% 调节时间≈${step2.settleTime.toFixed(2)} s，终值误差=${step2.finalError.toExponential(3)}（末 0.5 s 最大 ${tailError2.toExponential(3)}）`);
console.log(`  给定参考探针 obs_r：第一次阶跃时刻误差 ${sw1Err.toExponential(3)} s，第二次 ${sw2Err.toExponential(3)} s，边界外与解析阶梯最大偏差 ${refProbeMaxDev.toExponential(3)}`);

const PASS = {
  'Schema 校验通过且编译成功': true,
  'PWM 节点由 Compute 实现（含 mod/abs/sign）': ['mod', 'abs', 'sign'].every((op) => exe.continuousPlan.nodes.some((node) => node.op === op)),
  '参考阶跃指令由 Compute 实现且切换时刻正确': refProbeOK,
  '与独立参考一致（闭环 y < 1e-3）': maxYErr < 1e-3,
  '控制器指令一致（< 2.5e-3）': maxUErr < 2.5e-3,
  '阶跃 1（0→1）跟踪：超调 4%..20%': step1.overshoot > 0.04 && step1.overshoot < 0.2,
  '阶跃 1 峰值时刻在 +0.5..+0.7 s': step1.tPeak > 0.5 && step1.tPeak < 0.7,
  '阶跃 1 在下一阶跃前进入 2% 误差带': step1.settledInSegment && step1.settleTime < t_step2 - t_step1,
  '阶跃 2（1→−0.5）跟踪：下冲 4%..20%': step2.overshoot > 0.04 && step2.overshoot < 0.2,
  '阶跃 2 峰值时刻在 +0.5..+0.7 s': step2.tPeak > 0.5 && step2.tPeak < 0.7,
  '阶跃 2 在仿真结束前进入 2% 误差带': step2.settledInSegment && step2.settleTime < stop - t_step2,
  '稳态跟踪误差 < 1e-2（两段段末及末 0.5 s）': step1.finalError < 1e-2 && step2.finalError < 1e-2 && tailError2 < 1e-2,
  '载波探针与解析三角载波一致（< 1e-6 V）': carrierProbeMaxDev < 1e-6,
  '载波过零检测：次数/方向/时刻正确': carrDirOK && carrErrMax.value < 2e-5,
  '流式与批量载波过零检测逐字段一致': streamEqual,
  'PWM 输出边沿与载波–u_cmd 交点一致（数量/方向/时刻）': pwmEdges.length === pwmIdeal.length && pwmDirOK && pwmTimingOK,
  '控制指令在载波幅值内（|u_cmd| < Vdc）': maxUAbs < vdc - 1e-9,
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

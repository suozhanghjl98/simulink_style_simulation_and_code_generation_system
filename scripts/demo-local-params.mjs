#!/usr/bin/env node
/**
 * 子模块局部参数 demo 验证脚本：
 *
 *   node --experimental-transform-types scripts/demo-local-params.mjs
 *
 * 模型：examples/demo-local-params.json
 *  - 局部参数声明在子模块定义内（类型由定义固定）：
 *      gain: float64（缺省 0.8）、steps: int32（无缺省，必须给定）、
 *      x0: float64（缺省 1，绑定 UnitDelay 初值）
 *  - 根作用域另有同名全局参数 gain = 100，用于对照“局部遮蔽全局”；
 *  - 同一子模块定义挂两个实例：A 只给 steps=2（gain/x0 走缺省），
 *      B 给 gain=0.4、steps=2；内部计算 y[k+1] = gain^steps · y[k] + u；
 *  - 验证流程：Schema 校验 → 编译并检查局部参数内联常量 → 真实 Euler 求解器运行
 *      → 与手写递推参考逐拍比对。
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

const MODEL_PATH = path.join(ROOT, 'examples', 'demo-local-params.json');
const doc = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));
const sem = doc.semantic;
const def = sem.subsystems.def_iter;

/* ---------------- 0) 局部参数声明与实例给定值 ---------------- */
const declEntries = Object.entries(def.parameters ?? {});
const effective = (params) =>
  Object.fromEntries(
    declEntries.map(([name, decl]) => {
      const given = params?.[name];
      return [name, given !== undefined ? given : decl.default];
    }),
  );

console.log('[定义] def_iter 局部参数（类型由定义固定）');
for (const [name, decl] of declEntries) {
  const defText = decl.default === undefined ? '（无缺省 → 实例检查器必填）' : `缺省 ${decl.default}`;
  console.log(`  ${name.padEnd(6)} ${decl.type.padEnd(8)} ${defText}`);
}
console.log('\n[实例] Subsystem 块的 parameterValues 与生效值');
for (const block of sem.blocks.filter((b) => b.type === 'Subsystem')) {
  console.log(`  ${block.id}  检查器给定=${JSON.stringify(block.params.parameterValues ?? {})}`);
  console.log(`         生效=${JSON.stringify(effective(block.params.parameterValues ?? {}))}`);
}

/* ---------------- 1) Schema 校验与编译 ---------------- */
const schemaReport = validateModelDocument(doc);
const schemaViolations = schemaReport.errors ?? [];
if (schemaViolations.length > 0 || schemaReport.valid === false) {
  console.error('Schema 校验失败:\n' + formatViolations(schemaViolations));
  process.exit(1);
}
const result = compile(sem, { cache: false });
if (!result.ok || !result.computePlan || !result.executable) {
  console.error('编译失败:');
  for (const d of result.diagnostics) console.error(`  ${d.code} ${d.message}`);
  process.exit(1);
}
const plan = result.computePlan;
const exe = result.executable;
console.log(`\n[compile] ok  diagnostics=${JSON.stringify(result.diagnostics.map((d) => d.code))}`);

const localConstants = Object.fromEntries(
  Object.entries(plan.constants ?? {}).filter(([key]) => key.startsWith('__lp_')),
);
console.log('[展开] 局部参数按实例内联为常量（ComputePlan.constants）：');
for (const [key, value] of Object.entries(localConstants)) {
  console.log(`  ${key} = ${String(value)}`);
}
console.log(`[展开] 根作用域全局参数保留在参数常量表：gain = ${String(plan.constants?.gain)}`);

/* ---------------- 2) 真实求解器运行并逐拍比对 ---------------- */
const h = exe.config?.solver?.h ?? sem.config.solver.h;
const stop = sem.config.solver.stop ?? 1;
const steps = Math.round(stop / h);
const probes = exe.probes ?? [];
const probeIds = new Map(probes.map((p) => [p.name ?? p.id, p.id]));
const probeOf = (blockId) => {
  const name = sem.blocks.find((b) => b.id === blockId)?.params?.name ?? blockId;
  const id = probeIds.get(name);
  if (id === undefined) throw new Error(`找不到观测器探针 ${name}，现有=${JSON.stringify([...probeIds.keys()])}`);
  return id;
};
const probeMap = { a: probeOf('obs_a'), b: probeOf('obs_b'), g: probeOf('obs_g') };

const solver = createEulerSolver(exe, {
  continuousEval: createInterpreter(exe.continuousPlan).eval,
  discreteEval: createInterpreter(plan).eval,
});
const snapshots = solver.run(steps);

const paramsA = effective(sem.blocks.find((b) => b.id === 'sub_a').params.parameterValues);
const paramsB = effective(sem.blocks.find((b) => b.id === 'sub_b').params.parameterValues);
const factor = (p) => Math.pow(p.gain, p.steps);
const refA = [paramsA.x0];
const refB = [paramsB.x0];
for (let k = 0; k < steps; k += 1) {
  refA.push(factor(paramsA) * refA[k] + 1);
  refB.push(factor(paramsB) * refB[k] + 1);
}

console.log('\n[t]      A 子模块(模拟/参考)        B 子模块(模拟/参考)        根作用域 gain');
let maxErrA = 0;
let maxErrB = 0;
let maxErrG = 0;
for (let k = 0; k < steps; k += 1) {
  const snap = snapshots[k];
  const simA = snap.probes?.[probeMap.a] ?? NaN;
  const simB = snap.probes?.[probeMap.b] ?? NaN;
  const simG = snap.probes?.[probeMap.g] ?? NaN;
  // 离散拍：UnitDelay 初值为 x0，该拍计算并观测 y[k+1] = factor · y[k] + u
  maxErrA = Math.max(maxErrA, Math.abs(simA - refA[k + 1]));
  maxErrB = Math.max(maxErrB, Math.abs(simB - refB[k + 1]));
  maxErrG = Math.max(maxErrG, Math.abs(simG - 100));
  if (k % 2 === 0 || k === steps - 1) {
    console.log(
      `${(snap.time ?? k * h).toFixed(2).padStart(4)}   ` +
      `${simA.toFixed(6).padStart(9)} / ${refA[k + 1].toFixed(6).padStart(9)}   ` +
      `${simB.toFixed(6).padStart(9)} / ${refB[k + 1].toFixed(6).padStart(9)}   ` +
      `${simG.toFixed(1).padStart(6)}`,
    );
  }
}

const PASS = {
  'Schema 校验通过': schemaViolations.length === 0 && schemaReport.valid !== false,
  '编译无诊断': result.diagnostics.length === 0,
  '两实例局部常量互相独立且已内联': localConstants.__lp_sub_a_gain === 0.8 &&
    localConstants.__lp_sub_a_steps === 2 &&
    localConstants.__lp_sub_a_x0 === 1 &&
    localConstants.__lp_sub_b_gain === 0.4 &&
    localConstants.__lp_sub_b_steps === 2 &&
    localConstants.__lp_sub_b_x0 === 1,
  '缺省值生效（A 未给 gain/x0）': paramsA.gain === 0.8 && paramsA.x0 === 1,
  '全局 gain 保留为 100 且未被局部遮蔽影响': plan.constants?.gain === 100 && maxErrG < 1e-9,
  'A 与参考递推逐拍一致（< 1e-9）': maxErrA < 1e-9,
  'B 与参考递推逐拍一致（< 1e-9）': maxErrB < 1e-9,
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

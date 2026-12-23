#!/usr/bin/env node
/**
 * Python 风格运算符 demo 模型校验脚本：
 *
 *   node --experimental-transform-types scripts/demo-python-operators.mjs
 *
 * 流程：读取 examples/demo-python-operators.json → 校验/编译 → Euler 求解器推进 8 拍 →
 * 与脚本内置的 Python 语义参考递推逐位比对 → 生成 C99 并通过语句解释器逐位比对、
 * 检查静态不变式。模型函数体覆盖：% 地板模、// 地板除、** 幂、链式比较、
 * and/or/not 返回值语义。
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

const { compile } = await import('../packages/compiler/src/index.ts');
const { createInterpreter } = await import('../runtime/solver/interp.ts');
const { createEulerSolver } = await import('../runtime/solver/euler.ts');
const { generateC99 } = await import('../runtime/codegen/c99.ts');
const { checkC99Invariants, checkCodegenOrder } = await import('../runtime/codegen/report.ts');
const { runGeneratedModel } = await import('../runtime/codegen/harness/cSide.ts');

const MODEL_PATH = path.join(ROOT, 'examples', 'demo-python-operators.json');
const STEPS = 8;
const doc = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));

/* ---------------- 1) 编译 ---------------- */
const result = compile(doc.semantic, { cache: false });
if (!result.ok || !result.computePlan || !result.executable) {
  console.error('编译失败:');
  for (const d of result.diagnostics) console.error(`  ${d.code} ${d.message}`);
  process.exit(1);
}
const plan = result.computePlan;
console.log(`[compile] ok  path=${doc.semantic.blocks.map((b) => b.type).join(' → ')}  slots=${plan.slots}`);
console.log(`[plan]    ${plan.nodes.map((n) => `${n.op}(${n.in.join(',')})`).join(' ; ')}`);

/* ---------------- 2) 求解器运行 ---------------- */
const discreteInterp = createInterpreter(plan);
const continuousInterp = createInterpreter(result.executable.continuousPlan);
const solver = createEulerSolver(result.executable, {
  continuousEval: continuousInterp.eval,
  discreteEval: discreteInterp.eval,
});
const steps = solver.run(STEPS);
const simY = steps.map((s) => s.outputs.y);

/* ---------------- 3) 独立参考递推（Python 语义） ---------------- */
function reference(x) {
  const pyMod = (a, b) => a - b * Math.floor(a / b);
  const phase = pyMod(x + 0.8, 1.0);
  const pulse = 0.5 <= phase && phase < 0.75;
  const bucket = Math.floor(phase / 0.25);
  const gain = 1 + 2 * (pulse ? 0 : 1);
  const bias = bucket === 1 ? 0.25 : -0.5;
  return [phase, pulse, bucket, gain, bias, phase ** 2 * gain + bias];
}
let refX = doc.semantic.blocks.find((b) => b.type === 'UnitDelay').params.x0;
const refY = [];
console.log('\n[k]    phase    pulse bucket gain  bias     x[k+1]             y');
for (let k = 0; k < STEPS; k += 1) {
  const [phase, pulse, bucket, gain, bias, y] = reference(refX);
  refY.push(y);
  console.log(
    `${String(k).padStart(2)}  ${phase.toFixed(4)}  ${pulse ? ' 1  ' : ' 0  '}  ${String(bucket).padStart(2)}   ` +
    `${String(gain).padStart(2)}   ${bias.toFixed(2).padStart(5)}  ${y.toFixed(10).padStart(14)}  ${simY[k].toFixed(10)}`,
  );
  refX = y;
}

/* ---------------- 4) 逐位比对 + C99 生成/一致性 ---------------- */
let ok = true;
for (let k = 0; k < STEPS; k += 1) {
  if (!Object.is(simY[k], refY[k])) {
    ok = false;
    console.error(`不一致 k=${k}: 仿真=${simY[k]} 参考=${refY[k]}`);
  }
}
const generated = generateC99(plan, result.executable);
const invariants = checkC99Invariants(generated.code);
const order = checkCodegenOrder(generated.code);
const trace = runGeneratedModel(generated, {
  id: 'demo-python-operators',
  title: doc.name,
  plan,
  executable: result.executable,
  inputVectors: Array.from({ length: STEPS }, () => ({})),
  h: 0.1,
});
for (let k = 0; k < STEPS; k += 1) {
  const cY = trace.steps[k]?.outputs.y;
  if (!Object.is(cY, simY[k])) {
    ok = false;
    console.error(`C99 不一致 k=${k}: 生成代码=${cY} 解释执行=${simY[k]}`);
  }
}
if (invariants.length > 0 || order.length > 0) {
  ok = false;
  console.error('C99 静态检查失败:', invariants, order);
}

console.log(`\n[check] 解释执行 vs Python 语义参考: ${simY.every((v, i) => Object.is(v, refY[i])) ? '逐位一致' : '不一致'}`);
console.log(`[check] C99 生成 vs 解释执行: ${trace.steps.every((s, i) => Object.is(s.outputs.y, simY[i])) ? '逐位一致' : '不一致'}`);
console.log(`[check] C99 不变式/顺序检查: ${invariants.length === 0 && order.length === 0 ? '通过' : '失败'}`);
console.log(`[check] 包含算子: ${[...new Set(plan.nodes.map((n) => n.op))].join(', ')}`);
if (!ok) {
  console.error('\nDEMO 检查失败');
  process.exit(1);
}
console.log('\nDEMO 检查通过');

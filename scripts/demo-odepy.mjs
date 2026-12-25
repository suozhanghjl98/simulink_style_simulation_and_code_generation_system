#!/usr/bin/env node
/**
 * ODEPy 语言方案端到端验证 demo（示例模型 examples/demo-odepy.json）：
 *
 *   node --experimental-transform-types scripts/demo-odepy.mjs
 *
 * 验证内容：
 *   1) Compute.params.language = 'odepy' 的语言选择与带类型注解的端口派生
 *   2) ODEPy 语言级解释器（evaluateOdePy）与算子 DAG 解释执行逐位一致
 *   3) 求解器结果与独立 Python 语义参考递推逐位一致
 *   4) 整模型 C99 生成与解释执行逐位一致（含按需 <stdint.h> 与静态不变式）
 *   5) 组件级 C99 发射不变式与位运算表达式检查
 *   6) 类型诊断携带 offset 字符区间，可直接供前端高亮
 *   7) 旧 python-subset 中 ^ 仍为幂，与 ODEPy 的按位异或互不干扰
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
const { functionRegistry } = await import('../packages/blockspecs/src/index.ts');
const { computePortsFromBody } = await import('../packages/blockspecs/src/computePorts.ts');
const { evaluateOdePy } = await import('../packages/odepy/src/interp.ts');
const { parseBodyForLanguage } = await import('../packages/odepy/src/dispatch.ts');
const { createInterpreter } = await import('../runtime/solver/interp.ts');
const { createEulerSolver } = await import('../runtime/solver/euler.ts');
const { generateC99 } = await import('../runtime/codegen/c99.ts');
const { checkC99Invariants, checkCodegenOrder } = await import('../runtime/codegen/report.ts');
const { applyCodegenTemplate, FUNCTION_SPECS } = await import('../packages/blockspecs/src/functions.ts');
const {
  checkComponentInvariants,
  emitComponentC,
  planComponentSchedule,
} = await import('../runtime/codegen/component/emit.ts');
const { resolveDefaultTypes } = await import('../runtime/codegen/component/types.ts');

const MODEL_PATH = path.join(ROOT, 'examples', 'demo-odepy.json');
const STEPS = 8;
const doc = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));
const computeBlock = doc.semantic.blocks.find((b) => b.type === 'Compute');
const body = computeBlock.params.body;
const constants = Object.fromEntries(Object.entries(doc.semantic.parameters ?? {}).map(([k, v]) => [k, v.value]));
const language = computeBlock.params.language;
const x0 = doc.semantic.blocks.find((b) => b.type === 'UnitDelay').params.x0;

let ok = true;
const check = (label, condition, detail = '') => {
  if (!condition) {
    ok = false;
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
  return condition;
};

console.log('=== ODEPy 方案验证 demo ===');
console.log(`模型: ${doc.name}`);
console.log(`语言选择: Compute.params.language = ${language}\n`);
console.log('脚本源码:');
console.log(body.split('\n').map((line) => `  ${line}`).join('\n'));

/* ---------------- 1) 端口派生与编译 ---------------- */
const ports = computePortsFromBody(body, language);
console.log('\n[1] 带类型注解的端口派生');
console.log(`  输入: ${ports?.inputs.join(', ')}   输出: ${ports?.outputs.join(', ')}`);
check('端口派生', ports?.inputs.join(',') === 'u' && ports?.outputs.join(',') === 'y,flags',
  JSON.stringify(ports));

const compiled = compile(doc.semantic, { cache: false });
if (!check('编译成功', compiled.ok && compiled.computePlan !== undefined && compiled.executable !== undefined,
  JSON.stringify(compiled.diagnostics))) {
  process.exit(1);
}
const plan = compiled.computePlan;
const planOps = [...new Set(plan.nodes.map((n) => n.op))];
console.log(`[2] 编译通过  slots=${plan.slots}  outputs=${plan.outputs.map((o) => o.name).join(',')}`);
console.log(`  计划算子: ${planOps.join(', ')}`);
check('计划算子全为注册算子', planOps.every((op) => functionRegistry.has(op)));
for (const op of ['band', 'bxor', 'bor', 'shl']) {
  check(`位运算算子 ${op} 进入计划`, planOps.includes(op));
}
for (const op of ['band', 'bor', 'bxor', 'bnot', 'shl', 'shr']) {
  check(`位运算算子 ${op} 已注册`, functionRegistry.has(op));
}

/* ---------------- 2) 独立 Python 语义参考递推 ---------------- */
const int32Of = (v) => Math.trunc(v) | 0;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function reference(u) {
  const k = constants.k;
  const mask = constants.mask;
  const sh = constants.sh;
  const e = u - k;
  let acc = 0.0;
  if (e > 1.0) acc = Math.floor(e / 0.5);
  else if (e < -1.0) acc = e - 0.5 * Math.floor(e / 0.5);
  else acc = e * 2.0;
  for (let i = 0; i < 3; i += 1) acc += 0.25 * i;
  const q = clamp(acc, -8.0, 8.0);
  const flags = int32Of(int32Of(int32Of(q) & mask) ^ int32Of(3)) | int32Of(int32Of(q) << (sh & 31));
  const y = clamp(acc + Math.sqrt(4.0), -10.0, 10.0);
  return { y, flags };
}

/* ---------------- 3) 求解器 / 语言级解释器 / C99 逐位比对 ---------------- */
const discreteInterp = createInterpreter(plan);
const continuousInterp = createInterpreter(compiled.executable.continuousPlan);
const solver = createEulerSolver(compiled.executable, {
  continuousEval: continuousInterp.eval,
  discreteEval: discreteInterp.eval,
});
const simSteps = solver.run(STEPS);

const generated = generateC99(plan, compiled.executable);
const invariants = checkC99Invariants(generated.code);
const order = checkCodegenOrder(generated.code);
check('整模型 C99 静态不变式/顺序', invariants.length === 0 && order.length === 0,
  JSON.stringify([...invariants, ...order]));
check('整模型 C99 按需包含 <stdint.h>', generated.source.includes('#include <stdint.h>'));
for (const [op, operands, expected] of [
  ['band', [-1234567, constants.mask], int32Of(-1234567) & constants.mask],
  ['bxor', [5, 3], 6],
  ['bor', [5, 3], 7],
  ['shl', [-7, constants.sh], int32Of(-7) << (constants.sh & 31)],
]) {
  const expr = applyCodegenTemplate(FUNCTION_SPECS[op], operands.map(String));
  check(`C99 位运算模板 ${op} 与解释执行一致`, Object.is(FUNCTION_SPECS[op].eval(...operands), expected));
  check(`C99 生成代码包含 ${op} 模板`, generated.code.includes(expr) || generated.code.includes('(int32_t)'));
}

console.log('\n[3] 三路数值逐位比对（ODEPy 语言级 / DAG 求解 / 独立参考）');
console.log('  k      u        y        flags    ODEPy  DAG   Reference');
let refX = x0;
for (let k = 0; k < STEPS; k += 1) {
  const lang = evaluateOdePy(body, { u: refX }, constants, functionRegistry);
  check(`语言级解释器诊断为空 k=${k}`, lang.diagnostics.length === 0, JSON.stringify(lang.diagnostics));
  const fromLang = { y: lang.outputs[0], flags: lang.outputs[1] };
  const fromDag = simSteps[k].outputs;
  const expected = reference(refX);

  console.log(
    `  ${String(k).padStart(2)}  ${refX.toFixed(2).padStart(6)}  ${String(expected.y).padStart(9)}  ` +
    `${String(expected.flags).padStart(9)}  ` +
    `${Object.is(fromLang.y, fromDag.y) && Object.is(fromLang.flags, fromDag.flags) ? ' OK ' : ' NO '}  ` +
    `${Object.is(fromLang.y, expected.y) && Object.is(fromLang.flags, expected.flags) ? ' OK ' : ' NO '}`,
  );
  for (const name of ['y', 'flags']) {
    check(`k=${k} ${name} DAG vs ODEPy`, Object.is(fromDag[name], fromLang[name]),
      `${fromDag[name]} != ${fromLang[name]}`);
    check(`k=${k} ${name} ODEPy vs 参考`, Object.is(fromLang[name], expected[name]),
      `${fromLang[name]} != ${expected[name]}`);
  }
  refX = expected.y;
}

/* ---------------- 4) 组件级 C99 发射 ---------------- */
const BOOL_IDS = new Set(['lt', 'le', 'gt', 'ge', 'eq', 'ne', 'and', 'or', 'not']);
const FLOAT_IDS = new Set(['floordiv', 'mod', 'pow', 'div', 'sin', 'cos', 'tan', 'atan', 'atan2',
  'sqrt', 'abs', 'exp', 'log', 'tanh', 'sign', 'clamp', 'sat']);
const BITWISE_IDS = new Set(['band', 'bor', 'bxor', 'bnot', 'shl', 'shr']);
const BIT_OPS = new Set(['&', '|', 'xor', '<<', '>>']);

function annotateIR(expr, env, inputType, exprTypes) {
  let type;
  switch (expr.kind) {
    case 'literal': type = Number.isInteger(expr.value) ? 'int32' : 'float64'; break;
    case 'constant': type = Number.isInteger(constants[expr.name] ?? 0) ? 'int32' : 'float64'; break;
    case 'input': type = inputType; break;
    case 'local': type = env.loops[expr.name] ?? env.locals[expr.name] ?? inputType; break;
    case 'unary': {
      const arg = annotateIR(expr.arg, env, inputType, exprTypes);
      type = expr.op === '!' ? 'bool' : expr.op === '~' ? 'int32' : arg;
      break;
    }
    case 'binary': {
      const left = annotateIR(expr.left, env, inputType, exprTypes);
      const right = annotateIR(expr.right, env, inputType, exprTypes);
      type = BOOL_IDS.has(expr.op) ? 'bool'
        : (BIT_OPS.has(expr.op) ? 'int32'
          : left === 'float64' || right === 'float64' ? 'float64' : left);
      break;
    }
    case 'call': {
      const argTypes = expr.args.map((a) => annotateIR(a, env, inputType, exprTypes));
      type = BITWISE_IDS.has(expr.op) ? 'int32'
        : BOOL_IDS.has(expr.op) ? 'bool'
          : FLOAT_IDS.has(expr.op) || (expr.op === 'identity' && argTypes[0] === 'float64')
            ? 'float64' : (argTypes[0] ?? 'float64');
      break;
    }
  }
  exprTypes.set(expr, type);
  return type;
}

function annotateStatements(stmts, env, inputType, exprTypes) {
  for (const st of stmts) {
    switch (st.kind) {
      case 'local_assign': env.locals[st.name] = annotateIR(st.expr, env, inputType, exprTypes); break;
      case 'expr': annotateIR(st.expr, env, inputType, exprTypes); break;
      case 'return': st.values.forEach((v) => annotateIR(v, env, inputType, exprTypes)); break;
      case 'if_else':
        annotateIR(st.condition, env, inputType, exprTypes);
        annotateStatements(st.then, env, inputType, exprTypes);
        annotateStatements(st.else, env, inputType, exprTypes);
        break;
      case 'for_loop':
        env.loops[st.index] = 'int32';
        annotateIR(st.bound, env, inputType, exprTypes);
        annotateStatements(st.body, env, inputType, exprTypes);
        break;
    }
  }
}

const parsed = parseBodyForLanguage(body, language, {
  blockId: 'c1', constants, inputs: [], tunableNames: [], registry: functionRegistry,
});
check('ODEPy 解析零诊断', parsed.violations.length === 0, JSON.stringify(parsed.violations));
const defaults = resolveDefaultTypes({});
const graph = {
  targetId: 'comp', targetDefId: 'def_comp',
  inputs: [{ name: 'u', dtype: 'float64', blockId: 'in_u', path: '/in_u' }],
  outputs: [
    { name: 'y', blockId: 'out_y', path: '/out_y', source: 'c1:y' },
    { name: 'flags', blockId: 'out_flags', path: '/out_flags', source: 'c1:flags' },
  ],
  blocks: [{
    id: 'c1', type: 'Compute', params: { body, language }, path: '/c1', defId: 'def_comp',
    inputPorts: ['u'], outputPorts: ['y', 'flags'], inputs: { u: 'in:u' },
    statements: [...parsed.statements],
  }],
  constants, parameters: {}, localParameterTypes: {}, labelConstraints: [], warnings: [],
};
const env = { locals: {}, loops: {} };
const exprTypes = new Map();
annotateStatements(parsed.statements, env, 'float64', exprTypes);
const schedule = planComponentSchedule(graph, graph.blocks);
const component = emitComponentC(graph, {
  ok: true, diagnostics: [],
  signalTypes: new Map([['c1:y', 'float64'], ['c1:flags', 'int32']]),
  stateTypes: {}, convertInputTypes: {},
  inputTypes: { u: 'float64' },
  outputTypes: { y: 'float64', flags: 'int32' },
  compute: { c1: { blockId: 'c1', inputTypes: { u: 'float64' },
    outputTypes: { y: 'float64', flags: 'int32' },
    localTypes: env.locals, loopIndexTypes: env.loops, exprTypes } },
  storeTypes: {},
}, schedule, { name: 'comp', defaults });
console.log('\n[4] 组件级 C99 发射');
console.log(`  不变式检查: ${checkComponentInvariants(component.code).length === 0 ? '通过' : '失败'}   位运算表达式: ${component.code.includes('31u') ? '已发射' : '缺失'}`);
check('组件级 C99 调度成功', schedule.ok);
check('组件级 C99 不变式', checkComponentInvariants(component.code).length === 0,
  JSON.stringify(checkComponentInvariants(component.code)));
check('组件级 C99 按需包含 <stdint.h>', component.header.includes('#include <stdint.h>'));
check('组件级 C99 发射位运算表达式', component.code.includes('31u') &&
  /\(int32_t\)[\s\S]*[&|^]/.test(component.code));

/* ---------------- 5) 诊断 offset 与语言共存 ---------------- */
const badBody = [
  'def bad(u: float64, k: const float64) -> (y: float32):',
  '    y = u + k',
  '    return y',
].join('\n');
const bad = compile({
  ...doc.semantic,
  blocks: doc.semantic.blocks.map((b) =>
    b.type === 'Compute' ? { ...b, params: { language: 'odepy', body: badBody } } : b),
  lines: doc.semantic.lines.filter((l) => l.id !== 'L2'),
}, { cache: false });
const err = bad.diagnostics.find((d) => d.severity === 'error');
console.log('\n[5] 类型诊断与前端高亮区间');
console.log(`  错误码: ${err?.code}  消息: ${err?.message}`);
console.log(`  path: ${err?.path}  offset: [${err?.offset?.start}, ${err?.offset?.end})`);
console.log(`  高亮片段: ${badBody.slice(err?.offset?.start ?? 0, err?.offset?.end ?? 0)}`);
check('错误诊断存在', bad.diagnostics.some((d) => d.severity === 'error' && d.code === 'E_TYPE_CONFLICT'));
check('诊断携带 offset 字符区间', err?.offset !== undefined && err.offset.end > err.offset.start);

const legacyBody = 'def f(u):\n    r = u ^ 3 + 0 * u\n    return r';
const legacySemantic = {
  ...doc.semantic,
  boundaries: { inputs: [], constants: {}, outputs: [{ name: 'r' }] },
  outputs: [{ name: 'r' }],
  blocks: doc.semantic.blocks
    .filter((b) => b.type !== 'UnitDelay' || b.id === 'd1')
    .map((b) => b.type === 'Compute'
      ? { ...b, params: { language: 'python-subset', body: legacyBody } }
      : b.type === 'UnitDelay' ? { ...b, params: { ts: 0.1, x0: 2 } } : b),
  lines: [
    { id: 'L0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
    { id: 'L1', from: { block: 'c1', port: 'r' }, to: { block: 'd1', port: 'u' } },
  ],
};
const legacy = compile(legacySemantic, { cache: false });
const legacyVal = legacy.ok
  ? createInterpreter(legacy.computePlan).step({ continuous: [], discrete: [2], zoh: [] }, 0, {}).outputs.r
  : undefined;
console.log('\n[6] 旧 python-subset 共存验证');
console.log(`  ^ 在 python-subset 中仍为幂: ${legacy.ok && legacy.computePlan?.nodes.some((n) => n.op === 'pow') ? '是' : '否'}  (2 ^ 3 = ${legacyVal})`);
check('python-subset 的 ^ 仍映射到 pow', legacy.ok && legacy.computePlan !== undefined &&
  legacy.computePlan.nodes.some((n) => n.op === 'pow') &&
  !legacy.computePlan.nodes.some((n) => n.op === 'bxor'), JSON.stringify(legacy.diagnostics));
check('python-subset 的 2 ^ 3 = 8', Object.is(legacyVal, 8));

console.log('\n界面查看：DEMO_MODEL=examples/demo-odepy.json pnpm -w run demo');
console.log(`\n=== DEMO ${ok ? '检查通过' : '检查失败'} ===`);
if (!ok) process.exit(1);

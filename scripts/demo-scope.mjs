#!/usr/bin/env node
/**
 * Goto/From 作用域与子模块参数继承 demo 验证脚本：
 *
 *   node scripts/demo-scope.mjs
 *   node --experimental-transform-types scripts/demo-scope.mjs
 *
 * 模型：examples/demo-scope.json
 *  - Goto(scope='global')：tag='bus' 全模型可见，根与各级子模块均可 From 配对；
 *  - Goto(scope='local'，缺省)：根/父/子各自定义 tag='sig'，按本层 > 父层 > 根遮蔽；
 *  - From 无选项，按可见性自动匹配；无匹配 Goto 时输出 0 并给 info；
 *  - 子模块参数 gain 向下继承，按本层 > 父层 > 全局遮蔽，遮蔽时给 info。
 *
 * 运行时错误统一在 [运行时错误] 区块逐条列出，含错误码、源码位置与修复建议。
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

/** 从堆栈中提取首个项目内 TS 位置及源码行 */
function locateSource(error) {
  const stack = typeof error?.stack === 'string' ? error.stack : '';
  const match = stack.match(/(?:file:\/\/)?([^\s()]+\.ts):(\d+):(\d+)/);
  if (!match) return undefined;
  const abs = match[1].startsWith('file://') ? fileURLToPath(match[1]) : path.resolve(match[1]);
  const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
  const lineNo = Number(match[2]);
  const line = fs.existsSync(abs) ? (fs.readFileSync(abs, 'utf8').split(/\r?\n/)[lineNo - 1] ?? '').trim() : '';
  return { location: `${rel}:${match[2]}:${match[3]}`, line };
}

/** 将运行时错误格式化为可定位的条目 */
function describeRuntimeError(error) {
  const code = typeof error?.code === 'string' ? error.code : error?.name ?? 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const where = locateSource(error);
  const hint = code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'
    ? 'Node strip-only 模式不支持该 TypeScript 语法；请消除源码中的参数属性/TS 关键字方法名，或使用 --experimental-transform-types 启动'
    : undefined;
  return { code, message, where, hint };
}

let reported = false;
function reportRuntimeError(error) {
  if (reported) return;
  reported = true;
  const item = describeRuntimeError(error);
  console.error('\n[运行时错误] 共 1 条');
  console.error(`  1. [${item.code}] ${item.message}`);
  if (item.where) {
    console.error(`     位置: ${item.where.location}`);
    if (item.where.line) console.error(`     源码: ${item.where.line}`);
  }
  if (item.hint) console.error(`     建议: ${item.hint}`);
}

process.on('uncaughtException', (error) => {
  reportRuntimeError(error);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  reportRuntimeError(reason instanceof Error ? reason : new Error(String(reason)));
  process.exit(1);
});

async function main() {
  const { validateModelDocument, formatViolations, warningCodes } = await import('../packages/contracts/src/index.ts');
  const { compile } = await import('../packages/compiler/src/index.ts');
  const { createInterpreter } = await import('../runtime/solver/interp.ts');
  const { createEulerSolver } = await import('../runtime/solver/euler.ts');

  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'demo-scope.json'), 'utf8'));
  const sem = doc.semantic;

  const schemaReport = validateModelDocument(doc);
  const violations = schemaReport.errors ?? [];
  if (violations.length > 0 || schemaReport.valid === false) {
    console.error('[Schema 错误]');
    console.error(formatViolations(violations));
    process.exit(1);
  }

  const result = compile(sem, { cache: false });
  if (!result.ok || !result.computePlan || !result.executable) {
    console.error('[编译错误]');
    for (const d of result.diagnostics) console.error(`  [${d.severity}] ${d.code} ${d.message}`);
    process.exit(1);
  }

  console.log('[诊断]');
  for (const d of result.diagnostics) {
    console.log(`  [${d.severity}] ${d.code} ${d.message}`);
  }

  try {
    const solver = createEulerSolver(result.executable, {
      continuousEval: createInterpreter(result.executable.continuousPlan).eval,
      discreteEval: createInterpreter(result.computePlan).eval,
    });
    const snap = solver.run(1)[0];
    const probeIds = new Map((result.executable.probes ?? []).map((p) => [p.name, p.id]));
    const observe = (name) => {
      const id = probeIds.get(name);
      if (id === undefined) throw new Error(`找不到观测器 ${name}，现有=${JSON.stringify([...probeIds.keys()])}`);
      return Number(snap.probes?.[id] ?? NaN);
    };

    const expected = [
      ['根局部 sig=10', 10],
      ['全局 bus=100', 100],
      ['缺 Goto → 0', 0],
      ['父局部遮蔽 sig=20', 20],
      ['父参数 gain=3 → 300', 300],
      ['继承父局部 sig=20', 20],
      ['跨父子全局 bus=100', 100],
      ['继承父参数 gain=3 → 300', 300],
      ['子模块缺 Goto → 0', 0],
      ['子局部遮蔽 sig=30', 30],
      ['子参数遮蔽 gain=7 → 700', 700],
    ];

    console.log('\n[观测值]');
    let allMatch = true;
    for (const [name, want] of expected) {
      const got = observe(name);
      const ok = Math.abs(got - want) < 1e-9;
      if (!ok) allMatch = false;
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(28)} 期望=${String(want).padStart(5)} 实测=${got}`);
    }

    const infoCodes = result.diagnostics.filter((d) => d.severity === 'info').map((d) => d.code);
    const checks = {
      'Schema 校验通过': violations.length === 0 && schemaReport.valid !== false,
      'info 不阻断编译（ok=true）': result.ok,
      'info 不混入 warningCodes': warningCodes(result.diagnostics).filter((c) => c.startsWith('I_')).length === 0,
      'I_FROM_NO_GOTO 恰为 2 条': infoCodes.filter((c) => c === 'I_FROM_NO_GOTO').length === 2,
      'I_PARAM_SHADOWED 恰为 2 条': infoCodes.filter((c) => c === 'I_PARAM_SHADOWED').length === 2,
      '无 error / warning': result.diagnostics.every((d) => d.severity === 'info'),
      '全部观测值与预期一致': allMatch,
    };
    let ok = true;
    console.log('\n[check]');
    for (const [name, pass] of Object.entries(checks)) {
      console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}`);
      if (!pass) ok = false;
    }
    if (!ok) {
      console.error('\nDEMO 检查失败');
      process.exit(1);
    }
    console.log('\nDEMO 检查通过');
  } catch (error) {
    reportRuntimeError(error);
    process.exit(1);
  }
}

await main();

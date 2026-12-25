#!/usr/bin/env node
/**
 * 单端口 demo 服务：把已实现的前端、API、WebSocket 与真实求解器子进程接成一个可访问页面。
 *
 *   pnpm -w run demo          （等价 node --experimental-transform-types scripts/serve-demo.mjs）
 *   → http://127.0.0.1:4173/
 *
 * 需 `--experimental-transform-types`：编译器源码含 TS parameter property，
 * Node 22 的 strip-only 模式不支持，必须开启类型语法转换。
 *
 * 组成：
 *  - 静态托管 `apps/web/dist`（由 `vite build` 生成）；
 *  - `createApiServer` 提供 /health、/models、/jobs、/config、/api/library 与 /ws；
 *  - 启动时按默认目录 data/model-library 执行首次模型库种子导入（已有资产绝不覆盖）；
 *  - `compilerPipeline.compile` 作为编译阶段注入，编译产物交给 SolverRuntime；
 *  - 启动时把 `examples/demo-model.json` 经正式 HTTP 路径保存为默认模型，
 *    因此页面的"编译 / 运行"按钮可直接驱动真实实现；
 *  - Node 22 同步模块钩子把 `@ode/contracts` 别名与无扩展名 .ts 相对导入
 *    解析到源码，口径与 `runtime/solver/stdio.ts` 一致。
 */
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'apps', 'web', 'dist');
const DEMO_MODEL = process.env.DEMO_MODEL
  ? path.resolve(ROOT, process.env.DEMO_MODEL)
  : path.join(ROOT, 'examples', 'demo-model.json');
const HOST = process.env.DEMO_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DEMO_PORT ?? 4173);
const LIBRARY_DIR = process.env.ODE_LIBRARY_DIR
  ? path.resolve(ROOT, process.env.ODE_LIBRARY_DIR)
  : undefined;

/* ---------------------- Node 22 同步模块解析钩子 ---------------------- */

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
      if (path.extname(candidate) === '') {
        if (fs.existsSync(`${candidate}.ts`)) {
          candidate = `${candidate}.ts`;
        } else if (
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isDirectory() &&
          fs.existsSync(path.join(candidate, 'index.ts'))
        ) {
          candidate = path.join(candidate, 'index.ts');
        }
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

/* ------------------------------ 动态装配 ------------------------------ */

const { compile, compilerPipeline } = await import('../packages/compiler/src/index.ts');
const { generateSubsystemC99 } = await import('../runtime/codegen/component/index.ts');
const { createApiServer } = await import('../services/api/src/server.ts');
const { DEFAULT_LIBRARY_DIR, seedLibraryStore } = await import('../services/api/src/libraryStore.ts');
const { stdioProcessSpec } = await import('../runtime/solver/stdio.ts');
const { semanticHash } = await import('../packages/contracts/src/index.ts');
const { createSyntaxChecker } = await import('../services/api/src/syntaxCheck.ts');
const { parseOdem } = await import('../apps/web/src/projectFormat.ts');

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('[demo] 缺少 apps/web/dist/index.html，请先执行 vite build');
  process.exit(1);
}

let demoDocument;
if (DEMO_MODEL.endsWith('.odem')) {
  const parsed = parseOdem(fs.readFileSync(DEMO_MODEL, 'utf8'));
  if (!parsed.ok) {
    console.error(`[demo] 加载 .odem 示例模型失败（${DEMO_MODEL}）：${parsed.error}`);
    process.exit(1);
  }
  demoDocument = parsed.document;
} else {
  demoDocument = JSON.parse(fs.readFileSync(DEMO_MODEL, 'utf8'));
}

// 首次启动导入模型库种子（目录不存在或空目录时执行，已有资产绝不覆盖）
const libraryDir = LIBRARY_DIR ?? DEFAULT_LIBRARY_DIR;
const seededCount = seedLibraryStore(libraryDir);
if (seededCount > 0) console.log(`[demo] 已导入模型库种子 ${seededCount} 条（${libraryDir}）`);

// 启动前先做一次纯编译，若示例模型不合法则立即失败并给出诊断
const probe = compile(demoDocument.semantic, { cache: false });
if (!probe.ok || !probe.executable) {
  console.error('[demo] 示例模型编译失败：', JSON.stringify(probe.diagnostics, null, 2));
  process.exit(1);
}

/** 静态文件：只走未命中 API 路由的请求，避免与具体路由冲突 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

const server = await createApiServer({
  compileStage: compilerPipeline.compile,
  codegenStage: (semantic) => {
    const result = generateSubsystemC99(semantic);
    return {
      ok: result.ok,
      skipped: result.skipped,
      files: result.files,
      diagnostics: result.diagnostics,
      report: result.report,
      invariantIssues: result.invariantIssues,
    };
  },
  processSpec: stdioProcessSpec(ROOT),
  libraryDir,
  syntaxCheck: createSyntaxChecker(),
  scriptRoot: ROOT,
  host: HOST,
  port: PORT,
  autoLoop: true,
  // 批量推进：每帧最多推进 512 步，帧间隔 5ms；避免人为限速拖慢仿真
  frameIntervalMs: 5,
  batchSteps: 512,
  frameWindow: { maxSignals: 64 },
  // Fastify 启动后不可再添加路由，所有静态与观测接口必须在 listen 前注册
  beforeListen: (app, context) => {
    app.get('/api/demo-model', async () => demoDocument);
    app.get('/api/demo-info', async () => ({
      name: demoDocument.name,
      semanticHash: semanticHash(demoDocument.semantic),
      blocks: demoDocument.semantic.blocks.length,
      lines: demoDocument.semantic.lines.length,
      probes: demoDocument.semantic.config?.probes ?? [],
      slots: probe.computePlan?.slots ?? 0,
      compileJobs: context.compileJobs.list().map((job) => ({ id: job.id, status: job.status })),
      runJobs: context.runJobs.list().map((job) => ({ id: job.id, status: job.status })),
    }));

    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return reply.code(404).send({ error: 'not found' });
      }
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
      const file = path.resolve(DIST, relative);
      if (file !== DIST && !file.startsWith(`${DIST}${path.sep}`)) {
        return reply.code(403).send({ error: 'forbidden' });
      }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return reply.code(404).send({ error: 'not found', path: pathname });
      }
      reply.type(MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream');
      return reply.send(createReadStream(file));
    });
  },
});

/** 经正式 HTTP 路径保存默认模型，顺带创建编译作业（与页面操作同一条链路） */
const saved = await server.app.inject({
  method: 'PUT',
  url: '/models/default',
  payload: demoDocument,
});
if (saved.statusCode !== 200) {
  console.error('[demo] 默认模型保存失败：', saved.statusCode, saved.body);
  await server.close();
  process.exit(1);
}
const savedBody = saved.json();
if (savedBody.compileJobId) await server.compileJobs.wait(savedBody.compileJobId);

/* -------------------------------- 输出 -------------------------------- */

const url = `http://${HOST}:${PORT}/`;
console.log('');
console.log('  Demo 已启动');
console.log(`  页面:      ${url}`);
console.log(`  WebSocket: ws://${HOST}:${PORT}/ws`);
console.log(`  模型:      ${demoDocument.name}`);
console.log(`  语义哈希:  ${savedBody.semanticHash}`);
console.log(`  编译作业:  ${savedBody.compileJobId ?? 'n/a'} (${server.compileJobs.get(savedBody.compileJobId)?.status ?? 'n/a'})`);
console.log(`  观测器:    ${(demoDocument.semantic.blocks ?? []).filter((b) => b.type === 'Observer').map((b) => b.id).join(', ') || '无'}`);
console.log('');
console.log('  在页面上依次点击「连接运行时」和「运行」，示波器将显示单摆角度 θ 波形。');
console.log('');

const shutdown = async () => {
  console.log('\n[demo] 正在关闭服务...');
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

#!/usr/bin/env node
/**
 * 代码生成一键 demo（示例模型 examples/demo-codegen.json）：
 *
 *   pnpm -w run demo:codegen             启动 demo 服务 → 走一次 HTTP 生成链路 → 保持浏览器可访问
 *   pnpm -w run demo:codegen -- --write  额外把生成的 ctrl.h / ctrl.c 写入 output/codegen-demo/
 *   pnpm -w run demo:codegen -- --once   生成完成后自动关闭服务并退出
 *
 * 可选环境变量：DEMO_PORT（默认 4185）、DEMO_HOST（默认 127.0.0.1）
 *
 * 演示链路与页面完全一致：
 *   PUT /models/codegen-demo → POST /models/codegen-demo/codegen → GET /jobs/codegen/:id
 * 作业只接收 semanticHash，由后端按哈希读取模型并调用 generateSubsystemC99。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_REL = 'examples/demo-codegen.json';
const MODEL_ID = 'codegen-demo';
const HOST = process.env.DEMO_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DEMO_PORT ?? 4185);
const BASE = `http://${HOST}:${PORT}`;
const WRITE = process.argv.includes('--write');
const ONCE = process.argv.includes('--once');

const doc = JSON.parse(fs.readFileSync(path.join(ROOT, MODEL_REL), 'utf8'));

const child = spawn(
  process.execPath,
  ['--experimental-transform-types', path.join(ROOT, 'scripts', 'serve-demo.mjs')],
  {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, DEMO_MODEL: MODEL_REL, DEMO_HOST: HOST, DEMO_PORT: String(PORT) },
  },
);

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  child.kill('SIGTERM');
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
child.on('exit', (code, signal) => {
  if (!stopping) process.exit(code ?? (signal ? 1 : 0));
});

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      // 服务尚未监听，继续等待
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`demo 服务在 ${timeoutMs}ms 内未就绪`);
}

async function request(url, init) {
  const response = await fetch(`${BASE}${url}`, init);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${init?.method ?? 'GET'} ${url} 失败 (${response.status})：${JSON.stringify(payload)}`);
  }
  return payload;
}

async function run() {
  await waitForHealth();

  const saved = await request(`/models/${MODEL_ID}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(doc),
  });
  const submitted = await request(`/models/${MODEL_ID}/codegen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ semanticHash: saved.semanticHash }),
  });
  let job;
  for (let i = 0; i < 60; i += 1) {
    job = await request(`/jobs/codegen/${encodeURIComponent(submitted.jobId)}`);
    if (job.status === 'succeeded' || job.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!job || (job.status !== 'succeeded' && job.status !== 'failed')) {
    throw new Error('代码生成作业超时');
  }

  console.log('\n================ 代码生成结果 ================');
  console.log(`模型:       ${doc.name} (${MODEL_ID})`);
  console.log(`语义哈希:   ${saved.semanticHash}`);
  console.log(`作业:       ${job.id} | status=${job.status} | ok=${job.ok}`);
  if (job.report) {
    console.log(`目标:       ${job.report.targetId} (${job.report.definitionId})`);
    console.log(`分区:       ${job.report.partition} | 多速率: ${job.report.multiRate}`);
    console.log(`入口函数:   ${(job.report.entryPoints ?? []).join(', ')}`);
    console.log(`生成文件:   ${(job.report.generatedFiles ?? []).join(', ')}`);
  }
  console.log(`诊断:       ${(job.diagnostics ?? []).length === 0 ? '无' : (job.diagnostics ?? []).map((d) => `${d.code}: ${d.message}`).join(' | ')}`);
  if (job.error) console.log(`错误:       ${job.error}`);

  const files = job.files ?? [];
  if (WRITE && files.length > 0) {
    const outDir = path.join(ROOT, 'output', 'codegen-demo');
    fs.mkdirSync(outDir, { recursive: true });
    for (const file of files) {
      const target = path.join(outDir, path.basename(file.name));
      fs.writeFileSync(target, file.content, 'utf8');
      console.log(`已写入:     ${path.relative(ROOT, target)}`);
    }
  }
  for (const file of files) {
    console.log(`\n--- ${file.name} (${file.content.length} 字符) ---`);
    console.log(file.content.trimEnd());
  }
  console.log('\n================ 浏览器操作 ================');
  console.log(`打开页面:   ${BASE}/#/codegen`);
  console.log('1. 左侧已预选生成目标 ctrl，默认类型 int32 / float64，可直接修改（写入语义配置，可撤销重做）。');
  console.log('2. 点击中间「生成 C99 代码」：自动同步模型 → 编译门禁 → 提交代码生成作业。');
  console.log('3. 在中间切换 ctrl.h / ctrl.c 预览，点击「下载当前文件」或「下载全部」；右侧查看报告与诊断。');
  console.log('4. 点击 Ctrl+C 关闭 demo 服务。\n');

  if (ONCE) {
    stop();
    process.exit(job.ok ? 0 : 1);
  }
}

run().catch((error) => {
  console.error('[demo-codegen]', error);
  stop();
  process.exit(1);
});

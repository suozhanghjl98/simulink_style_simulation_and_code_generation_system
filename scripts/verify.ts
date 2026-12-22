/**
 * T24 显式可调用的验证入口（根 package.json 的 `verify` 脚本已有等价串联，本文件不改根配置）。
 *
 * 用法：`node scripts/verify.ts`（Node 22 原生 TS 类型擦除，零额外依赖）
 * 串行执行 typecheck → lint → test → test:e2e，任一失败立即以非零码退出，
 * 并打印逐步 PASS/FAIL 汇总。全部命令走 `pnpm -w run <script>`，与关卡 G4 口径一致。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const STEPS = ['typecheck', 'lint', 'test', 'test:e2e'] as const;
const results: Array<{ step: string; status: 'PASS' | 'FAIL'; code: number }> = [];

console.log(`[verify] 工作区 ${ROOT}`);
for (const step of STEPS) {
  const command = `pnpm -w run ${step}`;
  console.log(`\n[verify] >>> ${command}`);
  const result = spawnSync(command, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: true,
    env: process.env,
  });
  const code = result.status ?? 1;
  const status = result.error === undefined && code === 0 ? 'PASS' : 'FAIL';
  results.push({ step, status, code });
  console.log(`[verify] <<< ${step}: ${status} (exit ${code})`);
  if (status === 'FAIL') {
    if (result.error) console.error(`[verify] ${result.error.message}`);
    break;
  }
}

console.log('\n[verify] 结果汇总');
for (const r of results) console.log(`  ${r.status}  ${r.step} (exit ${r.code})`);
const failed = results.filter((r) => r.status === 'FAIL');
if (failed.length > 0 || results.length !== STEPS.length) {
  console.error(`[verify] FAIL：${failed.length > 0 ? failed.map((r) => r.step).join(', ') : '步骤未执行完'}`);
  process.exit(1);
}
console.log('[verify] OK：typecheck / lint / test / test:e2e 全部通过（G4 前置）');

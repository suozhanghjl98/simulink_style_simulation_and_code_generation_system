import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * 根级 Vitest 配置：所有包共用同一实例，便于 `pnpm -w test` 一次收集全仓单测。
 * 空仓库（尚无任何测试文件）时也必须正常退出。
 */
export default defineConfig({
  // tsc 的 paths 只在编译期生效；Vitest/Vite 运行期需要显式别名，
  // 否则各包以 '@ode/contracts' 导入冻结常量与工具函数时无法解析。
  resolve: {
    alias: {
      '@ode/contracts': fileURLToPath(new URL('./packages/contracts/src/index.ts', import.meta.url)),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['**/*.{test,spec}.{ts,tsx,js,mjs,cjs}'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '**/.workbuddy/**'],
    passWithNoTests: true,
    clearMocks: true,
    // Windows 下多 worker 并发写同一 SSR 转换缓存文件会触发 EPERM；串行收集更可靠
    pool: 'forks',
    fileParallelism: false,
  },
});

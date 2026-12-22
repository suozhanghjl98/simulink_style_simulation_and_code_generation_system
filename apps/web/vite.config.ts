/**
 * T27 Web 应用构建配置。
 *
 * 与根 `vitest.config.ts` 保持同一口径：`@ode/contracts` 用
 * `fileURLToPath(new URL(...))` 从本文件相对定位到冻结契约入口。
 * `dist` 仅是构建性验证产物，不纳入源码检查（验证后删除）。
 */
import { fileURLToPath } from 'node:url';
import type { UserConfig } from 'vitest/config';

const config: UserConfig = {
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: {
      '@ode/contracts': fileURLToPath(
        new URL('../../packages/contracts/src/index.ts', import.meta.url),
      ),
    },
  },
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
  },
};

export default config;

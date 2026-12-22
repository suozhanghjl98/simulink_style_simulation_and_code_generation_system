/**
 * T18 → T00 冻结契约的桥接层（只读引用，不修改 contracts）。
 *
 * - 所有类型一律从 `@ode/contracts` 别名 `import type`（编译期擦除，运行时不产生模块解析）。
 * - 运行时纯函数 `semanticHash` / `schemaVersion` 从冻结源码相对引用：根 vitest 配置
 *   未安装 tsconfig-paths 解析插件，若运行时用别名导入会让 `pnpm -w test` 无法解析；
 *   相对引用仍是"契约单一来源"，不复制、不改写任何契约定义。
 * - T24 集成时把 Vite/Web 应用配置上 `@ode/contracts` alias 即可，无需改本层。
 */
import type {
  AppStore,
  Command,
  CommandKind,
  CommandTarget,
  ComputePlan,
  Diagnostic,
  FrameState,
  Line,
  ModelDocument,
  Probe,
  ProbeValues,
  Semantic,
  SemanticBlock,
  StoreListener,
  View,
  ViewEdge,
  ViewNode,
} from '@ode/contracts';

export type {
  AppStore,
  Command,
  CommandKind,
  CommandTarget,
  ComputePlan,
  Diagnostic,
  FrameState,
  Line,
  ModelDocument,
  Probe,
  ProbeValues,
  Semantic,
  SemanticBlock,
  StoreListener,
  View,
  ViewEdge,
  ViewNode,
};

export {
  semanticHash,
  semanticCacheKey,
  canonicalJson,
  normalizeSemantic,
} from '../../../../packages/contracts/src/semanticHash';
export { schemaVersion } from '../../../../packages/contracts/src/constants';

/** 语义哈希函数签名：可由 T24 注入真实编译器口径（默认即 T00 冻结实现） */
export type SemanticHashFn = (semantic: Semantic) => string;

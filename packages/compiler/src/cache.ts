/**
 * T09：编译产物缓存。
 *
 * 设计口径（契约 `CompilationCache` / `compilerCacheKey`）：
 *  - 缓存键 = `semanticHash + COMPILER_VERSION`（`compilerCacheKey`，分隔符 `:`）。
 *  - 缓存只保存成功产物（`plans` / `computePlan` / `executable`），失败诊断不缓存，
 *    保证同一语义在同一编译器版本内可重复编译且诊断不被隐藏。
 *  - 编译器各阶段仍是无副作用纯函数；缓存是**显式的、由调用方持有的对象**，
 *    `compile` 默认使用本模块导出的单例，也可通过 options 注入或禁用。
 *  - 存/取只做浅层复制，不改写产物；命中返回的计划与首次编译逐字段相同。
 */
import type { CompilationCache, CompilationResult } from '@ode/contracts';
import { COMPILER_VERSION, compilerCacheKey } from '../../contracts/src/constants';

export interface CompilationCacheOptions {
  /** 最多保留的条目数；超出时按插入顺序淘汰最旧条目。缺省不限 */
  maxEntries?: number;
}

/** 便于自检与显式清理的缓存视图；核心 get/set/has 与冻结契约完全一致 */
export interface ManagedCompilationCache extends CompilationCache {
  readonly size: number;
  keys(): readonly string[];
  clear(): void;
  delete(key: string): boolean;
}

/** 缓存键纯函数：直接复用 T00 冻结的拼装规则 */
export function compilationCacheKey(hash: string, version: string = COMPILER_VERSION): string {
  return compilerCacheKey(hash, version);
}

/** 浅层复制编译结果，避免缓存与调用方共享可变外壳 */
function copyResult(result: CompilationResult): CompilationResult {
  return {
    ...result,
    diagnostics: [...result.diagnostics],
  };
}

/**
 * 创建一份由调用方持有的缓存；不使用隐式时间、不做数值积分、不依赖 Web 框架。
 * `get` 返回浅层副本，调用方修改返回值不会污染缓存内容。
 */
export function createCompilationCache(
  options: CompilationCacheOptions = {},
): ManagedCompilationCache {
  const maxEntries = options.maxEntries;
  const entries = new Map<string, CompilationResult>();
  return {
    get(key: string): CompilationResult | undefined {
      const found = entries.get(key);
      return found === undefined ? undefined : copyResult(found);
    },
    set(key: string, result: CompilationResult): void {
      if (!entries.has(key) && maxEntries !== undefined && maxEntries > 0) {
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next();
          if (oldest.done) break;
          entries.delete(oldest.value);
        }
      }
      entries.set(key, copyResult(result));
    },
    has(key: string): boolean {
      return entries.has(key);
    },
    get size(): number {
      return entries.size;
    },
    keys(): readonly string[] {
      return [...entries.keys()];
    },
    clear(): void {
      entries.clear();
    },
    delete(key: string): boolean {
      return entries.delete(key);
    },
  };
}

/**
 * `compile` 的默认缓存（显式的模块级缓存对象，可注入替换 / `clear()` 复位）。
 * 不参与任何阶段的求值：阶段函数本身仍是纯函数。
 */
export const defaultCompilationCache: ManagedCompilationCache = createCompilationCache();

/** 只缓存成功产物；命中时由调用方按 `fromCache` 标记 */
export function cacheCompilation(
  cache: CompilationCache,
  key: string,
  result: CompilationResult,
): void {
  if (!result.ok || !result.plans || !result.executable) return;
  cache.set(key, { ...result, fromCache: false });
}

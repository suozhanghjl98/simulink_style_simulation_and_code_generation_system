/**
 * T02 compiler 侧语义哈希。
 *
 * 与 contracts 侧 T00 实现分离，但严格复用其稳定序列化与纯 TS SHA-256，
 * 并基于本阶段（validate.ts）的规范化结果计算：
 *   semanticHash(input) = SHA256(stableStringify(normalizeSemantic(input)))
 * 规范化只抽取语义段并剔除无关字段，纯显示段、几何扰动、整段显示数据缺失
 * 均不影响结果；对象键顺序无关。无状态、可 headless 复用。
 */
import type { Semantic } from '@ode/contracts';
import { sha256Hex, stableStringify } from '../../contracts/src/semanticHash';
import { compilerCacheKey } from '../../contracts/src/constants';
import { normalizeSemantic } from './validate';

/** 语义哈希：规范化 JSON → SHA-256 小写十六进制（绝不读取纯显示段） */
export function semanticHash(input: Semantic | unknown): string {
  return sha256Hex(stableStringify(normalizeSemantic(input)));
}

/** T09 缓存键 = semanticHash + COMPILER_VERSION */
export function semanticCacheKey(input: Semantic | unknown, version?: string): string {
  return compilerCacheKey(semanticHash(input), version);
}

export { normalizeSemantic };

/**
 * Goto / From 别名工具的纯函数：作用域匹配与 split 默认 tag 生成。
 *
 * 匹配口径与 `packages/compiler/src/expandSubsystems.ts` 一致：
 * - 局部 Goto（缺省 / scope='local'）按实例路径前缀隔离，在其所属实例及下级子模块可见；
 * - From 由内向外查找可见局部 tag，未命中才匹配全局 Goto；
 * - 根作用域的局部前缀为 `__scope_root__/`。
 * 前端只用它决定「同步修改所有匹配的 from」的范围与提示数量，
 * 权威语义仍由编译器展平与校验裁决。
 */
import type { ModelDocument, SemanticBlock } from '@ode/contracts';

/** 匹配到的 From 位置（scopeId 缺省表示根作用域） */
export interface GotoFromRef {
  readonly scopeId?: string;
  readonly blockId: string;
}

interface RawScope {
  readonly defId?: string;
  readonly blocks: readonly SemanticBlock[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTag(block: SemanticBlock | undefined): string {
  const raw = isRecord(block?.params) ? block.params.tag : undefined;
  return typeof raw === 'string' ? raw.trim() : '';
}

function readScope(block: SemanticBlock | undefined): 'global' | 'local' {
  const raw = isRecord(block?.params) ? block.params.scope : undefined;
  return raw === 'global' ? 'global' : 'local';
}

function definitionOf(block: SemanticBlock | undefined): string | undefined {
  if (block?.type !== 'Subsystem') return undefined;
  const raw = isRecord(block.params) ? block.params.definition : undefined;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function localTagPrefix(instancePrefix: string): string {
  return instancePrefix === '' ? '__scope_root__/' : instancePrefix;
}

/**
 * 找出所有会解析到指定 Goto 的 From 块（包含该 Goto 所在实例及其下级子模块中的 From）。
 * `gotoScopeId` 缺省表示根作用域；Goto 不存在时返回空数组。
 */
export function findMatchingFroms(
  document: Pick<ModelDocument, 'semantic'>,
  gotoScopeId: string | undefined,
  gotoBlockId: string,
): GotoFromRef[] {
  const semantic = document.semantic;
  const defs = semantic.subsystems ?? {};
  const result: GotoFromRef[] = [];
  /** 由外到内的局部 tag 帧：rawTag → 声明它的 Goto 唯一标识（实例前缀 + 块 ID） */
  const tagScopeStack: Array<Map<string, string>> = [];
  /** 全局 tag → 全局 Goto 唯一标识 */
  const globalOwners = new Map<string, string>();
  let targetOwner: string | undefined;

  const collectGlobal = (blocks: readonly SemanticBlock[]): void => {
    for (const block of blocks) {
      if (block?.type !== 'Goto' || readScope(block) !== 'global') continue;
      const tag = readTag(block);
      if (tag !== '' && !globalOwners.has(tag)) globalOwners.set(tag, `global:${tag}`);
    }
  };
  collectGlobal(semantic.blocks ?? []);
  for (const def of Object.values(defs)) collectGlobal(def.blocks ?? []);

  const walk = (scope: RawScope, instancePrefix: string, stack: readonly string[]): void => {
    const localPrefix = localTagPrefix(instancePrefix);
    const frame = new Map<string, string>();
    for (const block of scope.blocks) {
      if (block?.type !== 'Goto') continue;
      const tag = readTag(block);
      if (tag === '' || readScope(block) === 'global') continue;
      const owner = `${localPrefix}${block.id}`;
      frame.set(tag, owner);
      if (scope.defId === gotoScopeId && block.id === gotoBlockId) targetOwner = owner;
    }
    if (scope.defId === gotoScopeId) {
      for (const block of scope.blocks) {
        if (block?.type !== 'Goto' || block.id !== gotoBlockId || readScope(block) !== 'global') {
          continue;
        }
        const tag = readTag(block);
        if (tag !== '') targetOwner = `global:${tag}`;
      }
    }
    tagScopeStack.push(frame);
    for (const block of scope.blocks) {
      if (block?.type === 'From') {
        const tag = readTag(block);
        if (tag === '' || targetOwner === undefined) continue;
        let owner: string | undefined;
        for (let i = tagScopeStack.length - 1; i >= 0; i -= 1) {
          const hit = tagScopeStack[i]!.get(tag);
          if (hit !== undefined) {
            owner = hit;
            break;
          }
        }
        owner ??= globalOwners.get(tag);
        if (owner === targetOwner) {
          result.push({
            ...(scope.defId !== undefined ? { scopeId: scope.defId } : {}),
            blockId: block.id,
          });
        }
      } else if (block?.type === 'Subsystem') {
        const defId = definitionOf(block);
        if (!defId || !defs[defId] || stack.includes(defId)) continue;
        const def = defs[defId];
        walk(
          { defId, blocks: def.blocks ?? [] },
          `${instancePrefix}${block.id}/`,
          [...stack, defId],
        );
      }
    }
    tagScopeStack.pop();
  };

  walk({ blocks: semantic.blocks ?? [] }, '', []);
  return result;
}

/** 为拆分出的 local Goto/From 生成一个全文档未使用的 tag（sig_1、sig_2…） */
export function nextSplitTag(document: Pick<ModelDocument, 'semantic'>): string {
  const used = new Set<string>();
  const collect = (blocks: readonly SemanticBlock[]): void => {
    for (const block of blocks) {
      if (block?.type !== 'Goto' && block?.type !== 'From') continue;
      const tag = readTag(block);
      if (tag !== '') used.add(tag);
    }
  };
  collect(document.semantic.blocks ?? []);
  for (const def of Object.values(document.semantic.subsystems ?? {})) collect(def.blocks ?? []);
  let index = 1;
  while (used.has(`sig_${String(index)}`)) index += 1;
  return `sig_${String(index)}`;
}

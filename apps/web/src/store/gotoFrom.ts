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
import { collectGotoMatchRefs } from './matchRefs';

/** 匹配到的 From 位置（scopeId 缺省表示根作用域） */
export interface GotoFromRef {
  readonly scopeId?: string;
  readonly blockId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTag(block: SemanticBlock | undefined): string {
  const raw = isRecord(block?.params) ? block.params.tag : undefined;
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * 找出所有会解析到指定 Goto 的 From 块（包含该 Goto 所在实例及其下级子模块中的 From）。
 * `gotoScopeId` 缺省表示根作用域；Goto 不存在时返回空数组。
 * 遍历与 tag 解析统一委托给 `matchRefs.ts` 的共享逻辑，避免两份口径。
 */
export function findMatchingFroms(
  document: Pick<ModelDocument, 'semantic'>,
  gotoScopeId: string | undefined,
  gotoBlockId: string,
): GotoFromRef[] {
  return collectGotoMatchRefs(
    document,
    (scope, block) => scope.defId === gotoScopeId && block.id === gotoBlockId,
  ).map((ref) => {
    const scopeId =
      ref.stack.length > 0 ? ref.stack[ref.stack.length - 1]!.definitionId : undefined;
    return {
      ...(scopeId !== undefined ? { scopeId } : {}),
      blockId: ref.blockId,
    };
  });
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

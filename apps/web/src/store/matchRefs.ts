/**
 * Goto / From / SignalWrite / SignalRead 匹配引用的纯函数层。
 *
 * 匹配口径与 `packages/compiler/src/expandSubsystems.ts` 一致：
 * - 局部 Goto（缺省 / scope='local'）按实例路径前缀隔离，在其所属实例及下级子模块可见；
 * - From 由内向外查找可见局部 tag，未命中才匹配全局 Goto；
 * - 根作用域的局部前缀为 `__scope_root__/`；
 * - SignalWrite / SignalRead 按 `params.name.trim()` 在整份文档全局配对，无作用域隔离。
 *
 * 输出携带从根到目标块所在作用域的完整实例栈，供匹配检查器跳转消歧。
 * 纯函数：不修改入参、不使用全局状态；权威语义仍由编译器展平与校验裁决。
 */
import type { ModelDocument, SemanticBlock, SubsystemDef } from '@ode/contracts';
import type { ScopeFrame } from './ephemeralStore';

export type MatchBlockType = 'Goto' | 'From' | 'SignalWrite' | 'SignalRead';

export interface MatchRef {
  readonly blockId: string;
  /** 从根到该块所在作用域的完整实例栈；根为 [] */
  readonly stack: readonly ScopeFrame[];
}

export interface MatchGroup {
  readonly kind: MatchBlockType;
  readonly title: string;
  readonly items: readonly MatchRef[];
}

/** 根作用域局部 Goto 的 tag 前缀（与编译器 ROOT_LOCAL_TAG_PREFIX 一致） */
const ROOT_LOCAL_TAG_PREFIX = '__scope_root__/';

const TITLES: Readonly<Record<MatchBlockType, string>> = {
  Goto: '匹配的 From',
  From: '匹配的 Goto',
  SignalWrite: '匹配的 Signal Read',
  SignalRead: '匹配的 Signal Write',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTag(block: SemanticBlock | undefined): string {
  const raw = isRecord(block?.params) ? block.params.tag : undefined;
  return typeof raw === 'string' ? raw.trim() : '';
}

function readName(block: SemanticBlock | undefined): string {
  const raw = isRecord(block?.params) ? block.params.name : undefined;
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

function sameStack(a: readonly ScopeFrame[], b: readonly ScopeFrame[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (frame, index) =>
        frame?.definitionId === b[index]?.definitionId &&
        frame?.instanceId === b[index]?.instanceId,
    )
  );
}

/** 单个实例路径上的作用域信息；tagScopeStack 仅在 visit 回调执行期间可读 */
export interface InstanceScope {
  readonly defId?: string;
  readonly stack: readonly ScopeFrame[];
  /** 本实例的局部 tag 前缀（根为 `__scope_root__/`，子实例以 `/` 结尾） */
  readonly localPrefix: string;
  readonly blocks: readonly SemanticBlock[];
  /** 由外到内的局部 tag 帧：tag → 声明它的 Goto 唯一标识（实例前缀 + 块 ID） */
  readonly tagScopeStack: readonly (ReadonlyMap<string, string>)[];
  /** 全局 tag → 全局 Goto 唯一标识 */
  readonly globalOwners: ReadonlyMap<string, string>;
}

/** 由内向外解析 From tag 归属的 Goto 唯一标识，未命中局部 tag 时回退全局 */
export function resolveFromOwner(scope: InstanceScope, tag: string): string | undefined {
  for (let i = scope.tagScopeStack.length - 1; i >= 0; i -= 1) {
    const hit = scope.tagScopeStack[i]!.get(tag);
    if (hit !== undefined) return hit;
  }
  return scope.globalOwners.get(tag);
}

/**
 * 遍历从根出发的所有实例路径：同一子模块定义被实例化多次时，每个路径独立遍历并携带各自实例栈。
 * visit 返回的 state 会沿该路径向下传递（用于继承祖先 Goto 的 owner）。
 */
export function walkInstanceScopes<State = void>(
  document: Pick<ModelDocument, 'semantic'>,
  visit: (scope: InstanceScope, state: State | undefined) => State | undefined,
): void {
  const semantic = document.semantic;
  const defs: Record<string, SubsystemDef> = isRecord(semantic.subsystems)
    ? (semantic.subsystems as Record<string, SubsystemDef>)
    : {};
  const globalOwners = new Map<string, string>();
  const collectGlobal = (blocks: readonly SemanticBlock[] | undefined): void => {
    for (const block of blocks ?? []) {
      if (block?.type !== 'Goto' || readScope(block) !== 'global') continue;
      const tag = readTag(block);
      if (tag !== '' && !globalOwners.has(tag)) globalOwners.set(tag, `global:${tag}`);
    }
  };
  collectGlobal(semantic.blocks);
  for (const def of Object.values(defs)) collectGlobal(def.blocks);

  const tagScopeStack: Array<Map<string, string>> = [];
  const walk = (
    defId: string | undefined,
    blocks: readonly SemanticBlock[] | undefined,
    instancePrefix: string,
    stack: readonly ScopeFrame[],
    carried: State | undefined,
  ): void => {
    const blockList = blocks ?? [];
    const localPrefix = instancePrefix === '' ? ROOT_LOCAL_TAG_PREFIX : instancePrefix;
    // 先收集本实例声明的局部 Goto，保证 From 位于 Goto 之前也能按作用域解析
    const frame = new Map<string, string>();
    for (const block of blockList) {
      if (block?.type !== 'Goto') continue;
      const tag = readTag(block);
      if (tag === '' || readScope(block) === 'global') continue;
      frame.set(tag, `${localPrefix}${block.id}`);
    }
    tagScopeStack.push(frame);
    const nextCarried = visit(
      { defId, stack, localPrefix, blocks: blockList, tagScopeStack, globalOwners },
      carried,
    );
    for (const block of blockList) {
      if (block?.type !== 'Subsystem') continue;
      const childDefId = definitionOf(block);
      if (!childDefId) continue;
      const childDef = defs[childDefId];
      if (!childDef || stack.some((item) => item.definitionId === childDefId)) continue;
      walk(
        childDefId,
        childDef.blocks,
        `${instancePrefix}${block.id}/`,
        [...stack, { definitionId: childDefId, instanceId: block.id }],
        nextCarried,
      );
    }
    tagScopeStack.pop();
  };
  walk(undefined, semantic.blocks, '', [], undefined);
}

/**
 * 共享遍历：找出所有解析到目标 Goto 的 From（带完整实例栈）。
 * `isTargetGoto` 在当前实例作用域内判定目标 Goto；目标 owner 沿实例路径向下继承。
 */
export function collectGotoMatchRefs(
  document: Pick<ModelDocument, 'semantic'>,
  isTargetGoto: (scope: InstanceScope, block: SemanticBlock) => boolean,
): MatchRef[] {
  const result: MatchRef[] = [];
  walkInstanceScopes<string>(document, (scope, inheritedOwner) => {
    let targetOwner = inheritedOwner;
    for (const block of scope.blocks) {
      if (block?.type !== 'Goto' || !isTargetGoto(scope, block)) continue;
      const tag = readTag(block);
      if (tag === '') continue;
      targetOwner =
        readScope(block) === 'global' ? `global:${tag}` : `${scope.localPrefix}${block.id}`;
    }
    for (const block of scope.blocks) {
      if (block?.type !== 'From') continue;
      const tag = readTag(block);
      if (tag === '' || targetOwner === undefined) continue;
      if (resolveFromOwner(scope, tag) === targetOwner) {
        result.push({ blockId: block.id, stack: scope.stack });
      }
    }
    return targetOwner;
  });
  return result;
}

/** 沿实例栈定位作用域块表；定义或实例链不存在返回 undefined */
function resolveScopeBlocks(
  document: Pick<ModelDocument, 'semantic'>,
  stack: readonly ScopeFrame[],
): readonly SemanticBlock[] | undefined {
  let blocks: readonly SemanticBlock[] | undefined = document.semantic.blocks;
  for (const frame of stack) {
    if (!frame || typeof frame.definitionId !== 'string' || typeof frame.instanceId !== 'string') {
      return undefined;
    }
    const def = document.semantic.subsystems?.[frame.definitionId];
    if (!def) return undefined;
    const instance = (blocks ?? []).find(
      (block) => block?.id === frame.instanceId && block.type === 'Subsystem',
    );
    if (!instance || definitionOf(instance) !== frame.definitionId) return undefined;
    blocks = def.blocks;
  }
  return blocks ?? [];
}

/** 在指定实例栈处同步解析 From tag 的归属（tagScopeStack 为遍历期共享状态，不可跨回调保存） */
function resolveOwnerAtStack(
  document: Pick<ModelDocument, 'semantic'>,
  stack: readonly ScopeFrame[],
  tag: string,
): { readonly found: boolean; readonly owner: string | undefined } {
  let found = false;
  let owner: string | undefined;
  walkInstanceScopes(document, (scope) => {
    if (found || !sameStack(scope.stack, stack)) return;
    found = true;
    owner = resolveFromOwner(scope, tag);
  });
  return { found, owner };
}

/** 按 Goto 唯一标识查找实际解析到的 Goto（全局同 tag 以首个声明为准） */
function findGotoByOwner(
  document: Pick<ModelDocument, 'semantic'>,
  owner: string,
): MatchRef | undefined {
  let found: MatchRef | undefined;
  walkInstanceScopes(document, (scope) => {
    if (found !== undefined) return;
    for (const block of scope.blocks) {
      if (block?.type !== 'Goto') continue;
      const tag = readTag(block);
      if (tag === '') continue;
      const blockOwner =
        readScope(block) === 'global' ? `global:${tag}` : `${scope.localPrefix}${block.id}`;
      if (blockOwner === owner) {
        found = { blockId: block.id, stack: scope.stack };
        return;
      }
    }
  });
  return found;
}

/** 在整份文档中按块 ID 回退查找块（用于旧数据缺少有效栈时） */
function findBlockById(
  document: Pick<ModelDocument, 'semantic'>,
  blockId: string,
): SemanticBlock | undefined {
  const search = (blocks: readonly SemanticBlock[]): SemanticBlock | undefined =>
    blocks.find((block) => block?.id === blockId);
  const root = search(document.semantic.blocks ?? []);
  if (root) return root;
  for (const def of Object.values(document.semantic.subsystems ?? {})) {
    const hit = search(def.blocks ?? []);
    if (hit) return hit;
  }
  return undefined;
}

/** 目标实例栈无效时，按旧 scopeId 口径保守收集同 tag 的局部/全局 Goto */
function fallbackGotosByScopeId(
  document: Pick<ModelDocument, 'semantic'>,
  tag: string,
  scopeId: string | undefined,
): MatchRef[] {
  const defs = document.semantic.subsystems ?? {};
  const result: MatchRef[] = [];
  const seen = new Set<string>();
  const push = (ref: MatchRef): void => {
    const key = `${ref.stack.map((frame) => `${frame.definitionId}:${frame.instanceId}`).join('/')}|${ref.blockId}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(ref);
  };
  const scopeBlocks =
    scopeId === undefined ? document.semantic.blocks ?? [] : defs[scopeId]?.blocks ?? [];
  const scopeStack: readonly ScopeFrame[] =
    scopeId === undefined ? [] : [{ definitionId: scopeId, instanceId: scopeId }];
  for (const block of scopeBlocks) {
    if (block?.type !== 'Goto' || readScope(block) === 'global' || readTag(block) !== tag) continue;
    push({ blockId: block.id, stack: scopeStack });
  }
  walkInstanceScopes(document, (scope) => {
    for (const block of scope.blocks) {
      if (block?.type !== 'Goto' || readScope(block) !== 'global' || readTag(block) !== tag) {
        continue;
      }
      push({ blockId: block.id, stack: scope.stack });
    }
  });
  return result;
}

/** Goto → 所有解析到它的 From */
function collectFromsForGoto(
  document: Pick<ModelDocument, 'semantic'>,
  gotoBlockId: string,
  stack: readonly ScopeFrame[],
): MatchRef[] {
  const scopeBlocks = resolveScopeBlocks(document, stack);
  const gotoBlock = scopeBlocks?.find((block) => block?.id === gotoBlockId && block.type === 'Goto');
  if (readTag(gotoBlock) === '') return [];
  return collectGotoMatchRefs(
    document,
    (scope, block) => block.id === gotoBlockId && sameStack(scope.stack, stack),
  );
}

/** From → 唯一实际解析到的 Goto；栈无效时按 scopeId 保守回退 */
function collectGotoForFrom(
  document: Pick<ModelDocument, 'semantic'>,
  fromBlockId: string,
  stack: readonly ScopeFrame[],
): MatchRef[] {
  const scopeBlocks = resolveScopeBlocks(document, stack);
  const fromBlock =
    scopeBlocks?.find((block) => block?.id === fromBlockId && block.type === 'From') ??
    findBlockById(document, fromBlockId);
  const tag = readTag(fromBlock);
  if (tag === '') return [];
  if (fromBlock?.type === 'From' && scopeBlocks !== undefined) {
    const resolved = resolveOwnerAtStack(document, stack, tag);
    if (resolved.found) {
      const gotoRef =
        resolved.owner === undefined ? undefined : findGotoByOwner(document, resolved.owner);
      return gotoRef ? [gotoRef] : [];
    }
  }
  const scopeId = stack.length > 0 ? stack[stack.length - 1]!.definitionId : undefined;
  return fallbackGotosByScopeId(document, tag, scopeId);
}

/** SignalWrite ↔ SignalRead 全局配对（含未被根实例引用的定义） */
function collectSignalOpposites(
  document: Pick<ModelDocument, 'semantic'>,
  targetBlockId: string,
  stack: readonly ScopeFrame[],
  oppositeType: 'SignalWrite' | 'SignalRead',
): MatchRef[] {
  const scopeBlocks = resolveScopeBlocks(document, stack);
  const expectedType = oppositeType === 'SignalRead' ? 'SignalWrite' : 'SignalRead';
  const targetBlock =
    scopeBlocks?.find((block) => block?.id === targetBlockId && block.type === expectedType) ??
    findBlockById(document, targetBlockId);
  const name = readName(targetBlock);
  if (name === '') return [];

  const result: MatchRef[] = [];
  const visitedDefs = new Set<string>();
  walkInstanceScopes(document, (scope) => {
    if (scope.defId !== undefined) visitedDefs.add(scope.defId);
    for (const block of scope.blocks) {
      if (block?.type === oppositeType && readName(block) === name) {
        result.push({ blockId: block.id, stack: scope.stack });
      }
    }
  });
  // 未被任何实例引用的子模块定义：仍按「整份文档」口径纳入
  for (const [defId, def] of Object.entries(document.semantic.subsystems ?? {})) {
    if (visitedDefs.has(defId)) continue;
    const orphanStack: readonly ScopeFrame[] = [{ definitionId: defId, instanceId: defId }];
    for (const block of def.blocks ?? []) {
      if (block?.type === oppositeType && readName(block) === name) {
        result.push({ blockId: block.id, stack: orphanStack });
      }
    }
  }
  return result;
}

/**
 * 收集指定 Goto / From / SignalWrite / SignalRead 块的全部匹配引用。
 * `target.stack` 为从根到该块所在作用域的完整实例栈（根为 []）。
 */
export function collectMatchRefs(
  document: Pick<ModelDocument, 'semantic'>,
  target: {
    readonly kind: MatchBlockType;
    readonly blockId: string;
    readonly stack: readonly ScopeFrame[];
  },
): MatchGroup {
  const stack = target.stack ?? [];
  let items: readonly MatchRef[];
  switch (target.kind) {
    case 'Goto':
      items = collectFromsForGoto(document, target.blockId, stack);
      break;
    case 'From':
      items = collectGotoForFrom(document, target.blockId, stack);
      break;
    case 'SignalWrite':
      items = collectSignalOpposites(document, target.blockId, stack, 'SignalRead');
      break;
    case 'SignalRead':
      items = collectSignalOpposites(document, target.blockId, stack, 'SignalWrite');
      break;
  }
  return { kind: target.kind, title: TITLES[target.kind], items };
}

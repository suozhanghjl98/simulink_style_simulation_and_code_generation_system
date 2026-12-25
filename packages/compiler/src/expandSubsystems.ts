/**
 * 子模块展开（纯函数阶段：validate 之后、flatten 之前）。
 *
 * - 递归实例化 Subsystem：内部块/连线 ID 按实例路径加前缀（如 sub1/g1，嵌套 sub1/sub2/x），
 *   保证多实例/嵌套不冲突；
 * - 接口标签（Inport / Outport）不进入展开结果：通过零长度“连接别名”把父级连线与
 *   内部下游/上游连通，正确处理扇入、扇出、标签直连与嵌套；
 * - Goto 的 scope='local'（缺省）按实例路径前缀隔离，在其所属实例与所有下级子模块中可见；
 *   scope='global' 保持原 tag 全模型可见；From 从自身实例向上查找可见局部 tag，未命中则匹配全局 tag；
 * - Observer 保留名称/分组，块 ID（即 probe id）为命名空间后 ID；
 * - 展开结果不含 Subsystem / Inport / Outport 块；无子模块的文档原样透传。
 */
import type {
  Diagnostic,
  Line,
  NormalizedSemantic,
  PortRef,
  ResolvedParameter,
  SemanticBlock,
  SubsystemDef,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES } from '../../contracts/src/constants';
import { makeDiagnostic } from '../../contracts/src/diagnostics';
import { resolveDefaultTypes } from './typeRules';
import {
  resolveInstanceParameterValues,
  resolveLocalParameterDeclarations,
  type ResolvedLocalParameterDecl,
} from './localParams';
import { resolveBlockParameterRefs, type ScopedParameter } from './resolveParams';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  portLabelName,
} from '../../blockspecs/src/blockPorts';

/** §3.0 已裁定契约类型（与 @ode/contracts 保持同一类型身份） */
export type { EnableSpec, GuardDecl, GuardKey } from '@ode/contracts';
import type { EnableSpec, GuardDecl, GuardKey } from '@ode/contracts';

export type EnableCapableDef = SubsystemDef & { enable?: EnableSpec };
export type GuardedLine = Line & { guard?: GuardKey };

export const ENABLE_DIAGNOSTIC_CODES = {
  E_ENABLE_PORT: 'E_ENABLE_PORT',
  E_ENABLE_GLOBAL_GOTO: 'E_ENABLE_GLOBAL_GOTO',
  E_ENABLE_SIGNAL_WRITE: 'E_ENABLE_SIGNAL_WRITE',
} as const;

export interface ExpandSubsystemsResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  expanded?: NormalizedSemantic;
  /** 仅当存在使能定义时透传，确保无 enable 模型逐字段不变 */
  guards?: GuardDecl[];
}

interface InstanceMeta {
  defId: string;
  /** 定义内 Inport 标签名 → 标签块命名空间 ID */
  inputLabels: Map<string, string>;
  /** 定义内 Outport 标签名 → 标签块命名空间 ID */
  outputLabels: Map<string, string>;
}

interface LabelMeta {
  instanceId: string;
  name: string;
}

interface LocalScope {
  /** 局部参数名 → 已解析元数据（tunable=false） */
  params: Record<string, ResolvedParameter>;
  /** 局部参数名 → 该实例的命名空间常量键（并入展开后 constants 表） */
  keys: Record<string, string>;
  values: Record<string, number>;
}

const SEP = '\u0000';
/** 根作用域局部 Goto 的 tag 前缀（与全局 tag、实例路径前缀区分） */
export const ROOT_LOCAL_TAG_PREFIX = '__scope_root__/';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function endpointKey(endpoint: PortRef): string {
  return `${endpoint.block}${SEP}${endpoint.port}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapePointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** 按解析后的可见作用域重写 Goto/From 的 tag；其余情况保持原 tag */
function renameBlock(block: SemanticBlock, id: string, tagOverride?: string): SemanticBlock {
  const params = isRecord(block.params) ? { ...block.params } : {};
  if (tagOverride !== undefined) params.tag = tagOverride;
  return { ...block, id, params };
}

/** 合并由外到内的局部参数链（内层遮蔽同名外层） */
function mergeLocalScopes(chain: readonly LocalScope[]): LocalScope {
  const merged: LocalScope = { params: {}, keys: {}, values: {} };
  for (const scope of chain) {
    Object.assign(merged.params, scope.params);
    Object.assign(merged.keys, scope.keys);
    Object.assign(merged.values, scope.values);
  }
  return merged;
}

/**
 * 展开子模块：返回不含结构块的规范化语义。
 * 纯函数：不修改入参、不使用全局状态；输出顺序确定。
 */
export function expandSubsystems(normalized: NormalizedSemantic): ExpandSubsystemsResult {
  const diagnostics: Diagnostic[] = [];
  const defs: Record<string, SubsystemDef> = isRecord(normalized.subsystems)
    ? (normalized.subsystems as Record<string, SubsystemDef>)
    : {};
  const subsystemIds = Object.keys(defs);
  if (subsystemIds.length === 0) {
    return { ok: true, diagnostics, expanded: { ...normalized } };
  }

  const defaults = resolveDefaultTypes(normalized.config?.codegen);
  const globalParams: Record<string, ResolvedParameter> = normalized.resolvedParameters
    ? { ...normalized.resolvedParameters }
    : {};
  const baseConstants: Record<string, number> = {
    ...(isRecord(normalized.boundaries?.constants) ? (normalized.boundaries.constants as Record<string, number>) : {}),
    ...(isRecord(normalized.constants) ? (normalized.constants as Record<string, number>) : {}),
  };
  const localConstants: Record<string, number> = {};
  const usedConstantKeys = new Set<string>(Object.keys(baseConstants));
  let localKeySeq = 0;
  const nextLocalKey = (instancePrefix: string, name: string): string => {
    const sanitizedPrefix = instancePrefix.replace(/[^A-Za-z0-9_]/g, '_');
    const base = `__lp_${sanitizedPrefix}${name}`;
    let key = base;
    while (usedConstantKeys.has(key)) {
      localKeySeq += 1;
      key = `${base}_${String(localKeySeq)}`;
    }
    usedConstantKeys.add(key);
    return key;
  };
  const declCache = new Map<string, Record<string, ResolvedLocalParameterDecl>>();
  const getDeclarations = (defId: string, def: SubsystemDef): Record<string, ResolvedLocalParameterDecl> => {
    const cached = declCache.get(defId);
    if (cached) return cached;
    const result = resolveLocalParameterDeclarations(
      def.parameters,
      defaults,
      `/semantic/subsystems/${escapePointer(defId)}/parameters`,
    );
    diagnostics.push(...result.diagnostics);
    declCache.set(defId, result.declarations);
    return result.declarations;
  };
  const resolveScopeLocals = (
    def: SubsystemDef,
    defId: string,
    rawValues: unknown,
    valuesPath: string,
    blockId: string,
    instancePrefix: string,
    visibleParams: Readonly<Record<string, unknown>>,
  ): LocalScope | undefined => {
    const decls = getDeclarations(defId, def);
    const result = resolveInstanceParameterValues(decls, rawValues, valuesPath, blockId);
    diagnostics.push(...result.diagnostics);
    if (!result.ok) return undefined;
    const keys: Record<string, string> = {};
    const values: Record<string, number> = {};
    for (const name of Object.keys(result.values).sort(compareText)) {
      const value = result.values[name]!;
      const key = nextLocalKey(instancePrefix, name);
      keys[name] = key;
      values[name] = value;
      localConstants[key] = value;
      if (Object.prototype.hasOwnProperty.call(visibleParams, name)) {
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.I_PARAM_SHADOWED,
            `局部参数 "${name}" 遮蔽了更高层的同名参数（实例 ${blockId}）`,
            `/semantic/subsystems/${escapePointer(defId)}/parameters/${escapePointer(name)}`,
            { origin: { blockId } },
          ),
        );
      }
    }
    return { params: { ...result.resolved }, keys, values };
  };

  const leafBlocks = new Map<string, SemanticBlock>();
  const guardOfBlock = new Map<string, GuardKey>();
  const instances = new Map<string, InstanceMeta>();
  const inportLabels = new Map<string, LabelMeta>();
  const outportLabels = new Map<string, LabelMeta>();
  const allLines: GuardedLine[] = [];
  interface PendingGuard {
    decl: Omit<GuardDecl, 'outportSources'>;
    outports: Array<{
      name: string;
      labelId: string;
      initialOutput: number;
      disabledOutput?: 'hold' | 'reset';
    }>;
  }
  const pendingGuards: PendingGuard[] = [];
  const rootLineIds = new Set<string>(
    (normalized.lines ?? []).map((line) => String(line?.id ?? '')),
  );

  /** 由内到外查找可见的局部 Goto tag（本实例 > 父实例 > …） */
  const tagScopeStack: Array<Map<string, string>> = [];
  const resolveLocalTag = (rawTag: string): string | undefined => {
    for (let i = tagScopeStack.length - 1; i >= 0; i -= 1) {
      const hit = tagScopeStack[i]!.get(rawTag);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const inlineScope = (
    blocks: readonly SemanticBlock[],
    lines: readonly Line[],
    prefix: string,
    instanceId: string | undefined,
    stack: readonly string[],
    defBasePath: string,
    localChain: readonly LocalScope[],
    guard: GuardKey,
  ): void => {
    const idMap = new Map<string, string>();
    const blockList = Array.isArray(blocks) ? blocks : [];
    const instanceLocalPrefix = prefix === '' ? ROOT_LOCAL_TAG_PREFIX : prefix;
    // 先收集本实例声明的局部 Goto，保证 From 位于 Goto 之前也能按作用域解析
    const localTagFrame = new Map<string, string>();
    for (const block of blockList) {
      if (!block || typeof block !== 'object' || String(block.type) !== 'Goto') continue;
      const params = isRecord(block.params) ? block.params : {};
      const rawTag = typeof params.tag === 'string' ? params.tag.trim() : '';
      if (rawTag === '' || params.scope === 'global') continue;
      localTagFrame.set(rawTag, `${instanceLocalPrefix}${rawTag}`);
    }
    tagScopeStack.push(localTagFrame);

    for (let blockIndex = 0; blockIndex < blockList.length; blockIndex += 1) {
      const block = blockList[blockIndex];
      if (!block || typeof block !== 'object') continue;
      const oldId = String(block.id ?? '');
      if (!oldId) continue;
      const newId = `${prefix}${oldId}`;
      idMap.set(oldId, newId);
      const type = String(block.type);
      if (guard !== '') {
        const blockParams = isRecord(block.params) ? block.params : {};
        if (type === 'Goto' && blockParams.scope === 'global') {
          diagnostics.push(
            makeDiagnostic(
              ENABLE_DIAGNOSTIC_CODES.E_ENABLE_GLOBAL_GOTO,
              `使能守卫域内禁止写入全局 Goto：${newId}`,
              `${defBasePath}/blocks/${blockIndex}/params/scope`,
              { origin: { blockId: newId } },
            ),
          );
        } else if (type === 'SignalWrite') {
          diagnostics.push(
            makeDiagnostic(
              ENABLE_DIAGNOSTIC_CODES.E_ENABLE_SIGNAL_WRITE,
              `使能守卫域内禁止 SignalWrite：${newId}`,
              `${defBasePath}/blocks/${blockIndex}`,
              { origin: { blockId: newId } },
            ),
          );
        }
      }
      if (type === 'Subsystem') {
        const params = isRecord(block.params) ? block.params : {};
        const defId = typeof params.definition === 'string' ? params.definition : '';
        const def = defs[defId];
        if (!def || !isRecord(def)) {
          diagnostics.push(
            makeDiagnostic(
              EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
              `子模块实例 ${newId} 引用了不存在的定义 ${defId || '(空)'}`,
              `/semantic/subsystems/${escapePointer(defId)}`,
              { origin: { blockId: newId } },
            ),
          );
          continue;
        }
        if (stack.includes(defId)) {
          diagnostics.push(
            makeDiagnostic(
              EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
              `子模块定义循环引用：${[...stack, defId].join(' → ')}`,
              `/semantic/subsystems/${escapePointer(defId)}`,
              { origin: { blockId: newId } },
            ),
          );
          continue;
        }
        const outerLocals = mergeLocalScopes(localChain);
        const childLocals = resolveScopeLocals(
          def,
          defId,
          params.parameterValues,
          `${defBasePath}/blocks/${blockIndex}/params/parameterValues`,
          newId,
          `${newId}/`,
          { ...globalParams, ...outerLocals.params },
        );
        if (childLocals === undefined) continue;
        const meta: InstanceMeta = {
          defId,
          inputLabels: new Map<string, string>(),
          outputLabels: new Map<string, string>(),
        };
        instances.set(newId, meta);
        let childGuard = guard;
        const enableRaw = (def as EnableCapableDef).enable;
        if (enableRaw !== undefined) {
          const enablePath = `${defBasePath}/enable`;
          if (!isRecord(enableRaw)) {
            diagnostics.push(
              makeDiagnostic(
                ENABLE_DIAGNOSTIC_CODES.E_ENABLE_PORT,
                `子模块定义 ${defId} 的 enable 配置非法`,
                enablePath,
                { origin: { blockId: newId } },
              ),
            );
          } else {
            const enable = enableRaw as EnableSpec;
            const rawPortName = enable.portName;
            const portName = rawPortName === undefined
              ? 'en'
              : typeof rawPortName === 'string' ? rawPortName.trim() : '';
            const defBlocks = Array.isArray(def.blocks) ? def.blocks : [];
            let conflictId: string | undefined;
            for (const candidate of defBlocks) {
              if (!candidate || typeof candidate !== 'object') continue;
              if (candidate.type !== 'Inport' && candidate.type !== 'Outport') continue;
              if (portLabelName(candidate) === portName && conflictId === undefined) {
                conflictId = String(candidate.id ?? '');
              }
            }
            const idCollision = defBlocks.some(
              (candidate) => candidate && String(candidate.id ?? '') === '__enable_inport__',
            );
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(portName) || conflictId !== undefined || idCollision) {
              diagnostics.push(
                makeDiagnostic(
                  ENABLE_DIAGNOSTIC_CODES.E_ENABLE_PORT,
                  `使能端口名 "${portName}" 非法或与定义内已有端口/内部标识符冲突（实例 ${newId}）`,
                  enablePath,
                  { origin: { blockId: conflictId ?? newId } },
                ),
              );
            } else {
              childGuard = `${guard}${SEP}${newId}`;
              const syntheticId = `${newId}/__enable_inport__`;
              const syntheticBlock: SemanticBlock = {
                id: syntheticId,
                type: 'Inport',
                params: { name: portName, dtype: 'bool' },
              };
              meta.inputLabels.set(portName, syntheticId);
              leafBlocks.set(syntheticId, syntheticBlock);
              guardOfBlock.set(syntheticId, childGuard);
              const statesWhenEnabling: 'hold' | 'reset' = enable.statesWhenEnabling === 'reset' ? 'reset' : 'hold';
              const disabledOutput: 'hold' | 'reset' = enable.disabledOutput === 'reset' ? 'reset' : 'hold';
              const initialOutput =
                typeof enable.initialOutput === 'number' && Number.isFinite(enable.initialOutput)
                  ? enable.initialOutput
                  : 0;
              const outports: Array<{
                name: string;
                labelId: string;
                initialOutput: number;
                disabledOutput?: 'hold' | 'reset';
              }> = [];
              for (const candidate of defBlocks) {
                if (!candidate || typeof candidate !== 'object' || candidate.type !== 'Outport') continue;
                const name = portLabelName(candidate);
                if (!name) continue;
                const outParams = isRecord(candidate.params) ? candidate.params : {};
                outports.push({
                  name,
                  labelId: `${newId}/${String(candidate.id ?? '')}`,
                  initialOutput:
                    typeof outParams.initialOutput === 'number' && Number.isFinite(outParams.initialOutput)
                      ? outParams.initialOutput
                      : initialOutput,
                  ...(outParams.disabledOutput === 'hold' || outParams.disabledOutput === 'reset'
                    ? { disabledOutput: outParams.disabledOutput }
                    : {}),
                });
              }
              pendingGuards.push({
                decl: {
                  instanceId: newId,
                  parentGuard: guard,
                  guard: childGuard,
                  enableSource: { block: syntheticId, port: INPORT_OUTPUT_PORT },
                  statesWhenEnabling,
                  disabledOutput,
                  initialOutput,
                },
                outports,
              });
            }
          }
        }
        inlineScope(
          def.blocks ?? [],
          def.lines ?? [],
          `${newId}/`,
          newId,
          [...stack, defId],
          `/semantic/subsystems/${escapePointer(defId)}`,
          [...localChain, childLocals],
          childGuard,
        );
        continue;
      }
      if (type === 'Inport' || type === 'Outport') {
        if (instanceId === undefined) {
          // 根层不得出现使能端口（validate 已对接口标签报 E_SUBSYSTEM）
          if (type === 'Inport' && isRecord(block.params) && block.params.role === 'enable') {
            diagnostics.push(
              makeDiagnostic(
                ENABLE_DIAGNOSTIC_CODES.E_ENABLE_PORT,
                `根层禁止出现使能端口：${newId}`,
                `${defBasePath}/blocks/${blockIndex}`,
                { origin: { blockId: newId } },
              ),
            );
          }
          continue;
        }
        const meta = instances.get(instanceId);
        const name = portLabelName(block);
        if (!meta || !name) continue;
        const target = type === 'Inport' ? meta.inputLabels : meta.outputLabels;
        if (!target.has(name)) target.set(name, newId);
        if (type === 'Inport') inportLabels.set(newId, { instanceId, name });
        else outportLabels.set(newId, { instanceId, name });
        continue;
      }
      if (!leafBlocks.has(newId)) {
        let tagOverride: string | undefined;
        if (type === 'Goto' || type === 'From') {
          const params = isRecord(block.params) ? block.params : {};
          const rawTag = typeof params.tag === 'string' ? params.tag.trim() : '';
          if (rawTag !== '') {
            if (type === 'Goto' && params.scope !== 'global') {
              tagOverride = `${instanceLocalPrefix}${rawTag}`;
            } else if (type === 'From') {
              tagOverride = resolveLocalTag(rawTag);
            }
          }
        }
        let resolvedBlock = renameBlock(block, newId, tagOverride);
        if (instanceId !== undefined) {
          // 定义内块：按当前实例作用域（全局 + 由外到内的局部参数，内层优先）解析参数引用
          const effectiveLocals = mergeLocalScopes(localChain);
          const effective: Record<string, ScopedParameter> = {};
          for (const [name, param] of Object.entries(globalParams)) effective[name] = param;
          for (const [name, param] of Object.entries(effectiveLocals.params)) {
            effective[name] = { ...param, local: true };
          }
          resolvedBlock = resolveBlockParameterRefs(
            resolvedBlock,
            `${defBasePath}/blocks/${blockIndex}/params`,
            effective,
            defaults,
            diagnostics,
          );
          if (resolvedBlock.type === 'Compute' && Object.keys(effectiveLocals.keys).length > 0) {
            const existing = isRecord(resolvedBlock.params) ? resolvedBlock.params : {};
            const localTypes: Record<string, string> = {};
            for (const [name, key] of Object.entries(effectiveLocals.keys)) {
              const param = effectiveLocals.params[name];
              if (param) localTypes[key] = param.type;
            }
            resolvedBlock = {
              ...resolvedBlock,
              params: {
                ...existing,
                __localParams: { ...effectiveLocals.keys },
                ...(Object.keys(localTypes).length > 0 ? { __localParamTypes: localTypes } : {}),
              },
            };
          }
        }
        leafBlocks.set(newId, resolvedBlock);
        guardOfBlock.set(newId, guard);
      }
    }

    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || typeof line !== 'object') continue;
      const fromBlock = idMap.get(String(line.from?.block ?? ''));
      const toBlock = idMap.get(String(line.to?.block ?? ''));
      if (!fromBlock || !toBlock) continue;
      allLines.push({
        ...line,
        id: `${prefix}${String(line.id ?? '')}`,
        from: { block: fromBlock, port: String(line.from?.port ?? '') },
        to: { block: toBlock, port: String(line.to?.port ?? '') },
        ...(guard !== '' ? { guard } : {}),
      });
    }
    tagScopeStack.pop();
  };

  if (isRecord(normalized as unknown as Record<string, unknown>) && 'enable' in normalized) {
    diagnostics.push(
      makeDiagnostic(
        ENABLE_DIAGNOSTIC_CODES.E_ENABLE_PORT,
        '根层语义不得声明 enable 使能端口',
        '/semantic/enable',
      ),
    );
  }
  inlineScope(normalized.blocks ?? [], normalized.lines ?? [], '', undefined, [], '/semantic', [], '');

  if (diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, diagnostics };
  }

  // 从各作用域收集：真实信号源（叶子块输出端）沿“线 + 接口零边”可达的真实信号汇（叶子块输入端）
  const linesByFrom = new Map<string, Line[]>();
  for (const line of allLines) {
    const key = endpointKey(line.from);
    const list = linesByFrom.get(key) ?? [];
    list.push(line);
    linesByFrom.set(key, list);
  }

  const isLeaf = (blockId: string): boolean => leafBlocks.has(blockId);
  const isInstance = (blockId: string): boolean => instances.has(blockId);
  const outportMeta = (blockId: string): LabelMeta | undefined => outportLabels.get(blockId);

  /** 从“端点作为信号源”出发正向可达的叶子输入端口（记录到 out 集合） */
  const collectTargets = (
    endpoint: PortRef,
    visited: Set<string>,
    targets: Set<string>,
  ): void => {
    const key = endpointKey(endpoint);
    if (visited.has(key)) return;
    visited.add(key);
    const blockId = endpoint.block;
    const port = endpoint.port;
    // 零边：Outport 标签输入 → 所属 Subsystem 实例的对应输出端口
    const outMeta = outportMeta(blockId);
    if (outMeta && port === OUTPORT_INPUT_PORT) {
      walkSource({ block: outMeta.instanceId, port: outMeta.name }, visited, targets);
      return;
    }
    if (isLeaf(blockId)) {
      targets.add(key);
      return;
    }
    // 零边：Subsystem 实例输入端口 → 定义内对应 Inport 标签输出
    const meta = instances.get(blockId);
    if (meta) {
      const labelId = meta.inputLabels.get(port);
      if (labelId) {
        if (isLeaf(labelId)) {
          // 合成使能 Inport 作为内部叶子块：父级连线直接成为指向其实体的连线
          targets.add(endpointKey({ block: labelId, port: INPORT_OUTPUT_PORT }));
        } else {
          walkSource({ block: labelId, port: INPORT_OUTPUT_PORT }, visited, targets);
        }
      }
    }
  };

  const walkSource = (endpoint: PortRef, visited: Set<string>, targets: Set<string>): void => {
    const key = endpointKey(endpoint);
    if (visited.has(key)) return;
    visited.add(key);
    const blockId = endpoint.block;
    // 零边：Subsystem 实例输入端口 → Inport 标签输出（端口必须是输入标签名）
    const meta = instances.get(blockId);
    if (meta && meta.inputLabels.has(endpoint.port)) {
      const labelId = meta.inputLabels.get(endpoint.port)!;
      walkSource({ block: labelId, port: INPORT_OUTPUT_PORT }, visited, targets);
      return;
    }
    // 零边：Outport 标签输入（作为源继续，一般不会出现于此）
    const outMeta = outportMeta(blockId);
    if (outMeta && endpoint.port === OUTPORT_INPUT_PORT) {
      walkSource({ block: outMeta.instanceId, port: outMeta.name }, visited, targets);
      return;
    }
    for (const line of linesByFrom.get(key) ?? []) {
      collectTargets(line.to, visited, targets);
    }
  };

  // 真实信号源：所有作为连线 from 端点的叶子块端口
  const sourceEndpoints = new Map<string, PortRef>();
  for (const line of allLines) {
    if (isLeaf(line.from.block)) sourceEndpoints.set(endpointKey(line.from), { ...line.from });
  }

  // 原始连线元数据（用于保留直接连线的 id / signal / type / dimension）
  const directRootLines = new Map<string, Line>();
  for (const line of normalized.lines ?? []) {
    directRootLines.set(`${endpointKey(line.from)}=>${endpointKey(line.to)}`, line);
  }
  const allExactLines = new Map<string, Line>();
  for (const line of allLines) {
    const key = `${endpointKey(line.from)}=>${endpointKey(line.to)}`;
    if (!allExactLines.has(key)) allExactLines.set(key, line);
  }

  const usedIds = new Set<string>(rootLineIds);
  for (const line of allLines) usedIds.add(line.id);
  let generatedSeq = 0;
  const nextLineId = (): string => {
    let id = '';
    do {
      generatedSeq += 1;
      id = `xsub-${generatedSeq}`;
    } while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };

  const pairs: Array<{ source: PortRef; target: PortRef }> = [];
  const sourceKeys = [...sourceEndpoints.keys()].sort(compareText);
  for (const sourceKey of sourceKeys) {
    const source = sourceEndpoints.get(sourceKey)!;
    const targets = new Set<string>();
    walkSource(source, new Set<string>(), targets);
    for (const targetKey of [...targets].sort(compareText)) {
      const sepAt = targetKey.indexOf(SEP);
      pairs.push({
        source,
        target: { block: targetKey.slice(0, sepAt), port: targetKey.slice(sepAt + 1) },
      });
    }
  }

  const lines: GuardedLine[] = pairs.map(({ source, target }) => {
    const pairKey = `${endpointKey(source)}=>${endpointKey(target)}`;
    const direct = directRootLines.get(pairKey);
    const sourceGuard = guardOfBlock.get(source.block) ?? '';
    if (direct) {
      return {
        ...direct,
        id: String(direct.id ?? ''),
        from: { ...source },
        to: { ...target },
        ...(sourceGuard !== '' ? { guard: sourceGuard } : {}),
      };
    }
    const exact = allExactLines.get(pairKey);
    const line: GuardedLine = {
      id: nextLineId(),
      from: { ...source },
      to: { ...target },
    };
    if (exact) {
      if (exact.type !== undefined) line.type = exact.type;
      if (exact.dimension !== undefined) line.dimension = exact.dimension;
      if (exact.signal !== undefined) line.signal = exact.signal;
    }
    if (sourceGuard !== '') line.guard = sourceGuard;
    return line;
  });
  lines.sort((a, b) => {
    const ka = `${endpointKey(a.from)}=>${endpointKey(a.to)}`;
    const kb = `${endpointKey(b.from)}=>${endpointKey(b.to)}`;
    if (ka !== kb) return compareText(ka, kb);
    return compareText(a.id, b.id);
  });

  // 反向追溯驱动 Outport.u 的展开后端点（含嵌套 Subsystem 输出端口）
  const upstreamSource = (endpoint: PortRef, visited: Set<string>): PortRef | undefined => {
    const key = endpointKey(endpoint);
    if (visited.has(key)) return undefined;
    visited.add(key);
    const candidates: PortRef[] = [];
    for (const line of allLines) {
      if (endpointKey(line.to) !== key) continue;
      if (isLeaf(line.from.block)) {
        candidates.push(line.from);
      } else {
        const meta = instances.get(line.from.block);
        const nestedOut = meta?.outputLabels.get(line.from.port);
        if (nestedOut) {
          const resolved = upstreamSource({ block: nestedOut, port: OUTPORT_INPUT_PORT }, visited);
          if (resolved) candidates.push(resolved);
        }
      }
    }
    candidates.sort((a, b) => compareText(endpointKey(a), endpointKey(b)));
    return candidates[0] ? { ...candidates[0] } : undefined;
  };

  // outportSources：从定义内连线反查驱动各 Outport.u 的真实源端点；Goto/From 别名留待 flatten 解析
  const guards: GuardDecl[] = pendingGuards
    .map(({ decl, outports }) => ({
      ...decl,
      outportSources: outports.map(({ name, labelId, initialOutput, disabledOutput }) => ({
        name,
        source: upstreamSource({ block: labelId, port: OUTPORT_INPUT_PORT }, new Set())
          ?? { block: labelId, port: OUTPORT_INPUT_PORT },
        initialOutput,
        ...(disabledOutput !== undefined ? { disabledOutput } : {}),
      })),
    }))
    .sort((a, b) => compareText(a.instanceId, b.instanceId));

  const blocks = [...leafBlocks.values()].sort((a, b) => compareText(a.id, b.id));
  const hasLocalConstants = Object.keys(localConstants).length > 0;
  const mergedConstants = hasLocalConstants
    ? { ...baseConstants, ...localConstants }
    : normalized.constants;
  const expanded = {
    blocks,
    lines,
    boundaries: hasLocalConstants
      ? { ...normalized.boundaries, constants: mergedConstants as Record<string, number> }
      : normalized.boundaries,
    config: normalized.config,
    constants: mergedConstants,
    outputs: normalized.outputs,
    blockOrder: blocks.map((block) => block.id),
    lineOrder: lines.map((line) => line.id),
    ...(normalized.resolvedParameters ? { resolvedParameters: normalized.resolvedParameters } : {}),
    ...(guards.length > 0 ? { guards } : {}),
  } as NormalizedSemantic & { guards?: GuardDecl[] };
  return { ok: true, diagnostics, expanded, ...(guards.length > 0 ? { guards } : {}) };
}

export default expandSubsystems;

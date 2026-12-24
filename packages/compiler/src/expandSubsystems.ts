/**
 * 子模块展开（纯函数阶段：validate 之后、flatten 之前）。
 *
 * - 递归实例化 Subsystem：内部块/连线 ID 按实例路径加前缀（如 sub1/g1，嵌套 sub1/sub2/x），
 *   保证多实例/嵌套不冲突；
 * - 接口标签（Inport / Outport）不进入展开结果：通过零长度“连接别名”把父级连线与
 *   内部下游/上游连通，正确处理扇入、扇出、标签直连与嵌套；
 * - Goto/From 的 tag 在子模块内部按实例前缀重写，避免与外部或兄弟子模块冲突；
 * - Observer 保留名称/分组，块 ID（即 probe id）为命名空间后 ID；
 * - 展开结果不含 Subsystem / Inport / Outport 块；无子模块的文档原样透传。
 */
import type {
  Diagnostic,
  Line,
  NormalizedSemantic,
  PortRef,
  SemanticBlock,
  SubsystemDef,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES } from '../../contracts/src/constants';
import { makeDiagnostic } from '../../contracts/src/diagnostics';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  portLabelName,
} from '../../blockspecs/src/blockPorts';

export interface ExpandSubsystemsResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  expanded?: NormalizedSemantic;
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

const SEP = '\u0000';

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

/** 子模块内 Goto/From 的 tag 按实例前缀限定作用域 */
function scopedBlock(block: SemanticBlock, id: string, prefix: string): SemanticBlock {
  const params = isRecord(block.params) ? { ...block.params } : {};
  if (
    prefix !== '' &&
    (block.type === 'Goto' || block.type === 'From') &&
    typeof params.tag === 'string' &&
    params.tag.trim() !== ''
  ) {
    params.tag = `${prefix}${params.tag}`;
  }
  return { ...block, id, params };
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

  const leafBlocks = new Map<string, SemanticBlock>();
  const instances = new Map<string, InstanceMeta>();
  const inportLabels = new Map<string, LabelMeta>();
  const outportLabels = new Map<string, LabelMeta>();
  const allLines: Line[] = [];
  const rootLineIds = new Set<string>(
    (normalized.lines ?? []).map((line) => String(line?.id ?? '')),
  );

  const inlineScope = (
    blocks: readonly SemanticBlock[],
    lines: readonly Line[],
    prefix: string,
    instanceId: string | undefined,
    stack: readonly string[],
  ): void => {
    const idMap = new Map<string, string>();
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (!block || typeof block !== 'object') continue;
      const oldId = String(block.id ?? '');
      if (!oldId) continue;
      const newId = `${prefix}${oldId}`;
      idMap.set(oldId, newId);
      const type = String(block.type);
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
        const meta: InstanceMeta = {
          defId,
          inputLabels: new Map<string, string>(),
          outputLabels: new Map<string, string>(),
        };
        instances.set(newId, meta);
        inlineScope(def.blocks ?? [], def.lines ?? [], `${newId}/`, newId, [...stack, defId]);
        continue;
      }
      if (type === 'Inport' || type === 'Outport') {
        if (instanceId === undefined) continue; // 根作用域标签非法，validate 已报告；展开时忽略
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
        leafBlocks.set(newId, scopedBlock(block, newId, prefix));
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
      });
    }
  };

  inlineScope(normalized.blocks ?? [], normalized.lines ?? [], '', undefined, []);

  if (diagnostics.length > 0) {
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
      if (labelId) walkSource({ block: labelId, port: INPORT_OUTPUT_PORT }, visited, targets);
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

  const lines: Line[] = pairs.map(({ source, target }) => {
    const pairKey = `${endpointKey(source)}=>${endpointKey(target)}`;
    const direct = directRootLines.get(pairKey);
    if (direct) {
      return {
        ...direct,
        id: String(direct.id ?? ''),
        from: { ...source },
        to: { ...target },
      };
    }
    const exact = allExactLines.get(pairKey);
    const line: Line = {
      id: nextLineId(),
      from: { ...source },
      to: { ...target },
    };
    if (exact) {
      if (exact.type !== undefined) line.type = exact.type;
      if (exact.dimension !== undefined) line.dimension = exact.dimension;
      if (exact.signal !== undefined) line.signal = exact.signal;
    }
    return line;
  });
  lines.sort((a, b) => {
    const ka = `${endpointKey(a.from)}=>${endpointKey(a.to)}`;
    const kb = `${endpointKey(b.from)}=>${endpointKey(b.to)}`;
    if (ka !== kb) return compareText(ka, kb);
    return compareText(a.id, b.id);
  });

  const blocks = [...leafBlocks.values()].sort((a, b) => compareText(a.id, b.id));
  const expanded: NormalizedSemantic = {
    blocks,
    lines,
    boundaries: normalized.boundaries,
    config: normalized.config,
    constants: normalized.constants,
    outputs: normalized.outputs,
    blockOrder: blocks.map((block) => block.id),
    lineOrder: lines.map((line) => line.id),
    ...(normalized.resolvedParameters ? { resolvedParameters: normalized.resolvedParameters } : {}),
  };
  return { ok: true, diagnostics, expanded };
}

export default expandSubsystems;

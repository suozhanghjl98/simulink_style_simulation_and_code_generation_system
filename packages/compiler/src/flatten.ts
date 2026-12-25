/**
 * T03：Goto/From 展平与边表规范化（W1）。
 *
 * 编译顺序（03 号 2.5）：校验 → Goto/From 展平（规范化）→ 函数体展开 ...
 * - 配对规则：tag 唯一 Goto、From 可多个、类型/维度一致；Goto/From 作用域在展开阶段已编译到 tag 前缀；
 * - `From` 输出端口重连到 `Goto` 输入源，展平为直接边，别名块不进入执行计划；
 * - 展平后按"块 ID → 端口名"重建边表并规范化节点生成顺序（NODE_ID_ORDER_RULE），
 *   保证 Goto/From 模型与等价直接连线模型产生逐字段相同的 FlattenedModel，
 *   为 1.1 节第 3 条"完全相同的 ComputePlan"提供前置。
 *
 * 纯函数：不修改入参、不引入全局状态、无隐式时间访问、无跨步记忆。
 *
 * 说明：根 vitest.config.ts 未配置 tsconfig paths 的 resolve.alias，`@ode/contracts`
 * 的值导入在 vitest 运行时无法解析；类型统一从冻结别名导入，值从契约源文件相对导入。
 */
import type {
  Boundaries,
  Diagnostic,
  DiagnosticOrigin,
  Edge,
  FlattenedModel,
  FlattenedNode,
  FlattenedObserver,
  FlattenResult,
  GraphEndpoint,
  Line,
  NormalizedSemantic,
  OutputDecl,
  PortRef,
  SemanticBlock,
  SemanticConfig,
  ValueType,
} from '@ode/contracts';
import { DIAGNOSTIC_CODES, EXTENDED_DIAGNOSTIC_CODES, VALUE_TYPES } from '../../contracts/src/constants';
import { makeDiagnostic } from '../../contracts/src/diagnostics';
import {
  equivalentShape,
  normalizeLegacyShape,
  parseShape,
  type ShapeSpec,
} from '../../contracts/src/shape';
import type { GuardDecl, GuardKey, GuardedLine } from './expandSubsystems';

const SEP = '\u0000';

interface Shape {
  type?: ValueType;
  dimension?: number;
  spec?: ShapeSpec;
}

interface TaggedLine {
  line: Line;
  index: number;
}

interface GotoDecl {
  block: SemanticBlock;
  index: number;
  tag: string;
  inputLines: TaggedLine[];
}

interface FromDecl {
  block: SemanticBlock;
  index: number;
  tag: string;
  outputLines: TaggedLine[];
}

interface TagEntry {
  tag: string;
  decl: GotoDecl;
  /** 递归解析别名链后的最终源端点；undefined 表示无法解析（已产生 E_GOTO_TAG） */
  source?: PortRef;
  shape: Shape;
}

interface Analysis {
  diagnostics: Diagnostic[];
  blocks: SemanticBlock[];
  lines: Line[];
  blockById: Map<string, SemanticBlock>;
  blockPos: Map<string, number>;
  tagEntries: Map<string, TagEntry>;
  fromSource: Map<string, PortRef>;
  /** 无匹配 Goto 的 From 对应的隐藏零常量节点 */
  zeroNodes: SemanticBlock[];
  zeroSource: Map<string, PortRef>;
  /** 把任意端点沿 Goto/From 别名链解析为展平后的最终源端点 */
  resolveEndpoint: (port: PortRef) => PortRef | undefined;
}

/* ------------------------------- 纯工具函数 ------------------------------- */

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function endpointKey(endpoint: PortRef | undefined): string {
  return `${endpoint?.block ?? ''}${SEP}${endpoint?.port ?? ''}`;
}

/** 规范化边表排序键：与输入 line.id 无关，保证等价模型逐字段相同 */
function flatLineKey(line: Line): string {
  return [
    endpointKey(line?.from),
    endpointKey(line?.to),
    String(line?.type ?? ''),
    String(line?.dimension ?? ''),
    String(line?.signal ?? ''),
    ...(line?.shape !== undefined ? [String(line.shape)] : []),
  ].join(SEP);
}

function blockKey(block: SemanticBlock): string {
  return String(block?.id ?? '');
}

function byName(a: { name?: string }, b: { name?: string }): number {
  return compareText(String(a?.name ?? ''), String(b?.name ?? ''));
}

function readTag(block: SemanticBlock): string | undefined {
  const raw = (block?.params as Record<string, unknown> | undefined)?.tag;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
}

function readType(raw: unknown): ValueType | undefined {
  return typeof raw === 'string' && (VALUE_TYPES as readonly string[]).includes(raw)
    ? (raw as ValueType)
    : undefined;
}

function readDimension(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function readShape(raw: unknown): ShapeSpec | undefined {
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

/** 信号形状优先取别名块 params 声明，其次取连线属性；无 shape 时保持既有通配口径 */
function shapeOf(params: Record<string, unknown> | undefined, line?: Line): Shape {
  const shape: Shape = {};
  const type = readType(params?.type) ?? readType(line?.type);
  const dimension = readDimension(params?.dimension) ?? readDimension(line?.dimension);
  const spec = readShape(params?.shape) ?? readShape(line?.shape);
  if (type) shape.type = type;
  if (dimension !== undefined) shape.dimension = dimension;
  if (spec !== undefined) shape.spec = spec;
  return shape;
}

/** 仅当端点/连线显式给出历史 type/dimension 时才能规范化为 ShapeSpec；完全缺省保持通配 */
function explicitLegacyShapeSpec(shape: Shape): ShapeSpec | undefined {
  if (shape.dimension !== undefined || shape.type !== undefined) {
    try {
      return normalizeLegacyShape(shape.type, shape.dimension);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function compatible(a: Shape, b: Shape): boolean {
  if (a.type && b.type && a.type !== b.type) return false;
  if (a.spec === undefined && b.spec === undefined) {
    if (a.dimension !== undefined && b.dimension !== undefined && a.dimension !== b.dimension) {
      return false;
    }
    return true;
  }
  try {
    if (a.spec !== undefined) parseShape(a.spec);
    if (b.spec !== undefined) parseShape(b.spec);
    if (a.spec !== undefined && b.spec !== undefined) {
      return equivalentShape(a.spec, b.spec);
    }
    // 单侧声明 shape：另一侧仅有历史 type/dimension 时按归一化等价类比对；完全缺省保持通配
    const declared = a.spec !== undefined ? a.spec : b.spec;
    if (declared === undefined) return true;
    const legacy = a.spec === undefined ? explicitLegacyShapeSpec(a) : explicitLegacyShapeSpec(b);
    return legacy === undefined || equivalentShape(declared, legacy);
  } catch {
    return false;
  }
}

function shapeText(shape: Shape): string {
  const base = `type=${shape.type ?? 'any'}, dimension=${shape.dimension ?? 'any'}`;
  return shape.spec !== undefined ? `${base}, shape=${shape.spec}` : base;
}

function shapeInvolved(a: Shape, b: Shape): boolean {
  return a.spec !== undefined || b.spec !== undefined;
}

/** 涉及 ShapeSpec 的不兼容报 E_SHAPE；纯历史 type/dimension 冲突保持 E_GOTO_TAG */
function mismatchError(
  diagnostics: Diagnostic[],
  message: string,
  path: string,
  diagnosticOrigin: DiagnosticOrigin,
  shaped: boolean,
): void {
  if (shaped) {
    diagnostics.push(makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_SHAPE, message, path, {
      origin: diagnosticOrigin,
    }));
  } else {
    tagError(diagnostics, message, path, diagnosticOrigin);
  }
}

function declaredPeriod(block: SemanticBlock | undefined): string | undefined {
  const raw = (block?.params as Record<string, unknown> | undefined)?.samplePeriod;
  if (typeof raw === 'string' && raw !== '') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return undefined;
}

function signalPeriod(blockId: string, blockById: ReadonlyMap<string, SemanticBlock>): string {
  return declaredPeriod(blockById.get(blockId)) ?? 'continuous';
}

function origin(blockId: string, port?: string, lineId?: string, signal?: string): DiagnosticOrigin {
  return {
    blockId,
    ...(port !== undefined ? { port } : {}),
    ...(lineId !== undefined ? { lineId } : {}),
    ...(signal !== undefined ? { signal } : {}),
  };
}

/** 统一的 E_GOTO_TAG 构造器：severity 由冻结常量表决定，path 为 JSON Pointer */
function tagError(
  diagnostics: Diagnostic[],
  message: string,
  path: string,
  diagnosticOrigin: DiagnosticOrigin,
): void {
  diagnostics.push(makeDiagnostic(DIAGNOSTIC_CODES.E_GOTO_TAG, message, path, {
    origin: diagnosticOrigin,
  }));
}

/* --------------------------------- 分析 --------------------------------- */

/**
 * 收集 Goto/From 声明、校验 tag（缺失/重复/类型不符/嵌套冲突），
 * 并把每个 tag 解析到最终输入源端点。仅产生诊断，不构造产物。
 */
function analyze(normalized: NormalizedSemantic): Analysis {
  const diagnostics: Diagnostic[] = [];
  const blocks: SemanticBlock[] = Array.isArray(normalized?.blocks)
    ? normalized.blocks.slice()
    : [];
  const lines: Line[] = Array.isArray(normalized?.lines) ? normalized.lines.slice() : [];

  const blockById = new Map<string, SemanticBlock>();
  const blockPos = new Map<string, number>();
  blocks.forEach((block, index) => {
    if (block?.id && !blockById.has(block.id)) {
      blockById.set(block.id, block);
      blockPos.set(block.id, index);
    }
  });

  const incoming = new Map<string, TaggedLine[]>();
  const outgoing = new Map<string, TaggedLine[]>();
  lines.forEach((line, index) => {
    const item: TaggedLine = { line, index };
    const fromBlock = line?.from?.block;
    const toBlock = line?.to?.block;
    if (fromBlock) {
      const list = outgoing.get(fromBlock) ?? [];
      list.push(item);
      outgoing.set(fromBlock, list);
    }
    if (toBlock) {
      const list = incoming.get(toBlock) ?? [];
      list.push(item);
      incoming.set(toBlock, list);
    }
  });

  const gotos: GotoDecl[] = [];
  const froms: FromDecl[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || (block.type !== 'Goto' && block.type !== 'From')) continue;
    const inputLines = incoming.get(block.id) ?? [];
    const outputLines = outgoing.get(block.id) ?? [];
    const tag = readTag(block);
    if (!tag) {
      tagError(
        diagnostics,
        `${block.type} 块 ${block.id} 缺少 tag 参数`,
        `/blocks/${index}/params/tag`,
        origin(block.id, block.type === 'Goto' ? 'u' : 'y'),
      );
      continue;
    }
    if (block.type === 'Goto') {
      gotos.push({ block, index, tag, inputLines });
      // Goto 单入无出：任何从 Goto 出发的线都是结构性错误
      for (const { line, index: lineIndex } of outputLines) {
        tagError(
          diagnostics,
          `Goto 块 ${block.id} 无输出端口，不能作为信号源`,
          `/lines/${lineIndex}/from`,
          origin(block.id, String(line.from?.port ?? 'y'), String(line.id ?? '')),
        );
      }
    } else {
      froms.push({ block, index, tag, outputLines });
      // From 单出无入
      for (const { line, index: lineIndex } of inputLines) {
        tagError(
          diagnostics,
          `From 块 ${block.id} 无输入端口，不能作为信号终点`,
          `/lines/${lineIndex}/to`,
          origin(block.id, String(line.to?.port ?? 'u'), String(line.id ?? '')),
        );
      }
    }
  }

  // tag 唯一 Goto（局部作用域已在展开阶段编译为实例前缀 tag）
  const tagEntries = new Map<string, TagEntry>();
  for (const decl of gotos) {
    const existing = tagEntries.get(decl.tag);
    if (existing) {
      tagError(
        diagnostics,
        `tag "${decl.tag}" 重复：Goto 块 ${existing.decl.block.id} 与 ${decl.block.id} 冲突（初期为全局作用域）`,
        `/blocks/${decl.index}/params/tag`,
        origin(decl.block.id, 'u'),
      );
      continue;
    }
    const entry: TagEntry = {
      tag: decl.tag,
      decl,
      shape: shapeOf(decl.block.params, decl.inputLines[0]?.line),
    };
    tagEntries.set(decl.tag, entry);
    if (decl.inputLines.length === 0) {
      tagError(
        diagnostics,
        `Goto 块 ${decl.block.id} 缺少输入源，tag "${decl.tag}" 无法解析`,
        `/blocks/${decl.index}/params/tag`,
        origin(decl.block.id, 'u'),
      );
      continue;
    }
    if (decl.inputLines.length > 1) {
      tagError(
        diagnostics,
        `Goto 块 ${decl.block.id} 违反单入约束：tag "${decl.tag}" 收到 ${decl.inputLines.length} 条输入线`,
        `/lines/${decl.inputLines[1].index}/to`,
        origin(decl.block.id, String(decl.inputLines[1].line.to?.port ?? 'u'),
          String(decl.inputLines[1].line.id ?? '')),
      );
    }
  }

  // From 找不到匹配 Goto：输出常量 0（类型由上下文推断）+ info，不阻断编译
  const zeroNodes: SemanticBlock[] = [];
  const zeroSource = new Map<string, PortRef>();
  const usedZeroIds = new Set<string>(blocks.map((block) => String(block?.id ?? '')));
  for (const decl of froms) {
    if (tagEntries.has(decl.tag)) continue;
    const base = `__goto_zero__${decl.block.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
    let zeroId = base;
    let seq = 1;
    while (usedZeroIds.has(zeroId)) {
      seq += 1;
      zeroId = `${base}_${seq}`;
    }
    usedZeroIds.add(zeroId);
    zeroNodes.push({ id: zeroId, type: 'Constant', params: { value: 0 } });
    zeroSource.set(decl.block.id, { block: zeroId, port: 'y' });
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.I_FROM_NO_GOTO,
        `From 块 ${decl.block.id} 找不到匹配的 Goto（tag "${decl.tag}"），输出恒为 0（类型由上下文推断）`,
        `/blocks/${decl.index}/params/tag`,
        { origin: origin(decl.block.id, 'y') },
      ),
    );
  }

  // 类型/维度一致：Goto 输入源形状 vs 每个 From 的输出线形状与块级声明
  for (const decl of froms) {
    const entry = tagEntries.get(decl.tag);
    if (!entry) continue;
    const declShape = shapeOf(decl.block.params);
    if (!compatible(entry.shape, declShape)) {
      mismatchError(
        diagnostics,
        `tag "${decl.tag}" 类型/维度不符：Goto ${entry.decl.block.id} 为 ${shapeText(entry.shape)}，From ${decl.block.id} 声明为 ${shapeText(declShape)}`,
        `/blocks/${decl.index}/params/type`,
        origin(decl.block.id, 'y'),
        shapeInvolved(entry.shape, declShape),
      );
    }
    for (const { line, index } of decl.outputLines) {
      const fromShape = shapeOf(decl.block.params, line);
      if (!compatible(entry.shape, fromShape)) {
        mismatchError(
          diagnostics,
          `tag "${decl.tag}" 类型/维度不符：Goto ${entry.decl.block.id} 为 ${shapeText(entry.shape)}，From ${decl.block.id} 输出线 ${line.id} 为 ${shapeText(fromShape)}`,
          `/lines/${index}/type`,
          origin(decl.block.id, String(line.from?.port ?? 'y'), String(line.id ?? ''), line.signal),
          shapeInvolved(entry.shape, fromShape),
        );
      }
    }
  }

  // 别名链解析：Goto 的输入源可以来自另一个 tag 的 From（嵌套），但最终必须落到普通块输出。
  // seen 收集途经的 tag，用于检测嵌套 tag 循环冲突。
  const resolveSource = (port: PortRef, seen: ReadonlySet<string>): PortRef | undefined => {
    const srcBlock = blockById.get(port?.block ?? '');
    if (!srcBlock) return port; // 悬空端点由 validate 阶段处理，展平阶段保留
    if (srcBlock.type === 'Goto') {
      tagError(
        diagnostics,
        `Goto 块 ${srcBlock.id} 无输出端口，不能作为信号源`,
        `/blocks/${blockPos.get(srcBlock.id) ?? 0}`,
        origin(srcBlock.id, 'y'),
      );
      return undefined;
    }
    if (srcBlock.type !== 'From') return port;
    const tag = readTag(srcBlock);
    if (!tag || seen.has(tag)) {
      tagError(
        diagnostics,
        `嵌套 tag 冲突：别名链在 From 块 ${srcBlock.id} 处出现循环或未定义 tag（${tag ?? 'missing'}）`,
        `/blocks/${blockPos.get(srcBlock.id) ?? 0}/params/tag`,
        origin(srcBlock.id, 'y'),
      );
      return undefined;
    }
    const entry = tagEntries.get(tag);
    if (!entry) {
      // 无匹配 Goto 的 From 输出隐藏零常量，别名链可继续解析
      const zero = zeroSource.get(srcBlock.id);
      if (zero) return zero;
      tagError(
        diagnostics,
        `嵌套 tag 冲突：From 块 ${srcBlock.id} 的 tag "${tag}" 无法解析到 Goto 输入源`,
        `/blocks/${blockPos.get(srcBlock.id) ?? 0}/params/tag`,
        origin(srcBlock.id, 'y'),
      );
      return undefined;
    }
    if (entry.decl.inputLines.length === 0) {
      tagError(
        diagnostics,
        `嵌套 tag 冲突：From 块 ${srcBlock.id} 的 tag "${tag}" 无法解析到 Goto 输入源`,
        `/blocks/${blockPos.get(srcBlock.id) ?? 0}/params/tag`,
        origin(srcBlock.id, 'y'),
      );
      return undefined;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(tag);
    return resolveSource(entry.decl.inputLines[0].line.from, nextSeen);
  };

  for (const entry of tagEntries.values()) {
    if (entry.decl.inputLines.length === 0) continue;
    entry.source = resolveSource(entry.decl.inputLines[0].line.from, new Set([entry.tag]));
  }

  const fromSource = new Map<string, PortRef>();
  for (const decl of froms) {
    const source = tagEntries.get(decl.tag)?.source;
    if (source) fromSource.set(decl.block.id, source);
  }

  const resolveEndpoint = (port: PortRef): PortRef | undefined => resolveSource(port, new Set());

  return {
    diagnostics, blocks, lines, blockById, blockPos, tagEntries, fromSource, zeroNodes, zeroSource,
    resolveEndpoint,
  };
}

/* --------------------------------- 展平 --------------------------------- */

function addPort(store: Map<string, Set<string>>, blockId: string, port: string): void {
  const set = store.get(blockId) ?? new Set<string>();
  set.add(port);
  store.set(blockId, set);
}

function normalizeBoundaries(normalized: NormalizedSemantic): Boundaries {
  const raw = normalized?.boundaries;
  return {
    ...(raw ?? { inputs: [], constants: {} }),
    inputs: (raw?.inputs ?? []).slice().sort(byName),
    constants: { ...(raw?.constants ?? {}) },
    ...(raw?.outputs ? { outputs: raw.outputs.slice().sort(byName) } : {}),
  };
}

function normalizeConfig(normalized: NormalizedSemantic): SemanticConfig {
  const raw = normalized?.config;
  const base: SemanticConfig = raw ?? { solver: { type: 'fixed-step-euler', h: 0 } };
  return {
    ...base,
    ...(base.probes
      ? {
          probes: base.probes.slice().sort((a, b) =>
            compareText(
              `${String(a?.signal ?? '')}${SEP}${String(a?.name ?? '')}`,
              `${String(b?.signal ?? '')}${SEP}${String(b?.name ?? '')}`,
            ),
          ),
        }
      : {}),
  };
}

/**
 * Goto/From 展平为直接边，并按"块 ID → 端口名"重建边表与规范化节点生成顺序。
 * 错误诊断（E_GOTO_TAG）阻断编译，此时不返回 flattened。
 */
export function flatten(normalized: NormalizedSemantic): FlattenResult {
  const state = analyze(normalized);
  const { diagnostics, blocks, lines, blockById, fromSource, zeroNodes, zeroSource } = state;
  const rawGuards = (normalized as NormalizedSemantic & { guards?: GuardDecl[] }).guards;
  const hasGuards = Array.isArray(rawGuards) && rawGuards.length > 0;
  // 节点守卫由连线 from 端点所在块决定；未标注视为无条件 ''
  const guardByBlock = new Map<string, GuardKey>();
  for (const line of lines) {
    const guard = (line as GuardedLine).guard;
    if (guard !== undefined && guard !== '') guardByBlock.set(line.from.block, guard);
  }
  const guardOf = (blockId: string): GuardKey => guardByBlock.get(blockId) ?? '';

  // 1) 重建直接边表：删除进入 Goto 的线，把 From 输出线的源端点重连到 Goto 输入源。
  const flatLines: GuardedLine[] = [];
  const pushFlat = (source: PortRef, target: PortRef, base: Line): void => {
    const next: GuardedLine = { ...base, from: { ...source }, to: { ...target } };
    const guard = guardOf(source.block);
    if (hasGuards && guard !== '') next.guard = guard;
    else delete next.guard;
    flatLines.push(next);
  };
  lines.forEach((line, index) => {
    const fromBlock = blockById.get(line?.from?.block ?? '');
    const toBlock = blockById.get(line?.to?.block ?? '');
    if (toBlock?.type === 'Goto') return; // 进入 Goto 的线在编译期消除
    if (fromBlock?.type === 'Goto') {
      tagError(
        diagnostics,
        `Goto 块 ${fromBlock.id} 无输出端口，不能作为信号源`,
        `/lines/${index}/from`,
        origin(fromBlock.id, String(line.from?.port ?? 'y'), String(line.id ?? '')),
      );
      return;
    }
    if (toBlock?.type === 'From') {
      tagError(
        diagnostics,
        `From 块 ${toBlock.id} 无输入端口，不能作为信号终点`,
        `/lines/${index}/to`,
        origin(toBlock.id, String(line.to?.port ?? 'u'), String(line.id ?? '')),
      );
      return;
    }
    if (fromBlock?.type === 'From') {
      const source = fromSource.get(fromBlock.id) ?? zeroSource.get(fromBlock.id);
      if (!source) return; // 配对/解析失败，诊断已产生
      pushFlat(source, line.to, line);
      return;
    }
    pushFlat(line.from, line.to, line);
  });

  // 2) 按"块 ID → 端口名"排序重建边表；ID 由规范化节点生成顺序冻结（e0, e1, ...）
  flatLines.sort((a, b) => compareText(flatLineKey(a), flatLineKey(b)));
  const edges: Edge[] = flatLines.map((line, index) => {
    const from: GraphEndpoint = {
      id: line.from.block,
      ...(line.from.port !== undefined ? { port: line.from.port } : {}),
    };
    const to: GraphEndpoint = {
      id: line.to.block,
      ...(line.to.port !== undefined ? { port: line.to.port } : {}),
    };
    return {
      id: `e${index}`,
      from,
      to,
      period: signalPeriod(line.from.block, blockById),
      ...(line.signal !== undefined ? { signal: line.signal } : {}),
      kind: 'signal',
      ...(line.shape !== undefined ? { shape: line.shape } : {}),
      ...(line.dimension !== undefined && line.dimension > 1 ? { dimension: line.dimension } : {}),
      ...(line.type === 'vector' ? { type: line.type } : {}),
    };
  });

  // 3) 规范化节点生成顺序：块 ID 排序，端口名去重排序；别名块不进入节点表
  const inputPorts = new Map<string, Set<string>>();
  const outputPorts = new Map<string, Set<string>>();
  for (const line of flatLines) {
    if (line?.to?.port !== undefined) addPort(inputPorts, line.to.block, line.to.port);
    if (line?.from?.port !== undefined) addPort(outputPorts, line.from.block, line.from.port);
  }
  // 观测器：只收集连到 Observer.u 的线，不进入节点表与计算图；
  // 其连线仍保留在 edges 中，以便探针解析生产者。
  const observers: FlattenedObserver[] = [];
  const observerBlocks = blocks
    .filter((block) => block && block.type === 'Observer')
    .slice()
    .sort((a, b) => blockKey(a).localeCompare(blockKey(b)));
  for (const block of observerBlocks) {
    const incoming = flatLines
      .filter((line) => line?.to?.block === block.id && line?.to?.port === 'u')
      .sort((a, b) => compareText(String(a.id ?? ''), String(b.id ?? '')));
    const line = incoming[0];
    if (!line) continue;
    const params = (block.params ?? {}) as Record<string, unknown>;
    const rawName = typeof params.name === 'string' ? params.name.trim() : '';
    const rawGroup = typeof params.group === 'string' ? params.group.trim() : '';
    observers.push({
      blockId: block.id,
      lineId: String(line.id ?? ''),
      ...(line.signal !== undefined ? { signal: line.signal } : {}),
      name: rawName !== '' ? rawName : block.id,
      group: rawGroup !== '' ? rawGroup : '默认',
      from: { block: line.from.block, ...(line.from.port !== undefined ? { port: line.from.port } : {}) },
    });
  }

  const kept = [
    ...blocks.filter((block) => block && block.type !== 'Goto' && block.type !== 'From' && block.type !== 'Observer'),
    ...zeroNodes,
  ].sort((a, b) => blockKey(a).localeCompare(blockKey(b)));
  const nodes: FlattenedNode[] = kept.map((block) => {
    const period = declaredPeriod(block);
    const guard = hasGuards ? guardOf(block.id) : '';
    return {
      id: block.id,
      type: block.type,
      params: { ...block.params },
      inputs: [...(inputPorts.get(block.id) ?? [])].sort(compareText),
      outputs: [...(outputPorts.get(block.id) ?? [])].sort(compareText),
      ...(period !== undefined ? { period } : {}),
      ...(guard !== '' ? { guard } : {}),
    } as FlattenedNode & { guard?: GuardKey };
  });

  // GuardDecl 的端点：解析 Goto/From 别名；使能端再沿展平边向上游追溯到真实信号源
  const resolveGuardEndpoint = (port: PortRef): PortRef => {
    const direct = state.resolveEndpoint(port);
    if (!direct) return port;
    const incoming = flatLines.find(
      (line) => line.to.block === direct.block && line.to.port === direct.port,
    );
    if (!incoming) return direct;
    return state.resolveEndpoint(incoming.from) ?? direct;
  };
  const resolvedGuards: GuardDecl[] | undefined = hasGuards
    ? rawGuards!.map((decl) => ({
        ...decl,
        enableSource: resolveGuardEndpoint(decl.enableSource),
        outportSources: (decl.outportSources ?? []).map((entry) => ({
          ...entry,
          source: state.resolveEndpoint(entry.source) ?? entry.source,
        })),
      }))
    : undefined;

  const outputs: OutputDecl[] = (normalized?.outputs ?? []).slice().sort(byName);
  const flattened = {
    nodes,
    edges,
    boundaries: normalizeBoundaries(normalized),
    config: normalizeConfig(normalized),
    constants: { ...(normalized?.constants ?? {}) },
    ...(normalized?.resolvedParameters && Object.keys(normalized.resolvedParameters).length > 0
      ? { parameters: { ...normalized.resolvedParameters } }
      : {}),
    outputs,
    // 展平后无残留 Goto tag；该元数据不进入执行计划，且保证两种等价输入逐字段相同
    gotoTags: {},
    ...(observers.length > 0 ? { observers } : {}),
    ...(resolvedGuards && resolvedGuards.length > 0 ? { guards: resolvedGuards } : {}),
    blockOrder: nodes.map((node) => node.id),
    lineOrder: edges.map((edge) => edge.id),
  } as FlattenedModel & { guards?: GuardDecl[] };

  const ok = !diagnostics.some((diagnostic) => diagnostic.severity === 'error');
  return ok ? { ok, diagnostics, flattened } : { ok, diagnostics };
}

/**
 * tag → Goto 输入源端点 ID（块 ID）。别名在编译期消除、不进入执行计划；
 * 该映射仅供诊断与追溯使用，不属于 FlattenedModel 的可比字段。
 */
export function collectGotoTags(normalized: NormalizedSemantic): Record<string, string> {
  const { tagEntries } = analyze(normalized);
  const result: Record<string, string> = {};
  for (const [tag, entry] of [...tagEntries].sort((a, b) => compareText(a[0], b[0]))) {
    if (entry.source) result[tag] = entry.source.block;
  }
  return result;
}

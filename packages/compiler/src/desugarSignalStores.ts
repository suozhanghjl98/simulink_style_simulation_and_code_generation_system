/**
 * Signal Write / Signal Read → 离散采样存储（隐藏 1/z 状态）降级（flatten 之后）。
 *
 * 语义：
 *  - 每个被 Signal Write 定义的变量对应一个隐藏 UnitDelay 状态：读取端拿到的是
 *    本拍开始时的旧值，写端在拍末由 sinks 统一写回（等价"先读后写"）；
 *  - 多速率：隐藏状态按写端输入周期推断，未更新时由求解器保持原值；
 *  - 输入为纯常值源（直接 Constant）时：常值充当初值，隐藏状态无输入边、无写回，
 *    相当于仅 init 写入一次，运行期保持常量；
 *  - 无 Signal Write 的 Signal Read：输出常量 0（类型由上下文确定），产生 warning；
 *  - 同名多个 Signal Write：E_SIGNAL_WRITERS；未连接输入：E_SIGNAL_UNCONNECTED；
 *  - 连续动态输入 / 读端进入连续侧的领域检查由 checkSignalStoreDomain（rates 后）完成。
 *
 * 纯函数：不修改入参，返回新的 FlattenedModel 与 signalStores 元数据。
 */
import type {
  DataType,
  Diagnostic,
  DtypeChoice,
  Edge,
  FlattenedModel,
  FlattenedNode,
  RateInfo,
  ResolvedParameter,
  SignalStoreMeta,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES, makeDiagnostic } from '@ode/contracts';
import type { DefaultTypes } from './typeRules';
import { resolveDefaultTypes, resolveDtypeChoice, valueFits } from './typeRules';

export interface DesugarStoresResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  flattened?: FlattenedModel;
  stores: SignalStoreMeta[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readName(node: FlattenedNode): string {
  const params = isRecord(node.params) ? node.params : {};
  return typeof params.name === 'string' ? params.name.trim() : '';
}

function readParamRefs(node: FlattenedNode): Record<string, string> {
  const params = isRecord(node.params) ? node.params : {};
  const refs = params.__paramRefs;
  if (!isRecord(refs)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(refs)) if (typeof value === 'string') out[key] = value;
  return out;
}

function edgeEndpointId(edge: Edge, side: 'from' | 'to'): string {
  return edge[side]?.id ?? '';
}

export function desugarSignalStores(
  flat: FlattenedModel,
  defaults: DefaultTypes = resolveDefaultTypes(undefined),
): DesugarStoresResult {
  const diagnostics: Diagnostic[] = [];
  const nodes = flat.nodes ?? [];
  const edges = flat.edges ?? [];
  const writeNodes = nodes.filter((n) => n.type === 'SignalWrite');
  const readNodes = nodes.filter((n) => n.type === 'SignalRead');
  if (writeNodes.length === 0 && readNodes.length === 0) {
    return { ok: true, diagnostics, flattened: flat, stores: [] };
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const indexById = new Map(nodes.map((n, i) => [n.id, i]));
  const pathOf = (id: string): string => {
    const idx = indexById.get(id);
    return idx === undefined ? '/semantic/blocks' : `/semantic/blocks/${idx}`;
  };
  const diag = (code: string, message: string, blockId: string, extraPath = ''): void => {
    diagnostics.push(
      makeDiagnostic(code, message, `${pathOf(blockId)}${extraPath}`, { origin: { blockId } }),
    );
  };

  // 变量名合法性（resolver 已检查，这里兜底保证降级安全）
  const validName = (node: FlattenedNode): boolean => {
    const name = readName(node);
    if (name === '' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_NAME,
        `${node.type} 块 ${node.id} 缺少合法的变量名 name`,
        node.id,
        '/params/name',
      );
      return false;
    }
    return true;
  };
  const validWrites = writeNodes.filter(validName);
  const validReads = readNodes.filter(validName);
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, diagnostics, stores: [] };
  }

  // 写者分组：同名多写者报错
  const writesByName = new Map<string, FlattenedNode[]>();
  for (const node of validWrites) {
    const name = readName(node);
    const list = writesByName.get(name) ?? [];
    list.push(node);
    writesByName.set(name, list);
  }
  for (const [name, list] of [...writesByName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (list.length > 1) {
      const ids = list.map((n) => n.id).sort();
      for (const node of list) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_WRITERS,
          `信号变量 "${name}" 存在多个 Signal Write 写者：${ids.join('、')}（同一变量只允许一个写者）`,
          node.id,
          '/params/name',
        );
      }
    }
  }
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, diagnostics, stores: [] };
  }

  const readsByName = new Map<string, FlattenedNode[]>();
  for (const node of validReads) {
    const name = readName(node);
    const list = readsByName.get(name) ?? [];
    list.push(node);
    readsByName.set(name, list);
  }

  const incomingByTo = new Map<string, Edge[]>();
  for (const edge of edges) {
    const key = edgeEndpointId(edge, 'to');
    const list = incomingByTo.get(key) ?? [];
    list.push(edge);
    incomingByTo.set(key, list);
  }

  const usedIds = new Set(nodes.map((n) => n.id));
  const usedEdges = new Set(edges.map((e) => e.id));
  const uniqueNodeId = (base: string): string => {
    let id = base;
    let n = 1;
    while (usedIds.has(id)) {
      id = `${base}_${n}`;
      n += 1;
    }
    usedIds.add(id);
    return id;
  };
  const uniqueEdgeId = (base: string): string => {
    let id = base;
    let n = 1;
    while (usedEdges.has(id)) {
      id = `${base}_${n}`;
      n += 1;
    }
    usedEdges.add(id);
    return id;
  };

  const removedNodeIds = new Set<string>([...writeNodes.map((n) => n.id), ...readNodes.map((n) => n.id)]);
  const hiddenNodes: FlattenedNode[] = [];
  const addedEdges: Edge[] = [];
  const stores: SignalStoreMeta[] = [];
  /** read block id → 目标隐藏源块 id（隐藏 store 或隐藏常量 0） */
  const readRedirect = new Map<string, string>();

  // 1) 有写者的变量：降级为隐藏 UnitDelay 状态（或常值初值无输入状态）
  for (const [name, writeList] of [...writesByName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const write = writeList[0]!;
    const params = isRecord(write.params) ? write.params : {};
    const refs = readParamRefs(write);
    const incoming = edges.filter(
      (e) => edgeEndpointId(e, 'to') === write.id || (e.to.id === write.id && (e.to.port ?? 'u') === 'u'),
    );
    if (incoming.length === 0) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_UNCONNECTED,
        `Signal Write 块 ${write.id}（变量 ${name}）的输入端口 u 未连接`,
        write.id,
        '/params/name',
      );
      continue;
    }
    if (incoming.length > 1) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_UNCONNECTED,
        `Signal Write 块 ${write.id}（变量 ${name}）的输入端口 u 收到 ${incoming.length} 条连线（应恰好 1 条）`,
        write.id,
        '/params/name',
      );
      continue;
    }
    const inputEdge = incoming[0]!;
    const sourceId = edgeEndpointId(inputEdge, 'from');
    let sourceNode = nodeById.get(sourceId);
    // 常值穿透 TypeSpec（子模块接口 dtype 降级产生的恒等断言），仍视为纯常值源
    const traceConstant = (start: FlattenedNode | undefined): FlattenedNode | undefined => {
      let current = start;
      const visited = new Set<string>();
      while (current !== undefined && current.type === 'TypeSpec' && !visited.has(current.id)) {
        visited.add(current.id);
        const inc = edges.filter((e) => edgeEndpointId(e, 'to') === current!.id);
        if (inc.length !== 1) return undefined;
        current = nodeById.get(edgeEndpointId(inc[0]!, 'from'));
      }
      return current?.type === 'Constant' ? current : undefined;
    };
    const constantNode = traceConstant(sourceNode);
    const constantSource = constantNode !== undefined;
    if (constantSource && constantNode !== undefined) sourceNode = constantNode;

    // dtype 解析
    let dtype: DataType | undefined;
    if (params.dtype !== undefined) {
      const resolved = resolveDtypeChoice(params.dtype as DtypeChoice, defaults);
      if (resolved === undefined) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `Signal Write 块 ${write.id} 的 dtype 非法：${String(params.dtype)}`,
          write.id,
          '/params/dtype',
        );
        continue;
      }
      dtype = resolved;
    }

    const rawX0 = params.x0;
    let x0 = typeof rawX0 === 'number' && Number.isFinite(rawX0) ? rawX0 : 0;
    let init = x0;
    let initParamRef: string | undefined = refs.x0;
    let constantInit = false;

    if (constantSource && sourceNode) {
      const srcParams = isRecord(sourceNode.params) ? sourceNode.params : {};
      const srcValue = typeof srcParams.value === 'number' ? srcParams.value : Number(srcParams.value);
      if (!Number.isFinite(srcValue)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `Signal Write 块 ${write.id} 的常值源 ${sourceNode.id} 数值非法`,
          write.id,
          '/params/name',
        );
        continue;
      }
      constantInit = true;
      x0 = srcValue;
      init = srcValue;
      const srcRefs = readParamRefs(sourceNode);
      initParamRef = srcRefs.value;
      // 写块未声明 dtype 时，常值源声明的 dtype 可作为变量类型锚点
      if (dtype === undefined && srcParams.dtype !== undefined) {
        dtype = resolveDtypeChoice(srcParams.dtype as DtypeChoice, defaults);
      }
    }
    if (dtype !== undefined && !valueFits(x0, dtype)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
        `信号变量 ${name} 的初值 ${String(x0)} 不能表示为 ${dtype}`,
        write.id,
        constantInit ? '/params/name' : '/params/x0',
      );
      continue;
    }

    const hiddenId = uniqueNodeId(`__signal_store__${name}`);
    const hiddenParams: Record<string, unknown> = {
      x0,
      ...(dtype !== undefined ? { dtype } : {}),
      ...(refs.x0 && !constantInit ? { __paramRefs: { x0: refs.x0 } } : {}),
      ...(constantInit && initParamRef ? { __paramRefs: { x0: initParamRef } } : {}),
      __signalStore: name,
    };
    hiddenNodes.push({
      id: hiddenId,
      type: 'UnitDelay',
      params: hiddenParams,
      inputs: constantInit ? [] : ['u'],
      outputs: ['y'],
    });
    if (!constantInit) {
      addedEdges.push({
        id: uniqueEdgeId(`__store_in__${name}`),
        from: { id: sourceId, ...(inputEdge.from.port !== undefined ? { port: inputEdge.from.port } : {}) },
        to: { id: hiddenId, port: 'u' },
        period: inputEdge.period ?? 'continuous',
        ...(inputEdge.signal !== undefined ? { signal: inputEdge.signal } : {}),
        kind: 'signal',
      });
    }
    const readIds: string[] = [];
    for (const read of readsByName.get(name) ?? []) {
      readRedirect.set(read.id, hiddenId);
      readIds.push(read.id);
    }
    stores.push({
      name,
      writeBlockId: write.id,
      readBlockIds: readIds.sort(),
      stateId: `${hiddenId}:y`,
      blockId: hiddenId,
      init,
      ...(dtype !== undefined ? { dtype } : {}),
      constantInit,
      ...(initParamRef !== undefined ? { initParamRef } : {}),
    });
  }

  // 2) 无写者的读：输出常量 0，warning
  const unwrittenNames = new Set<string>();
  for (const name of readsByName.keys()) if (!writesByName.has(name)) unwrittenNames.add(name);
  for (const name of [...unwrittenNames].sort()) {
    const reads = readsByName.get(name) ?? [];
    for (const read of reads) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.W_SIGNAL_READ_NO_WRITE,
          `Signal Read 块 ${read.id} 引用的变量 "${name}" 没有对应的 Signal Write，输出恒为 0（类型由上下文确定）`,
          `${pathOf(read.id)}/params/name`,
          { origin: { blockId: read.id } },
        ),
      );
    }
    const constId = uniqueNodeId(`__signal_zero__${name}`);
    hiddenNodes.push({
      id: constId,
      type: 'Constant',
      params: { value: 0 },
      inputs: [],
      outputs: ['y'],
    });
    for (const read of reads) readRedirect.set(read.id, constId);
  }

  if (diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, diagnostics, stores: [] };
  }

  // 3) 重建节点表与边表
  const keptNodes = nodes.filter((n) => !removedNodeIds.has(n.id));
  const nextNodes = [...keptNodes, ...hiddenNodes].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const nextEdges: Edge[] = [];
  for (const edge of edges) {
    const toId = edgeEndpointId(edge, 'to');
    const fromId = edgeEndpointId(edge, 'from');
    // 进入写块/读块的原始边由隐藏状态边替代
    if (removedNodeIds.has(toId)) continue;
    if (removedNodeIds.has(fromId)) {
      const target = readRedirect.get(fromId);
      if (!target) continue;
      nextEdges.push({ ...edge, from: { id: target, port: 'y' } });
      continue;
    }
    nextEdges.push(edge);
  }
  nextEdges.push(...addedEdges);

  const flattened: FlattenedModel = {
    ...flat,
    nodes: nextNodes,
    edges: nextEdges,
    blockOrder: nextNodes.map((n) => n.id),
    ...(stores.length > 0 ? { signalStores: stores } : {}),
  };
  return { ok: true, diagnostics, flattened, stores };
}

/**
 * 领域校验（rates 之后）：
 *  - 动态变量的写端输入不得为连续量（如 Integrator 输出或无离散来源的连续链）；
 *  - 变量读取输出不得进入连续侧（直接驱动 Integrator 或进入连续周期节点）。
 */
export function checkSignalStoreDomain(
  flat: FlattenedModel,
  rateInfo: RateInfo,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const stores = flat.signalStores ?? [];
  if (stores.length === 0) return diagnostics;
  const nodeById = new Map((flat.nodes ?? []).map((n) => [n.id, n]));
  const periodOfEndpoint = (edge: Edge): string | undefined => {
    const keys = [
      edge.id,
      edge.signal,
      edge.from.port !== undefined ? `${edge.from.id}:${edge.from.port}` : edge.from.id,
      edge.from.id,
      edge.to.port !== undefined ? `${edge.to.id}:${edge.to.port}` : edge.to.id,
      edge.to.id,
    ].filter((k): k is string => typeof k === 'string' && k !== '');
    for (const key of keys) {
      const p = rateInfo.signalPeriods?.[key];
      if (p !== undefined) return p;
    }
    // 查节点赋值
    for (const assignment of rateInfo.assignments ?? []) {
      if (assignment.nodeId === edge.to.id || assignment.nodeId === edge.from.id) return assignment.period;
    }
    return undefined;
  };
  const assignmentPeriod = (nodeId: string): string | undefined =>
    (rateInfo.assignments ?? []).find((a) => a.nodeId === nodeId)?.period;

  for (const store of stores) {
    if (!store.constantInit) {
      const inputEdge = (flat.edges ?? []).find(
        (e) => e.to.id === store.blockId && (e.to.port ?? 'u') === 'u',
      );
      if (inputEdge) {
        const producer = nodeById.get(inputEdge.from.id);
        const period = periodOfEndpoint(inputEdge);
        if (producer?.type === 'Integrator' || period === 'continuous') {
          diagnostics.push(
            makeDiagnostic(
              EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_DOMAIN,
              `Signal Write 块 ${store.writeBlockId} 的输入是连续量（${inputEdge.from.id}），Signal Write/Read 仅允许在离散域使用`,
              `/semantic/blocks/${store.writeBlockId}`,
              { origin: { blockId: store.writeBlockId } },
            ),
          );
        }
      }
    }
    const outgoing = (flat.edges ?? []).filter((e) => e.from.id === store.blockId);
    let reported = false;
    for (const edge of outgoing) {
      if (reported) break;
      const target = nodeById.get(edge.to.id);
      if (!target) continue;
      const targetPeriod = assignmentPeriod(target.id) ?? periodOfEndpoint(edge);
      const continuous = target.type === 'Integrator' || targetPeriod === 'continuous';
      if (continuous) {
        const readId = store.readBlockIds[0] ?? store.writeBlockId;
        diagnostics.push(
          makeDiagnostic(
            EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_DOMAIN,
            `Signal Read 块 ${readId} 读取的变量 "${store.name}" 进入连续侧（${target.id}），Signal Write/Read 仅允许在离散域使用`,
            `/semantic/blocks/${readId}`,
            { origin: { blockId: readId } },
          ),
        );
        reported = true;
      }
    }
  }
  return diagnostics;
}

export default desugarSignalStores;

/**
 * T09 编译器总装与缓存（W2）。
 *
 * 按 02 号文档 1.4.2 的十步串联 W1 各阶段：
 *   1 validate（Schema/参数/端口/边界校验与规范化）
 *   2 flatten（Goto/From 展平、边表规范化）
 *   3 elaborateBody（受限函数体 + 流程静态展开）→ optimize（常量折叠/CSE/死节点消除）
 *   4 inferRates（default 传播 + gcd + T_min 整除校验 + rateGroups）
 *   5 buildGraph（(S,F,E)、C1/C2、C3 反向闭包与候选分区）
 *   6–9 makePlan（拓扑序、活跃区间与 slot 复用 → ComputePlan / ExecutablePlan）
 *   10 诊断汇总与产物缓存（键 = semanticHash + COMPILER_VERSION）
 *
 * 硬约束：只接受 `Semantic`，绝不读取 `view` / 几何 / 颜色；不做数值积分；
 * 不依赖任何 Web 框架，可在 Node headless 环境直接调用。阶段函数保持纯函数，
 * 缓存是显式传入或由本模块提供的独立对象。
 */
import type {
  CompilationResult,
  CompileOptions,
  CompileStage,
  CompilerPipeline,
  Diagnostic,
  Elaborated,
  FlattenedModel,
  FunctionBodyIR,
  IRExpr,
  OpNode,
  RateInfo,
  Semantic,
} from '@ode/contracts';
import {
  COMPILER_VERSION,
  compilerCacheKey,
  hasErrors,
  inferArrayShape,
  makeDiagnostic,
  ShapeError,
  warningCodes,
} from '../../contracts/src/index';
import { shapeSize } from '../../contracts/src/shape';
import { computePortsForParams } from '../../blockspecs/src/computePorts';
import { compilerRegistry } from '../../blockspecs/src/index';
import { validate } from './validate';
import { expandSubsystems, type GuardDecl } from './expandSubsystems';
import { flatten } from './flatten';
import { elaborateBody } from './body/index';
import { inferRates } from './rates';
import { buildGraph } from './graph';
import { optimize } from './optimize';
import { makePlan, type PlanGraphExtras } from './plan';
import { semanticHash } from './semanticHash';
import { lowerTypedLabels } from './lowerTypedLabels';
import { hasTypedAnchors, inferPlanTypes } from './simTypes';
import { resolveDefaultTypes } from './typeRules';
import { resolveSemanticParameters } from './resolveParams';
import { checkSignalStoreDomain, desugarSignalStores } from './desugarSignalStores';
import {
  cacheCompilation,
  defaultCompilationCache,
  type ManagedCompilationCache,
} from './cache';

/** `CompileOptions` 的 T09 局部扩展：不改变冻结签名，只做运行期可选注入 */
export interface CompileInvocationOptions extends CompileOptions {
  /** 调用方持有的缓存；`false` 表示禁用缓存（纯编译） */
  cache?: ManagedCompilationCache | false;
}

/** 冻结的阶段签名总表，供 W3/W4 集成侧只读消费 */
export const compilerPipeline: CompilerPipeline = {
  validate,
  expandSubsystems,
  flatten,
  elaborateBody,
  inferRates,
  buildGraph,
  optimize,
  makePlan,
  compile: (semantic, options) => compile(semantic, options),
};

/** 诊断去重键：阶段间传递同一诊断时不重复上报，顺序按阶段顺序稳定 */
function diagnosticKey(d: Diagnostic): string {
  return [
    d.code,
    d.severity,
    d.path,
    d.message,
    JSON.stringify(d.origin ?? {}),
    d.offset ? `${d.offset.start}:${d.offset.end}` : '',
  ].join('|');
}

function appendDiagnostics(target: Diagnostic[], incoming: readonly Diagnostic[]): void {
  const seen = new Set(target.map(diagnosticKey));
  for (const d of incoming) {
    const key = diagnosticKey(d);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(d);
  }
}

/** T3 在 plan.ts 消费 guards；本模块本地扩展 PlanGraphExtras，不改 plan.ts */
type PlanGraphExtrasWithGuards = PlanGraphExtras & { guards?: GuardDecl[] };

/** FunctionBodyIR 的 P2 additive 形状 / ROM 扩展（与 body 层口径一致） */
type ShapedBodyIR = FunctionBodyIR & {
  inputShapes?: Record<string, string>;
  outputShapes?: Record<string, string>;
  romConstants?: Record<string, number[]>;
};

/**
 * 回放数组方言静态展开后的直线 IR，按发射顺序定位 return 各标量分量的算子节点。
 * 仅在直线展开体（local_assign / expr / return）上工作；其它形态返回 undefined，
 * 由 plan.ts 按既有标量路径回退，绝不破坏历史模型。
 */
function replayExpandedReturnRefs(
  graph: Elaborated,
  body: ShapedBodyIR | undefined,
  blockId: string,
): string[] | undefined {
  if (body === undefined) return undefined;
  if (body.statements.some((s) => s.kind === 'if_else' || s.kind === 'for_loop')) return undefined;
  const opNodes = graph.F
    .filter((f) => f.blockId === blockId && f.kind === 'operator')
    .slice()
    .sort((a, b) => {
      const na = /:op(\d+)$/.exec(a.id);
      const nb = /:op(\d+)$/.exec(b.id);
      return na && nb ? Number(na[1]) - Number(nb[1]) : a.id.localeCompare(b.id);
    });
  let cursor = 0;
  const env = new Map<string, string>();
  const refOf = (e: IRExpr): string | undefined => {
    switch (e.kind) {
      case 'literal': return `@lit:${e.value}`;
      case 'constant': return `@const:${e.name}`;
      case 'input': return `${blockId}:${e.port}`;
      case 'local': return env.get(e.name) ?? `${blockId}:local:${e.name}`;
      case 'unary':
      case 'binary':
      case 'call': {
        const args = e.kind === 'unary' ? [e.arg] : e.kind === 'binary' ? [e.left, e.right] : e.args;
        const tokens: string[] = [];
        for (const arg of args) {
          const token = refOf(arg);
          if (token === undefined) return undefined;
          tokens.push(token);
        }
        const node = opNodes[cursor++];
        if (node === undefined) return undefined;
        // 常量节点会经 resolve / inlineConstants 规范化，按操作数多重集宽松匹配
        const pool = [...node.in];
        for (const token of tokens) {
          const at = pool.indexOf(token);
          if (at < 0) return undefined;
          pool.splice(at, 1);
        }
        return node.id;
      }
    }
  };
  for (const st of body.statements) {
    if (st.kind === 'local_assign') {
      const ref = refOf(st.expr);
      if (ref === undefined) return undefined;
      env.set(st.name, ref);
    } else if (st.kind === 'expr') {
      if (refOf(st.expr) === undefined) return undefined;
    } else if (st.kind === 'return') {
      const values = st.values.map(refOf);
      return values.every((v) => v !== undefined) ? (values as string[]) : undefined;
    }
  }
  return undefined;
}

/** 为数组方言输出端口合成逐标量 identity 节点，防优化期 DCE 丢失行主序分量 */
function syntheticOutputNodes(
  graph: Elaborated,
  flat: FlattenedModel,
  bodies: Readonly<Record<string, ShapedBodyIR>>,
): OpNode[] {
  const out: OpNode[] = [];
  for (const node of flat.nodes) {
    if (node.type !== 'Compute') continue;
    const body = bodies[node.id];
    const ports = computePortsForParams(node.params ?? {}, body);
    if (ports?.outputShapes === undefined) continue;
    const refs = replayExpandedReturnRefs(graph, body, node.id);
    if (refs === undefined) continue;
    const period = graph.F.find((f) => f.blockId === node.id)?.period ?? 'T_min';
    // return 的标量分量按输出端口声明顺序排列；每个端口（含标量）消费对应长度的分量
    let refCursor = 0;
    ports.outputs.forEach((port, index) => {
      const spec = ports.outputShapes?.[index] ?? 'scalar';
      let size = 1;
      if (spec !== 'scalar') {
        try { size = shapeSize(spec); } catch { size = 1; }
      }
      const slice = refs.slice(refCursor, refCursor + size);
      refCursor += size;
      if (spec === 'scalar' || size <= 1 || slice.length < size) return;
      for (let k = 0; k < size; k += 1) {
        const id = `${node.id}:out:${port}__${k}`;
        out.push({
          id,
          op: 'identity',
          in: [slice[k]!],
          out: id,
          blockId: node.id,
          period,
          kind: 'statement',
        });
      }
    });
  }
  return out;
}

/**
 * T08 的 `Elaborated` 未冻结常量表 / 输出 / 探针 / solver 配置等字段，
 * 用其导出的 `PlanGraphExtras` 可选扩展补齐；缺失时全部有确定性回退。
 */
function planGraphExtras(
  flat: FlattenedModel,
  graph: Elaborated,
  bodies: Readonly<Record<string, ShapedBodyIR>>,
  expandedGuards?: readonly GuardDecl[],
  diagnostics: Diagnostic[] = [],
  bodyRomConstants?: Readonly<Record<string, number[]>>,
): PlanGraphExtrasWithGuards {
  const boundaries = flat.boundaries;
  const constants: Record<string, number> = {
    ...(boundaries?.constants ?? {}),
    ...(flat.constants ?? {}),
  };
  const outputs = flat.outputs ?? boundaries?.outputs ?? [];
  const config = flat.config;
  const bodyList = Object.values(bodies).sort((a, b) => a.blockId.localeCompare(b.blockId));
  const warnings = warningCodes(bodyList.flatMap((body) => body.warnings));

  // 状态初值：按 (S,F,E) 中已冻结的状态端点 ID 对齐 `params.x0`，缺省由 makePlan 回退 0。
  // 二维数组保留嵌套层次供 plan.ts 推导 mat[R,C]，标量路径逐字节不变。
  const initialValues: Record<string, number | number[] | number[][]> = {};
  const byBlock = new Map(flat.nodes.map((node) => [node.id, node]));
  const blockIndex = new Map(flat.nodes.map((node, index) => [node.id, index]));
  const shapeDiag = (err: unknown, path: string, blockId: string, nodeId?: string): void => {
    diagnostics.push(makeDiagnostic(
      err instanceof ShapeError ? err.code : 'E_SHAPE',
      err instanceof Error ? err.message : String(err),
      path,
      { origin: { blockId, ...(nodeId !== undefined ? { nodeId } : {}) } },
    ));
  };
  for (const state of [...graph.S].sort((a, b) => a.id.localeCompare(b.id))) {
    const x0 = byBlock.get(state.blockId)?.params?.x0;
    if (typeof x0 === 'number' && Number.isFinite(x0)) {
      initialValues[state.id] = x0;
    } else if (Array.isArray(x0)) {
      const index = blockIndex.get(state.blockId) ?? 0;
      const path = `/semantic/blocks/${index}/params/x0`;
      try {
        inferArrayShape(x0);
        initialValues[state.id] = x0 as number[] | number[][];
      } catch (err) {
        shapeDiag(err, path, state.blockId, state.id);
      }
    }
  }

  // 数组常量与显式形状：仅当存在时写入 extras，标量历史模型字段集完全不变
  const constantValues: Record<string, number[] | number[][]> = {};
  const blockShapes: Record<string, string> = {};
  for (const [index, node] of flat.nodes.entries()) {
    const params = (node.params ?? {}) as Record<string, unknown>;
    if (typeof params.shape === 'string') blockShapes[node.id] = params.shape;
    if (node.type === 'Constant' && Array.isArray(params.value)) {
      const path = `/semantic/blocks/${index}/params/value`;
      try {
        inferArrayShape(params.value);
        constantValues[node.id] = params.value as number[] | number[][];
      } catch (err) {
        shapeDiag(err, path, node.id);
      }
    }
  }

  let maxLoopBodySlots: number | undefined;
  for (const body of bodyList) {
    if (body.maxLoopBodySlots === undefined) continue;
    maxLoopBodySlots = Math.max(maxLoopBodySlots ?? 0, body.maxLoopBodySlots);
  }

  const observerProbes = (flat.observers ?? []).map((observer) => ({
    id: observer.blockId,
    name: observer.name,
    signal: observer.signal ?? observer.lineId,
    group: observer.group,
  }));
  const constantParamRefs: Record<string, string> = {};
  for (const node of flat.nodes) {
    const params = (node.params ?? {}) as Record<string, unknown>;
    const refs = params.__paramRefs;
    if (typeof refs === 'object' && refs !== null && !Array.isArray(refs)) {
      const valueRef = (refs as Record<string, unknown>).value;
      if (node.type === 'Constant' && typeof valueRef === 'string') {
        constantParamRefs[node.id] = valueRef;
      }
    }
  }

  // 数组方言端口形状与只读常量 ROM：来自 body 层 additive 通道 + Compute.params 显式形状
  const inputShapes: Record<string, string> = {};
  const outputShapes: Record<string, string> = {};
  const romConstants: Record<string, number[]> = {};
  const mergeRom = (table: Readonly<Record<string, number[]>> | undefined): void => {
    if (!table) return;
    for (const [name, values] of Object.entries(table)) {
      if (Array.isArray(values) && values.length > 0 && values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        if (!Object.prototype.hasOwnProperty.call(romConstants, name)) romConstants[name] = [...values];
      }
    }
  };
  for (const node of flat.nodes) {
    if (node.type !== 'Compute') continue;
    const body = bodies[node.id];
    const ports = computePortsForParams(node.params ?? {}, body);
    if (ports) {
      ports.inputShapes?.forEach((spec, i) => {
        const name = ports.inputs[i];
        if (name && typeof spec === 'string' && spec !== 'scalar') inputShapes[name] = spec;
      });
      ports.outputShapes?.forEach((spec, i) => {
        const name = ports.outputs[i];
        if (name && typeof spec === 'string' && spec !== 'scalar') outputShapes[name] = spec;
      });
    }
    mergeRom(body?.romConstants);
  }
  mergeRom(bodyRomConstants);
  const extraF = syntheticOutputNodes(graph, flat, bodies);
  return {
    constants,
    outputs,
    inputs: boundaries?.inputs ?? [],
    boundaries: {
      inputs: [...(boundaries?.inputs ?? [])],
      outputs: [...(boundaries?.outputs ?? [])],
      constants,
    },
    config,
    probes: [...observerProbes, ...(config?.probes ?? [])],
    ...(flat.observers && flat.observers.length > 0 ? { observers: flat.observers } : {}),
    solverConfig: config?.solver,
    initialValues,
    ...(Object.keys(constantValues).length > 0 ? { constantValues } : {}),
    ...(Object.keys(blockShapes).length > 0 ? { blockShapes } : {}),
    ...(Object.keys(inputShapes).length > 0 ? { inputShapes } : {}),
    ...(Object.keys(outputShapes).length > 0 ? { outputShapes } : {}),
    ...(Object.keys(romConstants).length > 0 ? { romConstants } : {}),
    ...(extraF.length > 0 ? { F: [...graph.F, ...extraF] } : {}),
    flowWarnings: warnings,
    ...(maxLoopBodySlots !== undefined && maxLoopBodySlots > 0 ? { maxLoopBodySlots } : {}),
    ...(flat.parameters && Object.keys(flat.parameters).length > 0
      ? { parameters: { ...flat.parameters } }
      : {}),
    ...(flat.signalStores && flat.signalStores.length > 0
      ? { signalStores: flat.signalStores.map((store) => ({ ...store, readBlockIds: [...store.readBlockIds] })) }
      : {}),
    ...(expandedGuards && expandedGuards.length > 0
      ? {
          guardEnableRoots: expandedGuards.flatMap((guard) => [
            { id: guard.enableSource.block, port: guard.enableSource.port },
            ...(flat.guards ?? []).flatMap((resolved) => [
              { id: resolved.enableSource.block, port: resolved.enableSource.port },
              ...(resolved.outportSources ?? []).map((src) => ({ id: src.source.block, port: src.source.port })),
            ]),
          ]),
        }
      : {}),
    ...(Object.keys(constantParamRefs).length > 0 ? { constantParamRefs } : {}),
    ...((flat as FlattenedModel & { guards?: GuardDecl[] }).guards?.length
      ? { guards: (flat as FlattenedModel & { guards?: GuardDecl[] }).guards }
      : {}),
  };
}

/**
 * 冻结签名 `CompileStage`。
 * 错误（severity: error）在产生阶段立即阻断并返回可定位诊断；警告进入诊断列表，
 * 同时进入 `ComputePlan.flow.warnings`，不阻断编译。
 */
export const compile = (semantic: Semantic, options: CompileInvocationOptions = {}): CompilationResult => {
  const opts = options;
  const registry = opts.registry ?? compilerRegistry;
  const version = opts.compilerVersion ?? COMPILER_VERSION;
  // 绝不读取 view：semanticHash 基于规范化语义段
  const hash = semanticHash(semantic);
  const key = opts.cacheKey ?? compilerCacheKey(hash, version);
  const cache = opts.cache === false ? undefined : (opts.cache ?? defaultCompilationCache);

  const hit = cache?.get(key);
  if (hit !== undefined && hit.ok && hit.plans !== undefined && hit.executable !== undefined) {
    return { ...hit, semanticHash: hash, cacheKey: key, fromCache: true };
  }

  const diagnostics: Diagnostic[] = [];
  const failed = (): CompilationResult => ({
    ok: false,
    diagnostics,
    semanticHash: hash,
    cacheKey: key,
    fromCache: false,
  });

  // 1. Schema 与参数校验
  const v = validate(semantic, registry.blocks);
  appendDiagnostics(diagnostics, v.diagnostics);
  if (!v.ok || hasErrors(v.diagnostics) || v.normalized === undefined) return failed();

  const defaults = resolveDefaultTypes(semantic.config?.codegen);

  // 1a. 全局参数校验与模块参数引用解析（整值标识符 → 数值；参数值并入常量表）
  const pr = resolveSemanticParameters(v.normalized, defaults);
  appendDiagnostics(diagnostics, pr.diagnostics);
  if (!pr.ok || hasErrors(pr.diagnostics) || pr.semantic === undefined) return failed();

  // 1b. 接口标签 dtype → TypeSpec 断言降级，再递归展开子模块（Subsystem / Inport / Outport）
  const x = expandSubsystems(lowerTypedLabels(pr.semantic));
  appendDiagnostics(diagnostics, x.diagnostics);
  if (!x.ok || hasErrors(x.diagnostics) || x.expanded === undefined) return failed();

  // 2. Goto/From 配对并展平
  const f = flatten(x.expanded);
  appendDiagnostics(diagnostics, f.diagnostics);
  if (!f.ok || hasErrors(f.diagnostics) || f.flattened === undefined) return failed();

  // 2b. Signal Write / Signal Read → 隐藏离散采样存储状态（先读后写）
  const des = desugarSignalStores(f.flattened, defaults);
  appendDiagnostics(diagnostics, des.diagnostics);
  if (!des.ok || hasErrors(des.diagnostics) || des.flattened === undefined) return failed();
  const flat = des.flattened;
  // 类型化仿真：存在 dtype / Convert / TypeSpec / 全局参数锚点时按类型推定并保留精确语义
  const typed = hasTypedAnchors(flat);

  // 3a. 展开 Compute 受限函数体 + 流程静态展开分析（W_DYNAMIC_FLOW 不阻断）
  const b = elaborateBody(flat, registry.functions);
  appendDiagnostics(diagnostics, b.diagnostics);
  if (!b.ok || hasErrors(b.diagnostics)) return failed();

  // 4. 采样周期推断（default 传播 + gcd + T_min 整除校验 + rateGroups）
  const r = inferRates(flat);
  appendDiagnostics(diagnostics, r.diagnostics);
  if (!r.ok || hasErrors(r.diagnostics) || r.rateInfo === undefined) return failed();
  const rateInfo: RateInfo = r.rateInfo;

  // 4b. 信号变量领域校验：只允许离散域（禁止连续输入 / 读端进入连续侧）
  appendDiagnostics(diagnostics, checkSignalStoreDomain(flat, rateInfo));
  if (hasErrors(diagnostics)) return failed();

  // 5. 构造 (S, F, E)，C1/C2/C3 检查与候选分区
  const g = buildGraph(flat, b.bodies, rateInfo);
  appendDiagnostics(diagnostics, g.diagnostics);
  if (!g.ok || hasErrors(g.diagnostics) || g.graph === undefined) return failed();

  // 3b. 常量折叠 / CSE / 死节点消除（在已构造的图上执行，不改变警告与诊断）
  const withExtras: Elaborated = {
    ...g.graph,
    ...planGraphExtras(flat, g.graph, b.bodies, x.expanded.guards, diagnostics, b.romConstants),
  };
  const o = optimize(withExtras, typed ? { skipConstantFold: true, skipCse: true } : {});
  appendDiagnostics(diagnostics, o.diagnostics);

  // 6–9. 拓扑排序 / 活跃区间 / slot 复用 → ComputePlan 与 ExecutablePlan
  const p = makePlan(o.graph, rateInfo);
  appendDiagnostics(diagnostics, p.diagnostics);
  if (hasErrors(diagnostics)) return failed();

  // 9b. 类型化仿真：计划级类型推定（与代码生成共享类型规则）；错误阻断编译
  if (typed) {
    for (const plan of [p.plans.discrete, p.plans.continuous]) {
      const inferred = inferPlanTypes(plan, flat, defaults);
      appendDiagnostics(diagnostics, inferred.diagnostics);
      if (inferred.types !== undefined && inferred.ok) plan.types = inferred.types;
    }
    if (hasErrors(diagnostics)) return failed();
  }

  const result: CompilationResult = {
    ok: true,
    diagnostics,
    plans: p.plans,
    computePlan: p.plans.discrete,
    executable: p.executable,
    semanticHash: hash,
    cacheKey: key,
    fromCache: false,
  };
  // 9c. 透传 GuardDecl 至计划/可执行产物（仅存在 enable 时附加，无回归影响）
  const guards = (flat as FlattenedModel & { guards?: GuardDecl[] }).guards;
  if (guards && guards.length > 0) {
    const cloned = guards.map((decl) => ({
      ...decl,
      enableSource: { ...decl.enableSource },
      outportSources: decl.outportSources.map((entry) => ({ ...entry, source: { ...entry.source } })),
    }));
    (result.executable as typeof result.executable & { guards?: GuardDecl[] }).guards = cloned;
    if (result.plans) {
      for (const plan of [result.plans.discrete, result.plans.continuous]) {
        (plan as typeof plan & { guards?: GuardDecl[] }).guards = cloned;
      }
    }
  }
  // 10. 产物缓存：只缓存成功产物，命中直接返回同一份 ComputePlan / ExecutablePlan
  if (cache !== undefined) cacheCompilation(cache, key, result);
  return result;
};

/** 冻结签名适配（编译期校验 compile 与 `CompileStage` 完全一致） */
export const compileStage: CompileStage = compile;

export default compile;

export { compilerRegistry };
export {
  cacheCompilation,
  compilationCacheKey,
  createCompilationCache,
  defaultCompilationCache,
} from './cache';
export type { CompilationCacheOptions, ManagedCompilationCache } from './cache';
export { normalizeSemantic, semanticCacheKey, semanticHash } from './semanticHash';
export { expandSubsystems } from './expandSubsystems';
export type { ExpandSubsystemsResult } from './expandSubsystems';
export { makeDiagnostic, hasErrors, codeSeverity, warningCodes } from '../../contracts/src/index';

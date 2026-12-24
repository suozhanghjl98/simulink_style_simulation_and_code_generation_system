/**
 * T04 受限函数体解析与流程静态展开分析（W1，冻结签名 ElaborateBodyStage）。
 *
 * 独占写 packages/compiler/src/body/**；只读 @ode/contracts。
 * 纯函数：不读 view、不读时钟、不引入全局可变状态；同一输入逐字段可复现。
 *
 * 输入 FlattenedModel 中每个 Compute 块的 params；输出：
 *   bodies     —— blockId → FunctionBodyIR（供 T06 buildGraph）
 *   opNodes    —— 展开后的算子节点序列（供 T07 optimize）
 *   statements —— 展开后的语句序列（供 T08 plan）
 *   warnings   —— W_DYNAMIC_FLOW 等不阻断警告，随报告保留
 */
import type {
  Diagnostic,
  ElaborateBodyResult,
  ElaborateBodyStage,
  FlattenedModel,
  FlattenedNode,
  FunctionBodyIR,
  IRStatement,
  OpNode,
} from '@ode/contracts';
import { DIAGNOSTIC_CODES } from '../../../contracts/src/constants';
import { makeDiagnostic } from '../../../contracts/src/diagnostics';
import { analyzeFlow } from './flow';
import { emitOpNodes, DEFAULT_BODY_PERIOD } from './nodes';
import { normalizeStatements, type ParsedBody, type StatementRange } from './parser';
import { parseBodyForLanguage } from '../../../odepy/src/dispatch';
import type { StaticContext } from './staticEval';
import { rewriteIRConstants } from '../localParams';

const TEXT_BODY_KEYS = ['body', 'functionBody', 'code', 'source'] as const;

interface BodySource {
  key: string;
  text?: string;
  structured?: unknown;
}

/** 从 Compute 块 params 中定位函数体；支持文本与冻结 IR 结构化两种输入 */
function findBodySource(params: Readonly<Record<string, unknown>>): BodySource | undefined {
  for (const key of TEXT_BODY_KEYS) {
    const value = params[key];
    if (typeof value === 'string') return { key, text: value };
  }
  if (Array.isArray(params.statements)) return { key: 'statements', structured: params.statements };
  if (params.ir && typeof params.ir === 'object' && !Array.isArray(params.ir)) {
    const ir = params.ir as Record<string, unknown>;
    if (Array.isArray(ir.statements)) return { key: 'ir.statements', structured: ir.statements };
  }
  if (typeof params.expr === 'string') return { key: 'expr', text: `return ${params.expr};` };
  return undefined;
}

/** 编译器常量表：boundaries.constants 为规范来源，flattened.constants 为兼容别名 */
function collectConstants(flat: FlattenedModel): Record<string, number> {
  const merged: Record<string, number> = {};
  const boundaryConstants = flat.boundaries?.constants;
  if (boundaryConstants && typeof boundaryConstants === 'object') {
    for (const [k, v] of Object.entries(boundaryConstants)) {
      if (typeof v === 'number' && Number.isFinite(v)) merged[k] = v;
    }
  }
  if (flat.constants && typeof flat.constants === 'object') {
    for (const [k, v] of Object.entries(flat.constants)) {
      if (typeof v === 'number' && Number.isFinite(v)) merged[k] = v;
    }
  }
  return merged;
}

function asNameList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = (item as Record<string, unknown>).name;
      if (typeof name === 'string') out.push(name);
    }
  }
  return out;
}

/** 端点 ID/端口名归一化为端口名（兼容 "blk:port" / "blk.port" 写法） */
function normalizePort(raw: string, blockId: string): string {
  let name = raw;
  if (name.startsWith(`${blockId}:`)) name = name.slice(blockId.length + 1);
  else if (name.startsWith(`${blockId}.`)) name = name.slice(blockId.length + 1);
  else if (name.includes(':')) name = name.slice(name.lastIndexOf(':') + 1);
  return name;
}

/** 推导 Compute 块的输入/输出端口名；来源：节点 params、节点 inputs/outputs、展平边表 */
function portNames(
  flat: FlattenedModel,
  node: FlattenedNode,
  direction: 'in' | 'out',
): string[] {
  const params = node.params ?? {};
  const names = new Set<string>();
  const key = direction === 'in' ? 'inputs' : 'outputs';
  for (const name of asNameList(params[key])) names.add(name);
  for (const name of direction === 'in' ? node.inputs : node.outputs) {
    if (typeof name === 'string') names.add(normalizePort(name, node.id));
  }
  for (const edge of flat.edges ?? []) {
    const endpoint = direction === 'in' ? edge.to : edge.from;
    if (!endpoint) continue;
    const own = endpoint.id === node.id
      || endpoint.id.startsWith(`${node.id}:`)
      || endpoint.id.startsWith(`${node.id}.`);
    if (!own) continue;
    if (endpoint.port) names.add(endpoint.port);
    else if (endpoint.id !== node.id) names.add(normalizePort(endpoint.id, node.id));
  }
  if (direction === 'in' && Array.isArray(params.ports)) {
    for (const ref of params.ports) {
      if (ref && typeof ref === 'object' && !Array.isArray(ref)) {
        const r = ref as Record<string, unknown>;
        if (r.block === node.id && typeof r.port === 'string') names.add(r.port);
      }
    }
  }
  return [...names].filter(Boolean).sort();
}

/** 按冻结的规范化节点顺序（block-id）遍历 Compute 块 */
function computeNodes(flat: FlattenedModel): FlattenedNode[] {
  const nodes = (flat.nodes ?? []).filter((n) => n.type === 'Compute');
  const order = new Map<string, number>();
  (flat.blockOrder ?? []).forEach((id, i) => order.set(id, i));
  return nodes.sort((a, b) => {
    const ia = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const ib = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return ia !== ib ? ia - ib : a.id.localeCompare(b.id);
  });
}

function violationsToDiagnostics(
  parsed: ParsedBody,
  path: string,
  blockId: string,
): Diagnostic[] {
  return parsed.violations.map((v) =>
    makeDiagnostic(v.code, v.message, path, {
      origin: { blockId, ...(v.port ? { port: v.port } : {}) },
      offset: { start: v.start, end: v.end },
    }),
  );
}

export const elaborateBody: ElaborateBodyStage = (flattened, registry) => {
  const constants = collectConstants(flattened);
  const tunableNames = (flattened.boundaries?.inputs ?? []).map((decl) => decl.name);
  const staticCtx: StaticContext = { constants, registry };

  const bodies: Record<string, FunctionBodyIR> = {};
  const opNodes: OpNode[] = [];
  const statements: IRStatement[] = [];
  const diagnostics: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];

  for (const node of computeNodes(flattened)) {
    const blockId = node.id;
    const params = node.params ?? {};
    const legacyInputs = portNames(flattened, node, 'in');
    const legacyOutputs = portNames(flattened, node, 'out');
    const source = findBodySource(params);
    const path = `/semantic/blocks/${(flattened.nodes ?? []).indexOf(node)}/params/${source?.key ?? 'body'}`;

    // 子模块局部参数：展开阶段为每个实例注入 __localParams（局部名 → 命名空间常量键）
    const localKeyMap: Record<string, string> = {};
    const parseConstants: Record<string, number> = { ...constants };
    const rawLocal = params.__localParams;
    if (rawLocal && typeof rawLocal === 'object' && !Array.isArray(rawLocal)) {
      for (const [name, key] of Object.entries(rawLocal as Record<string, unknown>)) {
        if (typeof key === 'string' && typeof constants[key] === 'number') {
          localKeyMap[name] = key;
          parseConstants[name] = constants[key]!;
        }
      }
    }

    let parsed: ParsedBody;
    if (!source) {
      // 未携带函数体的 Compute 块：空 IR，不产生诊断，交由后续图构造阶段处理
      parsed = {
        statements: [],
        violations: [],
        ranges: [],
        operators: [],
        constantsUsed: [],
        inputsUsed: [],
        nonStandardFor: [],
        inputs: [],
        outputs: [],
      };
    } else if (source.structured !== undefined) {
      // 结构化 IR 输入沿用节点/边表推导的端口
      const ctx = {
        blockId,
        constants: parseConstants,
        inputs: legacyInputs,
        outputs: legacyOutputs,
        tunableNames,
        registry,
      };
      parsed = normalizeStatements(source.structured, ctx);
    } else {
      // 文本函数定义：输入/输出端口由 def 参数与 return 值派生
      const ctx = { blockId, constants: parseConstants, inputs: [], tunableNames, registry };
      parsed = parseBodyForLanguage(
        source.text ?? '',
        typeof params.language === 'string' ? params.language : undefined,
        ctx,
      );
    }
    if (Object.keys(localKeyMap).length > 0) {
      parsed = {
        ...parsed,
        statements: rewriteIRConstants(parsed.statements, localKeyMap),
        constantsUsed: [...new Set(parsed.constantsUsed.map((name) => localKeyMap[name] ?? name))],
      };
    }
    const inputs = parsed.inputs;
    const outputs = parsed.outputs;

    const errors = violationsToDiagnostics(parsed, path, blockId);
    diagnostics.push(...errors);

    const flow = analyzeFlow(parsed.statements, staticCtx, parsed.nonStandardFor);
    const rangeByStatement = new Map<IRStatement, StatementRange>();
    for (const range of parsed.ranges) rangeByStatement.set(range.statement, range);

    const bodyWarnings: Diagnostic[] = flow.warningSeeds.map((seed) => {
      const range = rangeByStatement.get(seed.statement);
      return makeDiagnostic(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW, seed.message, path, {
        origin: { blockId },
        ...(range && range.end > range.start
          ? { offset: { start: range.start, end: range.end } }
          : {}),
      });
    });
    diagnostics.push(...bodyWarnings);
    warnings.push(...bodyWarnings);

    const usedConstants: Record<string, number> = {};
    for (const name of parsed.constantsUsed) {
      if (constants[name] !== undefined) usedConstants[name] = constants[name]!;
    }

    bodies[blockId] = {
      blockId,
      inputs,
      outputs,
      statements: flow.statements,
      operators: parsed.operators,
      constants: usedConstants,
      unrolled: flow.unrolled,
      warnings: bodyWarnings,
      ...(flow.maxLoopBodySlots !== undefined
        ? { maxLoopBodySlots: flow.maxLoopBodySlots }
        : {}),
    };

    statements.push(...flow.unrolledStatements);
    opNodes.push(...emitOpNodes(flow.unrolledStatements, {
      blockId,
      period: DEFAULT_BODY_PERIOD,
      registry,
    }));
  }

  const ok = !diagnostics.some((d) => d.severity === 'error');
  const result: ElaborateBodyResult = {
    ok,
    diagnostics,
    bodies,
    opNodes,
    statements,
    warnings,
  };
  return result;
};

export default elaborateBody;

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
  FunctionRegistry,
  IRExpr,
  IRStatement,
  OpNode,
} from '@ode/contracts';
import { DIAGNOSTIC_CODES, EXTENDED_DIAGNOSTIC_CODES } from '../../../contracts/src/constants';
import { makeDiagnostic } from '../../../contracts/src/diagnostics';
import { equivalentShape, shapeSize } from '../../../contracts/src/shape';
import { computePortsFromBody, computePortSpecs } from '../../../blockspecs/src/computePorts';
import { analyzeFlow } from './flow';
import { emitOpNodes, DEFAULT_BODY_PERIOD } from './nodes';
import { normalizeStatements, type ParsedBody, type StatementRange } from './parser';
import { parseBodyForLanguage } from '../../../odepy/src/dispatch';
import type { StaticContext } from './staticEval';
import { rewriteIRConstants } from '../localParams';

const TEXT_BODY_KEYS = ['body', 'functionBody', 'code', 'source'] as const;

/** 旧 const.<name> 前缀写法的弃用告警（不阻断），按源码偏移定位 */
function constPrefixWarnings(text: string, path: string, blockId: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const re = /\bconst\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', match.index) + 1;
    const linePrefix = text.slice(lineStart, match.index);
    if (linePrefix.includes('#') || linePrefix.includes('%')) continue;
    const name = match[1]!;
    out.push(makeDiagnostic(
      EXTENDED_DIAGNOSTIC_CODES.W_DEPRECATED_CONST_PREFIX,
      `const.${name} 写法已弃用，请直接使用全局参数名 ${name}`,
      path,
      { origin: { blockId }, offset: { start: match.index, end: match.index + match[0].length } },
    ));
  }
  return out;
}
/** 支持数组端口的两套方言；python-subset / undefined 冻结为既有标量路径 */
const ARRAY_LANGUAGES = new Set(['odepy', 'matlab-subset']);
const EXPANDED_SUFFIX = /^(.+)__(\d+)$/;

/** FunctionBodyIR 契约的 additive 本地扩展：透传数组方言端口形状与常量 ROM */
export interface ShapedFunctionBodyIR extends FunctionBodyIR {
  inputShapes?: Record<string, string>;
  outputShapes?: Record<string, string>;
  romConstants?: Record<string, number[]>;
}

/** ElaborateBodyResult 的 additive 本地扩展；仍兼容 ElaborateBodyStage 冻结签名 */
export interface ShapedElaborateBodyResult extends ElaborateBodyResult {
  bodies: Record<string, ShapedFunctionBodyIR>;
  /** 数组方言 ROM 汇总（仅存在数组 ROM 时出现）；完整闭环需 plan.ts / contracts 承载 */
  romConstants?: Record<string, number[]>;
}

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

/** 全局参数表（含数组 ROM）以 additive 字段透传给数组方言前端 */
function collectArrayParameters(
  flat: FlattenedModel,
): Record<string, number | number[] | number[][]> | undefined {
  const out: Record<string, number | number[] | number[][]> = {};
  for (const [name, decl] of Object.entries(flat.parameters ?? {})) {
    const value = decl?.value as unknown;
    if (typeof value === 'number' || Array.isArray(value)) {
      out[name] = value as number | number[] | number[][];
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
  return parsed.violations.map((v) => {
    // 前端 toBodyViolation 可能已把 hint 拼入 message；此时不重复追加
    const message = v.hint && !v.message.includes(v.hint) ? `${v.message}；${v.hint}` : v.message;
    return makeDiagnostic(v.code, message, path, {
      origin: { blockId, ...(v.port ? { port: v.port } : {}) },
      offset: { start: v.start, end: v.end },
    });
  });
}

/** 规范化 Compute.params 或 computePortSpecs 的形状表（兼容 Record 与按端口顺序的数组） */
function asShapeRecord(value: unknown, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    names.forEach((name, i) => {
      const shape = value[i];
      if (typeof shape === 'string' && shape !== '') out[name] = shape;
    });
    return out;
  }
  for (const [name, shape] of Object.entries(value as Record<string, unknown>)) {
    if (typeof shape === 'string' && shape !== '') out[name] = shape;
  }
  return out;
}

/** 端口期望形状：Compute.params 显式形状优先，其次 computePortSpecs 派生形状 */
function expectedPortShapes(
  params: Readonly<Record<string, unknown>>,
  source: BodySource | undefined,
  language: string | undefined,
  inputs: readonly string[],
  outputs: readonly string[],
): { inputs: Record<string, string>; outputs: Record<string, string> } {
  const expected = {
    inputs: asShapeRecord(params.inputShapes, inputs),
    outputs: asShapeRecord(params.outputShapes, outputs),
  };
  if (source?.text !== undefined && language !== undefined) {
    const derived = computePortsFromBody(source.text, language);
    if (derived !== undefined) {
      for (const spec of computePortSpecs(derived)) {
        if (spec.shape === undefined) continue;
        if (spec.direction === 'in') expected.inputs[spec.name] = spec.shape;
        else expected.outputs[spec.name] = spec.shape;
      }
    }
  }
  return expected;
}

/** 从展开后的标量 IR 反推端口元素数（u__0..u__2 → 3） */
function expandedPortWidths(parsed: ParsedBody): {
  inputs: Record<string, number>;
  outputs: Record<string, number>;
} {
  const inputs: Record<string, number> = {};
  const outputs: Record<string, number> = {};
  const bump = (map: Record<string, number>, name: string): void => {
    const match = EXPANDED_SUFFIX.exec(name);
    if (!match) return;
    const index = Number(match[2]);
    if (!Number.isSafeInteger(index) || index < 0) return;
    const base = match[1]!;
    map[base] = Math.max(map[base] ?? 0, index + 1);
  };
  const visitExpr = (e: IRExpr): void => {
    switch (e.kind) {
      case 'input': bump(inputs, e.port); break;
      case 'unary': visitExpr(e.arg); break;
      case 'binary': visitExpr(e.left); visitExpr(e.right); break;
      case 'call': e.args.forEach(visitExpr); break;
      default: break;
    }
  };
  const visitStatement = (s: IRStatement): void => {
    switch (s.kind) {
      case 'local_assign': bump(outputs, s.name); visitExpr(s.expr); break;
      case 'expr': visitExpr(s.expr); break;
      case 'return':
        s.values.forEach((v) => {
          if (v.kind === 'local') bump(outputs, v.name);
          visitExpr(v);
        });
        break;
      case 'if_else':
        visitExpr(s.condition);
        s.then.forEach(visitStatement);
        s.else.forEach(visitStatement);
        break;
      case 'for_loop':
        visitExpr(s.bound);
        s.body.forEach(visitStatement);
        break;
    }
  };
  parsed.statements.forEach(visitStatement);
  return { inputs, outputs };
}

/** 结构化 IR 中数组端口展开后的标量输入名（u__0..）补入解析上下文，仅当基端口已声明 */
function collectExpandedInputPorts(raw: unknown, declared: readonly string[]): string[] {
  const declaredSet = new Set(declared);
  const found = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.kind === 'input' && typeof rec.port === 'string') {
      const match = EXPANDED_SUFFIX.exec(rec.port);
      if (match && declaredSet.has(match[1]!)) found.add(rec.port);
    }
    for (const value of Object.values(rec)) visit(value);
  };
  visit(raw);
  return [...found].sort();
}

/** 数组方言端口形状与 computePortSpecs 期望不一致时报 E_SHAPE（带端口与字符定位） */
function portShapeDiagnostics(
  parsed: ParsedBody,
  expected: { inputs: Record<string, string>; outputs: Record<string, string> },
  path: string,
  blockId: string,
  bodyText: string,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const widths = expandedPortWidths(parsed);
  const newline = bodyText.indexOf('\n');
  const headerEnd = newline < 0 ? bodyText.length : newline;
  const checks = [
    {
      direction: 'in' as const,
      names: parsed.inputs,
      actual: parsed.inputShapes,
      want: expected.inputs,
      width: widths.inputs,
    },
    {
      direction: 'out' as const,
      names: parsed.outputs,
      actual: parsed.outputShapes,
      want: expected.outputs,
      width: widths.outputs,
    },
  ];
  for (const check of checks) {
    for (const name of check.names) {
      const want = check.want[name];
      if (want === undefined) continue;
      // 前端已对该端口报出形状诊断时不重复
      if (parsed.violations.some((v) =>
        v.code === EXTENDED_DIAGNOSTIC_CODES.E_SHAPE &&
        (v.port === name || v.message.includes(name)),
      )) continue;
      let got: string;
      let compatible: boolean;
      const declared = check.actual?.[name];
      if (declared !== undefined) {
        got = declared;
        try {
          compatible = equivalentShape(declared, want);
        } catch {
          compatible = false;
        }
      } else if (check.width[name] !== undefined) {
        got = `vec[${check.width[name]}]`;
        try {
          compatible = shapeSize(want) === check.width[name];
        } catch {
          compatible = false;
        }
      } else {
        continue;
      }
      if (!compatible) {
        const label = check.direction === 'in' ? '输入' : '输出';
        const key = check.direction === 'in' ? 'inputShapes' : 'outputShapes';
        out.push(makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_SHAPE,
          `Compute 块 ${blockId} 的${label}端口 "${name}" 函数体展开形状为 ${got}，与 computePortSpecs 形状 ${want} 不一致`,
          `${path}/${key}/${name}`,
          { origin: { blockId, port: name }, offset: { start: 0, end: headerEnd } },
        ));
      }
    }
  }
  return out;
}

export const elaborateBody: (
  flattened: FlattenedModel,
  registry: FunctionRegistry,
) => ShapedElaborateBodyResult = (flattened, registry) => {
  const constants = collectConstants(flattened);
  const tunableNames = (flattened.boundaries?.inputs ?? []).map((decl) => decl.name);
  const staticCtx: StaticContext = { constants, registry };

  const bodies: Record<string, ShapedFunctionBodyIR> = {};
  const opNodes: OpNode[] = [];
  const statements: IRStatement[] = [];
  const diagnostics: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const romConstants: Record<string, number[]> = {};
  const arrayParameters = collectArrayParameters(flattened);

  for (const node of computeNodes(flattened)) {
    const blockId = node.id;
    const params = node.params ?? {};
    const language = typeof params.language === 'string' ? params.language : undefined;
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
        inputs: [...legacyInputs, ...collectExpandedInputPorts(source.structured, legacyInputs)],
        outputs: legacyOutputs,
        tunableNames,
        registry,
      };
      parsed = normalizeStatements(source.structured, ctx);
    } else {
      // 文本函数定义：输入/输出端口由 def 参数与 return 值派生
      const ctx = {
        blockId,
        constants: parseConstants,
        inputs: [],
        tunableNames,
        registry,
        ...(arrayParameters !== undefined ? { parameters: arrayParameters } : {}),
      };
      parsed = parseBodyForLanguage(source.text ?? '', language, ctx);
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

    const prefixWarnings = source?.text !== undefined
      ? constPrefixWarnings(source.text, path, blockId)
      : [];
    diagnostics.push(...prefixWarnings);
    warnings.push(...prefixWarnings);

    // 数组方言：函数体展开端口形状 vs computePortSpecs 期望形状
    if (language !== undefined && ARRAY_LANGUAGES.has(language) && source?.text !== undefined) {
      const expected = expectedPortShapes(params, source, language, inputs, outputs);
      diagnostics.push(...portShapeDiagnostics(parsed, expected, path, blockId, source.text));
    }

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
      ...(parsed.inputShapes !== undefined ? { inputShapes: { ...parsed.inputShapes } } : {}),
      ...(parsed.outputShapes !== undefined ? { outputShapes: { ...parsed.outputShapes } } : {}),
      ...(parsed.romConstants !== undefined
        ? {
            romConstants: Object.fromEntries(
              Object.entries(parsed.romConstants).map(([name, values]) => [name, [...values]]),
            ),
          }
        : {}),
    };
    if (parsed.romConstants !== undefined) {
      for (const [name, values] of Object.entries(parsed.romConstants)) {
        if (!Object.prototype.hasOwnProperty.call(romConstants, name)) romConstants[name] = [...values];
      }
    }

    statements.push(...flow.unrolledStatements);
    opNodes.push(...emitOpNodes(flow.unrolledStatements, {
      blockId,
      period: DEFAULT_BODY_PERIOD,
      registry,
    }));
  }

  const ok = !diagnostics.some((d) => d.severity === 'error');
  const result: ShapedElaborateBodyResult = {
    ok,
    diagnostics,
    bodies,
    opNodes,
    statements,
    warnings,
    ...(Object.keys(romConstants).length > 0 ? { romConstants } : {}),
  };
  return result;
};

export default elaborateBody;

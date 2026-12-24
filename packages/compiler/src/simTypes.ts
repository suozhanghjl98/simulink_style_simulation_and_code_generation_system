/**
 * 整模型类型化仿真的计划级类型推定（纯函数）。
 *
 * 在 ComputePlan 构建完成（slot 复用、拓扑序已定）之后运行：
 *  - 沿计划顺序重放 slot 写入，为每个源 / 节点结果 / 汇 / 输出建立类型变量；
 *  - 锚点：UnitDelay.dtype（状态源与写回值）、Constant.dtype、边界 InputDecl/OutputDecl.dtype、
 *    Convert.to（结果锚定，输入自由）、TypeSpec.type（输入与结果两侧同型断言）；
 *  - 算子规则与组件代码生成共用 `operatorTypeRule`（字面量按上下文吸收，跨类型需 Convert）；
 *  - 迭代到不动点；仍为未定/未标注的类型统一取 float64（double），与旧模型行为一致；
 *  - 类型冲突 / 不支持 / 越界以 E_TYPE_* 诊断返回（error，阻断编译）。
 *
 * 计划级类型表（PlanTypes）附在 ComputePlan.types 上，解释器按类型执行运算与取值。
 */
import { makeDiagnostic } from '@ode/contracts';
import type {
  ComputePlan,
  DataType,
  Diagnostic,
  FlattenedModel,
  InputDecl,
  Operand,
  OutputDecl,
  PlanNode,
  ResolvedParameter,
  PlanNodeTypes,
  PlanTypes,
  Sink,
  Source,
} from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES } from '@ode/contracts';
import {
  isConcreteType,
  isFloatType,
  operatorTypeRule,
  resolveDefaultTypes,
  resolveDtypeChoice,
  untypedOf,
  valueFits,
  type DefaultTypes,
  type MaybeType,
} from './typeRules';

export interface SimTypeResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  types?: PlanTypes;
}

interface ValueState {
  type: MaybeType;
  literal?: number;
}

interface UnitDelayMeta {
  blockId: string;
  dtype?: DataType;
  rawX0: unknown;
}

interface ConstantMeta {
  blockId: string;
  value: number;
  dtype?: DataType;
}

interface FlatMeta {
  unitDelayByEndpoint: Map<string, UnitDelayMeta>;
  unitDelayById: Map<string, UnitDelayMeta>;
  constants: ConstantMeta[];
  convertTo: Map<string, DataType>;
  typeSpecType: Map<string, DataType>;
  inputDecls: InputDecl[];
  outputDecls: OutputDecl[];
  parameters: Map<string, ResolvedParameter>;
  /** 子模块局部参数实例化后的命名空间常量键 → 声明类型（严格类型锚点） */
  localParameterTypes: Map<string, DataType>;
}

function collectMeta(flat: FlattenedModel, defaults: DefaultTypes): FlatMeta {
  const validDtype = (raw: unknown): DataType | undefined => resolveDtypeChoice(raw, defaults);
  const unitDelayByEndpoint = new Map<string, UnitDelayMeta>();
  const unitDelayById = new Map<string, UnitDelayMeta>();
  const constants: ConstantMeta[] = [];
  const convertTo = new Map<string, DataType>();
  const typeSpecType = new Map<string, DataType>();
  const localParameterTypes = new Map<string, DataType>();
  for (const node of flat.nodes ?? []) {
    const params = (node.params ?? {}) as Record<string, unknown>;
    if (node.type === 'UnitDelay') {
      const meta: UnitDelayMeta = {
        blockId: node.id,
        ...(validDtype(params.dtype) !== undefined ? { dtype: validDtype(params.dtype) } : {}),
        rawX0: params.x0,
      };
      unitDelayById.set(node.id, meta);
      const ports = node.outputs && node.outputs.length > 0 ? node.outputs : ['y'];
      for (const port of ports) {
        unitDelayByEndpoint.set(`${node.id}:${port}`, meta);
        unitDelayByEndpoint.set(`${node.id}.${port}`, meta);
      }
    } else if (node.type === 'Constant') {
      const raw = params.value;
      const value = typeof raw === 'number' ? raw : Number(raw);
      constants.push({
        blockId: node.id,
        value: Number.isFinite(value) ? value : NaN,
        ...(validDtype(params.dtype) !== undefined ? { dtype: validDtype(params.dtype) } : {}),
      });
    } else if (node.type === 'Convert') {
      const to = validDtype(params.to);
      if (to !== undefined) convertTo.set(node.id, to);
    } else if (node.type === 'TypeSpec') {
      const type = validDtype(params.type);
      if (type !== undefined) typeSpecType.set(node.id, type);
    }
    if (node.type === 'Compute' && params.__localParamTypes && typeof params.__localParamTypes === 'object') {
      for (const [key, rawType] of Object.entries(params.__localParamTypes as Record<string, unknown>)) {
        const type = validDtype(rawType);
        if (type !== undefined) localParameterTypes.set(key, type);
      }
    }
  }
  return {
    unitDelayByEndpoint,
    unitDelayById,
    constants,
    convertTo,
    typeSpecType,
    inputDecls: [...(flat.boundaries?.inputs ?? [])],
    outputDecls: [...(flat.outputs ?? []), ...(flat.boundaries?.outputs ?? [])],
    parameters: new Map(Object.entries(flat.parameters ?? {})),
    localParameterTypes,
  };
}

const LITERAL_PREFIX = 'lit:';
const LEGACY_LITERAL_PREFIX = 'literal:';
const INPUT_PREFIXES = ['input:', '@input:', 'boundary:input:', 'in.', 'in:'];

function stripInputPrefix(raw: string): string | undefined {
  for (const prefix of INPUT_PREFIXES) {
    if (raw.startsWith(prefix)) return raw.slice(prefix.length);
  }
  return undefined;
}

/** 源 id/name 的外部输入名候选（与解释器 inputNames 口径一致） */
function inputNameCandidates(raw: string): string[] {
  const names = new Set<string>();
  if (raw !== '') names.add(raw);
  const stripped = stripInputPrefix(raw);
  if (stripped !== undefined && stripped !== '') names.add(stripped);
  return [...names];
}

/**
 * 对单个分区计划做类型推定：返回与 nodes/sources/sinks/outputs 对齐的类型表。
 * 不修改入参 plan。
 */
export function inferPlanTypes(
  plan: ComputePlan,
  flat: FlattenedModel,
  defaults: DefaultTypes = resolveDefaultTypes(undefined),
): SimTypeResult {
  const meta = collectMeta(flat, defaults);
  const validDtype = (raw: unknown): DataType | undefined => resolveDtypeChoice(raw, defaults);
  const diagnostics: Diagnostic[] = [];
  const seenDiagnostics = new Set<string>();

  const diag = (code: string, message: string, node?: PlanNode): void => {
    const origin = node !== undefined
      ? { ...(node.blockId !== undefined ? { blockId: node.blockId } : {}), nodeId: node.id }
      : undefined;
    const key = `${code}|${message}|${origin?.blockId ?? ''}|${origin?.nodeId ?? ''}`;
    if (seenDiagnostics.has(key)) return;
    seenDiagnostics.add(key);
    diagnostics.push(makeDiagnostic(code, message, '/semantic', origin !== undefined ? { origin } : {}));
  };

  /* ------------------------------ 类型变量与传播 ------------------------------ */

  const values: ValueState[] = [];
  let changed = false;
  const newValue = (init: ValueState): number => {
    values.push(init);
    return values.length - 1;
  };

  const whatOf = (node: PlanNode): string => (
    node.blockId !== undefined ? `Compute/块 ${node.blockId} 算子 ${node.op}` : `算子 ${node.op}`
  );

  const forceConcrete = (idx: number, target: DataType, node: PlanNode | undefined, what: string): void => {
    const value = values[idx]!;
    if (isConcreteType(value.type)) {
      if (value.type !== target) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
          `${what} 类型冲突：需要 ${target}，实际为 ${value.type}（跨类型需插入 Convert 块）`,
          node,
        );
      }
      return;
    }
    if (value.type === 'unknown') {
      value.type = target;
      changed = true;
      return;
    }
    if (value.type === 'untypedInt') {
      if (target === 'bool' && value.literal === undefined) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
          `${what}：整数表达式不能隐式适配为 bool（需使用 Convert 块）`,
          node,
        );
        return;
      }
      if (value.literal !== undefined && !valueFits(value.literal, target)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
          `${what}：字面量 ${String(value.literal)} 不能适配为 ${target}`,
          node,
        );
        return;
      }
      value.type = target;
      changed = true;
      return;
    }
    // untypedFloat
    if (!isFloatType(target)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what}：浮点字面量/表达式不能适配为整数类型 ${target}（需使用 Convert 块）`,
        node,
      );
      return;
    }
    if (value.literal !== undefined && !valueFits(value.literal, target)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what}：字面量 ${String(value.literal)} 超出 ${target} 可表示范围`,
        node,
      );
      return;
    }
    value.type = target;
    changed = true;
  };

  const promoteUntyped = (idx: number, next: 'untypedInt' | 'untypedFloat'): void => {
    const value = values[idx]!;
    if (value.type === 'unknown') {
      value.type = next;
      changed = true;
    } else if (value.type === 'untypedInt' && next === 'untypedFloat') {
      value.type = 'untypedFloat';
      changed = true;
    }
  };

  const applyType = (idx: number, maybe: MaybeType, node: PlanNode | undefined, what: string): void => {
    if (isConcreteType(maybe)) forceConcrete(idx, maybe, node, what);
    else if (maybe === 'untypedInt' || maybe === 'untypedFloat') promoteUntyped(idx, maybe);
  };

  const unifyGroup = (
    indices: readonly number[],
    hint: MaybeType,
    node: PlanNode | undefined,
    what: string,
  ): void => {
    const concrete = new Set<DataType>();
    for (const idx of indices) {
      const t = values[idx]!.type;
      if (isConcreteType(t)) concrete.add(t);
    }
    if (concrete.size > 1) {
      const list = [...concrete].sort().join(' 与 ');
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what} 的操作数类型不一致：${list}（跨类型需插入 Convert 块）`,
        node,
      );
      return;
    }
    if (concrete.size === 1) {
      const target = [...concrete][0]!;
      for (const idx of indices) forceConcrete(idx, target, node, what);
      return;
    }
    const wantsFloat = hint === 'untypedFloat' ||
      indices.some((idx) => values[idx]!.type === 'untypedFloat');
    const next = wantsFloat ? 'untypedFloat' : 'untypedInt';
    for (const idx of indices) promoteUntyped(idx, next);
  };

  /* ------------------------------ 重放计划建立变量 ------------------------------ */

  const slotValue: number[] = new Array<number>(Math.max(0, plan.slots ?? 0)).fill(-1);
  const readSlot = (slot: number): number => {
    if (slot >= 0 && slot < slotValue.length && slotValue[slot]! >= 0) return slotValue[slot]!;
    return newValue({ type: 'unknown' });
  };

  const sourceValues: number[] = new Array<number>(plan.sources.length);
  const sourceValueByInputName = new Map<string, number>();
  const sourceValueByStateBlock = new Map<string, number>();
  const sourceMetaByIndex: Array<{ src: Source; value: number }> = [];

  const writeSlot = (slot: number, value: number): void => {
    if (slot >= 0 && slot < slotValue.length) slotValue[slot] = value;
  };

  for (let i = 0; i < plan.sources.length; i += 1) {
    const src = plan.sources[i]!;
    let init: ValueState;
    if (src.kind === 'unitdelay-state') {
      const state = meta.unitDelayByEndpoint.get(src.id);
      init = state?.dtype !== undefined ? { type: state.dtype } : { type: 'unknown' };
    } else if (src.kind === 'integrator-state' || src.kind === 'zoh-latch') {
      init = { type: 'float64' };
    } else if (src.kind === 'input') {
      const candidates = new Set<string>([
        ...inputNameCandidates(src.id),
        ...(src.name !== undefined ? inputNameCandidates(src.name) : []),
      ]);
      const decl = meta.inputDecls.find((item) => candidates.has(item.name));
      const dtype = validDtype(decl?.dtype);
      init = { type: dtype ?? 'float64' };
    } else if (src.kind === 'constant') {
      const raw = Number(src.id);
      const value = Number.isFinite(raw) ? raw : 0;
      init = { type: untypedOf(value), literal: value };
    } else {
      init = { type: 'float64' };
    }
    const idx = newValue(init);
    sourceValues[i] = idx;
    sourceMetaByIndex.push({ src, value: idx });
    writeSlot(src.slot, idx);
    if (src.kind === 'input') {
      for (const name of inputNameCandidates(src.id)) sourceValueByInputName.set(name, idx);
      if (src.name !== undefined) for (const name of inputNameCandidates(src.name)) sourceValueByInputName.set(name, idx);
    }
    if (src.kind === 'unitdelay-state') {
      const state = meta.unitDelayByEndpoint.get(src.id);
      if (state !== undefined) sourceValueByStateBlock.set(state.blockId, idx);
    }
  }

  // Constant 块锚点：按数值匹配（Constant 在计划里内联为 kind:'constant' 源，源 id 为数值）
  for (const entry of sourceMetaByIndex) {
    if (entry.src.kind !== 'constant') continue;
    const value = values[entry.value]!.literal;
    if (value === undefined) continue;
    const matched = meta.constants.filter((c) => c.value === value && c.dtype !== undefined);
    if (matched.length === 0) continue;
    const dtypes = new Set(matched.map((c) => c.dtype!));
    if (dtypes.size === 1) {
      const dtype = [...dtypes][0]!;
      forceConcrete(entry.value, dtype, undefined, `Constant 块 ${matched[0]!.blockId}`);
    }
  }

  const tokenValues = new Map<string, number>();
  const literalValue = (value: number, type?: DataType): number =>
    newValue(type !== undefined ? { type, literal: value } : { type: untypedOf(value), literal: value });
  const unknownFloat64 = (): number => newValue({ type: 'float64' });

  const resolveOperand = (token: Operand): number => {
    if (typeof token === 'number') return readSlot(token);
    const raw = String(token);
    if (raw.startsWith(LITERAL_PREFIX) || raw.startsWith(LEGACY_LITERAL_PREFIX)) {
      const text = raw.startsWith(LITERAL_PREFIX) ? raw.slice(LITERAL_PREFIX.length) : raw.slice(LEGACY_LITERAL_PREFIX.length);
      const value = Number(text);
      return literalValue(Number.isFinite(value) ? value : 0);
    }
    if (raw.startsWith('const.') || raw.startsWith('constant:')) {
      const name = raw.startsWith('const.') ? raw.slice('const.'.length) : raw.slice('constant:'.length);
      const param = meta.parameters.get(name);
      if (param !== undefined) return literalValue(param.value, param.type);
      const localType = meta.localParameterTypes.get(name);
      if (localType !== undefined) {
        const localValue = plan.constants?.[name];
        return literalValue(typeof localValue === 'number' && Number.isFinite(localValue) ? localValue : 0, localType);
      }
      const value = plan.constants?.[name];
      return literalValue(typeof value === 'number' && Number.isFinite(value) ? value : 0);
    }
    if (Object.prototype.hasOwnProperty.call(plan.constants ?? {}, raw)) {
      const param = meta.parameters.get(raw);
      if (param !== undefined) return literalValue(param.value, param.type);
      const localType = meta.localParameterTypes.get(raw);
      if (localType !== undefined) {
        const localValue = (plan.constants as Record<string, number>)[raw]!;
        return literalValue(Number.isFinite(localValue) ? localValue : 0, localType);
      }
      const value = (plan.constants as Record<string, number>)[raw]!;
      return literalValue(Number.isFinite(value) ? value : 0);
    }
    const inputName = stripInputPrefix(raw);
    if (inputName !== undefined) {
      const hit = sourceValueByInputName.get(inputName);
      if (hit !== undefined) return hit;
      if (!tokenValues.has(raw)) tokenValues.set(raw, unknownFloat64());
      return tokenValues.get(raw)!;
    }
    const byName = sourceValueByInputName.get(raw);
    if (byName !== undefined) return byName;
    if (!tokenValues.has(raw)) tokenValues.set(raw, unknownFloat64());
    return tokenValues.get(raw)!;
  };

  const nodeValue: number[] = new Array<number>(plan.nodes.length);
  const nodeOperands: number[][] = new Array<number[]>(plan.nodes.length);
  for (let i = 0; i < plan.nodes.length; i += 1) {
    const node = plan.nodes[i]!;
    const operands = (node.in ?? []).map(resolveOperand);
    nodeOperands[i] = operands;
    const value = newValue({ type: 'unknown' });
    nodeValue[i] = value;
    writeSlot(node.out, value);
  }

  /* ------------------------------ 汇 / 输出 / 状态锚点 ------------------------------ */

  const sinkValues: number[] = new Array<number>(plan.sinks.length);
  const statePairs: Array<{ source: number; sink: number; blockId?: string }> = [];
  for (let i = 0; i < plan.sinks.length; i += 1) {
    const sink: Sink = plan.sinks[i]!;
    const value = readSlot(sink.slot);
    sinkValues[i] = value;
    if (sink.kind !== 'unitdelay') continue;
    const state = sink.blockId !== undefined ? meta.unitDelayById.get(sink.blockId) : undefined;
    if (state?.dtype !== undefined) {
      forceConcrete(value, state.dtype, undefined, `UnitDelay 块 ${state.blockId} 写回值`);
      const rawX0 = state.rawX0;
      const x0 = rawX0 === undefined ? 0 : typeof rawX0 === 'number' ? rawX0 : Number(rawX0);
      if (!Number.isFinite(x0) || !valueFits(x0, state.dtype)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
          `UnitDelay 块 ${state.blockId} 的初值 x0=${String(rawX0)} 不能表示为 ${state.dtype}`,
        );
      }
    } else if (state !== undefined) {
      const source = sourceValueByStateBlock.get(state.blockId);
      if (source !== undefined) statePairs.push({ source, sink: value, blockId: state.blockId });
    }
  }

  const outputValues: number[] = new Array<number>(plan.outputs.length);
  for (let i = 0; i < plan.outputs.length; i += 1) {
    const output = plan.outputs[i]!;
    const value = readSlot(output.slot);
    outputValues[i] = value;
    const decl = meta.outputDecls.find((item) => item.name === output.name);
    const dtype = validDtype(decl?.dtype);
    if (dtype !== undefined) forceConcrete(value, dtype, undefined, `输出 ${output.name}`);
  }

  // Constant 块字面量范围检查（与组件代码生成一致）
  for (const constant of meta.constants) {
    if (constant.dtype === undefined) continue;
    if (!Number.isFinite(constant.value) || !valueFits(constant.value, constant.dtype)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
        `Constant 块 ${constant.blockId} 的值 ${String(constant.value)} 不能表示为 ${constant.dtype}`,
      );
    }
  }

  /* ------------------------------ 不动点迭代 ------------------------------ */

  const MAX_ITERATIONS = 64;
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    changed = false;
    for (let i = 0; i < plan.nodes.length; i += 1) {
      const node = plan.nodes[i]!;
      if (node.kind !== undefined && node.kind !== 'op') continue; // 流程语句节点：结果自由（默认 double）
      const blk = node.blockId;
      const convertTo = blk !== undefined ? meta.convertTo.get(blk) : undefined;
      if (convertTo !== undefined) {
        forceConcrete(nodeValue[i]!, convertTo, node, `Convert 块 ${blk}`);
        continue;
      }
      const typeSpec = blk !== undefined ? meta.typeSpecType.get(blk) : undefined;
      if (typeSpec !== undefined) {
        forceConcrete(nodeValue[i]!, typeSpec, node, `TypeSpec 块 ${blk} 输出`);
        const operand = nodeOperands[i]![0];
        if (operand !== undefined) forceConcrete(operand, typeSpec, node, `TypeSpec 块 ${blk} 输入`);
        continue;
      }
      const args = nodeOperands[i]!.map((idx) => {
        const value = values[idx]!;
        return { type: value.type, ...(value.literal !== undefined ? { literal: value.literal } : {}) };
      });
      const rule = operatorTypeRule(node.op, args);
      if (rule === undefined) continue;
      if (rule.error !== undefined) {
        const code = rule.error.kind === 'conflict'
          ? EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT
          : rule.error.kind === 'unsupported'
            ? EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNSUPPORTED
            : EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNRESOLVED;
        diag(code, `${whatOf(node)}：${rule.error.message}`, node);
        continue;
      }
      applyType(nodeValue[i]!, rule.type, node, whatOf(node));
      if (rule.unified !== undefined) {
        const includeResult = rule.unified.type === rule.type;
        const group: number[] = [];
        if (includeResult) group.push(nodeValue[i]!);
        for (const index of rule.unified.indices) {
          const operand = nodeOperands[i]![index];
          if (operand !== undefined) group.push(operand);
        }
        if (group.length > 0) unifyGroup(group, rule.unified.type, node, whatOf(node));
      }
    }
    // 无 dtype 的 1/z：状态输出与写回值同型（状态变量类型由上下文推定）
    for (const pair of statePairs) {
      const a = values[pair.source]!;
      const b = values[pair.sink]!;
      const what = pair.blockId !== undefined ? `UnitDelay 块 ${pair.blockId} 状态` : 'UnitDelay 状态';
      if (isConcreteType(a.type) && isConcreteType(b.type)) {
        if (a.type !== b.type) {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
            `${what} 类型冲突：状态输出 ${a.type} 与写回值 ${b.type} 不一致（跨类型需插入 Convert 块）`,
          );
        }
      } else if (isConcreteType(a.type)) {
        forceConcrete(pair.sink, a.type, undefined, what);
      } else if (isConcreteType(b.type)) {
        forceConcrete(pair.source, b.type, undefined, what);
      } else if (a.type === 'untypedFloat' || b.type === 'untypedFloat') {
        promoteUntyped(pair.source, 'untypedFloat');
        promoteUntyped(pair.sink, 'untypedFloat');
      } else if (a.type === 'untypedInt' || b.type === 'untypedInt') {
        promoteUntyped(pair.source, 'untypedInt');
        promoteUntyped(pair.sink, 'untypedInt');
      }
    }
    if (!changed) break;
  }

  /* ------------------------------ 收尾：未定类型取 float64 ------------------------------ */

  const finalType = (idx: number): DataType => {
    const type = values[idx]!.type;
    return isConcreteType(type) ? type : 'float64';
  };

  const nodeTypes: Array<PlanNodeTypes | undefined> = plan.nodes.map((_node, i) => ({
    out: finalType(nodeValue[i]!),
    in: nodeOperands[i]!.map(finalType),
  }));
  const sourceTypes: DataType[] = new Array<DataType>(Math.max(plan.slots ?? 0, 0)).fill('float64');
  for (const entry of sourceMetaByIndex) {
    if (entry.src.slot >= 0 && entry.src.slot < sourceTypes.length) {
      sourceTypes[entry.src.slot] = finalType(entry.value);
    }
  }
  const types: PlanTypes = {
    nodes: nodeTypes,
    sources: sourceTypes,
    sinks: sinkValues.map(finalType),
    outputs: outputValues.map(finalType),
  };
  return {
    ok: !diagnostics.some((d) => d.severity === 'error'),
    diagnostics,
    types,
  };
}

/** 扁平化模型中是否存在类型锚点（dtype / Convert / TypeSpec）；无锚点的旧模型走原 double 路径 */
export function hasTypedAnchors(flat: FlattenedModel): boolean {
  if (flat.parameters !== undefined && Object.keys(flat.parameters).length > 0) return true;
  for (const node of flat.nodes ?? []) {
    const params = (node.params ?? {}) as Record<string, unknown>;
    if (node.type === 'Convert' || node.type === 'TypeSpec') return true;
    if (params.dtype !== undefined) return true;
    if (
      params.__localParamTypes &&
      typeof params.__localParamTypes === 'object' &&
      Object.keys(params.__localParamTypes as Record<string, unknown>).length > 0
    ) {
      return true;
    }
  }
  for (const decl of flat.boundaries?.inputs ?? []) if (decl.dtype !== undefined) return true;
  for (const decl of flat.outputs ?? []) if (decl.dtype !== undefined) return true;
  for (const decl of flat.boundaries?.outputs ?? []) if (decl.dtype !== undefined) return true;
  return false;
}

export default inferPlanTypes;

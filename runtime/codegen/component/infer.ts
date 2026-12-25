/**
 * 组件代码生成的静态类型推定：
 *  - 每个信号网一个类型量；状态块 dtype、Inport dtype、Convert.to、
 *    TypeSpec.type 为锚点；Outport 不声明 dtype（输出类型由上游驱动信号推断）；
 *    Constant 无 dtype 时为“未定字面量”，可由上下文约束或有缺省类型回退；
 *  - Compute 块内按表达式树做双向类型检查：操作数同型，字面量可被目标类型吸收；
 *    跨块不做隐式转换，只有 Convert 块能改变类型；
 *  - 迭代到不动点后给出每个信号的确定类型、每个 Compute 的表达式类型标注与诊断。
 * 纯函数：不修改输入 graph；诊断按块/路径确定性排序。
 */
import type {
  DataType,
  Diagnostic,
  FunctionRegistry,
  IRExpr,
  IRStatement,
  ResolvedParameter,
} from '../../../packages/contracts/src/index';
import { EXTENDED_DIAGNOSTIC_CODES, makeDiagnostic } from '../../../packages/contracts/src/index';
import {
  functionRegistry as defaultFunctionRegistry,
} from '../../../packages/blockspecs/src/index';
import {
  resolveBinaryOperatorId,
  resolveUnaryOperatorId,
} from '../../../packages/compiler/src/body/operators';
import { constantSourceOf, type ComponentBlock, type ComponentGraph } from './extract';
import {
  type DefaultTypes,
  isFloatType,
  isIntType,
  valueFits,
} from './types';
import {
  isConcreteType as isConcrete,
  operatorTypeRule,
  resolveDtypeChoice,
  untypedOf,
  type MaybeType,
} from '../../../packages/compiler/src/typeRules';

export type { MaybeType };

interface TypeInfo {
  type: MaybeType;
  literal?: number;
}

interface MaybeResult extends TypeInfo {
  unified?: { type: MaybeType; indices: number[] };
  free?: number[];
  error?: { kind: 'conflict' | 'unsupported' | 'unresolved'; message: string };
}

export interface ComputeInfo {
  blockId: string;
  inputTypes: Record<string, DataType>;
  outputTypes: Record<string, DataType>;
  localTypes: Record<string, DataType>;
  loopIndexTypes: Record<string, DataType>;
  exprTypes: Map<IRExpr, DataType>;
}

export interface InferenceResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  /** 模块内所有信号的最终 C 标量类型（含输入/状态/中间信号） */
  signalTypes: Map<string, DataType>;
  stateTypes: Record<string, DataType>;
  convertInputTypes: Record<string, DataType>;
  inputTypes: Record<string, DataType>;
  outputTypes: Record<string, DataType>;
  compute: Record<string, ComputeInfo>;
  /** Signal Write 定义的变量名 → 变量数据类型（写端 dtype 锚点） */
  storeTypes: Record<string, DataType>;
  /** 守卫实例 ID → 使能信号解析类型（bool / 标量数值） */
  enableTypes?: Record<string, DataType>;
  /** `${instanceId}:${outportName}` → guard 输出信号类型 */
  guardOutputTypes?: Record<string, DataType>;
}

export interface InferOptions {
  defaults: DefaultTypes;
  registry?: FunctionRegistry;
}

/** §3.0：v1 仅支持标量使能信号（bool 或标量数值） */
function isConcreteTypeForEnable(type: DataType): boolean {
  return type === 'bool' || isIntType(type) || isFloatType(type);
}

function sameInfo(a: TypeInfo | undefined, b: TypeInfo | undefined): boolean {
  if (!a || !b) return a === b;
  return a.type === b.type && a.literal === b.literal;
}

interface Env {
  inputs: Record<string, TypeInfo>;
  locals: Map<string, TypeInfo>;
  loops: Map<string, DataType>;
}

interface BlockCtx {
  block: ComponentBlock;
  constants: Record<string, number>;
  parameters: Readonly<Record<string, ResolvedParameter>>;
  localParameterTypes: Readonly<Record<string, DataType>>;
  defaults: DefaultTypes;
  registry: FunctionRegistry;
}

function opArity(ctx: BlockCtx, op: string): number | undefined {
  const spec = ctx.registry.get(op);
  if (!spec) return undefined;
  return spec.signature.arity;
}

function maybeOf(expr: IRExpr, env: Env, ctx: BlockCtx): MaybeResult {
  switch (expr.kind) {
    case 'literal': {
      if (!Number.isFinite(expr.value)) {
        return { type: 'untypedInt', error: { kind: 'unsupported', message: '非法字面量' } };
      }
      return { type: untypedOf(expr.value), literal: expr.value };
    }
    case 'constant': {
      const value = ctx.constants[expr.name];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return {
          type: 'unknown',
          error: { kind: 'unresolved', message: `编译器常量 const.${expr.name} 不存在或非有限数值` },
        };
      }
      const param = ctx.parameters[expr.name];
      if (param) return { type: param.type, literal: value };
      const localType = ctx.localParameterTypes[expr.name];
      if (localType) return { type: localType, literal: value };
      return { type: untypedOf(value), literal: value };
    }
    case 'input': {
      const info = env.inputs[expr.port];
      if (!info) {
        return { type: 'unknown', error: { kind: 'unresolved', message: `未知输入端口 ${expr.port}` } };
      }
      return { ...info };
    }
    case 'local': {
      const loop = env.loops.get(expr.name);
      if (loop) return { type: loop };
      const info = env.locals.get(expr.name);
      if (!info) {
        return { type: 'unknown', error: { kind: 'unresolved', message: `局部变量 ${expr.name} 未赋值即使用` } };
      }
      return { ...info };
    }
    case 'unary':
    case 'binary':
    case 'call': {
      let op: string | undefined;
      let args: IRExpr[];
      if (expr.kind === 'unary') {
        op = resolveUnaryOperatorId(expr.op, ctx.registry);
        args = [expr.arg];
      } else if (expr.kind === 'binary') {
        op = resolveBinaryOperatorId(expr.op, ctx.registry);
        args = [expr.left, expr.right];
      } else {
        op = ctx.registry.has(expr.op) ? expr.op : undefined;
        args = expr.args;
      }
      if (!op) {
        return {
          type: 'unknown',
          error: {
            kind: 'unsupported',
            message: `${expr.kind === 'call' ? '未注册算子' : '未知运算符'} ${String(op ?? expr.op)}`,
          },
        };
      }
      const arity = opArity(ctx, op);
      if (arity === undefined) {
        return {
          type: 'unknown',
          error: { kind: 'unsupported', message: `算子 ${op} 未注册` },
        };
      }
      if (args.length !== arity) {
        return {
          type: 'unknown',
          error: { kind: 'unsupported', message: `算子 ${op} 需要 ${arity} 个参数，实际 ${args.length} 个` },
        };
      }
      const argResults = args.map((arg) => maybeOf(arg, env, ctx));
      const firstError = argResults.find((result) => result.error);
      if (firstError) return firstError;
      const rule = operatorTypeRule(op, argResults);
      if (!rule) {
        return {
          type: 'unknown',
          error: { kind: 'unsupported', message: `算子 ${op} 暂无类型规则` },
        };
      }
      return rule;
    }
  }
}

interface ResolveOutcome {
  type: DataType;
  error?: string;
  fallback: boolean;
}

function resolveMaybe(
  info: TypeInfo,
  expected: DataType | undefined,
  defaults: DefaultTypes,
): ResolveOutcome {
  const { type, literal } = info;
  if (isConcrete(type)) {
    if (expected !== undefined && expected !== type) {
      return {
        type: expected,
        fallback: true,
        error: `类型冲突：需要 ${expected}，实际为 ${type}`,
      };
    }
    return { type, fallback: false };
  }
  if (type === 'unknown') {
    const fallback = expected ?? defaults.float;
    return { type: fallback, fallback: true, error: '无法确定信号/表达式类型' };
  }
  if (type === 'untypedInt') {
    if (expected !== undefined) {
      if (literal !== undefined && !valueFits(literal, expected)) {
        return {
          type: expected,
          fallback: true,
          error: `字面量 ${String(literal)} 不能表示为 ${expected}`,
        };
      }
      if (expected === 'bool' && literal === undefined) {
        return {
          type: expected,
          fallback: true,
          error: '整数表达式不能隐式适配为 bool（需使用 Convert 块）',
        };
      }
      return { type: expected, fallback: false };
    }
    return {
      type: literal !== undefined && !Number.isInteger(literal) ? defaults.float : defaults.int,
      fallback: false,
    };
  }
  // untypedFloat
  if (expected !== undefined) {
    if (!isFloatType(expected)) {
      return {
        type: expected,
        fallback: true,
        error: `浮点字面量/表达式不能适配为 ${expected}（需使用 Convert 块）`,
      };
    }
    if (literal !== undefined && !valueFits(literal, expected)) {
      return {
        type: expected,
        fallback: true,
        error: `字面量 ${String(literal)} 超出 ${expected} 可表示范围`,
      };
    }
    return { type: expected, fallback: false };
  }
  return { type: defaults.float, fallback: false };
}

export interface AnalyzeResult {
  ok: boolean;
  outputs: Record<string, TypeInfo>;
  info?: ComputeInfo;
  diagnostics: Diagnostic[];
}

interface AnalyzeState {
  diagnostics: Diagnostic[];
  exprTypes: Map<IRExpr, DataType>;
  localTypes: Map<string, DataType>;
  loopIndexTypes: Map<string, DataType>;
  outputTypes: Record<string, DataType>;
  inputResolved: Record<string, DataType>;
  inputConflict: Record<string, boolean>;
}

/**
 * 分析单个 Compute 块。
 * `report=false` 时用于类型迭代传播（不产生诊断，未定类型保留或回退）；
 * `report=true` 时产出最终诊断与完整标注。
 */
function analyzeCompute(
  ctx: BlockCtx,
  inputInfos: Record<string, TypeInfo>,
  expectedOutputs: Record<string, DataType | undefined>,
  report: boolean,
): AnalyzeResult {
  const state: AnalyzeState = {
    diagnostics: [],
    exprTypes: new Map(),
    localTypes: new Map(),
    loopIndexTypes: new Map(),
    outputTypes: {},
    inputResolved: {},
    inputConflict: {},
  };
  const env: Env = {
    inputs: { ...inputInfos },
    locals: new Map(),
    loops: new Map(),
  };
  let failed = false;

  const emit = (kind: 'conflict' | 'unsupported' | 'unresolved', message: string, blockId: string): void => {
    if (!report) return;
    failed = true;
    const code =
      kind === 'conflict'
        ? EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT
        : kind === 'unsupported'
          ? EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNSUPPORTED
          : EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNRESOLVED;
    state.diagnostics.push(
      makeDiagnostic(code, `Compute 块 ${blockId}：${message}`, `${ctx.block.path}/params/body`, {
        origin: { blockId },
      }),
    );
  };

  const annotate = (expr: IRExpr, expected: DataType | undefined): DataType => {
    const maybe = maybeOf(expr, env, ctx);
    if (maybe.error) emit(maybe.error.kind, maybe.error.message, ctx.block.id);
    const resolved = resolveMaybe(maybe, expected, ctx.defaults);
    if (resolved.error) emit('conflict', resolved.error, ctx.block.id);
    const type = resolved.type;
    state.exprTypes.set(expr, type);
    if (expr.kind === 'input') {
      const prev = state.inputResolved[expr.port];
      if (prev !== undefined && prev !== type) {
        state.inputConflict[expr.port] = true;
        emit('conflict', `输入端口 ${expr.port} 在函数体内被用于不同类型：${prev} 与 ${type}`, ctx.block.id);
      } else {
        state.inputResolved[expr.port] = type;
      }
      return type;
    }
    if (expr.kind === 'local') {
      if (env.loops.has(expr.name)) return type;
      const prev = env.locals.get(expr.name);
      if (prev && !isConcrete(prev.type)) {
        const resolvedLocal = resolveMaybe({ ...prev, type: prev.type }, type, ctx.defaults);
        env.locals.set(expr.name, { type: resolvedLocal.type, literal: prev.literal });
      }
      return type;
    }
    if (expr.kind === 'literal' || expr.kind === 'constant') return type;
    // 运算节点：按统一操作数类型向子节点传播期望类型
    const childMaybe = maybeOf(expr, env, ctx);
    let children: IRExpr[];
    if (expr.kind === 'unary') children = [expr.arg];
    else if (expr.kind === 'binary') children = [expr.left, expr.right];
    else children = expr.args;
    const unified = childMaybe.unified;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      let childExpected: DataType | undefined;
      if (unified && unified.indices.includes(i)) {
        if (isConcrete(unified.type)) {
          childExpected = unified.type;
        } else if (childMaybe.type === unified.type) {
          childExpected = type;
        } else {
          childExpected = resolveMaybe({ type: unified.type }, undefined, ctx.defaults).type;
        }
      } else if (childMaybe.free && childMaybe.free.includes(i)) {
        childExpected = undefined;
      } else {
        childExpected = type;
      }
      annotate(child, childExpected);
    }
    return type;
  };

  const walk = (statements: readonly IRStatement[]): void => {
    for (const st of statements) {
      switch (st.kind) {
        case 'local_assign': {
          const existing = env.locals.get(st.name);
          const maybe = maybeOf(st.expr, env, ctx);
          // 已确定类型的局部变量保持原类型并检查兼容；未定的由表达式确定
          const expectedLocal = existing && isConcrete(existing.type) ? existing.type : undefined;
          const type = annotate(st.expr, expectedLocal);
          if (existing && isConcrete(existing.type) && existing.type !== type) {
            emit('conflict', `局部变量 ${st.name} 类型不一致：${existing.type} 与 ${type}`, ctx.block.id);
          }
          env.locals.set(st.name, { type, ...(maybe.literal !== undefined ? { literal: maybe.literal } : {}) });
          state.localTypes.set(st.name, type);
          break;
        }
        case 'expr':
          annotate(st.expr, undefined);
          break;
        case 'return': {
          if (st.values.length !== ctx.block.outputPorts.length) {
            emit(
              'unresolved',
              `return 值个数 ${st.values.length} 与输出端口数 ${ctx.block.outputPorts.length} 不一致`,
              ctx.block.id,
            );
          }
          st.values.forEach((value, index) => {
            const port = ctx.block.outputPorts[index];
            if (port === undefined) return;
            const type = annotate(value, expectedOutputs[port]);
            const prev = state.outputTypes[port];
            if (prev !== undefined && prev !== type) {
              emit('conflict', `输出端口 ${port} 的类型在多个 return 中不一致：${prev} 与 ${type}`, ctx.block.id);
            } else if (prev === undefined) {
              state.outputTypes[port] = type;
            }
          });
          break;
        }
        case 'if_else': {
          annotate(st.condition, undefined);
          walk(st.then);
          walk(st.else);
          break;
        }
        case 'for_loop': {
          const boundType = annotate(st.bound, undefined);
          if (isFloatType(boundType) || boundType === 'bool') {
            emit('conflict', `for 循环上界必须为整数类型，实际 ${boundType}`, ctx.block.id);
          }
          env.loops.set(st.index, 'int32');
          state.loopIndexTypes.set(st.index, 'int32');
          walk(st.body);
          break;
        }
      }
    }
  };

  for (const port of ctx.block.outputPorts) state.outputTypes[port] = undefined as unknown as DataType;
  walk(ctx.block.statements ?? []);

  // 输出端口必须有确定类型
  for (const port of ctx.block.outputPorts) {
    if (state.outputTypes[port] === undefined) {
      if (report) {
        emit('unresolved', `输出端口 ${port} 没有确定的类型（缺少 return 或无法推定）`, ctx.block.id);
      }
      state.outputTypes[port] = expectedOutputs[port] ?? ctx.defaults.float;
    }
  }
  for (const port of ctx.block.inputPorts) {
    if (state.inputResolved[port] === undefined) {
      state.inputResolved[port] = resolveMaybe(inputInfos[port] ?? { type: 'unknown' }, undefined, ctx.defaults).type;
    }
  }
  const outputs: Record<string, TypeInfo> = {};
  for (const port of ctx.block.outputPorts) outputs[port] = { type: state.outputTypes[port] };
  const info: ComputeInfo | undefined = report
    ? {
        blockId: ctx.block.id,
        inputTypes: { ...state.inputResolved },
        outputTypes: { ...state.outputTypes },
        localTypes: Object.fromEntries(state.localTypes),
        loopIndexTypes: Object.fromEntries(state.loopIndexTypes),
        exprTypes: state.exprTypes,
      }
    : undefined;
  return { ok: !failed, outputs, info, diagnostics: state.diagnostics };
}

function getRawParamDtype(params: Record<string, unknown>, key = 'dtype'): unknown {
  return params[key];
}

/** 主入口：对提取后的组件图做类型推定与校验 */
export function inferComponentTypes(graph: ComponentGraph, options: InferOptions): InferenceResult {
  const registry = options.registry ?? defaultFunctionRegistry;
  const defaults = options.defaults;
  const diagnostics: Diagnostic[] = [];
  const blocks = [...graph.blocks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const diag = (code: string, message: string, path: string, blockId?: string): void => {
    diagnostics.push(makeDiagnostic(code, message, path, blockId ? { origin: { blockId } } : {}));
  };

  // 1) 读取声明类型（锚点）；缺失/非法 dtype 报错
  const declared: Record<string, DataType | undefined> = {};
  const stateTypes: Record<string, DataType> = {};
  const convertTargets: Record<string, DataType> = {};
  const typeSpecTargets: Record<string, DataType> = {};
  const constantDtypes: Record<string, DataType | undefined> = {};
  const constantValues: Record<string, number> = {};
  const storeTypes: Record<string, DataType> = {};
  const parameters = graph.parameters ?? {};
  /** 输入为纯常值源的 Signal Write：常值仅作初值（init 一次），不约束信号类型 */
  const constantWriteIds = new Set<string>();
  for (const block of blocks) {
    if (block.type === 'SignalWrite' && constantSourceOf(block, blocks)) constantWriteIds.add(block.id);
  }

  const readDtype = (
    raw: unknown,
    required: boolean,
    path: string,
    blockId: string,
    what: string,
  ): DataType | undefined => {
    if (raw === undefined) {
      if (required) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_MISSING,
          `${what} 缺少必填数据类型 params.dtype`,
          path,
          blockId,
        );
      }
      return undefined;
    }
    const resolved = resolveDtypeChoice(raw, defaults);
    if (resolved === undefined) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNSUPPORTED,
        `${what} 的 params.dtype 非法：${String(raw)}`,
        path,
        blockId,
      );
      return undefined;
    }
    return resolved;
  };

  for (const block of blocks) {
    if (block.type === 'UnitDelay') {
      const dtype = readDtype(
        getRawParamDtype(block.params),
        true,
        `${block.path}/params/dtype`,
        block.id,
        `UnitDelay 块 ${block.id}`,
      );
      declared[block.id] = dtype;
      if (dtype) stateTypes[block.id] = dtype;
    } else if (block.type === 'Convert') {
      const to = readDtype(
        getRawParamDtype(block.params, 'to'),
        true,
        `${block.path}/params/to`,
        block.id,
        `Convert 块 ${block.id} 的目标类型 to`,
      );
      if (to) convertTargets[block.id] = to;
      declared[block.id] = to;
    } else if (block.type === 'TypeSpec') {
      const type = readDtype(
        getRawParamDtype(block.params, 'type'),
        true,
        `${block.path}/params/type`,
        block.id,
        `TypeSpec 块 ${block.id} 的指定类型 type`,
      );
      if (type) typeSpecTargets[block.id] = type;
      declared[block.id] = type;
    } else if (block.type === 'Constant') {
      const dtype = readDtype(
        getRawParamDtype(block.params),
        false,
        `${block.path}/params/dtype`,
        block.id,
        `Constant 块 ${block.id}`,
      );
      const rawValue = block.params.value;
      const value = typeof rawValue === 'number' ? rawValue : Number(rawValue);
      if (!Number.isFinite(value)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
          `Constant 块 ${block.id} 的值必须为有限数值：${String(rawValue)}`,
          `${block.path}/params/value`,
          block.id,
        );
        constantValues[block.id] = 0;
      } else {
        constantValues[block.id] = value;
      }
      if (dtype && !valueFits(constantValues[block.id]!, dtype)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
          `Constant 块 ${block.id} 的值 ${constantValues[block.id]} 超出 ${dtype} 范围`,
          `${block.path}/params/value`,
          block.id,
        );
      }
      constantDtypes[block.id] = dtype;
    } else if (block.type === 'SignalWrite') {
      const name = typeof block.params.name === 'string' ? block.params.name.trim() : '';
      const dtype = readDtype(
        getRawParamDtype(block.params),
        true,
        `${block.path}/params/dtype`,
        block.id,
        `Signal Write 块 ${block.id}`,
      );
      if (dtype && name) storeTypes[name] = dtype;
      declared[block.id] = dtype;
    }
  }

  // 输入/输出端口数据类型
  const inputTypes: Record<string, DataType> = {};
  for (const input of graph.inputs) {
    const dtype = readDtype(
      input.rawDtype,
      true,
      `${input.path}/params/dtype`,
      input.blockId,
      `Inport ${input.name}`,
    );
    if (dtype) inputTypes[input.name] = dtype;
  }
  // Outport 不声明 dtype：输出类型在收尾阶段取上游驱动信号类型
  const outputTypes: Record<string, DataType> = {};
  const labelTypes: { signal: string; dtype?: DataType; path: string; blockId: string; name: string }[] = [];
  for (const label of graph.labelConstraints) {
    // 嵌套 Outport 类型同样由上游推断，不作为类型约束
    if (label.kind === 'Outport') continue;
    const dtype = readDtype(
      label.rawDtype,
      true,
      `${label.path}/params/dtype`,
      label.blockId,
      `嵌套接口标签 ${label.name}（${label.kind}）`,
    );
    labelTypes.push({ signal: label.signal, dtype, path: label.path, blockId: label.blockId, name: label.name });
  }

  // 2) 信号类型信息（表达式层）
  const signalInfo = new Map<string, TypeInfo>();
  const setSignal = (signal: string, info: TypeInfo): boolean => {
    const prev = signalInfo.get(signal);
    if (sameInfo(prev, info)) return false;
    signalInfo.set(signal, info);
    return true;
  };
  for (const input of graph.inputs) {
    if (inputTypes[input.name]) setSignal(`in:${input.name}`, { type: inputTypes[input.name]! });
  }
  const computeOutputsMaybe = new Map<string, Record<string, TypeInfo>>();
  const infoOf = (signal: string): TypeInfo => {
    const existing = signalInfo.get(signal);
    if (existing) return existing;
    if (signal.startsWith('store:')) {
      const dtype = storeTypes[signal.slice('store:'.length)];
      if (dtype) return { type: dtype };
      return { type: 'untypedInt', literal: 0 };
    }
    if (signal.startsWith('in:')) return { type: 'unknown' };
    const sep = signal.lastIndexOf(':');
    const blockId = signal.slice(0, sep);
    const port = signal.slice(sep + 1);
    const block = blockById.get(blockId);
    if (!block) return { type: 'unknown' };
    if (block.type === 'UnitDelay') {
      const dtype = declared[block.id];
      return dtype ? { type: dtype } : { type: 'unknown' };
    }
    if (block.type === 'Constant') {
      const dtype = constantDtypes[block.id];
      if (dtype) return { type: dtype };
      const value = constantValues[block.id] ?? 0;
      return { type: untypedOf(value), literal: value };
    }
    if (block.type === 'Convert') {
      const to = convertTargets[block.id];
      return to ? { type: to } : { type: 'unknown' };
    }
    if (block.type === 'TypeSpec') {
      const type = typeSpecTargets[block.id];
      return type ? { type } : { type: 'unknown' };
    }
    if (block.type === 'Compute') {
      return computeOutputsMaybe.get(block.id)?.[port] ?? { type: 'unknown' };
    }
    return { type: 'unknown' };
  };

  // 3) 前向传播（Compute 输出按表达式可能类型迭代到不动点）
  const blockCtx = new Map<string, BlockCtx>();
  for (const block of blocks) {
    blockCtx.set(block.id, {
      block,
      constants: graph.constants,
      parameters,
      localParameterTypes: graph.localParameterTypes ?? {},
      defaults,
      registry,
    });
  }
  const computeBlocks = blocks.filter((b) => b.type === 'Compute');
  for (let iter = 0; iter < 100; iter += 1) {
    let changed = false;
    for (const block of computeBlocks) {
      const inputs: Record<string, TypeInfo> = {};
      for (const port of block.inputPorts) {
        const signal = block.inputs[port];
        inputs[port] = signal ? infoOf(signal) : { type: 'unknown' };
      }
      const expected: Record<string, DataType | undefined> = {};
      const result = analyzeCompute(blockCtx.get(block.id)!, inputs, expected, false);
      const prev = computeOutputsMaybe.get(block.id) ?? {};
      const next: Record<string, TypeInfo> = {};
      for (const port of block.outputPorts) next[port] = result.outputs[port] ?? { type: 'unknown' };
      if (JSON.stringify(prev) !== JSON.stringify(next)) changed = true;
      computeOutputsMaybe.set(block.id, next);
    }
    if (!changed) break;
  }

  // 4) 输出期望：下游对 Compute 输出的直接类型约束
  const requirements = new Map<string, { dtype: DataType; blockId: string; path: string; what: string }[]>();
  const addRequirement = (
    signal: string,
    dtype: DataType | undefined,
    blockId: string,
    path: string,
    what: string,
  ): void => {
    if (!dtype) return;
    const list = requirements.get(signal) ?? [];
    list.push({ dtype, blockId, path, what });
    requirements.set(signal, list);
  };
  for (const block of blocks) {
    if (block.type === 'UnitDelay') {
      const dtype = declared[block.id];
      const signal = block.inputs.u;
      if (signal) addRequirement(signal, dtype, block.id, `${block.path}/params/dtype`, `UnitDelay ${block.id} 输入`);
    } else if (block.type === 'TypeSpec') {
      const type = typeSpecTargets[block.id];
      const signal = block.inputs.u;
      if (signal) addRequirement(signal, type, block.id, `${block.path}/params/type`, `TypeSpec ${block.id} 输入`);
    } else if (block.type === 'SignalWrite') {
      if (constantWriteIds.has(block.id)) continue;
      const name = typeof block.params.name === 'string' ? block.params.name.trim() : '';
      const dtype = storeTypes[name];
      const signal = block.inputs.u;
      if (signal && dtype) {
        addRequirement(signal, dtype, block.id, `${block.path}/params/dtype`, `Signal Write ${block.id} 输入`);
      }
    }
  }
  for (const label of labelTypes) {
    addRequirement(label.signal, label.dtype, label.blockId, `${label.path}/params/dtype`, `标签 ${label.name}`);
  }

  const computeExpected = new Map<string, Record<string, DataType | undefined>>();
  for (const block of computeBlocks) {
    const expected: Record<string, DataType | undefined> = {};
    for (const port of block.outputPorts) {
      const list = requirements.get(`${block.id}:${port}`) ?? [];
      const unique = [...new Set(list.map((item) => item.dtype))];
      if (unique.length === 1) expected[port] = unique[0];
    }
    computeExpected.set(block.id, expected);
  }

  // 5) 标注迭代：Compute 输出落为确定类型
  const computeResolved = new Map<string, Record<string, TypeInfo>>();
  const expectedOf = (id: string): Record<string, TypeInfo> | undefined => computeResolved.get(id);
  const infoFor = (signal: string): TypeInfo => {
    if (signal.startsWith('in:')) {
      const name = signal.slice(3);
      const dtype = inputTypes[name];
      return dtype ? { type: dtype } : { type: 'unknown' };
    }
    const sep = signal.lastIndexOf(':');
    const blockId = signal.slice(0, sep);
    const port = signal.slice(sep + 1);
    const block = blockById.get(blockId);
    if (block?.type === 'Compute') {
      const resolved = expectedOf(blockId)?.[port];
      if (resolved) return { ...resolved };
    }
    return infoOf(signal);
  };
  for (let iter = 0; iter < blocks.length + 4; iter += 1) {
    let changed = false;
    for (const block of computeBlocks) {
      const inputs: Record<string, TypeInfo> = {};
      for (const port of block.inputPorts) {
        const signal = block.inputs[port];
        inputs[port] = signal ? infoFor(signal) : { type: 'unknown' };
      }
      const result = analyzeCompute(
        blockCtx.get(block.id)!,
        inputs,
        computeExpected.get(block.id) ?? {},
        false,
      );
      const prev = computeResolved.get(block.id) ?? {};
      if (JSON.stringify(prev) !== JSON.stringify(result.outputs)) changed = true;
      computeResolved.set(block.id, result.outputs);
    }
    if (!changed) break;
  }

  // 6) 最终标注（产生诊断与完整标注）
  const computeInfos: Record<string, ComputeInfo> = {};
  const computeInputUsed: Record<string, Record<string, DataType>> = {};
  for (const block of computeBlocks) {
    const inputs: Record<string, TypeInfo> = {};
    for (const port of block.inputPorts) {
      const signal = block.inputs[port];
      inputs[port] = signal ? infoFor(signal) : { type: 'unknown' };
    }
    const result = analyzeCompute(
      blockCtx.get(block.id)!,
      inputs,
      computeExpected.get(block.id) ?? {},
      true,
    );
    diagnostics.push(...result.diagnostics);
    if (result.info) {
      computeInfos[block.id] = result.info;
      computeInputUsed[block.id] = { ...result.info.inputTypes };
      // Compute 输出落为确定类型
      for (const port of block.outputPorts) {
        const type = result.info.outputTypes[port];
        if (type) signalInfo.set(`${block.id}:${port}`, { type });
      }
    }
  }

  // 7) 约束求解：把未定字面量/常量信号按使用约束定型
  const finalTypes = new Map<string, DataType>();
  const adopted = new Map<string, TypeInfo>();
  const useInfo = (signal: string): TypeInfo => {
    if (adopted.has(signal)) return adopted.get(signal)!;
    if (signalInfo.has(signal)) return signalInfo.get(signal)!;
    if (signal.startsWith('in:')) {
      const dtype = inputTypes[signal.slice(3)];
      return dtype ? { type: dtype } : { type: 'unknown' };
    }
    const sep = signal.lastIndexOf(':');
    const blockId = signal.slice(0, sep);
    const port = signal.slice(sep + 1);
    if (computeResolved.get(blockId)?.[port]) return computeResolved.get(blockId)![port]!;
    return infoOf(signal);
  };

  const requireType = (
    signal: string,
    required: DataType | undefined,
    path: string,
    blockId: string,
    what: string,
  ): void => {
    if (!required) return;
    const info = useInfo(signal);
    const existing = finalTypes.get(signal);
    if (isConcrete(info.type)) {
      if (info.type !== required || (existing !== undefined && existing !== required)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
          `${what} 需要 ${required}，但信号 ${signal} 为 ${existing ?? info.type}（跨类型需插入 Convert 块）`,
          path,
          blockId,
        );
      } else {
        finalTypes.set(signal, required);
      }
      return;
    }
    if (info.type === 'unknown') {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNRESOLVED,
        `${what} 依赖的信号 ${signal} 类型无法确定`,
        path,
        blockId,
      );
      return;
    }
    if (existing !== undefined && existing !== required) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what} 需要 ${required}，但信号 ${signal} 已被约束为 ${existing}`,
        path,
        blockId,
      );
      return;
    }
    if (info.literal !== undefined && !valueFits(info.literal, required)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what} 需要 ${required}，但字面量 ${String(info.literal)} 无法表示为该类型`,
        path,
        blockId,
      );
      return;
    }
    if (info.type === 'untypedFloat' && !isFloatType(required)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what} 需要 ${required}，但浮点表达式不能适配为 ${required}（需插入 Convert 块）`,
        path,
        blockId,
      );
      return;
    }
    if (required === 'bool' && info.type === 'untypedInt' && info.literal === undefined) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `${what} 需要 bool，但整数表达式不能隐式适配（需插入 Convert 块）`,
        path,
        blockId,
      );
      return;
    }
    finalTypes.set(signal, required);
    adopted.set(signal, { type: required });
  };

  // 7a) Compute 输入用法约束（Compute 体内对输入采用的类型）
  for (const block of computeBlocks) {
    const used = computeInputUsed[block.id] ?? {};
    for (const port of block.inputPorts) {
      const signal = block.inputs[port];
      if (!signal) continue;
      requireType(signal, used[port], `${block.path}/params/body`, block.id, `Compute ${block.id} 输入端口 ${port}`);
    }
  }
  // 7b) 状态块/TypeSpec 输入、输出、嵌套标签约束
  for (const block of blocks) {
    if (block.type === 'UnitDelay') {
      const signal = block.inputs.u;
      if (signal) requireType(signal, declared[block.id], `${block.path}/params/dtype`, block.id, `UnitDelay ${block.id} 输入`);
    } else if (block.type === 'TypeSpec') {
      const signal = block.inputs.u;
      if (signal) {
        requireType(signal, typeSpecTargets[block.id], `${block.path}/params/type`, block.id, `TypeSpec ${block.id} 输入`);
      }
    } else if (block.type === 'SignalWrite') {
      if (constantWriteIds.has(block.id)) continue;
      const name = typeof block.params.name === 'string' ? block.params.name.trim() : '';
      const dtype = storeTypes[name];
      const signal = block.inputs.u;
      if (signal && dtype) {
        requireType(signal, dtype, `${block.path}/params/dtype`, block.id, `Signal Write ${block.id} 输入`);
      }
    } else if (block.type === 'Convert') {
      // Convert 输入可任意类型；未定字面量回退缺省
      const signal = block.inputs.u;
      if (signal) {
        const info = useInfo(signal);
        if (info.type === 'unknown') {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_TYPE_UNRESOLVED,
            `Convert 块 ${block.id} 的输入信号 ${signal} 类型无法确定`,
            `${block.path}/params/to`,
            block.id,
          );
        }
      }
    }
  }
  for (const label of labelTypes) {
    requireType(label.signal, label.dtype, `${label.path}/params/dtype`, label.blockId, `标签 ${label.name}`);
  }

  // 8) 收尾：所有被使用的信号落实为确定类型（未定字面量取缺省）
  const settle = (signal: string): DataType => {
    const existing = finalTypes.get(signal);
    if (existing) return existing;
    if (signal.startsWith('store:') && storeTypes[signal.slice('store:'.length)] === undefined) {
      // 无写者的 Signal Read：输出 0；有下游约束时已写入 finalTypes，无约束回退 float64
      finalTypes.set(signal, defaults.float);
      return defaults.float;
    }
    let info = useInfo(signal);
    if (info.type === 'unknown') {
      // 可能来自尚未落地的 Compute 输出：再查一次 resolved
      const sep = signal.lastIndexOf(':');
      const blockId = signal.slice(0, sep);
      const port = signal.slice(sep + 1);
      info = computeResolved.get(blockId)?.[port] ?? info;
    }
    let type: DataType;
    if (isConcrete(info.type)) type = info.type;
    else if (info.type === 'untypedInt') {
      type = info.literal !== undefined && !Number.isInteger(info.literal) ? defaults.float : defaults.int;
    } else if (info.type === 'untypedFloat') type = defaults.float;
    else type = defaults.float;
    finalTypes.set(signal, type);
    return type;
  };

  const signalTypes = new Map<string, DataType>();
  const collectSignals = new Set<string>();
  for (const input of graph.inputs) collectSignals.add(`in:${input.name}`);
  for (const block of blocks) {
    if (block.type !== 'SignalRead') {
      for (const port of block.outputPorts) collectSignals.add(`${block.id}:${port}`);
    }
    for (const signal of Object.values(block.inputs)) collectSignals.add(signal);
    if (block.type === 'SignalWrite' || block.type === 'SignalRead') {
      const name = typeof block.params.name === 'string' ? block.params.name.trim() : '';
      if (name) collectSignals.add(`store:${name}`);
    }
  }
  for (const output of graph.outputs) collectSignals.add(output.source);
  for (const label of labelTypes) collectSignals.add(label.signal);
  for (const signal of collectSignals) {
    signalTypes.set(signal, settle(signal));
  }

  // x0 范围检查与状态类型
  for (const block of blocks) {
    if (block.type !== 'UnitDelay') continue;
    const dtype = stateTypes[block.id];
    if (!dtype) continue;
    const rawX0 = block.params.x0;
    const x0 = rawX0 === undefined ? 0 : typeof rawX0 === 'number' ? rawX0 : Number(rawX0);
    if (!Number.isFinite(x0) || !valueFits(x0, dtype)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
        `UnitDelay 块 ${block.id} 的初值 x0=${String(rawX0)} 不能表示为 ${dtype}`,
        `${block.path}/params/x0`,
        block.id,
      );
    }
  }
  // Signal Write 变量初值：常值源充当初值（忽略 x0），否则校验 x0 范围
  for (const block of blocks) {
    if (block.type !== 'SignalWrite') continue;
    const name = typeof block.params.name === 'string' ? block.params.name.trim() : '';
    const dtype = storeTypes[name];
    if (!dtype) continue;
    const constSource = constantSourceOf(block, blocks);
    if (constSource) {
      const value = constantValues[constSource.id] ?? 0;
      if (!Number.isFinite(value) || !valueFits(value, dtype)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
          `信号变量 ${name} 的常值初值 ${String(value)} 不能表示为 ${dtype}`,
          `${block.path}/params/name`,
          block.id,
        );
      }
      continue;
    }
    const rawX0 = block.params.x0;
    const x0 = rawX0 === undefined ? 0 : typeof rawX0 === 'number' ? rawX0 : Number(rawX0);
    if (!Number.isFinite(x0) || !valueFits(x0, dtype)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
        `信号变量 ${name} 的初值 x0=${String(rawX0)} 不能表示为 ${dtype}`,
        `${block.path}/params/x0`,
        block.id,
      );
    }
  }

  // Convert 输入类型与输出类型记录
  const convertInputTypes: Record<string, DataType> = {};
  for (const block of blocks) {
    if (block.type !== 'Convert') continue;
    const signal = block.inputs.u;
    convertInputTypes[block.id] = signal ? settle(signal) : defaults.float;
  }

  // 使能端口（bool / 标量）与 guard 输出类型解析
  const enableTypes: Record<string, DataType> = {};
  const guardOutputTypes: Record<string, DataType> = {};
  for (const input of graph.inputs) {
    if (input.role !== 'enable') continue;
    const dtype = inputTypes[input.name];
    if (dtype && !isConcreteTypeForEnable(dtype)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_TYPE,
        `使能输入端口 ${input.name} 的类型 ${dtype} 不是 bool 或标量数值`,
        `${input.path}/params/dtype`,
        input.blockId,
      );
    }
  }
  for (const guard of graph.guards ?? []) {
    const enableType = signalTypes.get(guard.enableSignal) ?? settle(guard.enableSignal);
    enableTypes[guard.instanceId] = enableType;
    for (const out of guard.outportSignals) {
      const key = `${guard.instanceId}:${out.name}`;
      const dtype = signalTypes.get(out.signal) ?? settle(out.signal);
      guardOutputTypes[key] = dtype;
      if (!valueFits(out.initialOutput, dtype)) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_TYPE,
          `守卫 ${guard.instanceId} 的输出 ${out.name} 初值 ${String(out.initialOutput)} 不能表示为 ${dtype}`,
          guard.path,
        );
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  return {
    ok: !hasErrors,
    diagnostics,
    signalTypes,
    stateTypes,
    convertInputTypes,
    inputTypes: Object.fromEntries(
      graph.inputs.map((input) => [input.name, signalTypes.get(`in:${input.name}`) ?? defaults.float]),
    ),
    outputTypes: Object.fromEntries(
      graph.outputs.map((output) => [output.name, signalTypes.get(output.source) ?? outputTypes[output.name] ?? defaults.float]),
    ),
    compute: computeInfos,
    storeTypes,
    enableTypes,
    guardOutputTypes,
  };
}

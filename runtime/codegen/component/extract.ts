/**
 * 组件代码生成：从 semantic.config.codegen.targets 选中的根层 Subsystem
 * 提取可生成的纯离散组件图（含嵌套子模块与 Goto/From 展平、类型标签端口）。
 *
 * 只做结构提取与端口连接解析；采样周期、类型推定与代码发射在后续模块。
 * 纯函数：不修改输入 semantic，不引入全局可变状态。
 */
import type {
  DataType,
  Diagnostic,
  Edge,
  EnableSpec,
  FunctionRegistry,
  GuardDecl,
  GuardKey,
  IRStatement,
  Line,
  PortRef,
  ResolvedParameter,
  Semantic,
  SemanticBlock,
  SubsystemDef,
} from '../../../packages/contracts/src/index';
import {
  EXTENDED_DIAGNOSTIC_CODES,
  DIAGNOSTIC_CODES,
  makeDiagnostic,
} from '../../../packages/contracts/src/index';
import { functionRegistry as defaultFunctionRegistry } from '../../../packages/blockspecs/src/index';
import type { ParsedBody } from '../../../packages/compiler/src/body/index';
import { parseBodyForLanguage } from '../../../packages/odepy/src/dispatch';
import {
  isSampleRateParamKey,
  lookupParamValue,
  validateAndResolveParameters,
} from '../../../packages/compiler/src/parameters';
import {
  resolveDefaultTypes,
  resolveDtypeChoice,
  valueFits,
  type DefaultTypes,
} from '../../../packages/compiler/src/typeRules';
import {
  resolveInstanceParameterValues,
  resolveLocalParameterDeclarations,
  rewriteIRConstants,
  type ResolvedLocalParameterDecl,
} from '../../../packages/compiler/src/localParams';
import { ROOT_LOCAL_TAG_PREFIX } from '../../../packages/compiler/src/expandSubsystems';
import { isDataType } from './types';

export const SUBSYSTEM_MAX_DEPTH = 16;

export interface TargetInput {
  name: string;
  dtype?: DataType;
  rawDtype?: unknown;
  blockId: string;
  path: string;
  /** §3.0 自动生成的使能输入端口 */
  role?: 'enable';
}

/** 输出端口：类型由上游驱动信号推断，不声明 dtype */
export interface TargetOutput {
  name: string;
  blockId: string;
  path: string;
  source: string;
}

export interface ComponentBlock {
  id: string;
  type: 'UnitDelay' | 'Compute' | 'Constant' | 'Convert' | 'TypeSpec' | 'SignalWrite' | 'SignalRead';
  params: Record<string, unknown>;
  path: string;
  defId: string;
  inputPorts: string[];
  outputPorts: string[];
  /** 输入端口 → 源信号 ID（`in:<name>`、`<blockId>:<port>` 或 `store:<name>`） */
  inputs: Record<string, string>;
  /** Compute 函数体解析结果 */
  parsed?: ParsedBody;
  statements?: IRStatement[];
  /** 模块参数中引用全局参数的键 → 参数名（如 value / x0 / ts） */
  paramRefs?: Record<string, string>;
  /** 所属使能实例的守卫键；缺省即无条件 */
  guard?: GuardKey;
}

export interface LabelConstraint {
  blockId: string;
  kind: 'Inport' | 'Outport';
  name: string;
  dtype?: DataType;
  rawDtype?: unknown;
  path: string;
  signal: string;
}

/** 展开后的守卫声明（§3.0 GuardDecl + 组件信号解析结果） */
export interface ComponentGuard extends GuardDecl {
  /** 展平后作为使能输入的组件信号 ID（`in:<name>` / `<block>:<port>` / `store:<name>`） */
  enableSignal: string;
  /** 各 Outport 对应的已解析组件信号 ID */
  outportSignals: Array<{ name: string; signal: string; initialOutput: number }>;
  path: string;
}

export interface ComponentGraph {
  targetId: string;
  targetDefId: string;
  inputs: TargetInput[];
  outputs: TargetOutput[];
  blocks: ComponentBlock[];
  constants: Record<string, number>;
  /** 已解析具体类型的全局参数表（name → ResolvedParameter） */
  parameters: Record<string, ResolvedParameter>;
  /** 实例局部参数的命名空间常量键 → 声明类型（严格类型锚点；值已并入 constants） */
  localParameterTypes: Record<string, DataType>;
  /** 嵌套子模块接口标签的类型断言（signal 必须为 dtype） */
  labelConstraints: LabelConstraint[];
  /** 守卫声明（外层到内层；无 enable 时缺省） */
  guards?: ComponentGuard[];
  warnings: Diagnostic[];
}

export interface ExtractResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  graph?: ComponentGraph;
}

interface LocalScope {
  resolved: Record<string, ResolvedParameter>;
  keys: Record<string, string>;
  values: Record<string, number>;
}

interface RawBlock {
  id: string;
  type: string;
  params: Record<string, unknown>;
  path: string;
  defId: string;
  index: number;
  paramRefs?: Record<string, string>;
  localParams?: LocalScope;
  guard?: GuardKey;
}

interface LabelInfo {
  id: string;
  kind: 'Inport' | 'Outport';
  name: string;
  dtype?: DataType;
  rawDtype?: unknown;
  path: string;
  /** 属于目标定义本身（根边界端口） */
  root: boolean;
  /** 自动生成的使能端口标签 */
  role?: 'enable';
}

interface SubInstance {
  defId: string;
  inputLabels: Map<string, string>;
  outputLabels: Map<string, string>;
}

interface GuardSeed {
  instanceId: string;
  parentGuard: GuardKey;
  guard: GuardKey;
  enableLabelId: string;
  statesWhenEnabling: 'hold' | 'reset';
  disabledOutput: 'hold' | 'reset';
  initialOutput: number;
  /** 该实例 Outport 标签 ID、名称与端口级 initialOutput */
  outports: Array<{ name: string; labelId: string; initialOutput: number }>;
  path: string;
}

const SEP = '\u0000';
/** 与编译器 §3.0 一致的合成使能 Inport ID */
const ENABLE_INPORT_ID = '__enable_inport__';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function endpointKey(block: string, port: string): string {
  return `${block}${SEP}${port}`;
}

function escapePointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

function compareLabels(
  a: { blockId: string },
  b: { blockId: string },
): number {
  return a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0;
}

/** 合并由外到内的局部参数链（内层遮蔽同名外层） */
function mergeLocalScopes(chain: readonly LocalScope[]): LocalScope {
  const merged: LocalScope = { resolved: {}, keys: {}, values: {} };
  for (const scope of chain) {
    Object.assign(merged.resolved, scope.resolved);
    Object.assign(merged.keys, scope.keys);
    Object.assign(merged.values, scope.values);
  }
  return merged;
}

function parseLabelName(block: SemanticBlock): string {
  const params = isRecord(block.params) ? block.params : {};
  return typeof params.name === 'string' ? params.name.trim() : '';
}

/** 目标选择：返回唯一目标块与定义 ID；非法时给出 E_CODEGEN_TARGET */
export function selectTarget(semantic: Semantic): {
  ok: boolean;
  diagnostics: Diagnostic[];
  targetId?: string;
  defId?: string;
  def?: SubsystemDef;
  skipped?: boolean;
} {
  const diagnostics: Diagnostic[] = [];
  const codegen = semantic.config?.codegen;
  const rawTargets = codegen?.targets;
  if (rawTargets === undefined) return { ok: true, diagnostics, skipped: true };
  const path = '/semantic/config/codegen/targets';
  if (!Array.isArray(rawTargets)) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
        'config.codegen.targets 必须为块 ID 数组',
        path,
      ),
    );
    return { ok: false, diagnostics };
  }
  if (rawTargets.length === 0) return { ok: true, diagnostics, skipped: true };
  if (rawTargets.length > 1) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
        `v1 每个模型最多允许一个代码生成目标，实际 ${rawTargets.length} 个：${rawTargets.join(', ')}`,
        path,
      ),
    );
    return { ok: false, diagnostics };
  }
  const targetId = rawTargets[0];
  if (typeof targetId !== 'string' || targetId === '') {
    diagnostics.push(
      makeDiagnostic(EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET, '代码生成目标必须为非空块 ID', path),
    );
    return { ok: false, diagnostics };
  }
  for (const key of ['defaultInt', 'defaultFloat'] as const) {
    const value = codegen?.[key];
    if (value === undefined) continue;
    const valid =
      key === 'defaultInt'
        ? value === 'int8' || value === 'int16' || value === 'int32' || value === 'uint8' || value === 'uint16' || value === 'uint32'
        : value === 'float32' || value === 'float64';
    if (!valid) {
      diagnostics.push(
        makeDiagnostic(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
          `config.codegen.${key} 非法取值：${String(value)}`,
          `/semantic/config/codegen/${key}`,
        ),
      );
    }
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  const block = (semantic.blocks ?? []).find((b) => b && b.id === targetId);
  if (!block) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
        `代码生成目标块不存在：${targetId}`,
        path,
        { origin: { blockId: targetId } },
      ),
    );
    return { ok: false, diagnostics };
  }
  if (block.type !== 'Subsystem') {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
        `代码生成目标必须是根层 Subsystem 实例，${targetId} 实际为 ${String(block.type)}`,
        path,
        { origin: { blockId: targetId } },
      ),
    );
    return { ok: false, diagnostics };
  }
  const params = isRecord(block.params) ? block.params : {};
  const defId = typeof params.definition === 'string' ? params.definition.trim() : '';
  const def = defId ? semantic.subsystems?.[defId] : undefined;
  if (!defId || !def || !Array.isArray(def.blocks) || !Array.isArray(def.lines)) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_TARGET,
        `代码生成目标 ${targetId} 的子模块定义缺失或非法：${defId || '(空)'}`,
        `/semantic/subsystems/${escapePointer(defId)}`,
        { origin: { blockId: targetId } },
      ),
    );
    return { ok: false, diagnostics };
  }
  return { ok: true, diagnostics, targetId, defId, def };
}

export interface ExtractOptions {
  targetId: string;
  defId: string;
  def: SubsystemDef;
  constants?: Record<string, number>;
  registry?: FunctionRegistry;
  defaults?: DefaultTypes;
}

/** Signal Write / Signal Read 变量名：去除首尾空白（校验在提取阶段完成） */
function readSignalName(params: Record<string, unknown>): string {
  const raw = params.name;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** Signal Write 的输入若直接来自 Constant 块，返回该 Constant 块（常值充当初值） */
export function constantSourceOf(
  block: ComponentBlock,
  blocks: readonly ComponentBlock[],
): ComponentBlock | undefined {
  if (block.type !== 'SignalWrite') return undefined;
  const signal = block.inputs.u;
  if (!signal) return undefined;
  const sep = signal.lastIndexOf(':');
  if (sep <= 0) return undefined;
  if (signal.slice(sep + 1) !== 'y') return undefined;
  const source = blocks.find((b) => b.id === signal.slice(0, sep));
  return source?.type === 'Constant' ? source : undefined;
}

/** 提取目标子模块定义 → 组件图；所有结构/端口问题产出可定位诊断 */
export function extractComponentGraph(
  semantic: Semantic,
  options: ExtractOptions,
): ExtractResult {
  const diagnostics: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const registry = options.registry ?? defaultFunctionRegistry;
  const defaults = options.defaults ?? resolveDefaultTypes(semantic.config?.codegen);
  const legacyConstants: Record<string, number> = { ...(semantic.boundaries?.constants ?? {}) };
  for (const [key, value] of Object.entries(semantic.constants ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) legacyConstants[key] = value;
  }
  const paramTable = validateAndResolveParameters(semantic.parameters, {
    defaults,
    legacyConstants,
  });
  if (!paramTable.ok) {
    diagnostics.push(...paramTable.diagnostics);
    return { ok: false, diagnostics };
  }
  const parameters: Record<string, ResolvedParameter> = paramTable.parameters;
  const constants: Record<string, number> = { ...legacyConstants, ...paramTable.constants };
  for (const [key, value] of Object.entries(options.constants ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) constants[key] = value;
  }

  const labels = new Map<string, LabelInfo>();
  const rawBlocks = new Map<string, RawBlock>();
  const mappedLines: Line[] = [];
  const subInstances = new Map<string, SubInstance>();
  const stack: string[] = [];
  const assignedPaths = new Map<string, string>();
  let failed = false;

  const diag = (
    code: string,
    message: string,
    path: string,
    blockId?: string,
  ): void => {
    failed = true;
    diagnostics.push(
      makeDiagnostic(code, message, path, blockId ? { origin: { blockId } } : {}),
    );
  };

  const localParameterTypes: Record<string, DataType> = {};
  const usedConstantKeys = new Set<string>(Object.keys(constants));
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
  const pushLocalDiagnostics = (list: readonly Diagnostic[]): void => {
    for (const d of list) {
      diagnostics.push(d);
      if (d.severity === 'error') failed = true;
    }
  };
  const getLocalDecls = (def: SubsystemDef, defId: string): Record<string, ResolvedLocalParameterDecl> => {
    const cached = declCache.get(defId);
    if (cached) return cached;
    const result = resolveLocalParameterDeclarations(
      def.parameters,
      defaults,
      `/semantic/subsystems/${escapePointer(defId)}/parameters`,
    );
    pushLocalDiagnostics(result.diagnostics);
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
    const decls = getLocalDecls(def, defId);
    const result = resolveInstanceParameterValues(decls, rawValues, valuesPath, blockId);
    pushLocalDiagnostics(result.diagnostics);
    if (!result.ok) return undefined;
    const keys: Record<string, string> = {};
    const values: Record<string, number> = {};
    for (const name of Object.keys(result.values).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const value = result.values[name]!;
      const key = nextLocalKey(instancePrefix, name);
      keys[name] = key;
      values[name] = value;
      constants[key] = value;
      localParameterTypes[key] = result.resolved[name]!.type;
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
    return { resolved: { ...result.resolved }, keys, values };
  };

  /** 由内到外查找可见的局部 Goto tag（本实例 > 父实例 > …） */
  const tagScopeStack: Array<Map<string, string>> = [];
  const resolveLocalTag = (rawTag: string): string | undefined => {
    for (let i = tagScopeStack.length - 1; i >= 0; i -= 1) {
      const hit = tagScopeStack[i]!.get(rawTag);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const guardSeeds: GuardSeed[] = [];

  const inlineDef = (
    def: SubsystemDef,
    defId: string,
    prefix: string,
    localChain: readonly LocalScope[],
    parentGuard: GuardKey = '',
  ): void => {
    if (stack.length >= SUBSYSTEM_MAX_DEPTH) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
        `子模块嵌套超过上限 ${SUBSYSTEM_MAX_DEPTH}：${[...stack, defId].join(' → ')}`,
        `/semantic/subsystems/${escapePointer(defId)}`,
      );
      return;
    }
    if (stack.includes(defId)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
        `子模块定义循环引用：${[...stack, defId].join(' → ')}`,
        `/semantic/subsystems/${escapePointer(defId)}`,
      );
      return;
    }
    stack.push(defId);
    const blocks = Array.isArray(def.blocks) ? def.blocks : [];
    const lines = Array.isArray(def.lines) ? def.lines : [];
    const enableSpec: EnableSpec | undefined = (def as SubsystemDef & { enable?: EnableSpec }).enable;
    const instanceId = prefix === '' ? options.targetId : prefix.replace(/\/$/, '');
    // 只有声明 enable 的定义才形成一层守卫；无 enable 的定义透传外层守卫
    const ownGuard: GuardKey = enableSpec
      ? (parentGuard ? `${parentGuard}${SEP}${instanceId}` : instanceId)
      : parentGuard;
    const defPath = `/semantic/subsystems/${escapePointer(defId)}`;
    if (enableSpec) {
      const portName = typeof enableSpec.portName === 'string' && enableSpec.portName.trim() !== ''
        ? enableSpec.portName.trim()
        : 'en';
      const enableLabelId = `${prefix}${ENABLE_INPORT_ID}`;
      labels.set(enableLabelId, {
        id: enableLabelId,
        kind: 'Inport',
        name: portName,
        dtype: 'bool',
        rawDtype: 'bool',
        path: defPath,
        root: prefix === '',
        role: 'enable',
      });
      const initialOutput = typeof enableSpec.initialOutput === 'number' && Number.isFinite(enableSpec.initialOutput)
        ? enableSpec.initialOutput
        : 0;
      guardSeeds.push({
        instanceId,
        parentGuard,
        guard: ownGuard,
        enableLabelId,
        statesWhenEnabling: enableSpec.statesWhenEnabling === 'reset' ? 'reset' : 'hold',
        disabledOutput: enableSpec.disabledOutput === 'reset' ? 'reset' : 'hold',
        initialOutput,
        outports: blocks
          .filter((b): b is SemanticBlock => !!b && b.type === 'Outport')
          .map((b, idx) => {
            const params = isRecord(b.params) ? b.params : {};
            return {
              name: parseLabelName(b),
              labelId: `${prefix}${String(b.id ?? `out${idx}`)}`,
              initialOutput:
                typeof params.initialOutput === 'number' && Number.isFinite(params.initialOutput)
                  ? params.initialOutput
                  : initialOutput,
            };
          })
          .filter((out) => out.name !== ''),
        path: defPath,
      });
    }
    const localById = new Map<string, { block: SemanticBlock; index: number }>();
    blocks.forEach((block, index) => {
      if (!block || typeof block !== 'object') return;
      const id = String(block.id ?? '');
      const blockPath = `/semantic/subsystems/${escapePointer(defId)}/blocks/${index}/id`;
      if (!id) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_IDENTIFIER,
          `子模块定义 ${defId} 的块 #${index} 缺少 id`,
          blockPath,
        );
        return;
      }
      if (id.includes('/')) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_IDENTIFIER,
          `块 ID "${id}" 不能包含路径分隔符 "/"（子模块展开以 "/" 拼接实例路径）`,
          blockPath,
          id,
        );
        return;
      }
      const duplicate = localById.get(id);
      if (duplicate) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_IDENTIFIER,
          `子模块定义 ${defId} 中块 ID "${id}" 重复（块 #${duplicate.index} 与 #${index}）`,
          blockPath,
          id,
        );
        return;
      }
      localById.set(id, { block, index });
    });
    const effectiveLocals = mergeLocalScopes(localChain);
    const instanceLocalPrefix = prefix === '' ? ROOT_LOCAL_TAG_PREFIX : prefix;
    // 先收集本实例声明的局部 Goto，保证 From 位于 Goto 之前也能按作用域解析
    const localTagFrame = new Map<string, string>();
    for (const { block } of localById.values()) {
      if (String(block.type) !== 'Goto') continue;
      const params = isRecord(block.params) ? block.params : {};
      const rawTag = typeof params.tag === 'string' ? params.tag.trim() : '';
      if (rawTag === '' || params.scope === 'global') continue;
      localTagFrame.set(rawTag, `${instanceLocalPrefix}${rawTag}`);
    }
    tagScopeStack.push(localTagFrame);

    for (const [localId, { block, index }] of localById) {
      const newId = `${prefix}${localId}`;
      const path = `/semantic/subsystems/${escapePointer(defId)}/blocks/${index}`;
      const conflictPath = assignedPaths.get(newId);
      if (conflictPath !== undefined) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_IDENTIFIER,
          `展开后块路径 "${newId}" 冲突（${conflictPath} 与 ${path}）`,
          path,
          newId,
        );
        continue;
      }
      assignedPaths.set(newId, path);
      const params = isRecord(block.params) ? { ...block.params } : {};
      const type = String(block.type);
      if (type === 'Subsystem') {
        const subDefId = typeof params.definition === 'string' ? params.definition.trim() : '';
        const subDef = subDefId ? semantic.subsystems?.[subDefId] : undefined;
        if (!subDefId || !subDef || !Array.isArray(subDef.blocks)) {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
            `子模块实例 ${newId} 引用了不存在的定义 ${subDefId || '(空)'}`,
            `${path}/params/definition`,
            newId,
          );
          continue;
        }
        const subPrefix = `${newId}/`;
        const childLocals = resolveScopeLocals(
          subDef,
          subDefId,
          params.parameterValues,
          `${path}/params/parameterValues`,
          newId,
          subPrefix,
          { ...parameters, ...effectiveLocals.resolved },
        );
        if (childLocals === undefined) continue;
        inlineDef(subDef, subDefId, subPrefix, [...localChain, childLocals], ownGuard);
        const inputLabels = new Map<string, string>();
        const outputLabels = new Map<string, string>();
        const subEnable = (subDef as SubsystemDef & { enable?: EnableSpec }).enable;
        if (subEnable) {
          inputLabels.set(
            typeof subEnable.portName === 'string' && subEnable.portName.trim() !== ''
              ? subEnable.portName.trim()
              : 'en',
            `${subPrefix}${ENABLE_INPORT_ID}`,
          );
        }
        for (const subBlock of subDef.blocks ?? []) {
          if (!subBlock || typeof subBlock !== 'object') continue;
          if (subBlock.type !== 'Inport' && subBlock.type !== 'Outport') continue;
          const name = parseLabelName(subBlock);
          if (!name) continue;
          const labelId = `${subPrefix}${String(subBlock.id ?? '')}`;
          (subBlock.type === 'Inport' ? inputLabels : outputLabels).set(name, labelId);
        }
        subInstances.set(newId, { defId: subDefId, inputLabels, outputLabels });
        continue;
      }
      if (type === 'Inport' || type === 'Outport') {
        const rawDtype = params.dtype;
        labels.set(newId, {
          id: newId,
          kind: type,
          name: parseLabelName(block),
          dtype: isDataType(rawDtype) ? rawDtype : undefined,
          rawDtype,
          path,
          root: prefix === '',
        });
        continue;
      }
      if (type === 'Integrator' || type === 'ZOH') {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_CONTINUOUS,
          `代码生成范围内不允许连续内容：块 ${newId} 为 ${type}（仅支持 1/z、运算、常量、类型指定/转换）`,
          path,
          newId,
        );
        continue;
      }
      if (type === 'Observer') {
        // 观测器只采样，不参与计算与代码生成
        continue;
      }
      if (type === 'Goto' || type === 'From') {
        const rawTag = typeof params.tag === 'string' ? params.tag.trim() : '';
        if (rawTag !== '') {
          if (type === 'Goto' && params.scope !== 'global') {
            params.tag = `${instanceLocalPrefix}${rawTag}`;
          } else if (type === 'From') {
            const resolvedTag = resolveLocalTag(rawTag);
            if (resolvedTag !== undefined) params.tag = resolvedTag;
          }
        }
        rawBlocks.set(newId, {
          id: newId, type, params, path, defId, index,
          ...(Object.keys(effectiveLocals.keys).length > 0 ? { localParams: effectiveLocals } : {}),
          ...(ownGuard !== '' ? { guard: ownGuard } : {}),
        });
        continue;
      }
      if (
        type !== 'UnitDelay' &&
        type !== 'Compute' &&
        type !== 'Constant' &&
        type !== 'Convert' &&
        type !== 'TypeSpec' &&
        type !== 'SignalWrite' &&
        type !== 'SignalRead'
      ) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_UNSUPPORTED,
          `代码生成范围内出现不支持的块类型：${type}（块 ${newId}）`,
          path,
          newId,
        );
        continue;
      }
      rawBlocks.set(newId, {
        id: newId, type, params, path, defId, index,
        ...(Object.keys(effectiveLocals.keys).length > 0 ? { localParams: effectiveLocals } : {}),
        ...(ownGuard !== '' ? { guard: ownGuard } : {}),
      });
    }

    const mapEndpoint = (
      ref: PortRef | undefined,
      index: number,
      side: 'from' | 'to',
      lineId: string,
    ): PortRef | undefined => {
      const blockId = String(ref?.block ?? '');
      const port = String(ref?.port ?? '');
      const local = localById.get(blockId);
      if (!local) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `连线 ${lineId} 的 ${side} 端点引用了不存在的块 ${blockId}`,
          `/semantic/subsystems/${escapePointer(defId)}/lines/${index}/${side}`,
          blockId,
        );
        return undefined;
      }
      if (local.block.type === 'Subsystem') {
        const instId = `${prefix}${blockId}`;
        const inst = subInstances.get(instId);
        if (!inst) return undefined;
        if (side === 'from') {
          const labelId = inst.outputLabels.get(port);
          if (!labelId) {
            diag(
              EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
              `子模块 ${instId} 没有输出端口 ${port}`,
              `/semantic/subsystems/${escapePointer(defId)}/lines/${index}/from`,
              instId,
            );
            return undefined;
          }
          return { block: labelId, port: 'y' };
        }
        const labelId = inst.inputLabels.get(port);
        if (!labelId) {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
            `子模块 ${instId} 没有输入端口 ${port}`,
            `/semantic/subsystems/${escapePointer(defId)}/lines/${index}/to`,
            instId,
          );
          return undefined;
        }
        return { block: labelId, port: 'u' };
      }
      return { block: `${prefix}${blockId}`, port };
    };

    lines.forEach((line, index) => {
      if (!line || typeof line !== 'object') return;
      const lineId = `${prefix}${String(line.id ?? `line${index}`)}`;
      const from = mapEndpoint(line.from, index, 'from', lineId);
      const to = mapEndpoint(line.to, index, 'to', lineId);
      if (!from || !to) return;
      const mapped: Line = { id: lineId, from, to };
      if (typeof line.signal === 'string') mapped.signal = line.signal;
      mappedLines.push(mapped);
    });
    tagScopeStack.pop();
    stack.pop();
  };

  const rootIndex = (semantic.blocks ?? []).findIndex((b) => b && String(b.id) === options.targetId);
  const rootBlock = rootIndex >= 0 ? semantic.blocks[rootIndex] : undefined;
  const rootParams = rootBlock && isRecord(rootBlock.params) ? rootBlock.params : {};
  const rootLocals = resolveScopeLocals(
    options.def,
    options.defId,
    rootParams.parameterValues,
    `/semantic/blocks/${rootIndex >= 0 ? rootIndex : 0}/params/parameterValues`,
    options.targetId,
    '',
    parameters,
  );
  if (rootLocals !== undefined) inlineDef(options.def, options.defId, '', [rootLocals]);

  // ---- 参数引用解析：全局参数（进参数结构体）与局部参数（每实例内联常量） ----
  const PARAM_KEYS_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
    Constant: ['value'],
    UnitDelay: ['x0', 'ts'],
    SignalWrite: ['x0'],
  };
  const applyConstantParamType = (raw: RawBlock, param: ResolvedParameter, name: string): void => {
    const explicit = raw.params.dtype;
    if (explicit === undefined) {
      raw.params.dtype = param.type;
      return;
    }
    const resolved = resolveDtypeChoice(explicit, defaults);
    if (resolved !== undefined && resolved !== param.type) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
        `Constant 块 ${raw.id} 的 dtype=${String(explicit)} 与全局参数 "${name}" 类型 ${param.type} 不一致（跨类型需插入 Convert 块）`,
        `${raw.path}/params/dtype`,
        raw.id,
      );
    }
  };
  for (const raw of rawBlocks.values()) {
    const keys = PARAM_KEYS_BY_TYPE[raw.type];
    if (!keys) continue;
    const params = raw.params;
    const existingRefs = isRecord(params.__paramRefs) ? params.__paramRefs : {};
    const refs: Record<string, string> = {};
    for (const [k, v] of Object.entries(existingRefs)) {
      if (typeof v === 'string') refs[k] = v;
    }
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
      const rawValue = params[key];
      const path = `${raw.path}/params/${key}`;
      const presetRef = typeof existingRefs[key] === 'string' ? (existingRefs[key] as string) : undefined;
      if (presetRef !== undefined) {
        const param = parameters[presetRef];
        if (!param) {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `块 ${raw.id} 的 ${key} 引用了未定义的全局参数 "${presetRef}"`,
            path,
            raw.id,
          );
          continue;
        }
        if (isSampleRateParamKey(key) && param.tunable) {
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
            `块 ${raw.id} 的 ${key} 采样周期引用的全局参数 "${presetRef}" 必须不可调（tunable=false）`,
            path,
            raw.id,
          );
        }
        params[key] = param.value;
        refs[key] = presetRef;
        if (raw.type === 'Constant' && key === 'value') applyConstantParamType(raw, param, presetRef);
        continue;
      }
      if (key === 'ts' && rawValue === 'default') continue;
      // 局部参数优先于同名全局参数；按实例值内联为数值常量（不进入 model_params）
      if (
        raw.localParams &&
        typeof rawValue === 'string' &&
        Object.prototype.hasOwnProperty.call(raw.localParams.resolved, rawValue)
      ) {
        const localParam = raw.localParams.resolved[rawValue]!;
        params[key] = localParam.value;
        if (raw.type === 'Constant' && key === 'value') {
          const explicit = raw.params.dtype;
          if (explicit === undefined) {
            raw.params.dtype = localParam.type;
          } else {
            const resolved = resolveDtypeChoice(explicit, defaults);
            if (resolved !== undefined && resolved !== localParam.type) {
              diag(
                EXTENDED_DIAGNOSTIC_CODES.E_TYPE_CONFLICT,
                `Constant 块 ${raw.id} 的 dtype=${String(explicit)} 与局部参数 "${rawValue}" 类型 ${localParam.type} 不一致（跨类型需插入 Convert 块）`,
                `${raw.path}/params/dtype`,
                raw.id,
              );
            }
          }
        }
        if (raw.type === 'SignalWrite' && key === 'x0' && typeof raw.params.dtype === 'string') {
          const resolved = resolveDtypeChoice(raw.params.dtype, defaults);
          if (resolved !== undefined && !valueFits(localParam.value, resolved)) {
            diag(
              EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
              `Signal Write 块 ${raw.id} 的初值 ${String(localParam.value)} 不能表示为 ${resolved}`,
              `${raw.path}/params/x0`,
              raw.id,
            );
          }
        }
        continue;
      }
      const lookup = lookupParamValue(rawValue, parameters);
      if (lookup === undefined) continue;
      if (lookup.kind === 'literal') {
        params[key] = lookup.value;
        continue;
      }
      if (lookup.kind === 'non-identifier') continue; // 交由类型/速率阶段给出既有诊断
      if (lookup.kind === 'unknown-ref') {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `块 ${raw.id} 的 ${key} 引用了未定义的全局参数 "${lookup.name}"`,
          path,
          raw.id,
        );
        continue;
      }
      if (isSampleRateParamKey(key) && lookup.param.tunable) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `块 ${raw.id} 的 ${key} 采样周期引用的全局参数 "${lookup.name}" 必须不可调（tunable=false）`,
          path,
          raw.id,
        );
      }
      params[key] = lookup.param.value;
      refs[key] = lookup.name;
      if (raw.type === 'Constant' && key === 'value') applyConstantParamType(raw, lookup.param, lookup.name);
    }
    if (Object.keys(refs).length > 0) {
      params.__paramRefs = refs;
      raw.paramRefs = refs;
    }
  }

  if (failed) return { ok: false, diagnostics, };

  const incoming = new Map<string, Line[]>();
  for (const line of mappedLines) {
    const key = endpointKey(line.to.block, line.to.port);
    const list = incoming.get(key);
    if (list) list.push(line);
    else incoming.set(key, [line]);
  }

  const gotosByTag = new Map<string, RawBlock>();
  for (const raw of rawBlocks.values()) {
    if (raw.type !== 'Goto') continue;
    const tag = typeof raw.params.tag === 'string' ? raw.params.tag : '';
    if (!tag) {
      diag(
        DIAGNOSTIC_CODES.E_GOTO_TAG,
        `Goto 块 ${raw.id} 缺少 tag`,
        `${raw.path}/params/tag`,
        raw.id,
      );
      continue;
    }
    const existing = gotosByTag.get(tag);
    if (existing) {
      diag(
        DIAGNOSTIC_CODES.E_GOTO_TAG,
        `Goto tag "${tag}" 重复（${existing.id} 与 ${raw.id}）`,
        `${raw.path}/params/tag`,
        raw.id,
      );
      continue;
    }
    gotosByTag.set(tag, raw);
  }

  // From 找不到匹配 Goto：输出常量 0（类型由上下文推断）+ info，不阻断编译
  const fromZero = new Map<string, string>();
  for (const raw of [...rawBlocks.values()]) {
    if (raw.type !== 'From') continue;
    const tag = typeof raw.params.tag === 'string' ? raw.params.tag : '';
    if (gotosByTag.has(tag)) continue;
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.I_FROM_NO_GOTO,
        `From 块 ${raw.id} 找不到匹配的 Goto（tag="${tag}"），输出恒为 0（类型由上下文推断）`,
        `${raw.path}/params/tag`,
        { origin: { blockId: raw.id } },
      ),
    );
    const base = `__goto_zero__${raw.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
    let zeroId = base;
    let seq = 1;
    while (rawBlocks.has(zeroId)) {
      seq += 1;
      zeroId = `${base}_${seq}`;
    }
    rawBlocks.set(zeroId, {
      id: zeroId,
      type: 'Constant',
      params: { value: 0 },
      path: raw.path,
      defId: raw.defId,
      index: raw.index,
      ...(raw.guard !== undefined ? { guard: raw.guard } : {}),
    });
    fromZero.set(raw.id, zeroId);
  }

  interface PreparedPorts {
    inputPorts: string[];
    outputPorts: string[];
    parsed?: ParsedBody;
    statements?: IRStatement[];
  }
  const prepared = new Map<string, PreparedPorts>();
  const sortedRaw = [...rawBlocks.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const raw of sortedRaw) {
    if (raw.type === 'Goto' || raw.type === 'From') continue;
    let inputPorts: string[] = [];
    let outputPorts: string[] = ['y'];
    let parsed: ParsedBody | undefined;
    let statements: IRStatement[] | undefined;
    if (raw.type === 'UnitDelay' || raw.type === 'Convert' || raw.type === 'TypeSpec') {
      inputPorts = ['u'];
      outputPorts = ['y'];
    } else if (raw.type === 'SignalWrite') {
      inputPorts = ['u'];
      outputPorts = [];
    } else if (raw.type === 'SignalRead') {
      inputPorts = [];
      outputPorts = ['y'];
    } else if (raw.type === 'Constant') {
      inputPorts = [];
      outputPorts = ['y'];
    } else if (raw.type === 'Compute') {
      const bodyText = typeof raw.params.body === 'string' ? raw.params.body : undefined;
      if (bodyText === undefined) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_UNSUPPORTED,
          `Compute 块 ${raw.id} 缺少函数体 params.body`,
          `${raw.path}/params/body`,
          raw.id,
        );
        prepared.set(raw.id, { inputPorts, outputPorts });
        continue;
      }
      const localScope = raw.localParams;
      const parseConstants: Record<string, number> = localScope
        ? { ...constants, ...localScope.values }
        : constants;
      parsed = parseBodyForLanguage(
        bodyText,
        typeof raw.params.language === 'string' ? raw.params.language : undefined,
        {
          blockId: raw.id,
          constants: parseConstants,
          inputs: [],
          tunableNames: [],
          registry,
        },
      );
      if (localScope && Object.keys(localScope.keys).length > 0) {
        parsed = {
          ...parsed,
          statements: rewriteIRConstants(parsed.statements, localScope.keys),
          constantsUsed: [...new Set(parsed.constantsUsed.map((name) => localScope.keys[name] ?? name))],
        };
      }
      for (const violation of parsed.violations) {
        diag(
          violation.code,
          `Compute 块 ${raw.id} 函数体非法：${violation.message}`,
          `${raw.path}/params/body`,
          raw.id,
        );
        diagnostics[diagnostics.length - 1]!.offset = {
          start: violation.start,
          end: violation.end,
        };
      }
      if (parsed.violations.length === 0) {
        inputPorts = [...parsed.inputs];
        outputPorts = [...parsed.outputs];
        statements = parsed.statements;
      }
    }
    prepared.set(raw.id, {
      inputPorts,
      outputPorts,
      ...(parsed && parsed.violations.length === 0 ? { parsed } : {}),
      ...(statements ? { statements } : {}),
    });
  }
  if (failed) return { ok: false, diagnostics };

  // ---- Signal Write / Signal Read：变量名合法性、唯一写者、无写者读告警 ----
  const signalNameValid = (raw: RawBlock): boolean => {
    const rawName = raw.params.name;
    if (typeof rawName !== 'string' || rawName.trim() === '' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawName)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_NAME,
        `${raw.type} 块 ${raw.id} 缺少合法的变量名 name：${JSON.stringify(rawName ?? null)}（需为标识符）`,
        `${raw.path}/params/name`,
        raw.id,
      );
      return false;
    }
    return true;
  };
  const writersByName = new Map<string, RawBlock[]>();
  const readerBlocks: RawBlock[] = [];
  for (const raw of sortedRaw) {
    if (raw.type === 'SignalWrite') {
      if (!signalNameValid(raw)) continue;
      const name = readSignalName(raw.params);
      const list = writersByName.get(name) ?? [];
      list.push(raw);
      writersByName.set(name, list);
    } else if (raw.type === 'SignalRead') {
      if (!signalNameValid(raw)) continue;
      readerBlocks.push(raw);
    }
  }
  for (const [name, list] of [...writersByName.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (list.length > 1) {
      const ids = list.map((raw) => raw.id).sort();
      for (const raw of list) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_WRITERS,
          `信号变量 "${name}" 存在多个 Signal Write 写者：${ids.join('、')}（同一变量只允许一个写者）`,
          `${raw.path}/params/name`,
          raw.id,
        );
      }
    }
  }
  if (failed) return { ok: false, diagnostics };
  for (const raw of readerBlocks) {
    const name = readSignalName(raw.params);
    if (writersByName.has(name)) continue;
    warnings.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.W_SIGNAL_READ_NO_WRITE,
        `Signal Read 块 ${raw.id} 引用的变量 "${name}" 没有对应的 Signal Write，输出恒为 0（类型由上下文确定）`,
        `${raw.path}/params/name`,
        { origin: { blockId: raw.id } },
      ),
    );
  }

  const resolveSource = (ref: PortRef, visited: Set<string>): string | undefined => {
    const key = endpointKey(ref.block, ref.port);
    if (visited.has(key)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `信号连接存在无状态环：${[...visited, key].join(' → ')}`,
        '/semantic/blocks',
        ref.block,
      );
      return undefined;
    }
    visited.add(key);
    const label = labels.get(ref.block);
    if (label) {
      const inc = incoming.get(endpointKey(label.id, 'u')) ?? [];
      if (inc.length === 0) {
        if (label.root && label.kind === 'Inport') return `in:${label.name}`;
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `接口标签 ${label.id} 没有上游驱动`,
          label.path,
          label.id,
        );
        return undefined;
      }
      if (inc.length > 1) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `接口标签 ${label.id} 被多条连线驱动（${inc.length} 条）`,
          label.path,
          label.id,
        );
        return undefined;
      }
      return resolveSource(inc[0]!.from, visited);
    }
    const raw = rawBlocks.get(ref.block);
    if (!raw) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `连线源端点 ${ref.block}:${ref.port} 未指向可生成块`,
        '/semantic/blocks',
        ref.block,
      );
      return undefined;
    }
    if (raw.type === 'From') {
      const tag = typeof raw.params.tag === 'string' ? raw.params.tag : '';
      const goto = gotosByTag.get(tag);
      if (!goto) {
        const zeroId = fromZero.get(raw.id);
        if (zeroId) return `${zeroId}:y`;
        diag(
          DIAGNOSTIC_CODES.E_GOTO_TAG,
          `From 块 ${raw.id} 找不到配对 Goto（tag="${tag}"）`,
          `${raw.path}/params/tag`,
          raw.id,
        );
        return undefined;
      }
      const inc = incoming.get(endpointKey(goto.id, 'u')) ?? [];
      if (inc.length === 0) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `Goto 块 ${goto.id} 的输入没有上游驱动`,
          goto.path,
          goto.id,
        );
        return undefined;
      }
      if (inc.length > 1) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `Goto 块 ${goto.id} 的输入被多条连线驱动（${inc.length} 条）`,
          goto.path,
          goto.id,
        );
        return undefined;
      }
      return resolveSource(inc[0]!.from, visited);
    }
    if (raw.type === 'SignalRead') {
      if (ref.port !== 'y') {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `Signal Read 块 ${raw.id} 没有输出端口 ${ref.port}（仅支持 y）`,
          raw.path,
          raw.id,
        );
        return undefined;
      }
      const name = readSignalName(raw.params);
      if (!name) return undefined;
      return `store:${name}`;
    }
    if (raw.type === 'Goto') {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `Goto 块 ${raw.id} 没有输出端口，不能作为信号源`,
        `${raw.path}`,
        raw.id,
      );
      return undefined;
    }
    const ports = prepared.get(raw.id);
    if (!ports || !ports.outputPorts.includes(ref.port)) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `块 ${raw.id} 没有输出端口 ${ref.port}（可用输出：${ports?.outputPorts.join(', ') || '无'}）`,
        raw.path,
        raw.id,
      );
      return undefined;
    }
    return `${raw.id}:${ref.port}`;
  };

  const sourceOfInput = (
    blockId: string,
    port: string,
    path: string,
    unconnectedCode: string = EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
  ): string | undefined => {
    const inc = incoming.get(endpointKey(blockId, port)) ?? [];
    if (inc.length === 0) {
      diag(
        unconnectedCode,
        `块 ${blockId} 的输入端口 ${port} 未连接`,
        path,
        blockId,
      );
      return undefined;
    }
    if (inc.length > 1) {
      diag(
        unconnectedCode,
        `块 ${blockId} 的输入端口 ${port} 被多条连线驱动（${inc.length} 条）`,
        path,
        blockId,
      );
      return undefined;
    }
    return resolveSource(inc[0]!.from, new Set<string>());
  };

  /** 解析后的组件信号 ID → 契约 PortRef 形态 */
  const signalToPortRef = (signal: string): PortRef => {
    if (signal.startsWith('in:')) return { block: '@input', port: signal.slice(3) };
    if (signal.startsWith('store:')) return { block: 'store', port: signal.slice(6) };
    const sep = signal.lastIndexOf(':');
    return sep > 0
      ? { block: signal.slice(0, sep), port: signal.slice(sep + 1) }
      : { block: signal, port: 'y' };
  };

  // 守卫声明：按外层到内层顺序，把使能信号与 Outport 源解析为展平组件信号
  const guards: ComponentGuard[] | undefined = guardSeeds.length > 0
    ? guardSeeds.map((seed) => {
        // 使能信号来自该实例的合成 Inport 标签输入连线；根使能标签无上游，解析为 in:<name>
        const enableInc = incoming.get(endpointKey(seed.enableLabelId, 'u')) ?? [];
        const enableSignal = enableInc.length > 0
          ? resolveSource(enableInc[0]!.from, new Set<string>()) ?? '0'
          : labels.get(seed.enableLabelId)?.root
            ? `in:${labels.get(seed.enableLabelId)!.name}`
            : '0';
        const outportSources = seed.outports.map((out) => {
          const inc = incoming.get(endpointKey(out.labelId, 'u')) ?? [];
          const signal = inc.length > 0
            ? resolveSource(inc[0]!.from, new Set<string>()) ?? '0'
            : '0';
          return {
            name: out.name,
            source: signalToPortRef(signal),
            initialOutput: out.initialOutput,
            signal,
          };
        });
        return {
          instanceId: seed.instanceId,
          parentGuard: seed.parentGuard,
          guard: seed.guard,
          enableSource: signalToPortRef(enableSignal),
          enableSignal,
          statesWhenEnabling: seed.statesWhenEnabling,
          disabledOutput: seed.disabledOutput,
          initialOutput: seed.initialOutput,
          outportSources: outportSources.map(({ name, source, initialOutput }) => ({ name, source, initialOutput })),
          outportSignals: outportSources.map(({ name, signal, initialOutput }) => ({ name, signal, initialOutput })),
          path: seed.path,
        };
      })
    : undefined;
  if (guards) guards.sort((a, b) => a.guard.split(SEP).length - b.guard.split(SEP).length);

  const blocks: ComponentBlock[] = [];
  for (const raw of sortedRaw) {
    if (raw.type === 'Goto' || raw.type === 'From') continue;
    const ports = prepared.get(raw.id);
    if (!ports || (raw.type === 'Compute' && ports.parsed === undefined)) continue;
    const inputPorts = ports.inputPorts;
    const outputPorts = ports.outputPorts;
    const parsed = ports.parsed;
    const statements = ports.statements;
    const inputs: Record<string, string> = {};
    for (const port of inputPorts) {
      const source =
        raw.type === 'SignalWrite'
          ? sourceOfInput(raw.id, port, raw.path, EXTENDED_DIAGNOSTIC_CODES.E_SIGNAL_UNCONNECTED)
          : sourceOfInput(raw.id, port, raw.path);
      if (source !== undefined) inputs[port] = source;
    }
    blocks.push({
      id: raw.id,
      type: raw.type as ComponentBlock['type'],
      params: raw.params,
      path: raw.path,
      defId: raw.defId,
      inputPorts,
      outputPorts,
      inputs,
      ...(raw.paramRefs ? { paramRefs: raw.paramRefs } : {}),
      ...(parsed ? { parsed } : {}),
      ...(statements ? { statements } : {}),
      ...(raw.guard !== undefined ? { guard: raw.guard } : {}),
    });
  }
  if (failed) return { ok: false, diagnostics };

  // 根边界端口与嵌套标签约束
  const inputs: TargetInput[] = [];
  const outputs: TargetOutput[] = [];
  const labelConstraints: LabelConstraint[] = [];
  const rootLabels = [...labels.values()]
    .filter((label) => label.root)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const label of rootLabels) {
    if (!label.name) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `${label.kind} 标签 ${label.id} 缺少 name`,
        label.path,
        label.id,
      );
      continue;
    }
    if (label.kind === 'Inport') {
      inputs.push({
        name: label.name,
        dtype: label.dtype,
        rawDtype: label.rawDtype,
        blockId: label.id,
        path: label.path,
        ...(label.role ? { role: label.role } : {}),
      });
    } else {
      const inc = incoming.get(endpointKey(label.id, 'u')) ?? [];
      if (inc.length === 0) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `Outport ${label.name}（${label.id}）没有上游驱动`,
          label.path,
          label.id,
        );
        continue;
      }
      if (inc.length > 1) {
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
          `Outport ${label.name}（${label.id}）被多条连线驱动（${inc.length} 条）`,
          label.path,
          label.id,
        );
        continue;
      }
      const source = resolveSource(inc[0]!.from, new Set<string>());
      if (source === undefined) continue;
      outputs.push({
        name: label.name,
        blockId: label.id,
        path: label.path,
        source,
      });
    }
  }
  for (const label of labels.values()) {
    if (label.root) continue;
    const inc = incoming.get(endpointKey(label.id, 'u')) ?? [];
    if (inc.length === 0) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `嵌套子模块接口标签 ${label.id} 没有上游驱动`,
        label.path,
        label.id,
      );
      continue;
    }
    if (inc.length > 1) {
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `嵌套子模块接口标签 ${label.id} 被多条连线驱动（${inc.length} 条）`,
        label.path,
        label.id,
      );
      continue;
    }
    const signal = resolveSource(inc[0]!.from, new Set<string>());
    if (signal === undefined) continue;
    labelConstraints.push({
      blockId: label.id,
      kind: label.kind,
      name: label.name,
      dtype: label.dtype,
      rawDtype: label.rawDtype,
      path: label.path,
      signal,
    });
  }
  if (failed) return { ok: false, diagnostics };
  if (outputs.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        EXTENDED_DIAGNOSTIC_CODES.E_CODEGEN_PORT,
        `代码生成目标 ${options.targetId} 至少需要一个 Outport 输出`,
        `/semantic/subsystems/${escapePointer(options.defId)}/blocks`,
        { origin: { blockId: options.targetId } },
      ),
    );
    return { ok: false, diagnostics };
  }
  // 使能输入恒置于所有输入端口最前面，其余端口沿用既有排序
  const enableInputs = inputs.filter((input) => input.role === 'enable');
  const normalInputs = inputs.filter((input) => input.role !== 'enable').sort(compareLabels);
  outputs.sort(compareLabels);
  return {
    ok: true,
    diagnostics,
    graph: {
      targetId: options.targetId,
      targetDefId: options.defId,
      inputs: [...enableInputs, ...normalInputs],
      outputs,
      blocks,
      constants,
      parameters,
      localParameterTypes,
      labelConstraints,
      ...(guards && guards.length > 0 ? { guards } : {}),
      warnings,
    },
  };
}

export type { Edge };

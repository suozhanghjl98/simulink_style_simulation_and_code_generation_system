/**
 * T02：语义校验与规范化（编译阶段 1 / 冻结签名 ValidateStage）。
 *
 * 无副作用纯函数，不引入全局可变状态、隐式时间访问或跨步记忆：
 *  1. Schema 校验（T00 冻结的 ModelDocument Schema）
 *  2. 注入的 BlockSpec 注册表逐块校验 params（BlockSpec.params 的 JSON Schema 子集）
 *  3. 端口引用完整性（悬空端口、方向不符）
 *  4. 边界元素（inputs / constants / probes / solver）合法性
 * 诊断含 JSON Pointer path 与 origin；错误阻断编译，成功时给出规范化结果。
 *
 * 规范化按「块 ID → 端口名」排序重建边表与节点顺序，剔除几何/颜色等无关字段，
 * 输出 NormalizedSemantic；纯显示段完全不参与（I1）。
 */
import type {
  BlockRegistry,
  BlockSpec,
  Diagnostic,
  DiagnosticCode,
  DiagnosticOrigin,
  JsonSchema,
  Line,
  NormalizedSemantic,
  OutputDecl,
  PortRef,
  Semantic,
  SemanticBlock,
  SemanticConfig,
  ValidateResult,
  ValidateStage,
  ValueType,
} from '@ode/contracts';
// 冻结契约的值侧工具与常量：根 vitest.config.ts 未注册 tsconfig paths 别名，
// 运行时值导入必须走包内相对路径；类型与签名统一走 @ode/contracts 别名。
import {
  EXTENDED_DIAGNOSTIC_CODES,
  VALUE_TYPES,
  schemaVersion,
} from '../../contracts/src/constants';
import { createValidator, type SchemaViolation } from '../../contracts/src/schema';
import { hasErrors, makeDiagnostic } from '../../contracts/src/diagnostics';
import { computePortsFromBody } from '../../blockspecs/src/computePorts';

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** JSON Pointer 构造（转义 ~ 与 /） */
function append(base: string, token: string | number): string {
  return `${base}/${String(token).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function pointer(...tokens: Array<string | number>): string {
  return tokens.reduce<string>((acc, token) => append(acc, token), '');
}

function diag(
  code: DiagnosticCode,
  message: string,
  path: string,
  origin?: DiagnosticOrigin,
): Diagnostic {
  return makeDiagnostic(code, message, path, origin ? { origin } : {});
}

/* --------------------------- 1. 文档 Schema 校验 -------------------------- */

/** 复用 T00 冻结的纯校验函数；模块级不可变常量，无全局可变状态 */
const modelDocumentValidator = createValidator('ModelDocument');

/** 用最小外壳包成 ModelDocument，使 ajv 的 instancePath 天然带 /semantic 前缀 */
function toDocument(semantic: Semantic): UnknownRecord {
  return { schemaVersion, id: '__validate__', name: '__validate__', semantic };
}

function schemaDiagnostics(semantic: Semantic): Diagnostic[] {
  const report = modelDocumentValidator(toDocument(semantic));
  return report.errors.map((violation: SchemaViolation) =>
    diag(EXTENDED_DIAGNOSTIC_CODES.E_SCHEMA, violation.message, violation.path || '/'),
  );
}

/* -------------------- 2. BlockSpec.params 轻量 JSON Schema ----------------- */

function typeOk(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return isRecord(value);
    case 'array':
      return Array.isArray(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | undefined {
  const prefix = '#/definitions/';
  if (!ref.startsWith(prefix)) return undefined;
  const name = ref.slice(prefix.length).replace(/~1/g, '/').replace(/~0/g, '~');
  return root.definitions?.[name];
}

/** 递归校验单个值；path 逐层追加，保证 E_PARAM 可定位到 /semantic/blocks/i/params/key */
function checkSchemaValue(
  value: unknown,
  schema: JsonSchema,
  path: string,
  origin: DiagnosticOrigin,
  out: Diagnostic[],
  root: JsonSchema,
): void {
  const fail = (p: string, message: string): void => {
    out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_PARAM, `${p} ${message}`, p, origin));
  };

  if (typeof schema.$ref === 'string') {
    const target = resolveRef(root, schema.$ref);
    if (target) checkSchemaValue(value, target, path, origin, out, root);
    return;
  }

  const branchErrors = (branch: JsonSchema): Diagnostic[] => {
    const acc: Diagnostic[] = [];
    checkSchemaValue(value, branch, path, origin, acc, root);
    return acc;
  };

  if (schema.enum && !schema.enum.some((entry) => jsonEqual(entry, value))) {
    fail(path, '取值不在 enum 允许集合内');
  }
  if (schema.const !== undefined && !jsonEqual(schema.const, value)) {
    fail(path, '取值必须等于 const');
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeOk(value, type))) {
      fail(path, `类型应为 ${types.join(' | ')}`);
      return;
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail(path, `小于最小值 ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail(path, `大于最大值 ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      fail(path, `必须严格大于 ${schema.exclusiveMinimum}`);
    }
    if (schema.exclusiveMinimum === true && schema.minimum !== undefined && value <= schema.minimum) {
      fail(path, `必须严格大于 ${schema.minimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      fail(path, `必须严格小于 ${schema.exclusiveMaximum}`);
    }
    if (schema.exclusiveMaximum === true && schema.maximum !== undefined && value >= schema.maximum) {
      fail(path, `必须严格小于 ${schema.maximum}`);
    }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail(path, `长度小于 ${schema.minLength}`);
    }
    if (schema.pattern !== undefined) {
      try {
        if (!new RegExp(schema.pattern).test(value)) fail(path, `不匹配 pattern ${schema.pattern}`);
      } catch {
        // 非法正则视为无此约束，不产生误导性诊断
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail(path, `元素数少于 ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail(path, `元素数多于 ${schema.maxItems}`);
    }
    const tuple = Array.isArray(schema.items) ? schema.items : undefined;
    const itemSchema = tuple ? undefined : (schema.items as JsonSchema | undefined);
    value.forEach((item, index) => {
      const child = tuple ? tuple[index] : itemSchema;
      if (child) checkSchemaValue(item, child, append(path, index), origin, out, root);
    });
  }
  if (isRecord(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!(key in value)) fail(append(path, key), `缺少必填参数 ${key}`);
    }
    for (const [key, child] of Object.entries(properties)) {
      if (key in value) checkSchemaValue(value[key], child, append(path, key), origin, out, root);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) fail(append(path, key), `不允许的额外参数 ${key}`);
      }
    } else if (isRecord(schema.additionalProperties)) {
      const extra = schema.additionalProperties as JsonSchema;
      for (const key of Object.keys(value)) {
        if (!(key in properties)) checkSchemaValue(value[key], extra, append(path, key), origin, out, root);
      }
    }
  }
  for (const branch of schema.allOf ?? []) {
    checkSchemaValue(value, branch, path, origin, out, root);
  }
  if (schema.anyOf?.length && !schema.anyOf.some((branch) => branchErrors(branch).length === 0)) {
    fail(path, '不满足 anyOf 的任一分支');
  }
  if (schema.oneOf?.length) {
    const matched = schema.oneOf.filter((branch) => branchErrors(branch).length === 0).length;
    if (matched !== 1) fail(path, `oneOf 命中 ${matched} 个分支（应为 1）`);
  }
}

function paramsDiagnostics(
  params: unknown,
  spec: BlockSpec,
  path: string,
  origin: DiagnosticOrigin,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  checkSchemaValue(params, spec.params, path, origin, out, spec.params);
  return out;
}

/* -------------------------- 3. 逐块 / 端口 / 边界 ------------------------- */

function blockDiagnostics(semantic: Semantic, registry: BlockRegistry): Diagnostic[] {
  const out: Diagnostic[] = [];
  const blocks = asArray<SemanticBlock>(semantic.blocks);
  const seen = new Set<string>();
  blocks.forEach((block, index) => {
    const base = pointer('semantic', 'blocks', index);
    const id = isRecord(block) ? String(block.id ?? '') : '';
    const origin: DiagnosticOrigin = { blockId: id };
    if (id && seen.has(id)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DUPLICATE_ID, `${append(base, 'id')} 块 ID 重复：${id}`, append(base, 'id'), origin));
    }
    if (id) seen.add(id);

    const type = isRecord(block) ? String(block.type ?? '') : '';
    const spec = registry.has(type) ? registry.get(type) : undefined;
    if (!spec) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BLOCK_TYPE, `${append(base, 'type')} 未注册的块类型：${type}`, append(base, 'type'), origin));
      return;
    }
    out.push(...paramsDiagnostics(isRecord(block) ? block.params : {}, spec, append(base, 'params'), origin));
  });
  return out;
}

function cleanRef(value: unknown): PortRef {
  const ref = isRecord(value) ? value : {};
  return { block: String(ref.block ?? ''), port: String(ref.port ?? '') };
}

function portDiagnostics(semantic: Semantic, registry: BlockRegistry): Diagnostic[] {
  const out: Diagnostic[] = [];
  const blocks = asArray<SemanticBlock>(semantic.blocks);
  const byId = new Map<string, SemanticBlock>();
  for (const block of blocks) {
    if (isRecord(block) && typeof block.id === 'string' && !byId.has(block.id)) {
      byId.set(block.id, block);
    }
  }
  const lines = asArray<Line>(semantic.lines);
  const lineIds = new Set<string>();
  lines.forEach((line, index) => {
    const base = pointer('semantic', 'lines', index);
    const lineId = isRecord(line) ? String(line.id ?? '') : '';
    if (lineId && lineIds.has(lineId)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DUPLICATE_ID, `${append(base, 'id')} 连线 ID 重复：${lineId}`, append(base, 'id'), { lineId }));
    }
    if (lineId) lineIds.add(lineId);

    for (const side of ['from', 'to'] as const) {
      const endpoint = isRecord(line) ? (line as UnknownRecord)[side] : undefined;
      const ref = cleanRef(endpoint);
      const origin: DiagnosticOrigin = { lineId, blockId: ref.block, port: ref.port };
      const ep = append(base, side);
      if (!ref.block || !ref.port) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DANGLING_PORT, `${ep} 端点缺少 block / port`, ep, origin));
        continue;
      }
      const target = byId.get(ref.block);
      if (!target) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DANGLING_PORT, `${append(ep, 'block')} 引用了不存在的块 ${ref.block}`, append(ep, 'block'), origin));
        continue;
      }
      const spec = registry.has(String(target.type)) ? registry.get(String(target.type)) : undefined;
      if (!spec) continue; // 类型错误已由 E_BLOCK_TYPE 报告，避免重复噪声
      const direction = side === 'from' ? 'out' : 'in';
      const declared = new Set<string>();
      if (spec.kind === 'compute') {
        // Compute 端口由 Python 函数定义（def 参数 / return 值）派生；
        // 无定义时回退 BlockSpec.ports（真实 Compute 为空，测试注册表可给静态端口）
        const params = isRecord(target.params) ? target.params : {};
        const body = typeof params.body === 'string' ? params.body : '';
        const derived = computePortsFromBody(body);
        if (derived) {
          for (const name of direction === 'in' ? derived.inputs : derived.outputs) declared.add(name);
        } else {
          for (const port of spec.ports) {
            if (port.direction === direction) declared.add(port.name);
          }
        }
      } else {
        for (const port of spec.ports) {
          if (port.direction === direction) declared.add(port.name);
        }
      }
      if (declared.size > 0 && !declared.has(ref.port)) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DANGLING_PORT, `${append(ep, 'port')} 块 ${ref.block} 无 ${direction} 端口 ${ref.port}`, append(ep, 'port'), origin));
      }
    }
  });
  return out;
}

function boundaryDiagnostics(semantic: Semantic): Diagnostic[] {
  const out: Diagnostic[] = [];
  const boundaries: UnknownRecord = isRecord(semantic.boundaries) ? semantic.boundaries : {};
  const config: UnknownRecord = isRecord(semantic.config) ? semantic.config : {};
  const lines = asArray<Line>(semantic.lines);
  const signals = new Set<string>();
  for (const line of lines) {
    if (isRecord(line) && typeof line.id === 'string') signals.add(line.id);
    if (isRecord(line) && typeof line.signal === 'string') signals.add(line.signal);
  }

  // inputs
  const inputs = asArray<UnknownRecord>(boundaries.inputs);
  const inputNames = new Set<string>();
  inputs.forEach((input, index) => {
    const base = pointer('semantic', 'boundaries', 'inputs', index);
    const name = isRecord(input) ? String(input.name ?? '') : '';
    const origin: DiagnosticOrigin = { signal: name };
    if (!name) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'name')} 输入端口缺少 name`, append(base, 'name'), origin));
    } else if (inputNames.has(name)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'name')} 输入端口名重复：${name}`, append(base, 'name'), origin));
    } else {
      inputNames.add(name);
    }
    if (isRecord(input)) {
      const type = String(input.type ?? '');
      if (!VALUE_TYPES.includes(type as (typeof VALUE_TYPES)[number])) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_TYPE, `${append(base, 'type')} 非法输入类型：${type}`, append(base, 'type'), origin));
      }
      if (input.dimension !== undefined && (!Number.isInteger(input.dimension) || (input.dimension as number) < 1)) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'dimension')} dimension 必须为正整数`, append(base, 'dimension'), origin));
      }
    }
  });

  // constants（规范来源 boundaries.constants，兼容别名 semantic.constants）
  for (const [source, table] of [
    [append(pointer('semantic', 'boundaries'), 'constants'), boundaries.constants],
    [append('/semantic', 'constants'), (semantic as unknown as UnknownRecord).constants],
  ] as const) {
    if (!isRecord(table)) continue;
    for (const [key, value] of Object.entries(table)) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(source, key)} 编译器常量必须为有限数值`, append(source, key), { signal: key }));
      }
    }
  }

  // outputs 名称唯一
  const outputs = asArray<UnknownRecord>(
    (semantic as unknown as UnknownRecord).outputs ?? boundaries.outputs,
  );
  const outputNames = new Set<string>();
  outputs.forEach((output, index) => {
    const name = isRecord(output) ? String(output.name ?? '') : '';
    if (name && outputNames.has(name)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${pointer('semantic', 'outputs', index, 'name')} 输出端口名重复：${name}`, pointer('semantic', 'outputs', index, 'name'), { signal: name }));
    }
    if (name) outputNames.add(name);
  });

  // probes：signal 必须指向存在的连线 ID 或信号名
  const probes = asArray<UnknownRecord>(config.probes);
  const probeNames = new Set<string>();
  probes.forEach((probe, index) => {
    const base = pointer('semantic', 'config', 'probes', index);
    const signal = isRecord(probe) ? String(probe.signal ?? '') : '';
    const name = isRecord(probe) ? String(probe.name ?? '') : '';
    const origin: DiagnosticOrigin = { signal, nodeId: name };
    if (!signal || !signals.has(signal)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'signal')} 探针引用了不存在的信号 ${signal}`, append(base, 'signal'), origin));
    }
    if (!name) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'name')} 探针缺少 name`, append(base, 'name'), origin));
    } else if (probeNames.has(name)) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BOUNDARY, `${append(base, 'name')} 探针名重复：${name}`, append(base, 'name'), origin));
    } else {
      probeNames.add(name);
    }
  });

  return out;
}

/* ------------------------------- 4. 规范化 ------------------------------- */

/** 结构化无关字段（几何/颜色/折点等纯显示属性），不进入语义哈希 */
const IRRELEVANT_KEYS = new Set([
  'x', 'y', 'w', 'h', 'style', 'color', 'icon', 'label', 'collapsed', 'points',
]);

function cleanParams(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!IRRELEVANT_KEYS.has(key) && item !== undefined) out[key] = item;
  }
  return out;
}

function cleanBlock(value: unknown): SemanticBlock {
  const raw = isRecord(value) ? value : {};
  const block: SemanticBlock = {
    id: String(raw.id ?? ''),
    type: raw.type as SemanticBlock['type'],
    params: cleanParams(raw.params),
  };
  if (Array.isArray(raw.ports)) {
    block.ports = asArray<PortRef>(raw.ports).filter(isRecord).map(cleanRef);
  }
  return block;
}

function cleanLine(value: unknown): Line {
  const raw = isRecord(value) ? value : {};
  const line: Line = {
    id: String(raw.id ?? ''),
    from: cleanRef(raw.from),
    to: cleanRef(raw.to),
  };
  if (typeof raw.type === 'string') line.type = raw.type as ValueType;
  if (typeof raw.dimension === 'number') line.dimension = raw.dimension;
  if (typeof raw.signal === 'string') line.signal = raw.signal;
  return line;
}

function cleanInput(value: unknown): UnknownRecord {
  const raw = isRecord(value) ? value : {};
  const input: UnknownRecord = { name: String(raw.name ?? ''), type: String(raw.type ?? '') };
  for (const key of ['dimension', 'default', 'tunable']) {
    if (raw[key] !== undefined) input[key] = raw[key];
  }
  return input;
}

function cleanOutput(value: unknown): OutputDecl {
  const raw = isRecord(value) ? value : {};
  const output: OutputDecl = { name: String(raw.name ?? '') };
  if (typeof raw.type === 'string') output.type = raw.type as ValueType;
  if (typeof raw.dimension === 'number') output.dimension = raw.dimension;
  if (typeof raw.slot === 'number') output.slot = raw.slot;
  return output;
}

function cleanProbe(value: unknown): UnknownRecord {
  const raw = isRecord(value) ? value : {};
  const probe: UnknownRecord = { signal: String(raw.signal ?? ''), name: String(raw.name ?? '') };
  for (const key of ['id', 'enabled']) {
    if (raw[key] !== undefined) probe[key] = raw[key];
  }
  return probe;
}

/** 从 ModelDocument 或裸 Semantic 中抽语义段；纯显示段完全不参与 */
function extractSemantic(input: unknown): UnknownRecord {
  if (isRecord(input) && 'semantic' in input && isRecord(input.semantic)) {
    return input.semantic;
  }
  return isRecord(input) ? input : {};
}

function endpointKey(endpoint: unknown): string {
  const ref = cleanRef(endpoint);
  return `${ref.block}\u0000${ref.port}`;
}

/** 与 T00 冻结口径一致：from(block,port) → to(block,port) → line.id */
function lineKey(line: Line): string {
  return [endpointKey(line.from), endpointKey(line.to), String(line.id ?? '')].join('\u0000');
}

function idKey(value: unknown): string {
  return isRecord(value) ? String(value.id ?? '') : '';
}

/**
 * 按「块 ID → 端口名」排序重建边表与节点顺序，去掉无关字段，输出 NormalizedSemantic。
 * 纯函数：复制而非原地排序，输入不被修改；与 contracts 冻结的规范化同口径。
 */
export function normalizeSemantic(input: Semantic | unknown): NormalizedSemantic {
  const raw = extractSemantic(input);

  const blocks = asArray<SemanticBlock>(raw.blocks)
    .map(cleanBlock)
    .sort((a, b) => idKey(a).localeCompare(idKey(b)));

  const lines = asArray<Line>(raw.lines).map(cleanLine).sort((a, b) => {
    const ka = lineKey(a);
    const kb = lineKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const rawBoundaries = isRecord(raw.boundaries) ? raw.boundaries : {};
  const rawConfig = isRecord(raw.config) ? raw.config : {};
  const rawConstants = isRecord(raw.constants) ? raw.constants : {};
  const boundaryConstants = isRecord(rawBoundaries.constants) ? rawBoundaries.constants : {};

  const constants: Record<string, number> = {
    ...(boundaryConstants as Record<string, number>),
    ...(rawConstants as Record<string, number>),
  };

  const inputs = asArray<UnknownRecord>(rawBoundaries.inputs)
    .slice()
    .sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')))
    .map(cleanInput);
  const outputs = asArray<OutputDecl>(raw.outputs ?? rawBoundaries.outputs)
    .slice()
    .sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')))
    .map(cleanOutput);
  const probes = asArray<UnknownRecord>(rawConfig.probes)
    .slice()
    .sort((a, b) =>
      `${String(a?.signal ?? '')}\u0000${String(a?.name ?? '')}`.localeCompare(
        `${String(b?.signal ?? '')}\u0000${String(b?.name ?? '')}`,
      ),
    )
    .map(cleanProbe);

  const boundaries = {
    ...rawBoundaries,
    inputs,
    constants,
    ...(rawBoundaries.outputs ? { outputs } : {}),
  } as unknown as NormalizedSemantic['boundaries'];

  const config = {
    ...rawConfig,
    ...(rawConfig.probes ? { probes } : {}),
  } as unknown as SemanticConfig;

  return {
    blocks,
    lines,
    boundaries,
    config,
    constants,
    outputs,
    blockOrder: blocks.map((block) => String(block?.id ?? '')),
    lineOrder: lines.map((line) => String(line?.id ?? '')),
  };
}

/* ----------------------------- 5. validate 入口 ---------------------------- */

/** 冻结签名 ValidateStage：错误阻断（normalized 省略），成功时给出规范化结果 */
export const validate: ValidateStage = (semantic: Semantic, registry: BlockRegistry): ValidateResult => {
  const diagnostics: Diagnostic[] = [
    ...schemaDiagnostics(semantic),
    ...blockDiagnostics(semantic, registry),
    ...portDiagnostics(semantic, registry),
    ...boundaryDiagnostics(semantic),
  ];
  if (hasErrors(diagnostics)) return { ok: false, diagnostics };
  return { ok: true, diagnostics, normalized: normalizeSemantic(semantic) };
};

export default validate;

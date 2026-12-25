/**
 * `.odem`（B 方案：JSON 重排版）序列化 / 解析 / 规范化等价。
 *
 * 纯函数模块：不依赖 React、store、浏览器全局或 projectFile.ts。
 * 规范依据：docs/12-项目保存格式LLM友好化规划.md §3 / §5。
 *
 * - 顶层固定顺序：format → schemaVersion → id → name → semantic → view(可选)
 * - semantic 固定顺序：blocks → boundaries → config → parameters → constants → outputs → subsystems
 * - 块固定顺序：id → t → p → ports → out → in
 * - lines 拆入对应作用域各块 out / in 双向内联，按 id 配对交叉校验
 */
import {
  BLOCK_TYPES,
  DTYPE_CHOICES,
  FLOAT_DATA_TYPES,
  INT_DATA_TYPES,
  SHAPE_PATTERN,
  SHAPE_SPEC_DESCRIPTION,
  VALUE_TYPES,
  inferArrayShape,
  parseShape,
  type Annotation,
  type BlockType,
  type Boundaries,
  type CodegenConfig,
  type DtypeChoice,
  type FloatDataType,
  type InputDecl,
  type IntDataType,
  type Line,
  type LocalParameterDecl,
  type EnableSpec,
  type ModelDocument,
  type NodeAppearance,
  type OutputDecl,
  type ParameterDecl,
  type PortRef,
  type Probe,
  type Semantic,
  type SemanticBlock,
  type SemanticConfig,
  type SolverConfig,
  type SubsystemDef,
  type ValueType,
  type View,
  type ViewEdge,
  type ViewNode,
} from '@ode/contracts';

/** 文件格式版本标签 */
export const ODEM_FORMAT = 'odem-1';
/** 工程文件扩展名 */
export const ODEM_FILE_EXTENSION = '.odem';

/** 解析结果（成功时可能带双向边不一致告警） */
export type OdemParseResult =
  | { readonly ok: true; readonly document: ModelDocument; readonly warnings?: string[] }
  | { readonly ok: false; readonly error: string };

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 码点序比较，避免 localeCompare 受运行环境区域设置影响 */
function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpLineCanonical(a: Line, b: Line): number {
  return (
    cmpStr(a.from.block, b.from.block) ||
    cmpStr(a.from.port, b.from.port) ||
    cmpStr(a.to.block, b.to.block) ||
    cmpStr(a.to.port, b.to.port) ||
    cmpStr(a.id, b.id)
  );
}

function cmpOut(a: Line, b: Line): number {
  return (
    cmpStr(a.from.port, b.from.port) ||
    cmpStr(a.to.block, b.to.block) ||
    cmpStr(a.to.port, b.to.port) ||
    cmpStr(a.id, b.id)
  );
}

function cmpIn(a: Line, b: Line): number {
  return (
    cmpStr(a.from.block, b.from.block) ||
    cmpStr(a.from.port, b.from.port) ||
    cmpStr(a.to.port, b.to.port) ||
    cmpStr(a.id, b.id)
  );
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** JSON 结构深度相等（对象键顺序无关） */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

/** 按固定键顺序复制已定义字段；undefined 省略，false / '' / 0 / null 均保留 */
function pickDefined<T extends object>(obj: T, keys: readonly (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

class OdemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OdemError';
  }
}

function fail(message: string): never {
  throw new OdemError(message);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${path} 必须是对象`);
  return value;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(`${path} 必须是数组`);
  return value;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(`${path} 必须是字符串`);
  return value;
}

function requireNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${path} 必须是有限数值`);
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(`${path} 必须是布尔值`);
  return value;
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${path} 含未知字段 "${key}"`);
  }
}

function checkEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  const str = requireString(value, path);
  if (!allowed.includes(str as T)) {
    fail(`${path} 取值 "${str}" 非法，仅允许：${allowed.join(' / ')}`);
  }
  return str as T;
}

// ---------------------------------------------------------------------------
// 序列化：serializeOdem
// ---------------------------------------------------------------------------

interface LinePair {
  readonly out: Map<string, Line[]>;
  readonly in: Map<string, Line[]>;
}

function indexLines(
  lines: readonly Line[],
  pair: LinePair,
  scopePath: string,
  blockIds: ReadonlySet<string>,
): void {
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line.id)) {
      fail(`${scopePath}.lines 中重复出现连线 id "${line.id}"`);
    }
    seen.add(line.id);
    if (!blockIds.has(line.from.block)) {
      fail(`${scopePath}.lines 中连线 "${line.id}" 的源块 "${line.from.block}" 不存在`);
    }
    if (!blockIds.has(line.to.block)) {
      fail(`${scopePath}.lines 中连线 "${line.id}" 的目标块 "${line.to.block}" 不存在`);
    }
    const outList = pair.out.get(line.from.block) ?? [];
    outList.push(line);
    pair.out.set(line.from.block, outList);
    const inList = pair.in.get(line.to.block) ?? [];
    inList.push(line);
    pair.in.set(line.to.block, inList);
  }
}

function encodeLineDetails(line: Line): Record<string, unknown> {
  const rec: Record<string, unknown> = {};
  if (line.signal !== undefined) rec.sig = line.signal;
  if (line.type !== undefined) rec.ty = line.type;
  if (line.dimension !== undefined) rec.d = line.dimension;
  if (line.shape !== undefined) rec.shape = line.shape;
  return rec;
}

function encodeOut(line: Line): Record<string, unknown> {
  return {
    i: line.id,
    fp: line.from.port,
    tb: line.to.block,
    tp: line.to.port,
    ...encodeLineDetails(line),
  };
}

function encodeIn(line: Line): Record<string, unknown> {
  return {
    i: line.id,
    sb: line.from.block,
    fp: line.from.port,
    tp: line.to.port,
    ...encodeLineDetails(line),
  };
}

function encodeBlock(
  block: SemanticBlock,
  pair: LinePair,
  blockPath: string,
): Record<string, unknown> {
  if (!isRecord(block)) fail(`${blockPath} 必须是对象`);
  const outs = (pair.out.get(block.id) ?? []).slice().sort(cmpOut);
  const ins = (pair.in.get(block.id) ?? []).slice().sort(cmpIn);
  const rec: Record<string, unknown> = {
    id: block.id,
    t: block.type,
    p: block.params,
  };
  if (block.ports !== undefined) rec.ports = block.ports;
  if (outs.length > 0) rec.out = outs.map(encodeOut);
  if (ins.length > 0) rec.in = ins.map(encodeIn);
  return rec;
}

/** ModelDocument → 紧凑 .odem 文本（无缩进、无空格；format 首键、view 末键） */
export function serializeOdem(doc: ModelDocument): string {
  const semantic = doc.semantic;
  const rootPair: LinePair = { out: new Map(), in: new Map() };
  indexLines(
    semantic.lines,
    rootPair,
    'semantic',
    new Set(semantic.blocks.map((block) => block.id)),
  );

  const outSemantic: Record<string, unknown> = {
    blocks: semantic.blocks.map((block, index) =>
      encodeBlock(block, rootPair, `semantic.blocks[${index}]`),
    ),
    boundaries: semantic.boundaries,
    config: semantic.config,
  };
  if (semantic.parameters !== undefined) outSemantic.parameters = semantic.parameters;
  if (semantic.constants !== undefined) outSemantic.constants = semantic.constants;
  if (semantic.outputs !== undefined) outSemantic.outputs = semantic.outputs;
  if (semantic.subsystems !== undefined) {
    const subsystems: Record<string, unknown> = {};
    for (const [defId, def] of Object.entries(semantic.subsystems)) {
      const defPath = `semantic.subsystems[${JSON.stringify(defId)}]`;
      const defPair: LinePair = { out: new Map(), in: new Map() };
      indexLines(def.lines, defPair, defPath, new Set(def.blocks.map((block) => block.id)));
      const encodedDef: Record<string, unknown> = {};
      if (def.name !== undefined) encodedDef.name = def.name;
      if (def.parameters !== undefined) encodedDef.parameters = def.parameters;
      if (def.enable !== undefined) encodedDef.enable = def.enable;
      encodedDef.blocks = def.blocks.map((block, index) =>
        encodeBlock(block, defPair, `${defPath}.blocks[${index}]`),
      );
      subsystems[defId] = encodedDef;
    }
    outSemantic.subsystems = subsystems;
  }

  const root: Record<string, unknown> = {
    format: ODEM_FORMAT,
    schemaVersion: doc.schemaVersion,
    id: doc.id,
    name: doc.name,
    semantic: outSemantic,
  };
  if (doc.view !== undefined) root.view = doc.view;
  return JSON.stringify(root);
}

// ---------------------------------------------------------------------------
// 解析：parseOdem（严格模式 + 开放字典豁免 + 双向边配对）
// ---------------------------------------------------------------------------

const ROOT_KEYS = ['format', 'schemaVersion', 'id', 'name', 'semantic', 'view'] as const;
const SEMANTIC_KEYS = [
  'blocks',
  'lines',
  'boundaries',
  'config',
  'parameters',
  'constants',
  'outputs',
  'subsystems',
] as const;
const BLOCK_KEYS = ['id', 't', 'p', 'ports', 'out', 'in'] as const;
const PORT_REF_KEYS = ['block', 'port'] as const;
const OUT_EDGE_KEYS = ['i', 'fp', 'tb', 'tp', 'sig', 'ty', 'd', 'shape'] as const;
const IN_EDGE_KEYS = ['i', 'sb', 'fp', 'tp', 'sig', 'ty', 'd', 'shape'] as const;
const BOUNDARIES_KEYS = ['inputs', 'constants', 'outputs'] as const;
const INPUT_DECL_KEYS = ['name', 'type', 'dimension', 'default', 'tunable', 'dtype', 'shape'] as const;
const OUTPUT_DECL_KEYS = ['name', 'type', 'dimension', 'slot', 'dtype', 'shape'] as const;
const CONFIG_KEYS = ['solver', 'probes', 'codegen'] as const;
const SOLVER_KEYS = [
  'type',
  'h',
  'step',
  'stop',
  'tolerance',
  'absTol',
  'relTol',
  'minStep',
  'maxStep',
  'order',
  'adaptiveRollback',
  'precisionMode',
] as const;
const PROBE_KEYS = ['id', 'signal', 'name', 'enabled', 'group'] as const;
const CODEGEN_KEYS = ['targets', 'defaultInt', 'defaultFloat'] as const;
const PARAMETER_DECL_KEYS = ['value', 'type', 'tunable', 'shape', 'kind'] as const;
const LOCAL_PARAMETER_DECL_KEYS = ['type', 'default', 'external'] as const;
const SUBSYSTEM_DEF_KEYS = ['name', 'parameters', 'enable', 'blocks'] as const;
const ENABLE_SPEC_KEYS = [
  'portName', 'statesWhenEnabling', 'disabledOutput', 'initialOutput',
] as const;
const ENABLE_POLICIES = ['hold', 'reset'] as const;
const VIEW_KEYS = ['nodes', 'edges', 'annotations', 'subsystems'] as const;
const VIEW_NODE_KEYS = [
  'id',
  'x',
  'y',
  'w',
  'h',
  'style',
  'icon',
  'label',
  'collapsed',
  'portLabelsVisible',
  'appearance',
] as const;
const APPEARANCE_KEYS = ['background', 'border', 'text'] as const;
const VIEW_EDGE_KEYS = ['id', 'points'] as const;
const ANNOTATION_KEYS = ['id', 'text', 'x', 'y'] as const;

type OptionalNumber = number | undefined;

function parseOptionalNumber(obj: Record<string, unknown>, key: string, path: string): OptionalNumber {
  return obj[key] === undefined ? undefined : requireNumber(obj[key], `${path}.${key}`);
}

function parseOptionalBoolean(obj: Record<string, unknown>, key: string, path: string): boolean | undefined {
  return obj[key] === undefined ? undefined : requireBoolean(obj[key], `${path}.${key}`);
}

function parseOptionalString(obj: Record<string, unknown>, key: string, path: string): string | undefined {
  return obj[key] === undefined ? undefined : requireString(obj[key], `${path}.${key}`);
}

/** ShapeSpec 字段校验：语法用 SHAPE_PATTERN，容量/范围用 parseShape */
function parseOptionalShape(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const fieldPath = `${path}.${key}`;
  const value = obj[key];
  if (value === undefined) return undefined;
  const spec = requireString(value, fieldPath);
  if (!SHAPE_PATTERN.test(spec)) {
    fail(`${fieldPath} 取值 "${spec}" 非法，须符合 ${SHAPE_SPEC_DESCRIPTION}`);
  }
  try {
    parseShape(spec);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`${fieldPath} 取值 "${spec}" 非法：${detail}`);
  }
  return spec;
}

function parseFiniteNumberArray(value: unknown, path: string): number[] {
  const arr = requireArray(value, path);
  return arr.map((item, index) => requireNumber(item, `${path}[${index}]`));
}

/** 行主序 JSON 数值字面量：number | number[] | number[][]；有限数值、等长行 */
function parseNumericInitialValue(value: unknown, path: string): number | number[] | number[][] {
  if (!Array.isArray(value)) return requireNumber(value, path);
  if (value.length === 0) fail(`${path} 不能为空数组`);
  let out: number[] | number[][];
  if (Array.isArray(value[0])) {
    const cols = value[0].length;
    if (cols === 0) fail(`${path} 二维数组首行不能为空`);
    out = value.map((row, index) => {
      const rowPath = `${path}[${index}]`;
      if (!Array.isArray(row)) fail(`${rowPath} 必须是数组（禁止锯齿/混合层次）`);
      if (row.length !== cols) fail(`${rowPath} 长度 ${row.length} 与首行长度 ${cols} 不一致`);
      return parseFiniteNumberArray(row, rowPath);
    });
  } else {
    out = parseFiniteNumberArray(value, path);
  }
  try {
    inferArrayShape(out);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`${path} 非法：${detail}`);
  }
  return out;
}

/** InputDecl.default：number | number[]（与契约类型一致） */
function parseInputDefault(value: unknown, path: string): number | number[] {
  if (!Array.isArray(value)) return requireNumber(value, path);
  return parseFiniteNumberArray(value, path);
}

function parsePortRef(value: unknown, path: string): PortRef {
  const obj = requireRecord(value, path);
  checkKeys(obj, PORT_REF_KEYS, path);
  return {
    block: requireString(obj.block, `${path}.block`),
    port: requireString(obj.port, `${path}.port`),
  };
}

function parseLineDetails(obj: Record<string, unknown>, path: string): {
  signal?: string;
  type?: ValueType;
  dimension?: number;
  shape?: string;
} {
  return {
    ...(obj.sig === undefined ? {} : { signal: requireString(obj.sig, `${path}.sig`) }),
    ...(obj.ty === undefined ? {} : { type: checkEnum(obj.ty, VALUE_TYPES, `${path}.ty`) }),
    ...(obj.d === undefined ? {} : { dimension: requireNumber(obj.d, `${path}.d`) }),
    ...(obj.shape === undefined ? {} : { shape: parseOptionalShape(obj, 'shape', path) }),
  };
}

interface EdgeEntry {
  readonly line: Line;
  readonly path: string;
}

function parseEdgeMap(
  rows: unknown[],
  hostKey: 'from.block' | 'to.block',
  hostId: string,
  scopePath: string,
  listPath: string,
): Map<string, EdgeEntry> {
  const map = new Map<string, EdgeEntry>();
  const allowed = hostKey === 'from.block' ? OUT_EDGE_KEYS : IN_EDGE_KEYS;
  for (let index = 0; index < rows.length; index += 1) {
    const rowPath = `${listPath}[${index}]`;
    const row = requireRecord(rows[index], rowPath);
    checkKeys(row, allowed, rowPath);
    const id = requireString(row.i, `${rowPath}.i`);
    const fp = requireString(row.fp, `${rowPath}.fp`);
    const tp = requireString(row.tp, `${rowPath}.tp`);
    const details = parseLineDetails(row, rowPath);
    let from: PortRef;
    let to: PortRef;
    if (hostKey === 'from.block') {
      const tb = requireString(row.tb, `${rowPath}.tb`);
      from = { block: hostId, port: fp };
      to = { block: tb, port: tp };
    } else {
      const sb = requireString(row.sb, `${rowPath}.sb`);
      from = { block: sb, port: fp };
      to = { block: hostId, port: tp };
    }
    if (map.has(id)) {
      fail(`${scopePath} 中重复出现连线 id "${id}"（${hostKey === 'from.block' ? 'out' : 'in'} 侧）`);
    }
    map.set(id, { line: { id, from, to, ...details }, path: rowPath });
  }
  return map;
}

function lineDifferences(outLine: Line, inLine: Line): string[] {
  const pairs: Array<[string, unknown, unknown]> = [
    ['from.block', outLine.from.block, inLine.from.block],
    ['from.port', outLine.from.port, inLine.from.port],
    ['to.block', outLine.to.block, inLine.to.block],
    ['to.port', outLine.to.port, inLine.to.port],
    ['signal', outLine.signal, inLine.signal],
    ['type', outLine.type, inLine.type],
    ['dimension', outLine.dimension, inLine.dimension],
    ['shape', outLine.shape, inLine.shape],
  ];
  return pairs
    .filter(([, a, b]) => a !== b)
    .map(([key, a, b]) => `${key}(out=${describeValue(a)}, in=${describeValue(b)})`);
}

/**
 * 解析一个作用域（根或单个 SubsystemDef）的块 + 双向内联边，按 id 配对交叉校验。
 * 冲突以 out 为准并写告警；单侧缺失或同作用域重复 id 报错。
 */
function parseScopeBlocks(
  value: unknown,
  scopePath: string,
  warnings: string[],
): { blocks: SemanticBlock[]; lines: Line[] } {
  const rows = requireArray(value, `${scopePath}.blocks`);
  const blocks: SemanticBlock[] = [];
  const outRows = new Map<string, EdgeEntry>();
  const inRows = new Map<string, EdgeEntry>();

  for (let index = 0; index < rows.length; index += 1) {
    const blockPath = `${scopePath}.blocks[${index}]`;
    const raw = requireRecord(rows[index], blockPath);
    checkKeys(raw, BLOCK_KEYS, blockPath);
    const id = requireString(raw.id, `${blockPath}.id`);
    const type = checkEnum(raw.t, BLOCK_TYPES, `${blockPath}.t`);
    // 容器类必填：SemanticBlock.p 缺省构造 {}
    const params = raw.p === undefined ? {} : requireRecord(raw.p, `${blockPath}.p`);
    const block: SemanticBlock = { id, type, params };
    if (raw.ports !== undefined) {
      block.ports = requireArray(raw.ports, `${blockPath}.ports`).map((port, portIndex) =>
        parsePortRef(port, `${blockPath}.ports[${portIndex}]`),
      );
    }
    if (raw.out !== undefined) {
      const outListPath = `${blockPath}.out`;
      const outEntries = parseEdgeMap(
        requireArray(raw.out, outListPath),
        'from.block',
        id,
        scopePath,
        outListPath,
      );
      for (const [lineId, entry] of outEntries) {
        if (outRows.has(lineId)) {
          fail(`${scopePath} 中重复出现连线 id "${lineId}"（out 侧）`);
        }
        outRows.set(lineId, entry);
      }
    }
    if (raw.in !== undefined) {
      const inListPath = `${blockPath}.in`;
      const inEntries = parseEdgeMap(
        requireArray(raw.in, inListPath),
        'to.block',
        id,
        scopePath,
        inListPath,
      );
      for (const [lineId, entry] of inEntries) {
        if (inRows.has(lineId)) {
          fail(`${scopePath} 中重复出现连线 id "${lineId}"（in 侧）`);
        }
        inRows.set(lineId, entry);
      }
    }
    blocks.push(block);
  }

  // 按 id 配对：两侧各自重建完整 Line，四元组与 sig/ty/d 须逐字段一致
  for (const [lineId, inEntry] of inRows) {
    if (!outRows.has(lineId)) {
      fail(`${scopePath} 中连线 "${lineId}" 只有 in 侧，缺少对应的 out 侧（${inEntry.path}）`);
    }
  }
  const lines: Line[] = [];
  for (const [lineId, outEntry] of outRows) {
    const inEntry = inRows.get(lineId);
    if (!inEntry) {
      fail(`${scopePath} 中连线 "${lineId}" 只有 out 侧，缺少对应的 in 侧（${outEntry.path}）`);
    }
    const diffs = lineDifferences(outEntry.line, inEntry.line);
    if (diffs.length > 0) {
      warnings.push(
        `${scopePath} 中连线 "${lineId}" 的 out 与 in 双侧不一致，已按先出现的 out 行为准：${diffs.join('；')}`,
      );
    }
    lines.push(outEntry.line);
  }
  lines.sort(cmpLineCanonical);
  return { blocks, lines };
}

function parseNumberDict(value: unknown, path: string): Record<string, number> {
  const obj = requireRecord(value, path);
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(obj)) {
    out[key] = requireNumber(entry, `${path}[${JSON.stringify(key)}]`);
  }
  return out;
}

function parseInputDecl(value: unknown, path: string): InputDecl {
  const obj = requireRecord(value, path);
  checkKeys(obj, INPUT_DECL_KEYS, path);
  return {
    name: requireString(obj.name, `${path}.name`),
    type: checkEnum(obj.type, VALUE_TYPES, `${path}.type`),
    ...(obj.dimension === undefined ? {} : { dimension: requireNumber(obj.dimension, `${path}.dimension`) }),
    ...(obj.default === undefined ? {} : { default: parseInputDefault(obj.default, `${path}.default`) }),
    ...(obj.tunable === undefined ? {} : { tunable: requireBoolean(obj.tunable, `${path}.tunable`) }),
    ...(obj.dtype === undefined ? {} : { dtype: checkEnum(obj.dtype, DTYPE_CHOICES, `${path}.dtype`) }),
    ...(obj.shape === undefined ? {} : { shape: parseOptionalShape(obj, 'shape', path) }),
  };
}

function parseOutputDecl(value: unknown, path: string): OutputDecl {
  const obj = requireRecord(value, path);
  checkKeys(obj, OUTPUT_DECL_KEYS, path);
  return {
    name: requireString(obj.name, `${path}.name`),
    ...(obj.type === undefined ? {} : { type: checkEnum(obj.type, VALUE_TYPES, `${path}.type`) }),
    ...(obj.dimension === undefined ? {} : { dimension: requireNumber(obj.dimension, `${path}.dimension`) }),
    ...(obj.slot === undefined ? {} : { slot: requireNumber(obj.slot, `${path}.slot`) }),
    ...(obj.dtype === undefined ? {} : { dtype: checkEnum(obj.dtype, DTYPE_CHOICES, `${path}.dtype`) }),
    ...(obj.shape === undefined ? {} : { shape: parseOptionalShape(obj, 'shape', path) }),
  };
}

function parseOutputDecls(value: unknown, path: string): OutputDecl[] {
  return requireArray(value, path).map((item, index) =>
    parseOutputDecl(item, `${path}[${index}]`),
  );
}

function parseBoundaries(value: unknown, path: string): Boundaries {
  const obj = requireRecord(value, path);
  checkKeys(obj, BOUNDARIES_KEYS, path);
  return {
    inputs:
      obj.inputs === undefined
        ? []
        : requireArray(obj.inputs, `${path}.inputs`).map((item, index) =>
            parseInputDecl(item, `${path}.inputs[${index}]`),
          ),
    constants: obj.constants === undefined ? {} : parseNumberDict(obj.constants, `${path}.constants`),
    ...(obj.outputs === undefined ? {} : { outputs: parseOutputDecls(obj.outputs, `${path}.outputs`) }),
  };
}

function parseSolver(value: unknown, path: string): SolverConfig {
  const obj = requireRecord(value, path);
  checkKeys(obj, SOLVER_KEYS, path);
  const solver: SolverConfig = {
    type: requireString(obj.type, `${path}.type`),
  };
  for (const key of ['h', 'step', 'stop', 'tolerance', 'absTol', 'relTol', 'minStep', 'maxStep'] as const) {
    const num = parseOptionalNumber(obj, key, path);
    if (num !== undefined) solver[key] = num;
  }
  const order = parseOptionalNumber(obj, 'order', path);
  if (order !== undefined) solver.order = order;
  const adaptiveRollback = parseOptionalBoolean(obj, 'adaptiveRollback', path);
  if (adaptiveRollback !== undefined) solver.adaptiveRollback = adaptiveRollback;
  const precisionMode = parseOptionalString(obj, 'precisionMode', path);
  if (precisionMode !== undefined) {
    solver.precisionMode = checkEnum(precisionMode, ['strict', 'fast'] as const, `${path}.precisionMode`);
  }
  return solver;
}

function parseProbe(value: unknown, path: string): Probe {
  const obj = requireRecord(value, path);
  checkKeys(obj, PROBE_KEYS, path);
  return {
    ...(obj.id === undefined ? {} : { id: requireString(obj.id, `${path}.id`) }),
    signal: requireString(obj.signal, `${path}.signal`),
    name: requireString(obj.name, `${path}.name`),
    ...(obj.enabled === undefined ? {} : { enabled: requireBoolean(obj.enabled, `${path}.enabled`) }),
    ...(obj.group === undefined ? {} : { group: requireString(obj.group, `${path}.group`) }),
  };
}

function parseCodegen(value: unknown, path: string): CodegenConfig {
  const obj = requireRecord(value, path);
  checkKeys(obj, CODEGEN_KEYS, path);
  return {
    // 容器类必填：CodegenConfig.targets 缺省构造 []
    targets:
      obj.targets === undefined
        ? []
        : requireArray(obj.targets, `${path}.targets`).map((item, index) =>
            requireString(item, `${path}.targets[${index}]`),
          ),
    ...(obj.defaultInt === undefined
      ? {}
      : { defaultInt: checkEnum(obj.defaultInt, INT_DATA_TYPES, `${path}.defaultInt`) }),
    ...(obj.defaultFloat === undefined
      ? {}
      : { defaultFloat: checkEnum(obj.defaultFloat, FLOAT_DATA_TYPES, `${path}.defaultFloat`) }),
  };
}

function parseConfig(value: unknown, path: string): SemanticConfig {
  const obj = requireRecord(value, path);
  checkKeys(obj, CONFIG_KEYS, path);
  if (obj.solver === undefined) fail(`${path}.solver 为必填项（缺少标量必填字段 solver.type）`);
  return {
    solver: parseSolver(obj.solver, `${path}.solver`),
    ...(obj.probes === undefined
      ? {}
      : {
          probes: requireArray(obj.probes, `${path}.probes`).map((item, index) =>
            parseProbe(item, `${path}.probes[${index}]`),
          ),
        }),
    ...(obj.codegen === undefined ? {} : { codegen: parseCodegen(obj.codegen, `${path}.codegen`) }),
  };
}

function parseParameters(value: unknown, path: string): Record<string, ParameterDecl> {
  const obj = requireRecord(value, path);
  const out: Record<string, ParameterDecl> = {};
  for (const [name, entry] of Object.entries(obj)) {
    const entryPath = `${path}[${JSON.stringify(name)}]`;
    const decl = requireRecord(entry, entryPath);
    checkKeys(decl, PARAMETER_DECL_KEYS, entryPath);
    out[name] = {
      value: parseNumericInitialValue(decl.value, `${entryPath}.value`),
      type: checkEnum(decl.type, DTYPE_CHOICES, `${entryPath}.type`),
      ...(decl.shape === undefined
        ? {}
        : { shape: parseOptionalShape(decl, 'shape', entryPath) }),
      ...(decl.kind === undefined
        ? {}
        : { kind: checkEnum(decl.kind, ['constant', 'parameter'] as const, `${entryPath}.kind`) }),
      ...(decl.tunable === undefined
        ? {}
        : { tunable: requireBoolean(decl.tunable, `${entryPath}.tunable`) }),
    };
  }
  return out;
}

function parseLocalParameters(
  value: unknown,
  path: string,
): Record<string, LocalParameterDecl> {
  const obj = requireRecord(value, path);
  const out: Record<string, LocalParameterDecl> = {};
  for (const [name, entry] of Object.entries(obj)) {
    const entryPath = `${path}[${JSON.stringify(name)}]`;
    const decl = requireRecord(entry, entryPath);
    checkKeys(decl, LOCAL_PARAMETER_DECL_KEYS, entryPath);
    out[name] = {
      type: checkEnum(decl.type, DTYPE_CHOICES, `${entryPath}.type`),
      ...(decl.default === undefined
        ? {}
        : { default: requireNumber(decl.default, `${entryPath}.default`) }),
      ...(decl.external === undefined
        ? {}
        : { external: requireBoolean(decl.external, `${entryPath}.external`) }),
    };
  }
  return out;
}

function parseEnableSpec(value: unknown, path: string): EnableSpec {
  const obj = requireRecord(value, path);
  checkKeys(obj, ENABLE_SPEC_KEYS, path);
  const out: EnableSpec = {};
  if (obj.portName !== undefined) {
    const name = requireString(obj.portName, `${path}.portName`);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${path}.portName 必须是合法标识符`);
    out.portName = name;
  }
  if (obj.statesWhenEnabling !== undefined) {
    out.statesWhenEnabling = checkEnum(
      obj.statesWhenEnabling, ENABLE_POLICIES, `${path}.statesWhenEnabling`,
    );
  }
  if (obj.disabledOutput !== undefined) {
    out.disabledOutput = checkEnum(
      obj.disabledOutput, ENABLE_POLICIES, `${path}.disabledOutput`,
    );
  }
  if (obj.initialOutput !== undefined) {
    out.initialOutput = requireNumber(obj.initialOutput, `${path}.initialOutput`);
  }
  return out;
}

function parseSubsystems(
  value: unknown,
  path: string,
  warnings: string[],
): Record<string, SubsystemDef> {
  const obj = requireRecord(value, path);
  const out: Record<string, SubsystemDef> = {};
  for (const [defId, entry] of Object.entries(obj)) {
    const defPath = `${path}[${JSON.stringify(defId)}]`;
    const def = requireRecord(entry, defPath);
    checkKeys(def, SUBSYSTEM_DEF_KEYS, defPath);
    const scope = parseScopeBlocks(def.blocks ?? [], defPath, warnings);
    const parsed: SubsystemDef = {
      blocks: scope.blocks,
      lines: scope.lines,
    };
    if (def.name !== undefined) parsed.name = requireString(def.name, `${defPath}.name`);
    if (def.parameters !== undefined) {
      parsed.parameters = parseLocalParameters(def.parameters, `${defPath}.parameters`);
    }
    if (def.enable !== undefined) parsed.enable = parseEnableSpec(def.enable, `${defPath}.enable`);
    // 固定输出键顺序：name → parameters → enable → blocks → lines
    out[defId] = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.parameters !== undefined ? { parameters: parsed.parameters } : {}),
      ...(parsed.enable !== undefined ? { enable: parsed.enable } : {}),
      blocks: parsed.blocks,
      lines: parsed.lines,
    };
  }
  return out;
}

function parseAppearance(value: unknown, path: string): NodeAppearance {
  const obj = requireRecord(value, path);
  checkKeys(obj, APPEARANCE_KEYS, path);
  return {
    ...(obj.background === undefined ? {} : { background: requireString(obj.background, `${path}.background`) }),
    ...(obj.border === undefined ? {} : { border: requireString(obj.border, `${path}.border`) }),
    ...(obj.text === undefined ? {} : { text: requireString(obj.text, `${path}.text`) }),
  };
}

function parseViewNode(value: unknown, path: string): ViewNode {
  const obj = requireRecord(value, path);
  checkKeys(obj, VIEW_NODE_KEYS, path);
  const node: ViewNode = {
    id: requireString(obj.id, `${path}.id`),
    x: requireNumber(obj.x, `${path}.x`),
    y: requireNumber(obj.y, `${path}.y`),
  };
  for (const key of ['w', 'h'] as const) {
    const num = parseOptionalNumber(obj, key, path);
    if (num !== undefined) node[key] = num;
  }
  for (const key of ['style', 'icon', 'label'] as const) {
    const str = parseOptionalString(obj, key, path);
    if (str !== undefined) node[key] = str;
  }
  const collapsed = parseOptionalBoolean(obj, 'collapsed', path);
  if (collapsed !== undefined) node.collapsed = collapsed;
  // portLabelsVisible 缺省语义与显式 false 不等价，绝不补默认值
  const portLabelsVisible = parseOptionalBoolean(obj, 'portLabelsVisible', path);
  if (portLabelsVisible !== undefined) node.portLabelsVisible = portLabelsVisible;
  if (obj.appearance !== undefined) {
    node.appearance = parseAppearance(obj.appearance, `${path}.appearance`);
  }
  return node;
}

function parseViewEdge(value: unknown, path: string): ViewEdge {
  const obj = requireRecord(value, path);
  checkKeys(obj, VIEW_EDGE_KEYS, path);
  const edge: ViewEdge = { id: requireString(obj.id, `${path}.id`) };
  if (obj.points !== undefined) {
    edge.points = requireArray(obj.points, `${path}.points`).map((point, pointIndex) => {
      const pointPath = `${path}.points[${pointIndex}]`;
      const pair = requireArray(point, pointPath);
      if (pair.length !== 2) fail(`${pointPath} 必须是 [x, y] 二元组`);
      return [requireNumber(pair[0], `${pointPath}[0]`), requireNumber(pair[1], `${pointPath}[1]`)] as [
        number,
        number,
      ];
    });
  }
  return edge;
}

function parseAnnotation(value: unknown, path: string): Annotation {
  const obj = requireRecord(value, path);
  checkKeys(obj, ANNOTATION_KEYS, path);
  return {
    ...(obj.id === undefined ? {} : { id: requireString(obj.id, `${path}.id`) }),
    ...(obj.text === undefined ? {} : { text: requireString(obj.text, `${path}.text`) }),
    ...(obj.x === undefined ? {} : { x: requireNumber(obj.x, `${path}.x`) }),
    ...(obj.y === undefined ? {} : { y: requireNumber(obj.y, `${path}.y`) }),
  };
}

function parseView(value: unknown, path: string): View {
  const obj = requireRecord(value, path);
  checkKeys(obj, VIEW_KEYS, path);
  const view: View = {};
  if (obj.nodes !== undefined) {
    view.nodes = requireArray(obj.nodes, `${path}.nodes`).map((item, index) =>
      parseViewNode(item, `${path}.nodes[${index}]`),
    );
  }
  if (obj.edges !== undefined) {
    view.edges = requireArray(obj.edges, `${path}.edges`).map((item, index) =>
      parseViewEdge(item, `${path}.edges[${index}]`),
    );
  }
  if (obj.annotations !== undefined) {
    view.annotations = requireArray(obj.annotations, `${path}.annotations`).map((item, index) =>
      parseAnnotation(item, `${path}.annotations[${index}]`),
    );
  }
  if (obj.subsystems !== undefined) {
    const subViews = requireRecord(obj.subsystems, `${path}.subsystems`);
    const out: Record<string, View> = {};
    for (const [defId, subView] of Object.entries(subViews)) {
      out[defId] = parseView(subView, `${path}.subsystems[${JSON.stringify(defId)}]`);
    }
    view.subsystems = out;
  }
  return view;
}

function parseDocument(root: Record<string, unknown>, warnings: string[]): ModelDocument {
  checkKeys(root, ROOT_KEYS, '根对象');
  const semanticRaw = requireRecord(root.semantic, 'semantic');
  checkKeys(semanticRaw, SEMANTIC_KEYS, 'semantic');
  const scope = parseScopeBlocks(semanticRaw.blocks ?? [], 'semantic', warnings);
  const semantic: Semantic = {
    blocks: scope.blocks,
    lines: scope.lines,
    boundaries:
      semanticRaw.boundaries === undefined
        ? { inputs: [], constants: {} }
        : parseBoundaries(semanticRaw.boundaries, 'semantic.boundaries'),
    config: parseConfig(semanticRaw.config, 'semantic.config'),
  };
  if (semanticRaw.parameters !== undefined) {
    semantic.parameters = parseParameters(semanticRaw.parameters, 'semantic.parameters');
  }
  if (semanticRaw.constants !== undefined) {
    semantic.constants = parseNumberDict(semanticRaw.constants, 'semantic.constants');
  }
  if (semanticRaw.outputs !== undefined) {
    semantic.outputs = parseOutputDecls(semanticRaw.outputs, 'semantic.outputs');
  }
  if (semanticRaw.subsystems !== undefined) {
    semantic.subsystems = parseSubsystems(semanticRaw.subsystems, 'semantic.subsystems', warnings);
  }
  const doc: ModelDocument = {
    schemaVersion: requireString(root.schemaVersion, 'schemaVersion'),
    id: requireString(root.id, 'id'),
    name: requireString(root.name, 'name'),
    semantic,
  };
  if (root.view !== undefined) doc.view = parseView(root.view, 'view');
  return doc;
}

/** .odem 文本 → ModelDocument；任何非法输入返回可读中文错误而非抛异常 */
export function parseOdem(text: string): OdemParseResult {
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, error: '工程文件内容为空' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `不是有效的 JSON：${detail}` };
  }
  if (!isRecord(raw)) {
    return { ok: false, error: '工程文档必须是 JSON 对象' };
  }
  if (!Object.prototype.hasOwnProperty.call(raw, 'format')) {
    return { ok: false, error: '不支持的工程格式版本：缺少 format 标签（本解析器仅支持 odem-1）' };
  }
  if (raw.format !== ODEM_FORMAT) {
    return { ok: false, error: `不支持的工程格式版本：${describeValue(raw.format)}` };
  }
  const warnings: string[] = [];
  try {
    const document = parseDocument(raw, warnings);
    return warnings.length > 0 ? { ok: true, document, warnings } : { ok: true, document };
  } catch (error) {
    if (error instanceof OdemError) return { ok: false, error: error.message };
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `解析 .odem 工程失败：${detail}` };
  }
}

// ---------------------------------------------------------------------------
// 规范化等价：canonicalize（§5 三条归一）
// ---------------------------------------------------------------------------

function canonicalizeBlock(block: SemanticBlock): SemanticBlock {
  const out: SemanticBlock = {
    id: block.id,
    type: block.type,
    params: deepClone(block.params ?? {}),
  };
  if (Array.isArray(block.ports) && block.ports.length > 0) {
    out.ports = block.ports.map((port) => pickDefined(port, PORT_REF_KEYS) as PortRef);
  }
  return out;
}

function canonicalizeLine(line: Line): Line {
  const out: Line = {
    id: line.id,
    from: pickDefined(line.from, PORT_REF_KEYS) as PortRef,
    to: pickDefined(line.to, PORT_REF_KEYS) as PortRef,
  };
  if (line.type !== undefined) out.type = line.type;
  if (line.dimension !== undefined) out.dimension = line.dimension;
  if (line.shape !== undefined) out.shape = line.shape;
  if (line.signal !== undefined) out.signal = line.signal;
  return out;
}

function canonicalizeInputDecl(decl: InputDecl): InputDecl {
  return pickDefined(decl, INPUT_DECL_KEYS) as InputDecl;
}

function canonicalizeOutputDecl(decl: OutputDecl): OutputDecl {
  return pickDefined(decl, OUTPUT_DECL_KEYS) as OutputDecl;
}

function canonicalizeNumberDict(dict: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(dict)) out[key] = value;
  return out;
}

function canonicalizeBoundaries(boundaries: Boundaries): Boundaries {
  const out: Boundaries = {
    inputs: (boundaries.inputs ?? []).map(canonicalizeInputDecl),
    constants: canonicalizeNumberDict(boundaries.constants ?? {}),
  };
  if (Array.isArray(boundaries.outputs) && boundaries.outputs.length > 0) {
    out.outputs = boundaries.outputs.map(canonicalizeOutputDecl);
  }
  return out;
}

function canonicalizeConfig(config: SemanticConfig): SemanticConfig {
  const out: SemanticConfig = {
    solver: pickDefined(config?.solver ?? {}, SOLVER_KEYS) as SolverConfig,
  };
  if (Array.isArray(config.probes) && config.probes.length > 0) {
    out.probes = config.probes.map((probe) => pickDefined(probe, PROBE_KEYS) as Probe);
  }
  if (config.codegen !== undefined) {
    const codegen: CodegenConfig = {
      targets: [...(config.codegen.targets ?? [])],
    };
    if (config.codegen.defaultInt !== undefined) codegen.defaultInt = config.codegen.defaultInt;
    if (config.codegen.defaultFloat !== undefined) codegen.defaultFloat = config.codegen.defaultFloat;
    out.codegen = codegen;
  }
  return out;
}

function canonicalizeParameters(params: Record<string, ParameterDecl>): Record<string, ParameterDecl> {
  const out: Record<string, ParameterDecl> = {};
  for (const [key, decl] of Object.entries(params)) {
    out[key] = pickDefined(decl, PARAMETER_DECL_KEYS) as ParameterDecl;
  }
  return out;
}

function canonicalizeLocalParameters(
  params: Record<string, LocalParameterDecl>,
): Record<string, LocalParameterDecl> {
  const out: Record<string, LocalParameterDecl> = {};
  for (const [key, decl] of Object.entries(params)) {
    out[key] = pickDefined(decl, LOCAL_PARAMETER_DECL_KEYS) as LocalParameterDecl;
  }
  return out;
}

function canonicalizeEnableSpec(spec: EnableSpec): EnableSpec {
  const out: EnableSpec = {};
  if (spec.portName !== undefined) out.portName = spec.portName;
  if (spec.statesWhenEnabling !== undefined) out.statesWhenEnabling = spec.statesWhenEnabling;
  if (spec.disabledOutput !== undefined) out.disabledOutput = spec.disabledOutput;
  if (spec.initialOutput !== undefined) out.initialOutput = spec.initialOutput;
  return out;
}

function canonicalizeSubsystem(def: SubsystemDef): SubsystemDef {
  const out: SubsystemDef = {
    blocks: (def.blocks ?? []).map(canonicalizeBlock),
    lines: (def.lines ?? []).map(canonicalizeLine).sort(cmpLineCanonical),
  };
  if (def.name !== undefined) out.name = def.name;
  if (def.parameters !== undefined && Object.keys(def.parameters).length > 0) {
    out.parameters = canonicalizeLocalParameters(def.parameters);
  }
  if (def.enable !== undefined) out.enable = canonicalizeEnableSpec(def.enable);
  return {
    ...(out.name !== undefined ? { name: out.name } : {}),
    ...(out.parameters !== undefined ? { parameters: out.parameters } : {}),
    ...(out.enable !== undefined ? { enable: out.enable } : {}),
    blocks: out.blocks,
    lines: out.lines,
  };
}

function canonicalizeViewNode(node: ViewNode): ViewNode {
  const out = pickDefined(node, VIEW_NODE_KEYS) as ViewNode;
  if (out.appearance !== undefined) {
    const appearance = pickDefined(out.appearance, APPEARANCE_KEYS);
    if (Object.keys(appearance).length > 0) out.appearance = appearance;
    else delete out.appearance;
  }
  return out;
}

function canonicalizeViewEdge(edge: ViewEdge): ViewEdge {
  const out = pickDefined(edge, VIEW_EDGE_KEYS) as ViewEdge;
  if (Array.isArray(out.points) && out.points.length === 0) delete out.points;
  return out;
}

function canonicalizeView(view: View): View {
  const out: View = {};
  if (Array.isArray(view.nodes) && view.nodes.length > 0) {
    out.nodes = view.nodes.map(canonicalizeViewNode);
  }
  if (Array.isArray(view.edges) && view.edges.length > 0) {
    out.edges = view.edges.map(canonicalizeViewEdge);
  }
  if (Array.isArray(view.annotations) && view.annotations.length > 0) {
    out.annotations = view.annotations.map((annotation) =>
      pickDefined(annotation, ANNOTATION_KEYS) as Annotation,
    );
  }
  if (view.subsystems !== undefined && Object.keys(view.subsystems).length > 0) {
    const subs: Record<string, View> = {};
    for (const [defId, subView] of Object.entries(view.subsystems)) {
      subs[defId] = canonicalizeView(subView);
    }
    out.subsystems = subs;
  }
  return out;
}

/**
 * §5 往返等价判据：依次执行三条归一
 * 1. 空容器 ≡ 缺省，构造契约必填容器，lines 按 (from.block, from.port, to.block, to.port, id) 排序
 * 2. 兼容别名深度相等时归一（不等时各自保留）
 * 3. h / step 相等或仅 step 存在时归一到 h（同时存在且不等时各自保留）
 */
export function canonicalize(doc: ModelDocument): ModelDocument {
  const src = doc.semantic;
  // 步骤 1
  const boundaries = canonicalizeBoundaries(src.boundaries ?? { inputs: [], constants: {} });
  const config = canonicalizeConfig(src.config);
  const sem: Semantic = {
    blocks: (src.blocks ?? []).map(canonicalizeBlock),
    lines: (src.lines ?? []).map(canonicalizeLine).sort(cmpLineCanonical),
    boundaries,
    config,
  };
  if (src.parameters !== undefined && Object.keys(src.parameters).length > 0) {
    sem.parameters = canonicalizeParameters(src.parameters);
  }
  if (src.constants !== undefined && Object.keys(src.constants).length > 0) {
    sem.constants = canonicalizeNumberDict(src.constants);
  }
  if (Array.isArray(src.outputs) && src.outputs.length > 0) {
    sem.outputs = src.outputs.map(canonicalizeOutputDecl);
  }
  if (src.subsystems !== undefined && Object.keys(src.subsystems).length > 0) {
    const subs: Record<string, SubsystemDef> = {};
    for (const [defId, def] of Object.entries(src.subsystems)) {
      subs[defId] = canonicalizeSubsystem(def);
    }
    sem.subsystems = subs;
  }

  // 步骤 2：兼容别名归一（深度相等时归一，不等时各自保留）
  if (
    sem.constants !== undefined &&
    sem.boundaries.constants !== undefined &&
    deepEqual(sem.constants, sem.boundaries.constants)
  ) {
    delete sem.constants;
  }
  if (
    sem.outputs !== undefined &&
    sem.boundaries.outputs !== undefined &&
    deepEqual(sem.outputs, sem.boundaries.outputs)
  ) {
    delete sem.outputs;
  }

  // 步骤 3：h / step 归一
  const solver = sem.config.solver;
  if (solver && solver.step !== undefined && (solver.h === undefined || solver.h === solver.step)) {
    solver.h = solver.step;
    delete solver.step;
  }

  const out: ModelDocument = {
    schemaVersion: doc.schemaVersion,
    id: doc.id,
    name: doc.name,
    semantic: sem,
  };
  if (doc.view !== undefined) out.view = canonicalizeView(doc.view);
  return out;
}

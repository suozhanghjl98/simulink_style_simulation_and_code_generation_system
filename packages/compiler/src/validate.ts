/**
 * T02：语义校验与规范化（编译阶段 1 / 冻结签名 ValidateStage）。
 *
 * 无副作用纯函数，不引入全局可变状态、隐式时间访问或跨步记忆：
 *  1. Schema 校验（T00 冻结的 ModelDocument Schema）
 *  2. 注入的 BlockSpec 注册表逐块校验 params（BlockSpec.params 的 JSON Schema 子集）
 *  3. 端口引用完整性（悬空端口、方向不符）
 *  4. 边界元素（inputs / constants / probes / solver）合法性
 *  5. 子模块：定义引用存在、无循环/嵌套深度上限、接口标签合法唯一、
 *     根作用域不得出现 Inport/Outport、Subsystem 端口名与方向匹配定义标签、
 *     块 ID 在整份文档（根 + 所有定义）内全局唯一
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
  SubsystemDef,
  ValidateResult,
  ValidateStage,
  ValueType,
} from '@ode/contracts';
// 冻结契约的值侧工具与常量：根 vitest.config.ts 未注册 tsconfig paths 别名，
// 运行时值导入必须走包内相对路径；类型与签名统一走 @ode/contracts 别名。
import {
  EXTENDED_DIAGNOSTIC_CODES,
  SUBSYSTEM_MAX_DEPTH,
  VALUE_TYPES,
  schemaVersion,
} from '../../contracts/src/constants';
import { createValidator, type SchemaViolation } from '../../contracts/src/schema';
import { hasErrors, makeDiagnostic } from '../../contracts/src/diagnostics';
import {
  equivalentShape,
  inferArrayShape,
  normalizeLegacyShape,
  parseShape,
  ShapeError,
  type ShapeSpec,
} from '../../contracts/src/shape';
import {
  isStructuralBlockType,
  resolveBlockPorts,
} from '../../blockspecs/src/blockPorts';
import { ENABLE_DIAGNOSTIC_CODES, type EnableSpec, type GuardedLine } from './expandSubsystems';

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

function under(base: string, ...tokens: Array<string | number>): string {
  return tokens.reduce<string>((acc, token) => append(acc, token), base);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

/* -------------------------- 3. 作用域与结构校验 -------------------------- */

interface ScopeInfo {
  /** 根作用域为 undefined；子模块作用域为定义 ID */
  defId?: string;
  blocks: SemanticBlock[];
  lines: Line[];
  /** JSON Pointer 前缀：/semantic 或 /semantic/subsystems/<def> */
  base: string;
  /** 原始定义对象（子模块作用域） */
  rawDef?: UnknownRecord;
}

function rawSubsystems(semantic: Semantic): UnknownRecord | undefined {
  const raw = (semantic as unknown as UnknownRecord).subsystems;
  return isRecord(raw) ? raw : undefined;
}

function collectScopes(semantic: Semantic): ScopeInfo[] {
  const scopes: ScopeInfo[] = [
    {
      blocks: asArray<SemanticBlock>(semantic.blocks),
      lines: asArray<Line>(semantic.lines),
      base: pointer('semantic'),
    },
  ];
  const table = rawSubsystems(semantic);
  if (!table) return scopes;
  for (const key of Object.keys(table).sort(compareText)) {
    const def = isRecord(table[key]) ? table[key] : {};
    scopes.push({
      defId: key,
      blocks: asArray<SemanticBlock>(def.blocks),
      lines: asArray<Line>(def.lines),
      base: `${pointer('semantic', 'subsystems')}/${String(key)
        .replace(/~/g, '~0')
        .replace(/\//g, '~1')}`,
      rawDef: def,
    });
  }
  return scopes;
}

function structuralBlockDiagnostics(
  block: SemanticBlock,
  base: string,
  origin: DiagnosticOrigin,
  scope: ScopeInfo,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const type = String(block.type);
  const params = isRecord(block.params) ? block.params : {};
  if (type === 'Subsystem') {
    const definition = params.definition;
    if (typeof definition !== 'string' || definition.trim() === '') {
      out.push(
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
          `${append(base, 'params')}/definition 子模块实例缺少有效的 definition 引用`,
          `${append(base, 'params')}/definition`,
          origin,
        ),
      );
    }
    return out;
  }
  // Inport / Outport 接口标签
  if (scope.defId === undefined) {
    out.push(
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
        `${append(base, 'type')} 根作用域不得直接包含 ${type} 接口标签（仅子模块定义内部可用）`,
        append(base, 'type'),
        origin,
      ),
    );
  }
  const rawName = params.name;
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    out.push(
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
        `${append(base, 'params')}/name ${type} 接口标签名称不能为空`,
        `${append(base, 'params')}/name`,
        origin,
      ),
    );
  }
  if (params.order !== undefined) {
    const order = params.order;
    if (typeof order !== 'number' || !Number.isInteger(order) || order < 1) {
      out.push(
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_PARAM,
          `${append(base, 'params')}/order 端口排序必须为正整数`,
          `${append(base, 'params')}/order`,
          origin,
        ),
      );
    }
  }
  return out;
}

function blockDiagnostics(scope: ScopeInfo, registry: BlockRegistry): Diagnostic[] {
  const out: Diagnostic[] = [];
  const blocks = asArray<SemanticBlock>(scope.blocks);
  blocks.forEach((block, index) => {
    const base = under(scope.base, 'blocks', index);
    const id = isRecord(block) ? String(block.id ?? '') : '';
    const origin: DiagnosticOrigin = { blockId: id };
    const type = isRecord(block) ? String(block.type ?? '') : '';
    if (isStructuralBlockType(type)) {
      out.push(...structuralBlockDiagnostics(block, base, origin, scope));
      return;
    }
    const spec = registry.has(type) ? registry.get(type) : undefined;
    if (!spec) {
      out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_BLOCK_TYPE, `${append(base, 'type')} 未注册的块类型：${type}`, append(base, 'type'), origin));
      return;
    }
    out.push(...paramsDiagnostics(isRecord(block) ? block.params : {}, spec, append(base, 'params'), origin));
  });
  return out;
}

/** 块 ID 在整份文档（根 + 所有定义）内全局唯一 */
function duplicateBlockIdDiagnostics(scopes: ScopeInfo[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const seen = new Map<string, string>();
  for (const scope of scopes) {
    asArray<SemanticBlock>(scope.blocks).forEach((block, index) => {
      if (!isRecord(block)) return;
      const id = String(block.id ?? '');
      if (!id) return;
      const path = `${under(scope.base, 'blocks', index)}/id`;
      if (seen.has(id)) {
        out.push(
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_DUPLICATE_ID,
            `${path} 块 ID 重复：${id}`,
            path,
            { blockId: id },
          ),
        );
      } else {
        seen.set(id, path);
      }
    });
  }
  return out;
}

/** 子模块定义：接口标签名非空且输入/输出合计唯一 */
function labelDiagnostics(scope: ScopeInfo): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (scope.defId === undefined) return out;
  const seen = new Map<string, string>();
  asArray<SemanticBlock>(scope.blocks).forEach((block, index) => {
    if (!isRecord(block)) return;
    if (block.type !== 'Inport' && block.type !== 'Outport') return;
    const id = String(block.id ?? '');
    const origin: DiagnosticOrigin = { blockId: id };
    const rawName = (isRecord(block.params) ? block.params : {}).name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) return; // 空名称已由 structuralBlockDiagnostics 报告
    const path = `${under(scope.base, 'blocks', index, 'params')}/name`;
    const previous = seen.get(name);
    if (previous !== undefined) {
      out.push(
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
          `${path} 接口标签名重复：${name}（与 ${previous} 冲突，输入输出合计唯一）`,
          path,
          origin,
        ),
      );
    } else {
      seen.set(name, id);
    }
  });
  return out;
}

interface DefEdge {
  fromDef?: string;
  toDef: string;
  block: SemanticBlock;
  path: string;
}

/** 子模块引用：定义存在、无循环、嵌套深度不超过上限 */
function subsystemReferenceDiagnostics(semantic: Semantic, scopes: ScopeInfo[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  const table = rawSubsystems(semantic) ?? {};
  const defKeys = Object.keys(table);
  const edges: DefEdge[] = [];

  for (const scope of scopes) {
    asArray<SemanticBlock>(scope.blocks).forEach((block, index) => {
      if (!isRecord(block) || block.type !== 'Subsystem') return;
      const params = isRecord(block.params) ? block.params : {};
      const definition = params.definition;
      if (typeof definition !== 'string' || definition.trim() === '') return; // 已由 structural 诊断报告
      const id = String(block.id ?? '');
      const origin: DiagnosticOrigin = { blockId: id };
      const path = `${under(scope.base, 'blocks', index, 'params')}/definition`;
      if (!Object.prototype.hasOwnProperty.call(table, definition) || !isRecord(table[definition])) {
        out.push(
          diag(
            EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
            `${path} 引用了不存在的子模块定义 ${definition}`,
            path,
            origin,
          ),
        );
        return;
      }
      edges.push({ fromDef: scope.defId, toDef: definition, block, path });
    });
  }

  // 1) 循环引用检测（按定义字母序 DFS；每个回边报一次在引用块上）
  const state = new Map<string, 0 | 1 | 2>();
  const reportedCycle = new Set<string>();
  const visit = (defId: string, stack: string[]): void => {
    state.set(defId, 1);
    stack.push(defId);
    for (const edge of edges) {
      if (edge.fromDef !== defId) continue;
      const target = edge.toDef;
      if (state.get(target) === 1) {
        if (!reportedCycle.has(edge.path)) {
          reportedCycle.add(edge.path);
          const cycle = [...stack.slice(stack.indexOf(target)), target].join(' → ');
          out.push(
            diag(
              EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
              `${edge.path} 子模块定义循环引用：${cycle}`,
              edge.path,
              { blockId: String(edge.block.id ?? '') },
            ),
          );
        }
      } else if (!state.get(target)) {
        visit(target, stack);
      }
    }
    stack.pop();
    state.set(defId, 2);
  };
  for (const key of [...defKeys].sort(compareText)) {
    if (!state.get(key)) visit(key, []);
  }

  // 2) 嵌套深度：每个定义深度 = 1 + 父作用域定义深度（根作用域为 0；未被引用的定义按一层算）
  const incoming = new Map<string, DefEdge[]>();
  for (const edge of edges) {
    const list = incoming.get(edge.toDef) ?? [];
    list.push(edge);
    incoming.set(edge.toDef, list);
  }
  const depthMemo = new Map<string, number>();
  const depthOf = (defId: string, stack: Set<string>): number => {
    const memo = depthMemo.get(defId);
    if (memo !== undefined) return memo;
    if (stack.has(defId)) return 0; // 循环已单独报错，避免无限递归
    stack.add(defId);
    const list = incoming.get(defId) ?? [];
    let depth = 1;
    if (list.length > 0) {
      depth = 0;
      for (const edge of list) {
        const candidate = edge.fromDef === undefined ? 1 : depthOf(edge.fromDef, stack) + 1;
        if (candidate > depth) depth = candidate;
      }
    }
    stack.delete(defId);
    depthMemo.set(defId, depth);
    return depth;
  };
  const reportedDepth = new Set<string>();
  for (const edge of edges) {
    if (reportedDepth.has(edge.path)) continue;
    if (depthOf(edge.toDef, new Set()) > SUBSYSTEM_MAX_DEPTH) {
      reportedDepth.add(edge.path);
      out.push(
        diag(
          EXTENDED_DIAGNOSTIC_CODES.E_SUBSYSTEM,
          `${edge.path} 子模块嵌套深度超过上限 ${SUBSYSTEM_MAX_DEPTH}`,
          edge.path,
          { blockId: String(edge.block.id ?? '') },
        ),
      );
    }
  }
  return out;
}

/* -------------------------- 4. 逐块 / 端口 / 边界 ------------------------- */

function cleanRef(value: unknown): PortRef {
  const ref = isRecord(value) ? value : {};
  return { block: String(ref.block ?? ''), port: String(ref.port ?? '') };
}

function portDiagnostics(scope: ScopeInfo, semantic: Semantic, registry: BlockRegistry): Diagnostic[] {
  const out: Diagnostic[] = [];
  const blocks = asArray<SemanticBlock>(scope.blocks);
  const byId = new Map<string, SemanticBlock>();
  for (const block of blocks) {
    if (isRecord(block) && typeof block.id === 'string' && !byId.has(block.id)) {
      byId.set(block.id, block);
    }
  }
  const lines = asArray<Line>(scope.lines);
  const lineIds = new Set<string>();
  lines.forEach((line, index) => {
    const base = under(scope.base, 'lines', index);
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
      const targetType = String(target.type);
      const structural = isStructuralBlockType(targetType);
      const spec = !structural && registry.has(targetType) ? registry.get(targetType) : undefined;
      if (!structural && !spec) continue; // 类型错误已由 E_BLOCK_TYPE 报告，避免重复噪声
      const direction = side === 'from' ? 'out' : 'in';
      const declared = new Set<string>();
      // 统一端口派生：Subsystem 由定义标签派生、Inport/Outport 静态、普通块走 BlockSpec/Compute
      for (const port of resolveBlockPorts(target, semantic, registry)) {
        if (port.direction === direction) declared.add(port.name);
      }
      // 结构块即使没有声明任何该方向端口也必须严格校验；普通块保持既有口径（空集合不约束）
      if ((declared.size > 0 || structural) && !declared.has(ref.port)) {
        out.push(diag(EXTENDED_DIAGNOSTIC_CODES.E_DANGLING_PORT, `${append(ep, 'port')} 块 ${ref.block} 无 ${direction} 端口 ${ref.port}`, append(ep, 'port'), origin));
      }
    }
  });
  return out;
}

/**
 * 输入端口单驱动不变量：每个 «块:输入端口» 最多一条入线。
 * 画布允许暂存非法拓扑，编译阶段在此给出权威诊断并与组件 C99 的 sourceOfInput 口径一致。
 * exempt 存放由 enableDiagnostics 以 E_ENABLE_PORT 专门报告的使能端口，避免重复诊断。
 */
function multiDriveDiagnostics(scope: ScopeInfo, exempt: ReadonlySet<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  const byId = new Map<string, SemanticBlock>();
  for (const block of asArray<SemanticBlock>(scope.blocks)) {
    if (isRecord(block) && typeof block.id === 'string' && !byId.has(block.id)) {
      byId.set(block.id, block);
    }
  }
  const lines = asArray<Line>(scope.lines);
  const groups = new Map<string, { block: string; port: string; indices: number[] }>();
  lines.forEach((line, index) => {
    if (!isRecord(line)) return;
    const { block, port } = cleanRef(line.to);
    if (!block || !port) return;
    // Goto 单入由 flatten 以 E_GOTO_TAG 专门校验，避免重复诊断
    const target = byId.get(block);
    if (target?.type === 'Goto') return;
    if (exempt.has(`${scope.base}\u0000${block}\u0000${port}`)) return;
    const key = `${block}\u0000${port}`;
    const group = groups.get(key);
    if (group) group.indices.push(index);
    else groups.set(key, { block, port, indices: [index] });
  });
  for (const group of groups.values()) {
    if (group.indices.length < 2) continue;
    const second = group.indices[1];
    const line = lines[second];
    out.push(
      diag(
        EXTENDED_DIAGNOSTIC_CODES.E_MULTI_DRIVE,
        `块 ${group.block} 的输入端口 "${group.port}" 被 ${group.indices.length} 条连线驱动，输入端口只允许单驱动`,
        under(scope.base, 'lines', second, 'to'),
        {
          lineId: isRecord(line) ? String(line.id ?? '') : '',
          blockId: group.block,
          port: group.port,
        },
      ),
    );
  }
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
    if (Object.keys(table).length > 0) {
      out.push(diag(
        EXTENDED_DIAGNOSTIC_CODES.W_DEPRECATED_BOUNDARY_CONSTANTS,
        `${source} 隐藏常量表已弃用，请移入 semantic.parameters 并标记 kind:'constant'`,
        source,
      ));
    }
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

/* ------------------------------- 5. 规范化 ------------------------------- */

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
  const line: GuardedLine = {
    id: String(raw.id ?? ''),
    from: cleanRef(raw.from),
    to: cleanRef(raw.to),
  };
  if (typeof raw.type === 'string') line.type = raw.type as ValueType;
  if (typeof raw.dimension === 'number') line.dimension = raw.dimension;
  if (typeof raw.shape === 'string') line.shape = raw.shape;
  if (typeof raw.signal === 'string') line.signal = raw.signal;
  if (typeof raw.guard === 'string') line.guard = raw.guard;
  return line;
}

function cleanInput(value: unknown): UnknownRecord {
  const raw = isRecord(value) ? value : {};
  const input: UnknownRecord = { name: String(raw.name ?? ''), type: String(raw.type ?? '') };
  for (const key of ['dimension', 'default', 'tunable', 'dtype']) {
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
  if (typeof raw.dtype === 'string') output.dtype = raw.dtype as OutputDecl['dtype'];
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
  return [
    endpointKey(line.from),
    endpointKey(line.to),
    String(line.id ?? ''),
    ...(line.shape !== undefined ? [line.shape] : []),
  ].join('\u0000');
}

function idKey(value: unknown): string {
  return isRecord(value) ? String(value.id ?? '') : '';
}

/**
 * 规范化子模块定义表：定义键、内部块（按 ID）、连线（按端点键）稳定排序。
 * 仅当存在非空定义表时返回（旧文档规范化结果逐字段不变，哈希不漂移）。
 */
function normalizeSubsystems(raw: unknown): Record<string, SubsystemDef> | undefined {
  if (!isRecord(raw)) return undefined;
  const keys = Object.keys(raw).sort(compareText);
  if (keys.length === 0) return undefined;
  const out: Record<string, SubsystemDef> = {};
  for (const key of keys) {
    const def = isRecord(raw[key]) ? raw[key] : {};
    const blocks = asArray<SemanticBlock>(def.blocks)
      .map(cleanBlock)
      .sort((a, b) => idKey(a).localeCompare(idKey(b)));
    const lines = asArray<Line>(def.lines)
      .map(cleanLine)
      .sort((a, b) => {
        const ka = lineKey(a);
        const kb = lineKey(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    let parameters: Record<string, import('@ode/contracts').LocalParameterDecl> | undefined;
    if (isRecord(def.parameters)) {
      const paramKeys = Object.keys(def.parameters).sort(compareText);
      if (paramKeys.length > 0) {
        parameters = {};
        for (const paramKey of paramKeys) {
          const entry = def.parameters[paramKey];
          if (!isRecord(entry)) continue;
          parameters[paramKey] = {
            type: String(entry.type) as import('@ode/contracts').LocalParameterDecl['type'],
            ...(typeof entry.default === 'number' ? { default: entry.default } : {}),
            ...(entry.external === true ? { external: true } : {}),
          };
        }
      }
    }
    const rawEnable = def.enable;
    let enable: EnableSpec | undefined;
    if (isRecord(rawEnable)) {
      const cleaned: EnableSpec = {};
      if (typeof rawEnable.portName === 'string') cleaned.portName = rawEnable.portName;
      if (rawEnable.statesWhenEnabling === 'hold' || rawEnable.statesWhenEnabling === 'reset') {
        cleaned.statesWhenEnabling = rawEnable.statesWhenEnabling;
      }
      if (rawEnable.disabledOutput === 'hold' || rawEnable.disabledOutput === 'reset') {
        cleaned.disabledOutput = rawEnable.disabledOutput;
      }
      if (typeof rawEnable.initialOutput === 'number' && Number.isFinite(rawEnable.initialOutput)) {
        cleaned.initialOutput = rawEnable.initialOutput;
      }
      enable = cleaned;
    }
    out[key] = {
      ...(typeof def.name === 'string' ? { name: def.name } : {}),
      ...(parameters ? { parameters } : {}),
      ...(enable ? { enable } : {}),
      blocks,
      lines,
    } as SubsystemDef;
  }
  return out;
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

  const subsystems = normalizeSubsystems(raw.subsystems);
  let parameters: Record<string, import('@ode/contracts').ParameterDecl> | undefined;
  if (isRecord(raw.parameters)) {
    const keys = Object.keys(raw.parameters).sort(compareText);
    if (keys.length > 0) {
      parameters = {};
      for (const key of keys) {
        const entry = raw.parameters[key];
        if (!isRecord(entry)) continue;
        parameters[key] = {
          value: (Array.isArray(entry.value)
            ? entry.value
            : Number(entry.value)) as import('@ode/contracts').ParameterDecl['value'],
          type: String(entry.type) as import('@ode/contracts').ParameterDecl['type'],
          ...(typeof entry.shape === 'string' ? { shape: entry.shape } : {}),
          ...(entry.kind === 'constant' || entry.kind === 'parameter' ? { kind: entry.kind } : {}),
          ...(typeof entry.tunable === 'boolean' ? { tunable: entry.tunable } : {}),
        };
      }
    }
  }

  return {
    blocks,
    lines,
    boundaries,
    config,
    constants,
    outputs,
    blockOrder: blocks.map((block) => String(block?.id ?? '')),
    lineOrder: lines.map((line) => String(line?.id ?? '')),
    ...(parameters ? { parameters } : {}),
    ...(subsystems ? { subsystems } : {}),
  };
}

/* --------------------------- 5b. 使能子系统校验 --------------------------- */

const ENABLE_PORT_CODE = ENABLE_DIAGNOSTIC_CODES.E_ENABLE_PORT;
const ENABLE_TYPE_CODE = EXTENDED_DIAGNOSTIC_CODES.E_ENABLE_TYPE;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 校验 SubsystemDef.enable 配置、Outport 策略与使能端口连线基数 */
function enableDiagnostics(semantic: Semantic, exempt?: Set<string>): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (isRecord(semantic as unknown as UnknownRecord) && 'enable' in semantic) {
    out.push(diag(ENABLE_PORT_CODE, '根层语义不得声明 enable 使能端口', '/semantic/enable'));
  }
  const portNameByDef = new Map<string, string>();
  for (const scope of collectScopes(semantic)) {
    if (scope.defId === undefined) continue;
    const raw = scope.rawDef?.enable;
    if (raw === undefined) continue;
    const enablePath = `${scope.base}/enable`;
    if (!isRecord(raw)) {
      out.push(diag(ENABLE_PORT_CODE, `子模块定义 ${scope.defId} 的 enable 配置非法`, enablePath));
      continue;
    }
    const enable = raw as EnableSpec;
    let portName = 'en';
    if (enable.portName !== undefined) {
      const trimmed = typeof enable.portName === 'string' ? enable.portName.trim() : '';
      if (!IDENTIFIER.test(trimmed)) {
        out.push(
          diag(
            ENABLE_PORT_CODE,
            `使能端口名 "${String(enable.portName)}" 不是合法标识符`,
            `${enablePath}/portName`,
          ),
        );
      } else {
        portName = trimmed;
      }
    }
    if (
      enable.statesWhenEnabling !== undefined &&
      enable.statesWhenEnabling !== 'hold' &&
      enable.statesWhenEnabling !== 'reset'
    ) {
      out.push(
        diag(
          ENABLE_PORT_CODE,
          `statesWhenEnabling 只能为 'hold' 或 'reset'`,
          `${enablePath}/statesWhenEnabling`,
        ),
      );
    }
    if (
      enable.disabledOutput !== undefined &&
      enable.disabledOutput !== 'hold' &&
      enable.disabledOutput !== 'reset'
    ) {
      out.push(
        diag(
          ENABLE_PORT_CODE,
          `disabledOutput 只能为 'hold' 或 'reset'`,
          `${enablePath}/disabledOutput`,
        ),
      );
    }
    if (
      enable.initialOutput !== undefined &&
      (typeof enable.initialOutput !== 'number' || !Number.isFinite(enable.initialOutput))
    ) {
      out.push(
        diag(
          ENABLE_PORT_CODE,
          `initialOutput 必须为有限数值`,
          `${enablePath}/initialOutput`,
        ),
      );
    }
    // 与定义内已有 Inport / Outport 标签重名
    for (const [index, block] of scope.blocks.entries()) {
      if (!isRecord(block)) continue;
      if (block.type !== 'Inport' && block.type !== 'Outport') continue;
      const p = isRecord(block.params) ? block.params : {};
      const name = typeof p.name === 'string' ? p.name.trim() : '';
      if (name === portName) {
        out.push(
          diag(
            ENABLE_PORT_CODE,
            `使能端口名 "${portName}" 与定义内已有端口重名`,
            `${enablePath}/portName`,
            { blockId: String(block.id ?? '') },
          ),
        );
      }
      // Outport 级禁用策略与初值
      if (scope.defId !== undefined && block.type === 'Outport') {
        const base = under(scope.base, 'blocks', index, 'params');
        if (
          p.disabledOutput !== undefined &&
          p.disabledOutput !== 'hold' &&
          p.disabledOutput !== 'reset'
        ) {
          out.push(
            diag(
              ENABLE_PORT_CODE,
              `Outport ${String(block.id ?? '')} 的 disabledOutput 只能为 'hold' 或 'reset'`,
              `${base}/disabledOutput`,
              { blockId: String(block.id ?? '') },
            ),
          );
        }
        if (
          p.initialOutput !== undefined &&
          (typeof p.initialOutput !== 'number' || !Number.isFinite(p.initialOutput))
        ) {
          out.push(
            diag(
              ENABLE_PORT_CODE,
              `Outport ${String(block.id ?? '')} 的 initialOutput 必须为有限数值`,
              `${base}/initialOutput`,
              { blockId: String(block.id ?? '') },
            ),
          );
        }
      }
    }
    portNameByDef.set(scope.defId, portName);
  }

  // 每个引用 enable 定义的 Subsystem 实例：指向使能端口的连线必须恰好一条
  for (const scope of collectScopes(semantic)) {
    asArray<SemanticBlock>(scope.blocks).forEach((block, index) => {
      if (!isRecord(block) || block.type !== 'Subsystem') return;
      const params = isRecord(block.params) ? block.params : {};
      const defId = typeof params.definition === 'string' ? params.definition : '';
      const portName = portNameByDef.get(defId);
      if (portName === undefined) return;
      const subId = String(block.id ?? '');
      const lines = asArray<Line>(scope.lines);
      const matching = lines.filter(
        (line) =>
          isRecord(line) &&
          isRecord(line.to) &&
          String(line.to.block ?? '') === subId &&
          String(line.to.port ?? '') === portName,
      );
      if (matching.length === 1) {
        // R13：向量/矩阵使能信号须先经 Compute 归约为标量 bool
        const enableLine = matching[0]!;
        const enableShape = enableSignalShape(enableLine, lines);
        if (!equivalentShape(enableShape, 'scalar')) {
          out.push(
            diag(
              ENABLE_TYPE_CODE,
              `使能子系统实例 ${subId} 的使能信号形状为 ${enableShape}，须先经 Compute 归约为标量 bool`,
              under(scope.base, 'lines', lines.indexOf(enableLine), 'shape'),
              { blockId: subId, port: portName, lineId: String(enableLine.id ?? '') },
            ),
          );
        }
        return;
      }
      if (matching.length > 1) exempt?.add(`${scope.base}\u0000${subId}\u0000${portName}`);
      const path = matching.length > 1
        ? under(scope.base, 'lines', lines.indexOf(matching[1]), 'to')
        : under(scope.base, 'blocks', index, 'params', 'definition');
      out.push(
        diag(
          ENABLE_PORT_CODE,
          `使能子系统实例 ${subId} 的使能端口 "${portName}" 必须有且仅有一条驱动连线（当前 ${matching.length} 条）`,
          path,
          { blockId: subId, port: portName },
        ),
      );
    });
  }
  return out;
}

/* --------------------------- 5c. 形状与数组初值校验 --------------------------- */

const SHAPE_CODES = {
  E_SHAPE: EXTENDED_DIAGNOSTIC_CODES.E_SHAPE,
  E_SHAPE_RANGE: EXTENDED_DIAGNOSTIC_CODES.E_SHAPE_RANGE,
  E_TYPE_RANGE: EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE,
} as const;

const PARAM_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isShapeRangeError(error: ShapeError): boolean {
  return error.code === 'E_SHAPE_RANGE';
}

/** 既有标量参数引用：名称在 semantic.parameters 中且值为有限标量数值 */
function isScalarParamRef(value: string, semantic: Semantic): boolean {
  if (!PARAM_IDENT.test(value)) return false;
  const params = (semantic as unknown as UnknownRecord).parameters;
  if (!isRecord(params)) return false;
  const decl = params[value];
  return isRecord(decl) && typeof decl.value === 'number' && Number.isFinite(decl.value);
}

/** 数组初值叶子元素检查：有限数值或既有标量参数引用；不做表达式分析 */
function arrayLeafDiagnostics(
  value: unknown,
  path: string,
  origin: DiagnosticOrigin,
  semantic: Semantic,
  out: Diagnostic[],
): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      out.push(
        diag(
          SHAPE_CODES.E_TYPE_RANGE,
          `${path} 数组初值元素必须为有限数值：${String(value)}`,
          path,
          origin,
        ),
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (!isScalarParamRef(value, semantic)) {
      out.push(
        diag(
          SHAPE_CODES.E_TYPE_RANGE,
          `${path} 数组初值元素必须是有限数值或既有标量参数引用：${value}`,
          path,
          origin,
        ),
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      arrayLeafDiagnostics(item, append(path, index), origin, semantic, out),
    );
    return;
  }
  out.push(
    diag(
      SHAPE_CODES.E_TYPE_RANGE,
      `${path} 数组初值元素必须是有限数值或既有标量参数引用：${String(value)}`,
      path,
      origin,
    ),
  );
}

/** 将合法标量参数引用替换为 0，仅保留数组嵌套结构供 inferArrayShape 推导形状 */
function sanitizeArrayForShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeArrayForShape);
  return 0;
}

/** 连线形状：显式 shape → 历史 dimension/type 规范化 → 缺省 scalar */
function lineShapeSpec(line: unknown): { spec?: ShapeSpec; error?: ShapeError } {
  const raw = isRecord(line) ? line : {};
  const declared = raw.shape;
  if (typeof declared === 'string' && declared !== '') {
    try {
      parseShape(declared);
      return { spec: declared };
    } catch (err) {
      return { error: err as ShapeError };
    }
  }
  try {
    return {
      spec: normalizeLegacyShape(
        typeof raw.type === 'string' ? raw.type : undefined,
        typeof raw.dimension === 'number' ? raw.dimension : undefined,
      ),
    };
  } catch (err) {
    return { error: err as ShapeError };
  }
}

/** 使能信号形状：取驱动连线及其直接上游连线的 shape；缺省 scalar */
function enableSignalShape(line: Line, lines: readonly Line[]): ShapeSpec {
  const direct = lineShapeSpec(line);
  if (direct.error) return 'scalar'; // 非法 shape 由形状校验阶段报告
  if (direct.spec && !equivalentShape(direct.spec, 'scalar')) return direct.spec;
  const from = isRecord(line.from) ? line.from : undefined;
  if (!from) return direct.spec ?? 'scalar';
  for (const upstream of lines) {
    if (String(upstream.to?.block ?? '') !== String(from.block ?? '')) continue;
    if (String(upstream.to?.port ?? '') !== String(from.port ?? '')) continue;
    const spec = lineShapeSpec(upstream);
    if (!spec.error && spec.spec && !equivalentShape(spec.spec, 'scalar')) return spec.spec;
  }
  return direct.spec ?? 'scalar';
}

/**
 * 数组初值块的形状推导与连线形状一致性校验（additive；标量参数路径不进入）。
 * - 非法数组 → E_SHAPE；超限 → E_SHAPE_RANGE；非有限数值/非法元素 → E_TYPE_RANGE
 * - 输入/输出连线与推导形状不满足 equivalentShape → E_SHAPE
 */
function shapeDiagnostics(semantic: Semantic, scopes: ScopeInfo[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const scope of scopes) {
    const blocks = asArray<SemanticBlock>(scope.blocks);
    const lines = asArray<Line>(scope.lines);
    blocks.forEach((block, index) => {
      if (!isRecord(block)) return;
      const type = String(block.type ?? '');
      const key =
        type === 'Constant'
          ? 'value'
          : type === 'Integrator' || type === 'UnitDelay'
            ? 'x0'
            : undefined;
      if (key === undefined) return;
      const params = isRecord(block.params) ? block.params : {};
      const raw = params[key];
      if (!Array.isArray(raw)) return; // 标量/参数引用路径保持既有语义与诊断顺序不变
      const id = String(block.id ?? '');
      const origin: DiagnosticOrigin = { blockId: id };
      const base = under(scope.base, 'blocks', index, 'params', key);
      arrayLeafDiagnostics(raw, base, origin, semantic, out);
      let blockShape: ShapeSpec;
      try {
        blockShape = inferArrayShape(sanitizeArrayForShape(raw));
      } catch (err) {
        const shapeErr = err as ShapeError;
        out.push(
          diag(
            isShapeRangeError(shapeErr) ? SHAPE_CODES.E_SHAPE_RANGE : SHAPE_CODES.E_SHAPE,
            `${base} ${shapeErr.message}`,
            base,
            origin,
          ),
        );
        return;
      }
      lines.forEach((line, lineIndex) => {
        if (!isRecord(line) || !isRecord(line.from) || !isRecord(line.to)) return;
        const isOutput = String(line.from.block ?? '') === id;
        const isInput = String(line.to.block ?? '') === id;
        if (!isOutput && !isInput) return;
        const linePath = under(scope.base, 'lines', lineIndex);
        const lineId = String(line.id ?? '');
        const lineOrigin: DiagnosticOrigin = {
          lineId,
          blockId: id,
          port: isOutput ? String(line.from.port ?? '') : String(line.to.port ?? ''),
        };
        const parsed = lineShapeSpec(line);
        if (parsed.error) {
          out.push(
            diag(
              isShapeRangeError(parsed.error)
                ? SHAPE_CODES.E_SHAPE_RANGE
                : SHAPE_CODES.E_SHAPE,
              `${linePath} ${parsed.error.message}`,
              linePath,
              lineOrigin,
            ),
          );
          return;
        }
        const lineSpec = parsed.spec ?? 'scalar';
        if (!equivalentShape(lineSpec, blockShape)) {
          const side = isOutput ? '输出' : '输入';
          out.push(
            diag(
              SHAPE_CODES.E_SHAPE,
              `${linePath} 块 ${id} 的 ${key} 推导形状为 ${blockShape}，${side}连线 ${lineId} 形状为 ${lineSpec}，形状不兼容`,
              `${linePath}/shape`,
              lineOrigin,
            ),
          );
        }
      });
    });
  }
  return out;
}

/* ----------------------------- 6. validate 入口 ---------------------------- */

/** 冻结签名 ValidateStage：错误阻断（normalized 省略），成功时给出规范化结果 */
export const validate: ValidateStage = (semantic: Semantic, registry: BlockRegistry): ValidateResult => {
  const scopes = collectScopes(semantic);
  const diagnostics: Diagnostic[] = [
    ...schemaDiagnostics(semantic),
    ...duplicateBlockIdDiagnostics(scopes),
    ...subsystemReferenceDiagnostics(semantic, scopes),
  ];
  for (const scope of scopes) {
    diagnostics.push(...blockDiagnostics(scope, registry));
    diagnostics.push(...labelDiagnostics(scope));
  }
  for (const scope of scopes) {
    diagnostics.push(...portDiagnostics(scope, semantic, registry));
  }
  diagnostics.push(...boundaryDiagnostics(semantic));
  const multiDriveExempt = new Set<string>();
  diagnostics.push(...enableDiagnostics(semantic, multiDriveExempt));
  for (const scope of scopes) {
    diagnostics.push(...multiDriveDiagnostics(scope, multiDriveExempt));
  }
  diagnostics.push(...shapeDiagnostics(semantic, scopes));
  if (hasErrors(diagnostics)) return { ok: false, diagnostics };
  return { ok: true, diagnostics, normalized: normalizeSemantic(semantic) };
};

export default validate;

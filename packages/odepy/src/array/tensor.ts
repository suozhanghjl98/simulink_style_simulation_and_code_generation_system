/**
 * 双方言共用张量中间表示（TExpr / TStmt）与静态形状推断、类型检查构造器。
 *
 * 依据：docs/15 §2.1–2.4、§3、§4.3、§5.3、§6 与 docs/14 §4.3（R7/R12/R14/R15/R24/R27/R30）。
 * - 两套前端把各自 AST 降级为同一 TExpr/TStmt，再交唯一 StaticExpander 展开。
 * - 所有构造器以 offset 为末参并执行静态形状/类型检查，绝不产生非法 IR；
 * - 广播严格复用 contracts.canBroadcast（双向规范化广播，禁止单行↔单列自动转换）；
 * - 数组字面量默认 defaultFloat（float64），带目标类型上下文时按 R14 适配并做范围检查，
 *   已定型张量之间禁止跨精度隐式提升（V24）。
 */
import {
  MAX_ROM_ELEMENTS,
  MODEL_MAX_LOOP,
  canBroadcast,
  equivalentShape,
  formatShape,
  inferArrayShape,
  parseShape,
  shapeSize,
  type CanonicalShape,
  type DataType,
  type ShapeSpec,
} from '@ode/contracts';
import { FUNCTION_SPECS, FUNCTION_SPEC_IDS } from '../../../blockspecs/src/functions';
import { TensorError, withOffset, type Offset } from './diagnostics';
import { ShapeTable } from './shapeTable';

/* ------------------------------- TExpr / TStmt ------------------------------- */

export type TensorElemOp =
  | '+' | '-' | '*' | '/' | '//' | '%' | '**'
  | '<' | '<=' | '>' | '>=' | '==' | '!=' | '~='
  | 'and' | 'or' | '&&' | '||';

export type TensorReduceOp = 'sum' | 'dot' | 'all' | 'any';

export type TensorFactory = 'zeros' | 'ones' | 'eye';

/** 0-based 静态索引片段；stop 采用左闭右开 [start, stop)，方言层负责换算下标基准 */
export type TIndexPart =
  | { readonly kind: 'const'; readonly value: number }
  | { readonly kind: 'slice'; readonly start: number; readonly stop: number }
  | { readonly kind: 'colon' }
  | { readonly kind: 'dynamic'; readonly expr: TExpr };

export interface TExprBase {
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
  readonly offset?: Offset;
}

export type TExpr =
  | (TExprBase & { readonly kind: 'scalar'; readonly value: number; readonly shape: 'scalar' })
  | (TExprBase & { readonly kind: 'literal'; readonly flatValues: readonly number[] })
  | (TExprBase & { readonly kind: 'construct'; readonly items: readonly TExpr[] })
  | (TExprBase & { readonly kind: 'ref'; readonly name: string })
  | (TExprBase & {
      readonly kind: 'index';
      readonly base: TExpr;
      readonly indices: readonly TIndexPart[];
      readonly dynamic: boolean;
    })
  | (TExprBase & {
      readonly kind: 'slice';
      readonly base: TExpr;
      readonly ranges: readonly TIndexPart[];
    })
  | (TExprBase & { readonly kind: 'transpose'; readonly base: TExpr })
  | (TExprBase & { readonly kind: 'unary'; readonly op: '-' | '+' | 'not' | '~'; readonly arg: TExpr })
  | (TExprBase & { readonly kind: 'elem_op'; readonly op: TensorElemOp; readonly lhs: TExpr; readonly rhs: TExpr })
  | (TExprBase & { readonly kind: 'mat_mul'; readonly lhs: TExpr; readonly rhs: TExpr })
  | (TExprBase & { readonly kind: 'reduce'; readonly op: TensorReduceOp; readonly args: readonly TExpr[]; readonly shape: 'scalar' })
  | (TExprBase & { readonly kind: 'call'; readonly fnName: string; readonly args: readonly TExpr[] })
  | (TExprBase & { readonly kind: 'cast'; readonly arg: TExpr })
  | (TExprBase & { readonly kind: 'mux'; readonly cond: TExpr; readonly thenExpr: TExpr; readonly elseExpr: TExpr });

export type TStmt =
  | (TExprBase & { readonly kind: 'assign'; readonly name: string; readonly expr: TExpr })
  | (TExprBase & {
      readonly kind: 'in_place_assign';
      readonly name: string;
      readonly indices: readonly TIndexPart[];
      readonly expr: TExpr;
    })
  | { readonly kind: 'if'; readonly cond: TExpr; readonly thenStmts: readonly TStmt[]; readonly elseStmts: readonly TStmt[]; readonly offset?: Offset }
  | {
      readonly kind: 'for';
      readonly index: string;
      readonly indexShape: ShapeSpec;
      readonly from: number;
      readonly to: number;
      readonly step: number;
      readonly bodyStmts: readonly TStmt[];
      readonly mode: 'static' | 'bounded';
      readonly offset?: Offset;
    }
  | { readonly kind: 'return'; readonly exprs: readonly TExpr[]; readonly offset?: Offset };

export interface TProgram {
  readonly name: string;
  readonly table: ShapeTable;
  readonly inputs: readonly string[];
  readonly outputs: readonly string[];
  readonly stmts: readonly TStmt[];
}

/* --------------------------------- 常量表 --------------------------------- */

const COMPARISON_OPS = new Set<string>(['<', '<=', '>', '>=', '==', '!=', '~=']);
const LOGICAL_OPS = new Set<string>(['and', 'or', '&&', '||']);
const BOOL_OUTPUT_FUNCS = new Set<string>(['not', 'lt', 'le', 'gt', 'ge', 'eq', 'ne']);
const ELEM_OPS = new Set<string>([
  '+', '-', '*', '/', '//', '%', '**',
  '<', '<=', '>', '>=', '==', '!=', '~=',
  'and', 'or', '&&', '||',
]);
const FACTORY_NAMES = new Set<string>(['zeros', 'ones', 'eye']);
const REGISTERED_FUNCS: ReadonlySet<string> = new Set(FUNCTION_SPEC_IDS);

/** float32 最大有限正数（IEEE-754 binary32） */
const FLOAT32_MAX = 3.4028234663852886e38;

const INT_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  int8: [-128, 127],
  int16: [-32768, 32767],
  int32: [-2147483648, 2147483647],
  uint8: [0, 255],
  uint16: [0, 65535],
  uint32: [0, 4294967295],
};

/* -------------------------------- 基础工具 -------------------------------- */

function canonicalOf(spec: ShapeSpec): CanonicalShape {
  try {
    return parseShape(spec);
  } catch (err) {
    throw withOffset(err, { start: 0, end: 0 });
  }
}

function requireShapeWithinRom(spec: ShapeSpec, offset: Offset): ShapeSpec {
  try {
    parseShape(spec);
    return spec;
  } catch (err) {
    throw withOffset(err, offset);
  }
}

function requireDtype(dtype: DataType, offset: Offset): void {
  if (!(dtype in INT_RANGES) && dtype !== 'bool' && dtype !== 'float32' && dtype !== 'float64') {
    throw new TensorError('E_TYPE_CONFLICT', `未知元素类型 '${dtype}'`, offset);
  }
}

/** 字面量元素编译期范围检查（V24 R14） */
export function checkValueRange(value: number, dtype: DataType, offset: Offset): void {
  requireDtype(dtype, offset);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TensorError('E_TYPE_RANGE', `元素值 ${String(value)} 不是有限数值，无法适配 ${dtype}`, offset);
  }
  if (dtype === 'bool') {
    if (value !== 0 && value !== 1) {
      throw new TensorError('E_TYPE_RANGE', `bool 元素只能为 0 或 1，实际 ${value}`, offset);
    }
    return;
  }
  if (dtype === 'float64') return;
  if (dtype === 'float32') {
    if (Math.abs(value) > FLOAT32_MAX) {
      throw new TensorError('E_TYPE_RANGE', `元素值 ${value} 超出 float32 可表示范围`, offset);
    }
    return;
  }
  const range = INT_RANGES[dtype];
  if (!Number.isInteger(value) || value < range[0] || value > range[1]) {
    throw new TensorError(
      'E_TYPE_RANGE',
      `元素值 ${value} 超出 ${dtype} 可表示范围 [${range[0]}, ${range[1]}]`,
      offset,
      '请调整字面量或使用显式类型转换',
    );
  }
}

/** 展平嵌套行主序数值表 */
export function flattenValues(
  value: unknown,
  offset: Offset,
): { shape: ShapeSpec; flatValues: readonly number[] } {
  let inferred: ShapeSpec;
  try {
    inferred = inferArrayShape(value);
  } catch (err) {
    throw withOffset(err, offset);
  }
  const flat: number[] = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
    } else {
      flat.push(item as number);
    }
  };
  visit(value);
  return { shape: inferred, flatValues: flat };
}

/** 双向规范化广播判定（docs/15 §2.2）；不兼容报 E_SHAPE */
export function checkBroadcast(
  lhs: ShapeSpec,
  rhs: ShapeSpec,
  offset: Offset,
): ShapeSpec {
  try {
    const result = canBroadcast(lhs, rhs);
    if (!result) {
      const a = parseShape(lhs);
      const b = parseShape(rhs);
      const singleRowVsCol = (a.rows === 1 && b.cols === 1 && b.rows > 1)
        || (b.rows === 1 && a.cols === 1 && a.rows > 1);
      throw new TensorError(
        'E_SHAPE',
        `形状 ${lhs} 与 ${rhs} 不兼容${singleRowVsCol ? '：禁止单行矩阵与单列矩阵自动转换' : ''}`,
        offset,
        singleRowVsCol
          ? '请显式转置或调用 dot 计算点积'
          : '仅允许 (1,1)↔任意、(N,1)↔(N,C)、(1,N)↔(R,N) 沿同轴广播',
      );
    }
    return formatShape(result);
  } catch (err) {
    throw withOffset(err, offset);
  }
}

function assertSameDtype(lhs: DataType, rhs: DataType, offset: Offset): void {
  if (lhs !== rhs) {
    throw new TensorError(
      'E_TYPE_CONFLICT',
      `元素类型不兼容：${lhs} 与 ${rhs}`,
      offset,
      '禁止跨精度隐式提升，请用 T(x) 显式转换',
    );
  }
}

function assertScalarCondition(cond: TExpr, offset: Offset): void {
  const c = canonicalOf(cond.shape);
  if (c.rows !== 1 || c.cols !== 1) {
    throw new TensorError('E_SHAPE', `条件必须是标量 bool，实际形状 ${cond.shape}`, offset);
  }
  if (cond.dtype !== 'bool') {
    throw new TensorError('E_TYPE_CONFLICT', `条件必须是 bool，实际元素类型 ${cond.dtype}`, offset);
  }
}

/* -------------------------------- 叶节点构造 -------------------------------- */

export interface ScalarOptions {
  readonly dtype?: DataType;
  readonly offset?: Offset;
}

/** 标量常量 */
export function scalar(value: number, options: ScalarOptions = {}): TExpr & { readonly kind: 'scalar' } {
  const offset = options.offset ?? { start: 0, end: 0 };
  const dtype = options.dtype ?? 'float64';
  checkValueRange(value, dtype, offset);
  return { kind: 'scalar', value, shape: 'scalar', dtype, ...(options.offset ? { offset } : {}) };
}

export interface LiteralOptions {
  /** 目标元素类型；提供时按目标适配并范围检查 */
  readonly targetDtype?: DataType;
  /** 目标形状；提供时必须与字面量推导形状属于同一归一化等价类 */
  readonly targetShape?: ShapeSpec;
  /** 无目标类型上下文时的默认浮点类型，默认 float64 */
  readonly defaultFloat?: DataType;
  readonly offset?: Offset;
}

/** 数组字面量（行主序嵌套数组 → TLiteral） */
export function literal(
  value: unknown,
  options: LiteralOptions = {},
): TExpr & { readonly kind: 'literal' } {
  const offset = options.offset ?? { start: 0, end: 0 };
  const { shape: inferred, flatValues } = flattenValues(value, offset);
  const dtype = options.targetDtype ?? options.defaultFloat ?? 'float64';
  checkValueRange(0, dtype, offset);
  for (let i = 0; i < flatValues.length; i++) {
    checkValueRange(flatValues[i], dtype, offset);
  }
  const shape = options.targetShape ?? inferred;
  requireShapeWithinRom(shape, offset);
  // 带目标形状时扁平数组按行主序解释（TLiteral 的 canonical 表达）
  if (flatValues.length !== shapeSize(shape)) {
    throw new TensorError(
      'E_SHAPE',
      `字面量元素数 ${flatValues.length} 与形状 ${shape} 不一致（推导形状 ${inferred}）`,
      offset,
    );
  }
  return {
    kind: 'literal',
    shape,
    dtype,
    flatValues,
    ...(options.offset ? { offset } : {}),
  };
}

/** 编译期工厂函数 zeros / ones / eye 直接折叠为 TLiteral */
export function factory(
  fnName: TensorFactory,
  dims: readonly number[],
  options: LiteralOptions = {},
): TExpr & { readonly kind: 'literal' } {
  const offset = options.offset ?? { start: 0, end: 0 };
  let rows: number;
  let cols: number;
  if (fnName === 'eye') {
    if (dims.length !== 1) {
      throw new TensorError('E_BODY_SYNTAX', `eye 需要 1 个维度参数，实际 ${dims.length}`, offset);
    }
    rows = dims[0];
    cols = dims[0];
  } else if (dims.length === 1) {
    rows = dims[0];
    cols = 1;
  } else if (dims.length === 2) {
    rows = dims[0];
    cols = dims[1];
  } else {
    throw new TensorError('E_BODY_SYNTAX', `${fnName} 只接受 1 或 2 个维度参数`, offset);
  }
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1) {
    throw new TensorError('E_TYPE_RANGE', `${fnName} 维度须为正整数，实际 (${String(rows)}, ${String(cols)})`, offset);
  }
  const shape = rows === 1 && cols === 1
    ? 'scalar'
    : cols === 1
      ? `vec[${rows}]`
      : `mat[${rows},${cols}]`;
  requireShapeWithinRom(shape, offset); // 超限报 E_SHAPE_RANGE
  if (shapeSize(shape) > MAX_ROM_ELEMENTS) {
    throw new TensorError('E_SHAPE_RANGE', `${fnName}${shape} 元素数超过 MAX_ROM_ELEMENTS = ${MAX_ROM_ELEMENTS}`, offset);
  }
  const dtype = options.targetDtype ?? options.defaultFloat ?? 'float64';
  const fill = fnName === 'ones' ? 1 : 0;
  const size = rows * cols;
  const flatValues = new Array<number>(size);
  for (let i = 0; i < size; i++) {
    flatValues[i] = fnName === 'eye' ? (Math.floor(i / cols) === i % cols ? 1 : 0) : fill;
  }
  return literal(flatValues, {
    targetShape: shape,
    targetDtype: dtype,
    offset,
  });
}

/** 运行期标量分量构造数组（如 R @ [x, y]、MATLAB [x; y]），行主序 */
export function construct(
  items: readonly TExpr[] | readonly (readonly TExpr[])[],
  offset: Offset,
  explicitShape?: ShapeSpec,
): TExpr & { readonly kind: 'construct' } {
  if (items.length === 0) {
    throw new TensorError('E_SHAPE', '数组构造不能为空', offset);
  }
  const first = items[0];
  let flat: readonly TExpr[];
  let inferred: ShapeSpec;
  if (Array.isArray(first)) {
    const rows = items as readonly (readonly TExpr[])[];
    const cols = rows[0].length;
    if (cols === 0) {
      throw new TensorError('E_SHAPE', '二维数组首行不能为空', offset);
    }
    for (let i = 0; i < rows.length; i++) {
      if (!Array.isArray(rows[i]) || rows[i].length !== cols) {
        throw new TensorError('E_SHAPE', `二维数组第 ${i} 行长度与首行不一致`, offset);
      }
    }
    flat = rows.flat();
    inferred = rows.length === 1 && cols === 1 ? 'scalar'
      : rows.length === 1 ? `mat[1,${cols}]`
        : cols === 1 ? `vec[${rows.length}]`
          : `mat[${rows.length},${cols}]`;
  } else {
    flat = items as readonly TExpr[];
    inferred = flat.length === 1 ? 'vec[1]' : `vec[${flat.length}]`;
  }
  const dtype = flat[0].dtype;
  for (const item of flat) {
    assertSameDtype(dtype, item.dtype, offset);
    const c = canonicalOf(item.shape);
    if (c.rows !== 1 || c.cols !== 1) {
      throw new TensorError('E_SHAPE', `数组构造分量必须是标量，实际 ${item.shape}`, offset);
    }
  }
  const shape = explicitShape ?? inferred;
  requireShapeWithinRom(shape, offset);
  if (explicitShape && !equivalentShape(inferred, explicitShape)) {
    throw new TensorError('E_SHAPE', `构造形状 ${inferred} 与目标形状 ${explicitShape} 冲突`, offset);
  }
  if (flat.length !== shapeSize(shape)) {
    throw new TensorError('E_SHAPE', `构造分量数 ${flat.length} 与形状 ${shape} 不一致`, offset);
  }
  return {
    kind: 'construct', items: flat, shape, dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 符号引用（从 ShapeTable 查形状与 dtype；未绑定报 E_BODY_SYNTAX） */
export function ref(table: ShapeTable, name: string, offset: Offset): TExpr & { readonly kind: 'ref' } {
  const entry = table.require(name, offset);
  return {
    kind: 'ref',
    name,
    shape: entry.shape,
    dtype: entry.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/* ---------------------------- 索引 / 切片 / 转置 ---------------------------- */

function resolveAxisPart(
  part: TIndexPart,
  extent: number,
  axisName: string,
  offset: Offset,
): { kind: 'const'; value: number } | { kind: 'range'; start: number; stop: number } | { kind: 'dynamic' } {
  if (part.kind === 'dynamic') return { kind: 'dynamic' };
  if (part.kind === 'const') {
    if (!Number.isInteger(part.value) || part.value < 0 || part.value >= extent) {
      throw new TensorError(
        'E_TYPE_RANGE',
        `${axisName} 常量下标 ${part.value} 越界，合法范围 [0, ${extent - 1}]`,
        offset,
      );
    }
    return { kind: 'const', value: part.value };
  }
  if (part.kind === 'colon') return { kind: 'range', start: 0, stop: extent };
  if (!Number.isInteger(part.start) || !Number.isInteger(part.stop)
    || part.start < 0 || part.stop > extent || part.start >= part.stop) {
    throw new TensorError(
      'E_TYPE_RANGE',
      `${axisName} 切片 [${part.start}, ${part.stop}) 越界，合法范围 [0, ${extent}] 且 start < stop`,
      offset,
    );
  }
  return { kind: 'range', start: part.start, stop: part.stop };
}

/** 常量下标索引（含矩阵单下标行切片、双下标标量） */
export function index(
  base: TExpr,
  indices: readonly TIndexPart[],
  offset: Offset,
  explicitShape?: ShapeSpec,
): TExpr & { readonly kind: 'index' } {
  const canonical = canonicalOf(base.shape);
  if (indices.length < 1 || indices.length > 2) {
    throw new TensorError('E_SHAPE', `索引维数 ${indices.length} 超出 rank ≤ 2`, offset);
  }
  const dynamic = indices.some((part) => part.kind === 'dynamic');
  let resultShape: ShapeSpec;
  if (dynamic) {
    if (!explicitShape) {
      throw new TensorError('E_BODY_SYNTAX', '运行期下标与定界循环将在 P4 开放', offset);
    }
    resultShape = explicitShape;
  } else if (canonical.cols === 1 && indices.length === 1) {
    const part = resolveAxisPart(indices[0], canonical.rows, '向量', offset);
    if (part.kind === 'dynamic') {
      throw new TensorError('E_BODY_SYNTAX', '运行期下标与定界循环将在 P4 开放', offset);
    }
    resultShape = part.kind === 'const' ? 'scalar' : `vec[${part.stop - part.start}]`;
  } else if (indices.length === 1) {
    // mat[R,C] 单下标 = 行切片 mat[1,C]（非 MATLAB 线性索引，R12）
    const part = resolveAxisPart(indices[0], canonical.rows, '行', offset);
    if (part.kind === 'dynamic') {
      throw new TensorError('E_BODY_SYNTAX', '运行期下标与定界循环将在 P4 开放', offset);
    }
    resultShape = part.kind === 'const'
      ? `mat[1,${canonical.cols}]`
      : `mat[${part.stop - part.start},${canonical.cols}]`;
  } else {
    const row = resolveAxisPart(indices[0], canonical.rows, '行', offset);
    const col = resolveAxisPart(indices[1], canonical.cols, '列', offset);
    if (row.kind === 'dynamic' || col.kind === 'dynamic') {
      throw new TensorError('E_BODY_SYNTAX', '运行期下标与定界循环将在 P4 开放', offset);
    }
    resultShape = row.kind === 'const' && col.kind === 'const'
      ? 'scalar'
      : `mat[${row.kind === 'const' ? 1 : row.stop - row.start},${col.kind === 'const' ? 1 : col.stop - col.start}]`;
  }
  requireShapeWithinRom(resultShape, offset);
  return {
    kind: 'index',
    base,
    indices,
    dynamic,
    shape: resultShape,
    dtype: base.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 切片（R12：行切片 → mat[1,C]，列切片 → vec[R]，向量切片始终返回向量） */
export function slice(
  base: TExpr,
  ranges: readonly TIndexPart[],
  offset: Offset,
): TExpr & { readonly kind: 'slice' } {
  const canonical = canonicalOf(base.shape);
  if (ranges.length < 1 || ranges.length > 2) {
    throw new TensorError('E_SHAPE', `切片维数 ${ranges.length} 超出 rank ≤ 2`, offset);
  }
  if (ranges.some((part) => part.kind === 'dynamic')) {
    throw new TensorError('E_BODY_SYNTAX', '运行期切片与定界循环将在 P4 开放', offset);
  }
  const row = resolveAxisPart(ranges[0], canonical.rows, '行', offset);
  if (row.kind === 'dynamic') {
    throw new TensorError('E_BODY_SYNTAX', '运行期切片与定界循环将在 P4 开放', offset);
  }
  const col = ranges.length === 2
    ? resolveAxisPart(ranges[1], canonical.cols, '列', offset)
    : { kind: 'range' as const, start: 0, stop: canonical.cols };
  if (col.kind === 'dynamic') {
    throw new TensorError('E_BODY_SYNTAX', '运行期切片与定界循环将在 P4 开放', offset);
  }
  const rowExtent = row.kind === 'const' ? 1 : row.stop - row.start;
  const colExtent = col.kind === 'const' ? 1 : col.stop - col.start;
  if (canonical.cols === 1 && ranges.length === 1 && row.kind === 'range') {
    // 向量切片始终返回向量（R12）
    requireShapeWithinRom(`vec[${rowExtent}]`, offset);
    return {
      kind: 'slice', base, ranges, shape: `vec[${rowExtent}]`, dtype: base.dtype,
      ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
    };
  }
  if (row.kind === 'const' && col.kind === 'range') {
    // 行切片保持单行矩阵，不转为 vec[C]（R7/R12）
    requireShapeWithinRom(`mat[1,${colExtent}]`, offset);
    return {
      kind: 'slice', base, ranges, shape: `mat[1,${colExtent}]`, dtype: base.dtype,
      ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
    };
  }
  if (row.kind === 'range' && col.kind === 'const') {
    // 列切片返回列向量 vec[R]
    requireShapeWithinRom(`vec[${rowExtent}]`, offset);
    return {
      kind: 'slice', base, ranges, shape: `vec[${rowExtent}]`, dtype: base.dtype,
      ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
    };
  }
  const resultShape = rowExtent === 1 && colExtent === 1
    ? 'scalar'
    : colExtent === 1
      ? `vec[${rowExtent}]`
      : `mat[${rowExtent},${colExtent}]`;
  requireShapeWithinRom(resultShape, offset);
  return {
    kind: 'slice', base, ranges, shape: resultShape, dtype: base.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 转置（编译期索引重排；标量转置无意义报 E_BODY_OPERATOR） */
export function transpose(base: TExpr, offset: Offset): TExpr & { readonly kind: 'transpose' } {
  const c = canonicalOf(base.shape);
  if (c.rows === 1 && c.cols === 1) {
    throw new TensorError('E_BODY_OPERATOR', '标量后的转置符号无意义', offset);
  }
  const shape = formatShape({ rows: c.cols, cols: c.rows });
  return {
    kind: 'transpose',
    base,
    shape,
    dtype: base.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/* ------------------------------- 运算节点构造 ------------------------------- */

/** 一元运算 */
export function unary(
  op: '-' | '+' | 'not' | '~',
  arg: TExpr,
  offset: Offset,
): TExpr & { readonly kind: 'unary' } {
  if (op === 'not') {
    const c = canonicalOf(arg.shape);
    if (c.rows !== 1 || c.cols !== 1) {
      throw new TensorError('E_SHAPE', `逻辑非只接受标量，实际 ${arg.shape}`, offset);
    }
    return { kind: 'unary', op, arg, shape: 'scalar', dtype: 'bool', ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
  }
  return {
    kind: 'unary', op, arg, shape: arg.shape, dtype: arg.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 逐元素二元运算（含比较与标量逻辑；双向规范化广播） */
export function elemOp(
  op: TensorElemOp,
  lhs: TExpr,
  rhs: TExpr,
  offset: Offset,
): TExpr & { readonly kind: 'elem_op' } {
  if (!ELEM_OPS.has(op)) {
    throw new TensorError('E_BODY_OPERATOR', `不支持的逐元素算子 '${op}'`, offset);
  }
  assertSameDtype(lhs.dtype, rhs.dtype, offset);
  const canonicalOp = op === '~=' ? '!=' : op === 'and' ? '&&' : op === 'or' ? '||' : op;
  const shape = checkBroadcast(lhs.shape, rhs.shape, offset);
  if (LOGICAL_OPS.has(op)) {
    const lc = canonicalOf(lhs.shape);
    const rc = canonicalOf(rhs.shape);
    if (lc.rows !== 1 || lc.cols !== 1 || rc.rows !== 1 || rc.cols !== 1) {
      throw new TensorError('E_SHAPE', `${op} 仅接受标量 bool 操作数`, offset);
    }
    if (lhs.dtype !== 'bool') {
      throw new TensorError('E_TYPE_CONFLICT', `${op} 操作数必须是 bool，实际 ${lhs.dtype}`, offset);
    }
  }
  if (canonicalOp === '/') {
    const lc = canonicalOf(lhs.shape);
    const rc = canonicalOf(rhs.shape);
    if ((lc.rows !== 1 || lc.cols !== 1) && (rc.rows !== 1 || rc.cols !== 1)) {
      throw new TensorError('E_BODY_OPERATOR', '矩阵右除 A / B 不开放，请使用逐元素 ./', offset);
    }
  }
  const dtype: DataType = COMPARISON_OPS.has(canonicalOp) || LOGICAL_OPS.has(op)
    ? 'bool'
    : lhs.dtype;
  return {
    kind: 'elem_op', op: canonicalOp, lhs, rhs, shape, dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 矩阵乘；sum_k 累加顺序固定，禁止重排与 FMA 收缩（由展开器保证） */
export function matMul(
  lhs: TExpr,
  rhs: TExpr,
  offset: Offset,
): TExpr & { readonly kind: 'mat_mul' } {
  assertSameDtype(lhs.dtype, rhs.dtype, offset);
  const a = canonicalOf(lhs.shape);
  const b = canonicalOf(rhs.shape);
  if (a.cols !== b.rows) {
    const bothColumns = a.cols === 1 && b.cols === 1 && a.rows > 1 && b.rows > 1;
    throw new TensorError(
      'E_SHAPE',
      `矩阵乘形状不兼容：${lhs.shape} (${a.rows}×${a.cols}) 与 ${rhs.shape} (${b.rows}×${b.cols})，内维 ${a.cols} ≠ ${b.rows}`,
      offset,
      bothColumns
        ? '两向量裸 @ / * 报 E_SHAPE；点积须显式 np.dot / a.T @ b / a\' * b，外积写 a @ b.T / a * b\''
        : '请检查内维或显式转置',
    );
  }
  const spec = formatShape({ rows: a.rows, cols: b.cols });
  requireShapeWithinRom(spec, offset);
  return {
    kind: 'mat_mul', lhs, rhs, shape: spec, dtype: lhs.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 归约 sum / dot / all / any，结果恒为标量 */
export function reduce(
  op: TensorReduceOp,
  args: readonly TExpr[],
  offset: Offset,
): TExpr & { readonly kind: 'reduce' } {
  if (op === 'dot') {
    if (args.length !== 2) {
      throw new TensorError('E_BODY_SYNTAX', `dot 需要 2 个参数，实际 ${args.length}`, offset);
    }
    assertSameDtype(args[0].dtype, args[1].dtype, offset);
    const a = canonicalOf(args[0].shape);
    const b = canonicalOf(args[1].shape);
    const bothCols = a.cols === 1 && b.cols === 1 && a.rows === b.rows;
    const rowDotCol = a.rows === 1 && b.cols === 1 && a.cols === b.rows;
    if (!bothCols && !rowDotCol) {
      throw new TensorError(
        'E_SHAPE',
        `dot 参数形状不兼容：${args[0].shape} 与 ${args[1].shape}`,
        offset,
        '点积要求两列向量同长，或行向量与列向量内维相等',
      );
    }
    return { kind: 'reduce', op, args, shape: 'scalar', dtype: args[0].dtype, ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
  }
  if (args.length !== 1) {
    throw new TensorError('E_BODY_SYNTAX', `${op} 需要 1 个参数，实际 ${args.length}`, offset);
  }
  const dtype: DataType = op === 'all' || op === 'any' ? 'bool' : args[0].dtype;
  return { kind: 'reduce', op, args, shape: 'scalar', dtype, ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
}

/** 42 个注册算子的逐元素广播形式（工厂函数须走 factory） */
export function call(
  fnName: string,
  args: readonly TExpr[],
  offset: Offset,
): TExpr & { readonly kind: 'call' } {
  if (FACTORY_NAMES.has(fnName)) {
    throw new TensorError('E_BODY_OPERATOR', `工厂函数 ${fnName} 须通过 factory() 编译期折叠`, offset);
  }
  if (!REGISTERED_FUNCS.has(fnName)) {
    throw new TensorError('E_BODY_OPERATOR', `未注册算子 '${fnName}'`, offset);
  }
  const spec = FUNCTION_SPECS[fnName];
  if (!spec || args.length !== spec.signature.arity) {
    throw new TensorError(
      'E_BODY_SYNTAX',
      `算子 '${fnName}' 需要 ${spec?.signature.arity ?? '?'} 个参数，实际 ${args.length}`,
      offset,
    );
  }
  let shape: ShapeSpec = 'scalar';
  for (const arg of args) {
    assertSameDtype(args[0].dtype, arg.dtype, offset);
    shape = checkBroadcast(shape, arg.shape, offset);
  }
  const dtype: DataType = BOOL_OUTPUT_FUNCS.has(fnName) ? 'bool' : args[0].dtype;
  return { kind: 'call', fnName, args, shape, dtype, ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
}

/** 显式类型转换 T(x)（改变 dtype 的唯一合法途径） */
export function cast(
  arg: TExpr,
  dtype: DataType,
  offset: Offset,
): TExpr & { readonly kind: 'cast' } {
  requireDtype(dtype, offset);
  return {
    kind: 'cast', arg, dtype, shape: arg.shape,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 表达式级条件选择（条件须标量 bool；两支形状与 dtype 严格一致） */
export function mux(
  cond: TExpr,
  thenExpr: TExpr,
  elseExpr: TExpr,
  offset: Offset,
): TExpr & { readonly kind: 'mux' } {
  assertScalarCondition(cond, offset);
  if (!equivalentShape(thenExpr.shape, elseExpr.shape)) {
    throw new TensorError(
      'E_SHAPE',
      `条件分支形状不一致：${thenExpr.shape} 与 ${elseExpr.shape}`,
      offset,
    );
  }
  assertSameDtype(thenExpr.dtype, elseExpr.dtype, offset);
  return {
    kind: 'mux', cond, thenExpr, elseExpr, shape: thenExpr.shape, dtype: thenExpr.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/* -------------------------------- 语句节点构造 -------------------------------- */

/** 不可变 SSA 赋值；调用方可同时用 ShapeTable.registerLocal 登记局部符号 */
export function assign(
  name: string,
  expr: TExpr,
  offset: Offset,
): TStmt & { readonly kind: 'assign' } {
  return {
    kind: 'assign', name, expr, shape: expr.shape, dtype: expr.dtype,
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 原地元素赋值统一拦截（E_COMPUTE_STATE） */
export function inPlaceAssign(
  name: string,
  indices: readonly TIndexPart[],
  expr: TExpr,
  offset: Offset,
): never {
  throw new TensorError(
    'E_COMPUTE_STATE',
    `禁止原地元素赋值 '${name}[...] = ...'`,
    offset,
    '向量值不可变，请构造新变量',
  );
}

/** 标量 bool 条件分支 */
export function ifStmt(
  cond: TExpr,
  thenStmts: readonly TStmt[],
  elseStmts: readonly TStmt[] = [],
  offset: Offset = { start: 0, end: 0 },
): TStmt & { readonly kind: 'if' } {
  assertScalarCondition(cond, offset);
  return { kind: 'if', cond, thenStmts, elseStmts, ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
}

/** 定界循环；上界超 MODEL_MAX_LOOP 报 E_SHAPE_RANGE；N > 16 标记 bounded */
export function forStmt(
  index: string,
  from: number,
  to: number,
  step: number,
  bodyStmts: readonly TStmt[],
  offset: Offset,
): TStmt & { readonly kind: 'for' } {
  if (!Number.isInteger(from) || !Number.isInteger(to) || !Number.isInteger(step) || step <= 0 || to < from) {
    throw new TensorError('E_TYPE_RANGE', `循环界 (${String(from)}, ${String(to)}, ${String(step)}) 非法`, offset);
  }
  const iterations = Math.floor((to - from) / step) + 1;
  if (iterations > MODEL_MAX_LOOP) {
    throw new TensorError(
      'E_SHAPE_RANGE',
      `运行期循环上界 ${iterations} 超过 MODEL_MAX_LOOP = ${MODEL_MAX_LOOP}`,
      offset,
      '请分块或拆分为多个循环',
    );
  }
  return {
    kind: 'for',
    index,
    indexShape: 'scalar',
    from,
    to,
    step,
    bodyStmts,
    mode: iterations > 16 ? 'bounded' : 'static',
    ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}),
  };
}

/** 返回表达式列表 */
export function returnStmt(
  exprs: readonly TExpr[],
  offset: Offset = { start: 0, end: 0 },
): TStmt & { readonly kind: 'return' } {
  return { kind: 'return', exprs, ...(offset.start !== 0 || offset.end !== 0 ? { offset } : {}) };
}

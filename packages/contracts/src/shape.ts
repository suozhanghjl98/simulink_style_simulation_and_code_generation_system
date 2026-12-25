/**
 * ShapeSpec 形状基础设施（纯函数，无全局可变状态）。
 *
 * 依据：docs/14 §2.2、§2.3、§3.3、§6（V26）与 docs/15 §2.1–2.4、§3.1、§6。
 * 形状记法：'scalar' | 'vec[N]' | 'mat[R,C]'，N/R/C 为编译期正整数常量，rank ≤ 2。
 * 存储序统一行主序：vec[N] 占 N 个连续标量槽位，mat[R,C] 的 (i,j) 偏移为 i*C+j。
 */

export type ShapeSpec = string;

export interface CanonicalShape {
  readonly rows: number;
  readonly cols: number;
}

export type ShapeDiagnosticCode = 'E_SHAPE' | 'E_SHAPE_RANGE' | 'E_TYPE_RANGE';

export interface ShapeDiagnostic {
  code: ShapeDiagnosticCode;
  message: string;
  offset?: { start: number; end: number };
}

/** 合法 ShapeSpec 语法（正整数、无前导零、rank ≤ 2；不带 g 标志，避免 lastIndex 状态） */
export const SHAPE_PATTERN: RegExp =
  /^(?:scalar|vec\[([1-9]\d*)\]|mat\[([1-9]\d*),([1-9]\d*)\])$/;

export const SHAPE_SPEC_DESCRIPTION: string =
  "ShapeSpec := 'scalar' | 'vec[N]' | 'mat[R,C]'（N/R/C 为编译期正整数常量，rank ≤ 2，行主序）";

/** 静态展开每维 ≤ 16；超出时降级为定界循环与运行期下标（不报错） */
export const MAX_STATIC_DIM = 16;
/** 单个 Compute 静态展开标量语句上限；超出时降级为定界循环（不报错） */
export const MAX_STATIC_STATEMENTS = 4096;
/** 绝对资源上限：单动态信号元素数 */
export const MAX_DYNAMIC_SIGNAL_ELEMENTS = 4096;
/** 绝对资源上限：单只读常量 ROM / 参数数组元素数（容纳 4561 数的 4D MTPA 表） */
export const MAX_ROM_ELEMENTS = 8192;
/** 绝对资源上限：单模型标量槽位总数 */
export const MAX_TOTAL_SLOTS = 65536;
/** 绝对资源上限：单运行期循环上界（解释执行与 C99 统一） */
export const MODEL_MAX_LOOP = 1024;
/** 运行期下标越界故障码 */
export const E_INDEX_OOB = 1;

/** 带唯一诊断码的形状错误，供上层转换为正式 Diagnostic */
export class ShapeError extends Error implements ShapeDiagnostic {
  readonly code: ShapeDiagnosticCode;
  readonly offset?: { start: number; end: number };

  constructor(code: ShapeDiagnosticCode, message: string, offset?: { start: number; end: number }) {
    super(`[${code}] ${message}`);
    this.name = 'ShapeError';
    this.code = code;
    if (offset) this.offset = offset;
  }
}

function fail(code: ShapeDiagnosticCode, message: string): never {
  throw new ShapeError(code, message);
}

/** 统一诊断载体（P0 仅提供工具，不接入编译器） */
export function shapeDiagnostic(
  code: ShapeDiagnosticCode,
  message: string,
  offset?: { start: number; end: number },
): ShapeDiagnostic {
  return offset ? { code, message, offset } : { code, message };
}

/**
 * 解析 ShapeSpec 为归一化 (rows, cols)。
 * 非法语法与非正整数报 E_SHAPE；维度/元素数超过绝对容量上限报 E_SHAPE_RANGE。
 * MAX_STATIC_DIM = 16 是静态展开降级阈值，不是 parseShape 的报错条件。
 */
export function parseShape(spec: string): CanonicalShape {
  const match = typeof spec === 'string' ? SHAPE_PATTERN.exec(spec) : null;
  if (!match) {
    fail('E_SHAPE', `非法 ShapeSpec：${String(spec)}；${SHAPE_SPEC_DESCRIPTION}`);
  }
  let rows = 1;
  let cols = 1;
  if (match[1] !== undefined) {
    cols = 1;
    rows = Number(match[1]);
  } else if (match[2] !== undefined) {
    rows = Number(match[2]);
    cols = Number(match[3]);
  }
  if (
    !Number.isSafeInteger(rows) ||
    !Number.isSafeInteger(cols) ||
    rows < 1 ||
    cols < 1 ||
    rows > MAX_ROM_ELEMENTS ||
    cols > MAX_ROM_ELEMENTS ||
    rows * cols > MAX_ROM_ELEMENTS
  ) {
    fail(
      'E_SHAPE_RANGE',
      `ShapeSpec '${spec}' 维度越界：单形状元素数不得超过 MAX_ROM_ELEMENTS = ${MAX_ROM_ELEMENTS}`,
    );
  }
  return { rows, cols };
}

/** 归一化 (rows, cols) 格式化回 canonical ShapeSpec */
export function formatShape(shape: CanonicalShape): string {
  const { rows, cols } = shape;
  if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1) {
    fail('E_SHAPE', `非法 CanonicalShape：(${String(rows)}, ${String(cols)})，行列须为正整数`);
  }
  if (rows === 1 && cols === 1) return 'scalar';
  if (cols === 1) return `vec[${rows}]`;
  return `mat[${rows},${cols}]`;
}

/** 形状元素总数（行主序连续标量槽位数） */
export function shapeSize(shape: ShapeSpec | CanonicalShape): number {
  const canonical = typeof shape === 'string' ? parseShape(shape) : shape;
  return canonical.rows * canonical.cols;
}

/**
 * 历史形状字段规范化映射（R4 / V26）：
 * dimension: n（n ≥ 1）→ n === 1 ? 'scalar' : 'vec[n]'；
 * 无 dimension 时 type:'real' | 'boolean' | undefined → 'scalar'，type:'vector' → E_SHAPE。
 */
export function normalizeLegacyShape(type?: string, dimension?: number): ShapeSpec {
  if (dimension !== undefined) {
    if (typeof dimension !== 'number' || !Number.isSafeInteger(dimension) || dimension < 1) {
      fail('E_TYPE_RANGE', `历史 dimension 必须为正整数：实际 ${String(dimension)}`);
    }
    const spec = dimension === 1 ? 'scalar' : `vec[${dimension}]`;
    parseShape(spec); // 校验绝对容量
    return spec;
  }
  if (type === 'vector') {
    fail('E_SHAPE', "历史 type:'vector' 缺少 dimension，无法规范化为 ShapeSpec");
  }
  if (type === undefined || type === 'real' || type === 'boolean') {
    return 'scalar';
  }
  fail('E_SHAPE', `未知历史类型 '${type}'，无法规范化为 ShapeSpec`);
}

/** 图连线层归一化等价类判定（R26）：仅 canonical 相等为真，不含任何需复制的广播 */
export function equivalentShape(a: ShapeSpec, b: ShapeSpec): boolean {
  const lhs = parseShape(a);
  const rhs = parseShape(b);
  return lhs.rows === rhs.rows && lhs.cols === rhs.cols;
}

/** 逐维相容判定（其中一维为 1 时沿该轴扩展） */
function axisCompatible(a: number, b: number): boolean {
  return a === b || a === 1 || b === 1;
}

/**
 * 方言函数体内双向规范化广播（docs/15 §2.2）：
 * (1,1) ↔ 任意 (R,C)；(N,1) ↔ (N,C) → (N,C)；(1,N) ↔ (R,N) → (R,N)；
 * 禁止 (N,1) 与 (1,M) 在 N > 1 且 M > 1 时互相广播或自动转置；其余返回 null。
 */
export function canBroadcast(lhs: ShapeSpec, rhs: ShapeSpec): CanonicalShape | null {
  const a = parseShape(lhs);
  const b = parseShape(rhs);
  if (!axisCompatible(a.rows, b.rows) || !axisCompatible(a.cols, b.cols)) {
    return null;
  }
  const rowExpansion = a.rows !== b.rows;
  const colExpansion = a.cols !== b.cols;
  if (rowExpansion && colExpansion) {
    const aExpandsRows = rowExpansion && a.rows === 1;
    const bExpandsRows = rowExpansion && b.rows === 1;
    const aExpandsCols = colExpansion && a.cols === 1;
    const bExpandsCols = colExpansion && b.cols === 1;
    // 一侧仅沿行扩展而另一侧仅沿列扩展，等价于 (1,M) 与 (N,1) 互转，须禁止
    if ((aExpandsRows && bExpandsCols) || (bExpandsRows && aExpandsCols)) {
      return null;
    }
  }
  return { rows: Math.max(a.rows, b.rows), cols: Math.max(a.cols, b.cols) };
}

function assertFiniteNumber(value: unknown, context: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('E_SHAPE', `数组初值${context}必须是有限数值`);
  }
}

/** 数组初值形状推导（行主序）：number / number[] / number[][] → ShapeSpec */
export function inferArrayShape(value: unknown): ShapeSpec {
  if (typeof value === 'number') {
    assertFiniteNumber(value, '标量初值');
    return 'scalar';
  }
  if (!Array.isArray(value) || value.length === 0) {
    fail('E_SHAPE', '数组初值必须为非空数组或有限数值');
  }
  const first = value[0];
  if (Array.isArray(first)) {
    const rows = value.length;
    const cols = first.length;
    if (cols === 0) {
      fail('E_SHAPE', '二维数组首行不能为空');
    }
    for (let i = 0; i < rows; i++) {
      const row = value[i];
      if (!Array.isArray(row)) {
        fail('E_SHAPE', `二维数组第 ${i} 行不是数组，禁止锯齿/混合层次`);
      }
      if (row.length !== cols) {
        fail('E_SHAPE', `二维数组第 ${i} 行长度 ${row.length} 与首行长度 ${cols} 不一致`);
      }
      for (let j = 0; j < cols; j++) {
        const cell = row[j];
        if (Array.isArray(cell)) {
          fail('E_SHAPE', '数组初值 rank > 2，ShapeSpec 仅支持 rank ≤ 2');
        }
        assertFiniteNumber(cell, `第 ${i} 行第 ${j} 列`);
      }
    }
    const spec =
      rows === 1 && cols === 1
        ? 'scalar'
        : rows === 1
          ? `mat[1,${cols}]`
          : cols === 1
            ? `vec[${rows}]`
            : `mat[${rows},${cols}]`;
    parseShape(spec); // 校验绝对容量
    return spec;
  }
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (Array.isArray(item)) {
      fail('E_SHAPE', '数组初值 rank > 2 或各行层次不一致，ShapeSpec 仅支持 rank ≤ 2');
    }
    assertFiniteNumber(item, `第 ${i} 个元素`);
  }
  const spec = value.length === 1 ? 'scalar' : `vec[${value.length}]`;
  parseShape(spec); // 校验绝对容量
  return spec;
}

export interface ShapeLimitsOptions {
  dynamicSignalElements?: number;
  romElements?: number;
  totalSlots?: number;
  loopBound?: number;
}

/** 绝对资源上限检查（R27 / V11）：超限报 E_SHAPE_RANGE 并附具体上限说明 */
export function checkShapeLimits(opts: ShapeLimitsOptions = {}): void {
  const entries: readonly [
    keyof ShapeLimitsOptions,
    number | undefined,
    number,
    string,
  ][] = [
    [
      'dynamicSignalElements',
      opts.dynamicSignalElements,
      MAX_DYNAMIC_SIGNAL_ELEMENTS,
      '单动态信号元素数',
    ],
    ['romElements', opts.romElements, MAX_ROM_ELEMENTS, '单只读常量 ROM / 参数数组元素数'],
    ['totalSlots', opts.totalSlots, MAX_TOTAL_SLOTS, '单模型总标量槽位数'],
    ['loopBound', opts.loopBound, MODEL_MAX_LOOP, '单运行期循环上界'],
  ];
  for (const [key, value, limit, label] of entries) {
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value > limit) {
      fail(
        'E_SHAPE_RANGE',
        `${label}（${key}）${String(value)} 超过绝对上限 ${limit}（${key} ≤ ${limit}）`,
      );
    }
  }
}

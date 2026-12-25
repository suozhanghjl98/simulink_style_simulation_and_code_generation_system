/**
 * 唯一静态展开器：TExpr / TStmt → 既有标量 IRExpr / IRStatement 序列。
 *
 * 依据：docs/15 §3、§3.1 与 docs/14 §4.3（R8/R9/R27/R30）。
 * - 行主序扁平槽位命名：标量保持原名，非标量按 name__0, name__1, ... 展开；
 * - TMatMul 固定 sum_k A[i,k] * B[k,j] 的 k 升序遍历，只发射 binary '*' 与 binary '+'，
 *   禁止重排与 FMA 收缩（C99 侧由 -ffp-contract=off 保证）；
 * - 每维 ≤ 16 且单 Compute ≤ 4096 条标量语句时静态展开；超出则降级为定界循环占位，
 *   记入 degraded 而不报错；绝对资源上限（4096 信号 / 8192 ROM / 65536 槽位 / 1024 循环上界）
 *   由 contracts.checkShapeLimits 统一检查，超限报 E_SHAPE_RANGE（带 offset）；
 * - P2 阶段运行期下标与定界循环仅识别并报 E_BODY_SYNTAX「运行期下标与定界循环将在 P4 开放」。
 */
import {
  MAX_DYNAMIC_SIGNAL_ELEMENTS,
  MAX_ROM_ELEMENTS,
  MAX_STATIC_DIM,
  MAX_STATIC_STATEMENTS,
  checkShapeLimits,
  equivalentShape,
  formatShape,
  parseShape,
  shapeSize,
  type CanonicalShape,
  type DataType,
  type IRExpr,
  type IRStatement,
  type ShapeSpec,
} from '@ode/contracts';
import { TensorError, withOffset, type Offset } from './diagnostics';
import { ShapeTable } from './shapeTable';
import type { TExpr, TIndexPart, TProgram, TStmt } from './tensor';

/* -------------------------------- 公开接口 -------------------------------- */

export interface ExpandOptions {
  readonly inputs?: readonly string[];
  readonly outputs?: readonly string[];
  readonly table?: ShapeTable;
  /** 编译期标量常量（R24 自由符号内联） */
  readonly constants?: Readonly<Record<string, number>>;
  /** 编译期数组常量 / ROM 的行主序扁平值；标量常量亦可写在此处 */
  readonly parameterValues?: Readonly<Record<string, readonly number[]>>;
  readonly defaultFloat?: DataType;
  readonly maxStaticDim?: number;
  readonly maxStatements?: number;
}

export interface ScalarSlotInfo {
  /** 标量 local 名，如 'u' 或 'u__0' */
  readonly name: string;
  /** 所属张量符号名 */
  readonly symbol: string;
  readonly index: number;
  readonly shape: ShapeSpec;
  readonly dtype: DataType;
}

export interface DegradationNotice {
  readonly code: 'E_BODY_SYNTAX' | 'E_SHAPE_RANGE';
  readonly reason: string;
  readonly offset: Offset;
  readonly bound: number;
}

export interface ExpandResult {
  readonly statements: IRStatement[];
  readonly locals: Readonly<Record<string, ScalarSlotInfo>>;
  readonly inputSlots: Readonly<Record<string, readonly string[]>>;
  readonly outputSlots: Readonly<Record<string, readonly string[]>>;
  readonly statementCount: number;
  readonly totalSlots: number;
  readonly degraded: readonly DegradationNotice[];
}

/** P2 阶段运行期下标与定界循环的统一诊断文案 */
export const P4_BOUNDARY_HINT = '运行期下标与定界循环将在 P4 开放';

/* -------------------------------- 内部实现 -------------------------------- */

interface Binding {
  readonly slots: readonly ScalarSlotInfo[];
  readonly entries: readonly IRExpr[];
}

class DegradeSignal extends Error {
  readonly notice: DegradationNotice;

  constructor(notice: DegradationNotice) {
    super(notice.reason);
    this.name = 'DegradeSignal';
    this.notice = notice;
  }
}

function offsetsOf(expr: TExpr, offset: Offset): Offset {
  return expr.offset ?? offset;
}

function scalarLocalName(symbol: string, size: number, index: number): string {
  return size === 1 ? symbol : `${symbol}__${index}`;
}

function constLiteral(value: number): IRExpr {
  return { kind: 'literal', value };
}

/** 编译期常量 ROM 表达式不占动态信号槽位（8192 上限），其余按动态信号检查（4096 上限） */
function isRomExpr(expr: TExpr, table: ShapeTable): boolean {
  if (expr.kind === 'literal' || expr.kind === 'scalar') return true;
  if (expr.kind === 'ref') {
    const role = table.roleOf(expr.name);
    return role === 'parameter' || role === 'constant';
  }
  return false;
}

function binary(op: string, left: IRExpr, right: IRExpr): IRExpr {
  return { kind: 'binary', op, left, right };
}

class Expander {
  private readonly options: ExpandOptions;
  private readonly maxStaticDim: number;
  private readonly maxStatements: number;
  readonly table: ShapeTable;
  private readonly statements: IRStatement[] = [];
  private readonly locals: Record<string, ScalarSlotInfo> = {};
  private readonly inputSlots: Record<string, readonly string[]> = {};
  private readonly outputSlots: Record<string, readonly string[]> = {};
  private readonly degraded: DegradationNotice[] = [];
  private readonly bindings = new Map<string, Binding>();
  private statementCount = 0;
  private maxDynamicElements = 0;
  private maxRomElements = 0;
  private maxLoopBound = 0;
  private lastOffset: Offset = { start: 0, end: 0 };

  constructor(options: ExpandOptions) {
    this.options = options;
    this.maxStaticDim = options.maxStaticDim ?? MAX_STATIC_DIM;
    this.maxStatements = options.maxStatements ?? MAX_STATIC_STATEMENTS;
    let table = options.table ?? ShapeTable.empty();
    const defaultFloat = options.defaultFloat ?? 'float64';
    for (const name of options.inputs ?? []) {
      const entry = table.get(name);
      if (!entry) {
        table = table.registerInput(name, 'scalar', defaultFloat);
      }
    }
    for (const name of options.outputs ?? []) {
      const entry = table.get(name);
      if (!entry) {
        table = table.registerOutput(name, 'scalar', defaultFloat);
      }
    }
    this.table = table;
    for (const entry of table.entries()) {
      const size = shapeSize(entry.shape);
      if (entry.role === 'parameter' || entry.role === 'constant') {
        this.maxRomElements = Math.max(this.maxRomElements, size);
      } else {
        this.maxDynamicElements = Math.max(this.maxDynamicElements, size);
      }
      if (entry.role === 'input') {
        const slots = this.makeSlots(entry.name, entry.shape, entry.dtype, 0);
        this.inputSlots[entry.name] = slots.map((s) => s.name);
        this.bindings.set(entry.name, {
          slots,
          entries: slots.map((s, i) => this.inputExpr(entry.name, i, size, entry.shape)),
        });
      }
    }
  }

  private inputExpr(symbol: string, index: number, size: number, shape: ShapeSpec): IRExpr {
    const name = scalarLocalName(symbol, size, index);
    return shape === 'scalar' && size === 1
      ? { kind: 'input', port: symbol }
      : { kind: 'input', port: name };
  }

  private makeSlots(symbol: string, shape: ShapeSpec, dtype: DataType, index: number): ScalarSlotInfo[] {
    const size = shapeSize(shape);
    const slots: ScalarSlotInfo[] = [];
    for (let i = 0; i < size; i++) {
      const name = scalarLocalName(symbol, size, i);
      slots.push({ name, symbol, index: i + index, shape, dtype });
    }
    return slots;
  }

  checkStaticDim(shape: ShapeSpec, offset: Offset, isDynamic: boolean): void {
    const c = parseShape(shape);
    // 绝对资源上限优先于静态展开降级阈值（docs/15 §3.1 两级护栏）
    try {
      checkShapeLimits(isDynamic
        ? { dynamicSignalElements: shapeSize(shape) }
        : { romElements: shapeSize(shape) });
    } catch (err) {
      throw withOffset(err, offset, '请分块或拆分大表，避免超出绝对资源上限');
    }
    if (c.rows > this.maxStaticDim || c.cols > this.maxStaticDim) {
      const bound = Math.max(c.rows, c.cols);
      throw new DegradeSignal({
        code: 'E_BODY_SYNTAX',
        reason: `静态维度 ${shape} 超过每维上限 ${this.maxStaticDim}，降级为定界循环（${P4_BOUNDARY_HINT}）`,
        offset,
        bound,
      });
    }
  }

  private emitAssign(slotName: string, expr: IRExpr): void {
    if (this.statementCount >= this.maxStatements) {
      throw new DegradeSignal({
        code: 'E_BODY_SYNTAX',
        reason: `单 Compute 静态展开语句数超过 ${this.maxStatements}，降级为定界循环（${P4_BOUNDARY_HINT}）`,
        offset: this.lastOffset,
        bound: Math.max(1, this.maxStaticDim),
      });
    }
    this.statements.push({ kind: 'local_assign', name: slotName, expr });
    this.statementCount += 1;
    if (!Object.prototype.hasOwnProperty.call(this.locals, slotName)) {
      this.locals[slotName] = {
        name: slotName,
        symbol: slotName,
        index: 0,
        shape: 'scalar',
        dtype: this.options.defaultFloat ?? 'float64',
      };
    }
  }

  emitDegradedPlaceholder(notice: DegradationNotice): void {
    this.degraded.push(notice);
    this.statements.push({
      kind: 'for_loop',
      index: '__degraded_i',
      bound: constLiteral(notice.bound),
      body: [],
      staticallyBounded: true,
      boundValue: notice.bound,
    });
  }

  expandStatement(stmt: TStmt): void {
    const offset = stmt.offset ?? { start: 0, end: 0 };
    this.lastOffset = offset;
    switch (stmt.kind) {
      case 'assign': {
        const isDynamic = !isRomExpr(stmt.expr, this.table);
        this.checkStaticDim(stmt.shape, offset, isDynamic);
        if (isDynamic) this.maxDynamicElements = Math.max(this.maxDynamicElements, shapeSize(stmt.shape));
        const flat = this.expandExpr(stmt.expr, offset);
        if (flat.length !== shapeSize(stmt.shape)) {
          throw new TensorError('E_SHAPE', `赋值 '${stmt.name}' 展开元素数 ${flat.length} 与形状 ${stmt.shape} 不一致`, offset);
        }
        const existing = this.table.get(stmt.name);
        if (existing) {
          if (!equivalentShape(existing.shape, stmt.shape)) {
            throw new TensorError('E_SHAPE', `赋值 '${stmt.name}' 形状 ${stmt.shape} 与已声明 ${existing.shape} 冲突`, offset);
          }
          if (existing.dtype !== stmt.dtype) {
            throw new TensorError('E_TYPE_CONFLICT', `赋值 '${stmt.name}' 类型 ${stmt.dtype} 与已声明 ${existing.dtype} 冲突`, offset);
          }
        }
        const size = shapeSize(stmt.shape);
        const slots = this.makeSlots(stmt.name, stmt.shape, stmt.dtype, 0);
        const entries: IRExpr[] = [];
        for (let i = 0; i < size; i++) {
          const slot = slots[i];
          entries.push(size === 1
            ? { kind: 'local', name: stmt.name }
            : { kind: 'local', name: slot.name });
          this.locals[slot.name] = { ...slot, index: i };
          this.emitAssign(slot.name, flat[i]);
        }
        this.bindings.set(stmt.name, { slots, entries });
        if (this.table.get(stmt.name)?.role === 'output' || this.options.outputs?.includes(stmt.name)) {
          this.outputSlots[stmt.name] = slots.map((s) => s.name);
        }
        return;
      }
      case 'in_place_assign': {
        throw new TensorError(
          'E_COMPUTE_STATE',
          `禁止原地元素赋值 '${stmt.name}[...] = ...'`,
          offset,
          '向量值不可变，请构造新变量',
        );
      }
      case 'if': {
        const cond = this.expandExpr(stmt.cond, offset);
        const condExpr = cond[0];
        if (!condExpr) {
          throw new TensorError('E_SHAPE', 'if 条件不能为空', offset);
        }
        const thenStmts = this.expandBranch(stmt.thenStmts);
        const elseStmts = this.expandBranch(stmt.elseStmts);
        const staticValue = literalValueOf(stmt.cond);
        const ir: IRStatement = {
          kind: 'if_else',
          condition: condExpr,
          then: thenStmts,
          else: elseStmts,
          ...(staticValue !== undefined
            ? { staticallyDecidable: true, branchValue: staticValue }
            : {}),
        };
        this.statements.push(ir);
        this.statementCount += 1;
        return;
      }
      case 'for': {
        const iterations = Math.floor((stmt.to - stmt.from) / stmt.step) + 1;
        this.maxLoopBound = Math.max(this.maxLoopBound, iterations);
        if (stmt.mode === 'bounded' || iterations > this.maxStaticDim) {
          throw new DegradeSignal({
            code: 'E_BODY_SYNTAX',
            reason: `循环上界 ${iterations} 触发定界循环降级（${P4_BOUNDARY_HINT}）`,
            offset,
            bound: iterations,
          });
        }
        const saved = new Map(this.bindings);
        for (let k = stmt.from; k <= stmt.to; k += stmt.step) {
          const indexBinding: Binding = {
            slots: [{ name: stmt.index, symbol: stmt.index, index: 0, shape: 'scalar', dtype: 'int32' }],
            entries: [constLiteral(k)],
          };
          this.bindings.set(stmt.index, indexBinding);
          this.expandIntoStatements(stmt.bodyStmts);
        }
        this.restoreBindings(saved);
        return;
      }
      case 'return': {
        const values: IRExpr[] = [];
        for (const expr of stmt.exprs) {
          values.push(...this.expandExpr(expr, offset));
        }
        this.statements.push({ kind: 'return', values });
        this.statementCount += 1;
        return;
      }
    }
  }

  private expandBranch(stmts: readonly TStmt[]): IRStatement[] {
    const saved = new Map(this.bindings);
    const start = this.statements.length;
    const startCount = this.statementCount;
    for (const item of stmts) this.expandStatement(item);
    const produced = this.statements.splice(start);
    this.statementCount = startCount;
    this.restoreBindings(saved);
    return produced;
  }

  private expandIntoStatements(stmts: readonly TStmt[]): void {
    const saved = new Map(this.bindings);
    for (const item of stmts) this.expandStatement(item);
    this.restoreBindings(saved);
  }

  private restoreBindings(saved: Map<string, Binding>): void {
    this.bindings.clear();
    for (const [key, value] of saved) this.bindings.set(key, value);
  }

  expandExpr(expr: TExpr, outerOffset: Offset): IRExpr[] {
    const offset = offsetsOf(expr, outerOffset);
    this.lastOffset = offset;
    const size = shapeSize(expr.shape);
    const isRom = expr.kind === 'literal' || expr.kind === 'scalar'
      || expr.kind === 'ref' && (this.table.roleOf(expr.name) === 'parameter' || this.table.roleOf(expr.name) === 'constant');
    if (isRom) this.maxRomElements = Math.max(this.maxRomElements, size);
    else this.maxDynamicElements = Math.max(this.maxDynamicElements, size);

    switch (expr.kind) {
      case 'scalar':
        return [constLiteral(expr.value)];
      case 'literal':
        return expr.flatValues.map(constLiteral);
      case 'construct': {
        const out: IRExpr[] = [];
        for (const item of expr.items) out.push(...this.expandExpr(item, offset));
        if (out.length !== shapeSize(expr.shape)) {
          throw new TensorError('E_SHAPE', `构造展开元素数 ${out.length} 与形状 ${expr.shape} 不一致`, offset);
        }
        return out;
      }
      case 'ref': {
        const binding = this.bindings.get(expr.name);
        if (binding) return [...binding.entries];
        const entry = this.table.get(expr.name);
        if (!entry) {
          throw new TensorError('E_BODY_SYNTAX', `未绑定符号 '${expr.name}'`, offset);
        }
        const values = this.options.parameterValues?.[expr.name];
        const constant = this.options.constants?.[expr.name];
        if (values && values.length === size) {
          return values.map(constLiteral);
        }
        if (size === 1 && constant !== undefined) {
          return [constLiteral(constant)];
        }
        if (size === 1 && (entry.role === 'parameter' || entry.role === 'constant')) {
          return [{ kind: 'constant', name: expr.name }];
        }
        throw new TensorError(
          'E_SHAPE',
          `常量数组 '${expr.name}' 缺少行主序扁平初值（需要 ${size} 个元素）`,
          offset,
          '请在 parameterValues 中提供 ROM 初值',
        );
      }
      case 'cast':
        return this.expandExpr(expr.arg, offset);
      case 'unary': {
        const arg = this.expandExpr(expr.arg, offset);
        const op = expr.op === 'not' ? '!' : expr.op;
        return arg.map((a) => ({ kind: 'unary', op, arg: a }));
      }
      case 'elem_op': {
        const lhs = this.expandExpr(expr.lhs, offset);
        const rhs = this.expandExpr(expr.rhs, offset);
        const result = parseShape(expr.shape);
        const lShape = parseShape(expr.lhs.shape);
        const rShape = parseShape(expr.rhs.shape);
        const out: IRExpr[] = [];
        for (let r = 0; r < result.rows; r++) {
          for (let c = 0; c < result.cols; c++) {
            const li = (lShape.rows === 1 ? 0 : r) * lShape.cols + (lShape.cols === 1 ? 0 : c);
            const ri = (rShape.rows === 1 ? 0 : r) * rShape.cols + (rShape.cols === 1 ? 0 : c);
            out.push(binary(expr.op, lhs[li], rhs[ri]));
          }
        }
        return out;
      }
      case 'mat_mul': {
        const lhs = this.expandExpr(expr.lhs, offset);
        const rhs = this.expandExpr(expr.rhs, offset);
        const a = parseShape(expr.lhs.shape);
        const b = parseShape(expr.rhs.shape);
        const out: IRExpr[] = [];
        // 固定 sum_k 顺序 k = 0..a.cols-1，禁止重排与 FMA 收缩
        for (let i = 0; i < a.rows; i++) {
          for (let j = 0; j < b.cols; j++) {
            let acc: IRExpr = constLiteral(0);
            for (let k = 0; k < a.cols; k++) {
              acc = binary('+', acc, binary('*', lhs[i * a.cols + k], rhs[k * b.cols + j]));
            }
            out.push(acc);
          }
        }
        return out;
      }
      case 'transpose': {
        const base = this.expandExpr(expr.base, offset);
        const b = parseShape(expr.base.shape);
        const out: IRExpr[] = [];
        for (let i = 0; i < b.cols; i++) {
          for (let j = 0; j < b.rows; j++) {
            out.push(base[j * b.cols + i]);
          }
        }
        return out;
      }
      case 'index':
      case 'slice': {
        if (expr.kind === 'index' && expr.dynamic) {
          throw new TensorError('E_BODY_SYNTAX', P4_BOUNDARY_HINT, offset);
        }
        const base = this.expandExpr(expr.base, offset);
        const b = parseShape(expr.base.shape);
        const parts = expr.kind === 'index' ? expr.indices : expr.ranges;
        const axes = resolveAxes(parts, b, offset);
        const out: IRExpr[] = [];
        for (const r of axes.rows) {
          for (const c of axes.cols) {
            out.push(base[r * b.cols + c]);
          }
        }
        if (out.length !== shapeSize(expr.shape)) {
          throw new TensorError('E_SHAPE', `索引/切片结果元素数 ${out.length} 与形状 ${expr.shape} 不一致`, offset);
        }
        return out;
      }
      case 'reduce': {
        if (expr.op === 'dot') {
          const lhs = this.expandExpr(expr.args[0], offset);
          const rhs = this.expandExpr(expr.args[1], offset);
          if (lhs.length !== rhs.length) {
            throw new TensorError('E_SHAPE', `dot 参数长度 ${lhs.length} 与 ${rhs.length} 不一致`, offset);
          }
          return [foldSum(lhs, rhs, offset)];
        }
        const arg = this.expandExpr(expr.args[0], offset);
        if (expr.op === 'sum') {
          return [foldSum(arg, undefined, offset)];
        }
        const truths = arg.map((a) => binary('!=', a, constLiteral(0)));
        const op = expr.op === 'all' ? '&&' : '||';
        let acc: IRExpr = constLiteral(expr.op === 'all' ? 1 : 0);
        for (const t of truths) acc = binary(op, acc, t);
        return [acc];
      }
      case 'call': {
        const argFlats = expr.args.map((a) => this.expandExpr(a, offset));
        const result = parseShape(expr.shape);
        const argShapes = expr.args.map((a) => parseShape(a.shape));
        const out: IRExpr[] = [];
        for (let r = 0; r < result.rows; r++) {
          for (let c = 0; c < result.cols; c++) {
            out.push({
              kind: 'call',
              op: expr.fnName,
              args: argFlats.map((flat, idx) => {
                const s = argShapes[idx];
                return flat[(s.rows === 1 ? 0 : r) * s.cols + (s.cols === 1 ? 0 : c)];
              }),
            });
          }
        }
        return out;
      }
      case 'mux': {
        const cond = this.expandExpr(expr.cond, offset);
        const thenFlat = this.expandExpr(expr.thenExpr, offset);
        const elseFlat = this.expandExpr(expr.elseExpr, offset);
        return thenFlat.map((t, i) => ({
          kind: 'call',
          op: 'mux',
          args: [cond[0], t, elseFlat[i]],
        }));
      }
    }
  }

  result(): ExpandResult {
    try {
      checkShapeLimits({
        dynamicSignalElements: this.maxDynamicElements,
        romElements: this.maxRomElements,
        totalSlots: Object.keys(this.locals).length + this.table.totalSlots(),
        ...(this.maxLoopBound > 0 ? { loopBound: this.maxLoopBound } : {}),
      });
    } catch (err) {
      throw withOffset(err, this.lastOffset, '请分块或拆分大表，避免超出绝对资源上限');
    }
    return {
      statements: [...this.statements],
      locals: { ...this.locals },
      inputSlots: { ...this.inputSlots },
      outputSlots: { ...this.outputSlots },
      statementCount: this.statementCount,
      totalSlots: Object.keys(this.locals).length + this.table.totalSlots(),
      degraded: [...this.degraded],
    };
  }
}

function foldSum(lhs: readonly IRExpr[], rhs: readonly IRExpr[] | undefined, offset: Offset): IRExpr {
  let acc: IRExpr = constLiteral(0);
  for (let k = 0; k < lhs.length; k++) {
    acc = binary('+', acc, rhs ? binary('*', lhs[k], rhs[k]) : lhs[k]);
  }
  void offset;
  return acc;
}

function literalValueOf(expr: TExpr): number | undefined {
  if (expr.kind === 'scalar') return expr.value;
  if (expr.kind === 'literal' && expr.flatValues.length === 1) return expr.flatValues[0];
  return undefined;
}

function resolveAxes(
  parts: readonly TIndexPart[],
  base: CanonicalShape,
  offset: Offset,
): { rows: readonly number[]; cols: readonly number[] } {
  const axisValues = (part: TIndexPart, extent: number): readonly number[] => {
    if (part.kind === 'dynamic') {
      throw new TensorError('E_BODY_SYNTAX', P4_BOUNDARY_HINT, offset);
    }
    if (part.kind === 'const') {
      if (!Number.isInteger(part.value) || part.value < 0 || part.value >= extent) {
        throw new TensorError('E_TYPE_RANGE', `常量下标 ${part.value} 越界，合法范围 [0, ${extent - 1}]`, offset);
      }
      return [part.value];
    }
    const start = part.kind === 'colon' ? 0 : part.start;
    const stop = part.kind === 'colon' ? extent : part.stop;
    if (!Number.isInteger(start) || !Number.isInteger(stop) || start < 0 || stop > extent || start >= stop) {
      throw new TensorError('E_TYPE_RANGE', `切片 [${start}, ${stop}) 越界，合法范围 [0, ${extent}]`, offset);
    }
    const values: number[] = [];
    for (let k = start; k < stop; k++) values.push(k);
    return values;
  };
  if (parts.length === 1) {
    if (base.cols === 1) return { rows: axisValues(parts[0], base.rows), cols: [0] };
    return { rows: axisValues(parts[0], base.rows), cols: Array.from({ length: base.cols }, (_, i) => i) };
  }
  return {
    rows: axisValues(parts[0], base.rows),
    cols: axisValues(parts[1], base.cols),
  };
}

/* --------------------------------- 入口函数 -------------------------------- */

/** 展开 TStmt 序列为既有标量 IRStatement[] */
export function expandStatements(
  stmts: readonly TStmt[],
  options: ExpandOptions = {},
): ExpandResult {
  const expander = new Expander(options);
  for (const stmt of stmts) {
    try {
      expander.expandStatement(stmt);
    } catch (err) {
      if (err instanceof DegradeSignal) {
        expander.emitDegradedPlaceholder(err.notice);
        break;
      }
      throw err;
    }
  }
  return expander.result();
}

/** 展开单个 TExpr 为行主序标量 IRExpr[]（不分配 local 名） */
export function expandExpression(
  expr: TExpr,
  options: ExpandOptions = {},
): { readonly values: readonly IRExpr[]; readonly shape: ShapeSpec; readonly dtype: DataType } {
  const expander = new Expander(options);
  const offset = expr.offset ?? { start: 0, end: 0 };
  try {
    expander.checkStaticDim(expr.shape, offset, !isRomExpr(expr, expander.table));
    const values = expander.expandExpr(expr, offset);
    expander.result();
    return { values, shape: expr.shape, dtype: expr.dtype };
  } catch (err) {
    if (err instanceof DegradeSignal) {
      throw new TensorError('E_BODY_SYNTAX', err.notice.reason, err.notice.offset);
    }
    throw err;
  }
}

/** 展开完整 TProgram（含 ShapeTable 登记） */
export function expandProgram(
  program: TProgram,
  options: ExpandOptions = {},
): ExpandResult {
  return expandStatements(program.stmts, {
    ...options,
    table: options.table ? mergeTables(program.table, options.table) : program.table,
    inputs: options.inputs ?? program.inputs,
    outputs: options.outputs ?? program.outputs,
  });
}

function mergeTables(a: ShapeTable, b: ShapeTable): ShapeTable {
  let out = a;
  for (const entry of b.entries()) {
    const existing = out.get(entry.name);
    if (existing && !equivalentShape(existing.shape, entry.shape)) {
      throw new TensorError(
        'E_SHAPE',
        `ShapeTable 合并冲突：'${entry.name}' 为 ${existing.shape} 与 ${entry.shape}`,
        entry.offset ?? { start: 0, end: 0 },
      );
    }
    out = out.register(entry);
  }
  return out;
}

/** 把标量 IRExpr 字符串化（完全括号化，防止重排或 FMA 收缩歧义） */
export function formatScalarExpr(expr: IRExpr): string {
  switch (expr.kind) {
    case 'literal':
      return expr.value < 0 ? `(${String(expr.value)})` : String(expr.value);
    case 'constant':
      return expr.name;
    case 'input':
      return expr.port;
    case 'local':
      return expr.name;
    case 'unary':
      return `(${expr.op}${formatScalarExpr(expr.arg)})`;
    case 'binary':
      return `(${formatScalarExpr(expr.left)} ${expr.op} ${formatScalarExpr(expr.right)})`;
    case 'call':
      return `${expr.op}(${expr.args.map(formatScalarExpr).join(', ')})`;
  }
}

/** 便捷导出形状常量（供下游校验静态展开阈值） */
export const STATIC_EXPAND_LIMITS = Object.freeze({
  maxStaticDim: MAX_STATIC_DIM,
  maxStatements: MAX_STATIC_STATEMENTS,
  maxDynamicSignalElements: MAX_DYNAMIC_SIGNAL_ELEMENTS,
  maxRomElements: MAX_ROM_ELEMENTS,
  formatShape,
});

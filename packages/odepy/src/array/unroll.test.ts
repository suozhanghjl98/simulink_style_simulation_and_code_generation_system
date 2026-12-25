import { describe, expect, it } from 'vitest';
import { FUNCTION_SPECS } from '../../../blockspecs/src/functions';
import type { IRExpr, IRStatement } from '@ode/contracts';
import {
  assign,
  construct,
  elemOp,
  expandExpression,
  expandProgram,
  expandStatements,
  formatScalarExpr,
  forStmt,
  ifStmt,
  index,
  literal,
  matMul,
  reduce,
  ref,
  returnStmt,
  scalar,
  slice,
  transpose,
} from './index';
import { ShapeTable } from './shapeTable';
import { isTensorError, type TensorDiagnosticCode } from './diagnostics';

const OFF = { start: 5, end: 20 };

function evalIR(expr: IRExpr, env: Record<string, number>): number {
  switch (expr.kind) {
    case 'literal': return expr.value;
    case 'constant': return env[expr.name] ?? 0;
    case 'input': return env[expr.port] ?? 0;
    case 'local': return env[expr.name] ?? 0;
    case 'unary': {
      const a = evalIR(expr.arg, env);
      if (expr.op === '-') return -a;
      if (expr.op === '!') return a === 0 ? 1 : 0;
      if (expr.op === '~') return ~a;
      return a;
    }
    case 'binary': {
      const l = evalIR(expr.left, env);
      const r = evalIR(expr.right, env);
      switch (expr.op) {
        case '+': return l + r;
        case '-': return l - r;
        case '*': return l * r;
        case '/': return l / r;
        case '==': return l === r ? 1 : 0;
        case '!=': return l !== r ? 1 : 0;
        case '<': return l < r ? 1 : 0;
        case '<=': return l <= r ? 1 : 0;
        case '>': return l > r ? 1 : 0;
        case '>=': return l >= r ? 1 : 0;
        case '&&': return l !== 0 && r !== 0 ? 1 : 0;
        case '||': return l !== 0 || r !== 0 ? 1 : 0;
        default: throw new Error(`未处理二元算子 ${expr.op}`);
      }
    }
    case 'call': {
      const args = expr.args.map((a) => evalIR(a, env));
      if (expr.op === 'mux') return args[0] !== 0 ? args[1] : args[2];
      const spec = FUNCTION_SPECS[expr.op];
      if (!spec) throw new Error(`未处理调用算子 ${expr.op}`);
      return spec.eval(...args);
    }
  }
}

function evalAssignments(stmts: readonly IRStatement[], env: Record<string, number>): Record<string, number> {
  const out = { ...env };
  for (const s of stmts) {
    if (s.kind === 'local_assign') out[s.name] = evalIR(s.expr, out);
  }
  return out;
}

function expectCode(fn: () => unknown, code: TensorDiagnosticCode, offset = OFF): void {
  try {
    fn();
    throw new Error(`期望抛出 ${code}，但函数正常返回`);
  } catch (err) {
    expect(isTensorError(err)).toBe(true);
    if (!isTensorError(err)) return;
    expect(err.code).toBe(code);
    expect(err.offset).toEqual(offset);
  }
}

describe('唯一静态展开器（V07/V08/V09/V10/V21/V22/V24/V27）', () => {
  it('V07 vec[3] 端口与局部展开为 3 个标量 local，结果与标量一致', () => {
    const table = ShapeTable.empty()
      .registerInput('u', 'vec[3]', 'float64')
      .registerOutput('y', 'vec[3]', 'float64');
    const stmt = assign('y', elemOp('*', scalar(2.0, { offset: OFF }), ref(table, 'u', OFF), OFF), OFF);
    const result = expandStatements([stmt], { inputs: ['u'], outputs: ['y'], table });
    expect(result.statements).toHaveLength(3);
    expect(result.inputSlots.u).toEqual(['u__0', 'u__1', 'u__2']);
    expect(result.outputSlots.y).toEqual(['y__0', 'y__1', 'y__2']);
    expect(result.statementCount).toBe(3);
    expect(result.degraded).toHaveLength(0);
    const env = evalAssignments(result.statements, { u__0: 1, u__1: 2, u__2: 3 });
    expect([env.y__0, env.y__1, env.y__2]).toEqual([2, 4, 6]);
  });

  it('V08 rotate90：R @ [x, y] 展开为 (-y, x)', () => {
    const table = ShapeTable.empty()
      .registerInput('x', 'scalar', 'float64')
      .registerInput('y', 'scalar', 'float64')
      .registerOutput('rx', 'scalar', 'float64')
      .registerOutput('ry', 'scalar', 'float64');
    const R = literal([[0, -1], [1, 0]], { offset: OFF });
    const v = construct([ref(table, 'x', OFF), ref(table, 'y', OFF)], OFF, 'vec[2]');
    const z = matMul(R, v, OFF);
    const stmts = [
      assign('rx', index(z, [{ kind: 'const', value: 0 }], OFF), OFF),
      assign('ry', index(z, [{ kind: 'const', value: 1 }], OFF), OFF),
      returnStmt([ref(table, 'rx', OFF), ref(table, 'ry', OFF)], OFF),
    ];
    const result = expandProgram(
      { name: 'rotate90', table, inputs: ['x', 'y'], outputs: ['rx', 'ry'], stmts },
      { constants: {} },
    );
    const env = evalAssignments(result.statements, { x: 3, y: 4 });
    expect([env.rx, env.ry]).toEqual([-4, 3]);
    expect(formatScalarExpr((result.statements[0] as Extract<IRStatement, { kind: 'local_assign' }>).expr)).toBe('((0 + (0 * x)) + ((-1) * y))');
  });

  it('V09 clarke：常量矩阵乘 2×3 @ vec[3] 行主序展开', () => {
    const table = ShapeTable.empty()
      .registerInput('i', 'vec[3]', 'float64')
      .registerOutput('alpha', 'scalar', 'float64')
      .registerOutput('beta', 'scalar', 'float64');
    const A = literal([
      [2 / 3, -1 / 3, -1 / 3],
      [0, 0.5773502691896258, -0.5773502691896258],
    ], { offset: OFF });
    const y = matMul(A, ref(table, 'i', OFF), OFF);
    expect(y.shape).toBe('vec[2]');
    const stmts = [
      assign('alpha', index(y, [{ kind: 'const', value: 0 }], OFF), OFF),
      assign('beta', index(y, [{ kind: 'const', value: 1 }], OFF), OFF),
    ];
    const result = expandStatements(stmts, { inputs: ['i'], outputs: ['alpha', 'beta'], table });
    const env = evalAssignments(result.statements, { i__0: 1, i__1: 0, i__2: 0 });
    expect(env.alpha).toBeCloseTo(2 / 3, 12);
    expect(env.beta).toBe(0);
  });

  it('TMatMul 固定 sum_k 顺序，禁止重排与 FMA 收缩', () => {
    const a = literal([1, 2, 3], { offset: OFF });
    const b = literal([4, 5, 6], { offset: OFF });
    const dot = matMul(transpose(a, OFF), b, OFF);
    const { values } = expandExpression(dot, {});
    expect(values).toHaveLength(1);
    expect(formatScalarExpr(values[0])).toBe('(((0 + (1 * 4)) + (2 * 5)) + (3 * 6))');
  });

  it('V21 点积 a.T @ b 与外积 a @ b.T 可区分；reduce dot/sum/all/any 展开正确', () => {
    const a = literal([1, 2, 3], { offset: OFF });
    const b = literal([4, 5, 6], { offset: OFF });
    const dot = expandExpression(matMul(transpose(a, OFF), b, OFF), {});
    expect(dot.values).toHaveLength(1);
    expect(evalIR(dot.values[0], {})).toBe(32);
    const outer = expandExpression(matMul(a, transpose(b, OFF), OFF), {});
    expect(outer.values).toHaveLength(9);
    expect(outer.values.map((e) => evalIR(e, {}))).toEqual([4, 5, 6, 8, 10, 12, 12, 15, 18]);
    expect(evalIR(expandExpression(reduce('dot', [a, b], OFF), {}).values[0], {})).toBe(32);
    expect(evalIR(expandExpression(reduce('sum', [a], OFF), {}).values[0], {})).toBe(6);
    expect(evalIR(expandExpression(reduce('all', [a], OFF), {}).values[0], {})).toBe(1);
    expect(evalIR(expandExpression(reduce('any', [literal([0, 0], { offset: OFF })], OFF), {}).values[0], {})).toBe(0);
  });

  it('V12 切片与索引按行主序选中正确标量槽位', () => {
    const m = literal([[1, 2, 3], [4, 5, 6]], { offset: OFF });
    const row = expandExpression(slice(m, [{ kind: 'const', value: 1 }, { kind: 'colon' }], OFF), {});
    const col = expandExpression(slice(m, [{ kind: 'colon' }, { kind: 'const', value: 2 }], OFF), {});
    expect(row.values.map((e) => evalIR(e, {}))).toEqual([4, 5, 6]);
    expect(col.values.map((e) => evalIR(e, {}))).toEqual([3, 6]);
    expect(evalIR(expandExpression(index(m, [{ kind: 'const', value: 1 }, { kind: 'const', value: 2 }], OFF), {}).values[0], {})).toBe(6);
  });

  it('V22 静态 if 选支与定界 for 静态展开；超阈值降级为 bounded 占位而不报错', () => {
    const cond = scalar(1, { dtype: 'bool', offset: OFF });
    const thenStmt = assign('r', scalar(7, { offset: OFF }), OFF);
    const elseStmt = assign('r', scalar(9, { offset: OFF }), OFF);
    const ifRes = expandStatements([ifStmt(cond, [thenStmt], [elseStmt], OFF)], {});
    expect(ifRes.statements).toHaveLength(1);
    const irIf = ifRes.statements[0];
    expect(irIf.kind).toBe('if_else');
    if (irIf.kind === 'if_else') {
      expect(irIf.staticallyDecidable).toBe(true);
      expect(irIf.branchValue).toBe(1);
      expect(irIf.then).toHaveLength(1);
      expect(irIf.else).toHaveLength(1);
      expect(evalIR((irIf.then[0] as Extract<IRStatement, { kind: 'local_assign' }>).expr, {})).toBe(7);
      expect(evalIR((irIf.else[0] as Extract<IRStatement, { kind: 'local_assign' }>).expr, {})).toBe(9);
    }
    const loop = forStmt('i', 0, 2, 1, [assign('s', scalar(1, { offset: OFF }), OFF)], OFF);
    const loopRes = expandStatements([loop], {});
    expect(loopRes.statements).toHaveLength(3);
    expect(loopRes.degraded).toHaveLength(0);

    const bigLoop = forStmt('i', 0, 19, 1, [assign('s', scalar(1, { offset: OFF }), OFF)], OFF);
    const degraded = expandStatements([bigLoop], {});
    expect(degraded.degraded).toHaveLength(1);
    expect(degraded.degraded[0].bound).toBe(20);
    expect(degraded.statements).toHaveLength(1);
    expect(degraded.statements[0].kind).toBe('for_loop');
    expect(degraded.statementCount).toBeLessThanOrEqual(4096);

    const budget = expandStatements(
      Array.from({ length: 30 }, () => assign('t', scalar(1, { offset: OFF }), OFF)),
      { maxStatements: 10 },
    );
    expect(budget.statements).toHaveLength(11);
    expect(budget.degraded).toHaveLength(1);
  });

  it('V10/V24 展开期错误码与 offset：越界、原地赋值、运行期下标、资源超限', () => {
    expectCode(() => expandExpression(
      index(literal([1, 2, 3], { offset: OFF }), [{ kind: 'const', value: 5 }], OFF),
      {},
    ), 'E_TYPE_RANGE');
    expectCode(() => expandStatements([{
      kind: 'in_place_assign',
      name: 'v',
      indices: [{ kind: 'const', value: 0 }],
      expr: scalar(1, { offset: OFF }),
      shape: 'scalar',
      dtype: 'float64',
      offset: OFF,
    }], {}), 'E_COMPUTE_STATE');
    expectCode(() => expandExpression({
      kind: 'index',
      base: literal([1, 2, 3], { offset: OFF }),
      indices: [{ kind: 'dynamic', expr: scalar(1, { offset: OFF }) }],
      dynamic: true,
      shape: 'scalar',
      dtype: 'float64',
      offset: OFF,
    }, {}), 'E_BODY_SYNTAX');
    const romBig = literal(new Array<number>(5000).fill(1), { offset: OFF });
    expectCode(() => expandStatements([
      assign('big', { kind: 'cast', arg: romBig, shape: 'vec[5000]', dtype: 'float64', offset: OFF }, OFF),
    ], {}), 'E_SHAPE_RANGE');
    expectCode(() => expandStatements(
      [forStmt('i', 0, 1024, 1, [], OFF)],
      {},
    ), 'E_SHAPE_RANGE');
    let many = ShapeTable.empty();
    for (let i = 0; i < 17; i++) many = many.registerLocal(`s${i}`, 'vec[4096]', 'float64', OFF);
    expectCode(() => expandStatements([assign('t', scalar(1, { offset: OFF }), OFF)], { table: many }), 'E_SHAPE_RANGE');
    // ROM 4561 数超过每维静态上限 16 → 降级而非 E_SHAPE_RANGE
    const rom = expandStatements([
      assign('rom', literal(new Array<number>(4561).fill(1), { offset: OFF }), OFF),
    ], {});
    expect(rom.degraded).toHaveLength(1);
    expect(rom.degraded[0].bound).toBe(4561);
  });
});

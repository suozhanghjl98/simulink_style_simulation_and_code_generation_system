import { describe, expect, it } from 'vitest';
import {
  assign,
  call,
  cast,
  checkBroadcast,
  elemOp,
  factory,
  flattenValues,
  forStmt,
  ifStmt,
  inPlaceAssign,
  index,
  literal,
  matMul,
  mux,
  reduce,
  ref,
  scalar,
  slice,
  transpose,
  unary,
} from './tensor';
import { ShapeTable } from './shapeTable';
import { isTensorError, type TensorDiagnosticCode } from './diagnostics';

const OFF = { start: 10, end: 30 };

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

describe('TExpr/TStmt 静态形状推断与类型检查（V07/V10/V21/V24/V27）', () => {
  it('V21 双向规范化广播：scalar ≡ vec[1] ≡ mat[1,1]、沿同轴复制', () => {
    const v3 = literal([1, 2, 3], { offset: OFF });
    const s = scalar(2.0, { offset: OFF });
    expect(elemOp('*', s, v3, OFF).shape).toBe('vec[3]');
    expect(elemOp('+', s, literal([[1, 2, 3]], { offset: OFF }), OFF).shape).toBe('mat[1,3]');
    expect(checkBroadcast('vec[3]', 'mat[3,2]', OFF)).toBe('mat[3,2]');
    expect(checkBroadcast('mat[1,3]', 'mat[2,3]', OFF)).toBe('mat[2,3]');
    expect(checkBroadcast('mat[1,1]', 'mat[2,2]', OFF)).toBe('mat[2,2]');
  });

  it('V21 禁止单行↔单列自动转换；两向量裸 @ / * 报 E_SHAPE，点积与外积显式可辨', () => {
    const v3 = literal([1, 2, 3], { offset: OFF });
    const row = transpose(v3, OFF); // mat[1,3]
    expect(row.shape).toBe('mat[1,3]');
    expectCode(() => elemOp('+', v3, row, OFF), 'E_SHAPE');
    expectCode(() => matMul(v3, v3, OFF), 'E_SHAPE');
    expect(matMul(row, v3, OFF).shape).toBe('scalar');
    expect(transpose(row, OFF).shape).toBe('vec[3]');
    expect(matMul(v3, transpose(v3, OFF), OFF).shape).toBe('mat[3,3]');
    expect(reduce('dot', [v3, v3], OFF).shape).toBe('scalar');
    expectCode(() => reduce('dot', [row, v3, v3], OFF), 'E_BODY_SYNTAX');
    expectCode(() => matMul(literal([1, 2], { offset: OFF }), v3, OFF), 'E_SHAPE');
  });

  it('V10 编译期常量下标越界与切片越界报 E_TYPE_RANGE（带 offset）', () => {
    const v3 = literal([1, 2, 3], { offset: OFF });
    expectCode(() => index(v3, [{ kind: 'const', value: 3 }], OFF), 'E_TYPE_RANGE');
    expectCode(() => index(v3, [{ kind: 'const', value: -1 }], OFF), 'E_TYPE_RANGE');
    expectCode(() => slice(v3, [{ kind: 'slice', start: 0, stop: 4 }], OFF), 'E_TYPE_RANGE');
    expect(index(v3, [{ kind: 'const', value: 1 }], OFF).shape).toBe('scalar');
  });

  it('V10/V12 行切片 mat[1,C]、列切片 vec[R]、向量切片始终返回向量', () => {
    const m = literal([[1, 2, 3], [4, 5, 6]], { offset: OFF });
    const rowSlice = slice(m, [{ kind: 'const', value: 1 }, { kind: 'colon' }], OFF);
    const colSlice = slice(m, [{ kind: 'colon' }, { kind: 'const', value: 2 }], OFF);
    expect(rowSlice.shape).toBe('mat[1,3]');
    expect(colSlice.shape).toBe('vec[2]');
    expect(index(m, [{ kind: 'const', value: 0 }], OFF).shape).toBe('mat[1,3]');
    expect(index(m, [{ kind: 'const', value: 1 }, { kind: 'const', value: 2 }], OFF).shape).toBe('scalar');
    expect(slice(literal([1, 2, 3], { offset: OFF }), [{ kind: 'slice', start: 1, stop: 2 }], OFF).shape).toBe('vec[1]');
  });

  it('V10 原地元素赋值报 E_COMPUTE_STATE（带 offset）', () => {
    const v = scalar(1, { offset: OFF });
    expectCode(() => inPlaceAssign('v', [{ kind: 'const', value: 0 }], v, OFF), 'E_COMPUTE_STATE');
  });

  it('V24 数组字面量默认 float64；目标类型适配与范围检查，无跨精度隐式提升', () => {
    expect(literal([1, 2, 3], { offset: OFF }).dtype).toBe('float64');
    expect(literal([1, 2, 3], { targetDtype: 'float32', offset: OFF }).dtype).toBe('float32');
    expectCode(() => literal([1, 200, 3], { targetDtype: 'int8', offset: OFF }), 'E_TYPE_RANGE');
    expectCode(() => literal([1, 2, 3], { targetDtype: 'float32', offset: OFF, targetShape: 'vec[2]' }), 'E_SHAPE');
    const f32 = literal([1, 2], { targetDtype: 'float32', offset: OFF });
    const f64 = literal([1, 2], { offset: OFF });
    expectCode(() => elemOp('+', f32, f64, OFF), 'E_TYPE_CONFLICT');
    expect(cast(f32, 'float64', OFF).dtype).toBe('float64');
    expect(factory('zeros', [2, 3], { offset: OFF }).flatValues).toEqual([0, 0, 0, 0, 0, 0]);
    expect(factory('eye', [2], { offset: OFF }).flatValues).toEqual([1, 0, 0, 1]);
    expect(factory('ones', [3], { offset: OFF }).shape).toBe('vec[3]');
    expectCode(() => factory('zeros', [0], { offset: OFF }), 'E_TYPE_RANGE');
    expectCode(() => factory('zeros', [8193], { offset: OFF }), 'E_SHAPE_RANGE');
  });

  it('V27 标量×矩阵、42 注册算子广播、all/any 归约、条件与循环结构', () => {
    const kp = scalar(0.5, { offset: OFF });
    const e = literal([1, 2, 3], { offset: OFF });
    expect(elemOp('*', kp, e, OFF).shape).toBe('vec[3]');
    expect(call('sin', [e], OFF).shape).toBe('vec[3]');
    expect(call('atan2', [e, kp], OFF).shape).toBe('vec[3]');
    expect(reduce('all', [e], OFF).dtype).toBe('bool');
    expect(reduce('any', [e], OFF).shape).toBe('scalar');
    expectCode(() => call('zeros', [e], OFF), 'E_BODY_OPERATOR');
    expectCode(() => call('unknown_op', [e], OFF), 'E_BODY_OPERATOR');
    const cond = literal([1, 0], { offset: OFF });
    expectCode(() => ifStmt(cond, [], [], OFF), 'E_SHAPE');
    expectCode(() => mux(cond, e, e, OFF), 'E_SHAPE');
    expectCode(() => forStmt('i', 0, 1024, 1, [], OFF), 'E_SHAPE_RANGE');
    expect(forStmt('i', 0, 20, 1, [], OFF).mode).toBe('bounded');
    expect(forStmt('i', 0, 3, 1, [], OFF).mode).toBe('static');
  });

  it('V21 比较/逻辑与矩阵右除规则', () => {
    const a = literal([1, 2], { offset: OFF });
    const b = literal([2, 1], { offset: OFF });
    expect(elemOp('<', a, b, OFF).dtype).toBe('bool');
    const boolS = scalar(1, { dtype: 'bool', offset: OFF });
    const boolA = literal([1, 0], { targetDtype: 'bool', offset: OFF });
    expect(elemOp('&&', boolS, boolS, OFF).dtype).toBe('bool');
    expectCode(() => elemOp('&&', boolA, boolA, OFF), 'E_SHAPE');
    expectCode(() => elemOp('&&', a, b, OFF), 'E_SHAPE');
    expectCode(() => elemOp('&&', scalar(1, { offset: OFF }), scalar(0, { offset: OFF }), OFF), 'E_TYPE_CONFLICT');
    expectCode(() => elemOp('/', a, b, OFF), 'E_BODY_OPERATOR');
    expect(elemOp('/', scalar(2, { offset: OFF }), a, OFF).shape).toBe('vec[2]');
    expect(unary('not', boolS, OFF).dtype).toBe('bool');
    expectCode(() => unary('not', boolA, OFF), 'E_SHAPE');
    expectCode(() => transpose(scalar(1, { offset: OFF }), OFF), 'E_BODY_OPERATOR');
  });

  it('ShapeTable 与 ref / assign 联动，未绑定符号报 E_BODY_SYNTAX', () => {
    const table = ShapeTable.empty()
      .registerInput('u', 'vec[3]', 'float64')
      .registerParameter('kp', 'scalar', 'float64');
    expect(ref(table, 'u', OFF).shape).toBe('vec[3]');
    expect(ref(table, 'kp', OFF).dtype).toBe('float64');
    expectCode(() => ref(table, 'unknown', OFF), 'E_BODY_SYNTAX');
    expect(assign('y', ref(table, 'u', OFF), OFF).shape).toBe('vec[3]');
    expect(flattenValues([[1, 2], [3, 4]], OFF)).toEqual({ shape: 'mat[2,2]', flatValues: [1, 2, 3, 4] });
  });
});

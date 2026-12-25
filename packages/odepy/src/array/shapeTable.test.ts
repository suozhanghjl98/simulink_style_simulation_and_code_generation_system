import { describe, expect, it } from 'vitest';
import { ShapeTable, requireEquivalentShape } from './shapeTable';
import { isTensorError, type TensorDiagnosticCode } from './diagnostics';

function expectTensorError(fn: () => unknown, code: TensorDiagnosticCode, offset: { start: number; end: number }): void {
  try {
    fn();
    throw new Error(`期望抛出 ${code}，但函数正常返回`);
  } catch (err) {
    expect(isTensorError(err)).toBe(true);
    if (!isTensorError(err)) return;
    expect(err.code).toBe(code);
    expect(err.offset).toEqual(offset);
    expect(err.message).toContain(`[${code}]`);
  }
}

describe('ShapeTable（docs/15 §2.1–2.3、§3；R7/R24/R25/R26/R27）', () => {
  it('归一化等价类：scalar ≡ vec[1] ≡ mat[1,1]、vec[N] ≡ mat[N,1]', () => {
    let table = ShapeTable.empty()
      .registerInput('a', 'scalar', 'float64')
      .registerParameter('b', 'vec[1]', 'float64')
      .registerOutput('c', 'mat[1,1]', 'float64')
      .registerLocal('d', 'vec[3]', 'float64')
      .registerParameter('e', 'mat[3,1]', 'float64');
    expect(table.shapeOf('a')).toBe('scalar');
    expect(table.shapeOf('b')).toBe('scalar');
    expect(table.shapeOf('c')).toBe('scalar');
    expect(table.shapeOf('d')).toBe('vec[3]');
    expect(table.shapeOf('e')).toBe('vec[3]');
    expect(requireEquivalentShape('vec[3]', 'mat[3,1]', { start: 4, end: 9 })).toBe('vec[3]');
    expect(requireEquivalentShape('scalar', 'vec[1]', { start: 0, end: 6 })).toBe('scalar');
    expect(table.totalSlots()).toBe(5); // a(1), c(1), d(3) 为动态；b, e 为 ROM
    expect(table.romElements()).toBe(3);
    expect(table.dynamicSignalElements()).toBe(3);
    // 不可变：重复登记幂等，不修改原表
    const same = table.registerInput('a', 'mat[1,1]', 'float64');
    expect(same).toBe(table);
    expect(table.has('d')).toBe(true);
  });

  it('同名形状冲突报 E_SHAPE 并带 offset，禁止单行↔单列自动转换', () => {
    const table = ShapeTable.empty().registerInput('v', 'vec[3]', 'float64');
    expectTensorError(
      () => table.registerOutput('v', 'mat[1,3]', 'float64', { start: 12, end: 25 }),
      'E_SHAPE',
      { start: 12, end: 25 },
    );
    expectTensorError(
      () => requireEquivalentShape('scalar', 'vec[3]', { start: 3, end: 8 }),
      'E_SHAPE',
      { start: 3, end: 8 },
    );
  });

  it('同名 dtype 冲突报 E_TYPE_CONFLICT，未绑定符号报 E_BODY_SYNTAX', () => {
    const table = ShapeTable.empty().registerInput('u', 'vec[3]', 'float32');
    expectTensorError(
      () => table.registerLocal('u', 'vec[3]', 'float64', { start: 7, end: 18 }),
      'E_TYPE_CONFLICT',
      { start: 7, end: 18 },
    );
    expectTensorError(
      () => table.require('kp', { start: 20, end: 22 }),
      'E_BODY_SYNTAX',
      { start: 20, end: 22 },
    );
  });

  it('绝对资源上限由 contracts.checkShapeLimits 统一检查，超限报 E_SHAPE_RANGE', () => {
    const offset = { start: 1, end: 14 };
    expectTensorError(
      () => ShapeTable.empty().registerInput('big', 'vec[4097]', 'float64', offset),
      'E_SHAPE_RANGE',
      offset,
    );
    expectTensorError(
      () => ShapeTable.empty().registerParameter('rom', 'vec[8193]', 'float64', offset),
      'E_SHAPE_RANGE',
      offset,
    );
    // 4561 数 4D MTPA 扁平 ROM 合规
    const rom = ShapeTable.empty().registerParameter('MTPA', 'vec[4561]', 'float64', offset);
    expect(rom.romElements()).toBe(4561);
    expect(rom.totalSlots()).toBe(0);
    // 多信号总槽位超 65536
    let many = ShapeTable.empty();
    for (let i = 0; i < 17; i++) {
      many = many.registerLocal(`s${i}`, 'vec[4096]', 'float64', offset);
    }
    expectTensorError(() => many.checkLimits(offset), 'E_SHAPE_RANGE', offset);
    // 循环上界超 1024
    expectTensorError(() => rom.checkLimits(offset, { loopBound: 1025 }), 'E_SHAPE_RANGE', offset);
  });
});

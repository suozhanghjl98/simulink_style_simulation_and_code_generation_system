/** V26 门禁：ShapeSpec 形状基础设施单测（docs/14 §6 V26、docs/15 §2/§6） */
import { describe, expect, it } from 'vitest';
import {
  E_INDEX_OOB,
  MAX_DYNAMIC_SIGNAL_ELEMENTS,
  MAX_ROM_ELEMENTS,
  MAX_STATIC_DIM,
  MAX_STATIC_STATEMENTS,
  MAX_TOTAL_SLOTS,
  MODEL_MAX_LOOP,
  SHAPE_PATTERN,
  SHAPE_SPEC_DESCRIPTION,
  ShapeError,
  canBroadcast,
  checkShapeLimits,
  equivalentShape,
  formatShape,
  inferArrayShape,
  normalizeLegacyShape,
  parseShape,
  shapeDiagnostic,
  shapeSize,
  type ShapeDiagnosticCode,
} from './shape';

function expectShapeError(fn: () => unknown, code: ShapeDiagnosticCode): ShapeError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toBeInstanceOf(ShapeError);
  const shapeError = caught as ShapeError;
  expect(shapeError.code).toBe(code);
  expect(shapeError.message).toContain(`[${code}]`);
  return shapeError;
}

describe('常量与 ShapeSpec 语法', () => {
  it('规模常量与故障码冻结', () => {
    expect(MAX_STATIC_DIM).toBe(16);
    expect(MAX_STATIC_STATEMENTS).toBe(4096);
    expect(MAX_DYNAMIC_SIGNAL_ELEMENTS).toBe(4096);
    expect(MAX_ROM_ELEMENTS).toBe(8192);
    expect(MAX_TOTAL_SLOTS).toBe(65536);
    expect(MODEL_MAX_LOOP).toBe(1024);
    expect(E_INDEX_OOB).toBe(1);
  });

  it('SHAPE_PATTERN 仅接受合法 ShapeSpec，无状态（无 g 标志）', () => {
    expect(SHAPE_PATTERN.global).toBe(false);
    expect(SHAPE_SPEC_DESCRIPTION).toContain('scalar');
    expect(SHAPE_SPEC_DESCRIPTION).toContain('vec[N]');
    expect(SHAPE_SPEC_DESCRIPTION).toContain('mat[R,C]');
    for (const spec of ['scalar', 'vec[1]', 'vec[4561]', 'mat[1,3]', 'mat[2,2]', 'mat[64,128]']) {
      expect(SHAPE_PATTERN.test(spec), spec).toBe(true);
      expect(SHAPE_PATTERN.test(spec), `${spec} 重复匹配`).toBe(true);
    }
    for (const spec of [
      '', 'Scalar', 'scalar ', ' vec[3]', 'vec[0]', 'vec[-1]', 'vec[01]', 'vec[1.5]',
      'vec[]', 'mat[2,0]', 'mat[0,2]', 'mat[2]', 'mat[2,3,4]', 'tensor[2]', 'vec[3]x',
    ]) {
      expect(SHAPE_PATTERN.test(spec), spec).toBe(false);
    }
  });
});

describe('parseShape / formatShape / shapeSize 往返', () => {
  it('canonical 形式往返与归一化', () => {
    expect(parseShape('scalar')).toEqual({ rows: 1, cols: 1 });
    expect(parseShape('vec[3]')).toEqual({ rows: 3, cols: 1 });
    expect(parseShape('mat[2,3]')).toEqual({ rows: 2, cols: 3 });
    expect(parseShape('mat[1,3]')).toEqual({ rows: 1, cols: 3 });
    expect(parseShape('mat[3,1]')).toEqual({ rows: 3, cols: 1 });
    expect(parseShape('vec[4561]')).toEqual({ rows: 4561, cols: 1 });

    for (const spec of ['scalar', 'vec[3]', 'vec[4561]', 'mat[1,3]', 'mat[2,2]', 'mat[3,4]']) {
      expect(formatShape(parseShape(spec))).toBe(spec);
    }
    expect(formatShape(parseShape('vec[1]'))).toBe('scalar');
    expect(formatShape(parseShape('mat[3,1]'))).toBe('vec[3]');
    expect(formatShape({ rows: 3, cols: 1 })).toBe('vec[3]');
    expect(formatShape({ rows: 1, cols: 1 })).toBe('scalar');
    expect(formatShape({ rows: 1, cols: 4 })).toBe('mat[1,4]');
  });

  it('shapeSize 支持字符串与 CanonicalShape', () => {
    expect(shapeSize('scalar')).toBe(1);
    expect(shapeSize('vec[3]')).toBe(3);
    expect(shapeSize('mat[2,3]')).toBe(6);
    expect(shapeSize({ rows: 4, cols: 5 })).toBe(20);
  });

  it('非法语法报 E_SHAPE，绝对容量越界报 E_SHAPE_RANGE', () => {
    for (const spec of ['vec[0]', 'vec[-1]', 'mat[2,0]', 'vec[1.5]', 'tensor[2]', '', 'vec[01]']) {
      expectShapeError(() => parseShape(spec), 'E_SHAPE');
    }
    expectShapeError(() => formatShape({ rows: 0, cols: 1 }), 'E_SHAPE');
    expectShapeError(() => formatShape({ rows: 1, cols: -2 }), 'E_SHAPE');
    expect(parseShape('vec[8192]')).toEqual({ rows: 8192, cols: 1 });
    expectShapeError(() => parseShape('vec[8193]'), 'E_SHAPE_RANGE');
    expect(parseShape('mat[64,128]')).toEqual({ rows: 64, cols: 128 });
    expectShapeError(() => parseShape('mat[64,129]'), 'E_SHAPE_RANGE');
    // MAX_STATIC_DIM（每维 ≤ 16）是静态展开降级阈值，不是 parseShape 报错条件
    expect(parseShape('vec[17]')).toEqual({ rows: 17, cols: 1 });
  });
});

describe('历史规范化（R4 / V26）', () => {
  it('dimension: n → vec[n]，dimension: 1 → scalar', () => {
    expect(normalizeLegacyShape('real', 3)).toBe('vec[3]');
    expect(normalizeLegacyShape('vector', 3)).toBe('vec[3]');
    expect(normalizeLegacyShape('real', 1)).toBe('scalar');
    expect(normalizeLegacyShape('vector', 1)).toBe('scalar');
    expect(normalizeLegacyShape('boolean', 4)).toBe('vec[4]');
    expect(normalizeLegacyShape('real', 8192)).toBe('vec[8192]');
  });

  it('无 dimension 时 real/boolean/undefined → scalar，vector → E_SHAPE', () => {
    expect(normalizeLegacyShape()).toBe('scalar');
    expect(normalizeLegacyShape('real')).toBe('scalar');
    expect(normalizeLegacyShape('boolean')).toBe('scalar');
    expectShapeError(() => normalizeLegacyShape('vector'), 'E_SHAPE');
    expectShapeError(() => normalizeLegacyShape('other'), 'E_SHAPE');
  });

  it('非正整数 dimension → E_TYPE_RANGE，越界 → E_SHAPE_RANGE', () => {
    for (const dim of [0, -1, 1.5, NaN, Infinity, -Infinity, '3' as unknown as number]) {
      expectShapeError(() => normalizeLegacyShape('vector', dim), 'E_TYPE_RANGE');
    }
    expectShapeError(() => normalizeLegacyShape('vector', 8193), 'E_SHAPE_RANGE');
  });
});

describe('图层归一化等价类（R26）', () => {
  it('scalar ≡ vec[1] ≡ mat[1,1]，vec[N] ≡ mat[N,1]', () => {
    const scalarClass = ['scalar', 'vec[1]', 'mat[1,1]'];
    for (const a of scalarClass) {
      for (const b of scalarClass) {
        expect(equivalentShape(a, b), `${a} ≡ ${b}`).toBe(true);
      }
    }
    expect(equivalentShape('vec[3]', 'mat[3,1]')).toBe(true);
    expect(equivalentShape('mat[3,1]', 'vec[3]')).toBe(true);
    expect(equivalentShape('mat[2,2]', 'mat[2,2]')).toBe(true);
  });

  it('禁止隐式广播与单行↔单列自动转换', () => {
    expect(equivalentShape('vec[3]', 'mat[1,3]')).toBe(false);
    expect(equivalentShape('mat[1,3]', 'vec[3]')).toBe(false);
    expect(equivalentShape('scalar', 'vec[3]')).toBe(false);
    expect(equivalentShape('vec[3]', 'scalar')).toBe(false);
    expect(equivalentShape('vec[3]', 'vec[2]')).toBe(false);
    expect(equivalentShape('vec[3]', 'mat[3,2]')).toBe(false);
    expect(equivalentShape('mat[2,2]', 'mat[2,3]')).toBe(false);
  });
});

describe('方言内双向规范化广播（docs/15 §2.2）', () => {
  it('标量 ↔ 任意形状', () => {
    expect(canBroadcast('scalar', 'vec[3]')).toEqual({ rows: 3, cols: 1 });
    expect(canBroadcast('vec[3]', 'scalar')).toEqual({ rows: 3, cols: 1 });
    expect(canBroadcast('scalar', 'mat[2,3]')).toEqual({ rows: 2, cols: 3 });
    expect(canBroadcast('mat[2,3]', 'vec[1]')).toEqual({ rows: 2, cols: 3 });
    expect(canBroadcast('mat[1,1]', 'mat[4,5]')).toEqual({ rows: 4, cols: 5 });
  });

  it('(N,1) ↔ (N,C) 与 (1,N) ↔ (R,N) 沿同轴复制', () => {
    expect(canBroadcast('vec[3]', 'mat[3,4]')).toEqual({ rows: 3, cols: 4 });
    expect(canBroadcast('mat[3,4]', 'vec[3]')).toEqual({ rows: 3, cols: 4 });
    expect(canBroadcast('mat[1,3]', 'mat[4,3]')).toEqual({ rows: 4, cols: 3 });
    expect(canBroadcast('mat[4,3]', 'mat[1,3]')).toEqual({ rows: 4, cols: 3 });
    expect(canBroadcast('vec[3]', 'vec[3]')).toEqual({ rows: 3, cols: 1 });
  });

  it('(N,1) 与 (1,M) 返回 null，其余不兼容返回 null', () => {
    expect(canBroadcast('vec[3]', 'mat[1,3]')).toBeNull();
    expect(canBroadcast('mat[1,3]', 'vec[3]')).toBeNull();
    expect(canBroadcast('vec[3]', 'mat[1,4]')).toBeNull();
    expect(canBroadcast('vec[3]', 'vec[4]')).toBeNull();
    expect(canBroadcast('mat[2,3]', 'mat[3,2]')).toBeNull();
    expect(canBroadcast('mat[2,3]', 'mat[2,4]')).toBeNull();
  });

  it('点积与秩 1 外积形状可分辨', () => {
    const a = 'vec[3]'; // (3,1)
    const b = 'vec[4]'; // (4,1)
    // 裸 a @ b 需 (3,1) 与 (4,1) 内维相容，不成立
    expect(canBroadcast(a, b)).toBeNull();
    // 外积 a @ b.T = (3,1) @ (1,4)：禁止自动转置，必须显式写 b.T
    expect(canBroadcast(a, 'mat[1,4]')).toBeNull();
    // 点积 a.T @ b = (1,3) @ (3,1) 属于矩阵乘内维相等，不是广播；广播层禁止单行↔单列互转
    expect(canBroadcast('mat[1,3]', 'vec[3]')).toBeNull();
    // 同长列向量裸 a @ b 广播结果仍是 (3,1) 而非标量
    expect(canBroadcast('vec[3]', 'vec[3]')).toEqual({ rows: 3, cols: 1 });
  });
});

describe('数组初值形状推导（行主序）', () => {
  it('number / 一维 / 二维数组推导', () => {
    expect(inferArrayShape(2.5)).toBe('scalar');
    expect(inferArrayShape([1])).toBe('scalar');
    expect(inferArrayShape([1, 2, 3])).toBe('vec[3]');
    expect(inferArrayShape([[1, 0], [0, 1]])).toBe('mat[2,2]');
    expect(inferArrayShape([[1, 2, 3]])).toBe('mat[1,3]');
    expect(inferArrayShape([[1], [2], [3]])).toBe('vec[3]');
    expect(inferArrayShape([[42]])).toBe('scalar');
    expect(inferArrayShape(new Array(8192).fill(1))).toBe('vec[8192]');
  });

  it('空数组 / 锯齿 / rank>2 / 非有限数报 E_SHAPE，超容量报 E_SHAPE_RANGE', () => {
    for (const bad of [
      [], [[]], [1, 2, '3'], [1, NaN], [1, Infinity], [[1, 2], [3]],
      [[1], [2, 3]], [[[1]]], [1, [2]], null, undefined, {}, true,
    ]) {
      expectShapeError(() => inferArrayShape(bad), 'E_SHAPE');
    }
    expectShapeError(() => inferArrayShape(new Array(8193).fill(1)), 'E_SHAPE_RANGE');
  });
});

describe('绝对资源规模护栏（R27 / V11）', () => {
  it('4096 / 8192 / 65536 / 1024 边界通过，缺省与局部选项通过', () => {
    expect(() => checkShapeLimits()).not.toThrow();
    expect(() =>
      checkShapeLimits({
        dynamicSignalElements: 4096,
        romElements: 8192,
        totalSlots: 65536,
        loopBound: 1024,
      }),
    ).not.toThrow();
    expect(() => checkShapeLimits({ loopBound: 1024 })).not.toThrow();
  });

  it('任一上限超 1 报 E_SHAPE_RANGE 且_message 含具体上限', () => {
    const cases: readonly [
      Parameters<typeof checkShapeLimits>[0],
      number,
    ][] = [
      [{ dynamicSignalElements: 4097 }, 4096],
      [{ romElements: 8193 }, 8192],
      [{ totalSlots: 65537 }, 65536],
      [{ loopBound: 1025 }, 1024],
    ];
    for (const [opts, limit] of cases) {
      const err = expectShapeError(() => checkShapeLimits(opts), 'E_SHAPE_RANGE');
      expect(err.message).toContain(String(limit));
    }
    expectShapeError(() => checkShapeLimits({ loopBound: NaN }), 'E_SHAPE_RANGE');
  });
});

describe('统一诊断载体', () => {
  it('E_SHAPE / E_SHAPE_RANGE / E_TYPE_RANGE 与 offset 透传', () => {
    expect(shapeDiagnostic('E_SHAPE', '形状不兼容', { start: 1, end: 5 })).toEqual({
      code: 'E_SHAPE',
      message: '形状不兼容',
      offset: { start: 1, end: 5 },
    });
    expect(shapeDiagnostic('E_SHAPE_RANGE', '超过上限')).toEqual({
      code: 'E_SHAPE_RANGE',
      message: '超过上限',
    });
    expect(shapeDiagnostic('E_TYPE_RANGE', '维度非法', { start: 0, end: 2 })).toEqual({
      code: 'E_TYPE_RANGE',
      message: '维度非法',
      offset: { start: 0, end: 2 },
    });
    expect('offset' in shapeDiagnostic('E_SHAPE', '无区间')).toBe(false);
  });

  it('函数抛出的 ShapeError 携带诊断码与 offset 载体', () => {
    const err = expectShapeError(() => parseShape('vec[0]'), 'E_SHAPE');
    expect(shapeDiagnostic(err.code, err.message, err.offset).code).toBe('E_SHAPE');
    expect(expectShapeError(() => checkShapeLimits({ romElements: 8193 }), 'E_SHAPE_RANGE').code)
      .toBe('E_SHAPE_RANGE');
    expect(expectShapeError(() => normalizeLegacyShape('vector', 0), 'E_TYPE_RANGE').code)
      .toBe('E_TYPE_RANGE');
  });
});

/**
 * T15 CLI 驱动器对数组 ModelIn 字段的零初始化与逐元素赋值契约。
 *
 * 数组字段 real_t name[N] 在 modelInFields 中展开为 name[0]…name[N-1]，
 * 与 interpSide.ts latchZoh 的输入键口径一致（field[k] / field_k），
 * 避免未初始化栈变量导致解释执行与生成代码侧逐位比对失败。
 */
import { describe, expect, it } from 'vitest';
import { runEquivalenceCase, staticEvidenceOf } from '../equivalence';
import type { GeneratedCFile } from '../c99';
import {
  buildDriverInput,
  buildDriverSource,
  modelInFields,
  probeCCompiler,
} from './compiler';
import { EQUIVALENCE_CASES } from './fixtures';
import type { EquivalenceCase } from './types';

const ARRAY_HEADER = [
  'typedef struct {',
  '  real_t x_d[2];',
  '  real_t zoh[2];',
  '} ModelState;',
  'typedef struct {',
  '  real_t y[2];',
  '  real_t u;',
  '  real_t m[3];',
  '  real_t _reserved;',
  '} ModelIn;',
  'typedef struct {',
  '  real_t z;',
  '} ModelOut;',
].join('\n');

/** 由混合闭环夹具派生数组 ModelIn 用例（sample 从标量扩为 vec[2]） */
function arrayInputCase(keyStyle: 'bracket' | 'underscore'): EquivalenceCase {
  const base = EQUIVALENCE_CASES[0];
  return {
    ...base,
    id: 'array-model-in',
    plan: { ...base.plan, slotShapes: { 1: 'vec[2]' } },
    executable: {
      ...base.executable,
      stateLayout: {
        ...base.executable.stateLayout,
        zoh: [{ id: 'z1', index: 0, size: 2, slot: 1, blockId: 'Z1' }],
      },
    },
    inputVectors: base.inputVectors.map((vector, seq) => {
      const first = 0.5 + 0.25 * seq;
      const second = -0.75 + 0.125 * seq;
      return keyStyle === 'bracket'
        ? { ...vector, 'sample[0]': first, 'sample[1]': second }
        : { ...vector, sample_0: first, sample_1: second };
    }),
  };
}

describe('T15 CLI 驱动器数组 ModelIn 字段', () => {
  it('modelInFields 展开数组字段且不跨越结构体边界', () => {
    expect(modelInFields(ARRAY_HEADER)).toEqual([
      'y[0]', 'y[1]', 'u', 'm[0]', 'm[1]', 'm[2]',
    ]);
    // 标量模型字段集保持不变
    expect(modelInFields(staticEvidenceOf(EQUIVALENCE_CASES[0]).generated.header))
      .toEqual(['ref', 'sample']);
  });

  it('buildDriverSource 零初始化 v/in 并逐元素赋给 in->name[k]', () => {
    const files: readonly GeneratedCFile[] = [
      { name: 'model.h', content: ARRAY_HEADER },
      { name: 'model.c', content: '' },
    ];
    const source = buildDriverSource(files, 'model');
    expect(source).toContain('  ModelState s; ModelIn in = {0}; ModelOut out;');
    expect(source).toContain('  real_t v[6] = {0};');
    expect(source).toContain('    for (i = 0; i < 6; ++i)');
    expect(source).toContain('    in.y[0] = v[0];');
    expect(source).toContain('    in.y[1] = v[1];');
    expect(source).toContain('    in.u = v[2];');
    expect(source).toContain('    in.m[0] = v[3];');
    expect(source).toContain('    in.m[2] = v[5];');

    const scalar = buildDriverSource(
      staticEvidenceOf(EQUIVALENCE_CASES[0]).generated.files,
      'model_hybrid_loop',
    );
    expect(scalar).toContain('  ModelState s; ModelIn in = {0}; ModelOut out;');
    expect(scalar).toContain('  real_t v[2] = {0};');
    expect(scalar).toContain('    in.ref = v[0];');
    expect(scalar).toContain('    in.sample = v[1];');
  });

  it('buildDriverInput 按展开字段顺序供值并兼容 field_k 键', () => {
    const fields = ['y[0]', 'y[1]', 'u'];
    expect(buildDriverInput(fields, [
      { 'y[0]': 1, 'y[1]': 2, u: 3 },
      { y_0: 4, y_1: 5, u: 6 },
    ])).toBe('STEPS 2\n1 2 3\n4 5 6\n');
  });

  it('数组 ModelIn 用例：编译驱动与解释执行对 field[k] / field_k 逐位一致', () => {
    if (!probeCCompiler()) return; // 无编译器时由静态驱动源断言覆盖
    for (const keyStyle of ['bracket', 'underscore'] as const) {
      const testCase = arrayInputCase(keyStyle);
      const result = runEquivalenceCase(testCase);
      expect(result.generated.backend, keyStyle).toBe('compiled-driver');
      expect(result.comparison.equal, result.comparison.firstMismatch?.message ?? keyStyle).toBe(true);
      expect(result.interpreter.steps[0].zoh[0]).toBe(0.5);
      expect(result.interpreter.steps[0].zoh[1]).toBe(-0.75);
      expect(result.generated.steps[0].zoh[0]).toBe(0.5);
      expect(result.generated.steps[0].zoh[1]).toBe(-0.75);
    }
  });
});

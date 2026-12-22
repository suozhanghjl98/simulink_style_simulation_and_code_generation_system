/**
 * T04 测试夹具构造器（独占写 packages/compiler/src/body/**）。
 * 按 T00 冻结的 FlattenedModel 形状构造，不导入 T02/T03 实现。
 */
import type { FlattenedModel, InputDecl, SemanticConfig } from '@ode/contracts';

export interface ComputeFixture {
  id?: string;
  params?: Record<string, unknown>;
  inputs?: string[];
  outputs?: string[];
}

export const TEST_CONSTANTS: Readonly<Record<string, number>> = { N: 4, kp: 2.5, mode: 1 };

const TEST_CONFIG: SemanticConfig = { solver: { type: 'fixed-step-euler', h: 0.01 } };

export function makeFlat(
  compute: ComputeFixture,
  options: { constants?: Record<string, number>; boundaryInputs?: InputDecl[] } = {},
): FlattenedModel {
  const id = compute.id ?? 'c1';
  const constants = options.constants ?? { ...TEST_CONSTANTS };
  const inputs = options.boundaryInputs ?? [{ name: 'u', type: 'real', tunable: true, default: 0 }];
  return {
    nodes: [
      {
        id,
        type: 'Compute',
        params: compute.params ?? {},
        inputs: compute.inputs ?? [],
        outputs: compute.outputs ?? [],
      },
    ],
    edges: [],
    boundaries: { inputs, constants: { ...constants }, outputs: [] },
    config: TEST_CONFIG,
    constants: { ...constants },
    outputs: [],
    gotoTags: {},
    blockOrder: [id],
    lineOrder: [],
  };
}

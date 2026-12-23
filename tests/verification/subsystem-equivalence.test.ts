/**
 * 子模块封装与直接建模的仿真等价性：编译 → 真实解释器 + Euler 求解器 →
 * 逐步输出逐位一致（含 1/z 反馈闭环）。
 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';

function directSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'def f(u):\n    t = add(u, 2)\n    return mul(t, 2)' },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    outputs: [{ name: 'y' }],
  };
}

function wrappedSemantic(): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
      { id: 'sub', type: 'Subsystem', params: { definition: 'fb' } },
    ],
    lines: [
      { id: 'root-in', from: { block: 'd1', port: 'y' }, to: { block: 'sub', port: 'in1' } },
      { id: 'root-out', from: { block: 'sub', port: 'out1' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    outputs: [{ name: 'y' }],
    subsystems: {
      fb: {
        name: '反馈增益',
        blocks: [
          { id: 'in1', type: 'Inport', params: { name: 'in1', order: 1 } },
          {
            id: 'c1',
            type: 'Compute',
            params: { body: 'def f(u):\n    t = add(u, 2)\n    return mul(t, 2)' },
          },
          { id: 'out1', type: 'Outport', params: { name: 'out1', order: 1 } },
        ],
        lines: [
          { id: 'in-l', from: { block: 'in1', port: 'y' }, to: { block: 'c1', port: 'u' } },
          { id: 'out-l', from: { block: 'c1', port: 'y' }, to: { block: 'out1', port: 'u' } },
        ],
      },
    },
  };
}

function runOutputs(semantic: Semantic, steps: number): number[] {
  const result = compile(semantic, { cache: false });
  expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(result.ok).toBe(true);
  const plan = result.computePlan!;
  const executable = result.executable!;
  const discreteInterp = createInterpreter(plan);
  const continuousInterp = createInterpreter(executable.continuousPlan);
  const solver = createEulerSolver(executable, {
    continuousEval: continuousInterp.eval,
    discreteEval: discreteInterp.eval,
  });
  return solver.run(steps).map((snap) => snap.outputs.y);
}

describe('子模块封装 vs 直接建模：仿真输出等价', () => {
  it('1/z 反馈闭环封装为子模块后逐步输出逐位一致', () => {
    const direct = runOutputs(directSemantic(), 4);
    const wrapped = runOutputs(wrappedSemantic(), 4);
    expect(direct).toEqual([5, 14, 32, 68]);
    expect(wrapped).toEqual(direct);
  });

  it('多层嵌套子模块同样展开编译且输出一致', () => {
    const nested: Semantic = {
      ...directSemantic(),
      blocks: [
        { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
        { id: 'subOuter', type: 'Subsystem', params: { definition: 'outer' } },
      ],
      lines: [
        { id: 'r1', from: { block: 'd1', port: 'y' }, to: { block: 'subOuter', port: 'in1' } },
        { id: 'r2', from: { block: 'subOuter', port: 'out1' }, to: { block: 'd1', port: 'u' } },
      ],
      subsystems: {
        outer: {
          blocks: [
            { id: 'outerIn', type: 'Inport', params: { name: 'in1' } },
            { id: 'subInner', type: 'Subsystem', params: { definition: 'inner' } },
            { id: 'outerOut', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [
            { id: 'o1', from: { block: 'outerIn', port: 'y' }, to: { block: 'subInner', port: 'in1' } },
            { id: 'o2', from: { block: 'subInner', port: 'out1' }, to: { block: 'outerOut', port: 'u' } },
          ],
        },
        inner: {
          blocks: [
            { id: 'innerIn', type: 'Inport', params: { name: 'in1' } },
            {
              id: 'c1',
              type: 'Compute',
              params: { body: 'def f(u):\n    t = add(u, 2)\n    return mul(t, 2)' },
            },
            { id: 'innerOut', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [
            { id: 'i1', from: { block: 'innerIn', port: 'y' }, to: { block: 'c1', port: 'u' } },
            { id: 'i2', from: { block: 'c1', port: 'y' }, to: { block: 'innerOut', port: 'u' } },
          ],
        },
      },
    };
    expect(runOutputs(nested, 4)).toEqual([5, 14, 32, 68]);
  });
});

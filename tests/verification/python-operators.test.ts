/**
 * Python 风格运算符全链路：解析 → 计划算子为 FunctionSpec.id →
 * 解释执行结果与 Python 语义一致 → C99 生成代码（语句解释器）逐位一致。
 *
 * 模型形状：1/z（x0=u）→ Compute（输入 u，输出 r），无反馈，便于对每个 u 单独求值。
 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { getFunctionSpec } from '../../packages/blockspecs/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { generateC99 } from '../../runtime/codegen/c99';
import { runGeneratedModel } from '../../runtime/codegen/harness/cSide';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';

function computeSemantic(body: string, x0: number): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 0.1, x0 } },
      { id: 'c1', type: 'Compute', params: { body } },
      { id: 'd2', type: 'UnitDelay', params: { ts: 0.1, x0: 0 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'r' }, to: { block: 'd2', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'r' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'r' }],
  };
}

interface Case {
  name: string;
  body: string;
  inputs: Array<{ u: number; expected: number }>;
}

const CASES: readonly Case[] = [
  {
    name: '取模为 Python 地板模（结果符号随除数）',
    body: 'def f(u):\n    r = u % 3\n    return r',
    inputs: [{ u: 7, expected: 1 }, { u: -7, expected: 2 }, { u: 6, expected: 0 }],
  },
  {
    name: '整除 // 向负无穷取整',
    body: 'def f(u):\n    r = u // 2\n    return r',
    inputs: [{ u: 7, expected: 3 }, { u: -7, expected: -4 }],
  },
  {
    name: '链式比较 a < u < b',
    body: 'def f(u):\n    r = 0 < u < 10\n    return r',
    inputs: [{ u: 5, expected: 1 }, { u: -1, expected: 0 }, { u: 10, expected: 0 }],
  },
  {
    name: 'and / or 优先级与真值语义',
    body: 'def f(u):\n    r = u > 0 and u < 10 or u == 100\n    return r',
    inputs: [{ u: 5, expected: 1 }, { u: 100, expected: 1 }, { u: -1, expected: 0 }],
  },
  {
    name: 'not 优先级低于比较：not u == 0 即 not (u == 0)',
    body: 'def f(u):\n    r = not u == 0\n    return r',
    inputs: [{ u: 0, expected: 0 }, { u: 1, expected: 1 }, { u: -0.5, expected: 1 }],
  },
  {
    name: '幂运算右结合且高于一元负号',
    body: 'def f(u):\n    r = -u ** 2\n    return r',
    inputs: [{ u: 3, expected: -9 }, { u: -2, expected: -4 }],
  },
  {
    name: '幂运算右结合：2 ** 3 ** 2 == 512',
    body: 'def f(u):\n    r = 2 ** 3 ** 2 + 0 * u\n    return r',
    inputs: [{ u: 1, expected: 512 }],
  },
  {
    name: 'or 返回操作数（Python 值语义）',
    body: 'def f(u):\n    r = u or 5\n    return r',
    inputs: [{ u: 0, expected: 5 }, { u: 2, expected: 2 }],
  },
  {
    name: 'and 返回操作数',
    body: 'def f(u):\n    r = u and 5\n    return r',
    inputs: [{ u: 0, expected: 0 }, { u: 2, expected: 5 }],
  },
  {
    name: '一元正号 +u',
    body: 'def f(u):\n    r = +u\n    return r',
    inputs: [{ u: 4, expected: 4 }],
  },
  {
    name: '混合优先级：%, //, ==, and',
    body: 'def f(u):\n    r = u % 4 == 1 and u // 4 == -2\n    return r',
    inputs: [{ u: -7, expected: 1 }, { u: 7, expected: 0 }],
  },
];

describe('Python 风格运算符端到端', () => {
  for (const item of CASES) {
    it(item.name, () => {
      for (const { u, expected } of item.inputs) {
        const result = compile(computeSemantic(item.body, u), { cache: false });
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
        const plan = result.computePlan!;
        expect(
          plan.nodes.every((n) => getFunctionSpec(n.op) !== undefined),
          plan.nodes.map((n) => n.op).join(','),
        ).toBe(true);

        const interp = createInterpreter(plan);
        const fromInterp = interp.step({ continuous: [], discrete: [u, 0], zoh: [] }, 0, {}).outputs.r;

        const generated = generateC99(plan, result.executable!);
        expect(checkC99Invariants(generated.code)).toEqual([]);
        expect(checkCodegenOrder(generated.code)).toEqual([]);
        const trace = runGeneratedModel(generated, {
          id: 'ops',
          title: 'ops',
          plan,
          executable: result.executable!,
          inputVectors: [{}],
          h: 0.1,
        });
        const fromC = trace.steps[0]!.outputs.r;

        expect(fromInterp, `u=${u} 解释执行`).toBe(expected);
        expect(fromC, `u=${u} C99 生成`).toBe(expected);
      }
    });
  }
});

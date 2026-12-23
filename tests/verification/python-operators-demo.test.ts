/**
 * Python 风格运算符 demo 模型（examples/demo-python-operators.json）回归：
 * 文档 Schema 校验 → 编译 → Euler 求解器 8 拍轨迹 → C99 生成静态检查。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatViolations,
  validateModelDocument,
  type ModelDocument,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';

const MODEL_PATH = fileURLToPath(new URL('../../examples/demo-python-operators.json', import.meta.url));

const EXPECTED = [
  1.9300000000000002,
  0.032900000000000595,
  1.5811672300000028,
  0.6858653716776247,
  0.9581954781863091,
  1.224581149426498,
  -0.4981873012786165,
  0.523272715328454,
];

describe('demo：Python 风格运算符离散相位映射', () => {
  it('ModelDocument 通过 Schema 校验且编译成功，算子均为注册 FunctionSpec.id', () => {
    const doc = JSON.parse(readFileSync(MODEL_PATH, 'utf8')) as ModelDocument;
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);

    const result = compile(doc.semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const ops = new Set(result.computePlan!.nodes.map((n) => n.op));
    for (const op of ['mod', 'floordiv', 'pow', 'lt', 'le', 'eq', 'and', 'or', 'not']) {
      expect(ops.has(op), `缺少算子 ${op}（实际 ${[...ops].join(',')}）`).toBe(true);
    }
  });

  it('求解器 8 拍输出与 Python 语义参考序列一致，C99 通过静态检查', () => {
    const doc = JSON.parse(readFileSync(MODEL_PATH, 'utf8')) as ModelDocument;
    const result = compile(doc.semantic, { cache: false });
    expect(result.ok).toBe(true);
    const plan = result.computePlan!;
    const executable = result.executable!;

    const solver = createEulerSolver(executable, {
      continuousEval: createInterpreter(executable.continuousPlan).eval,
      discreteEval: createInterpreter(plan).eval,
    });
    const actual = solver.run(EXPECTED.length).map((step) => step.outputs.y);
    expect(actual).toHaveLength(EXPECTED.length);
    actual.forEach((value, index) => {
      expect(value, `k=${index}`).toBeCloseTo(EXPECTED[index]!, 12);
    });

    const generated = generateC99(plan, executable);
    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
    expect(generated.code).toContain('floor(');
  });
});

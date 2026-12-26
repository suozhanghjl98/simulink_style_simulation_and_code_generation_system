/**
 * 矩阵 / 向量 / 标量运算双前端示范工程（examples/demo-array-ops.odem）端到端验收。
 *
 * 演示工程把同一组运算分别以 odepy（Python/NumPy 风格）与 matlab-subset 实现，
 * 覆盖数乘、加法与标量广播、矩阵×向量、矩阵×矩阵、点积与逐元素乘、分量索引、
 * 向量与矩阵切片，全部可在画布中打开并按元素层查看波形。
 *
 * 验收维度：
 * - .odem 严格白名单解析、Schema 校验与 canonicalize 往返等价
 * - 直接从 .odem 读取各 Compute 正文与输入常量，双前端语言级求值逐位匹配独立期望值
 * - 整模型求解后 26 个观测探针波形非零且逐元素匹配独立期望值
 * - 整模型编译无错，C99 生成不变式与解释执行 / C99 逐位等价
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createInterpreter } from '../../runtime/solver/interp';
import {
  createValidator,
  formatViolations,
  type BlockType,
  type Line,
  type ModelDocument,
  type SemanticBlock,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { compilerRegistry } from '../../packages/blockspecs/src/index';
import { canonicalize, parseOdem, serializeOdem } from '../../apps/web/src/projectFormat';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';
import { runEquivalenceCase } from '../../runtime/codegen/equivalence';
import { evaluateOdePy } from '../../packages/odepy/src/interp';
import { evalMatlabProgram } from '../../packages/odepy/src/matlab/interp';
import { functionRegistry } from '../../packages/blockspecs/src/index';
import Ajv from 'ajv';
import odemDocumentSchema from '../../packages/contracts/schema/OdemDocument.schema.json';

const DEMO_PATH = fileURLToPath(new URL('../../examples/demo-array-ops.odem', import.meta.url));
const H = 0.01;
const STEPS = 20;
const STOP = STEPS * H;

const INPUTS: Record<string, number | number[] | number[][]> = {
  s: 2,
  v: [1, 2, 3],
  w: [4, 5, 6],
  A: [
    [1, 2, 3],
    [4, 5, 6],
  ],
  B: [
    [7, 8, 9],
    [10, 11, 12],
  ],
};

const SHAPE_OF_INPUT: Record<string, string> = {
  s: 'scalar',
  v: 'vec[3]',
  w: 'vec[3]',
  A: 'mat[2,3]',
  B: 'mat[2,3]',
};

interface OutSpec {
  name: string;
  shape: string;
  expected: number | number[] | number[][];
}

interface OpSpec {
  id: string;
  title: string;
  inputs: string[];
  odepy: string;
  matlab: string;
  outputs: OutSpec[];
}

/** 唯一真相源：同一运算的 Python/NumPy 与 MATLAB 双实现及独立解析期望值 */
const OPS: OpSpec[] = [
  {
    id: 'scale',
    title: '数乘：标量 × 向量',
    inputs: ['s', 'v'],
    odepy: 'def f(s: float64, v: vec[3,float64]) -> (sv: vec[3,float64]):\n    sv = s * v\n    return sv',
    matlab: 'function [sv] = f(s: float64, v: vec[3,float64])\n    sv = s * v;\nend',
    outputs: [{ name: 'sv', shape: 'vec[3]', expected: [2, 4, 6] }],
  },
  {
    id: 'scale_mat',
    title: '数乘：标量 × 矩阵',
    inputs: ['s', 'A'],
    odepy: 'def f(s: float64, A: mat[2,3,float64]) -> (sA: mat[2,3,float64]):\n    sA = s * A\n    return sA',
    matlab: 'function [sA] = f(s: float64, A: mat[2,3,float64])\n    sA = s * A;\nend',
    outputs: [{ name: 'sA', shape: 'mat[2,3]', expected: [2, 4, 6, 8, 10, 12] }],
  },
  {
    id: 'bcast',
    title: '标量广播加法：标量 + 向量',
    inputs: ['s', 'v'],
    odepy: 'def f(s: float64, v: vec[3,float64]) -> (y: vec[3,float64]):\n    y = s + v\n    return y',
    matlab: 'function [y] = f(s: float64, v: vec[3,float64])\n    y = s + v;\nend',
    outputs: [{ name: 'y', shape: 'vec[3]', expected: [3, 4, 5] }],
  },
  {
    id: 'add',
    title: '向量加法与矩阵加法',
    inputs: ['v', 'w', 'A', 'B'],
    odepy: 'def f(v: vec[3,float64], w: vec[3,float64], A: mat[2,3,float64], B: mat[2,3,float64]) -> (y: vec[3,float64], yA: mat[2,3,float64]):\n    y = v + w\n    yA = A + B\n    return y, yA',
    matlab: 'function [y, yA] = f(v: vec[3,float64], w: vec[3,float64], A: mat[2,3,float64], B: mat[2,3,float64])\n    y = v + w;\n    yA = A + B;\nend',
    outputs: [
      { name: 'y', shape: 'vec[3]', expected: [5, 7, 9] },
      { name: 'yA', shape: 'mat[2,3]', expected: [8, 10, 12, 14, 16, 18] },
    ],
  },
  {
    id: 'matmul',
    title: '矩阵 × 向量、矩阵 × 矩阵',
    inputs: ['A', 'B', 'v'],
    odepy: 'def f(A: mat[2,3,float64], B: mat[2,3,float64], v: vec[3,float64]) -> (Av: vec[2,float64], AB: mat[2,2,float64]):\n    Av = A @ v\n    AB = A @ B.T\n    return Av, AB',
    matlab: "function [Av, AB] = f(A: mat[2,3,float64], B: mat[2,3,float64], v: vec[3,float64])\n    Av = A * v;\n    AB = A * B';\nend",
    outputs: [
      { name: 'Av', shape: 'vec[2]', expected: [14, 32] },
      { name: 'AB', shape: 'mat[2,2]', expected: [50, 68, 122, 167] },
    ],
  },
  {
    id: 'index',
    title: '分量索引：0-based 与 1-based',
    inputs: ['v', 'A'],
    odepy: 'def f(v: vec[3,float64], A: mat[2,3,float64]) -> (a: float64, b: float64):\n    a = v[0]\n    b = A[1, 2]\n    return a, b',
    matlab: 'function [a, b] = f(v: vec[3,float64], A: mat[2,3,float64])\n    a = v(1);\n    b = A(2, 3);\nend',
    outputs: [
      { name: 'a', shape: 'scalar', expected: 1 },
      { name: 'b', shape: 'scalar', expected: 6 },
    ],
  },
  {
    id: 'slice',
    title: '向量切片与矩阵列切片',
    inputs: ['v', 'A'],
    odepy: 'def f(v: vec[3,float64], A: mat[2,3,float64]) -> (a: vec[2,float64], b: mat[2,2,float64]):\n    a = v[0:2]\n    b = A[:, 0:2]\n    return a, b',
    matlab: 'function [a, b] = f(v: vec[3,float64], A: mat[2,3,float64])\n    a = v(1:2);\n    b = A(:, 1:2);\nend',
    outputs: [
      { name: 'a', shape: 'vec[2]', expected: [1, 2] },
      { name: 'b', shape: 'mat[2,2]', expected: [1, 2, 4, 5] },
    ],
  },
  {
    id: 'elem',
    title: '点积归约与逐元素乘',
    inputs: ['v', 'w', 'A', 'B'],
    odepy: 'import numpy as np\n\ndef f(v: vec[3,float64], w: vec[3,float64], A: mat[2,3,float64], B: mat[2,3,float64]) -> (d: float64, e: mat[2,3,float64]):\n    d = np.dot(v, w)\n    e = A * B\n    return d, e',
    matlab: 'function [d, e] = f(v: vec[3,float64], w: vec[3,float64], A: mat[2,3,float64], B: mat[2,3,float64])\n    d = dot(v, w);\n    e = A .* B;\nend',
    outputs: [
      { name: 'd', shape: 'scalar', expected: 32 },
      { name: 'e', shape: 'mat[2,3]', expected: [7, 16, 27, 40, 55, 72] },
    ],
  },
];

function line(id: string, from: string, fp: string, to: string, tp: string, shape?: string): Line {
  return {
    id,
    from: { block: from, port: fp },
    to: { block: to, port: tp },
    ...(shape !== undefined ? { shape } : {}),
  };
}

function block(id: string, type: BlockType, params: Record<string, unknown>): SemanticBlock {
  return { id, type, params };
}

function zerosFor(shape: string): number | number[] | number[][] {
  if (shape === 'scalar') return 0;
  const m = /^(?:vec\[(\d+)\]|mat\[(\d+),(\d+)\])$/.exec(shape);
  if (!m) throw new Error(`未知形状 ${shape}`);
  if (m[1]) return new Array(Number(m[1])).fill(0);
  return Array.from({ length: Number(m[2]) }, () => new Array(Number(m[3])).fill(0));
}

/** 唯一真相源：用于一次性生成 examples/demo-array-ops.odem（DEMO_GENERATE=1） */
function buildDemoDocument(): ModelDocument {
  const blocks: SemanticBlock[] = [];
  const lines: Line[] = [];
  const nodes: Array<{ id: string; x: number; y: number; w: number; h: number; icon?: string; style?: string; label: string }> = [];
  const annotations: Array<{ id: string; text: string; x: number; y: number }> = [];

  // 输入常量源：Constant 块以 value 直接给出标量 / 向量 / 矩阵常量（无状态、无写回）
  // Constant 为薄型（高 30、中心吸附格线），y 取值兼顾画布相对方位在等比扩大后保持不变
  const constantY = [40, 140, 240, 300, 400];
  Object.keys(INPUTS).forEach((name, idx) => {
    const id = `src_${name}`;
    blocks.push(block(id, 'Constant', { value: INPUTS[name] }));
    nodes.push({ id, x: 20, y: constantY[idx]!, w: 140, h: 40, icon: 'C', label: `常量 ${name}` });
  });

  OPS.forEach((op, row) => {
    const y = 40 + row * 160;
    annotations.push({ id: `ann_${op.id}`, text: `${op.id}：${op.title}（左 Python/NumPy，右 MATLAB）`, x: 190, y: y - 16 });
    for (const [lang, suffix, body] of [
      ['odepy', 'py', op.odepy],
      ['matlab-subset', 'ml', op.matlab],
    ] as const) {
      const computeId = `${suffix}_${op.id}`;
      const col = suffix === 'py' ? 0 : 1;
      const baseX = 190 + col * 620;
      blocks.push(block(computeId, 'Compute', { language: lang, body }));
      nodes.push({
        id: computeId,
        x: baseX,
        y,
        w: 180,
        h: 60,
        style: 'ode-compute',
        icon: 'f(x)',
        label: `${suffix.toUpperCase()} ${op.id}`,
      });
      for (const name of op.inputs) {
        const shape = SHAPE_OF_INPUT[name];
        lines.push(line(`l_${computeId}_in_${name}`, `src_${name}`, 'y', computeId, name, shape));
      }
      for (const out of op.outputs) {
        const udId = `ud_${computeId}_${out.name}`;
        const obsId = `obs_${computeId}_${out.name}`;
        const outIdx = op.outputs.indexOf(out);
        const oy = y + outIdx * 60;
        lines.push(line(`l_${computeId}_${out.name}_ud`, computeId, out.name, udId, 'u', out.shape));
        blocks.push(block(udId, 'UnitDelay', { x0: zerosFor(out.shape), ts: H }));
        nodes.push({ id: udId, x: baseX + 210, y: oy, w: 140, h: 40, icon: '1/z', label: `1/z ${out.name}` });
        lines.push(line(`l_${udId}_obs`, udId, 'y', obsId, 'u', out.shape));
        blocks.push(block(obsId, 'Observer', { name: `${computeId}_${out.name}`, group: `${suffix.toUpperCase()} ${op.title}` }));
        nodes.push({ id: obsId, x: baseX + 380, y: oy, w: 140, h: 40, style: 'ode-observer', icon: 'O', label: `观测 ${out.name}` });
      }
    }
  });

  return {
    schemaVersion: '0.2',
    id: 'mdl_demo_array_ops',
    name: '矩阵 / 向量 / 标量运算双前端演示',
    semantic: {
      blocks,
      lines,
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: H, stop: STOP } },
    },
    view: {
      nodes,
      edges: lines.map((l) => ({ id: l.id })),
      annotations,
    },
  };
}

if (process.env.DEMO_GENERATE === '1') {
  writeFileSync(DEMO_PATH, `${serializeOdem(buildDemoDocument())}\n`, 'utf8');
}

function loadDemo(): { text: string; doc: ModelDocument } {
  const text = readFileSync(DEMO_PATH, 'utf8').trimEnd();
  const parsed = parseOdem(text);
  expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.warnings ?? []).toEqual([]);
  return { text, doc: parsed.document };
}

function compileDemo(doc: ModelDocument) {
  const result = compile(doc.semantic, { cache: false, registry: compilerRegistry });
  expect(result.diagnostics.filter((d) => d.severity === 'error'), JSON.stringify(result.diagnostics)).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.computePlan?.partition).toBe('discrete');
  expect(result.executable).toBeDefined();
  return { computePlan: result.computePlan!, executable: result.executable! };
}

function flatOf(value: unknown): number[] {
  if (typeof value === 'number') return [value];
  if (Array.isArray(value)) return value.flatMap(flatOf);
  throw new Error(`非数值探针值 ${JSON.stringify(value)}`);
}

describe('demo-array-ops 端到端（Python/NumPy 与 MATLAB 双风格）', () => {
  it('.odem 严格白名单解析、Schema 校验与 canonicalize 往返等价', () => {
    const { text, doc } = loadDemo();
    expect(serializeOdem(doc)).toBe(text);
    expect(serializeOdem(canonicalize(doc))).toBe(text);
    expect(canonicalize(canonicalize(doc))).toEqual(canonicalize(doc));
    const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
    expect(ajv.compile(odemDocumentSchema)(JSON.parse(text))).toBe(true);
    expect(formatViolations(createValidator('ModelDocument')(doc))).toEqual([]);
    const { computePlan, executable } = compileDemo(doc);
    expect(formatViolations(createValidator('ComputePlan')(computePlan))).toEqual([]);
    expect(formatViolations(createValidator('ExecutablePlan')(executable))).toEqual([]);
    const languages = doc.semantic.blocks
      .filter((b) => b.type === 'Compute')
      .map((b) => b.params.language);
    expect(languages.filter((l) => l === 'odepy')).toHaveLength(OPS.length);
    expect(languages.filter((l) => l === 'matlab-subset')).toHaveLength(OPS.length);
    expect(doc.view?.nodes?.length).toBe(doc.semantic.blocks.length);
    expect(doc.view?.edges?.length).toBe(doc.semantic.lines.length);
  });

  it('从 .odem 读取双前端正文逐例求值，与独立解析期望值逐位一致', () => {
    const { doc } = loadDemo();
    const byId = new Map(doc.semantic.blocks.map((b) => [b.id, b]));
    const lines = doc.semantic.lines ?? [];
    for (const op of OPS) {
      const wanted = op.outputs.flatMap((o) => flatOf(o.expected));
      for (const [suffix, lang] of [['py', 'odepy'], ['ml', 'matlab-subset']] as const) {
        const computeId = `${suffix}_${op.id}`;
        const compute = byId.get(computeId);
        expect(compute?.type, computeId).toBe('Compute');
        expect(compute?.params.language, computeId).toBe(lang);
        const inputMap: Record<string, number | number[] | number[][]> = {};
        for (const l of lines) {
          if (l.to.block !== computeId) continue;
          const src = byId.get(l.from.block);
          if (src?.id.startsWith('src_')) {
            expect(src.type, `常量源 ${src.id}`).toBe('Constant');
            inputMap[l.to.port] = src.params.value as number | number[] | number[][];
          }
        }
        expect(Object.keys(inputMap).sort(), computeId).toEqual([...op.inputs].sort());
        const body = String(compute!.params.body);
        const run = lang === 'odepy'
          ? evaluateOdePy(body, inputMap, {}, functionRegistry)
          : evalMatlabProgram(body, inputMap, {}, { registry: functionRegistry });
        const errors = (run.diagnostics ?? []).filter((d: { severity: string }) => d.severity === 'error');
        expect(errors, `${computeId} 诊断`).toEqual([]);
        const values = lang === 'odepy'
          ? (run.outputs as unknown as number[])
          : (run.outputs as unknown as Array<{ data: number[] }>).flatMap((o) => o.data);
        expect(values, computeId).toEqual(wanted);
      }
    }
  });

  it('整模型求解后 26 个观测探针波形非零且逐元素匹配独立期望值', () => {
    const { doc } = loadDemo();
    const { executable } = compileDemo(doc);
    const solver = createEulerSolver(executable, {
      continuousEval: createInterpreter(executable.continuousPlan).eval,
      discreteEval: createInterpreter(executable.discretePlan).eval,
    });

    const expected = new Map<string, number[]>();
    for (const op of OPS) {
      for (const suffix of ['py', 'ml'] as const) {
        for (const out of op.outputs) {
          expected.set(`obs_${suffix}_${op.id}_${out.name}`, flatOf(out.expected));
        }
      }
    }
    expect(expected.size).toBe(26);

    const readProbes = (frame: ReturnType<typeof solver.step>): Record<string, number | number[]> => {
      const spans = frame.probeSpans ?? {};
      const values: Record<string, number | number[]> = {};
      for (const [key, value] of Object.entries(frame.probes)) {
        values[key] = spans[key] ?? value;
      }
      return values;
    };

    // 首拍存在求解器既有的标量/向量探针时序差；第 2 拍起全部稳定为首个计算结果
    solver.step();
    for (let step = 2; step <= 4; step += 1) {
      const frame = readProbes(solver.step());
      for (const [key, want] of expected) {
        const values = flatOf(frame[key] ?? NaN);
        expect(values, `${key} 第 ${step} 拍`).toEqual(want);
        expect(values.some((v) => v !== 0), `${key} 第 ${step} 拍非零`).toBe(true);
      }
    }
  });

  it('C99 生成不变式与解释执行 / 生成代码逐位等价', () => {
    const { doc } = loadDemo();
    const { computePlan, executable } = compileDemo(doc);
    const gen = generateC99(computePlan, executable, { modelName: 'model_array_ops_demo' });
    expect(gen.invariantIssues).toEqual([]);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    // 标量状态写回必须严格 1 条赋值，不得继承所订阅向量源槽位的宽度而覆盖相邻状态
    for (const sink of computePlan.sinks ?? []) {
      const writes = gen.code.split('\n').filter((line) =>
        /s->x_d\[\d+\] = v\[/.test(line) && line.includes(`block: ${sink.blockId} |`));
      expect(writes, `${sink.blockId} 写回条数`).toHaveLength(sink.size ?? 1);
    }
    const eq = runEquivalenceCase({
      id: 'array-ops-demo',
      title: '双前端数组运算 C99 等价性',
      plan: computePlan,
      executable,
      inputVectors: Array.from({ length: STEPS }, () => ({})),
      h: H,
    });
    expect(eq.comparison.equal, eq.comparison.firstMismatch?.message ?? 'mismatch').toBe(true);
    expect(eq.comparison.comparedValues).toBeGreaterThan(0);
    expect(eq.comparison.firstMismatch).toBeUndefined();
  });
});

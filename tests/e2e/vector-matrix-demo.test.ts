/**
 * 向量 / 矩阵原生能力演示项目（examples/demo-vector-matrix.odem）端到端验收。
 *
 * 覆盖 V01–V06、V12、V13、V17、V23：
 * - V01 vec[3] UnitDelay 环形反馈（逐元素移一位，与标量环形同构）
 * - V02 vec[2] 多速率 ZOH 锁存（ts=0.02，区间内 2 元素恒定）
 * - V03 Integrator vec[3] 三个独立连续状态（x0=[0,1,2]）
 * - V04 mat[2,2] UnitDelay 行主序整段写回（x0=[[1,0],[0,1]]）
 * - V05 Constant 数组 value=[1,2,3] 接 vec[3] 状态块，不占状态槽位
 * - V06 离散分区生成 C99 并逐元素 IEEE-754 位模式比对
 * - V12 向量探针展平为 name[0]…name[N-1] 曲线
 * - V13 .odem 解析 / canonicalize 往返等价
 * - V17 归一化等价类连线（scalar≡vec[1]≡mat[1,1]、vec[3]≡mat[3,1]）
 * - V23 定长 JSON 数组字面量参数与 parameters 中 vec/mat 自由符号
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createValidator,
  formatViolations,
  type BlockType,
  type ComputePlan,
  type Line,
  type ModelDocument,
  type SemanticBlock,
} from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { compilerRegistry } from '../../packages/blockspecs/src/index';
import { canonicalize, parseOdem, serializeOdem } from '../../apps/web/src/projectFormat';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createFrameBuffer, type FrameSignalDef } from '../../runtime/solver/frame';
import { createSolverRuntimeCore } from '../../runtime/solver/stdio';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';
import { runEquivalenceCase } from '../../runtime/codegen/equivalence';
import Ajv from 'ajv';
import odemDocumentSchema from '../../packages/contracts/schema/OdemDocument.schema.json';

const DEMO_PATH = fileURLToPath(new URL('../../examples/demo-vector-matrix.odem', import.meta.url));
const H = 0.01;
const STEPS = 20;
const STOP = STEPS * H;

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

/** 唯一真相源：用于一次性生成 examples/demo-vector-matrix.odem（DEMO_GENERATE=1） */
function buildDemoDocument(): ModelDocument {
  const iconOf: Record<string, { style?: string; icon: string }> = {
    Constant: { icon: 'C' },
    UnitDelay: { icon: '1/z' },
    ZOH: { style: 'ode-zoh', icon: 'ZOH' },
    Integrator: { style: 'ode-integrator', icon: '1/s' },
    Observer: { style: 'ode-observer', icon: 'O' },
  };
  const nodes: Array<[string, number, number, string]> = [
    // 行 0：V01 vec[3] 环形反馈
    ['ud_ring_a', 20, 40, 'V01 环形 1/z A vec[3] x0=[1,2,3]'],
    ['ud_ring_b', 210, 40, 'V01 环形 1/z B vec[3]'],
    ['ud_ring_c', 400, 40, 'V01 环形 1/z C vec[3]'],
    ['obs_ring_a', 590, 40, '观测 ring_a vec[3]'],
    ['obs_ring_b', 780, 40, '观测 ring_b vec[3]'],
    ['obs_ring_c', 970, 40, '观测 ring_c vec[3]'],
    // 行 1：V02 vec[2] 多速率 ZOH
    ['ud_v2_a', 20, 160, 'V02 vec[2] 环 A'],
    ['ud_v2_b', 210, 160, 'V02 vec[2] 环 B'],
    ['ud_v2_c', 400, 160, 'V02 vec[2] 环 C'],
    ['zoh_v2', 590, 160, 'V02 多速率 ZOH ts=0.02'],
    ['obs_zoh_v2', 780, 160, '观测 zoh vec[2]'],
    ['obs_v2_a', 970, 160, '观测 v2_a vec[2]'],
    // 行 2：V04 mat[2,2] 整段写回
    ['ud_mat_a', 20, 280, 'V04 矩阵 1/z A mat[2,2] x0=I'],
    ['ud_mat_b', 210, 280, 'V04 矩阵 1/z B mat[2,2]'],
    ['obs_mat_a', 400, 280, '观测 mat_a mat[2,2]'],
    ['obs_mat_b', 590, 280, '观测 mat_b mat[2,2]'],
    // 行 3：V05 Constant 数组接 vec[3] 状态块
    ['c_v3', 20, 400, 'V05 常量数组 [1,2,3]'],
    ['ud_const', 210, 400, 'V05 vec[3] 状态块'],
    ['obs_const', 400, 400, '观测 const vec[3]'],
    // 行 4：V03 Integrator vec[3] 连续状态
    ['c_dx', 20, 520, 'V03 dx/dt = [1,2,3]'],
    ['int_v3', 210, 520, 'V03 积分器 vec[3] x0=[0,1,2]'],
    ['obs_int', 400, 520, '观测 int vec[3]'],
    // 行 5：V17 归一化等价类
    ['c_s', 20, 640, 'V17 标量常量 0.5'],
    ['ud_s', 210, 640, 'V17 标量状态块'],
    ['obs_s', 400, 640, '观测标量等价类'],
  ];
  const blocks: SemanticBlock[] = [
    // V01：vec[3] 环形反馈，3 级 UnitDelay 首尾相接
    block('ud_ring_a', 'UnitDelay', { x0: [1, 2, 3], ts: H }),
    block('ud_ring_b', 'UnitDelay', { x0: [4, 5, 6], ts: H }),
    block('ud_ring_c', 'UnitDelay', { x0: [7, 8, 9], ts: H }),
    // V02：vec[2] 多速率 ZOH 锁存
    block('ud_v2_a', 'UnitDelay', { x0: [1, 2], ts: H }),
    block('ud_v2_b', 'UnitDelay', { x0: [3, 4], ts: H }),
    block('ud_v2_c', 'UnitDelay', { x0: [5, 6], ts: H }),
    block('zoh_v2', 'ZOH', { ts: 0.02 }),
    // V04：mat[2,2] 行主序整段写回
    block('ud_mat_a', 'UnitDelay', { x0: [[1, 0], [0, 1]], ts: H }),
    block('ud_mat_b', 'UnitDelay', { x0: [[2, 0], [0, 3]], ts: H }),
    // V05：Constant 数组接 vec[3] 状态块
    block('c_v3', 'Constant', { value: [1, 2, 3] }),
    block('ud_const', 'UnitDelay', { x0: [0, 0, 0], ts: H }),
    // V03：Integrator vec[3] 连续状态
    block('c_dx', 'Constant', { value: [1, 2, 3] }),
    block('int_v3', 'Integrator', { x0: [0, 1, 2] }),
    // V17：scalar ≡ vec[1] ≡ mat[1,1]
    block('c_s', 'Constant', { value: 0.5 }),
    block('ud_s', 'UnitDelay', { x0: 0.7, ts: H }),
    // 观测器
    ...([
      ['obs_ring_a', 'ring_a vec[3]', 'V01 环形 vec[3]'],
      ['obs_ring_b', 'ring_b vec[3]', 'V01 环形 vec[3]'],
      ['obs_ring_c', 'ring_c vec[3]', 'V01 环形 vec[3]'],
      ['obs_zoh_v2', 'zoh vec[2]', 'V02 多速率 ZOH'],
      ['obs_v2_a', 'v2_a vec[2]', 'V02 多速率 ZOH'],
      ['obs_mat_a', 'mat_a mat[2,2]', 'V04 矩阵整段写回'],
      ['obs_mat_b', 'mat_b mat[2,2]', 'V04 矩阵整段写回'],
      ['obs_const', 'const vec[3]', 'V05 常量数组'],
      ['obs_int', 'int vec[3]', 'V03 连续积分'],
      ['obs_s', 'scalar eq', 'V17 等价类'],
    ] as const).map(([id, name, group]) => block(id, 'Observer', { name, group })),
  ];
  const lines: Line[] = [
    // V01：vec[3] ≡ mat[3,1] 归一化等价直连（V17）
    line('l_ring_ab', 'ud_ring_a', 'y', 'ud_ring_b', 'u', 'vec[3]'),
    line('l_ring_bc', 'ud_ring_b', 'y', 'ud_ring_c', 'u', 'mat[3,1]'),
    line('l_ring_ca', 'ud_ring_c', 'y', 'ud_ring_a', 'u', 'vec[3]'),
    line('l_ring_obs_a', 'ud_ring_a', 'y', 'obs_ring_a', 'u', 'vec[3]'),
    line('l_ring_obs_b', 'ud_ring_b', 'y', 'obs_ring_b', 'u', 'vec[3]'),
    line('l_ring_obs_c', 'ud_ring_c', 'y', 'obs_ring_c', 'u', 'vec[3]'),
    // V02
    line('l_v2_ab', 'ud_v2_a', 'y', 'ud_v2_b', 'u', 'vec[2]'),
    line('l_v2_bc', 'ud_v2_b', 'y', 'ud_v2_c', 'u', 'vec[2]'),
    line('l_v2_ca', 'ud_v2_c', 'y', 'ud_v2_a', 'u', 'vec[2]'),
    line('l_v2_zoh', 'ud_v2_a', 'y', 'zoh_v2', 'u', 'vec[2]'),
    line('l_zoh_obs', 'zoh_v2', 'y', 'obs_zoh_v2', 'u', 'vec[2]'),
    line('l_v2_obs_a', 'ud_v2_a', 'y', 'obs_v2_a', 'u', 'vec[2]'),
    // V04
    line('l_mat_ab', 'ud_mat_a', 'y', 'ud_mat_b', 'u', 'mat[2,2]'),
    line('l_mat_ba', 'ud_mat_b', 'y', 'ud_mat_a', 'u', 'mat[2,2]'),
    line('l_mat_obs_a', 'ud_mat_a', 'y', 'obs_mat_a', 'u', 'mat[2,2]'),
    line('l_mat_obs_b', 'ud_mat_b', 'y', 'obs_mat_b', 'u', 'mat[2,2]'),
    // V05
    line('l_const_ud', 'c_v3', 'y', 'ud_const', 'u', 'vec[3]'),
    line('l_const_obs', 'ud_const', 'y', 'obs_const', 'u', 'vec[3]'),
    // V03
    line('l_dx', 'c_dx', 'y', 'int_v3', 'dx/dt', 'vec[3]'),
    line('l_int_obs', 'int_v3', 'x', 'obs_int', 'u', 'vec[3]'),
    // V17：scalar ≡ vec[1] ≡ mat[1,1]
    line('l_s_ud', 'c_s', 'y', 'ud_s', 'u', 'vec[1]'),
    line('l_s_obs', 'ud_s', 'y', 'obs_s', 'u', 'mat[1,1]'),
  ];
  return {
    schemaVersion: '0.2',
    id: 'mdl_demo_vector_matrix',
    name: '向量与矩阵原生能力演示',
    semantic: {
      blocks,
      lines,
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: H, stop: STOP } },
      parameters: {
        k_gain: { value: 1, type: 'float64', shape: 'scalar' },
        vec_base: { value: [1, 2, 3], type: 'float64', shape: 'vec[3]' },
        mat_eye: { value: [[1, 0], [0, 1]], type: 'float64', shape: 'mat[2,2]' },
      },
    },
    view: {
      nodes: nodes.map(([id, x, y, label]) => ({
        id,
        x,
        y,
        w: 140,
        h: 40,
        ...iconOf[blocks.find((b) => b.id === id)!.type],
        label,
      })),
      edges: lines.map((l) => ({ id: l.id })),
      annotations: [
        { id: 'ann_v01', text: 'V01 vec[3] 环形反馈；每拍各分量沿环移一位', x: 20, y: 16 },
        { id: 'ann_v02', text: 'V02 vec[2] 多速率 ZOH（ts=0.02），区间内两元素恒定', x: 20, y: 136 },
        { id: 'ann_v04', text: 'V04 mat[2,2] 行主序整段写回', x: 20, y: 256 },
        { id: 'ann_v05', text: 'V05 Constant 数组常量内联，不占状态槽位', x: 20, y: 376 },
        { id: 'ann_v03', text: 'V03 Integrator vec[3]，三个独立连续状态', x: 20, y: 496 },
        { id: 'ann_v17', text: 'V17 scalar ≡ vec[1] ≡ mat[1,1]、vec[3] ≡ mat[3,1] 归一化等价类', x: 20, y: 616 },
      ],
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
  return { computePlan: result.computePlan as ComputePlan, executable: result.executable! };
}

function solverOf(executable: ReturnType<typeof compileDemo>['executable']) {
  // 与 runtime/solver/stdio.ts:continuousDerivativeSlots 同口径：连续分区唯一非状态常量源即 dx/dt
  const candidates = executable.continuousPlan.sources.filter(
    (s) => s.period === 'continuous' && s.kind !== 'integrator-state' && s.kind !== 'zoh-latch',
  );
  const derivativeSlots: Record<string, number> = {};
  if (candidates.length === 1) {
    for (const entry of executable.stateLayout.continuous) derivativeSlots[entry.id] = candidates[0].slot;
  }
  return createEulerSolver(executable, {
    continuousEval: createInterpreter(executable.continuousPlan).eval,
    discreteEval: createInterpreter(executable.discretePlan).eval,
    ...(Object.keys(derivativeSlots).length > 0 ? { derivativeSlots } : {}),
  });
}

describe('demo-vector-matrix 端到端（V01–V06 / V12 / V13 / V17 / V23）', () => {
  it('V13 + V23：.odem 严格白名单解析、Schema 校验与 canonicalize 往返等价', () => {
    const { text, doc } = loadDemo();
    expect(serializeOdem(doc)).toBe(text);
    expect(serializeOdem(canonicalize(doc))).toBe(text);
    expect(canonicalize(canonicalize(doc))).toEqual(canonicalize(doc));
    const ajv = new Ajv({ allErrors: true, strict: false, validateSchema: false });
    const odemValidator = ajv.compile(odemDocumentSchema);
    expect(odemValidator(JSON.parse(text))).toBe(true);
    const modelValidator = createValidator('ModelDocument');
    expect(formatViolations(modelValidator(doc))).toEqual([]);
    const planValidator = createValidator('ComputePlan');
    const execValidator = createValidator('ExecutablePlan');
    const { computePlan, executable } = compileDemo(doc);
    expect(formatViolations(planValidator(computePlan))).toEqual([]);
    expect(formatViolations(execValidator(executable))).toEqual([]);
    // V23：数组字面量参数与 parameters 中 vec/mat 自由符号
    expect(doc.semantic.parameters?.vec_base).toMatchObject({ value: [1, 2, 3], shape: 'vec[3]' });
    expect(doc.semantic.parameters?.mat_eye).toMatchObject({ value: [[1, 0], [0, 1]], shape: 'mat[2,2]' });
    expect(doc.semantic.blocks.find((b) => b.id === 'ud_ring_a')?.params.x0).toEqual([1, 2, 3]);
    expect(doc.semantic.blocks.find((b) => b.id === 'ud_mat_a')?.params.x0).toEqual([[1, 0], [0, 1]]);
    expect(doc.semantic.blocks.find((b) => b.id === 'c_v3')?.params.value).toEqual([1, 2, 3]);
  });

  it('V17：归一化等价类连线显式 shape 标注', () => {
    const { doc } = loadDemo();
    const byId = new Map(doc.semantic.lines.map((l) => [l.id, l]));
    expect(byId.get('l_ring_bc')?.shape).toBe('mat[3,1]');
    expect(byId.get('l_ring_ab')?.shape).toBe('vec[3]');
    expect(byId.get('l_s_ud')?.shape).toBe('vec[1]');
    expect(byId.get('l_s_obs')?.shape).toBe('mat[1,1]');
    expect(doc.view?.nodes?.length).toBe(doc.semantic.blocks.length);
    expect(doc.view?.edges?.length).toBe(doc.semantic.lines.length);
  });

  it('V01/V02/V04/V05：解释执行逐元素验证环形移位、矩阵行主序、ZOH 锁存与常量内联', () => {
    const { doc } = loadDemo();
    const { computePlan, executable } = compileDemo(doc);
    const steps = solverOf(executable).run(STEPS);
    expect(steps).toHaveLength(STEPS);

    // V01：3 级 vec[3] 环形反馈，每个分量沿环逐拍移一位（与标量环形逐元素同构）
    const ringInit = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ];
    for (let k = 0; k < STEPS; k += 1) {
      const shift = k % 3;
      const spans = steps[k].probeSpans!;
      expect(spans.obs_ring_a).toEqual(ringInit[(2 - shift + 3) % 3]);
      expect(spans.obs_ring_b).toEqual(ringInit[(3 - shift + 3) % 3]);
      expect(spans.obs_ring_c).toEqual(ringInit[(4 - shift + 3) % 3]);
    }

    // V02：vec[2] 多速率 ZOH，ts=0.02（每 2 步锁存一次），区间内两元素恒定
    const v2Init = [
      [1, 2],
      [3, 4],
      [5, 6],
    ];
    for (let k = 0; k < STEPS; k += 1) {
      const spans = steps[k].probeSpans!;
      const latchTick = Math.floor(k / 2); // ZOH ts=0.02，每 2 个 h=0.01 拍锁存一次
      // 环形状态每拍逆序移位，偶数拍序号为 (2 - 2*latchTick) mod 3 ≡ (2 + latchTick) mod 3
      const ringAtLatch = (2 + latchTick) % 3;
      expect(spans.obs_zoh_v2).toEqual(v2Init[ringAtLatch]);
      expect(spans.obs_v2_a).toEqual(v2Init[(2 - (k % 3) + 3) % 3]);
    }

    // V04：mat[2,2] 行主序整段写回，无跨元素穿透
    const matA = [1, 0, 0, 1];
    const matB = [2, 0, 0, 3];
    for (let k = 0; k < STEPS; k += 1) {
      const spans = steps[k].probeSpans!;
      expect(spans.obs_mat_a).toEqual(k % 2 === 0 ? matB : matA);
      expect(spans.obs_mat_b).toEqual(k % 2 === 0 ? matA : matB);
    }

    // V05：Constant 数组 [1,2,3] 接 vec[3] 状态块，拍末整段写回后恒为 [1,2,3]
    for (let k = 0; k < STEPS; k += 1) {
      expect(steps[k].probeSpans?.obs_const).toEqual([1, 2, 3]);
    }
    const udConst = executable.stateLayout.discrete.find((e) => e.blockId === 'ud_const');
    expect(udConst).toMatchObject({ size: 3, shape: 'vec[3]' });
    expect(computePlan.sources.some((s) => s.kind === 'constant' && s.slot >= 0 && s.size === 3)).toBe(true);

    // V17：scalar ≡ vec[1] ≡ mat[1,1]，零数据变换
    expect(steps[0].probes.obs_s).toBe(0.5);
    expect(steps[1].probes.obs_s).toBe(0.5);
  });

  it('V03：Integrator vec[3] 三个独立连续状态解析解匹配', () => {
    const { doc } = loadDemo();
    const { executable } = compileDemo(doc);
    const intEntry = executable.stateLayout.continuous.find((e) => e.blockId === 'int_v3');
    expect(intEntry).toMatchObject({ size: 3, shape: 'vec[3]' });
    const steps = solverOf(executable).run(STEPS);
    for (let k = 0; k < STEPS; k += 1) {
      // 连续探针在每步积分前采样：第 k 步对应 t = k*h 的解析解
      const t = k * H;
      expect(steps[k].probeSpans?.obs_int?.[0]).toBeCloseTo(0 + 1 * t, 12);
      expect(steps[k].probeSpans?.obs_int?.[1]).toBeCloseTo(1 + 2 * t, 12);
      expect(steps[k].probeSpans?.obs_int?.[2]).toBeCloseTo(2 + 3 * t, 12);
    }
  });

  it('V12：向量探针按行主序展平为 name[0]…name[N-1]', async () => {
    const { doc } = loadDemo();
    const { computePlan, executable } = compileDemo(doc);
    const core = createSolverRuntimeCore({ pixelWidth: 64, maxPoints: 256 });
    const handle = await core.create(executable, { type: 'fixed-step-euler', h: H, stop: STOP });
    try {
      core.init(handle);
      const frame = core.advance(handle, { n_steps: STEPS });
      const ids = frame.signals.map((s) => s.id);
      for (let k = 0; k < 3; k += 1) {
        expect(ids).toContain(`obs_ring_a[${k}]`);
        expect(ids).toContain(`obs_int[${k}]`);
      }
      for (let k = 0; k < 4; k += 1) expect(ids).toContain(`obs_mat_a[${k}]`);
      for (let k = 0; k < 2; k += 1) expect(ids).toContain(`obs_zoh_v2[${k}]`);
      expect(ids).toContain('obs_s'); // 标量探针保持原名
    } finally {
      core.close(handle);
    }
    // FrameBuffer 独立验证展平信号定义与 push 分量取值
    const defs: FrameSignalDef[] = Object.entries(computePlan.slotShapes ?? {}).map(([slot, shape]) => ({
      id: `probe_${slot}`,
      shape,
    }));
    const vec3Def = defs.find((d) => d.shape === 'vec[3]');
    const mat4Def = defs.find((d) => d.shape === 'mat[2,2]');
    expect(vec3Def).toBeDefined();
    expect(mat4Def).toBeDefined();
    const buffer = createFrameBuffer({ signals: defs, pixelWidth: 32, maxPoints: 64 });
    buffer.push(0.01, { [vec3Def!.id]: [1, 2, 3], [mat4Def!.id]: [1, 0, 0, 1] });
    const emitted = buffer.emit('running');
    expect(emitted.signals.map((s) => s.id)).toContain(`${vec3Def!.id}[2]`);
    expect(emitted.signals.find((s) => s.id === `${vec3Def!.id}[1]`)?.min?.[0]).toBe(2);
  });

  it('V06：离散分区生成 C99 且与解释执行逐元素 IEEE-754 位模式一致', () => {
    const { doc } = loadDemo();
    const { computePlan, executable } = compileDemo(doc);
    const gen = generateC99(computePlan, executable, { modelName: 'model_vector_matrix_demo' });
    expect(gen.invariantIssues).toEqual([]);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    expect(gen.report.entryPoints).toContain('model_step');
    expect(gen.code).toContain(`real_t x_d[${executable.stateLayout.discrete.reduce((s, e) => s + (e.size ?? 1), 0)}];`);
    expect(gen.code).toContain(`real_t zoh[${Math.max(1, executable.stateLayout.zoh.reduce((s, e) => s + (e.size ?? 1), 0))}];`);

    const eq = runEquivalenceCase({
      id: 'vector-matrix-demo',
      title: '向量与矩阵演示离散分区 C99 等价性',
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

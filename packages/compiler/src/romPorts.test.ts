/**
 * P2 Compute 数组 ROM 与向量端口端到端闭环（V07 / V09 / V14）。
 *
 * V07：odepy vec[3] 函数体展开为 u__0..u__2 / y__0..y__2，编译后绑定到单个
 *      vec[3] 输入源跨度与 vec[3] 输出跨度（2×3 槽位），并可生成合规 C99。
 * V09：ComputePlan.romConstants 经固定源与 slotShapes 进入 static const ModelParams，
 *      不新增文件作用域静态数组（I7）。
 * V14：标量路径不出现 romConstants / slotShapes / 合成输出节点，哈希口径不变。
 */
import { describe, expect, it } from 'vitest';
import type { ComputePlan, Elaborated, Semantic } from '@ode/contracts';
import { validateComputePlan } from '@ode/contracts';
import { compilerRegistry } from '../../blockspecs/src/index';
import { computePortsForParams } from '../../blockspecs/src/computePorts';
import { checkC99Invariants, checkCodegenOrder } from '../../../runtime/codegen/report';
import { generateC99 } from '../../../runtime/codegen/c99';
import { compile } from './index';
import { makePlan, type PlanGraph } from './plan';

const VEC3_BODY = 'def scale(u: vec[3,float64]) -> (y: vec[3,float64]):\n    y = 2.0 * u\n    return y';

function vec3Semantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: VEC3_BODY, language: 'odepy' },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: [1, 2, 3] } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' }, shape: 'vec[3]' },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' }, shape: 'vec[3]' },
    ],
    boundaries: {
      inputs: [{ name: 'ref', type: 'real', dimension: 3 }],
      constants: {},
      outputs: [{ name: 'y', type: 'real', dimension: 3 }],
    },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    outputs: [{ name: 'y', type: 'real', dimension: 3 }],
  };
}

function scalarSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'def f(u):\n    y = 2.0 * u\n    return y' },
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

describe('V07：Compute vec[3] 向量端口端到端闭环', () => {
  it('函数头与 params 派生 vec[3] 端口形状', () => {
    const ports = computePortsForParams({ body: VEC3_BODY, language: 'odepy' });
    expect(ports?.inputShapes).toEqual(['vec[3]']);
    expect(ports?.outputShapes).toEqual(['vec[3]']);
    const specs = compilerRegistry.blocks.get('Compute');
    expect(specs).toBeDefined();
  });

  it('展开 u__0..2 绑定到单个 vec[3] 源跨度，输出 y 为连续 3 槽位并可生成 C99', () => {
    const r = compile(vec3Semantic(), { cache: false, registry: compilerRegistry });
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
    const plan = r.computePlan;
    expect(plan).toBeDefined();
    expect(plan!.romConstants).toBeUndefined();
    expect(validateComputePlan(plan!).valid).toBe(true);

    // 2 个端口 × 3 个标量槽位：输入状态源 vec[3] + 输出 vec[3]（另有未用边界输入 ref vec[3]）
    const shapes = Object.values(plan!.slotShapes ?? {}).filter((s) => s === 'vec[3]');
    expect(shapes.length).toBeGreaterThanOrEqual(2);
    const state = r.executable!.stateLayout.discrete[0];
    const baseSlot = state?.slot ?? 0;
    expect(state?.size).toBe(3);
    expect(state?.shape).toBe('vec[3]');
    expect(plan!.slotShapes?.[baseSlot]).toBe('vec[3]');

    const muls = plan!.nodes.filter((n) => n.op === 'mul');
    expect(muls).toHaveLength(3);
    expect(muls.map((n) => n.in[1])).toEqual([baseSlot, baseSlot + 1, baseSlot + 2]);

    const y = plan!.outputs.find((o) => o.name === 'y');
    expect(y?.size).toBe(3);
    expect(y?.shape).toBe('vec[3]');
    expect(plan!.slotShapes?.[y!.slot]).toBe('vec[3]');
    const identityNodes = plan!.nodes.filter((n) => n.id.includes(':out:y__'));
    expect(identityNodes.map((n) => n.out)).toEqual([y!.slot, y!.slot + 1, y!.slot + 2]);
    expect(identityNodes.map((n) => n.in[0])).toEqual(muls.map((n) => n.out));

    const c = generateC99(r.executable!);
    expect(c.invariantIssues).toEqual([]);
    expect(checkC99Invariants(c.code)).toEqual([]);
    expect(checkCodegenOrder(c.code)).toEqual([]);
    for (let k = 0; k < 3; k += 1) {
      expect(c.code).toContain(`out->y[${k}] = v[${y!.slot + k}];`);
    }
  });
});

describe('V09：常量矩阵 ROM 进入 ModelParams 且 I7 合规', () => {
  const A = [2 / 3, -1 / 3, -1 / 3, 0, 0.5773502691896258, -0.5773502691896258];

  function romGraph(): PlanGraph {
    const graph: Elaborated = {
      S: [],
      E: [],
      rateInfo: undefined,
      partitions: [],
      diagnostics: [],
      F: [
        {
          id: 'c1:op0',
          op: 'mul',
          in: ['@const:A', 'in.u__0'],
          out: 'c1:op0',
          blockId: 'c1',
          period: 'T_min',
          kind: 'operator',
        },
      ],
    };
    return {
      ...graph,
      inputs: [{ name: 'u', type: 'real', dimension: 3 }] as never,
      outputs: [{ name: 'y', type: 'real' }] as never,
      boundaries: {
        inputs: [{ name: 'u', type: 'real', dimension: 3 }],
        outputs: [{ name: 'y', type: 'real' }],
        constants: {},
      },
      inputShapes: { u: 'vec[3]' },
      romConstants: { A: [...A] },
    } as PlanGraph;
  }

  it('romConstants 登记固定 ROM 源与 slotShapes，并进入 ComputePlan', () => {
    const p = makePlan(romGraph());
    expect(p.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const plan: ComputePlan = p.plans.discrete;
    expect(plan.romConstants).toEqual({ A });
    expect(validateComputePlan(plan).valid).toBe(true);
    const romSrc = plan.sources.find((s) => s.kind === 'constant' && s.name === 'A');
    expect(romSrc?.size).toBe(6);
    expect(romSrc?.shape).toBe('vec[6]');
    expect(plan.slotShapes?.[romSrc!.slot]).toBe('vec[6]');
    expect(plan.totalSlots).toBeGreaterThanOrEqual(romSrc!.slot + 6);
  });

  it('C99 仅经 static const ModelParams 发射 ROM，无独立静态数组（I7）', () => {
    const p = makePlan(romGraph());
    const c = generateC99(p.executable);
    expect(c.invariantIssues).toEqual([]);
    expect(checkC99Invariants(c.code)).toEqual([]);
    expect(c.code).toContain('static const ModelParams model_params = {');
    expect(c.code).toContain('.rom_A = {');
    expect(c.code).toContain('model_params.rom_A[0]');
    // ModelParams 之外不得出现独立文件作用域 static 数组
    const staticLines = c.code.split('\n').filter((line) => /^\s*static\b/.test(line));
    expect(staticLines.every((line) => /^static\s+const\s+ModelParams\s+model_params\s*=/.test(line) ||
      /^static\s+SignalStore\s+g_signal_store\s*;/.test(line) ||
      /^static\s+void\s+model_compute\s*\(/.test(line))).toBe(true);
  });
});

describe('V14：标量路径逐字段不变', () => {
  it('不产生 romConstants、slotShapes 与合成输出节点', () => {
    const r = compile(scalarSemantic(), { cache: false, registry: compilerRegistry });
    expect(r.ok).toBe(true);
    const plan = r.computePlan!;
    expect(plan.romConstants).toBeUndefined();
    expect(plan.slotShapes).toBeUndefined();
    expect(plan.nodes.some((n) => n.id.includes(':out:'))).toBe(false);
    const c = generateC99(r.executable!);
    expect(c.invariantIssues).toEqual([]);
    expect(c.code).not.toContain('ModelParams');
  });
});

describe('V02：ZOH 状态形状由规范化端点连线传播', () => {
  it('无 x0 的 ZOH 从 id:port 连线的 vec[2] 推导向量状态跨度', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: [1, 2] } },
        { id: 'z1', type: 'ZOH', params: { ts: 0.02 } },
        { id: 'obs_z', type: 'Observer', params: { name: 'z' } },
      ],
      lines: [
        { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'z1', port: 'u' }, shape: 'vec[2]' },
        { id: 'l1', from: { block: 'z1', port: 'y' }, to: { block: 'obs_z', port: 'u' }, shape: 'vec[2]' },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    };
    const r = compile(semantic, { cache: false, registry: compilerRegistry });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.executable?.stateLayout.zoh).toEqual([
      expect.objectContaining({ blockId: 'z1', size: 2, shape: 'vec[2]' }),
    ]);
  });
});

/**
 * T05 自测：全部用例自建 FlattenedModel fixture，不导入同波次（T02/T03/T06）实现。
 * 覆盖 T_min / 2T_min / 3T_min / default 组合、gcd 传播、E_RATE、改 h 后 k_min 重算。
 */
import { describe, expect, it } from 'vitest';
import type {
  Edge,
  FlattenedModel,
  FlattenedNode,
  GraphEndpoint,
  InferRatesStage,
  Period,
  PeriodAssignment,
  RateInfo,
} from '@ode/contracts';
import {
  divideExact,
  dueRateGroups,
  endpointKey,
  gcdSteps,
  inferRates,
  inferRatesStage,
  isDue,
  isDueAt,
  periodLabel,
  readPeriodSpec,
  stepsForPeriod,
} from './rates';

interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  signal?: string;
  period?: Period;
}

interface FixtureOptions {
  h: number;
  nodes: FlattenedNode[];
  edges: EdgeSpec[];
  constants?: Record<string, number>;
  inputs?: string[];
}

function endpoint(spec: string): GraphEndpoint {
  const colon = spec.indexOf(':');
  return colon < 0 ? { id: spec } : { id: spec.slice(0, colon), port: spec.slice(colon + 1) };
}

/** 构造 T00 冻结的 FlattenedModel（含边界常量、solver.h、规范化顺序字段） */
function fixture(options: FixtureOptions): FlattenedModel {
  const constants = options.constants ?? {};
  const edges: Edge[] = options.edges.map((spec) => ({
    id: spec.id,
    from: endpoint(spec.from),
    to: endpoint(spec.to),
    period: spec.period ?? 'continuous',
    ...(spec.signal !== undefined ? { signal: spec.signal } : {}),
  }));
  return {
    nodes: options.nodes,
    edges,
    boundaries: {
      inputs: (options.inputs ?? []).map((name) => ({ name, type: 'real' as const })),
      constants,
    },
    config: { solver: { type: 'fixed-step-euler', h: options.h } },
    constants,
    outputs: [],
    gotoTags: {},
    blockOrder: options.nodes.map((node) => node.id),
    lineOrder: edges.map((edge) => edge.id),
  };
}

function stateNode(
  id: string,
  type: 'ZOH' | 'UnitDelay',
  ts?: number | string,
  inputs: string[] = [],
): FlattenedNode {
  return {
    id,
    type,
    params: ts === undefined ? {} : { ts },
    inputs,
    outputs: ['y'],
  };
}

function computeNode(id: string, inputs: string[] = []): FlattenedNode {
  return { id, type: 'Compute', params: {}, inputs, outputs: ['y'] };
}

function integratorNode(id: string): FlattenedNode {
  return { id, type: 'Integrator', params: { x0: 0 }, inputs: ['dx'], outputs: ['y'] };
}

function assignmentsByNode(rateInfo: RateInfo): Record<string, PeriodAssignment> {
  const out: Record<string, PeriodAssignment> = {};
  for (const assignment of rateInfo.assignments) out[assignment.nodeId] = assignment;
  return out;
}

function codes(rateInfo: RateInfo): string[] {
  return rateInfo.diagnostics.map((d) => d.code);
}

describe('T05 inferRates — T_min / 2T_min / 3T_min / default 组合与 gcd 传播', () => {
  // h = 0.01 → T_min = 0.01 (k_min=1)；显式周期 k=1/2/3/4，default 与 Compute 走 gcd
  const model = () =>
    fixture({
      h: 0.01,
      constants: { kp: 0.4 },
      nodes: [
        stateNode('z1', 'ZOH', 0.01),
        stateNode('z2', 'ZOH', 0.02),
        stateNode('z4', 'ZOH', 0.04),
        stateNode('d3', 'UnitDelay', 0.03),
        stateNode('dDef', 'UnitDelay', 'default', ['e_z2_dDef', 'e_z4_dDef']),
        computeNode('cGcd', ['e_z2_cGcd', 'e_z4_cGcd']),
        computeNode('cMix', ['e_z2_cMix', 'e_d3_cMix', 'e_z4_cMix']),
        computeNode('cCont', ['e_i1_cCont', 'e_kp_cCont']),
        integratorNode('i1'),
      ],
      edges: [
        { id: 'e_z2_dDef', from: 'z2:y', to: 'dDef:u' },
        { id: 'e_z4_dDef', from: 'z4:y', to: 'dDef:v' },
        { id: 'e_z2_cGcd', from: 'z2:y', to: 'cGcd:u1' },
        { id: 'e_z4_cGcd', from: 'z4:y', to: 'cGcd:u2' },
        { id: 'e_z2_cMix', from: 'z2:y', to: 'cMix:u1' },
        { id: 'e_d3_cMix', from: 'd3:y', to: 'cMix:u2' },
        { id: 'e_z4_cMix', from: 'z4:y', to: 'cMix:u3' },
        { id: 'e_i1_cCont', from: 'i1:y', to: 'cCont:u1' },
        { id: 'e_kp_cCont', from: 'const.kp', to: 'cCont:u2' },
      ],
    });

  it('组合用例结果周期与 T_min/k_min 正确', () => {
    const result = inferRates(model());
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    const info = result.rateInfo!;
    expect(info.h).toBe(0.01);
    expect(info.T_min).toBe(0.01);
    expect(info.k_min).toBe(1);
    const a = assignmentsByNode(info);
    expect(a.z1).toMatchObject({ period: 'T_min', k: 1, m: 1, source: 'explicit' });
    expect(a.z2).toMatchObject({ period: '2*T_min', k: 2, m: 2, source: 'explicit' });
    expect(a.d3).toMatchObject({ period: '3*T_min', k: 3, m: 3, source: 'explicit' });
    expect(a.z4).toMatchObject({ period: '4*T_min', k: 4, m: 4, source: 'explicit' });
    expect(a.dDef).toMatchObject({ period: '2*T_min', k: 2, m: 2, source: 'default' });
    expect(a.i1).toMatchObject({ period: 'continuous', k: 0, source: 'continuous' });
    expect(a.cCont).toMatchObject({ period: 'continuous', k: 0 });
    // 编译器常量与连续侧信号不携带离散周期
    expect(info.signalPeriods['e_kp_cCont']).toBe('continuous');
    expect(info.signalPeriods['e_i1_cCont']).toBe('continuous');
    expect(info.signalPeriods['z1:y']).toBe('T_min');
    expect(info.signalPeriods['e_z2_cGcd']).toBe('2*T_min');
  });

  it('gcd 传播正确：多输入取 gcd、常量不参与 gcd、连续侧信号经 ZOH 才有周期', () => {
    const info = inferRates(model()).rateInfo!;
    const a = assignmentsByNode(info);
    expect(a.cGcd).toMatchObject({ period: '2*T_min', k: 2, m: 2, source: 'gcd' }); // gcd(2,4)=2
    expect(a.cMix).toMatchObject({ period: 'T_min', k: 1, m: 1, source: 'gcd' }); // gcd(2,3,4)=1
    expect(info.signalPeriods['cGcd:y']).toBe('2*T_min');
    expect(info.signalPeriods['cMix:y']).toBe('T_min');
  });

  it('rateGroups 与 n mod k_i == 0 到期判定一致', () => {
    const info = inferRates(model()).rateInfo!;
    expect(info.rateGroups.map((g) => [g.period, g.k, g.m])).toEqual([
      ['T_min', 1, 1],
      ['2*T_min', 2, 2],
      ['3*T_min', 3, 3],
      ['4*T_min', 4, 4],
    ]);
    expect(info.rateGroups.every((g) => g.k === (g.m ?? 0) * (info.k_min ?? 0))).toBe(true);
    expect(dueRateGroups(6, info).map((g) => g.k)).toEqual([1, 2, 3]);
    expect(dueRateGroups(4, info).map((g) => g.k)).toEqual([1, 2, 4]);
    expect(dueRateGroups(0, info).map((g) => g.k)).toEqual([1, 2, 3, 4]);
    expect(isDueAt(6, info.rateGroups[3])).toBe(false);
    expect(isDueAt(6, 3)).toBe(true);
    expect(isDue(-2, 2)).toBe(true);
    expect(isDue(1.5, 1)).toBe(false);
    expect(isDue(1, 0)).toBe(false);
  });

  it('冻结签名 InferRatesStage 单参数可调用', () => {
    const stage: InferRatesStage = inferRatesStage;
    expect(stage(model()).ok).toBe(true);
  });
});

describe('T05 inferRates — default 推断', () => {
  it('输入全为编译器常量或连续侧信号时回退 T_min', () => {
    const info = inferRates(
      fixture({
        h: 0.005,
        constants: { kp: 0.4 },
        nodes: [
          integratorNode('i1'),
          computeNode('c1', ['e_i1_c1', 'e_kp_c1']),
          stateNode('zDef', 'ZOH', 'default', ['e_c1_zDef']),
        ],
        edges: [
          { id: 'e_i1_c1', from: 'i1:y', to: 'c1:u1' },
          { id: 'e_kp_c1', from: 'kp', to: 'c1:u2' },
          { id: 'e_c1_zDef', from: 'c1:y', to: 'zDef:u' },
        ],
      }),
    ).rateInfo!;
    expect(info.T_min).toBe(0.005);
    expect(info.k_min).toBe(1);
    const a = assignmentsByNode(info);
    expect(a.i1.period).toBe('continuous');
    expect(a.c1.period).toBe('continuous'); // 常量与连续信号参与的 Compute 不带离散周期
    expect(a.zDef).toMatchObject({ period: 'T_min', k: 1, m: 1, source: 'default' });
    expect(info.signalPeriods['e_kp_c1']).toBe('continuous');
    expect(info.rateGroups).toEqual([
      { period: 'T_min', k: 1, m: 1, tasks: ['zDef'] },
    ]);
  });

  it('多个不同输入周期取 gcd；gcd 结果仍是 T_min 整数倍', () => {
    const info = inferRates(
      fixture({
        h: 0.002,
        nodes: [
          stateNode('z1', 'ZOH', 0.02), // k=10 → T_min=0.02
          stateNode('zA', 'ZOH', 0.04), // k=20
          stateNode('zB', 'ZOH', 0.12), // k=60
          stateNode('dDef', 'UnitDelay', 'default', ['e_zA_dDef', 'e_zB_dDef']),
          computeNode('c1', ['e_zA_c1', 'e_zB_c1']),
        ],
        edges: [
          { id: 'e_zA_dDef', from: 'zA:y', to: 'dDef:u' },
          { id: 'e_zB_dDef', from: 'zB:y', to: 'dDef:v' },
          { id: 'e_zA_c1', from: 'zA:y', to: 'c1:u1' },
          { id: 'e_zB_c1', from: 'zB:y', to: 'c1:u2' },
        ],
      }),
    ).rateInfo!;
    expect(info.T_min).toBe(0.02);
    expect(info.k_min).toBe(10);
    const a = assignmentsByNode(info);
    expect(a.dDef).toMatchObject({ period: '2*T_min', k: 20, m: 2, source: 'default' });
    expect(a.c1).toMatchObject({ period: '2*T_min', k: 20, m: 2, source: 'gcd' });
    expect(info.rateGroups.map((g) => [g.period, g.k, g.m])).toEqual([
      ['T_min', 10, 1],
      ['2*T_min', 20, 2],
      ['6*T_min', 60, 6],
    ]);
    expect(dueRateGroups(60, info).map((g) => g.k)).toEqual([10, 20, 60]);
  });

  it('gcd 传播链式（Compute → Compute）且常量不入 gcd', () => {
    const info = inferRates(
      fixture({
        h: 0.01,
        constants: { kp: 0.4 },
        nodes: [
          stateNode('z0', 'ZOH', 0.04), // k=4 → T_min=0.04
          stateNode('zA', 'ZOH', 0.08), // k=8 → 2*T_min
          stateNode('zB', 'ZOH', 0.24), // k=24 → 6*T_min
          computeNode('c1', ['e_zA_c1', 'e_zB_c1', 'e_kp_c1']),
          computeNode('c2', ['e_c1_c2', 'e_zB_c2']),
        ],
        edges: [
          { id: 'e_zA_c1', from: 'zA:y', to: 'c1:u1' },
          { id: 'e_zB_c1', from: 'zB:y', to: 'c1:u2' },
          { id: 'e_kp_c1', from: 'const.kp', to: 'c1:u3' },
          { id: 'e_c1_c2', from: 'c1:y', to: 'c2:u1' },
          { id: 'e_zB_c2', from: 'zB:y', to: 'c2:u2' },
        ],
      }),
    ).rateInfo!;
    const a = assignmentsByNode(info);
    expect(info.k_min).toBe(4);
    expect(a.c1).toMatchObject({ period: '2*T_min', k: 8, m: 2, source: 'gcd' });
    expect(a.c2).toMatchObject({ period: '2*T_min', k: 8, m: 2, source: 'gcd' });
    expect(info.signalPeriods['const.kp']).toBe('continuous');
  });

  it('params 符号周期 2*T_min / 3*T_min 与 default 可读', () => {
    const info = inferRates(
      fixture({
        h: 0.002,
        nodes: [
          stateNode('z0', 'ZOH', 0.01), // k=5 → T_min
          stateNode('z2', 'ZOH', '2*T_min'),
          stateNode('d3', 'UnitDelay', '3T_min'),
          stateNode('dDef', 'UnitDelay', 'default', ['e_z2_dDef']),
        ],
        edges: [{ id: 'e_z2_dDef', from: 'z2:y', to: 'dDef:u' }],
      }),
    ).rateInfo!;
    expect(info.k_min).toBe(5);
    const a = assignmentsByNode(info);
    expect(a.z2).toMatchObject({ period: '2*T_min', k: 10, m: 2 });
    expect(a.d3).toMatchObject({ period: '3*T_min', k: 15, m: 3 });
    expect(a.dDef).toMatchObject({ period: '2*T_min', k: 10, source: 'default' });
    expect(readPeriodSpec(stateNode('s', 'ZOH', '2*T_min')).kind).toBe('symbolic');
  });
});

describe('T05 inferRates — E_RATE 非整数倍校验', () => {
  it('T_i 非 h 整数倍报 E_RATE 且可定位', () => {
    const result = inferRates(
      fixture({
        h: 0.01,
        nodes: [stateNode('z1', 'ZOH', 0.01), stateNode('z2', 'ZOH', 0.015)],
        edges: [],
      }),
    );
    expect(result.ok).toBe(false);
    expect(codes(result.rateInfo!)).toEqual(['E_RATE']);
    expect(result.diagnostics[0].severity).toBe('error');
    expect(result.diagnostics[0].path).toBe('/semantic/blocks/1/params/ts');
    expect(result.diagnostics[0].origin).toEqual({ blockId: 'z2' });
    expect(result.rateInfo!.diagnostics).toEqual(result.diagnostics);
  });

  it('T_i 是 h 整数倍但不是 T_min 整数倍报 E_RATE', () => {
    // h=0.005，显式 k=4 与 k=6 → T_min=0.02(k_min=4)，0.03 = 1.5*T_min
    const result = inferRates(
      fixture({
        h: 0.005,
        nodes: [stateNode('z1', 'ZOH', 0.02), stateNode('z2', 'ZOH', 0.03)],
        edges: [],
      }),
    );
    expect(result.ok).toBe(false);
    expect(codes(result.rateInfo!)).toEqual(['E_RATE']);
    expect(result.diagnostics[0].path).toBe('/semantic/blocks/1/params/ts');
    expect(result.diagnostics[0].message).toContain('T_min');
  });

  it('非法 h / 非法周期声明 / 显式 T_min 非 h 整数倍均报 E_RATE', () => {
    const badH = inferRates(
      fixture({ h: 0, nodes: [stateNode('z1', 'ZOH', 0.01)], edges: [] }),
    );
    expect(badH.ok).toBe(false);
    expect(badH.diagnostics[0]).toMatchObject({ code: 'E_RATE', path: '/semantic/config/solver/h' });
    const badParam = inferRates(
      fixture({ h: 0.01, nodes: [stateNode('z1', 'ZOH', -0.01)], edges: [] }),
    );
    expect(badParam.ok).toBe(false);
    expect(badParam.diagnostics[0].origin).toEqual({ blockId: 'z1' });
    const badTmin = inferRates(
      fixture({ h: 0.002, nodes: [stateNode('z1', 'ZOH', 0.01)], edges: [] }),
      { T_min: 0.003 },
    );
    expect(badTmin.ok).toBe(false);
    expect(codes(badTmin.rateInfo!)).toEqual(['E_RATE']);
  });
});

describe('T05 inferRates — 改 h 后 k_min 重算且整除性被校验', () => {
  const base = () =>
    fixture({
      h: 0.005,
      nodes: [
        stateNode('z1', 'ZOH', 0.01),
        stateNode('z2', 'ZOH', 0.02),
        stateNode('d3', 'UnitDelay', 0.03),
      ],
      edges: [],
    });

  it('h=0.005 → k_min=2；h=0.002 → k_min=5，T_min 与 m_i 不变、k_i 重算', () => {
    const first = inferRates(base()).rateInfo!;
    expect(first).toMatchObject({ h: 0.005, T_min: 0.01, k_min: 2 });
    expect(first.rateGroups.map((g) => [g.k, g.m])).toEqual([
      [2, 1],
      [4, 2],
      [6, 3],
    ]);
    expect(assignmentsByNode(first).d3).toMatchObject({ period: '3*T_min', k: 6, m: 3 });

    const second = inferRates(base(), { h: 0.002 }).rateInfo!;
    expect(second).toMatchObject({ h: 0.002, T_min: 0.01, k_min: 5 });
    expect(second.rateGroups.map((g) => [g.k, g.m])).toEqual([
      [5, 1],
      [10, 2],
      [15, 3],
    ]);
    expect(assignmentsByNode(second).d3).toMatchObject({ period: '3*T_min', k: 15, m: 3 });
    expect(second.rateGroups.every((g) => g.k === (g.m ?? 0) * (second.k_min ?? 0))).toBe(true);
    expect(dueRateGroups(15, second).map((g) => g.k)).toEqual([5, 15]);

    const explicitTmin = inferRates(base(), { h: 0.002, T_min: 0.01 }).rateInfo!;
    expect(explicitTmin.k_min).toBe(5);
    expect(explicitTmin.rateGroups).toEqual(second.rateGroups);
  });

  it('改 h 使 T_min 非 h 整数倍时整除性校验失败（E_RATE）', () => {
    const smallH = inferRates(base(), { h: 0.003 });
    expect(smallH.ok).toBe(false);
    // 0.01/0.003、0.02/0.003 非整数，0.03/0.003=10 合法 → 两条 E_RATE
    expect(codes(smallH.rateInfo!)).toEqual(['E_RATE', 'E_RATE']);
    const bigH = inferRates(base(), { h: 0.02 });
    expect(bigH.ok).toBe(false);
    expect(codes(bigH.rateInfo!).length).toBeGreaterThan(0);
  });
});

describe('T05 纯函数辅助', () => {
  it('gcd / divideExact / periodLabel / stepsForPeriod / endpointKey', () => {
    expect(gcdSteps([4, 6, 8])).toBe(2);
    expect(gcdSteps([])).toBeUndefined();
    expect(divideExact(0.03, 0.01)).toBe(3);
    expect(divideExact(0.015, 0.01)).toBeUndefined();
    expect(divideExact(1, 0)).toBeUndefined();
    expect(periodLabel(6, 2)).toBe('3*T_min');
    expect(periodLabel(2, 2)).toBe('T_min');
    expect(stepsForPeriod('3*T_min', 4)).toBe(12);
    expect(stepsForPeriod('T_min', 4)).toBe(4);
    expect(stepsForPeriod('4*h', 4)).toBe(4);
    expect(stepsForPeriod('continuous', 4)).toBeUndefined();
    expect(stepsForPeriod('default', 4)).toBeUndefined();
    expect(endpointKey({ id: 'b1', port: 'y' })).toBe('b1:y');
    expect(endpointKey({ id: 'b1' })).toBe('b1');
    expect(assignmentsByNode({ assignments: [] } as unknown as RateInfo)).toEqual({});
  });
});

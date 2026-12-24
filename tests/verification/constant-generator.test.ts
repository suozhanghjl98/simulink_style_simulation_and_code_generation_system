/**
 * Constant 常数模块 + Compute 无输入信号发生器：全链路验证
 * （validate → flatten → rates → graph → plan → interp/euler → C99 → 等价性）。
 */
import { describe, expect, it } from 'vitest';
import {
  createValidator,
  formatViolations,
  type Semantic,
} from '@ode/contracts';
import { blockRegistry, functionRegistry } from '../../packages/blockspecs/src/index';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateC99 } from '../../runtime/codegen/c99';
import {
  checkC99Invariants,
  checkCodegenOrder,
} from '../../runtime/codegen/report';
import { runEquivalenceCase } from '../../runtime/codegen/equivalence';
import type { EquivalenceCase } from '../../runtime/codegen/harness/types';

function compiled(semantic: Semantic) {
  const result = compile(semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  return { result, plan: result.computePlan!, executable: result.executable! };
}

function solverOf(executable: ReturnType<typeof compiled>['executable']) {
  const discrete = createInterpreter(executable.discretePlan);
  const continuous = createInterpreter(executable.continuousPlan);
  return createEulerSolver(executable, {
    continuousEval: continuous.eval,
    discreteEval: discrete.eval,
  });
}

function expectPlanValid(plan: unknown, executable: unknown): void {
  expect(formatViolations(createValidator('ComputePlan')(plan))).toEqual([]);
  expect(formatViolations(createValidator('ExecutablePlan')(executable))).toEqual([]);
}

/** Constant 2 与 x 的零增益混合：dx/dt = add(2, mul(x, 0)) = 2，x(0)=0 → x(t)=2t */
function constantIntegratorSemantic(): Semantic {
  return {
    blocks: [
      { id: 'i1', type: 'Integrator', params: { x0: 0 } },
      { id: 'c1', type: 'Constant', params: { value: 2 } },
      {
        id: 'c2',
        type: 'Compute',
        params: { body: 'def f(u, x):\n    return add(u, mul(x, 0))' },
      },
      { id: 'o1', type: 'Observer', params: { name: '状态 x', group: '状态组' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'u' } },
      { id: 'l1', from: { block: 'i1', port: 'x' }, to: { block: 'c2', port: 'x' } },
      { id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
      { id: 'l3', from: { block: 'i1', port: 'x' }, to: { block: 'o1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 1 } },
  };
}

/** 纯常量模型：y ≡ 3，Observer 直接观测 Constant.y */
function constantOnlySemantic(): Semantic {
  return {
    blocks: [
      { id: 'c1', type: 'Constant', params: { value: 3 } },
      { id: 'o1', type: 'Observer', params: { name: '常量源', group: '源' } },
    ],
    lines: [{ id: 'l0', from: { block: 'c1', port: 'y' }, to: { block: 'o1', port: 'u' } }],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
  };
}

/** Constant → Compute(add u+state) → UnitDelay 闭环：d[k+1]=2+d[k]，输出 2+d[k] */
function constantDelayLoopSemantic(): Semantic {
  return {
    blocks: [
      { id: 'c1', type: 'Constant', params: { value: 2 } },
      {
        id: 'c2',
        type: 'Compute',
        params: { body: 'def f(u, v):\n    return add(u, v)' },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'u' } },
      { id: 'l1', from: { block: 'd1', port: 'y' }, to: { block: 'c2', port: 'v' } },
      { id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
  };
}

/** 0 输入 Compute：dx/dt = add(2, mul(x, 0))，由无输入发生器驱动 Integrator */
function zeroInputIntegratorSemantic(): Semantic {
  return {
    blocks: [
      { id: 'i1', type: 'Integrator', params: { x0: 0 } },
      { id: 'g1', type: 'Compute', params: { body: 'def f():\n    return 2' } },
      {
        id: 'c2',
        type: 'Compute',
        params: { body: 'def f(u, x):\n    return add(u, mul(x, 0))' },
      },
      { id: 'o1', type: 'Observer', params: { name: '状态 x', group: '状态组' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'g1', port: 'y' }, to: { block: 'c2', port: 'u' } },
      { id: 'l1', from: { block: 'i1', port: 'x' }, to: { block: 'c2', port: 'x' } },
      { id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
      { id: 'l3', from: { block: 'i1', port: 'x' }, to: { block: 'o1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 1 } },
  };
}

/** 0 输入 Compute 驱动 1/z 闭环：g1 输出 2 → c2=add(2, d1)，d1 每拍 +2 */
function zeroInputDelayLoopSemantic(): Semantic {
  return {
    blocks: [
      { id: 'g1', type: 'Compute', params: { body: 'def f():\n    return 2' } },
      {
        id: 'c2',
        type: 'Compute',
        params: { body: 'def f(u, v):\n    return add(u, v)' },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'g1', port: 'y' }, to: { block: 'c2', port: 'u' } },
      { id: 'l1', from: { block: 'd1', port: 'y' }, to: { block: 'c2', port: 'v' } },
      { id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
  };
}

function equivalenceCase(id: string, semantic: Semantic): EquivalenceCase {
  const { plan, executable } = compiled(semantic);
  return {
    id,
    title: id,
    plan,
    executable,
    inputVectors: Array.from({ length: 8 }, () => ({})),
    h: executable.tick.h ?? 0.1,
  };
}

describe('Constant 常数模块（默认注册表 + 全链路）', () => {
  it('默认注册表提供 Constant：kind=constant、单输出 y、参数仅 value', () => {
    const spec = blockRegistry.get('Constant')!;
    expect(spec).toBeDefined();
    expect(spec.kind).toBe('constant');
    expect(spec.displayName).toBe('Constant');
    expect(spec.ports).toEqual([{ name: 'y', direction: 'out', type: 'real' }]);
    expect(Object.keys(spec.params.properties ?? {})).toEqual(['value', 'dtype']);
    expect(spec.isStateElement).toBe(false);
    expect(spec.stateCount).toBe(0);
    expect(spec.codegen.enabled).toBe(true);
  });

  it('参数校验：缺 value 或 value 非数值在 validate 阶段报 E_PARAM', () => {
    const base = constantOnlySemantic();
    const missing: Semantic = {
      ...base,
      blocks: [{ id: 'c1', type: 'Constant', params: {} }],
      lines: [],
    };
    const r1 = compile(missing, { cache: false });
    expect(r1.ok).toBe(false);
    const e1 = r1.diagnostics.filter((d) => d.code === 'E_PARAM');
    expect(e1.length).toBeGreaterThan(0);
    expect(e1.some((d) => d.path.includes('/params/value'))).toBe(true);

    const wrong: Semantic = {
      ...base,
      blocks: [{ id: 'c1', type: 'Constant', params: { value: '3' } }],
      lines: [],
    };
    const r2 = compile(wrong, { cache: false });
    expect(r2.ok).toBe(false);
    expect(r2.diagnostics.some((d) => d.code === 'E_PARAM' && d.path.includes('/params/value'))).toBe(true);
  });

  it("x'=2、x0=0：Constant 经 Compute 驱动 Integrator，Euler 与解释器均给出 x(t)=2t", () => {
    const { plan, executable } = compiled(constantIntegratorSemantic());
    expectPlanValid(plan, executable);
    expect(plan.nodes.every((n) => functionRegistry.has(n.op))).toBe(true);
    // 连续分区含 Integrator 状态源与 Constant 常量源；常量不占状态、不发射算子节点
    expect(executable.continuousPlan.sources.map((s) => s.kind).sort()).toEqual(['constant', 'integrator-state']);
    expect(executable.continuousPlan.nodes.map((n) => n.op)).toEqual(expect.arrayContaining(['add', 'mul']));
    expect(executable.stateLayout.continuous.map((e) => e.id)).toEqual(['i1:x']);

    const solver = solverOf(executable);
    const dx0 = solver.step().dx[0];
    expect(dx0).toBeCloseTo(2, 12);
    for (let i = 0; i < 4; i += 1) solver.step();
    expect(solver.snapshot.continuous[0]).toBeCloseTo(1, 12);
    // 探针来自 Observer.u：第 5 步记录的是步首状态 x(0.4)=0.8
    expect(solver.readProbe('o1')[4]).toBeCloseTo(0.8, 12);

    // 解释器直接求值连续分区：输出 dx.i1 = 2
    const interp = createInterpreter(executable.continuousPlan);
    const slots = interp.eval(
      { continuous: [0], discrete: [], zoh: [] },
      0,
      {},
    );
    expect(interp.outputs(slots)['dx.i1']).toBeCloseTo(2, 12);
  });

  it('y ≡ 3 直接作为模型输出与 Observer 探针，不占状态/不生成算子节点', () => {
    const { plan, executable } = compiled(constantOnlySemantic());
    expectPlanValid(plan, executable);
    expect(plan.nodes).toEqual([]);
    expect(plan.sinks).toEqual([]);
    expect(plan.sources).toEqual([{ slot: 0, kind: 'constant', id: '3', period: 'continuous' }]);
    expect(plan.outputs).toEqual([{ name: 'y', slot: 0 }]);
    expect(executable.stateLayout).toEqual({ continuous: [], discrete: [], zoh: [] });
    expect(executable.probes.map((p) => [p.id, p.name, p.group])).toEqual([['o1', '常量源', '源']]);
    expect(executable.probes[0].source).toBe('lit:3');

    const solver = solverOf(executable);
    expect(solver.step().outputs).toEqual({ y: 3 });
    expect(solver.run(3).map((s) => s.outputs.y)).toEqual([3, 3, 3]);
    expect(solver.readProbe('o1')).toEqual([3, 3, 3, 3]);

    const gen = generateC99(plan, executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    expect(gen.code).toContain(`real_t v[${plan.slots}];`);
    expect(gen.code).toContain('v[0] = 3.0;');
    expect(gen.code).toContain('out->y = v[0];');
    expect(gen.code).not.toContain('s->x_d[0] = v'); // 无离散状态写回（仅 init 的 0 初始化）
    expect(gen.report.staticArraySize).toBe(1);
  });

  it('Constant 驱动 1/z 闭环：u=2+d[k] 每拍递增，C99 生成含内联字面量 2.0', () => {
    const { plan, executable } = compiled(constantDelayLoopSemantic());
    expectPlanValid(plan, executable);
    expect(plan.sources.some((s) => s.kind === 'constant')).toBe(true);
    expect(plan.nodes.map((n) => n.op)).toEqual(['add']);
    const solver = solverOf(executable);
    const outs = solver.run(4).map((s) => s.outputs.y);
    expect(outs).toEqual([2, 4, 6, 8]);
    expect(Array.from(solver.snapshot.discrete)).toEqual([8]);

    const gen = generateC99(plan, executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(gen.code).toContain('2.0');
    const constSlot = plan.sources.find((s) => s.kind === 'constant')!.slot;
    expect(gen.code).toContain(`v[${constSlot}] = 2.0;`);
    expect(executable.stateLayout.discrete.map((e) => e.id)).toEqual(['d1:y']);
  });
});

describe('Compute 无输入信号发生器（0 输入全链路）', () => {
  it('def f(): return 2 驱动 Integrator：Euler/解释器给出 x(t)=2t，Observer 可读', () => {
    const { plan, executable } = compiled(zeroInputIntegratorSemantic());
    expectPlanValid(plan, executable);
    const g = plan.nodes.filter((n) => n.blockId === 'g1');
    expect(g).toEqual([]); // 纯字面量发生器不发射算子节点
    expect(executable.continuousPlan.nodes.map((n) => n.op)).toEqual(expect.arrayContaining(['add', 'mul']));
    expect(executable.continuousPlan.nodes.some((n) => n.blockId === 'g1')).toBe(false);
    expect(executable.stateLayout.continuous.map((e) => e.id)).toEqual(['i1:x']);

    const solver = solverOf(executable);
    expect(solver.step().dx[0]).toBeCloseTo(2, 12);
    for (let i = 0; i < 4; i += 1) solver.step();
    expect(solver.snapshot.continuous[0]).toBeCloseTo(1, 12);
    const probe = solver.readProbe('o1');
    expect(probe[4]).toBeCloseTo(0.8, 12);
  });

  it('def f(): return const.kp 作为直接输出（编译器常量经字面量源内联）', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'g1', type: 'Compute', params: { body: 'def f():\n    return const.kp' } },
        { id: 'o1', type: 'Observer', params: { name: 'kp' } },
      ],
      lines: [{ id: 'l0', from: { block: 'g1', port: 'y' }, to: { block: 'o1', port: 'u' } }],
      boundaries: { inputs: [], constants: { kp: 2.5 }, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
    };
    const { plan, executable } = compiled(semantic);
    expectPlanValid(plan, executable);
    expect(plan.nodes).toEqual([]);
    expect(plan.constants).toEqual({ kp: 2.5 });
    expect(plan.outputs).toEqual([{ name: 'y', slot: 0 }]);
    expect(plan.sources).toEqual([{ slot: 0, kind: 'constant', id: '2.5' }]);

    const solver = solverOf(executable);
    expect(solver.run(3).map((s) => s.outputs.y)).toEqual([2.5, 2.5, 2.5]);
    expect(solver.readProbe('o1')).toEqual([2.5, 2.5, 2.5]);
    expect(executable.probes[0].source).toBe('lit:2.5');

    const gen = generateC99(plan, executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(gen.code).toContain('v[0] = 2.5;');
    expect(gen.code).toContain('out->y = v[0];');
  });

  it('多输出 def g(): return 1, 2：端口派生 y1/y2，两路输出各自独立', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'g1', type: 'Compute', params: { body: 'def g():\n    return 1, 2' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y1' }, { name: 'y2' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y1' }, { name: 'y2' }],
    };
    const { plan, executable } = compiled(semantic);
    expectPlanValid(plan, executable);
    expect(plan.nodes).toEqual([]);
    expect(plan.outputs.map((o) => o.name)).toEqual(['y1', 'y2']);
    expect(plan.outputs.map((o) => o.slot)).toEqual([0, 1]);
    const solver = solverOf(executable);
    expect(solver.step().outputs).toEqual({ y1: 1, y2: 2 });

    const gen = generateC99(plan, executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(gen.code).toContain('v[0] = 1.0;');
    expect(gen.code).toContain('v[1] = 2.0;');
    expect(gen.code).toContain('out->y1 = v[0];');
    expect(gen.code).toContain('out->y2 = v[1];');
  });

  it('多输出混合表达式（局部字面量 + const 常量算子）：Observer 分别读到 1 与 6', () => {
    const semantic: Semantic = {
      blocks: [
        {
          id: 'g1',
          type: 'Compute',
          params: { body: 'def g():\n    a = 1\n    b = add(const.k, 2)\n    return a, b' },
        },
        { id: 'oa', type: 'Observer', params: { name: 'a' } },
        { id: 'ob', type: 'Observer', params: { name: 'b' } },
      ],
      lines: [
        { id: 'l0', from: { block: 'g1', port: 'a' }, to: { block: 'oa', port: 'u' } },
        { id: 'l1', from: { block: 'g1', port: 'b' }, to: { block: 'ob', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: { k: 4 } },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    };
    const { plan, executable } = compiled(semantic);
    expectPlanValid(plan, executable);
    // 仅被 Observer 消费的纯常量表达式不进入任何分区，探针按 FunctionSpec.eval 折叠为字面量
    expect(plan.nodes).toEqual([]);
    expect(executable.continuousPlan.nodes).toEqual([]);
    expect(executable.probes.map((p) => [p.id, p.source])).toEqual([
      ['oa', 'lit:1'],
      ['ob', 'lit:6'],
    ]);
    const solver = solverOf(executable);
    solver.step();
    expect(solver.readProbe('oa')).toEqual([1]);
    expect(solver.readProbe('ob')).toEqual([6]);
  });

  it('0 输入发生器驱动的 1/z 闭环：C99 生成等价且节点算子全部来自 FunctionSpec', () => {
    const { plan, executable } = compiled(zeroInputDelayLoopSemantic());
    expectPlanValid(plan, executable);
    expect(plan.nodes.every((n) => n.op !== undefined && functionRegistry.has(n.op))).toBe(true);
    const solver = solverOf(executable);
    expect(solver.run(4).map((s) => s.outputs.y)).toEqual([2, 4, 6, 8]);
    const gen = generateC99(plan, executable);
    expect(gen.invariantIssues).toEqual([]);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
  });
});

describe('Constant / 0 输入发生器的 C99 等价性（runEquivalenceCase）', () => {
  const cases: EquivalenceCase[] = [
    equivalenceCase('constant-output', constantOnlySemantic()),
    equivalenceCase('constant-delay', constantDelayLoopSemantic()),
    equivalenceCase('zero-generator-delay', zeroInputDelayLoopSemantic()),
  ];

  it.each(cases.map((item) => [item.id, item] as const))(
    '%s：解释执行侧与生成代码侧逐位一致',
    (_id, testCase) => {
      const result = runEquivalenceCase(testCase);
      expect(result.comparison.equal, JSON.stringify(result.comparison.firstMismatch ?? {})).toBe(true);
      expect(result.comparison.comparedValues).toBeGreaterThan(0);
      expect(result.evidence.invariantIssues).toEqual([]);
      expect(result.evidence.orderIssues).toEqual([]);
      expect(result.evidence.blockIdSequence).toEqual(result.evidence.expectedBlockIdSequence);
      for (const match of result.evidence.templateMatches) {
        expect(match.found, `${match.nodeId}: ${match.expected}`).toBe(true);
      }
    },
  );
});

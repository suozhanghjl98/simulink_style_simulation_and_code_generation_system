/** 观测器块：端口/编译/探针派生、分组与结果目录 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { blockRegistry, portsForBlock } from '../../packages/blockspecs/src/index';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createSolverRuntimeCore } from '../../runtime/solver/stdio';
import { buildSignalCatalog, enabledProbeIds } from '../../apps/web/src/ui/scope/signals';
import { ScopeController } from '../../apps/web/src/ui/scope/scopeController';

function observerSemantic(): Semantic {
  return {
    blocks: [
      { id: 'i1', type: 'Integrator', params: { x0: 1 } },
      { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return neg(u)' } },
      { id: 'o_x', type: 'Observer', params: { name: '状态 x', group: '状态组' } },
      { id: 'o_y', type: 'Observer', params: { name: '导数', group: '中间量' } },
      { id: 'o_idle', type: 'Observer', params: { name: '未连接', group: '状态组' } },
    ],
    lines: [
      { id: 'L0', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
      { id: 'L1', from: { block: 'i1', port: 'x' }, to: { block: 'c1', port: 'u' } },
      { id: 'L2', from: { block: 'i1', port: 'x' }, to: { block: 'o_x', port: 'u' } },
      { id: 'L3', from: { block: 'c1', port: 'y' }, to: { block: 'o_y', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 0.5 } },
  };
}

describe('Observer 观测器块', () => {
  it('块库：单输入 u、无输出，params 含名称与分组，不参与代码生成', () => {
    const spec = blockRegistry.get('Observer')!;
    expect(spec).toBeDefined();
    expect(spec.displayName).toBe('观测器');
    expect(spec.kind).toBe('observer');
    expect(spec.ports).toEqual([{ name: 'u', direction: 'in', type: 'real' }]);
    expect(portsForBlock(spec, {})).toEqual(spec.ports);
    expect(spec.codegen.enabled).toBe(false);
    expect(spec.params.properties?.name).toBeDefined();
    expect(spec.params.properties?.group).toBeDefined();
  });

  it('编译：只有连接到 Observer.u 的信号成为探针，带名称与分组；计算图不受影响', () => {
    const result = compile(observerSemantic(), { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const probes = result.executable!.probes;
    expect(probes.map((p) => p.id).sort()).toEqual(['o_x', 'o_y']);
    const x = probes.find((p) => p.id === 'o_x')!;
    expect(x.blockId).toBe('o_x');
    expect(x.name).toBe('状态 x');
    expect(x.group).toBe('状态组');
    expect(x.slot).toBeDefined();
    expect(probes.find((p) => p.id === 'o_idle')).toBeUndefined();
  });

  it('结果目录：按观测器分组；未连接观测器不出现；分组/单信号可切换显示', () => {
    const semantic = observerSemantic();
    const catalog = buildSignalCatalog(semantic);
    expect(catalog.probes.map((p) => [p.id, p.label, p.group])).toEqual([
      ['o_x', '状态 x', '状态组'],
      ['o_y', '导数', '中间量'],
    ]);
    expect(enabledProbeIds(catalog)).toEqual(['o_x', 'o_y']);
    expect(catalog.probes.some((p) => p.id === 'o_idle')).toBe(false);

    const controller = new ScopeController({
      createAdapter: () => ({ setData() {}, setSeriesShown() {}, destroy() {} }),
    });
    controller.configure(semantic);
    expect(controller.getGroups()).toEqual(['状态组', '中间量']);
    expect(controller.snapshot().visibleIds).toEqual(['o_x', 'o_y']);
    expect(controller.setGroupEnabled('状态组', false)).toBe(true);
    expect(controller.snapshot().visibleIds).toEqual(['o_y']);
    expect(controller.setGroupEnabled('状态组', true)).toBe(true);
    expect(controller.snapshot().visibleIds.sort()).toEqual(['o_x', 'o_y']);
    expect(controller.setGroupEnabled('不存在', true)).toBe(false);
  });

  it('运行：观测器信号进入帧并按名称/分组保留', async () => {
    const result = compile(observerSemantic(), { cache: false });
    const core = createSolverRuntimeCore({ pixelWidth: 64, maxPoints: 1000 });
    const handle = await core.create(result.executable!, { type: 'ode45', h: 0.1, absTol: 1e-6, relTol: 1e-6 });
    core.init(handle);
    const frame = core.advance(handle, { n_steps: 5 });
    const ids = frame.signals.map((s) => s.id).sort();
    expect(ids).toEqual(['o_x', 'o_y']);
    const x = frame.signals.find((s) => s.id === 'o_x')!;
    expect(x.name).toBe('状态 x');
    expect(x.group).toBe('状态组');
    core.close(handle);
  });

  it('纯观测连续支路：不含状态更新/对外输出的 Compute 链仍真实求值并绑定探针', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'int1', type: 'Integrator', params: { x0: 0 } },
        { id: 'c_one', type: 'Constant', params: { value: 1 } },
        { id: 'c_zero', type: 'Constant', params: { value: 0 } },
        { id: 'sin1', type: 'Compute', params: { body: 'def f(x):\n    return sin(x)' } },
        { id: 'max1', type: 'Compute', params: { body: 'def func(x, y):\n    return max(x, y)' } },
        { id: 'obs', type: 'Observer', params: { name: 'max' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'c_one', port: 'y' }, to: { block: 'int1', port: 'dx/dt' } },
        { id: 'L1', from: { block: 'int1', port: 'x' }, to: { block: 'sin1', port: 'x' } },
        { id: 'L2', from: { block: 'sin1', port: 'y' }, to: { block: 'max1', port: 'y' } },
        { id: 'L3', from: { block: 'c_zero', port: 'y' }, to: { block: 'max1', port: 'x' } },
        { id: 'L4', from: { block: 'max1', port: 'y_1' }, to: { block: 'obs', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 0.2 } },
      outputs: [],
    };
    const result = compile(semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.plans!.continuous.nodes.map((n) => n.op)).toEqual(expect.arrayContaining(['sin', 'max']));
    const probe = result.executable!.probes.find((p) => p.id === 'obs')!;
    expect(probe.partition).toBe('continuous');
    expect(probe.slot).toBeDefined();

    const solver = createEulerSolver(result.executable!, {
      continuousEval: createInterpreter(result.plans!.continuous).eval,
      discreteEval: createInterpreter(result.plans!.discrete).eval,
    });
    const steps = solver.run(20);
    steps.forEach((step, n) => {
      expect(step.probes.obs).toBeCloseTo(Math.max(0, Math.sin(n * 0.01)), 12);
    });
  });

  it('纯观测离散支路：只被 Observer 消费的 1/z 下游算子仍进入离散分区', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'c2', type: 'Constant', params: { value: 2 } },
        { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
        { id: 'mul3', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 3)' } },
        { id: 'obs', type: 'Observer', params: { name: 'y' } },
      ],
      lines: [
        { id: 'L0', from: { block: 'c2', port: 'y' }, to: { block: 'd1', port: 'u' } },
        { id: 'L1', from: { block: 'd1', port: 'y' }, to: { block: 'mul3', port: 'u' } },
        { id: 'L2', from: { block: 'mul3', port: 'y' }, to: { block: 'obs', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 0.5 } },
      outputs: [],
    };
    const result = compile(semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.plans!.discrete.nodes.map((n) => n.op)).toContain('mul');
    const probe = result.executable!.probes.find((p) => p.id === 'obs')!;
    expect(probe.partition).toBe('discrete');
    expect(probe.slot).toBeDefined();

    const solver = createEulerSolver(result.executable!, {
      continuousEval: createInterpreter(result.plans!.continuous).eval,
      discreteEval: createInterpreter(result.plans!.discrete).eval,
    });
    expect(solver.run(5).map((s) => s.probes.obs)).toEqual([0, 6, 6, 6, 6]);
  });
});

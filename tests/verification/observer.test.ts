/** 观测器块：端口/编译/探针派生、分组与结果目录 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { blockRegistry, portsForBlock } from '../../packages/blockspecs/src/index';
import { compile } from '../../packages/compiler/src/index';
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
});

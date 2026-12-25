/**
 * 使能子系统端到端审查用例：
 *  - 检查器默认禁止（无 enable 时端口/产物不变）
 *  - 自动生成的 en 输入位于所有输入最前
 *  - 内部允许读取全局 From，禁止写入全局 Goto（E_ENABLE_GLOBAL_GOTO）
 *  - statesWhenEnabling='hold' / 'reset' 在禁用→使能时的仿真行为
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Semantic, SubsystemDef } from '@ode/contracts';
import { subsystemPorts } from '../../packages/blockspecs/src/blockPorts';
import { parseOdem } from '../../apps/web/src/projectFormat';
import { compileSemantic, compiledSemantic, solverOf } from './support';

function model(enable: SubsystemDef['enable'], globalGotoInside = false): Semantic {
  const insideBlocks: SubsystemDef['blocks'] = [
    { id: 'from_u', type: 'From', params: { tag: 'u_tag' } },
    { id: 'sum', type: 'Compute', params: { body: 'def f(a, b):\n    return add(a, b)' } },
    { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
    { id: 'out_y', type: 'Outport', params: { name: 'y' } },
  ];
  const insideLines: SubsystemDef['lines'] = [
    { id: 's0', from: { block: 'from_u', port: 'y' }, to: { block: 'sum', port: 'a' } },
    { id: 's1', from: { block: 'd1', port: 'y' }, to: { block: 'sum', port: 'b' } },
    { id: 's2', from: { block: 'sum', port: 'y' }, to: { block: 'd1', port: 'u' } },
    { id: 's3', from: { block: 'd1', port: 'y' }, to: { block: 'out_y', port: 'u' } },
  ];
  if (globalGotoInside) {
    insideBlocks.push({ id: 'g_bad', type: 'Goto', params: { tag: 'bad_tag', scope: 'global' } });
    insideLines.push({ id: 's4', from: { block: 'd1', port: 'y' }, to: { block: 'g_bad', port: 'u' } });
  }
  return {
    blocks: [
      { id: 'u', type: 'Constant', params: { value: 2 } },
      { id: 'g_u', type: 'Goto', params: { tag: 'u_tag', scope: 'global' } },
      // 根层方波使能：en_d1 初值 0，每拍取反，产生 0,1,0,1,...
      { id: 'en_d1', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
      { id: 'en_inv', type: 'Compute', params: { body: 'def f(a):\n    return sub(1.0, a)' } },
      { id: 'sub', type: 'Subsystem', params: { definition: 'def_acc' } },
      { id: 'obs', type: 'Observer', params: { name: 'out_acc' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'u', port: 'y' }, to: { block: 'g_u', port: 'u' } },
      { id: 'l1', from: { block: 'en_d1', port: 'y' }, to: { block: 'en_inv', port: 'a' } },
      { id: 'l2', from: { block: 'en_inv', port: 'y' }, to: { block: 'en_d1', port: 'u' } },
      { id: 'l3', from: { block: 'en_d1', port: 'y' }, to: { block: 'sub', port: 'en' } },
      { id: 'l4', from: { block: 'sub', port: 'y' }, to: { block: 'obs', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'out_acc' }] },
    outputs: [{ name: 'out_acc' }],
    config: { solver: { type: 'fixed-step-euler', h: 0.1, stop: 1 } },
    subsystems: {
      def_acc: { ...(enable ? { enable } : {}), blocks: insideBlocks, lines: insideLines },
    },
  };
}

describe('使能子系统端到端契约', () => {
  it('默认禁止：无 enable 时无合成使能端口，端口派生与现状一致', () => {
    const def = model(undefined).subsystems!.def_acc;
    expect(def.enable).toBeUndefined();
    expect(subsystemPorts(def).map((p) => [p.name, p.direction])).toEqual([['y', 'out']]);
  });

  it('开启后自动生成的 en 置于所有输入最前；内部读全局 From 合法', () => {
    const def = model({ statesWhenEnabling: 'reset' }).subsystems!.def_acc;
    const ports = subsystemPorts(def);
    expect(ports[0]).toMatchObject({ name: 'en', direction: 'in', type: 'boolean', role: 'enable' });
    expect(ports.filter((p) => p.direction === 'in')).toHaveLength(1);

    const c = compiledSemantic(model({ statesWhenEnabling: 'reset' }));
    expect(c.result.ok).toBe(true);
    expect(c.result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(c.executable.guards?.length).toBe(1);
  });

  it('使能区域内写入全局 Goto 被阻断并给出 E_ENABLE_GLOBAL_GOTO', () => {
    const c = compileSemantic(model({ statesWhenEnabling: 'hold' }, true));
    expect(c.ok).toBe(false);
    expect(c.diagnostics.some((d) => d.code === 'E_ENABLE_GLOBAL_GOTO')).toBe(true);
  });

  it('statesWhenEnabling=reset：禁用→使能首拍状态回到 x0，禁用步输出保持', () => {
    const c = compiledSemantic(model({ statesWhenEnabling: 'reset' }));
    expect(c.result.ok).toBe(true);
    const ys = solverOf(c).run(6).map((s) => s.outputs.out_acc);
    // 使能交替 0,1,0,1,0,1；半拍执行累加，禁用拍保持：reset 下每次使能首拍均为 2
    expect(ys).toEqual([0, 2, 2, 2, 2, 2]);
  });

  it('statesWhenEnabling=hold：重新使能后状态连续累加', () => {
    const c = compiledSemantic(model({ statesWhenEnabling: 'hold' }));
    expect(c.result.ok).toBe(true);
    const ys = solverOf(c).run(6).map((s) => s.outputs.out_acc);
    expect(ys).toEqual([0, 2, 2, 4, 4, 6]);
  });

  it('标量 Constant 块不得降级为 0：常值 1 驱动的时间积分器正常推进', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'c1', type: 'Constant', params: { value: 1 } },
        { id: 'clk', type: 'Integrator', params: { x0: 0 } },
        { id: 'obs_t', type: 'Observer', params: { name: 't' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'clk', port: 'dx/dt' } },
        { id: 'l2', from: { block: 'clk', port: 'x' }, to: { block: 'obs_t', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 0.1 } },
    };
    const c = compiledSemantic(semantic);
    expect(c.result.ok).toBe(true);
    const steps = solverOf(c).run(10);
    expect(steps[9].probes.obs_t).toBeCloseTo(0.09, 6);
  });

  it('守卫域输出槽位独立且 disabledOutput=reset 在禁用步归零', () => {
    const semantic = pulseSemantic({ statesWhenEnabling: 'hold', disabledOutput: 'reset', initialOutput: 0 });
    const c = compiledSemantic(semantic);
    expect(c.result.ok).toBe(true);
    const steps = solverOf(c).run(300);
    // 1.0~2.0 使能：plant 积分增长；2.1 之后已禁用：u 归零、plant 停止增长
    expect(steps[150].probes.obs_y).toBeGreaterThan(0.5);
    const yAtDisable = steps[215].probes.obs_y;
    expect(steps[215].probes.obs_u).toBe(0);
    expect(steps[299].probes.obs_y).toBeCloseTo(yAtDisable, 6);
  });

  it('默认 disabledOutput=hold：输出保持值与内部状态独立存储，禁用后对象收敛到保持值', () => {
    const semantic = pulseSemantic({ statesWhenEnabling: 'hold' });
    const c = compiledSemantic(semantic);
    expect(c.result.ok).toBe(true);
    const guard = c.executable.guards![0];
    expect(guard.statesWhenEnabling).toBe('hold');
    expect(guard.disabledOutput).toBe('hold');
    expect(guard.initialOutput).toBe(0);

    const solver = solverOf(c);
    expect(solver.state.guardHold).toBeDefined();
    const steps = solver.run(300);
    const uAtDisable = steps[215].probes.obs_u;
    expect(uAtDisable).toBeGreaterThan(0.5);
    // 输出保持值与内部状态分离：禁用后保持寄存器冻结，且与探针值一致
    expect(solver.state.guardHold![guard.guard]?.[0]).toBeCloseTo(uAtDisable, 10);
    expect(steps[299].probes.obs_u).toBeCloseTo(uAtDisable, 10);
    // 下游连续积分器以保持寄存器为输入：禁用后以恒定斜率 uAtDisable 线性积分
    const slope = (steps[299].probes.obs_y - steps[215].probes.obs_y) /
      (steps[299].time - steps[215].time);
    expect(slope).toBeCloseTo(uAtDisable, 6);
  });

  it('demo-submodule-enable-delay：2.5 s 禁用后 u 保持、y 收敛到 u（默认策略）', () => {
    const text = readFileSync(fileURLToPath(new URL('../../examples/demo-submodule-enable-delay.odem', import.meta.url)), 'utf8');
    const parsed = parseOdem(text);
    expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true);
    if (!parsed.ok) return;
    const c = compiledSemantic(parsed.document.semantic as Semantic);
    const guard = c.executable.guards![0];
    expect(guard.statesWhenEnabling).toBe('hold');
    expect(guard.disabledOutput).toBe('hold');
    expect(guard.initialOutput).toBe(0);
    expect(guard.outportSources.every((o) => o.initialOutput === 0)).toBe(true);
    const steps = solverOf(c).run(20000);
    const uAtDisable = steps[10000].probes.obs_u;
    const uEnd = steps[19999].probes.obs_u;
    expect(uAtDisable).toBeGreaterThan(0.5);
    expect(uEnd).toBeCloseTo(uAtDisable, 10);
    expect(steps[19999].probes.obs_y).toBeCloseTo(uEnd, 2);
  });
});

function pulseSemantic(enable: SubsystemDef['enable']): Semantic {
  return {
    blocks: [
      { id: 'c1', type: 'Constant', params: { value: 1 } },
      { id: 'clk', type: 'Integrator', params: { x0: 0 } },
      { id: 'en_raw', type: 'Compute', params: { body: 'def f(t):\n    return (t >= 1.0) == (t <= 2.0)' } },
      { id: 'en_hold', type: 'ZOH', params: { ts: 0.1 } },
      { id: 'r_hold', type: 'ZOH', params: { ts: 0.1 } },
      { id: 'sub', type: 'Subsystem', params: { definition: 'def_pulse' } },
      { id: 'plant', type: 'Integrator', params: { x0: 0 } },
      { id: 'obs_u', type: 'Observer', params: { name: 'u' } },
      { id: 'obs_y', type: 'Observer', params: { name: 'y' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'c1', port: 'y' }, to: { block: 'clk', port: 'dx/dt' } },
      { id: 'l1', from: { block: 'clk', port: 'x' }, to: { block: 'en_raw', port: 't' } },
      { id: 'l2', from: { block: 'en_raw', port: 'y' }, to: { block: 'en_hold', port: 'u' } },
      { id: 'l3', from: { block: 'en_hold', port: 'y' }, to: { block: 'sub', port: 'en' } },
      { id: 'l4', from: { block: 'clk', port: 'x' }, to: { block: 'r_hold', port: 'u' } },
      { id: 'l4b', from: { block: 'r_hold', port: 'y' }, to: { block: 'sub', port: 'r' } },
      { id: 'l5', from: { block: 'sub', port: 'u' }, to: { block: 'plant', port: 'dx/dt' } },
      { id: 'l6', from: { block: 'sub', port: 'u' }, to: { block: 'obs_u', port: 'u' } },
      { id: 'l7', from: { block: 'plant', port: 'x' }, to: { block: 'obs_y', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    outputs: [{ name: 'y' }],
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 3 } },
    subsystems: {
      def_pulse: {
        ...(enable ? { enable } : {}),
        blocks: [
          { id: 'in_r', type: 'Inport', params: { name: 'r' } },
          { id: 'calc_u', type: 'Compute', params: { body: 'def f(r):\n    return r' } },
          { id: 'out_u', type: 'Outport', params: { name: 'u' } },
        ],
        lines: [
          { id: 's0', from: { block: 'in_r', port: 'y' }, to: { block: 'calc_u', port: 'r' } },
          { id: 's1', from: { block: 'calc_u', port: 'y' }, to: { block: 'out_u', port: 'u' } },
        ],
      },
    },
  };
}

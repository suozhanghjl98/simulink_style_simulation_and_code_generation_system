/**
 * 使能子系统端到端审查用例：
 *  - 检查器默认禁止（无 enable 时端口/产物不变）
 *  - 自动生成的 en 输入位于所有输入最前
 *  - 内部允许读取全局 From，禁止写入全局 Goto（E_ENABLE_GLOBAL_GOTO）
 *  - statesWhenEnabling='hold' / 'reset' 在禁用→使能时的仿真行为
 */
import { describe, expect, it } from 'vitest';
import type { Semantic, SubsystemDef } from '@ode/contracts';
import { subsystemPorts } from '../../packages/blockspecs/src/blockPorts';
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
});

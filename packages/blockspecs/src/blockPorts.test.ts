/** 统一端口派生：Subsystem 动态端口（按块 ID 稳定排序）与 Inport/Outport 固定端口。 */
import { describe, expect, it } from 'vitest';
import type { Semantic, SemanticBlock, SubsystemDef } from '@ode/contracts';
import { blockRegistry, createBlockRegistry } from './registry';
import { BLOCK_SPEC_LIST } from './blocks';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  portLabelName,
  resolveBlockPorts,
  subsystemPorts,
} from './blockPorts';

function semanticWith(def: SubsystemDef): Semantic {
  return {
    blocks: [],
    lines: [],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler' } },
    subsystems: { d: def },
  };
}

describe('resolveBlockPorts', () => {
  it('Subsystem 端口由定义内标签派生：Inport → 输入端口、Outport → 输出端口，按块 ID 排序', () => {
    const def: SubsystemDef = {
      blocks: [
        { id: 'o2', type: 'Outport', params: { name: ' beta ' } },
        { id: 'i2', type: 'Inport', params: { name: 'gamma' } },
        { id: 'i1', type: 'Inport', params: { name: 'alpha' } },
        { id: 'i3', type: 'Inport', params: { name: 'delta' } },
        { id: 'o1', type: 'Outport', params: { name: 'omega' } },
        { id: 'g', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [],
    };
    const semantic = semanticWith(def);
    const sub: SemanticBlock = { id: 'sub', type: 'Subsystem', params: { definition: 'd' } };
    const ports = resolveBlockPorts(sub, semantic, blockRegistry);
    expect(ports).toEqual([
      { name: 'alpha', direction: 'in', type: 'real' },
      { name: 'gamma', direction: 'in', type: 'real' },
      { name: 'delta', direction: 'in', type: 'real' },
      { name: 'omega', direction: 'out', type: 'real' },
      { name: 'beta', direction: 'out', type: 'real' },
    ]);
    expect(subsystemPorts(def)).toEqual(ports);
  });

  it('封装端口按 params.order 升序排列；未设置排在已设置之后，同值按块 ID 稳定裁决', () => {
    const def: SubsystemDef = {
      blocks: [
        { id: 'i3', type: 'Inport', params: { name: 'c' } },
        { id: 'i2', type: 'Inport', params: { name: 'b', order: 2 } },
        { id: 'i1', type: 'Inport', params: { name: 'a', order: 1 } },
        { id: 'i4', type: 'Inport', params: { name: 'd', order: 2 } },
        { id: 'i5', type: 'Inport', params: { name: 'e', order: 0 } },
        { id: 'o2', type: 'Outport', params: { name: 'q' } },
        { id: 'o1', type: 'Outport', params: { name: 'p', order: 1 } },
        { id: 'o3', type: 'Outport', params: { name: 'r', order: 1 } },
      ],
      lines: [],
    };
    const ports = subsystemPorts(def);
    expect(ports).toEqual([
      { name: 'a', direction: 'in', type: 'real' },
      { name: 'b', direction: 'in', type: 'real' },
      { name: 'd', direction: 'in', type: 'real' },
      // order=0 不满足 Schema（minimum 1），按未设置处理，与 c 同按块 ID 排序
      { name: 'c', direction: 'in', type: 'real' },
      { name: 'e', direction: 'in', type: 'real' },
      { name: 'p', direction: 'out', type: 'real' },
      { name: 'r', direction: 'out', type: 'real' },
      { name: 'q', direction: 'out', type: 'real' },
    ]);
    expect(resolveBlockPorts({ id: 'sub', type: 'Subsystem', params: { definition: 'd' } }, semanticWith(def), blockRegistry)).toEqual(ports);
  });

  it('Inport 固定输出端口 y，Outport 固定输入端口 u（标签名不改变端口名）', () => {
    const semantic = semanticWith({ blocks: [], lines: [] });
    const inBlock: SemanticBlock = { id: 'i', type: 'Inport', params: { name: 'anything' } };
    const outBlock: SemanticBlock = { id: 'o', type: 'Outport', params: { name: 'anything' } };
    expect(resolveBlockPorts(inBlock, semantic, blockRegistry)).toEqual([
      { name: INPORT_OUTPUT_PORT, direction: 'out', type: 'real' },
    ]);
    expect(resolveBlockPorts(outBlock, semantic, blockRegistry)).toEqual([
      { name: OUTPORT_INPUT_PORT, direction: 'in', type: 'real' },
    ]);
    expect(INPORT_OUTPUT_PORT).toBe('y');
    expect(OUTPORT_INPUT_PORT).toBe('u');
  });

  it('普通块保持既有 portsForBlock 口径；缺失定义/未知类型退化为空端口', () => {
    const semantic = semanticWith({ blocks: [], lines: [] });
    const integrator: SemanticBlock = { id: 'int', type: 'Integrator', params: { x0: 0 } };
    expect(resolveBlockPorts(integrator, semantic, blockRegistry)).toEqual(
      blockRegistry.get('Integrator')!.ports.map((p) => ({ ...p })),
    );
    const compute: SemanticBlock = {
      id: 'c',
      type: 'Compute',
      params: { body: 'def f(u, v):\n    return add(u, v)' },
    };
    expect(resolveBlockPorts(compute, semantic, blockRegistry)).toEqual([
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'v', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ]);
    expect(
      resolveBlockPorts({ id: 's', type: 'Subsystem', params: { definition: 'ghost' } }, semantic, blockRegistry),
    ).toEqual([]);
    expect(resolveBlockPorts({ id: 'x', type: 'Mystery' as never, params: {} }, semantic, blockRegistry)).toEqual([]);
  });

  it('标签名去首尾空白；空参数标签不产生非法端口名', () => {
    expect(portLabelName({ id: 'i', type: 'Inport', params: { name: '  p1  ' } })).toBe('p1');
    expect(portLabelName({ id: 'i', type: 'Inport', params: {  } })).toBe('');
    const ports = subsystemPorts({
      blocks: [{ id: 'i', type: 'Inport', params: { name: '   ' } }],
      lines: [],
    });
    expect(ports).toEqual([{ name: '', direction: 'in', type: 'real' }]);
  });

  it('结构块可从 blockRegistry 解析但不在 list()/块库暴露；自定义注册表工厂兼容', () => {
    expect(blockRegistry.has('Subsystem')).toBe(true);
    expect(blockRegistry.get('Inport')?.ports[0]?.name).toBe('y');
    expect(blockRegistry.get('Outport')?.ports[0]?.name).toBe('u');
    for (const id of ['Subsystem', 'Inport', 'Outport']) {
      expect(blockRegistry.list().some((spec) => spec.id === id)).toBe(false);
    }
    expect(blockRegistry.list().map((spec) => spec.id)).toEqual(BLOCK_SPEC_LIST.map((spec) => spec.id));
    const custom = createBlockRegistry(BLOCK_SPEC_LIST);
    expect(custom.has('Subsystem')).toBe(false);
    expect(custom.get('Subsystem')).toBeUndefined();
  });
});

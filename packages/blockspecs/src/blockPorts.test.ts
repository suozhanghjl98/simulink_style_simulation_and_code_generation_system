/** 统一端口派生：Subsystem 动态端口（按块 ID 稳定排序）与 Inport/Outport 固定端口。 */
import { describe, expect, it } from 'vitest';
import type { Semantic, SemanticBlock, SubsystemDef } from '@ode/contracts';
import { blockRegistry, createBlockRegistry } from './registry';
import { BLOCK_SPEC_LIST } from './blocks';
import {
  INPORT_OUTPUT_PORT,
  OUTPORT_INPUT_PORT,
  orderedPortLabelIds,
  portLabelName,
  portLabelRank,
  reorderPortLabels,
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

  it('端口位次重排采用插入式顺移：1,2,3,4,5 中把第 4 位移到第 2 位 → 1,4,2,3,5', () => {
    const def: SubsystemDef = {
      blocks: [
        { id: 'p1', type: 'Inport', params: { name: 'in1', order: 1 } },
        { id: 'p2', type: 'Inport', params: { name: 'in2', order: 2 } },
        { id: 'p3', type: 'Inport', params: { name: 'in3', order: 3 } },
        { id: 'p4', type: 'Inport', params: { name: 'in4', order: 4 } },
        { id: 'p5', type: 'Inport', params: { name: 'in5', order: 5 } },
        { id: 'o1', type: 'Outport', params: { name: 'out1', order: 1 } },
        { id: 'o2', type: 'Outport', params: { name: 'out2', order: 2 } },
      ],
      lines: [],
    };
    expect(orderedPortLabelIds(def, 'Inport')).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(portLabelRank(def, 'Inport', 'p4')).toBe(4);
    expect(reorderPortLabels(def, 'Inport', 'p4', 2)).toEqual([
      { blockId: 'p1', order: 1 },
      { blockId: 'p4', order: 2 },
      { blockId: 'p2', order: 3 },
      { blockId: 'p3', order: 4 },
      { blockId: 'p5', order: 5 },
    ]);
    // 向后移动同样顺移中间端口；Outport 独立不受影响
    expect(reorderPortLabels(def, 'Inport', 'p2', 4).map((u) => u.blockId)).toEqual([
      'p1', 'p3', 'p4', 'p2', 'p5',
    ]);
    expect(reorderPortLabels(def, 'Outport', 'o2', 1)).toEqual([
      { blockId: 'o2', order: 1 },
      { blockId: 'o1', order: 2 },
    ]);
    expect(portLabelRank(def, 'Outport', 'o1')).toBe(1);
    expect(portLabelRank(def, 'Inport', 'o1')).toBeUndefined();
    expect(reorderPortLabels(def, 'Inport', 'ghost', 1)).toEqual([]);
    expect(reorderPortLabels(def, 'Inport', 'p1', 0)).toEqual([]);
  });

  it('未设置 order 的稀疏模型按当前显示位次重排为 1..N，新增端口取最大 order + 1 排在最后', () => {
    const def: SubsystemDef = {
      blocks: [
        { id: 'p1', type: 'Inport', params: { name: 'in1' } },
        { id: 'p2', type: 'Inport', params: { name: 'in2', order: 10 } },
        { id: 'p3', type: 'Inport', params: { name: 'in3', order: 20 } },
      ],
      lines: [],
    };
    expect(orderedPortLabelIds(def, 'Inport')).toEqual(['p2', 'p3', 'p1']);
    expect(reorderPortLabels(def, 'Inport', 'p1', 2)).toEqual([
      { blockId: 'p2', order: 1 },
      { blockId: 'p1', order: 2 },
      { blockId: 'p3', order: 3 },
    ]);
  });
});

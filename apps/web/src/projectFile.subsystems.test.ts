/** 工程文件：子模块定义/视图的保存加载往返与非法结构校验。 */
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { parseProject, serializeProject } from './projectFile';

function projectWithSubsystem(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_sub_project',
    name: '含子模块工程',
    semantic: {
      blocks: [
        { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'sub1', type: 'Subsystem', params: { definition: 'd1' } },
        { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'sub1', port: 'in1' } },
        { id: 'l2', from: { block: 'sub1', port: 'out1' }, to: { block: 'dst', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      subsystems: {
        d1: {
          name: '内环',
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1', order: 1 } },
            { id: 'g1', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1', order: 1 } },
          ],
          lines: [
            { id: 'm1', from: { block: 'i1', port: 'y' }, to: { block: 'g1', port: 'u' } },
            { id: 'm2', from: { block: 'g1', port: 'y' }, to: { block: 'o1', port: 'u' } },
          ],
        },
      },
    },
    view: {
      nodes: [
        { id: 'src', x: 40, y: 40 },
        { id: 'sub1', x: 240, y: 40, label: '内环模块' },
        { id: 'dst', x: 440, y: 40 },
      ],
      edges: [{ id: 'l1', points: [[200, 80], [240, 80]] }],
      annotations: [{ id: 'a1', text: '封装内环', x: 10, y: 10 }],
      subsystems: {
        d1: {
          nodes: [
            { id: 'i1', x: 0, y: 40, w: 140, h: 60 },
            { id: 'g1', x: 180, y: 40, w: 160, h: 80 },
            { id: 'o1', x: 360, y: 40, w: 140, h: 60 },
          ],
          edges: [{ id: 'm1', points: [[140, 70], [180, 70]] }],
        },
      },
    },
  };
}

describe('projectFile：子模块保存加载往返', () => {
  it('serialize → parse 完整保留定义、接口标签、内部视图几何、父级实例与连线', () => {
    const project = projectWithSubsystem();
    const text = serializeProject(project);
    const parsed = parseProject(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document).toEqual(project);
    expect(parsed.document.semantic.subsystems?.d1?.name).toBe('内环');
    expect(parsed.document.semantic.subsystems?.d1?.blocks.map((b) => b.type)).toEqual([
      'Inport', 'Compute', 'Outport',
    ]);
    expect(parsed.document.view?.subsystems?.d1?.nodes).toEqual(project.view?.subsystems?.d1?.nodes);
    expect(parsed.document.view?.nodes?.find((n) => n.id === 'sub1')?.label).toBe('内环模块');
  });

  it('旧工程（无 subsystems 字段）仍可加载', () => {
    const legacy = {
      schemaVersion: '0.2',
      id: 'legacy',
      name: '旧工程',
      semantic: {
        blocks: [{ id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return u' } }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler' } },
      },
    };
    const parsed = parseProject(JSON.stringify(legacy));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.document).toEqual(legacy);
  });

  it('非法 semantic.subsystems 结构返回可读错误', () => {
    const project = projectWithSubsystem();
    const badShape = structuredClone(project) as any;
    badShape.semantic.subsystems = [];
    const r1 = parseProject(JSON.stringify(badShape));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('semantic.subsystems');

    const badDef = structuredClone(project) as any;
    badDef.semantic.subsystems.d1 = { blocks: {}, lines: [] };
    const r2 = parseProject(JSON.stringify(badDef));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain('semantic.subsystems[d1].blocks');

    const badLines = structuredClone(project) as any;
    badLines.semantic.subsystems.d1.lines = 'none';
    const r3 = parseProject(JSON.stringify(badLines));
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain('lines');

    const notObject = structuredClone(project) as any;
    notObject.semantic.subsystems.d1 = 'oops';
    const r4 = parseProject(JSON.stringify(notObject));
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error).toContain('必须是对象');
  });

  it('非法 view.subsystems 结构返回可读错误', () => {
    const project = projectWithSubsystem();
    const badView = structuredClone(project) as any;
    badView.view.subsystems = 'invalid';
    const r1 = parseProject(JSON.stringify(badView));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('view.subsystems');

    const badSubView = structuredClone(project) as any;
    badSubView.view.subsystems.d1 = [];
    const r2 = parseProject(JSON.stringify(badSubView));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain('view.subsystems[d1]');

    const badNodes = structuredClone(project) as any;
    badNodes.view.subsystems.d1.nodes = 'none';
    const r3 = parseProject(JSON.stringify(badNodes));
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain('view.subsystems[d1].nodes');
  });
});

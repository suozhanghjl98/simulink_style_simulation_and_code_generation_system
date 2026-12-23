/** 子模块契约：Schema 接受可选 subsystems / view.subsystems；语义哈希纳入定义且不读视图。 */
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from './model';
import { normalizeSemantic, semanticHash } from './semanticHash';
import { validateModelDocument } from './schema';

function baseDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_sub',
    name: 'subsystem-contract',
    semantic: {
      blocks: [
        { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'sub', port: 'in1' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      subsystems: {
        d1: {
          name: '子系统一',
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'g1', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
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
        { id: 'sub', x: 260, y: 40 },
      ],
      edges: [],
      subsystems: {
        d1: {
          nodes: [
            { id: 'i1', x: 0, y: 40 },
            { id: 'g1', x: 180, y: 40 },
          ],
          edges: [{ id: 'm1', points: [[10, 10], [20, 20]] }],
        },
      },
    },
  };
}

describe('子模块 Schema 与哈希', () => {
  it('ModelDocument Schema 接受含 subsystems / view.subsystems 的文档，旧工程仍合法', () => {
    const doc = baseDocument();
    expect(validateModelDocument(doc).valid).toBe(true);
    const legacy = structuredClone(doc) as ModelDocument;
    delete legacy.semantic.subsystems;
    if (legacy.view) delete legacy.view.subsystems;
    expect(validateModelDocument(legacy).valid).toBe(true);
  });

  it('非法子系统结构（blocks 非数组 / 未知块类型）被 Schema 拒绝并给出路径', () => {
    const bad = structuredClone(baseDocument()) as any;
    bad.semantic.subsystems.d1.blocks = {};
    const report = validateModelDocument(bad);
    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.path.startsWith('/semantic/subsystems/d1/blocks'))).toBe(true);

    const badType = structuredClone(baseDocument()) as any;
    badType.semantic.subsystems.d1.blocks[1].type = 'NotAType';
    const report2 = validateModelDocument(badType);
    expect(report2.valid).toBe(false);
    expect(report2.errors.some((e) => e.path === '/semantic/subsystems/d1/blocks/1/type')).toBe(true);
  });

  it('语义哈希纳入 subsystems：修改子模块内部块/参数/连线会改变哈希', () => {
    const base = baseDocument();
    const hash = semanticHash(base);
    const changedParam = structuredClone(base);
    changedParam.semantic.subsystems!.d1.blocks[1].params = { body: 'def f(u):\n    return add(u, 2)' };
    expect(semanticHash(changedParam)).not.toBe(hash);

    const changedLine = structuredClone(base);
    changedLine.semantic.subsystems!.d1.lines.push({
      id: 'm3',
      from: { block: 'i1', port: 'y' },
      to: { block: 'o1', port: 'u' },
    });
    expect(semanticHash(changedLine)).not.toBe(hash);

    const changedLabel = structuredClone(base);
    changedLabel.semantic.subsystems!.d1.blocks[0].params = { name: 'renamed' };
    expect(semanticHash(changedLabel)).not.toBe(hash);
  });

  it('view.subsystems 与几何/折点/名称不参与哈希；定义/内部数组顺序无关', () => {
    const base = baseDocument();
    const hash = semanticHash(base);
    const perturbed = structuredClone(base);
    perturbed.view!.subsystems!.d1.nodes![0].x = 999;
    perturbed.view!.subsystems!.d1.edges = [{ id: 'm1', points: [[7, 8]] }];
    perturbed.view!.subsystems!.d1.annotations = [{ id: 'a1', text: 'note', x: 1, y: 2 }];
    expect(semanticHash(perturbed)).toBe(hash);

    const withoutViews = structuredClone(base);
    delete withoutViews.view;
    expect(semanticHash(withoutViews)).toBe(hash);

    const reordered: ModelDocument = structuredClone(base);
    reordered.semantic.subsystems!.d1.blocks.reverse();
    reordered.semantic.subsystems!.d1.lines.reverse();
    expect(semanticHash(reordered)).toBe(hash);
  });

  it('无 subsystems 时规范化结果不出现 subsystems 字段（旧哈希口径稳定）', () => {
    const doc = baseDocument();
    delete doc.semantic.subsystems;
    const normalized = normalizeSemantic(doc.semantic);
    expect('subsystems' in normalized).toBe(false);
    const withSub = normalizeSemantic(baseDocument().semantic);
    expect(Object.keys(withSub.subsystems ?? {})).toEqual(['d1']);
    expect(withSub.subsystems?.d1.blocks.map((b) => b.id)).toEqual(['g1', 'i1', 'o1']);
  });
});

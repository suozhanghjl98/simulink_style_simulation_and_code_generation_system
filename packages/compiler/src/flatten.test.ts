/**
 * T03 单测：Goto/From 展平与边表规范化。
 * 全部使用自建 NormalizedSemantic fixture，不依赖 T02 的 validate / normalizeSemantic 实现。
 */
import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_CODES,
  type Diagnostic,
  type Line,
  type NormalizedSemantic,
  type SemanticBlock,
} from '@ode/contracts';
import { collectGotoTags, flatten } from './flatten';

/* ------------------------------- fixture 工具 ------------------------------- */

function block(
  id: string,
  type: SemanticBlock['type'],
  params: Record<string, unknown> = {},
): SemanticBlock {
  return { id, type, params };
}

function line(
  id: string,
  fromBlock: string,
  fromPort: string,
  toBlock: string,
  toPort: string,
  extra: Partial<Line> = {},
): Line {
  return {
    id,
    from: { block: fromBlock, port: fromPort },
    to: { block: toBlock, port: toPort },
    ...extra,
  };
}

/** 构造 T00 冻结的 NormalizedSemantic，公共段在等价模型之间保持一致 */
function ns(blocks: SemanticBlock[], lines: Line[]): NormalizedSemantic {
  return {
    blocks,
    lines,
    boundaries: {
      inputs: [{ name: 'u', type: 'real' }],
      constants: { T: 0.01 },
    },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.001 },
      probes: [{ signal: 'e0', name: 'x' }],
    },
    constants: { T: 0.01 },
    outputs: [{ name: 'y' }],
    blockOrder: blocks.map((b) => b.id),
    lineOrder: lines.map((l) => l.id),
  };
}

function tagErrors(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.filter((d) => d.code === DIAGNOSTIC_CODES.E_GOTO_TAG);
}

function hasTagError(diagnostics: readonly Diagnostic[], fragment: string): boolean {
  return tagErrors(diagnostics).some((d) => d.message.includes(fragment));
}

/** 基础等价对：一个 Goto + 一个 From vs 一条直接连线 */
function basicPair(): [NormalizedSemantic, NormalizedSemantic] {
  return [
    ns(
      [
        block('b1', 'Integrator', { x0: 0 }),
        block('b2', 'Compute', { expr: 'x' }),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u', { type: 'real', dimension: 1 }),
        line('lf', 'f1', 'y', 'b2', 'x', { type: 'real', dimension: 1 }),
      ],
    ),
    ns(
      [block('b1', 'Integrator', { x0: 0 }), block('b2', 'Compute', { expr: 'x' })],
      [line('l1', 'b1', 'y', 'b2', 'x', { type: 'real', dimension: 1 })],
    ),
  ];
}

describe('flatten —— Goto/From 展平与直接连线等价', () => {
  it('Goto/From 模型与等价直接连线模型展平后逐字段相同', () => {
    const [gotoModel, directModel] = basicPair();
    const a = flatten(gotoModel);
    const b = flatten(directModel);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.diagnostics).toEqual([]);
    expect(b.diagnostics).toEqual([]);
    expect(a.flattened).toEqual(b.flattened);

    // 显式逐字段断言，锁定规范化产物形态
    expect(a.flattened).toEqual({
      nodes: [
        { id: 'b1', type: 'Integrator', params: { x0: 0 }, inputs: [], outputs: ['y'] },
        { id: 'b2', type: 'Compute', params: { expr: 'x' }, inputs: ['x'], outputs: [] },
      ],
      edges: [
        {
          id: 'e0',
          from: { id: 'b1', port: 'y' },
          to: { id: 'b2', port: 'x' },
          period: 'continuous',
          kind: 'signal',
        },
      ],
      boundaries: { inputs: [{ name: 'u', type: 'real' }], constants: { T: 0.01 } },
      config: {
        solver: { type: 'fixed-step-euler', h: 0.001 },
        probes: [{ signal: 'e0', name: 'x' }],
      },
      constants: { T: 0.01 },
      outputs: [{ name: 'y' }],
      gotoTags: {},
      blockOrder: ['b1', 'b2'],
      lineOrder: ['e0'],
    });
  });

  it('Goto/From 块从节点表消除，只保留直接边', () => {
    const [gotoModel] = basicPair();
    const result = flatten(gotoModel);
    expect(result.flattened?.nodes.map((n) => n.type)).toEqual(['Integrator', 'Compute']);
    expect(result.flattened?.edges.every((e) => e.kind === 'signal')).toBe(true);
    expect(result.flattened?.edges.map((e) => e.from.id)).toEqual(['b1']);
    expect(result.flattened?.edges.map((e) => e.to.id)).toEqual(['b2']);
    expect(result.flattened?.gotoTags).toEqual({});
  });

  it('多 From 与 From 扇出均重连到唯一 Goto 输入源，并与直接连线等价', () => {
    const gotoModel = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('b3', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
        block('f2', 'From', { tag: 'sig' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u', { type: 'real', dimension: 1 }),
        line('lf1a', 'f1', 'y', 'b2', 'x0', { type: 'real', dimension: 1 }),
        line('lf1b', 'f1', 'y', 'b3', 'x1', { type: 'real', dimension: 1 }),
        line('lf2', 'f2', 'y', 'b3', 'x2', { type: 'real', dimension: 1 }),
      ],
    );
    const directModel = ns(
      [block('b1', 'Integrator'), block('b2', 'Compute'), block('b3', 'Compute')],
      [
        line('l1', 'b1', 'y', 'b2', 'x0', { type: 'real', dimension: 1 }),
        line('l2', 'b1', 'y', 'b3', 'x1', { type: 'real', dimension: 1 }),
        line('l3', 'b1', 'y', 'b3', 'x2', { type: 'real', dimension: 1 }),
      ],
    );

    const a = flatten(gotoModel);
    const b = flatten(directModel);
    expect(a.ok).toBe(true);
    expect(a.diagnostics).toEqual([]);
    expect(a.flattened).toEqual(b.flattened);
    expect(a.flattened?.edges).toEqual([
      expect.objectContaining({ id: 'e0', from: { id: 'b1', port: 'y' }, to: { id: 'b2', port: 'x0' } }),
      expect.objectContaining({ id: 'e1', from: { id: 'b1', port: 'y' }, to: { id: 'b3', port: 'x1' } }),
      expect.objectContaining({ id: 'e2', from: { id: 'b1', port: 'y' }, to: { id: 'b3', port: 'x2' } }),
    ]);
    expect(a.flattened?.lineOrder).toEqual(['e0', 'e1', 'e2']);
    expect(a.flattened?.nodes.find((n) => n.id === 'b3')?.inputs).toEqual(['x1', 'x2']);
  });

  it('嵌套别名链（Goto 输入来自另一个 tag 的 From）可展平且与直接连线等价', () => {
    const gotoModel = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('gA', 'Goto', { tag: 'A' }),
        block('fA', 'From', { tag: 'A' }),
        block('gB', 'Goto', { tag: 'B' }),
        block('fB', 'From', { tag: 'B' }),
      ],
      [
        line('l1', 'b1', 'y', 'gB', 'u', { type: 'real', dimension: 1 }),
        line('l2', 'fB', 'y', 'gA', 'u', { type: 'real', dimension: 1 }),
        line('l3', 'fA', 'y', 'b2', 'x', { type: 'real', dimension: 1 }),
      ],
    );
    const directModel = ns(
      [block('b1', 'Integrator'), block('b2', 'Compute')],
      [line('lx', 'b1', 'y', 'b2', 'x', { type: 'real', dimension: 1 })],
    );

    const a = flatten(gotoModel);
    const b = flatten(directModel);
    expect(a.ok).toBe(true);
    expect(a.diagnostics).toEqual([]);
    expect(a.flattened).toEqual(b.flattened);
    expect(collectGotoTags(gotoModel)).toEqual({ A: 'b1', B: 'b1' });
  });

  it('打乱块/线顺序并更换线 id 后产物不变（规范化节点生成顺序）', () => {
    const [gotoModel] = basicPair();
    const shuffled = ns(
      [
        block('f1', 'From', { tag: 'sig' }),
        block('g1', 'Goto', { tag: 'sig' }),
        block('b2', 'Compute', { expr: 'x' }),
        block('b1', 'Integrator', { x0: 0 }),
      ],
      [
        line('z9', 'f1', 'y', 'b2', 'x', { type: 'real', dimension: 1 }),
        line('a0', 'b1', 'y', 'g1', 'u', { type: 'real', dimension: 1 }),
      ],
    );
    expect(flatten(shuffled)).toEqual(flatten(gotoModel));
    expect(flatten(shuffled).flattened?.lineOrder).toEqual(['e0']);
    expect(flatten(shuffled).flattened?.blockOrder).toEqual(['b1', 'b2']);
  });

  it('离散源块的声明周期进入 edge.period 与 node.period，等价模型仍一致', () => {
    const gotoModel = ns(
      [
        block('b1', 'ZOH', { samplePeriod: 'T' }),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u'),
        line('lf', 'f1', 'y', 'b2', 'x'),
      ],
    );
    const directModel = ns(
      [block('b1', 'ZOH', { samplePeriod: 'T' }), block('b2', 'Compute')],
      [line('l1', 'b1', 'y', 'b2', 'x')],
    );
    const a = flatten(gotoModel);
    expect(a.ok).toBe(true);
    expect(a.flattened?.edges[0].period).toBe('T');
    expect(a.flattened?.nodes[0].period).toBe('T');
    expect(a.flattened).toEqual(flatten(directModel).flattened);
  });
});

describe('flatten —— E_GOTO_TAG 诊断（缺失 / 重复 / 类型不符 / 嵌套冲突）', () => {
  it('tag 参数缺失：Goto 与 From 各产生可定位诊断并阻断编译', () => {
    const model = ns(
      [block('b1', 'Integrator'), block('g1', 'Goto'), block('f1', 'From')],
      [
        line('lg', 'b1', 'y', 'g1', 'u'),
        line('lf', 'f1', 'y', 'b2', 'x'),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(result.flattened).toBeUndefined();
    const errors = tagErrors(result.diagnostics);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.every((d) => d.severity === 'error')).toBe(true);
    expect(errors.map((d) => d.origin?.blockId)).toEqual(expect.arrayContaining(['g1', 'f1']));
    expect(errors.some((d) => d.path === '/blocks/1/params/tag')).toBe(true);
    expect(hasTagError(result.diagnostics, '缺少 tag 参数')).toBe(true);
  });

  it('From 引用未定义的 tag：输出常量 0 + I_FROM_NO_GOTO info，不阻断编译', () => {
    const model = ns(
      [block('b1', 'Integrator'), block('b2', 'Compute'), block('f1', 'From', { tag: 'ghost' })],
      [line('lf', 'f1', 'y', 'b2', 'x')],
    );
    const result = flatten(model);
    expect(result.ok).toBe(true);
    expect(result.flattened).toBeDefined();
    expect(tagErrors(result.diagnostics)).toEqual([]);
    const info = result.diagnostics.filter((d) => d.code === 'I_FROM_NO_GOTO');
    expect(info).toHaveLength(1);
    expect(info[0].severity).toBe('info');
    expect(info[0].origin?.blockId).toBe('f1');
    expect(info[0].path).toBe('/blocks/2/params/tag');
    expect(result.flattened?.nodes.find((n) => n.id === '__goto_zero__f1')).toMatchObject({
      type: 'Constant',
      params: { value: 0 },
    });
    expect(result.flattened?.edges[0].from).toEqual({ id: '__goto_zero__f1', port: 'y' });
  });

  it('Goto 缺少输入线（tag 无法解析）', () => {
    const model = ns(
      [block('b1', 'Integrator'), block('g1', 'Goto', { tag: 'sig' }), block('f1', 'From', { tag: 'sig' })],
      [line('lf', 'f1', 'y', 'b1', 'dx')],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(hasTagError(result.diagnostics, '缺少输入源')).toBe(true);
    expect(result.diagnostics.some((d) => d.origin?.blockId === 'g1' && d.origin?.port === 'u')).toBe(true);
  });

  it('重复 Goto tag（初期全局作用域，嵌套标签同样冲突）', () => {
    const model = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('g2', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('l1', 'b1', 'y', 'g1', 'u'),
        line('l2', 'b1', 'y', 'g2', 'u'),
        line('l3', 'f1', 'y', 'b2', 'x'),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    const dup = tagErrors(result.diagnostics).filter((d) => d.message.includes('重复'));
    expect(dup).toHaveLength(1);
    expect(dup[0].origin?.blockId).toBe('g2');
    expect(dup[0].path).toBe('/blocks/3/params/tag');
  });

  it('嵌套 tag 冲突：别名链成环时报 E_GOTO_TAG', () => {
    const model = ns(
      [
        block('gA', 'Goto', { tag: 'A' }),
        block('fA', 'From', { tag: 'A' }),
        block('gB', 'Goto', { tag: 'B' }),
        block('fB', 'From', { tag: 'B' }),
      ],
      [
        line('l1', 'fA', 'y', 'gB', 'u'),
        line('l2', 'fB', 'y', 'gA', 'u'),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(hasTagError(result.diagnostics, '嵌套 tag 冲突')).toBe(true);
    expect(result.diagnostics.some((d) => d.origin?.blockId === 'fA' || d.origin?.blockId === 'fB')).toBe(true);
  });

  it('类型不符：Goto 输入 real 与 From 输出 vector 冲突，可定位块/端口/线', () => {
    const model = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u', { type: 'real' }),
        line('lf', 'f1', 'y', 'b2', 'x', { type: 'vector' }),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    const mismatch = tagErrors(result.diagnostics).filter((d) => d.message.includes('类型/维度不符'));
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0].origin).toEqual({ blockId: 'f1', port: 'y', lineId: 'lf' });
    expect(mismatch[0].path).toBe('/lines/1/type');
    expect(mismatch[0].severity).toBe('error');
  });

  it('维度不符：dimension 1 与 2 冲突', () => {
    const model = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u', { dimension: 1 }),
        line('lf', 'f1', 'y', 'b2', 'x', { dimension: 2 }),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(hasTagError(result.diagnostics, '类型/维度不符')).toBe(true);
    expect(result.diagnostics.some((d) => d.origin?.port === 'y' && d.origin?.lineId === 'lf')).toBe(true);
  });

  it('块级 params 声明的类型不符也能定位', () => {
    const model = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig', type: 'real' }),
        block('f1', 'From', { tag: 'sig', type: 'vector' }),
      ],
      [
        line('lg', 'b1', 'y', 'g1', 'u'),
        line('lf', 'f1', 'y', 'b2', 'x'),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.path === '/blocks/3/params/type' && d.origin?.blockId === 'f1')).toBe(true);
  });

  it('结构性错误：Goto 作为源、From 作为终点均报 E_GOTO_TAG', () => {
    const model = ns(
      [
        block('b1', 'Integrator'),
        block('b2', 'Compute'),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
      ],
      [
        line('l1', 'b1', 'y', 'g1', 'u'),
        line('l2', 'g1', 'y', 'b2', 'x'),
        line('l3', 'b1', 'y', 'f1', 'u'),
      ],
    );
    const result = flatten(model);
    expect(result.ok).toBe(false);
    expect(hasTagError(result.diagnostics, '无输出端口')).toBe(true);
    expect(hasTagError(result.diagnostics, '无输入端口')).toBe(true);
    expect(result.diagnostics.every((d) => d.path.startsWith('/'))).toBe(true);
  });

  it('无 Goto/From 的直接连线模型不产生任何诊断', () => {
    const [gotoModel, directModel] = basicPair();
    const result = flatten(directModel);
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(collectGotoTags(directModel)).toEqual({});
    expect(collectGotoTags(gotoModel)).toEqual({ sig: 'b1' });
  });
});

describe('flatten —— 纯函数与元数据', () => {
  it('不修改入参', () => {
    const [gotoModel] = basicPair();
    const snapshot = JSON.stringify(gotoModel);
    flatten(gotoModel);
    collectGotoTags(gotoModel);
    expect(JSON.stringify(gotoModel)).toBe(snapshot);
  });

  it('同一输入重复展平结果稳定，展平结果不残留 alias 边', () => {
    const [gotoModel] = basicPair();
    const first = flatten(gotoModel);
    const second = flatten(gotoModel);
    expect(first).toEqual(second);
    const flattened = first.flattened;
    expect(flattened?.blockOrder).toEqual(flattened?.nodes.map((n) => n.id));
    expect(flattened?.lineOrder).toEqual(flattened?.edges.map((e) => e.id));
    expect(flattened?.edges.every((e) => e.kind !== 'alias')).toBe(true);
    expect(flattened?.nodes.every((n) => n.type !== 'Goto' && n.type !== 'From')).toBe(true);
  });
});

describe('flatten：GuardDecl 别名解析与节点守卫传播', () => {
  it('enableSource / outportSources 沿 Goto-From 解析为最终源，guard 按 from 端点传播到节点', () => {
    const normalized = ns(
      [
        block('c1', 'Constant', { value: 1 }),
        block('g1', 'Goto', { tag: 'sig' }),
        block('f1', 'From', { tag: 'sig' }),
        block('d1', 'UnitDelay', { x0: 0 }),
        block('sub/__enable_inport__', 'Inport', { name: 'en', dtype: 'bool' }),
        block('sink', 'Compute', { body: 'def f(u):\n    return u' }),
      ],
      [
        line('l1', 'c1', 'y', 'g1', 'u'),
        line('l2', 'f1', 'y', 'sub/__enable_inport__', 'y', { guard: '\u0000sub' } as Partial<Line>),
        line('l3', 'd1', 'y', 'sink', 'u', { guard: '\u0000sub' } as Partial<Line>),
      ],
    );
    (normalized as typeof normalized & { guards?: unknown[] }).guards = [{
      instanceId: 'sub',
      parentGuard: '',
      guard: '\u0000sub',
      enableSource: { block: 'f1', port: 'y' },
      statesWhenEnabling: 'hold',
      disabledOutput: 'hold',
      initialOutput: 0,
      outportSources: [{ name: 'y_out', source: { block: 'f1', port: 'y' }, initialOutput: 1.5 }],
    }];
    const result = flatten(normalized);
    expect(result.ok).toBe(true);
    const flat = result.flattened as typeof result.flattened & {
      guards?: Array<{ enableSource: { block: string; port: string }; outportSources: Array<{ source: { block: string; port: string } }> }>;
      nodes: Array<{ id: string; guard?: string }>;
    };
    expect(flat.guards?.[0].enableSource).toEqual({ block: 'c1', port: 'y' });
    expect(flat.guards?.[0].outportSources[0]).toEqual({ name: 'y_out', source: { block: 'c1', port: 'y' }, initialOutput: 1.5 });
    expect(flat.nodes.find((n) => n.id === 'd1')?.guard).toBe('\u0000sub');
    expect(flat.nodes.find((n) => n.id === 'c1')?.guard).toBeUndefined();
  });
});

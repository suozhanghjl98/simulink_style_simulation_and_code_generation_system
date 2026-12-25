/**
 * 子模块展开阶段单测：基本/嵌套/扇入扇出/标签直连/改名端口/
 * Goto-From 作用域/Observer/结构错误诊断。
 */
import { describe, expect, it } from 'vitest';
import type { Line, Semantic, SemanticBlock, SubsystemDef } from '@ode/contracts';
import { blockRegistry, compilerRegistry } from '../../blockspecs/src/index';
import { validate } from './validate';
import { expandSubsystems } from './expandSubsystems';
import { compile, semanticHash } from './index';

function compute(id: string, body: string): SemanticBlock {
  return { id, type: 'Compute', params: { body } };
}
function inport(id: string, name: string, order?: number): SemanticBlock {
  return { id, type: 'Inport', params: { name, ...(order !== undefined ? { order } : {}) } };
}
function outport(id: string, name: string, order?: number): SemanticBlock {
  return { id, type: 'Outport', params: { name, ...(order !== undefined ? { order } : {}) } };
}
function line(id: string, fromBlock: string, fromPort: string, toBlock: string, toPort: string): Line {
  return { id, from: { block: fromBlock, port: fromPort }, to: { block: toBlock, port: toPort } };
}
function baseSemantic(partial: Partial<Semantic>): Semantic {
  return {
    blocks: [],
    lines: [],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    ...partial,
  };
}
function expandOk(semantic: Semantic) {
  const v = validate(semantic, compilerRegistry.blocks);
  expect(v.diagnostics.map((d) => `${d.code}:${d.path}:${d.message}`)).toEqual([]);
  expect(v.ok).toBe(true);
  const x = expandSubsystems(v.normalized!);
  expect(x.ok).toBe(true);
  expect(x.diagnostics).toEqual([]);
  return x.expanded!;
}

describe('expandSubsystems：基本展开', () => {
  const def: SubsystemDef = {
    blocks: [
      inport('i1', 'in1'),
      compute('g', 'def f(u):\n    return mul(u, 2)'),
      outport('o1', 'out1'),
    ],
    lines: [
      line('l1', 'i1', 'y', 'g', 'u'),
      line('l2', 'g', 'y', 'o1', 'u'),
    ],
  };
  const root = baseSemantic({
    blocks: [
      compute('src', 'def f(u):\n    return add(u, 1)'),
      { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
      compute('dst', 'def f(u):\n    return u'),
    ],
    lines: [
      line('r1', 'src', 'y', 'sub', 'in1'),
      line('r2', 'sub', 'out1', 'dst', 'u'),
    ],
    subsystems: { d1: def },
  });

  it('递归实例化内部块，ID 按实例路径加前缀，展开结果不含结构块', () => {
    const expanded = expandOk(root);
    expect(expanded.blocks.map((b) => b.id).sort()).toEqual(['dst', 'src', 'sub/g']);
    expect(expanded.blocks.some((b) => ['Subsystem', 'Inport', 'Outport'].includes(String(b.type)))).toBe(false);
    expect(expanded.subsystems).toBeUndefined();
    expect(expanded.blocks.find((b) => b.id === 'sub/g')?.params.body).toBe('def f(u):\n    return mul(u, 2)');
  });

  it('父级进入 Subsystem 输入端口的线接到内部下游；内部驱动 Outport 的源接到父级下游目标', () => {
    const expanded = expandOk(root);
    const edges = expanded.lines.map(
      (l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`,
    );
    expect(edges.sort()).toEqual(['src.y->sub/g.u', 'sub/g.y->dst.u']);
  });

  it('无父级连接时内部块仍保留、无悬空边不崩溃', () => {
    const isolated = baseSemantic({
      blocks: [
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        compute('solo', 'def f(u):\n    return u'),
      ],
      subsystems: { d1: def },
    });
    const expanded = expandOk(isolated);
    expect(expanded.blocks.map((b) => b.id).sort()).toEqual(['solo', 'sub/g']);
    expect(expanded.lines).toEqual([]);
  });

  it('扇出：一个外部源进入多个内部块（同一 Inport 驱动多个目标）', () => {
    const fanout = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'fanoutDef' } },
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'in1')],
      subsystems: {
        fanoutDef: {
          blocks: [
            inport('i1', 'in1'),
            compute('a', 'def f(u):\n    return u'),
            compute('b', 'def f(u):\n    return add(u, 1)'),
          ],
          lines: [line('l1', 'i1', 'y', 'a', 'u'), line('l2', 'i1', 'y', 'b', 'u')],
        },
      },
    });
    const expanded = expandOk(fanout);
    const edges = expanded.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort();
    expect(edges).toEqual(['src.y->sub/a.u', 'src.y->sub/b.u']);
  });

  it('扇入：多个内部源经 Compute 求和后驱动同一 Outport，父级下游收到全部来源', () => {
    const fanin = baseSemantic({
      blocks: [
        compute('s1', 'def f(u):\n    return u'),
        compute('s2', 'def f(u):\n    return add(u, 1)'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'faninDef' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [
        line('r1', 's1', 'y', 'sub', 'in1'),
        line('r2', 's2', 'y', 'sub', 'in2'),
        line('r3', 'sub', 'out1', 'dst', 'u'),
      ],
      subsystems: {
        faninDef: {
          blocks: [
            inport('i1', 'in1'),
            inport('i2', 'in2'),
            compute('a', 'def f(u):\n    return u'),
            compute('b', 'def f(u):\n    return u'),
            compute('c', 'def f(p, q):\n    return add(p, q)'),
            outport('o1', 'out1'),
          ],
          lines: [
            line('l1', 'i1', 'y', 'a', 'u'),
            line('l2', 'i2', 'y', 'b', 'u'),
            line('l3', 'a', 'y', 'c', 'p'),
            line('l4', 'b', 'y', 'c', 'q'),
            line('l5', 'c', 'y', 'o1', 'u'),
          ],
        },
      },
    });
    const expanded = expandOk(fanin);
    const edges = expanded.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort();
    expect(edges).toEqual([
      's1.y->sub/a.u',
      's2.y->sub/b.u',
      'sub/a.y->sub/c.p',
      'sub/b.y->sub/c.q',
      'sub/c.y->dst.u',
    ]);
  });

  it('标签直连标签：外部源直接连到父级下游', () => {
    const direct = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'passDef' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'in1'), line('r2', 'sub', 'out1', 'dst', 'u')],
      subsystems: {
        passDef: {
          blocks: [inport('i1', 'in1'), outport('o1', 'out1')],
          lines: [line('l1', 'i1', 'y', 'o1', 'u')],
        },
      },
    });
    const expanded = expandOk(direct);
    expect(expanded.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`)).toEqual([
      'src.y->dst.u',
    ]);
  });

  it('改名端口：父级使用自定义标签名即可解析连线与展开', () => {
    const renamed = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'alpha'), line('r2', 'sub', 'beta', 'dst', 'u')],
      subsystems: {
        d1: {
          blocks: [
            inport('i1', 'alpha', 1),
            compute('g', 'def f(u):\n    return u'),
            outport('o1', 'beta', 1),
          ],
          lines: [line('l1', 'i1', 'y', 'g', 'u'), line('l2', 'g', 'y', 'o1', 'u')],
        },
      },
    });
    const expanded = expandOk(renamed);
    expect(expanded.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort()).toEqual([
      'src.y->sub/g.u',
      'sub/g.y->dst.u',
    ]);
  });
});

describe('expandSubsystems：嵌套与作用域', () => {
  it('嵌套子模块按实例路径逐层加前缀（sub1/sub2/x）', () => {
    const nested = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub1', type: 'Subsystem', params: { definition: 'outer' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [line('r1', 'src', 'y', 'sub1', 'in1'), line('r2', 'sub1', 'out1', 'dst', 'u')],
      subsystems: {
        outer: {
          blocks: [
            inport('i1', 'in1'),
            { id: 'sub2', type: 'Subsystem', params: { definition: 'inner' } },
            outport('o1', 'out1'),
          ],
          lines: [
            line('l1', 'i1', 'y', 'sub2', 'in1'),
            line('l2', 'sub2', 'out1', 'o1', 'u'),
          ],
        },
        inner: {
          blocks: [
            inport('i2', 'in1'),
            compute('x', 'def f(u):\n    return add(u, 2)'),
            outport('o2', 'out1'),
          ],
          lines: [line('m1', 'i2', 'y', 'x', 'u'), line('m2', 'x', 'y', 'o2', 'u')],
        },
      },
    });
    const expanded = expandOk(nested);
    expect(expanded.blocks.map((b) => b.id).sort()).toEqual(['dst', 'src', 'sub1/sub2/x']);
    expect(expanded.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort()).toEqual([
      'src.y->sub1/sub2/x.u',
      'sub1/sub2/x.y->dst.u',
    ]);
  });

  it('Goto/From 在子模块内部按实例前缀限定 tag，不与根或兄弟冲突', () => {
    const gotofrom = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'gRoot', type: 'Goto', params: { tag: 'shared' } },
        { id: 'fRoot', type: 'From', params: { tag: 'shared' } },
        compute('dst', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'gf' } },
        compute('after', 'def f(u):\n    return u'),
      ],
      lines: [
        line('r0', 'src', 'y', 'gRoot', 'u'),
        line('r1', 'fRoot', 'y', 'dst', 'u'),
        line('r2', 'src', 'y', 'sub', 'in1'),
        line('r3', 'sub', 'out1', 'after', 'u'),
      ],
      subsystems: {
        gf: {
          blocks: [
            inport('i1', 'in1'),
            { id: 'g1', type: 'Goto', params: { tag: 'shared' } },
            { id: 'f1', type: 'From', params: { tag: 'shared' } },
            outport('o1', 'out1'),
          ],
          lines: [
            line('l1', 'i1', 'y', 'g1', 'u'),
            line('l2', 'f1', 'y', 'o1', 'u'),
          ],
        },
      },
    });
    const v = validate(gotofrom, blockRegistry);
    expect(v.diagnostics).toEqual([]);
    expect(v.ok).toBe(true);
    const x = expandSubsystems(v.normalized!);
    expect(x.ok).toBe(true);
    const g1 = x.expanded!.blocks.find((b) => b.id === 'sub/g1');
    const f1 = x.expanded!.blocks.find((b) => b.id === 'sub/f1');
    expect(g1?.params.tag).toBe('sub/shared');
    expect(f1?.params.tag).toBe('sub/shared');
    const rootGoto = x.expanded!.blocks.find((b) => b.id === 'gRoot');
    expect(rootGoto?.params.tag).toBe('__scope_root__/shared');
    expect(x.expanded!.blocks.find((b) => b.id === 'fRoot')?.params.tag).toBe('__scope_root__/shared');
    // 经完整编译：内部 Goto/From 正确配对，两个同名 tag 不冲突
    const result = compile(gotofrom, { cache: false, registry: compilerRegistry });
    expect(result.ok).toBe(true);
    expect(result.diagnostics.filter((d) => d.code === 'E_GOTO_TAG')).toEqual([]);
  });

  it('Observer 保留名称/分组，展开/编译后 probe id 为命名空间后 ID', () => {
    const withObserver = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'obsDef' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'in1'), line('r2', 'sub', 'out1', 'dst', 'u')],
      subsystems: {
        obsDef: {
          blocks: [
            inport('i1', 'in1'),
            compute('g', 'def f(u):\n    return mul(u, 3)'),
            { id: 'mon', type: 'Observer', params: { name: '内部观测', group: '内部组' } },
            outport('o1', 'out1'),
          ],
          lines: [
            line('l1', 'i1', 'y', 'g', 'u'),
            line('l2', 'g', 'y', 'mon', 'u'),
            line('l3', 'g', 'y', 'o1', 'u'),
          ],
        },
      },
    });
    const expanded = expandOk(withObserver);
    const observer = expanded.blocks.find((b) => b.type === 'Observer');
    expect(observer?.id).toBe('sub/mon');
    expect(observer?.params).toMatchObject({ name: '内部观测', group: '内部组' });
    const result = compile(withObserver, { cache: false });
    expect(result.ok).toBe(true);
    const probes = result.executable?.probes ?? [];
    expect(probes.some((p) => p.id === 'sub/mon' && p.name === '内部观测' && p.group === '内部组')).toBe(true);
  });
});

describe('validate / expand：子模块结构错误诊断', () => {
  function codes(semantic: Semantic): string[] {
    return validate(semantic, compilerRegistry.blocks).diagnostics.map((d) => String(d.code));
  }

  it('缺少定义引用 → E_SUBSYSTEM 且 path 指向具体定义块', () => {
    const s = baseSemantic({
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'missing' } }],
    });
    const result = validate(s, compilerRegistry.blocks);
    const d = result.diagnostics.find((item) => item.code === 'E_SUBSYSTEM');
    expect(result.ok).toBe(false);
    expect(d?.path).toBe('/semantic/blocks/0/params/definition');
    expect(d?.origin?.blockId).toBe('sub');
  });

  it('自引用 / 循环引用 → E_SUBSYSTEM 且 path 定位到定义内引用块', () => {
    const self = baseSemantic({
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'a' } }],
      subsystems: { a: { blocks: [{ id: 'inner', type: 'Subsystem', params: { definition: 'a' } }], lines: [] } },
    });
    const selfDiags = validate(self, compilerRegistry.blocks).diagnostics.filter((d) => d.code === 'E_SUBSYSTEM');
    expect(selfDiags.length).toBeGreaterThan(0);
    expect(selfDiags[0]?.path).toBe('/semantic/subsystems/a/blocks/0/params/definition');
    expect(selfDiags[0]?.message).toContain('循环');

    const cyc = baseSemantic({
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'a' } }],
      subsystems: {
        a: { blocks: [{ id: 'ba', type: 'Subsystem', params: { definition: 'b' } }], lines: [] },
        b: { blocks: [{ id: 'bb', type: 'Subsystem', params: { definition: 'a' } }], lines: [] },
      },
    });
    expect(codes(cyc)).toContain('E_SUBSYSTEM');
  });

  it('接口标签重名（输入输出合计唯一）/ 空名 → E_SUBSYSTEM', () => {
    const dup = baseSemantic({
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd' } }],
      subsystems: {
        d: {
          blocks: [inport('i1', 'dup'), outport('o1', 'dup')],
          lines: [],
        },
      },
    });
    const diag = validate(dup, compilerRegistry.blocks).diagnostics.find((d) => d.code === 'E_SUBSYSTEM');
    expect(diag?.path).toBe('/semantic/subsystems/d/blocks/1/params/name');
    expect(diag?.origin?.blockId).toBe('o1');

    const blank = baseSemantic({
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd' } }],
      subsystems: { d: { blocks: [inport('i1', '   ')], lines: [] } },
    });
    expect(codes(blank)).toContain('E_SUBSYSTEM');
  });

  it('根作用域出现 Inport/Outport → E_SUBSYSTEM', () => {
    const s = baseSemantic({ blocks: [inport('i1', 'in1')] });
    const diag = validate(s, compilerRegistry.blocks).diagnostics.find((d) => d.code === 'E_SUBSYSTEM');
    expect(diag?.path).toBe('/semantic/blocks/0/type');
    expect(diag?.origin?.blockId).toBe('i1');
  });

  it('Subsystem 连线端口名/方向不匹配 → E_DANGLING_PORT', () => {
    const s = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'nope')],
      subsystems: { d: { blocks: [inport('i1', 'in1'), outport('o1', 'out1')], lines: [] } },
    });
    const diag = validate(s, compilerRegistry.blocks).diagnostics.find((d) => d.code === 'E_DANGLING_PORT');
    expect(diag?.path).toBe('/semantic/lines/0/to/port');

    const wrongDir = baseSemantic({
      blocks: [
        { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [line('r1', 'sub', 'in1', 'dst', 'u')],
      subsystems: { d: { blocks: [inport('i1', 'in1'), outport('o1', 'out1')], lines: [] } },
    });
    expect(codes(wrongDir)).toContain('E_DANGLING_PORT');
  });

  it('块 ID 在根与所有定义间全局唯一；重复 → E_DUPLICATE_ID', () => {
    const s = baseSemantic({
      blocks: [
        compute('dup', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
      ],
      subsystems: {
        d: { blocks: [compute('dup', 'def f(u):\n    return u'), inport('i1', 'in1')], lines: [] },
      },
    });
    const diag = validate(s, compilerRegistry.blocks).diagnostics.find((d) => d.code === 'E_DUPLICATE_ID');
    expect(diag?.path).toBe('/semantic/subsystems/d/blocks/0/id');
    expect(diag?.origin?.blockId).toBe('dup');
  });

  it('嵌套深度超过上限 → E_SUBSYSTEM', () => {
    const defs: Record<string, SubsystemDef> = {};
    const total = 18;
    for (let i = 0; i < total; i += 1) {
      defs[`d${i}`] = {
        blocks: i < total - 1 ? [{ id: `n${i}`, type: 'Subsystem', params: { definition: `d${i + 1}` } }] : [compute('leaf', 'def f(u):\n    return u')],
        lines: [],
      };
    }
    const deep = baseSemantic({
      blocks: [{ id: 'rootSub', type: 'Subsystem', params: { definition: 'd0' } }],
      subsystems: defs,
    });
    const result = validate(deep, compilerRegistry.blocks);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'E_SUBSYSTEM' && d.message.includes('深度'))).toBe(true);
  });

  it('合法嵌套深度可通过校验与展开', () => {
    const defs: Record<string, SubsystemDef> = {};
    defs.d3 = { blocks: [inport('in3', 'in1'), compute('c3', 'def f(u):\n    return u'), outport('out3', 'out1')], lines: [] };
    defs.d2 = { blocks: [inport('in2', 'in1'), { id: 's3', type: 'Subsystem', params: { definition: 'd3' } }, outport('out2', 'out1')], lines: [] };
    defs.d1 = { blocks: [inport('in1', 'in1'), { id: 's2', type: 'Subsystem', params: { definition: 'd2' } }, outport('out1', 'out1')], lines: [] };
    const s = baseSemantic({
      blocks: [{ id: 's1', type: 'Subsystem', params: { definition: 'd1' } }],
      subsystems: defs,
    });
    const expanded = expandOk(s);
    expect(expanded.blocks.map((b) => b.id)).toEqual(['s1/s2/s3/c3']);
  });

  it('expandSubsystems 对缺失定义的规范化输入给出 E_SUBSYSTEM 诊断（防御性）', () => {
    const normalized = {
      blocks: [{ id: 'sub', type: 'Subsystem' as const, params: { definition: 'ghost' } }],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      constants: {},
      outputs: [],
      blockOrder: ['sub'],
      lineOrder: [],
      subsystems: { other: { blocks: [], lines: [] } },
    };
    const result = expandSubsystems(normalized);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]?.code).toBe('E_SUBSYSTEM');
  });
});

describe('展开与直接建模的编译等价性', () => {
  it('子模块封装模型与直接连线模型均可编译成功且语义行为一致（剥离 ID 后计划同构）', () => {
    // 直接模型：src(Compute) -> g(Compute) -> dst(Compute)
    const direct = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return add(u, 1)'),
        compute('mid', 'def f(u):\n    return mul(u, 2)'),
        compute('dst', 'def f(u):\n    return sub(u, 3)'),
      ],
      lines: [
        line('l1', 'src', 'y', 'mid', 'u'),
        line('l2', 'mid', 'y', 'dst', 'u'),
      ],
    });
    const wrapped = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return add(u, 1)'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
        compute('dst', 'def f(u):\n    return sub(u, 3)'),
      ],
      lines: [line('r1', 'src', 'y', 'sub', 'in1'), line('r2', 'sub', 'out1', 'dst', 'u')],
      subsystems: {
        d: {
          blocks: [
            inport('i1', 'in1'),
            compute('mid', 'def f(u):\n    return mul(u, 2)'),
            outport('o1', 'out1'),
          ],
          lines: [line('l1', 'i1', 'y', 'mid', 'u'), line('l2', 'mid', 'y', 'o1', 'u')],
        },
      },
    });
    const a = compile(direct, { cache: false });
    const b = compile(wrapped, { cache: false });
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.computePlan?.nodes.length).toBe(b.computePlan?.nodes.length);
    expect(a.computePlan?.slots).toBe(b.computePlan?.slots);
    expect(a.computePlan?.outputs).toEqual(b.computePlan?.outputs);
    expect(a.computePlan?.sinks).toEqual(b.computePlan?.sinks);
    // 节点操作序列（拓扑序与操作）一致；仅 block 相关 ID 不同
    expect(a.computePlan?.nodes.map((n) => n.op)).toEqual(b.computePlan?.nodes.map((n) => n.op));
    expect(a.executable?.probes.length).toBe(b.executable?.probes.length);
  });

  it('接口标签 order 仅影响封装显示排序，不改变编译产物；非法 order 报 E_PARAM', () => {
    const make = (inOrder?: number, outOrder?: number) =>
      baseSemantic({
        blocks: [
          compute('src', 'def f(u):\n    return add(u, 1)'),
          { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
          compute('dst', 'def f(u):\n    return u'),
        ],
        lines: [line('r1', 'src', 'y', 'sub', 'in1'), line('r2', 'sub', 'out1', 'dst', 'u')],
        subsystems: {
          d: {
            blocks: [
              inport('i1', 'in1', inOrder),
              compute('g', 'def f(u):\n    return mul(u, 2)'),
              outport('o1', 'out1', outOrder),
            ],
            lines: [line('l1', 'i1', 'y', 'g', 'u'), line('l2', 'g', 'y', 'o1', 'u')],
          },
        },
      });
    const base = make();
    const reordered = make(2, 3);
    expect(expandOk(reordered)).toEqual(expandOk(base));
    const a = compile(base, { cache: false });
    const b = compile(reordered, { cache: false });
    expect(a.ok && b.ok).toBe(true);
    expect(b.computePlan).toEqual(a.computePlan);
    expect(b.executable).toEqual(a.executable);
    const invalid = make(0);
    const v = validate(invalid, compilerRegistry.blocks);
    expect(v.ok).toBe(false);
    expect(v.diagnostics.some((d) => d.code === 'E_PARAM' && d.path.includes('/order'))).toBe(true);
  });

  it('编译器语义哈希纳入子模块：修改内部参数改变哈希，视图扰动不改变哈希', () => {
    const wrapped = baseSemantic({
      blocks: [
        { id: 'sub', type: 'Subsystem', params: { definition: 'd' } },
      ],
      subsystems: {
        d: {
          blocks: [inport('i', 'in1'), compute('g', 'def f(u):\n    return add(u, 1)'), outport('o', 'out1')],
          lines: [line('l1', 'i', 'y', 'g', 'u'), line('l2', 'g', 'y', 'o', 'u')],
        },
      },
    });
    const hash0 = semanticHash(wrapped);
    const changed = structuredClone(wrapped);
    changed.subsystems!.d.blocks[1].params = { body: 'def f(u):\n    return add(u, 2)' };
    expect(semanticHash(changed)).not.toBe(hash0);
    const withView = {
      ...wrapped,
      view: {
        nodes: [{ id: 'sub', x: 100, y: 200, label: '视图名' }],
        subsystems: { d: { nodes: [{ id: 'g', x: 999, y: 888 }] } },
      },
    } as unknown;
    expect(semanticHash(withView)).toBe(hash0);
  });

  it('块库仍只暴露普通块（Subsystem/Inport/Outport 不进入 list()）', () => {
    expect(blockRegistry.list().map((s) => s.id)).toEqual([
      'Integrator', 'ZOH', 'UnitDelay', 'Compute', 'Constant', 'Observer', 'Goto', 'From',
      'SignalWrite', 'SignalRead',
    ]);
    for (const id of ['Subsystem', 'Inport', 'Outport']) {
      expect(blockRegistry.has(id)).toBe(true);
      expect(blockRegistry.get(id)?.id).toBe(id);
    }
  });
});

function enabledSemantic(enable?: import('@ode/contracts').EnableSpec): Semantic {
    return baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        compute('dst', 'def f(u):\n    return u'),
      ],
      lines: [
        ...(enable ? [line('r_en', 'src', 'y', 'sub', enable.portName?.trim() || 'en')] : []),
        line('r_in', 'src', 'y', 'sub', 'in1'),
        line('r_out', 'sub', 'y_out', 'dst', 'u'),
      ],
      subsystems: {
        d1: {
          ...(enable ? { enable } : {}),
          blocks: [
            inport('i1', 'in1'),
            compute('g', 'def f(u):\n    return mul(u, 2)'),
            outport('o1', 'y_out'),
          ],
          lines: [line('l1', 'i1', 'y', 'g', 'u'), line('l2', 'g', 'y', 'o1', 'u')],
        },
      },
    });
}

describe('使能子系统：Guard IR 生成与无回归', () => {
  it('最小自测：enable 展开产生 __enable_inport__、GuardDecl 与连线 guard；无 enable 时逐字段与现状一致', () => {
    const withEnable = enabledSemantic({
      portName: 'en',
      statesWhenEnabling: 'reset',
      disabledOutput: 'reset',
      initialOutput: 2.5,
    });
    const v1 = validate(withEnable, compilerRegistry.blocks);
    expect(v1.ok).toBe(true);
    const x1 = expandSubsystems(v1.normalized!);
    expect(x1.ok).toBe(true);
    expect(x1.expanded!.blocks.find((b) => b.id === 'sub/__enable_inport__')).toEqual({
      id: 'sub/__enable_inport__',
      type: 'Inport',
      params: { name: 'en', dtype: 'bool' },
    });
    expect(x1.guards).toEqual([{
      instanceId: 'sub',
      parentGuard: '',
      guard: '\u0000sub',
      enableSource: { block: 'sub/__enable_inport__', port: 'y' },
      statesWhenEnabling: 'reset',
      disabledOutput: 'reset',
      initialOutput: 2.5,
      outportSources: [{ name: 'y_out', source: { block: 'sub/g', port: 'y' }, initialOutput: 2.5 }],
    }]);
    expect(x1.expanded!.guards).toEqual(x1.guards);
    expect(x1.expanded!.lines.some(
      (l) => l.from.block === 'src' && l.to.block === 'sub/__enable_inport__' && l.to.port === 'y',
    )).toBe(true);
    expect(x1.expanded!.lines.find(
      (l) => l.from.block === 'sub/g' && l.to.block === 'dst',
    )?.guard).toBe('\u0000sub');
    expect(x1.expanded!.lines.find(
      (l) => l.from.block === 'src' && l.to.block === 'sub/g',
    )?.guard).toBeUndefined();

    const plain = enabledSemantic(undefined);
    const v0 = validate(plain, compilerRegistry.blocks);
    expect(v0.ok).toBe(true);
    const x0 = expandSubsystems(v0.normalized!);
    expect(x0.ok).toBe(true);
    expect(x0.guards).toBeUndefined();
    expect((x0.expanded as unknown as Record<string, unknown>).guards).toBeUndefined();
    expect(x0.expanded!.lines.every((l) => l.guard === undefined)).toBe(true);

    const { guards: _guards, ...rest } = x1.expanded! as typeof x1.expanded & { guards?: unknown };
    const blocks = rest.blocks.filter((b) => b.id !== 'sub/__enable_inport__');
    const lines = rest.lines
      .filter((l) => l.to.block !== 'sub/__enable_inport__')
      .map(({ guard: _guard, ...item }) => item);
    const stripped = {
      ...rest,
      blocks,
      lines,
      blockOrder: blocks.map((b) => b.id),
      lineOrder: lines.map((l) => l.id),
    };
    const renumber = (ls: typeof stripped.lines): typeof stripped.lines =>
      ls.map((l, index) => ({ ...l, id: `L${index}` }));
    expect({
      ...stripped,
      lines: renumber(stripped.lines),
      lineOrder: stripped.lines.map((_l, index) => `L${index}`),
    }).toEqual({
      ...x0.expanded!,
      lines: renumber(x0.expanded!.lines),
      lineOrder: x0.expanded!.lines.map((_l, index) => `L${index}`),
    });
    // 无 enable 的展开 ID 序列与现状一致
    expect(x0.expanded!.lineOrder).toEqual(['xsub-1', 'xsub-2']);
  });

  it('守卫域内全局 Goto 与 SignalWrite 报阻断诊断，且 path 定位到定义内块', () => {
    const semantic = enabledSemantic({ portName: 'en' });
    semantic.subsystems!.d1.blocks.push(
      { id: 'g_out', type: 'Goto', params: { tag: 't', scope: 'global' } },
      { id: 'w1', type: 'SignalWrite', params: { name: 'sig' } },
    );
    const v = validate(semantic, compilerRegistry.blocks);
    expect(v.ok).toBe(true);
    const x = expandSubsystems(v.normalized!);
    expect(x.ok).toBe(false);
    const globalGoto = x.diagnostics.find((d) => d.code === 'E_ENABLE_GLOBAL_GOTO');
    expect(globalGoto?.origin?.blockId).toBe('sub/g_out');
    expect(globalGoto?.path).toBe('/semantic/subsystems/d1/blocks/1/params/scope');
    const signalWrite = x.diagnostics.find((d) => d.code === 'E_ENABLE_SIGNAL_WRITE');
    expect(signalWrite?.origin?.blockId).toBe('sub/w1');
    expect(signalWrite?.path).toContain('/semantic/subsystems/d1/blocks/4');
  });
});


describe('使能子系统：compile 产物透传', () => {
  it('guards 写入 executable / plans，FlattenedNode.guard 传播到 PlanNode.guard', () => {
    const semantic = baseSemantic({
      blocks: [
        compute('src', 'def f(u):\n    return u'),
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
        compute('dst', 'def f(u):\n    return add(u, 1)'),
      ],
      lines: [
        line('r_en', 'src', 'y', 'sub', 'en'),
        line('r_in', 'src', 'y', 'sub', 'in1'),
        line('r_out', 'sub', 'y_out', 'dst', 'u'),
      ],
      outputs: [{ name: 'y_out' }],
      subsystems: {
        d1: {
          enable: { portName: 'en', statesWhenEnabling: 'reset', disabledOutput: 'reset', initialOutput: 2.5 },
          blocks: [
            inport('i1', 'in1'),
            compute('g', 'def f(u):\n    return mul(u, 2)'),
            { id: 'd1', type: 'UnitDelay', params: { ts: 0.01, x0: 0 } },
            outport('o1', 'y_out'),
          ],
          lines: [
            line('l1', 'i1', 'y', 'g', 'u'),
            line('l2', 'g', 'y', 'd1', 'u'),
            line('l3', 'd1', 'y', 'o1', 'u'),
          ],
        },
      },
    });
    const r = compile(semantic, { cache: false });
    expect(r.ok).toBe(true);
    const guards = (r.executable as typeof r.executable & { guards?: import('@ode/contracts').GuardDecl[] }).guards;
    expect(guards).toHaveLength(1);
    expect(guards![0].guard).toBe('\u0000sub');
    expect(guards![0].enableSource).toEqual({ block: 'src', port: 'y' });
    expect((r.plans!.discrete as import('@ode/contracts').ComputePlan & { guards?: unknown }).guards).toEqual(guards);
    expect((r.plans!.continuous as import('@ode/contracts').ComputePlan & { guards?: unknown }).guards).toEqual(guards);
    const guarded = r.plans!.discrete.nodes.filter(
      (n) => (n as typeof n & { guard?: string }).guard === '\u0000sub',
    );
    expect(guarded.length).toBeGreaterThan(0);
    expect(guarded.every((n) => n.blockId?.startsWith('sub/'))).toBe(true);
    expect(r.plans!.discrete.nodes.every(
      (n) => (n as typeof n & { guard?: string }).guard === undefined || n.blockId?.startsWith('sub/'),
    )).toBe(true);
  });
});

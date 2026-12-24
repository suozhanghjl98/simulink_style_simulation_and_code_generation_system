/**
 * Goto/From 作用域、From 缺 Goto 降级与子模块参数向下继承/遮蔽的四路一致性验证：
 * 整模型编译、类型化仿真、整模型 C99、组件 C99。
 */
import { describe, expect, it } from 'vitest';
import type { Diagnostic, Semantic, SemanticBlock } from '@ode/contracts';
import { warningCodes } from '../../packages/contracts/src/index';
import { compile } from '../../packages/compiler/src/index';
import { expandSubsystems } from '../../packages/compiler/src/expandSubsystems';
import { validate } from '../../packages/compiler/src/validate';
import { compilerRegistry } from '../../packages/blockspecs/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants } from '../../runtime/codegen/report';
import { generateSubsystemC99 } from '../../runtime/codegen/component/index';

interface Line {
  id: string;
  from: { block: string; port: string };
  to: { block: string; port: string };
}

function block(id: string, type: string, params: Record<string, unknown> = {}): SemanticBlock {
  return { id, type, params } as SemanticBlock;
}

function line(id: string, fromBlock: string, fromPort: string, toBlock: string, toPort: string): Line {
  return { id, from: { block: fromBlock, port: fromPort }, to: { block: toBlock, port: toPort } };
}

function semanticOf(partial: Partial<Semantic>): Semantic {
  return {
    blocks: [],
    lines: [],
    boundaries: {
      inputs: [],
      constants: {},
      outputs: [{ name: 'y', dtype: 'float64' }],
    },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    outputs: [{ name: 'y', dtype: 'float64' }],
    ...partial,
  } as unknown as Semantic;
}

function infoOf(diagnostics: readonly Diagnostic[], code: string): Diagnostic[] {
  return diagnostics.filter((d) => d.code === code);
}

function evalOutputs(
  semantic: Semantic,
  steps = 1,
  inputs?: Record<string, number>,
): Record<string, number> {
  const r = compile(semantic, { cache: false });
  expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
  expect(r.computePlan && r.executable).toBeDefined();
  const interp = createInterpreter(r.computePlan!);
  const cont = createInterpreter(r.executable!.continuousPlan);
  const solver = createEulerSolver(r.executable!, {
    continuousEval: cont.eval,
    discreteEval: interp.eval,
    ...(inputs ? { inputs } : {}),
  });
  return solver.run(steps)[steps - 1]!.outputs as Record<string, number>;
}

/** 全局 Goto（在代码生成目标内部声明）跨父子/兄弟子模块可见 */
function globalGotoSemantic(): Semantic {
  return semanticOf({
    blocks: [
      block('ctrl', 'Subsystem', { definition: 'd_parent' }),
      block('d_out', 'UnitDelay', { ts: 'default', x0: 0 }),
    ],
    lines: [line('root_out', 'ctrl', 'y', 'd_out', 'u')],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 }, codegen: { targets: ['ctrl'] } },
    subsystems: {
      d_parent: {
        blocks: [
          block('src', 'Constant', { value: 7 }),
          block('g', 'Goto', { tag: 'bus', scope: 'global' }),
          block('s1', 'Subsystem', { definition: 'd_read' }),
          block('s2', 'Subsystem', { definition: 'd_read' }),
          block('add', 'Compute', { body: 'def f(a, b):\n    y = add(a, b)\n    return y' }),
          block('parent_o', 'Outport', { name: 'y' }),
        ],
        lines: [
          line('l0', 'src', 'y', 'g', 'u'),
          line('l1', 's1', 'out1', 'add', 'a'),
          line('l2', 's2', 'out1', 'add', 'b'),
          line('l3', 'add', 'y', 'parent_o', 'u'),
        ],
      },
      d_read: {
        blocks: [
          block('f', 'From', { tag: 'bus' }),
          block('c', 'Compute', { body: 'def f(u):\n    out1 = mul(u, 2)\n    return out1' }),
          block('read_o', 'Outport', { name: 'out1', dtype: 'float64' }),
        ],
        lines: [line('m0', 'f', 'y', 'c', 'u'), line('m1', 'c', 'out1', 'read_o', 'u')],
      },
    },
  });
}

describe('Goto/From 作用域', () => {
  it('scope=global 跨父子与兄弟子模块配对，四路行为一致', () => {
    const semantic = globalGotoSemantic();
    const v = validate(semantic, compilerRegistry.blocks);
    expect(v.ok, JSON.stringify(v.diagnostics)).toBe(true);
    const x = expandSubsystems(v.normalized!);
    expect(x.ok, JSON.stringify(x.diagnostics)).toBe(true);
    // 全局 Goto 与匹配它的 From 均保持原 tag
    expect(x.expanded!.blocks.find((b) => b.id === 'ctrl/g')?.params.tag).toBe('bus');
    expect(x.expanded!.blocks.find((b) => b.id === 'ctrl/s1/f')?.params.tag).toBe('bus');
    expect(x.expanded!.blocks.find((b) => b.id === 'ctrl/s2/f')?.params.tag).toBe('bus');

        expect(evalOutputs(semantic).y).toBe(28);
    const r = compile(semantic, { cache: false });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.diagnostics.filter((d) => d.code === 'I_FROM_NO_GOTO')).toEqual([]);

    // 整模型 C99
    const gen = generateC99(r.computePlan!, r.executable!);
    expect(checkC99Invariants(gen.code)).toEqual([]);

    // 组件 C99
    const comp = generateSubsystemC99(semantic);
    expect(comp.ok, JSON.stringify(comp.diagnostics)).toBe(true);
    expect(comp.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(comp.diagnostics.filter((d) => d.code === 'I_FROM_NO_GOTO')).toEqual([]);
    expect(comp.code).toContain('7');
  });

  it('scope=global 同 tag 重复 Goto 仍报 E_GOTO_TAG（跨父子/兄弟）', () => {
    const semantic = globalGotoSemantic();
    const parent = semantic.subsystems!.d_parent;
    parent.blocks = [...parent.blocks, block('gDup', 'Goto', { tag: 'bus', scope: 'global' })];
    parent.lines = [...parent.lines, line('lDup', 'src', 'y', 'gDup', 'u')];
    const r = compile(semantic, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.filter((d) => d.code === 'E_GOTO_TAG').length).toBeGreaterThan(0);
  });

  it('局部 Goto 实例隔离、向下可见并遮蔽更高层同名 tag', () => {
    const semantic = semanticOf({
      blocks: [
        block('src', 'Compute', { body: 'def f(x):\n    yVal = add(x, 100)\n    return yVal' }),
        block('gTop', 'Goto', { tag: 'sig' }),
        block('fTop', 'From', { tag: 'sig' }),
        block('topOut', 'Compute', { body: 'def f(u):\n    y = add(u, 1)\n    return y' }),
        block('s1', 'Subsystem', { definition: 'd_parent', parameterValues: { v: 10 } }),
        block('s2', 'Subsystem', { definition: 'd_parent', parameterValues: { v: 20 } }),
        block('r1', 'Compute', { body: 'def f(u):\n    y1 = add(u, 1)\n    return y1' }),
        block('r2', 'Compute', { body: 'def f(u):\n    y2 = add(u, 2)\n    return y2' }),
        block('d_y', 'UnitDelay', { ts: 'default', x0: 0 }),
        block('d_y1', 'UnitDelay', { ts: 'default', x0: 0 }),
        block('d_y2', 'UnitDelay', { ts: 'default', x0: 0 }),
      ],
      lines: [
        line('l0', 'src', 'yVal', 'gTop', 'u'),
        line('l0b', 'src', 'yVal', 's1', 'in_p'),
        line('l0c', 'src', 'yVal', 's2', 'in_p'),
        line('l1', 'fTop', 'y', 'topOut', 'u'),
        line('l2', 's1', 'out1', 'r1', 'u'),
        line('l3', 's2', 'out1', 'r2', 'u'),
        line('l4', 'topOut', 'y', 'd_y', 'u'),
        line('l5', 'r1', 'y1', 'd_y1', 'u'),
        line('l6', 'r2', 'y2', 'd_y2', 'u'),
      ],
      boundaries: {
        inputs: [{ name: 'x', type: 'real', dtype: 'float64' }],
        constants: {},
        outputs: [
          { name: 'y', dtype: 'float64' },
          { name: 'y1', dtype: 'float64' },
          { name: 'y2', dtype: 'float64' },
        ],
      },
      outputs: [
        { name: 'y', dtype: 'float64' },
        { name: 'y1', dtype: 'float64' },
        { name: 'y2', dtype: 'float64' },
      ],
      subsystems: {
        d_parent: {
          parameters: { v: { type: 'float64', external: true } },
          blocks: [
            block('i_p', 'Inport', { name: 'in_p' }),
            block('c', 'Constant', { value: 'v' }),
            block('addLocal', 'Compute', { body: 'def f(a, b):\n    yLocal = add(a, b)\n    return yLocal' }),
            block('gLocal', 'Goto', { tag: 'sig' }),
            block('fLocal', 'From', { tag: 'sig' }),
            block('sub', 'Subsystem', { definition: 'd_child' }),
            block('parent_o', 'Outport', { name: 'out1' }),
          ],
          lines: [
            line('m_in', 'i_p', 'y', 'addLocal', 'a'),
            line('m_c', 'c', 'y', 'addLocal', 'b'),
            line('m0', 'addLocal', 'yLocal', 'gLocal', 'u'),
            line('m1', 'fLocal', 'y', 'sub', 'in1'),
            line('m2', 'sub', 'out1', 'parent_o', 'u'),
          ],
        },
        d_child: {
          blocks: [
            block('i', 'Inport', { name: 'in1' }),
            block('fDown', 'From', { tag: 'sig' }),
            block('add', 'Compute', { body: 'def f(a, b):\n    out1 = add(a, b)\n    return out1' }),
            block('child_o', 'Outport', { name: 'out1' }),
          ],
          lines: [
            line('n0', 'i', 'y', 'add', 'a'),
            line('n1', 'fDown', 'y', 'add', 'b'),
            line('n2', 'add', 'out1', 'child_o', 'u'),
          ],
        },
      },
    });
    const v = validate(semantic, compilerRegistry.blocks);
    expect(v.ok, JSON.stringify(v.diagnostics)).toBe(true);
    const x = expandSubsystems(v.normalized!);
    expect(x.ok, JSON.stringify(x.diagnostics)).toBe(true);
    const tagOf = (id: string): unknown => x.expanded!.blocks.find((b) => b.id === id)?.params.tag;
    expect(tagOf('gTop')).toBe('__scope_root__/sig');
    expect(tagOf('fTop')).toBe('__scope_root__/sig');
    expect(tagOf('s1/gLocal')).toBe('s1/sig');
    expect(tagOf('s1/fLocal')).toBe('s1/sig');
    expect(tagOf('s1/sub/fDown')).toBe('s1/sig');
    expect(tagOf('s2/gLocal')).toBe('s2/sig');
    expect(tagOf('s2/sub/fDown')).toBe('s2/sig');

    // x=100 → src=200；根局部 201；s1=2*(200+10)+1=421；s2=2*(200+20)+2=442
    const outputs = evalOutputs(semantic, 1, { x: 100 });
    expect(outputs.y).toBe(201);
    expect(outputs.y1).toBe(421);
    expect(outputs.y2).toBe(442);

    const r = compile(semantic, { cache: false });
    const gen = generateC99(r.computePlan!, r.executable!);
    expect(checkC99Invariants(gen.code)).toEqual([]);
  });

  it('From 无匹配 Goto：输出常量 0 + I_FROM_NO_GOTO info，不阻断编译且不混入 warningCodes', () => {
    const semantic = semanticOf({
      blocks: [
        block('f', 'From', { tag: 'ghost' }),
        block('k', 'Compute', { body: 'def f(u):\n    y = add(u, 5)\n    return y' }),
        block('d', 'UnitDelay', { ts: 'default', x0: 0 }),
      ],
      lines: [line('l0', 'f', 'y', 'k', 'u'), line('l1', 'k', 'y', 'd', 'u')],
    });
    const r = compile(semantic, { cache: false });
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    const infos = infoOf(r.diagnostics, 'I_FROM_NO_GOTO');
    expect(infos).toHaveLength(1);
    expect(infos[0].severity).toBe('info');
    expect(infos[0].origin?.blockId).toBe('f');
    expect(warningCodes(r.diagnostics)).toEqual([]);
    expect(evalOutputs(semantic).y).toBe(5);
    const gen = generateC99(r.computePlan!, r.executable!);
    expect(checkC99Invariants(gen.code)).toEqual([]);
  });

  it('组件 C99 路径：From 无匹配 Goto 输出 0 + I_FROM_NO_GOTO info，不阻断', () => {
    const semantic = semanticOf({
      blocks: [block('ctrl', 'Subsystem', { definition: 'd' })],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        d: {
          blocks: [
            block('f', 'From', { tag: 'ghost' }),
            block('k', 'Compute', { body: 'def f(u):\n    y = add(u, 5)\n    return y' }),
            block('comp_o', 'Outport', { name: 'y', dtype: 'float64' }),
          ],
          lines: [line('l0', 'f', 'y', 'k', 'u'), line('l1', 'k', 'y', 'comp_o', 'u')],
        },
      },
    });
    const comp = generateSubsystemC99(semantic);
    expect(comp.ok, JSON.stringify(comp.diagnostics)).toBe(true);
    const infos = infoOf(comp.diagnostics, 'I_FROM_NO_GOTO');
    expect(infos).toHaveLength(1);
    expect(infos[0].severity).toBe('info');
    expect(comp.report?.warnings ?? []).toEqual([]);
    expect(comp.code).toContain('__goto_zero__f');
    expect(comp.code).toContain('5');
  });
});

/** 参数向下继承与遮蔽（含 Compute 与块参数引用） */
function inheritedParamsSemantic(): Semantic {
  return semanticOf({
    parameters: {
      p: { value: 100, type: 'float64' },
      g: { value: 2, type: 'float64' },
    },
    blocks: [
      block('s', 'Subsystem', { definition: 'd_outer', parameterValues: { k: 3 } }),
      block('d_out', 'UnitDelay', { ts: 'default', x0: 0 }),
    ],
    lines: [line('root_out', 's', 'out1', 'd_out', 'u')],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 }, codegen: { targets: ['s'] } },
    subsystems: {
      d_outer: {
        parameters: {
          k: { type: 'float64', default: 1, external: true },
          p: { type: 'float64', default: 7, external: false },
        },
        blocks: [
          block('c1', 'Constant', { value: 'k' }),
          block('c2', 'Constant', { value: 'p' }),
          block('comb', 'Compute', { body: 'def f(a, b, c):\n    y = add(add(a, b), c)\n    return y' }),
          block('sub', 'Subsystem', { definition: 'd_inner' }),
          block('outer_o', 'Outport', { name: 'out1', dtype: 'float64' }),
        ],
        lines: [
          line('m0', 'c1', 'y', 'comb', 'a'),
          line('m1', 'c2', 'y', 'comb', 'b'),
          line('m2', 'sub', 'out1', 'comb', 'c'),
          line('m3', 'comb', 'y', 'outer_o', 'u'),
        ],
      },
      d_inner: {
        parameters: { p: { type: 'float64', default: 9, external: false } },
        blocks: [
          block('ci', 'Constant', { value: 'k' }),
          block('cc', 'Compute', {
            body: 'def f(u):\n    out1 = add(add(add(u, k), p), g)\n    return out1',
          }),
          block('inner_o', 'Outport', { name: 'out1', dtype: 'float64' }),
        ],
        lines: [line('n0', 'ci', 'y', 'cc', 'u'), line('n1', 'cc', 'out1', 'inner_o', 'u')],
      },
    },
  });
}

describe('子模块参数向下继承与遮蔽', () => {
  it('继承参数进入块参数与 Compute，遮蔽输出 I_PARAM_SHADOWED info，不阻断编译', () => {
    const semantic = inheritedParamsSemantic();
    // 3(k) + 7(p 遮蔽全局 100) + [3(k 继承) + 3(ci) + 9(p 遮蔽外层 7) + 2(g 全局)] = 27
    const outputs = evalOutputs(semantic);
    expect(outputs.y).toBeCloseTo(27, 9);

    const r = compile(semantic, { cache: false });
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    const infos = infoOf(r.diagnostics, 'I_PARAM_SHADOWED');
    expect(infos).toHaveLength(2);
    expect(infos.every((d) => d.severity === 'info')).toBe(true);
    expect(infos.map((d) => d.origin?.blockId).sort()).toEqual(['s', 's/sub']);
    expect(warningCodes(r.diagnostics)).toEqual([]);

        const v = validate(semantic, compilerRegistry.blocks);
    expect(v.ok, JSON.stringify(v.diagnostics)).toBe(true);
    const expanded = expandSubsystems(v.normalized!).expanded!;
    const inner = expanded.blocks.find((b) => b.id === 's/sub/cc')!;
    const outer = expanded.blocks.find((b) => b.id === 's/comb')!;
    expect(r.computePlan!.constants.__lp_s_k).toBe(3);
    expect(r.computePlan!.constants.__lp_s_p).toBe(7);
    expect(r.computePlan!.constants.__lp_s_sub_p).toBe(9);
    expect(inner.params!.__localParams).toMatchObject({ k: '__lp_s_k', p: '__lp_s_sub_p' });
    expect(inner.params!.__localParamTypes).toMatchObject({
      __lp_s_k: 'float64',
      __lp_s_sub_p: 'float64',
    });
    expect(outer.params!.__localParams).toMatchObject({ k: '__lp_s_k', p: '__lp_s_p' });
    // 类型化仿真锚点由继承参数提供
    expect(r.computePlan!.types).toBeDefined();

    const gen = generateC99(r.computePlan!, r.executable!);
    expect(checkC99Invariants(gen.code)).toEqual([]);
  });

  it('参数所有权不变：子实例不能为继承参数赋值', () => {
    const semantic = inheritedParamsSemantic();
    semantic.subsystems!.d_outer.blocks.find((b) => b.id === 'sub')!.params.parameterValues = { k: 9 };
    const r = compile(semantic, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_PARAM')).toBe(true);
  });

  it('组件 C99 路径同步参数继承与遮蔽 info', () => {
    const semantic = inheritedParamsSemantic();
    const comp = generateSubsystemC99(semantic);
    expect(comp.ok, JSON.stringify(comp.diagnostics)).toBe(true);
    const infos = infoOf(comp.diagnostics, 'I_PARAM_SHADOWED');
    expect(infos).toHaveLength(2);
    expect(infos.every((d) => d.severity === 'info')).toBe(true);
    expect(comp.report?.warnings ?? []).toEqual([]);
    expect(comp.code).toContain('3');
    expect(comp.code).toContain('9');
    expect(comp.code).toContain('7.0');
  });
});

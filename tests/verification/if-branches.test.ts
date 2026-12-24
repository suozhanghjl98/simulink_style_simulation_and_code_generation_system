/**
 * Compute 函数体 if 语句整模型编译/仿真验证：
 *  - 静态可判定分支（全局/局部参数条件）只展开选中分支；
 *  - 动态条件分支降级为 mux(sel, then, else)，覆盖 else 赋值、嵌套 if/elif、提前 return；
 *  - 严格类型化路径与整模型 C99 生成（mux 模板）同样正确。
 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateC99 } from '../../runtime/codegen/c99';

interface CompileLiteralOptions {
  u?: number;
  sel?: number;
  parameters?: Semantic['parameters'];
  extraInputs?: Array<{ port: string; value: number }>;
}

/** 常量块 → Compute 单输出 y；可选额外常量输入与全局参数 */
function computeSemantic(body: string, opts: CompileLiteralOptions = {}): Semantic {
  const u = opts.u ?? 1;
  const blocks: Semantic['blocks'] = [
    { id: 'cu', type: 'Constant', params: { value: u } },
    { id: 'c1', type: 'Compute', params: { body } },
    { id: 'd_out', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
  ];
  const lines: NonNullable<Semantic['lines']> = [
    { id: 'l0', from: { block: 'cu', port: 'y' }, to: { block: 'c1', port: 'u' } },
    { id: 'lout', from: { block: 'c1', port: 'y' }, to: { block: 'd_out', port: 'u' } },
  ];
  for (const [index, item] of (opts.extraInputs ?? []).entries()) {
    const id = `c_${item.port}`;
    blocks.push({ id, type: 'Constant', params: { value: item.value } });
    lines.push({ id: `lx${index}`, from: { block: id, port: 'y' }, to: { block: 'c1', port: item.port } });
  }
  if (opts.sel !== undefined) {
    blocks.push({ id: 'c_sel', type: 'Constant', params: { value: opts.sel } });
    lines.push({ id: 'lsel', from: { block: 'c_sel', port: 'y' }, to: { block: 'c1', port: 'sel' } });
  }
  return {
    blocks,
    lines,
    boundaries: {
      inputs: [],
      constants: {},
      outputs: [{ name: 'y' }],
    },
    config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
    outputs: [{ name: 'y' }],
    ...(opts.parameters ? { parameters: opts.parameters } : {}),
  };
}

function compileOk(semantic: Semantic) {
  const result = compile(semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  return result;
}

function runY(semantic: Semantic, steps = 1): number[] {
  const result = compileOk(semantic);
  const discrete = createInterpreter(result.computePlan!);
  const continuous = createInterpreter(result.executable!.continuousPlan);
  const solver = createEulerSolver(result.executable!, {
    continuousEval: continuous.eval,
    discreteEval: discrete.eval,
  });
  return solver.run(steps).map((snap) => snap.outputs.y);
}

const FLAG_BODY = [
  'def f(u):',
  '    y = u',
  '    if flag:',
  '        y = neg(u)',
  '    return y',
].join('\n');

const SEL_BODY = [
  'def f(u, sel):',
  '    y = u',
  '    if sel:',
  '        y = neg(u)',
  '    return y',
].join('\n');

describe('if 分支：静态可判定（全局 bool 参数）', () => {
  it('flag=0 保持原值 1，flag=1 走 then 分支得 -1', () => {
    expect(runY(computeSemantic(FLAG_BODY, { u: 1, parameters: { flag: { value: 0, type: 'bool' } } }))).toEqual([1]);
    expect(runY(computeSemantic(FLAG_BODY, { u: 1, parameters: { flag: { value: 1, type: 'bool' } } }))).toEqual([-1]);
  });
});

describe('if 分支：动态条件（输入端口与表达式）', () => {
  it('条件来自输入端口 sel：0/1 分别取 else/then', () => {
    expect(runY(computeSemantic(SEL_BODY, { u: 1, sel: 0 }))).toEqual([1]);
    expect(runY(computeSemantic(SEL_BODY, { u: 1, sel: 1 }))).toEqual([-1]);
  });

  it('条件为表达式 if u > 0 且 else 分支赋值', () => {
    const body = [
      'def f(u):',
      '    y = u',
      '    if u > 0:',
      '        y = neg(u)',
      '    else:',
      '        y = mul(u, 2)',
      '    return y',
    ].join('\n');
    expect(runY(computeSemantic(body, { u: 1 }))).toEqual([-1]);
    expect(runY(computeSemantic(body, { u: -1 }))).toEqual([-2]);
  });

  it('嵌套 if / elif / else 的合并正确', () => {
    const body = [
      'def f(u):',
      '    y = 0',
      '    if u > 0:',
      '        if u > 10:',
      '            y = 100',
      '        else:',
      '            y = u',
      '    elif u == 0:',
      '        y = 5',
      '    else:',
      '        y = -u',
      '    return y',
    ].join('\n');
    expect(runY(computeSemantic(body, { u: 20 }))).toEqual([100]);
    expect(runY(computeSemantic(body, { u: 3 }))).toEqual([3]);
    expect(runY(computeSemantic(body, { u: 0 }))).toEqual([5]);
    expect(runY(computeSemantic(body, { u: -4 }))).toEqual([4]);
  });
});

describe('if 分支：提前 return 与多 return 路径', () => {
  it('if sel 内提前 return 2，否则落到 return 3', () => {
    const body = [
      'def f(u, sel):',
      '    if sel:',
      '        return 2',
      '    return 3',
    ].join('\n');
    expect(runY(computeSemantic(body, { u: 1, sel: 0 }))).toEqual([3]);
    expect(runY(computeSemantic(body, { u: 1, sel: 1 }))).toEqual([2]);
  });

  it('两分支都有 return', () => {
    const body = [
      'def f(u, sel):',
      '    if sel:',
      '        return neg(u)',
      '    else:',
      '        return add(u, 5)',
    ].join('\n');
    expect(runY(computeSemantic(body, { u: 1, sel: 1 }))).toEqual([-1]);
    expect(runY(computeSemantic(body, { u: 1, sel: 0 }))).toEqual([6]);
  });
});

describe('if 分支：子模块局部参数作为静态条件', () => {
  function localParamSemantic(
    parameters: NonNullable<Semantic['subsystems']>[string]['parameters'],
    parameterValues: Record<string, number>,
    body: string,
  ): Semantic {
    return {
      blocks: [
        { id: 'cu', type: 'Constant', params: { value: 1 } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd', parameterValues } },
        { id: 'd_out', type: 'UnitDelay', params: { ts: 'default', x0: 0 } },
      ],
      lines: [
        { id: 'l0', from: { block: 'cu', port: 'y' }, to: { block: 'sub', port: 'in1' } },
        { id: 'lout', from: { block: 'sub', port: 'out1' }, to: { block: 'd_out', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
      subsystems: {
        d: {
          parameters,
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'c1', type: 'Compute', params: { body } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [
            { id: 'm1', from: { block: 'i1', port: 'y' }, to: { block: 'c1', port: 'u' } },
            { id: 'm2', from: { block: 'c1', port: 'y' }, to: { block: 'o1', port: 'u' } },
          ],
        },
      },
    };
  }

  it('局部 bool 参数 0/1 分别走 else/then 分支', () => {
    const parameters = { flag: { type: 'bool' as const, external: true } };
    expect(runY(localParamSemantic(parameters, { flag: 0 }, FLAG_BODY))).toEqual([1]);
    expect(runY(localParamSemantic(parameters, { flag: 1 }, FLAG_BODY))).toEqual([-1]);
  });

  it('局部数值参数参与条件表达式（if mode == 2）', () => {
    const body = [
      'def f(u):',
      '    y = u',
      '    if mode == 2:',
      '        y = neg(u)',
      '    else:',
      '        y = add(u, 10)',
      '    return y',
    ].join('\n');
    const parameters = { mode: { type: 'int32' as const, external: true } };
    expect(runY(localParamSemantic(parameters, { mode: 2 }, body))).toEqual([-1]);
    expect(runY(localParamSemantic(parameters, { mode: 1 }, body))).toEqual([11]);
  });
});

describe('if 分支：严格类型化路径与整模型 C99', () => {
  it('带全局参数锚点的动态分支通过类型推定且结果正确', () => {
    const body = [
      'def f(u, sel):',
      '    y = mul(u, kp)',
      '    if sel:',
      '        y = neg(u)',
      '    return y',
    ].join('\n');
    const semantic = computeSemantic(body, {
      u: 3,
      sel: 1,
      parameters: { kp: { value: 2, type: 'float64' } },
    });
    const result = compileOk(semantic);
    expect(result.computePlan!.types).toBeDefined();
    const muxNode = result.computePlan!.nodes.find((node) => node.op === 'mux');
    expect(muxNode).toBeDefined();
    expect(runY(semantic)).toEqual([-3]);
    // sel=0 走 else，返回 u*kp=6
    expect(runY(computeSemantic(body, {
      u: 3,
      sel: 0,
      parameters: { kp: { value: 2, type: 'float64' } },
    }))).toEqual([6]);
  });

  it('整模型 C99 生成包含 mux 条件选择模板', () => {
    const result = compileOk(computeSemantic(SEL_BODY, { u: 1, sel: 1 }));
    const generated = generateC99(result.computePlan!, result.executable!);
    expect(generated.code).toContain('!= 0.0 ?');
  });
});

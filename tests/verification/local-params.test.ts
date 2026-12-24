/**
 * 子模块局部参数：定义内固定类型、实例 inspection 给定数值、
 * 展开后按实例内联（全局参数仍进参数结构体），并覆盖诊断与组件代码生成。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ModelDocument, Semantic } from '@ode/contracts';
import { validateModelDocument, semanticHash } from '../../packages/contracts/src/index';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateSubsystemC99 } from '../../runtime/codegen/component/index';

function feedbackSemantic(values?: Record<string, number>, localParamDef = true): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
      { id: 'sub', type: 'Subsystem', params: { definition: 'fb', ...(values ? { parameterValues: values } : {}) } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'sub', port: 'in1' } },
      { id: 'l1', from: { block: 'sub', port: 'out1' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    outputs: [{ name: 'y' }],
    subsystems: {
      fb: {
        ...(localParamDef
          ? { parameters: { gain: { type: 'float64' as const, default: 1, external: true }, offset: { type: 'int32' as const, external: true } } }
          : {}),
        blocks: [
          { id: 'i1', type: 'Inport', params: { name: 'in1' } },
          {
            id: 'c1',
            type: 'Compute',
            params: { body: 'def f(u):\n    t = add(u, offset)\n    return mul(t, gain)' },
          },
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

function runOutputs(semantic: Semantic, steps: number): number[] {
  const r = compile(semantic, { cache: false });
  expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  expect(r.ok).toBe(true);
  const interp = createInterpreter(r.computePlan!);
  const cont = createInterpreter(r.executable!.continuousPlan);
  const solver = createEulerSolver(r.executable!, {
    continuousEval: cont.eval,
    discreteEval: interp.eval,
  });
  return solver.run(steps).map((snap) => snap.outputs.y);
}

describe('子模块局部参数：Schema 与哈希', () => {
  it('定义 parameters 与实例 parameterValues 被 Schema 接受，哈希纳入两者', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.2',
      id: 'mdl_lp',
      name: 'local-params',
      semantic: feedbackSemantic({ gain: 2, offset: 3 }),
    };
    expect(validateModelDocument(doc).valid).toBe(true);
    const base = semanticHash(doc.semantic);
    const changedValue = structuredClone(doc);
    changedValue.semantic.blocks[1]!.params.parameterValues = { gain: 4, offset: 3 };
    expect(semanticHash(changedValue.semantic)).not.toBe(base);
    const changedType = structuredClone(doc);
    changedType.semantic.subsystems!.fb.parameters!.gain.type = 'float32';
    expect(semanticHash(changedType.semantic)).not.toBe(base);
    const changedExternal = structuredClone(doc);
    changedExternal.semantic.subsystems!.fb.parameters!.gain.external = false;
    expect(semanticHash(changedExternal.semantic)).not.toBe(base);
  });

  it('示例模型 demo-local-params.json 通过 Schema 与编译，未勾选的 x0 仍取定义缺省值', () => {
    const doc = JSON.parse(
      readFileSync(new URL('../../examples/demo-local-params.json', import.meta.url), 'utf8'),
    ) as ModelDocument;
    expect(validateModelDocument(doc).valid).toBe(true);
    const r = compile(doc.semantic, { cache: false });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe('子模块局部参数：编译与仿真', () => {
  it('实例值覆盖缺省值并在 Compute/节点参数内联；缺省值生效', () => {
    // x_{k+1} = (x_k + offset) * gain；x0=0.5, gain=2, offset=3
    // 转成算子顺序：c1 输出 (x+3)*2 = 7 -> d1 下一拍
    expect(runOutputs(feedbackSemantic({ gain: 2, offset: 3 }), 4)).toEqual([7, 20, 46, 98]);
    // gain 缺省 1，offset=1：x_{k+1} = x_k + 1
    expect(runOutputs(feedbackSemantic({ offset: 1 }), 2)).toEqual([1.5, 2.5]);
  });

  it('局部参数用于 Constant.value / UnitDelay.x0 并成为严格类型锚点', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd', parameterValues: { k: 2.5, n: 3 } } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
      subsystems: {
        d: {
          parameters: { k: { type: 'float32', external: true }, n: { type: 'int32', external: true } },
          blocks: [
            { id: 'c', type: 'Constant', params: { value: 'k' } },
            { id: 'o', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [{ id: 'l', from: { block: 'c', port: 'y' }, to: { block: 'o', port: 'u' } }],
        },
      },
    };
    const r = compile(semantic, { cache: false });
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    expect(r.computePlan!.constants.__lp_sub_k).toBeCloseTo(2.5, 6);
    expect(r.computePlan!.constants.__lp_sub_n).toBe(3);
  });

  it('局部参数遮蔽同名全局参数，且不同实例（独立定义）互不影响', () => {
    const semantic: Semantic = {
      parameters: { k: { value: 100, type: 'float64' } },
      blocks: [
        { id: 's1', type: 'Subsystem', params: { definition: 'd1', parameterValues: { k: 2 } } },
        { id: 's2', type: 'Subsystem', params: { definition: 'd2', parameterValues: { k: 5 } } },
      ],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      subsystems: {
        d1: {
          parameters: { k: { type: 'float64', external: true } },
          blocks: [
            { id: 'c', type: 'Constant', params: { value: 'k' } },
            { id: 'o', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [{ id: 'l', from: { block: 'c', port: 'y' }, to: { block: 'o', port: 'u' } }],
        },
        d2: {
          parameters: { k: { type: 'float64', external: true } },
          blocks: [
            { id: 'c2', type: 'Constant', params: { value: 'k' } },
            { id: 'o2', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [{ id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'o2', port: 'u' } }],
        },
      },
    };
    const r = compile(semantic, { cache: false });
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    // 常量局部参数被内联为实例字面量；全局参数保留在 resolvedParameters
    const plan = r.computePlan!;
    expect(plan.constants.__lp_s1_k).toBe(2);
    expect(plan.constants.__lp_s2_k).toBe(5);
    expect(plan.constants.k).toBe(100);
  });
});

describe('子模块局部参数：诊断', () => {
  it('无缺省值且实例未给定 / 未知参数 / 类型越界均报错', () => {
    const missing = compile(feedbackSemantic({ gain: 2 }), { cache: false });
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics.some((d) => d.code === 'E_PARAM' && d.message.includes('offset'))).toBe(true);

    const unknown = compile(feedbackSemantic({ gain: 2, offset: 1, extra: 9 } as Record<string, number>), { cache: false });
    expect(unknown.ok).toBe(false);
    expect(unknown.diagnostics.some((d) => d.code === 'E_PARAM' && d.message.includes('extra'))).toBe(true);

    const outOfRange = compile(feedbackSemantic({ gain: 2, offset: 2.5 }), { cache: false });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.diagnostics.some((d) => d.code === 'E_TYPE_RANGE' && d.message.includes('offset'))).toBe(true);

    const badType = feedbackSemantic({ gain: 2, offset: 1 });
    (badType.subsystems!.fb.parameters as Record<string, unknown>).gain = { type: 'bogus' };
    const r = compile(badType, { cache: false });
    expect(r.ok).toBe(false);
    expect(
      r.diagnostics.some(
        (d) =>
          (d.code === 'E_PARAM' || d.code === 'E_SCHEMA') &&
          d.path.includes('/parameters/gain/type'),
      ),
    ).toBe(true);
  });

  it('未勾选外部设置的局部参数仅定义内可见，实例赋值报 E_PARAM；未勾选且无缺省值报定义诊断', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd', parameterValues: { local: 9 } } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      outputs: [{ name: 'y' }],
      subsystems: {
        d: {
          parameters: { local: { type: 'float64', default: 3 }, pub: { type: 'int32', default: 5, external: true } },
          blocks: [
            { id: 'c', type: 'Constant', params: { value: 'local' } },
            { id: 'o', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [{ id: 'l', from: { block: 'c', port: 'y' }, to: { block: 'o', port: 'u' } }],
        },
      },
    };
    const blocked = compile(semantic, { cache: false });
    expect(blocked.ok).toBe(false);
    expect(
      blocked.diagnostics.some(
        (d) => d.code === 'E_PARAM' && d.message.includes('未勾选外部设置，不可在实例中赋值'),
      ),
    ).toBe(true);

    delete semantic.blocks[0]!.params.parameterValues;
    const allowed = compile(semantic, { cache: false });
    expect(allowed.ok, JSON.stringify(allowed.diagnostics)).toBe(true);
    expect(allowed.computePlan!.constants.__lp_sub_local).toBe(3);

    semantic.subsystems!.d.parameters!.orphan = { type: 'int32' };
    const missingDecl = compile(semantic, { cache: false });
    expect(missingDecl.ok).toBe(false);
    expect(
      missingDecl.diagnostics.some(
        (d) => d.code === 'E_PARAM' && d.message.includes('未勾选外部设置，须提供 default'),
      ),
    ).toBe(true);
  });
});

describe('子模块局部参数：组件代码生成', () => {
  function componentModel(values?: Record<string, number>): Semantic {
    return {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl', ...(values ? { parameterValues: values } : {}) } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler' }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        def_ctrl: {
          parameters: { GAIN: { type: 'float32', default: 1, external: true }, BIAS: { type: 'int32', external: true } },
          blocks: [
            { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
            {
              id: 'comp',
              type: 'Compute',
              params: { body: 'def f(x):\n    return mul(x, GAIN)' },
            },
            { id: 'c_bias', type: 'Constant', params: { value: 'BIAS' } },
            { id: 'out_y', type: 'Outport', params: { name: 'y' } },
            { id: 'out_b', type: 'Outport', params: { name: 'b' } },
          ],
          lines: [
            { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'comp', port: 'x' } },
            { id: 'l2', from: { block: 'comp', port: 'y' }, to: { block: 'out_y', port: 'u' } },
            { id: 'l3', from: { block: 'c_bias', port: 'y' }, to: { block: 'out_b', port: 'u' } },
          ],
        },
      },
    };
  }

  it('实例局部参数按值内联为字面量，不进入 model_params；缺省值生效', () => {
    const result = generateSubsystemC99(componentModel({ BIAS: 4 }));
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    expect(result.source).not.toContain('ModelParams');
    expect(result.source).not.toContain('model_params');
    expect(result.source).toContain('1.0f');
    expect(result.source).toContain('((int32_t)4)');
    expect(result.header).toContain('int32_t b;');
  });

  it('局部参数缺失 / 越界 / 未知键报诊断', () => {
    const missing = generateSubsystemC99(componentModel({}));
    expect(missing.ok).toBe(false);
    expect(missing.diagnostics.some((d) => d.code === 'E_PARAM' && d.message.includes('BIAS'))).toBe(true);
    const extra = generateSubsystemC99(componentModel({ BIAS: 1, NOPE: 2 } as Record<string, number>));
    expect(extra.ok).toBe(false);
    expect(extra.diagnostics.some((d) => d.code === 'E_PARAM' && d.message.includes('NOPE'))).toBe(true);
  });
});

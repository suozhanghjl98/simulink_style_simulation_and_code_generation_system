import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { DTYPE_CHOICES, semanticHash as contractHash } from '@ode/contracts';
import { compile, semanticHash } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createSolverState, snapshotOf } from '../../runtime/solver/state';

function baseSemantic(): Semantic {
  return {
    blocks: [
      { id: 'i', type: 'Integrator', params: { x0: 'x0p' } },
      {
        id: 'c',
        type: 'Compute',
        params: { body: 'def f(x):\n    return add(mul(x, kp), const.kp2)' },
      },
    ],
    lines: [
      { id: 'l1', from: { block: 'i', port: 'x' }, to: { block: 'c', port: 'x' } },
    ],
    boundaries: {
      inputs: [],
      constants: { legacy: 2 },
      outputs: [{ name: 'y', dtype: 'float64' }],
    },
    config: { solver: { type: 'ode45', stop: 0.02 } },
    outputs: [{ name: 'y' }],
    parameters: {
      kp: { value: 2.5, type: 'float64' },
      kp2: { value: 3, type: 'defaultFloat' },
      x0p: { value: 1, type: 'defaultInt' },
      n: { value: 4, type: 'int32' },
      flag: { value: 1, type: 'bool' },
      r: { value: 0.5, type: 'float32' },
    },
  };
}

function withParam(overrides: Record<string, unknown>): Semantic {
  const s = baseSemantic();
  s.parameters = overrides as Semantic['parameters'];
  return s;
}

describe('全局参数：基础校验与解析', () => {
  it('合法参数合并常量表、解析默认类型并贯穿计划元数据', () => {
    const s = baseSemantic();
    // 输出改为由 Compute y 连线 signal=y
    s.lines!.push({ id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'i', port: 'dx/dt' }, signal: 'y' });
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    expect(r.executable?.globalParameters).toBeDefined();
    const gp = r.executable!.globalParameters!;
    expect(gp.kp).toMatchObject({ value: 2.5, type: 'float64', tunable: false, declaredType: 'float64' });
    expect(gp.kp2).toMatchObject({ value: 3, type: 'float64', declaredType: 'defaultFloat' });
    expect(gp.x0p).toMatchObject({ value: 1, type: 'int32', declaredType: 'defaultInt' });
    expect(gp.flag).toMatchObject({ value: 1, type: 'bool' });
    expect(gp.r).toMatchObject({ value: Math.fround(0.5), type: 'float32' });
    // 参数值并入常量表；旧常量保留
    expect(r.computePlan!.constants.kp).toBe(2.5);
    expect(r.computePlan!.constants.kp2).toBe(3);
    expect(r.computePlan!.constants.legacy).toBe(2);
    // 积分初值通过参数解析为 1（计划初值）
    expect(Object.values(r.executable!.initialValues)).toContain(1);
  });

  it('defaultFloat / defaultInt 跟随 config.codegen 默认类型', () => {
    const s = withParam({
      kp2: { value: 1.5, type: 'defaultFloat' },
      x0p: { value: 1, type: 'defaultInt' },
    });
    s.blocks = [{ id: 'k', type: 'Constant', params: { value: 'kp2' } }];
    s.lines = [];
    s.outputs = [];
    s.boundaries = { inputs: [], constants: {}, outputs: [] };
    s.config = { solver: { type: 'ode45' }, codegen: { targets: [], defaultFloat: 'float32', defaultInt: 'int16' } };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    expect(r.executable!.globalParameters!.kp2!.type).toBe('float32');
    expect(r.executable!.globalParameters!.x0p!.type).toBe('int16');

    const s2 = withParam({ x0p: { value: 1, type: 'defaultInt' } });
    s2.blocks = [{ id: 'i', type: 'Integrator', params: { x0: 'x0p' } }];
    s2.lines = [];
    s2.outputs = [];
    s2.boundaries = { inputs: [], constants: {}, outputs: [] };
    s2.config = { solver: { type: 'ode45' }, codegen: { targets: [], defaultFloat: 'float32', defaultInt: 'int16' } };
    const r2 = compile(s2, { cache: false });
    expect(r2.ok).toBe(true);
    expect(r2.executable!.globalParameters!.x0p!.type).toBe('int16');
  });

  it('参数名非法 / 保留字 / 与旧常量重名 / 类型非法 / 越界均报 E_PARAM 或 E_TYPE_RANGE', () => {
    const badName = compile(withParam({ '1bad': { value: 1, type: 'int32' } }), { cache: false });
    expect(badName.ok).toBe(false);
    expect(badName.diagnostics.some((d) => d.code === 'E_PARAM')).toBe(true);

    const reserved = compile(withParam({ ['if']: { value: 1, type: 'int32' } }), { cache: false });
    expect(reserved.ok).toBe(false);
    expect(reserved.diagnostics.some((d) => d.code === 'E_PARAM')).toBe(true);

    const dup = compile(withParam({ legacy: { value: 1, type: 'int32' } }), { cache: false });
    expect(dup.ok).toBe(false);
    expect(dup.diagnostics.some((d) => d.code === 'E_PARAM')).toBe(true);

    const badType = compile(withParam({ kp: { value: 1, type: 'int128' } }), { cache: false });
    expect(badType.ok).toBe(false);
    expect(badType.diagnostics.some((d) => d.code === 'E_PARAM' || d.code === 'E_SCHEMA')).toBe(true);

    const range = compile(
      withParam({ kp: { value: 2.5, type: 'float64' }, kp2: { value: 3, type: 'float64' }, x0p: { value: 1, type: 'int32' }, n: { value: 300, type: 'int8' } }),
      { cache: false },
    );
    expect(range.ok).toBe(false);
    expect(range.diagnostics.some((d) => d.code === 'E_TYPE_RANGE')).toBe(true);

    const boolRange = compile(
      withParam({ kp: { value: 2.5, type: 'float64' }, kp2: { value: 3, type: 'float64' }, x0p: { value: 1, type: 'int32' }, flag: { value: 2, type: 'bool' } }),
      { cache: false },
    );
    expect(boolRange.ok).toBe(false);
    expect(boolRange.diagnostics.some((d) => d.code === 'E_TYPE_RANGE')).toBe(true);

    const tunableBad = compile(
      withParam({ kp: { value: 2.5, type: 'float64' }, kp2: { value: 3, type: 'float64' }, x0p: { value: 1, type: 'int32' }, flag: { value: 1, type: 'bool', tunable: 'yes' } }),
      { cache: false },
    );
    expect(tunableBad.ok).toBe(false);
    expect(tunableBad.diagnostics.some((d) => d.code === 'E_PARAM' || d.code === 'E_SCHEMA')).toBe(true);
  });

  it('模块参数引用未定义参数报 E_PARAM', () => {
    const s = withParam({ kp: { value: 2.5, type: 'float64' }, kp2: { value: 3, type: 'float64' } });
    // baseSemantic 仍引用 x0p（已被移除）
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    const d = r.diagnostics.find((x) => x.code === 'E_PARAM');
    expect(d).toBeDefined();
    expect(d!.message).toContain('x0p');
  });

  it('Constant.value 引用参数：无 dtype 时继承参数类型；与显式 dtype 冲突报 E_TYPE_CONFLICT', () => {
    const s = withParam({ kp: { value: 2.5, type: 'float32' }, kp2: { value: 1, type: 'int32' } });
    s.blocks = [
      { id: 'k', type: 'Constant', params: { value: 'kp' } },
      { id: 'd', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'float32' } },
    ];
    s.lines = [
      { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'd', port: 'u' } },
      { id: 'l2', from: { block: 'd', port: 'y' }, to: { block: 'k', port: 'control' } },
    ].slice(0, 1);
    s.outputs = [];
    s.boundaries.outputs = [];
    const ok = compile(s, { cache: false });
    expect(ok.ok).toBe(true);
    expect(ok.executable?.signalStores).toBeUndefined();

    const bad = withParam({ kp: { value: 2.5, type: 'float32' }, kp2: { value: 1, type: 'int32' } });
    bad.blocks = [{ id: 'k', type: 'Constant', params: { value: 'kp', dtype: 'float64' } }];
    bad.lines = [];
    bad.outputs = [];
    bad.boundaries = { inputs: [], constants: {}, outputs: [] };
    const r = compile(bad, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('严格类型锚点：Compute 中参数类型与信号类型不一致需 Convert', () => {
    const s: Semantic = {
      blocks: [
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 1, dtype: 'float64' } },
        { id: 'c', type: 'Compute', params: { body: 'def f(x):\n    return add(x, kp)' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'x' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      outputs: [{ name: 'y' }],
      parameters: { kp: { value: 2, type: 'int32' } },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('Compute 中直接引用参数名/const.名按声明类型参与仿真计算', () => {
    const s: Semantic = {
      blocks: [
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 1, dtype: 'float64' } },
        { id: 'c', type: 'Compute', params: { body: 'def f(x):\n    return add(mul(x, kp), const.kp2)' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'x' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' }, signal: 'y' },
      ],
      boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      outputs: [{ name: 'y' }],
      parameters: {
        kp: { value: 2.5, type: 'float64' },
        kp2: { value: 3, type: 'defaultFloat' },
      },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    expect(r.computePlan!.nodes.some((n) => n.in.includes('const.kp'))).toBe(true);
    expect(r.computePlan!.nodes.some((n) => n.in.includes('const.kp2'))).toBe(true);
    const interp = createInterpreter(r.computePlan!);
    let st = snapshotOf(createSolverState(r.executable!));
    const y0 = interp.step(st, 0, {}).outputs.y;
    expect(y0).toBeCloseTo(1 * 2.5 + 3, 12);
  });

  it('Constant.value 引用参数时计划常量源保留参数名（供代码生成访问参数结构体）', () => {
    const s: Semantic = {
      blocks: [{ id: 'k', type: 'Constant', params: { value: 'kp' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'ode45' } },
      parameters: { kp: { value: 2.5, type: 'float64' } },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    const src = r.computePlan!.sources.find((x) => x.kind === 'constant');
    expect(src?.name).toBe('kp');
    expect(r.computePlan!.constants.kp).toBe(2.5);
  });

  it('语义哈希包含参数表：修改值或类型会改变哈希', () => {
    const a = baseSemantic();
    const b = baseSemantic();
    b.parameters!.kp = { value: 9.5, type: 'float64' };
    expect(semanticHash(a)).not.toBe(semanticHash(b));
    expect(contractHash(a)).toBe(semanticHash(a));
    const c = baseSemantic();
    c.parameters!.kp = { value: 2.5, type: 'float32' };
    expect(semanticHash(a)).not.toBe(semanticHash(c));
  });

  it('类型选项包含 9 种具体类型 + 两个默认别名', () => {
    expect(DTYPE_CHOICES).toEqual([
      'bool', 'int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32', 'float32', 'float64',
      'defaultFloat', 'defaultInt',
    ]);
  });

  it('kind=constant 标记常数、禁止可调，旧常量表与 const. 前缀给非阻断弃用警告', () => {
    const s = baseSemantic();
    s.parameters = {
      kp: { value: 2.5, type: 'float64', kind: 'constant' },
      kp2: { value: 3, type: 'defaultFloat' },
      x0p: { value: 1, type: 'defaultInt' },
      n: { value: 4, type: 'int32' },
      flag: { value: 1, type: 'bool' },
      r: { value: 0.5, type: 'float32' },
    };
    const r = compile(s, { cache: false });
    expect(r.ok).toBe(true);
    expect(r.executable?.globalParameters?.kp?.kind).toBe('constant');
    expect(r.executable?.globalParameters?.kp2?.kind).toBe('parameter');
    expect(r.diagnostics.map((d) => d.code)).toContain('W_DEPRECATED_BOUNDARY_CONSTANTS');
    expect(r.diagnostics.map((d) => d.code)).toContain('W_DEPRECATED_CONST_PREFIX');

    s.parameters.kp = { value: 2.5, type: 'float64', kind: 'constant', tunable: true };
    const bad = compile(s, { cache: false });
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toContain('E_PARAM');
  });
});

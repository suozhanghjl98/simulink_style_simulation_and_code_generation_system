/**
 * 整模型类型化仿真回归：
 *  - 编译期类型推定（PlanTypes）：dtype 锚点、算子统一、Convert/TypeSpec 约束；
 *  - 解释器按类型执行：整型按位宽回绕、整型除法向零截断、float32 每步舍入、
 *    Convert 饱和转换（与 runtime/codegen/component/emit.ts 的 conv_* 语义一致）；
 *  - 类型冲突/越界以 E_TYPE_* 阻断编译；
 *  - 未标注 dtype 的旧模型不生成 types，行为逐位不变。
 */
import { describe, expect, it } from 'vitest';
import type { DtypeChoice, Semantic } from '@ode/contracts';
import { validateComputePlan } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { directSemantic } from './models';

function baseConfig() {
  return { solver: { type: 'fixed-step-euler' as const, h: 0.01 } };
}

/* ----------------------------- 测试模型构造 ----------------------------- */

/** int16 累加器：input x(int16) → add(prev, x) → 1/z(int16) 写回，输出 y=int16 */
function wrapInt16Semantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c',
        type: 'Compute',
        params: { body: 'def f(x, prev):\n    y = add(prev, x)\n    return y' },
      },
      { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'int16' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
      { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
    ],
    boundaries: {
      inputs: [{ name: 'x', type: 'real', dtype: 'int16' }],
      constants: {},
      outputs: [{ name: 'y', dtype: 'int16' }],
    },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/** float32 PI 积分器：i_new = i + 0.5 * (r - y_meas)，1/z(float32) 保存 i */
function float32PiSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'integ',
        type: 'Compute',
        params: {
          body: 'def f(r, y_meas, i_prev):\n    e = r - y_meas\n    y = add(i_prev, mul(0.5, e))\n    return y',
        },
      },
      { id: 'hold_i', type: 'UnitDelay', params: { ts: 'default', x0: 0.25, dtype: 'float32' } },
    ],
    lines: [
      { id: 'l3', from: { block: 'hold_i', port: 'y' }, to: { block: 'integ', port: 'i_prev' } },
      { id: 'l4', from: { block: 'integ', port: 'y' }, to: { block: 'hold_i', port: 'u' } },
    ],
    boundaries: {
      inputs: [
        { name: 'r', type: 'real', dtype: 'float32' },
        { name: 'y_meas', type: 'real', dtype: 'float32' },
      ],
      constants: {},
      outputs: [{ name: 'y', dtype: 'float32' }],
    },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/**
 * float64 输入 → Convert(int16 饱和) → add(prev:int16) → 1/z(int16) 写回；
 * 同时覆盖 Convert 饱和、整型加回绕、状态类型由写回值反推。
 */
function convertLoopSemantic(typeSpec?: string): Semantic {
  const blocks: Semantic['blocks'] = [
    { id: 'cin', type: 'Compute', params: { body: 'def f(x):\n    z = x\n    return z' } },
    { id: 'conv', type: 'Convert', params: { to: 'int16' } },
    { id: 'add', type: 'Compute', params: { body: 'def f(a, b):\n    y = add(a, b)\n    return y' } },
    { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'int16' } },
  ];
  const lines: NonNullable<Semantic['lines']> = [
    { id: 'l1', from: { block: 'cin', port: 'z' }, to: { block: 'conv', port: 'u' } },
    { id: 'l2', from: { block: 'conv', port: 'y' }, to: { block: 'add', port: 'a' } },
    { id: 'l3', from: { block: 'hold', port: 'y' }, to: { block: 'add', port: 'b' } },
    { id: 'l4', from: { block: 'add', port: 'y' }, to: { block: 'hold', port: 'u' } },
  ];
  if (typeSpec !== undefined) {
    blocks.push({ id: 'ts', type: 'TypeSpec', params: { type: typeSpec } });
    lines[1] = { id: 'l2', from: { block: 'conv', port: 'y' }, to: { block: 'ts', port: 'u' } };
    lines.push({ id: 'l2b', from: { block: 'ts', port: 'y' }, to: { block: 'add', port: 'a' } });
  }
  return {
    blocks,
    lines,
    boundaries: {
      inputs: [{ name: 'x', type: 'real', dtype: 'float64' }],
      constants: {},
      outputs: [{ name: 'y', dtype: 'int16' }],
    },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/** 常量表达式在 int16 上下文内按位宽回绕（验证关闭 double 常量折叠） */
function constFoldInt16Semantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c',
        type: 'Compute',
        params: {
          body: 'def f(prev):\n    k = add(30000, 10000)\n    y = add(prev, k)\n    return y',
        },
      },
      { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'int16' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
      { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
    ],
    boundaries: {
      inputs: [],
      constants: {},
      outputs: [{ name: 'y', dtype: 'int16' }],
    },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}


/** dtype 使用 defaultFloat / defaultInt 占位：按 config.codegen 默认类型解析 */
function defaultDtypeSemantic(
  dtype: DtypeChoice,
  defaults?: { defaultInt?: 'int8' | 'int16' | 'int32' | 'uint8' | 'uint16' | 'uint32'; defaultFloat?: 'float32' | 'float64' },
): Semantic {
  return {
    blocks: [
      {
        id: 'c',
        type: 'Compute',
        params: { body: 'def f(x, prev):\n    y = add(prev, x)\n    return y' },
      },
      { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype } },
    ],
    lines: [
      { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
      { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
    ],
    boundaries: {
      inputs: [{ name: 'x', type: 'real', dtype }],
      constants: {},
      outputs: [{ name: 'y', dtype }],
    },
    config: {
      ...baseConfig(),
      ...(defaults ? { codegen: { targets: [], ...defaults } } : {}),
    },
    outputs: [{ name: 'y' }],
  };
}

function compileOk(semantic: Semantic) {
  const result = compile(semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  return {
    result,
    plan: result.computePlan!,
    interpreter: createInterpreter(result.computePlan!),
  };
}

function state(discrete: number[]) {
  return { continuous: [] as number[], discrete, zoh: [] as number[] };
}

/* --------------------------------- 用例 --------------------------------- */

describe('类型化仿真：整型回绕 / 单精度 / Convert 饱和', () => {
  it('int16 累加器按 16 位回绕，输入与状态类型由 dtype 决定', () => {
    const { plan, interpreter } = compileOk(wrapInt16Semantic());
    expect(plan.types).toBeDefined();
    expect(plan.types!.nodes[0]).toEqual({ out: 'int16', in: ['int16', 'int16'] });
    expect(plan.types!.sources[0]).toBe('int16'); // hold 状态槽位
    expect(plan.types!.sinks).toEqual(['int16']);
    expect(plan.types!.outputs).toEqual(['int16']);
    expect(validateComputePlan(plan).valid).toBe(true);

    let st = state([0]);
    const expected: Array<[number, number]> = [
      [20000, 20000],
      [20000, -25536], // 40000 超出 int16 → 回绕为 40000 - 65536
      [-1, -25537],
      [32767, 7230], // -25537 + 32767
    ];
    for (const [input, y] of expected) {
      const step = interpreter.step(st, 0, { x: input });
      expect(step.outputs.y).toBe(y);
      expect(step.state.discrete[0]).toBe(y);
      st = state([step.state.discrete[0]!]);
    }
  });

  it('float32 PI：每步运算结果舍入到单精度（复刻生成 C 的 float 语义）', () => {
    const { plan, interpreter } = compileOk(float32PiSemantic());
    expect(plan.types!.sources).toEqual(['float32', 'float32', 'float32', ...plan.types!.sources.slice(3)]);
    expect(plan.types!.nodes.every((n) => n!.out === 'float32' && n!.in.every((t) => t === 'float32'))).toBe(true);
    expect(plan.types!.outputs).toEqual(['float32']);

    let i = Math.fround(0.25);
    let st = state([i]);
    const outputs: number[] = [];
    for (let k = 0; k < 8; k += 1) {
      // 生成 C：e = (float)(r - y_meas); y = (float)(i_prev + (float)(0.5f * e))
      const r = Math.fround(1);
      const yMeas = Math.fround(0.3);
      const e = Math.fround(r - yMeas);
      const p = Math.fround(Math.fround(0.5) * e);
      i = Math.fround(i + p);
      const step = interpreter.step(st, k * 0.01, { r: 1, y_meas: 0.3 });
      expect(step.outputs.y).toBe(i);
      expect(step.state.discrete[0]).toBe(i);
      outputs.push(step.outputs.y);
      st = state([step.state.discrete[0]!]);
    }
    // 与 double 结果 0.6 不同：确实按单精度舍入（float32(0.6) = 0.6000000238418579）
    expect(outputs[0]).toBe(0.6000000238418579);
    expect(outputs[0]).not.toBe(0.6);
  });

  it('Convert(float64→int16) 饱和：NaN→0、向零截断、越界钳位；随后整型加按 int16 回绕', () => {
    const { plan, interpreter } = compileOk(convertLoopSemantic());
    const convNode = plan.nodes.find((n) => n.blockId === 'conv')!;
    const convIndex = plan.nodes.indexOf(convNode);
    expect(plan.types!.nodes[convIndex]).toEqual({ out: 'int16', in: ['float64'] });
    const addIndex = plan.nodes.findIndex((n) => n.blockId === 'add');
    expect(plan.types!.nodes[addIndex]).toEqual({ out: 'int16', in: ['int16', 'int16'] });

    let st = state([0]);
    const expected: Array<[number, number, number]> = [
      // [输入 x, 输出 y = 饱和后的 int16(x), 下一状态 = int16(prev + y)]
      [40000, 32767, 32767],
      [-40000, -1, -1], // 饱和到 -32768；32767 + (-32768) = -1
      [3.7, 2, 2], // 向零截断 3；-1 + 3 = 2
      [32767, -32767, -32767], // 2 + 32767 = 32769 → 回绕
      [32768, 0, 0], // 饱和到 32767；-32767 + 32767 = 0
      [NaN, 0, 0], // NaN → 0；0 + 0 = 0
      [1000, 1000, 1000], // 0 + 1000
      [1000, 2000, 2000], // 1000 + 1000
    ];
    for (const [x, y, next] of expected) {
      const step = interpreter.step(st, 0, { x });
      expect(step.outputs.y).toBe(y);
      expect(step.state.discrete[0]).toBe(next);
      st = state([next]);
    }
  });

  it('TypeSpec 同型断言通过；类型不匹配以 E_TYPE_CONFLICT 阻断编译', () => {
    const ok = compileOk(convertLoopSemantic('int16'));
    expect(ok.plan.nodes.some((n) => n.blockId === 'ts')).toBe(true);
    const step = ok.interpreter.step(state([0]), 0, { x: 40000 });
    expect(step.outputs.y).toBe(32767);

    const bad = compile(convertLoopSemantic('float32'), { cache: false });
    expect(bad.ok).toBe(false);
    const conflict = bad.diagnostics.find((d) => d.code === 'E_TYPE_CONFLICT');
    expect(conflict).toBeDefined();
    expect(conflict!.origin?.blockId).toBe('ts');
    expect(conflict!.message).toContain('float32');
  });

  it('跨类型直接运算不隐式转换：E_TYPE_CONFLICT 阻断编译', () => {
    const semantic = wrapInt16Semantic();
    semantic.boundaries.inputs = [{ name: 'x', type: 'real', dtype: 'float64' }];
    const result = compile(semantic, { cache: false });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('类型化上下文关闭 double 常量折叠：add(30000, 10000) 在 int16 中回绕为 -25536', () => {
    const { plan, interpreter } = compileOk(constFoldInt16Semantic());
    expect(plan.types!.nodes.every((n) => n!.out === 'int16')).toBe(true);
    const t0 = interpreter.step(state([0]), 0, {});
    expect(t0.outputs.y).toBe(-25536);
    expect(t0.state.discrete[0]).toBe(-25536);
    const t1 = interpreter.step(state([t0.state.discrete[0]!]), 0.01, {});
    // -25536 + -25536 = -51072 → int16 回绕 14464
    expect(t1.outputs.y).toBe(14464);
  });

  it('UnitDelay 初值与 Constant 越界以 E_TYPE_RANGE 阻断编译', () => {
    const badX0 = wrapInt16Semantic();
    badX0.blocks[1]!.params = { ts: 'default', x0: 40000, dtype: 'int16' };
    const r1 = compile(badX0, { cache: false });
    expect(r1.ok).toBe(false);
    const range1 = r1.diagnostics.find((d) => d.code === 'E_TYPE_RANGE');
    expect(range1).toBeDefined();
    expect(range1!.message).toContain('x0');

    const badConst: Semantic = {
      ...wrapInt16Semantic(),
      blocks: [
        ...wrapInt16Semantic().blocks,
        { id: 'k', type: 'Constant', params: { value: 300, dtype: 'int8' } },
      ],
    };
    const r2 = compile(badConst, { cache: false });
    expect(r2.ok).toBe(false);
    const range2 = r2.diagnostics.find((d) => d.code === 'E_TYPE_RANGE');
    expect(range2).toBeDefined();
    expect(range2!.message).toContain('k');
  });

  it('整型除法向零截断（C 语义），而非 JS 浮点除法', () => {
    const semantic: Semantic = {
      blocks: [
        {
          id: 'c',
          type: 'Compute',
          params: { body: 'def f(prev):\n    y = div(prev, 2)\n    return y' },
        },
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: -7, dtype: 'int16' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
      ],
      boundaries: {
        inputs: [],
        constants: {},
        outputs: [{ name: 'y', dtype: 'int16' }],
      },
      config: baseConfig(),
      outputs: [{ name: 'y' }],
    };
    const { interpreter } = compileOk(semantic);
    let st = state([-7]);
    const expected = [-3, -1, 0]; // C: -7/2=-3, -3/2=-1, -1/2=0（向零截断）
    for (const y of expected) {
      const step = interpreter.step(st, 0, {});
      expect(step.outputs.y).toBe(y);
      expect(step.state.discrete[0]).toBe(y);
      st = state([step.state.discrete[0]!]);
    }
  });

  it('uint32 加法与乘法按 32 位无符号回绕（Math.imul 低 32 位精确）', () => {
    const semantic: Semantic = {
      blocks: [
        {
          id: 'c',
          type: 'Compute',
          params: { body: 'def f(prev):\n    a = add(prev, 3)\n    y = mul(a, prev)\n    return y' },
        },
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 4294967295, dtype: 'uint32' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
      ],
      boundaries: {
        inputs: [],
        constants: {},
        outputs: [{ name: 'y', dtype: 'uint32' }],
      },
      config: baseConfig(),
      outputs: [{ name: 'y' }],
    };
    const { interpreter } = compileOk(semantic);
    // step1: a = (0xFFFFFFFF + 3) mod 2^32 = 2；y = (2 * 0xFFFFFFFF) mod 2^32 = 0xFFFFFFFE
    const t0 = interpreter.step(state([4294967295]), 0, {});
    expect(t0.outputs.y).toBe(4294967294);
    expect(t0.state.discrete[0]).toBe(4294967294);
    // step2: a = (0xFFFFFFFE + 3) mod 2^32 = 1；y = (1 * 0xFFFFFFFE) mod 2^32
    const t1 = interpreter.step(state([4294967294]), 0.01, {});
    expect(t1.outputs.y).toBe(4294967294);
  });

  it('比较/逻辑输出 bool(0/1)，bool 状态与或运算保持布尔语义', () => {
    const semantic: Semantic = {
      blocks: [
        {
          id: 'c',
          type: 'Compute',
          params: {
            body: 'def f(x, prev):\n    y = prev or x > 0\n    return y',
          },
        },
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'bool' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
      ],
      boundaries: {
        inputs: [{ name: 'x', type: 'real', dtype: 'int16' }],
        constants: {},
        outputs: [{ name: 'y', dtype: 'bool' }],
      },
      config: baseConfig(),
      outputs: [{ name: 'y' }],
    };
    const { plan, interpreter } = compileOk(semantic);
    expect(plan.types!.nodes.every((n) => n!.out === 'bool' || n!.out === 'int16')).toBe(true);
    let st = state([0]);
    const expected: Array<[number, number]> = [
      [-5, 0],
      [2, 1],
      [-1, 1], // or(true, false) 锁存为 true
    ];
    for (const [x, y] of expected) {
      const step = interpreter.step(st, 0, { x });
      expect(step.outputs.y).toBe(y);
      expect(step.state.discrete[0]).toBe(y);
      st = state([step.state.discrete[0]!]);
    }
  });

  it('Constant 块 dtype 锚定常量源类型（int16 常量参与回绕累加）', () => {
    const semantic: Semantic = {
      blocks: [
        { id: 'k', type: 'Constant', params: { value: 1000, dtype: 'int16' } },
        {
          id: 'c',
          type: 'Compute',
          params: { body: 'def f(k_in, prev):\n    y = add(prev, k_in)\n    return y' },
        },
        { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'int16' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'c', port: 'k_in' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'c', port: 'prev' } },
        { id: 'l3', from: { block: 'c', port: 'y' }, to: { block: 'hold', port: 'u' } },
      ],
      boundaries: {
        inputs: [],
        constants: {},
        outputs: [{ name: 'y', dtype: 'int16' }],
      },
      config: baseConfig(),
      outputs: [{ name: 'y' }],
    };
    const { plan, interpreter } = compileOk(semantic);
    const constSource = plan.sources.find((s) => s.kind === 'constant')!;
    expect(plan.types!.sources[constSource.slot]).toBe('int16');
    const t0 = interpreter.step(state([0]), 0, {});
    expect(t0.outputs.y).toBe(1000);
    expect(t0.state.discrete[0]).toBe(1000);
    const t1 = interpreter.step(state([1000]), 0.01, {});
    expect(t1.outputs.y).toBe(2000);
  });


  it('dtype 为 defaultInt / defaultFloat 时按 config.codegen 默认类型解析', () => {
    // defaultInt → int16：状态/输入/输出全部按 int16 回绕
    const intPlan = compileOk(defaultDtypeSemantic('defaultInt', { defaultInt: 'int16' }));
    expect(intPlan.plan.types).toBeDefined();
    expect(intPlan.plan.types!.sources[0]).toBe('int16');
    expect(intPlan.plan.types!.outputs).toEqual(['int16']);
    let st = state([0]);
    const t0 = intPlan.interpreter.step(st, 0, { x: 20000 });
    expect(t0.outputs.y).toBe(20000);
    st = state([t0.state.discrete[0]!]);
    const t1 = intPlan.interpreter.step(st, 0.01, { x: 20000 });
    expect(t1.outputs.y).toBe(-25536);

    // defaultFloat → float32：每步单精度舍入
    const floatPlan = compileOk(defaultDtypeSemantic('defaultFloat', { defaultFloat: 'float32' }));
    expect(floatPlan.plan.types!.sources[0]).toBe('float32');
    const f0 = floatPlan.interpreter.step(state([0]), 0, { x: 0.6 });
    expect(f0.outputs.y).toBe(Math.fround(0.6));
    expect(f0.outputs.y).not.toBe(0.6);
  });

  it('未配置 config.codegen 时 defaultFloat → float64、defaultInt → int32', () => {
    const intPlan = compileOk(defaultDtypeSemantic('defaultInt'));
    expect(intPlan.plan.types!.sources[0]).toBe('int32');
    const i0 = intPlan.interpreter.step(state([0]), 0, { x: 20000 });
    const i1 = intPlan.interpreter.step(state([i0.state.discrete[0]!]), 0.01, { x: 20000 });
    expect(i1.outputs.y).toBe(40000);

    const floatPlan = compileOk(defaultDtypeSemantic('defaultFloat'));
    expect(floatPlan.plan.types!.sources[0]).toBe('float64');
    const f0 = floatPlan.interpreter.step(state([0]), 0, { x: 0.6 });
    expect(f0.outputs.y).toBe(0.6);
  });

  it('未标注 dtype 的旧模型不生成 types，行为保持不变', () => {
    const result = compile(directSemantic(), { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.computePlan!.types).toBeUndefined();
    expect(result.executable!.continuousPlan.types).toBeUndefined();
    expect(validateComputePlan(result.computePlan!).valid).toBe(true);
    const interpreter = createInterpreter(result.computePlan!);
    const step = interpreter.step(state([0.5]), 0, {});
    expect(step.outputs.y).toBe(1.5);
    expect(step.state.discrete[0]).toBe(1.5);
  });
});

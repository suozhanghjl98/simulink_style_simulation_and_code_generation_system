import { describe, expect, it } from 'vitest';
import type { BlockSpec, PortSpec } from '@ode/contracts';
import {
  BLOCK_SPEC_IDS,
  BLOCK_SPEC_LIST,
  BLOCK_SPECS,
  COMPUTE_SPEC,
  CONSTANT_SPEC,
  FROM_SPEC,
  GOTO_SPEC,
  OBSERVER_SPEC,
  GEOMETRY_COLOR_KEYS,
  INTEGRATOR_SPEC,
  SAMPLE_PERIOD_CONSTRAINT,
  UNIT_DELAY_SPEC,
  ZOH_SPEC,
  findGeometryColorKeys,
  validateBlockParams,
} from './blocks';
import { INPORT_SPEC, OUTPORT_SPEC } from './structural';

const EXPECTED_PORTS: Record<string, readonly PortSpec[]> = {
  Integrator: [
    { name: 'dx/dt', direction: 'in', type: 'real' },
    { name: 'x', direction: 'out', type: 'real' },
  ],
  ZOH: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  UnitDelay: [
    { name: 'u', direction: 'in', type: 'real' },
    { name: 'y', direction: 'out', type: 'real' },
  ],
  Compute: [],
  Constant: [
    { name: 'y', direction: 'out', type: 'real' },
  ],
  Observer: [
    { name: 'u', direction: 'in', type: 'real' },
  ],
  Goto: [
    { name: 'u', direction: 'in', type: 'real' },
  ],
  From: [
    { name: 'y', direction: 'out', type: 'real' },
  ],
  SignalWrite: [
    { name: 'u', direction: 'in', type: 'real' },
  ],
  SignalRead: [
    { name: 'y', direction: 'out', type: 'real' },
  ],
};

describe('BlockSpec 注册表数据', () => {
  it('恰好覆盖十类块且 ID 唯一', () => {
    expect(BLOCK_SPEC_LIST).toHaveLength(10);
    expect(BLOCK_SPEC_IDS).toEqual([
      'Integrator', 'ZOH', 'UnitDelay', 'Compute', 'Constant', 'Observer', 'Goto', 'From',
      'SignalWrite', 'SignalRead',
    ]);
    expect(new Set(BLOCK_SPEC_IDS).size).toBe(10);
    expect(Object.keys(BLOCK_SPECS)).toEqual([...BLOCK_SPEC_IDS]);
    for (const id of BLOCK_SPEC_IDS) expect(BLOCK_SPECS[id]).toBe(BLOCK_SPEC_LIST.find((s) => s.id === id));
  });

  it.each([...BLOCK_SPEC_LIST])('$id 的端口签名与类别正确', (spec) => {
    expect(spec.ports).toEqual(EXPECTED_PORTS[spec.id]);
    const expectedKind =
      spec.id === 'Compute'
        ? 'compute'
        : spec.id === 'Observer'
          ? 'observer'
          : spec.id === 'Constant'
            ? 'constant'
            : spec.id === 'Goto' || spec.id === 'From'
              ? 'alias'
              : spec.id === 'SignalWrite' || spec.id === 'SignalRead'
                ? 'signal-store'
                : 'state';
    expect(spec.kind).toBe(expectedKind);
    expect(spec.isStateElement).toBe(spec.id === 'Integrator' || spec.id === 'ZOH' || spec.id === 'UnitDelay');
    expect(spec.stateCount).toBe(spec.isStateElement ? 1 : 0);
    expect(typeof spec.computeKernel).toBe('string');
    expect(spec.computeKernel?.length).toBeGreaterThan(0);
  });

  it.each([...BLOCK_SPEC_LIST])('$id 的 params 是严格的 object JSON Schema', (spec) => {
    expect(spec.params.type).toBe('object');
    expect(spec.params.additionalProperties).toBe(false);
    expect(spec.params.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(spec.params.properties).toBeDefined();
  });

  it('状态元件与代码生成标志符合 1.2.2', () => {
    expect(INTEGRATOR_SPEC.codegen).toMatchObject({ enabled: false, role: 'continuous-only' });
    expect(ZOH_SPEC.codegen).toMatchObject({ enabled: true, role: 'zoh-latch' });
    expect(UNIT_DELAY_SPEC.codegen).toMatchObject({ enabled: true, role: 'unitdelay-state' });
    expect(COMPUTE_SPEC.codegen).toMatchObject({ enabled: true, role: 'slot-assignment' });
    expect(INTEGRATOR_SPEC.isStateElement && ZOH_SPEC.isStateElement && UNIT_DELAY_SPEC.isStateElement).toBe(true);
    expect(COMPUTE_SPEC.isStateElement).toBe(false);
  });

  it('采样周期约束：ZOH / UnitDelay 可设 T_i 或 default，其余块无周期参数', () => {
    for (const spec of [ZOH_SPEC, UNIT_DELAY_SPEC]) {
      expect(spec.samplePeriod?.required).toBe(false);
      expect(spec.samplePeriod?.defaultAllowed).toBe(true);
      expect(spec.samplePeriod?.constraint).toContain(SAMPLE_PERIOD_CONSTRAINT);
      expect(spec.params.properties?.ts).toBeDefined();
      expect(spec.params.properties?.ts?.oneOf).toHaveLength(3);
    }
    for (const spec of [INTEGRATOR_SPEC, COMPUTE_SPEC, OBSERVER_SPEC, CONSTANT_SPEC, GOTO_SPEC, FROM_SPEC, BLOCK_SPECS.SignalWrite!, BLOCK_SPECS.SignalRead!]) {
      expect(spec.samplePeriod?.defaultAllowed).toBe(false);
      expect(spec.params.properties?.ts).toBeUndefined();
    }
  });
});

describe('I1：任意 BlockSpec 不含几何/颜色字段', () => {
  it.each([...BLOCK_SPEC_LIST])('$id 的深层对象键无 x/y/w/h/style/color', (spec: BlockSpec) => {
    expect(findGeometryColorKeys(spec)).toEqual([]);
    for (const key of GEOMETRY_COLOR_KEYS) {
      expect(Object.keys(spec)).not.toContain(key);
      expect(JSON.stringify(spec)).not.toMatch(new RegExp(`"${key}"\\s*:`));
    }
  });

  it('注册表索引视图同样不含几何/颜色字段', () => {
    expect(findGeometryColorKeys(BLOCK_SPECS)).toEqual([]);
    expect(findGeometryColorKeys(BLOCK_SPEC_LIST)).toEqual([]);
  });

  it('findGeometryColorKeys 能定位深层嵌套的违规键', () => {
    expect(findGeometryColorKeys({ a: { x: 1, b: [{ color: 'red', style: 's' }] }, w: 2 })).toEqual([
      '/a/x',
      '/a/b/0/color',
      '/a/b/0/style',
      '/w',
    ]);
  });
});

describe('validateBlockParams：正例、反例与边界值', () => {
  it('Integrator 正例与 x0 边界值', () => {
    expect(validateBlockParams(INTEGRATOR_SPEC, {}).valid).toBe(true);
    expect(validateBlockParams(INTEGRATOR_SPEC, { x0: 0 }).valid).toBe(true);
    expect(validateBlockParams(INTEGRATOR_SPEC, { x0: -1.5 }).valid).toBe(true);
    expect(validateBlockParams(INTEGRATOR_SPEC, { x0: Number.MAX_VALUE }).valid).toBe(true);
  });

  it.each([
    ['ZOH', ZOH_SPEC],
    ['UnitDelay', UNIT_DELAY_SPEC],
  ] as const)('%s 的 ts 正例、反例与边界值', (_name, spec) => {
    expect(validateBlockParams(spec, {}).valid).toBe(true);
    expect(validateBlockParams(spec, { ts: 'default' }).valid).toBe(true);
    expect(validateBlockParams(spec, { ts: 0.01 }).valid).toBe(true);
    expect(validateBlockParams(spec, { ts: Number.MIN_VALUE }).valid).toBe(true);
    expect(validateBlockParams(spec, { ts: 0 }).valid).toBe(false);
    expect(validateBlockParams(spec, { ts: -1 }).valid).toBe(false);
    expect(validateBlockParams(spec, { ts: 'T_min' }).valid).toBe(false);
  });

  it('反例给出 JSON Pointer 路径且拒绝额外属性与错误类型', () => {
    const wrongType = validateBlockParams(INTEGRATOR_SPEC, { x0: '0' });
    expect(wrongType.valid).toBe(false);
    expect(wrongType.errors[0]?.path).toBe('/x0');

    const extra = validateBlockParams(ZOH_SPEC, { ts: 0.1, color: 'blue' });
    expect(extra.valid).toBe(false);
    expect(extra.errors.some((e) => e.path === '/color' && e.keyword === 'additionalProperties')).toBe(true);
  });

  it('UnitDelay 的 x0 与 ts 可同时给出', () => {
    expect(validateBlockParams(UNIT_DELAY_SPEC, { ts: 'default', x0: 2 }).valid).toBe(true);
  });

  it('Compute 的 body 必填，端口名数组已移除且不可含几何字段', () => {
    expect(validateBlockParams(COMPUTE_SPEC, { body: 'def f(u):\n    return u' }).valid).toBe(true);
    expect(
      validateBlockParams(COMPUTE_SPEC, { body: 'def f(u):\n    return u', inputs: ['u'], outputs: ['y'] }).valid,
    ).toBe(false);
    const missing = validateBlockParams(COMPUTE_SPEC, {});
    expect(missing.valid).toBe(false);
    expect(missing.errors.some((e) => e.path === '/body' && e.keyword === 'required')).toBe(true);
    expect(validateBlockParams(COMPUTE_SPEC, { body: '' }).valid).toBe(false);
    expect(validateBlockParams(COMPUTE_SPEC, { body: 'def f(u):\n    return u', x: 10 }).valid).toBe(false);
    expect(COMPUTE_SPEC.ports).toEqual([]);
    expect(Object.keys(COMPUTE_SPEC.params.properties ?? {})).toEqual([
      'body', 'bodySource', 'scriptFile', 'language',
    ]);
    expect(COMPUTE_SPEC.params.required).toEqual(['body']);
    expect(COMPUTE_SPEC.params.additionalProperties).toBe(false);
  });

  it('Compute 的 language 可选：合法枚举、缺省与非法值（E_PARAM）', () => {
    expect(COMPUTE_SPEC.params.properties?.language).toEqual({
      title: '函数体语言',
      description: '选择 Compute 函数体脚本语言；缺省 python-subset 保持既有行为',
      type: 'string',
      enum: ['python-subset', 'odepy', 'matlab-subset'],
      default: 'python-subset',
    });

    const body = 'def f(u):\n    return u';
    expect(validateBlockParams(COMPUTE_SPEC, { body }).valid).toBe(true);
    expect(validateBlockParams(COMPUTE_SPEC, { body, language: 'python-subset' }).valid).toBe(true);
    expect(validateBlockParams(COMPUTE_SPEC, { body, language: 'odepy' }).valid).toBe(true);
    expect(validateBlockParams(COMPUTE_SPEC, { body, language: 'matlab-subset' }).valid).toBe(true);

    for (const language of ['python', 'ODEPy', '', 1, null, {}]) {
      const result = validateBlockParams(COMPUTE_SPEC, { body, language });
      expect(result.valid, String(language)).toBe(false);
      expect(result.errors.some((e) => e.path === '/language' && (e.keyword === 'enum' || e.keyword === 'type')), String(language)).toBe(true);
    }
    // 非法 language 与缺 body 同时出现时，两类参数错误均被报告（编译期映射为 E_PARAM）
    expect(validateBlockParams(COMPUTE_SPEC, { language: 'python3' }).errors.map((e) => e.path)).toEqual([
      '/body',
      '/language',
    ]);
  });

  it('Compute 的 bodySource 与 scriptFile：合法枚举、缺省与非法值', () => {
    const body = 'def f(u):\n    return u';
    expect(COMPUTE_SPEC.params.properties?.bodySource).toEqual({
      title: '函数定义来源',
      description: 'inline 为检查器内联编辑；file 表示函数定义来自外部脚本文件；缺省 inline 保持既有行为',
      type: 'string',
      enum: ['inline', 'file'],
      default: 'inline',
    });
    expect(validateBlockParams(COMPUTE_SPEC, { body, bodySource: 'inline' }).valid).toBe(true);
    expect(
      validateBlockParams(COMPUTE_SPEC, { body, bodySource: 'file', scriptFile: 'funcs/pi.py' }).valid,
    ).toBe(true);
    for (const bodySource of ['FILE', '', 1, null, {}]) {
      const result = validateBlockParams(COMPUTE_SPEC, { body, bodySource });
      expect(result.valid, String(bodySource)).toBe(false);
      expect(result.errors.some((e) => e.path === '/bodySource')).toBe(true);
    }
    expect(validateBlockParams(COMPUTE_SPEC, { body, scriptFile: 123 }).valid).toBe(false);
  });

  it('Constant 的 value 必填且为有限数值，拒绝额外属性', () => {
    expect(CONSTANT_SPEC.kind).toBe('constant');
    expect(CONSTANT_SPEC.displayName).toBe('Constant');
    expect(CONSTANT_SPEC.isStateElement).toBe(false);
    expect(CONSTANT_SPEC.samplePeriod?.required).toBe(false);
    expect(CONSTANT_SPEC.samplePeriod?.defaultAllowed).toBe(false);
    expect(CONSTANT_SPEC.codegen.enabled).toBe(true);
    expect(Object.keys(CONSTANT_SPEC.params.properties ?? {})).toEqual(['value', 'dtype']);
    expect(validateBlockParams(CONSTANT_SPEC, { value: 2 }).valid).toBe(true);
    expect(validateBlockParams(CONSTANT_SPEC, { value: 0 }).valid).toBe(true);
    expect(validateBlockParams(CONSTANT_SPEC, { value: -1.5 }).valid).toBe(true);
    expect(validateBlockParams(CONSTANT_SPEC, {}).valid).toBe(false);
    expect(validateBlockParams(CONSTANT_SPEC, { value: '2' }).valid).toBe(false);
    expect(validateBlockParams(CONSTANT_SPEC, { value: 2, color: 'red' }).valid).toBe(false);
  });

  it.each([
    ['Goto', GOTO_SPEC, ['tag', 'scope']],
    ['From', FROM_SPEC, ['tag']],
  ] as const)('%s 参数 schema 与额外属性拒绝', (_name, spec, expectedKeys) => {
    expect(spec.kind).toBe('alias');
    expect(spec.isStateElement).toBe(false);
    expect(spec.stateCount).toBe(0);
    expect(spec.codegen.enabled).toBe(false);
    expect(Object.keys(spec.params.properties ?? {})).toEqual([...expectedKeys]);
    expect(spec.params.required).toEqual(['tag']);
    expect(spec.params.additionalProperties).toBe(false);
    expect(validateBlockParams(spec, { tag: 'T' }).valid).toBe(true);
    expect(validateBlockParams(spec, { tag: 'T', type: 'real' }).valid).toBe(false);
    expect(validateBlockParams(spec, { tag: 'T', dimension: 1 }).valid).toBe(false);
    expect(validateBlockParams(spec, {}).valid).toBe(false);
    expect(validateBlockParams(spec, { tag: '' }).valid).toBe(false);
    expect(validateBlockParams(spec, { tag: 1 }).valid).toBe(false);
    expect(validateBlockParams(spec, { tag: 'T', color: 'red' }).valid).toBe(false);
  });

  it('仅 Goto 支持 scope=global|local（缺省 local），From 不接受 scope', () => {
    expect(GOTO_SPEC.params.properties?.scope).toMatchObject({
      type: 'string',
      enum: ['global', 'local'],
      default: 'local',
    });
    expect(validateBlockParams(GOTO_SPEC, { tag: 'T', scope: 'global' }).valid).toBe(true);
    expect(validateBlockParams(GOTO_SPEC, { tag: 'T', scope: 'local' }).valid).toBe(true);
    expect(validateBlockParams(GOTO_SPEC, { tag: 'T', scope: 'private' }).valid).toBe(false);
    expect(validateBlockParams(GOTO_SPEC, { tag: 'T', scope: '' }).valid).toBe(false);
    expect(validateBlockParams(FROM_SPEC, { tag: 'T', scope: 'local' }).valid).toBe(false);
    expect(validateBlockParams(FROM_SPEC, { tag: 'T', scope: 'global' }).valid).toBe(false);
  });

  it('接口标签参数：两者均支持封装显示顺序 order，Inport 另有 dtype（默认 defaultFloat），Outport 无 dtype', () => {
    expect(Object.keys(INPORT_SPEC.params.properties ?? {})).toEqual(['name', 'dtype', 'order']);
    expect(INPORT_SPEC.params.properties?.dtype).toMatchObject({ default: 'defaultFloat' });
    expect(INPORT_SPEC.params.properties?.order).toMatchObject({ type: 'integer', minimum: 1 });
    expect(validateBlockParams(INPORT_SPEC, { name: 'x' }).valid).toBe(true);
    expect(validateBlockParams(INPORT_SPEC, { name: 'x', dtype: 'defaultInt' }).valid).toBe(true);
    expect(validateBlockParams(INPORT_SPEC, { name: 'x', order: 1 }).valid).toBe(true);
    expect(validateBlockParams(INPORT_SPEC, { name: 'x', order: 0 }).valid).toBe(false);

    expect(Object.keys(OUTPORT_SPEC.params.properties ?? {})).toEqual([
      'name', 'order', 'disabledOutput', 'initialOutput',
    ]);
    expect(OUTPORT_SPEC.params.properties?.order).toMatchObject({ type: 'integer', minimum: 1 });
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y' }).valid).toBe(true);
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y', disabledOutput: 'reset', initialOutput: 2.5 }).valid).toBe(true);
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y', disabledOutput: 'held' }).valid).toBe(false);
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y', dtype: 'defaultFloat' }).valid).toBe(false);
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y', order: 2 }).valid).toBe(true);
    expect(validateBlockParams(OUTPORT_SPEC, { name: 'y', order: 0 }).valid).toBe(false);
  });

  it('默认模块 displayName：func / ∫ / ZOH / 1/z（不改内部 id）', () => {
    expect(BLOCK_SPECS.Integrator.displayName).toBe('∫');
    expect(BLOCK_SPECS.Compute.displayName).toBe('func');
    expect(BLOCK_SPECS.ZOH.displayName).toBe('ZOH');
    expect(BLOCK_SPECS.UnitDelay.displayName).toBe('1/z');
  });
});

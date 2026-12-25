import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import odemDocumentSchema from '../schema/OdemDocument.schema.json';
import {
  SCHEMA_NAMES,
  createValidator,
  formatViolations,
  getSchema,
  requiredFields,
  validateComputePlan,
  validateExecutablePlan,
  validateFrame,
  validateModelDocument,
  validateSchema,
} from './schema';
import type { ComputePlan, ExecutablePlan, Frame, ModelDocument } from './index';

/** 与 02 号 1.2.1 / 1.2.4 / 1.2.6 的示例同形的正例夹具 */
const semantic = {
  blocks: [
    { id: 'b1', type: 'Integrator', params: { x0: 0 } },
    { id: 'b2', type: 'Compute', params: { expr: '-a * x1 - b * x0 + u' } },
    { id: 'b3', type: 'ZOH', params: { samplePeriod: 'T' } },
    { id: 'b4', type: 'UnitDelay', params: { x0: 0, samplePeriod: 'T' } },
    { id: 'g1', type: 'Goto', params: { tag: 'x0' } },
    { id: 'f1', type: 'From', params: { tag: 'x0' } },
  ],
  lines: [
    { id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'x0' } },
    { id: 'l2', from: { block: 'b2', port: 'y' }, to: { block: 'b1', port: 'dx' } },
  ],
  boundaries: {
    inputs: [{ name: 'u', type: 'real' }],
    constants: { a: 0.5, b: 2, T: 0.01 },
    outputs: [{ name: 'y' }],
  },
  config: {
    solver: { type: 'fixed-step-euler', h: 0.001, stop: 2 },
    probes: [{ signal: 'l1', name: 'x0' }],
  },
};

const modelDocument: ModelDocument = {
  schemaVersion: '0.2',
  id: 'mdl_01',
  name: 'second-order-ode',
  semantic: semantic as unknown as ModelDocument['semantic'],
  view: {
    nodes: [
      { id: 'b1', x: 120, y: 80, w: 64, h: 48, style: 'integrator' },
      { id: 'b2', x: 280, y: 80, w: 96, h: 48, style: 'compute' },
    ],
    edges: [{ id: 'l1', points: [[184, 104], [280, 104]] }],
    annotations: [],
  },
};

const computePlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: [
    { period: 'T_min', k: 10, m: 1 },
    { period: '2*T_min', k: 20, m: 2 },
  ],
  flow: { unrolled: true, warnings: [] },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'b4' },
    { slot: 1, kind: 'zoh-latch', id: 'b3' },
  ],
  nodes: [
    { id: 'n0', op: 'gain', in: [0, 'const.kp'], out: 3 },
    { id: 'n1', op: 'add', in: [3, 1], out: 4 },
    { id: 'n2', op: 'sat', in: [4, 'const.lim'], out: 3 },
  ],
  slots: 5,
  outputs: [{ name: 'y', slot: 3 }],
  sinks: [{ name: 'b4.next', slot: 3, kind: 'unitdelay' }],
  constants: { kp: 0.4, lim: 1 },
};

const executablePlan: ExecutablePlan = {
  stateLayout: {
    continuous: [{ id: 'x_c0', index: 0, blockId: 'b1' }],
    discrete: [{ id: 'x_d0', index: 0, slot: 0, blockId: 'b4' }],
    zoh: [{ id: 'z0', index: 0, slot: 1, blockId: 'b3' }],
  },
  initialValues: { x_c0: 0, x_d0: 0, z0: 0 },
  tick: { h: 0.001, T_min: 0.01, k_min: 10, rateGroups: [{ period: 'T_min', k: 10, m: 1 }] },
  discretePlan: computePlan,
  continuousPlan: { ...computePlan, partition: 'continuous', period: 'continuous' },
  inputSources: { ref: { name: 'ref', tunable: true, defaultValue: 1 } },
  probes: [{ id: 'p0', name: 'x0', signal: 'l1' }],
  solverConfig: { type: 'fixed-step-euler', h: 0.001, stop: 2 },
};

const frame: Frame = {
  kind: 'frame',
  seq: 42,
  t0: 0.4,
  t1: 0.44,
  signals: [
    { id: 'x0', t: [0.4, 0.42], v: [1, 2] },
    { id: 'y', t: [0.4], min: [-1], max: [3] },
  ],
  state: 'running',
};

const positives: Record<string, unknown> = {
  ModelDocument: modelDocument,
  ComputePlan: computePlan,
  ExecutablePlan: executablePlan,
  Frame: frame,
};

describe('四份 JSON Schema：正例', () => {
  it('四份 Schema 均注册且可取出', () => {
    expect(SCHEMA_NAMES).toEqual(['ModelDocument', 'ComputePlan', 'ExecutablePlan', 'Frame']);
    for (const name of SCHEMA_NAMES) {
      expect(getSchema(name).$id).toBeTruthy();
      expect(requiredFields(name).length).toBeGreaterThan(0);
    }
  });

  it.each(SCHEMA_NAMES)('%s 对正例通过', (name) => {
    const report = validateSchema(name, positives[name]);
    expect(formatViolations(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  it('快捷入口与 createValidator 一致，且 validator 可复用', () => {
    expect(validateModelDocument(modelDocument).valid).toBe(true);
    expect(validateComputePlan(computePlan).valid).toBe(true);
    expect(validateExecutablePlan(executablePlan).valid).toBe(true);
    expect(validateFrame(frame).valid).toBe(true);
    const validator = createValidator('ModelDocument');
    expect(validator(modelDocument).valid).toBe(true);
    expect(validator(modelDocument).valid).toBe(true);
  });

  it('ModelDocument 允许删除整段 view（headless 编译）', () => {
    const { view: _view, ...headless } = modelDocument;
    expect(validateModelDocument(headless).valid).toBe(true);
  });

  it('ComputePlan 必填字段覆盖 03 号 2.6 字段级契约', () => {
    expect(requiredFields('ComputePlan')).toEqual(
      expect.arrayContaining([
        'partition', 'period', 'rateGroups', 'flow', 'sources', 'nodes',
        'slots', 'outputs', 'sinks', 'constants',
      ]),
    );
    expect(requiredFields('ExecutablePlan')).toEqual(
      expect.arrayContaining([
        'stateLayout', 'initialValues', 'tick', 'discretePlan', 'continuousPlan',
        'inputSources', 'probes', 'solverConfig',
      ]),
    );
    expect(requiredFields('Frame')).toEqual(
      expect.arrayContaining(['kind', 'seq', 't0', 't1', 'signals', 'state']),
    );
  });
});

describe('四份 JSON Schema：缺字段反例给出明确路径', () => {
  it('ModelDocument 缺 /semantic/blocks', () => {
    const doc = structuredClone(modelDocument) as Record<string, any>;
    delete doc.semantic.blocks;
    const report = validateModelDocument(doc);
    expect(report.valid).toBe(false);
    expect(report.errors.map((e) => e.path)).toContain('/semantic/blocks');
    expect(formatViolations(report).join('\n')).toContain('/semantic/blocks');
  });

  it('ModelDocument 缺顶层 /id 与 /semantic/boundaries/constants', () => {
    const doc = structuredClone(modelDocument) as Record<string, any>;
    delete doc.id;
    delete doc.semantic.boundaries.constants;
    const paths = validateModelDocument(doc).errors.map((e) => e.path);
    expect(paths).toContain('/id');
    expect(paths).toContain('/semantic/boundaries/constants');
  });

  it('ModelDocument 允许缺 /semantic/config/solver/h（由离散模块自动推导步长）', () => {
    const doc = structuredClone(modelDocument) as Record<string, any>;
    delete doc.semantic.config.solver.h;
    expect(validateModelDocument(doc).valid).toBe(true);
    delete doc.semantic.config.solver.type;
    expect(validateModelDocument(doc).errors.map((e) => e.path)).toContain('/semantic/config/solver/type');
  });

  it('ComputePlan 缺 /slots 与 /nodes/0/op', () => {
    const planA = structuredClone(computePlan) as Record<string, any>;
    delete planA.slots;
    expect(validateComputePlan(planA).errors.map((e) => e.path)).toContain('/slots');
    const planB = structuredClone(computePlan) as Record<string, any>;
    delete planB.nodes[0].op;
    expect(validateComputePlan(planB).errors.map((e) => e.path)).toContain('/nodes/0/op');
  });

  it('ComputePlan 的 sinks 仅允许 unitdelay 并报 /sinks/0/kind', () => {
    const plan = structuredClone(computePlan) as Record<string, any>;
    plan.sinks[0].kind = 'integrator';
    expect(validateComputePlan(plan).errors.map((e) => e.path)).toContain('/sinks/0/kind');
  });

  it('ExecutablePlan 缺 /tick 与 /stateLayout/discrete', () => {
    const planA = structuredClone(executablePlan) as Record<string, any>;
    delete planA.tick;
    expect(validateExecutablePlan(planA).errors.map((e) => e.path)).toContain('/tick');
    const planB = structuredClone(executablePlan) as Record<string, any>;
    delete planB.stateLayout.discrete;
    expect(validateExecutablePlan(planB).errors.map((e) => e.path)).toContain('/stateLayout/discrete');
  });

  it('跨文件 $ref 生效：discretePlan 内部缺字段报 /discretePlan/slots', () => {
    const plan = structuredClone(executablePlan) as Record<string, any>;
    delete plan.discretePlan.slots;
    expect(validateExecutablePlan(plan).errors.map((e) => e.path)).toContain('/discretePlan/slots');
  });

  it('Frame 缺 /seq 报明确路径，signals 缺少 v/min,max 报 /signals/0', () => {
    const badSeq = structuredClone(frame) as Record<string, any>;
    delete badSeq.seq;
    expect(validateFrame(badSeq).errors.map((e) => e.path)).toContain('/seq');
    const badSignal = structuredClone(frame) as Record<string, any>;
    delete badSignal.signals[0].v;
    expect(validateFrame(badSignal).errors.map((e) => e.path)).toContain('/signals/0');
  });

  it('Frame.kind 必须为 frame', () => {
    const bad = { ...frame, kind: 'cmd' };
    expect(validateFrame(bad).errors.map((e) => e.path)).toContain('/kind');
  });
});

describe('使能子系统契约（docs/13 §3.0）', () => {
  function docWithSubsystem(def: Record<string, unknown>): Record<string, any> {
    const doc = structuredClone(modelDocument) as Record<string, any>;
    doc.semantic.subsystems = { def_ctrl: def };
    return doc;
  }

  const plainDef = {
    blocks: [{ id: 'out_y', type: 'Outport', params: { name: 'y_out' } }],
    lines: [],
  };

  it('无 enable 的模型 schema 校验通过', () => {
    const report = validateModelDocument(docWithSubsystem(plainDef));
    expect(formatViolations(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  it('带 enable 且 statesWhenEnabling="reset" 的 SubsystemDef 通过', () => {
    const doc = docWithSubsystem({
      ...plainDef,
      enable: {
        portName: 'en',
        statesWhenEnabling: 'reset',
        disabledOutput: 'reset',
        initialOutput: 2.5,
      },
    });
    const report = validateModelDocument(doc);
    expect(formatViolations(report)).toEqual([]);
    expect(report.valid).toBe(true);
  });

  it('enable 为空对象亦通过（required 为空，默认 hold / 0）', () => {
    expect(validateModelDocument(docWithSubsystem({ ...plainDef, enable: {} })).valid).toBe(true);
  });

  it('非法 statesWhenEnabling 被拒并给出精确路径', () => {
    const doc = docWithSubsystem({ ...plainDef, enable: { statesWhenEnabling: 'held' } });
    const report = validateModelDocument(doc);
    expect(report.valid).toBe(false);
    expect(report.errors.map((e) => e.path)).toContain(
      '/semantic/subsystems/def_ctrl/enable/statesWhenEnabling',
    );
  });

  it('enable.portName 须为合法标识符，且 enable 禁止额外字段', () => {
    const badPort = docWithSubsystem({ ...plainDef, enable: { portName: '1en' } });
    expect(validateModelDocument(badPort).errors.map((e) => e.path)).toContain(
      '/semantic/subsystems/def_ctrl/enable/portName',
    );
    const badExtra = docWithSubsystem({ ...plainDef, enable: { inport: 'en' } });
    expect(validateModelDocument(badExtra).errors.map((e) => e.path)).toContain(
      '/semantic/subsystems/def_ctrl/enable',
    );
  });
});

describe('P0 向量与矩阵契约扩展（docs/14 §2.3 / V26）', () => {
  const validShapes = ['scalar', 'vec[1]', 'vec[3]', 'mat[1,1]', 'mat[2,2]'];
  const invalidShapes = ['vec[0]', 'mat[1,2,3]', 'vec[-1]', 'mat[0,2]', 'vec[01]'];

  function shapedModel(): Record<string, any> {
    const doc = structuredClone(modelDocument) as Record<string, any>;
    doc.semantic.lines[0].shape = 'vec[3]';
    doc.semantic.boundaries.inputs = [
      { name: 'u', type: 'real', shape: 'vec[3]', default: [0, 1, 2] },
    ];
    doc.semantic.boundaries.outputs = [{ name: 'y', shape: 'mat[2,2]' }];
    doc.semantic.outputs = [{ name: 'y', shape: 'mat[2,2]' }];
    doc.semantic.parameters = {
      k: { value: 0.5, type: 'float64', shape: 'scalar' },
      v: { value: [1, 2, 3], type: 'float64', shape: 'vec[3]' },
      m: { value: [[1, 0], [0, 1]], type: 'float64' },
    };
    return doc;
  }

  function shapedComputePlan(): Record<string, any> {
    const plan = structuredClone(computePlan) as Record<string, any>;
    plan.slotShapes = { 0: 'vec[3]', 3: 'mat[2,2]' };
    plan.totalSlots = 7;
    return plan;
  }

  function shapedExecutablePlan(): Record<string, any> {
    const plan = structuredClone(executablePlan) as Record<string, any>;
    plan.stateLayout.continuous[0].shape = 'mat[2,2]';
    plan.stateLayout.continuous[0].size = 4;
    plan.stateLayout.discrete[0].shape = 'vec[3]';
    plan.stateLayout.discrete[0].size = 3;
    plan.initialValues.x_c0 = [0, 0, 0, 0];
    plan.initialValues.x_d0 = [1, 2, 3];
    return plan;
  }

  it('ShapeSpec 合法取值在 ModelDocument 的 Line/InputDecl/OutputDecl/ParameterDecl 均通过', () => {
    for (const shape of validShapes) {
      const doc = shapedModel();
      doc.semantic.lines[0].shape = shape;
      doc.semantic.boundaries.inputs[0].shape = shape;
      doc.semantic.boundaries.outputs[0].shape = shape;
      doc.semantic.outputs[0].shape = shape;
      doc.semantic.parameters.k.shape = shape;
      const report = validateModelDocument(doc);
      expect(formatViolations(report)).toEqual([]);
      expect(report.valid).toBe(true);
    }
  });

  it('ModelDocument 支持一维/二维 ParameterDecl.value 与数组 InputDecl.default', () => {
    const doc = shapedModel();
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    expect(validateModelDocument(doc).valid).toBe(true);
    // 缺省 shape 等价于 scalar，标量写法仍合法
    const scalarDoc = structuredClone(modelDocument) as Record<string, any>;
    scalarDoc.semantic.parameters = { k: { value: 1, type: 'float64' } };
    expect(validateModelDocument(scalarDoc).valid).toBe(true);
  });

  it('ComputePlan.slotShapes 与 totalSlots 为正例且不进入 required', () => {
    const plan = shapedComputePlan();
    expect(formatViolations(validateComputePlan(plan))).toEqual([]);
    expect(validateComputePlan(plan).valid).toBe(true);
    expect(requiredFields('ComputePlan')).not.toContain('slotShapes');
    expect(requiredFields('ComputePlan')).not.toContain('totalSlots');
  });

  it('ComputePlan.romConstants 为可选数组 ROM 且不进入 required', () => {
    const plan = shapedComputePlan();
    plan.romConstants = { A: [1, 2, 3] };
    expect(validateComputePlan(plan).valid).toBe(true);
    expect(requiredFields('ComputePlan')).not.toContain('romConstants');
  });

  it('ExecutablePlan 支持 StateLayoutEntry.shape/size 与数组 InitialValues', () => {
    const plan = shapedExecutablePlan();
    expect(formatViolations(validateExecutablePlan(plan))).toEqual([]);
    expect(validateExecutablePlan(plan).valid).toBe(true);
  });

  it('OdemDocument 同步支持 shape 与一维/二维数组初值（含边短键）', () => {
    const validateOdem = new Ajv({ allErrors: true, strict: false, validateSchema: false })
      .compile(odemDocumentSchema as any);
    const doc = {
      format: 'odem-1',
      schemaVersion: '0.2',
      id: 'mdl_01',
      name: 'odem-shape',
      semantic: {
        blocks: [
          {
            id: 'b1',
            t: 'Integrator',
            p: { x0: [0, 0, 0] },
            out: [{ i: 'l1', fp: 'y', tb: 'b2', tp: 'u', shape: 'vec[3]' }],
          },
          {
            id: 'b2',
            t: 'UnitDelay',
            p: {},
            in: [{ i: 'l1', sb: 'b1', fp: 'y', tp: 'u', shape: 'vec[3]' }],
          },
        ],
        boundaries: {
          inputs: [{ name: 'u', type: 'real', shape: 'vec[3]', default: [1, 2, 3] }],
          constants: {},
          outputs: [{ name: 'y', shape: 'mat[2,2]' }],
        },
        config: { solver: { type: 'fixed-step-euler', h: 0.001 } },
        parameters: { m: { value: [[1, 0], [0, 1]], type: 'float64', shape: 'mat[2,2]' } },
      },
    };
    expect(validateOdem(doc)).toBe(true);
    const invalid = structuredClone(doc);
    invalid.semantic.blocks[0]!.out![0]!.shape = 'vec[0]';
    expect(validateOdem(invalid)).toBe(false);
  });

  it.each(invalidShapes)('非法 ShapeSpec %s 被拒并给出精确路径', (shape) => {
    const doc = shapedModel();
    doc.semantic.lines[0].shape = shape;
    doc.semantic.boundaries.inputs[0].shape = shape;
    doc.semantic.boundaries.outputs[0].shape = shape;
    doc.semantic.outputs[0].shape = shape;
    doc.semantic.parameters.v.shape = shape;
    const paths = validateModelDocument(doc).errors.map((e) => e.path);
    expect(paths).toContain('/semantic/lines/0/shape');
    expect(paths).toContain('/semantic/boundaries/inputs/0/shape');
    expect(paths).toContain('/semantic/boundaries/outputs/0/shape');
    expect(paths).toContain('/semantic/outputs/0/shape');
    expect(paths).toContain('/semantic/parameters/v/shape');
  });

  it('ComputePlan.slotShapes 与 totalSlots 非法值给出精确路径', () => {
    const plan = shapedComputePlan();
    plan.slotShapes = { 0: 'vec[0]' };
    plan.totalSlots = -1;
    const paths = validateComputePlan(plan).errors.map((e) => e.path);
    expect(paths).toContain('/slotShapes/0');
    expect(paths).toContain('/totalSlots');
  });

  it('ComputePlan.romConstants 非法元素给出精确路径', () => {
    const plan = shapedComputePlan();
    plan.romConstants = { A: [1, 'x'] };
    const paths = validateComputePlan(plan).errors.map((e) => e.path);
    expect(paths).toContain('/romConstants/A/1');
  });

  it('ExecutablePlan 非法 StateLayoutEntry.shape/size 与 InitialValues 给出精确路径', () => {
    const plan = shapedExecutablePlan();
    plan.stateLayout.discrete[0].shape = 'mat[1,2,3]';
    plan.stateLayout.discrete[0].size = 0;
    plan.initialValues.x_d0 = [1, 'x'];
    const paths = validateExecutablePlan(plan).errors.map((e) => e.path);
    expect(paths).toContain('/stateLayout/discrete/0/shape');
    expect(paths).toContain('/stateLayout/discrete/0/size');
    expect(paths).toContain('/initialValues/x_d0');
  });

  it('ParameterDecl.value 三维数组与非数值数组元素被拒并给出精确路径', () => {
    const doc = shapedModel();
    doc.semantic.parameters.m.value = [[[1, 0], [0, 1]]];
    doc.semantic.parameters.v.value = [1, 'x'];
    doc.semantic.boundaries.inputs[0].default = [1, 'x'];
    const paths = validateModelDocument(doc).errors.map((e) => e.path);
    expect(paths).toContain('/semantic/parameters/m/value');
    expect(paths).toContain('/semantic/parameters/v/value');
    expect(paths).toContain('/semantic/boundaries/inputs/0/default');
  });
});

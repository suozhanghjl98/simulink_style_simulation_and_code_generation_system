/**
 * T13 C99 代码生成器自测：只用构造的 ComputePlan / ExecutablePlan fixture，
 * 不 import 同波次其他卡实现；只读 T00 冻结契约与 W1 已完成的 blockspecs 注册表。
 *
 * 检验目标逐条对应：
 *  - -std=c99 -Wall -Werror 编译（本机无 C 编译器时 SKIP，另以静态断言覆盖语法结构）
 *  - 静态数组大小 = plan.slots
 *  - 生成顺序断言（写回在所有 v[...] 赋值之后）
 *  - 报告含 W_DYNAMIC_FLOW 与块 ID → 语句映射
 *  - 连续侧积分器与探针不出现在生成代码中
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMPILER_VERSION } from '@ode/contracts';
import type { ComputePlan, ExecutablePlan, Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import {
  applyCodegenTemplate,
  getFunctionSpec,
} from '../../packages/blockspecs/src/index';
import {
  C99CodegenError,
  emitC99,
  generateC99,
  generateC99Code,
} from './c99';
import {
  buildCodegenReport,
  checkC99Invariants,
  checkCodegenOrder,
  classifyStatements,
  collectCodegenWarnings,
  hashComputePlan,
} from './report';

/* ------------------------------- fixtures ------------------------------- */

const RATE_GROUPS = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_gain', 'n_add', 'n_sat'] },
  { period: '2T_min', k: 2, m: 2, tasks: ['n_hold'] },
];

/** 离散分区：2 个速率组、ZOH 锁存、1/z 写回、多输出、动态流程、T07 lit 字面量 */
const discretePlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: RATE_GROUPS,
  flow: { unrolled: false, warnings: ['W_DYNAMIC_FLOW'], maxLoopBodySlots: 2 },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'd1', name: 'd1' },
    { slot: 1, kind: 'zoh-latch', id: 'z1', name: 'sample' },
    { slot: 2, kind: 'input', id: 'ref', name: 'ref' },
    { slot: 3, kind: 'constant', id: 'kp' },
  ],
  nodes: [
    { id: 'n_gain', op: 'gain', in: [0, 'lit:2.5'], out: 4, blockId: 'C1', period: 'T_min' },
    { id: 'n_add', op: 'add', in: [4, 2], out: 5, blockId: 'C2', period: 'T_min' },
    {
      id: 'n_sat', op: 'sat', in: [5, 'const.lo', 'const.hi'], out: 6,
      blockId: 'C3', period: 'T_min', kind: 'op',
    },
    {
      id: 'n_hold', op: 'identity', in: [6], out: 4,
      blockId: 'C4', period: '2T_min', kind: 'general-for',
    },
  ],
  slots: 7,
  outputs: [{ name: 'y', slot: 6 }, { name: 'y2', slot: 4 }],
  sinks: [{ name: 'd1', slot: 6, kind: 'unitdelay', blockId: 'D1', period: 'T_min' }],
  constants: { kp: 2.0, lo: -1.0, hi: 1.0 },
};

/** 连续侧专有名字，用于断言它们绝不泄漏进生成代码 */
const continuousPlan: ComputePlan = {
  partition: 'continuous',
  period: 'continuous',
  rateGroups: [],
  flow: { unrolled: true, warnings: [] },
  sources: [{ slot: 0, kind: 'integrator-state', id: 'xc_plant', name: 'XC_PLANT_STATE' }],
  nodes: [{ id: 'INTEGRATOR_DX', op: 'gain', in: [0, 'lit:3.0'], out: 1, blockId: 'INT1' }],
  slots: 2,
  outputs: [{ name: 'PROBE_SCOPE_SIGNAL', slot: 1 }],
  sinks: [],
  constants: {},
};

/**
 * R4 回归夹具：T26 G5.3/G5.5 的「含 Compute 函数体」离散分区形态。
 * 伪算子 constant/literal 不进入 nodes（进 constants / lit: 字面量 / 固定常量源），
 * 连续侧积分器源不进入 sources；节点携带 assign/return/非 rateGroup 周期键。
 */
const computeBodyPlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: [
    { period: 'T_min', k: 1, m: 1, tasks: ['c1', 'z1'] },
    { period: '2*T_min', k: 2, m: 2, tasks: ['d1'] },
  ],
  flow: { unrolled: false, warnings: ['W_DYNAMIC_FLOW'], maxLoopBodySlots: 2 },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'd1:y', name: 'y', period: '2*T_min' },
    { slot: 1, kind: 'zoh-latch', id: 'z1:y', name: 'sample', period: 'T_min' },
    { slot: 2, kind: 'input', id: 'ref', name: 'ref' },
    { slot: 3, kind: 'constant', id: 'kp' },
  ],
  nodes: [
    {
      id: '@op:add:0', op: 'add', in: [0, 'const.k'], out: 4,
      kind: 'assign', blockId: 'c1', period: 'continuous',
    },
    {
      id: '@op:mul:0', op: 'mul', in: [4, 'lit:2'], out: 5,
      kind: 'return', blockId: 'c1', period: 'continuous',
    },
    { id: '@op:add:1', op: 'add', in: [5, 2], out: 6, kind: 'op', blockId: 'c1', period: 'T_min' },
  ],
  slots: 7,
  outputs: [{ name: 'y', slot: 6 }],
  sinks: [{ name: 'd1.next', slot: 6, kind: 'unitdelay', blockId: 'd1', period: '2*T_min' }],
  constants: { k: 2, kp: 0.5, '@lit:2': 2 },
};

const computeBodyExecutable: ExecutablePlan = {
  stateLayout: {
    continuous: [{ id: 'i1:y', index: 0, blockId: 'i1', slot: 9 }],
    discrete: [{ id: 'd1:y', index: 0, blockId: 'd1', slot: 0 }],
    zoh: [{ id: 'z1:y', index: 0, blockId: 'z1', slot: 1 }],
  },
  initialValues: { 'd1:y': 0.5, 'z1:y': 0, 'i1:y': 99 },
  tick: { h: 0.01, T_min: 0.01, k_min: 1, rateGroups: computeBodyPlan.rateGroups },
  discretePlan: computeBodyPlan,
  continuousPlan: {
    ...computeBodyPlan,
    partition: 'continuous',
    period: 'continuous',
    sources: [{ slot: 0, kind: 'integrator-state', id: 'i1:y', name: 'y' }],
  },
  inputSources: {
    ref: { name: 'ref', tunable: true, defaultValue: 1 },
    sample: { name: 'sample', tunable: false },
  },
  probes: [{ id: 'p1', name: 'scope_signal', signal: 'l1' }],
  solverConfig: { type: 'fixed-step-euler', h: 0.01 },
};

const executable: ExecutablePlan = {
  stateLayout: {
    continuous: [{ id: 'xc_plant', index: 0, blockId: 'INT1' }],
    discrete: [{ id: 'd1', index: 0, blockId: 'D1', slot: 0 }],
    zoh: [{ id: 'z1', index: 0, blockId: 'Z1', slot: 1 }],
  },
  initialValues: { d1: 1.25, z1: 0.5, xc_plant: 99.0 },
  tick: { h: 0.01, T_min: 0.01, k_min: 1, rateGroups: RATE_GROUPS },
  discretePlan,
  continuousPlan,
  inputSources: {
    ref: { name: 'ref', tunable: true, defaultValue: 0.5 },
    sample: { name: 'sample', tunable: false },
  },
  probes: [{ id: 'probe_scope', name: 'scope_signal', slot: 99 }],
  solverConfig: { type: 'fixed-step-euler', h: 0.01 },
};

const generated = generateC99(discretePlan, executable);
const code = generated.code;

/** 探测系统 C 编译器：clang → gcc → cc → cl */
function findCCompiler(): { cmd: string; kind: string } | undefined {
  for (const cmd of ['clang', 'gcc', 'cc', 'cl']) {
    const probe = spawnSync(cmd, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0 && !probe.error) return { cmd, kind: cmd === 'cl' ? 'msvc' : 'gnu' };
  }
  return undefined;
}
const compiler = findCCompiler();

/* -------------------------------- 断言 -------------------------------- */

describe('T13 generateC99：产物与入口', () => {
  it('从离散 ComputePlan + ExecutablePlan 生成 model.h / model.c / code / report', () => {
    expect(generated.header).toContain('typedef struct');
    expect(generated.source).toContain('void model_step(');
    expect(generated.files.map((f) => f.name)).toEqual(['model.h', 'model.c']);
    expect(generated.code).toContain('#include <math.h>');
    expect(generated.code).toContain(generated.source.replace('#include "model.h"\n', ''));
    expect(generated.report.source.partition).toBe('discrete');
    expect(generated.report.source.compilerVersion).toBe(COMPILER_VERSION);
    expect(generated.report.source.planHash).toBe(hashComputePlan(discretePlan));
  });

  it('ModelState / ModelIn / ModelOut / model_init / model_step 与 rateGroups 分频任务入口', () => {
    expect(code).toMatch(/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelState\s*;/);
    expect(code).toMatch(/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelIn\s*;/);
    expect(code).toMatch(/typedef\s+struct\s*\{[\s\S]*?\}\s*ModelOut\s*;/);
    expect(code).toContain('void model_init(ModelState *s, const ModelIn *in)');
    expect(code).toContain('void model_step(ModelState *s, const ModelIn *in, ModelOut *out)');
    expect(generated.taskEntryPoints).toEqual(['model_task_T_min', 'model_task_2T_min']);
    for (const entry of generated.taskEntryPoints) {
      expect(code).toContain(`void ${entry}(ModelState *s, const ModelIn *in, ModelOut *out)`);
      expect(generated.report.entryPoints).toContain(entry);
    }
    expect(code).toContain('if (n % 1u == 0u)');
    expect(code).toContain('if (n % 2u == 0u)');
    expect(code).toContain('s->n = n + 1u;');
  });

  it('支持单参数 ExecutablePlan 入口与兼容别名', () => {
    const fromExecutable = generateC99(executable);
    expect(fromExecutable.code).toBe(code);
    expect(emitC99(discretePlan, executable).report).toEqual(generated.report);
    expect(generateC99Code(discretePlan, executable)).toBe(code);
  });

  it('model_init 写入离散/ZOH 状态初值与显式步序号，不写连续初值', () => {
    expect(code).toContain('s->x_d[0] = 1.25;');
    expect(code).toContain('s->zoh[0] = 0.5;');
    expect(code).toContain('s->n = 0u;');
    expect(code).not.toContain('99.0');
  });
});

describe('T13 生成顺序与静态槽位', () => {
  it('静态数组大小等于 plan.slots', () => {
    expect(code).toContain('real_t v[7];');
    expect(generated.report.staticArraySize).toBe(discretePlan.slots);
    expect(buildCodegenReport(discretePlan).staticArraySize).toBe(7);
    for (const match of code.matchAll(/\bv\[(\d+)\]\s*=/g)) {
      expect(Number(match[1])).toBeLessThan(discretePlan.slots);
    }
  });

  it('固定顺序：锁存 → 槽位数组 → 拓扑序语句 → 1/z 写回 → 输出赋值', () => {
    const computeBody = generated.source.slice(
      generated.source.indexOf('static void model_compute'),
      generated.source.indexOf('void model_init(ModelState'),
    );
    const classified = classifyStatements(computeBody);
    expect(classified.latch.length).toBeGreaterThan(0);
    expect(classified.slotAssign.length).toBeGreaterThan(0);
    expect(classified.writeback.length).toBeGreaterThan(0);
    expect(classified.output.length).toBe(2);
    expect(Math.max(...classified.latch)).toBeLessThan(Math.min(...classified.slotAssign));
    expect(Math.max(...classified.slotAssign)).toBeLessThan(Math.min(...classified.writeback));
    expect(Math.max(...classified.writeback)).toBeLessThan(Math.min(...classified.output));
    expect(checkCodegenOrder(code)).toEqual([]);
    // 语句文本层面：最后一次 v[...] 赋值之后才出现 s->x_d[...] = v[...]
    const allLines = computeBody.split('\n');
    const lastVAssignment = allLines.reduce(
      (acc, line, i) => (/\bv\[[^\]]*\]\s*=/.test(line) ? i : acc), -1,
    );
    const firstWriteback = allLines.findIndex((line) => /\bs->x_d\[[^\]]*\]\s*=/.test(line));
    expect(firstWriteback).toBeGreaterThan(lastVAssignment);
    expect(code.indexOf('s->zoh[0] = in->sample;')).toBeLessThan(code.indexOf('real_t v[7];'));
  });

  it('sources 固定槽位直接映射状态/输入，编译器常量与 lit: 内联', () => {
    expect(code).toContain('v[0] = s->x_d[0];');
    expect(code).toContain('v[1] = s->zoh[0];');
    expect(code).toContain('v[2] = in->ref;');
    expect(code).toContain('v[3] = 2.0;');
    expect(code).toContain('s->zoh[0] = in->sample;');
    expect(code).toContain('v[4] = ((v[0]) * (2.5));'); // lit:2.5 → 字面量常量
    expect(code).toContain('((v[5]) < (-1.0) ? (-1.0) : ((v[5]) > (1.0) ? (1.0) : (v[5])))');
    const spec = getFunctionSpec('sat');
    expect(spec).toBeDefined();
    expect(applyCodegenTemplate(spec!, ['a', 'b', 'c'])).toBe('((a) < (b) ? (b) : ((a) > (c) ? (c) : (a)))');
  });

  it('按拓扑序打印语句，多输出映射与统一写回', () => {
    const order = discretePlan.nodes.map((node) => code.indexOf(`/* block: ${node.blockId}`));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order]).toEqual([...order].sort((a, b) => a - b));
    expect(code).toContain('out->y = v[6];');
    expect(code).toContain('out->y2 = v[4];');
    expect(code).toContain('s->x_d[0] = v[6];');
  });
});

describe('T13 报告与追溯', () => {
  it('报告含 W_DYNAMIC_FLOW 与块 ID → 语句映射', () => {
    expect(generated.report.warnings).toContain('W_DYNAMIC_FLOW');
    expect(collectCodegenWarnings(discretePlan)).toEqual(['W_DYNAMIC_FLOW']);
    expect(generated.blockStatements.map((entry) => entry.blockId)).toEqual(
      expect.arrayContaining(['C1', 'C2', 'C3', 'C4', 'D1', 'd1', 'z1']),
    );
    for (const entry of generated.blockStatements) {
      expect(entry.statements.length).toBeGreaterThan(0);
      expect(entry.line).toBeGreaterThan(0);
      for (const statement of entry.statements) {
        expect(code).toContain(statement.trim());
      }
    }
    for (const blockId of ['C1', 'C2', 'C3', 'C4', 'D1']) {
      expect(code).toContain(`block: ${blockId}`);
    }
    expect(generated.report.invariants.length).toBeGreaterThanOrEqual(7);
    expect(generated.report.generatedFiles).toEqual(['model.h', 'model.c']);
  });

  it('不可展开流程（general-for）即使 flow.warnings 为空也补 W_DYNAMIC_FLOW', () => {
    const plan: ComputePlan = {
      ...discretePlan,
      flow: { unrolled: false, warnings: [] },
    };
    const report = generateC99(plan, executable).report;
    expect(report.warnings).toContain('W_DYNAMIC_FLOW');
    expect(generateC99({ ...plan, flow: { unrolled: true, warnings: [] } }, executable).report.warnings)
      .toContain('W_DYNAMIC_FLOW'); // 仍存在 general-for 节点
  });

  it('planHash 与键顺序、eval 注入无关', () => {
    const reordered: ComputePlan = {
      constants: discretePlan.constants,
      sinks: discretePlan.sinks,
      outputs: discretePlan.outputs,
      slots: discretePlan.slots,
      nodes: discretePlan.nodes,
      sources: discretePlan.sources,
      flow: discretePlan.flow,
      rateGroups: discretePlan.rateGroups,
      period: discretePlan.period,
      partition: discretePlan.partition,
      eval: () => new Float64Array(0),
    };
    expect(hashComputePlan(reordered)).toBe(hashComputePlan(discretePlan));
  });
});

describe('T13 离散分区边界与不变式', () => {
  it('连续侧积分器、连续状态与探针不出现在生成代码中', () => {
    for (const forbidden of [
      'xc_plant', 'XC_PLANT_STATE', 'INT1', 'INTEGRATOR_DX', 'PROBE_SCOPE_SIGNAL',
      'probe_scope', 'scope_signal', 'x_c[', '1/s', 'Integrator', 'Scope',
      'continuousPlan', 'probes',
    ]) {
      expect(code).not.toContain(forbidden);
    }
    expect(code).not.toMatch(/real_t\s+x_c\s*\[/);
    expect(generated.report.source.partition).toBe('discrete');
  });

  it('可调量只在 ModelIn，编译器常量内联，无 ModelParams 结构', () => {
    expect(code).toContain('real_t ref;');
    expect(code).toContain('real_t sample;');
    expect(code).not.toContain('ModelParams');
    expect(code).not.toContain('p->');
    expect(code).not.toContain('const.kp');
    expect(code).not.toContain('lit:2.5');
  });

  it('无 malloc / 递归 / 隐式全局状态 / 未定界循环，静态语法结构断言通过', () => {
    expect(checkC99Invariants(code)).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);
    expect(code).not.toMatch(/\b(malloc|calloc|realloc|free|alloca)\s*\(/);
    expect(code).not.toMatch(/\bwhile\s*\(/);
    expect(code).not.toMatch(/\bgoto\b/);
    expect(code).not.toMatch(/\bstatic\s+(?:real_t|double|int)\b/);
    expect(code).toContain('#define MODEL_MAX_LOOP 1024');
    expect(code).toContain('if (_loop_n_3 > MODEL_MAX_LOOP)');
    const funcs = [...code.matchAll(/\bvoid\s+(\w+)\s*\([^)]*\)\s*\{/g)].map((m) => m[1]);
    for (const name of funcs) {
      const body = code.slice(code.indexOf(`void ${name}(`), code.length).split('\n}\n')[0];
      expect(body).not.toContain(`${name}(s, in, out`);
    }
  });

  it('定界循环生成编译期常量上界', () => {
    const plan: ComputePlan = {
      ...discretePlan,
      flow: { unrolled: true, warnings: [] },
      nodes: [
        { id: 'n_loop', op: 'add', in: [0, 'lit:8'], out: 4, blockId: 'L1', kind: 'bounded-for' },
      ],
      sinks: [],
      outputs: [{ name: 'y', slot: 4 }],
    };
    const result = generateC99(plan, executable);
    expect(result.code).toContain('for (_loop_i_0 = 0; _loop_i_0 < 8; ++_loop_i_0)');
    expect(checkC99Invariants(result.code)).toEqual([]);
    expect(checkCodegenOrder(result.code)).toEqual([]);
    expect(result.report.warnings).not.toContain('W_DYNAMIC_FLOW');
  });

  it('标量 1/z 写回不继承向量源槽位宽度（s + v 广播与多 Compute 共存回归）', () => {
    const plan: ComputePlan = {
      ...discretePlan,
      flow: { unrolled: true, warnings: [] },
      nodes: [],
      sources: [
        { slot: 0, kind: 'unitdelay-state', id: 'src_s:y', name: 'y', period: 'T_min' },
        { slot: 1, kind: 'unitdelay-state', id: 'src_v:y', name: 'y', period: 'T_min', size: 3, shape: 'vec[3]' },
      ],
      slotShapes: { 1: 'vec[3]' },
      sinks: [
        { name: 'ud_scalar.next', slot: 1, kind: 'unitdelay', blockId: 'ud_scalar', period: 'T_min' },
      ],
      outputs: [],
    };
    const exec: Partial<ExecutablePlan> = {
      stateLayout: {
        continuous: [],
        discrete: [
          { id: 'ud_scalar:y', index: 0, blockId: 'ud_scalar', slot: 0 },
          { id: 'ud_next:y', index: 1, blockId: 'ud_next', slot: 1 },
        ],
        zoh: [],
      },
      tick: { rateGroups: [{ period: 'T_min', k: 1 }] },
    };
    const result = generateC99(plan, exec);
    const writes = result.code.split('\n')
      .filter((line) => /s->x_d\[\d+\] = v\[/.test(line) && /ud_scalar/.test(line));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('s->x_d[0] = v[1];');
    expect(result.code).not.toContain('s->x_d[1] = v[2];');
  });

  it('R4 回归：含 Compute 函数体（add/mul、lit 字面量、编译器常量）的离散分区成功生成 C99', () => {
    const result = generateC99(computeBodyPlan, computeBodyExecutable);
    // 伪算子只进 constants / 固定常量源，FunctionSpec 模板是唯一运算符出口
    expect(result.code).toContain(`real_t v[${computeBodyPlan.slots}];`);
    expect(result.report.staticArraySize).toBe(computeBodyPlan.slots);
    for (const match of result.code.matchAll(/\bv\[(\d+)\]\s*=/g)) {
      expect(Number(match[1])).toBeLessThan(computeBodyPlan.slots);
    }
    expect(result.code).toContain('v[4] = ((v[0]) + (2.0));'); // const.k 内联
    expect(result.code).toContain('v[5] = ((v[4]) * (2.0));'); // lit:2 内联
    expect(result.code).toContain('v[6] = ((v[5]) + (v[2]));');
    expect(result.code).not.toMatch(/\bop:\s*(constant|literal)\b/);

    // 静态不变式与固定顺序
    expect(checkC99Invariants(result.code)).toEqual([]);
    expect(checkCodegenOrder(result.code)).toEqual([]);
    expect(result.invariantIssues).toEqual([]);
    const computeBody = result.source.slice(
      result.source.indexOf('static void model_compute'),
      result.source.indexOf('void model_init(ModelState'),
    );
    const ordered = classifyStatements(computeBody);
    expect(ordered.slotAssign.length).toBeGreaterThan(0);
    expect(ordered.writeback.length).toBeGreaterThan(0);
    expect(ordered.output.length).toBeGreaterThan(0);
    expect(Math.max(...ordered.slotAssign)).toBeLessThan(Math.min(...ordered.writeback));
    expect(Math.max(...ordered.writeback)).toBeLessThan(Math.min(...ordered.output));

    // 连续侧积分器 / 探针 / 连续初值不泄漏
    expect(result.code).not.toMatch(/\bx_c\b|integrator-state|PROBE|Scope|read_probe/);
    for (const forbidden of ['i1:y', 'scope_signal', '99.0']) {
      expect(result.code).not.toContain(forbidden);
    }
    expect(result.report.source.partition).toBe('discrete');

    // 报告仍含 W_DYNAMIC_FLOW 与块 ID → 语句映射
    expect(result.report.warnings).toContain('W_DYNAMIC_FLOW');
    expect(result.blockStatements.map((entry) => entry.blockId)).toEqual(
      expect.arrayContaining(['c1', 'd1', 'd1:y', 'z1:y', 'ref', 'kp']),
    );
    for (const entry of result.blockStatements) {
      expect(entry.statements.length).toBeGreaterThan(0);
      expect(entry.line).toBeGreaterThan(0);
      for (const statement of entry.statements) {
        expect(result.code).toContain(statement.trim());
      }
    }
  });

  it('拒绝连续分区、连续侧源、非 unitdelay sink 与未知算子', () => {
    expect(() => generateC99(continuousPlan, executable)).toThrow(C99CodegenError);
    expect(() => generateC99({
      ...discretePlan,
      sources: [{ slot: 0, kind: 'integrator-state', id: 'xc_plant' }],
    }, executable)).toThrow(C99CodegenError);
    expect(() => generateC99({
      ...discretePlan,
      sinks: [{ name: 'd1', slot: 6, kind: 'unitdelay' }, { ...discretePlan.sinks[0], kind: 'zoh' as 'unitdelay' }],
    }, executable)).toThrow(C99CodegenError);
    expect(() => generateC99({
      ...discretePlan,
      nodes: [{ id: 'bad', op: 'not_an_op', in: [0], out: 4 }],
    }, executable)).toThrow(C99CodegenError);
  });
});

/**
 * 参数 + 信号变量存储夹具：
 *  - 两个存储（动态 acc 有 sink；常值 cst 无 sink，初值来自全局参数 kp）；
 *  - 存储隐藏状态从 stateLayout.discrete 过滤后，仅 d1:y 留在 s->x_d[0]（紧凑重编号，x_d[1]）；
 *  - 全局参数 kp 同时经常量源（source.name=kp）与 const.kp 操作数映射到 model_params.kp。
 */
const paramStoreRateGroups = [
  { period: 'T_min', k: 1, m: 1, tasks: ['n_add', 'd1'] },
  { period: '2T_min', k: 2, m: 2, tasks: ['n_hold', 'st'] },
];

const paramStorePlan: ComputePlan = {
  partition: 'discrete',
  period: 'T_min',
  rateGroups: paramStoreRateGroups,
  flow: { unrolled: true, warnings: [] },
  sources: [
    { slot: 0, kind: 'unitdelay-state', id: 'st:y', name: 'y', period: '2T_min' },
    { slot: 1, kind: 'constant', id: '2.5', name: 'kp', period: 'continuous' },
    { slot: 2, kind: 'input', id: 'ref', name: 'ref' },
    { slot: 3, kind: 'unitdelay-state', id: 'd1:y', name: 'y', period: 'T_min' },
  ],
  nodes: [
    { id: 'n_add', op: 'add', in: [0, 'const.kp'], out: 4, blockId: 'C1', period: 'T_min' },
    { id: 'n_hold', op: 'add', in: [4, 'const.legacy'], out: 5, blockId: 'C2', period: '2T_min' },
  ],
  slots: 6,
  outputs: [{ name: 'y', slot: 0 }, { name: 'y2', slot: 5 }],
  sinks: [
    { name: 'st.next', slot: 5, kind: 'unitdelay', blockId: 'st', period: '2T_min' },
    { name: 'd1.next', slot: 4, kind: 'unitdelay', blockId: 'd1', period: 'T_min' },
  ],
  constants: { kp: 2.5, legacy: 3 },
};

const paramStoreExecutable: ExecutablePlan = {
  stateLayout: {
    continuous: [],
    discrete: [
      { id: 'st:y', index: 0, blockId: 'st', slot: 0 },
      { id: 'd1:y', index: 1, blockId: 'd1', slot: 3 },
      { id: 'kt:y', index: 2, blockId: 'kt', slot: 9 },
    ],
    zoh: [],
  },
  initialValues: { 'st:y': -99, 'd1:y': 1.5, 'kt:y': -77 },
  tick: { h: 0.01, T_min: 0.01, k_min: 1, rateGroups: paramStoreRateGroups },
  discretePlan: paramStorePlan,
  continuousPlan: {
    ...paramStorePlan,
    partition: 'continuous',
    period: 'continuous',
    rateGroups: [],
  },
  inputSources: {
    ref: { name: 'ref', tunable: true, defaultValue: 0.5 },
  },
  probes: [],
  solverConfig: { type: 'fixed-step-euler', h: 0.01 },
  globalParameters: {
    kp: { value: 2.5, type: 'float64', tunable: false, declaredType: 'float64' },
    x0p: { value: 0.5, type: 'float64', tunable: false, declaredType: 'float64' },
    n: { value: 4, type: 'int32', tunable: false, declaredType: 'int32' },
    flag: { value: 1, type: 'bool', tunable: false, declaredType: 'bool' },
    single: { value: 1.5, type: 'float32', tunable: false, declaredType: 'float32' },
    small: { value: 1, type: 'uint8', tunable: false, declaredType: 'uint8' },
  },
  signalStores: [
    {
      name: 'acc', writeBlockId: 'w1', readBlockIds: ['r1'],
      stateId: 'st:y', blockId: 'st', init: 0, dtype: 'float64', constantInit: false,
    },
    {
      name: 'cst', writeBlockId: 'w2', readBlockIds: ['r2'],
      stateId: 'kt:y', blockId: 'kt', init: 2.5, dtype: 'float64',
      constantInit: true, initParamRef: 'kp',
    },
  ],
};

describe('T13 全局参数与信号变量存储', () => {
  it('全局参数只在 .c 生成文件作用域只读 ModelParams 结构体，按 DataType 映射类型与字面量', () => {
    const result = generateC99(paramStorePlan, paramStoreExecutable);
    expect(result.header).not.toContain('ModelParams');
    expect(result.header).not.toContain('SignalStore');
    expect(result.source).toContain('#include <stdbool.h>');
    expect(result.source).toContain('#include <stdint.h>');
    expect(result.source).toContain(
      'typedef struct {\n  bool flag;\n  double kp;\n  int32_t n;\n  float single;\n  uint8_t small;\n  double x0p;\n} ModelParams;',
    );
    expect(result.source).toContain('static const ModelParams model_params = {');
    expect(result.source).toContain('.flag = true,');
    expect(result.source).toContain('.kp = 2.5,');
    expect(result.source).toContain('.n = ((int32_t)4),');
    expect(result.source).toContain('.single = 1.5f,');
    expect(result.source).toContain('.small = ((uint8_t)1u),');
    expect(result.source).toContain('(void)model_params;');
    // 参数操作数 const.kp 与常量源（source.name=kp）均经参数结构体访问；旧常量仍内联数值
    expect(result.source).toContain('v[1] = model_params.kp;');
    expect(result.source).toContain('v[4] = ((v[0]) + (model_params.kp));');
    expect(result.source).toContain('v[5] = ((v[4]) + (3.0));');
    expect(result.source).not.toContain('const.kp');
  });

  it('kind=constant 的标量参数编译期内联，不进入 ModelParams 结构体', () => {
    const constExec = {
      ...paramStoreExecutable,
      globalParameters: {
        kp: { ...paramStoreExecutable.globalParameters!.kp!, kind: 'constant' as const },
        x0p: paramStoreExecutable.globalParameters!.x0p!,
      },
    };
    const plan = {
      ...paramStorePlan,
      constants: { ...(paramStorePlan.constants ?? {}), kp: 2.5 },
    };
    const result = generateC99(plan, constExec);
    expect(result.source).toContain('double x0p;');
    expect(result.source).not.toContain('double kp;');
    expect(result.source).not.toContain('.kp =');
    expect(result.source).toContain('v[1] = 2.5;');
    expect(result.source).toContain('v[4] = ((v[0]) + (2.5));');
  });

  it('信号变量存储映射为文件作用域 SignalStore 结构体，不占用 s->x_d 槽位', () => {
    const result = generateC99(paramStorePlan, paramStoreExecutable);
    expect(result.source).toContain(
      'typedef struct {\n  real_t acc;\n  real_t cst;\n} SignalStore;',
    );
    expect(result.source).toContain('static SignalStore g_signal_store;');
    expect(result.source).toContain('(void)g_signal_store;');
    // 存储隐藏状态 st:y / kt:y 被 filter 出 x_d，仅剩 d1:y 紧凑重编号为 x_d[0]
    expect(result.header).toContain('real_t x_d[1];');
    expect(result.source).not.toContain('s->x_d[1]');
    expect(result.source).not.toContain('s->x_d[2]');
    expect(result.source).toContain('s->x_d[0] = 1.5; /* initialValue: d1:y */');
    expect(result.source).not.toContain('-99');
    expect(result.source).not.toContain('-77');
    // 读端取旧值（g_signal_store），写端在 sinks 统一提交
    expect(result.source).toContain('v[0] = g_signal_store.acc;');
    expect(result.source).toContain(
      'if ((due & (1u << 1)) != 0u) { g_signal_store.acc = v[5]; /* block: st | sink: st.next */ }',
    );
    expect(result.source).toContain(
      'if ((due & (1u << 0)) != 0u) { s->x_d[0] = v[4]; /* block: d1 | sink: d1.next */ }',
    );
    // 初值：动态存储用 init；常值存储引用全局参数并强转 real_t；常值存储无 sink 仅 init 写入
    expect(result.source).toContain('g_signal_store.acc = 0.0; /* signal store: acc | init */');
    expect(result.source).toContain('g_signal_store.cst = (real_t)model_params.kp;');
    const compute = result.source.slice(
      result.source.indexOf('static void model_compute'),
      result.source.indexOf('void model_init(ModelState'),
    );
    expect(compute).not.toContain('g_signal_store.cst');
    expect(compute).not.toContain('s->x_d[1]');
    // 顺序：所有 v[...] 赋值 → 写回（含 g_signal_store）→ 输出
    const ordered = classifyStatements(compute);
    expect(ordered.writeback.length).toBe(2);
    expect(Math.max(...ordered.slotAssign)).toBeLessThan(Math.min(...ordered.writeback));
    expect(Math.max(...ordered.writeback)).toBeLessThan(Math.min(...ordered.output));
    expect(checkCodegenOrder(result.code)).toEqual([]);
    expect(checkC99Invariants(result.code)).toEqual([]);
    expect(result.invariantIssues).toEqual([]);
    expect(result.source).toContain('out->y = v[0];');
    expect(result.source).toContain('out->y2 = v[5];');
    expect(result.report.invariants.some((item) =>
      item.includes('model_params') && item.includes('g_signal_store'))).toBe(true);
  });

  it('静态不变式白名单只允许 model_params / g_signal_store，其他文件作用域 static 仍拒绝', () => {
    const result = generateC99(paramStorePlan, paramStoreExecutable);
    // 白名单声明本身通过
    expect(checkC99Invariants(result.code)).toEqual([]);
    const injected = result.code.replace(
      'void model_init(ModelState *s, const ModelIn *in) {',
      'static real_t hidden_state = 0.0;\nvoid model_init(ModelState *s, const ModelIn *in) {',
    );
    expect(checkC99Invariants(injected).some((issue) => issue.code === 'E_GLOBAL_STATE')).toBe(true);
    const forged = result.code.replace(
      'static SignalStore g_signal_store;',
      'static SignalStore g_signal_store;\nstatic double leak = 1.0;',
    );
    expect(checkC99Invariants(forged).some((issue) => issue.code === 'E_GLOBAL_STATE')).toBe(true);
    const wrongName = result.code.replace(
      'static const ModelParams model_params = {',
      'static const ModelParams other_params = {\n',
    );
    expect(checkC99Invariants(wrongName).some((issue) => issue.code === 'E_GLOBAL_STATE')).toBe(true);
    // 无元数据的旧模型不发射任何 static 对象（仅 static void model_compute 函数）
    expect(code).not.toContain('static const');
    expect(code).not.toContain('g_signal_store');
  });

  it('仅信号存储（无参数）时不发射 ModelParams 与 stdbool/stdint include；仅参数时不发射 SignalStore', () => {
    const storesOnly = generateC99(paramStorePlan, {
      ...paramStoreExecutable,
      globalParameters: undefined,
    });
    // 无全局参数：常量源/操作数退回旧版数值内联
    expect(storesOnly.source).not.toContain('ModelParams');
    expect(storesOnly.source).not.toContain('<stdbool.h>');
    expect(storesOnly.source).not.toContain('<stdint.h>');
    expect(storesOnly.source).toContain('v[1] = 2.5;');
    expect(storesOnly.source).toContain('v[4] = ((v[0]) + (2.5));');
    // 常值存储的 initParamRef 无参数表时退回 init 数值
    expect(storesOnly.source).toContain('g_signal_store.cst = 2.5;');
    expect(storesOnly.source).toContain('static SignalStore g_signal_store;');
    expect(storesOnly.invariantIssues).toEqual([]);

    const paramsOnly = generateC99(paramStorePlan, {
      ...paramStoreExecutable,
      signalStores: undefined,
    });
    expect(paramsOnly.source).toContain('static const ModelParams model_params = {');
    expect(paramsOnly.source).not.toContain('SignalStore');
    expect(paramsOnly.source).not.toContain('g_signal_store');
    // 无存储元数据时隐藏状态仍按普通 1/z 状态生成（旧行为）
    expect(paramsOnly.source).toContain('v[0] = s->x_d[0];');
    expect(paramsOnly.invariantIssues).toEqual([]);
  });
});

describe('T13 主机编译', () => {
  if (!compiler) {
    it.skip('生成 C99 通过 -std=c99 -Wall -Werror 编译（SKIP：本机未探测到 clang/gcc/cc/cl；已由静态断言覆盖语法结构）', () => {
      expect(checkC99Invariants(code)).toEqual([]);
    });
    // 显式记录 SKIP 原因，便于交付回报
    console.warn('[T13] SKIP C 编译：clang/gcc/cc/cl 均不可用，改由 checkC99Invariants 静态断言覆盖。');
    return;
  }
  it('生成 C99 通过 -std=c99 -Wall -Werror 编译', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't13-c99-'));
    try {
      const src = path.join(dir, 'model.c');
      fs.writeFileSync(src, generated.source, 'utf8');
      fs.writeFileSync(path.join(dir, 'model.h'), generated.header, 'utf8');
      const args = compiler.kind === 'msvc'
        ? ['/std:c11', '/W4', '/WX', '/c', 'model.c']
        : ['-std=c99', '-Wall', '-Werror', '-ffp-contract=off', '-c', 'model.c', '-o', 'model.o'];
      const result = spawnSync(compiler.cmd, args, { cwd: dir, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('T4 整模型 C99 使能守卫', () => {
  const enabledSemantic: Semantic = {
    blocks: [
      { id: 'en_src', type: 'Constant', params: { value: 1 } },
      { id: 'u_src', type: 'Constant', params: { value: 3 } },
      { id: 'sub1', type: 'Subsystem', params: { definition: 'def_en' } },
      { id: 'obs_y', type: 'Observer', params: { name: 'y' } },
    ],
    lines: [
      { id: 'l_en', from: { block: 'en_src', port: 'y' }, to: { block: 'sub1', port: 'en' } },
      { id: 'l_u', from: { block: 'u_src', port: 'y' }, to: { block: 'sub1', port: 'u' } },
      { id: 'l_y', from: { block: 'sub1', port: 'y_out' }, to: { block: 'obs_y', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    subsystems: {
      def_en: {
        enable: { statesWhenEnabling: 'reset', disabledOutput: 'reset', initialOutput: 2.5 },
        blocks: [
          { id: 'in_u', type: 'Inport', params: { name: 'u', dtype: 'float64' } },
          { id: 'd1', type: 'UnitDelay', params: { ts: 0.01, x0: 1.25, dtype: 'float64' } },
          { id: 'out_y', type: 'Outport', params: { name: 'y_out' } },
        ],
        lines: [
          { id: 's1', from: { block: 'in_u', port: 'y' }, to: { block: 'd1', port: 'u' } },
          { id: 's2', from: { block: 'd1', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        ],
      },
    },
  };

  it('编译含使能子系统的模型并发射活动位、激活重置、受控包裹与禁用复位', () => {
    const compiled = compile(enabledSemantic);
    expect(compiled.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const exec = compiled.executable;
    expect(exec?.guards?.length).toBe(1);
    const guard = exec!.guards![0]!;
    expect(guard.instanceId).toBe('sub1');
    expect(guard.statesWhenEnabling).toBe('reset');
    expect(guard.disabledOutput).toBe('reset');
    const result = generateC99(exec!);
    expect(result.invariantIssues).toEqual([]);
    expect(result.header).toContain('#include <stdbool.h>');
    expect(result.header).toContain('bool g_sub1_active;');
    expect(result.header).toContain('bool g_sub1_prev_active;');
    expect(result.source).toContain('s->g_sub1_active = false;');
    expect(result.source).toContain('s->g_sub1_prev_active = false;');
    expect(result.source).toMatch(/bool g_sub1_active = \(.* > 0\);/);
    expect(result.source).toContain('if (g_sub1_active && !s->g_sub1_prev_active) {');
    expect(result.source).toContain('if (g_sub1_active) {');
    expect(result.source).toMatch(/real_t g_sub1_out_y_out = 2\.5;/);
    expect(result.source).toContain('s->g_sub1_prev_active = g_sub1_active;');
    expect(result.source).toContain('s->g_sub1_active = g_sub1_active;');
    expect(checkCodegenOrder(result.code)).toEqual([]);
    if (compiler) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-guard-c99-'));
      try {
        fs.writeFileSync(path.join(dir, 'model.c'), result.source, 'utf8');
        fs.writeFileSync(path.join(dir, 'model.h'), result.header, 'utf8');
        const args = compiler.kind === 'msvc'
          ? ['/std:c11', '/W4', '/WX', '/c', 'model.c']
          : ['-std=c99', '-Wall', '-Werror', '-ffp-contract=off', '-c', 'model.c', '-o', 'model.o'];
        const compiledC = spawnSync(compiler.cmd, args, { cwd: dir, encoding: 'utf8' });
        expect(compiledC.error).toBeUndefined();
        expect(compiledC.status, `${compiledC.stdout}\n${compiledC.stderr}`).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('禁用步输出复位与激活重置在主机执行下符合语义', () => {
    const guardPlan: ComputePlan = {
      partition: 'discrete',
      period: 'T_min',
      rateGroups: [{ period: 'T_min', k: 1, m: 1 }],
      flow: { unrolled: true, warnings: [] },
      sources: [
        { slot: 0, kind: 'unitdelay-state', id: 'sub1/d1:y', name: 'y' },
        { slot: 1, kind: 'input', id: 'en', name: 'en' },
      ],
      nodes: [
        { id: 'n1', op: 'identity', in: [1], out: 2, blockId: 'sub1/d1', guard: '\u0000sub1' },
      ],
      slots: 3,
      outputs: [{ name: 'y', slot: 0 }],
      sinks: [{ name: 'sub1/d1.next', slot: 2, kind: 'unitdelay', blockId: 'sub1/d1' }],
      constants: {},
      guards: [{
        instanceId: 'sub1',
        parentGuard: '',
        guard: '\u0000sub1',
        enableSource: { block: 'en', port: 'y' },
        statesWhenEnabling: 'reset',
        disabledOutput: 'reset',
        initialOutput: 2.5,
        outportSources: [{ name: 'y_out', source: { block: 'sub1/d1', port: 'y' }, initialOutput: 2.5 }],
      }],
    };
    const exec: Partial<ExecutablePlan> = {
      stateLayout: {
        continuous: [],
        discrete: [{ id: 'sub1/d1:y', index: 0, blockId: 'sub1/d1', slot: 0 }],
        zoh: [],
      },
      initialValues: { 'sub1/d1:y': 1.25 },
      tick: { rateGroups: [{ period: 'T_min', k: 1 }] },
      inputSources: { en: { name: 'en' } },
    };
    const generated = generateC99(guardPlan, exec);
    expect(generated.invariantIssues).toEqual([]);
    if (!compiler) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-c99-run-'));
    try {
      fs.writeFileSync(path.join(dir, 'model.c'), generated.source, 'utf8');
      fs.writeFileSync(path.join(dir, 'model.h'), generated.header, 'utf8');
      const mainC = [
        '#include "model.h"',
        '#include <stdio.h>',
        'int main(void) {',
        '  ModelState s; ModelIn in; ModelOut out; int k;',
        '  double en[4] = {0, 1, 0, 1};',
        '  model_init(&s, &in);',
        '  for (k = 0; k < 4; ++k) {',
        '    in.en = en[k];',
        '    model_step(&s, &in, &out);',
        '    printf("%.17g %.17g\\n", out.y, s.x_d[0]);',
        '  }',
        '  return 0;',
        '}',
      ].join('\n');
      const exe = process.platform === 'win32' ? 'run_guard.exe' : 'run_guard';
      const linkArgs = compiler.kind === 'msvc'
        ? ['/std:c11', '/W4', '/WX', `/Fe:${exe}`, 'main.c', 'model.c']
        : ['-std=c99', '-Wall', '-Werror', `-o`, exe, 'main.c', 'model.c', '-lm'];
      fs.writeFileSync(path.join(dir, 'main.c'), mainC, 'utf8');
      const linked = spawnSync(compiler.cmd, linkArgs, { cwd: dir, encoding: 'utf8' });
      expect(linked.status, `${linked.stdout}\n${linked.stderr}`).toBe(0);
      const run = spawnSync(path.join(dir, exe), [], { cwd: dir, encoding: 'utf8' });
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      const rows = run.stdout.trim().split('\n').map((line) => line.split(' ').map(Number));
      // 禁用步输出 2.5 且状态保持；激活首步先置回 x0=1.25 再将 en=1 写回状态
      expect(rows[0]).toEqual([2.5, 1.25]);
      expect(rows[1]).toEqual([1.25, 1]);
      expect(rows[2]).toEqual([2.5, 1]);
      expect(rows[3]).toEqual([1.25, 1]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

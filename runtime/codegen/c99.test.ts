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
import type { ComputePlan, ExecutablePlan } from '@ode/contracts';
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

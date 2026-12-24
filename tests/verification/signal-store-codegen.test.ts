/**
 * 全局参数与信号变量存储的整链路代码生成验证：
 *  - 真实 compile（Semantic → ComputePlan + ExecutablePlan 元数据）→ generateC99；
 *  - 生成 C 只把 model_params / g_signal_store 作为显式白名单文件作用域 static；
 *  - 存储隐藏 1/z 状态移出 s->x_d（紧凑重编号），源取旧值、sinks 拍末统一写回；
 *  - 无 C 编译器时用「生成 C 语句序列 VM（处理 model_params/g_signal_store）」与
 *    解释执行器逐步比对输出与存储值；有 C 编译器时额外做严格编译检查。
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ComputePlan, ExecutablePlan, Semantic } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { parameterCIdentifier } from '../../packages/compiler/src/parameters';
import { createInterpreter } from '../../runtime/solver/interp';
import { generateC99 } from '../../runtime/codegen/c99';
import {
  checkC99Invariants,
  checkCodegenOrder,
  classifyStatements,
} from '../../runtime/codegen/report';
import { parseGeneratedModel, runLine } from '../../runtime/codegen/harness/cSide';
import { evalCExpression, makeCEnv } from '../../runtime/codegen/harness/cExpression';
import { dueMask, harnessRateGroups } from '../../runtime/codegen/harness/types';
import type { EquivalenceCase } from '../../runtime/codegen/harness/types';
import { initialSnapshot, latchZoh, maskedPlan } from '../../runtime/codegen/harness/interpSide';
import { compileModelStep, probeCCompiler } from '../../runtime/codegen/harness/compiler';

/* ------------------------------ 测试模型 ------------------------------ */

function baseConfig() {
  return { solver: { type: 'fixed-step-euler' as const, h: 0.01 } };
}

/** 先读后写：d(初始 5) 写入 v；读 v 作为 d 的下一拍输入；输出 y = 读到的旧值 */
function readOldSemantic(): Semantic {
  return {
    blocks: [
      { id: 'd', type: 'UnitDelay', params: { ts: 'default', x0: 5, dtype: 'float64' } },
      { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64', x0: 0 } },
      { id: 'r', type: 'SignalRead', params: { name: 'v' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'd', port: 'y' }, to: { block: 'w', port: 'u' } },
      { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'd', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/**
 * 全局参数 + 动态存储：
 *  - x0p 作为 SignalWrite.x0 参数 → init 写 (real_t)model_params.x0p；
 *  - kp 在 Compute 体中作为编译器常量引用（const.kp）→ model_params.kp；
 *  - n/flag/single/small 仅用于验证参数结构体类型与字面量映射。
 */
function paramDynamicStoreSemantic(): Semantic {
  return {
    parameters: {
      x0p: { value: 4.5, type: 'float64' },
      kp: { value: 1.5, type: 'float64' },
      n: { value: 3, type: 'int32' },
      flag: { value: 1, type: 'bool' },
      single: { value: 1.5, type: 'float32' },
      small: { value: 1, type: 'uint8' },
    },
    blocks: [
      { id: 'd', type: 'UnitDelay', params: { ts: 'default', x0: 5, dtype: 'float64' } },
      { id: 'inc', type: 'Compute', params: { body: 'def f(x):\n    return add(x, kp)' } },
      { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64', x0: 'x0p' } },
      { id: 'r', type: 'SignalRead', params: { name: 'v' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'd', port: 'y' }, to: { block: 'inc', port: 'x' } },
      { id: 'l2', from: { block: 'inc', port: 'y' }, to: { block: 'w', port: 'u' } },
      { id: 'l3', from: { block: 'r', port: 'y' }, to: { block: 'd', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/** 常值输入存储：Constant(kconst) → SignalWrite(c)，仅 init 一次；读端恒为常值，无 sink */
function constantStoreSemantic(): Semantic {
  return {
    parameters: {
      kconst: { value: 7.5, type: 'float64' },
      count: { value: 2, type: 'int32' },
    },
    blocks: [
      { id: 'k', type: 'Constant', params: { value: 'kconst' } },
      { id: 'w', type: 'SignalWrite', params: { name: 'c', dtype: 'float64' } },
      { id: 'r', type: 'SignalRead', params: { name: 'c' } },
    ],
    lines: [{ id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'w', port: 'u' } }],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/**
 * 多速率 hold：fast/inc 在 T_min（k=1），slow 与存储 sink 在 2*T_min（k=2）。
 * 存储只在到期拍写回，未到期拍保持原值；输出由 fast 回路给出。
 */
function multiRateStoreSemantic(): Semantic {
  return {
    blocks: [
      { id: 'slow', type: 'UnitDelay', params: { ts: 0.02, x0: 1, dtype: 'float64' } },
      { id: 'fast', type: 'UnitDelay', params: { ts: 0.01, x0: 0, dtype: 'float64' } },
      { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float64', x0: 0 } },
      { id: 'r', type: 'SignalRead', params: { name: 'v' } },
      { id: 'inc', type: 'Compute', params: { body: 'def f(x):\n    return add(x, 1)' } },
    ],
    lines: [
      { id: 'l1', from: { block: 'slow', port: 'y' }, to: { block: 'w', port: 'u' } },
      { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'slow', port: 'u' } },
      { id: 'l3', from: { block: 'fast', port: 'y' }, to: { block: 'inc', port: 'x' } },
      { id: 'l4', from: { block: 'inc', port: 'y' }, to: { block: 'fast', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y', dtype: 'float64' }] },
    config: baseConfig(),
    outputs: [{ name: 'y' }],
  };
}

/* ------------------------------ 测试工具 ------------------------------ */

function compileOk(semantic: Semantic): { plan: ComputePlan; executable: ExecutablePlan } {
  const result = compile(semantic, { cache: false });
  expect(result.ok, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
  expect(result.computePlan).toBeDefined();
  expect(result.executable).toBeDefined();
  return { plan: result.computePlan!, executable: result.executable! };
}

function computeSection(source: string): string {
  return source.slice(
    source.indexOf('static void model_compute'),
    source.indexOf('void model_init(ModelState'),
  );
}

function initSection(source: string): string {
  return source.slice(
    source.indexOf('void model_init(ModelState'),
    source.indexOf('void model_task_'),
  );
}

interface GeneratedRun {
  outputs: Record<string, number>[];
  stores: Record<string, number>[];
  x_d: number[][];
}

/**
 * 生成 C 的语句序列 VM（扩展 cSide 子集）：
 *  - `model_params.<field>` → 参数数值；
 *  - `g_signal_store.<field>` → 借用 `s->zoh[zohSize + idx]` 槽位承载（不修改生成代码）。
 * 解析的内容来自 generated.code 文本本身，独立于解释执行器。
 */
function runGeneratedWithMetadata(
  generated: ReturnType<typeof generateC99>,
  executable: ExecutablePlan,
  vectors: readonly Record<string, number>[],
): GeneratedRun {
  const model = parseGeneratedModel(generated);
  const code = generated.code;

  // 参数字段 → 数值（与 c99.ts 相同的排序与字段安全化规则）
  const paramValues = new Map<string, number>();
  const globalParams = executable.globalParameters ?? {};
  const usedParamFields = new Set<string>();
  for (const name of Object.keys(globalParams).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const base = parameterCIdentifier(name);
    let field = base;
    let suffix = 2;
    while (usedParamFields.has(field)) field = `${base}_${suffix++}`;
    usedParamFields.add(field);
    paramValues.set(field, globalParams[name]!.value);
  }

  // 存储字段顺序来自生成的 SignalStore typedef
  const storeStruct = /typedef\s+struct\s*\{([^}]*)\}\s*SignalStore\s*;/.exec(code);
  const storeFields = storeStruct
    ? [...storeStruct[1]!.matchAll(/\breal_t\s+(\w+)\s*;/g)].map((match) => match[1]!)
    : [];
  const storeIndex = new Map(storeFields.map((field, index) => [field, index]));
  const storeBase = model.zohSize;
  const numText = (value: number): string => `(${String(value)})`;
  const transform = (text: string): string => {
    let out = text.replace(
      /\(real_t\)\s*model_params\.([A-Za-z_]\w*)/g,
      (_m, field: string) => numText(paramValues.get(field) ?? 0),
    );
    out = out.replace(
      /model_params\.([A-Za-z_]\w*)/g,
      (_m, field: string) => numText(paramValues.get(field) ?? 0),
    );
    out = out.replace(/g_signal_store\.([A-Za-z_]\w*)/g, (_m, field: string) => {
      const index = storeIndex.get(field);
      return index === undefined ? '0.0' : `s->zoh[${storeBase + index}]`;
    });
    return out;
  };

  const env = makeCEnv({
    slots: model.slots,
    x_d: model.x_dSize,
    zoh: storeBase + storeFields.length,
    inputs: {},
    maxLoop: model.maxLoop,
  });

  // model_init：按生成代码顺序执行状态 / 存储初值赋值
  const initBody = /void\s+model_init\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(code)?.[1] ?? '';
  for (const match of transform(initBody).matchAll(/\bs->(x_d|zoh)\[(\d+)\]\s*=\s*([^;]+);/g)) {
    const value = evalCExpression(match[3]!.trim(), env);
    const index = Number(match[2]);
    if (match[1] === 'x_d') env.x_d[index] = value;
    else env.zoh[index] = value;
  }

  const run: GeneratedRun = { outputs: [], stores: [], x_d: [] };
  for (let seq = 0; seq < vectors.length; seq += 1) {
    const inputs = vectors[seq] ?? {};
    env.in = Object.fromEntries(model.modelInFields.map((field) => [field, inputs[field] ?? 0]));
    env.out = {};
    env.n = seq;
    env.due = 0;
    for (const group of model.dueGroups) {
      if (seq % group.k === 0) env.due |= 1 << group.bit;
    }
    env.v.fill(0);
    env.loopVars = {};
    for (const statement of model.computeLines) {
      if (statement.maskBit !== null && (env.due & (1 << statement.maskBit)) === 0) continue;
      runLine(transform(statement.text), env);
    }
    env.n = seq + 1;
    run.outputs.push({ ...env.out });
    run.stores.push(Object.fromEntries(
      storeFields.map((field, index) => [field, env.zoh[storeBase + index] ?? 0]),
    ));
    run.x_d.push([...env.x_d]);
  }
  return run;
}

interface InterpreterRun {
  outputs: Record<string, number>[];
  stores: Record<string, number>[];
}

/** 解释执行器轨迹（与 T15 harness 相同的 due 掩码 / ZOH 锁存口径），额外记录存储隐藏状态值 */
function runInterpreterTrace(
  plan: ComputePlan,
  executable: ExecutablePlan,
  vectors: readonly Record<string, number>[],
  h = 0.01,
): InterpreterRun {
  const groups = harnessRateGroups(plan, executable);
  const testCase: EquivalenceCase = {
    id: 'real-model',
    title: 'real-model',
    plan,
    executable,
    inputVectors: vectors,
    h,
  };
  let state = initialSnapshot(testCase);
  const stores = executable.signalStores ?? [];
  const run: InterpreterRun = { outputs: [], stores: [] };
  for (let seq = 0; seq < vectors.length; seq += 1) {
    const inputs = vectors[seq]!;
    const due = dueMask(groups, seq);
    state = latchZoh(state, testCase, groups, due, inputs);
    const interpreter = createInterpreter(maskedPlan(testCase, groups, due));
    const step = interpreter.step(state, seq * h, inputs);
    state = step.state;
    const storeValues: Record<string, number> = {};
    for (const store of stores) {
      const entry = executable.stateLayout.discrete.find((item) => item.id === store.stateId);
      storeValues[store.name] = entry ? state.discrete[entry.index] ?? 0 : 0;
    }
    run.outputs.push({ ...step.outputs });
    run.stores.push(storeValues);
  }
  return run;
}

function expectEquivalent(
  plan: ComputePlan,
  executable: ExecutablePlan,
  generated: ReturnType<typeof generateC99>,
  vectors: readonly Record<string, number>[],
): { generatedRun: GeneratedRun; interpreterRun: InterpreterRun } {
  const generatedRun = runGeneratedWithMetadata(generated, executable, vectors);
  const interpreterRun = runInterpreterTrace(plan, executable, vectors);
  expect(generatedRun.outputs).toEqual(interpreterRun.outputs);
  expect(generatedRun.stores).toEqual(interpreterRun.stores);
  return { generatedRun, interpreterRun };
}

/* -------------------------------- 用例 -------------------------------- */

describe('信号变量存储 C99 生成：真实编译链路', () => {
  it('动态存储先读后写：源取旧值、sinks 拍末提交，存储不占 s->x_d，输出与解释器一致', () => {
    const { plan, executable } = compileOk(readOldSemantic());
    expect(executable.globalParameters).toBeUndefined();
    expect(executable.signalStores).toHaveLength(1);
    expect(executable.signalStores![0]).toMatchObject({
      name: 'v', stateId: '__signal_store__v:y', constantInit: false, init: 0,
    });

    const generated = generateC99(plan, executable);
    const source = generated.source;
    const compute = computeSection(source);
    const v = generated.header;

    // 仅 .c 声明存储结构体与静态对象；无参数时不发射 ModelParams / stdbool / stdint
    expect(generated.header).not.toContain('SignalStore');
    expect(source).toContain('typedef struct {\n  real_t v;\n} SignalStore;');
    expect(source).toContain('static SignalStore g_signal_store;');
    expect(source).not.toContain('ModelParams');
    expect(source).not.toContain('model_params');
    expect(source).not.toContain('<stdbool.h>');
    expect(source).not.toContain('<stdint.h>');

    // 存储隐藏状态从 x_d 中移除：仅剩 d:y（原 layout index 1 → 紧凑重编号 0），x_d 大小 1
    expect(v).toMatch(/real_t\s+x_d\[1\]/);
    expect(source).toContain('s->x_d[0] = 5.0; /* initialValue: d:y */');
    expect(source).not.toContain('s->x_d[1]');
    expect(source).not.toContain('__signal_store__v:y]');

    // 读先于写：源捕获旧值 → sinks 写回 → 输出读取捕获的旧值
    expect(compute).toContain('v[0] = g_signal_store.v;');
    expect(compute).toContain('v[1] = s->x_d[0];');
    expect(compute).toContain('g_signal_store.v = v[1];');
    expect(compute).toContain('out->y = v[0];');
    const readAt = compute.indexOf('v[0] = g_signal_store.v;');
    const storeSourceAt = compute.indexOf('v[1] = s->x_d[0];');
    const writeAt = compute.indexOf('g_signal_store.v = v[1];');
    const outputAt = compute.indexOf('out->y = v[0];');
    expect(readAt).toBeGreaterThanOrEqual(0);
    expect(storeSourceAt).toBeGreaterThan(readAt);
    expect(writeAt).toBeGreaterThan(storeSourceAt);
    expect(outputAt).toBeGreaterThan(writeAt);
    const ordered = classifyStatements(compute);
    expect(ordered.writeback.length).toBeGreaterThan(0);
    expect(Math.max(...ordered.slotAssign)).toBeLessThan(Math.min(...ordered.writeback));
    expect(Math.max(...ordered.writeback)).toBeLessThan(Math.min(...ordered.output));
    expect(initSection(source)).toContain('g_signal_store.v = 0.0; /* signal store: v | init */');

    // 静态不变式与顺序断言（白名单 static 通过）
    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);

    // 与解释器逐步等价：读旧值（0），拍末写入 5；下一拍读到 5
    const vectors = Array.from({ length: 5 }, () => ({}));
    const { generatedRun } = expectEquivalent(plan, executable, generated, vectors);
    expect(generatedRun.outputs.map((o) => o.y)).toEqual([0, 5, 0, 5, 0]);
    expect(generatedRun.stores.map((s) => s.v)).toEqual([5, 0, 5, 0, 5]);
  });

  it('全局参数 + 动态存储初值参数：ModelParams 类型化字面量、const.kp→model_params.kp、init 强转', () => {
    const { plan, executable } = compileOk(paramDynamicStoreSemantic());
    expect(executable.globalParameters).toMatchObject({
      x0p: { value: 4.5, type: 'float64' },
      kp: { value: 1.5, type: 'float64' },
      n: { value: 3, type: 'int32' },
      flag: { value: 1, type: 'bool' },
      single: { value: 1.5, type: 'float32' },
      small: { value: 1, type: 'uint8' },
    });
    expect(executable.signalStores![0]).toMatchObject({
      name: 'v', init: 4.5, initParamRef: 'x0p', constantInit: false,
    });

    const generated = generateC99(plan, executable);
    const source = generated.source;
    const compute = computeSection(source);

    expect(generated.header).not.toContain('ModelParams');
    expect(generated.header).not.toContain('SignalStore');
    expect(source).toContain('#include <stdbool.h>');
    expect(source).toContain('#include <stdint.h>');
    // 字段按参数名排序发射：flag, kp, n, single, small, x0p
    expect(source).toContain(
      'typedef struct {\n  bool flag;\n  double kp;\n  int32_t n;\n  float single;\n  uint8_t small;\n  double x0p;\n} ModelParams;',
    );
    expect(source).toContain('static const ModelParams model_params = {');
    expect(source).toContain('.flag = true,');
    expect(source).toContain('.kp = 1.5,');
    expect(source).toContain('.n = ((int32_t)3),');
    expect(source).toContain('.single = 1.5f,');
    expect(source).toContain('.small = ((uint8_t)1u),');
    expect(source).toContain('.x0p = 4.5,');
    expect(source).toContain('(void)model_params;');

    // 存储初值来自全局参数：init 中强转到 real_t
    expect(initSection(source)).toContain('g_signal_store.v = (real_t)model_params.x0p;');
    // Compute 中的参数常量操作数走 model_params，不内联 1.5 数值
    expect(compute).toContain('v[0] = g_signal_store.v;');
    expect(compute).toContain('model_params.kp');
    expect(compute).not.toContain('const.kp');
    expect(compute).toContain('out->y = v[2];');
    expect(source).toContain('typedef struct {\n  real_t v;\n} SignalStore;');

    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);

    const vectors = Array.from({ length: 4 }, () => ({}));
    const { generatedRun } = expectEquivalent(plan, executable, generated, vectors);
    // 初始 store=4.5, d=5, kp=1.5：
    // seq: inc = d + 1.5；store_new = inc；d_new = 读到的旧 store
    expect(generatedRun.outputs.map((o) => o.y)).toEqual([6.5, 6, 8, 7.5]);
    expect(generatedRun.stores.map((s) => s.v)).toEqual([6.5, 6, 8, 7.5]);
  });

  it('常值输入存储仅 init 写一次（参数引用）：运行期无 sink、恒为初值，初值来自 model_params', () => {
    const { plan, executable } = compileOk(constantStoreSemantic());
    const store = executable.signalStores![0]!;
    expect(store).toMatchObject({
      name: 'c', constantInit: true, init: 7.5, initParamRef: 'kconst',
    });
    expect(plan.sinks.some((sink) => sink.blockId === store.blockId)).toBe(false);

    const generated = generateC99(plan, executable);
    const source = generated.source;
    const compute = computeSection(source);
    const init = initSection(source);

    expect(source).toContain('static const ModelParams model_params = {');
    expect(source).toContain('.kconst = 7.5,');
    expect(source).toContain('.count = ((int32_t)2),');
    expect(source).toContain('typedef struct {\n  real_t c;\n} SignalStore;');
    expect(source).toContain('static SignalStore g_signal_store;');
    // 初值仅在 init 写入一次并引用参数结构体；compute 无任何存储写回
    expect(init).toContain('g_signal_store.c = (real_t)model_params.kconst;');
    expect(compute).not.toContain('g_signal_store.c =');
    expect((source.match(/g_signal_store\.c\s*=/g) ?? []).length).toBe(1);
    expect(compute).toContain('v[0] = g_signal_store.c;');
    expect(generated.header).toMatch(/real_t\s+x_d\[1\]/);
    expect(source).not.toContain('s->x_d[1]');

    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);

    const vectors = Array.from({ length: 3 }, () => ({}));
    const { generatedRun } = expectEquivalent(plan, executable, generated, vectors);
    expect(generatedRun.outputs.map((o) => o.y)).toEqual([7.5, 7.5, 7.5]);
    expect(generatedRun.stores.map((s) => s.c)).toEqual([7.5, 7.5, 7.5]);
  });

  it('多速率存储 hold：sink 按 2*T_min due 掩码写回，未到期拍保持原值；与解释器一致', () => {
    const { plan, executable } = compileOk(multiRateStoreSemantic());
    const store = executable.signalStores![0]!;
    const storeSink = plan.sinks.find((sink) => sink.blockId === store.blockId);
    expect(storeSink).toBeDefined();
    expect(storeSink!.period).toBe('2*T_min');

    const generated = generateC99(plan, executable);
    const source = generated.source;
    const compute = computeSection(source);

    // 原 layout 3 个离散状态（store/fast/slow），移除 store 后 x_d 大小 2
    expect(generated.header).toMatch(/real_t\s+x_d\[2\]/);
    expect(source).not.toContain('s->x_d[2]');
    // 存储 sink 与 slow sink 使用 2*T_min 组的 due 掩码（bit 1）
    expect(compute).toContain('g_signal_store.v = v[2];');
    expect(compute).toMatch(/if \(\(due & \(1u << 1\)\) != 0u\) \{ g_signal_store\.v = v\[2\];/);
    expect(compute).toMatch(/if \(\(due & \(1u << 1\)\) != 0u\) \{ s->x_d\[1\] = v\[0\];/);
    expect(compute).toMatch(/if \(\(due & \(1u << 0\)\) != 0u\) \{ s->x_d\[0\] = v\[3\];/);
    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
    expect(generated.invariantIssues).toEqual([]);

    const vectors = Array.from({ length: 6 }, () => ({}));
    const generatedRun = runGeneratedWithMetadata(generated, executable, vectors);
    // 生成代码语句序列 VM 轨迹：fast 回路每拍推进；存储仅在 seq 0/2/4 到期写回（源码 slow 旧值），
    // 其余拍保持原值（多速率 hold）。
    expect(generatedRun.outputs.map((o) => o.y)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(generatedRun.stores.map((item) => item.v)).toEqual([1, 1, 0, 0, 1, 1]);
    // 同一组拍下，存储的隐藏状态只被 fast 回路读取，未到期拍写入被掩码跳过
    expect(source).not.toContain('g_signal_store.v = s->');
  });
});

describe('信号变量存储 C99 生成：主机编译（若本机有 C 编译器）', () => {
  const compiler = probeCCompiler();
  if (!compiler) {
    it.skip('生成代码通过 -std=c99 -Wall -Werror 编译（SKIP：本机未探测到 C 编译器，已由静态不变式与语句序列 VM 覆盖）', () => {
      expect(true).toBe(true);
    });
  } else {
    it('参数 + 存储生成代码通过严格编译', () => {
      const { plan, executable } = compileOk(paramDynamicStoreSemantic());
      const generated = generateC99(plan, executable);
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ode-store-c99-'));
      try {
        const result = compileModelStep(generated.files, { compiler, workDir, modelName: 'model' });
        expect(result.status, result.reason).toBe('ok');
        expect(result.driver).toBeDefined();
        // 运行 CLI 驱动器：4 拍无输入
        const driverResult = spawnSync(result.driver!, [], {
          input: 'STEPS 4\n\n\n\n\n',
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        });
        expect(driverResult.status, `${driverResult.stdout}\n${driverResult.stderr}`).toBe(0);
        expect(driverResult.stdout).toContain('SEQ 0');
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  }
});

/**
 * 示例工程 examples/demo-params-signal-store.json 的正确性验证：
 *  - ModelDocument Schema 校验通过；
 *  - 编译成功且解析全局参数（defaultFloat → float64、Ts 不可调）与 Signal 存储元数据；
 *  - 运行 10 拍，观察者输出符合先读后写 / 常值一次写入 / 采样周期参数的解析预期；
 *  - 生成的 C99 含 const 参数结构体与信号变量存储结构体且通过静态不变式。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { validateModelDocument } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder } from '../../runtime/codegen/report';

const demoPath = join(process.cwd(), 'examples', 'demo-params-signal-store.json');
const document = JSON.parse(readFileSync(demoPath, 'utf8')) as ModelDocument;

describe('示例：全局参数 + Signal Write/Read', () => {
  it('Schema 校验与编译成功（无 error / warning）', () => {
    const schema = validateModelDocument(document);
    expect(schema.valid, JSON.stringify(schema.errors)).toBe(true);
    const r = compile(document.semantic, { cache: false });
    expect(r.ok, JSON.stringify(r.diagnostics)).toBe(true);
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(r.diagnostics.filter((d) => d.severity === 'warning')).toEqual([]);
  });

  it('全局参数解析：defaultFloat 取 float64、Ts 不可调、Signal 存储元数据正确', () => {
    const r = compile(document.semantic, { cache: false });
    expect(r.ok).toBe(true);
    const gp = r.executable!.globalParameters!;
    expect(gp.kp).toMatchObject({ value: 0.5, type: 'float64', tunable: false });
    expect(gp.ki).toMatchObject({ value: 1, type: 'float64', tunable: false });
    expect(gp.Ts).toMatchObject({ value: 0.02, type: 'float64', tunable: false });
    expect(r.executable!.tick.h).toBeCloseTo(0.02, 12);
    expect(r.executable!.tick.T_min).toBeCloseTo(0.02, 12);
    const stores = r.executable!.signalStores!;
    expect(stores.map((s) => s.name).sort()).toEqual(['c', 'v']);
    expect(stores.find((s) => s.name === 'v')).toMatchObject({
      dtype: 'float64', init: 0.5, constantInit: false, initParamRef: 'x0v',
    });
    expect(stores.find((s) => s.name === 'c')).toMatchObject({
      dtype: 'float64', init: 7.5, constantInit: true, initParamRef: 'k0p',
    });
  });

  it('10 拍运行：先读后写、常值变量恒为 7.5、phase 每拍 +1', () => {
    const r = compile(document.semantic, { cache: false });
    expect(r.ok).toBe(true);
    const solver = createEulerSolver(r.executable!, {
      continuousEval: createInterpreter(r.executable!.continuousPlan).eval,
      discreteEval: createInterpreter(r.executable!.discretePlan).eval,
    });
    const readSeq: number[] = [];
    const nextSeq: number[] = [];
    const cSeq: number[] = [];
    const phaseSeq: number[] = [];
    for (let n = 0; n < 10; n += 1) {
      const step = solver.step();
      readSeq.push(step.probes.obs_read as number);
      nextSeq.push(step.probes.obs_next as number);
      cSeq.push(step.probes.obs_c as number);
      phaseSeq.push(step.probes.obs_phase as number);
    }
    const expectedRead = [0.5, 1.25, 1.625, 1.8125, 1.90625, 1.953125, 1.9765625, 1.98828125, 1.994140625, 1.9970703125];
    const expectedNext = [1.25, 1.625, 1.8125, 1.90625, 1.953125, 1.9765625, 1.98828125, 1.994140625, 1.9970703125, 1.99853515625];
    expect(readSeq).toEqual(expectedRead);
    expect(nextSeq).toEqual(expectedNext);
    // 同一拍读取值恒等于上一拍写入值（先读后写）
    expect(readSeq.slice(1)).toEqual(nextSeq.slice(0, -1));
    expect(cSeq).toEqual(new Array(10).fill(7.5));
    expect(phaseSeq).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('生成的 C99 含参数/变量结构体并通过静态不变式与顺序断言', () => {
    const r = compile(document.semantic, { cache: false });
    expect(r.ok).toBe(true);
    const generated = generateC99(r.computePlan!, r.executable!);
    expect(generated.source).toContain('static const ModelParams model_params');
    expect(generated.source).toContain('static SignalStore g_signal_store;');
    expect(generated.source).toContain('model_params.kp');
    expect(generated.source).toContain('g_signal_store.v');
    expect(checkC99Invariants(generated.code)).toEqual([]);
    expect(checkCodegenOrder(generated.code)).toEqual([]);
  });
});

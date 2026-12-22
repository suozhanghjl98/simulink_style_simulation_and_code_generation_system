/**
 * T26 第 5 组：真实 compile 产物 → generateC99(discretePlan, executable)
 * → checkC99Invariants / checkCodegenOrder / 静态数组 / 无连续侧积分器与探针。
 * 本机无 C 编译器，只做静态不变式检查，不尝试实编译。
 */
import { describe, expect, it } from 'vitest';
import { compile } from '../../packages/compiler/src/index';
import { generateC99 } from '../../runtime/codegen/c99';
import { checkC99Invariants, checkCodegenOrder, classifyStatements } from '../../runtime/codegen/report';
import { getFunctionSpec } from '../../packages/blockspecs/src/index';
import { baseSemantic, mixedSemantic, ringSemantic } from './models';

function compiled(semantic: Parameters<typeof compile>[0]) {
  const result = compile(semantic, { cache: false });
  expect(result.ok).toBe(true);
  return { plan: result.computePlan!, executable: result.executable! };
}

describe('T26-G5 C99 代码生成链路', () => {
  it('G5.1 环形 1/z 离散分区生成代码通过不变式/顺序检查，静态数组 = plan.slots', () => {
    const { plan, executable } = compiled(ringSemantic());
    const gen = generateC99(plan, executable);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
    expect(gen.invariantIssues).toEqual([]);
    expect(gen.code).toContain(`real_t v[${plan.slots}];`);
    expect(gen.report.staticArraySize).toBe(plan.slots);
    for (const match of gen.code.matchAll(/\bv\[(\d+)\]\s*=/g)) {
      expect(Number(match[1])).toBeLessThan(plan.slots);
    }
    // 与 checkCodegenOrder 同口径：只看唯一的线性语句序列 model_compute，排除 model_init 初值写入
    const computeBody = gen.source.slice(
      gen.source.indexOf('static void model_compute'),
      gen.source.indexOf('void model_init(ModelState'),
    );
    const ordered = classifyStatements(computeBody);
    expect(Math.max(...ordered.slotAssign)).toBeLessThan(Math.min(...ordered.writeback));
    expect(Math.max(...ordered.writeback)).toBeLessThan(Math.min(...ordered.output));
    // 生成代码不含连续侧积分器 / 探针 / Scope
    expect(gen.code).not.toMatch(/\bx_c\b|integrator-state|PROBE|Scope|read_probe/);
  });

  it('G5.2 混合模型离散分区不含连续侧积分器源（C3 反向闭包）', () => {
    const { plan } = compiled(mixedSemantic());
    expect(plan.sources.filter((s) => s.kind === 'integrator-state')).toEqual([]);
  });

  it('G5.3 generateC99(混合离散分区, executable) 不抛异常且通过静态检查', () => {
    const { plan, executable } = compiled(mixedSemantic());
    const gen = generateC99(plan, executable);
    expect(checkC99Invariants(gen.code)).toEqual([]);
    expect(checkCodegenOrder(gen.code)).toEqual([]);
  });

  it('G5.4 Compute 函数体模型的 plan.nodes.op 均为 FunctionSpec.id', () => {
    const { plan } = compiled(baseSemantic());
    const unknown = plan.nodes.filter((n) => getFunctionSpec(n.op) === undefined).map((n) => n.op);
    expect(unknown).toEqual([]);
  });

  it('G5.5 generateC99(含 Compute 函数体的离散分区) 不抛异常', () => {
    const { plan, executable } = compiled(baseSemantic());
    const gen = generateC99(plan, executable);
    expect(gen.code).toContain(`real_t v[${plan.slots}];`);
  });

  it('G5.6 连续分区不含离散侧 1/z 源与 unitdelay 写回（分区隔离）', () => {
    const { executable } = compiled(ringSemantic());
    expect(executable.continuousPlan.sources.filter((s) => s.kind === 'unitdelay-state')).toEqual([]);
    expect(executable.continuousPlan.sinks).toEqual([]);
  });
});

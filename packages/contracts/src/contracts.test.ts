import { describe, expect, expectTypeOf, it } from 'vitest';
import * as contracts from './index';
import {
  BLOCK_TYPES,
  COMPILER_VERSION,
  DIAGNOSTIC_CODES,
  DIAGNOSTIC_SEVERITY,
  PIPELINE_STAGES,
  SEMANTIC_HASH_ALGORITHM,
  SOLVER_RPC_METHODS,
  compilerCacheKey,
  gcd,
  isDue,
  requiredFields,
  schemaVersion,
} from './index';
import type { CompilerPipeline, SolverRuntime, ComputePlan } from './index';

describe('冻结常量与导出完备性', () => {
  it('六个诊断码与阻断/警告分级', () => {
    expect(Object.values(DIAGNOSTIC_CODES)).toEqual([
      'E_LOOP_NO_STATE', 'E_DISCRETE_SRC', 'E_GOTO_TAG',
      'E_COMPUTE_STATE', 'E_RATE', 'W_DYNAMIC_FLOW',
    ]);
    for (const code of Object.values(DIAGNOSTIC_CODES)) {
      expect(DIAGNOSTIC_SEVERITY[code]).toBe(code.startsWith('W_') ? 'warning' : 'error');
    }
    for (const code of Object.values(contracts.EXTENDED_DIAGNOSTIC_CODES)) {
      expect(DIAGNOSTIC_SEVERITY[code]).toBe(
        code.startsWith('I_') ? 'info' : code.startsWith('W_') ? 'warning' : 'error',
      );
    }
    expect(contracts.ERROR_CODES).not.toContain('I_FROM_NO_GOTO');
    expect(contracts.WARNING_CODES).not.toContain('I_FROM_NO_GOTO');
    expect(contracts.WARNING_CODES).not.toContain('I_PARAM_SHADOWED');
  });

  it('版本与哈希算法常量冻结', () => {
    expect(schemaVersion).toBe('0.2');
    expect(COMPILER_VERSION).toBe('1.0.0-stage1');
    expect(SEMANTIC_HASH_ALGORITHM).toBe('sha256');
    expect(compilerCacheKey('abc')).toBe(`abc:${COMPILER_VERSION}`);
  });

  it('I2 块类型封闭、八阶段、SolverRuntime 九方法', () => {
    expect(BLOCK_TYPES).toEqual([
      'Integrator', 'ZOH', 'UnitDelay', 'Compute', 'Constant', 'Goto', 'From', 'Observer',
      'SignalWrite', 'SignalRead',
      'Subsystem', 'Inport', 'Outport', 'TypeSpec', 'Convert',
    ]);
    expect(PIPELINE_STAGES).toEqual([
      'validate', 'flatten', 'elaborateBody', 'inferRates',
      'buildGraph', 'optimize', 'makePlan', 'compile',
    ]);
    expect(SOLVER_RPC_METHODS).toEqual([
      'create', 'init', 'advance', 'set_param', 'read_probe',
      'pause', 'resume', 'stop', 'close',
    ]);
  });

  it('gcd 与到期判定纯函数', () => {
    expect(gcd(12, 18)).toBe(6);
    expect(gcd(0, 5)).toBe(5);
    expect(isDue(20, 10)).toBe(true);
    expect(isDue(21, 10)).toBe(false);
    expect(isDue(3, 0)).toBe(false);
  });

  it('统一入口导出全部工具与 Schema', () => {
    for (const name of [
      'semanticHash', 'normalizeSemantic', 'sha256Hex', 'canonicalJson',
      'createValidator', 'validateModelDocument', 'SCHEMAS', 'makeDiagnostic',
    ]) {
      expect(contracts).toHaveProperty(name);
    }
    expect(Object.keys(contracts.SCHEMAS)).toEqual([
      'ModelDocument', 'ComputePlan', 'ExecutablePlan', 'Frame',
    ]);
    expect(requiredFields('Frame')).toContain('signals');
  });

  it('关键接口形状（类型级，tsc strict 校验）', () => {
    expectTypeOf<CompilerPipeline['validate']>().toBeFunction();
    expectTypeOf<CompilerPipeline['compile']>().toBeFunction();
    expectTypeOf<SolverRuntime['advance']>().toBeFunction();
    expectTypeOf<SolverRuntime['set_param']>().toBeFunction();
    expectTypeOf<ComputePlan['slots']>().toEqualTypeOf<number>();
    expectTypeOf<ComputePlan['sinks'][number]['kind']>().toEqualTypeOf<'unitdelay'>();
  });
});

import { describe, expect, it } from 'vitest';
import type { BlockSpec, CompilerRegistry, FunctionSpec } from '@ode/contracts';
import { BLOCK_SPEC_IDS, BLOCK_SPEC_LIST, INTEGRATOR_SPEC } from './blocks';
import { FUNCTION_SPEC_IDS, FUNCTION_SPEC_LIST, FUNCTION_SPECS } from './functions';
import {
  assertRegistryIntegrity,
  blockRegistry,
  checkBlockRegistry,
  checkFunctionRegistry,
  checkRegistryIntegrity,
  compilerRegistry,
  createBlockRegistry,
  createFunctionRegistry,
  defaultCompilerRegistry,
  functionRegistry,
  getBlockSpec,
  getCompilerRegistry,
  getFunctionSpec,
  hasBlockSpec,
  hasFunctionSpec,
  listBlockSpecs,
  listFunctionSpecs,
} from './registry';
import { applyCodegenTemplate, validateBlockParams } from './index';

function cloneFunction(id: string, patch: Partial<FunctionSpec>): FunctionSpec {
  return { ...FUNCTION_SPECS[id], ...patch } as FunctionSpec;
}

describe('注册表查询 API', () => {
  it('get / has / list 对全部块生效，未知 ID 返回 undefined', () => {
    for (const id of BLOCK_SPEC_IDS) {
      expect(blockRegistry.has(id)).toBe(true);
      expect(hasBlockSpec(id)).toBe(true);
      expect(getBlockSpec(id)?.id).toBe(id);
      expect(blockRegistry.specs[id]).toBe(getBlockSpec(id));
    }
    expect(getBlockSpec('NotABlock')).toBeUndefined();
    expect(hasBlockSpec('NotABlock')).toBe(false);
    expect(listBlockSpecs()).toHaveLength(10);
    expect(listBlockSpecs().map((s) => s.id)).toEqual([...BLOCK_SPEC_IDS]);
  });

  it('get / has / list 对算子生效，未知算子返回 undefined', () => {
    for (const id of FUNCTION_SPEC_IDS) {
      expect(functionRegistry.has(id)).toBe(true);
      expect(hasFunctionSpec(id)).toBe(true);
      expect(getFunctionSpec(id)?.id).toBe(id);
      expect(functionRegistry.specs[id]).toBe(getFunctionSpec(id));
    }
    expect(getFunctionSpec('not-an-op')).toBeUndefined();
    expect(hasFunctionSpec('not-an-op')).toBe(false);
    expect(listFunctionSpecs()).toHaveLength(FUNCTION_SPEC_IDS.length);
  });

  it('工厂可创建独立注册表且为空注册表也合法', () => {
    const custom = createFunctionRegistry([FUNCTION_SPECS.add, FUNCTION_SPECS.mul]);
    expect(custom.list()).toHaveLength(2);
    expect(custom.get('mul')?.id).toBe('mul');
    expect(custom.has('sqrt')).toBe(false);
    expect(Object.isFrozen(custom)).toBe(true);
    expect(Object.isFrozen(custom.specs)).toBe(true);
    expect(Object.isFrozen(custom.list())).toBe(true);
    const empty = createBlockRegistry([]);
    expect(empty.list()).toHaveLength(0);
    expect(checkBlockRegistry(empty).ok).toBe(true);
  });
});

describe('T10 / T13 只读导入的注册表单例', () => {
  it('单例引用稳定且满足 CompilerRegistry 契约', () => {
    const registry: CompilerRegistry = getCompilerRegistry();
    expect(registry).toBe(compilerRegistry);
    expect(defaultCompilerRegistry).toBe(compilerRegistry);
    expect(registry.blocks).toBe(blockRegistry);
    expect(registry.functions).toBe(functionRegistry);
    expect(typeof registry.blocks.get).toBe('function');
    expect(typeof registry.functions.get).toBe('function');
  });

  it('注册表、索引、列表与每个 spec 的嵌套结构全部冻结', () => {
    expect(Object.isFrozen(compilerRegistry)).toBe(true);
    for (const registry of [blockRegistry, functionRegistry]) {
      expect(Object.isFrozen(registry)).toBe(true);
      expect(Object.isFrozen(registry.specs)).toBe(true);
      expect(Object.isFrozen(registry.list())).toBe(true);
    }
    for (const spec of [...BLOCK_SPEC_LIST, ...FUNCTION_SPEC_LIST]) {
      expect(Object.isFrozen(spec)).toBe(true);
    }
    expect(Object.isFrozen(INTEGRATOR_SPEC.ports)).toBe(true);
    expect(Object.isFrozen(INTEGRATOR_SPEC.params)).toBe(true);
    expect(Object.isFrozen(INTEGRATOR_SPEC.codegen)).toBe(true);
    expect(Object.isFrozen(FUNCTION_SPECS.add.signature)).toBe(true);
    expect(Object.isFrozen(FUNCTION_SPECS.add.numericRules)).toBe(true);
  });

  it('从单例取到的算子可直接 eval 与生成代码（T10/T13 消费路径）', () => {
    const spec = getFunctionSpec('add');
    expect(spec?.eval(2, 3)).toBe(5);
    expect(applyCodegenTemplate(spec!, ['v[0]', 'v[1]'])).toBe('((v[0]) + (v[1]))');
    expect(validateBlockParams(getBlockSpec('ZOH')!, { ts: 'default' }).valid).toBe(true);
  });
});

describe('完整性自检', () => {
  it('装配后的默认注册表完全合法', () => {
    const report = checkRegistryIntegrity(compilerRegistry);
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
    expect(checkBlockRegistry(blockRegistry).ok).toBe(true);
    expect(checkFunctionRegistry(functionRegistry).ok).toBe(true);
    expect(() => assertRegistryIntegrity(compilerRegistry)).not.toThrow();
  });

  it('检出 FunctionSpec 重复 ID', () => {
    const duplicated = createFunctionRegistry([
      FUNCTION_SPECS.add,
      cloneFunction('add', { id: 'add' }),
    ]);
    const report = checkFunctionRegistry(duplicated);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.kind === 'duplicate-id' && i.id === 'add')).toBe(true);
  });

  it('检出 BlockSpec 重复 ID', () => {
    const duplicated = createBlockRegistry([INTEGRATOR_SPEC, { ...INTEGRATOR_SPEC }]);
    const report = checkBlockRegistry(duplicated);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.kind === 'duplicate-id' && i.id === 'Integrator')).toBe(true);
  });

  it('检出签名 arity 与模板占位符个数不一致', () => {
    const badArity = createFunctionRegistry([
      cloneFunction('add', { signature: { ...FUNCTION_SPECS.add.signature, arity: 3 } }),
    ]);
    const arityReport = checkFunctionRegistry(badArity);
    expect(arityReport.issues.some((i) => i.kind === 'arity-mismatch')).toBe(true);
    expect(arityReport.issues.some((i) => i.kind === 'template-placeholder')).toBe(true);

    const badTemplate = createFunctionRegistry([
      cloneFunction('add', { codegenTemplate: '(({0}) + ({1}) + ({2}))' }),
    ]);
    const templateReport = checkFunctionRegistry(badTemplate);
    expect(templateReport.ok).toBe(false);
    expect(templateReport.issues.some((i) => i.kind === 'template-placeholder')).toBe(true);
  });

  it('检出 BlockSpec 中的几何/颜色字段（I1）', () => {
    const withColor = Object.assign({}, INTEGRATOR_SPEC, { color: 'red' }) as BlockSpec;
    const withGeometry = Object.assign({}, INTEGRATOR_SPEC, { x: 10, y: 20 }) as BlockSpec;
    const report = checkBlockRegistry(createBlockRegistry([withColor, withGeometry]));
    expect(report.ok).toBe(false);
    const geometryIssues = report.issues.filter((i) => i.kind === 'geometry-color-field');
    expect(geometryIssues.some((i) => i.message.includes('/color'))).toBe(true);
    expect(geometryIssues.some((i) => i.message.includes('/x'))).toBe(true);
  });

  it('检出 specs 映射与 list() 不一致及 get()/has() 说谎', () => {
    const spec = FUNCTION_SPECS.add;
    const lying = {
      specs: { add: spec },
      get: (id: string) => (id === 'add' ? undefined : undefined),
      has: () => false,
      list: () => [spec],
    };
    expect(checkFunctionRegistry(lying).issues.some((i) => i.kind === 'spec-map-mismatch')).toBe(true);
    const extraKey = {
      specs: { add: spec, ghost: spec },
      get: (id: string) => (id === 'add' || id === 'ghost' ? spec : undefined),
      has: () => true,
      list: () => [spec],
    };
    const report = checkFunctionRegistry(extraKey);
    expect(report.issues.some((i) => i.kind === 'spec-map-mismatch')).toBe(true);
    expect(report.issues.some((i) => i.kind === 'id-mismatch')).toBe(true);
  });

  it('assertRegistryIntegrity 对坏注册表抛出可读问题列表', () => {
    const bad: CompilerRegistry = {
      blocks: blockRegistry,
      functions: createFunctionRegistry([
        FUNCTION_SPECS.add,
        cloneFunction('add', { codegenTemplate: '{0}' }),
      ]),
    };
    expect(() => assertRegistryIntegrity(bad)).toThrow(/Registry integrity failed/);
    expect(checkRegistryIntegrity(bad).ok).toBe(false);
  });
});

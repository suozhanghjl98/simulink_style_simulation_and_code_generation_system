/**
 * T24 端到端集成共享接线层（非测试文件，不产生用例 ID）。
 *
 * 纪律：全部使用真实实现——T23 夹具、T09 compile、T10 createInterpreter、
 * T11 createEulerSolver、T12 createFrameBuffer、T13 generateC99、T15 equivalence、
 * T14 SolverRuntimeCore、T18 store、T17 EditorAdapter、T21 ScopeController。
 * 这里只做"接线"与只读夹具加载，不构造任何冒充集成的 mock 实现。
 *
 * 接线口径（编排层裁决）：
 *  - ZOH/UnitDelay 周期字段是 params.ts（正数或 'default'），不是 samplePeriod；
 *  - fixture.registry==='alias-extended' 时注入含 Goto/From alias BlockSpec 的扩展注册表；
 *  - goldenApplicable=false 且 golden='<pending>' 的被拒用例只校验诊断码，不校验哈希。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type {
  BlockSpec,
  CompilationResult,
  CompilerRegistry,
  ComputePlan,
  ExecutablePlan,
  ModelDocument,
  Semantic,
} from '@ode/contracts';
import { compilerRegistry, createBlockRegistry } from '../../packages/blockspecs/src/index';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver, type EulerSolver } from '../../runtime/solver/euler';

export interface FixtureGolden {
  semanticHash: string;
  computePlanHash: string;
  executablePlanHash: string;
  compilerVersion: string;
  acceptanceIds: string[];
}

export interface Fixture {
  caseId: string;
  description?: string;
  document: ModelDocument;
  expectedDiagnostics: string[];
  expectedWarnings?: string[];
  registry?: 'alias-extended';
  goldenApplicable: boolean;
  golden: FixtureGolden;
}

export const FIXTURE_DIR = fileURLToPath(
  new URL('../../packages/contracts/fixtures/', import.meta.url),
);

function aliasSpec(id: string, inPort: string, outPort: string): BlockSpec {
  return {
    id,
    kind: 'alias',
    ports: [
      { name: inPort, direction: 'in', type: 'real' },
      { name: outPort, direction: 'out', type: 'real' },
    ],
    params: {
      type: 'object',
      properties: { tag: { type: 'string', minLength: 1 } },
      required: ['tag'],
      additionalProperties: false,
    },
    isStateElement: false,
    stateCount: 0,
    codegen: { enabled: false },
  };
}

/** 与 T23 夹具一致的扩展注册表（四类块 + 两个连接别名规格） */
export const aliasRegistry: CompilerRegistry = {
  blocks: createBlockRegistry([
    ...compilerRegistry.blocks.list(),
    aliasSpec('Goto', 'u', 'y'),
    aliasSpec('From', 'y', 'y'),
  ]),
  functions: compilerRegistry.functions,
};

export function loadFixtures(): Fixture[] {
  return readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8')) as Fixture);
}

export const FIXTURES: readonly Fixture[] = loadFixtures();

export function fixture(caseId: string): Fixture {
  const found = FIXTURES.find((item) => item.caseId === caseId);
  if (!found) throw new Error(`T24: 找不到夹具 ${caseId}`);
  return found;
}

export const registryOf = (f: Fixture): CompilerRegistry =>
  f.registry === 'alias-extended' ? aliasRegistry : compilerRegistry;

/** 真实十步流水线编译（禁用缓存，保证每次都是从 semantic 出发的完整链路） */
export function compileFixture(f: Fixture): CompilationResult {
  return compile(f.document.semantic as Semantic, { cache: false, registry: registryOf(f) });
}

export interface Compiled {
  result: CompilationResult;
  computePlan: ComputePlan;
  executable: ExecutablePlan;
}

/** 断言编译成功并给出强类型产物 */
export function compiled(f: Fixture): Compiled {
  const result = compileFixture(f);
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  if (!result.ok || !result.computePlan || !result.executable) {
    throw new Error(`T24: ${f.caseId} 编译失败 ${JSON.stringify(errors)}`);
  }
  return { result, computePlan: result.computePlan, executable: result.executable };
}

/** 编译一份派生 semantic（用于改 h / 扰动 view / 自建模型的回归） */
export function compileSemantic(semantic: Semantic, f?: Fixture): CompilationResult {
  return compile(semantic, { cache: false, registry: f ? registryOf(f) : compilerRegistry });
}

export function compiledSemantic(semantic: Semantic, f?: Fixture): Compiled {
  const result = compileSemantic(semantic, f);
  if (!result.ok || !result.computePlan || !result.executable) {
    throw new Error(`T24: ${f?.caseId ?? 'derived'} 派生编译失败 ${JSON.stringify(result.diagnostics)}`);
  }
  return { result, computePlan: result.computePlan, executable: result.executable };
}

/** 派生一份只改 solver.h 的语义（不改结构、不改视图） */
export function withStep(f: Fixture, h: number): Compiled {
  const base = f.document.semantic as Semantic;
  const semantic: Semantic = {
    ...base,
    config: { ...base.config, solver: { ...base.config.solver, h } },
  };
  return compiledSemantic(semantic, f);
}

/** T10 解释器求值器直接注入 T11 Euler 求解器（真实实现交叉接线） */
export function solverOf(c: Compiled): EulerSolver {
  return createEulerSolver(c.executable, {
    continuousEval: createInterpreter(c.executable.continuousPlan).eval,
    discreteEval: createInterpreter(c.executable.discretePlan).eval,
  });
}

/** IEEE-754 binary64 位型字符串，用于"逐位一致"断言（区分 ±0 与 NaN 位型） */
export function bits(values: readonly number[]): string {
  return Buffer.from(new Float64Array(values).buffer).toString('hex');
}

/** 稳定测试 ID 清单；acceptance-map.md 以此为准 */
export const ACCEPTANCE_IDS = Object.freeze({
  A01: 'T24-A01',
  A02: 'T24-A02',
  A03: 'T24-A03',
  A04: 'T24-A04',
  A05: 'T24-A05',
  A06: 'T24-A06',
  A07: 'T24-A07',
  A08: 'T24-A08',
  A09: 'T24-A09',
  A10: 'T24-A10',
});

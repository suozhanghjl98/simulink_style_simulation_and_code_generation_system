/** 多输入多输出 Compute：端口派生 → 编译 → 解释执行 → C99 生成 */
import { describe, expect, it } from 'vitest';
import type { Semantic } from '@ode/contracts';
import { computePortsFromBody, portsForBlock, blockRegistry } from '../../packages/blockspecs/src/index';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { generateC99 } from '../../runtime/codegen/c99';

const MULTI_BODY = [
  'def split(u, v):',
  '    s = add(u, v)',
  '    d = sub(u, v)',
  '    return s, d',
].join('\n');

function multiSemantic(): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 1 } },
      { id: 'd2', type: 'UnitDelay', params: { ts: 'default', x0: 2 } },
      { id: 'c1', type: 'Compute', params: { body: MULTI_BODY } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'd2', port: 'y' }, to: { block: 'c1', port: 'v' } },
      { id: 'l2', from: { block: 'c1', port: 's' }, to: { block: 'd1', port: 'u' } },
      { id: 'l3', from: { block: 'c1', port: 'd' }, to: { block: 'd2', port: 'u' } },
    ],
    boundaries: {
      inputs: [],
      constants: {},
      outputs: [{ name: 's' }, { name: 'd' }],
    },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    outputs: [{ name: 's' }, { name: 'd' }],
  };
}

describe('Compute 多输入多输出（Python 函数定义）', () => {
  it('端口派生：def 参数为输入，标识符 return 为输出', () => {
    expect(computePortsFromBody(MULTI_BODY)).toEqual({
      inputs: ['u', 'v'],
      outputs: ['s', 'd'],
    });
    const spec = blockRegistry.get('Compute')!;
    expect(portsForBlock(spec, { body: MULTI_BODY }).map((p) => `${p.direction}:${p.name}`)).toEqual([
      'in:u', 'in:v', 'out:s', 'out:d',
    ]);
  });

  it('编译、解释执行与 C99 生成均保留两路独立输出', () => {
    const semantic = multiSemantic();
    const result = compile(semantic, { cache: false });
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const plan = result.computePlan!;
    expect(plan.nodes.map((n) => n.op)).toEqual(expect.arrayContaining(['add', 'sub']));
    const interp = createInterpreter(plan);
    const t0 = interp.step({ continuous: [], discrete: [1, 2], zoh: [] }, 0, {});
    expect(t0.outputs).toMatchObject({ s: 3, d: -1 });
    expect(t0.slots).toBeDefined();
    const t1 = interp.step(t0.state, 0.01, {});
    expect(t1.outputs).toMatchObject({ s: 2, d: 4 });

    const gen = generateC99(plan, result.executable);
    expect(gen.code).toContain('out->s');
    expect(gen.code).toContain('out->d');
  });
});

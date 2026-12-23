/**
 * T26 自建 semantic 模型（不依赖 T23 夹具、不 import 同批并行实现）。
 *
 * 只读依赖：@ode/contracts 类型与冻结值、packages/blockspecs 注册表工厂，
 * 以及 T09 的 compile / T03 flatten 真实实现（后者仅在各用例中调用）。
 *
 * 周期键说明：
 *  - 编排层裁决为 params.samplePeriod（正数或 "default"），用例 T26-G1.3 直接用它验证；
 *  - 其余需要继续串真实链路的用例使用 BlockSpec.params 实际允许的 params.ts，
 *    这样才不会因同一问题在第一步就阻断所有后续断言。
 */
import type {
  BlockSpec,
  CompilerRegistry,
  ModelDocument,
  Semantic,
} from '@ode/contracts';
import {
  BLOCK_SPEC_LIST,
  createBlockRegistry,
  functionRegistry,
} from '../../packages/blockspecs/src/index';

/** Compute 函数体 + 1 个 1/z 的反馈闭环（T09 同型但完全自建） */
export function baseSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: {
          body: 'let t = add(u, const.k); let y = mul(t, 2); return y;',
          inputs: ['u'],
          outputs: ['y'],
        },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: {
      inputs: [{ name: 'ref', type: 'real', default: 1, tunable: true }],
      constants: { k: 2 },
      outputs: [{ name: 'y' }],
    },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 },
      probes: [{ id: 'p1', signal: 'l1', name: 'feedback' }],
    },
    outputs: [{ name: 'y' }],
  };
}

/** 3 个 1/z 组成的环：每拍只移一位、3 拍回起点 */
export function ringSemantic(): Semantic {
  return {
    blocks: [
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 1 } },
      { id: 'd2', type: 'UnitDelay', params: { ts: 'default', x0: 2 } },
      { id: 'd3', type: 'UnitDelay', params: { ts: 'default', x0: 3 } },
    ],
    lines: [
      { id: 'a0', from: { block: 'd1', port: 'y' }, to: { block: 'd2', port: 'u' } },
      { id: 'a1', from: { block: 'd2', port: 'y' }, to: { block: 'd3', port: 'u' } },
      { id: 'a2', from: { block: 'd3', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01 },
      probes: [{ id: 'p', signal: 'a2', name: 'p' }],
    },
    outputs: [{ name: 'y' }],
  };
}

/**
 * 混合闭环：1/s（i1）+ ZOH（z1）+ 2 个 1/z（d1,d2）+ 2 个 Compute（cc,c1）。
 * zohPeriod / delayPeriod 可显式给出多个速率组；默认 ZOH=T_min、1/z=2*T_min。
 */
export function mixedSemantic(options: { zohPeriod?: number; delayPeriod?: number } = {}): Semantic {
  const zohPeriod = options.zohPeriod ?? 0.01;
  const delayPeriod = options.delayPeriod ?? 0.02;
  return {
    blocks: [
      { id: 'i1', type: 'Integrator', params: { x0: 1 } },
      { id: 'z1', type: 'ZOH', params: { ts: zohPeriod } },
      { id: 'd1', type: 'UnitDelay', params: { ts: delayPeriod, x0: 3 } },
      { id: 'd2', type: 'UnitDelay', params: { ts: delayPeriod, x0: 5 } },
      {
        id: 'cc',
        type: 'Compute',
        params: { body: 'return mul(u, -0.5);', inputs: ['u'], outputs: ['y'] },
      },
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'return add(u, 1);', inputs: ['u'], outputs: ['y'] },
      },
    ],
    lines: [
      { id: 'L0', from: { block: 'i1', port: 'x' }, to: { block: 'cc', port: 'u' } },
      { id: 'L1', from: { block: 'cc', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
      { id: 'L2', from: { block: 'i1', port: 'x' }, to: { block: 'z1', port: 'u' } },
      { id: 'L3', from: { block: 'z1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'L4', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
      { id: 'L5', from: { block: 'd1', port: 'y' }, to: { block: 'd2', port: 'u' } },
      { id: 'L6', from: { block: 'd2', port: 'y' }, to: { block: 'c1', port: 'u' }, signal: 'feedback' },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01, stop: 0.3 },
      probes: [{ id: 'p1', signal: 'feedback', name: 'feedback' }],
    },
    outputs: [{ name: 'y' }],
  };
}

/** 等价直接连线模型（Goto/From 对照） */
export function directSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'return add(u, 1);', inputs: ['u'], outputs: ['y'] },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    outputs: [{ name: 'y' }],
  };
}

/** 唯一 Goto + 单个 From，tag = 'T'；From 的输出重连到 Goto 输入源 */
export function gotoFromSemantic(): Semantic {
  return {
    blocks: [
      {
        id: 'c1',
        type: 'Compute',
        params: { body: 'return add(u, 1);', inputs: ['u'], outputs: ['y'] },
      },
      { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5 } },
      { id: 'G1', type: 'Goto', params: { tag: 'T' } },
      { id: 'F1', type: 'From', params: { tag: 'T' } },
    ],
    lines: [
      { id: 'l0', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'u' } },
      { id: 'g0', from: { block: 'c1', port: 'y' }, to: { block: 'G1', port: 'u' } },
      { id: 'g1', from: { block: 'F1', port: 'y' }, to: { block: 'd1', port: 'u' } },
    ],
    boundaries: { inputs: [], constants: {}, outputs: [{ name: 'y' }] },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
    outputs: [{ name: 'y' }],
  };
}

/** 编排层裁决口径：ZOH/UnitDelay 周期写在 params.samplePeriod */
export function samplePeriodSemantic(): Semantic {
  const s = directSemantic();
  s.blocks[1].params = { samplePeriod: 'default', x0: 0.5 };
  return s;
}

/** view 差异 / 删除 view 用的最小 ModelDocument 外壳 */
export function document(semantic: Semantic, view?: ModelDocument['view']): ModelDocument {
  const doc: ModelDocument = { schemaVersion: '0.2', id: 'mdl_t26', name: 't26', semantic };
  if (view !== undefined) doc.view = view;
  return doc;
}

/**
 * Goto/From 的 BlockSpec 缺失是 T26 的一个接线问题；为了仍能验证 flatten 之后的
 * 等价性，这里用真实 createBlockRegistry 组装扩展注册表（不是 mock 实现）。
 */
const ALIAS_PARAMS: BlockSpec['params'] = {
  type: 'object',
  properties: {
    tag: { type: 'string', minLength: 1 },
    type: { type: 'string' },
    dimension: { type: 'number' },
  },
  required: ['tag'],
};
const GOTO_SPEC: BlockSpec = {
  id: 'Goto',
  kind: 'alias',
  ports: [{ name: 'u', direction: 'in', type: 'real' }],
  params: ALIAS_PARAMS,
  isStateElement: false,
  stateCount: 0,
  codegen: { enabled: false, role: 'alias' },
};
const FROM_SPEC: BlockSpec = {
  id: 'From',
  kind: 'alias',
  ports: [{ name: 'y', direction: 'out', type: 'real' }],
  params: ALIAS_PARAMS,
  isStateElement: false,
  stateCount: 0,
  codegen: { enabled: false, role: 'alias' },
};

export const extendedRegistry: CompilerRegistry = Object.freeze({
  blocks: createBlockRegistry([...BLOCK_SPEC_LIST, GOTO_SPEC, FROM_SPEC]),
  functions: functionRegistry,
});

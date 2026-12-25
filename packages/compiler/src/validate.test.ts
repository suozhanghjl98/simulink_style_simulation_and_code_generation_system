import { describe, expect, it } from 'vitest';
import type { BlockRegistry, BlockSpec, Diagnostic, Semantic } from '@ode/contracts';
// 冻结契约值侧走相对路径（vitest 未注册 tsconfig paths 别名），类型走别名
import { COMPILER_VERSION, schemaVersion } from '../../contracts/src/constants';
import {
  normalizeSemantic as contractsNormalize,
  semanticHash as contractsHash,
} from '../../contracts/src/semanticHash';
import { normalizeSemantic, validate } from './validate';
import { semanticCacheKey, semanticHash } from './semanticHash';

/* ----------------------- 自建 mock 注册表（不依赖 T01） ---------------------- */

const SPECS: Record<string, BlockSpec> = {
  Integrator: {
    id: 'Integrator',
    kind: 'state',
    ports: [
      { name: 'dx', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: {
      type: 'object',
      required: ['x0'],
      properties: { x0: { type: 'number', minimum: -1e6, maximum: 1e6 } },
      additionalProperties: false,
    },
    isStateElement: true,
    codegen: { enabled: false },
  },
  Compute: {
    id: 'Compute',
    kind: 'compute',
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: {
      type: 'object',
      properties: {
        expr: { type: 'string' },
        gain: { type: 'number', minimum: -10, maximum: 10 },
      },
      additionalProperties: false,
    },
    isStateElement: false,
    codegen: { enabled: true },
  },
  ZOH: {
    id: 'ZOH',
    kind: 'state',
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: { type: 'object', properties: { samplePeriod: { type: 'string' } }, additionalProperties: false },
    isStateElement: true,
    codegen: { enabled: true },
  },
  UnitDelay: {
    id: 'UnitDelay',
    kind: 'state',
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
    params: { type: 'object', properties: { samplePeriod: { type: 'string' } }, additionalProperties: false },
    isStateElement: true,
    codegen: { enabled: true },
  },
  Goto: {
    id: 'Goto',
    kind: 'alias',
    ports: [{ name: 'u', direction: 'in', type: 'real' }],
    params: { type: 'object', required: ['tag'], properties: { tag: { type: 'string' } }, additionalProperties: false },
    isStateElement: false,
    codegen: { enabled: false },
  },
  From: {
    id: 'From',
    kind: 'alias',
    ports: [{ name: 'y', direction: 'out', type: 'real' }],
    params: { type: 'object', required: ['tag'], properties: { tag: { type: 'string' } }, additionalProperties: false },
    isStateElement: false,
    codegen: { enabled: false },
  },
};

const mockRegistry: BlockRegistry = {
  specs: SPECS,
  get: (id: string) => SPECS[id],
  has: (id: string) => Object.prototype.hasOwnProperty.call(SPECS, id),
  list: () => Object.values(SPECS),
};

/* ------------------------------- 基准夹具 -------------------------------- */

const blocks = [
  { id: 'b1', type: 'Integrator', params: { x0: 0 } },
  { id: 'b2', type: 'Compute', params: { expr: '-a*x', gain: 1 } },
];
const lines = [
  { id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'u' } },
  { id: 'l2', from: { block: 'b2', port: 'y' }, to: { block: 'b1', port: 'dx' } },
];
const boundaries = {
  inputs: [{ name: 'u', type: 'real' }],
  constants: { a: 0.5 },
  outputs: [{ name: 'y' }],
};
const config = {
  solver: { type: 'fixed-step-euler', h: 0.001 },
  probes: [{ signal: 'l1', name: 'x0' }],
};

const baseSemantic = { blocks, lines, boundaries, config } as unknown as Semantic;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 便于构造变体的可变视图 */
function mutable(): Record<string, any> {
  return clone(baseSemantic) as unknown as Record<string, any>;
}

function findCode(diagnostics: Diagnostic[], code: string): Diagnostic | undefined {
  return diagnostics.find((d) => d.code === code);
}

/* -------------------------- 诊断码与 path 定位 --------------------------- */

describe('validate：四类非法输入的诊断码与 path 定位', () => {
  it('合法模型 ok=true；旧隐藏常量表给弃用警告并给出规范化结果', () => {
    const result = validate(baseSemantic, mockRegistry);
    expect(result.ok).toBe(true);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['W_DEPRECATED_BOUNDARY_CONSTANTS']);
    expect(result.diagnostics[0]?.severity).toBe('warning');
    expect(result.normalized?.blockOrder).toEqual(['b1', 'b2']);
    expect(result.normalized?.lineOrder).toEqual(['l1', 'l2']);
    const clean = mutable();
    clean.boundaries.constants = {};
    const cleanResult = validate(clean as Semantic, mockRegistry);
    expect(cleanResult.ok).toBe(true);
    expect(cleanResult.diagnostics).toEqual([]);
  });

  it('非法块类型 → E_BLOCK_TYPE，path=/semantic/blocks/1/type 且带 origin', () => {
    const s = mutable();
    s.blocks[1].type = 'Mystery';
    const result = validate(s as Semantic, mockRegistry);
    const d = findCode(result.diagnostics, 'E_BLOCK_TYPE');
    expect(result.ok).toBe(false);
    expect(d?.path).toBe('/semantic/blocks/1/type');
    expect(d?.origin?.blockId).toBe('b2');
    expect(d?.severity).toBe('error');
  });

  it('悬空端口（引用不存在的块）→ E_DANGLING_PORT，path=/semantic/lines/0/from/block', () => {
    const s = mutable();
    s.lines[0].from.block = 'ghost';
    const d = findCode(validate(s as Semantic, mockRegistry).diagnostics, 'E_DANGLING_PORT');
    expect(d?.path).toBe('/semantic/lines/0/from/block');
    expect(d?.origin).toMatchObject({ lineId: 'l1', blockId: 'ghost', port: 'y' });
  });

  it('悬空端口（端口名不存在）→ E_DANGLING_PORT，path=/semantic/lines/0/to/port', () => {
    const s = mutable();
    s.lines[0].to.port = 'ghost_port';
    const d = findCode(validate(s as Semantic, mockRegistry).diagnostics, 'E_DANGLING_PORT');
    expect(d?.path).toBe('/semantic/lines/0/to/port');
    expect(d?.origin?.port).toBe('ghost_port');
  });

  it('重复 ID → E_DUPLICATE_ID，path=/semantic/blocks/2/id', () => {
    const s = mutable();
    s.blocks.push(clone(s.blocks[0]));
    const result = validate(s as Semantic, mockRegistry);
    const d = findCode(result.diagnostics, 'E_DUPLICATE_ID');
    expect(d?.path).toBe('/semantic/blocks/2/id');
    expect(d?.origin?.blockId).toBe('b1');
  });

  it('参数越界 → E_PARAM，path=/semantic/blocks/1/params/gain', () => {
    const s = mutable();
    s.blocks[1].params.gain = 100;
    const result = validate(s as Semantic, mockRegistry);
    const d = findCode(result.diagnostics, 'E_PARAM');
    expect(result.ok).toBe(false);
    expect(d?.path).toBe('/semantic/blocks/1/params/gain');
    expect(d?.origin?.blockId).toBe('b2');
  });

  it('缺必填参数 / 端口方向不符分别产生 E_PARAM 与 E_DANGLING_PORT', () => {
    const s = mutable();
    delete s.blocks[0].params.x0;
    const p = findCode(validate(s as Semantic, mockRegistry).diagnostics, 'E_PARAM');
    expect(p?.path).toBe('/semantic/blocks/0/params/x0');

    const s2 = mutable();
    s2.lines[0].from.port = 'dx'; // dx 是 in 端口，不能作为 from(out)
    const d = findCode(validate(s2 as Semantic, mockRegistry).diagnostics, 'E_DANGLING_PORT');
    expect(d?.path).toBe('/semantic/lines/0/from/port');
  });

  it('Schema 违规 → E_SCHEMA 且 path 以 /semantic 开头', () => {
    const s = mutable();
    delete s.blocks[0].id;
    const d = findCode(validate(s as Semantic, mockRegistry).diagnostics, 'E_SCHEMA');
    expect(d?.path).toBe('/semantic/blocks/0/id');
    expect(d?.severity).toBe('error');
  });

  it('边界元素非法 → E_BOUNDARY / E_TYPE 且 path 可定位', () => {
    const s = mutable();
    s.config.probes[0].signal = 'missing_signal';
    s.boundaries.inputs[0].type = 'quaternion';
    const diagnostics = validate(s as Semantic, mockRegistry).diagnostics;
    expect(findCode(diagnostics, 'E_BOUNDARY')?.path).toBe('/semantic/config/probes/0/signal');
    expect(findCode(diagnostics, 'E_TYPE')?.path).toBe('/semantic/boundaries/inputs/0/type');

    const s2 = mutable();
    s2.boundaries.constants.a = 'not-a-number';
    expect(findCode(validate(s2 as Semantic, mockRegistry).diagnostics, 'E_BOUNDARY')?.path).toBe(
      '/semantic/boundaries/constants/a',
    );
  });

  it('错误阻断：ok=false 且 normalized 省略；语义诊断均含 JSON Pointer 与 origin', () => {
    const s = mutable();
    s.blocks[1].type = 'Mystery';
    s.lines[0].to.port = 'ghost_port';
    const result = validate(s as Semantic, mockRegistry);
    expect(result.ok).toBe(false);
    expect(result.normalized).toBeUndefined();
    const semanticCodes = new Set(['E_BLOCK_TYPE', 'E_DANGLING_PORT', 'E_DUPLICATE_ID', 'E_PARAM', 'E_BOUNDARY', 'E_TYPE']);
    for (const d of result.diagnostics.filter((item) => semanticCodes.has(String(item.code)))) {
      expect(d.path.startsWith('/')).toBe(true);
      expect(d.origin).toBeDefined();
    }
  });
});

/* -------------------------------- 规范化 -------------------------------- */

const reordered = {
  config: {
    probes: [{ name: 'x0', signal: 'l1' }],
    solver: { h: 0.001, type: 'fixed-step-euler' },
  },
  boundaries: {
    outputs: [{ name: 'y' }],
    constants: { a: 0.5 },
    inputs: [{ type: 'real', name: 'u' }],
  },
  lines: [
    { to: { port: 'dx', block: 'b1' }, id: 'l2', from: { port: 'y', block: 'b2' } },
    { to: { port: 'u', block: 'b2' }, id: 'l1', from: { port: 'y', block: 'b1' } },
  ],
  blocks: [
    { params: { gain: 1, expr: '-a*x' }, type: 'Compute', id: 'b2' },
    { params: { x0: 0 }, type: 'Integrator', id: 'b1' },
  ],
} as unknown as Semantic;

describe('normalizeSemantic：块 ID → 端口名 排序重建', () => {
  it('两种输入顺序结果逐字段相同，且不修改入参（纯函数）', () => {
    const snapshot = JSON.stringify(baseSemantic);
    const a = normalizeSemantic(baseSemantic);
    const b = normalizeSemantic(reordered);
    expect(a).toEqual(b);
    expect(a.blockOrder).toEqual(['b1', 'b2']);
    expect(a.lineOrder).toEqual(['l1', 'l2']);
    expect(JSON.stringify(baseSemantic)).toBe(snapshot);
  });

  it('与 T00 冻结的规范化实现同口径（合规输入）', () => {
    expect(normalizeSemantic(baseSemantic)).toEqual(contractsNormalize(baseSemantic));
    expect(normalizeSemantic(reordered)).toEqual(contractsNormalize(reordered));
  });

  it('剔除几何/颜色等无关字段', () => {
    const s = mutable();
    s.blocks[0].x = 120;
    s.blocks[0].y = 80;
    s.blocks[0].style = 'integrator-dark';
    s.blocks[0].params.color = 'red';
    s.lines[0].points = [[1, 2], [3, 4]];
    const normalized = normalizeSemantic(s as Semantic);
    const b1 = normalized.blocks[0] as unknown as Record<string, unknown>;
    expect(b1.x).toBeUndefined();
    expect(b1.y).toBeUndefined();
    expect(b1.style).toBeUndefined();
    expect((b1.params as Record<string, unknown>).color).toBeUndefined();
    expect((normalized.lines[0] as unknown as Record<string, unknown>).points).toBeUndefined();
  });
});

/* --------------------------- compiler 侧语义哈希 -------------------------- */

const viewA = {
  nodes: [
    { id: 'b1', x: 120, y: 80, w: 64, h: 48, style: 'integrator' },
    { id: 'b2', x: 280, y: 80, w: 96, h: 48, style: 'compute' },
  ],
  edges: [{ id: 'l1', points: [[184, 104], [280, 104]] }],
  annotations: [],
};
const viewB = {
  nodes: [
    { id: 'b2', x: 900, y: 640, w: 200, h: 100, style: 'compute-dark' },
    { id: 'b1', x: 10, y: 10, w: 32, h: 24, style: 'integrator-blue' },
  ],
  edges: [{ id: 'l1', points: [[0, 0], [10, 20], [900, 640]] }],
  annotations: [{ id: 'a1', text: 'note', x: 5, y: 5 }],
};

describe('semanticHash（compiler 侧，基于规范化结果）', () => {
  it('同一语义两种输入顺序哈希相同', () => {
    expect(semanticHash(baseSemantic)).toBe(semanticHash(reordered));
    expect(semanticHash(baseSemantic)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('两份不同 view 与删除整段 view 哈希相同', () => {
    const docA = { schemaVersion, id: 'mdl_01', name: 'ode', semantic: baseSemantic, view: viewA };
    const docB = { ...docA, view: viewB };
    const noView: Record<string, unknown> = { ...docA };
    delete noView.view;
    const hash = semanticHash(docA);
    expect(semanticHash(docB)).toBe(hash);
    expect(semanticHash(noView)).toBe(hash);
    expect(semanticHash(baseSemantic)).toBe(hash);
  });

  it('几何扰动与无关字段不影响哈希', () => {
    const hash = semanticHash(baseSemantic);
    for (let i = 0; i < 20; i += 1) {
      const perturbed = {
        schemaVersion,
        id: 'mdl_01',
        name: 'ode',
        semantic: baseSemantic,
        view: {
          nodes: viewA.nodes.map((n, idx) => ({ ...n, x: n.x + i * 13 + idx, y: n.y - i * 7, style: `s-${i}` })),
          edges: [{ id: 'l1', points: [[i, i + 1], [i * 3, i * 5]] }],
          annotations: [{ id: `a${i}`, text: 'x'.repeat(i), x: i, y: i }],
        },
      };
      expect(semanticHash(perturbed)).toBe(hash);
    }
    const withJunk = mutable();
    withJunk.blocks[0].x = 999;
    withJunk.blocks[0].style = 'dark';
    expect(semanticHash(withJunk)).toBe(hash);
  });

  it('语义变更必须改变哈希（防止恒等哈希）', () => {
    const s = mutable();
    s.blocks[0].params.x0 = 1;
    expect(semanticHash(s)).not.toBe(semanticHash(baseSemantic));
  });

  it('与 T00 冻结哈希对齐（合规输入，保证缓存键与 golden 口径一致）', () => {
    expect(semanticHash(baseSemantic)).toBe(contractsHash(baseSemantic));
    expect(semanticHash(reordered)).toBe(contractsHash(reordered));
  });

  it('semanticCacheKey = semanticHash + COMPILER_VERSION', () => {
    expect(semanticCacheKey(baseSemantic)).toBe(`${semanticHash(baseSemantic)}:${COMPILER_VERSION}`);
  });
});

describe('validate：使能子系统 E_ENABLE_PORT', () => {
  function makeEnabled(enable: unknown): Semantic {
    return {
      blocks: [
        { id: 'src', type: 'Compute', params: { expr: 'x' } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
      ],
      lines: [{ id: 'r_en', from: { block: 'src', port: 'y' }, to: { block: 'sub', port: 'en' } }],
      boundaries: { inputs: [{ name: 'u', type: 'real' }], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
      subsystems: {
        d1: {
          enable,
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'o1', type: 'Outport', params: { name: 'y_out', disabledOutput: 'hold', initialOutput: 0 } },
          ],
          lines: [],
        },
      },
    } as unknown as Semantic;
  }

  it('合法 enable 配置通过并保留至 normalized.subsystems', () => {
    const result = validate(makeEnabled({ portName: 'en', statesWhenEnabling: 'reset' }), mockRegistry);
    expect(result.ok).toBe(true);
    expect(result.normalized?.subsystems?.d1.enable).toEqual({ portName: 'en', statesWhenEnabling: 'reset' });
  });

  it('端口名冲突、非法策略与非法 Outport 参数报 E_ENABLE_PORT', () => {
    const conflict = validate(makeEnabled({ portName: 'in1' }), mockRegistry);
    expect(conflict.ok).toBe(false);
    expect(findCode(conflict.diagnostics, 'E_ENABLE_PORT')?.path).toBe('/semantic/subsystems/d1/enable/portName');

    const badState = validate(makeEnabled({ statesWhenEnabling: 'held' }), mockRegistry);
    expect(findCode(badState.diagnostics, 'E_ENABLE_PORT')?.path).toBe('/semantic/subsystems/d1/enable/statesWhenEnabling');

    const badInit = validate(makeEnabled({ initialOutput: Number.NaN }), mockRegistry);
    expect(findCode(badInit.diagnostics, 'E_ENABLE_PORT')?.path).toBe('/semantic/subsystems/d1/enable/initialOutput');

    const s = makeEnabled({});
    (s.subsystems!.d1.blocks[1].params as Record<string, unknown>).disabledOutput = 'invalid';
    const badOut = validate(s, mockRegistry);
    expect(findCode(badOut.diagnostics, 'E_ENABLE_PORT')?.path).toBe('/semantic/subsystems/d1/blocks/1/params/disabledOutput');
  });

  it('使能端口连线为 0 或多条时阻断编译', () => {
    const s0 = makeEnabled({});
    s0.lines = [];
    expect(findCode(validate(s0, mockRegistry).diagnostics, 'E_ENABLE_PORT')?.message).toContain('当前 0 条');

    const s2 = makeEnabled({});
    s2.lines.push({ id: 'r_en_2', from: { block: 'src', port: 'y' }, to: { block: 'sub', port: 'en' } });
    const d2 = validate(s2, mockRegistry).diagnostics;
    expect(findCode(d2, 'E_ENABLE_PORT')?.message).toContain('当前 2 条');
    // 使能端口多驱动由 E_ENABLE_PORT 专门报告，不与通用 E_MULTI_DRIVE 重复
    expect(findCode(d2, 'E_MULTI_DRIVE')).toBeUndefined();
  });
});

describe('validate：输入端口单驱动 E_MULTI_DRIVE', () => {
  const base = {
    boundaries: { inputs: [], constants: {} },
    config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
  } as const;

  it('普通块输入端口多条入线被拒绝，定位到第二条连线的 to 端点', () => {
    const semantic: Semantic = {
      ...base,
      blocks: [
        { id: 'c1', type: 'Compute', params: { expr: 'u' } },
        { id: 's1', type: 'Compute', params: { expr: 'u' } },
        { id: 's2', type: 'Compute', params: { expr: 'u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 's1', port: 'y' }, to: { block: 'c1', port: 'u' } },
        { id: 'l2', from: { block: 's2', port: 'y' }, to: { block: 'c1', port: 'u' } },
      ],
    } as unknown as Semantic;
    const result = validate(semantic, mockRegistry);
    expect(result.ok).toBe(false);
    const d = findCode(result.diagnostics, 'E_MULTI_DRIVE');
    expect(d?.path).toBe('/semantic/lines/1/to');
    expect(d?.origin).toMatchObject({ lineId: 'l2', blockId: 'c1', port: 'u' });
    expect(d?.message).toContain('2 条连线驱动');
  });

  it('子模块实例的普通输入端口同样拒绝多驱动', () => {
    const semantic: Semantic = {
      ...base,
      blocks: [
        { id: 's1', type: 'Compute', params: { expr: 'u' } },
        { id: 's2', type: 'Compute', params: { expr: 'u' } },
        { id: 'sub', type: 'Subsystem', params: { definition: 'd1' } },
      ],
      lines: [
        { id: 'l1', from: { block: 's1', port: 'y' }, to: { block: 'sub', port: 'in1' } },
        { id: 'l2', from: { block: 's2', port: 'y' }, to: { block: 'sub', port: 'in1' } },
      ],
      subsystems: {
        d1: {
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [{ id: 's0', from: { block: 'i1', port: 'y' }, to: { block: 'o1', port: 'u' } }],
        },
      },
    } as unknown as Semantic;
    const result = validate(semantic, mockRegistry);
    expect(result.ok).toBe(false);
    expect(findCode(result.diagnostics, 'E_MULTI_DRIVE')?.origin).toMatchObject({
      blockId: 'sub', port: 'in1',
    });
  });

  it('子模块定义内部的 Outport 输入端口同样拒绝多驱动', () => {
    const semantic: Semantic = {
      ...base,
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd1' } }],
      lines: [],
      subsystems: {
        d1: {
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'i2', type: 'Inport', params: { name: 'in2' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [
            { id: 's1', from: { block: 'i1', port: 'y' }, to: { block: 'o1', port: 'u' } },
            { id: 's2', from: { block: 'i2', port: 'y' }, to: { block: 'o1', port: 'u' } },
          ],
        },
      },
    } as unknown as Semantic;
    const result = validate(semantic, mockRegistry);
    expect(result.ok).toBe(false);
    const d = findCode(result.diagnostics, 'E_MULTI_DRIVE');
    expect(d?.path).toBe('/semantic/subsystems/d1/lines/1/to');
    expect(d?.origin).toMatchObject({ lineId: 's2', blockId: 'o1', port: 'u' });
  });
});

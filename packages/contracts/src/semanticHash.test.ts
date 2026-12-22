import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  hashCanonicalJson,
  normalizeSemantic,
  semanticCacheKey,
  semanticHash,
  sha256Hex,
  stableStringify,
} from './semanticHash';
import { COMPILER_VERSION, SEMANTIC_HASH_ALGORITHM, schemaVersion } from './constants';
import type { ModelDocument } from './model';

function nodeHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const blocks = [
  { id: 'b1', type: 'Integrator', params: { x0: 0 } },
  { id: 'b2', type: 'Compute', params: { expr: '-a*x1-b*x0+u' } },
  { id: 'b3', type: 'ZOH', params: { samplePeriod: 'T' } },
  { id: 'b4', type: 'UnitDelay', params: { x0: 0, samplePeriod: 'T' } },
  { id: 'g1', type: 'Goto', params: { tag: 'x0' } },
  { id: 'f1', type: 'From', params: { tag: 'x0' } },
];
const lines = [
  { id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'x0' } },
  { id: 'l2', from: { block: 'b2', port: 'y' }, to: { block: 'b1', port: 'dx' } },
];
const boundaries = {
  inputs: [{ name: 'u', type: 'real' }],
  constants: { a: 0.5, b: 2, T: 0.01 },
  outputs: [{ name: 'y' }],
};
const config = {
  solver: { type: 'fixed-step-euler', h: 0.001, stop: 2 },
  probes: [{ signal: 'l1', name: 'x0' }],
};

/** 基准语义段（键顺序与数组顺序均为"自然"顺序） */
const baseSemantic = { blocks, lines, boundaries, config };

/** 键顺序不同 + 数组顺序打乱 + params 键顺序不同 */
const reorderedSemantic = {
  config: {
    probes: [{ name: 'x0', signal: 'l1' }],
    solver: { stop: 2, h: 0.001, type: 'fixed-step-euler' },
  },
  boundaries: {
    outputs: [{ name: 'y' }],
    constants: { T: 0.01, b: 2, a: 0.5 },
    inputs: [{ type: 'real', name: 'u' }],
  },
  lines: [
    { to: { port: 'dx', block: 'b1' }, id: 'l2', from: { port: 'y', block: 'b2' } },
    { to: { port: 'x0', block: 'b2' }, id: 'l1', from: { port: 'y', block: 'b1' } },
  ],
  blocks: [
    { params: { tag: 'x0' }, type: 'From', id: 'f1' },
    { params: { tag: 'x0' }, type: 'Goto', id: 'g1' },
    { params: { samplePeriod: 'T', x0: 0 }, type: 'UnitDelay', id: 'b4' },
    { params: { samplePeriod: 'T' }, type: 'ZOH', id: 'b3' },
    { params: { expr: '-a*x1-b*x0+u' }, type: 'Compute', id: 'b2' },
    { params: { x0: 0 }, type: 'Integrator', id: 'b1' },
  ],
};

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

const baseDocument = {
  schemaVersion,
  id: 'mdl_01',
  name: 'second-order-ode',
  semantic: baseSemantic,
  view: viewA,
} as unknown as ModelDocument;

describe('sha256Hex 与规范化序列化', () => {
  it.each(['', 'abc', 'hello world', '中文语义块 ID', 'a'.repeat(1000)])(
    'SHA-256 与 node:crypto 一致：%s',
    (text) => {
      expect(sha256Hex(text)).toBe(nodeHash(text));
      expect(sha256Hex(text)).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  it('算法常量与导出一致', () => {
    expect(SEMANTIC_HASH_ALGORITHM).toBe('sha256');
    expect(schemaVersion).toBe('0.2');
  });

  it('stableStringify 排序对象键但保持数组顺序', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(stableStringify({ a: undefined, b: -0, c: NaN })).toBe('{"b":0,"c":null}');
    expect(stableStringify([3, { z: 1, a: 2 }])).toBe('[3,{"a":2,"z":1}]');
    expect(hashCanonicalJson({ b: 1, a: 2 })).toBe(sha256Hex(canonicalJson({ a: 2, b: 1 })));
  });
});

describe('semanticHash：三组输入结果一致', () => {
  it('组 1：键顺序不同 / 数组顺序不同 / params 键顺序不同', () => {
    expect(semanticHash(baseSemantic)).toBe(semanticHash(reorderedSemantic));
    expect(semanticHash(baseDocument)).toBe(semanticHash(reorderedSemantic));
  });

  it('组 2：view 不同与删除整段 view', () => {
    const withViewB = { ...baseDocument, view: viewB } as ModelDocument;
    const noView = { ...baseDocument } as Record<string, unknown>;
    delete noView.view;
    expect(semanticHash(baseDocument)).toBe(semanticHash(withViewB));
    expect(semanticHash(baseDocument)).toBe(semanticHash(noView));
  });

  it('组 3：几何扰动（坐标、尺寸、折点、样式、注释）', () => {
    const hash = semanticHash(baseDocument);
    for (let i = 0; i < 20; i += 1) {
      const perturbed = {
        ...baseDocument,
        view: {
          nodes: viewA.nodes.map((n, idx) => ({
            ...n,
            x: n.x + i * 13 + idx,
            y: n.y - i * 7,
            w: n.w! + i,
            h: n.h! + 2 * i,
            style: `style-${i}`,
          })),
          edges: [{ id: 'l1', points: [[i, i + 1], [i * 3, i * 5]] }],
          annotations: [{ id: `a${i}`, text: 'x'.repeat(i), x: i, y: i }],
        },
      };
      expect(semanticHash(perturbed)).toBe(hash);
    }
  });

  it('规范化结果逐字段相同且输入不被修改（纯函数）', () => {
    const snapshot = JSON.stringify(baseSemantic);
    const a = normalizeSemantic(baseSemantic);
    const b = normalizeSemantic(reorderedSemantic);
    expect(a).toEqual(b);
    expect(JSON.stringify(baseSemantic)).toBe(snapshot);
    expect(a.blockOrder).toEqual(['b1', 'b2', 'b3', 'b4', 'f1', 'g1']);
    expect(a.lineOrder).toEqual(['l1', 'l2']);
  });

  it('语义变更必须改变哈希（防止恒等哈希）', () => {
    const changed = {
      ...baseSemantic,
      blocks: blocks.map((b) => (b.id === 'b1' ? { ...b, params: { x0: 1 } } : b)),
    };
    expect(semanticHash(changed)).not.toBe(semanticHash(baseSemantic));
  });

  it('semanticCacheKey = semanticHash + COMPILER_VERSION', () => {
    expect(semanticCacheKey(baseSemantic)).toBe(`${semanticHash(baseSemantic)}:${COMPILER_VERSION}`);
  });
});

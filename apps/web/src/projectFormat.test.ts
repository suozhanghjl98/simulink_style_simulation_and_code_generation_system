import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateModelDocument, type ModelDocument } from '@ode/contracts';
import {
  ODEM_FILE_EXTENSION,
  ODEM_FORMAT,
  canonicalize,
  parseOdem,
  serializeOdem,
} from './projectFormat';

const EXAMPLES_DIR = fileURLToPath(new URL('../../../examples/', import.meta.url));

function minimalDoc(overrides: Partial<ModelDocument> = {}): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_test',
    name: '测试模型',
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
    },
    ...overrides,
  };
}

function parseOk(text: string): ModelDocument {
  const result = parseOdem(text);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  return result.document;
}

function roundtrip(doc: ModelDocument): { document: ModelDocument; warnings?: string[] } {
  const result = parseOdem(serializeOdem(doc));
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(canonicalize(result.document)).toEqual(canonicalize(doc));
  expect(validateModelDocument(result.document).valid).toBe(true);
  return { document: result.document, warnings: result.warnings };
}

describe('projectFormat 格式标签与紧凑序列化', () => {
  it('导出冻结常量与接口', () => {
    expect(ODEM_FORMAT).toBe('odem-1');
    expect(ODEM_FILE_EXTENSION).toBe('.odem');
  });

  it('format 为首键、view 为末键，块/边键顺序与紧凑输出固定，schemaVersion 原样回填', () => {
    const doc: ModelDocument = {
      schemaVersion: '0.3',
      id: 'm1',
      name: '测试',
      semantic: {
        blocks: [
          { id: 'a', type: 'Constant', params: { value: 1 } },
          { id: 'b', type: 'Observer', params: {} },
        ],
        lines: [
          {
            id: 'L1',
            from: { block: 'a', port: 'y' },
            to: { block: 'b', port: 'u' },
            signal: 's',
            type: 'real',
            dimension: 1,
          },
        ],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
      },
      view: { nodes: [{ id: 'a', x: 1, y: 2 }], edges: [] },
    };
    const text = serializeOdem(doc);
    expect(text).toBe(
      '{"format":"odem-1","schemaVersion":"0.3","id":"m1","name":"测试","semantic":' +
        '{"blocks":[{"id":"a","t":"Constant","p":{"value":1},' +
        '"out":[{"i":"L1","fp":"y","tb":"b","tp":"u","sig":"s","ty":"real","d":1}]},' +
        '{"id":"b","t":"Observer","p":{},' +
        '"in":[{"i":"L1","sb":"a","fp":"y","tp":"u","sig":"s","ty":"real","d":1}]}],' +
        '"boundaries":{"inputs":[],"constants":{}},"config":{"solver":{"type":"ode45"}}},' +
        '"view":{"nodes":[{"id":"a","x":1,"y":2}],"edges":[]}}',
    );
    expect(text.startsWith('{"format":"odem-1",')).toBe(true);
    expect(text.indexOf('"view":')).toBeGreaterThan(text.indexOf('"semantic":'));
    expect(text).not.toContain('\n');
    const parsed = parseOk(text);
    expect(parsed.schemaVersion).toBe('0.3');
    expect(parsed.semantic.lines).toHaveLength(1);
  });

  it('parseOdem 仅接受 format="odem-1"，缺失或未知版本给出含「格式版本」的中文错误', () => {
    const doc = minimalDoc();
    expect(parseOk(serializeOdem(doc))).toEqual(doc);

    const withoutFormat = JSON.stringify(doc);
    const missing = parseOdem(withoutFormat);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain('格式版本');

    const unknown = parseOdem(JSON.stringify({ ...doc, format: 'odem-2' }));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error).toContain('格式版本');
      expect(unknown.error).toContain('odem-2');
    }

    for (const bad of [1, null, {}, 'ODEM-1']) {
      const result = parseOdem(JSON.stringify({ ...doc, format: bad }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('格式版本');
    }
  });

  it('非法 JSON、空内容、非对象顶层与标量必填缺失均返回可读错误而不抛异常', () => {
    for (const text of ['', '   ', '{bad json', '[]', 'null', '42']) {
      const result = parseOdem(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
    }
    const base = { format: ODEM_FORMAT };
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ ...base, id: 'm', name: 'n', semantic: { blocks: [], boundaries: { inputs: [], constants: {} }, config: { solver: {} } } }, 'solver.type'],
      [{ ...base, schemaVersion: '0.2', name: 'n', semantic: { blocks: [], boundaries: { inputs: [], constants: {} }, config: { solver: { type: 'ode45' } } } }, 'id'],
      [{ ...base, schemaVersion: '0.2', id: 'm', semantic: { blocks: [], boundaries: { inputs: [], constants: {} }, config: { solver: { type: 'ode45' } } } }, 'name'],
      [{ ...base, schemaVersion: '0.2', id: 'm', name: 'n' }, 'semantic'],
      [{ ...base, schemaVersion: '0.2', id: 'm', name: 'n', semantic: { blocks: [], boundaries: { inputs: [], constants: {} }, config: {} } }, 'solver'],
    ];
    for (const [raw, keyword] of cases) {
      const result = parseOdem(JSON.stringify(raw));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(keyword);
    }
  });
});

describe('projectFormat 16 个样例往返规范化等价', () => {
  const files = readdirSync(EXAMPLES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();

  it('examples/ 下恰有 16 个 JSON 样例', () => {
    expect(files).toHaveLength(16);
  });

  for (const file of files) {
    it(`${file}：serializeOdem → parseOdem 满足 canonicalize 硬不变式`, () => {
      const doc = JSON.parse(readFileSync(`${EXAMPLES_DIR}/${file}`, 'utf8')) as ModelDocument;
      const text = serializeOdem(doc);
      expect(text.startsWith('{"format":"odem-1",')).toBe(true);
      expect(text).not.toContain('\n');
      if (doc.view !== undefined) {
        expect(text.lastIndexOf('"view":')).toBeGreaterThan(text.indexOf('"semantic":'));
      } else {
        expect(text).not.toContain('"view":');
      }
      const result = parseOdem(text);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.warnings ?? []).toEqual([]);
      expect(canonicalize(result.document)).toEqual(canonicalize(doc));
      expect(validateModelDocument(result.document).valid).toBe(true);
    });
  }
});

describe('projectFormat §5 规范化等价规则', () => {
  it('显式 false 布尔原样保留，缺省 portLabelsVisible 不补 false', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: {
          inputs: [{ name: 'u', type: 'real', tunable: false }],
          constants: {},
        },
        config: {
          solver: { type: 'ode45', adaptiveRollback: false },
          probes: [{ signal: 'L1', name: '探针', enabled: false }],
          codegen: { targets: [] },
        },
        parameters: { k: { value: 1, type: 'float64', tunable: false } },
        subsystems: {
          def_s: {
            name: '',
            parameters: { flag: { type: 'bool', default: 0, external: false } },
            blocks: [],
            lines: [],
          },
        },
      },
      view: {
        nodes: [
          { id: 'a', x: 1, y: 2, collapsed: false, portLabelsVisible: false },
          { id: 'b', x: 3, y: 4, collapsed: true },
          { id: 'c', x: 5, y: 6, portLabelsVisible: true },
        ],
        edges: [{ id: 'L1' }],
      },
    });
    const text = serializeOdem(doc);
    expect(text).toContain('"portLabelsVisible":false');
    expect(text).toContain('"portLabelsVisible":true');
    expect(text).toContain('"adaptiveRollback":false');
    expect(text).toContain('"enabled":false');
    expect(text).toContain('"tunable":false');
    expect(text).toContain('"external":false');
    const { document } = roundtrip(doc);
    expect(document.view?.nodes?.[0].portLabelsVisible).toBe(false);
    expect('portLabelsVisible' in (document.view?.nodes?.[1] ?? {})).toBe(false);
    expect(document.view?.nodes?.[2].portLabelsVisible).toBe(true);
    expect(document.semantic.config.solver.adaptiveRollback).toBe(false);
    expect(document.semantic.config.probes?.[0].enabled).toBe(false);
    expect(document.semantic.boundaries.inputs[0].tunable).toBe(false);
    expect(document.semantic.parameters?.k.tunable).toBe(false);
    expect(document.semantic.subsystems?.def_s.parameters?.flag.external).toBe(false);
    expect(document.semantic.subsystems?.def_s.name).toBe('');
  });

  it('空容器 ≡ 缺省，容器类必填按契约构造', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [{ id: 'b', type: 'Constant', params: {}, ports: [] }],
        lines: [],
        boundaries: { inputs: [], constants: {}, outputs: [] },
        config: { solver: { type: 'ode45' }, probes: [], codegen: { targets: [] } },
        parameters: {},
        constants: {},
        outputs: [],
        subsystems: {
          def_empty: { parameters: {}, blocks: [], lines: [] },
        },
      },
      view: { nodes: [], edges: [], annotations: [], subsystems: {} },
    });
    roundtrip(doc);
    const canonical = canonicalize(doc);
    expect(canonical.semantic.parameters).toBeUndefined();
    expect(canonical.semantic.constants).toBeUndefined();
    expect(canonical.semantic.outputs).toBeUndefined();
    expect(canonical.semantic.boundaries.outputs).toBeUndefined();
    expect(canonical.semantic.config.probes).toBeUndefined();
    expect(canonical.semantic.blocks[0].ports).toBeUndefined();
    expect(canonical.semantic.subsystems?.def_empty.parameters).toBeUndefined();

    // 最小 .odem：省略所有可选容器时仍构造契约必填容器
    const parsed = parseOk(
      JSON.stringify({
        format: 'odem-1',
        schemaVersion: '0.2',
        id: 'm',
        name: 'n',
        semantic: {
          blocks: [{ id: 'b', t: 'Integrator' }],
          config: { solver: { type: 'ode45' }, codegen: {} },
          subsystems: { def_x: {} },
        },
      }),
    );
    expect(parsed.semantic.blocks).toEqual([{ id: 'b', type: 'Integrator', params: {} }]);
    expect(parsed.semantic.lines).toEqual([]);
    expect(parsed.semantic.boundaries).toEqual({ inputs: [], constants: {} });
    expect(parsed.semantic.config.codegen?.targets).toEqual([]);
    expect(parsed.semantic.subsystems?.def_x).toEqual({ blocks: [], lines: [] });
    expect(canonicalize(parsed)).toEqual(canonicalize(canonicalize(parsed)));
  });

  it('兼容别名深度相等时归一，不等时各自保留', () => {
    const equalDoc = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: { g: 9.81 }, outputs: [{ name: 'y' }] },
        config: { solver: { type: 'ode45' } },
        constants: { g: 9.81 },
        outputs: [{ name: 'y' }],
      },
    });
    roundtrip(equalDoc);
    const equalCanonical = canonicalize(equalDoc);
    expect(equalCanonical.semantic.constants).toBeUndefined();
    expect(equalCanonical.semantic.outputs).toBeUndefined();
    expect(equalCanonical.semantic.boundaries.constants).toEqual({ g: 9.81 });
    expect(equalCanonical.semantic.boundaries.outputs).toEqual([{ name: 'y' }]);

    const conflictDoc = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: { g: 9.81 }, outputs: [{ name: 'y1' }] },
        config: { solver: { type: 'ode45' } },
        constants: { g: 3.14 },
        outputs: [{ name: 'y2' }],
      },
    });
    const { document } = roundtrip(conflictDoc);
    expect(canonicalize(document).semantic.constants).toEqual({ g: 3.14 });
    expect(canonicalize(document).semantic.outputs).toEqual([{ name: 'y2' }]);
    expect(canonicalize(document).semantic.boundaries.constants).toEqual({ g: 9.81 });
    expect(canonicalize(document).semantic.boundaries.outputs).toEqual([{ name: 'y1' }]);
  });

  it('h / step：仅 step 或二者相等时归一到 h，冲突时各自保留', () => {
    const onlyStep = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', step: 0.01 } },
      },
    });
    roundtrip(onlyStep);
    expect(canonicalize(onlyStep).semantic.config.solver).toEqual({ type: 'fixed-step-euler', h: 0.01 });

    const same = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.02, step: 0.02 } },
      },
    });
    roundtrip(same);
    expect(canonicalize(same).semantic.config.solver).toEqual({ type: 'fixed-step-euler', h: 0.02 });

    const conflict = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.02, step: 0.05 } },
      },
    });
    const { document } = roundtrip(conflict);
    expect(canonicalize(document).semantic.config.solver).toEqual({
      type: 'fixed-step-euler',
      h: 0.02,
      step: 0.05,
    });
  });

  it('非 0.2 的 schemaVersion 原样回填', () => {
    for (const schemaVersion of ['0.1', '0.3', '1.0.0']) {
      const doc = minimalDoc({ schemaVersion });
      expect(serializeOdem(doc)).toContain(`"schemaVersion":"${schemaVersion}"`);
      expect(parseOk(serializeOdem(doc)).schemaVersion).toBe(schemaVersion);
    }
  });

  it('lines 按 (from.block, from.port, to.block, to.port, id) 排序归一，out/in 按 §3.2 排序', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [
          { id: 'z', type: 'Constant', params: {} },
          { id: 'a', type: 'Observer', params: {} },
        ],
        lines: [
          { id: 'L9', from: { block: 'z', port: 'y' }, to: { block: 'a', port: 'u2' } },
          { id: 'L1', from: { block: 'z', port: 'y' }, to: { block: 'a', port: 'u1' } },
          { id: 'L0', from: { block: 'z', port: 'x' }, to: { block: 'a', port: 'u1' } },
        ],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
      },
    });
    expect(canonicalize(doc).semantic.lines.map((line) => line.id)).toEqual(['L0', 'L1', 'L9']);
    const { document } = roundtrip(doc);
    expect(document.semantic.lines.map((line) => line.id)).toEqual(['L0', 'L1', 'L9']);
    const parsed = JSON.parse(serializeOdem(doc)) as {
      semantic: { blocks: Array<{ id: string; out?: Array<{ i: string }>; in?: Array<{ i: string }> }> };
    };
    expect(parsed.semantic.blocks[0].out?.map((edge) => edge.i)).toEqual(['L0', 'L1', 'L9']);
    expect(parsed.semantic.blocks[1].in?.map((edge) => edge.i)).toEqual(['L0', 'L1', 'L9']);

    // 同宿主的 out 按 (fp, tb, tp, i)，in 按 (sb, fp, tp, i)
    const multi = minimalDoc({
      semantic: {
        blocks: [
          { id: 'src', type: 'Constant', params: {} },
          { id: 'mid', type: 'Compute', params: {} },
          { id: 'dst', type: 'Observer', params: {} },
        ],
        lines: [
          { id: 'L2', from: { block: 'src', port: 'b' }, to: { block: 'mid', port: 'u' } },
          { id: 'L1', from: { block: 'src', port: 'a' }, to: { block: 'mid', port: 'u' } },
          { id: 'L4', from: { block: 'mid', port: 'y' }, to: { block: 'dst', port: 'u2' } },
          { id: 'L3', from: { block: 'mid', port: 'y' }, to: { block: 'dst', port: 'u1' } },
        ],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
      },
    });
    const encoded = JSON.parse(serializeOdem(multi)) as {
      semantic: { blocks: Array<{ id: string; out?: Array<{ i: string }>; in?: Array<{ i: string }> }> };
    };
    const byId = new Map(encoded.semantic.blocks.map((block) => [block.id, block]));
    expect(byId.get('src')?.out?.map((edge) => edge.i)).toEqual(['L1', 'L2']);
    expect(byId.get('dst')?.in?.map((edge) => edge.i)).toEqual(['L3', 'L4']);
    roundtrip(multi);
  });
});

describe('projectFormat §3.3 双向边配对与一致性校验', () => {
  function pairedDoc(): ModelDocument {
    return minimalDoc({
      semantic: {
        blocks: [
          { id: 'a', type: 'Constant', params: {} },
          { id: 'b', type: 'Observer', params: {} },
        ],
        lines: [
          {
            id: 'L1',
            from: { block: 'a', port: 'y' },
            to: { block: 'b', port: 'u' },
            signal: 'sig',
            type: 'real',
            dimension: 1,
          },
        ],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
      },
    });
  }

  it('半改冲突：按先出现的 out 行准并给出可读中文告警', () => {
    const text = serializeOdem(pairedDoc());
    const raw = JSON.parse(text) as {
      semantic: { blocks: Array<{ id: string; in?: Array<Record<string, unknown>> }> };
    };
    const inRow = raw.semantic.blocks[1].in![0];
    inRow.fp = 'y_changed';
    inRow.sig = 'sig_changed';
    inRow.d = 2;

    const result = parseOdem(JSON.stringify(raw));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings?.length).toBe(1);
    expect(result.warnings?.[0]).toContain('L1');
    expect(result.warnings?.[0]).toContain('out');
    expect(result.warnings?.[0]).toContain('in');
    expect(result.warnings?.[0]).toContain('sig_changed');
    expect(result.document.semantic.lines).toEqual([
      {
        id: 'L1',
        from: { block: 'a', port: 'y' },
        to: { block: 'b', port: 'u' },
        signal: 'sig',
        type: 'real',
        dimension: 1,
      },
    ]);
  });

  it('单侧缺失（只有 out 或只有 in）报错', () => {
    const text = serializeOdem(pairedDoc());
    const onlyOut = JSON.parse(text) as {
      semantic: { blocks: Array<{ id: string; in?: unknown }> };
    };
    delete onlyOut.semantic.blocks[1].in;
    const r1 = parseOdem(JSON.stringify(onlyOut));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('L1');

    const onlyIn = JSON.parse(text) as {
      semantic: { blocks: Array<{ id: string; out?: unknown }> };
    };
    delete onlyIn.semantic.blocks[0].out;
    const r2 = parseOdem(JSON.stringify(onlyIn));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain('L1');
  });

  it('同作用域重复 lineId（out 侧或 in 侧）报错，跨作用域同名合法', () => {
    const text = serializeOdem(pairedDoc());
    const dupOut = JSON.parse(text) as {
      semantic: { blocks: Array<{ id: string; out?: Record<string, unknown>[] }> };
    };
    dupOut.semantic.blocks[0].out!.push({ ...dupOut.semantic.blocks[0].out![0] });
    const r1 = parseOdem(JSON.stringify(dupOut));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('重复');

    const dupIn = JSON.parse(text) as {
      semantic: { blocks: Array<{ id: string; in?: Record<string, unknown>[] }> };
    };
    dupIn.semantic.blocks[1].in!.push({ ...dupIn.semantic.blocks[1].in![0] });
    const r2 = parseOdem(JSON.stringify(dupIn));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain('重复');

    const crossScope = minimalDoc({
      semantic: {
        blocks: [
          { id: 'a', type: 'Constant', params: {} },
          { id: 'b', type: 'Observer', params: {} },
        ],
        lines: [
          { id: 'L1', from: { block: 'a', port: 'y' }, to: { block: 'b', port: 'u' } },
        ],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
        subsystems: {
          def_s: {
            blocks: [
              { id: 'a', type: 'Constant', params: {} },
              { id: 'b', type: 'Observer', params: {} },
            ],
            lines: [
              { id: 'L1', from: { block: 'a', port: 'y' }, to: { block: 'b', port: 'u' } },
            ],
          },
        },
      },
    });
    expect(parseOdem(serializeOdem(crossScope)).ok).toBe(true);

    // 根 out 与子模块 in 不允许跨作用域配对
    const crossText = JSON.parse(serializeOdem(crossScope)) as {
      semantic: {
        blocks: Array<{ id: string; out?: unknown; in?: unknown }>;
        subsystems: Record<string, { blocks: Array<{ id: string; in?: unknown }> }>;
      };
    };
    delete crossText.semantic.blocks[0].out;
    delete crossText.semantic.subsystems.def_s.blocks[1].in;
    const r3 = parseOdem(JSON.stringify(crossText));
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain('L1');
  });
});

describe('projectFormat 子模块递归、params 任意值与严格模式', () => {
  it('子模块递归（含局部参数、嵌套定义、子视图与内部双向边）往返等价', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [{ id: 'ss_top', type: 'Subsystem', params: { defId: 'def_parent' } }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler', h: 0.01 } },
        subsystems: {
          def_parent: {
            name: '父模块',
            parameters: { steps: { type: 'int32', default: 2, external: true } },
            blocks: [
              { id: 'in1', type: 'Inport', params: { name: 'u' } },
              { id: 'child', type: 'Subsystem', params: { defId: 'def_child' } },
              { id: 'out1', type: 'Outport', params: { name: 'y' } },
            ],
            lines: [
              { id: 'S1', from: { block: 'in1', port: 'y' }, to: { block: 'child', port: 'u' } },
              { id: 'S2', from: { block: 'child', port: 'y' }, to: { block: 'out1', port: 'u' } },
            ],
          },
          def_child: {
            blocks: [
              { id: 'c_in', type: 'Inport', params: { name: 'u' } },
              { id: 'c_out', type: 'Outport', params: { name: 'y' } },
            ],
            lines: [
              {
                id: 'C1',
                from: { block: 'c_in', port: 'y' },
                to: { block: 'c_out', port: 'u' },
                signal: 'inner',
              },
            ],
          },
        },
      },
      view: {
        nodes: [{ id: 'ss_top', x: 0, y: 0 }],
        subsystems: {
          def_parent: { nodes: [{ id: 'in1', x: 1, y: 2, portLabelsVisible: false }], edges: [] },
          def_child: { nodes: [{ id: 'c_in', x: 3, y: 4 }] },
        },
      },
    });
    const text = serializeOdem(doc);
    expect(text).toContain('"semantic":{"blocks":[{"id":"ss_top"');
    expect(text).not.toContain('"lines":[');
    const { document } = roundtrip(doc);
    expect(document.semantic.subsystems?.def_parent.lines.map((l) => l.id)).toEqual(['S2', 'S1']);
    expect(document.semantic.subsystems?.def_child.lines[0].signal).toBe('inner');
    expect(document.view?.subsystems?.def_parent.nodes?.[0].portLabelsVisible).toBe(false);

    // 子模块内冲突告警带作用域路径
    const raw = JSON.parse(text) as {
      semantic: {
        subsystems: Record<string, { blocks: Array<{ id: string; in?: Array<Record<string, unknown>> }> }>;
      };
    };
    raw.semantic.subsystems.def_child.blocks[1].in![0].tp = 'u_bad';
    const conflict = parseOdem(JSON.stringify(raw));
    expect(conflict.ok).toBe(true);
    if (conflict.ok) {
      expect(conflict.warnings?.[0]).toContain('semantic.subsystems["def_child"]');
      expect(conflict.document.semantic.subsystems?.def_child.lines[0].to.port).toBe('u');
    }
  });

  it('params 的 boolean / null / 数组 / 深层对象 / 中文键原样保留', () => {
    const params = {
      开关: false,
      启用: true,
      空值: null,
      数组: [1, true, null, { 键: '值' }],
      深层: { 一层: { 二层: [false, 0, '文本'] } },
    };
    const doc = minimalDoc({
      semantic: {
        blocks: [{ id: 'b', type: 'Compute', params }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'ode45' } },
      },
    });
    const text = serializeOdem(doc);
    expect(text).toContain('"开关":false');
    expect(text).toContain('"空值":null');
    const { document } = roundtrip(doc);
    expect(document.semantic.blocks[0].params).toEqual(params);
  });

  it('严格模式拒绝契约外未知键', () => {
    const text = serializeOdem(minimalDoc());
    const base = JSON.parse(text) as Record<string, unknown>;
    const inject = (mutate: (obj: Record<string, unknown>) => void): string => {
      const copy = JSON.parse(text) as Record<string, unknown>;
      mutate(copy);
      return JSON.stringify(copy);
    };
    const cases = [
      inject((o) => { o.extra = 1; }),
      inject((o) => { (o.semantic as Record<string, unknown>).extra = 1; }),
      inject((o) => {
        (o.semantic as Record<string, unknown>).blocks = [{ id: 'a', t: 'Constant', p: {}, extra: 1 }];
      }),
      inject((o) => {
        (o.semantic as Record<string, unknown>).blocks = [
          { id: 'a', t: 'Constant', p: {} },
          { id: 'b', t: 'Observer', p: {}, in: [{ i: 'L1', sb: 'a', fp: 'y', tp: 'u', tb: 'a' }] },
        ];
        (o.semantic as Record<string, unknown>).config = { solver: { type: 'ode45', unknown: 1 } };
      }),
      inject((o) => {
        (o.semantic as Record<string, unknown>).boundaries = {
          inputs: [], constants: {}, extra: true,
        };
      }),
      inject((o) => {
        (o.semantic as Record<string, unknown>).subsystems = { def_s: { lines: [], blocks: [] } };
      }),
      inject((o) => {
        o.view = { extra: 1 };
      }),
      inject((o) => {
        o.view = { nodes: [{ id: 'a', x: 0, y: 0, extra: 1 }] };
      }),
      ...[base].map(() => '{"format":"odem-1","schemaVersion":"0.2","id":"m","name":"n","semantic":{"blocks":[{"id":"a","t":"Constant","p":{},"out":[{"i":"L1","fp":"y","tb":"b","tp":"u","sb":"a"}]},{"id":"b","t":"Observer","p":{},"in":[{"i":"L1","sb":"a","fp":"y","tp":"u"}]}],"boundaries":{"inputs":[],"constants":{}},"config":{"solver":{"type":"ode45"}}}}'),
    ];
    for (const bad of cases) {
      const result = parseOdem(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('未知字段');
    }
  });

  it('严格模式豁免开放字典键名，但仍校验其值符合对应契约', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [{ id: 'b', type: 'Compute', params: { 任意键: [1, { 深层: false }] } }],
        lines: [],
        boundaries: { inputs: [], constants: { '中文常量': 1, k_1: 2 } },
        config: { solver: { type: 'ode45' } },
        parameters: { '增益 1': { value: 2, type: 'float64' } },
        constants: { '别名常量': 3 },
        subsystems: {
          '自定义 def': {
            parameters: { '局部参数': { type: 'int32', default: 1, external: false } },
            blocks: [],
            lines: [],
          },
        },
      },
      view: { subsystems: { '自定义 def': { nodes: [{ id: 'n', x: 0, y: 0 }] } } },
    });
    roundtrip(doc);

    const badParam = JSON.parse(serializeOdem(doc)) as {
      semantic: { parameters: Record<string, unknown> };
    };
    badParam.semantic.parameters['增益 1'] = { value: 2, type: 'float64', extra: true };
    const r1 = parseOdem(JSON.stringify(badParam));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toContain('未知字段');

    const badConstant = JSON.parse(serializeOdem(doc)) as {
      semantic: { boundaries: { constants: Record<string, unknown> } };
    };
    badConstant.semantic.boundaries.constants.k_1 = 'not a number';
    const r2 = parseOdem(JSON.stringify(badConstant));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toContain('数值');
  });

  it('enable 子配置与 Outport 禁用输出策略在 .odem-1 往返中完整保留', () => {
    const doc = minimalDoc({
      semantic: {
        blocks: [],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler' } },
        subsystems: {
          def_ctrl: {
            enable: {
              portName: 'en',
              statesWhenEnabling: 'reset',
              disabledOutput: 'reset',
              initialOutput: 2.5,
            },
            blocks: [
              { id: 'in_en', type: 'Inport', params: { name: 'en', dtype: 'bool' } },
              {
                id: 'out_y',
                type: 'Outport',
                params: { name: 'y', disabledOutput: 'hold', initialOutput: 1 },
              },
            ],
            lines: [],
          },
        },
      },
    });
    const text = serializeOdem(doc);
    expect(text).toContain('"enable":{');
    const parsed = roundtrip(doc);
    expect(parsed.document.semantic.subsystems?.def_ctrl.enable).toEqual({
      portName: 'en',
      statesWhenEnabling: 'reset',
      disabledOutput: 'reset',
      initialOutput: 2.5,
    });
    expect(parsed.document.semantic.subsystems?.def_ctrl.blocks[1].params).toEqual({
      name: 'y', disabledOutput: 'hold', initialOutput: 1,
    });

    const injected = JSON.parse(text) as {
      semantic: { subsystems: Record<string, { enable: Record<string, unknown> }> };
    };
    injected.semantic.subsystems.def_ctrl.enable.statesWhenEnabling = 'held';
    const badPolicy = parseOdem(JSON.stringify(injected));
    expect(badPolicy.ok).toBe(false);
    if (!badPolicy.ok) expect(badPolicy.error).toContain('statesWhenEnabling');

    injected.semantic.subsystems.def_ctrl.enable = { ...injected.semantic.subsystems.def_ctrl.enable, extra: 1 };
    const badKey = parseOdem(JSON.stringify(injected));
    expect(badKey.ok).toBe(false);
    if (!badKey.ok) expect(badKey.error).toContain('未知字段');
  });
});

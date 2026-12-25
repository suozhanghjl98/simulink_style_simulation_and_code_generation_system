import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import {
  ODEM_FILE_EXTENSION,
  ODEM_FORMAT,
  PROJECT_FILENAME_FALLBACK,
  createBlankProject,
  normalizeProjectFilename,
  parseProject,
  parseProjectByFormat,
  serializeProject,
  suggestProjectFilename,
} from './projectFile';
import { canonicalize, serializeOdem } from './projectFormat';

function sampleProject(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_project_test',
    name: '测试工程：单摆/反馈',
    semantic: {
      blocks: [
        { id: 'i_theta', type: 'Integrator', params: { x0: 0.2 } },
        {
          id: 'compute_sin',
          type: 'Compute',
          params: { body: 'def f(u):\n    return sin(u)' },
        },
        { id: 'obs_theta', type: 'Observer', params: { name: 'theta', group: '状态' } },
      ],
      lines: [
        {
          id: 'L1',
          from: { block: 'compute_sin', port: 'y' },
          to: { block: 'i_theta', port: 'dx/dt' },
        },
      ],
      boundaries: { inputs: [], constants: { g: 9.81 } },
      config: {
        solver: { type: 'fixed-step-euler', h: 0.01, stop: 2 },
        probes: [{ signal: 'L1', name: 'theta', enabled: true }],
      },
    },
    view: {
      nodes: [
        { id: 'i_theta', x: 80, y: 60, label: '角度积分', style: 'accent' },
        { id: 'compute_sin', x: 280, y: 60, collapsed: true },
      ],
      edges: [{ id: 'L1', points: [[200, 100], [260, 100]] }],
      annotations: [{ id: 'a1', text: '反馈回路', x: 10, y: 10 }],
    },
  };
}

describe('projectFile 工程序列化与解析', () => {
  it('serializeProject 输出 2 空格缩进的格式化 JSON，完整保留 semantic 与 view', () => {
    const project = sampleProject();
    const text = serializeProject(project);
    expect(text).toBe(JSON.stringify(project, null, 2));
    expect(text).toContain('\n  "semantic": {');
    expect(text).toContain('\n  "view": {');
  });

  it('parseProject 与 serializeProject 往返一致', () => {
    const project = sampleProject();
    const parsed = parseProject(serializeProject(project));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document).toEqual(project);
    expect(parsed.document.view?.nodes).toHaveLength(2);
    expect(parsed.document.semantic.blocks.map((block) => block.id)).toEqual([
      'i_theta',
      'compute_sin',
      'obs_theta',
    ]);
  });

  it('parseProject 接受最小合法结构（对象 + semantic.blocks/lines 数组）', () => {
    const parsed = parseProject(
      JSON.stringify({ semantic: { blocks: [], lines: [] } }),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.semantic.blocks).toEqual([]);
      expect(parsed.document.semantic.lines).toEqual([]);
    }
  });

  it('非法 JSON、空内容、非对象顶层返回可读错误', () => {
    const broken = parseProject('{ "semantic": ');
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(broken.error).toContain('JSON');

    const empty = parseProject('   ');
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain('为空');

    for (const text of ['[]', '"doc"', '42', 'null']) {
      const result = parseProject(text);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('对象');
    }
  });

  it('全局参数 semantic.parameters 随工程文件往返保留（含可调与缺省类型占位）', () => {
    const base = sampleProject();
    const project: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        parameters: {
          kp: { value: 2.5, type: 'float64', tunable: true },
          rate: { value: 0.02, type: 'defaultFloat' },
          n: { value: 3, type: 'int32' },
        },
      },
    };
    const parsed = parseProject(serializeProject(project));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.semantic.parameters).toEqual(project.semantic.parameters);
    expect(parsed.document).toEqual(project);
  });

  it('semantic.parameters 或条目不是对象时返回明确错误', () => {
    for (const bad of [[], 'x', 42, null]) {
      const parsed = parseProject(
        JSON.stringify({ semantic: { blocks: [], lines: [], parameters: bad } }),
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain('semantic.parameters');
    }
    for (const badEntry of [null, 1, '2', []]) {
      const parsed = parseProject(
        JSON.stringify({
          semantic: { blocks: [], lines: [], parameters: { kp: badEntry } },
        }),
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain('semantic.parameters');
        expect(parsed.error).toContain('kp');
      }
    }
  });

  it('缺少 semantic 或 blocks/lines 不是数组时返回明确错误', () => {
    const missing = parseProject(JSON.stringify({ id: 'x', name: 'no semantic' }));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain('semantic');

    const nullSemantic = parseProject(JSON.stringify({ semantic: null }));
    expect(nullSemantic.ok).toBe(false);
    if (!nullSemantic.ok) expect(nullSemantic.error).toContain('semantic');

    const badBlocks = parseProject(
      JSON.stringify({ semantic: { blocks: {}, lines: [] } }),
    );
    expect(badBlocks.ok).toBe(false);
    if (!badBlocks.ok) expect(badBlocks.error).toContain('semantic.blocks');

    const badLines = parseProject(
      JSON.stringify({ semantic: { blocks: [], lines: 'none' } }),
    );
    expect(badLines.ok).toBe(false);
    if (!badLines.ok) expect(badLines.error).toContain('semantic.lines');
  });
});

describe('createBlankProject', () => {
  it('生成契约版本正确的空白工程，parseProject 往返一致', () => {
    const project = createBlankProject();
    expect(project.schemaVersion).toBe('0.2');
    expect(project.name).toBe('未命名工程');
    expect(project.semantic.blocks).toEqual([]);
    expect(project.semantic.lines).toEqual([]);
    expect(project.semantic.boundaries).toEqual({ inputs: [], constants: {} });
    expect(project.semantic.config.solver.type).toBe('fixed-step-euler');
    expect(project.view?.nodes).toEqual([]);
    expect(project.view?.edges).toEqual([]);

    const parsed = parseProject(serializeProject(project));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.document).toEqual(project);
  });

  it('可指定工程名称，suggestProjectFilename 生成安全文件名', () => {
    const project = createBlankProject('新建/测试: v1');
    expect(project.name).toBe('新建/测试: v1');
    expect(suggestProjectFilename(project)).toBe('新建_测试_ v1.odem');
  });
});

describe('projectFile 文件名生成', () => {
  it('基于模型名称生成 .odem 文件名，并清理非法字符', () => {
    const filename = suggestProjectFilename({
      name: 'a/b\\c:d*e?f"g<h>i|j',
      id: 'mdl_1',
    });
    expect(filename).toBe('a_b_c_d_e_f_g_h_i_j.odem');
    expect(filename.endsWith(ODEM_FILE_EXTENSION)).toBe(true);
    expect(filename).not.toMatch(/[<>:"/\\|?*]/);
  });

  it('可指定目标后缀 .json 以兼容旧格式导出', () => {
    expect(suggestProjectFilename({ name: 'demo', id: 'mdl_1' }, '.json')).toBe('demo.json');
    expect(suggestProjectFilename({ name: 'demo.odem', id: 'mdl_1' }, '.json')).toBe('demo.json');
  });

  it('名称包含空格/中文与斜杠时保留可读内容并压缩空白', () => {
    expect(suggestProjectFilename({ name: '  单摆 / 反馈   模型  ', id: 'mdl_x' })).toBe(
      '单摆 _ 反馈 模型.odem',
    );
  });

  it('去除首尾点号与空格，规避 Windows 保留设备名', () => {
    expect(suggestProjectFilename({ name: 'demo... ', id: 'ignored' })).toBe('demo.odem');
    expect(suggestProjectFilename({ name: 'CON', id: 'ignored' })).toBe('_CON.odem');
  });

  it('名称为空时回退 id，二者皆空时回退默认主体', () => {
    expect(suggestProjectFilename({ name: '   ', id: 'mdl:fallback/1' })).toBe(
      'mdl_fallback_1.odem',
    );
    expect(suggestProjectFilename({ name: '', id: '' })).toBe(
      `${PROJECT_FILENAME_FALLBACK}.odem`,
    );
    expect(suggestProjectFilename({} as { name?: unknown; id?: unknown })).toBe(
      `${PROJECT_FILENAME_FALLBACK}.odem`,
    );
  });

  it('示例模型文件名安全且以 .odem 结尾', () => {
    const filename = suggestProjectFilename({
      name: '小幅度单摆示例（显式 sin 块 + 1/s 反馈）',
      id: 'mdl_demo_small_pendulum',
    });
    expect(filename).toBe('小幅度单摆示例（显式 sin 块 + 1_s 反馈）.odem');
    expect(filename).not.toMatch(/[<>:"/\\|?*]/);
  });
});

describe('normalizeProjectFilename', () => {
  it('默认统一为 .odem，剥离 .json / .odem 及重复后缀且不产生 .odem.json', () => {
    expect(normalizeProjectFilename('demo')).toBe('demo.odem');
    expect(normalizeProjectFilename('demo.odem')).toBe('demo.odem');
    expect(normalizeProjectFilename('demo.ODEM')).toBe('demo.odem');
    expect(normalizeProjectFilename('demo.JSON')).toBe('demo.odem');
    expect(normalizeProjectFilename('  demo.json.json  ')).toBe('demo.odem');
    expect(normalizeProjectFilename('  demo.odem.json  ')).toBe('demo.odem');
    expect(normalizeProjectFilename('  demo.json.odem  ')).toBe('demo.odem');
    expect(normalizeProjectFilename('demo.odem.odem')).toBe('demo.odem');
  });

  it('可指定 .json 目标后缀，旧 .json 文件名原样保留', () => {
    expect(normalizeProjectFilename('demo', '.json')).toBe('demo.json');
    expect(normalizeProjectFilename('demo.odem', '.json')).toBe('demo.json');
    expect(normalizeProjectFilename('demo.JSON', '.json')).toBe('demo.json');
    expect(normalizeProjectFilename('demo.json.json', '.json')).toBe('demo.json');
  });

  it('清理非法字符与 Windows 保留名，空输入回退默认文件名', () => {
    expect(normalizeProjectFilename('单摆/模型: v1.json')).toBe('单摆_模型_ v1.odem');
    expect(normalizeProjectFilename('单摆/模型: v1.json', '.json')).toBe('单摆_模型_ v1.json');
    expect(normalizeProjectFilename('CON.json')).toBe('_CON.odem');
    expect(normalizeProjectFilename('CON.json', '.json')).toBe('_CON.json');
    expect(normalizeProjectFilename('   .json  ')).toBe(`${PROJECT_FILENAME_FALLBACK}.odem`);
    expect(normalizeProjectFilename(undefined)).toBe(`${PROJECT_FILENAME_FALLBACK}.odem`);
  });
});

describe('parseProjectByFormat 按顶层 format 分派', () => {
  it('format="odem-1" 走 parseOdem，往返等价', () => {
    const project = sampleProject();
    const parsed = parseProjectByFormat(serializeOdem(project));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.warnings).toBeUndefined();
    expect(canonicalize(parsed.document)).toEqual(canonicalize(project));
  });

  it('无 format 走 parseProject，兼容旧 .json 工程', () => {
    const project = sampleProject();
    const parsed = parseProjectByFormat(JSON.stringify(project, null, 2));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document).toEqual(project);
  });

  it('未知 format 返回含「格式版本」的中文错误，不静默按旧格式解析', () => {
    const project = sampleProject();
    for (const format of ['odem-2', 'unknown', 42, null]) {
      const parsed = parseProjectByFormat(
        JSON.stringify({ format, ...project }),
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain('格式版本');
    }
  });

  it('非法 JSON / 空内容与 parseProject 口径一致；透传 parseOdem 告警', () => {
    expect(parseProjectByFormat('{').ok).toBe(false);
    expect(parseProjectByFormat('  ').ok).toBe(false);
    expect(ODEM_FORMAT).toBe('odem-1');

    const odemText = serializeOdem(sampleProject());
    const raw = JSON.parse(odemText) as {
      semantic: {
        blocks: Array<{
          id: string;
          in?: Array<Record<string, unknown>>;
          out?: Array<Record<string, unknown>>;
        }>;
      };
    };
    const sourceBlock = raw.semantic.blocks.find((block) => block.out && block.out.length > 0)!;
    const outRow = sourceBlock.out![0];
    const targetBlock = raw.semantic.blocks.find((block) => block.id === outRow.tb)!;
    targetBlock.in![0].fp = 'changed_port';
    const parsed = parseProjectByFormat(JSON.stringify(raw));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.warnings?.length).toBe(1);
      expect(parsed.warnings?.[0]).toContain('out');
    }
  });
});

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Diagnostic, Semantic } from '../../../packages/contracts/src/index';
import { formatViolations, validateModelDocument } from '../../../packages/contracts/src/index';
import { validate } from '../../../packages/compiler/src/validate';
import { compilerRegistry } from '../../../packages/blockspecs/src/index';
import { generateSubsystemC99 } from './index';
import { probeCCompiler } from '../harness/compiler';

function codes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((d) => d.code);
}

function hasCode(diagnostics: readonly Diagnostic[], code: string): boolean {
  return diagnostics.some((d) => d.code === code);
}

/* ----------------------------- 测试模型构造 ----------------------------- */

/** float32 PI 类控制器：输入 r/y，输出 u = i_new，i_new = i + 0.5*e，1/z 保存积分 */
function piSemantic(): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01 },
      codegen: { targets: ['ctrl'], defaultInt: 'int32', defaultFloat: 'float64' },
    },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_r', type: 'Inport', params: { name: 'r', dtype: 'float32' } },
          { id: 'in_y', type: 'Inport', params: { name: 'y', dtype: 'float32' } },
          {
            id: 'err',
            type: 'Compute',
            params: { body: 'def f(r_k, y_k):\n    return r_k - y_k' },
          },
          { id: 'hold_i', type: 'UnitDelay', params: { ts: 'default', x0: 0.25, dtype: 'float32' } },
          {
            id: 'integ',
            type: 'Compute',
            params: { body: 'def f(i_prev, e):\n    return add(i_prev, mul(0.5, e))' },
          },
          { id: 'out_u', type: 'Outport', params: { name: 'u' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_r', port: 'y' }, to: { block: 'err', port: 'r_k' } },
          { id: 'l2', from: { block: 'in_y', port: 'y' }, to: { block: 'err', port: 'y_k' } },
          { id: 'l3', from: { block: 'err', port: 'y' }, to: { block: 'integ', port: 'e' } },
          { id: 'l4', from: { block: 'hold_i', port: 'y' }, to: { block: 'integ', port: 'i_prev' } },
          { id: 'l5', from: { block: 'integ', port: 'y' }, to: { block: 'hold_i', port: 'u' } },
          { id: 'l6', from: { block: 'integ', port: 'y' }, to: { block: 'out_u', port: 'u' } },
        ],
      },
    },
  };
}

/** float64 输入 → Convert(int16, 饱和) → 1/z(int16) → TypeSpec → 输出 */
function convertSemantic(typeSpecType: string = 'int16'): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler' },
      codegen: { targets: ['ctrl'] },
    },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float64' } },
          { id: 'conv', type: 'Convert', params: { to: 'int16' } },
          { id: 'hold', type: 'UnitDelay', params: { ts: 'default', x0: 0, dtype: 'int16' } },
          { id: 'ts', type: 'TypeSpec', params: { type: typeSpecType } },
          { id: 'out_sat', type: 'Outport', params: { name: 'y_sat' } },
          { id: 'out_state', type: 'Outport', params: { name: 'y_state' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'conv', port: 'u' } },
          { id: 'l2', from: { block: 'conv', port: 'y' }, to: { block: 'hold', port: 'u' } },
          { id: 'l3', from: { block: 'hold', port: 'y' }, to: { block: 'ts', port: 'u' } },
          { id: 'l4', from: { block: 'ts', port: 'y' }, to: { block: 'out_state', port: 'u' } },
          { id: 'l5', from: { block: 'conv', port: 'y' }, to: { block: 'out_sat', port: 'u' } },
        ],
      },
    },
  };
}

/** 多速率：d1 每拍采样（0.01），d2 每 2 拍采样（0.02） */
function multiRateSemantic(): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler' },
      codegen: { targets: ['ctrl'] },
    },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_a', type: 'Inport', params: { name: 'a', dtype: 'int32' } },
          { id: 'd1', type: 'UnitDelay', params: { ts: 0.01, x0: 1, dtype: 'int32' } },
          { id: 'd2', type: 'UnitDelay', params: { ts: 0.02, x0: 10, dtype: 'int32' } },
          { id: 'c1', type: 'Compute', params: { body: 'def f(a, d):\n    return a + d' } },
          { id: 'c2', type: 'Compute', params: { body: 'def f(d):\n    return d' } },
          { id: 'out_y1', type: 'Outport', params: { name: 'y1' } },
          { id: 'out_y2', type: 'Outport', params: { name: 'y2' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_a', port: 'y' }, to: { block: 'c1', port: 'a' } },
          { id: 'l2', from: { block: 'd1', port: 'y' }, to: { block: 'c1', port: 'd' } },
          { id: 'l3', from: { block: 'c1', port: 'y' }, to: { block: 'd1', port: 'u' } },
          { id: 'l4', from: { block: 'd2', port: 'y' }, to: { block: 'c2', port: 'd' } },
          { id: 'l5', from: { block: 'c2', port: 'y' }, to: { block: 'd2', port: 'u' } },
          { id: 'l6', from: { block: 'd1', port: 'y' }, to: { block: 'out_y1', port: 'u' } },
          { id: 'l7', from: { block: 'd2', port: 'y' }, to: { block: 'out_y2', port: 'u' } },
        ],
      },
    },
  };
}

/** 以指定块替换 piSemantic 的控制器定义，便于构造负例 */
function withCtrlDef(
  blocks: Semantic['blocks'],
  lines: NonNullable<Semantic['subsystems']>[string]['lines'],
  codegen: NonNullable<Semantic['config']['codegen']> = { targets: ['ctrl'] },
  extra?: Partial<Semantic>,
): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: { solver: { type: 'fixed-step-euler' }, codegen },
    subsystems: { def_ctrl: { blocks, lines } },
    ...extra,
  };
}

/* ----------------------------- 主机 C 编译测试 ----------------------------- */

interface CompileRun {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function compileAndRun(
  files: { name: string; content: string }[],
  driver: string,
): CompileRun | undefined {
  const compiler = probeCCompiler();
  if (!compiler) return undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comp-codegen-'));
  try {
    for (const file of files) fs.writeFileSync(path.join(dir, file.name), file.content, 'utf8');
    fs.writeFileSync(path.join(dir, 'driver.c'), driver, 'utf8');
    const gnu = compiler.kind === 'gnu';
    const flags = gnu
      ? ['-std=c99', '-Wall', '-Wextra', '-Werror', '-ffp-contract=off', '-fno-fast-math', '-O0']
      : ['/nologo', '/W4', '/WX', '/fp:precise', '/Od'];
    const srcFiles = [...files.map((f) => f.name).filter((name) => name.endsWith('.c')), 'driver.c'];
    const exe = path.join(dir, 'driver.exe');
    const build = spawnSync(
      compiler.cmd,
      gnu ? [...flags, ...srcFiles, '-lm', '-o', 'driver.exe'] : [...flags, ...srcFiles, `/Fe:${exe}`],
      { cwd: dir, encoding: 'utf8', timeout: 60_000, windowsHide: true },
    );
    if (build.status !== 0) {
      return { ok: false, stdout: build.stdout ?? '', stderr: build.stderr ?? '' };
    }
    const run = spawnSync(gnu ? path.join(dir, 'driver.exe') : exe, [], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    return { ok: run.status === 0, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------------------------- 测试 ---------------------------------- */

describe('组件 C 代码生成：模型契约兼容性', () => {
  it('新增块（TypeSpec / Convert）、dtype 参数与 config.codegen 通过 schema 与 validate', () => {
    const semantic = convertSemantic();
    const doc = { schemaVersion: '0.2', id: 'm1', name: 'convert-demo', semantic };
    expect(formatViolations(validateModelDocument(doc))).toEqual([]);
    const result = validate(semantic, compilerRegistry.blocks);
    expect(
      result.ok,
      JSON.stringify(result.diagnostics.filter((d) => d.severity === 'error')),
    ).toBe(true);
  });
});

describe('组件 C 代码生成：目标校验与范围', () => {
  it('未配置 targets 或缺省 codegen 时不生成文件、不算失败', () => {
    const semantic = piSemantic();
    delete semantic.config.codegen;
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(true);
    expect(result.files).toEqual([]);
    expect(result.skipped).toBe(true);
    const empty = generateSubsystemC99({ ...semantic, config: { ...semantic.config, codegen: { targets: [] } } });
    expect(empty.ok).toBe(true);
    expect(empty.files).toEqual([]);
  });

  it('目标不存在 / 多于一个 / 非 Subsystem 报 E_CODEGEN_TARGET 且不产出文件', () => {
    const base = piSemantic();
    for (const targets of [['missing'], ['ctrl', 'ctrl2']]) {
      const result = generateSubsystemC99({
        ...base,
        config: { ...base.config, codegen: { targets } },
      });
      expect(result.ok).toBe(false);
      expect(hasCode(result.diagnostics, 'E_CODEGEN_TARGET')).toBe(true);
      expect(result.files).toEqual([]);
    }
    const notSub = generateSubsystemC99({
      ...base,
      blocks: [{ id: 'ctrl', type: 'UnitDelay', params: { dtype: 'float32' } }],
    });
    expect(notSub.ok).toBe(false);
    expect(hasCode(notSub.diagnostics, 'E_CODEGEN_TARGET')).toBe(true);
  });

  it('范围内含 Integrator 或 ZOH 报 E_CODEGEN_CONTINUOUS，不产出任何文件', () => {
    for (const type of ['Integrator', 'ZOH'] as const) {
      const semantic = withCtrlDef(
        [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
          { id: 'bad', type, params: {} },
          { id: 'hold', type: 'UnitDelay', params: { dtype: 'float32' } },
          { id: 'out', type: 'Outport', params: { name: 'y' } },
        ],
        [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'bad', port: 'u' } },
          { id: 'l2', from: { block: 'bad', port: 'y' }, to: { block: 'hold', port: 'u' } },
          { id: 'l3', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
        ],
      );
      const result = generateSubsystemC99(semantic);
      expect(result.ok).toBe(false);
      expect(hasCode(result.diagnostics, 'E_CODEGEN_CONTINUOUS')).toBe(true);
      expect(result.files).toEqual([]);
      expect(result.diagnostics.some((d) => d.origin?.blockId === 'bad')).toBe(true);
    }
  });

  it('嵌套子模块中的连续块同样被检出', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'outer' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler' }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        outer: {
          blocks: [{ id: 'inner', type: 'Subsystem', params: { definition: 'innerDef' } }],
          lines: [],
        },
        innerDef: {
          blocks: [
            { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
            { id: 'zi', type: 'ZOH', params: { ts: 0.01 } },
            { id: 'out_y', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [
            { id: 'a', from: { block: 'in_x', port: 'y' }, to: { block: 'zi', port: 'u' } },
            { id: 'b', from: { block: 'zi', port: 'y' }, to: { block: 'out_y', port: 'u' } },
          ],
        },
      },
    };
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_CODEGEN_CONTINUOUS')).toBe(true);
    expect(result.diagnostics.some((d) => d.origin?.blockId === 'inner/zi')).toBe(true);
  });

  it('缺少 Outport 报 E_CODEGEN_PORT', () => {
    const semantic = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'hold', type: 'UnitDelay', params: { dtype: 'float32' } },
      ],
      [{ id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } }],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_CODEGEN_PORT')).toBe(true);
    expect(result.files).toEqual([]);
  });
});

describe('组件 C 代码生成：类型推定', () => {
  it('PI 类控制器生成 float32 类型化 init/step', () => {
    const result = generateSubsystemC99(piSemantic());
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.files.map((f) => f.name)).toEqual(['ctrl.h', 'ctrl.c']);
    const header = result.header!;
    expect(header).toContain('typedef struct {');
    expect(header).toContain('float r;');
    expect(header).toContain('float y;');
    expect(header).toContain('float u;');
    expect(header).toContain('float x_hold_i;');
    expect(header).toContain('void init(State *state);');
    expect(header).toContain('void step(State *state, const In *in, Out *out);');
    expect(header).not.toContain('real_t');
    expect(header).not.toContain('double');
    expect(header).not.toContain('unsigned int n;');
    const source = result.source!;
    expect(source).toContain('state->x_hold_i = 0.25f;');
    expect(source).toContain('0.5f');
    expect(source).toContain('out->u =');
    expect(result.report?.multiRate).toBe(false);
    expect(result.report?.inputTypes).toEqual({ r: 'float32', y: 'float32' });
    expect(result.report?.outputTypes).toEqual({ u: 'float32' });
    expect(result.report?.stateTypes).toEqual({ hold_i: 'float32' });
    expect(result.invariantIssues).toEqual([]);
  });

  it('状态块 / 端口缺少 dtype 报 E_TYPE_MISSING', () => {
    const noStateDtype = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'hold', type: 'UnitDelay', params: { x0: 0, ts: 'default' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    let result = generateSubsystemC99(noStateDtype);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_MISSING')).toBe(true);
    expect(result.files).toEqual([]);

    const noPortDtype = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x' } },
        { id: 'hold', type: 'UnitDelay', params: { dtype: 'float32' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    result = generateSubsystemC99(noPortDtype);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_MISSING')).toBe(true);
  });

  it('跨块类型不一致报 E_TYPE_CONFLICT（需显式 Convert）', () => {
    const semantic = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float64' } },
        { id: 'hold', type: 'UnitDelay', params: { dtype: 'int16' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
    expect(result.files).toEqual([]);
  });

  it('TypeSpec 指定冲突类型报 E_TYPE_CONFLICT；一致则通过', () => {
    expect(generateSubsystemC99(convertSemantic('int16')).ok).toBe(true);
    const bad = generateSubsystemC99(convertSemantic('float32'));
    expect(bad.ok).toBe(false);
    expect(hasCode(bad.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('算子不支持的类型组合报 E_TYPE_UNSUPPORTED（整数 sin）', () => {
    const semantic = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'int32' } },
        { id: 'c', type: 'Compute', params: { body: 'def f(x):\n    return sin(x)' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'c', port: 'x' } },
        { id: 'l2', from: { block: 'c', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_UNSUPPORTED')).toBe(true);
  });

  it('无 dtype 的 Constant 按上下文适配：float32 网络通过并生成 2.0f，冲突网络报错', () => {
    const okSemantic = withCtrlDef(
      [
        { id: 'k', type: 'Constant', params: { value: 2 } },
        { id: 'hold', type: 'UnitDelay', params: { dtype: 'float32', x0: 0 } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    const ok = generateSubsystemC99(okSemantic);
    expect(ok.ok, JSON.stringify(ok.diagnostics)).toBe(true);
    expect(ok.source).toContain('2.0f');

    const badSemantic = withCtrlDef(
      [
        { id: 'k', type: 'Constant', params: { value: 2 } },
        { id: 'h1', type: 'UnitDelay', params: { dtype: 'float32' } },
        { id: 'h2', type: 'UnitDelay', params: { dtype: 'int16' } },
        { id: 'out1', type: 'Outport', params: { name: 'y1' } },
        { id: 'out2', type: 'Outport', params: { name: 'y2' } },
      ],
      [
        { id: 'l1', from: { block: 'k', port: 'y' }, to: { block: 'h1', port: 'u' } },
        { id: 'l2', from: { block: 'k', port: 'y' }, to: { block: 'h2', port: 'u' } },
        { id: 'l3', from: { block: 'h1', port: 'y' }, to: { block: 'out1', port: 'u' } },
        { id: 'l4', from: { block: 'h2', port: 'y' }, to: { block: 'out2', port: 'u' } },
      ],
    );
    const bad = generateSubsystemC99(badSemantic);
    expect(bad.ok).toBe(false);
    expect(hasCode(bad.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('六种整数与浮点/bool 类型都可生成并正确命名 C 类型', () => {
    const types = ['bool', 'int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32', 'float32', 'float64'];
    for (const dtype of types) {
      const blocks = [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype } },
        { id: 'hold', type: 'UnitDelay', params: { dtype, x0: 0 } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ];
      const lines = [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ];
      const result = generateSubsystemC99(withCtrlDef(blocks as Semantic['blocks'], lines));
      expect(result.ok, `${dtype}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      const cTypes: Record<string, string> = {
        bool: 'bool', int8: 'int8_t', int16: 'int16_t', int32: 'int32_t',
        uint8: 'uint8_t', uint16: 'uint16_t', uint32: 'uint32_t',
        float32: 'float', float64: 'double',
      };
      expect(result.header).toContain(`${cTypes[dtype]} x_hold;`);
      expect(result.header).toContain(`${cTypes[dtype]} x;`);
    }
  });
});

describe('组件 C 代码生成：Convert / TypeSpec 与转换语义', () => {
  it('生成饱和转换辅助函数并只发射实际用到的转换', () => {
    const result = generateSubsystemC99(convertSemantic());
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.source).toContain('static inline int16_t conv_float64_int16(float64_t x)'.replace('float64_t', 'double'));
    expect(result.source).toContain('if (!(x == x)) return 0;');
    expect(result.source).toContain('INT16_MIN');
    expect(result.source).toContain('INT16_MAX');
    expect(result.source).not.toContain('conv_int16_float32');
    // TypeSpec 是恒等断言，不生成单独转换函数
    expect(result.header).toContain('int16_t y_sat;');
    expect(result.header).toContain('int16_t y_state;');
  });

  it('主机编译并运行：饱和/截断/NaN 与 1/z 延迟正确', () => {
    const result = generateSubsystemC99(convertSemantic());
    expect(result.ok).toBe(true);
    const driver = [
      '#include <stdio.h>',
      '#include "ctrl.h"',
      'int main(void) {',
      '  State s; In in; Out out;',
      '  init(&s);',
      '  const double xs[5] = {40000.0, -40000.0, 3.9, -2.9, 0.0 / 0.0};',
      '  for (int i = 0; i < 5; ++i) {',
      '    in.x = xs[i];',
      '    step(&s, &in, &out);',
      '    printf("%d %d\\n", (int)out.y_sat, (int)out.y_state);',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    const run = compileAndRun(result.files, driver);
    if (!run) return; // 本机无 C 编译器时仅验证代码结构
    expect(run.ok, run.stderr || run.stdout).toBe(true);
    const rows = run.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/).map(Number));
    expect(rows).toEqual([
      [32767, 0],
      [-32768, 32767],
      [3, -32768],
      [-2, 3],
      [0, -2],
    ]);
  });
});

describe('组件 C 代码生成：组合环与多速率', () => {
  it('不经过 1/z 的组合环报 E_CODEGEN_LOOP', () => {
    const semantic = withCtrlDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'a', type: 'Compute', params: { body: 'def f(x, b):\n    return x + b' } },
        { id: 'b', type: 'Compute', params: { body: 'def f(a):\n    return a + 1.0' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'a', port: 'x' } },
        { id: 'l2', from: { block: 'b', port: 'y' }, to: { block: 'a', port: 'b' } },
        { id: 'l3', from: { block: 'a', port: 'y' }, to: { block: 'b', port: 'a' } },
        { id: 'l4', from: { block: 'a', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_CODEGEN_LOOP')).toBe(true);
  });

  it('多速率：基础 tick = 各周期 GCD，状态按 n % k 门控，计数按 LCM 回零', () => {
    const result = generateSubsystemC99(multiRateSemantic());
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const header = result.header!;
    expect(header).toContain('int32_t x_d1;');
    expect(header).toContain('int32_t x_d2;');
    expect(header).toContain('unsigned int n;');
    const source = result.source!;
    expect(source).toContain('state->n % 2u');
    expect(source).toContain('if (state->n >= 2u) { state->n = 0u; }');
    expect(result.report?.multiRate).toBe(true);
    expect(result.report?.basePeriod).toBeCloseTo(0.01, 12);
    expect(result.report?.lcm).toBe(2);
    expect(result.report?.rates.d1?.k).toBe(1);
    expect(result.report?.rates.d2?.k).toBe(2);
  });

  it('多速率主机运行：d1 每拍更新、d2 每两拍更新（若存在 C 编译器）', () => {
    const result = generateSubsystemC99(multiRateSemantic());
    expect(result.ok).toBe(true);
    const driver = [
      '#include <stdio.h>',
      '#include "ctrl.h"',
      'int main(void) {',
      '  State s; In in; Out out;',
      '  init(&s);',
      '  const int as[4] = {1, 5, 0, 0};',
      '  for (int i = 0; i < 4; ++i) {',
      '    in.a = as[i];',
      '    step(&s, &in, &out);',
      '    printf("%d %d %d\\n", (int)out.y1, (int)out.y2, (int)s.n);',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    const run = compileAndRun(result.files, driver);
    if (!run) return;
    expect(run.ok, run.stderr || run.stdout).toBe(true);
    const rows = run.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+/).map(Number));
    expect(rows).toEqual([
      [2, 10, 1],
      [7, 10, 0],
      [7, 10, 1],
      [7, 10, 0],
    ]);
  });

  it('多速率：两个周期 0.01/0.03 时 LCM=3、d2 k=3', () => {
    const semantic = multiRateSemantic();
    const d2 = semantic.subsystems!.def_ctrl!.blocks.find((b) => b.id === 'd2')!;
    d2.params.ts = 0.03;
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.report?.lcm).toBe(3);
    expect(result.report?.rates.d1?.k).toBe(1);
    expect(result.report?.rates.d2?.k).toBe(3);
    expect(result.source).toContain('state->n % 3u');
    expect(result.source).toContain('if (state->n >= 3u) { state->n = 0u; }');
  });

  it('非法采样周期报 E_CODEGEN_RATE', () => {
    const semantic = multiRateSemantic();
    const d2 = semantic.subsystems!.def_ctrl!.blocks.find((b) => b.id === 'd2')!;
    d2.params.ts = -1;
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_CODEGEN_RATE')).toBe(true);
  });
});

describe('组件 C 代码生成：Goto/From 与嵌套子模块', () => {
  it('Goto/From 别名与嵌套子模块端口正确展平并类型推定', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'outer' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler' }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        outer: {
          blocks: [
            { id: 'in_r', type: 'Inport', params: { name: 'r', dtype: 'float32' } },
            { id: 'inner', type: 'Subsystem', params: { definition: 'innerDef' } },
            { id: 'goto_Y', type: 'Goto', params: { tag: 'Y' } },
            { id: 'from_Y', type: 'From', params: { tag: 'Y' } },
            { id: 'g', type: 'Compute', params: { body: 'def f(a, b):\n    return a + b' } },
            { id: 'out', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [
            { id: 'o1', from: { block: 'in_r', port: 'y' }, to: { block: 'inner', port: 'x' } },
            { id: 'o2', from: { block: 'inner', port: 'z' }, to: { block: 'goto_Y', port: 'u' } },
            { id: 'o3', from: { block: 'from_Y', port: 'y' }, to: { block: 'g', port: 'a' } },
            { id: 'o4', from: { block: 'in_r', port: 'y' }, to: { block: 'g', port: 'b' } },
            { id: 'o5', from: { block: 'g', port: 'y' }, to: { block: 'out', port: 'u' } },
          ],
        },
        innerDef: {
          blocks: [
            { id: 'ci', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
            { id: 'co', type: 'Outport', params: { name: 'z' } },
          ],
          lines: [{ id: 'i1', from: { block: 'ci', port: 'y' }, to: { block: 'co', port: 'u' } }],
        },
      },
    };
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.header).toContain('float r;');
    expect(result.header).toContain('float y;');
    const source = result.source!;
    expect(source).toContain('((float)((in->r) + (in->r)))');
  });
});

describe('组件 C 代码生成：标识符确定性诊断', () => {
  it('块 ID 含路径分隔符 "/" 时阻断并给出 E_CODEGEN_IDENTIFIER', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        def_ctrl: {
          blocks: [{ id: 'a/b', type: 'Constant', params: { value: 1 } }],
          lines: [],
        },
      },
    };
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(codes(result.diagnostics)).toContain('E_CODEGEN_IDENTIFIER');
    expect(result.diagnostics.some((d) => d.path.endsWith('/blocks/0/id'))).toBe(true);
  });

  it('同一子模块定义内重复块 ID 时阻断而非静默覆盖', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 }, codegen: { targets: ['ctrl'] } },
      subsystems: {
        def_ctrl: {
          blocks: [
            { id: 'dup', type: 'Constant', params: { value: 1 } },
            { id: 'dup', type: 'Constant', params: { value: 2 } },
          ],
          lines: [],
        },
      },
    };
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(codes(result.diagnostics)).toContain('E_CODEGEN_IDENTIFIER');
  });

  const localCollisionSemantic = (secondId: string): Semantic => ({
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01 },
      codegen: { targets: ['ctrl'], defaultFloat: 'float64' },
    },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_r', type: 'Inport', params: { name: 'r', dtype: 'float64' } },
          { id: 'calc-1', type: 'Compute', params: { body: 'def f(r):\n    tmp = r + 1\n    return tmp' } },
          { id: secondId, type: 'Compute', params: { body: 'def f(r):\n    tmp = r + 2\n    return tmp' } },
          { id: 'sum', type: 'Compute', params: { body: 'def f(a, b):\n    return a + b' } },
          { id: 'out', type: 'Outport', params: { name: 'y' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_r', port: 'y' }, to: { block: 'calc-1', port: 'r' } },
          { id: 'l2', from: { block: 'in_r', port: 'y' }, to: { block: secondId, port: 'r' } },
          { id: 'l3', from: { block: 'calc-1', port: 'tmp' }, to: { block: 'sum', port: 'a' } },
          { id: 'l4', from: { block: secondId, port: 'tmp' }, to: { block: 'sum', port: 'b' } },
          { id: 'l5', from: { block: 'sum', port: 'y' }, to: { block: 'out', port: 'u' } },
        ],
      },
    },
  });

  it('块 ID 经 sanitize 折叠导致 Compute 局部变量同名时阻断', () => {
    const result = generateSubsystemC99(localCollisionSemantic('calc_1'));
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(false);
    expect(codes(result.diagnostics)).toContain('E_CODEGEN_IDENTIFIER');
    expect(result.diagnostics.some((d) => d.message.includes('loc_calc_1_tmp'))).toBe(true);
  });

  it('含连字符但不碰撞的块 ID 正常生成', () => {
    const result = generateSubsystemC99(localCollisionSemantic('calc_2'));
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.source).toContain('loc_calc_1_tmp');
    expect(result.source).toContain('loc_calc_2_tmp');
  });
});

describe('T4 组件 C99 使能守卫', () => {
  function enabledNestedSemantic(): Semantic {
    return {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: {
        solver: { type: 'fixed-step-euler', h: 0.01 },
        codegen: { targets: ['ctrl'], defaultInt: 'int32', defaultFloat: 'float64' },
      },
      subsystems: {
        def_ctrl: {
          blocks: [
            { id: 'in_en', type: 'Inport', params: { name: 'en', dtype: 'bool' } },
            { id: 'in_u', type: 'Inport', params: { name: 'u', dtype: 'float64' } },
            { id: 'sub1', type: 'Subsystem', params: { definition: 'def_sub' } },
            { id: 'out_y', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [
            { id: 'r1', from: { block: 'in_en', port: 'y' }, to: { block: 'sub1', port: 'en' } },
            { id: 'r2', from: { block: 'in_u', port: 'y' }, to: { block: 'sub1', port: 'u' } },
            { id: 'r3', from: { block: 'sub1', port: 'y_out' }, to: { block: 'out_y', port: 'u' } },
          ],
        },
        def_sub: {
          enable: { statesWhenEnabling: 'reset', disabledOutput: 'reset', initialOutput: 2.5 },
          blocks: [
            { id: 'in_u', type: 'Inport', params: { name: 'u', dtype: 'float64' } },
            { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 1.25, dtype: 'float64' } },
            { id: 'out_y', type: 'Outport', params: { name: 'y_out' } },
          ],
          lines: [
            { id: 's1', from: { block: 'in_u', port: 'y' }, to: { block: 'd1', port: 'u' } },
            { id: 's2', from: { block: 'd1', port: 'y' }, to: { block: 'out_y', port: 'u' } },
          ],
        },
      },
    };
  }

  it('展开嵌套使能子模块并发射活动位、激活重置、受控包裹与禁用输出复位', () => {
    const result = generateSubsystemC99(enabledNestedSemantic());
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    expect(result.header).toContain('bool g_sub1_active;');
    expect(result.header).toContain('bool g_sub1_prev_active;');
    expect(result.header).toContain('double g_sub1_out_y_out;');
    expect(result.source).toContain('state->g_sub1_active = false;');
    expect(result.source).toContain('state->g_sub1_prev_active = false;');
    expect(result.source).toContain('bool g_sub1_active = ((in->en) > 0);');
    expect(result.source).toContain('if (g_sub1_active && !state->g_sub1_prev_active) {');
    expect(result.source).toContain('state->x_sub1_d1 = 1.25;');
    expect(result.source).toContain('if (g_sub1_active) {');
    expect(result.source).toMatch(/double g_sub1_out_y_out = 2\.5;/);
    expect(result.source).toContain('state->g_sub1_prev_active = g_sub1_active;');
    expect(result.source).toContain('state->g_sub1_active = g_sub1_active;');
    const cc = probeCCompiler();
    if (cc) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't4-comp-guard-'));
      try {
        fs.writeFileSync(path.join(dir, 'ctrl.c'), result.source!, 'utf8');
        fs.writeFileSync(path.join(dir, 'ctrl.h'), result.header!, 'utf8');
        const args = cc.kind === 'msvc'
          ? ['/std:c11', '/W4', '/WX', '/c', 'ctrl.c']
          : ['-std=c99', '-Wall', '-Werror', '-ffp-contract=off', '-c', 'ctrl.c', '-o', 'ctrl.o'];
        const compiled = spawnSync(cc.cmd, args, { cwd: dir, encoding: 'utf8' });
        expect(compiled.error).toBeUndefined();
        expect(compiled.status, `${compiled.stdout}\n${compiled.stderr}`).toBe(0);
        const mainC = [
          '#include "ctrl.h"',
          '#include <stdio.h>',
          'int main(void) {',
          '  State s; In in; Out out; int k;',
          '  double en[4] = {0, 1, 0, 1};',
          '  double u[4] = {10, 10, 20, 20};',
          '  init(&s);',
          '  for (k = 0; k < 4; ++k) {',
          '    in.en = (bool)(en[k] != 0); in.u = u[k];',
          '    step(&s, &in, &out);',
          '    printf("%.17g %.17g\\n", out.y, s.x_sub1_d1);',
          '  }',
          '  return 0;',
          '}',
        ].join('\n');
        const exe = process.platform === 'win32' ? 'run_guard.exe' : 'run_guard';
        fs.writeFileSync(path.join(dir, 'main.c'), mainC, 'utf8');
        const linkArgs = cc.kind === 'msvc'
          ? ['/std:c11', '/W4', '/WX', `/Fe:${exe}`, 'main.c', 'ctrl.c']
          : ['-std=c99', '-Wall', '-Werror', '-ffp-contract=off', '-o', exe, 'main.c', 'ctrl.c', '-lm'];
        const linked = spawnSync(cc.cmd, linkArgs, { cwd: dir, encoding: 'utf8' });
        expect(linked.status, `${linked.stdout}\n${linked.stderr}`).toBe(0);
        const run = spawnSync(path.join(dir, exe), [], { cwd: dir, encoding: 'utf8' });
        expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
        const rows = run.stdout.trim().split('\n').map((line) => line.split(' ').map(Number));
        // 禁用步输出回到 initialOutput=2.5；激活首步状态先回 x0 再写入本拍输入
        expect(rows[0]).toEqual([2.5, 1.25]);
        expect(rows[1]).toEqual([10, 10]);
        expect(rows[2]).toEqual([2.5, 10]);
        expect(rows[3]).toEqual([20, 20]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('目标定义自身带 enable 时使能输入置顶且整目标受 g_<targetId>_active 门控', () => {
    const semantic: Semantic = {
      blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
      lines: [],
      boundaries: { inputs: [], constants: {}, outputs: [] },
      config: {
        solver: { type: 'fixed-step-euler', h: 0.01 },
        codegen: { targets: ['ctrl'], defaultFloat: 'float64' },
      },
      subsystems: {
        def_ctrl: {
          enable: { statesWhenEnabling: 'hold', disabledOutput: 'hold', initialOutput: 1.5 },
          blocks: [
            { id: 'in_u', type: 'Inport', params: { name: 'u', dtype: 'float64' } },
            { id: 'd1', type: 'UnitDelay', params: { ts: 'default', x0: 0.5, dtype: 'float64' } },
            { id: 'out_y', type: 'Outport', params: { name: 'y' } },
          ],
          lines: [
            { id: 'l1', from: { block: 'in_u', port: 'y' }, to: { block: 'd1', port: 'u' } },
            { id: 'l2', from: { block: 'd1', port: 'y' }, to: { block: 'out_y', port: 'u' } },
          ],
        },
      },
    };
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    expect(result.header!.indexOf('bool en;')).toBeLessThan(result.header!.indexOf('double u;'));
    expect(result.source).toContain('bool g_ctrl_active = ((in->en) > 0);');
    expect(result.source).toContain('state->g_ctrl_out_y = 1.5;');
    expect(result.source).not.toContain('else { double g_ctrl_out_y');
  });

  it('用户块 ID 与 g_* 守卫内部标识符冲突时报 E_ENABLE_IDENTIFIER', () => {
    const semantic = enabledNestedSemantic();
    const sub = semantic.subsystems!['def_sub']!;
    sub.blocks.push({ id: 'g_sub1_active', type: 'Constant', params: { value: 1 } });
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(codes(result.diagnostics)).toContain('E_ENABLE_IDENTIFIER');
  });
});

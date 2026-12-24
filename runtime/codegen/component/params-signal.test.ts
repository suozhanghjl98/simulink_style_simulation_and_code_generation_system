import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Diagnostic, Semantic } from '../../../packages/contracts/src/index';
import { generateSubsystemC99 } from './index';
import { checkComponentInvariants } from './emit';
import { probeCCompiler } from '../harness/compiler';

function hasCode(diagnostics: readonly Diagnostic[], code: string): boolean {
  return diagnostics.some((d) => d.code === code);
}

type Block = Semantic['blocks'][number];
type Line = NonNullable<Semantic['subsystems']>[string]['lines'][number];

function withDef(
  blocks: Block[],
  lines: Line[],
  options: {
    parameters?: Semantic['parameters'];
    codegen?: NonNullable<Semantic['config']['codegen']>;
  } = {},
): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler' },
      codegen: options.codegen ?? { targets: ['ctrl'] },
    },
    ...(options.parameters ? { parameters: options.parameters } : {}),
    subsystems: { def_ctrl: { blocks, lines } },
  };
}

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comp-params-signal-'));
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

/* ------------------------------ 全局参数 ------------------------------ */

describe('组件 C 代码生成：全局类型化参数', () => {
  it('Compute 与 Constant 引用全局参数：生成 ModelParams 结构体与字段访问', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'c_k', type: 'Constant', params: { value: 'N' } },
        {
          id: 'comp',
          type: 'Compute',
          params: { body: 'def f(x):\n    return add(mul(x, GAIN), INIT)' },
        },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
        { id: 'out_k', type: 'Outport', params: { name: 'k_out' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'comp', port: 'x' } },
        { id: 'l2', from: { block: 'comp', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        { id: 'l3', from: { block: 'c_k', port: 'y' }, to: { block: 'out_k', port: 'u' } },
      ],
      {
        parameters: {
          GAIN: { value: 2.5, type: 'float32' },
          INIT: { value: 1.25, type: 'defaultFloat' },
          N: { value: 4, type: 'defaultInt' },
        },
        codegen: { targets: ['ctrl'], defaultInt: 'int16', defaultFloat: 'float32' },
      },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    const source = result.source!;
    expect(source).toContain('} ModelParams;');
    expect(source).toContain('static const ModelParams model_params = {');
    expect(source).toContain('float GAIN;');
    expect(source).toContain('float INIT;');
    expect(source).toContain('int16_t N;');
    expect(source).toContain('.GAIN = 2.5f,');
    expect(source).toContain('.INIT = 1.25f,');
    expect(source).toContain('.N = ((int16_t)4),');
    expect(source).toContain('model_params.GAIN');
    expect(source).toContain('model_params.INIT');
    expect(source).toContain('model_params.N');
    expect(result.header).not.toContain('ModelParams');
    expect(result.header).toContain('int16_t k_out;');
    expect(result.report?.parameters).toEqual({ GAIN: 'float32', INIT: 'float32', N: 'int16' });
  });

  it('无参数时旧输出保持稳定：不发射 ModelParams', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'hold', type: 'UnitDelay', params: { dtype: 'float32', x0: 0 } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
        { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(true);
    expect(result.source).not.toContain('ModelParams');
    expect(result.source).not.toContain('model_params');
    expect(result.source).not.toContain('SignalStore');
    expect(result.report?.parameters).toEqual({});
  });

  it('Compute 中参数类型与操作数冲突报 E_TYPE_CONFLICT（严格类型）', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'comp', type: 'Compute', params: { body: 'def f(x):\n    return add(x, N)' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'comp', port: 'x' } },
        { id: 'l2', from: { block: 'comp', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
      {
        parameters: { N: { value: 4, type: 'int16' } },
        codegen: { targets: ['ctrl'] },
      },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
    expect(result.files).toEqual([]);
  });

  it('Constant 显式 dtype 与参数类型冲突报 E_TYPE_CONFLICT', () => {
    const semantic = withDef(
      [
        { id: 'c_k', type: 'Constant', params: { value: 'GAIN', dtype: 'int16' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [{ id: 'l1', from: { block: 'c_k', port: 'y' }, to: { block: 'out', port: 'u' } }],
      { parameters: { GAIN: { value: 2, type: 'float32' } } },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('模块参数引用全局参数：UnitDelay.x0 生成带转换的参数访问，ts 参与多速率', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'd1', type: 'UnitDelay', params: { dtype: 'float32', x0: 'INIT', ts: 'TS' } },
        { id: 'd2', type: 'UnitDelay', params: { dtype: 'float32', x0: 0, ts: 0.01 } },
        { id: 'out1', type: 'Outport', params: { name: 'y1' } },
        { id: 'out2', type: 'Outport', params: { name: 'y2' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'd1', port: 'u' } },
        { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'd2', port: 'u' } },
        { id: 'l3', from: { block: 'd1', port: 'y' }, to: { block: 'out1', port: 'u' } },
        { id: 'l4', from: { block: 'd2', port: 'y' }, to: { block: 'out2', port: 'u' } },
      ],
      {
        parameters: {
          INIT: { value: 1.5, type: 'float32' },
          TS: { value: 0.02, type: 'float64' },
        },
      },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const source = result.source!;
    expect(source).toContain('.INIT = 1.5f,');
    expect(source).toContain('.TS = 0.02,');
    expect(source).toContain('state->x_d1 = ((float)(model_params.INIT));');
    expect(source).toContain('state->x_d2 = 0.0f;');
    expect(result.report?.rates.d1?.k).toBe(2);
    expect(result.report?.lcm).toBe(2);
    expect(result.invariantIssues).toEqual([]);
  });

  it('ts: "default" 永不解析为参数；ts 引用 tunable 参数报 E_PARAM；未知参数引用报 E_PARAM', () => {
    const base = (
      ts: unknown,
      x0: unknown = 0,
      parameters: Semantic['parameters'] = { TS: { value: 0.02, type: 'float64' } },
    ): Semantic =>
      withDef(
        [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
          { id: 'd1', type: 'UnitDelay', params: { dtype: 'float32', x0, ts } },
          { id: 'out', type: 'Outport', params: { name: 'y' } },
        ],
        [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'd1', port: 'u' } },
          { id: 'l2', from: { block: 'd1', port: 'y' }, to: { block: 'out', port: 'u' } },
        ],
        { parameters },
      );

    const dflt = generateSubsystemC99(base('default'));
    expect(dflt.ok, JSON.stringify(dflt.diagnostics)).toBe(true);
    expect(dflt.report?.multiRate).toBe(false);

    const tunable = generateSubsystemC99(
      base('TS', 0, { TS: { value: 0.02, type: 'float64', tunable: true } }),
    );
    expect(tunable.ok).toBe(false);
    expect(hasCode(tunable.diagnostics, 'E_PARAM')).toBe(true);
    expect(tunable.files).toEqual([]);

    const unknownX0 = generateSubsystemC99(base('default', 'MISSING'));
    expect(unknownX0.ok).toBe(false);
    expect(hasCode(unknownX0.diagnostics, 'E_PARAM')).toBe(true);

    const unknownTs = generateSubsystemC99(base('NOPE'));
    expect(unknownTs.ok).toBe(false);
    expect(hasCode(unknownTs.diagnostics, 'E_PARAM')).toBe(true);
  });

  it('参数名与旧编译器常量重名 / 参数类型非法报 E_PARAM', () => {
    const dup = withDef(
      [
        { id: 'c_k', type: 'Constant', params: { value: 'KP' } },
        { id: 'out', type: 'Outport', params: { name: 'y' } },
      ],
      [{ id: 'l1', from: { block: 'c_k', port: 'y' }, to: { block: 'out', port: 'u' } }],
      { parameters: { KP: { value: 1, type: 'float32' } } },
    );
    dup.boundaries.constants = { KP: 3 };
    const result = generateSubsystemC99(dup);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_PARAM')).toBe(true);
  });
});

/* ---------------------------- Signal Write / Read ---------------------------- */

function signalLoopModel(
  writeParams: Record<string, unknown>,
  extra: { parameters?: Semantic['parameters']; x0?: unknown; ts?: unknown } = {},
): Semantic {
  return withDef(
    [
      { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
      { id: 'w', type: 'SignalWrite', params: writeParams },
      { id: 'r', type: 'SignalRead', params: { name: writeParams.name } },
      { id: 'out_y', type: 'Outport', params: { name: 'y' } },
    ],
    [
      { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
      { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
    ],
    { parameters: extra.parameters },
  );
}

describe('组件 C 代码生成：Signal Write / Signal Read', () => {
  it('先读后写：SignalStore 结构体、init 初值、step 末尾提交，输出看到旧值', () => {
    const result = generateSubsystemC99(
      signalLoopModel({ name: 'v', dtype: 'float32', x0: 0 }),
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    const source = result.source!;
    expect(source).toContain('} SignalStore;');
    expect(source).toContain('static SignalStore g_signal_store = {0};');
    expect(source).toContain('float v;');
    expect(result.header).not.toContain('g_signal_store');
    expect(source).toContain('g_signal_store.v = 0.0f;');
    expect(source).toContain('const float next_store_v = ((float)(in->x));');
    expect(source).toContain('g_signal_store.v = next_store_v;');
    expect(source).toContain('out->y = ((float)(g_signal_store.v));');
    // 写回在输出赋值之后（step 最末尾），读取先于写回
    const outIdx = source.indexOf('out->y = ((float)(g_signal_store.v));');
    const commitIdx = source.indexOf('g_signal_store.v = next_store_v;');
    expect(outIdx).toBeGreaterThan(0);
    expect(commitIdx).toBeGreaterThan(outIdx);
    const initIdx = source.indexOf('g_signal_store.v = 0.0f;');
    expect(initIdx).toBeGreaterThan(0);
    expect(initIdx).toBeLessThan(source.indexOf('void step('));
    expect(result.report?.signalStores).toEqual({ v: 'float32' });

    const driver = [
      '#include <stdio.h>',
      '#include "ctrl.h"',
      'int main(void) {',
      '  State s; In in; Out out;',
      '  init(&s);',
      '  for (int i = 1; i <= 3; ++i) {',
      '    in.x = (float)i;',
      '    step(&s, &in, &out);',
      '    printf("%.0f\\n", out.y);',
      '  }',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    const run = compileAndRun(result.files, driver);
    if (run) {
      expect(run.ok, run.stderr || run.stdout).toBe(true);
      expect(run.stdout.trim().split(/\r?\n/).map(Number)).toEqual([0, 1, 2]);
    }
  });

  it('Signal Write.x0 引用全局参数：init 使用参数结构体字段并转换到变量类型', () => {
    const semantic = signalLoopModel(
      { name: 'v', dtype: 'float32', x0: 'V0' },
      { parameters: { V0: { value: 2.5, type: 'float64' } } },
    );
    // V0 为 float64，与 float32 变量不冲突（x0 是初值而非信号）
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.source).toContain('g_signal_store.v = ((float)(model_params.V0));');
    expect(result.source).toContain('.V0 = 2.5,');
    expect(result.source).toContain('out->y = ((float)(g_signal_store.v));');
  });

  it('常值输入：常值充当初值且仅在 init 写入一次，不逐拍写回', () => {
    const semantic = withDef(
      [
        { id: 'c', type: 'Constant', params: { value: 5 } },
        { id: 'w', type: 'SignalWrite', params: { name: 'c', dtype: 'int16' } },
        { id: 'r', type: 'SignalRead', params: { name: 'c' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'c', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    const source = result.source!;
    expect(source).toContain('int16_t c;');
    expect(source).toContain('g_signal_store.c = ((int16_t)5);');
    expect(source).not.toContain('next_store_c');
    expect(source.split('g_signal_store.c =').length - 1).toBe(1);
    expect(source.indexOf('g_signal_store.c = ((int16_t)5);')).toBeLessThan(source.indexOf('void step('));
    expect(source).not.toContain('sig_c_y');
    expect(source).toContain('out->y = ((int16_t)(g_signal_store.c));');

    const driver = [
      '#include <stdio.h>',
      '#include "ctrl.h"',
      'int main(void) {',
      '  State s; In in; Out out;',
      '  init(&s);',
      '  for (int i = 0; i < 3; ++i) { step(&s, &in, &out); printf("%d\\n", (int)out.y); }',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    const run = compileAndRun(result.files, driver);
    if (run) {
      expect(run.ok, run.stderr || run.stdout).toBe(true);
      expect(run.stdout.trim().split(/\r?\n/).map(Number)).toEqual([5, 5, 5]);
    }
  });

  it('常值输入来自全局参数：init 读参数结构体字段，变量类型仍由 Signal Write dtype 决定', () => {
    const semantic = withDef(
      [
        { id: 'c', type: 'Constant', params: { value: 'K' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'c', dtype: 'int16' } },
        { id: 'r', type: 'SignalRead', params: { name: 'c' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'c', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
      { parameters: { K: { value: 7, type: 'int16' } } },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const source = result.source!;
    expect(source).toContain('int16_t c;');
    expect(source).toContain('g_signal_store.c = ((int16_t)(model_params.K));');
    expect(source).toContain('.K = ((int16_t)7),');
    expect(source).not.toContain('next_store_c');
    expect(source).not.toContain('sig_c_y');
  });

  it('常值输入来自全局参数：变量类型仍由 Signal Write dtype 决定（初值转换），x0 被忽略', () => {
    const semantic = withDef(
      [
        { id: 'c', type: 'Constant', params: { value: 'K' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'c', dtype: 'float32', x0: 99999 } },
        { id: 'r', type: 'SignalRead', params: { name: 'c' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'c', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
      { parameters: { K: { value: 2.5, type: 'float64' } } },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.header).toContain('float y;');
    expect(result.source).toContain('float c;');
    expect(result.source).toContain('g_signal_store.c = ((float)(model_params.K));');
    expect(result.source).toContain('.K = 2.5,');
    expect(result.source).not.toContain('next_store_c');
  });

  it('同名多个 Signal Write 报 E_SIGNAL_WRITERS', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'w1', type: 'SignalWrite', params: { name: 'v', dtype: 'float32' } },
        { id: 'w2', type: 'SignalWrite', params: { name: 'v', dtype: 'float32' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w1', port: 'u' } },
        { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'w2', port: 'u' } },
        { id: 'l3', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok).toBe(false);
    expect(hasCode(result.diagnostics, 'E_SIGNAL_WRITERS')).toBe(true);
    expect(result.files).toEqual([]);
  });

  it('无写者的 Signal Read：W_SIGNAL_READ_NO_WRITE 警告、输出 0、不生成存储结构体', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'r', type: 'SignalRead', params: { name: 'ghost' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
        { id: 'out_x', type: 'Outport', params: { name: 'x_out' } },
      ],
      [
        { id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_x', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const warning = result.diagnostics.find((d) => d.code === 'W_SIGNAL_READ_NO_WRITE');
    expect(warning?.severity).toBe('warning');
    expect(result.report?.warnings).toContain('W_SIGNAL_READ_NO_WRITE');
    expect(result.source).not.toContain('SignalStore');
    expect(result.source).not.toContain('g_signal_store');
    // 新语义下 Outport 不声明 dtype（不锚定类型），无写者读无下游约束 → 缺省 float64 的 0
expect(result.source).toContain('out->y = ((double)(0.0));');
  });

  it('无写者的 Signal Read 类型由下游上下文确定（int16 状态）', () => {
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'int16' } },
        { id: 'r', type: 'SignalRead', params: { name: 'ghost' } },
        { id: 'd', type: 'UnitDelay', params: { dtype: 'int16', x0: 0 } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'd', port: 'u' } },
        { id: 'l2', from: { block: 'd', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.header).toContain('int16_t x_d;');
    expect(result.source).not.toContain('g_signal_store');
    expect(result.source).toContain('out->y = ((int16_t)(state->x_d));');
  });

  it('写端 dtype 锚定写输入与读输出：跨类型报 E_TYPE_CONFLICT', () => {
    const inputMismatch = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'int16' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    );
    const badInput = generateSubsystemC99(inputMismatch);
    expect(badInput.ok).toBe(false);
    expect(hasCode(badInput.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);

    const readMismatch = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'int16' } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'int16' } },
        { id: 'r', type: 'SignalRead', params: { name: 'v' } },
        { id: 'd', type: 'UnitDelay', params: { dtype: 'float32', x0: 0 } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l2', from: { block: 'r', port: 'y' }, to: { block: 'd', port: 'u' } },
        { id: 'l3', from: { block: 'd', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    );
    const badRead = generateSubsystemC99(readMismatch);
    expect(badRead.ok).toBe(false);
    expect(hasCode(badRead.diagnostics, 'E_TYPE_CONFLICT')).toBe(true);
  });

  it('Signal Write 参数校验：缺 dtype / x0 越界 / 名称非法 / 输入未连接 / 读缺名称', () => {
    const out = { id: 'out_y', type: 'Outport', params: { name: 'y' } } as const;
    const inX = { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } } as const;

    const missingDtype = generateSubsystemC99(
      withDef(
        [inX, { id: 'w', type: 'SignalWrite', params: { name: 'v' } }, out],
        [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
          { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        ],
      ),
    );
    expect(missingDtype.ok).toBe(false);
    expect(hasCode(missingDtype.diagnostics, 'E_TYPE_MISSING')).toBe(true);

    const x0Range = generateSubsystemC99(
      withDef(
        [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'int16' } },
          { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'int16', x0: 99999 } },
          { id: 'out_y', type: 'Outport', params: { name: 'y' } },
        ],
        [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
          { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        ],
      ),
    );
    expect(x0Range.ok).toBe(false);
    expect(hasCode(x0Range.diagnostics, 'E_TYPE_RANGE')).toBe(true);

    const badName = generateSubsystemC99(
      withDef(
        [inX, { id: 'w', type: 'SignalWrite', params: { name: '1bad', dtype: 'float32' } }, out],
        [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w', port: 'u' } },
          { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        ],
      ),
    );
    expect(badName.ok).toBe(false);
    expect(hasCode(badName.diagnostics, 'E_SIGNAL_NAME')).toBe(true);

    const unconnected = generateSubsystemC99(
      withDef(
        [inX, { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float32' } }, out],
        [{ id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } }],
      ),
    );
    expect(unconnected.ok).toBe(false);
    expect(hasCode(unconnected.diagnostics, 'E_SIGNAL_UNCONNECTED')).toBe(true);

    const readNoName = generateSubsystemC99(
      withDef(
        [inX, { id: 'r', type: 'SignalRead', params: {} }, out],
        [
          { id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
          { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        ],
      ),
    );
    expect(readNoName.ok).toBe(false);
    expect(hasCode(readNoName.diagnostics, 'E_SIGNAL_NAME')).toBe(true);
  });

  it('多速率下变量保持值：慢写端仅在采样拍更新', () => {
    // in_x → d_slow(ts=0.02) → SignalWrite v → SignalRead → out_y；base=0.01 → k=2
    const semantic = withDef(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float32' } },
        { id: 'd_slow', type: 'UnitDelay', params: { dtype: 'float32', x0: 0, ts: 0.02 } },
        { id: 'w', type: 'SignalWrite', params: { name: 'v', dtype: 'float32', x0: 0 } },
        { id: 'r', type: 'SignalRead', params: { name: 'v' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
        { id: 'out_d', type: 'Outport', params: { name: 'd_out' } },
        { id: 'd_fast', type: 'UnitDelay', params: { dtype: 'float32', x0: 0, ts: 0.01 } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'd_slow', port: 'u' } },
        { id: 'l2', from: { block: 'd_slow', port: 'y' }, to: { block: 'w', port: 'u' } },
        { id: 'l3', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } },
        { id: 'l4', from: { block: 'd_slow', port: 'y' }, to: { block: 'out_d', port: 'u' } },
        { id: 'l5', from: { block: 'in_x', port: 'y' }, to: { block: 'd_fast', port: 'u' } },
      ],
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.report?.multiRate).toBe(true);
    expect(result.source).toContain('const float next_store_v = ((float)(state->x_d_slow));');
    expect(result.source).toContain('g_signal_store.v = next_store_v;');
    expect(result.invariantIssues).toEqual([]);
  });
});

describe('组件 C 代码生成：不变式白名单', () => {
  it('仅允许 model_params 与 g_signal_store 两处文件级 static', () => {
    const semantic = signalLoopModel(
      { name: 'v', dtype: 'float32', x0: 0 },
      { parameters: { P: { value: 1, type: 'float32' } } },
    );
    const result = generateSubsystemC99(semantic);
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.invariantIssues).toEqual([]);
    // 通过生成器入口间接验证：手工注入其它 static 仍会被拒绝
    expect(checkComponentInvariants('static int hidden = 0;')).toHaveLength(1);
    expect(checkComponentInvariants('static const ModelParams model_params = { .P = 1.0f };')).toEqual([]);
    expect(checkComponentInvariants('static SignalStore g_signal_store = {0};')).toEqual([]);
    expect(checkComponentInvariants('static inline int f(int x) { return x; }')).toEqual([]);
  });
});

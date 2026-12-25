/**
 * T15：C 编译器自动探测与 model_step 主机共享库编译。
 *
 * 探测顺序固定 clang → gcc → cc → cl（04 号文档 T15 卡）。
 * 严格数值口径（通用规则 7 / 03 号 4 节）：
 *   -std=c99 -Wall -Werror -ffp-contract=off -fno-fast-math -O0，
 *   CSE/常量折叠沿用 T00 冻结的规范化顺序，不做 FMA 收缩与重排。
 *
 * 本机无可用 C 编译器时返回 status='skip' 且给出明确原因，绝不抛错使任务失败。
 * 共享库编译成功后再编译一个 CLI 驱动器（Node 不 dlopen，用 stdin/stdout 交换
 * 同一组输入向量），供逐位比对；两个产物都落在 os.tmpdir() 下的独立临时目录。
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { STRICT_NUMERIC_FLAGS } from '@ode/contracts';
import type { GeneratedCFile } from '../c99';
import type { CompileResult, CompilerProbe } from './types';

export const COMPILER_CANDIDATES: readonly string[] = Object.freeze(['clang', 'gcc', 'cc', 'cl']);

/** GNU 类编译器的严格参数；-fno-fast-math 显式禁 fast-math（含 -ffast-math 的全部重排） */
export const GNU_STRICT_FLAGS: readonly string[] = Object.freeze([
  '-std=c99',
  '-Wall',
  '-Werror',
  ...STRICT_NUMERIC_FLAGS.cCompiler,
  '-fno-fast-math',
  '-O0',
]);

/** MSVC 没有 -ffp-contract，使用 /fp:precise 保证 IEEE-754 严格口径 */
export const MSVC_STRICT_FLAGS: readonly string[] = Object.freeze([
  '/nologo',
  '/W4',
  '/WX',
  '/fp:precise',
  '/Od',
]);

function probeOne(cmd: string): CompilerProbe | undefined {
  const isMsvc = cmd === 'cl';
  const result = spawnSync(cmd, isMsvc ? [] : ['--version'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.error) return undefined;
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  // cl 无参数时返回非 0 但打印版本；其余命令要求 --version 正常退出
  if (!isMsvc && result.status !== 0) return undefined;
  if (!text && !isMsvc) return undefined;
  return {
    cmd,
    kind: isMsvc ? 'msvc' : 'gnu',
    version: text.split('\n')[0]?.slice(0, 160) ?? cmd,
  };
}

/** 依次探测 clang → gcc → cc → cl */
export function probeCCompiler(): CompilerProbe | undefined {
  for (const cmd of COMPILER_CANDIDATES) {
    const found = probeOne(cmd);
    if (found) return found;
  }
  return undefined;
}

export function skipReason(probed: readonly string[]): string {
  return `未检测到可用 C 编译器（依次探测 ${probed.join(' / ')} 均不可用）；` +
    'model_step 主机共享库实编译与 CLI 驱动器逐位比对标记 SKIP，' +
    '改以「解释执行两侧 + 生成代码静态结构与语句序列比对」给出可复现证据。';
}

/**
 * 单个 typedef struct 的字段体：[^}]* 禁止跨越右花括号。
 * 用 [\s\S]*? 会从第一个 typedef 一直吃到目标结构体名，把前面结构体
 * （ModelState / ModelIn）的字段误并入后续结构体，生成不存在成员名的 CLI 驱动器。
 */
function structBody(header: string, name: string): string {
  return new RegExp(`typedef\\s+struct\\s*\\{([^}]*)\\}\\s*${name}\\s*;`).exec(header)?.[1] ?? '';
}

/** 结构体里的标量 real_t 字段名（排除数组与 _reserved 填充） */
function scalarFields(body: string): string[] {
  return [...body.matchAll(/\breal_t\s+(\w+)\s*;/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('_reserved'));
}

/**
 * ModelIn 字段名（生成代码的 header 里 typedef struct ... ModelIn）。
 * 标量字段原样返回；数组字段 real_t name[N] 展开为 name[0]…name[N-1]，
 * 与 interpSide.ts latchZoh 的输入键口径一致（驱动 stdin 每行按此顺序供值）。
 */
export function modelInFields(header: string): string[] {
  const body = structBody(header, 'ModelIn');
  const fields: string[] = [];
  for (const match of body.matchAll(/\breal_t\s+(\w+)\s*(?:\[(\d+)\])?\s*;/g)) {
    const [, name, length] = match;
    if (name.startsWith('_reserved')) continue;
    if (length === undefined) {
      fields.push(name);
    } else {
      const size = Number(length);
      for (let k = 0; k < size; k += 1) fields.push(`${name}[${k}]`);
    }
  }
  return fields;
}

/** ModelOut 字段名 */
export function modelOutFields(header: string): string[] {
  return scalarFields(structBody(header, 'ModelOut'));
}

/** ModelState 中 x_d / zoh 的数组长度 */
export function modelStateSizes(header: string): { x_d: number; zoh: number } {
  const body = structBody(header, 'ModelState');
  const size = (name: string): number => {
    const m = new RegExp(`\\breal_t\\s+${name}\\s*\\[(\\d+)\\]`).exec(body);
    return m ? Number(m[1]) : 0;
  };
  return { x_d: size('x_d'), zoh: size('zoh') };
}

/**
 * CLI 驱动器源码：读 stdin 的每步输入向量，调 model_step，输出逐位可解析的观测行。
 * 协议（由 runCompiledDriver 生成文本）：
 *   STEPS <n>
 *   <field0> <field1> ...   （每行一组 ModelIn，行数 = STEPS）
 * 输出：
 *   SEQ <n> OUT <name> <17 位十六进制浮点> ... XD <i> <hex> ... ZOH <i> <hex> ... N <n>
 * 用 %.17g 之外的 %a（C99 十六进制浮点）保证 IEEE-754 位模式逐位可还原。
 */
export function buildDriverSource(files: readonly GeneratedCFile[], modelName = 'model'): string {
  const header = files.find((file) => file.name === `${modelName}.h`);
  const fields = modelInFields(header?.content ?? '');
  const outs = modelOutFields(header?.content ?? '');
  const { x_d, zoh } = modelStateSizes(header?.content ?? '');
  const assigns = fields.map((field, index) => `    in.${field} = v[${index}];`).join('\n');
  const outPrint = outs.map((name) => `    printf(" OUT %s %a", "${name}", (double)out.${name});`).join('\n');
  const xdPrint = Array.from({ length: x_d }, (_, i) =>
    `    printf(" XD %d %a", ${i}, (double)s.x_d[${i}]);`).join('\n');
  const zohPrint = Array.from({ length: zoh }, (_, i) =>
    `    printf(" ZOH %d %a", ${i}, (double)s.zoh[${i}]);`).join('\n');
  return [
    `#include "${modelName}.h"`,
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '',
    'int main(void) {',
    '  ModelState s; ModelIn in = {0}; ModelOut out;',
    `  real_t v[${Math.max(1, fields.length)}] = {0};`,
    '  long steps = 0; long n = 0; int i;',
    '  if (scanf(" STEPS %ld", &steps) != 1) { return 2; }',
    '  model_init(&s, &in);',
    '  for (n = 0; n < steps; ++n) {',
    `    for (i = 0; i < ${fields.length}; ++i) { if (scanf("%lf", &v[i]) != 1) { return 3; } }`,
    assigns,
    '    model_step(&s, &in, &out);',
    '    printf("SEQ %ld", n);',
    outPrint,
    xdPrint,
    zohPrint,
    '    printf(" N %u\\n", s.n);',
    '  }',
    '  return 0;',
    '}',
    '',
  ].join('\n');
}

export interface CompileOptions {
  /** 注入探测结果，便于单测模拟"有编译器"路径 */
  compiler?: CompilerProbe | null;
  workDir?: string;
  modelName?: string;
}

/**
 * 编译 model_step 为主机共享库 + CLI 驱动器。
 * 永不抛错：探测失败 → skip；编译失败 → error（附 stderr 摘要，仍可由上层标记 SKIP）。
 */
export function compileModelStep(
  files: readonly GeneratedCFile[],
  options: CompileOptions = {},
): CompileResult {
  const probed = [...COMPILER_CANDIDATES];
  const compiler = options.compiler === null
    ? undefined
    : (options.compiler ?? probeCCompiler());
  if (!compiler) {
    return {
      status: 'skip',
      probed,
      flags: GNU_STRICT_FLAGS,
      reason: skipReason(probed),
    };
  }
  const modelName = options.modelName ?? 'model';
  const workDir = options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ode-t15-'));
  fs.mkdirSync(workDir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(workDir, file.name), file.content, 'utf8');
  const driverSource = buildDriverSource(files, modelName);
  const driverC = path.join(workDir, 'driver.c');
  fs.writeFileSync(driverC, driverSource, 'utf8');
  const source = path.join(workDir, `${modelName}.c`);
  const flags = compiler.kind === 'msvc' ? MSVC_STRICT_FLAGS : GNU_STRICT_FLAGS;

  const run = (args: readonly string[]): { ok: boolean; output: string } => {
    const result = spawnSync(compiler.cmd, [...args], {
      encoding: 'utf8',
      cwd: workDir,
      timeout: 60_000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      return {
        ok: false,
        output: `${result.error?.message ?? ''} ${result.stdout ?? ''} ${result.stderr ?? ''}`.trim().slice(0, 800),
      };
    }
    return { ok: true, output: '' };
  };

  if (compiler.kind === 'msvc') {
    const lib = path.join(workDir, `${modelName}.dll`);
    const shared = run([...flags, `/LD`, `/Fe:${lib}`, `${modelName}.c`]);
    if (!shared.ok) {
      return { status: 'error', compiler, probed, flags, workDir, reason: `共享库编译失败: ${shared.output}` };
    }
    const exe = path.join(workDir, 'driver.exe');
    const driver = run([...flags, `/Fe:${exe}`, 'driver.c', `${modelName}.c`]);
    return {
      status: driver.ok ? 'ok' : 'error',
      compiler, probed, flags, workDir,
      sharedLibrary: lib,
      ...(driver.ok ? { driver: exe } : {}),
      reason: driver.ok
        ? `使用 ${compiler.cmd} 编译共享库与 CLI 驱动器成功（/fp:precise，禁 fast-math）`
        : `CLI 驱动器编译失败: ${driver.output}`,
    };
  }

  const lib = path.join(workDir, `lib${modelName}.so`);
  const shared = run([
    ...flags, '-fPIC', '-shared', '-o', lib, `${modelName}.c`, '-lm',
  ]);
  if (!shared.ok) {
    return { status: 'error', compiler, probed, flags, workDir, reason: `共享库编译失败: ${shared.output}` };
  }
  // Windows 的 CreateProcess 需要 .exe 后缀，否则 Node spawnSync 无法执行该 CLI 驱动器
  const exe = path.join(workDir, process.platform === 'win32' ? 'driver.exe' : 'driver');
  const driver = run([...flags, '-o', exe, 'driver.c', `${modelName}.c`, '-lm']);
  return {
    status: driver.ok ? 'ok' : 'error',
    compiler, probed, flags, workDir,
    sharedLibrary: lib,
    ...(driver.ok ? { driver: exe } : {}),
    reason: driver.ok
      ? `使用 ${compiler.cmd} 编译共享库与 CLI 驱动器成功（${flags.join(' ')}）`
      : `CLI 驱动器编译失败: ${driver.output}`,
  };
}

/** 运行已编译的 CLI 驱动器；解析 %a 十六进制浮点为 JS number（逐位保真） */
export function buildDriverInput(
  fields: readonly string[],
  inputVectors: readonly Readonly<Record<string, number>>[],
): string {
  const lines = [`STEPS ${inputVectors.length}`];
  for (const vector of inputVectors) {
    lines.push(fields.map((field) => {
      let value = vector[field];
      if (value === undefined) {
        // 数组字段兼容 name_k 键（与 latchZoh 的 name[k] / name_k 口径一致）
        const indexed = /^(\w+)\[(\d+)\]$/.exec(field);
        if (indexed) value = vector[`${indexed[1]}_${indexed[2]}`];
      }
      return String(value ?? 0);
    }).join(' '));
  }
  return `${lines.join('\n')}\n`;
}

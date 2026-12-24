/**
 * 组件 C99 代码生成的可复现诊断样例集。
 *
 * 每个样例都是一个最小合法语义模型，故意触发一种 error / warning / info 诊断；
 * 既作为回归测试，也可作为排查模型问题时的对照样例。
 * 运行：pnpm -w exec vitest run runtime/codegen/component/diagnostics.samples.test.ts
 */
import { describe, expect, it } from 'vitest';
import type { Diagnostic, Semantic } from '../../../packages/contracts/src/index';
import { generateSubsystemC99 } from './index';

type Block = Semantic['blocks'][number];
type SubDef = NonNullable<Semantic['subsystems']>[string];
type Line = SubDef['lines'][number];

function model(
  blocks: Block[],
  lines: Line[] = [],
  extra: { parameters?: Semantic['parameters']; defParameters?: SubDef['parameters'] } = {},
): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.01 },
      codegen: { targets: ['ctrl'], defaultFloat: 'float64' },
    },
    ...(extra.parameters ? { parameters: extra.parameters } : {}),
    subsystems: {
      def_ctrl: {
        ...(extra.defParameters ? { parameters: extra.defParameters } : {}),
        blocks,
        lines,
      },
    },
  };
}

interface DiagnosticSample {
  /** 样例名（同时用于输出清单） */
  name: string;
  /** 触发原因说明 */
  cause: string;
  semantic: Semantic;
  /** 期望诊断码 */
  code: string;
  /** 期望严重度；error 阻断生成，warning/info 不阻断 */
  severity: Diagnostic['severity'];
  /** 诊断消息中应包含的关键字 */
  messageContains: string;
}

/** 两个 Compute 块经 sanitize 折叠后局部变量同名的模型 */
function foldedLocalCollisionModel(): Semantic {
  return model(
    [
      { id: 'in_r', type: 'Inport', params: { name: 'r', dtype: 'float64' } },
      { id: 'calc-1', type: 'Compute', params: { body: 'def f(r):\n    tmp = r + 1\n    return tmp' } },
      { id: 'calc_1', type: 'Compute', params: { body: 'def f(r):\n    tmp = r + 2\n    return tmp' } },
      { id: 'sum', type: 'Compute', params: { body: 'def f(a, b):\n    return add(a, b)' } },
      { id: 'out_y', type: 'Outport', params: { name: 'y' } },
    ],
    [
      { id: 'l1', from: { block: 'in_r', port: 'y' }, to: { block: 'calc-1', port: 'r' } },
      { id: 'l2', from: { block: 'in_r', port: 'y' }, to: { block: 'calc_1', port: 'r' } },
      { id: 'l3', from: { block: 'calc-1', port: 'tmp' }, to: { block: 'sum', port: 'a' } },
      { id: 'l4', from: { block: 'calc_1', port: 'tmp' }, to: { block: 'sum', port: 'b' } },
      { id: 'l5', from: { block: 'sum', port: 'y' }, to: { block: 'out_y', port: 'u' } },
    ],
  );
}

export const DIAGNOSTIC_SAMPLES: readonly DiagnosticSample[] = [
  {
    name: '块 ID 含路径分隔符',
    cause: '块 ID "a/b" 含 "/"，与实例路径拼接分隔符冲突',
    semantic: model([{ id: 'a/b', type: 'Constant', params: { value: 1 } }]),
    code: 'E_CODEGEN_IDENTIFIER',
    severity: 'error',
    messageContains: '路径分隔符',
  },
  {
    name: '同定义内块 ID 重复',
    cause: '同一子模块定义中出现两个 id="dup" 的块',
    semantic: model([
      { id: 'dup', type: 'Constant', params: { value: 1 } },
      { id: 'dup', type: 'Constant', params: { value: 2 } },
    ]),
    code: 'E_CODEGEN_IDENTIFIER',
    severity: 'error',
    messageContains: '重复',
  },
  {
    name: 'Compute 局部变量 C 标识符折叠碰撞',
    cause: 'calc-1 与 calc_1 经 sanitize 均折叠为 calc_1，局部变量 tmp 冲突',
    semantic: foldedLocalCollisionModel(),
    code: 'E_CODEGEN_IDENTIFIER',
    severity: 'error',
    messageContains: 'loc_calc_1_tmp',
  },
  {
    name: '代码生成范围内出现连续块',
    cause: '组件仅支持纯离散内容，出现 Integrator',
    semantic: model([{ id: 'intg', type: 'Integrator', params: {} }]),
    code: 'E_CODEGEN_CONTINUOUS',
    severity: 'error',
    messageContains: '连续内容',
  },
  {
    name: '同名信号变量存在多个写者',
    cause: '两个 Signal Write 块同时写变量 "e"',
    semantic: model(
      [
        { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float64' } },
        { id: 'w1', type: 'SignalWrite', params: { name: 'e', dtype: 'float64', x0: 0 } },
        { id: 'w2', type: 'SignalWrite', params: { name: 'e', dtype: 'float64', x0: 0 } },
      ],
      [
        { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'w1', port: 'u' } },
        { id: 'l2', from: { block: 'in_x', port: 'y' }, to: { block: 'w2', port: 'u' } },
      ],
    ),
    code: 'E_SIGNAL_WRITERS',
    severity: 'error',
    messageContains: '多个 Signal Write 写者',
  },
  {
    name: '无状态组合环',
    cause: 'c1 与 c2 互连且无 1/z 状态隔断',
    semantic: model(
      [
        { id: 'c1', type: 'Compute', params: { body: 'def f(b):\n    return add(b, 1)' } },
        { id: 'c2', type: 'Compute', params: { body: 'def f(a):\n    return add(a, 1)' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [
        { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'a' } },
        { id: 'l2', from: { block: 'c2', port: 'y' }, to: { block: 'c1', port: 'b' } },
        { id: 'l3', from: { block: 'c2', port: 'y' }, to: { block: 'out_y', port: 'u' } },
      ],
    ),
    code: 'E_CODEGEN_LOOP',
    severity: 'error',
    messageContains: '环',
  },
  {
    name: 'Signal Read 无对应 Signal Write（警告）',
    cause: 'Signal Read 引用 "missing"，组件中无同名写者，输出恒 0',
    semantic: model(
      [
        { id: 'r', type: 'SignalRead', params: { name: 'missing' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [{ id: 'l1', from: { block: 'r', port: 'y' }, to: { block: 'out_y', port: 'u' } }],
    ),
    code: 'W_SIGNAL_READ_NO_WRITE',
    severity: 'warning',
    messageContains: '没有对应的 Signal Write',
  },
  {
    name: '局部参数遮蔽同名全局参数（提示）',
    cause: '全局参数 kp 与根目标局部参数 kp 同名，实例值优先',
    semantic: model(
      [
        { id: 'c', type: 'Constant', params: { value: 'kp' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [{ id: 'l1', from: { block: 'c', port: 'y' }, to: { block: 'out_y', port: 'u' } }],
      {
        parameters: { kp: { value: 1.5, type: 'float64' } },
        defParameters: { kp: { type: 'float64', default: 2.5 } },
      },
    ),
    code: 'I_PARAM_SHADOWED',
    severity: 'info',
    messageContains: '遮蔽了更高层的同名参数',
  },
  {
    name: 'From 找不到匹配 Goto（提示）',
    cause: '局部 tag "NO_GOTO" 无对应 Goto，输出恒 0',
    semantic: model(
      [
        { id: 'f', type: 'From', params: { tag: 'NO_GOTO' } },
        { id: 'out_y', type: 'Outport', params: { name: 'y' } },
      ],
      [{ id: 'l1', from: { block: 'f', port: 'y' }, to: { block: 'out_y', port: 'u' } }],
    ),
    code: 'I_FROM_NO_GOTO',
    severity: 'info',
    messageContains: '找不到匹配的 Goto',
  },
];

describe('组件 C99 诊断样例集', () => {
  for (const sample of DIAGNOSTIC_SAMPLES) {
    it(`${sample.severity.toUpperCase()} ${sample.code}：${sample.name}`, () => {
      const result = generateSubsystemC99(sample.semantic);
      const hit = result.diagnostics.find(
        (d) => d.code === sample.code && d.severity === sample.severity,
      );
      expect(hit, `期望诊断 ${sample.code}：${JSON.stringify(result.diagnostics)}`).toBeDefined();
      expect(hit!.message).toContain(sample.messageContains);
      if (sample.severity === 'error') {
        expect(result.ok).toBe(false);
        expect(result.files).toEqual([]);
      } else {
        expect(result.ok).toBe(true);
        expect(result.files.length).toBeGreaterThan(0);
      }
    });
  }

  it('输出样例诊断清单（便于人工核对）', () => {
    const lines = DIAGNOSTIC_SAMPLES.map((sample) => {
      const result = generateSubsystemC99(sample.semantic);
      const hit = result.diagnostics.find((d) => d.code === sample.code);
      return `${sample.severity.toUpperCase()} | ${hit?.code} | ok=${result.ok} | ${hit?.path} | ${hit?.message}`;
    });
    console.info('\n' + lines.join('\n'));
    expect(lines).toHaveLength(DIAGNOSTIC_SAMPLES.length);
  });
});

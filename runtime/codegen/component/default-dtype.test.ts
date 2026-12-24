import { describe, expect, it } from 'vitest';
import type { Semantic } from '../../../packages/contracts/src/index';
import { generateSubsystemC99 } from './index';

/** 最小组件：Inport → 1/z → Outport，Inport 与 1/z 的 dtype 使用同一选择值（输出由上游推断） */
function stateModel(dtype: string, codegen: { targets: string[]; defaultInt?: 'int8' | 'int16' | 'int32' | 'uint8' | 'uint16' | 'uint32'; defaultFloat?: 'float32' | 'float64' }): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: { solver: { type: 'fixed-step-euler' }, codegen },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype } },
          { id: 'hold', type: 'UnitDelay', params: { dtype, x0: 0 } },
          { id: 'out', type: 'Outport', params: { name: 'y' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'hold', port: 'u' } },
          { id: 'l2', from: { block: 'hold', port: 'y' }, to: { block: 'out', port: 'u' } },
        ],
      },
    },
  };
}

/** float64 输入 → Convert(to) → Outport（输出类型由 Convert.to 推断） */
function convertModel(to: string, codegen: { targets: string[]; defaultInt?: 'int8' | 'int16' | 'int32' | 'uint8' | 'uint16' | 'uint32'; defaultFloat?: 'float32' | 'float64' }): Semantic {
  return {
    blocks: [{ id: 'ctrl', type: 'Subsystem', params: { definition: 'def_ctrl' } }],
    lines: [],
    boundaries: { inputs: [], constants: {}, outputs: [] },
    config: { solver: { type: 'fixed-step-euler' }, codegen },
    subsystems: {
      def_ctrl: {
        blocks: [
          { id: 'in_x', type: 'Inport', params: { name: 'x', dtype: 'float64' } },
          { id: 'conv', type: 'Convert', params: { to } },
          { id: 'out', type: 'Outport', params: { name: 'y' } },
        ],
        lines: [
          { id: 'l1', from: { block: 'in_x', port: 'y' }, to: { block: 'conv', port: 'u' } },
          { id: 'l2', from: { block: 'conv', port: 'y' }, to: { block: 'out', port: 'u' } },
        ],
      },
    },
  };
}

describe('dtype 选择值 defaultFloat / defaultInt 的解析', () => {
  it('defaultFloat 按 config.codegen.defaultFloat 解析（float32）', () => {
    const result = generateSubsystemC99(
      stateModel('defaultFloat', { targets: ['ctrl'], defaultFloat: 'float32' }),
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.header).toContain('float x_hold;');
    expect(result.header).toContain('float x;');
  });

  it('defaultInt 按 config.codegen.defaultInt 解析（int16）', () => {
    const result = generateSubsystemC99(
      stateModel('defaultInt', { targets: ['ctrl'], defaultInt: 'int16' }),
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.header).toContain('int16_t x_hold;');
    expect(result.header).toContain('int16_t x;');
  });

  it('未配置 defaultFloat / defaultInt 时回退 float64 / int32', () => {
    const floatResult = generateSubsystemC99(stateModel('defaultFloat', { targets: ['ctrl'] }));
    expect(floatResult.ok, JSON.stringify(floatResult.diagnostics)).toBe(true);
    expect(floatResult.header).toContain('double x_hold;');
    expect(floatResult.header).toContain('double x;');

    const intResult = generateSubsystemC99(stateModel('defaultInt', { targets: ['ctrl'] }));
    expect(intResult.ok, JSON.stringify(intResult.diagnostics)).toBe(true);
    expect(intResult.header).toContain('int32_t x_hold;');
    expect(intResult.header).toContain('int32_t x;');
  });

  it('Convert.to 使用 defaultInt 时生成对应饱和转换', () => {
    const result = generateSubsystemC99(
      convertModel('defaultInt', { targets: ['ctrl'], defaultInt: 'int16' }),
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.source).toContain('conv_float64_int16');
  });
});

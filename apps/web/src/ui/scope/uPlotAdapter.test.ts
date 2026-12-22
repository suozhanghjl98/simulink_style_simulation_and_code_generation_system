/**
 * 真实 uPlot 适配器的接线形状校验。
 * uPlot 构造器在 node 环境用 mock 替代（DOM/Canvas 无关），
 * 验证 AlignedData 列序与 setSeries 索引与 uPlot 契约一致。
 */
import { describe, expect, it, vi } from 'vitest';

const { instances } = vi.hoisted(() => ({ instances: [] as MockPlot[] }));

interface MockPlot {
  opts: { series: unknown[] };
  data: unknown;
  target: unknown;
  setData: ReturnType<typeof vi.fn>;
  setSeries: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

vi.mock('uplot', () => ({
  default: class {
    opts: unknown;
    data: unknown;
    target: unknown;
    setData = vi.fn();
    setSeries = vi.fn();
    destroy = vi.fn();

    constructor(opts: unknown, data: unknown, target: unknown) {
      this.opts = opts;
      this.data = data;
      this.target = target;
      instances.push(this as unknown as MockPlot);
    }
  },
}));

import { createUPlotAdapter } from './uPlotAdapter';
import type { AlignedData } from './types';

describe('createUPlotAdapter', () => {
  it('value 模式一条 series，setData 透传 AlignedData 且不重置比例尺', () => {
    const adapter = createUPlotAdapter({ target: {} as HTMLElement, signalId: 'l1', mode: 'value' });
    const plot = instances[0];
    expect(plot.opts.series).toHaveLength(2);
    const data: AlignedData = [[0, 1], [2, 3]];
    adapter.setData(data);
    expect(plot.setData).toHaveBeenCalledWith(data, false);
    adapter.setSeriesShown?.(1, false);
    expect(plot.setSeries).toHaveBeenCalledWith(1, { show: false });
    adapter.destroy?.();
    expect(plot.destroy).toHaveBeenCalled();
  });

  it('envelope 模式生成 min/max 两条 series，对应 AlignedData 的第 1、2 列', () => {
    const adapter = createUPlotAdapter({ target: {} as HTMLElement, signalId: 'l2', mode: 'envelope' });
    const plot = instances[1];
    expect(plot.opts.series).toHaveLength(3);
    const data: AlignedData = [[0, 1], [-1, -2], [5, 1e6]];
    adapter.setData(data, true);
    expect(plot.setData).toHaveBeenCalledWith(data, true);
    adapter.setSeriesShown?.(2, true);
    expect(plot.setSeries).toHaveBeenCalledWith(2, { show: true });
  });
});

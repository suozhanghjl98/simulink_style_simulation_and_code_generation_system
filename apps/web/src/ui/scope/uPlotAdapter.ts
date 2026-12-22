/**
 * 真实 uPlot 绘制适配器（浏览器 / T24 集成时使用）。
 *
 * 单测在 node 环境用 mock 适配器替代，因此本文件只在 DOM 可用时被调用；
 * 控制器本身不 import 本文件，保证绘制层可替换。
 */
import uPlot from 'uplot';
import type { AlignedData, ScopeAdapter, SignalMode } from './types';

export interface UPlotAdapterOptions {
  target: HTMLElement;
  signalId: string;
  mode: SignalMode;
  width?: number;
  height?: number;
}

/** envelope 生成 min/max 两条 series，value 生成一条；与 AlignedData 列序一致。 */
export function createUPlotAdapter(options: UPlotAdapterOptions): ScopeAdapter {
  // uPlot 不会给未声明 stroke 的 series 画可见曲线，必须显式指定颜色与线宽
  const MIN_COLOR = '#2f6bd8';
  const MAX_COLOR = '#e07b39';
  const series: uPlot.Series[] = options.mode === 'envelope'
    ? [
        {},
        { label: `${options.signalId} min`, stroke: MIN_COLOR, width: 1.5 },
        { label: `${options.signalId} max`, stroke: MAX_COLOR, width: 1.5 },
      ]
    : [{}, { label: options.signalId, stroke: MIN_COLOR, width: 1.5 }];
  const plot = new uPlot(
    {
      width: options.width ?? 600,
      height: options.height ?? 240,
      scales: { x: { time: false } },
      series,
    },
    [[]] as uPlot.AlignedData,
    options.target,
  );
  return {
    setData(data: AlignedData, resetScales = false): void {
      plot.setData(data as uPlot.AlignedData, resetScales);
    },
    setSeriesShown(seriesIdx: number, show: boolean): void {
      plot.setSeries(seriesIdx, { show });
    },
    destroy(): void {
      plot.destroy();
    },
  };
}

/**
 * 绘图数据装配纯函数：标签、手动范围、线型、series 规划、多曲线对齐与 envelope 展开。
 *
 * 数据列由 ScopeController（mock 适配器）接收的 mock Frame 产生，不做插值/重采样。
 */
import { describe, expect, it } from 'vitest';
import { ScopeController } from './scopeController';
import {
  buildPanelPlotData,
  buildSeriesSpecs,
  dashPattern,
  panelStructureKey,
  resolveManualRange,
  seriesModeOf,
  signalLabel,
} from './plotModel';
import { createPlotWorkspaceStore } from './plotWorkspace';
import {
  AdapterHub,
  defaultProbes,
  envelopeSignal,
  mockFrame,
  mockSemantic,
  valueSignal,
} from './scopeFixtures';
import type { PlotPanel } from './plotWorkspace';
import type { SignalCatalog } from './types';

const catalog: SignalCatalog = {
  probes: [
    { id: 'p0', label: '角度 theta', lineId: 'l1', enabled: true },
    { id: 'obs_1', label: '角速度', seriesId: 'obs_omega', lineId: 'L5', enabled: true },
  ],
  lines: [{ id: 'l1' }, { id: 'l2' }],
};

function panelOf(patch: Partial<PlotPanel> = {}): PlotPanel {
  return {
    id: 'panel-1',
    title: '绘图面板 1',
    xLabel: '',
    yLabel: '',
    xRange: { mode: 'auto' },
    yRange: { mode: 'auto' },
    showGrid: true,
    showLegend: true,
    background: '#ffffff',
    height: 220,
    tool: 'box',
    curves: [],
    ...patch,
  };
}

describe('plotModel 纯函数', () => {
  it('signalLabel 优先探针 label，其次连线 id / 原始 id', () => {
    expect(signalLabel(catalog, 'l1')).toBe('角度 theta');
    expect(signalLabel(catalog, 'obs_omega')).toBe('角速度');
    expect(signalLabel(catalog, 'l2')).toBe('l2');
    expect(signalLabel(catalog, 'unknown-signal')).toBe('unknown-signal');
  });

  it('resolveManualRange：仅手动模式且 min/max 有限且 max > min 时生效', () => {
    expect(resolveManualRange({ mode: 'auto', min: 0, max: 1 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual' })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: 0 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', max: 1 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: Number.NaN, max: 1 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: 0, max: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: 1, max: 1 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: 2, max: 1 })).toBeUndefined();
    expect(resolveManualRange({ mode: 'manual', min: -2, max: 3 })).toEqual([-2, 3]);
  });

  it('dashPattern 映射四种线型，实线返回 undefined', () => {
    expect(dashPattern('solid')).toBeUndefined();
    expect(dashPattern('dashed')).toEqual([7, 4]);
    expect(dashPattern('dotted')).toEqual([1.5, 3]);
    expect(dashPattern('dash-dot')).toEqual([7, 3, 1.5, 3]);
  });

  it('buildSeriesSpecs：value 一条；envelope 展开 min/max 且共用曲线样式', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create });
    scope.configure(mockSemantic(defaultProbes()));

    const panel = panelOf({
      curves: [
        {
          signalId: 'l1',
          color: '#123456',
          width: 2,
          lineStyle: 'dashed',
          showMarkers: true,
          markerSize: 5,
          markerShape: 'filled-circle',
        },
        {
          signalId: 'l2',
          color: '#abcdef',
          width: 3,
          lineStyle: 'dotted',
          showMarkers: false,
          markerSize: 4,
          markerShape: 'filled-circle',
        },
      ],
    });
    expect(seriesModeOf(scope, 'l1')).toBe('value');
    expect(seriesModeOf(scope, 'l2')).toBe('value');
    let specs = buildSeriesSpecs(panel, catalog, scope);
    expect(specs.map((spec) => [spec.signalId, spec.part, spec.label])).toEqual([
      ['l1', 'value', '角度 theta'],
      ['l2', 'value', 'l2'],
    ]);
    expect(specs[0]).toMatchObject({
      color: '#123456',
      width: 2,
      lineStyle: 'dashed',
      showMarkers: true,
      markerSize: 5,
      markerShape: 'filled-circle',
      mode: 'value',
    });

    scope.onFrame(mockFrame(0, [envelopeSignal('x1', [0], [-1], [1])]));
    expect(seriesModeOf(scope, 'l2')).toBe('envelope');
    specs = buildSeriesSpecs(panel, catalog, scope);
    expect(specs.map((spec) => [spec.signalId, spec.part, spec.label])).toEqual([
      ['l1', 'value', '角度 theta'],
      ['l2', 'min', 'l2 (min)'],
      ['l2', 'max', 'l2 (max)'],
    ]);
    expect(specs[1]).toMatchObject({ color: '#abcdef', width: 3, lineStyle: 'dotted', mode: 'envelope' });
    expect(specs[2]).toMatchObject({ color: '#abcdef', width: 3, lineStyle: 'dotted', mode: 'envelope' });
  });

  it('panelStructureKey 仅随绘图结构/样式/轴标签/范围变化，不随标题与工具变化', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create });
    scope.configure(mockSemantic(defaultProbes()));
    const base = panelOf({
      curves: [
        {
          signalId: 'l1',
          color: '#2f6bd8',
          width: 1.5,
          lineStyle: 'solid',
          showMarkers: false,
          markerSize: 4,
          markerShape: 'filled-circle',
        },
      ],
    });
    const key = panelStructureKey(base, catalog, scope);
    expect(panelStructureKey({ ...base, title: '改名' }, catalog, scope)).toBe(key);
    expect(panelStructureKey({ ...base, tool: 'pan' }, catalog, scope)).toBe(key);
    expect(panelStructureKey({ ...base, height: 360 }, catalog, scope)).toBe(key);
    expect(panelStructureKey({ ...base, xLabel: 't' }, catalog, scope)).not.toBe(key);
    expect(panelStructureKey({ ...base, yLabel: 'y' }, catalog, scope)).not.toBe(key);
    expect(panelStructureKey({ ...base, background: '#000000' }, catalog, scope)).not.toBe(key);
    expect(panelStructureKey({ ...base, showGrid: false }, catalog, scope)).not.toBe(key);
    expect(panelStructureKey({ ...base, showLegend: false }, catalog, scope)).not.toBe(key);
    expect(panelStructureKey({ ...base, xRange: { mode: 'manual', min: 0, max: 1 } }, catalog, scope)).not.toBe(key);
    expect(
      panelStructureKey(
        { ...base, curves: [{ ...base.curves[0], lineStyle: 'dashed' }] },
        catalog,
        scope,
      ),
    ).not.toBe(key);
    expect(
      panelStructureKey(
        { ...base, curves: [{ ...base.curves[0], showMarkers: true, markerSize: 7 }] },
        catalog,
        scope,
      ),
    ).not.toBe(key);
    expect(
      panelStructureKey(
        { ...base, curves: [{ ...base.curves[0], showMarkers: true, markerShape: 'hollow-square' }] },
        catalog,
        scope,
      ),
    ).not.toBe(key);
  });

  it('buildPanelPlotData：多曲线共用最长 t 列，缺失时间点填 NaN 不插值', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create, retainAll: true });
    scope.configure(mockSemantic(defaultProbes()));
    scope.onFrame(mockFrame(0, [
      valueSignal('x0', [0, 1], [1, 2]),
      valueSignal('x1', [1, 2, 3], [10, 20, 30]),
    ]));
    const panel = panelOf({
      curves: [
        { signalId: 'l1', color: '#111111', width: 1.5, lineStyle: 'solid', showMarkers: false, markerSize: 4, markerShape: 'filled-circle' },
        { signalId: 'l2', color: '#222222', width: 1.5, lineStyle: 'solid', showMarkers: false, markerSize: 4, markerShape: 'filled-circle' },
      ],
    });
    const data = buildPanelPlotData(scope, panel);
    expect(data).toHaveLength(3);
    // 共用最长信号 l2 的 t 列；l1 仅在精确时间点匹配，缺失填 NaN
    expect(data[0]).toEqual([1, 2, 3]);
    expect(data[1][0]).toBe(2);
    expect(data[1][1]).toBeNaN();
    expect(data[1][2]).toBeNaN();
    expect(data[2]).toEqual([10, 20, 30]);
  });

  it('buildPanelPlotData：envelope 展开为 min/max 两列并与 value 曲线对齐', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create, retainAll: true });
    scope.configure(mockSemantic(defaultProbes()));
    scope.onFrame(mockFrame(0, [
      valueSignal('x0', [0], [1]),
      envelopeSignal('x1', [1, 2], [-10, -20], [10, 20]),
    ]));
    const panel = panelOf({
      curves: [
        { signalId: 'l1', color: '#111111', width: 1.5, lineStyle: 'solid', showMarkers: false, markerSize: 4, markerShape: 'filled-circle' },
        { signalId: 'l2', color: '#222222', width: 2, lineStyle: 'dashed', showMarkers: true, markerSize: 5, markerShape: 'filled-circle' },
      ],
    });
    const data = buildPanelPlotData(scope, panel);
    expect(data).toHaveLength(4); // x + l1 value + l2 min + l2 max
    // 共用最长信号 l2(envelope) 的 t 列 [1, 2]；l1 只有 t=0，对齐后两列均为 NaN
    expect(data[0]).toEqual([1, 2]);
    expect(data[1][0]).toBeNaN();
    expect(data[1][1]).toBeNaN();
    expect(data[2]).toEqual([-10, -20]);
    expect(data[3]).toEqual([10, 20]);
  });

  it('buildPanelPlotData：无曲线或无数据返回空列占位 [[]]', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create });
    scope.configure(mockSemantic(defaultProbes()));
    expect(buildPanelPlotData(scope, panelOf())).toEqual([[]]);
    const curve = { signalId: 'l1', color: '#111111', width: 1.5, lineStyle: 'solid' as const, showMarkers: false, markerSize: 4, markerShape: 'filled-circle' as const };
    expect(buildPanelPlotData(scope, panelOf({ curves: [curve] }))).toEqual([[]]);
    // 曲线尚未采集数据时也返回空列占位，不抛错
    scope.onFrame(mockFrame(0, [valueSignal('x0', [0], [1])]));
    const missing = { ...curve, signalId: 'l2' };
    expect(buildPanelPlotData(scope, panelOf({ curves: [missing] }))).toEqual([[]]);
  });

  it('样式写入 workspace 后可被 buildPanelPlotData 使用同一曲线集合', () => {
    const hub = new AdapterHub();
    const scope = new ScopeController({ createAdapter: hub.create, retainAll: true });
    scope.configure(mockSemantic(defaultProbes()));
    scope.onFrame(mockFrame(0, [valueSignal('x0', [0, 1], [3, 4])]));
    const workspace = createPlotWorkspaceStore();
    workspace.syncCatalog(scope.getCatalog());
    workspace.setCurveEnabled('panel-1', 'l2', true);
    workspace.updateCurve('panel-1', 'l1', { lineStyle: 'dash-dot' });
    const data = buildPanelPlotData(scope, workspace.getActivePanel());
    // l1 有数据、l2 尚未采集数据 -> NaN 列
    expect(data[0]).toEqual([0, 1]);
    expect(data[1]).toEqual([3, 4]);
    expect(data[2][0]).toBeNaN();
    expect(data[2][1]).toBeNaN();
  });
});

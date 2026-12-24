/**
 * 绘图面板工作区 store：面板数量、选中面板、独立曲线集合与样式设置。
 *
 * 纯 UI 状态单测，不依赖 uPlot / DOM；数据采集由 ScopeController 独立负责。
 */
import { describe, expect, it } from 'vitest';
import {
  CURVE_COLORS,
  PANEL_DEFAULT_HEIGHT,
  PANEL_MAX_COUNT,
  PANEL_MAX_HEIGHT,
  PANEL_MIN_COUNT,
  PANEL_MIN_HEIGHT,
  createPlotWorkspaceStore,
} from './plotWorkspace';
import { buildSignalCatalog } from './signals';
import { defaultProbes, mockSemantic } from './scopeFixtures';
import type { LineDashStyle, MarkerShape, PlotTool } from './plotWorkspace';
import type { SignalCatalog } from './types';

function catalog(): SignalCatalog {
  return buildSignalCatalog(mockSemantic(defaultProbes()));
}

describe('plotWorkspace：面板与曲线状态', () => {
  it('默认 1 个面板，样式与轴范围默认为自动/浅色背景', () => {
    const store = createPlotWorkspaceStore();
    const state = store.getState();
    expect(state.panels).toHaveLength(1);
    expect(state.activePanelId).toBe('panel-1');
    const panel = store.getActivePanel();
    expect(panel.id).toBe('panel-1');
    expect(panel.title).toBe('绘图面板 1');
    expect(panel.xLabel).toBe('');
    expect(panel.yLabel).toBe('');
    expect(panel.xRange).toEqual({ mode: 'auto' });
    expect(panel.yRange).toEqual({ mode: 'auto' });
    expect(panel.showGrid).toBe(true);
    expect(panel.showLegend).toBe(true);
    expect(panel.background).toBe('#ffffff');
    expect(panel.height).toBe(PANEL_DEFAULT_HEIGHT);
    expect(panel.tool).toBe('box');
    expect(panel.curves).toEqual([]);
  });

  it('setPanelCount 增减面板并在范围内钳制，active 始终指向现存面板', () => {
    const store = createPlotWorkspaceStore();
    store.setPanelCount(2);
    expect(store.getState().panels.map((panel) => panel.id)).toEqual(['panel-1', 'panel-2']);
    expect(store.getActivePanel().id).toBe('panel-1');

    store.selectPanel('panel-2');
    expect(store.getActivePanel().id).toBe('panel-2');
    store.selectPanel('ghost');
    expect(store.getActivePanel().id).toBe('panel-2');

    store.setPanelCount(1);
    expect(store.getState().panels.map((panel) => panel.id)).toEqual(['panel-1']);
    expect(store.getActivePanel().id).toBe('panel-1'); // 移除激活面板后回落到最后一个

    store.setPanelCount(0);
    expect(store.getState().panels).toHaveLength(PANEL_MIN_COUNT);
    store.setPanelCount(99);
    expect(store.getState().panels).toHaveLength(PANEL_MAX_COUNT);
    store.setPanelCount(Number.NaN);
    expect(store.getState().panels).toHaveLength(PANEL_MAX_COUNT);

    store.selectPanel('panel-3');
    store.setPanelCount(2);
    expect(store.getActivePanel().id).toBe('panel-2');
  });

  it('不同面板的曲线集合与样式互相独立', () => {
    const store = createPlotWorkspaceStore();
    store.setPanelCount(2);
    store.setCurveEnabled('panel-1', 'l1', true);
    store.setCurveEnabled('panel-2', 'l2', true);
    expect(store.getState().panels[0].curves.map((curve) => curve.signalId)).toEqual(['l1']);
    expect(store.getState().panels[1].curves.map((curve) => curve.signalId)).toEqual(['l2']);

    store.updateCurve('panel-1', 'l1', { color: '#ff0000', showMarkers: true });
    expect(store.getState().panels[0].curves[0].color).toBe('#ff0000');
    expect(store.getState().panels[0].curves[0].showMarkers).toBe(true);
    // 面板 2 的同名曲线/其它曲线不受影响
    store.setCurveEnabled('panel-2', 'l1', true);
    expect(store.getState().panels[1].curves[0].color).toBe(CURVE_COLORS[0]);
    expect(store.getState().panels[1].curves[0].showMarkers).toBe(false);

    store.setCurveEnabled('panel-2', 'l2', false);
    expect(store.getState().panels[1].curves.map((curve) => curve.signalId)).toEqual(['l1']);
    expect(store.getState().panels[0].curves.map((curve) => curve.signalId)).toEqual(['l1']);
  });

  it('setSignalsEnabled 支持分组/根节点整组选择与取消，重复启用不重复添加', () => {
    const store = createPlotWorkspaceStore();
    store.setSignalsEnabled('panel-1', ['obs_a', 'obs_b', 'obs_c'], true);
    expect(store.getActivePanel().curves.map((curve) => curve.signalId)).toEqual([
      'obs_a',
      'obs_b',
      'obs_c',
    ]);
    const colors = store.getActivePanel().curves.map((curve) => curve.color);
    expect(new Set(colors).size).toBe(3);
    store.setSignalsEnabled('panel-1', ['obs_a', 'obs_b'], true);
    expect(store.getActivePanel().curves).toHaveLength(3);
    store.setSignalsEnabled('panel-1', ['obs_b'], false);
    expect(store.getActivePanel().curves.map((curve) => curve.signalId)).toEqual(['obs_a', 'obs_c']);
    store.setSignalsEnabled('panel-1', ['obs_a', 'obs_b', 'obs_c'], true);
    expect(
      new Set(store.getActivePanel().curves.map((curve) => curve.signalId)),
    ).toEqual(new Set(['obs_a', 'obs_b', 'obs_c']));
    expect(store.getActivePanel().curves).toHaveLength(3);
    // 未知面板忽略
    store.setSignalsEnabled('ghost', ['obs_d'], true);
    expect(store.getState().panels[0].curves).toHaveLength(3);
  });

  it('updatePanel 设置标题/轴标签/轴范围/显示选项/背景与工具', () => {
    const store = createPlotWorkspaceStore();
    store.updatePanel('panel-1', {
      title: '相轨迹',
      xLabel: 't (s)',
      yLabel: 'theta (rad)',
      showGrid: false,
      showLegend: false,
      background: '#fff4e6',
      height: 360.4,
    });
    let panel = store.getActivePanel();
    expect(panel.title).toBe('相轨迹');
    expect(panel.xLabel).toBe('t (s)');
    expect(panel.yLabel).toBe('theta (rad)');
    expect(panel.showGrid).toBe(false);
    expect(panel.showLegend).toBe(false);
    expect(panel.background).toBe('#fff4e6');
    expect(panel.height).toBe(360);

    store.updatePanel('panel-1', { xRange: { mode: 'manual', min: -1, max: 5 } });
    store.updatePanel('panel-1', { yRange: { mode: 'manual', min: -2 } });
    panel = store.getActivePanel();
    expect(panel.xRange).toEqual({ mode: 'manual', min: -1, max: 5 });
    expect(panel.yRange).toEqual({ mode: 'manual', min: -2, max: undefined });

    // 清空边界与切回自动
    store.updatePanel('panel-1', { xRange: { min: undefined, max: 8 } });
    expect(store.getActivePanel().xRange).toEqual({ mode: 'manual', min: undefined, max: 8 });
    store.updatePanel('panel-1', { xRange: { mode: 'auto' } });
    expect(store.getActivePanel().xRange).toEqual({ mode: 'auto', min: undefined, max: 8 });
    // 非有限数被忽略为未设置
    store.updatePanel('panel-1', { yRange: { min: Number.NaN, max: Number.POSITIVE_INFINITY } });
    expect(store.getActivePanel().yRange).toEqual({ mode: 'manual', min: undefined, max: undefined });

    // 面板高度按上下界钳制，非有限值回退为当前值
    store.updatePanel('panel-1', { height: 10 });
    expect(store.getActivePanel().height).toBe(PANEL_MIN_HEIGHT);
    store.updatePanel('panel-1', { height: 9999 });
    expect(store.getActivePanel().height).toBe(PANEL_MAX_HEIGHT);
    store.updatePanel('panel-1', { height: Number.NaN });
    expect(store.getActivePanel().height).toBe(PANEL_MAX_HEIGHT);

    // 非法工具与未知面板忽略
    store.updatePanel('panel-1', { tool: 'zoom' as PlotTool });
    expect(store.getActivePanel().tool).toBe('box');
    store.setTool('panel-1', 'pan');
    expect(store.getActivePanel().tool).toBe('pan');
    store.setTool('panel-1', 'bogus' as PlotTool);
    expect(store.getActivePanel().tool).toBe('pan');
    store.updatePanel('ghost', { title: 'x' });
    expect(store.getState().panels).toHaveLength(1);
  });

  it('updateCurve 设置颜色/线型/线宽/marker，并做范围归一化', () => {
    const store = createPlotWorkspaceStore();
    store.setCurveEnabled('panel-1', 'l1', true);
    store.updateCurve('panel-1', 'l1', {
      color: '#123456',
      lineStyle: 'dashed',
      width: 3.5,
      showMarkers: true,
      markerSize: 6,
      markerShape: 'hollow-triangle',
    });
    let curve = store.getActivePanel().curves[0];
    expect(curve).toMatchObject({
      signalId: 'l1',
      color: '#123456',
      lineStyle: 'dashed',
      width: 3.5,
      showMarkers: true,
      markerSize: 6,
      markerShape: 'hollow-triangle',
    });

    store.updateCurve('panel-1', 'l1', { width: 99, markerSize: 99 });
    curve = store.getActivePanel().curves[0];
    expect(curve.width).toBe(8);
    expect(curve.markerSize).toBe(12);
    store.updateCurve('panel-1', 'l1', { width: Number.NaN, markerSize: -3 });
    curve = store.getActivePanel().curves[0];
    expect(curve.width).toBe(8);
    expect(curve.markerSize).toBe(1);
    store.updateCurve('panel-1', 'l1', { lineStyle: 'bogus' as LineDashStyle, color: '' });
    curve = store.getActivePanel().curves[0];
    expect(curve.lineStyle).toBe('dashed');
    expect(curve.color).toBe('#123456');
    store.updateCurve('panel-1', 'l1', { lineStyle: 'dash-dot', showMarkers: false });
    curve = store.getActivePanel().curves[0];
    expect(curve.lineStyle).toBe('dash-dot');
    expect(curve.showMarkers).toBe(false);
    store.updateCurve('panel-1', 'l1', { markerShape: 'bogus' as MarkerShape });
    expect(curve.markerShape).toBe('hollow-triangle');

    // 未知曲线/面板忽略
    const before = store.getActivePanel().curves[0];
    store.updateCurve('panel-1', 'ghost', { width: 4 });
    store.updateCurve('ghost', 'l1', { width: 4 });
    expect(store.getActivePanel().curves[0]).toBe(before);
  });

  it('subscribe 在状态变化时通知、无变化时不通知，取消订阅后停止', () => {
    const store = createPlotWorkspaceStore();
    let calls = 0;
    const off = store.subscribe(() => {
      calls += 1;
    });
    store.setPanelCount(1); // 无变化
    store.selectPanel('panel-1'); // 无变化
    store.setTool('panel-1', 'box'); // 无变化
    expect(calls).toBe(0);

    store.setPanelCount(2);
    expect(calls).toBe(1);
    store.setTool('panel-1', 'box'); // 仍无变化
    expect(calls).toBe(1);
    store.setTool('panel-1', 'x');
    expect(calls).toBe(2);
    store.selectPanel('panel-2');
    expect(calls).toBe(3);
    // 写操作生成新 state 对象，不修改旧快照
    const snapshot = store.getState();
    store.updatePanel('panel-2', { title: '面板 B' });
    expect(store.getState()).not.toBe(snapshot);
    expect(snapshot.panels[1].title).toBe('绘图面板 2');
    off();
    store.updatePanel('panel-2', { title: '面板 C' });
    expect(calls).toBe(4);
  });

  it('syncCatalog 首次把 enabled 探针加入首面板，并清理失效曲线', () => {
    const store = createPlotWorkspaceStore();
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    store.setPanelCount(2);
    store.setCurveEnabled('panel-2', 'l2', true);
    const before = calls;
    store.syncCatalog(catalog()); // p0(l1) enabled=true, p1(l2) enabled=false
    expect(calls).toBe(before + 1);
    expect(store.getState().panels[0].curves.map((curve) => curve.signalId)).toEqual(['l1']);
    expect(store.getState().panels[1].curves.map((curve) => curve.signalId)).toEqual(['l2']);

    // 目录移除 l2：两面板中的失效曲线都被清理
    const next: SignalCatalog = {
      probes: [{ id: 'p0', label: 'x0', lineId: 'l1', enabled: true }],
      lines: [{ id: 'l1' }],
    };
    store.syncCatalog(next);
    expect(store.getState().panels[0].curves.map((curve) => curve.signalId)).toEqual(['l1']);
    expect(store.getState().panels[1].curves).toEqual([]);

    // 目录内容不变：不再通知
    const stableCalls = calls;
    store.syncCatalog({
      probes: [{ id: 'p0', label: 'x0', lineId: 'l1', enabled: true }],
      lines: [{ id: 'l1' }],
    });
    expect(calls).toBe(stableCalls);

    // 仅标签/分组变化也通知（左侧树与右侧曲线名需要刷新）
    store.syncCatalog({
      probes: [{ id: 'p0', label: 'theta', lineId: 'l1', group: '状态', enabled: true }],
      lines: [{ id: 'l1' }],
    });
    expect(calls).toBe(stableCalls + 1);
    expect(store.getState().panels[0].curves.map((curve) => curve.signalId)).toEqual(['l1']);
  });

  it('syncCatalog 支持 Observer 探针（seriesId 优先）且首次同步只装填首面板', () => {
    const store = createPlotWorkspaceStore();
    store.syncCatalog({
      probes: [
        { id: 'obs_theta', label: 'theta', seriesId: 'obs_theta', lineId: 'L4', enabled: true },
        { id: 'obs_off', label: 'off', seriesId: 'obs_off', lineId: 'L5', enabled: false },
      ],
      lines: [{ id: 'L4' }, { id: 'L5' }],
    });
    expect(store.getActivePanel().curves.map((curve) => curve.signalId)).toEqual(['obs_theta']);
    store.setPanelCount(2);
    expect(store.getState().panels[1].curves).toEqual([]);
    // 后续新增 enabled 探针不会自动塞入已初始化的面板
    store.syncCatalog({
      probes: [
        { id: 'obs_theta', label: 'theta', seriesId: 'obs_theta', lineId: 'L4', enabled: true },
        { id: 'obs_new', label: 'omega', seriesId: 'obs_new', lineId: 'L6', enabled: true },
      ],
      lines: [{ id: 'L4' }, { id: 'L6' }],
    });
    expect(store.getActivePanel().curves.map((curve) => curve.signalId)).toEqual(['obs_theta']);
  });
});

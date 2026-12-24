/**
 * 路由表测试：建模分组子页与页头一级入口分离，独立 hash 可直达。
 */
import { describe, expect, it } from 'vitest';
import {
  isModelGroupRoute,
  MODEL_GROUP_TABS,
  primaryRouteOf,
  resolveRoute,
  routeHash,
  ROUTE_LINKS,
} from './route';

describe('页面路由', () => {
  it('页头主导航包含建模、模型库、仿真操作、仿真结果与代码生成，建模子页不占用一级入口', () => {
    expect(ROUTE_LINKS.map((link) => link.id)).toEqual(['model', 'library', 'run', 'results', 'codegen']);
    expect(ROUTE_LINKS.find((link) => link.id === 'results')).toMatchObject({
      hash: '#/results',
      label: '仿真结果',
      hint: '示波器 / 波形',
    });
    expect(ROUTE_LINKS.find((link) => link.id === 'library')).toMatchObject({
      hash: '#/library',
      label: '模型库',
      hint: '可复用子模块 / 示例模板',
    });
    expect(ROUTE_LINKS.some((link) => link.id === 'params')).toBe(false);
    expect(ROUTE_LINKS.some((link) => link.id === 'local-params')).toBe(false);
    expect(ROUTE_LINKS.some((link) => link.id === 'signals')).toBe(false);
    expect(MODEL_GROUP_TABS.map((tab) => tab.id)).toEqual(['model', 'params', 'local-params', 'signals']);
    expect(MODEL_GROUP_TABS.find((tab) => tab.id === 'params')?.hash).toBe('#/params');
    expect(MODEL_GROUP_TABS.find((tab) => tab.id === 'local-params')?.hash).toBe('#/local-params');
    expect(MODEL_GROUP_TABS.find((tab) => tab.id === 'local-params')?.label).toBe('局部参数');
    expect(MODEL_GROUP_TABS.find((tab) => tab.id === 'signals')?.hash).toBe('#/signals');
  });

  it('resolveRoute 识别 #/params、#/local-params 与 #/signals（含查询串）且未知 hash 仍回落建模页', () => {
    expect(resolveRoute('#/params')).toBe('params');
    expect(resolveRoute('#/params?from=model')).toBe('params');
    expect(resolveRoute('params')).toBe('params');
    expect(resolveRoute('#/local-params')).toBe('local-params');
    expect(resolveRoute('#/local-params?def=d1')).toBe('local-params');
    expect(resolveRoute('local-params')).toBe('local-params');
    expect(resolveRoute('#/signals')).toBe('signals');
    expect(resolveRoute('#/signals?name=v')).toBe('signals');
    expect(resolveRoute('signals')).toBe('signals');
    expect(resolveRoute('#/model')).toBe('model');
    expect(resolveRoute('#/library')).toBe('library');
    expect(resolveRoute('#/library?kind=subsystem')).toBe('library');
    expect(resolveRoute('library')).toBe('library');
    expect(resolveRoute('#/run')).toBe('run');
    expect(resolveRoute('#/results')).toBe('results');
    expect(resolveRoute('#/codegen')).toBe('codegen');
    expect(resolveRoute('#/codegen?target=sub-1')).toBe('codegen');
    expect(resolveRoute('codegen')).toBe('codegen');
    expect(resolveRoute('')).toBe('model');
    expect(resolveRoute('#/unknown')).toBe('model');
  });

  it('routeHash 覆盖子页，primaryRouteOf 把子页归入建模分组', () => {
    expect(routeHash('params')).toBe('#/params');
    expect(routeHash('local-params')).toBe('#/local-params');
    expect(routeHash('signals')).toBe('#/signals');
    expect(routeHash('model')).toBe('#/model');
    expect(routeHash('library')).toBe('#/library');
    expect(routeHash('run')).toBe('#/run');
    expect(routeHash('results')).toBe('#/results');
    expect(routeHash('codegen')).toBe('#/codegen');

    expect(primaryRouteOf('params')).toBe('model');
    expect(primaryRouteOf('local-params')).toBe('model');
    expect(primaryRouteOf('signals')).toBe('model');
    expect(primaryRouteOf('model')).toBe('model');
    expect(primaryRouteOf('library')).toBe('library');
    expect(primaryRouteOf('run')).toBe('run');
    expect(primaryRouteOf('results')).toBe('results');
    expect(primaryRouteOf('codegen')).toBe('codegen');

    expect(isModelGroupRoute('model')).toBe(true);
    expect(isModelGroupRoute('params')).toBe(true);
    expect(isModelGroupRoute('local-params')).toBe(true);
    expect(isModelGroupRoute('signals')).toBe(true);
    expect(isModelGroupRoute('library')).toBe(false);
    expect(isModelGroupRoute('run')).toBe(false);
    expect(isModelGroupRoute('results')).toBe(false);
    expect(isModelGroupRoute('codegen')).toBe(false);
  });
});

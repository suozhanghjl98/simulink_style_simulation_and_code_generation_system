/**
 * 全局参数页：建模分组下的独立页面（#/params）。
 *
 * 纪律：
 * - 参数表唯一来源为当前 ModelDocument 的 semantic.parameters；
 * - 编辑/删除/新增全部复用 GlobalParamsPanel 的 set-parameters 原子命令，不另建 store；
 * - 页面只补充全宽布局、搜索/筛选、概览与语义状态提示，不推导参数语义。
 */
import { createElement, useSyncExternalStore, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { ModelDocument } from '@ode/contracts';
import type { AppStoreHandle } from '../store';
import { GlobalParamsPanel, type ParamsTunableFilter } from '../ui/params';

export interface ParamsPageProps {
  store: AppStoreHandle;
}

const FILTER_OPTIONS: ReadonlyArray<{ value: ParamsTunableFilter; label: string }> = [
  { value: 'all', label: '全部参数' },
  { value: 'tunable', label: '仅运行时可调' },
  { value: 'fixed', label: '仅编译期固定' },
];

function parameterStats(document: ModelDocument): {
  total: number;
  tunable: number;
  fixed: number;
  constants: number;
  parameters: number;
} {
  const table = document.semantic.parameters ?? {};
  const names = Object.keys(table);
  let tunable = 0;
  let constants = 0;
  for (const name of names) {
    if (table[name]?.tunable === true) tunable += 1;
    if (table[name]?.kind === 'constant') constants += 1;
  }
  return { total: names.length, tunable, fixed: names.length - tunable, constants, parameters: names.length - constants };
}

export function ParamsPage(props: ParamsPageProps): ReactElement {
  const { store } = props;
  const document = useSyncExternalStore(store.subscribe, store.getDocument);
  const needsCompile = useSyncExternalStore(store.subscribe, store.needsCompile);
  const [query, setQuery] = useState('');
  const [tunableFilter, setTunableFilter] = useState<ParamsTunableFilter>('all');
  const stats = parameterStats(document);
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', document.name || '(未命名)'],
    ['块 / 连线', `${String(document.semantic.blocks.length)} / ${String(document.semantic.lines.length)}`],
    ['参数总数', `${String(stats.total)} 项`],
    ['常数（内联）', `${String(stats.constants)} 项`],
    ['普通参数', `${String(stats.parameters)} 项`],
    ['运行时可调', `${String(stats.tunable)} 项`],
    ['编译期固定', `${String(stats.fixed)} 项`],
    ['语义状态', needsCompile ? '待编译' : '已编译'],
  ];

  return createElement(
    'main',
    { className: 'page page-params', 'data-testid': 'page-params' },
    createElement(
      'section',
      { className: 'panel params-main' },
      createElement(
        'div',
        { className: 'params-toolbar' },
        createElement(
          'div',
          { className: 'params-heading-wrap' },
          createElement('h2', { className: 'params-heading' }, '全局参数'),
          createElement(
            'p',
            { className: 'params-desc' },
            '常数与普通参数统一在此声明，函数体中直接使用名称；修改后需重新编译。',
          ),
        ),
        createElement('input', {
          type: 'search',
          className: 'params-search',
          'data-testid': 'params-search',
          'aria-label': '按参数名搜索',
          placeholder: '按参数名搜索',
          spellCheck: false,
          autoComplete: 'off',
          value: query,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
        }),
        createElement(
          'select',
          {
            className: 'params-filter',
            'data-testid': 'params-filter',
            'aria-label': '按可调性筛选',
            value: tunableFilter,
            onChange: (event: ChangeEvent<HTMLSelectElement>) =>
              setTunableFilter(event.target.value as ParamsTunableFilter),
          },
          ...FILTER_OPTIONS.map((option) =>
            createElement('option', { key: option.value, value: option.value }, option.label),
          ),
        ),
        createElement(
          'span',
          { className: 'params-count', 'data-testid': 'params-count' },
          `共 ${String(stats.total)} 项 · 可调 ${String(stats.tunable)} 项`,
        ),
      ),
      createElement(GlobalParamsPanel, {
        store,
        variant: 'page',
        query,
        tunableFilter,
        onRowAdded: () => {
          setQuery('');
          setTunableFilter('all');
        },
      }),
    ),
    createElement(
      'aside',
      { className: 'params-side' },
      createElement(
        'section',
        { className: 'panel' },
        createElement('h2', { className: 'panel-title' }, '参数概览'),
        createElement(
          'dl',
          { className: 'summary-list', 'data-testid': 'params-summary' },
          ...rows.flatMap(([key, value]) => [
            createElement('dt', { key: `k-${key}` }, key),
            createElement('dd', { key: `v-${key}` }, value),
          ]),
        ),
      ),
      createElement(
        'section',
        { className: 'panel' },
        createElement('h2', { className: 'panel-title' }, '填写说明'),
        createElement(
          'ul',
          { className: 'help-list' },
          createElement('li', null, '参数名为标识符：字母或下划线开头，仅含字母、数字、下划线。'),
          createElement('li', null, '类别选「常数」时编译期内联且不可调；选「参数」时进入 model_params 结构体。'),
          createElement('li', null, '新增、修改、删除均作为原子命令写入语义文档，可撤销与重做。'),
          createElement('li', null, '可调表示运行时可修改；被采样周期引用的参数必须不可调。'),
          createElement('li', null, '类型范围等语义诊断由编译器权威给出，本页只做就地格式校验。'),
        ),
      ),
    ),
  );
}

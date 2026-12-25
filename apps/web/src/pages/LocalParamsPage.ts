/**
 * 局部参数页：建模分组下的独立页面（#/local-params）。
 *
 * 纪律：
 * - 可见性完全由当前作用域栈决定：全局参数 + 沿当前实例链由外到内的局部参数，
 *   不在当前作用域链上的其它定义局部参数不可见（与编译器 expandSubsystems 同口径）；
 * - 每行标出「定义层级 / 来源路径 / 生效状态」，仅当前作用域栈顶定义的参数可编辑；
 * - 顶部作用域提示与画布同形但只读，本页面不提供切换作用域入口；
 * - 定义名称只读展示；参数增删/编辑复用 `set-subsystem-parameters` 原子命令，
 *   定义 ID 在检查器中编辑，本页面不推导参数语义。
 */
import { createElement, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { ModelDocument } from '@ode/contracts';
import type { AppStoreHandle, ScopeStore } from '../store';
import { ScopeAddressBar } from '../ui/ScopeAddressBar';
import { SubsystemParamsPanel, scopePathSegments, visibleParamRows } from '../ui/params';

export interface LocalParamsPageProps {
  store: AppStoreHandle;
  navigation: ScopeStore;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function definitionParameterStats(
  document: ModelDocument,
  definitionId: string,
): { total: number; withDefault: number; external: number; required: number } {
  const table = document.semantic.subsystems?.[definitionId]?.parameters ?? {};
  const names = Object.keys(table).sort(compareNames);
  let withDefault = 0;
  let external = 0;
  let required = 0;
  for (const name of names) {
    const decl = table[name];
    const hasDefault = typeof decl?.default === 'number' && Number.isFinite(decl.default);
    if (hasDefault) withDefault += 1;
    if (decl?.external === true) {
      external += 1;
      if (!hasDefault) required += 1;
    }
  }
  return { total: names.length, withDefault, external, required };
}

export function LocalParamsPage(props: LocalParamsPageProps): ReactElement {
  const { store, navigation } = props;
  const document = useSyncExternalStore(store.subscribe, store.getDocument);
  const needsCompile = useSyncExternalStore(store.subscribe, store.needsCompile);
  const scope = useSyncExternalStore(navigation.subscribe, navigation.getState);
  const segments = scopePathSegments(document, scope.stack);
  const visibleRows = visibleParamRows(document, scope.stack);
  const activeFrame = scope.stack.length > 0 ? scope.stack[scope.stack.length - 1] : undefined;
  const activeDefinitionId = activeFrame?.definitionId ?? '';
  const activeName = activeDefinitionId
    ? document.semantic.subsystems?.[activeDefinitionId]?.name ?? ''
    : '';
  const stats = definitionParameterStats(document, activeDefinitionId);
  const globalCount = visibleRows.filter((row) => row.level === 'global').length;
  const localCount = visibleRows.filter((row) => row.level === 'local').length;
  const shadowedCount = visibleRows.filter((row) => row.shadowed).length;
  const editableCount = visibleRows.filter((row) => row.editable).length;
  const scopePath = segments.length === 0
    ? '主模型（根作用域）'
    : segments.map((segment) => `${segment.label} (${segment.definitionId})`).join(' / ');
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', document.name || '(未命名)'],
    ['当前作用域', scopePath],
    ['当前定义 ID', activeDefinitionId || '(根作用域)'],
    ['可见参数总数', `${String(visibleRows.length)} 项`],
    ['全局参数', `${String(globalCount)} 项`],
    ['局部参数', `${String(localCount)} 项`],
    ['本层可编辑', `${String(editableCount)} 项`],
    ['被遮蔽', `${String(shadowedCount)} 项`],
    ['语义状态', needsCompile ? '待编译' : '已编译'],
  ];

  return createElement(
    'main',
    { className: 'page page-local-params', 'data-testid': 'page-local-params' },
    createElement(
      'section',
      { className: 'panel local-params-main' },
      createElement(
        'div',
        { className: 'local-params-toolbar' },
        createElement(
          'div',
          { className: 'local-params-heading-wrap' },
          createElement('h2', { className: 'local-params-heading' }, '局部参数（当前作用域可见）'),
          createElement(
            'p',
            { className: 'local-params-desc' },
            '仅显示当前作用域可见的全局参数与沿子模块层级继承的局部参数；其它子模块定义的参数不可见。',
          ),
        ),
        createElement(
          'span',
          { className: 'local-params-count', 'data-testid': 'local-params-count' },
          `共 ${String(visibleRows.length)} 项 · 本层可编辑 ${String(editableCount)} 项`,
        ),
      ),
      createElement(ScopeAddressBar, {
        document,
        stack: scope.stack,
        readonly: true,
      }),
      activeDefinitionId !== ''
        ? createElement(
            'div',
            {
              className: 'local-params-def-card',
              'data-testid': 'local-params-definition',
              'data-definition-id': activeDefinitionId,
            },
            createElement(
              'div',
              { className: 'local-params-def-row' },
              createElement(
                'span',
                { className: 'local-params-def-label' },
                '当前子模块定义名称',
              ),
              createElement(
                'span',
                {
                  className: 'local-params-def-name',
                  'data-testid': 'subsystem-definition-name',
                },
                activeName || activeDefinitionId,
              ),
            ),
            createElement(
              'span',
              { className: 'local-params-def-meta' },
              `定义 ID：${activeDefinitionId} · 实例：${activeFrame?.instanceId ?? ''} · 本层参数 ${String(stats.total)} 项（外部可设 ${String(stats.external)} 项）`,
            ),
          )
        : createElement(
            'p',
            { className: 'local-params-root-hint', 'data-testid': 'local-params-root-hint' },
            '当前位于主模型根作用域，仅可见全局参数；在建模画布中进入子模块后，可查看并编辑该层局部参数。',
          ),
      createElement(SubsystemParamsPanel, {
        store,
        definitionId: activeDefinitionId,
        variant: 'page',
        visibleRows,
      }),
    ),
    createElement(
      'aside',
      { className: 'local-params-side' },
      createElement(
        'section',
        { className: 'panel' },
        createElement('h2', { className: 'panel-title' }, '参数概览'),
        createElement(
          'dl',
          { className: 'summary-list', 'data-testid': 'local-params-summary' },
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
          createElement('li', null, '可见范围由作用域决定：全局参数 + 当前实例路径上的各层局部参数；内层同名参数遮蔽外层，标为「被遮蔽」。'),
          createElement('li', null, '「来源路径」标出参数定义层级与所属模块（含定义 ID）；本页面不切换作用域，请在建模画布中切换层级。'),
          createElement('li', null, '当前作用域栈顶定义的行可直接新增、修改或删除；参数名为标识符，同层不可重名。'),
          createElement('li', null, '局部参数在定义内部可见；勾选「外部设置」后参数才出现在 Subsystem 实例检查器中。'),
          createElement('li', null, '未勾选外部设置时须填写缺省值；勾选外部设置且缺省值留空时实例必须给定数值。'),
          createElement('li', null, '定义 ID 在子模块实例检查器中编辑，定义名称只读展示；参数与定义 ID 改动均作为原子命令写入语义文档，可撤销与重做，类型范围与引用合法性由编译器诊断。'),
        ),
      ),
    ),
  );
}

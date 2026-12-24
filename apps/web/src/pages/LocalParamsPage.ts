/**
 * 局部参数页：建模分组下的独立页面（#/local-params）。
 *
 * 纪律：
 * - 参数声明唯一来源为 `semantic.subsystems.<defId>.parameters`，按子模块定义切换编辑；
 * - 编辑/删除/新增全部复用 SubsystemParamsPanel 的 `set-subsystem-parameters`
 *   原子命令（scope=定义 ID），不另建 store；
 * - 默认选中当前子模块作用域栈顶的定义，也可直接切换模型中任意子模块定义；
 * - 页面只补充定义选择、全宽布局、概览与填写说明，不推导参数语义。
 */
import { createElement, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { ModelDocument } from '@ode/contracts';
import type { AppStoreHandle, ScopeStore } from '../store';
import { SubsystemParamsPanel } from '../ui/params';

export interface LocalParamsPageProps {
  store: AppStoreHandle;
  navigation: ScopeStore;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function definitionIdsOf(document: ModelDocument): string[] {
  return Object.keys(document.semantic.subsystems ?? {}).sort(compareNames);
}

function parameterStats(
  document: ModelDocument,
  definitionId: string,
): { total: number; withDefault: number; external: number; required: number } {
  const table = document.semantic.subsystems?.[definitionId]?.parameters ?? {};
  const names = Object.keys(table);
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
  const definitionIds = definitionIdsOf(document);
  const scopeDefinitionId = scope.stack.length > 0
    ? scope.stack[scope.stack.length - 1]?.definitionId ?? ''
    : '';
  const [selectedId, setSelectedId] = useState<string>(() =>
    scopeDefinitionId && document.semantic.subsystems?.[scopeDefinitionId]
      ? scopeDefinitionId
      : definitionIds[0] ?? '',
  );

  // 画布进入子模块后，切到本页默认聚焦当前子模块定义；页内手动切换不受文档回写覆盖
  useEffect(() => {
    if (scopeDefinitionId !== '') setSelectedId(scopeDefinitionId);
  }, [scopeDefinitionId]);

  const activeDefinitionId = selectedId && document.semantic.subsystems?.[selectedId]
    ? selectedId
    : scopeDefinitionId && document.semantic.subsystems?.[scopeDefinitionId]
      ? scopeDefinitionId
      : definitionIds[0] ?? '';
  const stats = parameterStats(document, activeDefinitionId);
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', document.name || '(未命名)'],
    ['子模块定义数', `${String(definitionIds.length)} 个`],
    ['当前定义', activeDefinitionId || '(无)'],
    ['局部参数总数', `${String(stats.total)} 项`],
    ['外部可设', `${String(stats.external)} 项`],
    ['有缺省值', `${String(stats.withDefault)} 项`],
    ['外部必填', `${String(stats.required)} 项`],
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
          createElement('h2', { className: 'local-params-heading' }, '局部参数'),
          createElement(
            'p',
            { className: 'local-params-desc' },
            '局部参数由子模块定义声明且仅在定义内可见；勾选「外部设置」后，才可在实例检查器中给定数值。',
          ),
        ),
        createElement(
          'span',
          { className: 'local-params-count', 'data-testid': 'local-params-count' },
          `共 ${String(stats.total)} 项 · 外部可设 ${String(stats.external)} 项`,
        ),
      ),
      definitionIds.length === 0
        ? createElement(
            'p',
            { className: 'signals-empty', 'data-testid': 'local-params-no-definitions' },
            '模型中暂无子模块定义；在建模画布中将模块打包为子模块后，可在此设置局部参数。',
          )
        : createElement(
            'div',
            {
              className: 'local-params-def-list',
              'data-testid': 'local-params-definitions',
              role: 'group',
              'aria-label': '子模块定义',
            },
            ...definitionIds.map((defId) => {
              const count = Object.keys(
                document.semantic.subsystems?.[defId]?.parameters ?? {},
              ).length;
              const active = defId === activeDefinitionId;
              return createElement(
                'button',
                {
                  key: defId,
                  type: 'button',
                  className: `local-params-def${active ? ' is-active' : ''}`,
                  'data-testid': 'local-params-definition',
                  'data-definition-id': defId,
                  ...(active ? { 'aria-current': 'true' } : {}),
                  title: `编辑子模块定义 ${defId} 的局部参数`,
                  onClick: () => setSelectedId(defId),
                },
                `${defId} · ${String(count)} 项`,
              );
            }),
          ),
      activeDefinitionId !== ''
        ? createElement(SubsystemParamsPanel, {
            store,
            definitionId: activeDefinitionId,
            variant: 'page',
          })
        : null,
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
          createElement('li', null, '参数名为标识符：字母或下划线开头，仅含字母、数字、下划线；同一定义内不可重名。'),
          createElement('li', null, '全部局部参数在定义内部可见，可遮蔽同名全局参数；类型在定义内部固定声明，实例不可改类型。'),
          createElement('li', null, '勾选「外部设置」后参数才出现在 Subsystem 实例检查器中；未勾选者仅在定义内取缺省值，不可在实例赋值。'),
          createElement('li', null, '勾选外部设置且缺省值留空时实例必须给定数值；未勾选外部设置时须填写缺省值（须为有限数值）。'),
          createElement('li', null, '新增、修改、删除均作为原子命令写入语义文档，可撤销与重做；类型范围与引用合法性由编译器诊断。'),
        ),
      ),
    ),
  );
}

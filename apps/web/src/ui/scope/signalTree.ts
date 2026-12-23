/**
 * 结果展示页左侧「波形选择」树：分组 → 观测信号，多选框控制当前绘图面板的曲线。
 *
 * - 可选波形与分组全部来自 `scope.getCatalog()`；
 * - 勾选状态来自当前选中的绘图面板（workspace），不影响数据采集；
 * - 数据始终由 ScopeController 采集，此处只修改面板的显示曲线集合。
 */
import { createElement, useReducer, useState, useSyncExternalStore, type ReactElement } from 'react';
import type { ScopeController } from './scopeController';
import type { PlotWorkspaceStore } from './plotWorkspace';
import { probeSeriesId } from './signals';
import type { ProbeDescriptor } from './types';

const ROOT_LABEL = '全部波形';
const FALLBACK_GROUP = '默认';

interface SignalGroup {
  name: string;
  probes: ProbeDescriptor[];
}

interface TreeCheckboxProps {
  testId: string;
  label: string;
  checked: boolean;
  indeterminate: boolean;
  onChange(checked: boolean): void;
}

/** 支持三态（全选 / 半选 / 未选）的树节点多选框 */
function TreeCheckbox(props: TreeCheckboxProps): ReactElement {
  const { testId, label, checked, indeterminate, onChange } = props;
  return createElement('input', {
    type: 'checkbox',
    className: 'scope-tree-checkbox',
    'data-testid': testId,
    'aria-label': label,
    'aria-checked': indeterminate ? 'mixed' : checked,
    checked,
    onChange: (event: { target: { checked: boolean } }) => onChange(event.target.checked),
    ref: (element: HTMLInputElement | null) => {
      if (element) element.indeterminate = indeterminate;
    },
  });
}

/** 按 catalog 中的出现顺序分组，保持顺序稳定 */
function groupProbes(probes: readonly ProbeDescriptor[]): SignalGroup[] {
  const groups: SignalGroup[] = [];
  const byName = new Map<string, SignalGroup>();
  for (const probe of probes) {
    const name = probe.group ?? FALLBACK_GROUP;
    let group = byName.get(name);
    if (!group) {
      group = { name, probes: [] };
      byName.set(name, group);
      groups.push(group);
    }
    group.probes.push(probe);
  }
  return groups;
}

export interface ScopeSignalTreeProps {
  scope: ScopeController;
  workspace: PlotWorkspaceStore;
}

export function ScopeSignalTree(props: ScopeSignalTreeProps): ReactElement {
  const { scope, workspace } = props;
  const [, refresh] = useReducer((value: number) => value + 1, 0);
  const [rootCollapsed, setRootCollapsed] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const workspaceState = useSyncExternalStore(
    workspace.subscribe,
    workspace.getState,
    workspace.getState,
  );

  const probes = scope.getCatalog().probes;
  if (probes.length === 0) {
    return createElement(
      'div',
      {
        className: 'scope-tree',
        'data-testid': 'scope-tree',
        role: 'tree',
        'aria-label': '波形选择',
      },
      createElement(
        'p',
        { className: 'scope-tree-empty', 'data-testid': 'scope-tree-empty' },
        '（无已连接的观测器信号）',
      ),
    );
  }

  const activePanel =
    workspaceState.panels.find((panel) => panel.id === workspaceState.activePanelId) ??
    workspaceState.panels[0];
  const selectedIds = new Set(activePanel.curves.map((curve) => curve.signalId));
  const groups = groupProbes(probes);
  const allSeriesIds = probes.map(probeSeriesId);
  const selectedTotal = allSeriesIds.filter((id) => selectedIds.has(id)).length;
  const allSelected = selectedTotal === allSeriesIds.length;

  const toggleGroupExpanded = (name: string): void => {
    setCollapsedGroups((previous) => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const rootNode = createElement(
    'div',
    {
      key: 'root',
      className: 'scope-tree-node scope-tree-root',
      role: 'treeitem',
      'aria-expanded': !rootCollapsed,
      'data-testid': 'scope-tree-root',
    },
    createElement(
      'button',
      {
        type: 'button',
        className: 'scope-tree-caret',
        'data-testid': 'scope-tree-root-caret',
        'aria-label': rootCollapsed ? '展开全部波形' : '折叠全部波形',
        'aria-expanded': !rootCollapsed,
        onClick: () => setRootCollapsed((value) => !value),
      },
    ),
    createElement(
      'label',
      { className: 'scope-tree-label scope-tree-root-label' },
      createElement(TreeCheckbox, {
        testId: 'scope-tree-root-checkbox',
        label: ROOT_LABEL,
        checked: allSelected,
        indeterminate: selectedTotal > 0 && !allSelected,
        onChange: (checked: boolean) => {
          workspace.setSignalsEnabled(activePanel.id, allSeriesIds, checked);
          refresh();
        },
      }),
      createElement('span', { className: 'scope-tree-text' }, ROOT_LABEL),
      createElement(
        'span',
        { className: 'scope-tree-count' },
        `${String(selectedTotal)}/${String(allSeriesIds.length)}`,
      ),
    ),
  );

  const branches = rootCollapsed
    ? []
    : groups.map((group) => {
        const seriesIds = group.probes.map(probeSeriesId);
        const selectedCount = seriesIds.filter((id) => selectedIds.has(id)).length;
        const groupAllSelected = selectedCount === seriesIds.length;
        const expanded = !collapsedGroups.has(group.name);
        return createElement(
          'div',
          { key: group.name, className: 'scope-tree-branch', role: 'none' },
          createElement(
            'div',
            {
              className: 'scope-tree-node scope-tree-group',
              role: 'treeitem',
              'aria-expanded': expanded,
              'data-testid': `scope-tree-group-${group.name}`,
              'data-group': group.name,
            },
            createElement(
              'button',
              {
                type: 'button',
                className: 'scope-tree-caret',
                'data-testid': `scope-tree-group-caret-${group.name}`,
                'aria-label': expanded ? `折叠分组 ${group.name}` : `展开分组 ${group.name}`,
                'aria-expanded': expanded,
                onClick: () => toggleGroupExpanded(group.name),
              },
            ),
            createElement(
              'label',
              { className: 'scope-tree-label scope-tree-group-label' },
              createElement(TreeCheckbox, {
                testId: `scope-group-toggle-${group.name}`,
                label: `分组 ${group.name}`,
                checked: groupAllSelected,
                indeterminate: selectedCount > 0 && !groupAllSelected,
                onChange: (checked: boolean) => {
                  workspace.setSignalsEnabled(activePanel.id, seriesIds, checked);
                  refresh();
                },
              }),
              createElement('span', { className: 'scope-tree-text' }, group.name),
              createElement(
                'span',
                { className: 'scope-tree-count' },
                `${String(selectedCount)}/${String(seriesIds.length)}`,
              ),
            ),
          ),
          expanded
            ? createElement(
                'div',
                { className: 'scope-tree-children', role: 'group' },
                group.probes.map((probe) => {
                  const seriesId = probeSeriesId(probe);
                  const selected = selectedIds.has(seriesId);
                  return createElement(
                    'div',
                    {
                      key: probe.id,
                      className: 'scope-tree-node scope-tree-leaf',
                      role: 'treeitem',
                      'data-testid': `scope-tree-signal-${probe.id}`,
                      'data-series-id': seriesId,
                      'aria-selected': selected,
                    },
                    createElement('span', {
                      className: 'scope-tree-spacer',
                      'aria-hidden': 'true',
                    }),
                    createElement(
                      'label',
                      {
                        className: 'scope-tree-label scope-tree-signal-label',
                        title: probe.lineId ? `${probe.label} ← ${probe.lineId}` : probe.label,
                      },
                      createElement(TreeCheckbox, {
                        testId: `scope-signal-toggle-${probe.id}`,
                        label: probe.label,
                        checked: selected,
                        indeterminate: false,
                        onChange: (checked: boolean) => {
                          workspace.setCurveEnabled(activePanel.id, seriesId, checked);
                          refresh();
                        },
                      }),
                      createElement('span', { className: 'scope-tree-text' }, probe.label),
                      probe.lineId
                        ? createElement('span', { className: 'scope-tree-meta' }, probe.lineId)
                        : null,
                    ),
                  );
                }),
              )
            : null,
        );
      });

  return createElement(
    'div',
    {
      className: 'scope-tree',
      'data-testid': 'scope-tree',
      role: 'tree',
      'aria-label': '波形选择',
      'data-active-panel': activePanel.id,
    },
    rootNode,
    ...branches,
  );
}

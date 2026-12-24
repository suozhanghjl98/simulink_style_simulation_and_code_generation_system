/**
 * 模型库页：一级菜单独立页面（#/library）。
 *
 * 纪律：
 * - 所有资产数据读写与画板动作一律经 props 回调，页面不发 fetch、不直接依赖后端模块；
 * - 仅筛选条件与选中项由 libraryViewStore 承载，保证一级菜单切换后视图状态不丢失；
 * - 列表展示与校验状态来自回调返回的摘要，详情编辑经 getAsset / updateAsset / createAsset / deleteAsset；
 * - 异步错误以页面内提示呈现，JSON 保存前先做字段级校验，失败不提交。
 */
import { createElement, useEffect, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement, ReactNode } from 'react';
import { libraryViewStore, type LibraryKindFilter } from '../ui/library/libraryViewStore';
import type { LibraryAssetKind, LibraryAssetRecord, LibraryAssetSummary } from '../ui/library/types';
import {
  formatAssetJson,
  parseAssetRecordJson,
  summarizeAsset,
  validateAssetRecord,
} from '../ui/library/validation';

export interface LibraryPageProps {
  listAssets(): Promise<LibraryAssetSummary[]>;
  getAsset(id: string): Promise<LibraryAssetRecord>;
  createAsset(record: LibraryAssetRecord): Promise<LibraryAssetRecord>;
  updateAsset(id: string, record: LibraryAssetRecord): Promise<LibraryAssetRecord>;
  deleteAsset(id: string): Promise<void>;
  placeSubsystem(id: string): Promise<void>;
  loadTemplate(id: string): Promise<void>;
  saveSelectionAsAsset(name: string, category?: string): Promise<LibraryAssetRecord>;
}

type KindFilter = LibraryKindFilter;

interface Notice {
  kind: 'error' | 'success' | 'info';
  text: string;
}

const KIND_OPTIONS: ReadonlyArray<{ value: KindFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'subsystem', label: '子模块' },
  { value: 'template', label: '模板' },
];

const KIND_LABEL: Record<LibraryAssetKind, string> = {
  subsystem: '子模块',
  template: '模板',
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function DiagnosticsBox(props: {
  testId: string;
  title: string;
  diagnostics: string[];
}): ReactElement | null {
  if (props.diagnostics.length === 0) return null;
  return createElement(
    'div',
    { className: 'lib-diagnostics', 'data-testid': props.testId, role: 'alert' },
    createElement('div', { className: 'lib-diagnostics-title' }, props.title),
    createElement(
      'ul',
      { className: 'lib-diagnostics-list' },
      ...props.diagnostics.map((item, index) =>
        createElement('li', { key: `${index}-${item}` }, item),
      ),
    ),
  );
}

export function LibraryPage(props: LibraryPageProps): ReactElement {
  const [items, setItems] = useState<LibraryAssetSummary[]>([]);
  const [record, setRecord] = useState<LibraryAssetRecord | null>(null);
  const [listVersion, setListVersion] = useState(0);
  const [recordVersion, setRecordVersion] = useState(0);

  const { query, kindFilter, categoryFilter, selectedId } = useSyncExternalStore(
    libraryViewStore.subscribe,
    libraryViewStore.getState,
  );

  const [metaName, setMetaName] = useState('');
  const [metaCategory, setMetaCategory] = useState('');
  const [metaDescription, setMetaDescription] = useState('');
  const [metaTags, setMetaTags] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [jsonDiagnostics, setJsonDiagnostics] = useState<string[]>([]);
  const [importText, setImportText] = useState('');
  const [importDiagnostics, setImportDiagnostics] = useState<string[]>([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  function applyRecord(next: LibraryAssetRecord): void {
    setRecord(next);
    setMetaName(next.name);
    setMetaCategory(next.category ?? '');
    setMetaDescription(next.description ?? '');
    setMetaTags((next.tags ?? []).join(', '));
    setJsonText(formatAssetJson(next));
    setJsonDiagnostics([]);
  }

  useEffect(() => {
    let cancelled = false;
    props
      .listAssets()
      .then((list) => {
        if (cancelled) return;
        setItems(list);
        const view = libraryViewStore.getState();
        const nextSelectedId =
          view.selectedId && list.some((item) => item.id === view.selectedId)
            ? view.selectedId
            : (list[0]?.id ?? null);
        if (nextSelectedId !== view.selectedId) view.setSelectedId(nextSelectedId);
      })
      .catch((error: unknown) => {
        if (!cancelled) setNotice({ kind: 'error', text: `加载模型库失败：${errorText(error)}` });
      });
    return () => {
      cancelled = true;
    };
  }, [listVersion]);

  useEffect(() => {
    if (!selectedId) {
      setRecord(null);
      return;
    }
    let cancelled = false;
    props
      .getAsset(selectedId)
      .then((next) => {
        if (!cancelled) applyRecord(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) setNotice({ kind: 'error', text: `读取资产详情失败：${errorText(error)}` });
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, recordVersion]);

  const categories = Array.from(
    new Set(
      items
        .map((item) => item.category)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  ).sort();

  const needle = query.trim().toLowerCase();
  const visibleItems = items.filter((item) => {
    if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
    if (categoryFilter !== 'all' && (item.category ?? '') !== categoryFilter) return false;
    if (!needle) return true;
    return [
      item.name,
      item.description ?? '',
      item.category ?? '',
      ...(item.tags ?? []),
      ...(item.ports ?? []),
    ]
      .join(' ')
      .toLowerCase()
      .includes(needle);
  });

  const selectedSummary = items.find((item) => item.id === selectedId) ?? null;
  const recordValidation = record ? validateAssetRecord(record) : { ok: true, diagnostics: [] };
  const detailDiagnostics = Array.from(
    new Set([
      ...(selectedSummary?.validation.diagnostics ?? []),
      ...recordValidation.diagnostics,
    ]),
  );
  const validationOk = (selectedSummary?.validation.ok ?? true) && recordValidation.ok;
  const canUseAsset = record !== null && validationOk;

  async function handleSaveMeta(): Promise<void> {
    if (!record) return;
    const tags = metaTags
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const category = metaCategory.trim();
    const description = metaDescription.trim();
    const next: LibraryAssetRecord = {
      ...record,
      name: metaName.trim(),
      tags,
      updatedAt: new Date().toISOString(),
    };
    if (category) next.category = category;
    else delete next.category;
    if (description) next.description = description;
    else delete next.description;

    const check = validateAssetRecord(next);
    if (!check.ok) {
      setJsonDiagnostics(check.diagnostics);
      setNotice({ kind: 'error', text: '元数据校验未通过，未提交保存。' });
      return;
    }
    try {
      const saved = await props.updateAsset(record.id, next);
      applyRecord(saved);
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: '元数据已保存' });
    } catch (error) {
      setNotice({ kind: 'error', text: `保存元数据失败：${errorText(error)}` });
    }
  }

  async function handleSaveJson(): Promise<void> {
    if (!record) return;
    const parsed = parseAssetRecordJson(jsonText);
    if (!parsed.ok) {
      setJsonDiagnostics(parsed.diagnostics);
      setNotice({ kind: 'error', text: 'JSON 校验未通过，未提交保存。' });
      return;
    }
    if (parsed.record.id !== record.id) {
      setJsonDiagnostics([`/id: 与当前资产 ID 不一致（应为 ${record.id}）`]);
      setNotice({ kind: 'error', text: 'JSON 校验未通过，未提交保存。' });
      return;
    }
    try {
      const saved = await props.updateAsset(record.id, parsed.record);
      applyRecord(saved);
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: 'JSON 已保存' });
    } catch (error) {
      setNotice({ kind: 'error', text: `保存 JSON 失败：${errorText(error)}` });
    }
  }

  async function handleImport(): Promise<void> {
    const parsed = parseAssetRecordJson(importText);
    if (!parsed.ok) {
      setImportDiagnostics(parsed.diagnostics);
      setNotice({ kind: 'error', text: '导入 JSON 校验未通过，未提交创建。' });
      return;
    }
    try {
      const created = await props.createAsset(parsed.record);
      setImportDiagnostics([]);
      setImportText('');
      libraryViewStore.getState().setSelectedId(created.id);
      applyRecord(created);
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: '资产已导入' });
    } catch (error) {
      setNotice({ kind: 'error', text: `导入资产失败：${errorText(error)}` });
    }
  }

  function handleImportFile(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setImportText(reader.result);
        setImportDiagnostics([]);
      }
    };
    reader.onerror = () => setNotice({ kind: 'error', text: '读取导入文件失败' });
    reader.readAsText(file);
  }

  function handleExport(): void {
    if (!record) return;
    try {
      const blob = new Blob([formatAssetJson(record)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${record.id || 'library-asset'}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setNotice({ kind: 'success', text: '已导出资产 JSON 文件' });
    } catch (error) {
      setNotice({ kind: 'error', text: `导出资产失败：${errorText(error)}` });
    }
  }

  async function handleCreateSubsystem(): Promise<void> {
    const now = new Date().toISOString();
    const id = `lib-subsystem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const draft: LibraryAssetRecord = {
      schemaVersion: 1,
      id,
      kind: 'subsystem',
      name: '新建子模块',
      category: '未分类',
      description: '空子模块定义',
      tags: [],
      definition: { name: '新建子模块', blocks: [], lines: [], parameters: {} },
      createdAt: now,
      updatedAt: now,
    };
    try {
      const created = await props.createAsset(draft);
      const view = libraryViewStore.getState();
      view.setQuery('');
      view.setKindFilter('all');
      view.setCategoryFilter('all');
      view.setSelectedId(created.id);
      applyRecord(created);
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: '已新建子模块资产' });
    } catch (error) {
      setNotice({ kind: 'error', text: `新建子模块失败：${errorText(error)}` });
    }
  }

  async function handleSaveSelection(): Promise<void> {
    try {
      const created = await props.saveSelectionAsAsset('画板选中资产');
      libraryViewStore.getState().setSelectedId(created.id);
      applyRecord(created);
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: '已将当前选中另存为资产' });
    } catch (error) {
      setNotice({ kind: 'error', text: `另存为资产失败：${errorText(error)}` });
    }
  }

  async function handlePlace(): Promise<void> {
    if (!record || !canUseAsset) return;
    try {
      await props.placeSubsystem(record.id);
      setNotice({ kind: 'success', text: '已放置到画板' });
    } catch (error) {
      setNotice({ kind: 'error', text: `放置到画板失败：${errorText(error)}` });
    }
  }

  async function handleLoad(): Promise<void> {
    if (!record || !canUseAsset) return;
    try {
      await props.loadTemplate(record.id);
      setNotice({ kind: 'success', text: '已载入为新工程' });
    } catch (error) {
      setNotice({ kind: 'error', text: `载入模板失败：${errorText(error)}` });
    }
  }

  async function handleDelete(id: string): Promise<void> {
    try {
      await props.deleteAsset(id);
      setConfirmDeleteId(null);
      if (libraryViewStore.getState().selectedId === id) {
        libraryViewStore.getState().setSelectedId(null);
        setRecord(null);
      }
      setListVersion((version) => version + 1);
      setNotice({ kind: 'success', text: '资产已删除' });
    } catch (error) {
      setNotice({ kind: 'error', text: `删除资产失败：${errorText(error)}` });
    }
  }

  const structure: LibraryAssetSummary | null =
    selectedSummary ?? (record ? summarizeAsset(record) : null);

  const listContent: ReactNode =
    items.length === 0
      ? createElement(
          'p',
          { className: 'lib-empty', 'data-testid': 'lib-empty' },
          '模型库暂无资产，可新建子模块或导入 JSON。',
        )
      : visibleItems.length === 0
        ? createElement(
            'p',
            { className: 'lib-empty', 'data-testid': 'lib-no-match' },
            '没有符合筛选条件的资产。',
          )
        : visibleItems.map((item) => {
            const valid = item.validation.ok;
            return createElement(
              'button',
              {
                type: 'button',
                key: item.id,
                className: `lib-item${item.id === selectedId ? ' is-active' : ''}${valid ? '' : ' is-invalid'}`,
                'data-testid': 'lib-item',
                'data-asset-id': item.id,
                'data-kind': item.kind,
                'aria-selected': item.id === selectedId ? 'true' : 'false',
                onClick: () => {
                  setConfirmDeleteId(null);
                  libraryViewStore.getState().setSelectedId(item.id);
                },
              },
              createElement(
                'div',
                { className: 'lib-item-head' },
                createElement('span', { className: 'lib-item-name', 'data-testid': 'lib-item-name' }, item.name),
                createElement(
                  'span',
                  { className: 'lib-item-kind', 'data-testid': 'lib-item-kind' },
                  KIND_LABEL[item.kind],
                ),
              ),
              createElement(
                'div',
                { className: 'lib-item-stats', 'data-testid': 'lib-item-stats' },
                `块 ${String(item.blocks)} / 线 ${String(item.lines)} · 端口 ${String(item.ports.length)}`,
              ),
              createElement(
                'div',
                {
                  className: 'lib-item-status',
                  'data-testid': 'lib-item-status',
                  'data-valid': valid ? 'true' : 'false',
                },
                valid ? '校验通过' : '校验失败（不可放置或载入）',
              ),
              !valid
                ? createElement(
                    'ul',
                    { className: 'lib-item-diagnostics', 'data-testid': 'lib-item-diagnostics' },
                    ...item.validation.diagnostics.map((diagnostic, index) =>
                      createElement('li', { key: `${index}-${diagnostic}` }, diagnostic),
                    ),
                  )
                : null,
            );
          });

  return createElement(
    'main',
    { className: 'page page-library', 'data-testid': 'page-library' },
    createElement(
      'section',
      { className: 'panel lib-list-panel' },
      createElement(
        'div',
        { className: 'lib-toolbar', 'data-testid': 'lib-toolbar' },
        createElement('h2', { className: 'lib-heading' }, '模型库'),
        createElement(
          'div',
          { className: 'lib-toolbar-row' },
          createElement('input', {
            type: 'search',
            className: 'lib-search',
            'data-testid': 'lib-search',
            'aria-label': '按关键词搜索资产',
            placeholder: '搜索名称 / 分类 / 标签',
            spellCheck: false,
            autoComplete: 'off',
            value: query,
            onChange: (event: ChangeEvent<HTMLInputElement>) =>
              libraryViewStore.getState().setQuery(event.target.value),
          }),
          createElement(
            'select',
            {
              className: 'lib-filter',
              'data-testid': 'lib-category-filter',
              'aria-label': '按分类筛选',
              value: categoryFilter,
              onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                libraryViewStore.getState().setCategoryFilter(event.target.value),
            },
            createElement('option', { value: 'all' }, '全部分类'),
            ...categories.map((category) =>
              createElement('option', { key: category, value: category }, category),
            ),
          ),
          createElement(
            'select',
            {
              className: 'lib-filter',
              'data-testid': 'lib-kind-filter',
              'aria-label': '按来源类型筛选',
              value: kindFilter,
              onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                libraryViewStore.getState().setKindFilter(event.target.value as KindFilter),
            },
            ...KIND_OPTIONS.map((option) =>
              createElement('option', { key: option.value, value: option.value }, option.label),
            ),
          ),
          createElement(
            'span',
            { className: 'lib-count', 'data-testid': 'lib-count' },
            `共 ${String(visibleItems.length)} / ${String(items.length)} 项`,
          ),
        ),
        createElement(
          'div',
          { className: 'lib-toolbar-row' },
          createElement(
            'button',
            {
              type: 'button',
              className: 'lib-button',
              'data-testid': 'lib-refresh',
              onClick: () => setListVersion((version) => version + 1),
            },
            '刷新',
          ),
          createElement(
            'button',
            {
              type: 'button',
              className: 'lib-button lib-button-primary',
              'data-testid': 'lib-create-subsystem',
              onClick: () => {
                void handleCreateSubsystem();
              },
            },
            '新建子模块',
          ),
          createElement(
            'button',
            {
              type: 'button',
              className: 'lib-button',
              'data-testid': 'lib-save-selection',
              onClick: () => {
                void handleSaveSelection();
              },
            },
            '从当前选中另存为资产',
          ),
        ),
      ),
      notice
        ? createElement(
            'div',
            {
              className: `lib-notice lib-notice--${notice.kind}`,
              'data-testid': 'lib-notice',
              role: notice.kind === 'error' ? 'alert' : 'status',
            },
            createElement('span', { className: 'lib-notice-text' }, notice.text),
            createElement(
              'button',
              {
                type: 'button',
                className: 'lib-notice-close',
                'aria-label': '关闭提示',
                onClick: () => setNotice(null),
              },
              '关闭',
            ),
          )
        : null,
      createElement('div', { className: 'lib-list', 'data-testid': 'lib-list' }, listContent),
    ),
    createElement(
      'section',
      { className: 'panel lib-detail-panel', 'data-testid': 'lib-detail' },
      !record || !structure
        ? createElement(
            'p',
            { className: 'lib-empty', 'data-testid': 'lib-detail-empty' },
            '请选择左侧资产查看详情与设置。',
          )
        : createElement(
            'div',
            { className: 'lib-detail-body' },
            createElement(
              'div',
              { className: 'lib-detail-head' },
              createElement('h2', { className: 'lib-heading' }, record.name),
              createElement('span', { className: 'lib-badge' }, KIND_LABEL[record.kind]),
              createElement('span', { className: 'lib-detail-id' }, record.id),
            ),
            !validationOk
              ? createElement(DiagnosticsBox, {
                  testId: 'lib-validation-diagnostics',
                  title: '资产校验未通过，已禁用放置与载入',
                  diagnostics: detailDiagnostics,
                })
              : null,
            createElement(
              'div',
              { className: 'lib-actions' },
              record.kind === 'subsystem'
                ? createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'lib-button lib-button-primary',
                      'data-testid': 'lib-place',
                      disabled: !canUseAsset,
                      onClick: () => {
                        void handlePlace();
                      },
                    },
                    '放置到画板',
                  )
                : createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'lib-button lib-button-primary',
                      'data-testid': 'lib-load',
                      disabled: !canUseAsset,
                      onClick: () => {
                        void handleLoad();
                      },
                    },
                    '载入为新工程',
                  ),
              createElement(
                'button',
                {
                  type: 'button',
                  className: 'lib-button lib-button-danger',
                  'data-testid': 'lib-delete',
                  onClick: () => setConfirmDeleteId(record.id),
                },
                '删除',
              ),
              createElement(
                'button',
                {
                  type: 'button',
                  className: 'lib-button',
                  'data-testid': 'lib-export',
                  onClick: handleExport,
                },
                '导出 JSON',
              ),
            ),
            confirmDeleteId === record.id
              ? createElement(
                  'div',
                  { className: 'lib-confirm', 'data-testid': 'lib-delete-confirm-bar' },
                  createElement(
                    'span',
                    null,
                    `确认删除资产「${record.name}」？此操作不可撤销。`,
                  ),
                  createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'lib-button lib-button-danger',
                      'data-testid': 'lib-delete-confirm',
                      onClick: () => {
                        void handleDelete(record.id);
                      },
                    },
                    '确认删除',
                  ),
                  createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'lib-button',
                      'data-testid': 'lib-delete-cancel',
                      onClick: () => setConfirmDeleteId(null),
                    },
                    '取消',
                  ),
                )
              : null,
            createElement(
              'div',
              { className: 'lib-section', 'data-testid': 'lib-meta-form' },
              createElement('h3', { className: 'lib-section-title' }, '元数据设置'),
              createElement(
                'div',
                { className: 'lib-field-grid' },
                createElement(
                  'label',
                  { className: 'lib-field' },
                  '名称',
                  createElement('input', {
                    type: 'text',
                    'data-testid': 'lib-meta-name',
                    value: metaName,
                    onChange: (event: ChangeEvent<HTMLInputElement>) => setMetaName(event.target.value),
                  }),
                ),
                createElement(
                  'label',
                  { className: 'lib-field' },
                  '分类',
                  createElement('input', {
                    type: 'text',
                    'data-testid': 'lib-meta-category',
                    value: metaCategory,
                    placeholder: '选填',
                    onChange: (event: ChangeEvent<HTMLInputElement>) => setMetaCategory(event.target.value),
                  }),
                ),
                createElement(
                  'label',
                  { className: 'lib-field lib-field--full' },
                  '描述',
                  createElement('input', {
                    type: 'text',
                    'data-testid': 'lib-meta-description',
                    value: metaDescription,
                    placeholder: '选填',
                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                      setMetaDescription(event.target.value),
                  }),
                ),
                createElement(
                  'label',
                  { className: 'lib-field lib-field--full' },
                  '标签（逗号分隔）',
                  createElement('input', {
                    type: 'text',
                    'data-testid': 'lib-meta-tags',
                    value: metaTags,
                    placeholder: '例如：控制, 离散',
                    onChange: (event: ChangeEvent<HTMLInputElement>) => setMetaTags(event.target.value),
                  }),
                ),
              ),
              createElement(
                'div',
                { className: 'lib-section-actions' },
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'lib-button lib-button-primary',
                    'data-testid': 'lib-meta-save',
                    onClick: () => {
                      void handleSaveMeta();
                    },
                  },
                  '保存元数据',
                ),
              ),
            ),
            createElement(
              'div',
              { className: 'lib-section', 'data-testid': 'lib-structure' },
              createElement('h3', { className: 'lib-section-title' }, '结构信息'),
              createElement(
                'dl',
                { className: 'lib-structure-list' },
                createElement('dt', null, '端口列表'),
                createElement(
                  'dd',
                  { 'data-testid': 'lib-ports' },
                  structure.ports.length > 0 ? structure.ports.join('、') : '无',
                ),
                createElement('dt', null, '局部参数数'),
                createElement('dd', { 'data-testid': 'lib-parameters' }, String(structure.parameters)),
                createElement('dt', null, '块 / 线数'),
                createElement(
                  'dd',
                  { 'data-testid': 'lib-structure-count' },
                  `${String(structure.blocks)} / ${String(structure.lines)}`,
                ),
                createElement('dt', null, '更新时间'),
                createElement(
                  'dd',
                  { 'data-testid': 'lib-updated-at' },
                  structure.updatedAt ?? '-',
                ),
              ),
            ),
            createElement(
              'div',
              { className: 'lib-section' },
              createElement('h3', { className: 'lib-section-title' }, 'JSON 编辑'),
              createElement('textarea', {
                className: 'lib-textarea lib-json-textarea',
                'data-testid': 'lib-json-editor',
                'aria-label': '资产 JSON 文本',
                spellCheck: false,
                value: jsonText,
                onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setJsonText(event.target.value),
              }),
              createElement(
                'div',
                { className: 'lib-section-actions' },
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'lib-button lib-button-primary',
                    'data-testid': 'lib-json-save',
                    onClick: () => {
                      void handleSaveJson();
                    },
                  },
                  '保存 JSON',
                ),
              ),
              createElement(DiagnosticsBox, {
                testId: 'lib-json-diagnostics',
                title: 'JSON 校验未通过，未提交保存',
                diagnostics: jsonDiagnostics,
              }),
            ),
            createElement(
              'div',
              { className: 'lib-section', 'data-testid': 'lib-import-panel' },
              createElement('h3', { className: 'lib-section-title' }, '单条导入'),
              createElement('textarea', {
                className: 'lib-textarea lib-import-textarea',
                'data-testid': 'lib-import-text',
                'aria-label': '粘贴资产 JSON',
                placeholder: '粘贴单条资产 JSON，或选择本地 .json 文件',
                spellCheck: false,
                value: importText,
                onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
                  setImportText(event.target.value);
                  setImportDiagnostics([]);
                },
              }),
              createElement(
                'div',
                { className: 'lib-section-actions' },
                createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'lib-button lib-button-primary',
                    'data-testid': 'lib-import-submit',
                    onClick: () => {
                      void handleImport();
                    },
                  },
                  '导入资产',
                ),
                createElement('input', {
                  type: 'file',
                  accept: '.json,application/json',
                  className: 'lib-file-input',
                  'data-testid': 'lib-import-file',
                  'aria-label': '选择资产 JSON 文件',
                  onChange: handleImportFile,
                }),
              ),
              createElement(DiagnosticsBox, {
                testId: 'lib-import-diagnostics',
                title: '导入 JSON 校验未通过，未提交创建',
                diagnostics: importDiagnostics,
              }),
            ),
          ),
    ),
  );
}

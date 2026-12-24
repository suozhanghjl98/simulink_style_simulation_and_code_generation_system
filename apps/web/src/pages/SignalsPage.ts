/**
 * 信号表页：建模分组下的独立页面（#/signals）。
 *
 * 纪律：
 * - 数据由 Signal Write 块派生（buildSignalTable），不新增持久化信号表字段；
 * - 变量名 / 类型 / 初值就地编辑，统一折成单条 set-signal 原子命令写回写端块，
 *   改名在同一命令内同步同名 Signal Read 块，一步撤销/重做；
 * - 读端、所属作用域、重名提示只做派生展示；类型范围与引用合法性由编译器诊断。
 */
import { createElement, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import type { DtypeChoice } from '@ode/contracts';
import type { AppStoreHandle } from '../store';
import {
  buildSignalTable,
  makeSignalDrafts,
  signalDtypeOptions,
  signalEditFromDraft,
  signalEditSignature,
  signalTableSignature,
  validateSignalDrafts,
  type SignalRow,
  type SignalRowDraft,
} from '../ui/signals';

export interface SignalsPageProps {
  store: AppStoreHandle;
}

function metaOf(
  byId: ReadonlyMap<string, SignalRow>,
  draft: SignalRowDraft,
): SignalRow {
  const found = byId.get(draft.writeBlockId);
  if (found) return found;
  return {
    writeBlockId: draft.writeBlockId,
    scopeLabel: '—',
    name: draft.name.trim(),
    dtype: draft.dtype as DtypeChoice | '',
    x0: draft.x0,
    reads: [],
    writerCount: 1,
  };
}

function readTitle(meta: SignalRow): string {
  if (meta.reads.length === 0) return '没有同名 Signal Read 块';
  return `读端：${meta.reads
    .map((read) => `${read.blockId}（${read.scopeLabel}）`)
    .join('、')}`;
}

export function SignalsPage(props: SignalsPageProps): ReactElement {
  const { store } = props;
  const document = useSyncExternalStore(store.subscribe, store.getDocument);
  const needsCompile = useSyncExternalStore(store.subscribe, store.needsCompile);
  const [query, setQuery] = useState('');
  const [drafts, setDrafts] = useState<SignalRowDraft[]>(() => makeSignalDrafts(document));
  const observedSignature = useRef(signalTableSignature(document));
  const pendingSignature = useRef<string | null>(null);

  useEffect(() => {
    const next = signalTableSignature(document);
    if (next === observedSignature.current) return;
    observedSignature.current = next;
    if (pendingSignature.current === next) {
      // 自身派发的回声：保留本地草稿与输入焦点，不重建行
      pendingSignature.current = null;
      return;
    }
    pendingSignature.current = null;
    setDrafts(makeSignalDrafts(document));
  }, [document]);

  const table = buildSignalTable(document);
  const metaById = new Map(table.map((row) => [row.writeBlockId, row] as const));
  const totalReads = table.reduce((sum, row) => sum + row.reads.length, 0);
  const errors = validateSignalDrafts(drafts);

  const applyEdit = (nextDrafts: SignalRowDraft[], writeBlockId: string): void => {
    setDrafts(nextDrafts);
    if (validateSignalDrafts(nextDrafts).size > 0) return;
    const edited = nextDrafts.find((draft) => draft.writeBlockId === writeBlockId);
    if (!edited) return;
    const payload = signalEditFromDraft(edited);
    if (!payload) return;
    pendingSignature.current = signalEditSignature(document, writeBlockId, edited);
    store.dispatch({
      kind: 'set-signal',
      target: 'semantic',
      payload: {
        blockId: writeBlockId,
        name: payload.name,
        dtype: payload.dtype,
        x0: payload.x0,
      },
    });
  };

  const updateDraft = (writeBlockId: string, patch: Partial<SignalRowDraft>): void => {
    applyEdit(
      drafts.map((draft) =>
        draft.writeBlockId === writeBlockId ? { ...draft, ...patch } : draft,
      ),
      writeBlockId,
    );
  };

  const normalizedQuery = query.trim().toLowerCase();
  const visibleDrafts = drafts.filter(
    (draft) =>
      normalizedQuery === '' || draft.name.trim().toLowerCase().includes(normalizedQuery),
  );

  const summaryRows: ReadonlyArray<readonly [string, string]> = [
    ['模型名称', document.name || '(未命名)'],
    ['信号变量', `${String(table.length)} 个`],
    ['读端引用', `${String(totalReads)} 处`],
    ['语义状态', needsCompile ? '待编译' : '已编译'],
  ];

  const tableBody =
    table.length === 0
      ? createElement(
          'p',
          { className: 'signals-empty', 'data-testid': 'signals-empty' },
          '暂无信号变量：在画布块库「变量存储」分组添加 Signal Write 块后，此处会显示对应信号。',
        )
      : visibleDrafts.length === 0
        ? createElement(
            'p',
            { className: 'signals-no-match', 'data-testid': 'signals-no-match', role: 'status' },
            '没有匹配的信号，请调整搜索词',
          )
        : [
            createElement(
              'div',
              {
                key: 'table-head',
                className: 'signal-table-head',
                'aria-hidden': true,
              },
              createElement('span', null, '变量名'),
              createElement('span', null, '类型'),
              createElement('span', null, '初值'),
              createElement('span', null, '读端'),
              createElement('span', null, '写端位置'),
              createElement('span', null, '状态'),
            ),
            createElement(
              'div',
              {
                key: 'table-body',
                className: 'signal-list',
                role: 'group',
                'aria-label': '信号变量表',
              },
              ...visibleDrafts.map((draft) => {
                const meta = metaOf(metaById, draft);
                const error = errors.get(draft.writeBlockId);
                const hasError = error !== undefined;
                const badges: ReactElement[] = [];
                if (meta.writerCount > 1) {
                  badges.push(
                    createElement(
                      'span',
                      {
                        key: 'dup',
                        className: 'signal-badge signal-badge--warn',
                      },
                      `重名 ×${String(meta.writerCount)}`,
                    ),
                  );
                }
                if (meta.reads.length === 0) {
                  badges.push(
                    createElement(
                      'span',
                      { key: 'noread', className: 'signal-badge signal-badge--muted' },
                      '无读端',
                    ),
                  );
                }
                if (badges.length === 0) {
                  badges.push(
                    createElement(
                      'span',
                      { key: 'ok', className: 'signal-badge signal-badge--ok' },
                      '正常',
                    ),
                  );
                }
                return createElement(
                  'div',
                  {
                    key: draft.writeBlockId,
                    className: `signal-row${hasError ? ' has-error' : ''}`,
                    'data-testid': 'signal-row',
                    'data-write-block-id': draft.writeBlockId,
                    'data-signal-name': meta.name,
                  },
                  createElement('input', {
                    type: 'text',
                    className: 'signal-name-input',
                    'data-testid': 'signal-name-input',
                    'aria-label': '信号变量名',
                    spellCheck: false,
                    autoComplete: 'off',
                    value: draft.name,
                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                      updateDraft(draft.writeBlockId, { name: event.target.value }),
                  }),
                  createElement(
                    'select',
                    {
                      className: 'signal-dtype-select',
                      'data-testid': 'signal-dtype-select',
                      'aria-label': '信号数据类型',
                      value: draft.dtype,
                      onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                        updateDraft(draft.writeBlockId, { dtype: event.target.value }),
                    },
                    ...signalDtypeOptions(draft.dtype).map((option) =>
                      createElement(
                        'option',
                        { key: option.value, value: option.value },
                        option.label,
                      ),
                    ),
                  ),
                  createElement('input', {
                    type: 'text',
                    className: 'signal-x0-input',
                    'data-testid': 'signal-x0-input',
                    'aria-label': '信号变量初值',
                    title: '有限数值或全局参数名；留空表示未设置（缺省 0）',
                    spellCheck: false,
                    autoComplete: 'off',
                    placeholder: '缺省 0',
                    value: draft.x0,
                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                      updateDraft(draft.writeBlockId, { x0: event.target.value }),
                  }),
                  createElement(
                    'span',
                    {
                      className: 'signal-reads',
                      'data-testid': 'signal-reads',
                      title: readTitle(meta),
                    },
                    meta.reads.length === 0 ? '—' : `${String(meta.reads.length)} 处`,
                  ),
                  createElement(
                    'span',
                    {
                      className: 'signal-write-loc',
                      'data-testid': 'signal-write-loc',
                      title: `写端块 ${meta.writeBlockId}`,
                    },
                    `${meta.scopeLabel} · ${meta.writeBlockId}`,
                  ),
                  createElement(
                    'span',
                    { className: 'signal-status', 'data-testid': 'signal-status' },
                    ...badges,
                  ),
                  hasError
                    ? createElement(
                        'div',
                        {
                          className: 'signal-row-error',
                          'data-testid': 'signal-row-error',
                          role: 'alert',
                        },
                        error,
                      )
                    : null,
                );
              }),
            ),
          ];

  return createElement(
    'main',
    { className: 'page page-signals', 'data-testid': 'page-signals' },
    createElement(
      'section',
      { className: 'panel signals-main' },
      createElement(
        'div',
        { className: 'signals-toolbar' },
        createElement(
          'div',
          { className: 'signals-heading-wrap' },
          createElement('h2', { className: 'signals-heading' }, '信号表'),
          createElement(
            'p',
            { className: 'signals-desc' },
            '由 Signal Write 块派生的信号变量；修改直接写回块参数并标记待编译。',
          ),
        ),
        createElement('input', {
          type: 'search',
          className: 'signals-search',
          'data-testid': 'signals-search',
          'aria-label': '按信号名搜索',
          placeholder: '按信号名搜索',
          spellCheck: false,
          autoComplete: 'off',
          value: query,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setQuery(event.target.value),
        }),
        createElement(
          'span',
          { className: 'signals-count', 'data-testid': 'signals-count' },
          `共 ${String(table.length)} 个信号 · 读端 ${String(totalReads)} 处`,
        ),
      ),
      tableBody,
    ),
    createElement(
      'aside',
      { className: 'signals-side' },
      createElement(
        'section',
        { className: 'panel' },
        createElement('h2', { className: 'panel-title' }, '信号概览'),
        createElement(
          'dl',
          { className: 'summary-list', 'data-testid': 'signals-summary' },
          ...summaryRows.flatMap(([key, value]) => [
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
          createElement(
            'li',
            null,
            '变量名、类型、初值直接写回对应 Signal Write 块，每条修改一步撤销。',
          ),
          createElement(
            'li',
            null,
            '改名会同步更新所有同名 Signal Read 块；同一变量只允许一个写端。',
          ),
          createElement(
            'li',
            null,
            '初值可填有限数值或全局参数名；留空表示未设置（缺省 0）；写端接常值源时常值充当初值。',
          ),
          createElement(
            'li',
            null,
            '组件代码生成要求显式类型；类型范围与参数引用合法性由编译器诊断给出。',
          ),
        ),
      ),
    ),
  );
}

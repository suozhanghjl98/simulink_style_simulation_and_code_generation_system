/**
 * 全局参数面板：编辑语义文档 `semantic.parameters` 的参数表。
 *
 * 纪律：
 * - 参数表来自 store 文档（订阅），新增/编辑/删除行统一折成单条 `set-parameters`
 *   原子语义命令（一次撤销/重做/加载后自动回显）。
 * - 前端只做就地校验（标识符/重名/有限数值），非法编辑不派发命令并显示行内错误；
 *   保留字、类型范围、采样周期引用等语义诊断由后端权威给出。
 * - 输入保持受控但保留原始文本，外部回写（撤销/重做/加载）才重建行，避免打字时丢焦点。
 */
import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import {
  DTYPE_CHOICES,
  DTYPE_CHOICE_LABELS,
  type Command,
  type DtypeChoice,
  type ModelDocument,
  type ParameterDecl,
} from '@ode/contracts';

/** 面板所需的最小 store 契约（AppStoreHandle 结构兼容） */
export interface GlobalParamsStore {
  subscribe(listener: (document: ModelDocument, cmd?: Command) => void): () => void;
  getDocument(): ModelDocument;
  dispatch(cmd: Command): void;
}

/** 可调性筛选：全部 / 仅运行时可调 / 仅编译期固定 */
export type ParamsTunableFilter = 'all' | 'tunable' | 'fixed';

export interface GlobalParamsPanelProps {
  store: GlobalParamsStore;
  /** sidebar：建模页左栏紧凑卡片；page：全局参数页全宽表格 */
  variant?: 'sidebar' | 'page';
  /** 仅 page 变体使用：按参数名子串筛选（不区分大小写） */
  query?: string;
  /** 仅 page 变体使用：按可调标记筛选 */
  tunableFilter?: ParamsTunableFilter;
  /** page 变体新增成功后回调（便于页面清空筛选，让新行可见） */
  onRowAdded?: () => void;
}

/** 参数名标识符格式（与后端参数校验同口径；保留字由后端诊断） */
export const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type ParameterKind = 'constant' | 'parameter';

export interface ParameterRowDraft {
  /** 本地稳定行键（重命名时保持输入节点与焦点不变） */
  key: string;
  name: string;
  /** 数值输入原始文本（允许中间态如 "-" / "1."，非法时不派发） */
  value: string;
  type: DtypeChoice;
  kind: ParameterKind;
  tunable: boolean;
  error?: string;
}

const NAME_EMPTY_ERROR = '参数名不能为空';
const NAME_INVALID_ERROR = '参数名须为标识符（字母或下划线开头，仅含字母、数字、下划线）';
const VALUE_INVALID_ERROR = '参数值必须为有限数值';

function nameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return NAME_EMPTY_ERROR;
  if (!PARAM_NAME_PATTERN.test(trimmed)) return NAME_INVALID_ERROR;
  return undefined;
}

function valueError(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return VALUE_INVALID_ERROR;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return VALUE_INVALID_ERROR;
  return undefined;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 参数表规范化签名：用于判定外部回写是自身派发的回声还是真正的文档变更 */
function tableSignature(parameters: Readonly<Record<string, ParameterDecl>> | undefined): string {
  const record = parameters ?? {};
  return Object.keys(record)
    .sort(compareNames)
    .map((name) => {
      const decl = record[name];
      return [
        name,
        String(decl?.value),
        String(decl?.type),
        decl?.kind === 'constant' ? 'constant' : 'parameter',
        decl?.tunable === true ? '1' : '0',
      ].join('\u0000');
    })
    .join('\u0001');
}

function typeOfDecl(decl: ParameterDecl | undefined): DtypeChoice {
  const raw = typeof decl?.type === 'string' ? decl.type : 'float64';
  return raw as DtypeChoice;
}

function makeRows(
  parameters: Readonly<Record<string, ParameterDecl>> | undefined,
  keySeq: { current: number },
): ParameterRowDraft[] {
  const record = parameters ?? {};
  return Object.keys(record)
    .sort(compareNames)
    .map((name) => {
      keySeq.current += 1;
      const decl = record[name];
      return {
        key: `global-param-key-${String(keySeq.current)}`,
        name,
        value:
          typeof decl?.value === 'number' && Number.isFinite(decl.value)
            ? String(decl.value)
            : String(decl?.value ?? ''),
        type: typeOfDecl(decl),
        kind: decl?.kind === 'constant' ? 'constant' : 'parameter',
        tunable: decl?.tunable === true,
      };
    });
}

/** 行校验：返回 key → 错误消息（重名双方都标记；不修改 rows） */
function validateRows(rows: readonly ParameterRowDraft[]): Map<string, string> {
  const errors = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    const trimmed = row.name.trim();
    if (trimmed !== '') counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  for (const row of rows) {
    const trimmed = row.name.trim();
    const message =
      nameError(row.name) ??
      ((counts.get(trimmed) ?? 0) > 1 ? `参数名「${trimmed}」重复` : undefined) ??
      valueError(row.value);
    if (message !== undefined) errors.set(row.key, message);
  }
  return errors;
}

/** 行草稿 → 语义参数表：合法时返回按名称排序的新表，非法时返回 undefined */
export function parametersFromRows(
  rows: readonly ParameterRowDraft[],
): Record<string, ParameterDecl> | undefined {
  if (validateRows(rows).size > 0) return undefined;
  const table: Record<string, ParameterDecl> = {};
  const sorted = [...rows].sort((a, b) => compareNames(a.name.trim(), b.name.trim()));
  for (const row of sorted) {
    const name = row.name.trim();
    table[name] = {
      value: Number(row.value.trim()),
      type: row.type,
      ...(row.kind === 'constant' ? { kind: 'constant' as const } : {}),
      ...(row.kind === 'parameter' && row.tunable ? { tunable: true } : {}),
    };
  }
  return table;
}

/** 类型下拉选项：固定 DTYPE_CHOICES（11 项）和中文标签；未知旧值兜底展示 */
function dtypeOptions(type: DtypeChoice): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = DTYPE_CHOICES.map((choice) => ({
    value: choice,
    label: DTYPE_CHOICE_LABELS[choice],
  }));
  if (!(DTYPE_CHOICES as readonly string[]).includes(type)) {
    options.push({ value: type, label: type });
  }
  return options;
}

/** 新行默认名：param1、param2…（避开当前行中已占用的名称） */
function nextDefaultName(rows: readonly ParameterRowDraft[]): string {
  const used = new Set(rows.map((row) => row.name.trim()));
  let index = 1;
  while (used.has(`param${String(index)}`)) index += 1;
  return `param${String(index)}`;
}

/** 全局参数编辑面板（连接 store：订阅 semantic.parameters，派发 set-parameters） */
export function GlobalParamsPanel(props: GlobalParamsPanelProps): ReactElement {
  const { store, variant = 'sidebar', query = '', tunableFilter = 'all', onRowAdded } = props;
  const isPage = variant === 'page';
  const parameters = useSyncExternalStore(
    useCallback((onStoreChange: () => void) => store.subscribe(onStoreChange), [store]),
    () => store.getDocument().semantic.parameters,
  );
  const keySeq = useRef(0);
  const [rows, setRows] = useState<ParameterRowDraft[]>(() => makeRows(parameters, keySeq));
  /** 最近一次观察到的 props 参数表签名 */
  const observedSignature = useRef(tableSignature(parameters));
  /** 最近一次自身派发的参数表签名（等待回声时保留本地行与焦点） */
  const pendingSignature = useRef<string | null>(null);

  useEffect(() => {
    const nextSignature = tableSignature(parameters);
    if (nextSignature === observedSignature.current) return;
    observedSignature.current = nextSignature;
    if (pendingSignature.current === nextSignature) {
      // 自身派发的回声：已由本地行反映，不重建输入节点（保持光标与焦点）
      pendingSignature.current = null;
      return;
    }
    pendingSignature.current = null;
    setRows(makeRows(parameters, keySeq));
  }, [parameters]);

  /** 应用下一组行：有非法项则仅更新行内错误并返回；合法则派发整表命令 */
  const applyRows = (nextRows: readonly ParameterRowDraft[]): void => {
    const errors = validateRows(nextRows);
    if (errors.size > 0) {
      setRows(
        nextRows.map((row) => {
          const message = errors.get(row.key);
          return message === undefined ? { ...row, error: undefined } : { ...row, error: message };
        }),
      );
      return;
    }
    const table = parametersFromRows(nextRows);
    if (!table) return;
    const nextSignature = tableSignature(table);
    const cleaned = nextRows.map((row) => ({ ...row, error: undefined }));
    setRows(cleaned);
    if (nextSignature === observedSignature.current) return;
    pendingSignature.current = nextSignature;
    store.dispatch({
      kind: 'set-parameters',
      target: 'semantic',
      payload: { parameters: table },
    });
  };

  const onAdd = (): void => {
    keySeq.current += 1;
    const row: ParameterRowDraft = {
      key: `global-param-key-${String(keySeq.current)}`,
      name: nextDefaultName(rows),
      value: '0',
      type: 'float64',
      kind: 'parameter',
      tunable: false,
    };
    applyRows(
      [...rows, row].sort((a, b) => compareNames(a.name.trim(), b.name.trim())),
    );
    onRowAdded?.();
  };

  const onRemove = (key: string): void => {
    applyRows(rows.filter((row) => row.key !== key));
  };

  const onNameChange = (key: string, value: string): void => {
    applyRows(rows.map((row) => (row.key === key ? { ...row, name: value } : row)));
  };

  const onValueChange = (key: string, value: string): void => {
    applyRows(rows.map((row) => (row.key === key ? { ...row, value } : row)));
  };

  const onTypeChange = (key: string, value: string): void => {
    applyRows(rows.map((row) => (row.key === key ? { ...row, type: value as DtypeChoice } : row)));
  };

  const onKindChange = (key: string, kind: ParameterKind): void => {
    applyRows(
      rows.map((row) =>
        row.key === key ? { ...row, kind, ...(kind === 'constant' ? { tunable: false } : {}) } : row,
      ),
    );
  };

  const onTunableChange = (key: string, checked: boolean): void => {
    applyRows(
      rows.map((row) =>
        row.key === key && row.kind === 'parameter' ? { ...row, tunable: checked } : row,
      ),
    );
  };

  // 筛选只影响展示：编辑/删除始终作用于完整 rows，隐藏行不会被误删
  const visibleRows = isPage
    ? rows.filter((row) => {
        const normalizedQuery = query.trim().toLowerCase();
        if (normalizedQuery !== '' && !row.name.trim().toLowerCase().includes(normalizedQuery)) {
          return false;
        }
        if (tunableFilter === 'tunable' && !row.tunable) return false;
        if (tunableFilter === 'fixed' && row.tunable) return false;
        return true;
      })
    : rows;

  return createElement(
    'section',
    {
      className: `global-params-panel${isPage ? ' global-params-panel--page' : ''}`,
      'data-testid': 'global-params-panel',
      'data-variant': variant,
      'aria-label': '全局参数',
    },
    createElement(
      'div',
      { className: 'global-params-head' },
      createElement('h3', { className: 'global-params-title' }, isPage ? '参数表' : '全局参数'),
      createElement(
        'button',
        {
          type: 'button',
          className: 'global-param-add',
          'data-testid': 'global-param-add',
          title: '新增一条全局参数',
          onClick: onAdd,
        },
        '新增参数',
      ),
    ),
    rows.length === 0
      ? createElement(
          'p',
          { className: 'global-params-empty', 'data-testid': 'global-params-empty' },
          '暂无全局参数',
        )
      : visibleRows.length === 0
        ? createElement(
            'p',
            {
              className: 'global-params-no-match',
              'data-testid': 'global-params-no-match',
              role: 'status',
            },
            '没有匹配的参数，请调整搜索词或筛选条件',
          )
        : [
            ...(isPage
              ? [
                  createElement(
                    'div',
                    {
                      key: 'table-head',
                      className: 'global-param-table-head',
                      'aria-hidden': true,
                    },
                    createElement('span', null, '参数名'),
                    createElement('span', null, '值'),
                    createElement('span', null, '类型'),
                    createElement('span', null, '类别'),
                    createElement('span', null, '可调'),
                    createElement('span', null, '操作'),
                  ),
                ]
              : []),
            createElement(
              'div',
              {
                key: 'table-body',
                className: 'global-param-list',
                role: 'group',
                'aria-label': '全局参数表',
              },
              ...visibleRows.map((row) => {
            const hasError = row.error !== undefined;
            return createElement(
              'div',
              {
                key: row.key,
                className: `global-param-row${hasError ? ' has-error' : ''}`,
                'data-testid': 'global-param-row',
                'data-param-name': row.name,
              },
              createElement('input', {
                type: 'text',
                className: 'global-param-name',
                'data-testid': 'global-param-name',
                'aria-label': '参数名',
                'aria-invalid': hasError ? 'true' : undefined,
                spellCheck: false,
                autoComplete: 'off',
                value: row.name,
                onChange: (event: ChangeEvent<HTMLInputElement>) =>
                  onNameChange(row.key, event.target.value),
              }),
              createElement('input', {
                type: 'text',
                inputMode: 'decimal',
                className: 'global-param-value',
                'data-testid': 'global-param-value',
                'aria-label': '参数值',
                'aria-invalid': hasError ? 'true' : undefined,
                spellCheck: false,
                autoComplete: 'off',
                value: row.value,
                onChange: (event: ChangeEvent<HTMLInputElement>) =>
                  onValueChange(row.key, event.target.value),
              }),
              createElement(
                'select',
                {
                  className: 'global-param-type',
                  'data-testid': 'global-param-type',
                  'aria-label': '参数类型',
                  value: row.type,
                  onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                    onTypeChange(row.key, event.target.value),
                },
                ...dtypeOptions(row.type).map((option) =>
                  createElement(
                    'option',
                    { key: option.value, value: option.value },
                    option.label,
                  ),
                ),
              ),
              createElement(
                'select',
                {
                  className: 'global-param-kind',
                  'data-testid': 'global-param-kind',
                  'aria-label': '参数类别',
                  title: '常数编译期内联且不可调；普通参数进 model_params 参数结构体',
                  value: row.kind,
                  onChange: (event: ChangeEvent<HTMLSelectElement>) =>
                    onKindChange(row.key, event.target.value as ParameterKind),
                },
                createElement('option', { value: 'parameter' }, '参数'),
                createElement('option', { value: 'constant' }, '常数'),
              ),
              createElement(
                'label',
                {
                  className: 'global-param-tunable-wrap',
                  title: row.kind === 'constant'
                    ? '常数不可调，编译期内联'
                    : '可调：运行时可修改（被采样周期引用的参数必须不可调）',
                },
                createElement('input', {
                  type: 'checkbox',
                  className: 'global-param-tunable',
                  'data-testid': 'global-param-tunable',
                  'aria-label': '运行时可调',
                  checked: row.tunable,
                  disabled: row.kind === 'constant',
                  onChange: (event: ChangeEvent<HTMLInputElement>) =>
                    onTunableChange(row.key, event.target.checked),
                }),
                createElement('span', null, '可调'),
              ),
              createElement(
                'button',
                {
                  type: 'button',
                  className: 'global-param-remove',
                  'data-testid': 'global-param-remove',
                  title: '删除该参数',
                  'aria-label': `删除参数 ${row.name}`,
                  onClick: () => onRemove(row.key),
                },
                '删除',
              ),
              ...(hasError
                ? [
                    createElement(
                      'span',
                      {
                        key: 'error',
                        className: 'global-param-error',
                        'data-testid': 'global-param-error',
                        role: 'alert',
                      },
                      row.error,
                    ),
                  ]
                : []),
            );
          }),
            ),
          ],
  );
}

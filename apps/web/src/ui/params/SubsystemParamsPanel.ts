/**
 * 子模块局部参数面板：编辑指定子模块定义的 `parameters` 声明表。
 *
 * 由建模分组的「局部参数」子页承载（variant='page'），按子模块定义 ID 编辑；
 * 局部参数全部在定义内部可见；仅勾选「外部设置」（external=true）的参数，
 * 才能在选中 Subsystem 块时于检查器中给定数值（params.parameterValues）。
 * 编辑折成单条 `set-subsystem-parameters` 原子语义命令（scope=定义 ID），
 * 支持撤销/重做与加载回显。
 */
import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import {
  DTYPE_CHOICES,
  DTYPE_CHOICE_LABELS,
  type Command,
  type DtypeChoice,
  type LocalParameterDecl,
  type ModelDocument,
} from '@ode/contracts';
import type { GlobalParamsStore } from './GlobalParamsPanel';

export interface SubsystemParamsPanelProps {
  store: GlobalParamsStore;
  definitionId: string;
  /** page：局部参数子页全宽表格；sidebar：紧凑卡片（默认，兼容独立嵌入） */
  variant?: 'sidebar' | 'page';
}

export interface LocalParameterRowDraft {
  key: string;
  name: string;
  type: DtypeChoice;
  /** 缺省值原始文本；留空表示无缺省值（勾选外部设置时实例必须给定） */
  defaultText: string;
  /** 是否允许在子模块实例（外部）设置数值；未勾选仅在定义内部可见 */
  external: boolean;
  error?: string;
}

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function nameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return '参数名不能为空';
  if (!NAME_PATTERN.test(trimmed)) return '参数名须为标识符（字母或下划线开头，仅含字母、数字、下划线）';
  return undefined;
}

function defaultError(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  if (!Number.isFinite(Number(trimmed))) return '缺省值必须为有限数值（留空表示无缺省值）';
  return undefined;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function tableSignature(parameters: Readonly<Record<string, LocalParameterDecl>> | undefined): string {
  const record = parameters ?? {};
  return Object.keys(record)
    .sort(compareNames)
    .map((name) => `${name}\u0000${String(record[name]?.type)}\u0000${String(record[name]?.default ?? '')}\u0000${record[name]?.external === true ? '1' : '0'}`)
    .join('\u0001');
}

function makeRows(
  parameters: Readonly<Record<string, LocalParameterDecl>> | undefined,
  keySeq: { current: number },
): LocalParameterRowDraft[] {
  const record = parameters ?? {};
  return Object.keys(record)
    .sort(compareNames)
    .map((name) => {
      keySeq.current += 1;
      const decl = record[name];
      return {
        key: `local-param-key-${String(keySeq.current)}`,
        name,
        type: (typeof decl?.type === 'string' ? decl.type : 'float64') as DtypeChoice,
        defaultText:
          typeof decl?.default === 'number' && Number.isFinite(decl.default)
            ? String(decl.default)
            : '',
        external: decl?.external === true,
      };
    });
}

function validateRows(rows: readonly LocalParameterRowDraft[]): Map<string, string> {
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
      defaultError(row.defaultText) ??
      (!row.external && row.defaultText.trim() === ''
        ? '未勾选外部设置时须填写缺省值（仅在定义内部可见）'
        : undefined);
    if (message !== undefined) errors.set(row.key, message);
  }
  return errors;
}

export function localParametersFromRows(
  rows: readonly LocalParameterRowDraft[],
): Record<string, LocalParameterDecl> | undefined {
  if (validateRows(rows).size > 0) return undefined;
  const table: Record<string, LocalParameterDecl> = {};
  const sorted = [...rows].sort((a, b) => compareNames(a.name.trim(), b.name.trim()));
  for (const row of sorted) {
    const name = row.name.trim();
    const defaultText = row.defaultText.trim();
    table[name] = {
      type: row.type,
      ...(defaultText !== '' ? { default: Number(defaultText) } : {}),
      ...(row.external ? { external: true } : {}),
    };
  }
  return table;
}

function nextDefaultName(rows: readonly LocalParameterRowDraft[]): string {
  const used = new Set(rows.map((row) => row.name.trim()));
  let index = 1;
  while (used.has(`param${String(index)}`)) index += 1;
  return `param${String(index)}`;
}

export function SubsystemParamsPanel(props: SubsystemParamsPanelProps): ReactElement {
  const { store, definitionId, variant = 'sidebar' } = props;
  const isPage = variant === 'page';
  const parameters = useSyncExternalStore(
    useCallback((onStoreChange: () => void) => store.subscribe(onStoreChange), [store]),
    () => store.getDocument().semantic.subsystems?.[definitionId]?.parameters,
  );
  const keySeq = useRef(0);
  const [rows, setRows] = useState<LocalParameterRowDraft[]>(() => makeRows(parameters, keySeq));
  const observedSignature = useRef(tableSignature(parameters));
  const pendingSignature = useRef<string | null>(null);

  useEffect(() => {
    const nextSignature = tableSignature(parameters);
    if (nextSignature === observedSignature.current) return;
    observedSignature.current = nextSignature;
    if (pendingSignature.current === nextSignature) {
      pendingSignature.current = null;
      return;
    }
    pendingSignature.current = null;
    setRows(makeRows(parameters, keySeq));
  }, [parameters]);

  const applyRows = (nextRows: readonly LocalParameterRowDraft[]): void => {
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
    const table = localParametersFromRows(nextRows);
    if (!table) return;
    const nextSignature = tableSignature(table);
    setRows(nextRows.map((row) => ({ ...row, error: undefined })));
    if (nextSignature === observedSignature.current) return;
    pendingSignature.current = nextSignature;
    store.dispatch({
      kind: 'set-subsystem-parameters',
      target: 'semantic',
      scope: definitionId,
      payload: { parameters: table },
    } as Command);
  };

  const onAdd = (): void => {
    keySeq.current += 1;
    const row: LocalParameterRowDraft = {
      key: `local-param-key-${String(keySeq.current)}`,
      name: nextDefaultName(rows),
      type: 'float64',
      defaultText: '0',
      external: false,
    };
    applyRows([...rows, row].sort((a, b) => compareNames(a.name.trim(), b.name.trim())));
  };

  return createElement(
    'section',
    {
      className: `global-params-panel local-params-panel${isPage ? ' local-params-panel--page' : ''}`,
      'data-testid': 'subsystem-params-panel',
      'data-variant': variant,
      'data-definition-id': definitionId,
      'aria-label': '子模块局部参数',
    },
    createElement(
      'div',
      { className: 'global-params-head' },
      createElement('h3', { className: 'global-params-title' }, isPage ? '参数声明表' : '局部参数'),
      createElement(
        'button',
        {
          type: 'button',
          className: 'global-param-add',
          'data-testid': 'subsystem-param-add',
          title: '为当前子模块定义新增局部参数',
          onClick: onAdd,
        },
        '新增参数',
      ),
    ),
    isPage
      ? createElement(
          'div',
          { className: 'local-param-table-head' },
          createElement('span', null, '参数名'),
          createElement('span', null, '类型'),
          createElement('span', null, '缺省值（可选）'),
          createElement('span', null, '外部设置'),
          createElement('span', null, '操作'),
        )
      : null,
    rows.length === 0
      ? createElement(
          'p',
          { className: 'global-params-empty', 'data-testid': 'subsystem-params-empty' },
          '暂无局部参数',
        )
      : createElement(
          'div',
          {
            className: 'global-param-list',
            role: 'group',
            'aria-label': '子模块局部参数表',
          },
          ...rows.map((row) => {
            const hasError = row.error !== undefined;
            return createElement(
              'div',
              {
                key: row.key,
                className: `global-param-row local-param-row${hasError ? ' has-error' : ''}`,
                'data-testid': 'subsystem-param-row',
                'data-param-name': row.name,
              },
              createElement('input', {
                type: 'text',
                className: 'global-param-name',
                'data-testid': 'subsystem-param-name',
                name: `local-name-${row.key}`,
                value: row.name,
                placeholder: '参数名',
                'aria-label': '局部参数名',
                onChange: (event: { target: { value: string } }) => {
                  const value = event.target.value;
                  applyRows(rows.map((item) => (item.key === row.key ? { ...item, name: value } : item)));
                },
              }),
              createElement(
                'select',
                {
                  className: 'global-param-type',
                  'data-testid': 'subsystem-param-type',
                  name: `local-type-${row.key}`,
                  value: row.type,
                  'aria-label': '局部参数类型',
                  onChange: (event: { target: { value: string } }) => {
                    const value = event.target.value as DtypeChoice;
                    applyRows(rows.map((item) => (item.key === row.key ? { ...item, type: value } : item)));
                  },
                },
                ...DTYPE_CHOICES.map((choice) =>
                  createElement('option', { key: choice, value: choice }, DTYPE_CHOICE_LABELS[choice]),
                ),
              ),
              createElement('input', {
                type: 'text',
                className: 'global-param-value',
                'data-testid': 'subsystem-param-default',
                name: `local-default-${row.key}`,
                value: row.defaultText,
                placeholder: '缺省值（可选）',
                'aria-label': '局部参数缺省值',
                onChange: (event: { target: { value: string } }) => {
                  const value = event.target.value;
                  applyRows(rows.map((item) => (item.key === row.key ? { ...item, defaultText: value } : item)));
                },
              }),
              createElement(
                'label',
                {
                  className: 'global-param-tunable-wrap local-param-external-wrap',
                  title: '勾选后可在子模块实例检查器中设置该参数；未勾选仅在定义内部可见',
                },
                createElement('input', {
                  type: 'checkbox',
                  className: 'global-param-tunable',
                  'data-testid': 'subsystem-param-external',
                  'aria-label': '外部设置',
                  checked: row.external,
                  onChange: (event: { target: { checked: boolean } }) => {
                    applyRows(rows.map((item) =>
                      item.key === row.key ? { ...item, external: event.target.checked } : item,
                    ));
                  },
                }),
                createElement('span', null, '外部'),
              ),
              createElement(
                'button',
                {
                  type: 'button',
                  className: 'global-param-remove',
                  'data-testid': 'subsystem-param-remove',
                  title: '删除该局部参数',
                  onClick: () => applyRows(rows.filter((item) => item.key !== row.key)),
                },
                '×',
              ),
              hasError
                ? createElement(
                    'div',
                    { className: 'global-param-error', role: 'alert' },
                    row.error,
                  )
                : null,
            );
          }),
        ),
  );
}

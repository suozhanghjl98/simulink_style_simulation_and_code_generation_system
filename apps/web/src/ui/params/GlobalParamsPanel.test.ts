// @vitest-environment jsdom
/**
 * 全局参数面板测试：订阅 store 渲染、行内校验、整表 set-parameters 派发与撤销/重做/重载同步。
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelDocument, ParameterDecl } from '@ode/contracts';
import { createAppStore } from '../../store';
import type { AppStoreHandle } from '../../store/types';
import { DTYPE_CHOICES, DTYPE_CHOICE_LABELS } from '@ode/contracts';
import { GlobalParamsPanel, PARAM_NAME_PATTERN } from './GlobalParamsPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDocument(parameters?: Record<string, ParameterDecl>): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'm-params',
    name: 'params',
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      ...(parameters ? { parameters } : {}),
    },
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

let container: HTMLDivElement;
let root: Root;

function mount(store: AppStoreHandle): void {
  act(() => {
    root.render(createElement(GlobalParamsPanel, { store }));
  });
}

function rows(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-testid="global-param-row"]'));
}

function rowByName(name: string): HTMLElement | undefined {
  return rows().find((row) => row.getAttribute('data-param-name') === name);
}

function inputOf(row: HTMLElement, testId: 'global-param-name' | 'global-param-value'): HTMLInputElement {
  return row.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`) as HTMLInputElement;
}

function selectOf(row: HTMLElement): HTMLSelectElement {
  return row.querySelector<HTMLSelectElement>('[data-testid="global-param-type"]') as HTMLSelectElement;
}

function checkboxOf(row: HTMLElement): HTMLInputElement {
  return row.querySelector<HTMLInputElement>('[data-testid="global-param-tunable"]') as HTMLInputElement;
}

beforeEach(() => {
  document.body.replaceChildren();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('GlobalParamsPanel 渲染与订阅', () => {
  it('无参数时显示空态，面板与新增按钮始终存在', () => {
    const store = createAppStore(makeDocument());
    mount(store);
    expect(container.querySelector('[data-testid="global-params-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="global-param-add"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="global-params-empty"]')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('按名称排序渲染已加载文档的参数行：值、类型、可调与 11 项类型标签', () => {
    const store = createAppStore(
      makeDocument({
        zeta: { value: 0.7, type: 'float64', tunable: true },
        alpha: { value: 2, type: 'int32' },
        Ts: { value: 0.02, type: 'defaultFloat' },
      }),
    );
    mount(store);
    const names = rows().map((row) => inputOf(row, 'global-param-name').value);
    expect(names).toEqual(['Ts', 'alpha', 'zeta']);
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['Ts', 'alpha', 'zeta']);

    expect(inputOf(rowByName('Ts')!, 'global-param-value').value).toBe('0.02');
    expect(selectOf(rowByName('Ts')!).value).toBe('defaultFloat');
    expect(checkboxOf(rowByName('Ts')!).checked).toBe(false);
    expect(checkboxOf(rowByName('zeta')!).checked).toBe(true);
    expect(selectOf(rowByName('alpha')!).value).toBe('int32');

    // 每个类型下拉含全部 11 项（9 具体类型 + 浮点/整型 default）与中文标签
    const options = Array.from(selectOf(rowByName('alpha')!).options).map((option) => ({
      value: option.value,
      label: option.textContent,
    }));
    expect(options.map((option) => option.value)).toEqual([...DTYPE_CHOICES]);
    expect(options.map((option) => option.label)).toEqual(
      DTYPE_CHOICES.map((choice) => DTYPE_CHOICE_LABELS[choice]),
    );
    expect(options).toHaveLength(11);
  });

  it('外部文档变化（undo/redo/整表替换）同步重建行；移除 parameters 后回到空态', () => {
    const store = createAppStore(makeDocument({ k: { value: 1, type: 'int32' } }));
    mount(store);
    expect(rows()).toHaveLength(1);

    act(() => {
      store.dispatch({
        kind: 'set-parameters',
        target: 'semantic',
        payload: { parameters: { k: { value: 1, type: 'int32' }, p: { value: 9, type: 'float32' } } },
      });
    });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['k', 'p']);
    expect(inputOf(rowByName('p')!, 'global-param-value').value).toBe('9');

    act(() => store.undo());
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['k']);

    act(() => store.redo());
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['k', 'p']);

    act(() => store.reset(makeDocument()));
    expect(rows()).toHaveLength(0);
    expect(container.querySelector('[data-testid="global-params-empty"]')).not.toBeNull();
  });
});

describe('GlobalParamsPanel 编辑派发', () => {
  it('修改数值：派发单条 semantic set-parameters，保留输入节点与焦点，不触动其它字段', () => {
    const store = createAppStore(
      makeDocument({ alpha: { value: 2, type: 'int32' }, zeta: { value: 0.7, type: 'float64', tunable: true } }),
    );
    mount(store);
    const input = inputOf(rowByName('alpha')!, 'global-param-value');
    input.focus();
    setInputValue(input, '2.5');

    expect(store.getSemantic().parameters).toEqual({
      alpha: { value: 2.5, type: 'int32' },
      zeta: { value: 0.7, type: 'float64', tunable: true },
    });
    const undo = store.getHistory().undo;
    expect(undo).toHaveLength(1);
    expect(undo[0].cmd).toMatchObject({ kind: 'set-parameters', target: 'semantic' });
    expect(undo[0].patches.every((patch) => patch.path[0] === 'semantic')).toBe(true);
    // 自身派发回声不重建行：节点与焦点保持
    expect(inputOf(rowByName('alpha')!, 'global-param-value')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('2.5');

    // 一次撤销恢复旧值并回显到输入框
    act(() => store.undo());
    const restored = inputOf(rowByName('alpha')!, 'global-param-value');
    expect(restored.value).toBe('2');
    expect(store.getSemantic().parameters?.alpha).toEqual({ value: 2, type: 'int32' });
  });

  it('非法/非有限数值不派发、不产生历史，就地显示行内错误；改回合法值后恢复', () => {
    const store = createAppStore(makeDocument({ gain: { value: 1.5, type: 'float64' } }));
    mount(store);
    const input = inputOf(rowByName('gain')!, 'global-param-value');
    const historyBefore = store.getHistory().undo.length;

    for (const invalid of ['abc', '', 'Infinity', '-Infinity', 'NaN', '1e999']) {
      setInputValue(input, invalid);
      expect(input.value).toBe(invalid);
      expect(store.getHistory().undo).toHaveLength(historyBefore);
      expect(store.getSemantic().parameters).toEqual({ gain: { value: 1.5, type: 'float64' } });
      const row = rows()[0];
      expect(row.classList.contains('has-error')).toBe(true);
      const error = row.querySelector('[data-testid="global-param-error"]');
      expect(error?.textContent).toContain('有限数值');
      expect(input.getAttribute('aria-invalid')).toBe('true');
      // 输入节点不重建，保留用户原始文本
      expect(inputOf(row, 'global-param-value')).toBe(input);
    }

    setInputValue(input, '-3.25');
    expect(store.getSemantic().parameters?.gain).toEqual({ value: -3.25, type: 'float64' });
    expect(store.getHistory().undo).toHaveLength(historyBefore + 1);
    const row = rows()[0];
    expect(row.classList.contains('has-error')).toBe(false);
    expect(row.querySelector('[data-testid="global-param-error"]')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('参数名内联重命名：非法标识符/重名不派发并提示，合法后整表替换（保留新名与旧值）', () => {
    const store = createAppStore(
      makeDocument({ alpha: { value: 2, type: 'int32' }, zeta: { value: 0.7, type: 'float64' } }),
    );
    mount(store);
    const nameInput = inputOf(rowByName('alpha')!, 'global-param-name');
    nameInput.focus();
    const before = structuredClone(store.getSemantic().parameters);

    for (const invalid of ['1bad', 'a-b', 'bad name', '']) {
      setInputValue(nameInput, invalid);
      expect(store.getHistory().undo).toHaveLength(0);
      expect(store.getSemantic().parameters).toEqual(before);
      const error = rows()[0].querySelector('[data-testid="global-param-error"]');
      expect(error).not.toBeNull();
      expect(inputOf(rows()[0], 'global-param-name')).toBe(nameInput);
    }

    // 与既有行重名：编辑行与被冲突行都标记错误，不派发
    setInputValue(nameInput, 'zeta');
    expect(store.getHistory().undo).toHaveLength(0);
    expect(store.getSemantic().parameters).toEqual(before);
    for (const row of rows()) {
      expect(row.querySelector('[data-testid="global-param-error"]')?.textContent).toContain('重复');
    }

    // 合法新名：一次命令替换键名，值/类型保留，输入节点与焦点保持
    setInputValue(nameInput, 'alpha_2');
    expect(store.getSemantic().parameters).toEqual({
      alpha_2: { value: 2, type: 'int32' },
      zeta: { value: 0.7, type: 'float64' },
    });
    expect(store.getHistory().undo).toHaveLength(1);
    expect(inputOf(rows()[0], 'global-param-name')).toBe(nameInput);
    expect(document.activeElement).toBe(nameInput);
    expect(nameInput.value).toBe('alpha_2');
    expect(rows()[0].querySelector('[data-testid="global-param-error"]')).toBeNull();
    expect(PARAM_NAME_PATTERN.test('alpha_2')).toBe(true);

    // 撤销：旧键名恢复并重建行
    act(() => store.undo());
    expect(store.getSemantic().parameters).toEqual(before);
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['alpha', 'zeta']);
  });

  it('修改类型与可调开关：各派发一条 set-parameters（默认不写 tunable，勾选写 true）', () => {
    const store = createAppStore(makeDocument({ kp: { value: 2, type: 'int32' } }));
    mount(store);
    const select = selectOf(rows()[0]);
    const floatDefault = Array.from(select.options).find((option) => option.textContent === '浮点 default');
    expect(floatDefault).toBeDefined();
    setSelectValue(select, floatDefault!.value);
    expect(store.getSemantic().parameters).toEqual({ kp: { value: 2, type: 'defaultFloat' } });
    expect(store.getHistory().undo).toHaveLength(1);

    const checkbox = checkboxOf(rows()[0]);
    click(checkbox);
    expect(store.getSemantic().parameters).toEqual({
      kp: { value: 2, type: 'defaultFloat', tunable: true },
    });
    expect(store.getHistory().undo).toHaveLength(2);
    expect(checkbox.checked).toBe(true);

    click(checkbox);
    expect(store.getSemantic().parameters).toEqual({ kp: { value: 2, type: 'defaultFloat' } });
    expect(checkbox.checked).toBe(false);
    expect(store.getHistory().undo).toHaveLength(3);
  });

  it('新增行：生成唯一默认名 paramN、值 0、float64 不可调，一步可撤销', () => {
    const store = createAppStore(makeDocument({ param2: { value: 5, type: 'int32' } }));
    mount(store);
    const addButton = container.querySelector('[data-testid="global-param-add"]');

    click(addButton);
    expect(store.getSemantic().parameters).toEqual({
      param1: { value: 0, type: 'float64' },
      param2: { value: 5, type: 'int32' },
    });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['param1', 'param2']);
    expect(rows().map((row) => inputOf(row, 'global-param-value').value)).toEqual(['0', '5']);
    expect(selectOf(rowByName('param1')!).value).toBe('float64');
    expect(checkboxOf(rowByName('param1')!).checked).toBe(false);

    click(addButton);
    expect(Object.keys(store.getSemantic().parameters ?? {})).toEqual(['param1', 'param2', 'param3']);
    expect(store.getSemantic().parameters?.param3).toEqual({ value: 0, type: 'float64' });
    expect(rows()).toHaveLength(3);

    act(() => store.undo());
    expect(Object.keys(store.getSemantic().parameters ?? {})).toEqual(['param1', 'param2']);
    expect(rows()).toHaveLength(2);
    act(() => store.undo());
    expect(store.getSemantic().parameters).toEqual({ param2: { value: 5, type: 'int32' } });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['param2']);
  });

  it('删除行：一步撤销恢复；删除最后一行移除 semantic.parameters 字段', () => {
    const store = createAppStore(
      makeDocument({ alpha: { value: 2, type: 'int32' }, zeta: { value: 0.7, type: 'float64' } }),
    );
    mount(store);
    const removeOf = (name: string): Element | null =>
      rowByName(name)?.querySelector('[data-testid="global-param-remove"]') ?? null;

    click(removeOf('alpha'));
    expect(store.getSemantic().parameters).toEqual({ zeta: { value: 0.7, type: 'float64' } });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['zeta']);
    expect(store.getHistory().undo).toHaveLength(1);

    click(removeOf('zeta'));
    expect(store.getSemantic().parameters).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(store.getSemantic(), 'parameters')).toBe(false);
    expect(rows()).toHaveLength(0);
    expect(container.querySelector('[data-testid="global-params-empty"]')).not.toBeNull();
    expect(store.getHistory().undo).toHaveLength(2);

    act(() => store.undo());
    expect(store.getSemantic().parameters).toEqual({ zeta: { value: 0.7, type: 'float64' } });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['zeta']);
    act(() => store.undo());
    expect(store.getSemantic().parameters).toEqual({
      alpha: { value: 2, type: 'int32' },
      zeta: { value: 0.7, type: 'float64' },
    });
    expect(rows().map((row) => row.getAttribute('data-param-name'))).toEqual(['alpha', 'zeta']);
  });

  it('同值编辑不重复派发（数值文本等价如 2 与 2.0）', () => {
    const store = createAppStore(makeDocument({ k: { value: 2, type: 'int32' } }));
    mount(store);
    const input = inputOf(rows()[0], 'global-param-value');
    setInputValue(input, '2.0');
    expect(store.getHistory().undo).toHaveLength(0);
    expect(input.value).toBe('2.0');
    setInputValue(input, '3');
    expect(store.getHistory().undo).toHaveLength(1);
    expect(store.getSemantic().parameters?.k?.value).toBe(3);
  });

  it('类别选择可切换常数/参数，常数自动清空并禁用可调勾选', () => {
    const store = createAppStore(makeDocument({ k: { value: 2, type: 'float64', tunable: true } }));
    mount(store);
    const kind = rows()[0].querySelector<HTMLSelectElement>('[data-testid="global-param-kind"]')!;
    const tunable = rows()[0].querySelector<HTMLInputElement>('[data-testid="global-param-tunable"]')!;
    expect(kind.value).toBe('parameter');
    expect(tunable.disabled).toBe(false);
    setSelectValue(kind, 'constant');
    expect(store.getSemantic().parameters?.k).toEqual({ value: 2, type: 'float64', kind: 'constant' });
    expect(tunable.checked).toBe(false);
    expect(tunable.disabled).toBe(true);
    setSelectValue(kind, 'parameter');
    expect(store.getSemantic().parameters?.k).toEqual({ value: 2, type: 'float64' });
    expect(tunable.disabled).toBe(false);
  });
});

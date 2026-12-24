// @vitest-environment jsdom
/**
 * 全局参数页应用级测试：建模分组子页标签 / 独立路由直达 / 全宽表格搜索筛选 /
 * 编辑仍作用于完整 semantic.parameters 且跨页保留。
 */
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDocument, ParameterDecl } from '@ode/contracts';
import { createEditorAdapter } from '../adapter';
import { createApp, type AppServices } from '../app';
import { createAppStore, selectionStore } from '../store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDocument(parameters?: Record<string, ParameterDecl>): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'app-params-page',
    name: '参数工程',
    semantic: {
      blocks: [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      ...(parameters ? { parameters } : {}),
    },
  };
}

interface Mounted {
  app: AppServices;
  root: HTMLDivElement;
  q<T extends Element = HTMLElement>(selector: string): T | null;
  qAll<T extends Element = HTMLElement>(selector: string): T[];
  dispose(): Promise<void>;
}

async function mountApp(doc: ModelDocument): Promise<Mounted> {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  let application!: AppServices;
  await act(async () => {
    application = createApp(root, {
      store: createAppStore(doc),
      adapter: createEditorAdapter(),
      url: 'ws://127.0.0.1/ws',
    });
  });
  const q = <T extends Element = HTMLElement>(selector: string): T | null =>
    root.querySelector<T>(selector);
  const qAll = <T extends Element = HTMLElement>(selector: string): T[] =>
    Array.from(root.querySelectorAll<T>(selector));
  return {
    app: application,
    root,
    q,
    qAll,
    async dispose() {
      await act(async () => {
        application.dispose();
      });
      selectionStore.getState().clear();
      document.body.replaceChildren();
    },
  };
}

async function setInputValue(input: HTMLInputElement | null, value: string): Promise<void> {
  expect(input).not.toBeNull();
  const el = input as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function setSelectValue(select: HTMLSelectElement | null, value: string): Promise<void> {
  expect(select).not.toBeNull();
  const el = select as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

describe('全局参数页与建模分组子页', () => {
  it('建模页与全局参数页共享建模分组：子页标签切换、页头高亮与画布卸载', async () => {
    const mounted = await mountApp(makeDocument({ alpha: { value: 2, type: 'int32' } }));
    const { app, q, qAll } = mounted;
    try {
      expect(qAll('[data-testid^="nav-"]')).toHaveLength(3);
      expect(q('[data-testid="model-group-nav"]')).not.toBeNull();
      expect(q('[data-testid="subnav-model"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="subnav-params"]')?.getAttribute('aria-current')).toBeNull();

      await act(async () => {
        app.route.set('params');
      });
      expect(q('[data-testid="page-params"]')).not.toBeNull();
      expect(q('[data-testid="page-model"]')).toBeNull();
      expect(q('[data-testid="editor-canvas"]')).toBeNull();
      expect(app.adapter.isMounted()).toBe(false);
      // 建模分组子页：页头高亮「建模」，子页标签高亮「全局参数」
      expect(q('[data-testid="nav-model"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="nav-run"]')?.getAttribute('aria-current')).toBeNull();
      expect(q('[data-testid="subnav-params"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="model-group-nav"]')).not.toBeNull();

      // 非建模分组页面不显示子页标签
      await act(async () => {
        app.route.set('run');
      });
      expect(q('[data-testid="page-run"]')).not.toBeNull();
      expect(q('[data-testid="model-group-nav"]')).toBeNull();
      expect(q('[data-testid="nav-run"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="nav-model"]')?.getAttribute('aria-current')).toBeNull();

      await act(async () => {
        app.route.set('results');
      });
      expect(q('[data-testid="model-group-nav"]')).toBeNull();

      // 切回参数页再切回建模页：画布重新挂载
      await act(async () => {
        app.route.set('params');
      });
      await act(async () => {
        app.route.set('model');
      });
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      expect(app.adapter.isMounted()).toBe(true);
      expect(q('[data-testid="subnav-model"]')?.getAttribute('aria-current')).toBe('page');
    } finally {
      await mounted.dispose();
    }
  });

  it('全宽表格：搜索/筛选只影响展示，过滤状态下编辑仍写入完整参数表', async () => {
    const mounted = await mountApp(
      makeDocument({
        zeta: { value: 0.7, type: 'float64', tunable: true },
        alpha: { value: 2, type: 'int32' },
        Ts: { value: 0.02, type: 'defaultFloat' },
        beta: { value: 3, type: 'float32' },
      }),
    );
    const { app, q, qAll } = mounted;
    try {
      await act(async () => {
        app.route.set('params');
      });
      expect(q('[data-testid="page-params"] [data-testid="global-params-panel"]')?.getAttribute('data-variant')).toBe('page');
      expect(q('[data-testid="params-count"]')?.textContent).toBe('共 4 项 · 可调 1 项');
      expect(q('[data-testid="params-summary"]')?.textContent).toContain('参数工程');
      expect(q('[data-testid="params-summary"]')?.textContent).toContain('待编译');

      const rowNames = (): Array<string | null> =>
        qAll('[data-testid="global-param-row"]').map((row) => row.getAttribute('data-param-name'));
      expect(rowNames()).toEqual(['Ts', 'alpha', 'beta', 'zeta']);
      expect(q('.global-param-table-head')).not.toBeNull();

      // 搜索：不区分大小写，仅显示匹配行
      const search = q<HTMLInputElement>('[data-testid="params-search"]');
      await setInputValue(search, 'ALP');
      expect(rowNames()).toEqual(['alpha']);

      // 过滤状态下编辑可见行：只改 alpha，隐藏的 zeta 不受影响
      const valueInput = q<HTMLInputElement>(
        '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
      );
      await setInputValue(valueInput, '5');
      expect(app.store.getSemantic().parameters).toEqual({
        Ts: { value: 0.02, type: 'defaultFloat' },
        alpha: { value: 5, type: 'int32' },
        beta: { value: 3, type: 'float32' },
        zeta: { value: 0.7, type: 'float64', tunable: true },
      });
      expect(qAll('[data-testid="global-param-row"]')).toHaveLength(1);

      // 清空搜索后按可调性筛选
      await setInputValue(search, '');
      expect(rowNames()).toEqual(['Ts', 'alpha', 'beta', 'zeta']);
      const filter = q<HTMLSelectElement>('[data-testid="params-filter"]');
      await setSelectValue(filter, 'tunable');
      expect(rowNames()).toEqual(['zeta']);
      await setSelectValue(filter, 'fixed');
      expect(rowNames()).toEqual(['Ts', 'alpha', 'beta']);

      // 无匹配：给出专门提示而非「暂无全局参数」
      await setInputValue(search, 'zzz');
      expect(qAll('[data-testid="global-param-row"]')).toHaveLength(0);
      expect(q('[data-testid="global-params-no-match"]')).not.toBeNull();
      expect(q('[data-testid="global-params-empty"]')).toBeNull();

      // 筛选状态下新增参数：清空筛选后新行可见
      await click(q('[data-testid="global-param-add"]'));
      expect(q<HTMLInputElement>('[data-testid="params-search"]')?.value).toBe('');
      expect(q<HTMLSelectElement>('[data-testid="params-filter"]')?.value).toBe('all');
      expect(Object.keys(app.store.getSemantic().parameters ?? {})).toEqual([
        'Ts',
        'alpha',
        'beta',
        'param1',
        'zeta',
      ]);
      expect(rowNames()).toEqual(['Ts', 'alpha', 'beta', 'param1', 'zeta']);
    } finally {
      await mounted.dispose();
    }
  });

  it('跨页保留编辑结果：参数页修改后切回建模页不再内嵌参数面板，回到参数页仍显示新值且可撤销', async () => {
    const mounted = await mountApp(
      makeDocument({
        alpha: { value: 2, type: 'int32' },
        zeta: { value: 0.7, type: 'float64', tunable: true },
      }),
    );
    const { app, q } = mounted;
    try {
      await act(async () => {
        app.route.set('params');
      });
      const input = q<HTMLInputElement>(
        '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
      );
      await setInputValue(input, '8');
      expect(app.store.getSemantic().parameters?.alpha?.value).toBe(8);

      await act(async () => {
        app.route.set('model');
      });
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      // 建模页左栏块库只保留块库本身，全局参数不再内嵌
      expect(q('[data-testid="global-params-panel"]')).toBeNull();
      expect(q('[data-testid="block-palette"]')).not.toBeNull();
      expect(q('[data-testid="model-group-nav"]')).not.toBeNull();

      // 切回参数页仍反映编辑结果；撤销后回旧值
      await act(async () => {
        app.route.set('params');
      });
      expect(
        q<HTMLInputElement>(
          '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
        )?.value,
      ).toBe('8');
      await act(async () => {
        app.store.undo();
      });
      expect(
        q<HTMLInputElement>(
          '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
        )?.value,
      ).toBe('2');
    } finally {
      await mounted.dispose();
    }
  });
});

// @vitest-environment jsdom
/**
 * 建模页全局参数面板与信号变量存储块的应用级接线测试：
 * 面板挂载在建模页左栏块库下方，随 store 订阅刷新，编辑走 set-parameters 与撤销/重做/加载。
 */
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDocument, ParameterDecl } from '@ode/contracts';
import { createEditorAdapter } from './adapter';
import { createApp, type AppServices } from './app';
import { createAppStore, selectionStore } from './store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDocument(parameters?: Record<string, ParameterDecl>): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'app-params',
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

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function unmount(mounted: Mounted): Promise<void> {
  await mounted.dispose();
}

describe('建模页全局参数面板与信号存储块', () => {
  it('面板位于建模页左栏块库下方；块库显示变量存储分组与 Signal Write / Signal Read', async () => {
    const mounted = await mountApp(makeDocument());
    const { q, qAll } = mounted;
    try {
      const panel = q('[data-testid="global-params-panel"]');
      expect(panel).not.toBeNull();
      expect(panel?.closest('[data-testid="page-model"]')).not.toBeNull();
      // 与块库同处左侧第一个 panel（不新增网格列）
      const leftPanel = q('[data-testid="block-palette"]')?.closest('section.panel');
      expect(leftPanel).not.toBeNull();
      expect(leftPanel?.contains(panel as Node)).toBe(true);
      expect(q('[data-testid="page-model"]')?.children).toHaveLength(3);
      expect(q('[data-testid="global-params-empty"]')).not.toBeNull();

      const storageGroup = q('section[data-group="变量存储"]');
      expect(storageGroup).not.toBeNull();
      const storageTypes = Array.from(
        storageGroup?.querySelectorAll('[data-testid="palette-item"]') ?? [],
      ).map((item) => item.getAttribute('data-block-type'));
      expect(storageTypes).toEqual(['SignalWrite', 'SignalRead']);
      expect(
        q('[data-testid="palette-item"][data-block-type="SignalWrite"] .palette-label')?.textContent,
      ).toBe('Signal Write');
      expect(
        q('[data-testid="palette-item"][data-block-type="SignalRead"] .palette-label')?.textContent,
      ).toBe('Signal Read');
      // 拖入/双击添加新块类型仍走注册表：SignalWrite 参数含 name 必填默认无、端口 u
      expect(
        Array.from(
          qAll('[data-block-type="SignalWrite"] [data-port-name]'),
        ).map((el) => el.getAttribute('data-port-name')),
      ).toEqual(['u']);
      expect(
        Array.from(
          qAll('[data-block-type="SignalRead"] [data-port-name]'),
        ).map((el) => el.getAttribute('data-port-name')),
      ).toEqual(['y']);
    } finally {
      await unmount(mounted);
    }
  });

  it('加载含全局参数的工程显示参数行；面板编辑派发 set-parameters 并可由工具条撤销/重做', async () => {
    const mounted = await mountApp(
      makeDocument({
        zeta: { value: 0.7, type: 'float64', tunable: true },
        alpha: { value: 2, type: 'int32' },
      }),
    );
    const { app, q, qAll } = mounted;
    try {
      const rowNames = (): Array<string | null> =>
        qAll('[data-testid="global-param-row"]').map((row) => row.getAttribute('data-param-name'));
      expect(rowNames()).toEqual(['alpha', 'zeta']);

      const valueInput = qAll<HTMLInputElement>(
        '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
      )[0];
      expect(valueInput.value).toBe('2');
      await setInputValue(valueInput, '4.5');
      expect(app.store.getSemantic().parameters).toEqual({
        alpha: { value: 4.5, type: 'int32' },
        zeta: { value: 0.7, type: 'float64', tunable: true },
      });
      expect(app.store.getHistory().undo).toHaveLength(1);
      // 输入节点在自身派发后保持（不重建）
      expect(
        qAll<HTMLInputElement>(
          '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
        )[0],
      ).toBe(valueInput);

      // 非法输入不写入 store、不产生新历史，行内提示
      await setInputValue(valueInput, 'oops');
      expect(app.store.getHistory().undo).toHaveLength(1);
      expect(app.store.getSemantic().parameters?.alpha?.value).toBe(4.5);
      expect(
        q('[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-error"]')
          ?.textContent,
      ).toContain('有限数值');

      // 工具条撤销：store 与面板同步回旧值；非法编辑状态被外部同步覆盖
      await click(q('[data-testid="undo-button"]'));
      expect(app.store.getSemantic().parameters?.alpha).toEqual({ value: 2, type: 'int32' });
      expect(rowNames()).toEqual(['alpha', 'zeta']);
      expect(
        q<HTMLInputElement>(
          '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
        )?.value,
      ).toBe('2');
      await click(q('[data-testid="redo-button"]'));
      expect(app.store.getSemantic().parameters?.alpha?.value).toBe(4.5);
      expect(
        q<HTMLInputElement>(
          '[data-testid="global-param-row"][data-param-name="alpha"] [data-testid="global-param-value"]',
        )?.value,
      ).toBe('4.5');

      // 新增/删除行按钮经面板落到 store，各一步撤销
      await click(q('[data-testid="global-param-add"]'));
      expect(Object.keys(app.store.getSemantic().parameters ?? {})).toEqual([
        'alpha',
        'param1',
        'zeta',
      ]);
      expect(rowNames()).toEqual(['alpha', 'param1', 'zeta']);
      await click(
        q(
          '[data-testid="global-param-row"][data-param-name="param1"] [data-testid="global-param-remove"]',
        ),
      );
      expect(Object.keys(app.store.getSemantic().parameters ?? {})).toEqual(['alpha', 'zeta']);
      expect(rowNames()).toEqual(['alpha', 'zeta']);
    } finally {
      await unmount(mounted);
    }
  });

  it('loadProject 替换文档后参数行随新文档刷新（旧参数清除、新参数显示）', async () => {
    const mounted = await mountApp(makeDocument({ old: { value: 1, type: 'int32' } }));
    const { app, qAll } = mounted;
    try {
      expect(
        qAll('[data-testid="global-param-row"]').map((row) => row.getAttribute('data-param-name')),
      ).toEqual(['old']);
      await act(async () => {
        app.loadProject(makeDocument({ fresh: { value: 3.5, type: 'float64' } }));
      });
      expect(
        qAll('[data-testid="global-param-row"]').map((row) => row.getAttribute('data-param-name')),
      ).toEqual(['fresh']);
      expect(
        qAll<HTMLInputElement>('[data-testid="global-param-value"]')[0]?.value,
      ).toBe('3.5');
      await act(async () => {
        app.loadProject(makeDocument());
      });
      expect(qAll('[data-testid="global-param-row"]')).toHaveLength(0);
    } finally {
      await unmount(mounted);
    }
  });
});

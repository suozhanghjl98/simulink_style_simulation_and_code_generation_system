// @vitest-environment jsdom
/** 匹配项检查器 + 点击跳转（含作用域切换）+ 画布红框触发的集成测试。 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { createEditorAdapter } from './adapter';
import { toFlowNodes } from './adapter/xyflow';
import { createApp, createAppServices, type AppServices } from './app';
import { createAppStore, emptyModelDocument, selectionStore, type ScopeFrame } from './store';
import type { MockInstance } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 集成文档：根含全局 Goto/From 与 SignalWrite/Read，子模块中含跨作用域匹配项 */
function matchDocument(): ModelDocument {
  const base = emptyModelDocument();
  return {
    ...base,
    id: 'mdl_match_app',
    name: '集成模型',
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'gA', type: 'Goto', params: { tag: 'A', scope: 'global' } },
        { id: 'fA1', type: 'From', params: { tag: 'A' } },
        { id: 'fA2', type: 'From', params: { tag: 'A' } },
        { id: 'fOther', type: 'From', params: { tag: 'B' } },
        { id: 'sw', type: 'SignalWrite', params: { name: 'sig', dtype: 'float64' } },
        { id: 'sr1', type: 'SignalRead', params: { name: 'sig' } },
        { id: 'swOther', type: 'SignalWrite', params: { name: 'other', dtype: 'float64' } },
        { id: 'plain', type: 'Constant', params: { value: 2 } },
        { id: 'sub1', type: 'Subsystem', params: { definition: 'def1' } },
      ],
      lines: [],
      subsystems: {
        def1: {
          name: '子模块一',
          blocks: [
            { id: 'fInnerA', type: 'From', params: { tag: 'A' } },
            { id: 'gLocal', type: 'Goto', params: { tag: 'L' } },
            { id: 'fLocal', type: 'From', params: { tag: 'L' } },
            { id: 'srInner', type: 'SignalRead', params: { name: 'sig' } },
          ],
          lines: [],
        },
      },
    },
    view: {
      nodes: [
        { id: 'gA', x: 0, y: 5 },
        { id: 'fA1', x: 160, y: 5 },
        { id: 'fA2', x: 320, y: 5 },
        { id: 'fOther', x: 480, y: 5 },
        { id: 'sw', x: 0, y: 100 },
        { id: 'sr1', x: 200, y: 100 },
        { id: 'swOther', x: 400, y: 100 },
        { id: 'plain', x: 0, y: 200 },
        { id: 'sub1', x: 200, y: 200 },
      ],
      edges: [],
      subsystems: {
        def1: {
          nodes: [
            { id: 'fInnerA', x: 0, y: 5 },
            { id: 'gLocal', x: 160, y: 5 },
            { id: 'fLocal', x: 320, y: 5 },
            { id: 'srInner', x: 160, y: 100 },
          ],
          edges: [],
        },
      },
    },
  };
}

const INNER_STACK: readonly ScopeFrame[] = [
  { definitionId: 'def1', instanceId: 'sub1' },
];

interface MountedApp {
  app: AppServices;
  store: ReturnType<typeof createAppStore>;
  q: <T extends Element = HTMLElement>(selector: string) => T | null;
  qAll: <T extends Element = HTMLElement>(selector: string) => T[];
  highlightSpy: MockInstance<(ids: readonly string[]) => void>;
  centerSpy: MockInstance<(id: string) => void>;
  dispose(): Promise<void>;
}

async function mountApp(store = createAppStore(matchDocument())): Promise<MountedApp> {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  let application!: AppServices;
  await act(async () => {
    application = createApp(root, {
      store,
      adapter: createEditorAdapter(),
      url: 'ws://127.0.0.1/ws',
    });
  });
  const q = <T extends Element = HTMLElement>(selector: string): T | null =>
    root.querySelector<T>(selector);
  const qAll = <T extends Element = HTMLElement>(selector: string): T[] =>
    Array.from(root.querySelectorAll<T>(selector));
  // 监视红框集合与居中调用：jsdom 下 React Flow 不测量节点，直接校验适配器高亮集合
  const highlightSpy = vi.spyOn(application.adapter, 'setMatchHighlight');
  const centerSpy = vi.spyOn(application.adapter, 'centerOn');
  return {
    app: application,
    store,
    q,
    qAll,
    highlightSpy,
    centerSpy,
    async dispose() {
      await act(async () => {
        application.dispose();
      });
      selectionStore.getState().clear();
      document.body.replaceChildren();
    },
  };
}

async function fireClick(target: Element | null | undefined): Promise<void> {
  expect(target).toBeTruthy();
  await act(async () => {
    target?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function select(app: AppServices, ids: string[], edgeIds: string[] = []): Promise<void> {
  await act(async () => {
    app.adapter.handleEvent({ type: 'select', ids, edgeIds });
  });
}

async function setInputValue(target: HTMLInputElement | null, value: string): Promise<void> {
  expect(target).toBeTruthy();
  const input = target as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 最近一次 setMatchHighlight 的高亮集合 */
function lastHighlight(mounted: MountedApp): readonly string[] {
  const calls = mounted.highlightSpy.mock.calls;
  return calls.length > 0 ? calls[calls.length - 1]![0] : [];
}

/** 画布红框数量：与 xyflow 节点生成一致（仅未选中节点叠加红框） */
function redBoxCount(mounted: MountedApp): number {
  const adapter = mounted.app.adapter;
  return toFlowNodes(
    adapter.getCanvas(),
    adapter.getSelection(),
    adapter.getFocus(),
    new Set(lastHighlight(mounted)),
  ).filter((node) => node.data.matchHighlight === true).length;
}

function matchItemIds(mounted: MountedApp): string[] {
  return mounted.qAll('[data-testid="match-item"]').map((item) =>
    item.getAttribute('data-target-block-id') ?? '',
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  selectionStore.getState().clear();
  document.body.replaceChildren();
});

describe('匹配项检查器与红框触发', () => {
  it('单选 Goto：红框数量与「匹配的 From」一致，点击跳转选中对应 From', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['gA']);
      // 检查器列出全部 3 项；红框仅覆盖当前作用域可见的 2 项
      expect(lastHighlight(mounted)).toEqual(['fA1', 'fA2']);
      expect(redBoxCount(mounted)).toBe(2);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 From (3)');
      expect(matchItemIds(mounted)).toEqual(['fA1', 'fA2', 'fInnerA']);
      expect(mounted.q('[data-testid="match-item"] .match-item-scope')?.textContent).toBe('集成模型');

      // 点击根作用域的 From：选中切换且调用居中
      await fireClick(mounted.qAll('[data-testid="match-item"]')[0]);
      expect(selectionStore.getState().selectedIds).toEqual(['fA1']);
      expect(mounted.app.getScopeStack()).toEqual([]);
      expect(mounted.centerSpy).toHaveBeenCalledWith('fA1');
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 Goto (1)');
      expect(matchItemIds(mounted)).toEqual(['gA']);
      expect(lastHighlight(mounted)).toEqual(['gA']);
    } finally {
      await mounted.dispose();
    }
  });

  it('单选 From：显示「匹配的 Goto」并可跳转到对应 Goto', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['fA1']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 Goto (1)');
      expect(matchItemIds(mounted)).toEqual(['gA']);
      expect(redBoxCount(mounted)).toBe(1);

      await fireClick(mounted.q('[data-testid="match-item"]'));
      expect(selectionStore.getState().selectedIds).toEqual(['gA']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 From (3)');
    } finally {
      await mounted.dispose();
    }
  });

  it('SignalWrite 显示「匹配的 Signal Read」，SignalRead 显示「匹配的 Signal Write」，均可跳转', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['sw']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe(
        '匹配的 Signal Read (2)',
      );
      expect(matchItemIds(mounted)).toEqual(['sr1', 'srInner']);
      // 仅当前作用域可见的匹配项参与红框
      expect(lastHighlight(mounted)).toEqual(['sr1']);
      expect(redBoxCount(mounted)).toBe(1);

      await fireClick(mounted.qAll('[data-testid="match-item"]')[0]);
      expect(selectionStore.getState().selectedIds).toEqual(['sr1']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe(
        '匹配的 Signal Write (1)',
      );
      expect(matchItemIds(mounted)).toEqual(['sw']);
      expect(lastHighlight(mounted)).toEqual(['sw']);
      expect(redBoxCount(mounted)).toBe(1);

      await fireClick(mounted.q('[data-testid="match-item"]'));
      expect(selectionStore.getState().selectedIds).toEqual(['sw']);
    } finally {
      await mounted.dispose();
    }
  });

  it('跨作用域点击跳转同步更新 navigation.stack 与 selectionStore.selectedIds', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['gA']);
      const innerItem = mounted.qAll('[data-testid="match-item"]')[2];
      expect(innerItem?.getAttribute('data-target-block-id')).toBe('fInnerA');
      expect(innerItem?.querySelector('.match-item-scope')?.textContent).toBe('集成模型 / 子模块一');

      await fireClick(innerItem);
      expect(mounted.app.getScopeStack()).toEqual(INNER_STACK);
      expect(selectionStore.getState().selectedIds).toEqual(['fInnerA']);
      expect(mounted.centerSpy).toHaveBeenCalledWith('fInnerA');
      // 切栈后 adapter.setScope 清空匹配集，effect 仍按新作用域重设（目标 Goto 在根，故为空）
      expect(lastHighlight(mounted)).toEqual([]);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 Goto (1)');
      expect(matchItemIds(mounted)).toEqual(['gA']);

      // 在新作用域内选中局部 Goto，验证切栈后红框触发照常工作
      await select(mounted.app, ['gLocal']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 From (1)');
      expect(matchItemIds(mounted)).toEqual(['fLocal']);
      expect(lastHighlight(mounted)).toEqual(['fLocal']);
      expect(redBoxCount(mounted)).toBe(1);

      // 直接调用服务的 jumpToMatch 跨作用域跳回根
      await act(async () => {
        mounted.app.jumpToMatch({ blockId: 'sw', stack: [] });
      });
      expect(mounted.app.getScopeStack()).toEqual([]);
      expect(selectionStore.getState().selectedIds).toEqual(['sw']);
    } finally {
      await mounted.dispose();
    }
  });

  it('多选或非目标块时不显示匹配面板且无红框', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['gA', 'fA1']);
      expect(mounted.q('[data-testid="match-panel"]')).toBeNull();
      expect(lastHighlight(mounted)).toEqual([]);
      expect(redBoxCount(mounted)).toBe(0);

      await select(mounted.app, ['plain']);
      expect(mounted.q('[data-testid="match-panel"]')).toBeNull();
      expect(lastHighlight(mounted)).toEqual([]);

      await select(mounted.app, []);
      expect(mounted.q('[data-testid="match-panel"]')).toBeNull();
      expect(lastHighlight(mounted)).toEqual([]);
    } finally {
      await mounted.dispose();
    }
  });

  it('无匹配项时显示「无匹配项」；修改 tag / 变量名后列表与红框自动刷新', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['fOther']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 Goto (0)');
      expect(mounted.q('[data-testid="match-panel-empty"]')?.textContent).toBe('无匹配项');
      expect(lastHighlight(mounted)).toEqual([]);

      await select(mounted.app, ['gA']);
      // 修改 Goto tag（不同步 From）→ 匹配项清空
      const input = mounted.q<HTMLInputElement>('[data-testid="goto-tag-input"]');
      await setInputValue(input, 'renamed');
      await act(async () => {
        input?.dispatchEvent(new Event('blur'));
      });
      await fireClick(mounted.q('[data-testid="goto-rename-no-button"]'));
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe('匹配的 From (0)');
      expect(mounted.q('[data-testid="match-panel-empty"]')?.textContent).toBe('无匹配项');
      expect(lastHighlight(mounted)).toEqual([]);

      // 修改 SignalWrite 变量名 → 匹配的 Signal Read 列表刷新
      await select(mounted.app, ['sw']);
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe(
        '匹配的 Signal Read (2)',
      );
      await act(async () => {
        mounted.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'sw', key: 'name', value: 'sig2' },
        });
      });
      expect(mounted.q('[data-testid="match-panel-title"]')?.textContent).toBe(
        '匹配的 Signal Read (0)',
      );
      expect(matchItemIds(mounted)).toEqual([]);
      expect(lastHighlight(mounted)).toEqual([]);
    } finally {
      await mounted.dispose();
    }
  });

  it('jumpToMatch 不新增历史记录、不改变 semanticHash', async () => {
    const mounted = await mountApp();
    try {
      await select(mounted.app, ['gA']);
      const hashBefore = mounted.store.getSemanticHash();
      const historyBefore = mounted.store.getHistory();
      await act(async () => {
        mounted.app.jumpToMatch({ blockId: 'fInnerA', stack: [...INNER_STACK] });
      });
      expect(mounted.store.getSemanticHash()).toBe(hashBefore);
      expect(mounted.store.getHistory()).toEqual(historyBefore);
      expect(mounted.app.getScopeStack()).toEqual(INNER_STACK);
      expect(selectionStore.getState().selectedIds).toEqual(['fInnerA']);
    } finally {
      await mounted.dispose();
    }
  });
});

describe('检查器宿主保留 data-empty 语义', () => {
  it('选中与清空均同步外层 data-empty，且匹配面板位于原生检查器之后', async () => {
    const mounted = await mountApp();
    try {
      expect(mounted.q('[data-testid="inspector-host"]')?.getAttribute('data-empty')).toBe('true');
      await select(mounted.app, ['gA']);
      expect(mounted.q('[data-testid="inspector-host"]')?.getAttribute('data-empty')).toBeNull();
      expect(mounted.q('[data-testid="inspector"]')).not.toBeNull();
      const hostChildren = Array.from(mounted.q('[data-testid="inspector-host"]')?.children ?? []);
      expect(hostChildren).toHaveLength(2);
      expect(hostChildren[1]?.getAttribute('data-testid')).toBe('match-panel');
      await select(mounted.app, []);
      expect(mounted.q('[data-testid="inspector-host"]')?.getAttribute('data-empty')).toBe('true');
    } finally {
      await mounted.dispose();
    }
  });

  it('createAppServices 直接暴露 jumpToMatch', () => {
    const services = createAppServices(
      { store: createAppStore(matchDocument()), adapter: createEditorAdapter() },
      document,
    );
    try {
      expect(typeof services.jumpToMatch).toBe('function');
    } finally {
      services.dispose();
    }
  });
});

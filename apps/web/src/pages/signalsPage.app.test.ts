// @vitest-environment jsdom
/**
 * 信号表页应用级测试：建模分组子页路由 / 由 Signal Write 派生 / 行内编辑写回块参数 /
 * 改名同步 Signal Read / 行内校验不落库 / 跨页保留与撤销。
 */
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelDocument, SemanticBlock, SubsystemDef } from '@ode/contracts';
import { createEditorAdapter } from '../adapter';
import { createApp, type AppServices } from '../app';
import { createAppStore, selectionStore } from '../store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDocument(options: {
  blocks?: SemanticBlock[];
  subsystems?: Record<string, SubsystemDef>;
  parameters?: ModelDocument['semantic']['parameters'];
} = {}): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'app-signals-page',
    name: '信号工程',
    semantic: {
      blocks: options.blocks ?? [],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      ...(options.parameters ? { parameters: options.parameters } : {}),
      ...(options.subsystems ? { subsystems: options.subsystems } : {}),
    },
  };
}

const SIGNAL_BLOCKS: SemanticBlock[] = [
  { id: 'write_v', type: 'SignalWrite', params: { name: 'v', dtype: 'defaultFloat', x0: 'x0v' } },
  { id: 'read_v', type: 'SignalRead', params: { name: 'v' } },
  { id: 'read_v2', type: 'SignalRead', params: { name: 'v' } },
  { id: 'write_c', type: 'SignalWrite', params: { name: 'c' } },
  { id: 'read_c', type: 'SignalRead', params: { name: 'c' } },
];

const SIGNAL_PARAMETERS: ModelDocument['semantic']['parameters'] = {
  x0v: { value: 0.5, type: 'defaultFloat' },
};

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

function blockParams(app: AppServices, id: string): Record<string, unknown> {
  const found = app.store.getSemantic().blocks.find((block) => block.id === id);
  return (found?.params ?? {}) as Record<string, unknown>;
}

function rowInput(
  q: Mounted['q'],
  writeBlockId: string,
  testId: 'signal-name-input' | 'signal-x0-input',
): HTMLInputElement | null {
  return q<HTMLInputElement>(
    `[data-testid="signal-row"][data-write-block-id="${writeBlockId}"] [data-testid="${testId}"]`,
  );
}

function rowSelect(q: Mounted['q'], writeBlockId: string): HTMLSelectElement | null {
  return q<HTMLSelectElement>(
    `[data-testid="signal-row"][data-write-block-id="${writeBlockId}"] [data-testid="signal-dtype-select"]`,
  );
}

describe('信号表页', () => {
  it('建模分组子页可直达：由 Signal Write 派生行，显示类型/初值/读端/写端位置并支持搜索', async () => {
    const mounted = await mountApp(
      makeDocument({ blocks: SIGNAL_BLOCKS, parameters: SIGNAL_PARAMETERS }),
    );
    const { app, q, qAll } = mounted;
    try {
      await act(async () => {
        app.route.set('signals');
      });
      expect(q('[data-testid="page-signals"]')).not.toBeNull();
      expect(q('[data-testid="page-model"]')).toBeNull();
      expect(q('[data-testid="editor-canvas"]')).toBeNull();
      expect(app.adapter.isMounted()).toBe(false);
      // 建模分组子页：页头高亮建模，子页标签高亮信号表
      expect(q('[data-testid="nav-model"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="model-group-nav"]')).not.toBeNull();
      expect(q('[data-testid="subnav-signals"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="subnav-params"]')?.getAttribute('aria-current')).toBeNull();

      expect(q('[data-testid="signals-count"]')?.textContent).toBe('共 2 个信号 · 读端 3 处');
      expect(q('[data-testid="signals-summary"]')?.textContent).toContain('信号工程');
      expect(q('[data-testid="signals-summary"]')?.textContent).toContain('2 个');
      expect(q('[data-testid="signals-summary"]')?.textContent).toContain('3 处');
      expect(q('[data-testid="signals-summary"]')?.textContent).toContain('待编译');

      const rowIds = (): Array<string | null> =>
        qAll('[data-testid="signal-row"]').map((row) => row.getAttribute('data-write-block-id'));
      // 按变量名排序：c 在前、v 在后
      expect(rowIds()).toEqual(['write_c', 'write_v']);

      expect(rowInput(q, 'write_v', 'signal-name-input')?.value).toBe('v');
      expect(rowSelect(q, 'write_v')?.value).toBe('defaultFloat');
      expect(rowInput(q, 'write_v', 'signal-x0-input')?.value).toBe('x0v');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_v"] [data-testid="signal-reads"]')
          ?.textContent,
      ).toBe('2 处');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_v"] [data-testid="signal-write-loc"]')
          ?.textContent,
      ).toBe('根作用域 · write_v');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_v"] [data-testid="signal-status"]')
          ?.textContent,
      ).toBe('正常');

      // 未声明 dtype / 初值的写端：类型停在「未指定」，初值为空，读端 1 处
      expect(rowSelect(q, 'write_c')?.value).toBe('');
      expect(rowInput(q, 'write_c', 'signal-x0-input')?.value).toBe('');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_c"] [data-testid="signal-reads"]')
          ?.textContent,
      ).toBe('1 处');

      // 搜索只影响展示
      await setInputValue(q<HTMLInputElement>('[data-testid="signals-search"]'), 'V');
      expect(rowIds()).toEqual(['write_v']);
      await setInputValue(q<HTMLInputElement>('[data-testid="signals-search"]'), 'zzz');
      expect(rowIds()).toEqual([]);
      expect(q('[data-testid="signals-no-match"]')).not.toBeNull();
      await setInputValue(q<HTMLInputElement>('[data-testid="signals-search"]'), '');
      expect(rowIds()).toEqual(['write_c', 'write_v']);
    } finally {
      await mounted.dispose();
    }
  });

  it('直接编辑：改名同步 Signal Read 块且一步撤销；类型与初值写回写端块；非法输入不落库', async () => {
    const mounted = await mountApp(
      makeDocument({ blocks: SIGNAL_BLOCKS, parameters: SIGNAL_PARAMETERS }),
    );
    const { app, q, qAll } = mounted;
    try {
      await act(async () => {
        app.route.set('signals');
      });

      // 改名：写端与两个同名读端一起更新，单条历史
      const nameInput = rowInput(q, 'write_v', 'signal-name-input');
      await setInputValue(nameInput, 'w');
      expect(blockParams(app, 'write_v').name).toBe('w');
      expect(blockParams(app, 'read_v').name).toBe('w');
      expect(blockParams(app, 'read_v2').name).toBe('w');
      expect(blockParams(app, 'read_c').name).toBe('c');
      expect(app.store.getHistory().undo).toHaveLength(1);
      expect(app.store.needsCompile()).toBe(true);
      // 自身派发回声保留输入节点
      expect(rowInput(q, 'write_v', 'signal-name-input')).toBe(nameInput);
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_v"] [data-testid="signal-reads"]')
          ?.textContent,
      ).toBe('2 处');

      // 重名：双方行内报错、不派发命令
      await setInputValue(rowInput(q, 'write_c', 'signal-name-input'), 'w');
      expect(blockParams(app, 'write_c').name).toBe('c');
      expect(app.store.getHistory().undo).toHaveLength(1);
      expect(qAll('[data-testid="signal-row-error"]')).toHaveLength(2);
      expect(qAll('[data-testid="signal-row-error"]')[0]?.textContent).toContain('重复');
      // 改回不重名后错误清除，且不产生多余历史
      await setInputValue(rowInput(q, 'write_c', 'signal-name-input'), 'c');
      expect(qAll('[data-testid="signal-row-error"]')).toHaveLength(0);
      expect(app.store.getHistory().undo).toHaveLength(1);

      // 类型：选择具体类型 / 清回「未指定」
      await setSelectValue(rowSelect(q, 'write_c'), 'int32');
      expect(blockParams(app, 'write_c')).toEqual({ name: 'c', dtype: 'int32' });
      expect(app.store.getHistory().undo).toHaveLength(2);
      await setSelectValue(rowSelect(q, 'write_c'), '');
      expect('dtype' in blockParams(app, 'write_c')).toBe(false);
      expect(app.store.getHistory().undo).toHaveLength(3);

      // 初值：数值 / 全局参数名 / 非法文本 / 清空
      const x0Input = rowInput(q, 'write_c', 'signal-x0-input');
      await setInputValue(x0Input, '0.25');
      expect(blockParams(app, 'write_c').x0).toBe(0.25);
      expect(app.store.getHistory().undo).toHaveLength(4);

      await setInputValue(rowInput(q, 'write_c', 'signal-x0-input'), 'x0v');
      expect(blockParams(app, 'write_c').x0).toBe('x0v');
      expect(app.store.getHistory().undo).toHaveLength(5);

      await setInputValue(rowInput(q, 'write_c', 'signal-x0-input'), '1+2');
      expect(blockParams(app, 'write_c').x0).toBe('x0v');
      expect(app.store.getHistory().undo).toHaveLength(5);
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_c"] [data-testid="signal-row-error"]')
          ?.textContent,
      ).toContain('有限数值或全局参数名');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="write_c"]')?.className,
      ).toContain('has-error');

      // 清空初值：删除 x0 字段（缺省 0）
      await setInputValue(rowInput(q, 'write_c', 'signal-x0-input'), '');
      expect('x0' in blockParams(app, 'write_c')).toBe(false);
      expect(app.store.getHistory().undo).toHaveLength(6);

      // 撤销：外部回写覆盖草稿（先回到参数名 x0v，再回到数值 0.25）
      await act(async () => {
        app.store.undo();
      });
      expect(blockParams(app, 'write_c').x0).toBe('x0v');
      expect(rowInput(q, 'write_c', 'signal-x0-input')?.value).toBe('x0v');
      await act(async () => {
        app.store.undo();
      });
      expect(blockParams(app, 'write_c').x0).toBe(0.25);
      expect(rowInput(q, 'write_c', 'signal-x0-input')?.value).toBe('0.25');
      expect(qAll('[data-testid="signal-row-error"]')).toHaveLength(0);

      // 跨页：切到建模页再回信号表，行值保持
      await act(async () => {
        app.route.set('model');
      });
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      expect(q('[data-testid="page-signals"]')).toBeNull();
      await act(async () => {
        app.route.set('signals');
      });
      expect(rowInput(q, 'write_v', 'signal-name-input')?.value).toBe('w');
      expect(rowInput(q, 'write_c', 'signal-x0-input')?.value).toBe('0.25');
    } finally {
      await mounted.dispose();
    }
  });

  it('子模块定义内的 Signal Write 同样列出与编辑，写回对应定义而非根作用域', async () => {
    const def: SubsystemDef = {
      name: '控制器',
      blocks: [
        { id: 'sub_write', type: 'SignalWrite', params: { name: 's', dtype: 'int32' } },
        { id: 'sub_read', type: 'SignalRead', params: { name: 's' } },
      ],
      lines: [],
    };
    const mounted = await mountApp(makeDocument({ subsystems: { sub1: def } }));
    const { app, q } = mounted;
    try {
      await act(async () => {
        app.route.set('signals');
      });
      expect(
        q('[data-testid="signal-row"][data-write-block-id="sub_write"] [data-testid="signal-write-loc"]')
          ?.textContent,
      ).toBe('控制器 · sub_write');
      expect(
        q('[data-testid="signal-row"][data-write-block-id="sub_write"] [data-testid="signal-reads"]')
          ?.textContent,
      ).toBe('1 处');

      await setInputValue(rowInput(q, 'sub_write', 'signal-name-input'), 's2');
      const subBlocks = app.store.getSemantic().subsystems?.sub1?.blocks ?? [];
      expect(subBlocks.find((block) => block.id === 'sub_write')?.params.name).toBe('s2');
      expect(subBlocks.find((block) => block.id === 'sub_read')?.params.name).toBe('s2');
      expect(app.store.getSemantic().blocks).toHaveLength(0);
      expect(app.store.getHistory().undo).toHaveLength(1);
    } finally {
      await mounted.dispose();
    }
  });

  it('无 Signal Write 时显示空状态提示，而非空表格', async () => {
    const mounted = await mountApp(
      makeDocument({
        blocks: [{ id: 'c1', type: 'Constant', params: { value: 1 } }],
      }),
    );
    const { app, q } = mounted;
    try {
      await act(async () => {
        app.route.set('signals');
      });
      expect(q('[data-testid="signals-empty"]')).not.toBeNull();
      expect(q('[data-testid="signals-empty"]')?.textContent).toContain('Signal Write');
      expect(q('[data-testid="signals-count"]')?.textContent).toBe('共 0 个信号 · 读端 0 处');
      expect(q('.signal-table-head')).toBeNull();
    } finally {
      await mounted.dispose();
    }
  });
});

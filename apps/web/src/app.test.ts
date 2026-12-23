// @vitest-environment jsdom
/** T27 装配层自测：静态纪律断言 + 单页装配与接线。 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDiagnostic, type Command, type DiagnosticOrigin, type ModelDocument } from '@ode/contracts';
import { blockRegistry } from '../../../packages/blockspecs/src/index';
import { createEditorAdapter, type EditorAdapterHandle } from './adapter';
import { createAppStore, emptyModelDocument, selectionStore } from './store';
import { createApp, createAppServices, type AppServices } from './app';
import { PALETTE_DND_MIME } from './ui/palette';
import type { AckResult } from './ui/controls';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ASSEMBLY_FILES = ['./app.ts', './main.ts', '../vite.config.ts', '../index.html'] as const;
const sources = ASSEMBLY_FILES.map((relative) => ({
  relative,
  text: readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8'),
}));

function quoted(name: string): RegExp {
  return new RegExp(`(['"\`])${name}\\1`);
}

describe('T27 装配层静态纪律', () => {
  it('装配代码不 import 画布库', () => {
    for (const { relative, text } of sources) {
      expect(text, relative).not.toMatch(/from\s+['"]@xyflow\/react/);
      expect(text, relative).not.toMatch(/import\s*\(\s*['"]@xyflow\/react/);
    }
  });

  it('装配代码不写 BlockSpec 端口名字面量', () => {
    const names = new Set(
      blockRegistry.list().flatMap((spec) => spec.ports.map((port) => port.name)),
    );
    expect(names.size).toBeGreaterThan(0);
    for (const { relative, text } of sources) {
      for (const name of names) expect(text, `${relative}: ${name}`).not.toMatch(quoted(name));
    }
  });

  it('装配代码不做模型推导或数值积分', () => {
    const forbidden = [
      'semanticHash(',
      'normalizeSemantic(',
      'computePlan',
      'integral',
      'integrate(',
      'euler',
      'advance(',
      'solverConfig',
      'codegenTemplate',
    ];
    for (const { relative, text } of sources) {
      for (const word of forbidden) expect(text, `${relative}: ${word}`).not.toContain(word);
    }
  });

  it('装配层接线示波器整段保留、切页重挂与运行停止时间初值', () => {
    const appSource = sources.find((item) => item.relative === './app.ts')?.text ?? '';
    expect(appSource).toContain('retainAll: true');
    expect(appSource).toContain('scope.reattach()');
    expect(appSource).toContain('stopTime:');
  });

  it('vite 别名与根 vitest 配置一致', () => {
    const vite = sources.find((item) => item.relative === '../vite.config.ts')?.text ?? '';
    const rootVitest = readFileSync('vitest.config.ts', 'utf8');
    expect(vite).toContain("new URL('../../packages/contracts/src/index.ts', import.meta.url)");
    expect(rootVitest).toContain("new URL('./packages/contracts/src/index.ts', import.meta.url)");
  });
});

describe('T27 装配层接线', () => {
  it('服务装配：块库条目由注册表派生，加块折成 Command，示波器绑定语义目录', () => {
    const store = createAppStore();
    const services = createAppServices(
      { store, adapter: createEditorAdapter(), url: 'ws://127.0.0.1/ws' },
      document,
    );
    try {
      expect(services.registry).toBe(blockRegistry);
      expect(Object.keys(services.components).sort()).toEqual(
        blockRegistry.list().map((spec) => spec.id).sort(),
      );
      expect(services.scope.getCatalog().probes).toEqual([]);
      const first = blockRegistry.list()[0];
      services.addBlock(first);
      const blocks = store.getDocument().semantic.blocks;
      expect(blocks).toHaveLength(1);
      expect(String(blocks[0].type)).toBe(first.id);
      expect(store.getDocument().view?.nodes).toHaveLength(1);
    } finally {
      services.dispose();
    }
  });

  it('运行面板停止时间初值取自语义配置', () => {
    const base = emptyModelDocument();
    const withStop: typeof base = {
      ...base,
      semantic: {
        ...base.semantic,
        config: {
          ...base.semantic.config,
          solver: { ...base.semantic.config.solver, stop: 0.3 },
        },
      },
    };
    const services = createAppServices(
      { store: createAppStore(withStop), adapter: createEditorAdapter(), url: 'ws://127.0.0.1/ws' },
      document,
    );
    try {
      const input = services.runPanel.element.querySelector(
        '[data-testid="stop-time"]',
      ) as HTMLInputElement;
      expect(input.value).toBe('0.3');
    } finally {
      services.dispose();
    }
  });

  it('createApp 装配出三个独立页面：建模 / 仿真操作 / 结果展示', async () => {
    document.body.replaceChildren();
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    let created: AppServices | undefined;
    await act(async () => {
      created = createApp(root, {
        store: createAppStore(),
        adapter: createEditorAdapter(),
        url: 'ws://127.0.0.1/ws',
      });
    });
    const app = created as AppServices;
    const q = (selector: string): Element | null => root.querySelector(selector);
    try {
      expect(q('[data-testid="app-root"]')).not.toBeNull();
      expect(q('[data-testid="app-nav"] a')).not.toBeNull();
      expect(root.querySelectorAll('[data-testid^="nav-"]')).toHaveLength(3);

      // 建模页：块库 / 画布 / 检查器，且不混入另外两页的面板
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      expect(q('[data-testid="inspector-host"]')).not.toBeNull();
      expect(q('[data-testid="canvas-hint"]')).not.toBeNull();
      expect(root.querySelectorAll('[data-testid="palette-item"]')).toHaveLength(
        blockRegistry.list().length,
      );
      expect(q('[data-testid="run-controls"]')).toBeNull();
      expect(q('[data-testid="scope-host"]')).toBeNull();
      expect(app.adapter.isMounted()).toBe(true);

      // 仿真操作页：运行控制 / 配置摘要
      await act(async () => { app.route.set('run'); });
      expect(q('[data-testid="page-run"]')).not.toBeNull();
      expect(q('[data-testid="controls-host"] [data-testid="run-controls"]')).not.toBeNull();
      expect(q('[data-testid="model-summary"]')).not.toBeNull();
      expect(q('[data-testid="page-model"]')).toBeNull();
      expect(q('[data-testid="editor-canvas"]')).toBeNull();

      // 结果展示页：示波器 / 节点组件预览
      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="page-results"]')).not.toBeNull();
      expect(q('[data-testid="scope-host"]')).not.toBeNull();
      expect(q('[data-testid="node-preview"]')).not.toBeNull();
      expect(q('[data-testid="run-controls"]')).toBeNull();

      // 切回建模页：画布重新挂载
      await act(async () => { app.route.set('model'); });
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      expect(app.adapter.isMounted()).toBe(true);
    } finally {
      app.dispose();
      document.body.replaceChildren();
    }
  });
});

/* ------------------------- P0 建模页装配行为自测 ------------------------- */

interface StubAdapter extends EditorAdapterHandle {
  emitNotice(message: string): void;
}

function createStubAdapter(flowPosition?: { x: number; y: number }): StubAdapter {
  const noticeHandlers = new Set<(message: string) => void>();
  return {
    emitNotice(message) {
      for (const handler of [...noticeHandlers]) handler(message);
    },
    mount() {},
    render() {},
    destroy() {},
    subscribe() {
      return () => {};
    },
    focus() {},
    locate() {
      return undefined;
    },
    handleEvent(): Command[] {
      return [];
    },
    getCanvas() {
      return { nodes: [], edges: [] };
    },
    getSelection() {
      return { nodeIds: [], edgeIds: [] };
    },
    getFocus() {
      return {};
    },
    isMounted() {
      return true;
    },
    subscribeNotice(handler) {
      noticeHandlers.add(handler);
      return () => {
        noticeHandlers.delete(handler);
      };
    },
    toFlowPosition() {
      return flowPosition;
    },
  };
}

async function mountApp(options: Parameters<typeof createApp>[1] = {}) {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  let application!: AppServices;
  await act(async () => {
    application = createApp(root, {
      store: createAppStore(),
      adapter: createEditorAdapter(),
      url: 'ws://127.0.0.1/ws',
      ...options,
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

async function fireClick(target: Element | null | undefined): Promise<void> {
  expect(target).toBeTruthy();
  await act(async () => {
    target?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  // 让 rjsf 独立 root 提交与诊断高亮重试定时器落地
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  selectionStore.getState().clear();
  document.body.replaceChildren();
});

describe('P0 建模页工具条与快捷键', () => {
  it('工具条初始禁用态、状态文本与全局诊断面板始终存在', async () => {
    const { q, dispose } = await mountApp();
    try {
      expect(q('[data-testid="canvas-toolbar"]')).not.toBeNull();
      expect((q('[data-testid="undo-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="redo-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="delete-selected-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="duplicate-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="compile-model-button"]') as HTMLButtonElement).disabled).toBe(false);
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('待编译');
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 0');
      expect(q('[data-testid="model-diagnostics"]')).not.toBeNull();
      expect(q('[data-testid="model-diagnostic-list"]')?.textContent).toContain('暂无诊断');
    } finally {
      await dispose();
    }
  });

  it('复制/撤销/重做按钮与 Ctrl+D / Ctrl+Z / Ctrl+Y 快捷键（输入框内不拦截）', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      const compute = blockRegistry.get('Compute');
      expect(compute).toBeDefined();
      await act(async () => {
        app.addBlockAt(compute!, { x: 40, y: 40 });
      });
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['Compute-1']);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      expect((q('[data-testid="undo-button"]') as HTMLButtonElement).disabled).toBe(false);
      const duplicateButton = q('[data-testid="duplicate-button"]') as HTMLButtonElement;
      expect(duplicateButton.disabled).toBe(false);
      await fireClick(duplicateButton);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual([
        'Compute-1',
        'Compute-2',
      ]);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-2']);
      expect(app.store.getView()?.nodes?.find((node) => node.id === 'Compute-2')).toMatchObject({
        x: 220,
        y: 40,
      });

      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument().semantic.blocks).toHaveLength(1);
      expect((q('[data-testid="redo-button"]') as HTMLButtonElement).disabled).toBe(false);
      await fireClick(q('[data-testid="redo-button"]'));
      expect(app.store.getDocument().semantic.blocks).toHaveLength(2);

      const ctrlD = new KeyboardEvent('keydown', {
        key: 'd',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        window.dispatchEvent(ctrlD);
      });
      expect(ctrlD.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-3']);

      const ctrlZ = new KeyboardEvent('keydown', {
        key: 'z',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        window.dispatchEvent(ctrlZ);
      });
      expect(ctrlZ.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(2);

      const ctrlShiftZ = new KeyboardEvent('keydown', {
        key: 'z',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        window.dispatchEvent(ctrlShiftZ);
      });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);

      const ctrlY = new KeyboardEvent('keydown', {
        key: 'y',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      // 已在栈顶：Ctrl+Y 不抛错，文档保持不变
      await act(async () => {
        window.dispatchEvent(ctrlY);
      });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);

      const input = document.createElement('input');
      document.body.appendChild(input);
      const editD = new KeyboardEvent('keydown', {
        key: 'd',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        input.dispatchEvent(editD);
      });
      expect(editD.defaultPrevented).toBe(false);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
    } finally {
      await dispose();
    }
  });
});

describe('P0 新增/复制模块语义', () => {
  it('addBlockAt 量化落点、唯一 ID、重叠避让；duplicateBlock 深拷贝参数并复制外观，单步 undo', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          {
            id: 'c1',
            type: 'Compute',
            params: { body: 'y = u', inputs: ['u', 'v'], outputs: ['y', 'z'] },
          },
        ],
      },
      view: {
        nodes: [
          {
            id: 'c1',
            x: 100,
            y: 100,
            w: 180,
            h: 100,
            label: '主计算 c1',
            style: 'accent',
            icon: '★',
            collapsed: true,
          },
        ],
        edges: [],
      },
    };
    const store = createAppStore(initial);
    const services = createAppServices(
      { store, adapter: createEditorAdapter(), url: 'ws://127.0.0.1/ws' },
      document,
    );
    try {
      expect(services.duplicateBlock('missing')).toBeUndefined();
      const dupId = services.duplicateBlock('c1');
      expect(dupId).toBe('Compute-1');
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);

      const blocks = store.getDocument().semantic.blocks;
      const original = blocks.find((block) => block.id === 'c1')!;
      const duplicated = blocks.find((block) => block.id === 'Compute-1')!;
      expect(String(duplicated.type)).toBe('Compute');
      expect(duplicated.params).toEqual(original.params);
      expect(duplicated.params).not.toBe(original.params);
      expect(duplicated.params.inputs).not.toBe(original.params.inputs);
      expect(duplicated.params.outputs).not.toBe(original.params.outputs);

      const dupNode = store.getView()!.nodes!.find((node) => node.id === 'Compute-1');
      expect(dupNode).toMatchObject({
        x: 300,
        y: 100,
        w: 180,
        h: 100,
        label: '主计算 Compute-1',
        style: 'accent',
        icon: '★',
        collapsed: true,
      });
      expect(store.getHistory().undo).toHaveLength(1);
      expect(store.getHistory().redo).toHaveLength(0);

      services.undo();
      expect(store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['c1']);
      expect(store.getView()!.nodes!.map((node) => node.id)).toEqual(['c1']);
      services.redo();
      expect(store.getDocument().semantic.blocks).toHaveLength(2);

      // 重叠避让：落在已有节点上时，就近找不重叠网格位（20px 净距）
      const compute = blockRegistry.get('Compute')!;
      let atId = '';
      await act(async () => {
        atId = services.addBlockAt(compute, { x: 100, y: 100 });
      });
      expect(atId).toBe('Compute-2');
      const atNode = store.getView()!.nodes!.find((node) => node.id === atId)!;
      expect(atNode.x % 20).toBe(0);
      expect(atNode.y % 20).toBe(0);
      const rect = { x: atNode.x, y: atNode.y, w: 160, h: 80 };
      const conflicts = (other: { x: number; y: number; w: number; h: number }): boolean =>
        !(
          rect.x + rect.w + 20 <= other.x ||
          rect.x >= other.x + other.w + 20 ||
          rect.y + rect.h + 20 <= other.y ||
          rect.y >= other.y + other.h + 20
        );
      expect(conflicts({ x: 100, y: 100, w: 180, h: 100 })).toBe(false);
      expect(conflicts({ x: 300, y: 100, w: 180, h: 100 })).toBe(false);

      // addBlock 兼容：仍从网格空位落块
      await act(async () => {
        services.addBlock(compute);
      });
      const ids = store.getDocument().semantic.blocks.map((block) => block.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(4);
    } finally {
      selectionStore.getState().clear();
      services.dispose();
    }
  });
});

describe('P0 画布拖放与提示', () => {
  it('dragover/drop：中心对齐鼠标落点、无拖拽载荷忽略；适配器提示显示并在新操作后清除', async () => {
    const adapter = createStubAdapter({ x: 500, y: 300 });
    const { app, q, dispose } = await mountApp({ adapter });
    try {
      const canvas = q('[data-testid="editor-canvas"]')!;
      await act(async () => {
        adapter.emitNotice('只能从输出端口连接到输入端口');
      });
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('只能从输出端口连接');

      const transfer = {
        effectAllowed: 'copy',
        dropEffect: 'none',
        getData: (format: string): string =>
          format === PALETTE_DND_MIME ? JSON.stringify({ blockType: 'Compute' }) : '',
        setData: () => {},
      };
      const over = new MouseEvent('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'dataTransfer', { value: transfer });
      await act(async () => {
        canvas.dispatchEvent(over);
      });
      expect(over.defaultPrevented).toBe(true);
      expect(transfer.dropEffect).toBe('copy');

      const emptyTransfer = {
        effectAllowed: 'copy',
        dropEffect: 'none',
        getData: () => '',
        setData: () => {},
      };
      const ignored = new MouseEvent('drop', {
        bubbles: true,
        cancelable: true,
        clientX: 500,
        clientY: 300,
      });
      Object.defineProperty(ignored, 'dataTransfer', { value: emptyTransfer });
      await act(async () => {
        canvas.dispatchEvent(ignored);
      });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(0);
      expect(q('[data-testid="canvas-notice"]')).not.toBeNull();

      const drop = new MouseEvent('drop', {
        bubbles: true,
        cancelable: true,
        clientX: 500,
        clientY: 300,
      });
      Object.defineProperty(drop, 'dataTransfer', { value: transfer });
      await act(async () => {
        canvas.dispatchEvent(drop);
      });
      expect(drop.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['Compute-1']);
      const node = app.store.getView()!.nodes![0];
      // desired = quantize(500 - 80, 300 - 40) = (420, 260)
      expect(node).toMatchObject({ x: 420, y: 260 });
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      expect(q('[data-testid="canvas-notice"]')).toBeNull();
    } finally {
      await dispose();
    }
  });

  it('运行面板非法 stop 诊断经 notice 显示，约 3 秒后自动清除', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      vi.useFakeTimers();
      const stopInput = app.runPanel.element.querySelector(
        '[data-testid="stop-time"]',
      ) as HTMLInputElement;
      stopInput.value = '-1';
      const runButton = app.runPanel.element.querySelector(
        'button[data-cmd="run"]',
      ) as HTMLButtonElement;
      await act(async () => {
        runButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(q('[data-testid="canvas-notice"]')).not.toBeNull();
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('stop time');
      await act(async () => {
        vi.advanceTimersByTime(3100);
      });
      expect(q('[data-testid="canvas-notice"]')).toBeNull();
    } finally {
      await dispose();
    }
  });
});

describe('P0 删除选中连线与检查器装配', () => {
  it('仅选中边时删除可用；支持多选边、一次清空选中，undo 恢复', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      const specs = blockRegistry
        .list()
        .filter(
          (spec) =>
            spec.ports.some((port) => port.direction === 'in') &&
            spec.ports.some((port) => port.direction === 'out'),
        );
      const specA = specs[0];
      const specB = specs[1] ?? specs[0];
      let idA = '';
      let idB = '';
      await act(async () => {
        idA = app.addBlockAt(specA, { x: 40, y: 40 });
        idB = app.addBlockAt(specB, { x: 300, y: 40 });
      });
      const outA = specA.ports.find((port) => port.direction === 'out')!;
      const inB = specB.ports.find((port) => port.direction === 'in')!;
      const outB = specB.ports.find((port) => port.direction === 'out')!;
      const inA = specA.ports.find((port) => port.direction === 'in')!;
      await act(async () => {
        app.adapter.handleEvent({
          type: 'connect',
          connection: {
            source: idA,
            sourceHandle: outA.name,
            target: idB,
            targetHandle: inB.name,
          },
        });
        app.adapter.handleEvent({
          type: 'connect',
          connection: {
            source: idB,
            sourceHandle: outB.name,
            target: idA,
            targetHandle: inA.name,
          },
        });
      });
      const lines = app.store.getDocument().semantic.lines;
      expect(lines).toHaveLength(2);
      const lineIds = lines.map((line) => line.id);
      // 只选中连线：删除按钮可用，删除后一次撤销恢复
      await act(async () => {
        selectionStore.getState().setSelection([], lineIds);
      });
      const deleteButton = q('[data-testid="delete-selected-button"]') as HTMLButtonElement;
      expect(deleteButton.disabled).toBe(false);
      await fireClick(deleteButton);
      expect(app.store.getDocument().semantic.lines).toHaveLength(0);
      expect(app.store.getDocument().view?.edges ?? []).toHaveLength(0);
      expect(selectionStore.getState().selectedEdgeIds).toEqual([]);
      expect((q('[data-testid="delete-selected-button"]') as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        app.undo();
        app.undo();
      });
      expect(app.store.getDocument().semantic.lines).toHaveLength(2);
    } finally {
      await dispose();
    }
  });

  it('选中模块可删除：清理关联连线、清空选中，一次撤销恢复；Delete 键同样生效', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      const specs = blockRegistry.list().filter(
        (spec) =>
          spec.ports.some((port) => port.direction === 'in') &&
          spec.ports.some((port) => port.direction === 'out'),
      );
      const specA = specs[0];
      const specB = specs[1] ?? specs[0];
      let idA = '';
      let idB = '';
      await act(async () => {
        idA = app.addBlockAt(specA, { x: 40, y: 40 });
        idB = app.addBlockAt(specB, { x: 300, y: 40 });
      });
      const outA = specA.ports.find((port) => port.direction === 'out')!;
      const inB = specB.ports.find((port) => port.direction === 'in')!;
      await act(async () => {
        app.adapter.handleEvent({
          type: 'connect',
          connection: {
            source: idA,
            sourceHandle: outA.name,
            target: idB,
            targetHandle: inB.name,
          },
        });
      });
      expect(app.store.getDocument().semantic.lines).toHaveLength(1);

      // 只选中模块：删除按钮可用
      await act(async () => {
        selectionStore.getState().setSelection([idA]);
      });
      const deleteButton = q('[data-testid="delete-selected-button"]') as HTMLButtonElement;
      expect(deleteButton.disabled).toBe(false);
      await fireClick(deleteButton);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual([idB]);
      expect(app.store.getDocument().semantic.lines).toHaveLength(0);
      expect(app.store.getDocument().view?.nodes ?? []).toHaveLength(1);
      expect(app.store.getDocument().view?.edges ?? []).toHaveLength(0);
      expect(selectionStore.getState().selectedIds).toEqual([]);
      expect((q('[data-testid="delete-selected-button"]') as HTMLButtonElement).disabled).toBe(true);

      // 一次撤销恢复模块与其连线
      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(2);
      expect(app.store.getDocument().semantic.lines).toHaveLength(1);

      // Delete 键删除选中模块
      await act(async () => {
        selectionStore.getState().setSelection([idB]);
      });
      const del = new KeyboardEvent('keydown', {
        key: 'Delete',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        window.dispatchEvent(del);
      });
      expect(del.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual([idA]);
      expect(app.store.getDocument().semantic.lines).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it('参数/显示名称外部回写不重建检查器：DOM 引用、焦点与光标保持；显示名称走 set-label 只写 view', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          {
            id: 'Compute-1',
            type: 'Compute',
            params: { body: 'y = u', inputs: ['u'], outputs: ['y'] },
          },
        ],
      },
      view: { nodes: [{ id: 'Compute-1', x: 40, y: 40 }], edges: [] },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      await act(async () => {
        app.adapter.handleEvent({ type: 'select', ids: ['Compute-1'] });
      });
      const inspectorEl = q('[data-testid="inspector"]');
      expect(inspectorEl).not.toBeNull();
      expect(inspectorEl?.getAttribute('data-block-id')).toBe('Compute-1');
      const labelInput = q('[data-testid="block-label-input"]') as HTMLInputElement;
      expect(labelInput).not.toBeNull();
      expect(labelInput.placeholder).toBe('Compute-1');

      labelInput.focus();
      const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      await act(async () => {
        setInputValue?.call(labelInput, '主控');
        labelInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(app.store.getView()?.nodes?.find((node) => node.id === 'Compute-1')?.label).toBe('主控');
      expect(q('[data-testid="inspector"]')).toBe(inspectorEl);
      expect(q('[data-testid="block-label-input"]')).toBe(labelInput);
      expect(document.activeElement).toBe(labelInput);
      // set-label 只写 view：仅一条 view 历史
      expect(app.store.getHistory().undo).toHaveLength(1);
      expect(app.store.getHistory().undo[0]?.cmd.kind).toBe('set-label');
      expect(app.store.getHistory().undo[0]?.cmd.target).toBe('view');

      // 外部语义参数回写期间：检查器、标签输入框与光标选区保持不变
      labelInput.setSelectionRange(1, 2);
      const bodyInput = q('[data-testid="body-input"]') as HTMLTextAreaElement;
      expect(bodyInput).not.toBeNull();
      await act(async () => {
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: {
            blockId: 'Compute-1',
            params: { body: 'y = add(u, 2);', inputs: ['u'], outputs: ['y'] },
          },
        });
      });
      expect(q('[data-testid="inspector"]')).toBe(inspectorEl);
      expect(q('[data-testid="block-label-input"]')).toBe(labelInput);
      expect(q('[data-testid="body-input"]')).toBe(bodyInput);
      expect(bodyInput.value).toBe('y = add(u, 2);');
      expect(labelInput.value).toBe('主控');
      expect(document.activeElement).toBe(labelInput);
      expect(labelInput.selectionStart).toBe(1);
      expect(labelInput.selectionEnd).toBe(2);
    } finally {
      await dispose();
    }
  });
});

describe('P0 编译状态、全局诊断与定位', () => {
  it('编译中状态、/jobs/compile 完整诊断回读、语义修改回到待编译并清空诊断', async () => {
    const { app, q, qAll, dispose } = await mountApp();
    try {
      const compute = blockRegistry.get('Compute')!;
      await act(async () => {
        app.addBlockAt(compute, { x: 40, y: 40 });
      });
      const hash = app.store.getSemanticHash();
      const stale = makeDiagnostic('E_RATE', '旧作业诊断', '/semantic/blocks/Compute-1/params/ts', {
        origin: { blockId: 'Compute-1' },
      });
      const warning = makeDiagnostic(
        'W_DYNAMIC_FLOW',
        '循环展开长度不可静态确定',
        '/semantic/blocks/Compute-1/params/body',
        { origin: { blockId: 'Compute-1' } },
      );
      const jobs = [
        { id: 'j1', status: 'failed', request: { semanticHash: hash }, diagnostics: [stale] },
        { id: 'j2', status: 'ok', request: { semanticHash: hash }, diagnostics: [warning] },
        { id: 'j3', status: 'ok', request: { semanticHash: 'other-hash' }, diagnostics: [] },
      ];
      const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ jobs }) }));
      vi.stubGlobal('fetch', fetchMock);
      let resolveCompile!: (ack: AckResult) => void;
      const pending = new Promise<AckResult>((resolve) => {
        resolveCompile = resolve;
      });
      const spy = vi.spyOn(app.controller, 'compile').mockReturnValue(pending);
      const compileButton = q('[data-testid="compile-model-button"]') as HTMLButtonElement;
      await act(async () => {
        compileButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(app.modelUi.getState().compile).toBe('compiling');
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('编译中');
      expect((q('[data-testid="compile-model-button"]') as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        resolveCompile({ seq: 1, ok: true });
        await pending;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(fetchMock).toHaveBeenCalledWith('/jobs/compile');
      expect(app.modelUi.getState().compile).toBe('compiled');
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('已编译');
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 1');
      const items = qAll('[data-testid="model-diagnostic-item"]');
      expect(items).toHaveLength(1);
      expect(items[0].getAttribute('data-code')).toBe('W_DYNAMIC_FLOW');
      expect(items[0].getAttribute('data-severity')).toBe('warning');
      expect(items[0].getAttribute('data-path')).toBe('/semantic/blocks/Compute-1/params/body');
      expect(items[0].textContent).toContain('循环展开');

      // 语义修改 → 待编译 + 清空诊断
      await act(async () => {
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-1', params: { body: 'y = u' } },
        });
      });
      expect(app.modelUi.getState().compile).toBe('dirty');
      expect(app.modelUi.getState().diagnostics).toEqual([]);
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('待编译');
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 0');

      // fetch 失败回退 ack.diagnostic；编译失败状态（PUT 同步模型正常，仅 /jobs/compile 离线）
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init?: { method?: string }) => {
          if (init?.method === 'PUT') return { ok: true, json: async () => ({}) };
          throw new Error('offline');
        }),
      );
      const fallback = makeDiagnostic('E_PARAM', '编译失败原因', '/semantic/blocks/Compute-1/params/body', {
        origin: { blockId: 'Compute-1' },
      });
      spy.mockResolvedValue({ seq: 2, ok: false, diagnostic: fallback });
      await act(async () => {
        await app.compileModel();
      });
      expect(app.modelUi.getState().compile).toBe('failed');
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('编译失败');
      expect(app.modelUi.getState().diagnostics).toEqual([fallback]);
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 1');
    } finally {
      await dispose();
    }
  });

  it('编译期间语义变化：完成后回到待编译且保留空诊断', async () => {
    const { app, dispose } = await mountApp();
    try {
      const compute = blockRegistry.get('Compute')!;
      await act(async () => {
        app.addBlockAt(compute, { x: 40, y: 40 });
      });
      const hash = app.store.getSemanticHash();
      const stale = makeDiagnostic('E_PARAM', '过期诊断', '/semantic/blocks/Compute-1/params/body', {
        origin: { blockId: 'Compute-1' },
      });
      const fetchMock = vi.fn(async () => ({
        ok: true,
        json: async () => ({
          jobs: [{ id: 'j1', request: { semanticHash: hash }, diagnostics: [stale] }],
        }),
      }));
      vi.stubGlobal('fetch', fetchMock);
      let resolveCompile!: (ack: AckResult) => void;
      const pending = new Promise<AckResult>((resolve) => {
        resolveCompile = resolve;
      });
      vi.spyOn(app.controller, 'compile').mockReturnValue(pending);
      let running!: Promise<AckResult>;
      await act(async () => {
        running = app.compileModel();
      });
      await act(async () => {
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-1', params: { body: 'y = add(u, 1)' } },
        });
        resolveCompile({ seq: 1, ok: true });
        await running;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(app.modelUi.getState().compile).toBe('dirty');
      expect(app.modelUi.getState().diagnostics).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it('诊断列表点击：聚焦目标块、激活条目、字段/字符区间高亮；切页保留；无法定位时 notice 且不抛错', async () => {
    const { app, q, qAll, dispose } = await mountApp();
    try {
      const compute = blockRegistry.get('Compute')!;
      const body = 'y = add(u, 2);\nstate = 3;\n';
      await act(async () => {
        app.addBlockAt(compute, { x: 40, y: 40 });
        app.addBlockAt(compute, { x: 300, y: 40 });
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-1', params: { body, inputs: ['u'], outputs: ['y'] } },
        });
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-2', params: { body, inputs: ['u'], outputs: ['y'] } },
        });
      });
      // 当前选中 Compute-2
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-2']);
      const diagA = makeDiagnostic(
        'E_COMPUTE_STATE',
        '函数体不得声明持久变量',
        '/semantic/blocks/Compute-1/params/body',
        { origin: { blockId: 'Compute-1' }, offset: { start: 15, end: 20 } },
      );
      const diagB = makeDiagnostic(
        'W_DYNAMIC_FLOW',
        '循环展开长度不可静态确定',
        '/semantic/blocks/Compute-2/params/body',
        { origin: { blockId: 'Compute-2' }, offset: { start: 0, end: 1 } },
      );
      await act(async () => {
        app.modelUi.setState({ compile: 'failed', diagnostics: [diagA, diagB] });
      });
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 2');
      let items = qAll('[data-testid="model-diagnostic-item"]');
      expect(items).toHaveLength(2);
      expect(items[0].getAttribute('data-active')).toBeNull();
      expect(q('[data-testid="model-diagnostics"]')?.getAttribute('data-compile-status')).toBe('failed');

      await fireClick(items[0]);
      expect(app.modelUi.getState().activeDiagnostic).toEqual(diagA);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      expect(app.adapter.getFocus().id).toBe('Compute-1');
      items = qAll('[data-testid="model-diagnostic-item"]');
      expect(items).toHaveLength(2);
      expect(items[0].getAttribute('data-active')).toBe('true');
      expect(items[1].getAttribute('data-active')).toBeNull();

      let inspector = q('[data-testid="inspector"]')!;
      expect(inspector.getAttribute('data-block-id')).toBe('Compute-1');
      expect(q('[data-testid="param-panel"]')?.getAttribute('data-highlight-field')).toBe('body');
      expect(
        inspector.querySelector('mark[data-testid="body-offset-highlight"]')?.textContent,
      ).toBe(body.slice(15, 20));
      expect(
        (
          inspector.querySelector('[data-testid="body-input"]') as HTMLTextAreaElement
        ).value,
      ).toBe(body);

      // 切页再回建模页：诊断列表、激活项与高亮保留
      await act(async () => {
        app.route.set('results');
      });
      expect(q('[data-testid="model-diagnostics"]')).toBeNull();
      await act(async () => {
        app.route.set('model');
      });
      expect(qAll('[data-testid="model-diagnostic-item"]')).toHaveLength(2);
      expect(q('[data-testid="model-diagnostic-item"]')?.getAttribute('data-active')).toBe('true');
      expect(q('[data-testid="inspector"]')?.getAttribute('data-block-id')).toBe('Compute-1');

      // 语义修改清空诊断并移除高亮
      await act(async () => {
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-2', params: { body: 'y = u;' } },
        });
      });
      expect(app.modelUi.getState().diagnostics).toEqual([]);
      expect(app.modelUi.getState().activeDiagnostic).toBeUndefined();
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 0');
      expect(q('[data-testid="param-panel"]')?.getAttribute('data-highlight-field')).toBeNull();
      expect(q('mark[data-testid="body-offset-highlight"]')).toBeNull();

      // 无法定位：不抛错、notice 提示、条目仍激活
      const ghost = makeDiagnostic('E_PARAM', '目标不存在', '/semantic/blocks/ghost/params/body', {
        origin: { blockId: 'ghost' },
      });
      await act(async () => {
        app.modelUi.setState({ compile: 'failed', diagnostics: [ghost] });
      });
      await fireClick(q('[data-testid="model-diagnostic-item"]'));
      expect(app.modelUi.getState().activeDiagnostic).toEqual(ghost);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toBe('无法定位到视图节点');
      expect(q('[data-testid="model-diagnostic-item"]')?.getAttribute('data-active')).toBe('true');
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      inspector = q('[data-testid="inspector"]')!;
      expect(inspector.getAttribute('data-block-id')).toBe('Compute-1');
    } finally {
      await dispose();
    }
  });
});

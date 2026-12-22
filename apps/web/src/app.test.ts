// @vitest-environment jsdom
/** T27 装配层自测：静态纪律断言 + 单页装配与接线。 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { blockRegistry } from '../../../packages/blockspecs/src/index';
import { createEditorAdapter } from './adapter';
import { createAppStore, emptyModelDocument } from './store';
import { createApp, createAppServices, type AppServices } from './app';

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

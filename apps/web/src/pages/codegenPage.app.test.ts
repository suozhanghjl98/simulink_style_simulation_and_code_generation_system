// @vitest-environment jsdom
/**
 * 代码生成页应用级测试：一级导航与设置写入 / 编译门禁阻断 / 生成结果预览与下载。
 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import type { ModelDocument } from '@ode/contracts';
import { createEditorAdapter } from '../adapter';
import { createApp, type AppServices } from '../app';
import { createAppStore, selectionStore } from '../store';
import { parseProjectByFormat } from '../projectFile';
import { MockRuntimeServer } from '../ui/controls/mockRuntimeServer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let runtimeServer: MockRuntimeServer | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  await runtimeServer?.close();
  runtimeServer = undefined;
  document.body.replaceChildren();
});

function makeDocument(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'app-codegen-page',
    name: '代码生成工程',
    semantic: {
      blocks: [{ id: 'Subsystem-1', type: 'Subsystem', params: { definition: 'sub-1' } }],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      subsystems: {
        'sub-1': {
          name: '控制器',
          blocks: [
            { id: 'in_1', type: 'Inport', params: { name: 'in1', dtype: 'float64' } },
            { id: 'out_1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [{ id: 'L1', from: { block: 'in_1', port: 'y' }, to: { block: 'out_1', port: 'u' } }],
        },
      },
    },
    view: { nodes: [{ id: 'Subsystem-1', x: 40, y: 40, label: '控制器' }] },
  };
}

async function mountApp(
  doc: ModelDocument,
  url = 'ws://127.0.0.1/ws',
): Promise<{
  app: AppServices;
  q<T extends Element = HTMLElement>(selector: string): T | null;
}> {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  let app!: AppServices;
  await act(async () => {
    app = createApp(root, {
      store: createAppStore(doc),
      adapter: createEditorAdapter(),
      url,
    });
    app.route.set('codegen');
  });
  return {
    app,
    q: <T extends Element = HTMLElement>(selector: string): T | null =>
      root.querySelector<T>(selector),
  };
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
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

async function waitForConnected(server: MockRuntimeServer): Promise<void> {
  for (let i = 0; i < 60 && server.openClientCount === 0; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  expect(server.openClientCount).toBeGreaterThan(0);
}

function stubFetch(compileDiagnostics: unknown[], codegenJob: unknown): {
  calls: Array<{ url: string; method: string; body?: string }>;
} {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : undefined });
    let payload: unknown = {};
    if (url.includes('/jobs/compile')) {
      payload = { jobs: compileDiagnostics };
    } else if (url.endsWith('/codegen') && method === 'POST') {
      payload = { jobId: 'codegen-1' };
    } else if (url.includes('/jobs/codegen/')) {
      payload = codegenJob;
    }
    return { ok: true, status: 200, json: async () => payload } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

describe('代码生成页', () => {
  it('一级菜单直达，设置写入语义.config.codegen 且可撤销', async () => {
    const { app, q } = await mountApp(makeDocument());
    try {
      expect(q('[data-testid="nav-codegen"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="page-codegen"]')).not.toBeNull();
      expect(q('[data-testid="codegen-target-Subsystem-1"]')).not.toBeNull();
      expect(q('[data-testid="codegen-empty"]')?.textContent).toContain('尚未生成代码');

      await click(q('[data-testid="codegen-target-Subsystem-1"]'));
      expect(app.store.getSemantic().config.codegen?.targets).toEqual(['Subsystem-1']);

      await setSelectValue(q<HTMLSelectElement>('[data-testid="codegen-default-int"]'), 'int16');
      await setSelectValue(q<HTMLSelectElement>('[data-testid="codegen-default-float"]'), 'float32');
      expect(app.store.getSemantic().config.codegen).toEqual({
        targets: ['Subsystem-1'],
        defaultInt: 'int16',
        defaultFloat: 'float32',
      });
      expect(q('[data-testid="codegen-config-summary"]')?.textContent).toContain('int16');

      await act(async () => {
        app.undo();
      });
      expect(app.store.getSemantic().config.codegen?.defaultFloat).toBeUndefined();
      expect(app.store.getSemantic().config.codegen?.defaultInt).toBe('int16');
      await click(q('[data-testid="codegen-target-none"]'));
      expect(app.store.getSemantic().config.codegen?.targets).toEqual([]);
    } finally {
      await act(async () => {
        app.dispose();
      });
    }
  });

  it('编译门禁失败时阻断生成并展示权威诊断', async () => {
    vi.stubGlobal('WebSocket', NodeWebSocket);
    const server = await MockRuntimeServer.start({
      onCommand: (cmd, s) => {
        s.ack(
          cmd.seq,
          false,
          { code: 'E_TEST', severity: 'error', message: '编译失败示例', path: '/semantic' },
        );
      },
    });
    runtimeServer = server;
    const { app, q } = await mountApp(makeDocument(), server.url);
    app.controller.connect();
    await act(async () => {
      await waitForConnected(server);
    });
    const { calls } = stubFetch([], {});
    try {
      await act(async () => {
        await app.generateCode();
      });
      expect(q('[data-testid="codegen-status"]')?.getAttribute('data-status')).toBe('failed');
      expect(q('[data-testid="codegen-diagnostics"]')?.textContent).toContain('E_TEST');
      expect(q('[data-testid="codegen-error"]')?.textContent).toContain('编译失败');
      expect(calls.some((call) => call.url.endsWith('/codegen') && call.method === 'POST')).toBe(false);
    } finally {
      await act(async () => {
        app.dispose();
      });
    }
  });

  it('生成成功后展示文件标签、代码预览、报告并支持下载', async () => {
    vi.stubGlobal('WebSocket', NodeWebSocket);
    const server = await MockRuntimeServer.start();
    runtimeServer = server;
    const { app, q } = await mountApp(makeDocument(), server.url);
    app.controller.connect();
    await act(async () => {
      await waitForConnected(server);
    });
    const hash = app.store.getSemanticHash();
    const { calls } = stubFetch(
      [{ request: { semanticHash: hash }, diagnostics: [] }],
      {
        id: 'codegen-1',
        status: 'succeeded',
        ok: true,
        files: [
          { name: 'model.h', content: '#ifndef MODEL_H\nvoid step(void);\n' },
          { name: 'model.c', content: 'void step(void) {}\n' },
        ],
        diagnostics: [],
        report: {
          targetId: 'Subsystem-1',
          definitionId: 'sub-1',
          partition: 'discrete',
          entryPoints: ['init', 'step'],
          generatedFiles: ['model.h', 'model.c'],
          multiRate: false,
          basePeriod: 0.01,
          lcm: 0.01,
          warnings: [],
        },
        invariantIssues: [],
      },
    );
    const createObjectURL = vi.fn(() => 'blob:codegen');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL,
      revokeObjectURL,
    });
    try {
      await act(async () => {
        await app.generateCode();
      });
      expect(q('[data-testid="codegen-status"]')?.getAttribute('data-status')).toBe('success');
      expect(q('[data-testid="codegen-file-tab-model.h"]')).not.toBeNull();
      expect(q('[data-testid="codegen-file-tab-model.c"]')).not.toBeNull();
      expect(q('[data-testid="codegen-code"]')?.textContent).toContain('void step(void);');
      expect(q('[data-testid="codegen-report"]')?.textContent).toContain('Subsystem-1');

      await click(q('[data-testid="codegen-file-tab-model.c"]'));
      expect(q('[data-testid="codegen-code"]')?.textContent).toContain('void step(void) {}');

      await click(q('[data-testid="codegen-download-current"]'));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledTimes(1);
      expect(calls.some((call) => call.url.endsWith('/codegen') && call.method === 'POST')).toBe(true);
    } finally {
      await act(async () => {
        app.dispose();
      });
    }
  });

  it('左右侧栏可折叠为窄条、重新展开并拖动调整宽度（含上下限）', async () => {
    const { app, q } = await mountApp(makeDocument());
    const page = q<HTMLElement>('[data-testid="page-codegen"]');
    const drag = async (testId: string, startX: number, endX: number): Promise<void> => {
      const handle = q(`[data-testid="${testId}"]`);
      expect(handle).not.toBeNull();
      await act(async () => {
        handle?.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: startX }),
        );
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('pointermove', { clientX: endX }));
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('pointerup', { clientX: endX }));
      });
      expect(document.body.classList.contains('is-resizing-panel')).toBe(false);
    };
    try {
      expect(page?.style.gridTemplateColumns).toContain('270px');
      expect(page?.style.gridTemplateColumns).toContain('300px');
      expect(q('[data-testid="codegen-panel-resize-left"]')?.getAttribute('aria-label')).toBe('调整生成设置宽度');
      expect(q('[data-testid="codegen-panel-resize-right"]')?.getAttribute('aria-label')).toBe('调整报告与诊断宽度');

      await drag('codegen-panel-resize-left', 100, 180);
      expect(page?.style.gridTemplateColumns).toContain('350px');
      await drag('codegen-panel-resize-left', 100, 1100);
      expect(page?.style.gridTemplateColumns).toContain('480px');
      await drag('codegen-panel-resize-left', 100, -900);
      expect(page?.style.gridTemplateColumns).toContain('160px');

      await drag('codegen-panel-resize-right', 500, 420);
      expect(page?.style.gridTemplateColumns).toContain('380px');
      await drag('codegen-panel-resize-right', 500, 1500);
      expect(page?.style.gridTemplateColumns).toContain('220px');
      await drag('codegen-panel-resize-right', 500, -900);
      expect(page?.style.gridTemplateColumns).toContain('520px');

      await click(q('[data-testid="collapse-codegen-left-panel-button"]'));
      expect(q('[data-testid="codegen-settings"]')).toBeNull();
      expect(q('[data-testid="expand-codegen-left-panel-button"]')?.textContent).toBe('生成设置');
      expect(page?.style.gridTemplateColumns).toContain('28px');
      expect(q('[data-testid="codegen-main"]')).not.toBeNull();

      await click(q('[data-testid="collapse-codegen-right-panel-button"]'));
      expect(q('[data-testid="codegen-diagnostics"]')).toBeNull();
      expect(q('[data-testid="expand-codegen-right-panel-button"]')?.textContent).toBe('报告与诊断');

      await click(q('[data-testid="expand-codegen-left-panel-button"]'));
      expect(q('[data-testid="codegen-settings"]')).not.toBeNull();
      expect(page?.style.gridTemplateColumns).toContain('160px');
      await click(q('[data-testid="expand-codegen-right-panel-button"]'));
      expect(q('[data-testid="codegen-diagnostics"]')).not.toBeNull();
      expect(page?.style.gridTemplateColumns).toContain('520px');
    } finally {
      await act(async () => {
        app.dispose();
      });
    }
  });

  it('代码生成设置随工程保存与重新加载往返保留', async () => {
    const doc = makeDocument();
    const { app, q } = await mountApp(doc);
    const captured: { blob?: Blob } = {};
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: (blob: Blob) => {
        captured.blob = blob;
        return 'blob:fake-codegen-url';
      },
    });
    try {
      await click(q('[data-testid="codegen-target-Subsystem-1"]'));
      await setSelectValue(q<HTMLSelectElement>('[data-testid="codegen-default-int"]'), 'int16');
      await setSelectValue(q<HTMLSelectElement>('[data-testid="codegen-default-float"]'), 'float32');
      expect(app.store.getDocument().semantic.config.codegen).toEqual({
        targets: ['Subsystem-1'],
        defaultInt: 'int16',
        defaultFloat: 'float32',
      });

      expect(app.saveProjectAs('代码生成工程.odem')).toBe(true);
      const parsed = parseProjectByFormat(await captured.blob!.text());
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.document.semantic.config.codegen).toEqual({
        targets: ['Subsystem-1'],
        defaultInt: 'int16',
        defaultFloat: 'float32',
      });

      await act(async () => {
        app.loadProject(parsed.document);
        app.route.set('codegen');
      });
      expect((q<HTMLInputElement>('[data-testid="codegen-target-Subsystem-1"]'))?.checked).toBe(true);
      expect(q<HTMLSelectElement>('[data-testid="codegen-default-int"]')?.value).toBe('int16');
      expect(q<HTMLSelectElement>('[data-testid="codegen-default-float"]')?.value).toBe('float32');
    } finally {
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      await act(async () => {
        app.dispose();
      });
    }
  });
});

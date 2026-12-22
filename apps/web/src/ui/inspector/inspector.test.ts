// @vitest-environment jsdom
/** T20 组合：诊断列表按 path/origin 走 EditorAdapter 唯一定位，含 offset 字符区间 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { makeDiagnostic, type CanvasNode, type Command, type Diagnostic } from '@ode/contracts';
import { COMPUTE_SPEC } from '../../../../../packages/blockspecs/src/index';
import { resolveDiagnosticLocation } from './diagnosticLocator';
import { createInspector } from './index';
import {
  COMPUTE_BODY,
  createMockDiagnosticSource,
  createMockEditorAdapter,
  mockDiagnostics,
} from './mocks';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NODES: readonly CanvasNode[] = [
  {
    id: 'zoh1',
    x: 0,
    y: 0,
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
  },
  {
    id: 'c1',
    x: 100,
    y: 0,
    ports: [
      { name: 'u', direction: 'in', type: 'real' },
      { name: 'y', direction: 'out', type: 'real' },
    ],
  },
];

function setup(respond?: (body: string) => readonly Diagnostic[]) {
  const commands: Command[] = [];
  const adapter = createMockEditorAdapter(NODES);
  const backend = createMockDiagnosticSource(({ body }) => respond?.(body) ?? []);
  let inspector!: ReturnType<typeof createInspector>;
  act(() => {
    inspector = createInspector({
      spec: COMPUTE_SPEC,
      blockId: 'c1',
      params: { body: COMPUTE_BODY, inputs: ['u'], outputs: ['y'] },
      adapter,
      dispatch: (cmd) => commands.push(cmd),
      diagnostics: backend,
    });
    document.body.appendChild(inspector.element);
  });
  return {
    adapter,
    backend,
    commands,
    inspector,
    dispose() {
      act(() => inspector.dispose());
      document.body.replaceChildren();
    },
  };
}

function items(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-testid="diagnostic-item"]'));
}

describe('createInspector / 诊断定位', () => {
  it('每条诊断由 origin 唯一定位到视图节点/端口，path 用于字段', () => {
    const { adapter, inspector, dispose } = setup();
    expect(inspector.paramPanel.schema).toBe(COMPUTE_SPEC.params);
    expect(inspector.paramPanel.element.querySelector('[id^="root_inputs"]')).not.toBeNull();
    expect(inspector.paramPanel.element.querySelector('[id^="root_outputs"]')).not.toBeNull();
    expect(inspector.bodyEditor?.getBody()).toBe(COMPUTE_BODY);
    const diagnostics = mockDiagnostics();
    const expected = [
      { nodeId: 'zoh1', port: 'u', field: undefined },
      { nodeId: 'c1', port: 'y', field: undefined },
      { nodeId: 'c1', port: 'u', field: 'body' },
      { nodeId: 'c1', port: undefined, field: 'body' },
    ];
    diagnostics.forEach((d, i) => {
      const location = resolveDiagnosticLocation(d, adapter, ['body', 'inputs', 'outputs']);
      expect(location.resolved).toBe(true);
      expect(location.node?.id).toBe(expected[i].nodeId);
      expect(location.port).toBe(expected[i].port);
      expect(location.field).toBe(expected[i].field);
    });
    expect(new Set(adapter.locateCalls)).toEqual(new Set(['zoh1', 'c1']));
    dispose();
  });

  it('点击诊断列表：focus(origin) + 表单字段高亮 + offset 字符区间高亮', () => {
    const { adapter, inspector, dispose } = setup();
    const diagnostics = mockDiagnostics();
    inspector.showDiagnostics(diagnostics);
    expect(items()).toHaveLength(4);
    expect(items().map((el) => el.getAttribute('data-code'))).toEqual(diagnostics.map((d) => d.code));
    expect(items()[2].getAttribute('data-offset')).toBe('17:23');

    for (let i = 0; i < diagnostics.length; i += 1) {
      const item = items()[i];
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(adapter.focusCalls.at(-1)).toEqual(diagnostics[i].origin);
      expect(adapter.locateCalls.at(-1)).toBe(diagnostics[i].origin?.blockId);
      const location = inspector.focus(diagnostics[i]);
      expect(location.resolved).toBe(true);
      if (diagnostics[i].offset) {
        const editor = inspector.bodyEditor!;
        expect(editor.textarea.selectionStart).toBe(diagnostics[i].offset!.start);
        expect(editor.textarea.selectionEnd).toBe(diagnostics[i].offset!.end);
        expect(editor.highlight.querySelector('mark')?.textContent).toBe(
          COMPUTE_BODY.slice(diagnostics[i].offset!.start, diagnostics[i].offset!.end),
        );
      }
      if (location.field === 'body') {
        expect(inspector.paramPanel.element.getAttribute('data-highlight-field')).toBe('body');
      }
    }
    expect(adapter.focusCalls).toHaveLength(diagnostics.length * 2); // 点击 + focus 各一次
    dispose();
  });

  it('函数体修改 → 后端权威诊断回显（无前端语义推导）', async () => {
    const authoritative = [
      makeDiagnostic('E_COMPUTE_STATE', '后端权威判定', '/semantic/blocks/2/params/body', {
        origin: { blockId: 'c1', port: 'u' },
        offset: { start: 2, end: 7 },
      }),
    ];
    const { backend, commands, inspector, dispose } = setup(() => authoritative);
    const editor = inspector.bodyEditor!;
    const body = 'x = sqrt(u) + ???';
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => {
      setValue?.call(editor.textarea, body);
      editor.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commands.at(-1)).toEqual({
      kind: 'set-function-body',
      target: 'semantic',
      payload: { blockId: 'c1', body },
    });
    expect(backend.requests.at(-1)).toEqual({ blockId: 'c1', body });
    await vi.waitFor(() => expect(inspector.diagnosticsPanel.getDiagnostics()).toEqual(authoritative));
    expect(items()).toHaveLength(1);
    expect(items()[0].getAttribute('data-offset')).toBe('2:7');
    dispose();
  });

  it('静态纪律：inspector 目录不引入编译器/画布实现，无前端语义推导入口', () => {
    const dir = join(process.cwd(), 'apps/web/src/ui/inspector');
    const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(sources.length).toBeGreaterThan(4);
    for (const file of sources) {
      const text = readFileSync(join(dir, file), 'utf8');
      expect(text).not.toMatch(/@ode\/compiler|packages\/compiler|@xyflow\/react|packages\/blockspecs\/src\/(functions|registry)/);
      expect(text).not.toMatch(/apps\/web\/src\/(adapter|store|ui\/(controls|nodes|palette|scope))/);
    }
  });
});

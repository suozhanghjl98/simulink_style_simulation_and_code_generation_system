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

function setInputValue(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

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

function mountOwned(overrides: Partial<Parameters<typeof createInspector>[0]> = {}) {
  const commands: Command[] = [];
  const adapter = createMockEditorAdapter(NODES);
  let inspector!: ReturnType<typeof createInspector>;
  act(() => {
    inspector = createInspector({
      spec: COMPUTE_SPEC,
      blockId: 'c1',
      params: { body: COMPUTE_BODY, inputs: ['u'], outputs: ['y'] },
      adapter,
      dispatch: (cmd) => commands.push(cmd),
      ...overrides,
    });
    document.body.appendChild(inspector.element);
  });
  return {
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

  it('只读身份行显示块 ID 与类型；未提供 onLabelChange 时不显示显示名称输入', () => {
    const { inspector, dispose } = mountOwned();
    const identity = inspector.element.querySelector('[data-testid="block-identity"]');
    expect(identity?.textContent).toBe('块 ID：c1 · 类型：Compute');
    expect(inspector.element.querySelector('[data-testid="block-label-input"]')).toBeNull();
    dispose();
  });

  it('显示名称输入只回调 onLabelChange；setLabel 外部回写同值 no-op', () => {
    const labels: string[] = [];
    const { inspector, dispose } = mountOwned({
      label: '主计算',
      onLabelChange: (label) => labels.push(label),
    });
    const input = inspector.element.querySelector(
      '[data-testid="block-label-input"]',
    ) as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe('主计算');
    expect(input.placeholder).toBe('c1');
    setInputValue(input, '新名称');
    expect(labels).toEqual(['新名称']);
    expect(input.value).toBe('新名称');

    act(() => inspector.setLabel('外部名称'));
    expect(input.value).toBe('外部名称');
    expect(inspector.element.querySelector('[data-testid="block-label-input"]')).toBe(input);
    input.focus();
    input.setSelectionRange(1, 3);
    act(() => inspector.setLabel('外部名称'));
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(3);
    expect(labels).toEqual(['新名称']);
    dispose();
  });

  it('setParams 同值 no-op 不打断焦点；不同值同步参数表单与函数体且不产生 Command', () => {
    const { commands, inspector, dispose } = mountOwned();
    const editor = inspector.bodyEditor!;
    const bodyInput = editor.textarea;
    const firstInput = inspector.paramPanel.element.querySelector('#root_inputs_0') as HTMLInputElement;
    firstInput.focus();
    act(() => inspector.setParams({ body: COMPUTE_BODY, inputs: ['u'], outputs: ['y'] }));
    expect(inspector.paramPanel.element.querySelector('#root_inputs_0')).toBe(firstInput);
    expect(document.activeElement).toBe(firstInput);
    expect(editor.textarea).toBe(bodyInput);
    expect(commands).toEqual([]);

    const newBody = 'y = add(u, 2);';
    act(() =>
      inspector.setParams({ body: newBody, inputs: ['u', 'v'], outputs: ['y', 'z'] }),
    );
    expect(commands).toEqual([]);
    expect(editor.textarea).toBe(bodyInput);
    expect(editor.getBody()).toBe(newBody);
    expect(
      (inspector.paramPanel.element.querySelector('#root_inputs_1') as HTMLInputElement).value,
    ).toBe('v');
    expect(
      (inspector.paramPanel.element.querySelector('#root_outputs_1') as HTMLInputElement).value,
    ).toBe('z');

    // 仅外部更新 inputs 且 body 未变：textarea 节点与选区保持不变
    bodyInput.focus();
    bodyInput.setSelectionRange(3, 5);
    act(() =>
      inspector.setParams({ body: newBody, inputs: ['u', 'v', 'w'], outputs: ['y', 'z'] }),
    );
    expect(editor.textarea).toBe(bodyInput);
    expect(bodyInput.selectionStart).toBe(3);
    expect(bodyInput.selectionEnd).toBe(5);
    expect(editor.getBody()).toBe(newBody);
    expect(commands).toEqual([]);
    dispose();
  });

  it('Compute 的 inputs/outputs 数组可增删改，修改产生 set-param 语义 Command', () => {
    const { commands, inspector, dispose } = mountOwned();
    const panel = inspector.paramPanel.element;
    const item0 = panel.querySelector('#root_inputs_0') as HTMLInputElement;
    setInputValue(item0, 'v');
    expect(commands.at(-1)).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'c1', params: { inputs: ['v'], outputs: ['y'], body: COMPUTE_BODY } },
    });

    // 新增项初始为空串（不满足 minLength 1 → 不 dispatch），填入合法值后 dispatch
    act(() => {
      (panel.querySelector('#root_inputs__add') as HTMLButtonElement).click();
    });
    const added = panel.querySelector('#root_inputs_1') as HTMLInputElement;
    expect(added).not.toBeNull();
    const before = commands.length;
    setInputValue(added, 'w');
    expect(commands.length).toBe(before + 1);
    expect(commands.at(-1)).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'c1', params: { inputs: ['v', 'w'] } },
    });

    act(() => {
      (panel.querySelector('#root_outputs_0__remove') as HTMLButtonElement).click();
    });
    expect(commands.at(-1)).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'c1', params: { inputs: ['v', 'w'], outputs: [] } },
    });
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

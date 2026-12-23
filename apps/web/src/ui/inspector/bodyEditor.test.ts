// @vitest-environment jsdom
/** T20 函数体编辑器：params.body → set-function-body（target=both，自动同步节点扩高）+ 后端权威诊断回显 */
import { makeDiagnostic, type Command, type Diagnostic } from '@ode/contracts';
import { createBodyEditor } from './bodyEditor';
import { createMockDiagnosticSource } from './mocks';

function fireInput(editor: ReturnType<typeof createBodyEditor>, body: string): void {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setValue?.call(editor.textarea, body);
  editor.textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('createBodyEditor', () => {
  it('修改 body 产生 set-function-body Command，后端收到原文并返回权威诊断', async () => {
    const backend = createMockDiagnosticSource(({ body }) =>
      body.includes('state') ? [makeDiagnostic('E_COMPUTE_STATE', '禁止持久变量', '/semantic/blocks/2/params/body')] : [],
    );
    const commands: Command[] = [];
    const echoed: Diagnostic[][] = [];
    const editor = createBodyEditor({
      blockId: 'c1',
      body: 'y = add(u, 2);',
      dispatch: (cmd) => commands.push(cmd),
      diagnostics: backend,
      onDiagnostics: (list) => echoed.push([...list]),
    });
    document.body.appendChild(editor.element);

    const body = 'y = add(u, 2);\nstate = 3;';
    fireInput(editor, body);
    expect(commands).toEqual([
      { kind: 'set-function-body', target: 'both', payload: { blockId: 'c1', body } },
    ]);
    expect(backend.requests).toEqual([{ blockId: 'c1', body }]);
    await vi.waitFor(() => expect(echoed).toHaveLength(1));
    expect(echoed[0][0].code).toBe('E_COMPUTE_STATE');
    expect(echoed[0][0].message).toBe('禁止持久变量');
    editor.dispose();
    document.body.replaceChildren();
  });

  it('前端无语义推导：任意文本原样提交后端，诊断逐条等于后端响应', async () => {
    const authoritative = [
      makeDiagnostic('E_COMPUTE_STATE', '后端判定 1', '/semantic/blocks/2/params/body', {
        origin: { blockId: 'c1' },
        offset: { start: 3, end: 5 },
      }),
      makeDiagnostic('W_DYNAMIC_FLOW', '后端判定 2', '/semantic/blocks/2/params/body', {
        origin: { blockId: 'c1' },
      }),
    ];
    const backend = createMockDiagnosticSource(() => authoritative);
    const commands: Command[] = [];
    const echoed: Diagnostic[][] = [];
    const editor = createBodyEditor({
      blockId: 'c1',
      body: '',
      dispatch: (cmd) => commands.push(cmd),
      diagnostics: backend,
      onDiagnostics: (list) => echoed.push([...list]),
    });

    const junk = '@@@ not-a-language ??? state=1';
    fireInput(editor, junk);
    await vi.waitFor(() => expect(echoed).toHaveLength(1));
    expect(echoed[0]).toEqual(authoritative);
    expect(backend.requests[0].body).toBe(junk);
    expect(commands[0].payload).toEqual({ blockId: 'c1', body: junk });
    editor.dispose();
  });

  it('只回显最新一次后端结果，setBody 不产生 Command', async () => {
    let resolveSecond: ((value: readonly Diagnostic[]) => void) | undefined;
    const calls: string[] = [];
    const backend = {
      requests: [] as Array<{ blockId: string; body: string }>,
      compile(request: { blockId: string; body: string }) {
        calls.push(request.body);
        backend.requests.push(request);
        if (calls.length === 1) {
          return Promise.resolve([makeDiagnostic('E_RATE', '旧结果', '/params/ts')]);
        }
        return new Promise<readonly Diagnostic[]>((resolve) => {
          resolveSecond = resolve;
        });
      },
    };
    const commands: Command[] = [];
    const echoed: Diagnostic[][] = [];
    const editor = createBodyEditor({
      blockId: 'c1',
      body: '',
      dispatch: (cmd) => commands.push(cmd),
      diagnostics: backend,
      onDiagnostics: (list) => echoed.push([...list]),
    });
    fireInput(editor, 'a');
    fireInput(editor, 'b');
    await vi.waitFor(() => expect(resolveSecond).toBeTypeOf('function'));
    resolveSecond?.([makeDiagnostic('E_COMPUTE_STATE', '新结果', '/params/body')]);
    await vi.waitFor(() => expect(echoed).toHaveLength(1));
    expect(echoed[0][0].message).toBe('新结果');
    expect(commands).toHaveLength(2);
    editor.setBody('c');
    expect(commands).toHaveLength(2);
    expect(editor.getBody()).toBe('c');
    editor.dispose();
  });

  it('setBody 同值不触碰选区，不同值保留裁剪后的光标位置', () => {
    const editor = createBodyEditor({ blockId: 'c1', body: 'abcdef', dispatch: () => {} });
    editor.textarea.focus();
    editor.textarea.setSelectionRange(2, 4);
    editor.setBody('abcdef');
    expect(editor.textarea.selectionStart).toBe(2);
    expect(editor.textarea.selectionEnd).toBe(4);
    editor.setBody('ab');
    expect(editor.getBody()).toBe('ab');
    expect(editor.textarea.selectionStart).toBe(2);
    expect(editor.textarea.selectionEnd).toBe(2);
    editor.setBody('abcdef');
    expect(editor.getBody()).toBe('abcdef');
    expect(editor.textarea.selectionStart).toBe(2);
    expect(editor.textarea.selectionEnd).toBe(2);
    editor.dispose();
  });

  it('offset 字符区间高亮：选区、mark 文本与越界裁剪', () => {
    const editor = createBodyEditor({ blockId: 'c1', body: 'y = add(u, 2);\nstate = 3;\n', dispatch: () => {} });
    editor.highlightRange({ start: 17, end: 23 });
    expect(editor.textarea.selectionStart).toBe(17);
    expect(editor.textarea.selectionEnd).toBe(23);
    expect(editor.highlight.getAttribute('data-offset')).toBe('17:23');
    expect(editor.highlight.querySelector('[data-testid="body-offset-highlight"]')?.textContent).toBe(
      editor.getBody().slice(17, 23),
    );
    editor.highlightRange({ start: -4, end: 999 });
    expect(editor.highlight.getAttribute('data-offset')).toBe(`0:${editor.getBody().length}`);
    editor.highlightRange(undefined);
    expect(editor.highlight.hasAttribute('data-offset')).toBe(false);
    editor.dispose();
  });
});

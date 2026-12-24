// @vitest-environment jsdom
/** T20 函数体编辑器：params.body → set-function-body（target=both，自动同步节点扩高）+ 后端权威诊断回显 */
import { vi } from 'vitest';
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

  it('左侧行号随行数与滚动同步，setBody 同步行号', () => {
    const editor = createBodyEditor({ blockId: 'c1', body: 'def f(u):\n    return u', dispatch: () => {} });
    const gutter = editor.element.querySelector('[data-testid="body-line-numbers"]') as HTMLElement;
    const inner = gutter.firstElementChild as HTMLElement;
    expect(inner.children).toHaveLength(2);
    expect(Array.from(inner.children).map((node) => node.textContent)).toEqual(['1', '2']);

    fireInput(editor, 'def f(u):\n    a = u\n    return a\n');
    expect(Array.from(inner.children).map((node) => node.textContent)).toEqual(['1', '2', '3', '4']);

    editor.textarea.scrollTop = 36;
    editor.textarea.dispatchEvent(new Event('scroll'));
    expect(inner.style.transform).toBe('translateY(-36px)');

    editor.setBody('y = u');
    expect(Array.from(inner.children).map((node) => node.textContent)).toEqual(['1']);
    editor.dispose();
  });

  it('开启自动换行：行号保持逻辑行编号，行高随软换行后的视觉行数调整', () => {
    const editor = createBodyEditor({ blockId: 'c1', body: 'def f(u):\n    return u', dispatch: () => {} });
    expect(editor.textarea.getAttribute('wrap')).toBe('soft');
    const measure = editor.element.querySelector('.body-line-measure') as HTMLElement;
    expect(measure).not.toBeNull();
    const inner = editor.element.querySelector('[data-testid="body-line-numbers"]')!.firstElementChild!;
    const spy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.parentElement === measure ? 36 : 18;
    });
    try {
      fireInput(editor, 'def f(u):\n    return u');
      expect(Array.from(inner.children).map((node) => node.textContent)).toEqual(['1', '2']);
      expect((inner.children[0] as HTMLElement).style.height).toBe('36px');
      expect((inner.children[1] as HTMLElement).style.height).toBe('36px');
    } finally {
      spy.mockRestore();
    }
    editor.dispose();
  });

  it('Tab 键不切换焦点，改为在光标处插入四个空格并发 Command', () => {
    const commands: Command[] = [];
    const editor = createBodyEditor({ blockId: 'c1', body: 'def f(u):\nreturn u', dispatch: (cmd) => commands.push(cmd) });
    document.body.appendChild(editor.textarea);
    editor.textarea.focus();
    editor.textarea.setSelectionRange(10, 10);
    const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    editor.textarea.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(editor.textarea);
    expect(editor.getBody()).toBe('def f(u):\n    return u');
    expect(editor.textarea.selectionStart).toBe(14);
    expect(commands).toEqual([
      { kind: 'set-function-body', target: 'both', payload: { blockId: 'c1', body: 'def f(u):\n    return u' } },
    ]);

    // 选中文本（return 及尾随空格）时 Tab 以四个空格替换选区
    editor.textarea.setSelectionRange(14, 21);
    editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(editor.getBody()).toBe('def f(u):\n        u');
    editor.dispose();
    document.body.replaceChildren();
  });

  it('来源下拉切换内联/外部脚本文件，路径与文件载入写入 body', async () => {
    const commands: Command[] = [];
    const sources: Array<'inline' | 'file'> = [];
    const paths: string[] = [];
    const editor = createBodyEditor({
      blockId: 'c1',
      body: 'def f(u):\n    return u',
      dispatch: (cmd) => commands.push(cmd),
      onBodySourceChange: (source) => sources.push(source),
      onScriptFileChange: (path) => paths.push(path),
      loadScriptFile: async (path) => {
        if (path !== 'funcs/pi.py' && path !== 'pi.py') throw new Error('文件不存在');
        return { path: 'funcs/pi.py', content: 'def f(u):\n    return mul(u, 2)' };
      },
    });
    const select = editor.element.querySelector('[data-testid="body-source-select"]') as HTMLSelectElement;
    const row = editor.element.querySelector('[data-testid="body-file-row"]') as HTMLElement;
    const fileInput = editor.element.querySelector('[data-testid="body-script-file"]') as HTMLInputElement;
    const loadButton = editor.element.querySelector('[data-testid="body-script-load"]') as HTMLButtonElement;
    expect(select.value).toBe('inline');
    expect(row.hidden).toBe(true);
    expect(editor.textarea.readOnly).toBe(false);

    select.value = 'file';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(sources).toEqual(['file']);
    expect(row.hidden).toBe(false);
    expect(editor.textarea.readOnly).toBe(true);

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setValue?.call(fileInput, 'funcs/pi.py');
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(paths).toEqual(['funcs/pi.py']);

    loadButton.click();
    await vi.waitFor(() => expect(editor.getBody()).toBe('def f(u):\n    return mul(u, 2)'));
    expect(commands).toEqual([
      { kind: 'set-function-body', target: 'both', payload: { blockId: 'c1', body: 'def f(u):\n    return mul(u, 2)' } },
    ]);
    expect(editor.element.querySelector('[data-testid="body-syntax-status"]')?.getAttribute('data-status')).toBe('ok');

    select.value = 'inline';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(sources).toEqual(['file', 'inline']);
    expect(row.hidden).toBe(true);
    expect(editor.textarea.readOnly).toBe(false);
    editor.dispose();
  });

  it('语法检查按钮调用后端权威检查并展示结果', async () => {
    let syntaxBody = '';
    const diagnostics = {
      compile: () => [],
      checkSyntax: async ({ body }: { body: string }) => {
        syntaxBody = body;
        return body.includes('???')
          ? {
              ok: false,
              diagnostics: [makeDiagnostic('E_BODY_SYNTAX', '意外的符号 "?"', '/params/body', { offset: { start: 10, end: 13 } })],
            }
          : { ok: true, diagnostics: [] };
      },
    };
    const editor = createBodyEditor({ blockId: 'c1', body: 'def f(u):\n    return u', dispatch: () => {}, diagnostics });
    const button = editor.element.querySelector('[data-testid="body-syntax-check"]') as HTMLButtonElement;
    const status = editor.element.querySelector('[data-testid="body-syntax-status"]') as HTMLElement;

    button.click();
    await vi.waitFor(() => expect(status.getAttribute('data-status')).toBe('ok'));
    expect(status.textContent).toBe('语法正确');
    expect(syntaxBody).toBe('def f(u):\n    return u');

    fireInput(editor, 'def f(u):\n    return ???');
    await editor.checkSyntax();
    expect(status.getAttribute('data-status')).toBe('error');
    expect(status.textContent).toContain('语法错误：1 项');
    const item = status.querySelector('[data-testid="body-syntax-status-item"]') as HTMLButtonElement;
    expect(item.textContent).toContain('意外的符号');
    item.click();
    expect(editor.highlight.getAttribute('data-offset')).toBe('10:13');
    editor.dispose();
  });

  it('裸文件名载入后回写解析出的工作区相对路径，选择本地文件同样同步路径', async () => {
    const paths: string[] = [];
    const editor = createBodyEditor({
      blockId: 'c1',
      body: '',
      bodySource: 'file',
      dispatch: () => {},
      onScriptFileChange: (path) => paths.push(path),
      loadScriptFile: async (path) => {
        if (path !== 'pi.py') throw new Error('文件不存在');
        return { path: 'examples/pi.py', content: 'def f(u):\n    return mul(u, 2)' };
      },
    });
    const fileInput = editor.element.querySelector('[data-testid="body-script-file"]') as HTMLInputElement;
    const loadButton = editor.element.querySelector('[data-testid="body-script-load"]') as HTMLButtonElement;
    const status = editor.element.querySelector('[data-testid="body-syntax-status"]') as HTMLElement;

    fileInput.value = 'pi.py';
    loadButton.click();
    await vi.waitFor(() => expect(editor.getBody()).toBe('def f(u):\n    return mul(u, 2)'));
    expect(fileInput.value).toBe('examples/pi.py');
    expect(paths).toEqual(['examples/pi.py']);
    expect(status.textContent).toContain('已载入 examples/pi.py');

    const nativeInput = editor.element.querySelector('[data-testid="body-script-file-input"]') as HTMLInputElement;
    const file = new File(['def f(u):\n    return u\n'], 'pi.py', { type: 'text/x-python' });
    Object.defineProperty(nativeInput, 'files', { value: [file], configurable: true });
    nativeInput.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(editor.getBody()).toBe('def f(u):\n    return u\n'));
    expect(fileInput.value).toBe('examples/pi.py');
    expect(paths).toEqual(['examples/pi.py']);
    editor.dispose();
  });
});

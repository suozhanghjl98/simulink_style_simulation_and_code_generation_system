import { describe, expect, it, vi } from 'vitest';
import {
  createProjectFilePickers,
  isProjectPickerAbort,
  writeProjectFile,
  type ProjectFileHandle,
} from './projectFiles';

function fakeHandle(name: string, initialText = ''): ProjectFileHandle & {
  written: string[];
  closed: boolean;
  aborted: boolean;
} {
  const state = {
    name,
    written: [] as string[],
    closed: false,
    aborted: false,
  };
  return {
    name,
    written: state.written,
    get closed() {
      return state.closed;
    },
    get aborted() {
      return state.aborted;
    },
    async getFile() {
      return new Blob([state.written[state.written.length - 1] ?? initialText], {
        type: 'application/json',
      });
    },
    async createWritable() {
      return {
        async write(data: string) {
          state.written.push(data);
        },
        async close() {
          state.closed = true;
        },
        async abort() {
          state.aborted = true;
        },
      };
    },
  };
}

const FILE_TYPES = [
  { description: 'ODE 工程文件（.odem）', accept: { 'text/plain': ['.odem'] } },
  { description: 'ODE 工程文件（.json）', accept: { 'application/json': ['.json'] } },
];

describe('projectFiles 系统文件选择器', () => {
  it('缺少任一原生 API 时返回 undefined，交由调用方降级', () => {
    expect(createProjectFilePickers({})).toBeUndefined();
    expect(createProjectFilePickers({ showOpenFilePicker: () => Promise.resolve([]) })).toBeUndefined();
    expect(createProjectFilePickers({ showSaveFilePicker: () => Promise.resolve({}) })).toBeUndefined();
  });

  it('open 传入 .odem / .json 类型约束并返回首个文件句柄；AbortError 视为取消', async () => {
    const handle = fakeHandle('demo-model.odem');
    const showOpenFilePicker = vi.fn(async (_options?: { types?: typeof FILE_TYPES }) => [handle]);
    const showSaveFilePicker = vi.fn(
      async (_options?: { suggestedName?: string; types?: typeof FILE_TYPES }) => handle,
    );
    const pickers = createProjectFilePickers({ showOpenFilePicker, showSaveFilePicker })!;
    expect(pickers).toBeDefined();

    expect(await pickers.open()).toBe(handle);
    expect(showOpenFilePicker).toHaveBeenCalledWith({
      multiple: false,
      types: FILE_TYPES,
    });
    expect(showOpenFilePicker.mock.calls[0][0]?.types?.[0].accept).not.toHaveProperty('application/json');

    showOpenFilePicker.mockRejectedValueOnce(Object.assign(new Error('cancel'), { name: 'AbortError' }));
    expect(await pickers.open()).toBeUndefined();

    showOpenFilePicker.mockRejectedValueOnce(new Error('permission denied'));
    await expect(pickers.open()).rejects.toThrow('permission denied');
  });

  it('saveAs 规范化建议文件名并传入系统另存为窗口；取消返回 undefined', async () => {
    const handle = fakeHandle('别名.odem');
    const showOpenFilePicker = vi.fn(async (_options?: { types?: typeof FILE_TYPES }) => [handle]);
    const showSaveFilePicker = vi.fn(
      async (_options?: { suggestedName?: string; types?: typeof FILE_TYPES }) => handle,
    );
    const pickers = createProjectFilePickers({ showOpenFilePicker, showSaveFilePicker })!;

    expect(await pickers.saveAs('  别名/模型: v1.JSON  ')).toBe(handle);
    expect(showSaveFilePicker).toHaveBeenCalledWith({
      suggestedName: '别名_模型_ v1.odem',
      types: FILE_TYPES,
    });
    expect(await pickers.saveAs('foo.odem')).toBe(handle);
    expect(showSaveFilePicker.mock.calls[1][0]?.suggestedName).toBe('foo.odem');

    showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error('cancel'), { name: 'AbortError' }));
    expect(await pickers.saveAs('x.json')).toBeUndefined();
  });

  it('isProjectPickerAbort 只识别 AbortError', () => {
    expect(isProjectPickerAbort(Object.assign(new Error('cancel'), { name: 'AbortError' }))).toBe(true);
    expect(isProjectPickerAbort({ name: 'AbortError' })).toBe(true);
    expect(isProjectPickerAbort(new Error('other'))).toBe(false);
    expect(isProjectPickerAbort(null)).toBe(false);
  });

  it('writeProjectFile 直接写句柄并关闭；写入失败时 abort 并抛出原错误', async () => {
    const handle = fakeHandle('demo.json');
    await writeProjectFile(handle, '{"ok":true}');
    expect(handle.written).toEqual(['{"ok":true}']);
    expect(handle.closed).toBe(true);
    expect(handle.aborted).toBe(false);

    const failing = fakeHandle('demo.json');
    let abortCalled = false;
    failing.createWritable = async () => ({
      async write() {
        throw new Error('disk full');
      },
      async close() {
        throw new Error('should not close');
      },
      async abort() {
        abortCalled = true;
      },
    });
    await expect(writeProjectFile(failing, 'x')).rejects.toThrow('disk full');
    expect(abortCalled).toBe(true);
  });
});

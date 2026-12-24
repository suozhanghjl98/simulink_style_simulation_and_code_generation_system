// @vitest-environment jsdom
/**
 * 子模块局部参数：定义设置面板（进入子模块作用域）+ 实例检查器给定数值 + store 命令。
 */
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { ModelDocument } from '@ode/contracts';
import { createEditorAdapter } from './adapter';
import { createApp, type AppServices } from './app';
import { createAppStore, selectionStore } from './store';
import { parseProject, serializeProject } from './projectFile';
import { subsystemInspectorParams, subsystemParameterValuesSchema } from './ui/inspector/subsystemParameters';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDoc(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'lp-app',
    name: '局部参数应用',
    semantic: {
      blocks: [{ id: 'sub', type: 'Subsystem', params: { definition: 'd1' } }],
      lines: [],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.1 } },
      subsystems: {
        d1: {
          parameters: { gain: { type: 'float32', default: 2, external: true } },
          blocks: [
            { id: 'i1', type: 'Inport', params: { name: 'in1' } },
            { id: 'o1', type: 'Outport', params: { name: 'out1' } },
          ],
          lines: [{ id: 'l1', from: { block: 'i1', port: 'y' }, to: { block: 'o1', port: 'u' } }],
        },
      },
    },
    view: { nodes: [{ id: 'sub', x: 40, y: 40 }], edges: [] },
  };
}

async function mountApp(doc = makeDoc()) {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  window.location.hash = '#/model';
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
    q,
    qAll,
    async dispose() {
      await act(async () => {
        application.dispose();
      });
      selectionStore.getState().clear();
      document.body.replaceChildren();
      window.location.hash = '#/model';
    },
  };
}

async function fireInput(el: Element | null | undefined, value: string): Promise<void> {
  expect(el).not.toBeNull();
  const input = el as HTMLInputElement;
  const proto = input.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function fireClick(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

describe('子模块局部参数：store 命令与工程文件', () => {
  it('set-subsystem-parameters 写入定义并可撤销/重做；实例参数值写入块 params', () => {
    const store = createAppStore(makeDoc());
    store.dispatch({
      kind: 'set-subsystem-parameters',
      target: 'semantic',
      scope: 'd1',
      payload: { parameters: { gain: { type: 'float64', external: true }, offset: { type: 'int32', default: 1 } } },
    });
    expect(store.getDocument().semantic.subsystems?.d1.parameters).toEqual({
      gain: { type: 'float64', external: true },
      offset: { type: 'int32', default: 1 },
    });
    store.dispatch({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'sub', params: { parameterValues: { gain: 3.5 } } },
    });
    const block = store.getDocument().semantic.blocks[0]!;
    expect(block.params.definition).toBe('d1');
    expect(block.params.parameterValues).toEqual({ gain: 3.5 });
    store.undo();
    expect(store.getDocument().semantic.blocks[0]!.params.parameterValues).toBeUndefined();
    store.undo();
    expect(store.getDocument().semantic.subsystems?.d1.parameters).toEqual({
      gain: { type: 'float32', default: 2, external: true },
    });
    store.redo();
    expect(store.getDocument().semantic.subsystems?.d1.parameters?.offset).toEqual({ type: 'int32', default: 1 });
  });

  it('工程文件序列化/解析保留定义局部参数与实例 parameterValues', () => {
    const doc = makeDoc();
    doc.semantic.blocks[0]!.params.parameterValues = { gain: 4 };
    const parsed = parseProject(serializeProject(doc));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.document.semantic.subsystems?.d1.parameters).toEqual({ gain: { type: 'float32', default: 2, external: true } });
      expect(parsed.document.semantic.blocks[0]!.params.parameterValues).toEqual({ gain: 4 });
    }
  });
});

describe('子模块局部参数：UI 接线', () => {
  it('建模页左栏块库不再内嵌局部参数面板；改为建模分组独立子页承载', async () => {
    const mounted = await mountApp();
    const { app, q, qAll } = mounted;
    try {
      expect(q('[data-testid="subsystem-params-panel"]')).toBeNull();
      await act(async () => {
        expect(app.enterSubsystem('sub')).toBe(true);
      });
      // 进入子模块作用域后左栏也只保留块库与子模块接口
      expect(q('[data-testid="palette-panel"] [data-testid="subsystem-params-panel"]')).toBeNull();
      expect(q('[data-testid="subnav-local-params"]')?.textContent).toBe('局部参数');

      await fireClick(q('[data-testid="subnav-local-params"]'));
      expect(q('[data-testid="page-local-params"]')).not.toBeNull();
      expect(q('[data-testid="page-model"]')).toBeNull();
      expect(q('[data-testid="nav-model"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="subnav-local-params"]')?.getAttribute('aria-current')).toBe('page');
      // 页面按当前作用域栈顶定义 d1 选中，并展示 page 变体表格
      expect(q('[data-testid="local-params-definition"]')?.getAttribute('data-definition-id')).toBe('d1');
      const panel = q('[data-testid="subsystem-params-panel"]');
      expect(panel?.getAttribute('data-definition-id')).toBe('d1');
      expect(panel?.getAttribute('data-variant')).toBe('page');
      expect(qAll('[data-testid="subsystem-param-row"]').map((r) => r.getAttribute('data-param-name'))).toEqual(['gain']);

      await fireClick(q('[data-testid="subsystem-param-add"]'));
      const names = Object.keys(app.store.getSemantic().subsystems!.d1.parameters ?? {});
      expect(names).toEqual(['gain', 'param1']);
      const row = q('[data-testid="subsystem-param-row"][data-param-name="param1"]');
      expect(row).not.toBeNull();
      // 改类型与缺省值
      const typeSelect = row!.querySelector<HTMLSelectElement>('[data-testid="subsystem-param-type"]');
      await fireInput(typeSelect, 'int32');
      const defaultInput = row!.querySelector<HTMLInputElement>('[data-testid="subsystem-param-default"]');
      await fireInput(defaultInput, '7');
      expect(app.store.getSemantic().subsystems!.d1.parameters?.param1).toEqual({ type: 'int32', default: 7 });
      // 新增参数默认未勾选外部设置，仅定义内局部可见
      expect(app.store.getSemantic().subsystems!.d1.parameters?.param1).toEqual({ type: 'int32', default: 7 });
      expect(row!.querySelector<HTMLInputElement>('[data-testid="subsystem-param-external"]')?.checked).toBe(false);
      // 勾选外部设置后写入 external: true
      await fireClick(row!.querySelector('[data-testid="subsystem-param-external"]'));
      expect(app.store.getSemantic().subsystems!.d1.parameters?.param1).toEqual({
        type: 'int32', default: 7, external: true,
      });
      // 取消勾选已有参数后 external 字段移除，仍保留缺省值
      const gainExternal = q('[data-testid="subsystem-param-row"][data-param-name="gain"] [data-testid="subsystem-param-external"]');
      expect(gainExternal?.getAttribute('type')).toBe('checkbox');
      await fireClick(gainExternal);
      expect(app.store.getSemantic().subsystems!.d1.parameters?.gain).toEqual({ type: 'float32', default: 2 });
      // 未勾选外部设置时清空缺省值会被拦截并提示
      const gainDefault = q('[data-testid="subsystem-param-row"][data-param-name="gain"] [data-testid="subsystem-param-default"]');
      const before = app.store.getHistory().undo.length;
      await fireInput(gainDefault, '');
      expect(app.store.getHistory().undo.length).toBe(before);
      expect(q('[data-testid="subsystem-param-row"][data-param-name="gain"] [role="alert"]')?.textContent)
        .toContain('未勾选外部设置时须填写缺省值');
      // 非法缺省值不派发新命令并提示
      await fireInput(row!.querySelector('[data-testid="subsystem-param-default"]'), 'bad');
      expect(app.store.getHistory().undo.length).toBe(before);
      expect(row!.querySelector('[data-testid="subsystem-param-type"]')?.tagName).toBe('SELECT');
    } finally {
      await mounted.dispose();
    }
  });

  it('独立路由直达；按子模块定义切换，新增/编辑只落在选中定义', async () => {
    const doc = makeDoc();
    doc.semantic.blocks.push({ id: 'sub2', type: 'Subsystem', params: { definition: 'd2' } });
    doc.view?.nodes?.push({ id: 'sub2', x: 200, y: 40 });
    doc.semantic.subsystems!.d2 = {
      parameters: { bias: { type: 'float64', default: 0.5 } },
      blocks: [
        { id: 'i2', type: 'Inport', params: { name: 'in2' } },
        { id: 'o2', type: 'Outport', params: { name: 'out2' } },
      ],
      lines: [{ id: 'l2', from: { block: 'i2', port: 'y' }, to: { block: 'o2', port: 'u' } }],
    };
    const mounted = await mountApp(doc);
    const { app, q, qAll } = mounted;
    try {
      window.location.hash = '#/local-params';
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      expect(q('[data-testid="page-local-params"]')).not.toBeNull();
      expect(qAll('[data-testid="local-params-definition"]').map((el) => el.getAttribute('data-definition-id'))).toEqual(['d1', 'd2']);
      expect(q('[data-testid="subsystem-params-panel"]')?.getAttribute('data-definition-id')).toBe('d1');

      const d2Button = q('[data-testid="local-params-definition"][data-definition-id="d2"]');
      await fireClick(d2Button);
      expect(q('[data-testid="subsystem-params-panel"]')?.getAttribute('data-definition-id')).toBe('d2');
      expect(qAll('[data-testid="subsystem-param-row"]').map((r) => r.getAttribute('data-param-name'))).toEqual(['bias']);
      await fireClick(q('[data-testid="subsystem-param-add"]'));
      expect(Object.keys(app.store.getSemantic().subsystems!.d2.parameters ?? {})).toEqual(['bias', 'param1']);
      expect(app.store.getSemantic().subsystems!.d1.parameters).toEqual({ gain: { type: 'float32', default: 2, external: true } });
      // 切回画布并进入 d2 实例，再回到局部参数页时按作用域栈顶自动聚焦 d2
      await act(async () => {
        app.route.set('model');
        expect(app.enterSubsystem('sub2')).toBe(true);
      });
      await act(async () => { app.route.set('local-params'); });
      expect(q('[data-testid="subsystem-params-panel"]')?.getAttribute('data-definition-id')).toBe('d2');
    } finally {
      await mounted.dispose();
    }
  });

  it('选中 Subsystem 实例时检查器按定义类型渲染局部参数并写回 parameterValues', async () => {
    const mounted = await mountApp();
    const { app, q } = mounted;
    try {
      await act(async () => {
        selectionStore.getState().setSelection(['sub']);
      });
      // 默认值来自定义：gain=2 预填
      const host = q('[data-testid="inspector-panel"]');
      expect(host?.textContent).toContain('gain');
      const gainInput = host?.querySelector<HTMLInputElement>('#root_parameterValues_gain');
      expect(gainInput).not.toBeNull();
      expect(gainInput!.value).toBe('2');
      await fireInput(gainInput, '7.5');
      const params = app.store.getSemantic().blocks[0]!.params;
      expect(params.parameterValues).toEqual({ gain: 7.5 });
      // 定义参数表改动后检查器出现新字段（缺省无值则必填但不预填）
      await act(async () => {
        app.store.dispatch({
          kind: 'set-subsystem-parameters',
          target: 'semantic',
          scope: 'd1',
          payload: {
            parameters: {
              gain: { type: 'float32', default: 2, external: true },
              offset: { type: 'int32', external: true },
              localOnly: { type: 'float64', default: 0.5 },
            },
          },
        });
      });
      expect(q('[data-testid="inspector-panel"] #root_parameterValues_gain')).not.toBeNull();
      expect(q('[data-testid="inspector-panel"] #root_parameterValues_offset')).not.toBeNull();
      // 未勾选外部设置的局部参数不出现在实例检查器中
      expect(q('[data-testid="inspector-panel"] #root_parameterValues_localOnly')).toBeNull();
    } finally {
      await mounted.dispose();
    }
  });
});

describe('局部参数检查器 Schema 辅助', () => {
  it('只为勾选外部设置的声明生成控件约束并补缺省值', () => {
    const schema = subsystemParameterValuesSchema(
      {
        cnt: { type: 'int32', external: true },
        gain: { type: 'float32', default: 1.5, external: true },
        flag: { type: 'bool', external: true },
        localOnly: { type: 'float64', default: 0.5 },
      },
      undefined,
    );
    expect(schema?.properties?.cnt?.type).toBe('integer');
    expect(schema?.properties?.cnt?.minimum).toBe(-2147483648);
    expect(schema?.properties?.gain?.default).toBe(1.5);
    expect(schema?.properties?.localOnly).toBeUndefined();
    expect(schema?.required).toEqual(['cnt', 'flag']);
    expect(subsystemInspectorParams({ parameterValues: { cnt: 3, localOnly: 9 } }, {
      cnt: { type: 'int32', external: true },
      gain: { type: 'float32', default: 1.5, external: true },
      localOnly: { type: 'float64', default: 0.5 },
    })).toEqual({ parameterValues: { cnt: 3, gain: 1.5 } });
  });
});

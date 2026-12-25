// @vitest-environment jsdom
/** 子模块建模集成测试：面包屑、打包/解包、进入/双击、接口标签编辑、诊断回映、保存加载。 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDiagnostic, type ModelDocument } from '@ode/contracts';
import { blockRegistry } from '../../../packages/blockspecs/src/index';
import { createEditorAdapter } from './adapter';
import { createApp, createAppServices, type AppServices } from './app';
import { createAppStore, emptyModelDocument, selectionStore } from './store';
import { parseProjectByFormat } from './projectFile';
import { canonicalize, serializeOdem } from './projectFormat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function baseDoc(): ModelDocument {
  const base = emptyModelDocument();
  return {
    ...base,
    id: 'mdl_sub_app',
    name: '集成模型',
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
        { id: 'z1', type: 'ZOH', params: { ts: 0.1 } },
        { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'src', port: 'y' }, to: { block: 'z1', port: 'u' } },
        { id: 'l2', from: { block: 'z1', port: 'y' }, to: { block: 'dst', port: 'u' } },
      ],
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    },
    view: {
      nodes: [
        { id: 'src', x: 40, y: 40 },
        { id: 'z1', x: 240, y: 40 },
        { id: 'dst', x: 440, y: 40 },
      ],
      edges: [],
    },
  };
}

async function mountApp(store = createAppStore(baseDoc())) {
  document.body.replaceChildren();
  selectionStore.getState().clear();
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  let application!: AppServices;
  await act(async () => {
    application = createApp(root, {
      store,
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
    store,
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
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function setSelectValue(target: HTMLSelectElement | null, value: string): Promise<void> {
  expect(target).toBeTruthy();
  const select = target as HTMLSelectElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function fireDblClick(target: Element | null | undefined): Promise<void> {
  expect(target).toBeTruthy();
  await act(async () => {
    target?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function setInputValue(target: HTMLInputElement | null, value: string): Promise<void> {
  expect(target).toBeTruthy();
  const input = target as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function select(app: AppServices, ids: string[], edgeIds: string[] = []): Promise<void> {
  await act(async () => {
    app.adapter.handleEvent({ type: 'select', ids, edgeIds });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  selectionStore.getState().clear();
  document.body.replaceChildren();
});

async function packZeta(app: AppServices): Promise<void> {
  await select(app, ['z1']);
  await act(async () => {
    expect(app.packSelection()).toBe(true);
  });
  expect(app.store.getDocument().semantic.blocks.some((b) => b.id === 'Subsystem-1')).toBe(true);
}

describe('子模块作用域地址栏（面包屑）', () => {
  it('根作用域渲染主模型面包屑与当前高亮；根作用域不显示子模块接口分组', async () => {
    const { q, qAll, dispose } = await mountApp();
    try {
      const bar = q('[data-testid="scope-address-bar"]');
      expect(bar).not.toBeNull();
      // 面包屑位于受控画布面板内、工具条上方
      const toolbar = q('[data-testid="canvas-toolbar"]');
      expect(toolbar).not.toBeNull();
      expect(bar!.compareDocumentPosition(toolbar!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const crumb0 = q('[data-testid="scope-crumb-0"]');
      expect(crumb0?.textContent).toBe('集成模型');
      expect(crumb0?.getAttribute('aria-current')).toBe('location');
      expect(crumb0?.classList.contains('is-current')).toBe(true);
      expect(q('[data-testid="scope-crumb-1"]')).toBeNull();
      expect(q('[data-testid="subsystem-interface-palette"]')).toBeNull();
      const createButton = q('[data-testid="pack-subsystem-button"]') as HTMLButtonElement;
      expect(createButton.textContent).toBe('创建子模块');
      expect(createButton.disabled).toBe(false);
      expect((q('[data-testid="enter-subsystem-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="unpack-subsystem-button"]') as HTMLButtonElement).disabled).toBe(true);
      // 根作用域块库含注册表全部普通块（不含子模块接口标签）
      expect(qAll('[data-testid="palette-item"]')).toHaveLength(blockRegistry.list().length);
    } finally {
      await dispose();
    }
  });
});

describe('打包为子模块与工具条入口', () => {
  it('选中普通块点击打包：父级出现 Subsystem 实例且端口由定义标签正确派生，单步撤销/重做', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await select(app, ['z1']);
      const packButton = q('[data-testid="pack-subsystem-button"]') as HTMLButtonElement;
      expect(packButton.disabled).toBe(false);
      await fireClick(packButton);

      const doc = app.store.getDocument();
      const sub = doc.semantic.blocks.find((b) => b.id === 'Subsystem-1');
      expect(sub).toMatchObject({ type: 'Subsystem', params: { definition: 'sub-1' } });
      const def = doc.semantic.subsystems?.['sub-1'];
      expect(def?.blocks.map((b) => b.type).sort()).toEqual(['Inport', 'Outport', 'ZOH']);
      expect(doc.view?.subsystems?.['sub-1']).toBeDefined();
      expect(doc.semantic.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort()).toEqual([
        'Subsystem-1.out1->dst.u',
        'src.y->Subsystem-1.in1',
      ]);
      // 画布节点端口来自定义标签
      const subNode = app.adapter.getCanvas().nodes.find((n) => n.id === 'Subsystem-1');
      expect(subNode?.ports).toEqual([
        { name: 'in1', direction: 'in', type: 'real' },
        { name: 'out1', direction: 'out', type: 'real' },
      ]);
      expect(selectionStore.getState().selectedIds).toEqual(['Subsystem-1']);
      expect((q('[data-testid="enter-subsystem-button"]') as HTMLButtonElement).disabled).toBe(false);
      expect((q('[data-testid="unpack-subsystem-button"]') as HTMLButtonElement).disabled).toBe(false);

      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument().semantic.blocks.map((b) => b.id).sort()).toEqual(['dst', 'src', 'z1']);
      expect(app.store.getDocument().semantic.subsystems).toBeUndefined();
      await fireClick(q('[data-testid="redo-button"]'));
      expect(app.store.getDocument().semantic.blocks.some((b) => b.id === 'Subsystem-1')).toBe(true);
    } finally {
      await dispose();
    }
  });

  it('解包按钮：还原内部块与连线、删除实例与定义，可撤销', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      const packed = structuredClone(app.store.getDocument());
      await select(app, ['Subsystem-1']);
      await fireClick(q('[data-testid="unpack-subsystem-button"]'));
      const doc = app.store.getDocument();
      expect(doc.semantic.blocks.map((b) => b.id).sort()).toEqual(['dst', 'src', 'z1']);
      expect(doc.semantic.subsystems?.['sub-1']).toBeUndefined();
      expect(doc.view?.subsystems?.['sub-1']).toBeUndefined();
      expect(doc.semantic.lines.map((l) => `${l.from.block}.${l.from.port}->${l.to.block}.${l.to.port}`).sort()).toEqual([
        'src.y->z1.u',
        'z1.y->dst.u',
      ]);
      expect(app.adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['dst', 'src', 'z1']);
      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument()).toEqual(packed);
    } finally {
      await dispose();
    }
  });

  it('未选中任何内容点击「创建子模块」：在空白位置创建空白子模块并可撤销', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      const button = q('[data-testid="pack-subsystem-button"]') as HTMLButtonElement;
      expect(button.textContent).toBe('创建子模块');
      expect(button.disabled).toBe(false);
      await fireClick(button);
      const doc = app.store.getDocument();
      expect(doc.semantic.subsystems?.['sub-1']).toEqual({ blocks: [], lines: [] });
      expect(doc.view?.subsystems?.['sub-1']?.nodes).toEqual([]);
      expect(doc.semantic.blocks.find((b) => b.id === 'Subsystem-1')).toMatchObject({
        type: 'Subsystem',
        params: { definition: 'sub-1' },
      });
      const node = app.adapter.getCanvas().nodes.find((n) => n.id === 'Subsystem-1');
      expect(node).toBeDefined();
      expect(node!.x).toBeGreaterThanOrEqual(0);
      expect(node!.y).toBeGreaterThanOrEqual(0);
      expect(selectionStore.getState().selectedIds).toEqual(['Subsystem-1']);
      expect(q('[data-testid="enter-subsystem-button"]')!.hasAttribute('disabled')).toBe(false);
      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument().semantic.subsystems).toBeUndefined();
      expect(app.store.getDocument().semantic.blocks.map((b) => b.id).sort()).toEqual([
        'dst',
        'src',
        'z1',
      ]);
    } finally {
      await dispose();
    }
  });

  it('打包后内部块保持画板绝对坐标，跨界连线另一侧端点位置不变', async () => {
    const { app, dispose } = await mountApp();
    const before = structuredClone(app.store.getDocument());
    const anchorAbs = (blockId: string, port: string): [number, number] => {
      const node = app.adapter.getCanvas().nodes.find((n) => n.id === blockId);
      const anchors = node!.data!.anchors as Record<string, { x: number; y: number }>;
      return [node!.x + anchors[port].x, node!.y + anchors[port].y];
    };
    const origZ1In = anchorAbs('z1', 'u');
    const origZ1Out = anchorAbs('z1', 'y');
    try {
      await select(app, ['z1']);
      await act(async () => {
        expect(app.packSelection()).toBe(true);
      });
      const doc = app.store.getDocument();
      expect(doc.view?.subsystems?.['sub-1']?.nodes?.find((n) => n.id === 'z1')).toMatchObject({
        x: before.view!.nodes!.find((n) => n.id === 'z1')!.x,
        y: before.view!.nodes!.find((n) => n.id === 'z1')!.y,
      });
      expect(anchorAbs('Subsystem-1', 'in1')).toEqual(origZ1In);
      expect(anchorAbs('Subsystem-1', 'out1')).toEqual(origZ1Out);

      await act(async () => {
        expect(app.enterSubsystem('Subsystem-1')).toBe(true);
      });
      expect(anchorAbs('z1', 'u')).toEqual(origZ1In);
      expect(anchorAbs('z1', 'y')).toEqual(origZ1Out);
    } finally {
      await dispose();
    }
  });
});

describe('进入子模块、面包屑切换与层级编辑', () => {
  it('进入后画布/检查器作用于当前定义；接口标签分组可添加标签；面包屑切回根清空选择与检查器', async () => {
    const { app, q, qAll, dispose } = await mountApp();
    try {
      await packZeta(app);
      await fireClick(q('[data-testid="enter-subsystem-button"]'));
      expect(app.getScopeStack()).toHaveLength(1);
      expect(app.getScopeStack()[0]).toMatchObject({ definitionId: 'sub-1', instanceId: 'Subsystem-1' });
      expect(q('[data-testid="scope-crumb-1"]')?.textContent).toBe('sub-1');
      expect(q('[data-testid="scope-crumb-1"]')?.getAttribute('aria-current')).toBe('location');
      expect(q('[data-testid="scope-crumb-0"]')?.getAttribute('aria-current')).toBeNull();
      expect(app.adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['Inport-1', 'Outport-1', 'z1']);
      // 子模块作用域出现“子模块接口”分组：输入标签/输出标签
      const group = q('[data-testid="subsystem-interface-palette"]');
      expect(group).not.toBeNull();
      expect(group?.textContent).toContain('子模块接口');
      expect(group?.textContent).toContain('输入标签');
      expect(group?.textContent).toContain('输出标签');
      expect(qAll('[data-testid="palette-interface-item"]')).toHaveLength(2);
      expect(qAll('[data-testid="palette-item"]')).toHaveLength(blockRegistry.list().length);

      // 单击不插入，双击添加输入标签：默认名称 in2（去重），写入定义与 view.subsystems
      const addInport = qAll('[data-testid="palette-interface-item"]').find(
        (el) => el.getAttribute('data-block-type') === 'Inport',
      );
      await fireClick(addInport);
      expect(app.store.getDocument().semantic.subsystems!['sub-1'].blocks.filter((b) => b.type === 'Inport')).toHaveLength(1);
      await fireDblClick(addInport);
      const docAfterAdd = app.store.getDocument();
      const def = docAfterAdd.semantic.subsystems!['sub-1'];
      expect(def.blocks.filter((b) => b.type === 'Inport').map((b) => b.params.name).sort()).toEqual(['in1', 'in2']);
      const added = def.blocks.find((b) => b.type === 'Inport' && b.params.name === 'in2')!;
      expect(docAfterAdd.view?.subsystems?.['sub-1']?.nodes?.some((n) => n.id === added.id)).toBe(true);
      expect(selectionStore.getState().selectedIds).toEqual([added.id]);
      expect(q('#root_name')).not.toBeNull();
      expect(q<HTMLInputElement>('#root_name')?.value).toBe('in2');

      // 根视图不包含内部节点
      expect(docAfterAdd.view?.nodes?.some((n) => n.id === added.id)).toBe(false);

      // 切回根：清空选择与检查器，画布回到根作用域
      await fireClick(q('[data-testid="scope-crumb-0"]'));
      expect(app.getScopeStack()).toHaveLength(0);
      expect(selectionStore.getState().selectedIds).toEqual([]);
      expect(q('[data-testid="inspector-host"]')?.getAttribute('data-empty')).toBe('true');
      expect(q('[data-testid="subsystem-interface-palette"]')).toBeNull();
      expect(app.adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['Subsystem-1', 'dst', 'src']);
      expect(q('[data-testid="scope-crumb-0"]')?.getAttribute('aria-current')).toBe('location');
      expect(q('[data-testid="scope-crumb-1"]')).toBeNull();

      // 点击任意一级可重新进入（切换到该层级）
      // 先重新进入以验证切层级清空选择
      await select(app, ['Subsystem-1']);
      await fireClick(q('[data-testid="scope-crumb-0"]'));
      await act(async () => {
        expect(app.enterSubsystem('Subsystem-1')).toBe(true);
      });
      expect(app.getScopeStack()).toHaveLength(1);
      expect(q('[data-testid="scope-crumb-1"]')).not.toBeNull();
    } finally {
      await dispose();
    }
  });

  it('接口标签改名同步父级连线；重名/空名提示并保持原状；删除标签同步父级连线，可撤销', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      // 先给实例设置显示名称，验证面包屑使用实例 label
      await select(app, ['Subsystem-1']);
      await setInputValue(q<HTMLInputElement>('[data-testid="block-label-input"]'), '内环模块');
      expect(app.store.getView()?.nodes?.find((n) => n.id === 'Subsystem-1')?.label).toBe('内环模块');
      await fireClick(q('[data-testid="enter-subsystem-button"]'));
      expect(q('[data-testid="scope-crumb-1"]')?.textContent).toBe('内环模块');

      const def = app.store.getDocument().semantic.subsystems!['sub-1'];
      const inLabel = def.blocks.find((b) => b.type === 'Inport')!;
      const outLabel = def.blocks.find((b) => b.type === 'Outport')!;
      await select(app, [inLabel.id]);
      const input = q<HTMLInputElement>('#root_name');
      expect(input).not.toBeNull();
      expect(input!.value).toBe('in1');
      // 端口名称位于「输入标签参数」表单内
      expect(q('[data-testid="param-panel"]')?.textContent).toContain('输入标签参数');
      expect(q('[data-testid="port-label-field"]')).toBeNull();

      // 合法改名：定义标签与父级连线端口原子更新
      await setInputValue(input, ' alpha ');
      let doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.find((b) => b.id === inLabel.id)?.params.name).toBe('alpha');
      expect(doc.semantic.lines.some((l) => l.to.block === 'Subsystem-1' && l.to.port === 'alpha')).toBe(true);
      expect(doc.semantic.lines.some((l) => l.to.block === 'Subsystem-1' && l.to.port === 'in1')).toBe(false);
      expect(q('[data-testid="canvas-notice"]')).toBeNull();

      // 重名（与输出标签 out1 冲突）：可读提示、保持原状
      const currentInput = q<HTMLInputElement>('#root_name')!;
      await setInputValue(currentInput, 'out1');
      doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.find((b) => b.id === inLabel.id)?.params.name).toBe('alpha');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('已存在');
      expect(currentInput.value).toBe('alpha');

      // 空名：提示并保持原状
      await setInputValue(currentInput, '   ');
      doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.find((b) => b.id === inLabel.id)?.params.name).toBe('alpha');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('不能为空');
      expect(currentInput.value).toBe('alpha');

      // 删除标签：同步删除父级引用该端口的连线
      await select(app, [inLabel.id]);
      const beforeDelete = structuredClone(app.store.getDocument());
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      });
      doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.some((b) => b.id === inLabel.id)).toBe(false);
      expect(doc.semantic.lines.some((l) => l.to.block === 'Subsystem-1' && l.to.port === 'alpha')).toBe(false);
      // 撤销恢复标签与父级连线
      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument()).toEqual(beforeDelete);
      expect(app.store.getDocument().semantic.lines.some((l) => l.to.block === 'Subsystem-1' && l.to.port === 'alpha')).toBe(true);
      void outLabel;
    } finally {
      await dispose();
    }
  });

  it('子模块内选择接口标签时打包按钮禁用；子模块内删除/复制/撤销作用于当前定义', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      await fireClick(q('[data-testid="enter-subsystem-button"]'));
      const inLabel = app.store.getDocument().semantic.subsystems!['sub-1'].blocks.find((b) => b.type === 'Inport')!;
      await select(app, [inLabel.id]);
      expect((q('[data-testid="pack-subsystem-button"]') as HTMLButtonElement).disabled).toBe(true);
      await act(async () => {
        expect(app.packSelection()).toBe(false);
      });
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('不能打包');

      // 选中内部普通块并删除：只影响定义
      await select(app, ['z1']);
      expect((q('[data-testid="pack-subsystem-button"]') as HTMLButtonElement).disabled).toBe(false);
      await fireClick(q('[data-testid="delete-selected-button"]'));
      let doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.some((b) => b.id === 'z1')).toBe(false);
      expect(doc.semantic.blocks.some((b) => b.id === 'z1')).toBe(false);
      expect(doc.semantic.blocks.some((b) => b.id === 'Subsystem-1')).toBe(true);
      await fireClick(q('[data-testid="undo-button"]'));
      doc = app.store.getDocument();
      expect(doc.semantic.subsystems!['sub-1'].blocks.some((b) => b.id === 'z1')).toBe(true);
    } finally {
      await dispose();
    }
  });
});

describe('双击进入与诊断回映源作用域', () => {
  it('enter-subsystem 事件（双击折出）进入子模块，非 Subsystem 忽略', async () => {
    const { app, dispose } = await mountApp();
    try {
      await packZeta(app);
      await act(async () => {
        app.adapter.handleEvent({ type: 'enter-subsystem', id: 'src' });
      });
      expect(app.getScopeStack()).toHaveLength(0);
      await act(async () => {
        app.adapter.handleEvent({ type: 'enter-subsystem', id: 'Subsystem-1' });
      });
      expect(app.getScopeStack()).toHaveLength(1);
      expect(app.getScopeStack()[0]).toMatchObject({ definitionId: 'sub-1', instanceId: 'Subsystem-1' });
    } finally {
      await dispose();
    }
  });

  it('建模子页往返保持画布作用域，且双击进入子模块事件在切页后仍有效', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      await act(async () => {
        app.route.set('local-params');
      });
      expect(q('[data-testid="page-local-params"]')).not.toBeNull();
      await act(async () => {
        app.route.set('model');
      });
      // 画布重新挂载后不得回退到根作用域，面包屑与适配器作用域保持一致
      expect(app.getScopeStack()).toHaveLength(0);
      expect(app.adapter.getScope?.()).toBeUndefined();
      expect(q('[data-testid="scope-crumb-0"]')?.getAttribute('aria-current')).toBe('location');

      // 切页返回后，双击折出的 enter-subsystem 仍能订阅并生效
      await act(async () => {
        app.adapter.handleEvent({ type: 'enter-subsystem', id: 'Subsystem-1' });
      });
      expect(app.getScopeStack()).toMatchObject([
        { definitionId: 'sub-1', instanceId: 'Subsystem-1' },
      ]);
      expect(app.adapter.getScope?.()).toBe('sub-1');
      expect(q('[data-testid="scope-crumb-1"]')?.getAttribute('aria-current')).toBe('location');

      // 在子模块作用域内再次往返局部参数页，作用域保持不变
      await act(async () => {
        app.route.set('local-params');
      });
      await act(async () => {
        app.route.set('model');
      });
      expect(app.adapter.getScope?.()).toBe('sub-1');
      expect(app.getScopeStack()).toHaveLength(1);
      expect(app.adapter.getCanvas().nodes.some((n) => n.id === 'z1')).toBe(true);
    } finally {
      await dispose();
    }
  });

  it('点击诊断自动切换面包屑到对应子模块并聚焦/选中内部块；根块诊断留在根', async () => {
    const { app, q, qAll, dispose } = await mountApp();
    try {
      await packZeta(app);
      // 当前在根作用域
      const innerDiag = makeDiagnostic(
        'E_PARAM',
        '内部采样周期非法',
        '/semantic/subsystems/sub-1/blocks/2/params/ts',
        { origin: { blockId: 'z1', port: 'u' } },
      );
      await act(async () => {
        app.modelUi.setState({ compile: 'failed', diagnostics: [innerDiag], activeDiagnostic: undefined });
      });
      // 诊断列表在仿真操作页：切到运行页点击后应自动回到建模页并定位
      await act(async () => {
        app.route.set('run');
      });
      expect(qAll('[data-testid="model-diagnostic-item"]')).toHaveLength(1);
      await fireClick(q('[data-testid="model-diagnostic-item"]'));
      expect(app.route.get()).toBe('model');
      expect(app.getScopeStack()).toHaveLength(1);
      expect(app.getScopeStack()[0]).toMatchObject({ definitionId: 'sub-1', instanceId: 'Subsystem-1' });
      expect(q('[data-testid="scope-crumb-1"]')).not.toBeNull();
      expect(q('[data-testid="scope-crumb-1"]')?.getAttribute('aria-current')).toBe('location');
      expect(app.modelUi.getState().activeDiagnostic).toEqual(innerDiag);
      expect(selectionStore.getState().selectedIds).toEqual(['z1']);
      expect(app.adapter.getFocus().id).toBe('z1');
      expect(app.adapter.getCanvas().nodes.some((n) => n.id === 'z1')).toBe(true);

      // 根作用域实例本身的诊断：切回根并聚焦实例
      const rootDiag = makeDiagnostic(
        'E_SUBSYSTEM',
        '子模块配置问题',
        '/semantic/subsystems/sub-1',
        { origin: { blockId: 'Subsystem-1' } },
      );
      await act(async () => {
        app.modelUi.setState({ compile: 'failed', diagnostics: [rootDiag], activeDiagnostic: undefined });
      });
      await act(async () => {
        app.route.set('run');
      });
      await fireClick(q('[data-testid="model-diagnostic-item"]'));
      expect(app.route.get()).toBe('model');
      expect(app.getScopeStack()).toHaveLength(0);
      expect(selectionStore.getState().selectedIds).toEqual(['Subsystem-1']);
      expect(app.adapter.getFocus().id).toBe('Subsystem-1');
    } finally {
      await dispose();
    }
  });
});

describe('复制子模块与保存加载', () => {
  it('复制子模块生成独立定义与实例；撤销恢复', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      await select(app, ['Subsystem-1']);
      await fireClick(q('[data-testid="duplicate-button"]'));
      const doc = app.store.getDocument();
      expect(doc.semantic.blocks.filter((b) => b.type === 'Subsystem').map((b) => b.id).sort()).toEqual([
        'Subsystem-1', 'Subsystem-2',
      ]);
      expect(Object.keys(doc.semantic.subsystems ?? {}).sort()).toEqual(['sub-1', 'sub-2']);
      expect(Object.keys(doc.view?.subsystems ?? {}).sort()).toEqual(['sub-1', 'sub-2']);
      const originalDef = doc.semantic.subsystems!['sub-1'];
      const cloneDef = doc.semantic.subsystems!['sub-2'];
      const originalIds = new Set(originalDef.blocks.map((b) => b.id));
      for (const block of cloneDef.blocks) {
        expect(originalIds.has(block.id)).toBe(false);
      }
      expect(cloneDef.blocks.find((b) => b.type === 'ZOH')?.id).toBe('Subsystem-2/z1');
      expect(selectionStore.getState().selectedIds).toEqual(['Subsystem-2']);
      // 修改复制品定义不影响原定义
      await act(async () => {
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          scope: 'sub-2',
          payload: { blockId: 'Subsystem-2/z1', params: { ts: 0.5 } },
        });
      });
      expect(app.store.getDocument().semantic.subsystems!['sub-1'].blocks.find((b) => b.type === 'ZOH')?.params.ts).toBe(0.1);
      await fireClick(q('[data-testid="undo-button"]'));
      await fireClick(q('[data-testid="undo-button"]'));
      expect(app.store.getDocument().semantic.subsystems?.['sub-2']).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it('保存往返保留全部层级定义/视图/连线；加载工程后回到主模型作用域', async () => {
    const { app, q, dispose } = await mountApp();
    const captured: { blob?: Blob } = {};
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: (blob: Blob) => {
        captured.blob = blob;
        return 'blob:sub-test';
      },
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined });
    const clickSpy = vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => undefined);
    try {
      await packZeta(app);
      await fireClick(q('[data-testid="enter-subsystem-button"]'));
      expect(app.getScopeStack()).toHaveLength(1);
      // 保存完整文档
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(captured.blob).toBeInstanceOf(Blob);
      const text = await captured.blob!.text();
      expect(text).toContain('"subsystems"');
      expect(text).toContain('"sub-1"');
      const parsed = parseProjectByFormat(text);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(canonicalize(parsed.document)).toEqual(canonicalize(app.store.getDocument()));
      expect(serializeOdem(parsed.document)).toBe(text);

      // 在子模块作用域加载同一工程：回到主模型，保留层级
      const loadedDoc = parsed.document;
      await act(async () => {
        app.loadProject(loadedDoc);
      });
      expect(app.getScopeStack()).toHaveLength(0);
      expect(q('[data-testid="scope-crumb-0"]')?.getAttribute('aria-current')).toBe('location');
      expect(q('[data-testid="scope-crumb-1"]')).toBeNull();
      const afterLoad = app.store.getDocument();
      expect(afterLoad.semantic.subsystems?.['sub-1']?.blocks.some((b) => b.id === 'z1')).toBe(true);
      expect(afterLoad.view?.subsystems?.['sub-1']).toBeDefined();
      expect(afterLoad.semantic.blocks.some((b) => b.id === 'Subsystem-1')).toBe(true);
      expect(afterLoad.semantic.lines).toHaveLength(2);
      expect(app.adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['Subsystem-1', 'dst', 'src']);
      expect(selectionStore.getState().selectedIds).toEqual([]);
    } finally {
      clickSpy.mockRestore();
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      Reflect.deleteProperty(URL, 'revokeObjectURL');
      await dispose();
    }
  });

  it('作用域定义不存在（外部替换文档/撤销）时安全回退根作用域', async () => {
    const store = createAppStore(baseDoc());
    const services = createAppServices(
      { store, adapter: createEditorAdapter(), url: 'ws://127.0.0.1/ws' },
      document,
    );
    services.adapter.mount({}, store, services.registry);
    try {
      await act(async () => {
        selectionStore.getState().setSelection(['z1']);
        services.packSelection();
      });
      await act(async () => {
        expect(services.enterSubsystem('Subsystem-1')).toBe(true);
      });
      expect(services.getScopeStack()).toHaveLength(1);
      // 删除当前实例（含定义）→ 作用域自动回退根
      await act(async () => {
        store.dispatch({ kind: 'remove-block', target: 'both', payload: { id: 'Subsystem-1' } });
      });
      expect(services.getScopeStack()).toHaveLength(0);
      expect(services.adapter.getScope?.()).toBeUndefined();
      // 删除实例同时级联删除其定义（内部块随定义移除）
      expect(services.adapter.getCanvas().nodes.map((n) => n.id).sort()).toEqual(['dst', 'src']);
      await act(async () => {
        store.undo();
      });
      expect(services.adapter.getCanvas().nodes.some((n) => n.id === 'Subsystem-1')).toBe(true);
    } finally {
      services.dispose();
      selectionStore.getState().clear();
    }
  });
});

describe('模块设置精简（检查器）', () => {
  it('Inport 可设置 dtype（仅浮点/整型 default），Outport 无 dtype，Subsystem 定义在独立检查器区编辑', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      // Subsystem 实例：definition 不作为 rjsf 表单项，定义 ID 在独立检查器区编辑
      await select(app, ['Subsystem-1']);
      expect(q('[data-testid="subsystem-definition"]')?.textContent).toContain('sub-1');
      expect(q('#root_definition')).toBeNull();

      await fireClick(q('[data-testid="enter-subsystem-button"]'));
      const def = app.store.getDocument().semantic.subsystems!['sub-1'];
      const inLabel = def.blocks.find((b) => b.type === 'Inport')!;
      const outLabel = def.blocks.find((b) => b.type === 'Outport')!;

      await select(app, [inLabel.id]);
      expect(q<HTMLInputElement>('#root_name')?.value).toBe('in1');
      const dtypeSelect = q<HTMLSelectElement>('#root_dtype');
      expect(dtypeSelect).not.toBeNull();
      const dtypeLabels = Array.from(dtypeSelect!.options).map((option) => option.textContent ?? '');
      for (const label of [
        'bool', 'int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32', 'float32', 'float64',
        '浮点 default', '整型 default',
      ]) {
        expect(dtypeLabels).toContain(label);
      }
      const floatDefaultOption = Array.from(dtypeSelect!.options).find(
        (option) => option.textContent === '浮点 default',
      );
      const intDefaultOption = Array.from(dtypeSelect!.options).find(
        (option) => option.textContent === '整型 default',
      );
      expect(floatDefaultOption).toBeDefined();
      expect(intDefaultOption).toBeDefined();
      expect(dtypeSelect!.value).toBe(floatDefaultOption!.value);
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      await act(async () => {
        setter?.call(dtypeSelect, intDefaultOption!.value);
        dtypeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(
        app.store.getDocument().semantic.subsystems!['sub-1'].blocks.find((b) => b.id === inLabel.id)?.params.dtype,
      ).toBe('defaultInt');

      await select(app, [outLabel.id]);
      expect(q('#root_dtype')).toBeNull();
      expect(q('select#root_order')).not.toBeNull();
      expect(q('#root_name')).not.toBeNull();
      expect(q('[data-testid="param-panel"]')?.textContent).toContain('输出标签参数');
      expect(q<HTMLInputElement>('#root_name')?.value).toBe('out1');
    } finally {
      await dispose();
    }
  });

  it('无可用参数时隐藏检查器参数框（无外部参数的子模块）；Compute 显示 language 下拉与 body 编辑器', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await select(app, ['src']);
      expect(q('[data-testid="param-panel"]')?.hidden).toBe(false);
      const languageSelect = q<HTMLSelectElement>('#root_language');
      expect(languageSelect).not.toBeNull();
      expect(Array.from(languageSelect!.options).map((option) => option.textContent)).toEqual([
        'python-subset',
        'odepy',
        'matlab-subset',
      ]);
      expect(q('[data-testid="body-editor"]')).not.toBeNull();

      await packZeta(app);
      await select(app, ['Subsystem-1']);
      expect(q('[data-testid="param-panel"]')?.hidden).toBe(true);
      expect(q('[data-testid="subsystem-definition"]')?.textContent).toContain('sub-1');

      await act(async () => {
        expect(app.enterSubsystem('Subsystem-1')).toBe(true);
      });
      const outLabel = app.store.getDocument().semantic.subsystems!['sub-1'].blocks.find(
        (b) => b.type === 'Outport',
      )!;
      await select(app, [outLabel.id]);
      expect(q('[data-testid="param-panel"]')?.hidden).toBe(false);
      expect(q('select#root_order')).not.toBeNull();
      expect(q('#root_name')).not.toBeNull();

      // Inport 同时保留 dtype 与 order
      const inLabel = app.store.getDocument().semantic.subsystems!['sub-1'].blocks.find(
        (b) => b.type === 'Inport',
      )!;
      await select(app, [inLabel.id]);
      expect(q('[data-testid="param-panel"]')?.hidden).toBe(false);
      expect(q('#root_dtype')).not.toBeNull();
      expect(q('select#root_order')).not.toBeNull();
    } finally {
      await dispose();
    }
  });

  it('「端口排序」为下拉菜单；修改位次按插入式顺移同向端口，一步撤销恢复', async () => {
    const doc = baseDoc();
    doc.semantic.subsystems = {
      dOrder: {
        blocks: [
          ...[1, 2, 3, 4, 5].map((n) => ({
            id: `i${n}`,
            type: 'Inport' as const,
            params: { name: `in${n}`, order: n },
          })),
          { id: 'o1', type: 'Outport', params: { name: 'out1', order: 1 } },
          { id: 'o2', type: 'Outport', params: { name: 'out2', order: 2 } },
        ],
        lines: [],
      },
    };
    doc.semantic.blocks.push({ id: 'sub', type: 'Subsystem', params: { definition: 'dOrder' } });
    doc.view?.nodes?.push({ id: 'sub', x: 240, y: 200 });
    const { app, q, dispose } = await mountApp(createAppStore(doc));
    try {
      const portsOfSub = () =>
        app.adapter.getCanvas().nodes.find((n) => n.id === 'sub')!.ports.map((p) => p.name);
      expect(portsOfSub()).toEqual(['in1', 'in2', 'in3', 'in4', 'in5', 'out1', 'out2']);

      await act(async () => {
        expect(app.enterSubsystem('sub')).toBe(true);
      });
      await select(app, ['i4']);
      const orderSelect = q<HTMLSelectElement>('#root_order');
      expect(orderSelect?.tagName).toBe('SELECT');
      expect(Array.from(orderSelect!.options).map((o) => o.value)).toEqual(['1', '2', '3', '4', '5']);
      expect(orderSelect!.value).toBe('4');

      // 原第 4 位改到第 2 位：原编号顺序 1,4,2,3,5
      await setSelectValue(orderSelect, '2');
      expect(
        app.store.getDocument().semantic.subsystems!.dOrder.blocks
          .filter((b) => b.type === 'Inport')
          .sort((a, b) => Number(a.params.order) - Number(b.params.order))
          .map((b) => b.params.name),
      ).toEqual(['in1', 'in4', 'in2', 'in3', 'in5']);
      await fireClick(q('[data-testid="scope-crumb-0"]'));
      expect(portsOfSub()).toEqual(['in1', 'in4', 'in2', 'in3', 'in5', 'out1', 'out2']);
      const anchors = (app.adapter.getCanvas().nodes.find((n) => n.id === 'sub')?.data
        ?.anchors ?? {}) as Record<string, { y: number }>;
      expect(anchors.in4.y).toBeLessThan(anchors.in2.y);

      // 一步撤销恢复整次重排
      await act(async () => {
        app.store.undo();
      });
      expect(portsOfSub()).toEqual(['in1', 'in2', 'in3', 'in4', 'in5', 'out1', 'out2']);
    } finally {
      await dispose();
    }
  });

  it('新增接口标签总是排在同向端口最后，下拉选项随端口数量更新', async () => {
    const doc = baseDoc();
    doc.semantic.subsystems = {
      dOrder: {
        blocks: [
          { id: 'i1', type: 'Inport', params: { name: 'inA', order: 1 } },
          { id: 'i2', type: 'Inport', params: { name: 'inB', order: 2 } },
          { id: 'o1', type: 'Outport', params: { name: 'outA', order: 1 } },
        ],
        lines: [],
      },
    };
    doc.semantic.blocks.push({ id: 'sub', type: 'Subsystem', params: { definition: 'dOrder' } });
    doc.view?.nodes?.push({ id: 'sub', x: 240, y: 200 });
    const { app, q, qAll, dispose } = await mountApp(createAppStore(doc));
    try {
      await act(async () => {
        expect(app.enterSubsystem('sub')).toBe(true);
      });
      const addInport = qAll('[data-testid="palette-interface-item"]').find(
        (el) => el.getAttribute('data-block-type') === 'Inport',
      );
      await fireDblClick(addInport);
      const def = app.store.getDocument().semantic.subsystems!.dOrder;
      const added = def.blocks.find(
        (b) => b.type === 'Inport' && !['i1', 'i2'].includes(b.id),
      )!;
      expect(added.params.order).toBe(3);
      expect(Array.from(q<HTMLSelectElement>('#root_order')!.options).map((o) => o.value)).toEqual([
        '1', '2', '3',
      ]);
      expect(q<HTMLSelectElement>('#root_order')!.value).toBe('3');
      await fireClick(q('[data-testid="scope-crumb-0"]'));
      expect(
        app.adapter.getCanvas().nodes.find((n) => n.id === 'sub')!.ports.map((p) => p.name).slice(0, 3),
      ).toEqual(['inA', 'inB', String(added.params.name)]);
    } finally {
      await dispose();
    }
  });

  it('Observer 参数面板保留观测名称/分组，同时显示通用「显示名称」', async () => {
    const base = baseDoc();
    base.semantic.blocks.push({ id: 'obs', type: 'Observer', params: { name: 'out', group: '状态' } });
    base.semantic.lines.push({ id: 'l9', from: { block: 'z1', port: 'y' }, to: { block: 'obs', port: 'u' } });
    base.view?.nodes?.push({ id: 'obs', x: 640, y: 40 });
    const { app, q, dispose } = await mountApp(createAppStore(base));
    try {
      await select(app, ['obs']);
      expect(q('#root_name')).not.toBeNull();
      expect(q('#root_group')).not.toBeNull();
      const labelInput = q<HTMLInputElement>('[data-testid="block-label-input"]');
      expect(labelInput).not.toBeNull();
      await setInputValue(labelInput, '角度波形');
      expect(app.store.getView()?.nodes?.find((n) => n.id === 'obs')?.label).toBe('角度波形');
    } finally {
      await dispose();
    }
  });

  it('Subsystem 检查器「使能端口」默认禁止；勾选后出现状态下拉并置顶画布使能输入，随撤销回显', async () => {
    const { app, q, dispose } = await mountApp();
    try {
      await packZeta(app);
      await select(app, ['Subsystem-1']);
      const appearance = q('[data-testid="block-appearance"]') as HTMLDetailsElement | null;
      expect(appearance).not.toBeNull();
      expect(appearance!.open).toBe(false);
      expect(q('[data-testid="inspector"]')?.lastElementChild).toBe(appearance);
      expect(q('[data-testid="subsystem-definition"]')).not.toBeNull();
      expect(q('[data-testid="subsystem-enable-config"]')).not.toBeNull();
      const checkbox = q<HTMLInputElement>('[data-testid="subsystem-enable-checkbox"]');
      const states = q<HTMLSelectElement>('[data-testid="subsystem-enable-states"]');
      expect(checkbox).not.toBeNull();
      expect(states).not.toBeNull();
      expect(checkbox!.checked).toBe(false);
      expect(q<HTMLElement>('[data-testid="subsystem-enable-config"]')?.hidden).toBe(true);
      expect('enable' in app.store.getDocument().semantic.subsystems!['sub-1']).toBe(false);

      // 勾选：默认 hold，画布 en 置顶于所有输入
      await fireClick(checkbox);
      expect(app.store.getDocument().semantic.subsystems!['sub-1'].enable).toEqual({
        statesWhenEnabling: 'hold',
      });
      expect(checkbox!.checked).toBe(true);
      expect(q<HTMLElement>('[data-testid="subsystem-enable-config"]')?.hidden).toBe(false);
      expect(states!.value).toBe('hold');
      expect(app.adapter.getCanvas().nodes.find((n) => n.id === 'Subsystem-1')!.ports[0]).toMatchObject({
        name: 'en', direction: 'in', type: 'boolean', role: 'enable',
      });

      // 子配置改为 reset，再撤销/重做回显
      await setSelectValue(states, 'reset');
      expect(app.store.getDocument().semantic.subsystems!['sub-1'].enable?.statesWhenEnabling).toBe('reset');
      await act(async () => { app.store.undo(); });
      expect(states!.value).toBe('hold');
      expect(app.store.getDocument().semantic.subsystems!['sub-1'].enable?.statesWhenEnabling).toBe('hold');
      await act(async () => { app.store.redo(); });
      expect(states!.value).toBe('reset');

      // 取消勾选删除 enable 字段，回显同步
      await fireClick(checkbox);
      expect('enable' in app.store.getDocument().semantic.subsystems!['sub-1']).toBe(false);
      expect(checkbox!.checked).toBe(false);
      expect(q<HTMLElement>('[data-testid="subsystem-enable-config"]')?.hidden).toBe(true);
      expect(app.adapter.getCanvas().nodes.find((n) => n.id === 'Subsystem-1')!.ports[0]?.name).toBe('in1');
    } finally {
      await dispose();
    }
  });
});

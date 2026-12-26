// @vitest-environment jsdom
/** T27 装配层自测：静态纪律断言 + 单页装配与接线。 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDiagnostic, type Command, type DiagnosticOrigin, type ModelDocument } from '@ode/contracts';
import { blockRegistry, validateBlockParams } from '../../../packages/blockspecs/src/index';
import {
  buildCanvasModel,
  createEditorAdapter,
  foldEvent,
  isCanvasMoveFeasible,
  isRoutingFeasible,
  planAutoAdjust,
  DEFAULT_NODE_HEIGHT,
  GRID_SIZE,
  type EditorAdapterHandle,
} from './adapter';
import { createAppStore, emptyModelDocument, selectionStore } from './store';
import { createApp, createAppServices, type AppServices } from './app';
import { parseProjectByFormat, serializeProject } from './projectFile';
import { canonicalize, serializeOdem } from './projectFormat';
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

/** 含三个 Observer 探针的语义文档：结果页波形树 / 多面板用例共用 */
function observerDocument(): ModelDocument {
  const base = emptyModelDocument();
  return {
    ...base,
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'obs_theta', type: 'Observer', params: { name: 'theta', group: '状态' } },
        { id: 'obs_omega', type: 'Observer', params: { name: 'omega', group: '状态' } },
        { id: 'obs_sin', type: 'Observer', params: { name: 'sin(theta)', group: '中间量' } },
      ],
      lines: [
        { id: 'L4', from: { block: 'i_theta', port: 'x' }, to: { block: 'obs_theta', port: 'u' } },
        { id: 'L5', from: { block: 'i_omega', port: 'x' }, to: { block: 'obs_omega', port: 'u' } },
        { id: 'L6', from: { block: 'sin_th', port: 'y' }, to: { block: 'obs_sin', port: 'u' } },
      ],
    },
  };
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

  it('createApp 装配出五个独立页面：建模 / 模型库 / 仿真操作 / 结果展示 / 代码生成', async () => {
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
      expect(root.querySelectorAll('[data-testid^="nav-"]')).toHaveLength(5);
      expect(q('[data-testid="nav-library"]')?.textContent).toBe('模型库');
      expect(q('[data-testid="nav-results"]')?.textContent).toBe('仿真结果');

      // 建模页：块库 / 画布 / 检查器，且不混入另外两页的面板
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(q('[data-testid="editor-canvas"]')).not.toBeNull();
      expect(q('[data-testid="inspector-host"]')).not.toBeNull();
      expect(q('[data-testid="canvas-hint"]')).toBeNull();
      expect(root.querySelectorAll('[data-testid="palette-item"]')).toHaveLength(
        blockRegistry.list().length,
      );
      expect(q('[data-testid="run-controls"]')).toBeNull();
      expect(q('[data-testid="scope-host"]')).toBeNull();
      expect(app.adapter.isMounted()).toBe(true);

      // 仿真操作页：运行控制 / 编译与诊断 / 配置摘要
      await act(async () => { app.route.set('run'); });
      expect(q('[data-testid="page-run"]')).not.toBeNull();
      expect(q('[data-testid="controls-host"] [data-testid="run-controls"]')).not.toBeNull();
      expect(q('[data-testid="compile-panel"] [data-testid="compile-model-button"]')).not.toBeNull();
      expect(q('[data-testid="compile-status"]')?.textContent).toBe('待编译');
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 0');
      expect(q('[data-testid="model-diagnostics"]')).not.toBeNull();
      expect(q('[data-testid="model-diagnostic-list"]')?.textContent).toContain('暂无诊断');
      expect(q('[data-testid="model-summary"]')).not.toBeNull();
      expect(q('[data-testid="page-model"]')).toBeNull();
      expect(q('[data-testid="editor-canvas"]')).toBeNull();

      // 结果展示页：左侧波形选择树 / 右侧示波器（不再包含节点组件预览）
      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="page-results"]')).not.toBeNull();
      expect(q('[data-testid="scope-host"]')).not.toBeNull();
      expect(q('[data-testid="scope-tree"]')).not.toBeNull();
      expect(q('[data-testid="node-preview"]')).toBeNull();
      expect(q('[data-testid="page-results"]')?.textContent ?? '').not.toContain('节点组件预览');
      expect(q('[data-testid="run-controls"]')).toBeNull();

      // 代码生成页：设置 / 执行与预览 / 报告与诊断
      await act(async () => { app.route.set('codegen'); });
      expect(q('[data-testid="page-codegen"]')).not.toBeNull();
      expect(q('[data-testid="codegen-settings"]')).not.toBeNull();
      expect(q('[data-testid="codegen-generate-button"]')).not.toBeNull();
      expect(q('[data-testid="nav-codegen"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="page-results"]')).toBeNull();
      expect(q('[data-testid="editor-canvas"]')).toBeNull();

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

  it('结果展示页波形树：分组折叠展开，多选框三态联动选择', async () => {
    const { app, q, qAll, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
    try {
      await act(async () => { app.route.set('results'); });
      const activeCurveIds = (): string[] =>
        app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId);
      const rootBox = q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]');
      const groupState = q<HTMLInputElement>('[data-testid="scope-group-toggle-状态"]');
      const groupMiddle = q<HTMLInputElement>('[data-testid="scope-group-toggle-中间量"]');
      const thetaBox = q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_theta"]');
      const sinBox = q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_sin"]');
      expect(rootBox && groupState && groupMiddle && thetaBox && sinBox).toBeTruthy();
      expect(qAll('.scope-tree-group')).toHaveLength(2);
      // 首次绑定时 enabled 探针全部进入当前（首个）绘图面板
      expect(activeCurveIds()).toEqual(['obs_theta', 'obs_omega', 'obs_sin']);
      expect(rootBox!.checked).toBe(true);
      expect(rootBox!.indeterminate).toBe(false);

      // 取消分组「状态」：组内两条关闭，组外 sin 保持；根节点变半选
      await fireClick(groupState);
      expect(activeCurveIds()).toEqual(['obs_sin']);
      expect(q<HTMLInputElement>('[data-testid="scope-group-toggle-状态"]')!.checked).toBe(false);
      expect(q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]')!.indeterminate).toBe(true);

      // 逐条取消最后一条：根节点变为未选
      await fireClick(sinBox);
      expect(activeCurveIds()).toEqual([]);
      expect(q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]')!.checked).toBe(false);
      expect(q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]')!.indeterminate).toBe(false);

      // 根节点全选：所有波形恢复选中（顺序按目录顺序）
      await fireClick(q('[data-testid="scope-tree-root-checkbox"]'));
      expect(activeCurveIds()).toEqual(['obs_theta', 'obs_omega', 'obs_sin']);
      expect(q<HTMLInputElement>('[data-testid="scope-group-toggle-状态"]')!.checked).toBe(true);

      // 分组折叠/展开：折叠后叶子隐藏且选择不变
      await fireClick(q('[data-testid="scope-tree-group-caret-状态"]'));
      expect(q('[data-testid="scope-tree-signal-obs_theta"]')).toBeNull();
      expect(q('[data-testid="scope-tree-signal-obs_sin"]')).not.toBeNull();
      expect(activeCurveIds()).toEqual(['obs_theta', 'obs_omega', 'obs_sin']);
      await fireClick(q('[data-testid="scope-tree-group-caret-状态"]'));
      expect(q('[data-testid="scope-tree-signal-obs_theta"]')).not.toBeNull();

      // 根节点折叠：隐藏全部子分组
      await fireClick(q('[data-testid="scope-tree-root-caret"]'));
      expect(qAll('.scope-tree-group')).toHaveLength(0);
      await fireClick(q('[data-testid="scope-tree-root-caret"]'));
      expect(qAll('.scope-tree-group')).toHaveLength(2);
    } finally {
      // 复位 hash 路由，避免影响后续默认挂载到建模页的用例
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('结果展示页波形树：向量/矩阵增加元素层，可单选元素或一键全画', async () => {
    const base = emptyModelDocument();
    const documentWithVectors: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'obs_scalar', type: 'Observer', params: { name: 'theta', group: '标量' } },
          { id: 'obs_vec', type: 'Observer', params: { name: 'ring_a', group: '向量' } },
          { id: 'obs_mat', type: 'Observer', params: { name: 'mat_a', group: '矩阵' } },
        ],
        lines: [
          { id: 'L1', from: { block: 'i_theta', port: 'x' }, to: { block: 'obs_scalar', port: 'u' } },
          {
            id: 'L2',
            from: { block: 'ud_ring', port: 'y' },
            to: { block: 'obs_vec', port: 'u' },
            shape: 'vec[3]',
          },
          {
            id: 'L3',
            from: { block: 'ud_mat', port: 'y' },
            to: { block: 'obs_mat', port: 'u' },
            shape: 'mat[2,2]',
          },
        ],
      },
    };
    const { app, q, qAll, dispose } = await mountApp({
      store: createAppStore(documentWithVectors),
    });
    try {
      await act(async () => { app.route.set('results'); });
      const activeCurveIds = (): string[] =>
        app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId);
      const expectedAll = [
        'obs_scalar',
        'obs_vec[0]', 'obs_vec[1]', 'obs_vec[2]',
        'obs_mat[0]', 'obs_mat[1]', 'obs_mat[2]', 'obs_mat[3]',
      ];
      const expectedWithoutVec = ['obs_scalar', 'obs_mat[0]', 'obs_mat[1]', 'obs_mat[2]', 'obs_mat[3]'];
      expect(activeCurveIds()).toEqual(expectedAll);
      expect(q('[data-testid="scope-tree-signal-obs_vec"]')?.getAttribute('data-vector-size')).toBe('3');
      expect(q('[data-testid="scope-tree-signal-obs_mat"]')?.getAttribute('data-vector-size')).toBe('4');
      expect(q('[data-testid="scope-tree-signal-obs_scalar"]')?.getAttribute('data-vector-size')).toBeNull();
      expect(qAll('[data-testid^="scope-element-toggle-obs_vec-"]')).toHaveLength(3);
      expect(qAll('[data-testid^="scope-element-toggle-obs_mat-"]')).toHaveLength(4);
      expect(qAll('[data-testid^="scope-element-toggle-obs_scalar-"]')).toHaveLength(0);
      expect(q('[data-testid="scope-tree-root"]')?.textContent).toContain('8/8');
      expect(q('[data-testid="curve-style-obs_vec[1]"]')?.textContent).toContain('ring_a[1]');

      // 父节点复选框：一键取消/恢复该向量的全部元素
      await fireClick(q('[data-testid="scope-signal-toggle-obs_vec"]'));
      expect(activeCurveIds()).toEqual(expectedWithoutVec);
      expect(q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_vec"]')!.checked).toBe(false);
      expect(q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]')!.indeterminate).toBe(true);

      // 单选元素 [1]：父节点半选，只绘出该元素
      await fireClick(q('[data-testid="scope-element-toggle-obs_vec-1"]'));
      expect(activeCurveIds()).toEqual([...expectedWithoutVec, 'obs_vec[1]']);
      expect(q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_vec"]')!.indeterminate).toBe(true);
      expect(q('[data-testid="scope-tree-signal-obs_vec"]')?.textContent).toContain('1/3');

      // 再次勾选父节点：全部元素绘出
      await fireClick(q('[data-testid="scope-signal-toggle-obs_vec"]'));
      expect(new Set(activeCurveIds())).toEqual(new Set(expectedAll));
      expect(activeCurveIds()).toHaveLength(expectedAll.length);

      // 元素层折叠/展开：选择不变
      const curvesBeforeCollapse = activeCurveIds();
      await fireClick(q('[data-testid="scope-tree-signal-caret-obs_vec"]'));
      expect(q('[data-testid="scope-tree-element-obs_vec-0"]')).toBeNull();
      expect(activeCurveIds()).toEqual(curvesBeforeCollapse);
      await fireClick(q('[data-testid="scope-tree-signal-caret-obs_vec"]'));
      expect(q('[data-testid="scope-tree-element-obs_vec-0"]')).not.toBeNull();
      expect(activeCurveIds()).toEqual(curvesBeforeCollapse);

      // 内核展平的 name[k] 帧信号逐元素落入对应曲线，无丢弃
      await act(async () => {
        app.scope.onFrame({
          kind: 'frame', seq: 0, t0: 0, t1: 0.1, state: 'running',
          signals: [
            { id: 'obs_scalar', t: [0.1], min: [1], max: [1] },
            { id: 'obs_vec[0]', t: [0.1], min: [10], max: [10] },
            { id: 'obs_vec[1]', t: [0.1], min: [20], max: [20] },
            { id: 'obs_vec[2]', t: [0.1], min: [30], max: [30] },
            { id: 'obs_mat[0]', t: [0.1], min: [40], max: [40] },
            { id: 'obs_mat[1]', t: [0.1], min: [50], max: [50] },
            { id: 'obs_mat[2]', t: [0.1], min: [60], max: [60] },
            { id: 'obs_mat[3]', t: [0.1], min: [70], max: [70] },
          ],
        });
      });
      expect(app.scope.snapshot().skippedSignals).toBe(0);
      expect(app.scope.getData('obs_vec[0]')?.[1]).toEqual([10]);
      expect(app.scope.getData('obs_vec[1]')?.[1]).toEqual([20]);
      expect(app.scope.getData('obs_vec[2]')?.[1]).toEqual([30]);
      expect(app.scope.getData('obs_mat[3]')?.[1]).toEqual([70]);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('结果展示页波形树：语义未标注形状时按帧信号动态补出元素层', async () => {
    const base = emptyModelDocument();
    const documentWithoutShape: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [{ id: 'obs_vec', type: 'Observer', params: { name: 'v', group: '向量' } }],
        lines: [
          { id: 'L2', from: { block: 'ud_ring', port: 'y' }, to: { block: 'obs_vec', port: 'u' } },
        ],
      },
    };
    const { app, q, qAll, dispose } = await mountApp({
      store: createAppStore(documentWithoutShape),
    });
    try {
      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="scope-tree-signal-obs_vec"]')?.getAttribute('data-vector-size')).toBeNull();
      await act(async () => {
        app.scope.onFrame({
          kind: 'frame', seq: 0, t0: 0, t1: 0.1, state: 'running',
          signals: [
            { id: 'obs_vec[0]', t: [0.1], v: [1] },
            { id: 'obs_vec[1]', t: [0.1], v: [2] },
          ],
        });
      });
      expect(q('[data-testid="scope-tree-signal-obs_vec"]')?.getAttribute('data-vector-size')).toBe('2');
      expect(qAll('[data-testid^="scope-element-toggle-obs_vec-"]')).toHaveLength(2);
      expect(app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId)).toEqual([
        'obs_vec[0]', 'obs_vec[1]',
      ]);
      expect(app.scope.getData('obs_vec[1]')?.[1]).toEqual([2]);
      await fireClick(q('[data-testid="scope-element-toggle-obs_vec-0"]'));
      expect(app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId)).toEqual([
        'obs_vec[1]',
      ]);
      expect(q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_vec"]')!.indeterminate).toBe(true);

      // 文档重绑定（如视图类改动触发 configure）不丢失已发现的向量元素层
      await act(async () => { app.scope.configure(app.store.getDocument().semantic); });
      expect(q('[data-testid="scope-tree-signal-obs_vec"]')?.getAttribute('data-vector-size')).toBe('2');
      expect(app.scope.getData('obs_vec[1]')?.[1]).toEqual([2]);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('结果展示页绘图面板：多面板独立曲线、面板设置与缩放工具', async () => {
    const { app, q, qAll, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
    try {
      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="plot-panel-count"]')).not.toBeNull();
      expect(q('[data-testid="plot-panel-grid"]')).not.toBeNull();
      expect(q('[data-testid="panel-settings"]')).not.toBeNull();
      expect(qAll('[data-testid^="plot-panel-panel-"]')).toHaveLength(1);
      expect(q('[data-testid="plot-panel-empty-panel-1"]')).toBeNull();
      expect(q('[data-testid="plot-chart-panel-1"]')).not.toBeNull();
      expect(
        app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId),
      ).toEqual(['obs_theta', 'obs_omega', 'obs_sin']);

      // 面板数量改为 2：出现第二个面板且初始为空
      const countInput = q<HTMLInputElement>('[data-testid="plot-panel-count"]');
      expect(countInput?.value).toBe('1');
      await setInputValue(countInput, '2');
      expect(app.plotWorkspace.getState().panels).toHaveLength(2);
      expect(qAll('[data-testid^="plot-panel-panel-"]')).toHaveLength(2);
      expect(q<HTMLInputElement>('[data-testid="plot-panel-count"]')?.value).toBe('2');
      expect(q('[data-testid="plot-panel-empty-panel-2"]')).not.toBeNull();
      expect(q('[data-testid="plot-chart-panel-2"]')).toBeNull();

      // 选中第二个面板：左侧树复选框全部未选（默认只有面板 1 有曲线）
      await fireClick(q('[data-testid="plot-panel-panel-2"]'));
      expect(app.plotWorkspace.getActivePanel().id).toBe('panel-2');
      expect(q('[data-testid="active-panel-label"]')?.textContent).toContain('面板 2');
      expect(q<HTMLInputElement>('[data-testid="scope-signal-toggle-obs_theta"]')!.checked).toBe(false);
      expect(q<HTMLInputElement>('[data-testid="scope-tree-root-checkbox"]')!.checked).toBe(false);
      expect(app.plotWorkspace.getState().panels[0].curves).toHaveLength(3);

      // 勾选一条曲线只影响当前（第二）面板
      await fireClick(q('[data-testid="scope-signal-toggle-obs_theta"]'));
      expect(
        app.plotWorkspace.getState().panels[1].curves.map((curve) => curve.signalId),
      ).toEqual(['obs_theta']);
      expect(
        app.plotWorkspace.getState().panels[0].curves.map((curve) => curve.signalId),
      ).toEqual(['obs_theta', 'obs_omega', 'obs_sin']);
      expect(q('[data-testid="plot-panel-empty-panel-2"]')).toBeNull();
      expect(q('[data-testid="plot-chart-panel-2"]')).not.toBeNull();
      expect(q('[data-testid="active-panel-label"]')?.textContent).toContain('已选 1 条曲线');

      // 右侧面板设置：标题 / 轴标签
      const titleInput = q<HTMLInputElement>('[data-testid="panel-title-input"]');
      expect(titleInput?.value).toBe('绘图面板 2');
      await setInputValue(titleInput, '相轨迹');
      expect(app.plotWorkspace.getActivePanel().title).toBe('相轨迹');
      expect(q('[data-testid="plot-panel-panel-2"]')?.textContent).toContain('相轨迹');
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-x-label"]'), '时间 t (s)');
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-y-label"]'), '角度 θ (rad)');
      expect(app.plotWorkspace.getActivePanel()).toMatchObject({
        xLabel: '时间 t (s)',
        yLabel: '角度 θ (rad)',
      });
      // 修改设置不改变面板 1
      expect(app.plotWorkspace.getState().panels[0].title).toBe('绘图面板 1');

      // 轴范围：自动 -> 手动（输入 min/max）
      const xMin = q<HTMLInputElement>('[data-testid="panel-x-min"]');
      expect(xMin?.disabled).toBe(true);
      await setSelectValue(q<HTMLSelectElement>('[data-testid="panel-x-range-mode"]'), 'manual');
      expect(app.plotWorkspace.getActivePanel().xRange.mode).toBe('manual');
      expect(q<HTMLInputElement>('[data-testid="panel-x-min"]')?.disabled).toBe(false);
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-x-min"]'), '-1');
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-x-max"]'), '5');
      expect(app.plotWorkspace.getActivePanel().xRange).toEqual({ mode: 'manual', min: -1, max: 5 });
      await setSelectValue(q<HTMLSelectElement>('[data-testid="panel-y-range-mode"]'), 'manual');
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-y-min"]'), '0');
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-y-max"]'), '10');
      expect(app.plotWorkspace.getActivePanel().yRange).toEqual({ mode: 'manual', min: 0, max: 10 });

      // 绘图样式：网格 / 图例 / 背景色
      await fireClick(q('[data-testid="panel-show-grid"]'));
      expect(app.plotWorkspace.getActivePanel().showGrid).toBe(false);
      await fireClick(q('[data-testid="panel-show-legend"]'));
      expect(app.plotWorkspace.getActivePanel().showLegend).toBe(false);
      await setInputValue(q<HTMLInputElement>('[data-testid="panel-background"]'), '#fff4e6');
      expect(app.plotWorkspace.getActivePanel().background).toBe('#fff4e6');

      // 曲线样式：颜色 / 线型 / 线宽 / marker 开关与大小
      const styleItem = q('[data-testid="curve-style-obs_theta"]');
      expect(styleItem).not.toBeNull();
      await setInputValue(q<HTMLInputElement>('[data-testid="curve-color-obs_theta"]'), '#ff0000');
      await setSelectValue(q<HTMLSelectElement>('[data-testid="curve-line-style-obs_theta"]'), 'dashed');
      const widthInput = q<HTMLInputElement>('[data-testid="curve-width-obs_theta"]');
      await setInputValue(widthInput, '3');
      expect(q<HTMLInputElement>('[data-testid="curve-marker-size-obs_theta"]')?.disabled).toBe(true);
      expect(q<HTMLSelectElement>('[data-testid="curve-marker-shape-obs_theta"]')?.disabled).toBe(true);
      expect(q<HTMLSelectElement>('[data-testid="curve-marker-shape-obs_theta"]')?.value).toBe(
        'filled-circle',
      );
      await fireClick(q('[data-testid="curve-markers-obs_theta"]'));
      expect(q<HTMLInputElement>('[data-testid="curve-marker-size-obs_theta"]')?.disabled).toBe(false);
      expect(q<HTMLSelectElement>('[data-testid="curve-marker-shape-obs_theta"]')?.disabled).toBe(false);
      await setInputValue(q<HTMLInputElement>('[data-testid="curve-marker-size-obs_theta"]'), '6');
      await setSelectValue(
        q<HTMLSelectElement>('[data-testid="curve-marker-shape-obs_theta"]'),
        'hollow-square',
      );
      const curve = app.plotWorkspace.getState().panels[1].curves[0];
      expect(curve).toMatchObject({
        signalId: 'obs_theta',
        color: '#ff0000',
        lineStyle: 'dashed',
        width: 3,
        showMarkers: true,
        markerSize: 6,
        markerShape: 'hollow-square',
      });
      expect(
        qAll<HTMLOptionElement>('[data-testid="curve-marker-shape-obs_theta"] option').map(
          (option) => option.textContent,
        ),
      ).toEqual(['实心圆点', '空心圆点', 'x', '实心三角', '空心三角', '实心方框', '空心方框']);

      // 工具按钮：先选中面板再设置工具，按钮高亮且不影响其它面板
      await fireClick(q('[data-testid="plot-tool-pan-panel-2"]'));
      expect(app.plotWorkspace.getState().panels[1].tool).toBe('pan');
      expect(app.plotWorkspace.getState().panels[0].tool).toBe('box');
      expect(
        q('[data-testid="plot-tool-pan-panel-2"]')?.classList.contains('is-active'),
      ).toBe(true);
      expect(q('[data-testid="plot-tool-pan-panel-2"]')?.getAttribute('aria-pressed')).toBe('true');

      // 从面板 1 直接点击面板 2 的工具按钮：自动选中面板 2 并切换工具
      await fireClick(q('[data-testid="plot-panel-panel-1"]'));
      expect(app.plotWorkspace.getActivePanel().id).toBe('panel-1');
      await fireClick(q('[data-testid="plot-tool-x-panel-2"]'));
      expect(app.plotWorkspace.getActivePanel().id).toBe('panel-2');
      expect(app.plotWorkspace.getState().panels[1].tool).toBe('x');
      expect(q('[data-testid="plot-tool-x-panel-2"]')?.classList.contains('is-active')).toBe(true);
      expect(q('[data-testid="plot-tool-pan-panel-2"]')?.classList.contains('is-active')).toBe(false);

      // 重置缩放：面板 2 有曲线时按钮可用，点击保持选中面板且不抛错
      const resetButton = q<HTMLButtonElement>('[data-testid="plot-reset-view-panel-2"]');
      expect(resetButton?.disabled).toBe(false);
      await fireClick(resetButton);
      expect(app.plotWorkspace.getActivePanel().id).toBe('panel-2');

      // 面板高度：拖动底部手柄调节面板 2，绘图区与记录值同步变化
      const resizeHandle = q('[data-testid="plot-resize-panel-2"]');
      expect(resizeHandle).not.toBeNull();
      await act(async () => {
        resizeHandle?.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientY: 300 }),
        );
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('mousemove', { clientY: 420 }));
      });
      await act(async () => {
        window.dispatchEvent(new MouseEvent('mouseup', { clientY: 420 }));
      });
      expect(app.plotWorkspace.getState().panels[1].height).toBe(340);
      expect((q('[data-testid="plot-chart-panel-2"]') as HTMLElement).style.height).toBe('340px');
      expect(resizeHandle?.getAttribute('aria-valuenow')).toBe('340');
      // 有曲线的面板 1 工具按钮可用
      expect(q<HTMLButtonElement>('[data-testid="plot-tool-box-panel-1"]')?.disabled).toBe(false);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('结果展示页两侧可折叠为窄条并重新展开，不影响绘图状态', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
    try {
      await act(async () => { app.route.set('results'); });
      const page = q<HTMLElement>('[data-testid="page-results"]');
      expect(q('[data-testid="collapse-results-left-panel-button"]')?.textContent).toBe('«');
      expect(q('[data-testid="collapse-results-right-panel-button"]')?.textContent).toBe('»');
      expect(page?.style.gridTemplateColumns).toContain('220px');
      expect(page?.style.gridTemplateColumns).toContain('280px');

      // 折叠左侧波形选择
      await fireClick(q('[data-testid="collapse-results-left-panel-button"]'));
      expect(q('[data-testid="scope-tree"]')).toBeNull();
      expect(q('[data-testid="expand-results-left-panel-button"]')?.textContent).toBe('波形选择');
      expect(page?.style.gridTemplateColumns).toContain('28px');
      expect(q('[data-testid="scope-host"]')).not.toBeNull();
      expect(app.plotWorkspace.getActivePanel().curves).toHaveLength(3);

      // 折叠右侧面板设置
      await fireClick(q('[data-testid="collapse-results-right-panel-button"]'));
      expect(q('[data-testid="panel-settings"]')).toBeNull();
      expect(q('[data-testid="expand-results-right-panel-button"]')?.textContent).toBe('面板设置');

      // 分别重新展开
      await fireClick(q('[data-testid="expand-results-left-panel-button"]'));
      expect(q('[data-testid="scope-tree"]')).not.toBeNull();
      expect(page?.style.gridTemplateColumns).toContain('220px');
      await fireClick(q('[data-testid="expand-results-right-panel-button"]'));
      expect(q('[data-testid="panel-settings"]')).not.toBeNull();
      expect(page?.style.gridTemplateColumns).toContain('280px');
      expect(app.plotWorkspace.getActivePanel().curves).toHaveLength(3);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('结果展示页两侧可拖动调整宽度并保持约束，折叠再展开保留已调宽度', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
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
      await act(async () => { app.route.set('results'); });
      const page = q<HTMLElement>('[data-testid="page-results"]');
      expect(q('[data-testid="results-panel-resize-left"]')?.getAttribute('aria-label')).toBe('调整波形选择宽度');
      expect(q('[data-testid="results-panel-resize-right"]')?.getAttribute('aria-label')).toBe('调整面板设置宽度');

      await drag('results-panel-resize-left', 100, 180);
      expect(page?.style.gridTemplateColumns).toContain('300px');
      await drag('results-panel-resize-left', 100, 1100);
      expect(page?.style.gridTemplateColumns).toContain('480px');
      await drag('results-panel-resize-left', 100, -900);
      expect(page?.style.gridTemplateColumns).toContain('160px');

      await drag('results-panel-resize-right', 500, 420);
      expect(page?.style.gridTemplateColumns).toContain('360px');
      await drag('results-panel-resize-right', 500, 1500);
      expect(page?.style.gridTemplateColumns).toContain('220px');
      await drag('results-panel-resize-right', 500, -900);
      expect(page?.style.gridTemplateColumns).toContain('520px');

      await fireClick(q('[data-testid="collapse-results-left-panel-button"]'));
      await fireClick(q('[data-testid="expand-results-left-panel-button"]'));
      expect(page?.style.gridTemplateColumns).toContain('160px');
      expect(page?.style.gridTemplateColumns).toContain('520px');
      expect(app.plotWorkspace.getActivePanel().curves).toHaveLength(3);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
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
    setMatchHighlight() {},
    centerOn() {},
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

async function setInputValue(target: HTMLInputElement | null, value: string): Promise<void> {
  expect(target).toBeTruthy();
  const input = target as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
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
  it('工具条初始禁用态；编译与诊断入口不在建模页', async () => {
    const { q, dispose } = await mountApp();
    try {
      expect(q('[data-testid="canvas-toolbar"]')).not.toBeNull();
      expect((q('[data-testid="undo-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="redo-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="delete-selected-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect((q('[data-testid="duplicate-button"]') as HTMLButtonElement).disabled).toBe(true);
      expect(q('[data-testid="compile-model-button"]')).toBeNull();
      expect(q('[data-testid="compile-status"]')).toBeNull();
      expect(q('[data-testid="diagnostic-count"]')).toBeNull();
      expect(q('[data-testid="model-diagnostics"]')).toBeNull();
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
            params: { body: 'def f(u, v):\n    return u' },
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

  it('Constant / Goto / From 插入：schema 默认参数、Constant 薄型 120×30、Goto/From 薄型 120×30（中心落格线），校验通过，复制保持尺寸', async () => {
    const { app, dispose } = await mountApp();
    try {
      const constant = blockRegistry.get('Constant')!;
      const goto = blockRegistry.get('Goto')!;
      const from = blockRegistry.get('From')!;
      let cid = '';
      let gid = '';
      let fid = '';
      await act(async () => {
        cid = app.addBlockAt(constant, { x: 40, y: 40 });
        gid = app.addBlockAt(goto, { x: 500, y: 40 });
        fid = app.addBlockAt(from, { x: 40, y: 200 });
      });
      const doc = app.store.getDocument();
      const blockOf = (id: string) =>
        app.store.getDocument().semantic.blocks.find((block) => block.id === id)!;
      expect(doc.semantic.blocks.map((block) => block.id)).toEqual([
        'Constant-1',
        'Goto-1',
        'From-1',
      ]);
      expect(blockOf(cid).params).toEqual({ value: 1 });
      expect(blockOf(gid).params).toEqual({ tag: 'A', scope: 'local' });
      expect(blockOf(fid).params).toEqual({ tag: 'A' });
      expect(validateBlockParams(constant, blockOf(cid).params).valid).toBe(true);
      expect(validateBlockParams(goto, blockOf(gid).params).valid).toBe(true);
      expect(validateBlockParams(from, blockOf(fid).params).valid).toBe(true);
      const nodeOf = (id: string) =>
        app.store.getDocument().view?.nodes?.find((node) => node.id === id)!;
      // Constant 改为 120×30 薄型：x 网格对齐，纵向中心落在格线（落点中心 60 → y=45）
      expect({ w: nodeOf(cid).w, h: nodeOf(cid).h }).toEqual({ w: 120, h: 30 });
      expect(nodeOf(cid)).toMatchObject({ x: 40, y: 45, w: 120, h: 30 });
      expect(nodeOf(cid).x % 20).toBe(0);
      expect((nodeOf(cid).y + 15) % 20).toBe(0);
      // Goto / From 薄型 120×30：x 网格对齐，纵向中心落在格线（30 高时 y ≡ 5 mod 20）
      for (const id of [gid, fid]) {
        const node = nodeOf(id);
        expect({ w: node.w, h: node.h }).toEqual({ w: 120, h: 30 });
        expect(node.x % 20).toBe(0);
        expect((node.y - 5) % 20).toBe(0);
      }
      // Goto 落点中心 60 → y=45；From 落点中心 220 → y=205
      expect(nodeOf(gid)).toMatchObject({ x: 500, y: 45, w: 120, h: 30 });
      expect(nodeOf(fid)).toMatchObject({ x: 40, y: 205, w: 120, h: 30 });

      // 复制薄型 Constant：保持 120×30，落点按薄型宽度避让（40 + 120 + 20 = 180）
      const dupId = app.duplicateBlock(cid)!;
      expect(dupId).toBe('Constant-2');
      expect(nodeOf(dupId)).toMatchObject({ x: 180, y: 45, w: 120, h: 30 });
      expect(blockOf(dupId).params).toEqual({ value: 1 });

      // 复制薄型块：继承 120×30 且纵向中心仍在格线上，不因网格量化变回 40 高
      const dupGotoId = app.duplicateBlock(gid)!;
      expect(dupGotoId).toBe('Goto-2');
      expect(nodeOf(dupGotoId)).toMatchObject({ x: 640, y: 45, w: 120, h: 30 });
      expect(blockOf(dupGotoId).params).toEqual({ tag: 'A', scope: 'local' });

      // 从块库点击插入（addBlock）同样带默认参数且尺寸紧凑
      await act(async () => {
        app.addBlock(constant);
      });
      const added = app.store.getDocument().semantic.blocks.find((block) => block.id === 'Constant-3')!;
      expect(added.params).toEqual({ value: 1 });
      expect({ w: nodeOf('Constant-3').w, h: nodeOf('Constant-3').h }).toEqual({ w: 120, h: 30 });
    } finally {
      await dispose();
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

      // 整批删除只占一步历史：一次撤销即恢复两条连线
      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument().semantic.lines).toHaveLength(2);
      await act(async () => {
        app.redo();
      });
      expect(app.store.getDocument().semantic.lines).toHaveLength(0);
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

  it('检查器端口标签开关：Compute 与 Subsystem 默认勾选，切换走 set-port-labels 只写 view 且可撤销', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          {
            id: 'Compute-1',
            type: 'Compute',
            params: { body: 'def f(u):\n    return u' },
          },
          { id: 'Integrator-1', type: 'Integrator', params: { x0: 0 } },
          { id: 'Subsystem-1', type: 'Subsystem', params: { definition: 'd' } },
        ],
        subsystems: {
          d: {
            blocks: [
              { id: 'i1', type: 'Inport', params: { name: 'in1' } },
              { id: 'o1', type: 'Outport', params: { name: 'out1' } },
            ],
            lines: [],
          },
        },
      },
      view: {
        nodes: [
          { id: 'Compute-1', x: 40, y: 40 },
          { id: 'Integrator-1', x: 240, y: 40 },
          { id: 'Subsystem-1', x: 440, y: 40 },
        ],
        edges: [],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      await act(async () => {
        app.adapter.handleEvent({ type: 'select', ids: ['Integrator-1'] });
      });
      const toggle = q('[data-testid="block-port-labels-input"]') as HTMLInputElement;
      expect(toggle).not.toBeNull();
      expect(toggle.checked).toBe(false);
      await fireClick(toggle);
      expect(
        app.store.getView()?.nodes?.find((node) => node.id === 'Integrator-1')?.portLabelsVisible,
      ).toBe(true);
      expect(app.store.getHistory().undo.at(-1)?.cmd.kind).toBe('set-port-labels');
      expect(app.store.getHistory().undo.at(-1)?.cmd.target).toBe('view');

      await act(async () => {
        app.adapter.handleEvent({ type: 'select', ids: ['Compute-1'] });
      });
      const computeToggle = q('[data-testid="block-port-labels-input"]') as HTMLInputElement;
      expect(computeToggle.checked).toBe(true);
      await fireClick(computeToggle);
      expect(
        app.store.getView()?.nodes?.find((node) => node.id === 'Compute-1')?.portLabelsVisible,
      ).toBe(false);

      await act(async () => {
        app.undo();
      });
      expect(
        app.store.getView()?.nodes?.find((node) => node.id === 'Compute-1')?.portLabelsVisible,
      ).toBeUndefined();
      expect((q('[data-testid="block-port-labels-input"]') as HTMLInputElement).checked).toBe(true);

      await act(async () => {
        app.adapter.handleEvent({ type: 'select', ids: ['Subsystem-1'] });
      });
      expect((q('[data-testid="block-port-labels-input"]') as HTMLInputElement).checked).toBe(true);
    } finally {
      await dispose();
    }
  });

  it('检查器外观颜色：默认色按模块类型显示，改色走 set-appearance 只写 view 且可撤销', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [{ id: 'Integrator-1', type: 'Integrator', params: { x0: 0 } }],
      },
      view: {
        nodes: [{ id: 'Integrator-1', x: 40, y: 40 }],
        edges: [],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      await act(async () => {
        app.adapter.handleEvent({ type: 'select', ids: ['Integrator-1'] });
      });
      const background = q('[data-testid="block-appearance-background"]') as HTMLInputElement;
      expect(background).not.toBeNull();
      expect(background.value).toBe('#eaf3ff');
      await act(async () => {
        background.value = '#ff0000';
        background.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(
        app.store.getView()?.nodes?.find((node) => node.id === 'Integrator-1')?.appearance,
      ).toEqual({ background: '#ff0000' });
      expect(app.store.getHistory().undo.at(-1)?.cmd.kind).toBe('set-appearance');
      expect(app.store.getHistory().undo.at(-1)?.cmd.target).toBe('view');

      await act(async () => {
        app.undo();
      });
      expect(
        app.store.getView()?.nodes?.find((node) => node.id === 'Integrator-1')?.appearance,
      ).toBeUndefined();
      expect((q('[data-testid="block-appearance-background"]') as HTMLInputElement).value).toBe(
        '#eaf3ff',
      );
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
            params: { body: 'def f(u):\n    return u' },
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
            params: { body: 'def f(u):\n    return add(u, 2)' },
          },
        });
      });
      expect(q('[data-testid="inspector"]')).toBe(inspectorEl);
      expect(q('[data-testid="block-label-input"]')).toBe(labelInput);
      expect(q('[data-testid="body-input"]')).toBe(bodyInput);
      expect(bodyInput.value).toBe('def f(u):\n    return add(u, 2)');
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
      await act(async () => { app.route.set('run'); });
      const compileButton = q('[data-testid="compile-model-button"]') as HTMLButtonElement;
      expect(compileButton).not.toBeNull();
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
      await act(async () => { app.route.set('model'); });
    } finally {
      await dispose();
    }
  });

  it('诊断列表区分 info/warning/error 文案与 data-severity', async () => {
    const { app, qAll, dispose } = await mountApp();
    try {
      const info = makeDiagnostic('I_FROM_NO_GOTO', 'From 无匹配 Goto', '/semantic/blocks/0/params/tag', {
        origin: { blockId: 'f1' },
      });
      const warning = makeDiagnostic('W_DYNAMIC_FLOW', '循环展开', '/semantic/blocks/1/params/body');
      const error = makeDiagnostic('E_PARAM', '参数错误', '/semantic/blocks/2/params/value');
      await act(async () => {
        app.modelUi.setState({ compile: 'compiled', diagnostics: [info, warning, error] });
        app.route.set('run');
      });
      const items = qAll('[data-testid="model-diagnostic-item"]');
      expect(items.map((item) => item.getAttribute('data-severity'))).toEqual(['info', 'warning', 'error']);
      expect(items.map((item) => item.querySelector('.model-diagnostic-severity')?.textContent)).toEqual([
        '提示', '警告', '错误',
      ]);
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
      await act(async () => { app.route.set('model'); });
      const compute = blockRegistry.get('Compute')!;
      const body = 'def f(u):\n    state = 3\n';
      await act(async () => {
        app.addBlockAt(compute, { x: 40, y: 40 });
        app.addBlockAt(compute, { x: 300, y: 40 });
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-1', params: { body } },
        });
        app.store.dispatch({
          kind: 'set-param',
          target: 'semantic',
          payload: { blockId: 'Compute-2', params: { body } },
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
      // 建模页不再展示编译诊断；列表在仿真操作页「编译与诊断」面板
      expect(q('[data-testid="diagnostic-count"]')).toBeNull();
      expect(q('[data-testid="model-diagnostics"]')).toBeNull();
      await act(async () => {
        app.route.set('run');
      });
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 2');
      let items = qAll('[data-testid="model-diagnostic-item"]');
      expect(items).toHaveLength(2);
      expect(items[0].getAttribute('data-active')).toBeNull();
      expect(q('[data-testid="model-diagnostics"]')?.getAttribute('data-compile-status')).toBe('failed');

      // 从仿真页点击诊断：切回建模页并聚焦目标块
      await fireClick(items[0]);
      expect(app.route.get()).toBe('model');
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(app.modelUi.getState().activeDiagnostic).toEqual(diagA);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      expect(app.adapter.getFocus().id).toBe('Compute-1');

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

      // 切回仿真页：诊断列表与激活项保留；再回建模页高亮仍在
      await act(async () => {
        app.route.set('run');
      });
      expect(qAll('[data-testid="model-diagnostic-item"]')).toHaveLength(2);
      expect(q('[data-testid="model-diagnostic-item"]')?.getAttribute('data-active')).toBe('true');
      await act(async () => {
        app.route.set('model');
      });
      expect(q('[data-testid="model-diagnostics"]')).toBeNull();
      expect(q('[data-testid="inspector"]')?.getAttribute('data-block-id')).toBe('Compute-1');
      expect(q('[data-testid="param-panel"]')?.getAttribute('data-highlight-field')).toBe('body');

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
      expect(q('[data-testid="param-panel"]')?.getAttribute('data-highlight-field')).toBeNull();
      expect(q('mark[data-testid="body-offset-highlight"]')).toBeNull();
      await act(async () => {
        app.route.set('run');
      });
      expect(q('[data-testid="diagnostic-count"]')?.textContent).toBe('诊断 0');
      expect(qAll('[data-testid="model-diagnostic-item"]')).toHaveLength(0);

      // 无法定位：从仿真页点击仍切回建模页，不抛错、notice 提示、不改变当前选中
      const ghost = makeDiagnostic('E_PARAM', '目标不存在', '/semantic/blocks/ghost/params/body', {
        origin: { blockId: 'ghost' },
      });
      await act(async () => {
        app.modelUi.setState({ compile: 'failed', diagnostics: [ghost] });
      });
      await fireClick(q('[data-testid="model-diagnostic-item"]'));
      expect(app.route.get()).toBe('model');
      expect(app.modelUi.getState().activeDiagnostic).toEqual(ghost);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toBe('无法定位到视图节点');
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1']);
      inspector = q('[data-testid="inspector"]')!;
      expect(inspector.getAttribute('data-block-id')).toBe('Compute-1');
    } finally {
      await dispose();
    }
  });
});

/* ---------------------- 工程保存与加载（工程文件） ---------------------- */

function loadedProjectDocument(): ModelDocument {
  const base = emptyModelDocument();
  return {
    ...base,
    id: 'mdl_loaded_project',
    name: '加载测试模型',
    semantic: {
      ...base.semantic,
      blocks: [
        { id: 'new_i', type: 'Integrator', params: { x0: 0.5 } },
        { id: 'new_c', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
        { id: 'new_obs', type: 'Observer', params: { name: 'y_out', group: '输出' } },
      ],
      lines: [
        { id: 'new_L1', from: { block: 'new_c', port: 'y' }, to: { block: 'new_i', port: 'dx/dt' } },
        { id: 'new_L2', from: { block: 'new_i', port: 'x' }, to: { block: 'new_obs', port: 'u' } },
      ],
      config: { solver: { type: 'fixed-step-euler', h: 0.01, stop: 1 } },
    },
    view: {
      nodes: [
        { id: 'new_i', x: 80, y: 60, label: '积分器' },
        { id: 'new_c', x: 280, y: 60 },
        { id: 'new_obs', x: 480, y: 60 },
      ],
      edges: [],
    },
  };
}

async function chooseProjectFile(input: HTMLInputElement, file: File): Promise<void> {
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('工程保存与加载', () => {
  it('各页面页头均提供文件菜单（加载/保存/另存为）与隐藏文件输入，点击加载触发文件选择', async () => {
    const { app, root, q, dispose } = await mountApp({
      store: createAppStore(observerDocument()),
    });
    try {
      expect(q('[data-testid="file-menu-button"]')?.textContent).toBe('文件');
      expect(q('[data-testid="file-menu-list"]')).toBeNull();
      await fireClick(q('[data-testid="file-menu-button"]'));
      expect(q('[data-testid="file-menu-list"]')).not.toBeNull();
      expect(q('[data-testid="load-project-button"]')?.textContent).toBe('加载工程');
      expect(q('[data-testid="save-project-button"]')?.textContent).toBe('保存工程');
      expect(q('[data-testid="save-as-project-button"]')?.textContent).toBe('另存为工程');
      const input = q<HTMLInputElement>('[data-testid="load-project-input"]');
      expect(input).not.toBeNull();
      expect(input?.getAttribute('type')).toBe('file');
      expect(input?.getAttribute('accept')).toBe('.odem,.json,text/plain,application/json');
      expect(input?.style.display).toBe('none');
      expect(root.querySelectorAll('[data-testid^="nav-"]')).toHaveLength(5);

      const clickSpy = vi.spyOn(input!, 'click').mockImplementation(() => undefined);
      await fireClick(q('[data-testid="load-project-button"]'));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(q('[data-testid="file-menu-list"]')).toBeNull();

      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="page-results"]')).not.toBeNull();
      expect(q('[data-testid="file-menu-button"]')).not.toBeNull();
      expect(q('[data-testid="load-project-input"]')).not.toBeNull();
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('文件菜单支持 Esc 关闭与点击外部关闭，另存为项打开文件名对话框且可取消', async () => {
    const { q, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      expect(q('[data-testid="file-menu-list"]')).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(q('[data-testid="file-menu-list"]')).toBeNull();

      await fireClick(q('[data-testid="file-menu-button"]'));
      await act(async () => {
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(q('[data-testid="file-menu-list"]')).toBeNull();

      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-as-project-button"]'));
      expect(q('[data-testid="save-as-dialog"]')).not.toBeNull();
      await fireClick(q('[data-testid="save-as-cancel-button"]'));
      expect(q('[data-testid="save-as-dialog"]')).toBeNull();
    } finally {
      await dispose();
    }
  });

  it('另存为工程：规范化用户输入文件名并下载，后续保存沿用新文件名；加载工程后沿用加载文件名', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(loadedProjectDocument()) });
    const downloads: string[] = [];
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const hadRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true, writable: true, value: (_blob: Blob) => 'blob:save-as-url',
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: () => undefined });
    const clickSpy = vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this instanceof HTMLAnchorElement) downloads.push(this.download);
    });
    try {
      const initialName = app.getProjectFilename();
      expect(initialName.endsWith('.odem')).toBe(true);

      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-as-project-button"]'));
      const input = q<HTMLInputElement>('[data-testid="save-as-filename-input"]')!;
      expect(input.value).toBe(initialName);
      await act(async () => {
        const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        valueSetter?.call(input, ' 别名/模型: v2 ');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await fireClick(q('[data-testid="save-as-confirm-button"]'));
      expect(q('[data-testid="save-as-dialog"]')).toBeNull();
      expect(app.getProjectFilename()).toBe('别名_模型_ v2.odem');
      expect(downloads[downloads.length - 1]).toBe('别名_模型_ v2.odem');

      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(downloads[downloads.length - 1]).toBe('别名_模型_ v2.odem');

      // 显式 .json 后缀沿用旧格式文件名，不出现 foo.odem.json
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-as-project-button"]'));
      const input2 = q<HTMLInputElement>('[data-testid="save-as-filename-input"]')!;
      await act(async () => {
        const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        valueSetter?.call(input2, '  legacy/model.JSON ');
        input2.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await fireClick(q('[data-testid="save-as-confirm-button"]'));
      expect(app.getProjectFilename()).toBe('legacy_model.json');
      expect(downloads[downloads.length - 1]).toBe('legacy_model.json');

      await chooseProjectFile(q<HTMLInputElement>('[data-testid="load-project-input"]')!, {
        name: '外部工程.json',
        type: 'application/json',
        text: async () => JSON.stringify(observerDocument()),
      } as unknown as File);
      expect(app.getProjectFilename()).toBe('外部工程.json');
      await fireClick(q('[data-testid="file-menu-button"]'));
      expect(q('[data-testid="file-menu-caption"]')?.textContent).toContain('外部工程.json');
    } finally {
      clickSpy.mockRestore();
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (hadRevoke) Object.defineProperty(URL, 'revokeObjectURL', hadRevoke);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
      await dispose();
    }
  });

  it('保存工程：按后缀下载 .odem 紧凑格式 / 旧 .json 格式化 JSON，释放 ObjectURL 且清理临时链接', async () => {
    const project = loadedProjectDocument();
    project.name = '单摆/模型: v1';
    const { app, q, dispose } = await mountApp({ store: createAppStore(project) });
    const captured: { blob?: Blob; download?: string; href?: string | null } = {};
    const createObjectURL = vi.fn((blob: Blob) => {
      captured.blob = blob;
      return 'blob:fake-project-url';
    });
    const revokeObjectURL = vi.fn();
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const hadRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    const clickSpy = vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this instanceof HTMLAnchorElement) {
        captured.download = this.download;
        captured.href = this.getAttribute('href');
      }
    });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(captured.blob).toBeInstanceOf(Blob);
      expect(captured.blob?.type).toBe('text/plain');
      const text = await captured.blob!.text();
      expect(text).toBe(serializeOdem(app.store.getDocument()));
      expect(text.startsWith('{"format":"odem-1",')).toBe(true);
      expect(captured.download).toBe('单摆_模型_ v1.odem');
      expect(captured.href).toBe('blob:fake-project-url');
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake-project-url');
      expect(document.querySelectorAll('a[download]')).toHaveLength(0);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('工程已保存');

      // 显式 .json 另存为仍输出格式化 JSON + application/json
      expect(app.saveProjectAs('单摆_模型_ v1.json')).toBe(true);
      expect(captured.blob?.type).toBe('application/json');
      expect(await captured.blob!.text()).toBe(serializeProject(app.store.getDocument()));
      expect(captured.download).toBe('单摆_模型_ v1.json');
      expect(app.getProjectFilename()).toBe('单摆_模型_ v1.json');
    } finally {
      clickSpy.mockRestore();
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      if (hadRevoke) Object.defineProperty(URL, 'revokeObjectURL', hadRevoke);
      else Reflect.deleteProperty(URL, 'revokeObjectURL');
      await dispose();
    }
  });

  it('仿真设置写入语义文档并随 .odem 保存与加载往返保留', async () => {
    const { app, dispose } = await mountApp({
      store: createAppStore(loadedProjectDocument()),
    });
    const captured: { blob?: Blob } = {};
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: (blob: Blob) => {
        captured.blob = blob;
        return 'blob:fake-solver-url';
      },
    });
    try {
      const stopInput = app.runPanel.element.querySelector(
        '[data-testid="stop-time"]',
      ) as HTMLInputElement;
      const solverSelect = app.runPanel.element.querySelector(
        '[data-testid="solver-type"]',
      ) as HTMLSelectElement;
      expect(stopInput.value).toBe('1');

      await act(async () => {
        stopInput.value = '4.5';
        stopInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(app.store.getDocument().semantic.config.solver.stop).toBe(4.5);

      await act(async () => {
        solverSelect.value = 'ode45';
        solverSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(app.store.getDocument().semantic.config.solver).toMatchObject({
        type: 'ode45',
        stop: 4.5,
      });

      expect(app.saveProjectAs('仿真设置.odem')).toBe(true);
      const parsed = parseProjectByFormat(await captured.blob!.text());
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.document.semantic.config.solver).toMatchObject({ type: 'ode45', stop: 4.5 });
      }

      // 加载另一工程后，运行面板仿真设置必须同步为新文档，保存不回写旧值
      const other = loadedProjectDocument();
      other.semantic.config.solver = { type: 'ode23', stop: 0.75, absTol: 1e-5, relTol: 1e-4 };
      await act(async () => {
        app.loadProject(other);
      });
      expect(
        (app.runPanel.element.querySelector('[data-testid="stop-time"]') as HTMLInputElement).value,
      ).toBe('0.75');
      expect(
        (app.runPanel.element.querySelector('[data-testid="solver-type"]') as HTMLSelectElement).value,
      ).toBe('ode23');
      expect(app.saveProjectAs('再次保存.odem')).toBe(true);
      const reparsed = parseProjectByFormat(await captured.blob!.text());
      expect(reparsed.ok).toBe(true);
      if (reparsed.ok) {
        expect(reparsed.document.semantic.config.solver).toMatchObject({ type: 'ode23', stop: 0.75 });
      }
    } finally {
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      await dispose();
    }
  });

  it('保存工程：环境缺少下载 API 时优雅降级并提示，不抛未捕获异常', async () => {
    const { app, q, dispose } = await mountApp({
      store: createAppStore(loadedProjectDocument()),
    });
    const hadCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('保存工程失败');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('不支持');
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
    } finally {
      if (hadCreate) Object.defineProperty(URL, 'createObjectURL', hadCreate);
      else Reflect.deleteProperty(URL, 'createObjectURL');
      await dispose();
    }
  });

  it('加载工程：合法 JSON 切换当前文档、回到建模页并刷新画布/目录，后续编译重新同步后端', async () => {
    const store = createAppStore(observerDocument());
    const fetchMock = vi.fn(async (_url: unknown, init?: { method?: string }) => {
      if (init?.method === 'PUT') return { ok: true, json: async () => ({}) };
      return { ok: true, json: async () => ({ jobs: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { app, q, dispose } = await mountApp({ store });
    const compileSpy = vi
      .spyOn(app.controller, 'compile')
      .mockResolvedValue({ seq: 1, ok: true });
    const target = loadedProjectDocument();
    const putCalls = (): Array<{ url: unknown; body?: unknown }> =>
      fetchMock.mock.calls
        .filter(([url, init]) => url === '/models/default' && init?.method === 'PUT')
        .map(([url, init]) => ({ url, body: (init as { body?: unknown } | undefined)?.body }));
    try {
      // 先编译旧文档，登记后端同步快照
      await act(async () => { await app.compileModel(); });
      expect(putCalls()).toHaveLength(1);

      // 先切到结果展示页：加载成功后应自动回到建模页
      await act(async () => { app.route.set('results'); });
      expect(q('[data-testid="page-results"]')).not.toBeNull();
      expect(
        app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId),
      ).toContain('obs_theta');

      const input = q<HTMLInputElement>('[data-testid="load-project-input"]')!;
      const file = {
        name: 'loaded.json',
        type: 'application/json',
        text: async () => JSON.stringify(target),
      } as unknown as File;
      await chooseProjectFile(input, file);

      expect(app.store.getDocument()).toEqual(target);
      expect(app.route.get()).toBe('model');
      expect(window.location.hash).toBe('#/model');
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(app.adapter.isMounted()).toBe(true);
      expect(app.adapter.getCanvas().nodes.map((node) => node.id)).toEqual([
        'new_c',
        'new_i',
        'new_obs',
      ]);
      expect(app.adapter.getCanvas().edges.map((edge) => edge.id)).toEqual([
        'new_L1',
        'new_L2',
      ]);
      expect(selectionStore.getState().selectedIds).toEqual([]);
      expect(selectionStore.getState().selectedEdgeIds).toEqual([]);
      expect(app.store.getHistory().undo).toHaveLength(0);
      expect(app.store.getHistory().redo).toHaveLength(0);
      expect(app.store.needsCompile()).toBe(true);
      expect(app.modelUi.getState().compile).toBe('dirty');
      expect(app.modelUi.getState().diagnostics).toEqual([]);
      expect(q('[data-testid="compile-status"]')).toBeNull();
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('工程已加载');
      expect(q('[data-testid="block-count"]')?.textContent).toContain('块 3 / 线 2');

      // 结果页目录随 store 更新：旧探针移除，新探针进入目录；旧曲线被清理
      expect(app.scope.getCatalog().probes.map((probe) => probe.id)).toEqual(['new_obs']);
      expect(app.scope.getCatalog().lines.map((line) => line.id)).toEqual([
        'new_L1',
        'new_L2',
      ]);
      expect(
        app.plotWorkspace.getActivePanel().curves.map((curve) => curve.signalId),
      ).not.toContain('obs_theta');

      // 加载后的下一次编译必须把新文档重新 PUT 到后端（旧同步缓存已失效）
      await act(async () => { await app.compileModel(); });
      const puts = putCalls();
      expect(puts.length).toBeGreaterThanOrEqual(2);
      expect(JSON.parse(String(puts[puts.length - 1].body))).toEqual(target);
      expect(compileSpy).toHaveBeenCalledTimes(2);

      // 再次加载同一文档后编译，仍应重新 PUT（证明加载时显式清空了同步缓存）
      await chooseProjectFile(input, file);
      const putsBeforeReloadCompile = putCalls().length;
      await act(async () => { await app.compileModel(); });
      expect(putCalls().length).toBe(putsBeforeReloadCompile + 1);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('加载工程：非法 JSON / 缺 semantic 结构 / 读取失败时保留当前文档并提示错误', async () => {
    const initial = observerDocument();
    initial.name = '原模型';
    const store = createAppStore(initial);
    const before = store.getDocument();
    const { app, q, dispose } = await mountApp({ store });
    try {
      const input = q<HTMLInputElement>('[data-testid="load-project-input"]')!;
      const brokenFile = {
        name: 'broken.json',
        type: 'application/json',
        text: async () => '{ "semantic": ',
      } as unknown as File;
      await chooseProjectFile(input, brokenFile);
      expect(app.store.getDocument()).toBe(before);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
      expect(app.route.get()).toBe('model');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('加载工程失败');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('JSON');

      const missingSemantic = {
        name: 'missing.json',
        type: 'application/json',
        text: async () => JSON.stringify({ id: 'x', name: '缺语义', semantic: { blocks: {}, lines: [] } }),
      } as unknown as File;
      await chooseProjectFile(input, missingSemantic);
      expect(app.store.getDocument()).toBe(before);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('加载工程失败');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('semantic.blocks');

      const unreadable = {
        name: 'unreadable.json',
        type: 'application/json',
        text: async () => {
          throw new Error('模拟读取失败');
        },
      } as unknown as File;
      await chooseProjectFile(input, unreadable);
      expect(app.store.getDocument()).toBe(before);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('加载工程失败');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('模拟读取失败');
      expect(app.store.getDocument().semantic.lines).toHaveLength(3);
    } finally {
      await act(async () => { app.route.set('model'); });
      await dispose();
    }
  });

  it('加载工程：按 format 标签分派 .odem 与旧 .json；未知版本明确报错；告警不静默丢弃', async () => {
    const target = loadedProjectDocument();
    const { app, q, dispose } = await mountApp({ store: createAppStore(observerDocument()) });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const input = q<HTMLInputElement>('[data-testid="load-project-input"]')!;
    try {
      await chooseProjectFile(input, {
        name: 'external.odem',
        type: 'text/plain',
        text: async () => serializeOdem(target),
      } as unknown as File);
      expect(canonicalize(app.store.getDocument())).toEqual(canonicalize(target));
      expect(app.getProjectFilename()).toBe('external.odem');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('工程已加载');

      // 未知格式版本：不静默按旧格式解析，保留当前文档
      const current = app.store.getDocument();
      await chooseProjectFile(input, {
        name: 'future.odem',
        type: 'text/plain',
        text: async () => JSON.stringify({ ...target, format: 'odem-2' }),
      } as unknown as File);
      expect(app.store.getDocument()).toBe(current);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('格式版本');

      // 双向边不一致告警：既有 notice 又有 console.warn
      const odem = JSON.parse(serializeOdem(target)) as {
        semantic: { blocks: Array<{ id: string; in?: Array<Record<string, unknown>>; out?: Array<Record<string, unknown>> }> };
      };
      const source = odem.semantic.blocks.find((block) => block.out && block.out.length > 0)!;
      const dest = odem.semantic.blocks.find((block) => block.id === source.out![0].tb)!;
      dest.in![0].fp = 'half_edited_port';
      await chooseProjectFile(input, {
        name: 'conflict.odem',
        type: 'text/plain',
        text: async () => JSON.stringify(odem),
      } as unknown as File);
      expect(warnSpy).toHaveBeenCalled();
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('格式告警');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('half_edited_port');
      expect(app.getProjectFilename()).toBe('conflict.odem');
    } finally {
      warnSpy.mockRestore();
      await dispose();
    }
  });
});

describe('工程文件管理（系统文件窗口）', () => {
  interface NativeHandle {
    name: string;
    getFile: () => Promise<Blob>;
    createWritable: () => Promise<{
      write: (data: string) => Promise<void>;
      close: () => Promise<void>;
      abort?: () => Promise<void>;
    }>;
    texts: string[];
    aborted: boolean;
  }

  function makeNativeHandle(name: string, initialText = ''): NativeHandle {
    const handle: NativeHandle = {
      name,
      texts: [],
      aborted: false,
      async getFile() {
        return new Blob([handle.texts[handle.texts.length - 1] ?? initialText], {
          type: 'application/json',
        });
      },
      async createWritable() {
        return {
          async write(data: string) {
            handle.texts.push(data);
          },
          async close() {
            // 模拟系统文件落盘
          },
          async abort() {
            handle.aborted = true;
          },
        };
      },
    };
    return handle;
  }

  const FILE_TYPES = [
    { description: 'ODE 工程文件（.odem）', accept: { 'text/plain': ['.odem'] } },
    { description: 'ODE 工程文件（.json）', accept: { 'application/json': ['.json'] } },
  ];

  function stubPickers(
    openImpl: () => Promise<unknown[]>,
    saveImpl: (options?: { suggestedName?: string; types?: unknown }) => Promise<unknown>,
  ) {
    const open = vi.fn(openImpl);
    const saveAs = vi.fn(saveImpl);
    vi.stubGlobal('showOpenFilePicker', open);
    vi.stubGlobal('showSaveFilePicker', saveAs);
    return { open, saveAs };
  }

  it('新建工程：清空当前文档与文件绑定；保存时调用系统另存为窗口；后续保存直接覆盖该文件', async () => {
    const doc = observerDocument();
    const open = vi.fn(async () => [makeNativeHandle('unused.odem')]);
    const target = makeNativeHandle('新建工程.odem');
    const saveAs = vi.fn(async (_suggestedName: string, _options?: unknown) => target);
    vi.stubGlobal('showOpenFilePicker', open);
    vi.stubGlobal('showSaveFilePicker', saveAs);
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      expect(app.supportsSystemFileDialog()).toBe(true);
      expect(app.hasProjectFile()).toBe(false);

      await fireClick(q('[data-testid="file-menu-button"]'));
      expect(q('[data-testid="new-project-button"]')?.textContent).toBe('新建工程');
      await fireClick(q('[data-testid="new-project-button"]'));
      expect(app.store.getDocument().semantic.blocks).toEqual([]);
      expect(app.store.getDocument().semantic.lines).toEqual([]);
      expect(app.getProjectFilename()).toBe('未命名工程.odem');
      expect(app.hasProjectFile()).toBe(false);
      expect(app.store.getHistory().undo).toHaveLength(0);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('已新建工程');

      // 新建工程第一次保存：必须弹出系统另存为窗口
      await act(async () => { app.addBlock(blockRegistry.get('Integrator')!); });
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(saveAs).toHaveBeenCalledTimes(1);
      expect(saveAs.mock.calls[0][0]).toEqual({
        suggestedName: '未命名工程.odem',
        types: FILE_TYPES,
      });
      expect(app.hasProjectFile()).toBe(true);
      expect(app.getProjectFilename()).toBe('新建工程.odem');
      expect(target.texts).toHaveLength(1);
      expect(target.texts[0].startsWith('{"format":"odem-1",')).toBe(true);
      expect(JSON.parse(target.texts[0]).semantic.blocks).toHaveLength(1);
      expect(downloadSpy).not.toHaveBeenCalled();

      // 后续保存直接覆盖同一文件，不再弹窗也不触发下载
      await act(async () => { app.addBlock(blockRegistry.get('Constant')!); });
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(saveAs).toHaveBeenCalledTimes(1);
      expect(target.texts).toHaveLength(2);
      expect(JSON.parse(target.texts[1]).semantic.blocks).toHaveLength(2);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('工程已保存：新建工程.odem');
    } finally {
      await dispose();
    }
  });

  it('加载工程绑定可写句柄：保存原地覆盖；另存为始终调用系统另存为窗口并切换绑定', async () => {
    const doc = observerDocument();
    const opened = makeNativeHandle('examples/demo-model.json', JSON.stringify(doc));
    const savedAs = makeNativeHandle('copies/another.json');
    const { open, saveAs } = stubPickers(
      async () => [opened],
      async () => savedAs,
    );
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { app, q, dispose } = await mountApp({ store: createAppStore(emptyModelDocument()) });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="load-project-button"]'));
      expect(open).toHaveBeenCalledTimes(1);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
      expect(app.hasProjectFile()).toBe(true);
      expect(app.getProjectFilename()).toBe('demo-model.json');

      await act(async () => { app.addBlock(blockRegistry.get('Integrator')!); });
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(opened.texts).toHaveLength(1);
      expect(opened.texts[0]).toBe(serializeProject(app.store.getDocument()));
      expect(JSON.parse(opened.texts[0]).semantic.blocks).toHaveLength(4);
      expect(saveAs).not.toHaveBeenCalled();
      expect(downloadSpy).not.toHaveBeenCalled();

      await act(async () => { app.addBlock(blockRegistry.get('Constant')!); });
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-as-project-button"]'));
      expect(saveAs).toHaveBeenCalledTimes(1);
      expect(app.getProjectFilename()).toBe('another.json');
      expect(savedAs.texts).toHaveLength(1);
      expect(savedAs.texts[0]).toBe(serializeProject(app.store.getDocument()));
      expect(JSON.parse(savedAs.texts[0]).semantic.blocks).toHaveLength(5);
      expect(q('[data-testid="save-as-dialog"]')).toBeNull();

      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(savedAs.texts).toHaveLength(2);
      expect(opened.texts).toHaveLength(1);
      expect(saveAs).toHaveBeenCalledTimes(1);
      expect(downloadSpy).not.toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });

  it('原生打开 .odem 工程并原地覆盖保存为 .odem，另存为 .json 时切换为旧格式序列化', async () => {
    const doc = loadedProjectDocument();
    const opened = makeNativeHandle('examples/demo-model.odem', serializeOdem(doc));
    const savedAs = makeNativeHandle('copies/another.json');
    stubPickers(async () => [opened], async () => savedAs);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { app, q, dispose } = await mountApp({ store: createAppStore(emptyModelDocument()) });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="load-project-button"]'));
      expect(canonicalize(app.store.getDocument())).toEqual(canonicalize(doc));
      expect(app.getProjectFilename()).toBe('demo-model.odem');

      await act(async () => { app.addBlock(blockRegistry.get('Integrator')!); });
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(opened.texts).toHaveLength(1);
      expect(opened.texts[0]).toBe(serializeOdem(app.store.getDocument()));
      expect(app.getProjectFilename()).toBe('demo-model.odem');

      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-as-project-button"]'));
      expect(savedAs.texts).toHaveLength(1);
      expect(savedAs.texts[0]).toBe(serializeProject(app.store.getDocument()));
      expect(app.getProjectFilename()).toBe('another.json');
    } finally {
      await dispose();
    }
  });

  it('取消系统文件窗口不报错、不下载、不改动文档；写入失败时提示错误', async () => {
    const doc = observerDocument();
    const abort = Object.assign(new Error('user cancel'), { name: 'AbortError' });
    const opened = makeNativeHandle('demo.json', JSON.stringify(doc));
    const { saveAs } = stubPickers(
      async () => [opened],
      async () => {
        throw abort;
      },
    );
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(saveAs).toHaveBeenCalledTimes(1);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(app.store.getDocument()).toBe(doc);
      expect(app.hasProjectFile()).toBe(false);
      expect(q('[data-testid="canvas-notice"]')).toBeNull();

      // 绑定句柄后模拟写入失败：保留绑定与文档并给出错误提示
      vi.stubGlobal('showOpenFilePicker', async () => [opened]);
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="load-project-button"]'));
      opened.createWritable = async () => {
        throw new Error('模拟磁盘写入失败');
      };
      await fireClick(q('[data-testid="file-menu-button"]'));
      await fireClick(q('[data-testid="save-project-button"]'));
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('保存工程失败');
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('模拟磁盘写入失败');
      expect(app.hasProjectFile()).toBe(true);
      expect(downloadSpy).not.toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });
});

describe('薄型节点几何契约（Goto / From / Inport / Outport）', () => {
  it('foldEvent move-node / add-block：薄型高度固定 30 且纵向中心吸附格线；普通节点保持原量化', () => {
    const base = emptyModelDocument();
    const document: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'g1', type: 'Goto', params: { tag: 'A' } },
          { id: 'f1', type: 'From', params: { tag: 'A' } },
          { id: 'c1', type: 'Constant', params: { value: 1 } },
        ],
      },
      view: {
        nodes: [
          { id: 'g1', x: 100, y: 45, w: 120, h: 30 },
          { id: 'f1', x: 200, y: 105, w: 120, h: 30 },
          { id: 'c1', x: 40, y: 40, w: 120, h: 40 },
        ],
        edges: [],
      },
    };
    const context = { document, registry: blockRegistry };
    const moved = foldEvent(
      {
        type: 'move-node',
        nodes: [
          { id: 'g1', x: 137, y: 93, h: 40 },
          { id: 'f1', x: 233 },
          { id: 'c1', x: 41, y: 58 },
        ],
      },
      { context },
    );
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ kind: 'move-node', target: 'view' });
    // g1: 中心按当前高度 40 计算 round((93+20)/20)*20=120 → y=120-15=105，h 覆盖为 30
    // f1: 仅 x 变化，y 不输出
    // c1: Constant 已归入薄型，当前高度 40 计算 round((58+20)/20)*20=80 → y=80-15=65，h 覆盖为 30
    expect(moved[0].payload).toEqual({
      nodes: [
        { id: 'g1', x: 140, y: 105, h: 30 },
        { id: 'f1', x: 240, h: 30 },
        { id: 'c1', x: 40, y: 65, h: 30 },
      ],
    });

    // add-block 薄型：x 网格量化，y 按中心格线定位（center=60 → y=45）并写入 h=30
    const added = foldEvent(
      { type: 'add-block', id: 'g2', blockType: 'Goto', params: { tag: 'B' }, x: 7, y: 53 },
      { context },
    );
    expect(added[0].payload).toMatchObject({ x: 0, y: 45, h: 30 });
    // y 缺省时不写 x/y，由 selector 默认布局处理；h=30 仍写入
    const noPos = foldEvent(
      { type: 'add-block', id: 'f2', blockType: 'From', params: { tag: 'B' } },
      { context },
    );
    expect(noPos[0].payload).toMatchObject({ h: 30 });
    expect(noPos[0].payload).not.toHaveProperty('x');
    expect(noPos[0].payload).not.toHaveProperty('y');
  });

  it('foldEvent add-block 折出的薄型几何可直接落入视图：h=30、y 中心格线', () => {
    const base = emptyModelDocument();
    const store = createAppStore(base);
    const cmd = foldEvent(
      { type: 'add-block', id: 'g10', blockType: 'Goto', params: { tag: 'B' }, x: 7, y: 53 },
      { context: { document: store.getDocument(), registry: blockRegistry } },
    )[0];
    store.dispatch(cmd);
    expect(store.getView()!.nodes!.find((node) => node.id === 'g10')).toMatchObject({
      x: 0,
      y: 45,
      h: 30,
    });
  });

  it('薄型节点贴合放置：addBlockAt 允许与已有薄型节点零净距相邻且中心保持格线', async () => {
    const { app, dispose } = await mountApp();
    try {
      const goto = blockRegistry.get('Goto')!;
      let first = '';
      let second = '';
      await act(async () => {
        first = app.addBlockAt(goto, { x: 40, y: 40 });
        second = app.addBlockAt(goto, { x: 160, y: 40 });
      });
      const nodeOf = (id: string) => app.store.getView()!.nodes!.find((n) => n.id === id)!;
      expect(nodeOf(first)).toMatchObject({ x: 40, y: 45, w: 120, h: 30 });
      expect(nodeOf(second)).toMatchObject({ x: 160, y: 45, w: 120, h: 30 });
    } finally {
      await dispose();
    }
  });
});

/* ---------------------- 多选整体编辑：整组删除 / 整组复制 ---------------------- */

function groupDocFixture(): ModelDocument {
  return {
    schemaVersion: '0.2',
    id: 'mdl_multi',
    name: '多选整体编辑测试',
    semantic: {
      blocks: [
        { id: 'c1', type: 'Compute', params: { body: 'def f(u):\n    return mul(u, 2)' } },
        { id: 'i1', type: 'Integrator', params: { x0: 0 } },
        { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return add(u, 1)' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'c1', port: 'y' }, to: { block: 'i1', port: 'dx/dt' } },
        { id: 'l2', from: { block: 'i1', port: 'x' }, to: { block: 'c2', port: 'u' } },
      ],
      boundaries: { inputs: [], constants: {} },
      config: { solver: { type: 'fixed-step-euler', h: 0.01 }, probes: [] },
    },
    view: {
      nodes: [
        { id: 'c1', x: 40, y: 40, w: 160, h: 80, label: '主计算 c1', style: 'accent' },
        { id: 'i1', x: 260, y: 40, w: 160, h: 80 },
        { id: 'c2', x: 480, y: 40, w: 160, h: 80 },
      ],
      edges: [{ id: 'l1' }, { id: 'l2' }],
      annotations: [],
    },
  };
}

describe('多选整体编辑：整组删除 / 整组复制（工具条与快捷键）', () => {
  it('多选删除：工具条“删除选中”一步删除全部选中模块及其关联连线，一次撤销恢复整组', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(groupDocFixture()) });
    try {
      const before = structuredClone(app.store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection(['c1', 'i1']);
      });
      const deleteButton = q('[data-testid="delete-selected-button"]') as HTMLButtonElement;
      expect(deleteButton.disabled).toBe(false);
      await fireClick(deleteButton);
      const doc = app.store.getDocument();
      expect(doc.semantic.blocks.map((block) => block.id)).toEqual(['c2']);
      // c1/i1 的关联连线（l1、l2）一并删除
      expect(doc.semantic.lines).toEqual([]);
      expect(doc.view?.nodes?.map((node) => node.id)).toEqual(['c2']);
      expect(doc.view?.edges ?? []).toEqual([]);
      expect(selectionStore.getState().selectedIds).toEqual([]);
      expect(app.store.getHistory().undo).toHaveLength(1);
      expect(app.store.getHistory().redo).toHaveLength(0);

      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument()).toEqual(before);
      await act(async () => {
        app.redo();
      });
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['c2']);
    } finally {
      await dispose();
    }
  });

  it('多选 Delete / Backspace 键走同一批量删除：一次撤销恢复全部模块与连线', async () => {
    const { app, dispose } = await mountApp({ store: createAppStore(groupDocFixture()) });
    try {
      const before = structuredClone(app.store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection(['c1', 'i1']);
      });
      const del = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true });
      await act(async () => {
        window.dispatchEvent(del);
      });
      expect(del.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['c2']);
      expect(app.store.getDocument().semantic.lines).toEqual([]);
      expect(app.store.getHistory().undo).toHaveLength(1);

      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument()).toEqual(before);
      // Backspace 同样生效（输入框之外）
      await act(async () => {
        selectionStore.getState().setSelection(['c2']);
      });
      const backspace = new KeyboardEvent('keydown', {
        key: 'Backspace',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        window.dispatchEvent(backspace);
      });
      expect(backspace.defaultPrevented).toBe(true);
      expect(app.store.getDocument().semantic.blocks.map((block) => block.id)).toEqual(['c1', 'i1']);
    } finally {
      await dispose();
    }
  });

  it('多选复制：工具条“复制模块”整组复制（内部连线/相对位置/新 ID/新副本选中），一次撤销移除整组', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(groupDocFixture()) });
    try {
      const initial = structuredClone(app.store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection(['c1', 'i1']);
      });
      const duplicateButton = q('[data-testid="duplicate-button"]') as HTMLButtonElement;
      expect(duplicateButton.disabled).toBe(false);
      await fireClick(duplicateButton);
      const doc = app.store.getDocument();
      expect(doc.semantic.blocks.map((block) => block.id)).toEqual([
        'c1',
        'i1',
        'c2',
        'Compute-1',
        'Integrator-1',
      ]);
      // 仅内部连线 l1（c1→i1）随组复制；跨出选中集合的 l2 不复制
      expect(doc.semantic.lines.map((line) => line.id)).toEqual(['l1', 'l2', 'line-1']);
      const copied = doc.semantic.lines.find((line) => line.id === 'line-1')!;
      expect(copied.from).toEqual({ block: 'Compute-1', port: 'y' });
      expect(copied.to).toEqual({ block: 'Integrator-1', port: 'dx/dt' });
      expect(doc.view?.edges?.some((edge) => edge.id === 'line-1')).toBe(true);
      // 新副本全部被选中
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1', 'Integrator-1']);
      expect(selectionStore.getState().selectedEdgeIds).toEqual([]);
      const nodeOf = (id: string) => doc.view!.nodes!.find((node) => node.id === id)!;
      // 相对位置保持，且不与任何原块重叠/贴死（净距 ≥ 一格）
      const deltaX = nodeOf('Compute-1').x - nodeOf('c1').x;
      const deltaY = nodeOf('Compute-1').y - nodeOf('c1').y;
      expect(nodeOf('Integrator-1').x - nodeOf('i1').x).toBe(deltaX);
      expect(nodeOf('Integrator-1').y - nodeOf('i1').y).toBe(deltaY);
      for (const id of ['Compute-1', 'Integrator-1']) {
        const copy = nodeOf(id);
        for (const origin of ['c1', 'i1', 'c2']) {
          const rect = nodeOf(origin);
          const apart =
            copy.x + (copy.w ?? 160) + 20 <= rect.x ||
            copy.x >= rect.x + (rect.w ?? 160) + 20 ||
            copy.y + (copy.h ?? 80) + 20 <= rect.y ||
            copy.y >= rect.y + (rect.h ?? 80) + 20;
          expect(apart, `${id} 与 ${origin} 应保持网格净距`).toBe(true);
        }
      }
      // 外观深拷贝：label 中旧 ID 替换为新 ID，params 独立
      expect(nodeOf('Compute-1').label).toBe('主计算 Compute-1');
      expect(nodeOf('Compute-1').style).toBe('accent');
      // 整组复制只占一步历史
      expect(app.store.getHistory().undo).toHaveLength(1);
      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument()).toEqual(initial);
      expect(app.store.getDocument().semantic.blocks).toHaveLength(3);
    } finally {
      await dispose();
    }
  });

  it('多选 Ctrl+D 整组复制；未选中时不复制；随后一次撤销还原', async () => {
    const { app, dispose } = await mountApp({ store: createAppStore(groupDocFixture()) });
    try {
      const initial = structuredClone(app.store.getDocument());
      // 未选中：Ctrl+D 不产生任何变化
      const idle = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => {
        window.dispatchEvent(idle);
      });
      expect(app.store.getDocument()).toEqual(initial);

      await act(async () => {
        selectionStore.getState().setSelection(['c1', 'i1']);
      });
      const ctrlD = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => {
        window.dispatchEvent(ctrlD);
      });
      expect(ctrlD.defaultPrevented).toBe(true);
      const doc = app.store.getDocument();
      expect(doc.semantic.blocks.map((block) => block.id)).toEqual([
        'c1',
        'i1',
        'c2',
        'Compute-1',
        'Integrator-1',
      ]);
      expect(doc.semantic.lines.map((line) => line.id)).toEqual(['l1', 'l2', 'line-1']);
      expect(selectionStore.getState().selectedIds).toEqual(['Compute-1', 'Integrator-1']);
      expect(app.store.getHistory().undo).toHaveLength(1);

      // 再按一次 Ctrl+D：复制当前选中的副本（相对位置/内部连线继续沿用），ID 递增
      const again = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => {
        window.dispatchEvent(again);
      });
      const twice = app.store.getDocument();
      expect(twice.semantic.blocks).toHaveLength(7);
      expect(selectionStore.getState().selectedIds).toHaveLength(2);
      expect(selectionStore.getState().selectedIds[0]).toBe('Compute-2');
      expect(twice.semantic.lines.filter((line) => line.id.startsWith('line-'))).toHaveLength(2);

      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(5);
      await act(async () => {
        app.undo();
      });
      expect(app.store.getDocument()).toEqual(initial);
    } finally {
      await dispose();
    }
  });
});

describe('模型库接线与 API 委派', () => {
  const subsystemAsset = {
    schemaVersion: 1,
    id: 'sub_demo',
    kind: 'subsystem',
    name: '演示子模块',
    definition: {
      name: '演示子模块',
      blocks: [
        { id: 'in1', type: 'Inport', params: { name: 'u' } },
        { id: 'g1', type: 'Compute', params: { body: 'def f(u):\n    return u * 2' } },
        { id: 'out1', type: 'Outport', params: { name: 'y' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'in1', port: 'y' }, to: { block: 'g1', port: 'u' } },
        { id: 'l2', from: { block: 'g1', port: 'y' }, to: { block: 'out1', port: 'u' } },
      ],
    },
    view: {
      nodes: [
        { id: 'in1', x: 0, y: 45, w: 120, h: 30 },
        { id: 'g1', x: 160, y: 20, w: 160, h: 80 },
        { id: 'out1', x: 360, y: 45, w: 120, h: 30 },
      ],
      edges: [{ id: 'l1' }, { id: 'l2' }],
      annotations: [],
    },
  };
  const templateAsset = {
    schemaVersion: 1,
    id: 'tpl_demo',
    kind: 'template',
    name: '模板工程',
    document: {
      ...emptyModelDocument(),
      name: '模板工程',
      semantic: {
        ...emptyModelDocument().semantic,
        blocks: [{ id: 'tpl_b1', type: 'Compute', params: { body: 'def f(u):\n    return u' } }],
      },
    },
  };

  interface MockResponse {
    status?: number;
    body: unknown;
  }
  function stubLibraryFetch(handler: (url: string, init?: RequestInit) => MockResponse) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const result = handler(url, init);
      const status = result.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => result.body,
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fn);
    return calls;
  }

  it('#/library 渲染 LibraryPage 并通过同源 /api/library 委派 CRUD；失败经 notice 提示且不吞异常', async () => {
    let failList = false;
    const calls = stubLibraryFetch((url, init) => {
      if (url === '/api/library' && (!init?.method || init.method === 'GET')) {
        if (failList) return { status: 500, body: { error: '后端异常' } };
        return {
          body: {
            assets: [
              {
                id: 'sub_demo',
                kind: 'subsystem',
                name: '演示子模块',
                blocks: 3,
                lines: 2,
                ports: ['in:u', 'out:y'],
                parameters: 0,
                validation: { ok: true, diagnostics: [] },
              },
            ],
          },
        };
      }
      if (url === '/api/library' && init?.method === 'POST') return { status: 201, body: subsystemAsset };
      if (url === '/api/library/sub_demo' && init?.method === 'PUT') return { body: subsystemAsset };
      if (url === '/api/library/sub_demo' && init?.method === 'DELETE') return { body: { ok: true } };
      if (url === '/api/library/sub_demo') return { body: subsystemAsset };
      return { status: 500, body: { error: '后端异常' } };
    });
    const { app, q, dispose } = await mountApp();
    try {
      await act(async () => { app.route.set('library'); });
      expect(q('[data-testid="app-root"]')?.getAttribute('data-page')).toBe('library');
      expect(q('[data-testid="page-library"]')).not.toBeNull();
      expect(q('[data-testid="nav-library"]')?.getAttribute('aria-current')).toBe('page');
      expect(q('[data-testid="editor-canvas"]')).toBeNull();
      expect(q('[data-testid="lib-item-name"]')?.textContent).toBe('演示子模块');
      expect(calls[0]?.url).toBe('/api/library');

      await act(async () => {
        expect(await app.getLibraryAsset('sub_demo')).toMatchObject({ id: 'sub_demo', kind: 'subsystem' });
        expect(await app.createLibraryAsset(subsystemAsset as never)).toMatchObject({ id: 'sub_demo' });
        expect(await app.updateLibraryAsset('sub_demo', subsystemAsset as never)).toMatchObject({ id: 'sub_demo' });
        await app.deleteLibraryAsset('sub_demo');
      });
      const requests = calls.map((call) => `${call.init?.method ?? 'GET'} ${call.url}`);
      expect(requests).toContain('GET /api/library/sub_demo');
      expect(requests).toContain('POST /api/library');
      expect(requests).toContain('PUT /api/library/sub_demo');
      expect(requests).toContain('DELETE /api/library/sub_demo');

      failList = true;
      await act(async () => {
        await expect(app.listLibraryAssets()).rejects.toThrow(/HTTP 500：后端异常/);
      });
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('读取模型库失败：HTTP 500：后端异常');
    } finally {
      await dispose();
    }
  });

  it('placeLibraryAsset 放置独立定义树、切回建模页并选中新实例，不触发编译/运行', async () => {
    const calls = stubLibraryFetch(() => ({ body: subsystemAsset }));
    const store = createAppStore();
    const { app, q, dispose } = await mountApp({ store });
    try {
      await act(async () => { app.route.set('model'); });
      calls.length = 0;
      const before = structuredClone(store.getDocument());
      await act(async () => { await app.placeLibraryAsset('sub_demo'); });
      expect(app.route.get()).toBe('model');
      expect(q('[data-testid="page-model"]')).not.toBeNull();
      expect(selectionStore.getState().selectedIds).toEqual(['Subsystem-1']);
      const doc = store.getDocument();
      expect(doc.semantic.blocks).toHaveLength(1);
      expect(doc.semantic.blocks[0]).toMatchObject({
        id: 'Subsystem-1',
        type: 'Subsystem',
        params: { definition: 'sub-1' },
      });
      expect(doc.semantic.subsystems?.['sub-1']?.name).toBe('演示子模块');
      expect(doc.semantic.subsystems?.['sub-1']?.blocks.map((b) => b.id)).toEqual([
        'Subsystem-1/in1',
        'Subsystem-1/g1',
        'Subsystem-1/out1',
      ]);
      expect(doc.view?.nodes?.find((n) => n.id === 'Subsystem-1')?.label).toBe('演示子模块');
      expect(doc.view?.subsystems?.['sub-1']?.nodes).toHaveLength(3);
      expect(calls).toEqual([{ url: '/api/library/sub_demo', init: undefined }]);
      expect(app.modelUi.getState().compile).toBe('dirty');

      await act(async () => { app.undo(); });
      expect(store.getDocument()).toEqual(before);
    } finally {
      await dispose();
    }
  });

  it('loadTemplateAsset 替换当前工程并切回建模页，不触发编译/运行', async () => {
    const calls = stubLibraryFetch(() => ({ body: templateAsset }));
    const store = createAppStore();
    const { app, q, dispose } = await mountApp({ store });
    try {
      await act(async () => { app.route.set('library'); });
      await act(async () => { await app.loadTemplateAsset('tpl_demo'); });
      expect(app.route.get()).toBe('model');
      expect(q('[data-testid="page-library"]')).toBeNull();
      expect(store.getDocument().name).toBe('模板工程');
      expect(store.getDocument().semantic.blocks.map((b) => b.id)).toEqual(['tpl_b1']);
      expect(calls.map((call) => call.url)).toEqual(['/api/library', '/api/library/tpl_demo']);
      expect(app.modelUi.getState().compile).toBe('dirty');
    } finally {
      await dispose();
    }
  });

  it('saveSelectionAsAsset 复用打包命令生成定义与视图并 POST /api/library，不改动当前工程', async () => {
    const base = emptyModelDocument();
    const doc: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
          { id: 'b1', type: 'Compute', params: { body: 'def f(u):\n    return u * 2' } },
          { id: 'b2', type: 'Compute', params: { body: 'def f(u):\n    return u + 1' } },
          { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        ],
        lines: [
          { id: 'l0', from: { block: 'src', port: 'y' }, to: { block: 'b1', port: 'u' } },
          { id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'u' } },
          { id: 'l2', from: { block: 'b2', port: 'y' }, to: { block: 'dst', port: 'u' } },
        ],
      },
      view: {
        nodes: [
          { id: 'src', x: -160, y: 40, w: 160, h: 80 },
          { id: 'b1', x: 40, y: 40, w: 160, h: 80 },
          { id: 'b2', x: 240, y: 40, w: 160, h: 80 },
          { id: 'dst', x: 440, y: 40, w: 160, h: 80 },
        ],
        edges: [{ id: 'l0' }, { id: 'l1' }, { id: 'l2' }],
        annotations: [],
      },
    };
    const calls = stubLibraryFetch(() => ({ status: 201, body: subsystemAsset }));
    const store = createAppStore(doc);
    const { app, dispose } = await mountApp({ store });
    try {
      await act(async () => { app.route.set('model'); });
      calls.length = 0;
      const before = structuredClone(store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection(['b1', 'b2'], []);
      });
      let created: Awaited<ReturnType<typeof app.saveSelectionAsAsset>> | undefined;
      await act(async () => {
        created = await app.saveSelectionAsAsset('我的收藏', '测试分类');
      });
      expect(created).toMatchObject({ id: 'sub_demo' });
      expect(created).toBeDefined();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe('/api/library');
      expect(calls[0]?.init?.method).toBe('POST');
      const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({ schemaVersion: 1, kind: 'subsystem', name: '我的收藏', category: '测试分类' });
      const definition = body.definition as { blocks: Array<{ type: string }>; lines: unknown[] };
      expect(definition.blocks.map((b) => b.type).sort()).toEqual(['Compute', 'Compute', 'Inport', 'Outport']);
      expect(body.view).toBeDefined();
      // 打包仅在临时 store 演算：当前文档与撤销历史不变
      expect(store.getDocument()).toEqual(before);
      expect(store.getHistory().undo).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it('放置非子模块资产或加载非模板资产时给出 notice 并抛出，不改动文档', async () => {
    stubLibraryFetch(() => ({ body: templateAsset }));
    const store = createAppStore();
    const { app, q, dispose } = await mountApp({ store });
    try {
      const before = structuredClone(store.getDocument());
      await act(async () => {
        await expect(app.placeLibraryAsset('tpl_demo')).rejects.toThrow(/不是子模块/);
      });
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('放置模型库子模块失败');
      expect(store.getDocument()).toEqual(before);
      await act(async () => {
        await expect(app.loadTemplateAsset('tpl_demo')).resolves.toBeUndefined();
      });
      stubLibraryFetch(() => ({ body: subsystemAsset }));
      await act(async () => {
        await expect(app.loadTemplateAsset('sub_demo')).rejects.toThrow(/不是模板/);
      });
      expect(store.getDocument().name).toBe('模板工程');
    } finally {
      await dispose();
    }
  });
});

describe('加载工程补齐视图节点', () => {
  it('加载缺 view.subsystems 的 demo-codegen 工程：补齐子模块 view.nodes 后 move-node 生效', async () => {
    const raw = readFileSync(resolve(process.cwd(), 'examples/demo-codegen.json'), 'utf8');
    const doc = JSON.parse(raw) as ModelDocument;
    expect(doc.view?.subsystems).toBeUndefined();
    const store = createAppStore();
    const { app, dispose } = await mountApp({ store });
    try {
      await act(async () => {
        app.loadProject(doc);
      });
      const loaded = store.getDocument();
      const def = loaded.semantic.subsystems?.def_ctrl;
      expect(def).toBeDefined();
      const scoped = { ...loaded.semantic, blocks: def!.blocks, lines: def!.lines };
      const expected = buildCanvasModel(scoped, undefined, blockRegistry).nodes.map((node) => ({
        id: node.id,
        x: node.x,
        y: node.y,
        w: node.w,
        h: node.h,
      }));
      expect(loaded.view?.subsystems?.def_ctrl?.nodes).toEqual(expected);
      const hashBefore = store.getStateStore().getState().semanticHash;
      const first = expected[0]!;
      store.dispatch({
        kind: 'move-node',
        target: 'view',
        scope: 'def_ctrl',
        payload: { id: first.id, x: first.x + 20, y: first.y },
      });
      expect(
        store.getDocument().view?.subsystems?.def_ctrl?.nodes?.find((node) => node.id === first.id),
      ).toMatchObject({ x: first.x + 20, y: first.y });
      expect(store.getStateStore().getState().semanticHash).toBe(hashBefore);
    } finally {
      await dispose();
    }
  });
});

describe('选中信号线拆分为 local Goto/From', () => {
  it('仅选中一条连线时工具条可用；点击后原子拆分，一步撤销/重做还原', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'c1', type: 'Constant', params: { value: 2 } },
          { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return u + 1' } },
        ],
        lines: [
          { id: 'L1', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'u' }, signal: 'sigA' },
        ],
      },
      view: {
        nodes: [
          { id: 'c1', x: 0, y: 0, w: 120, h: 40 },
          { id: 'c2', x: 400, y: 0, w: 160, h: 80 },
        ],
        edges: [{ id: 'L1' }],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      const splitButton = q('[data-testid="split-edge-button"]') as HTMLButtonElement;
      expect(splitButton.disabled).toBe(true);
      const before = JSON.stringify(app.store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection([], ['L1']);
      });
      expect(splitButton.disabled).toBe(false);
      await fireClick(splitButton);

      const doc = app.store.getDocument();
      expect(doc.semantic.blocks).toHaveLength(4);
      const gotoBlock = doc.semantic.blocks.find((block) => block.type === 'Goto');
      const fromBlock = doc.semantic.blocks.find((block) => block.type === 'From');
      expect(gotoBlock?.params).toEqual({ tag: 'sig_1', scope: 'local' });
      expect(fromBlock?.params).toEqual({ tag: 'sig_1' });
      expect(doc.semantic.lines).toHaveLength(2);
      expect(doc.semantic.lines[0]).toMatchObject({
        from: { block: 'c1', port: 'y' },
        to: { block: gotoBlock?.id, port: 'u' },
      });
      expect(doc.semantic.lines[1]).toMatchObject({
        from: { block: fromBlock?.id, port: 'y' },
        to: { block: 'c2', port: 'u' },
        signal: 'sigA',
      });
      expect(doc.view?.edges).toHaveLength(2);
      expect(doc.view?.nodes?.map((node) => node.id)).toEqual(
        expect.arrayContaining([gotoBlock?.id, fromBlock?.id]),
      );
      // 薄型节点：高 30、纵向中心落在格线上
      for (const id of [gotoBlock?.id, fromBlock?.id]) {
        const node = doc.view?.nodes?.find((item) => item.id === id);
        expect(node?.h).toBe(30);
        expect(((node?.y ?? 0) + 15) % 20).toBe(0);
      }
      expect(splitButton.disabled).toBe(true);

      await act(async () => { app.undo(); });
      expect(JSON.stringify(app.store.getDocument())).toBe(before);
      await act(async () => { app.redo(); });
      expect(app.store.getDocument().semantic.blocks).toHaveLength(4);
    } finally {
      await dispose();
    }
  });

  it('选中一条线时拆分层级内所有同源线：1 个共享 Goto + 每线 1 个 From，一步撤销', async () => {
    const base = emptyModelDocument();
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'c1', type: 'Constant', params: { value: 2 } },
          { id: 'c2', type: 'Compute', params: { body: 'def f(u):\n    return u + 1' } },
          { id: 'c3', type: 'Compute', params: { body: 'def f(u):\n    return u * 3' } },
          { id: 'c4', type: 'Constant', params: { value: 5 } },
        ],
        lines: [
          { id: 'L1', from: { block: 'c1', port: 'y' }, to: { block: 'c2', port: 'u' }, signal: 'sigA' },
          { id: 'L2', from: { block: 'c1', port: 'y' }, to: { block: 'c3', port: 'u' }, signal: 'sigB' },
          { id: 'L3', from: { block: 'c4', port: 'y' }, to: { block: 'c2', port: 'u' }, signal: 'sigC' },
        ],
      },
      view: {
        nodes: [
          { id: 'c1', x: 0, y: 0, w: 120, h: 40 },
          { id: 'c2', x: 400, y: 0, w: 160, h: 80 },
          { id: 'c3', x: 400, y: 160, w: 160, h: 80 },
          { id: 'c4', x: 0, y: 160, w: 120, h: 40 },
        ],
        edges: [{ id: 'L1' }, { id: 'L2' }, { id: 'L3' }],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      const before = JSON.stringify(app.store.getDocument());
      await act(async () => {
        selectionStore.getState().setSelection([], ['L2']);
      });
      await fireClick(q('[data-testid="split-edge-button"]'));

      const doc = app.store.getDocument();
      const gotoBlocks = doc.semantic.blocks.filter((block) => block.type === 'Goto');
      const fromBlocks = doc.semantic.blocks.filter((block) => block.type === 'From');
      expect(gotoBlocks).toHaveLength(1);
      expect(gotoBlocks[0]?.params).toEqual({ tag: 'sig_1', scope: 'local' });
      expect(fromBlocks).toHaveLength(2);
      expect(fromBlocks.every((block) => block.params.tag === 'sig_1')).toBe(true);

      // 仅 L1/L2 被拆，L3 保持原样；同源输入合并为 1 条进入 Goto，属性取选中线 L2
      const lines = doc.semantic.lines;
      expect(lines).toHaveLength(4);
      expect(lines.find((line) => line.to.block === gotoBlocks[0]?.id)).toMatchObject({
        from: { block: 'c1', port: 'y' },
        to: { port: 'u' },
        signal: 'sigB',
      });
      const outputs = lines.filter((line) => fromBlocks.some((block) => block.id === line.from.block));
      expect(outputs).toHaveLength(2);
      expect(outputs.map((line) => line.to.block)).toEqual(expect.arrayContaining(['c2', 'c3']));
      expect(outputs.find((line) => line.to.block === 'c2')?.signal).toBe('sigA');
      expect(outputs.find((line) => line.to.block === 'c3')?.signal).toBe('sigB');
      expect(lines.find((line) => line.signal === 'sigC')).toMatchObject({
        from: { block: 'c4', port: 'y' },
        to: { block: 'c2', port: 'u' },
      });
      expect(doc.view?.edges).toHaveLength(4);
      expect(doc.view?.nodes?.filter((node) => fromBlocks.some((block) => block.id === node.id)))
        .toHaveLength(2);

      await act(async () => { app.undo(); });
      expect(JSON.stringify(app.store.getDocument())).toBe(before);
    } finally {
      await dispose();
    }
  });

  it('批量拆分后画布保持严格可路由，所有模块不会被全局移动门禁锁死', async () => {
    const raw = readFileSync(resolve(process.cwd(), 'examples/demo-model.json'), 'utf8');
    const doc = JSON.parse(raw) as ModelDocument;
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      const beforeCanvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
      await act(async () => {
        selectionStore.getState().setSelection([], ['L0']);
      });
      await fireClick(q('[data-testid="split-edge-button"]'));
      const after = app.store.getDocument();
      expect(after.semantic.blocks.filter((block) => block.type === 'Goto')).toHaveLength(1);
      expect(after.semantic.blocks.filter((block) => block.type === 'From')).toHaveLength(2);
      const canvas = buildCanvasModel(after.semantic, after.view, blockRegistry);
      // Goto 紧邻源输出端口右侧，每个 From 紧邻各自目标输入端口左侧（受画布左界约束时贴边）
      const gotoNode = after.view?.nodes?.find((node) => node.id === 'Goto-1');
      expect(gotoNode).toBeDefined();
      expect(gotoNode!.x).toBeGreaterThan(40 + 160);
      expect(gotoNode!.x - (40 + 160)).toBeLessThanOrEqual(4 * GRID_SIZE);
      expect(Math.abs(gotoNode!.y + (gotoNode!.h ?? 30) / 2 - 240)).toBeLessThanOrEqual(3 * GRID_SIZE);
      for (const [fromId, inputX, inputY] of [['From-1', 260, 240], ['From-2', 40, 360]] as const) {
        const fromNode = after.view?.nodes?.find((node) => node.id === fromId);
        expect(fromNode).toBeDefined();
        const fromW = fromNode!.w ?? 120;
        expect(fromNode!.x + fromW).toBeLessThanOrEqual(Math.max(inputX, fromW));
        expect(inputX - (fromNode!.x + fromW)).toBeLessThanOrEqual(4 * GRID_SIZE);
        expect(Math.abs(fromNode!.y + (fromNode!.h ?? 30) / 2 - inputY)).toBeLessThanOrEqual(3 * GRID_SIZE);
      }
      // 拆分前可移动的模块在拆分后仍可移动（全局路由可行性门禁不得锁死画布）
      for (const node of beforeCanvas.nodes) {
        const expected = isCanvasMoveFeasible(beforeCanvas, [{ id: node.id, x: node.x + 20 }]);
        expect(isCanvasMoveFeasible(canvas, [{ id: node.id, x: node.x + 20 }])).toBe(expected);
      }
    } finally {
      await dispose();
    }
  });

  it('密集扇出（源与多目标之间仅 60px 通道）仍可拆分且保持严格可路由', async () => {
    const base = emptyModelDocument();
    const targets = [0, 1, 2, 3, 4].map((i) => ({
      id: `t${String(i)}`,
      type: 'Compute' as const,
      params: { body: 'def f(u):\n    return u + 1' },
    }));
    const lines = targets.map((target, i) => ({
      id: `F${String(i)}`,
      from: { block: 's', port: 'y' },
      to: { block: target.id, port: 'u' },
      signal: `sig${String(i)}`,
    }));
    const initial: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [{ id: 's', type: 'Constant', params: { value: 1 } }, ...targets],
        lines,
      },
      view: {
        nodes: [
          // Constant 为薄型节点：高 30、纵向中心落在格线上
          { id: 's', x: 40, y: 225, w: 120, h: 30 },
          ...targets.map((target, i) => ({ id: target.id, x: 260, y: i * 140, w: 160, h: 80 })),
        ],
        edges: lines.map((line) => ({ id: line.id })),
      },
    };
    const beforeCanvas = buildCanvasModel(initial.semantic, initial.view, blockRegistry);
    expect(beforeCanvas.nodes.every((node) =>
      isCanvasMoveFeasible(beforeCanvas, [{ id: node.id, x: node.x + 20 }]))).toBe(true);
    const { app, q, dispose } = await mountApp({ store: createAppStore(initial) });
    try {
      await act(async () => {
        selectionStore.getState().setSelection([], ['F0']);
      });
      await fireClick(q('[data-testid="split-edge-button"]'));
      const after = app.store.getDocument();
      expect(after.semantic.blocks.filter((block) => block.type === 'Goto')).toHaveLength(1);
      expect(after.semantic.blocks.filter((block) => block.type === 'From')).toHaveLength(5);
      const canvas = buildCanvasModel(after.semantic, after.view, blockRegistry);
      expect(isRoutingFeasible(canvas.nodes, canvas.edges, { grid: GRID_SIZE })).toBe(true);
      // 原有模块仍可移动，不被全局移动门禁锁死
      for (const node of beforeCanvas.nodes) {
        const expected = isCanvasMoveFeasible(beforeCanvas, [{ id: node.id, x: node.x + 20 }]);
        expect(isCanvasMoveFeasible(canvas, [{ id: node.id, x: node.x + 20 }])).toBe(expected);
      }
    } finally {
      await dispose();
    }
  });
});

describe('Goto 改名同步 From 确认弹窗', () => {
  function renameDocument(): ModelDocument {
    const base = emptyModelDocument();
    return {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'g1', type: 'Goto', params: { tag: 'old', scope: 'local' } },
          { id: 'f1', type: 'From', params: { tag: 'old' } },
          { id: 'f2', type: 'From', params: { tag: 'other' } },
          { id: 'sub1', type: 'Subsystem', params: { definition: 'def1' } },
        ],
        lines: [],
        subsystems: {
          def1: {
            blocks: [{ id: 'f_inner', type: 'From', params: { tag: 'old' } }],
            lines: [],
          },
        },
      },
      view: {
        nodes: [
          { id: 'g1', x: 0, y: 5, w: 120, h: 30 },
          { id: 'f1', x: 200, y: 5, w: 120, h: 30 },
          { id: 'f2', x: 400, y: 5, w: 120, h: 30 },
          { id: 'sub1', x: 600, y: 0, w: 160, h: 80 },
        ],
        edges: [],
        subsystems: { def1: { nodes: [], edges: [] } },
      },
    };
  }

  const tagOf = (doc: ModelDocument, blockId: string): string => {
    const block = doc.semantic.blocks.find((item) => item.id === blockId);
    return String((block?.params as Record<string, unknown> | undefined)?.tag ?? '');
  };

  it('Goto 标签名称位于参数框内，输入过程不弹窗，外观折叠区始终位于检查器最末', async () => {
    const { q, dispose } = await mountApp({ store: createAppStore(renameDocument()) });
    try {
      await act(async () => {
        selectionStore.getState().setSelection(['g1'], []);
      });
      const input = q('[data-testid="goto-tag-input"]') as HTMLInputElement;
      expect(q('[data-testid="param-panel"]')?.contains(input)).toBe(true);
      expect(q('[data-testid="goto-tag-field"]')).toBeNull();
      expect(q('#root_scope')).not.toBeNull();
      const appearance = q('[data-testid="block-appearance"]') as HTMLDetailsElement | null;
      expect(appearance).not.toBeNull();
      expect(appearance!.open).toBe(false);
      expect(q('[data-testid="inspector"]')?.lastElementChild).toBe(appearance);

      await setInputValue(input, 'renamed');
      expect(q('[data-testid="goto-rename-dialog"]')).toBeNull();
      await act(async () => {
        input.dispatchEvent(new Event('blur'));
      });
      expect(q('[data-testid="goto-rename-dialog"]')).not.toBeNull();
    } finally {
      await dispose();
    }
  });

  it('改名弹窗询问「是否同步修改所有匹配的from」，选「是」同步匹配 From 且不改其他 From，一步撤销', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(renameDocument()) });
    try {
      await act(async () => {
        selectionStore.getState().setSelection(['g1'], []);
      });
      const input = q('[data-testid="goto-tag-input"]') as HTMLInputElement;
      expect(input).toBeTruthy();
      expect(input.value).toBe('old');
      await setInputValue(input, 'renamed');
      await act(async () => {
        input.dispatchEvent(new Event('blur'));
      });
      expect(q('[data-testid="goto-rename-dialog"]')?.textContent).toContain('是否同步修改所有匹配的from');
      expect(q('[data-testid="goto-rename-detail"]')?.textContent).toContain('匹配 2 个 From');

      await fireClick(q('[data-testid="goto-rename-yes-button"]'));
      expect(q('[data-testid="goto-rename-dialog"]')).toBeNull();
      expect(tagOf(app.store.getDocument(), 'g1')).toBe('renamed');
      expect(tagOf(app.store.getDocument(), 'f1')).toBe('renamed');
      expect(tagOf(app.store.getDocument(), 'f2')).toBe('other');
      expect(String(app.store.getDocument().semantic.subsystems?.def1.blocks[0]?.params.tag)).toBe('renamed');
      await act(async () => { app.undo(); });
      expect(tagOf(app.store.getDocument(), 'g1')).toBe('old');
      expect(tagOf(app.store.getDocument(), 'f1')).toBe('old');
    } finally {
      await dispose();
    }
  });

  it('选「否」仅改 Goto；选「取消」放弃改名并还原输入框', async () => {
    const { app, q, dispose } = await mountApp({ store: createAppStore(renameDocument()) });
    try {
      await act(async () => {
        selectionStore.getState().setSelection(['g1'], []);
      });
      const input = q('[data-testid="goto-tag-input"]') as HTMLInputElement;
      await setInputValue(input, 'only_goto');
      await act(async () => { input.dispatchEvent(new Event('blur')); });
      await fireClick(q('[data-testid="goto-rename-no-button"]'));
      expect(tagOf(app.store.getDocument(), 'g1')).toBe('only_goto');
      expect(tagOf(app.store.getDocument(), 'f1')).toBe('old');

      await setInputValue(input, 'discarded');
      await act(async () => { input.dispatchEvent(new Event('blur')); });
      await fireClick(q('[data-testid="goto-rename-cancel-button"]'));
      expect(tagOf(app.store.getDocument(), 'g1')).toBe('only_goto');
      expect(input.value).toBe('only_goto');
    } finally {
      await dispose();
    }
  });
});

describe('建模页检查器宽度上限放开', () => {
  it('右侧检查器可拖动到 1200px 并受上限约束', async () => {
    const { q, dispose } = await mountApp();
    try {
      const page = q<HTMLElement>('[data-testid="page-model"]');
      expect(page?.style.gridTemplateColumns).toContain('300px');
      const handle = q('[data-testid="panel-resize-right"]');
      const drag = async (from: number, to: number): Promise<void> => {
        await act(async () => {
          handle?.dispatchEvent(
            new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: from }),
          );
        });
        await act(async () => {
          window.dispatchEvent(new MouseEvent('pointermove', { clientX: to }));
        });
        await act(async () => {
          window.dispatchEvent(new MouseEvent('pointerup', { clientX: to }));
        });
      };
      await drag(1000, -200);
      expect(page?.style.gridTemplateColumns).toContain('1200px');
      await drag(1000, -2000);
      expect(page?.style.gridTemplateColumns).toContain('1200px');
    } finally {
      await dispose();
    }
  });
});

describe('画布自动微调', () => {
  it('点击工具条自动微调：小幅对齐端口并消除弯折，语义不变且一步可撤销', async () => {
    const base = emptyModelDocument();
    const doc: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
          { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        ],
        lines: [{ id: 'L0', from: { block: 'src', port: 'y' }, to: { block: 'dst', port: 'u' } }],
      },
      view: {
        nodes: [
          { id: 'src', x: 40, y: 200, w: 160, h: 80 },
          { id: 'dst', x: 260, y: 220, w: 160, h: 80 },
        ],
        edges: [{ id: 'L0' }],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      const hashBefore = app.store.getSemanticHash();
      const canvas = buildCanvasModel(doc.semantic, doc.view, blockRegistry);
      const plan = planAutoAdjust(canvas);
      expect(plan.changed).toBe(true);

      await fireClick(q('[data-testid="auto-adjust-button"]'));
      const after = app.store.getDocument();
      expect(after.semantic).toEqual(doc.semantic);
      expect(app.store.getSemanticHash()).toBe(hashBefore);
      expect(app.store.getHistory().undo.length).toBe(1);
      const afterCanvas = buildCanvasModel(after.semantic, after.view, blockRegistry);
      expect(buildCanvasModel(after.semantic, after.view, blockRegistry).edges[0]?.points).toEqual([]);
      const src = afterCanvas.nodes.find((node) => node.id === 'src')!;
      const dst = afterCanvas.nodes.find((node) => node.id === 'dst')!;
      expect(src.y + (src.h ?? DEFAULT_NODE_HEIGHT) / 2)
        .toBe(dst.y + (dst.h ?? DEFAULT_NODE_HEIGHT) / 2);
      for (const patch of plan.patches) {
        expect(Math.abs(patch.y! - canvas.nodes.find((node) => node.id === patch.id)!.y))
          .toBeLessThanOrEqual(2 * GRID_SIZE);
      }
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('自动微调完成');

      await fireClick(q('[data-testid="undo-button"]'));
      const restored = app.store.getDocument();
      expect(restored.view?.nodes?.find((node) => node.id === 'dst')?.y).toBe(220);
      expect(restored.view?.nodes?.find((node) => node.id === 'src')?.y).toBe(200);
    } finally {
      await dispose();
    }
  });
});

describe('画布按间距比例扩大', () => {
  it('点击工具条「扩大间距」：相对方位不变地拉开模块间距，语义不变且一步可撤销', async () => {
    const base = emptyModelDocument();
    const doc: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
          { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        ],
        lines: [{ id: 'L0', from: { block: 'src', port: 'y' }, to: { block: 'dst', port: 'u' } }],
      },
      view: {
        nodes: [
          { id: 'src', x: 40, y: 200, w: 160, h: 80 },
          { id: 'dst', x: 220, y: 200, w: 160, h: 80 },
        ],
        edges: [{ id: 'L0' }],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      const toolbarButtons = Array.from(
        q('[data-testid="canvas-toolbar"]')?.querySelectorAll('button') ?? [],
      );
      const adjustIndex = toolbarButtons.findIndex(
        (button) => button.getAttribute('data-testid') === 'auto-adjust-button',
      );
      const expandIndex = toolbarButtons.findIndex(
        (button) => button.getAttribute('data-testid') === 'expand-spacing-button',
      );
      expect(adjustIndex).toBeGreaterThanOrEqual(0);
      expect(expandIndex).toBe(adjustIndex + 1);
      expect(toolbarButtons[expandIndex]?.textContent).toBe('扩大间距');

      const hashBefore = app.store.getSemanticHash();
      await fireClick(q('[data-testid="expand-spacing-button"]'));
      const after = app.store.getDocument();
      expect(after.semantic).toEqual(doc.semantic);
      expect(app.store.getSemanticHash()).toBe(hashBefore);
      expect(app.store.getHistory().undo.length).toBe(1);
      const src = after.view?.nodes?.find((node) => node.id === 'src')!;
      const dst = after.view?.nodes?.find((node) => node.id === 'dst')!;
      expect(src.y).toBe(dst.y);
      expect(dst.x - src.x).toBeGreaterThan(220 - 40);
      expect(src.x % GRID_SIZE).toBe(0);
      expect(dst.x % GRID_SIZE).toBe(0);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('扩大间距完成');

      await fireClick(q('[data-testid="undo-button"]'));
      const restored = app.store.getDocument();
      expect(restored.view?.nodes?.find((node) => node.id === 'src')?.x).toBe(40);
      expect(restored.view?.nodes?.find((node) => node.id === 'dst')?.x).toBe(220);
    } finally {
      await dispose();
    }
  });

  it('布局已留出布线通道时点击「扩大间距」不产生任何改动', async () => {
    const base = emptyModelDocument();
    const doc: ModelDocument = {
      ...base,
      semantic: {
        ...base.semantic,
        blocks: [
          { id: 'src', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
          { id: 'dst', type: 'Compute', params: { body: 'def f(u):\n    return u' } },
        ],
        lines: [{ id: 'L0', from: { block: 'src', port: 'y' }, to: { block: 'dst', port: 'u' } }],
      },
      view: {
        nodes: [
          { id: 'src', x: 40, y: 200, w: 160, h: 80 },
          { id: 'dst', x: 280, y: 200, w: 160, h: 80 },
        ],
        edges: [{ id: 'L0' }],
      },
    };
    const { app, q, dispose } = await mountApp({ store: createAppStore(doc) });
    try {
      await fireClick(q('[data-testid="expand-spacing-button"]'));
      expect(app.store.getDocument().view?.nodes).toEqual(doc.view?.nodes);
      expect(app.store.getHistory().undo.length).toBe(0);
      expect(q('[data-testid="canvas-notice"]')?.textContent).toContain('无需扩大间距');
    } finally {
      await dispose();
    }
  });
});

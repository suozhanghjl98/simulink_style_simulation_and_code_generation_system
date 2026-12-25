// @vitest-environment jsdom
/**
 * 模型库页测试：初始加载、搜索与类型筛选、详情展示、元数据与 JSON 保存、
 * 非法 JSON 字段级提示且不提交、校验失败禁用放置/载入、放置/载入/删除回调。
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { libraryViewStore } from '../ui/library/libraryViewStore';
import type { LibraryAssetRecord, LibraryAssetSummary } from '../ui/library/types';
import { summarizeAsset } from '../ui/library/validation';
import { LibraryPage, type LibraryPageProps } from './LibraryPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const subsystemRecord: LibraryAssetRecord = {
  schemaVersion: 1,
  id: 'asset-gain',
  kind: 'subsystem',
  name: '增益子模块',
  description: '比例增益',
  category: '控制',
  tags: ['增益', '离散'],
  definition: {
    name: '增益子模块',
    parameters: { k: { type: 'float64', default: 2, external: true } },
    blocks: [
      { id: 'in1', type: 'Inport', params: { name: 'u' } },
      { id: 'c1', type: 'Constant', params: { value: 2 } },
      { id: 'out1', type: 'Outport', params: { name: 'y' } },
    ],
    lines: [{ id: 'l1', from: { block: 'in1', port: 'y' }, to: { block: 'out1', port: 'u' } }],
  },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const templateRecord: LibraryAssetRecord = {
  schemaVersion: 1,
  id: 'asset-template',
  kind: 'template',
  name: '二阶系统模板',
  description: '标准二阶环节',
  category: '模板',
  tags: ['二阶'],
  document: {
    schemaVersion: '0.2',
    id: 'doc-template',
    name: '二阶系统模板',
    semantic: {
      blocks: [{ id: 'c1', type: 'Constant', params: { value: 1 } }],
      lines: [],
      boundaries: { inputs: [{ name: 'ref', type: 'real' }], constants: {} },
      config: { solver: { type: 'fixed-step-euler' } },
      parameters: { a: { value: 1, type: 'float64' } },
    },
  },
  updatedAt: '2026-01-03T00:00:00.000Z',
};

const brokenSummary: LibraryAssetSummary = {
  id: 'asset-broken',
  kind: 'template',
  name: '损坏模板',
  category: '异常',
  blocks: 0,
  lines: 0,
  ports: [],
  parameters: 0,
  updatedAt: '2026-01-04T00:00:00.000Z',
  validation: {
    ok: false,
    diagnostics: ['/document/semantic/blocks/0/type: 必须为合法块类型'],
  },
};

interface Harness {
  props: LibraryPageProps;
  root: HTMLDivElement;
  q<T extends Element = HTMLElement>(selector: string): T | null;
  qAll<T extends Element = HTMLElement>(selector: string): T[];
  dispose(): Promise<void>;
}

async function mountPage(
  records: LibraryAssetRecord[] = [subsystemRecord, templateRecord, brokenSummary as unknown as LibraryAssetRecord],
  summaries: LibraryAssetSummary[] = [summarizeAsset(subsystemRecord), summarizeAsset(templateRecord), brokenSummary],
): Promise<Harness> {
  document.body.replaceChildren();
  const root = document.createElement('div');
  document.body.appendChild(root);
  const recordMap = new Map(records.map((item) => [item.id, item]));
  let currentSummaries = summaries;
  const reactRoot: Root = createRoot(root);

  const props: LibraryPageProps = {
    listAssets: vi.fn(async () => currentSummaries),
    getAsset: vi.fn(async (id: string) => {
      const found = recordMap.get(id);
      if (!found) throw new Error(`资产不存在：${id}`);
      return found;
    }),
    createAsset: vi.fn(async (record: LibraryAssetRecord) => {
      recordMap.set(record.id, record);
      currentSummaries = [...currentSummaries.filter((item) => item.id !== record.id), summarizeAsset(record)];
      return record;
    }),
    updateAsset: vi.fn(async (id: string, record: LibraryAssetRecord) => {
      recordMap.set(id, record);
      currentSummaries = currentSummaries.map((item) => (item.id === id ? summarizeAsset(record) : item));
      return record;
    }),
    deleteAsset: vi.fn(async (id: string) => {
      recordMap.delete(id);
      currentSummaries = currentSummaries.filter((item) => item.id !== id);
    }),
    placeSubsystem: vi.fn(async () => undefined),
    loadTemplate: vi.fn(async () => undefined),
    saveSelectionAsAsset: vi.fn(async () => ({ ...subsystemRecord, id: 'asset-from-canvas', name: '画板选中资产' })),
  };

  await act(async () => {
    reactRoot.render(createElement(LibraryPage, props));
  });

  return {
    props,
    root,
    q: <T extends Element = HTMLElement>(selector: string): T | null => root.querySelector<T>(selector),
    qAll: <T extends Element = HTMLElement>(selector: string): T[] =>
      Array.from(root.querySelectorAll<T>(selector)),
    async dispose() {
      await act(async () => {
        reactRoot.unmount();
      });
      document.body.replaceChildren();
    },
  };
}

async function setValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null,
  value: string,
): Promise<void> {
  expect(el).not.toBeNull();
  const target = el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const proto =
    target instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : target instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(target, value);
    target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

async function click(el: Element | null | undefined): Promise<void> {
  expect(el).toBeTruthy();
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function itemsByTestId(h: Harness, testId: string): HTMLElement[] {
  return h.qAll<HTMLElement>(`[data-testid="lib-item"] [data-testid="${testId}"]`);
}

describe('模型库页 UI', () => {
  beforeEach(() => {
    libraryViewStore.getState().reset();
    vi.clearAllMocks();
  });

  it('初始加载并渲染条目及首个资产详情', async () => {
    const h = await mountPage();
    try {
      expect(h.q('[data-testid="page-library"]')).not.toBeNull();
      expect(h.props.listAssets).toHaveBeenCalledTimes(1);
      expect(h.qAll('[data-testid="lib-item"]')).toHaveLength(3);
      expect(h.q('[data-testid="lib-count"]')?.textContent).toContain('3 / 3');
      expect(itemsByTestId(h, 'lib-item-name').map((el) => el.textContent)).toEqual([
        '增益子模块',
        '二阶系统模板',
        '损坏模板',
      ]);
      expect(itemsByTestId(h, 'lib-item-kind').map((el) => el.textContent)).toEqual([
        '子模块',
        '模板',
        '模板',
      ]);
      expect(h.q('[data-testid="lib-item-stats"]')?.textContent).toContain('块 3 / 线 1');
      expect(h.props.getAsset).toHaveBeenCalledWith('asset-gain');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('增益子模块');
      expect(h.q('[data-testid="lib-ports"]')?.textContent).toBe('u、y');
      expect(h.q('[data-testid="lib-parameters"]')?.textContent).toBe('1');
      expect(h.q('[data-testid="lib-structure-count"]')?.textContent).toBe('3 / 1');
      expect(h.q('[data-testid="lib-updated-at"]')?.textContent).toBe('2026-01-02T00:00:00.000Z');
    } finally {
      await h.dispose();
    }
  });

  it('检索器网格复用画板模块绘制：中心显示资产名称，端口锚点与画板同源，模板无端口', async () => {
    const h = await mountPage();
    try {
      expect(h.q('[data-testid="page-library"]')?.textContent).toContain('模型库检索器');
      expect(h.q('[data-testid="lib-detail"]')).not.toBeNull();
      const encap = h.q('[data-testid="lib-item"][data-asset-id="asset-gain"] [data-testid="lib-encap"]');
      const block = encap?.querySelector('[data-testid="lib-encap-block"]');
      expect(block?.getAttribute('data-block-type')).toBe('Subsystem');
      expect(block?.querySelector('.ode-block-type')?.textContent).toBe('增益子模块');
      expect(block?.querySelectorAll('.ode-port[data-direction="in"]')).toHaveLength(1);
      expect(block?.querySelectorAll('.ode-port[data-direction="out"]')).toHaveLength(1);
      const inPort = block?.querySelector<HTMLElement>('.ode-port[data-direction="in"]');
      const outPort = block?.querySelector<HTMLElement>('.ode-port[data-direction="out"]');
      expect(inPort?.getAttribute('data-port-name')).toBe('u');
      expect(outPort?.getAttribute('data-port-name')).toBe('y');
      expect(inPort?.style.left).toBe('0px');
      expect(outPort?.style.left).toBe('160px');
      expect(inPort?.style.top).toBe('40px');
      expect(outPort?.style.top).toBe('40px');
      expect(encap?.getAttribute('data-input-count')).toBe('1');
      expect(encap?.getAttribute('data-output-count')).toBe('1');
      // 卡片名称位于封装矩形之后
      const gainItem = h.q('[data-testid="lib-item"][data-asset-id="asset-gain"]');
      const caption = gainItem?.querySelector('[data-testid="lib-item-name"]');
      expect((block?.compareDocumentPosition(caption!) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      const templateEncap = h.q(
        '[data-testid="lib-item"][data-asset-id="asset-template"] [data-testid="lib-encap"]',
      );
      expect(templateEncap?.getAttribute('data-input-count')).toBe('0');
      expect(templateEncap?.getAttribute('data-output-count')).toBe('0');
      expect(templateEncap?.querySelectorAll('.ode-port')).toHaveLength(0);
      expect(
        templateEncap?.querySelector('[data-testid="lib-encap-block"] .ode-block-type')?.textContent,
      ).toBe('二阶系统模板');
    } finally {
      await h.dispose();
    }
  });

  it('后端 in:/out: 前缀端口摘要按方向渲染封装', async () => {
    const summary: LibraryAssetSummary = {
      ...summarizeAsset(subsystemRecord),
      id: 'asset-backend',
      name: '后端端口子模块',
      ports: ['in:r', 'in:y', 'out:u'],
    };
    delete summary.inputPorts;
    delete summary.outputPorts;
    const h = await mountPage([subsystemRecord], [summary]);
    try {
      const encap = h.q('[data-testid="lib-item"][data-asset-id="asset-backend"] [data-testid="lib-encap"]');
      expect(Array.from(encap?.querySelectorAll('.ode-port[data-direction="in"]') ?? []).map(
        (el) => el.getAttribute('data-port-name'),
      )).toEqual(['r', 'y']);
      expect(Array.from(encap?.querySelectorAll('.ode-port[data-direction="out"]') ?? []).map(
        (el) => el.getAttribute('data-port-name'),
      )).toEqual(['u']);
    } finally {
      await h.dispose();
    }
  });

  it('详情面板可折叠与展开，并跨页签保持折叠状态', async () => {
    const first = await mountPage();
    try {
      const toggle = first.q<HTMLButtonElement>('[data-testid="lib-detail-toggle"]');
      expect(toggle?.getAttribute('aria-expanded')).toBe('true');
      await click(toggle);
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      expect(first.q('[data-testid="lib-detail"]')).toBeNull();
      expect(first.q('[data-testid="lib-detail-rail"]')).not.toBeNull();
      expect(libraryViewStore.getState().detailCollapsed).toBe(true);

      await click(first.q('[data-testid="lib-detail-expand"]'));
      expect(first.q('[data-testid="lib-detail"]')).not.toBeNull();
      expect(first.q('[data-testid="lib-detail-rail"]')).toBeNull();
    } finally {
      await first.dispose();
    }

    const second = await mountPage();
    try {
      await click(second.q('[data-testid="lib-detail-toggle"]'));
      expect(second.q('[data-testid="lib-detail"]')).toBeNull();
    } finally {
      await second.dispose();
    }

    const third = await mountPage();
    try {
      expect(third.q('[data-testid="lib-detail"]')).toBeNull();
      expect(third.q('[data-testid="lib-detail-toggle"]')?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      await third.dispose();
    }
  });

  it('拖动分隔条调整详情宽度并限制上下限，跨页签保持宽度', async () => {
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1600 });
    const first = await mountPage();
    try {
      const resizer = first.q('[data-testid="lib-detail-resizer"]');
      expect(resizer?.getAttribute('aria-valuenow')).toBe('380');
      await act(async () => {
        resizer?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 1000 }));
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 800 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      expect(libraryViewStore.getState().detailWidth).toBe(580);
      expect(first.q('[data-testid="lib-detail-resizer"]')?.getAttribute('aria-valuenow')).toBe('580');
      expect(first.q<HTMLElement>('[data-testid="page-library"]')?.style.getPropertyValue('--lib-detail-width')).toBe('580px');

      // 超出上限与下限的拖动均被裁剪
      await act(async () => {
        first.q('[data-testid="lib-detail-resizer"]')?.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 1000 }),
        );
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 0 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      expect(libraryViewStore.getState().detailWidth).toBe(720);

      await act(async () => {
        first.q('[data-testid="lib-detail-resizer"]')?.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }),
        );
        window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 1000 }));
        window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      });
      expect(libraryViewStore.getState().detailWidth).toBe(280);
    } finally {
      await first.dispose();
    }

    const second = await mountPage();
    try {
      expect(second.q('[data-testid="lib-detail-resizer"]')?.getAttribute('aria-valuenow')).toBe('280');
    } finally {
      await second.dispose();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
    }
  });

  it('关键词搜索与来源类型筛选', async () => {
    const h = await mountPage();
    try {
      await setValue(h.q<HTMLInputElement>('[data-testid="lib-search"]'), '二阶');
      expect(itemsByTestId(h, 'lib-item-name').map((el) => el.textContent)).toEqual(['二阶系统模板']);
      expect(h.q('[data-testid="lib-count"]')?.textContent).toContain('1 / 3');

      await setValue(h.q<HTMLInputElement>('[data-testid="lib-search"]'), '');
      await setValue(h.q<HTMLSelectElement>('[data-testid="lib-kind-filter"]'), 'subsystem');
      expect(itemsByTestId(h, 'lib-item-name').map((el) => el.textContent)).toEqual(['增益子模块']);

      await setValue(h.q<HTMLSelectElement>('[data-testid="lib-kind-filter"]'), 'template');
      expect(itemsByTestId(h, 'lib-item-name').map((el) => el.textContent)).toEqual([
        '二阶系统模板',
        '损坏模板',
      ]);

      await setValue(h.q<HTMLSelectElement>('[data-testid="lib-category-filter"]'), '控制');
      expect(h.q('[data-testid="lib-no-match"]')).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });

  it('选中条目显示对应详情', async () => {
    const h = await mountPage();
    try {
      const target = h.q('[data-testid="lib-item"][data-asset-id="asset-template"]');
      await click(target);
      expect(h.props.getAsset).toHaveBeenCalledWith('asset-template');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('二阶系统模板');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-tags"]')?.value).toBe('二阶');
      expect(h.q('[data-testid="lib-ports"]')?.textContent).toBe('ref');
      expect(h.q('[data-testid="lib-parameters"]')?.textContent).toBe('1');
      expect(h.q('[data-testid="lib-structure-count"]')?.textContent).toBe('1 / 0');
      expect(target?.getAttribute('aria-selected')).toBe('true');
    } finally {
      await h.dispose();
    }
  });

  it('元数据编辑与 JSON 编辑保存均触发 updateAsset', async () => {
    const h = await mountPage();
    try {
      await setValue(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]'), '增益模块 V2');
      await setValue(h.q<HTMLInputElement>('[data-testid="lib-meta-category"]'), '控制/增益');
      await setValue(h.q<HTMLInputElement>('[data-testid="lib-meta-description"]'), '新版描述');
      await setValue(h.q<HTMLInputElement>('[data-testid="lib-meta-tags"]'), '增益, 新版');
      await click(h.q('[data-testid="lib-meta-save"]'));
      expect(h.props.updateAsset).toHaveBeenCalledTimes(1);
      const [metaId, metaRecord] = vi.mocked(h.props.updateAsset).mock.calls[0];
      expect(metaId).toBe('asset-gain');
      expect(metaRecord.name).toBe('增益模块 V2');
      expect(metaRecord.category).toBe('控制/增益');
      expect(metaRecord.description).toBe('新版描述');
      expect(metaRecord.tags).toEqual(['增益', '新版']);

      const currentJson = h.q<HTMLTextAreaElement>('[data-testid="lib-json-editor"]')?.value ?? '';
      const parsed = JSON.parse(currentJson) as LibraryAssetRecord;
      parsed.name = '由 JSON 改名';
      await setValue(h.q<HTMLTextAreaElement>('[data-testid="lib-json-editor"]'), JSON.stringify(parsed, null, 2));
      await click(h.q('[data-testid="lib-json-save"]'));
      expect(h.props.updateAsset).toHaveBeenCalledTimes(2);
      const [jsonId, jsonRecord] = vi.mocked(h.props.updateAsset).mock.calls[1];
      expect(jsonId).toBe('asset-gain');
      expect(jsonRecord.name).toBe('由 JSON 改名');
    } finally {
      await h.dispose();
    }
  });

  it('非法 JSON 与字段缺失给出明确提示且不提交 updateAsset', async () => {
    const h = await mountPage();
    try {
      await setValue(h.q<HTMLTextAreaElement>('[data-testid="lib-json-editor"]'), '{ invalid json');
      await click(h.q('[data-testid="lib-json-save"]'));
      expect(h.q('[data-testid="lib-json-diagnostics"]')?.textContent).toContain('JSON 解析失败');
      expect(h.props.updateAsset).not.toHaveBeenCalled();

      const parsed = JSON.parse(JSON.stringify(subsystemRecord)) as Record<string, unknown>;
      delete parsed.schemaVersion;
      await setValue(h.q<HTMLTextAreaElement>('[data-testid="lib-json-editor"]'), JSON.stringify(parsed));
      await click(h.q('[data-testid="lib-json-save"]'));
      expect(h.q('[data-testid="lib-json-diagnostics"]')?.textContent).toContain('/schemaVersion');
      expect(h.q('[data-testid="lib-notice"]')?.textContent).toContain('未提交保存');
      expect(h.props.updateAsset).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('validation.ok=false 的条目标注诊断并禁用放置/载入', async () => {
    const h = await mountPage();
    try {
      const brokenItem = h.q('[data-testid="lib-item"][data-asset-id="asset-broken"]');
      expect(brokenItem?.querySelector('[data-testid="lib-item-status"]')?.getAttribute('data-valid')).toBe('false');
      expect(brokenItem?.querySelector('[data-testid="lib-item-status"]')?.textContent).toContain('校验失败');
      expect(brokenItem?.querySelector('[data-testid="lib-item-diagnostics"]')?.textContent).toContain(
        '/document/semantic/blocks/0/type',
      );

      await click(brokenItem);
      expect(h.q('[data-testid="lib-validation-diagnostics"]')?.textContent).toContain(
        '/document/semantic/blocks/0/type',
      );
      expect((h.q<HTMLButtonElement>('[data-testid="lib-load"]'))?.disabled).toBe(true);
      expect(h.props.loadTemplate).not.toHaveBeenCalled();
    } finally {
      await h.dispose();
    }
  });

  it('放置与载入按钮分别触发 placeSubsystem 与 loadTemplate', async () => {
    const h = await mountPage();
    try {
      const place = h.q<HTMLButtonElement>('[data-testid="lib-place"]');
      expect(place?.disabled).toBe(false);
      await click(place);
      expect(h.props.placeSubsystem).toHaveBeenCalledWith('asset-gain');
      expect(h.props.loadTemplate).not.toHaveBeenCalled();

      await click(h.q('[data-testid="lib-item"][data-asset-id="asset-template"]'));
      const load = h.q<HTMLButtonElement>('[data-testid="lib-load"]');
      expect(load?.disabled).toBe(false);
      await click(load);
      expect(h.props.loadTemplate).toHaveBeenCalledWith('asset-template');
      expect(h.props.placeSubsystem).toHaveBeenCalledTimes(1);
    } finally {
      await h.dispose();
    }
  });

  it('删除需二次确认，确认后触发 deleteAsset', async () => {
    const h = await mountPage();
    try {
      await click(h.q('[data-testid="lib-delete"]'));
      expect(h.q('[data-testid="lib-delete-confirm-bar"]')).not.toBeNull();
      expect(h.props.deleteAsset).not.toHaveBeenCalled();

      await click(h.q('[data-testid="lib-delete-cancel"]'));
      expect(h.q('[data-testid="lib-delete-confirm-bar"]')).toBeNull();
      expect(h.props.deleteAsset).not.toHaveBeenCalled();

      await click(h.q('[data-testid="lib-delete"]'));
      await click(h.q('[data-testid="lib-delete-confirm"]'));
      expect(h.props.deleteAsset).toHaveBeenCalledWith('asset-gain');
      expect(h.qAll('[data-testid="lib-item"]')).toHaveLength(2);
    } finally {
      await h.dispose();
    }
  });

  it('新建、另存为、单条导入与异步错误提示', async () => {
    const h = await mountPage();
    try {
      await click(h.q('[data-testid="lib-create-subsystem"]'));
      expect(h.props.createAsset).toHaveBeenCalledTimes(1);
      expect(vi.mocked(h.props.createAsset).mock.calls[0][0].kind).toBe('subsystem');

      await click(h.q('[data-testid="lib-save-selection"]'));
      expect(h.props.saveSelectionAsAsset).toHaveBeenCalledWith('画板选中资产');

      await setValue(h.q<HTMLTextAreaElement>('[data-testid="lib-import-text"]'), '{broken');
      await click(h.q('[data-testid="lib-import-submit"]'));
      expect(h.q('[data-testid="lib-import-diagnostics"]')?.textContent).toContain('JSON 解析失败');
      expect(h.props.createAsset).toHaveBeenCalledTimes(1);

      const importRecord: LibraryAssetRecord = {
        ...subsystemRecord,
        id: 'asset-imported',
        name: '导入子模块',
      };
      await setValue(h.q<HTMLTextAreaElement>('[data-testid="lib-import-text"]'), JSON.stringify(importRecord));
      await click(h.q('[data-testid="lib-import-submit"]'));
      expect(h.props.createAsset).toHaveBeenCalledTimes(2);
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('导入子模块');

      vi.mocked(h.props.placeSubsystem).mockRejectedValueOnce(new Error('画板未就绪'));
      await click(h.q('[data-testid="lib-place"]'));
      expect(h.q('[data-testid="lib-notice"]')?.textContent).toContain('画板未就绪');
    } finally {
      await h.dispose();
    }
  });

  it('卸载再挂载（切换页签）保留搜索词、类型/分类筛选与选中项', async () => {
    const first = await mountPage();
    try {
      await setValue(first.q<HTMLInputElement>('[data-testid="lib-search"]'), '二阶');
      await setValue(first.q<HTMLSelectElement>('[data-testid="lib-kind-filter"]'), 'template');
      await setValue(first.q<HTMLSelectElement>('[data-testid="lib-category-filter"]'), '模板');
      await click(first.q('[data-testid="lib-item"][data-asset-id="asset-template"]'));
      expect(itemsByTestId(first, 'lib-item-name').map((el) => el.textContent)).toEqual(['二阶系统模板']);
      expect(first.q('[data-testid="lib-count"]')?.textContent).toContain('1 / 3');
      expect(first.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('二阶系统模板');
      expect(libraryViewStore.getState()).toMatchObject({
        query: '二阶',
        kindFilter: 'template',
        categoryFilter: '模板',
        selectedId: 'asset-template',
      });
    } finally {
      await first.dispose();
    }

    const second = await mountPage();
    try {
      expect(second.q<HTMLInputElement>('[data-testid="lib-search"]')?.value).toBe('二阶');
      expect(second.q<HTMLSelectElement>('[data-testid="lib-kind-filter"]')?.value).toBe('template');
      expect(second.q<HTMLSelectElement>('[data-testid="lib-category-filter"]')?.value).toBe('模板');
      expect(itemsByTestId(second, 'lib-item-name').map((el) => el.textContent)).toEqual(['二阶系统模板']);
      expect(second.q('[data-testid="lib-count"]')?.textContent).toContain('1 / 3');
      expect(
        second.q('[data-testid="lib-item"][data-asset-id="asset-template"]')?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(second.props.getAsset).toHaveBeenCalledWith('asset-template');
      expect(second.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('二阶系统模板');
      expect(second.q<HTMLInputElement>('[data-testid="lib-meta-tags"]')?.value).toBe('二阶');
    } finally {
      await second.dispose();
    }
  });

  it('选中项被筛选隐藏时仍保留并继续展示详情，刷新列表不回退', async () => {
    const h = await mountPage();
    try {
      await click(h.q('[data-testid="lib-item"][data-asset-id="asset-template"]'));
      await setValue(h.q<HTMLSelectElement>('[data-testid="lib-kind-filter"]'), 'subsystem');
      expect(itemsByTestId(h, 'lib-item-name').map((el) => el.textContent)).toEqual(['增益子模块']);
      expect(libraryViewStore.getState().selectedId).toBe('asset-template');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('二阶系统模板');

      await click(h.q('[data-testid="lib-refresh"]'));
      expect(libraryViewStore.getState().selectedId).toBe('asset-template');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('二阶系统模板');
    } finally {
      await h.dispose();
    }
  });

  it('删除选中资产后同步选中态，不残留已删除 ID', async () => {
    const h = await mountPage();
    try {
      await click(h.q('[data-testid="lib-item"][data-asset-id="asset-template"]'));
      await click(h.q('[data-testid="lib-delete"]'));
      await click(h.q('[data-testid="lib-delete-confirm"]'));
      expect(libraryViewStore.getState().selectedId).not.toBe('asset-template');
      expect(libraryViewStore.getState().selectedId).toBe('asset-gain');
      expect(h.q<HTMLInputElement>('[data-testid="lib-meta-name"]')?.value).toBe('增益子模块');
    } finally {
      await h.dispose();
    }
  });
});

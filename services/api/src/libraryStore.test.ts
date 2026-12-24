import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ROOT,
  LibraryStore,
  LibraryStoreError,
  checkLibraryAsset,
  seedLibraryStore,
  type LibraryAsset,
  type LibraryAssetInput,
} from './libraryStore';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ode-library-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function subsystemAsset(id = 'sub_demo'): LibraryAssetInput {
  return {
    schemaVersion: 1,
    id,
    kind: 'subsystem',
    name: 'Demo Subsystem',
    description: '示例子模块',
    category: 'control',
    tags: ['demo', 'pi'],
    definition: {
      name: 'Demo',
      parameters: { kp: { type: 'defaultFloat', default: 1.2 } },
      blocks: [
        { id: 'i1', type: 'Inport', params: { name: 'ref' } },
        { id: 'o1', type: 'Outport', params: { name: 'out' } },
        { id: 'g1', type: 'Compute', params: { expr: 'u' } },
      ],
      lines: [
        { id: 'l1', from: { block: 'i1', port: 'y' }, to: { block: 'g1', port: 'u' } },
        { id: 'l2', from: { block: 'g1', port: 'y' }, to: { block: 'o1', port: 'u' } },
      ],
    },
    view: { nodes: [{ id: 'i1', x: 10, y: 20 }] },
  };
}

function templateAsset(id = 'tpl_demo'): LibraryAssetInput {
  return {
    schemaVersion: 1,
    id,
    kind: 'template',
    name: 'Demo Template',
    document: {
      schemaVersion: '0.2',
      id: 'demo',
      name: 'Demo Template',
      semantic: {
        blocks: [{ id: 'i1', type: 'Inport', params: { name: 'u' } }],
        lines: [],
        boundaries: { inputs: [], constants: {} },
        config: { solver: { type: 'fixed-step-euler' } },
        parameters: { a: { value: 1, type: 'defaultFloat' } },
      },
    },
  };
}

describe('模型库落盘存储', () => {
  it('首次种子导入：2 条子系统 + examples/*.json 模板，摘要含端口/块/线/参数与校验结果，且绝不覆盖已有资产', () => {
    const exampleJsonCount = readdirSync(path.join(ROOT, 'examples'))
      .filter((name) => name.endsWith('.json')).length;
    const expectedSeedCount = 2 + exampleJsonCount;
    const dir = path.join(tempDir(), 'library');
    expect(seedLibraryStore(dir)).toBe(expectedSeedCount);
    const store = new LibraryStore(dir);
    const assets = store.list();
    expect(assets).toHaveLength(expectedSeedCount);

    const controller = assets.find((a) => a.id === 'sub_def_controller');
    expect(controller).toMatchObject({
      id: 'sub_def_controller',
      kind: 'subsystem',
      blocks: 10,
      lines: 10,
      ports: ['in:r', 'in:y', 'out:u'],
      parameters: 0,
      validation: { ok: true, diagnostics: [] },
    });
    const plant = assets.find((a) => a.id === 'sub_def_plant');
    expect(plant?.ports).toEqual(['in:u', 'out:y']);
    const controllerRecord = store.get('sub_def_controller');
    expect(controllerRecord?.view).toBeDefined();
    expect(controllerRecord?.definition?.blocks).toHaveLength(10);

    const templates = assets.filter((a) => a.kind === 'template');
    expect(templates).toHaveLength(exampleJsonCount);
    expect(templates.every((a) => a.id.startsWith('tpl_demo-') && a.validation.ok)).toBe(true);
    const tpl = store.get('tpl_demo-model');
    expect(tpl?.document?.name).toBe('小幅度单摆示例（显式 sin 块 + 1/s 反馈）');

    // 修改一条已有资产后再次导入：不覆盖、返回 0
    const before = readFileSync(path.join(dir, 'sub_def_controller.json'), 'utf8');
    expect(seedLibraryStore(dir)).toBe(0);
    expect(readFileSync(path.join(dir, 'sub_def_controller.json'), 'utf8')).toBe(before);

    // 目录内已有任意 .json 时不执行种子导入
    const otherDir = path.join(tempDir(), 'partial');
    mkdirSync(otherDir);
    writeFileSync(path.join(otherDir, 'custom.json'), JSON.stringify(subsystemAsset('custom')));
    expect(seedLibraryStore(otherDir)).toBe(0);
    expect(readdirSync(otherDir)).toEqual(['custom.json']);
  });

  it('CRUD 落盘、重启后可读、更新保留 createdAt', () => {
    const dir = path.join(tempDir(), 'library');
    const store = new LibraryStore(dir);
    expect(readdirSync(path.dirname(dir)).includes('library')).toBe(false);

    const created = store.create(subsystemAsset('sub_pi_controller')) as LibraryAsset;
    expect(created.schemaVersion).toBe(1);
    expect(created.createdAt).toBeTruthy();
    expect(created.updatedAt).toBe(created.createdAt);
    expect(readFileSync(path.join(dir, 'sub_pi_controller.json'), 'utf8')).toContain('sub_pi_controller');

    // 新实例（模拟重启）可读
    const reopened = new LibraryStore(dir);
    expect(reopened.get('sub_pi_controller')).toEqual(created);
    expect(reopened.list()[0]).toMatchObject({
      id: 'sub_pi_controller',
      blocks: 3,
      lines: 2,
      ports: ['in:ref', 'out:out'],
      parameters: 1,
      validation: { ok: true, diagnostics: [] },
    });

    const updated = reopened.update('sub_pi_controller', {
      ...subsystemAsset('sub_pi_controller'),
      name: 'Updated PI',
    }) as LibraryAsset;
    expect(updated.name).toBe('Updated PI');
    expect(updated.createdAt).toBe(created.createdAt);
    expect((updated.updatedAt ?? '') >= (created.createdAt ?? '')).toBe(true);
    expect(new LibraryStore(dir).get('sub_pi_controller')?.name).toBe('Updated PI');

    const tpl = new LibraryStore(dir).create(templateAsset('tpl_demo')) as LibraryAsset;
    expect(new LibraryStore(dir).get('tpl_demo')).toEqual(tpl);
    expect(new LibraryStore(dir).list().find((a) => a.id === 'tpl_demo')).toMatchObject({
      kind: 'template',
      blocks: 1,
      lines: 0,
      ports: ['in:u'],
      parameters: 1,
      validation: { ok: true, diagnostics: [] },
    });

    reopened.delete('sub_pi_controller');
    expect(new LibraryStore(dir).get('sub_pi_controller')).toBeUndefined();
    expect(new LibraryStore(dir).list().map((a) => a.id)).toEqual(['tpl_demo']);
    expect(() => reopened.delete('sub_pi_controller')).toThrow(LibraryStoreError);
  });

  it('ID 白名单拒绝路径穿越与非法字符，不产生库外文件', () => {
    const root = tempDir();
    const dir = path.join(root, 'library');
    const store = new LibraryStore(dir);
    const badIds = [
      '../evil', '..', 'a/b', 'sub_foo/..', 'a\\b', '', 'a'.repeat(65), 'sub.x', '中文',
    ];
    for (const id of badIds) {
      expect(checkLibraryAsset({ ...subsystemAsset(), id }).ok).toBe(false);
      expect(() => store.create({ ...subsystemAsset(), id })).toThrow(LibraryStoreError);
      expect(() => store.get(id)).toThrow(LibraryStoreError);
      expect(() => store.update(id, subsystemAsset('sub_demo'))).toThrow(LibraryStoreError);
      expect(() => store.delete(id)).toThrow(LibraryStoreError);
    }
    expect(readdirSync(root)).toEqual([]); // 非法请求不创建目录，也不产生库外文件
  });

  it('非法资产返回 400 诊断；列表对非法记录仅给 validation 而不阻断', () => {
    const dir = path.join(tempDir(), 'library');
    const store = new LibraryStore(dir);
    const invalid: Array<[string, unknown, RegExp]> = [
      ['缺 schemaVersion', { ...subsystemAsset(), schemaVersion: undefined }, /schemaVersion/],
      ['schemaVersion 非 1', { ...subsystemAsset(), schemaVersion: 2 }, /schemaVersion/],
      ['缺 id', { ...subsystemAsset(), id: undefined }, /id must/],
      ['非法 kind', { ...subsystemAsset(), kind: 'block' }, /kind/],
      ['空 name', { ...subsystemAsset(), name: '  ' }, /name/],
      ['缺 definition.blocks', { ...subsystemAsset(), definition: { lines: [] } }, /definition\.blocks/],
      ['缺 definition.lines', { ...subsystemAsset(), definition: { blocks: [] } }, /definition\.lines/],
      ['缺 document.semantic.blocks', { ...templateAsset(), document: { semantic: {} } }, /document\.semantic\.blocks/],
      ['非对象', 'not-an-asset', /JSON object/],
    ];
    for (const [label, body, pattern] of invalid) {
      try {
        store.create(body);
        expect.unreachable(`${label} 应被拒绝`);
      } catch (error) {
        expect(error).toBeInstanceOf(LibraryStoreError);
        expect((error as LibraryStoreError).statusCode).toBe(400);
        expect((error as LibraryStoreError).message).toMatch(pattern);
      }
    }
    expect(() => store.update('sub_demo', { ...subsystemAsset('other'), id: 'other' })).toThrow(/id must equal/);
    expect(store.list()).toEqual([]);

    // 落盘一份非法记录：列表仍返回它并附诊断
    store.create(subsystemAsset('sub_ok'));
    writeFileSync(path.join(dir, 'sub_bad.json'), JSON.stringify({ id: 'sub_bad', kind: 'subsystem' }));
    const list = store.list();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe('sub_bad');
    expect(list[0].validation.ok).toBe(false);
    expect(list[0].validation.diagnostics.join(' ')).toMatch(/schemaVersion/);
    expect(list[1].validation.ok).toBe(true);
  });

  it('损坏 JSON 不崩溃列表，读取单条给出明确错误', () => {
    const dir = path.join(tempDir(), 'library');
    const store = new LibraryStore(dir);
    store.create(subsystemAsset('sub_ok'));
    writeFileSync(path.join(dir, 'sub_broken.json'), '{ this is not json');
    const list = store.list();
    expect(list).toHaveLength(2);
    expect(list[0].id).toBe('sub_broken');
    expect(list[0].validation.ok).toBe(false);
    expect(list[0].validation.diagnostics.join(' ')).toMatch(/parse|JSON/i);
    expect(list[1].validation.ok).toBe(true);
    try {
      store.get('sub_broken');
      expect.unreachable('损坏记录应报错');
    } catch (error) {
      expect(error).toBeInstanceOf(LibraryStoreError);
      expect((error as LibraryStoreError).statusCode).toBe(500);
      expect((error as LibraryStoreError).message).toContain('sub_broken.json');
    }
  });

  it('原子写不产生残留临时文件', () => {
    const dir = path.join(tempDir(), 'library');
    const store = new LibraryStore(dir);
    for (let i = 0; i < 12; i += 1) {
      const asset = subsystemAsset(`sub_item_${i}`);
      store.create(asset);
      store.update(`sub_item_${i}`, { ...asset, name: `Item ${i}` });
      expect(readdirSync(dir).every((file) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(file))).toBe(true);
    }
    expect(readdirSync(dir)).toHaveLength(12);
    expect(JSON.parse(readFileSync(path.join(dir, 'sub_item_11.json'), 'utf8')).name).toBe('Item 11');
  });
});

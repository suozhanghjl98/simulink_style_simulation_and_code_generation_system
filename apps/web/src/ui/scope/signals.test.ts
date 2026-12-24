/**
 * 曲线目录：根作用域与子模块内 Observer 的命名空间对齐。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile } from '../../../../../packages/compiler/src/index';
import { buildAliasMap, buildSignalCatalog, catalogIds, probeSeriesId } from './signals';
import type { Semantic } from '@ode/contracts';

describe('buildSignalCatalog：子模块观测器', () => {
  it('递归展开子模块实例，目录与编译器展开后的 probes 完全一致', () => {
    const doc = JSON.parse(readFileSync(resolve(process.cwd(), 'examples/demo-scope.json'), 'utf8'));
    const semantic = doc.semantic as Semantic;
    const catalog = buildSignalCatalog(semantic);
    const compiled = compile(semantic, { cache: false });
    expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);

    const expectedIds = (compiled.executable?.probes ?? []).map((probe) => probe.id).sort();
    expect(expectedIds).toHaveLength(11);
    expect(catalog.probes.map((probe) => probe.id).sort()).toEqual(expectedIds);
    expect(catalog.probes.find((probe) => probe.id === 'p/p_c_inherit/i_mon_sig')).toMatchObject({
      label: '继承父局部 sig=20',
      group: '子模块-继承',
      seriesId: 'p/p_c_inherit/i_mon_sig',
      lineId: 'p/p_c_inherit/n1',
    });
    expect(catalog.probes.every((probe) => catalogIds(catalog).includes(probeSeriesId(probe)))).toBe(true);
    const aliases = buildAliasMap(catalog);
    expect(aliases.get('p/p_c_shadow/s_mon_sig')?.id).toBe('p/p_c_shadow/s_mon_sig');
    expect(aliases.get('子局部遮蔽 sig=30')?.id).toBe('p/p_c_shadow/s_mon_sig');
  });

  it('同一子模块定义的多个实例各自独立，且防止循环引用', () => {
    const semantic = {
      blocks: [
        { id: 'sub_a', type: 'Subsystem', params: { definition: 'd' } },
        { id: 'sub_b', type: 'Subsystem', params: { definition: 'd' } },
      ],
      lines: [],
      subsystems: {
        d: {
          blocks: [
            { id: 'c', type: 'Constant', params: { value: 1 } },
            { id: 'mon', type: 'Observer', params: { name: '实例内观测' } },
            { id: 'sub_self', type: 'Subsystem', params: { definition: 'd' } },
          ],
          lines: [{ id: 'l', from: { block: 'c', port: 'y' }, to: { block: 'mon', port: 'u' } }],
        },
      },
    } as unknown as Semantic;
    const catalog = buildSignalCatalog(semantic);
    expect(catalog.probes.map((probe) => probe.id).sort()).toEqual(['sub_a/mon', 'sub_b/mon']);
  });
});

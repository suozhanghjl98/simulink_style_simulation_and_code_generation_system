/**
 * 探针开关与信号选择：目录唯一来源为 `semantic.config.probes` 与
 * `semantic.lines[].id`（T00 冻结的 Semantic 契约）。
 *
 * 这里只做字段映射与别名查找：不推导新信号、不生成采样值、不做语义校验/编译。
 * 规范曲线 id 取 `probe.signal ?? probe.id` / `line.id`，与 semantic.lines[].id 对齐；
 * probe.id、probe.name 仅作为帧信号 id 的别名。
 */
import type { Semantic } from '@ode/contracts';
import type {
  LineDescriptor,
  ProbeDescriptor,
  SignalCatalog,
  SignalResolution,
} from './types';

function pushUnique(out: string[], value: string | undefined): void {
  if (value && !out.includes(value)) out.push(value);
}

/** 探针/观测器在目录中的规范曲线 id。 */
export function probeSeriesId(probe: ProbeDescriptor): string {
  return probe.seriesId ?? probe.lineId ?? probe.id;
}

/**
 * 从冻结契约的 Semantic 构造曲线目录：
 * 1) Observer 块：只有连到输入端口 `u` 的信号才登记；名称取 params.name（缺省块 ID），
 *    分组取 params.group（缺省「默认」）；递归展开子模块实例，probe/series id 与
 *    编译器展开后的命名空间块 ID（`实例路径/块 ID`）一致；
 * 2) 兼容旧 `semantic.config.probes`（作为额外观测信号，缺省分组「默认」）。
 */
export function buildSignalCatalog(semantic: Semantic): SignalCatalog {
  const probes: ProbeDescriptor[] = [];
  const lines: LineDescriptor[] = [];
  const seenProbeIds = new Set<string>();
  const seenLineIds = new Set<string>();
  const seenSeries = new Set<string>();
  const defs = semantic.subsystems ?? {};
  type Blocks = NonNullable<Semantic['blocks']>;
  type Lines = NonNullable<Semantic['lines']>;

  const collect = (
    blocks: Blocks,
    scopeLines: Lines,
    prefix: string,
    stack: readonly string[],
  ): void => {
    for (const block of blocks) {
      if (!block) continue;
      const params = (block.params ?? {}) as Record<string, unknown>;
      if (block.type === 'Observer') {
        const incoming = scopeLines.find(
          (line) => line.to?.block === block.id && line.to?.port === 'u',
        );
        if (!incoming) continue; // 未连接信号不进入结果目录
        const rawName = typeof params.name === 'string' ? params.name.trim() : '';
        const rawGroup = typeof params.group === 'string' ? params.group.trim() : '';
        const seriesId = `${prefix}${block.id}`;
        if (!seriesId || seenSeries.has(seriesId)) continue;
        seenSeries.add(seriesId);
        seenProbeIds.add(seriesId);
        probes.push({
          id: seriesId,
          label: rawName !== '' ? rawName : seriesId,
          lineId: `${prefix}${String(incoming.id ?? '')}`,
          seriesId,
          group: rawGroup !== '' ? rawGroup : '默认',
          enabled: true,
        });
      } else if (block.type === 'Subsystem') {
        const defId = typeof params.definition === 'string' ? params.definition : '';
        const def = defs[defId];
        if (!def || stack.includes(defId)) continue;
        collect(def.blocks ?? [], def.lines ?? [], `${prefix}${block.id}/`, [...stack, defId]);
      }
    }
    for (const line of scopeLines) {
      if (!line.id) continue;
      const id = `${prefix}${line.id}`;
      if (seenLineIds.has(id)) continue;
      seenLineIds.add(id);
      lines.push({ id });
    }
  };

  collect(semantic.blocks ?? [], semantic.lines ?? [], '', []);

  for (const probe of semantic.config?.probes ?? []) {
    const id = probe.id ?? probe.name;
    if (!id || seenProbeIds.has(id)) continue;
    seenProbeIds.add(id);
    const series = probe.signal ?? id;
    if (seenSeries.has(series)) continue;
    seenSeries.add(series);
    probes.push({
      id,
      label: probe.name ?? id,
      lineId: probe.signal,
      ...(typeof probe.group === 'string' && probe.group.trim() !== ''
        ? { group: probe.group.trim() }
        : { group: '默认' }),
      enabled: probe.enabled !== false,
    });
  }
  return { probes, lines };
}

/** 目录内的全部规范曲线 id（探针指向的连线 id + 连线 id）。 */
export function catalogIds(catalog: SignalCatalog): string[] {
  const ids: string[] = [];
  for (const probe of catalog.probes) pushUnique(ids, probeSeriesId(probe));
  for (const line of catalog.lines) pushUnique(ids, line.id);
  return ids;
}

/** 探针开关的初始选择：enabled !== false 的探针所对应的规范曲线 id。 */
export function enabledProbeIds(catalog: SignalCatalog): string[] {
  return catalog.probes.filter((probe) => probe.enabled).map(probeSeriesId);
}

/**
 * 帧信号 id 的别名表：
 * probe.id / probe.name / probe.signal 与 line.id 都可能被内核用作 FrameSignal.id，
 * 统一映射到规范曲线 id。未知 id 返回 undefined，调用方直接跳过（不新建曲线）。
 */
export function buildAliasMap(catalog: SignalCatalog): Map<string, SignalResolution> {
  const aliases = new Map<string, SignalResolution>();
  const put = (alias: string | undefined, resolution: SignalResolution): void => {
    if (alias && !aliases.has(alias)) aliases.set(alias, resolution);
  };
  for (const probe of catalog.probes) {
    const resolution: SignalResolution = { id: probeSeriesId(probe), origin: 'probe' };
    put(probe.id, resolution);
    put(probe.label, resolution);
    put(probe.lineId, resolution);
    put(probe.seriesId, resolution);
  }
  for (const line of catalog.lines) {
    put(line.id, { id: line.id, origin: 'line' });
  }
  return aliases;
}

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

/** 探针在目录中的规范曲线 id。 */
export function probeSeriesId(probe: ProbeDescriptor): string {
  return probe.lineId ?? probe.id;
}

/** 从冻结契约的 Semantic 构造曲线目录；`probes` 缺省视为无探针。 */
export function buildSignalCatalog(semantic: Semantic): SignalCatalog {
  const probes: ProbeDescriptor[] = [];
  const lines: LineDescriptor[] = [];
  const seenProbeIds = new Set<string>();
  const seenLineIds = new Set<string>();

  for (const probe of semantic.config?.probes ?? []) {
    const id = probe.id ?? probe.name;
    if (!id || seenProbeIds.has(id)) continue;
    seenProbeIds.add(id);
    probes.push({
      id,
      label: probe.name ?? id,
      lineId: probe.signal,
      enabled: probe.enabled !== false,
    });
  }
  for (const line of semantic.lines ?? []) {
    if (!line.id || seenLineIds.has(line.id)) continue;
    seenLineIds.add(line.id);
    lines.push({ id: line.id });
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
  }
  for (const line of catalog.lines) {
    put(line.id, { id: line.id, origin: 'line' });
  }
  return aliases;
}

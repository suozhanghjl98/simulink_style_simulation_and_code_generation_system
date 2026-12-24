/**
 * 由 `BlockRegistry`（即 BlockSpec 集合）生成块库条目（T19）。
 *
 * 新增块类型：只需在注册表增加一条 BlockSpec，块库自动出现对应条目，
 * 显示类型名（优先 BlockSpec.displayName）、端口名与默认图标；此处没有端口名字面量。
 */
import type { BlockRegistry, BlockSpec } from '@ode/contracts';
import { portHandleId } from './ports';
import type { PaletteItem } from './types';

/** 默认图标按语义类别派生，不按块类型硬编码，也不含端口名 */
const DEFAULT_ICON_BY_KIND: Readonly<Record<BlockSpec['kind'], string>> = Object.freeze({
  state: '▤',
  compute: 'ƒ',
  constant: 'C',
  alias: '↝',
  observer: '◉',
  subsystem: '▣',
  'port-label': '⇥',
  typespec: 'T',
  convert: '⇄',
  'signal-store': '▤',
});

/**
 * 具体语义块的图标覆盖（Simulink 风格）：只描述符号本身，不含端口名/几何/颜色字段；
 * 未命中的块继续回退到 `DEFAULT_ICON_BY_KIND[spec.kind]`（按语义类别派生）。
 * - Constant：常量源 'C'（kind 默认亦为 'C'，显式覆盖保持稳定）；
 * - Goto：写入标签 →；From：读取标签 ←。
 */
const ICON_BY_BLOCK_SEMANTICS: Readonly<Record<string, string>> = Object.freeze({
  Constant: 'C',
  Goto: '→',
  From: '←',
  SignalWrite: '↓',
  SignalRead: '↑',
});

const GROUP_BY_KIND: Readonly<Record<BlockSpec['kind'], string>> = Object.freeze({
  state: '状态元件',
  compute: '计算块',
  constant: '常量与源',
  alias: '连接别名',
  observer: '观测',
  subsystem: '子模块',
  'port-label': '子模块接口',
  typespec: '类型系统',
  convert: '类型系统',
  'signal-store': '变量存储',
});

export function defaultIconFor(spec: BlockSpec): string {
  return ICON_BY_BLOCK_SEMANTICS[spec.id] ?? DEFAULT_ICON_BY_KIND[spec.kind] ?? '▢';
}

export function groupFor(spec: BlockSpec): string {
  return GROUP_BY_KIND[spec.kind] ?? '其它';
}

function paletteItemFor(spec: BlockSpec): PaletteItem {
  return Object.freeze({
    spec,
    id: spec.id,
    label: spec.displayName ?? spec.id,
    icon: defaultIconFor(spec),
    kind: spec.kind,
    group: groupFor(spec),
    stateElement: spec.isStateElement,
    ports: Object.freeze(
      spec.ports.map((port) =>
        Object.freeze({
          name: port.name,
          direction: port.direction,
          type: port.type,
          handleId: portHandleId(port),
        }),
      ),
    ),
  });
}

/** 纯函数：注册表 → 冻结的块库条目数组 */
export function createPaletteItems(registry: BlockRegistry): readonly PaletteItem[] {
  return Object.freeze(registry.list().map(paletteItemFor));
}

/** 子模块接口标签条目（仅子模块作用域显示；从注册表可解析的 Inport / Outport 派生） */
export function createInterfacePaletteItems(registry: BlockRegistry): readonly PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const kind of ['Inport', 'Outport']) {
    const spec = registry.get(kind);
    if (spec) items.push(paletteItemFor(spec));
  }
  return Object.freeze(items);
}

/** 按语义类别分组，保持注册表顺序 */
export function groupPaletteItems(
  items: readonly PaletteItem[],
): ReadonlyArray<{ readonly group: string; readonly items: readonly PaletteItem[] }> {
  const groups: Array<{ group: string; items: PaletteItem[] }> = [];
  for (const item of items) {
    let bucket = groups.find((entry) => entry.group === item.group);
    if (!bucket) {
      bucket = { group: item.group, items: [] };
      groups.push(bucket);
    }
    bucket.items.push(item);
  }
  return Object.freeze(
    groups.map((entry) => Object.freeze({ group: entry.group, items: Object.freeze(entry.items) })),
  );
}

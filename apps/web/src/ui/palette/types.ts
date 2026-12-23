/**
 * T19 块库（显示层）类型。
 *
 * 显示数据全部由 `BlockSpec` 派生：`id` / `label` 取 spec.id，`ports` 取 spec.ports，
 * `icon` 按 spec.kind 给出默认图形。本文件与同目录实现均不声明任何端口名。
 */
import type { BlockRegistry, BlockSpec, PortSpec } from '@ode/contracts';

/** 块库条目的端口预览：唯一来源是 BlockSpec.ports */
export interface PalettePortView {
  readonly name: string;
  readonly direction: PortSpec['direction'];
  readonly type: PortSpec['type'];
  readonly handleId: string;
}

/** 块库条目：类型名、端口名、默认图标，不含几何/颜色字段 */
export interface PaletteItem {
  readonly spec: BlockSpec;
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  readonly kind: BlockSpec['kind'];
  readonly group: string;
  readonly stateElement: boolean;
  readonly ports: readonly PalettePortView[];
}

export interface PaletteProps {
  /** 注入冻结的 BlockRegistry（T00 契约），块库不自建注册表 */
  registry: BlockRegistry;
  /** 点击条目（等价于拖入画布的落点由调用方决定） */
  onAdd?: (spec: BlockSpec) => void;
  /** 拖拽开始通知，参数为被拖动的 BlockSpec */
  onDragStart?: (spec: BlockSpec) => void;
  /** 当前是否处于子模块作用域：仅在子模块内显示“子模块接口”分组（Inport/Outport 标签） */
  interfaceScope?: boolean;
  /** 子模块作用域中点击/双击接口标签条目（Inport / Outport） */
  onAddInterface?: (spec: BlockSpec) => void;
}

/** 拖拽载荷只带块类型 ID；端口名在落点处再从 BlockSpec.ports 派生 */
export interface BlockDragPayload {
  readonly blockType: string;
}

export type { BlockRegistry, BlockSpec };

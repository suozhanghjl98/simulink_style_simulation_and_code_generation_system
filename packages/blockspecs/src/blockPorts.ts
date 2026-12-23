/**
 * 统一端口派生（画布 selector / 校验 / 检查器 / 编译器展开共用）。
 *
 * - 普通块：沿用 portsForBlock（Compute 由函数体派生，其余取 BlockSpec.ports）；
 * - Inport：固定一个输出端口；Outport：固定一个输入端口；
 * - Subsystem：端口由目标定义内 Inport/Outport 标签的 params.name 动态派生，
 *   按 params.order（缺省视为无穷大）再按块 ID 稳定排序。
 *
 * 本模块为纯函数，不引入任何状态或几何字段。
 */
import type {
  BlockRegistry,
  BlockSpec,
  PortSpec,
  Semantic,
  SemanticBlock,
  SubsystemDef,
} from '@ode/contracts';
import { portsForBlock } from './computePorts';

/** Inport 标签的固定输出端口名 */
export const INPORT_OUTPUT_PORT = 'y';
/** Outport 标签的固定输入端口名 */
export const OUTPORT_INPUT_PORT = 'u';

/** 子模块接口标签信息（名称已去首尾空白） */
export interface SubsystemLabel {
  readonly block: SemanticBlock;
  readonly id: string;
  readonly name: string;
  readonly order: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 读取标签名称（去首尾空白；非字符串视为空串） */
export function portLabelName(block: SemanticBlock | undefined): string {
  const params = isRecord(block?.params) ? block.params : {};
  return typeof params.name === 'string' ? params.name.trim() : '';
}

/** 读取标签排序序号（有限数值，否则 undefined） */
export function portLabelOrder(block: SemanticBlock | undefined): number | undefined {
  const params = isRecord(block?.params) ? block.params : {};
  return typeof params.order === 'number' && Number.isFinite(params.order)
    ? params.order
    : undefined;
}

function compareLabels(a: SubsystemLabel, b: SubsystemLabel): number {
  const ao = a.order ?? Number.POSITIVE_INFINITY;
  const bo = b.order ?? Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao < bo ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function collectLabels(
  def: SubsystemDef | undefined,
  type: 'Inport' | 'Outport',
): SubsystemLabel[] {
  const blocks = Array.isArray(def?.blocks) ? def.blocks : [];
  const labels: SubsystemLabel[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== type) continue;
    const id = String(block.id ?? '');
    labels.push({ block, id, name: portLabelName(block), order: portLabelOrder(block) });
  }
  labels.sort(compareLabels);
  return labels;
}

/** 定义内输入标签（父级输入端口来源），按 order、ID 稳定排序 */
export function subsystemInputLabels(def: SubsystemDef | undefined): SubsystemLabel[] {
  return collectLabels(def, 'Inport');
}

/** 定义内输出标签（父级输出端口来源），按 order、ID 稳定排序 */
export function subsystemOutputLabels(def: SubsystemDef | undefined): SubsystemLabel[] {
  return collectLabels(def, 'Outport');
}

/** 子模块定义 → 父级 Subsystem 实例端口（Inport → 输入端口，Outport → 输出端口） */
export function subsystemPorts(def: SubsystemDef | undefined): PortSpec[] {
  if (!def) return [];
  const inputs = subsystemInputLabels(def).map(
    (label): PortSpec => ({ name: label.name, direction: 'in', type: 'real' }),
  );
  const outputs = subsystemOutputLabels(def).map(
    (label): PortSpec => ({ name: label.name, direction: 'out', type: 'real' }),
  );
  return [...inputs, ...outputs];
}

/** 结构块类型判定（不依赖注册表即可识别） */
export function isStructuralBlockType(type: string): boolean {
  return type === 'Subsystem' || type === 'Inport' || type === 'Outport';
}

/**
 * 统一的块端口派生入口。
 * `semantic` 只用于解析 Subsystem 的目标定义；普通块行为与 portsForBlock 完全一致。
 */
export function resolveBlockPorts(
  block: SemanticBlock | undefined,
  semantic: Semantic | undefined,
  registry: BlockRegistry | undefined,
): PortSpec[] {
  if (!block) return [];
  const type = String(block.type);
  if (type === 'Subsystem') {
    const params = isRecord(block.params) ? block.params : {};
    const definitionId = typeof params.definition === 'string' ? params.definition : '';
    const def = semantic?.subsystems?.[definitionId];
    return subsystemPorts(def);
  }
  if (type === 'Inport') {
    return [{ name: INPORT_OUTPUT_PORT, direction: 'out', type: 'real' }];
  }
  if (type === 'Outport') {
    return [{ name: OUTPORT_INPUT_PORT, direction: 'in', type: 'real' }];
  }
  const spec: BlockSpec | undefined = registry?.get(type);
  if (!spec) return [];
  return portsForBlock(spec, isRecord(block.params) ? block.params : {});
}

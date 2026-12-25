/**
 * 统一端口派生（画布 selector / 校验 / 检查器 / 编译器展开共用）。
 *
 * - 普通块：沿用 portsForBlock（Compute 由函数体派生，其余取 BlockSpec.ports）；
 * - Inport：固定一个输出端口；Outport：固定一个输入端口；
 * - Subsystem：端口由目标定义内 Inport/Outport 标签的 params.name 动态派生，
 *   按 params.order（显示序号，未设置排最后）、块 ID 稳定排序。
 *
 * 本模块为纯函数，不引入任何状态或几何字段。
 */
import type {
  BlockRegistry,
  BlockSpec,
  EnableSpec,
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
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 读取标签名称（去首尾空白；非字符串视为空串） */
export function portLabelName(block: SemanticBlock | undefined): string {
  const params = isRecord(block?.params) ? block.params : {};
  return typeof params.name === 'string' ? params.name.trim() : '';
}

/** 读取标签在子模块封装上的显示序号；未设置或非法时返回 undefined（排在已设置之后） */
export function portLabelOrder(block: SemanticBlock | undefined): number | undefined {
  const params = isRecord(block?.params) ? block.params : {};
  const raw = params.order;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : undefined;
}

function compareLabels(a: SubsystemLabel, b: SubsystemLabel): number {
  const ao = portLabelOrder(a.block) ?? Number.MAX_SAFE_INTEGER;
  const bo = portLabelOrder(b.block) ?? Number.MAX_SAFE_INTEGER;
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
    labels.push({ block, id, name: portLabelName(block) });
  }
  labels.sort(compareLabels);
  return labels;
}

/** 定义内输入标签（父级输入端口来源），按显示序号、块 ID 稳定排序 */
export function subsystemInputLabels(def: SubsystemDef | undefined): SubsystemLabel[] {
  return collectLabels(def, 'Inport');
}

/** 定义内输出标签（父级输出端口来源），按显示序号、块 ID 稳定排序 */
export function subsystemOutputLabels(def: SubsystemDef | undefined): SubsystemLabel[] {
  return collectLabels(def, 'Outport');
}

/** 同向标签按当前显示顺序排列后的块 ID 列表 */
export function orderedPortLabelIds(
  def: SubsystemDef | undefined,
  type: 'Inport' | 'Outport',
): string[] {
  return (type === 'Inport' ? subsystemInputLabels(def) : subsystemOutputLabels(def)).map(
    (label) => label.id,
  );
}

/** 标签当前显示位次（1..N）；不存在返回 undefined */
export function portLabelRank(
  def: SubsystemDef | undefined,
  type: 'Inport' | 'Outport',
  blockId: string,
): number | undefined {
  const index = orderedPortLabelIds(def, type).indexOf(blockId);
  return index < 0 ? undefined : index + 1;
}

/**
 * 插入排序式重排：将 blockId 移至目标位次（1..N），其余同向标签顺移，
 * 返回重排后全部同向标签应写入的稠密序号 1..N。
 * 例：原顺序 1,2,3,4,5 中把第 4 位改到第 2 位 → 原编号顺序 1,4,2,3,5。
 */
export function reorderPortLabels(
  def: SubsystemDef | undefined,
  type: 'Inport' | 'Outport',
  blockId: string,
  targetRank: number,
): Array<{ blockId: string; order: number }> {
  const ids = orderedPortLabelIds(def, type);
  const from = ids.indexOf(blockId);
  if (from < 0 || !Number.isInteger(targetRank) || targetRank < 1) return [];
  const to = Math.min(ids.length - 1, Math.max(0, targetRank - 1));
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved);
  return ids.map((id, index) => ({ blockId: id, order: index + 1 }));
}

/** 读取子模块定义的使能配置；缺省或非法时返回 undefined（禁止使能端口） */
export function subsystemEnableSpec(def: SubsystemDef | undefined): EnableSpec | undefined {
  if (!isRecord(def)) return undefined;
  const enable = (def as unknown as Record<string, unknown>).enable;
  return isRecord(enable) ? (enable as EnableSpec) : undefined;
}

/**
 * 子模块定义 → 父级 Subsystem 实例端口。
 * 存在 enable 时，自动生成的布尔使能端口恒置于所有输入最前面（不参与 order 重排）；
 * 其后依次是普通 Inport 派生输入与 Outport 派生输出。
 */
export function subsystemPorts(def: SubsystemDef | undefined): PortSpec[] {
  if (!def) return [];
  const inputs: PortSpec[] = [];
  const enable = subsystemEnableSpec(def);
  if (enable) {
    const name = typeof enable.portName === 'string' ? enable.portName.trim() || 'en' : 'en';
    inputs.push({ name, direction: 'in', type: 'boolean', role: 'enable' });
  }
  for (const label of subsystemInputLabels(def)) {
    inputs.push({ name: label.name, direction: 'in', type: 'real' });
  }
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

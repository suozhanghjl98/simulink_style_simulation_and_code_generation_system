/**
 * ComputePlan / ExecutablePlan / Frame 契约类型。
 * 与 schema/*.schema.json 一一对应；`eval` 是唯一不可序列化的运行时注入项。
 */
import type { Boundaries, GuardDecl, GuardKey, ResolvedParameter, SignalStoreMeta, SolverConfig } from './model';
import type { DataType, FrameState, PartitionKind, SinkKind, SourceKind } from './constants';

/** 槽位下标或编译器常量引用（如 "const.kp"） */
export type Operand = number | string;

/** T_min | m*T_min | continuous */
export type Period = string;

/** 0.2 版 1.2.4：rateGroups 中 k_i = T_i/h = m_i*k_min，n mod k_i == 0 到期 */
export interface RateGroup {
  period: Period;
  k: number;
  m?: number;
  tasks?: string[];
}

export interface FlowInfo {
  /** 流程控制是否已静态展开为直线节点/定界循环 */
  unrolled: boolean;
  /** W_DYNAMIC_FLOW 等警告：不阻断编译、仿真与代码生成 */
  warnings: string[];
  /** 不可展开流程按循环体单次执行最坏情况复用的固定槽位数 */
  maxLoopBodySlots?: number;
}

/** 固定槽位源，不参与 slot 复用 */
export interface Source {
  slot: number;
  kind: SourceKind;
  id: string;
  name?: string;
  period?: Period;
  /** 占用的标量槽位数；缺省 1 */
  size?: number;
  /** ShapeSpec 字符串；仅跨度 > 1 时登记 */
  shape?: string;
  /** kind='guard-hold' 时：该寄存器对应的守卫 Outport 与输出策略 */
  guardHold?: {
    guard: GuardKey;
    index: number;
    initialOutput: number;
    disabledOutput: 'hold' | 'reset';
  };
}

export type PlanNodeKind = 'op' | 'assign' | 'if' | 'bounded-for' | 'general-for' | 'return';

export interface PlanNode {
  id: string;
  /** FunctionSpec.id */
  op: string;
  in: Operand[];
  out: number;
  kind?: PlanNodeKind;
  /** 块 ID 注释保留以便追溯（T13 代码报告） */
  blockId?: string;
  period?: Period;
  comment?: string;
  /** 守卫键；缺省即无条件 */
  guard?: GuardKey;
}

export interface PlanOutput {
  name: string;
  slot: number;
  /** 占用的标量槽位数；缺省 1 */
  size?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
}

/** sinks 仅 unitdelay；1/z 写回统一在整张 DAG 求值之后 */
export interface Sink {
  name: string;
  slot: number;
  kind: SinkKind;
  blockId?: string;
  period?: Period;
  /** 占用的标量槽位数；缺省 1 */
  size?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
}

/** 阶段状态快照：由求解器传入，eval 不得读取全局状态 */
export interface StateSnapshot {
  continuous: readonly number[];
  discrete: readonly number[];
  zoh: readonly number[];
  time?: number;
}

export type EvalInputs = Readonly<Record<string, number>>;
export type SlotVector = readonly number[] | Float64Array;

/**
 * 无状态纯函数入口：dx/dt = f(x, t, u) 等导数与组合计算。
 * 可在一步内以不同 stage 状态多次调用；多步/隐式历史缓冲属 SolverRuntime 私有。
 */
export type ComputePlanEval = (
  stateSnapshot: StateSnapshot,
  time: number,
  inputs: EvalInputs,
) => SlotVector;

/** 03 号 2.6 字段级契约。固定顺序：采样边界锁存 → nodes → sinks → outputs */
/** 单个计划节点的类型标注：结果槽位类型与按 in 顺序对齐的操作数类型 */
export interface PlanNodeTypes {
  out: DataType;
  /** 与 PlanNode.in 一一对应（字面量记录其上下文采用类型） */
  in: DataType[];
}

/**
 * 计划级类型表（整模型类型化仿真）：编译期由类型推定得到，解释器据此按类型
 * 执行运算与取值。缺省（未标注 dtype 的旧模型）不生成，解释器保持 double 行为。
 */
export interface PlanTypes {
  /** 与 nodes 按下标对齐；缺省项按 float64 处理 */
  nodes: Array<PlanNodeTypes | undefined>;
  /** 按固定槽位下标索引的源类型（input/constant/state/latch） */
  sources: DataType[];
  /** 与 sinks 按下标对齐 */
  sinks: DataType[];
  /** 与 outputs 按下标对齐 */
  outputs: DataType[];
}

export interface ComputePlan {
  partition: PartitionKind;
  period: Period;
  rateGroups: RateGroup[];
  flow: FlowInfo;
  sources: Source[];
  /** 已按拓扑序排列；ID 由规范化节点生成顺序冻结 */
  nodes: PlanNode[];
  /** 实际所需中间值槽位数；生成代码即 real_t v[slots] */
  slots: number;
  outputs: PlanOutput[];
  sinks: Sink[];
  /** 编译器常量表，编译期内联；可调量只在 inputSources / ModelIn */
  constants: Record<string, number>;
  /** 编译期常量数组 ROM（行主序扁平数值，键为常量名）；仅数组 ROM 出现时写入 */
  romConstants?: Record<string, number[]>;
  /** 类型化仿真：计划级类型标注；未标注 dtype 的模型缺省 */
  types?: PlanTypes;
  /** 起始槽位 → ShapeSpec 字符串；缺省 = 每槽 1 标量 */
  slotShapes?: Record<number, string>;
  /** 标量槽位总数；缺省时等于 slots */
  totalSlots?: number;
  /** 运行时注入，不参与 JSON 序列化（JSON Schema 不含此字段） */
  eval?: ComputePlanEval;
  /** 守卫声明表（仅存在使能子系统时出现；缺省即无条件） */
  guards?: GuardDecl[];
}

/** 紧凑布局：连续状态、离散状态、ZOH 锁存值分别连续存放 */
export interface StateLayoutEntry {
  id: string;
  index: number;
  blockId?: string;
  kind?: string;
  /** 对应 ComputePlan.sources 的固定槽位 */
  slot?: number;
  /** ShapeSpec 字符串；缺省 = scalar */
  shape?: string;
  /** 占用的标量状态元素数；缺省 1 */
  size?: number;
}

export interface StateLayout {
  continuous: StateLayoutEntry[];
  discrete: StateLayoutEntry[];
  zoh: StateLayoutEntry[];
}

export type InitialValues = Record<string, number | number[]>;

/** 节拍表（02 号 1.2.5）；改 h 触发 k_min 与 rateGroups 重算并要求整除 */
export interface TickTable {
  /** 离散步长；纯连续且无离散步长时不设置 */
  h?: number;
  T_min?: number;
  k_min?: number;
  rateGroups: RateGroup[];
  /** 当前步序号，n mod k_i == 0 到期 */
  n?: number;
}

/** 作为函数输入传入的可调量；生成代码中位于 ModelIn，set_param 只作用于它们 */
export interface InputSourceDef {
  name: string;
  tunable?: boolean;
  defaultValue?: number;
  type?: string;
  slot?: number;
  blockId?: string;
}

export interface ProbeBinding {
  id: string;
  name?: string;
  signal?: string;
  slot?: number;
  source?: string;
  kind?: string;
  /** 观测器块 ID（Observer 派生的探针） */
  blockId?: string;
  /** 结果展示分组 */
  group?: string;
}

/** 02 号 1.2.5 / 03 号 2.6：代码生成期的附加契约 */
export interface ExecutablePlan {
  stateLayout: StateLayout;
  initialValues: InitialValues;
  tick: TickTable;
  /** tick 的兼容别名 */
  tickTable?: TickTable;
  /** C3 闭包对应的离散分区，是代码生成的唯一输入 */
  discretePlan: ComputePlan;
  continuousPlan: ComputePlan;
  inputSources: Record<string, InputSourceDef>;
  probes: ProbeBinding[];
  solverConfig: SolverConfig;
  boundaries?: Boundaries;
  /** 已解析的全局参数表（C 代码生成 const struct；缺省表示无全局参数） */
  globalParameters?: Record<string, ResolvedParameter>;
  /** 信号变量存储元数据（C 代码生成静态 struct 与初始化；缺省表示无变量） */
  signalStores?: SignalStoreMeta[];
  /** 守卫声明表（仅存在使能子系统时出现；缺省即无条件） */
  guards?: GuardDecl[];
}

/** 等间隔抽样用 t[]+v[]；min/max 包络用 t[]+min[]+max[]（Schema 强制二选一） */
export interface FrameSignal {
  id: string;
  name?: string;
  /** 结果展示分组（来自观测器；可选） */
  group?: string;
  t?: number[];
  v?: number[];
  min?: number[];
  max?: number[];
  unit?: string;
}

export interface FrameWindow {
  maxSignals?: number;
  maxPoints?: number;
}

/** 帧式批量推进；seq 单调递增，前端按 seq 增量绘制 */
export interface Frame {
  kind: 'frame';
  seq: number;
  t0: number;
  t1: number;
  signals: FrameSignal[];
  state: FrameState;
  window?: FrameWindow;
}

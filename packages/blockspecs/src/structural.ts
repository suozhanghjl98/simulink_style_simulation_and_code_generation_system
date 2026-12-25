/**
 * 子模块结构块（Subsystem / Inport / Outport）的 BlockSpec（T01 扩展）。
 *
 * 这些块不出现在普通块库（BLOCK_SPEC_LIST 仍只含五类普通块），
 * 但可由 blockRegistry.get/has 解析，供画布、校验与检查器统一查表。
 * 端口语义：
 *  - Subsystem：端口由定义内 Inport/Outport 标签动态派生（见 blockPorts.ts）；
 *  - Inport：固定一个输出端口 y；Outport：固定一个输入端口 u。
 */
import type { BlockSpec, JsonSchema } from '@ode/contracts';
import { CODEGEN_TYPE_SPEC_LIST, DTYPE_PROPERTY } from './blocks';

const LABEL_NAME_PROPERTY: JsonSchema = {
  title: '端口名称',
  description: '外部端口名（去首尾空白后非空且在同一子模块内唯一）',
  type: 'string',
  minLength: 1,
};

/** 封装端口显示位次：1..N 稠密序号，修改时其余同向端口顺移；未设置排在已设置之后 */
const PORT_ORDER_PROPERTY: JsonSchema = {
  title: '端口排序',
  description: '在子模块封装上的显示位次（1 起）；修改后其余同向端口顺移，新端口排在最后',
  type: 'integer',
  minimum: 1,
};

/** Inport 参数：端口名称 + 可设置的接口数据类型（组件代码生成目标内必填）+ 封装显示顺序 */
const INPORT_PARAMS: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: '输入标签参数',
  type: 'object',
  properties: {
    name: LABEL_NAME_PROPERTY,
    dtype: {
      ...DTYPE_PROPERTY,
      description: '接口端口数据类型；组件代码生成目标内必填',
      default: 'defaultFloat',
    },
    order: PORT_ORDER_PROPERTY,
  },
  required: ['name'],
  additionalProperties: false,
};

/** Outport 参数：端口名称 + 封装显示顺序 + 使能子系统禁用输出策略（输出类型由上游驱动信号推断，不需要 dtype） */
const OUTPORT_PARAMS: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: '输出标签参数',
  type: 'object',
  properties: {
    name: LABEL_NAME_PROPERTY,
    order: PORT_ORDER_PROPERTY,
    disabledOutput: {
      title: '禁用时输出',
      description: '使能子系统禁用步的输出策略；仅定义含 enable 时生效',
      type: 'string',
      enum: ['hold', 'reset'],
      default: 'hold',
    },
    initialOutput: {
      title: '初始输出',
      description: '禁用或初始输出值；仅 disabledOutput=reset 时生效',
      type: 'number',
      default: 0,
    },
  },
  required: ['name'],
  additionalProperties: false,
};

/** 父级子模块实例：语义参数仅记录定义 ID，端口由定义动态派生 */
export const SUBSYSTEM_SPEC: BlockSpec = {
  id: 'Subsystem',
  displayName: '子模块',
  kind: 'subsystem',
  ports: [],
  params: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: '子模块参数',
    type: 'object',
    properties: {
      definition: {
        title: '子模块定义',
        description: 'semantic.subsystems 中的定义 ID',
        type: 'string',
        minLength: 1,
      },
      parameterValues: {
        title: '局部参数值',
        description: '按定义声明的局部参数名 → 数值；类型由定义内部固定，缺省值由定义提供',
        type: 'object',
        additionalProperties: { type: 'number' },
      },
    },
    required: ['definition'],
    additionalProperties: false,
  },
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '子模块本身不调度采样周期：展开后由内部块决定',
  },
  codegen: {
    enabled: true,
    role: 'subsystem-expanded',
  },
  computeKernel: 'subsystem: 编译期展开为内部块与连线（expandSubsystems）',
};

/** 子模块内部输入标签：固定输出端口 y，参数 name 为父级输入端口名 */
export const INPORT_SPEC: BlockSpec = {
  id: 'Inport',
  displayName: '输入标签',
  kind: 'port-label',
  ports: [{ name: 'y', direction: 'out', type: 'real' }],
  params: INPORT_PARAMS,
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '接口标签不参与计算；编译期展开时与父级输入端口直连',
  },
  codegen: {
    enabled: false,
    role: 'subsystem-inport',
  },
  computeKernel: 'inport-label: 父级 Subsystem 输入端口在本定义内部的信号源',
};

/** 子模块内部输出标签：固定输入端口 u，参数 name 为父级输出端口名 */
export const OUTPORT_SPEC: BlockSpec = {
  id: 'Outport',
  displayName: '输出标签',
  kind: 'port-label',
  ports: [{ name: 'u', direction: 'in', type: 'real' }],
  params: OUTPORT_PARAMS,
  isStateElement: false,
  stateCount: 0,
  samplePeriod: {
    required: false,
    defaultAllowed: false,
    constraint: '接口标签不参与计算；编译期展开时驱动父级 Subsystem 输出端口',
  },
  codegen: {
    enabled: false,
    role: 'subsystem-outport',
  },
  computeKernel: 'outport-label: 本定义内部信号驱动父级 Subsystem 输出端口',
};

/** 结构块定义列表（仅用于隐藏注册表项；不进入普通块库/组件表） */
export const STRUCTURAL_SPEC_LIST: readonly BlockSpec[] = Object.freeze([
  SUBSYSTEM_SPEC,
  INPORT_SPEC,
  OUTPORT_SPEC,
  ...CODEGEN_TYPE_SPEC_LIST,
]);

export const STRUCTURAL_SPEC_IDS: readonly string[] = Object.freeze(
  STRUCTURAL_SPEC_LIST.map((spec) => spec.id),
);

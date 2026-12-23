/**
 * T20 检查器面板的注入类型。
 *
 * 纪律：只依赖 T00 冻结契约（Command / Diagnostic / EditorAdapter）与只读的
 * BlockSpec.params；编译诊断一律来自后端权威结果（用 mock 注入），
 * 前端不做任何函数体解析、类型推导、拓扑检查或参数语义推导。
 */
import type { BlockSpec, Command, Diagnostic, EditorAdapter } from '@ode/contracts';
import type { UiSchema } from '@rjsf/utils';

/** 交互事件一律折成纯语义 Command，由外部（store.dispatch）落地 */
export type CommandSink = (cmd: Command) => void;

export interface CompileDiagnosticsRequest {
  blockId: string;
  /** 编排层裁决：Compute 函数体字段名统一 params.body */
  body: string;
}

/** 后端权威编译诊断源；T20 用 mock 实现，不 import 编译器或同批其它卡 */
export interface DiagnosticSource {
  compile(
    request: CompileDiagnosticsRequest,
  ): readonly Diagnostic[] | Promise<readonly Diagnostic[]>;
}

export interface InspectorOptions {
  spec: BlockSpec;
  blockId: string;
  /** 当前语义块的 params（含 params.body） */
  params: Record<string, unknown>;
  /** 诊断列表定位唯一入口 */
  adapter: EditorAdapter;
  dispatch: CommandSink;
  diagnostics?: DiagnosticSource;
  /** 仅用于外观；不得含 JSON Schema 语义键 */
  uiSchema?: UiSchema;
  document?: Document;
  /** 当前显示名称（来自 view node label，为空表示默认 id） */
  label?: string;
  /** 提供时显示“显示名称”输入框；不自行写语义，只回调外部 */
  onLabelChange?: (label: string) => void;
  /** 当前是否显示输入/输出端口名文字（缺省仅 Compute 模块显示） */
  portLabelsVisible?: boolean;
  /** 提供时显示“显示输入/输出标签”开关；不自行写语义，只回调外部 */
  onPortLabelsChange?: (visible: boolean) => void;
}

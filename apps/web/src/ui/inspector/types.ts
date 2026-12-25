/**
 * T20 检查器面板的注入类型。
 *
 * 纪律：只依赖 T00 冻结契约（Command / Diagnostic / EditorAdapter）与只读的
 * BlockSpec.params；编译诊断一律来自后端权威结果（用 mock 注入），
 * 前端不做任何函数体解析、类型推导、拓扑检查或参数语义推导。
 */
import type { BlockSpec, Command, Diagnostic, EditorAdapter, NodeAppearance } from '@ode/contracts';
import type { UiSchema } from '@rjsf/utils';

/** 交互事件一律折成纯语义 Command，由外部（store.dispatch）落地 */
export type CommandSink = (cmd: Command) => void;

/** 定长 JSON 数组字面值：行主序一维 / 二维数组（rank ≤ 2，元素为有限数值） */
export type ArrayLiteralParamValue = number[] | number[][];

/** 数组字面值解析结果：失败时返回可直接回显到表单的中文提示 */
export type ArrayLiteralParseResult =
  | { readonly ok: true; readonly value: ArrayLiteralParamValue }
  | { readonly ok: false; readonly error: string };

/** 参数字段悬停 ShapeSpec 提示（R19；仅 title 属性，零视觉布局改动） */
export interface ParamShapeTooltip {
  readonly field: string;
  readonly shape: string;
}

export interface CompileDiagnosticsRequest {
  blockId: string;
  /** 编排层裁决：Compute 函数体字段名统一 params.body */
  body: string;
  /** 函数体语言（缺省 python-subset） */
  language?: string;
}

/** 语法检查请求：由后端权威解析器判定，前端不自行解析函数体 */
export interface SyntaxCheckRequest {
  body: string;
  language?: string;
}

/** 语法检查结果：ok 表示无阻断性语法错误 */
export interface SyntaxCheckResult {
  ok: boolean;
  diagnostics: readonly Diagnostic[];
}

/** 后端权威编译诊断源；T20 用 mock 实现，不 import 编译器或同批其它卡 */
export interface DiagnosticSource {
  /** 可选：整模型编译诊断回显 */
  compile?(
    request: CompileDiagnosticsRequest,
  ): readonly Diagnostic[] | Promise<readonly Diagnostic[]>;
  /** 可选：单块函数体语法检查（检查器「语法检查」按钮） */
  checkSyntax?(request: SyntaxCheckRequest): SyntaxCheckResult | Promise<SyntaxCheckResult>;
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
  /** 仅外观：失焦/回车才提交、输入过程不派发 Command 的字段（字段名 → data-testid） */
  commitOnBlurFields?: Readonly<Record<string, string>>;
  document?: Document;
  /** 当前显示名称（来自 view node label，为空表示默认 id） */
  label?: string;
  /** 提供时显示“显示名称”输入框；不自行写语义，只回调外部 */
  onLabelChange?: (label: string) => void;
  /** 当前是否显示输入/输出端口名文字（缺省仅 Compute 模块显示） */
  portLabelsVisible?: boolean;
  /** 提供时显示“显示输入/输出标签”开关；不自行写语义，只回调外部 */
  onPortLabelsChange?: (visible: boolean) => void;
  /** 当前模块外观自定义颜色（缺省字段回退到 defaultAppearance） */
  appearance?: NodeAppearance;
  /** 当前模块按类型决定的默认配色（用于取色器初始值与“恢复默认”判定） */
  defaultAppearance?: NodeAppearance;
  /** 提供时显示“外观”颜色设置；只回调外部写入 view，不自行改语义 */
  onAppearanceChange?: (appearance: NodeAppearance | undefined) => void;
  /** 外部脚本文件模式下，从服务端工作区路径载入脚本内容；返回解析后的相对路径与内容 */
  loadScriptFile?: (path: string) => Promise<{ path: string; content: string }>;
}

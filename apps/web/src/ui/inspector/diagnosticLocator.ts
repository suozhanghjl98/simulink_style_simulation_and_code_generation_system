/**
 * 诊断定位：按 Diagnostic.path 与 origin 走 EditorAdapter 契约定位视图节点/端口。
 *
 * 定位只做契约字段的机械映射（origin.nodeId/blockId/port、JSON Pointer 字段段），
 * 不做任何模型语义推导；画布聚焦一律调用 adapter.focus(origin)，
 * 节点查询一律调用 adapter.locate(id)。offset 字符区间交给函数体编辑器高亮。
 */
import type {
  CanvasNode,
  CharacterRange,
  Diagnostic,
  DiagnosticOrigin,
  EditorAdapter,
} from '@ode/contracts';
import type { BodyEditor } from './bodyEditor';
import type { ParamPanel } from './paramPanel';

export interface DiagnosticLocation {
  readonly path: string;
  readonly origin: DiagnosticOrigin;
  readonly nodeId?: string;
  readonly port?: string;
  readonly node?: CanvasNode;
  readonly field?: string;
  readonly offset?: CharacterRange;
  /** 唯一定位到视图节点（带 port 时还须端口存在） */
  readonly resolved: boolean;
}

/** JSON Pointer 里 /semantic/blocks/<id>/ 的 id 段；纯字符串解析，不查语义模型 */
function blockIdFromPath(path: string): string | undefined {
  const tokens = path.replace(/^\//, '').split('/');
  const index = tokens.indexOf('blocks');
  const id = index >= 0 ? tokens[index + 1] : undefined;
  // 纯数字是数组下标而非块 ID，无法映射视图节点；交由 origin 定位
  return id && !/^\d+$/.test(id) ? id : undefined;
}

export function parsePathTokens(path: string): string[] {
  return path
    .replace(/^\//, '')
    .split('/')
    .filter((token) => token.length > 0)
    .map((token) => token.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/**
 * 解析单条诊断的定位结果。
 * origin 是唯一定位块/端口的权威来源；path 仅用于参数字段与辅助 ID 提取。
 */
export function resolveDiagnosticLocation(
  diagnostic: Diagnostic,
  adapter: EditorAdapter,
  fieldNames: readonly string[] = [],
): DiagnosticLocation {
  const origin: DiagnosticOrigin = diagnostic.origin ?? {};
  const nodeId = origin.nodeId ?? origin.blockId ?? blockIdFromPath(diagnostic.path);
  const node = nodeId !== undefined ? adapter.locate(nodeId) : undefined;
  const port =
    origin.port !== undefined && node?.ports.some((p) => p.name === origin.port)
      ? origin.port
      : undefined;
  const paramsAt = parsePathTokens(diagnostic.path).lastIndexOf('params');
  const candidates =
    paramsAt >= 0 ? parsePathTokens(diagnostic.path).slice(paramsAt + 1) : parsePathTokens(diagnostic.path);
  const field = [...candidates].reverse().find((token) => fieldNames.includes(token));

  return {
    path: diagnostic.path,
    origin,
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(node !== undefined ? { node } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(diagnostic.offset ? { offset: diagnostic.offset } : {}),
    resolved: node !== undefined && (origin.port === undefined || port !== undefined),
  };
}

export interface FocusTargets {
  adapter: EditorAdapter;
  paramPanel?: ParamPanel;
  bodyEditor?: BodyEditor;
}

/** 诊断列表点击：EditorAdapter 聚焦 + 表单字段高亮 + offset 字符区间高亮 */
export function focusDiagnostic(
  diagnostic: Diagnostic,
  targets: FocusTargets,
): DiagnosticLocation {
  const origin = diagnostic.origin ?? {};
  targets.adapter.focus(origin);
  const fieldNames = targets.paramPanel
    ? Object.keys(targets.paramPanel.schema.properties ?? {})
    : [];
  const location = resolveDiagnosticLocation(diagnostic, targets.adapter, fieldNames);
  if (location.field !== undefined) targets.paramPanel?.highlightField(diagnostic.path);
  else targets.paramPanel?.clearHighlight();
  targets.bodyEditor?.highlightRange(diagnostic.offset);
  return location;
}

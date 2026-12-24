/** 诊断契约：path 为 JSON Pointer，origin 唯一定位块/端口，offset 为函数体字符区间 */
import type { DiagnosticCode } from './constants';
import { DIAGNOSTIC_SEVERITY, type KnownDiagnosticCode } from './constants';

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

/** 受限函数体文本中的字符区间（T20 高亮用） */
export interface CharacterRange {
  start: number;
  end: number;
}

export interface DiagnosticOrigin {
  blockId?: string;
  port?: string;
  lineId?: string;
  signal?: string;
  nodeId?: string;
  partition?: string;
}

export interface Diagnostic {
  code: DiagnosticCode;
  severity: DiagnosticSeverity;
  message: string;
  /** JSON Pointer，如 /semantic/blocks/0/params/x0 */
  path: string;
  origin?: DiagnosticOrigin;
  /** 函数体内字符区间；T20 诊断列表点击定位并高亮 */
  offset?: CharacterRange;
}

/** 错误阻断编译；W_DYNAMIC_FLOW 等警告进入诊断列表与代码报告，不阻断 */
export function isBlocking(diagnostic: Diagnostic): boolean {
  return diagnostic.severity === 'error';
}

export function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some(isBlocking);
}

export function codeSeverity(code: DiagnosticCode): DiagnosticSeverity {
  return code in DIAGNOSTIC_SEVERITY
    ? DIAGNOSTIC_SEVERITY[code as KnownDiagnosticCode]
    : 'error';
}

/** 纯函数诊断构造器，保证 severity 与常量表一致 */
export function makeDiagnostic(
  code: DiagnosticCode,
  message: string,
  path: string,
  extra: Partial<Pick<Diagnostic, 'origin' | 'offset' | 'severity'>> = {},
): Diagnostic {
  return {
    code,
    severity: extra.severity ?? codeSeverity(code),
    message,
    path,
    ...(extra.origin ? { origin: extra.origin } : {}),
    ...(extra.offset ? { offset: extra.offset } : {}),
  };
}

/** 把警告码抽出为 flow.warnings / CodegenReport.warnings */
export function warningCodes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);
}

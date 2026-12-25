/**
 * matlab-subset 诊断构造与跨方言定向提示（docs/15 §1、§6；V16、V25）。
 * 所有诊断携带相对 Compute.params.body 的 offset 字符区间与 hint 文案。
 */
import { codeSeverity, type Diagnostic } from '../../../contracts/src/diagnostics';
import type { Span } from './ast';

export type MatlabDiagnosticCode =
  | 'E_BODY_SYNTAX'
  | 'E_BODY_OPERATOR'
  | 'E_COMPUTE_STATE'
  | 'E_TYPE_CONFLICT'
  | 'E_TYPE_RANGE'
  | 'E_SHAPE'
  | 'E_SHAPE_RANGE';

export interface MatlabDiagnostic extends Diagnostic {
  code: MatlabDiagnosticCode;
  /** 所有 matlab-subset 诊断均携带字符区间 */
  offset: Span;
  hint?: string;
}

/** 跨方言定向提示（docs/15 §1） */
export const MATLAB_TO_ODEPY_HINT =
  'MATLAB 风格请写 `*` / `.*` / `zeros` / `function` / `v(1)`（1-based）；如需 NumPy 写法请将 `language` 改为 `odepy`';
export const MATLAB_RETURN_HINT =
  'MATLAB 子集通过给输出变量赋值返回，不写 `return`；如需 Python 风格请将 `language` 改为 `odepy`';

export function makeMatlabDiagnostic(
  code: MatlabDiagnosticCode,
  message: string,
  offset: Span,
  hint?: string,
): MatlabDiagnostic {
  const fullMessage = hint ? `${message}；${hint}` : message;
  return {
    code,
    severity: codeSeverity(code),
    message: fullMessage,
    path: '/params/body',
    offset: { start: offset.start, end: offset.end },
    ...(hint ? { hint } : {}),
  };
}

/** 把单一诊断（含 offset）附加到诊断列表的便捷函数 */
export function pushDiagnostic(
  list: MatlabDiagnostic[],
  code: MatlabDiagnosticCode,
  message: string,
  offset: Span,
  hint?: string,
): void {
  list.push(makeMatlabDiagnostic(code, message, offset, hint));
}

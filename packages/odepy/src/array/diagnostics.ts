/**
 * 双方言共用张量层诊断载体（纯函数，无全局可变状态）。
 *
 * 依据：docs/15 §2.2、§3.1、§6 与 docs/14 §3.3、§6。
 * 所有诊断必须携带相对 Compute.params.body 的字符区间 offset；
 * 规范诊断码复用 packages/contracts/src/constants.ts 的冻结集合。
 */
import { DIAGNOSTIC_CODES, EXTENDED_DIAGNOSTIC_CODES, type DiagnosticCode } from '@ode/contracts';
import { ShapeError, shapeDiagnostic, type ShapeDiagnosticCode } from '@ode/contracts';

/** 函数体字符区间（与 contracts CharacterRange 同构） */
export interface Offset {
  readonly start: number;
  readonly end: number;
}

/** 张量层诊断码集合（全部属于既有诊断码表） */
export type TensorDiagnosticCode =
  | ShapeDiagnosticCode
  | typeof DIAGNOSTIC_CODES.E_COMPUTE_STATE
  | typeof EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE
  | 'E_TYPE_CONFLICT'
  | 'E_BODY_SYNTAX'
  | 'E_BODY_OPERATOR';

export interface TensorDiagnostic {
  readonly code: TensorDiagnosticCode;
  readonly message: string;
  readonly offset: Offset;
  readonly hint?: string;
}

/** 抛出的张量层错误，携带 offset 与规范诊断码 */
export class TensorError extends Error {
  readonly code: TensorDiagnosticCode;
  readonly offset: Offset;
  readonly hint?: string;

  constructor(code: TensorDiagnosticCode, message: string, offset: Offset, hint?: string) {
    super(`[${code}] ${message}`);
    this.name = 'TensorError';
    this.code = code;
    this.offset = offset;
    if (hint !== undefined) this.hint = hint;
  }

  toDiagnostic(): TensorDiagnostic {
    return tensorDiagnostic(this.code, this.message, this.offset, this.hint);
  }
}

/** 纯函数诊断构造器 */
export function tensorDiagnostic(
  code: TensorDiagnosticCode,
  message: string,
  offset: Offset,
  hint?: string,
): TensorDiagnostic {
  return hint === undefined
    ? { code, message, offset }
    : { code, message, offset, hint };
}

/** 复用 contracts.shapeDiagnostic 构造形状诊断并补齐 offset */
export function shapeDiagnosticWithOffset(
  code: ShapeDiagnosticCode,
  message: string,
  offset: Offset,
  hint?: string,
): TensorDiagnostic {
  const base = shapeDiagnostic(code, message, offset);
  return hint === undefined
    ? { code: base.code, message: base.message, offset }
    : { code: base.code, message: base.message, offset, hint };
}

/** 把 contracts 的 ShapeError 转为带 offset 的 TensorError，保持诊断码不变 */
export function withOffset(err: unknown, offset: Offset, hint?: string): TensorError {
  if (err instanceof TensorError) {
    return err.offset.start === offset.start && err.offset.end === offset.end
      ? err
      : new TensorError(err.code, err.message, offset, hint ?? err.hint);
  }
  if (err instanceof ShapeError) {
    return new TensorError(err.code, err.message, offset, hint);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new TensorError('E_SHAPE', message, offset, hint);
}

/** 类型守卫 */
export function isTensorError(err: unknown): err is TensorError {
  return err instanceof TensorError;
}

/** 转换为 contracts.Diagnostic（供前端合并诊断列表） */
export function toContractDiagnostic(
  diagnostic: TensorDiagnostic,
  path = '/semantic/blocks/0/params/body',
): { code: DiagnosticCode; severity: 'error'; message: string; path: string; offset: Offset } {
  return {
    code: diagnostic.code,
    severity: 'error',
    message: diagnostic.hint === undefined
      ? diagnostic.message
      : `${diagnostic.message}（${diagnostic.hint}）`,
    path,
    offset: diagnostic.offset,
  };
}

/**
 * matlab-subset AST 节点（全部携带相对 Compute.params.body 的 Span 字符区间）。
 * 依据 docs/15 §5.2 EBNF；存储序统一行主序（§2.3）。
 */
export interface Span {
  start: number;
  end: number;
}

export const SCALAR_TYPE_NAMES = [
  'bool', 'int8', 'int16', 'int32', 'uint8', 'uint16', 'uint32', 'float32', 'float64',
] as const;
export type ScalarTypeName = (typeof SCALAR_TYPE_NAMES)[number];

export type MatlabTypeNode =
  | { kind: 'scalar'; name: ScalarTypeName; span: Span }
  | { kind: 'vector'; size: string; element: MatlabTypeNode; span: Span }
  | { kind: 'matrix'; rows: string; cols: string; element: MatlabTypeNode; span: Span };

export interface MatlabParam {
  name: string;
  type?: MatlabTypeNode;
  span: Span;
}

export interface MatlabPragma extends Span {
  kind: 'pragma';
  directive: string;
  /** overflow 指令为 wrap|sat；const 指令为逗号分隔名字列表 */
  value: string;
  names?: string[];
  raw: string;
}

export interface MatlabFunctionDef extends Span {
  kind: 'function_def';
  name: string;
  outputs: MatlabParam[];
  params: MatlabParam[];
  body: MatlabStatement[];
}

export interface MatlabProgram extends Span {
  kind: 'program';
  pragmas: MatlabPragma[];
  function?: MatlabFunctionDef;
}

export interface MatlabAssign {
  kind: 'assign';
  /** assignTarget 的根名字 */
  target: string;
  /** 仅用于语义层识别原地元素赋值并报 E_COMPUTE_STATE */
  targetIndices?: MatlabIndexSuffix[];
  expr: MatlabExpr;
  span: Span;
}

export interface MatlabIfBranch {
  condition: MatlabExpr;
  body: MatlabStatement[];
  span: Span;
}

export interface MatlabIf {
  kind: 'if';
  branches: MatlabIfBranch[];
  elseBody?: MatlabStatement[];
  span: Span;
}

export interface MatlabFor {
  kind: 'for';
  index: string;
  from: MatlabExpr;
  to: MatlabExpr;
  body: MatlabStatement[];
  span: Span;
}

export type MatlabStatement = MatlabAssign | MatlabIf | MatlabFor;

/** 单个索引段：":" 表示全选；start/stop 为闭区间端点（1-based） */
export interface MatlabIndexPart {
  colon: boolean;
  start?: MatlabExpr;
  stop?: MatlabExpr;
  span: Span;
}

export interface MatlabIndexSuffix {
  kind: 'index_suffix';
  parts: MatlabIndexPart[];
  span: Span;
}

export type MatlabExpr =
  | { kind: 'literal'; value: number; isBool: boolean; raw: string; span: Span }
  | { kind: 'name'; name: string; span: Span }
  | { kind: 'unary'; op: '+' | '-' | '~'; arg: MatlabExpr; span: Span }
  | { kind: 'binary'; op: string; left: MatlabExpr; right: MatlabExpr; span: Span }
  | {
      kind: 'compare_chain';
      first: MatlabExpr;
      comparisons: Array<{ op: string; right: MatlabExpr; span: Span }>;
      span: Span;
    }
  | { kind: 'call'; name: string; args: MatlabExpr[]; span: Span }
  | { kind: 'matrix_literal'; rows: MatlabExpr[][]; span: Span }
  | { kind: 'index'; base: MatlabExpr; suffix: MatlabIndexSuffix; span: Span }
  | { kind: 'transpose'; arg: MatlabExpr; span: Span }
  | { kind: 'unsupported'; text: string; span: Span };

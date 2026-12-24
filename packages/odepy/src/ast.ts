/** ODEPy v1 AST 节点（全部携带字符区间 Span） */
export interface Span {
  start: number;
  end: number;
}

export interface OdePyPragma extends Span {
  kind: 'pragma';
  directive: string;
  value: string;
  raw: string;
}

export type OdePyTypeNode =
  | { kind: 'scalar'; name: string; span: Span }
  | { kind: 'vector'; size: string; element: OdePyTypeNode; span: Span }
  | { kind: 'matrix'; rows: string; cols: string; element: OdePyTypeNode; span: Span };

export interface OdePyParam {
  name: string;
  type: OdePyTypeNode;
  isConst: boolean;
  span: Span;
}

export interface OdePyReturnAnnotation {
  /** named=true 表示 -> (o: T, ...)；named=false 表示 -> T 或 -> (T, ...) */
  named: boolean;
  types: OdePyTypeNode[];
  names: Array<string | undefined>;
  span: Span;
}

export interface OdePyFunctionDef extends Span {
  kind: 'function_def';
  name: string;
  params: OdePyParam[];
  returnAnnotation?: OdePyReturnAnnotation;
  body: OdePyStatement[];
}

export interface OdePyProgram extends Span {
  kind: 'program';
  pragmas: OdePyPragma[];
  function?: OdePyFunctionDef;
}

export type OdePyStatement =
  | {
      kind: 'assign';
      name: string;
      type?: OdePyTypeNode;
      expr: OdePyExpr;
      span: Span;
    }
  | {
      kind: 'if';
      branches: Array<{ condition: OdePyExpr; body: OdePyStatement[]; span: Span }>;
      elseBody?: OdePyStatement[];
      span: Span;
    }
  | {
      kind: 'for';
      index: string;
      bound: OdePyExpr;
      body: OdePyStatement[];
      span: Span;
    }
  | {
      kind: 'return';
      values: OdePyExpr[];
      span: Span;
    }
  | {
      kind: 'expr_stmt';
      expr: OdePyExpr;
      span: Span;
    };

export type OdePyExpr =
  | { kind: 'literal'; value: number; isBool: boolean; raw: string; span: Span }
  | { kind: 'name'; name: string; constRef: boolean; span: Span }
  | { kind: 'unary'; op: string; arg: OdePyExpr; span: Span }
  | { kind: 'binary'; op: string; left: OdePyExpr; right: OdePyExpr; span: Span }
  | {
      kind: 'compare_chain';
      first: OdePyExpr;
      comparisons: Array<{ op: string; right: OdePyExpr; span: Span }>;
      span: Span;
    }
  | { kind: 'call'; name: string; args: OdePyExpr[]; span: Span }
  | { kind: 'cast'; typeName: string; arg: OdePyExpr; span: Span }
  | { kind: 'unsupported'; text: string; span: Span };

/**
 * ODEPy 语言级 AST 解释器（纯函数，供学习、单测与语义预演）。
 *
 * 先走 parse → lower 得到与编译器完全一致的降级 IR，再按非短路语义解释执行，
 * 因此与降级 IR 语义一致；所有解析/类型诊断以 Diagnostic[] 返回（带 offset）。
 */
import type { DataType, FunctionRegistry, IRExpr, IRStatement } from '@ode/contracts';
import { makeDiagnostic, type Diagnostic } from '../../contracts/src/diagnostics';
import { lowerOdePy, parseAndLowerOdePyArray, usesOdePyArraySyntax, type ArrayParseContext } from './lower';
import { parseOdePyProgram } from './parser';
import { SCALAR_TYPE_INFO, type ScalarType } from './types';

const MAX_LOOP_ITERATIONS = 4096;
const RETURN_SENTINEL = Symbol('odepy-return');

interface ReturnSignal {
  kind: typeof RETURN_SENTINEL;
  values: number[];
}

function isReturnSignal(value: unknown): value is ReturnSignal {
  return typeof value === 'object' && value !== null && (value as ReturnSignal).kind === RETURN_SENTINEL;
}

function int32Of(value: number): number {
  return Math.trunc(value) | 0;
}

function floatMod(a: number, b: number): number {
  return a - b * Math.floor(a / b);
}

function applyBinary(op: string, l: number, r: number): number {
  switch (op) {
    case '+': return l + r;
    case '-': return l - r;
    case '*': return l * r;
    case '/': return l / r;
    case '//': return Math.floor(l / r);
    case '%': return floatMod(l, r);
    case '^': return Math.pow(l, r); // 幂（ODEPy **）
    case '==': return l === r ? 1 : 0;
    case '!=': return l !== r ? 1 : 0;
    case '<': return l < r ? 1 : 0;
    case '<=': return l <= r ? 1 : 0;
    case '>': return l > r ? 1 : 0;
    case '>=': return l >= r ? 1 : 0;
    case '&&': return l !== 0 && r !== 0 ? 1 : 0;
    case '||': return l !== 0 || r !== 0 ? 1 : 0;
    case '&': return int32Of(l) & int32Of(r);
    case '|': return int32Of(l) | int32Of(r);
    case 'xor': return int32Of(l) ^ int32Of(r); // 按位异或（ODEPy ^）
    case '<<': return int32Of(l) << (int32Of(r) & 31);
    case '>>': return int32Of(l) >> (int32Of(r) & 31);
    default: return 0;
  }
}

class Interpreter {
  private readonly env = new Map<string, number>();
  private readonly inputs: Readonly<Record<string, number>>;
  private readonly constants: Readonly<Record<string, number>>;
  private readonly registry: FunctionRegistry;

  constructor(
    inputs: Readonly<Record<string, number>>,
    constants: Readonly<Record<string, number>>,
    registry: FunctionRegistry,
  ) {
    this.inputs = inputs;
    this.constants = constants;
    this.registry = registry;
  }

  evalExpr(expr: IRExpr): number {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'constant':
        return this.constants[expr.name] ?? 0;
      case 'input':
        return this.inputs[expr.port] ?? 0;
      case 'local':
        return this.env.get(expr.name) ?? 0;
      case 'unary': {
        const a = this.evalExpr(expr.arg);
        switch (expr.op) {
          case '+': return a;
          case '-': return -a;
          case '!': return a === 0 ? 1 : 0;
          case '~': return ~int32Of(a);
          default: return a;
        }
      }
      case 'binary': {
        // 非短路求值：两侧表达式均先求值
        const l = this.evalExpr(expr.left);
        const r = this.evalExpr(expr.right);
        return applyBinary(expr.op, l, r);
      }
      case 'call': {
        const args = expr.args.map((a) => this.evalExpr(a));
        const spec = this.registry.get(expr.op);
        if (spec) return spec.eval(...args);
        return args[0] ?? 0;
      }
    }
  }

  run(statements: readonly IRStatement[]): number[] {
    try {
      this.runBlock(statements);
    } catch (signal) {
      if (isReturnSignal(signal)) return signal.values;
      throw signal;
    }
    return [];
  }

  private runBlock(statements: readonly IRStatement[]): void {
    for (const s of statements) {
      switch (s.kind) {
        case 'local_assign':
          this.env.set(s.name, this.evalExpr(s.expr));
          break;
        case 'expr':
          this.evalExpr(s.expr);
          break;
        case 'return': {
          const values = s.values.map((v) => this.evalExpr(v));
          throw { kind: RETURN_SENTINEL, values } satisfies ReturnSignal;
        }
        case 'if_else': {
          const condition = this.evalExpr(s.condition);
          this.runBlock(condition !== 0 ? s.then : s.else);
          break;
        }
        case 'for_loop': {
          const bound = s.staticallyBounded && s.boundValue !== undefined
            ? s.boundValue
            : this.evalExpr(s.bound);
          const count = Math.min(Math.max(0, Math.trunc(Number.isFinite(bound) ? bound : 0)), MAX_LOOP_ITERATIONS);
          const previous = this.env.get(s.index);
          const existed = this.env.has(s.index);
          for (let i = 0; i < count; i += 1) {
            this.env.set(s.index, i);
            this.runBlock(s.body);
          }
          if (existed) this.env.set(s.index, previous!);
          else this.env.delete(s.index);
          break;
        }
      }
    }
  }
}

/** 校验编译期字面量在声明类型范围内（解释器辅助，保持与类型检查一致） */
export function inScalarRange(value: number, type: ScalarType): boolean {
  const info = SCALAR_TYPE_INFO[type];
  return info.kind === 'float'
    ? Number.isFinite(value) && Math.abs(value) <= info.max
    : value >= info.min && value <= info.max;
}

/** odepy 数组方言解释器可选项（additive，不影响既存标量调用） */
export interface OdePyEvalOptions {
  /** 全局参数表（R24/R25，支持标量与行主序数组 ROM） */
  readonly parameters?: Readonly<Record<string, number | number[] | number[][]>>;
  readonly defaultFloat?: DataType;
}

function flattenNumeric(value: number | number[] | number[][]): number[] {
  if (typeof value === 'number') return [value];
  const out: number[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) for (const item of v) visit(item);
    else out.push(v as number);
  };
  visit(value);
  return out;
}

/**
 * 解释执行 ODEPy 源文本，返回输出列表与诊断。
 * 与 parseBodyForLanguage 共享 parse/lower 管线，故语义与降级 IR 一致。
 * 含数组语法时自动走 odepy 数组前端并展开为标量 IR 解释执行；标量正文逐字节不变。
 */
export function evaluateOdePy(
  source: string,
  inputs: Record<string, number | number[] | number[][]>,
  constants: Record<string, number>,
  registry: FunctionRegistry,
  options: OdePyEvalOptions = {},
): { outputs: number[]; diagnostics: Diagnostic[] } {
  if (usesOdePyArraySyntax(source)) {
    const ctx: ArrayParseContext = {
      blockId: 'odepy',
      constants,
      inputs: Object.keys(inputs),
      tunableNames: [],
      registry,
      parameters: { ...(options.parameters ?? {}), ...constants },
      ...(options.defaultFloat ? { defaultFloat: options.defaultFloat } : {}),
    };
    const parsed = parseAndLowerOdePyArray(source, ctx);
    const diagnostics: Diagnostic[] = parsed.violations.map((v) =>
      makeDiagnostic(v.code, v.message, '/params/body', {
        origin: { blockId: 'odepy', ...(v.port ? { port: v.port } : {}) },
        offset: { start: v.start, end: v.end },
      }),
    );
    if (diagnostics.some((d) => d.severity === 'error')) {
      return { outputs: [], diagnostics };
    }
    const flatInputs: Record<string, number> = {};
    for (const [name, value] of Object.entries(inputs)) {
      const flat = flattenNumeric(value);
      if (flat.length === 1) flatInputs[name] = flat[0]!;
      else flat.forEach((v, i) => { flatInputs[`${name}__${i}`] = v; });
    }
    return {
      outputs: new Interpreter(flatInputs, constants, registry).run(parsed.statements),
      diagnostics,
    };
  }
  const scalarInputs: Record<string, number> = {};
  for (const [name, value] of Object.entries(inputs)) scalarInputs[name] = value as number;
  const { ast, diagnostics: parseDiagnostics } = parseOdePyProgram(source);
  const parsed = lowerOdePy(ast, parseDiagnostics, {
    blockId: 'odepy',
    constants,
    inputs: Object.keys(inputs),
    tunableNames: [],
    registry,
  });
  const diagnostics: Diagnostic[] = parsed.violations.map((v) =>
    makeDiagnostic(v.code, v.message, '/params/body', {
      origin: { blockId: 'odepy', ...(v.port ? { port: v.port } : {}) },
      offset: { start: v.start, end: v.end },
    }),
  );
  if (diagnostics.some((d) => d.severity === 'error')) {
    return { outputs: [], diagnostics };
  }
  const outputs = new Interpreter(scalarInputs, constants, registry).run(parsed.statements);
  return { outputs, diagnostics };
}

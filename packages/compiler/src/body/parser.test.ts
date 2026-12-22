/** T04：受限函数体解析、编译器常量边界与 FunctionSpec 签名校验 */
import { describe, expect, it } from 'vitest';
import type { IRExpr, IRStatement } from '@ode/contracts';
import { normalizeStatements, parseBody, type ParseContext } from './parser';
import { tokenize } from './lexer';
import { createMockFunctionRegistry } from './mockRegistry';

const makeCtx = (over: Partial<ParseContext> = {}): ParseContext => ({
  blockId: 'c1',
  constants: { N: 4, kp: 2.5 },
  inputs: ['u'],
  tunableNames: ['u'],
  registry: createMockFunctionRegistry(),
  ...over,
});

const codes = (source: string, ctx = makeCtx()): string[] =>
  parseBody(source, ctx).violations.map((v) => v.code);

describe('parseBody：受限子集 → 冻结 IR 结构', () => {
  it('字面量、编译器常量、输入端口、局部临时变量、注册算子调用', () => {
    const r = parseBody('let a = add(u, const.kp); let b = mul(a, 2); return clamp(b, 0, N);', makeCtx());
    expect(r.violations).toEqual([]);
    expect(r.statements).toHaveLength(3);
    expect(r.statements[0]).toEqual({
      kind: 'local_assign',
      name: 'a',
      expr: {
        kind: 'call', op: 'add',
        args: [{ kind: 'input', port: 'u' }, { kind: 'constant', name: 'kp' }],
      },
    });
    expect(r.statements[2]).toEqual({
      kind: 'return',
      expr: {
        kind: 'call', op: 'clamp',
        args: [
          { kind: 'local', name: 'b' },
          { kind: 'literal', value: 0 },
          { kind: 'constant', name: 'N' },
        ],
      },
    });
    expect(r.operators).toEqual(['add', 'clamp', 'mul']);
    expect(r.constantsUsed).toEqual(['N', 'kp']);
    expect(r.inputsUsed).toEqual(['u']);
  });

  it('一元/二元表达式、注释与 true/false 字面量', () => {
    const r = parseBody('// c\nreturn -u + 2 * (1 - 3) > 0 && true; /* tail */', makeCtx());
    expect(r.violations).toEqual([]);
    const expr = (r.statements[0] as { expr: IRExpr }).expr;
    expect(expr.kind).toBe('binary');
    expect(expr.kind === 'binary' && expr.op).toBe('&&');
    expect(r.violations).toEqual([]);
  });

  it('if/else 与定界/通用 for 解析为冻结 IRStatement', () => {
    const r = parseBody(
      'if (1 > 0) { let a = add(u, 1); } else { let b = sub(u, 1); } '
      + 'for (let i = 0; i < const.N; i++) { let c = add(u, i); } '
      + 'for (let j = 0; j < u; j++) { let d = div(u, 2); } return 0;',
      makeCtx(),
    );
    expect(r.violations).toEqual([]);
    expect(r.statements.map((s) => s.kind)).toEqual(['if_else', 'for_loop', 'for_loop', 'return']);
    const ifStmt = r.statements[0] as Extract<IRStatement, { kind: 'if_else' }>;
    expect(ifStmt.then[0]!.kind).toBe('local_assign');
    expect(ifStmt.else[0]!.kind).toBe('local_assign');
    const bounded = r.statements[1] as Extract<IRStatement, { kind: 'for_loop' }>;
    expect(bounded.index).toBe('i');
    expect(bounded.bound).toEqual({ kind: 'constant', name: 'N' });
    expect(r.ranges.length).toBeGreaterThan(4);
    expect(r.nonStandardFor).toHaveLength(0);
  });

  it('不符合受限 for 头语法的循环被标记为 nonStandardFor', () => {
    const r = parseBody('for (i = 1; i < N; i++) { let a = u; } return 0;', makeCtx());
    expect(r.violations).toEqual([]);
    expect(r.nonStandardFor).toHaveLength(1);
    expect(r.statements[0]!.kind).toBe('for_loop');
  });
});

describe('FunctionSpec 签名按冻结接口校验（mock 注册表，不依赖 T01）', () => {
  it('参数个数不符报 E_BODY_OPERATOR', () => {
    expect(codes('return add(u);')).toContain('E_BODY_OPERATOR');
    expect(codes('return clamp(u, 0);')).toContain('E_BODY_OPERATOR');
  });

  it('参数类型不符报 E_BODY_OPERATOR', () => {
    expect(codes('return add(1 > 0, 2);')).toContain('E_BODY_OPERATOR');
    expect(codes('return add(1, 2);')).not.toContain('E_BODY_OPERATOR');
  });

  it('未注册算子调用视为递归/副作用，报 E_COMPUTE_STATE', () => {
    expect(codes('return f(u);')).toContain('E_COMPUTE_STATE');
    expect(codes('return c1(u);')).toContain('E_COMPUTE_STATE');
    expect(codes('return self(u);')).toContain('E_COMPUTE_STATE');
  });

  it('签名合法时 operators 记录 FunctionSpec.id', () => {
    expect(parseBody('return max(sin(u), 0);', makeCtx()).operators).toEqual(['max', 'sin']);
  });
});

describe('E_COMPUTE_STATE：内部只含编译器常量', () => {
  it('引用非编译器常量被拒绝', () => {
    const r = parseBody('return kp_tune;', makeCtx());
    expect(r.violations[0]?.code).toBe('E_COMPUTE_STATE');
    expect(r.violations[0]?.message).toContain('非编译器常量');
  });

  it('引用 const.<未定义> 被拒绝', () => {
    expect(codes('return const.missing;')).toContain('E_COMPUTE_STATE');
  });

  it('可调量必须声明为输入端口', () => {
    const r = parseBody('return u;', makeCtx({ inputs: [] }));
    expect(r.violations[0]?.code).toBe('E_COMPUTE_STATE');
    expect(r.violations[0]?.message).toContain('必须声明为输入端口');
    expect(codes('return u;', makeCtx())).toEqual([]);
  });

  it('持久变量声明被拒绝', () => {
    expect(codes('static real x = 0; return 1;')).toContain('E_COMPUTE_STATE');
    expect(codes('persistent x = 0;')).toContain('E_COMPUTE_STATE');
    expect(codes('global x = 0;')).toContain('E_COMPUTE_STATE');
  });

  it('递归 / 非定界流程结构被拒绝', () => {
    expect(codes('function f() { return 1; }')).toContain('E_COMPUTE_STATE');
    expect(codes('while (u > 0) { let a = u; }')).toContain('E_COMPUTE_STATE');
  });

  it('I/O 与副作用被拒绝', () => {
    expect(codes('printf(u); return 0;')).toContain('E_COMPUTE_STATE');
    expect(codes('console.log(u);')).toContain('E_COMPUTE_STATE');
    expect(codes('return malloc(4);')).toContain('E_COMPUTE_STATE');
  });

  it('隐式时间访问被拒绝；显式输入端口可注入时间', () => {
    expect(codes('return t;')).toContain('E_COMPUTE_STATE');
    expect(codes('return now;')).toContain('E_COMPUTE_STATE');
    expect(codes('return t;', makeCtx({ inputs: ['u', 't'] }))).toEqual([]);
  });

  it('禁止对输入端口/编译器常量赋值与成员访问', () => {
    expect(codes('u = 1;')).toContain('E_COMPUTE_STATE');
    expect(codes('return state.x;')).toContain('E_COMPUTE_STATE');
  });

  it('局部临时变量不产生状态节点，IR 仍是纯表达式树', () => {
    const r = parseBody('let a = 0; a = add(a, u); return a;', makeCtx());
    expect(r.violations).toEqual([]);
    expect(r.statements.every((s) => s.kind === 'local_assign' || s.kind === 'return')).toBe(true);
    expect(JSON.stringify(r.statements)).not.toMatch(/static|persistent|state/i);
  });
});

describe('结构化 IRStatement[] 输入与字符区间', () => {
  it('结构化输入走同一套受限检查与签名校验', () => {
    const raw: IRStatement[] = [
      { kind: 'local_assign', name: 'a', expr: { kind: 'call', op: 'add', args: [{ kind: 'input', port: 'u' }, { kind: 'constant', name: 'kp' }] } },
      { kind: 'for_loop', index: 'i', bound: { kind: 'constant', name: 'N' }, body: [{ kind: 'return', expr: { kind: 'local', name: 'a' } }], staticallyBounded: true },
    ];
    const r = normalizeStatements(raw, makeCtx());
    expect(r.violations).toEqual([]);
    expect(r.operators).toEqual(['add']);
    expect(r.constantsUsed).toEqual(['N', 'kp']);
    expect(r.statements).toHaveLength(2);
  });

  it('结构化输入中的未注册算子与非编译器常量同样被拒绝', () => {
    const raw: IRStatement[] = [
      { kind: 'return', expr: { kind: 'call', op: 'ghost', args: [] } },
      { kind: 'return', expr: { kind: 'constant', name: 'missing' } },
    ];
    expect(normalizeStatements(raw, makeCtx()).violations.map((v) => v.code))
      .toEqual(['E_COMPUTE_STATE', 'E_COMPUTE_STATE']);
  });

  it('词法区间可定位到函数体字符（T20 offset 高亮）', () => {
    const source = 'return kp_tune;';
    const r = parseBody(source, makeCtx());
    expect(r.violations[0]?.start).toBe(source.indexOf('kp_tune'));
    expect(r.violations[0]?.end).toBe(source.indexOf('kp_tune') + 'kp_tune'.length);
    const tokens = tokenize('let a = 3.5e2;');
    expect(tokens[3]?.text).toBe('3.5e2');
  });
});

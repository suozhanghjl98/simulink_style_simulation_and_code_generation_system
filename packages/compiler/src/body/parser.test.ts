/** T04：Python 风格受限函数体解析、端口派生、编译器常量边界与 FunctionSpec 签名校验 */
import { describe, expect, it } from 'vitest';
import type { IRStatement } from '@ode/contracts';
import { normalizeStatements, parseBody, type ParseContext } from './parser';
import { tokenize } from './lexer';
import { createMockFunctionRegistry } from './mockRegistry';

const makeCtx = (over: Partial<ParseContext> = {}): ParseContext => ({
  blockId: 'c1',
  constants: { N: 4, kp: 2.5 },
  inputs: [],
  tunableNames: ['u'],
  registry: createMockFunctionRegistry(),
  ...over,
});

const codes = (source: string, ctx = makeCtx()): string[] =>
  parseBody(source, ctx).violations.map((v) => v.code);

describe('parseBody：Python 函数定义 → 冻结 IR 结构', () => {
  it('def 参数 = 输入端口，局部赋值 + 编译器常量 + 注册算子', () => {
    const r = parseBody(
      [
        'def f(u):',
        '    a = add(u, const.kp)',
        '    b = mul(a, 2)',
        '    return clamp(b, 0, N)',
      ].join('\n'),
      makeCtx(),
    );
    expect(r.violations).toEqual([]);
    expect(r.functionName).toBe('f');
    expect(r.inputs).toEqual(['u']);
    expect(r.outputs).toEqual(['y']);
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
      values: [{
        kind: 'call', op: 'clamp',
        args: [
          { kind: 'local', name: 'b' },
          { kind: 'literal', value: 0 },
          { kind: 'constant', name: 'N' },
        ],
      }],
    });
    expect(r.operators).toEqual(['add', 'clamp', 'mul']);
    expect(r.constantsUsed).toEqual(['N', 'kp']);
    expect(r.inputsUsed).toEqual(['u']);
  });

  it('多输入多输出：标识符返回名优先，表达式按位置退化 y1/y2', () => {
    const r = parseBody(
      [
        'def mix(a, b, c):',
        '    s = add(a, b)',
        '    return s, mul(b, c), a + b * 2',
      ].join('\n'),
      makeCtx(),
    );
    expect(r.violations).toEqual([]);
    expect(r.inputs).toEqual(['a', 'b', 'c']);
    expect(r.outputs).toEqual(['s', 'y2', 'y3']);
    expect(r.statements.at(-1)).toMatchObject({ kind: 'return' });
    expect((r.statements.at(-1) as Extract<IRStatement, { kind: 'return' }>).values).toHaveLength(3);
  });

  it('输出标识符与输入/已用端口重名时回落默认名，单输出表达式默认 y', () => {
    expect(parseBody('def f(u):\n    return u', makeCtx()).outputs).toEqual(['y']);
    expect(parseBody('def f(x):\n    return x, x', makeCtx()).outputs).toEqual(['y1', 'y2']);
    expect(parseBody('def f(u, v):\n    return add(u, v)', makeCtx()).outputs).toEqual(['y']);
    expect(parseBody('def f(u):\n    y = u\n    return y', makeCtx()).outputs).toEqual(['y']);
    expect(parseBody('def f(u, v):\n    return (u, v)', makeCtx()).outputs).toEqual(['y1', 'y2']);
  });

  it('一元/二元表达式、**、and/or/not、True/False、注释', () => {
    const r = parseBody(
      [
        '# header comment',
        'def f(u):',
        '    # body comment',
        '    a = -u ** 2 + 2 * (1 - 3)',
        '    b = not (u > 0) and True or False',
        '    return a + b',
      ].join('\n'),
      makeCtx(),
    );
    expect(r.violations).toEqual([]);
    const first = (r.statements[0] as Extract<IRStatement, { kind: 'local_assign' }>).expr;
    expect(first.kind).toBe('binary');
    const second = (r.statements[1] as Extract<IRStatement, { kind: 'local_assign' }>).expr;
    expect(second.kind === 'binary' && second.op).toBe('||');
  });

  it('Python 运算符：优先级、幂右结合、链式比较、not 与比较、// 非注释', () => {
    const exprOf = (source: string) => {
      const r = parseBody(source, makeCtx());
      expect(r.violations).toEqual([]);
      return (r.statements[0] as Extract<IRStatement, { kind: 'local_assign' }>).expr;
    };
    const negPow = exprOf('def f(u):\n    a = -u ** 2\n    return a');
    expect(negPow).toMatchObject({ kind: 'unary', op: '-' });
    expect((negPow as Extract<typeof negPow, { kind: 'unary' }>).arg).toMatchObject({ kind: 'binary', op: '^' });

    const powPow = exprOf('def f():\n    a = 2 ** 3 ** 2\n    return a');
    expect(powPow).toMatchObject({
      kind: 'binary', op: '^',
      right: { kind: 'binary', op: '^' },
    });

    const chain = exprOf('def f(u):\n    a = 0 < u < 1\n    return a');
    expect(chain).toMatchObject({
      kind: 'binary', op: '&&',
      left: { kind: 'binary', op: '<' },
      right: { kind: 'binary', op: '<' },
    });

    const notEq = exprOf('def f(u):\n    a = not u == 0\n    return a');
    expect(notEq).toMatchObject({ kind: 'unary', op: '!', arg: { kind: 'binary', op: '==' } });

    expect(exprOf('def f(u):\n    a = u % 3\n    return a')).toMatchObject({ kind: 'binary', op: '%' });
    expect(exprOf('def f(u):\n    a = u//3\n    return a')).toMatchObject({ kind: 'binary', op: '//' });
    expect(exprOf('def f(u):\n    a = u // 3\n    return a')).toMatchObject({ kind: 'binary', op: '//' });
  });

  it('if/elif/else 与 for ... in range(...) 解析为冻结 IRStatement', () => {
    const r = parseBody(
      [
        'def f(u):',
        '    if u > 1:',
        '        a = add(u, 1)',
        '    elif u > 0:',
        '        a = sub(u, 1)',
        '    else:',
        '        a = u',
        '    for i in range(const.N):',
        '        a = add(a, i)',
        '    return a',
      ].join('\n'),
      makeCtx(),
    );
    expect(r.violations).toEqual([]);
    expect(r.statements.map((s) => s.kind)).toEqual(['if_else', 'for_loop', 'return']);
    expect(r.outputs).toEqual(['a']);
    const ifStmt = r.statements[0] as Extract<IRStatement, { kind: 'if_else' }>;
    expect(ifStmt.then[0]!.kind).toBe('local_assign');
    expect(ifStmt.else[0]!.kind).toBe('if_else');
    const bounded = r.statements[1] as Extract<IRStatement, { kind: 'for_loop' }>;
    expect(bounded.index).toBe('i');
    expect(bounded.bound).toEqual({ kind: 'constant', name: 'N' });
    expect(r.nonStandardFor).toHaveLength(0);
  });

  it('支持 def 后同行单语句与 if 后同行单语句', () => {
    const inline = parseBody('def f(u): return add(u, 1)', makeCtx());
    expect(inline.violations).toEqual([]);
    expect(inline.inputs).toEqual(['u']);
    expect(inline.outputs).toEqual(['y']);
    const inlineIf = parseBody(
      'def f(u):\n    if u > 0: return 1\n    else: return 2',
      makeCtx(),
    );
    expect(inlineIf.violations).toEqual([]);
    expect(inlineIf.statements[0]!.kind).toBe('if_else');
  });

  it('旧 C 风格写法与非法语法被拒绝', () => {
    expect(codes('return add(u, 1);')).toContain('E_BODY_SYNTAX');
    expect(codes('let a = add(u, 1); return a;')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u) {\n    return u\n}')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    return u;')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n\treturn u')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    return u\n  return u')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    pass')).not.toEqual([]);
    expect(codes('def f(u, u):\n    return u')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    if u > 0:\n        return 1, 2\n    return 1')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    return')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    x = u\n')).toContain('E_BODY_SYNTAX');
  });

  it('for 仅支持 range(单参数)；嵌套 def/while 等结构 E_COMPUTE_STATE', () => {
    expect(codes('def f(u):\n    for i in range(u, 3):\n        return i\n    return 0')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    for i in [1, 2]:\n        return i\n    return 0')).toContain('E_BODY_SYNTAX');
    expect(codes('def f(u):\n    def g():\n        return 1\n    return u')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    while u > 0:\n        u = u - 1\n    return 0')).toContain('E_COMPUTE_STATE');
  });
});

describe('FunctionSpec 签名按冻结接口校验（mock 注册表，不依赖 T01）', () => {
  it('参数个数不符报 E_BODY_OPERATOR', () => {
    expect(codes('def f(u):\n    return add(u)')).toContain('E_BODY_OPERATOR');
    expect(codes('def f(u):\n    return clamp(u, 0)')).toContain('E_BODY_OPERATOR');
  });

  it('参数类型不符报 E_BODY_OPERATOR', () => {
    expect(codes('def f(u):\n    return add(u > 0, 2)')).toContain('E_BODY_OPERATOR');
    expect(codes('def f(u):\n    return add(u, 2)')).not.toContain('E_BODY_OPERATOR');
  });

  it('未注册算子调用视为递归/副作用，报 E_COMPUTE_STATE', () => {
    expect(codes('def f(u):\n    return ghost(u)')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    return c1(u)')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    return self(u)')).toContain('E_COMPUTE_STATE');
  });

  it('签名合法时 operators 记录 FunctionSpec.id', () => {
    expect(parseBody('def f(u):\n    return max(sin(u), 0)', makeCtx()).operators).toEqual(['max', 'sin']);
  });
});

describe('E_COMPUTE_STATE：内部只含编译器常量', () => {
  it('引用非编译器常量被拒绝', () => {
    const r = parseBody('def f(x):\n    return kp_tune', makeCtx());
    expect(r.violations[0]?.code).toBe('E_COMPUTE_STATE');
    expect(r.violations[0]?.message).toContain('非编译器常量');
  });

  it('引用 const.<未定义> 被拒绝', () => {
    expect(codes('def f(u):\n    return const.missing')).toContain('E_COMPUTE_STATE');
  });

  it('可调量必须声明为 def 参数（输入端口）', () => {
    const r = parseBody('def f(x):\n    return u', makeCtx());
    expect(r.violations[0]?.code).toBe('E_COMPUTE_STATE');
    expect(r.violations[0]?.message).toContain('必须声明为输入端口');
    expect(codes('def f(u):\n    return u')).toEqual([]);
  });

  it('持久变量/非 Python 结构声明被拒绝', () => {
    expect(codes('def f(u):\n    static x = 0\n    return u')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    persistent x = 0\n    return u')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    global x\n    return u')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    let x = 0\n    return u')).toContain('E_COMPUTE_STATE');
  });

  it('I/O 与副作用被拒绝', () => {
    expect(codes('def f(u):\n    printf(u)\n    return 0')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    console.log(u)\n    return 0')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    return malloc(4)')).toContain('E_COMPUTE_STATE');
  });

  it('隐式时间访问被拒绝；显式 def 参数可注入时间', () => {
    expect(codes('def f(u):\n    return t')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    return now')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u, t):\n    return t')).toEqual([]);
  });

  it('禁止对输入端口赋值与成员访问', () => {
    expect(codes('def f(u):\n    u = 1\n    return u')).toContain('E_COMPUTE_STATE');
    expect(codes('def f(u):\n    return state.x')).toContain('E_COMPUTE_STATE');
  });

  it('局部临时变量不产生状态节点，IR 仍是纯表达式树', () => {
    const r = parseBody('def f(u):\n    a = 0\n    a = add(a, u)\n    return a', makeCtx());
    expect(r.violations).toEqual([]);
    expect(r.statements.every((s) => s.kind === 'local_assign' || s.kind === 'return')).toBe(true);
    expect(JSON.stringify(r.statements)).not.toMatch(/static|persistent|state/i);
  });
});

describe('结构化 IRStatement[] 输入与字符区间', () => {
  it('结构化输入走同一套受限检查与签名校验', () => {
    const raw: IRStatement[] = [
      { kind: 'local_assign', name: 'a', expr: { kind: 'call', op: 'add', args: [{ kind: 'input', port: 'u' }, { kind: 'constant', name: 'kp' }] } },
      { kind: 'for_loop', index: 'i', bound: { kind: 'constant', name: 'N' }, body: [{ kind: 'return', values: [{ kind: 'local', name: 'a' }] }], staticallyBounded: true },
    ];
    const r = normalizeStatements(raw, makeCtx({ inputs: ['u'], outputs: ['y'] }));
    expect(r.violations).toEqual([]);
    expect(r.operators).toEqual(['add']);
    expect(r.constantsUsed).toEqual(['N', 'kp']);
    expect(r.statements).toHaveLength(2);
    expect(r.inputs).toEqual(['u']);
    expect(r.outputs).toEqual(['y']);
  });

  it('结构化输入中的未注册算子与非编译器常量同样被拒绝', () => {
    const raw: IRStatement[] = [
      { kind: 'return', values: [{ kind: 'call', op: 'ghost', args: [] }] },
      { kind: 'return', values: [{ kind: 'constant', name: 'missing' }] },
    ];
    expect(normalizeStatements(raw, makeCtx()).violations.map((v) => v.code))
      .toEqual(['E_COMPUTE_STATE', 'E_COMPUTE_STATE']);
  });

  it('词法区间可定位到函数体字符（T20 offset 高亮）', () => {
    const source = 'def f(u):\n    return kp_tune';
    const r = parseBody(source, makeCtx());
    expect(r.violations[0]?.start).toBe(source.indexOf('kp_tune'));
    expect(r.violations[0]?.end).toBe(source.indexOf('kp_tune') + 'kp_tune'.length);
    const tokens = tokenize('def f(u):\n    return 3.5e2');
    expect(tokens.some((t) => t.text === '3.5e2')).toBe(true);
    expect(tokens.some((t) => t.kind === 'indent')).toBe(true);
    expect(tokens.some((t) => t.kind === 'dedent')).toBe(true);
  });
});

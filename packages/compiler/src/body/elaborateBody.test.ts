/** T04：ElaborateBodyStage 冻结签名的端到端行为（mock FunctionRegistry，不依赖 T01） */
import { describe, expect, it } from 'vitest';
import type { ElaborateBodyStage, IRStatement, OpNode } from '@ode/contracts';
import { DIAGNOSTIC_CODES } from '../../../contracts/src/constants';
import { elaborateBody } from './elaborateBody';
import { unrollStatements } from './flow';
import { emitOpNodes } from './nodes';
import { createMockFunctionRegistry } from './mockRegistry';
import { makeFlat } from './fixtures';

const registry = createMockFunctionRegistry();
const stage: ElaborateBodyStage = elaborateBody;
const staticCtx = () => ({ constants: { N: 4, kp: 2.5 }, registry });

const STATIC_BODY = [
  'def f(u):',
  '    y = 0',
  '    if const.N > 0:',
  '        a = add(u, const.kp)',
  '        y = a',
  '    else:',
  '        b = mul(u, 2)',
  '        y = b',
  '    for i in range(const.N):',
  '        y = add(y, 1)',
  '    return y',
].join('\n');

describe('elaborateBody：可静态展开的分支与循环无告警且展开长度确定', () => {
  it('冻结签名产出 bodies / opNodes / statements / warnings', () => {
    const flat = makeFlat({ id: 'c1', inputs: ['u'], outputs: ['y'], params: { body: STATIC_BODY } });
    const r = stage(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toEqual([
      'W_DEPRECATED_CONST_PREFIX', 'W_DEPRECATED_CONST_PREFIX', 'W_DEPRECATED_CONST_PREFIX',
    ]);
    expect(r.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
    expect(Object.keys(r.bodies)).toEqual(['c1']);
    const body = r.bodies.c1!;
    expect(body.blockId).toBe('c1');
    expect(body.inputs).toEqual(['u']);
    expect(body.outputs).toEqual(['y']);
    expect(body.unrolled).toBe(true);
    // body.warnings 仅含展开期告警；const. 弃用告警挂在 stage 级 r.warnings
    expect(body.warnings).toEqual([]);
    const bareFlat = makeFlat({
      id: 'c1', inputs: ['u'], outputs: ['y'],
      params: { body: STATIC_BODY.replace(/\bconst\./g, '') },
    });
    const bare = stage(bareFlat, registry);
    expect(bare.ok).toBe(true);
    expect(bare.warnings).toEqual([]);
    expect(bare.diagnostics).toEqual([]);
    expect(body.operators).toEqual(['add', 'mul']);
    expect(body.constants).toEqual({ N: 4, kp: 2.5 });
    expect(body.maxLoopBodySlots).toBeUndefined();
    expect((body.statements[1] as Extract<IRStatement, { kind: 'if_else' }>).staticallyDecidable).toBe(true);
    const loop = body.statements.find((s) => s.kind === 'for_loop') as Extract<IRStatement, { kind: 'for_loop' }>;
    expect(loop.staticallyBounded).toBe(true);
    expect(loop.boundValue).toBe(4);
  });

  it('展开后的算子节点与语句序列可供 T07/T08 消费', () => {
    const flat = makeFlat({ id: 'c1', inputs: ['u'], params: { body: STATIC_BODY } });
    const r = stage(flat, registry);
    expect(r.statements).toHaveLength(5); // 1 赋值 + 2 内联分支语句 + 1 定界循环 + 1 return
    expect(r.statements.some((s) => s.kind === 'if_else')).toBe(false);
    expect(r.opNodes.length).toBeGreaterThan(0);
    expect(r.opNodes.every((n: OpNode) => n.blockId === 'c1' && n.period === 'T_min')).toBe(true);
    expect(r.opNodes.some((n) => n.kind === 'operator' && n.op === 'add')).toBe(true);
    expect(r.opNodes.some((n) => n.op === 'bounded-for')).toBe(true);
    // 完全直线展开长度确定：1 + 2 + 4*1 + 1
    expect(unrollStatements(r.statements, staticCtx())).toHaveLength(8);
    expect(emitOpNodes(r.statements, { blockId: 'c1', registry })).toEqual(r.opNodes);
  });
});

describe('elaborateBody：不可确定的循环产生 W_DYNAMIC_FLOW 且 IR 仍可继续编译', () => {
  it('warning 不阻断，槽位按循环体单次最坏情况标记', () => {
    const flat = makeFlat({
      id: 'c1',
      inputs: ['u'],
      params: {
        body: [
          'def f(u):',
          '    for i in range(u):',
          '        t = add(u, 1)',
          '        s = mul(t, 2)',
          '    return 0',
        ].join('\n'),
      },
    });
    const r = stage(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings.every((w) => w.code === DIAGNOSTIC_CODES.W_DYNAMIC_FLOW && w.severity === 'warning')).toBe(true);
    expect(r.diagnostics.filter((d) => d.code === DIAGNOSTIC_CODES.W_DYNAMIC_FLOW)).toHaveLength(r.warnings.length);
    expect(r.warnings[0]!.origin?.blockId).toBe('c1');
    expect(r.warnings[0]!.offset?.start).toBeGreaterThanOrEqual(0);
    const body = r.bodies.c1!;
    expect(body.unrolled).toBe(false);
    expect(body.warnings).toEqual(r.warnings);
    expect(body.maxLoopBodySlots).toBeGreaterThan(0);
    const loop = body.statements.find((s) => s.kind === 'for_loop') as Extract<IRStatement, { kind: 'for_loop' }>;
    expect(loop.staticallyBounded).toBe(false);
    expect(r.opNodes.some((n) => n.op === 'general-for')).toBe(true);
    // IR 仍可继续编译：展开与节点发射均可执行
    expect(unrollStatements(r.statements, staticCtx()).length).toBeGreaterThan(0);
    expect(emitOpNodes(r.statements, { blockId: 'c1', registry })).toEqual(r.opNodes);
  });

  it('不可判定分支同样只发警告', () => {
    const flat = makeFlat({
      id: 'c1', inputs: ['u'],
      params: { body: 'def f(u):\n    if u > 0:\n        a = u\n    else:\n        b = 1\n    return 0' },
    });
    const r = stage(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.code)).toContain(DIAGNOSTIC_CODES.W_DYNAMIC_FLOW);
    expect(r.bodies.c1!.maxLoopBodySlots).toBeGreaterThan(0);
  });
});

describe('elaborateBody：编译器常量边界（E_COMPUTE_STATE）', () => {
  it('函数体内引用非编译器常量被拒绝', () => {
    const flat = makeFlat({ id: 'c1', inputs: ['u'], params: { body: 'def f(u):\n    return kp_tune' } });
    const r = stage(flat, registry);
    expect(r.ok).toBe(false);
    const d = r.diagnostics.find((x) => x.code === DIAGNOSTIC_CODES.E_COMPUTE_STATE);
    expect(d?.severity).toBe('error');
    expect(d?.path).toContain('/params/body');
    expect(d?.origin?.blockId).toBe('c1');
    expect(d?.offset?.end).toBeGreaterThan(d?.offset?.start ?? 0);
    expect(r.bodies.c1).toBeDefined(); // 诊断不阻断 IR 产出
  });

  it('可调量未声明为输入端口被拒绝', () => {
    const flat = makeFlat({ id: 'c1', params: { body: 'def f(x):\n    return u' } });
    const r = stage(flat, registry);
    expect(r.ok).toBe(false);
    expect(r.diagnostics.find((d) => d.code === DIAGNOSTIC_CODES.E_COMPUTE_STATE)?.message)
      .toContain('必须声明为输入端口');
  });

  it('持久变量 / 递归 / I/O / 隐式时间访问一律 E_COMPUTE_STATE', () => {
    const cases = [
      'def f(u):\n    static x = 0\n    return 0',
      'def f(u):\n    printf(u)\n    return 0',
      'def f(u):\n    return t',
      'def f(u):\n    return f(u)',
      'def f(u):\n    while u > 0:\n        a = u\n    return 0',
    ];
    for (const body of cases) {
      const r = stage(makeFlat({ id: 'c1', inputs: ['u'], params: { body } }), registry);
      expect(r.ok, body).toBe(false);
      expect(r.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.E_COMPUTE_STATE), body).toBe(true);
    }
  });

  it('算子签名不符（mock FunctionSpec）判为错误', () => {
    const r = stage(makeFlat({ id: 'c1', inputs: ['u'], params: { body: 'def f(u):\n    return add(u)' } }), registry);
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => d.code === 'E_BODY_OPERATOR')).toBe(true);
  });
});

describe('elaborateBody：局部临时变量每次求值重建，IR 中无状态节点', () => {
  it('只有 local_assign / return 语句，opNodes 无 state-output', () => {
    const flat = makeFlat({
      id: 'c1', inputs: ['u'],
      params: { body: 'def f(u):\n    a = 0\n    a = add(a, u)\n    b = mul(a, const.kp)\n    return b' },
    });
    const r = stage(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.bodies.c1!.statements.every((s) => s.kind === 'local_assign' || s.kind === 'return')).toBe(true);
    expect(JSON.stringify(r.bodies.c1!.statements)).not.toMatch(/static|persistent|state|unitdelay|integrator|zoh/i);
    expect(r.opNodes.every((n) => n.kind !== 'state-output')).toBe(true);
    expect(r.bodies.c1!.maxLoopBodySlots).toBeUndefined();
    expect(r.bodies.c1!.unrolled).toBe(true);
  });
});

describe('elaborateBody：端口推导、结构化输入、确定性与顺序', () => {
  it('输入/输出端口由 def 参数与 return 值派生（多输入多输出）', () => {
    const flat = makeFlat({
      id: 'c1',
      inputs: [],
      params: { body: 'def mix(a, b):\n    s = add(a, b)\n    return s, mul(b, 2)' },
    });
    flat.edges.push({ id: 'l1', from: { id: 'src', port: 'o' }, to: { id: 'c1', port: 'b' }, period: 'T_min' });
    const r = stage(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.bodies.c1!.inputs).toEqual(['a', 'b']);
    expect(r.bodies.c1!.outputs).toEqual(['s', 'y2']);
  });

  it('结构化 IRStatement[] 输入同样产出算子节点与语句序列', () => {
    const raw: IRStatement[] = [
      { kind: 'local_assign', name: 'a', expr: { kind: 'call', op: 'add', args: [{ kind: 'input', port: 'u' }, { kind: 'constant', name: 'kp' }] } },
      { kind: 'return', values: [{ kind: 'local', name: 'a' }] },
    ];
    const r = stage(makeFlat({ id: 'c1', inputs: ['u'], outputs: ['y'], params: { statements: raw } }), registry);
    expect(r.ok).toBe(true);
    expect(r.statements).toEqual(raw);
    expect(r.opNodes.some((n) => n.kind === 'operator' && n.op === 'add')).toBe(true);
  });

  it('纯函数：同一输入两次调用逐字段相同', () => {
    const flat = makeFlat({ id: 'c1', inputs: ['u'], params: { body: STATIC_BODY } });
    expect(JSON.stringify(stage(flat, registry))).toBe(JSON.stringify(stage(flat, registry)));
  });

  it('多个 Compute 按规范化 blockOrder 顺序产出', () => {
    const flat = makeFlat({ id: 'c1', inputs: ['u'], params: { body: 'def f(u): return u' } });
    flat.nodes.push({ id: 'c2', type: 'Compute', params: { body: 'def g(u): return add(u, 1)' }, inputs: ['u'], outputs: [] });
    flat.blockOrder = ['c2', 'c1'];
    const r = stage(flat, registry);
    expect(Object.keys(r.bodies)).toEqual(['c2', 'c1']);
    expect(r.opNodes[0]!.blockId).toBe('c2');
    expect(r.statements[0]!.kind).toBe('return');
  });

  it('无函数体的 Compute 块产出空 IR 且不产生诊断', () => {
    const r = stage(makeFlat({ id: 'c1', inputs: ['u'], params: {} }), registry);
    expect(r.ok).toBe(true);
    expect(r.bodies.c1!.statements).toEqual([]);
    expect(r.bodies.c1!.unrolled).toBe(true);
    expect(r.opNodes).toEqual([]);
  });
});

describe('elaborateBody：params.language 语言分发', () => {
  it('language=odepy 走带类型注解的 ODEPy 解析，缺省与 python-subset 行为一致', () => {
    const odepyBody = 'def f(u: float64) -> float64:\n    return u + 1.0';
    const r = stage(
      makeFlat({ id: 'c1', inputs: ['u'], params: { body: odepyBody, language: 'odepy' } }),
      registry,
    );
    expect(r.ok).toBe(true);
    expect(r.bodies.c1!.inputs).toEqual(['u']);
    expect(r.bodies.c1!.outputs).toEqual(['y']);
    // 缺省 python-subset 无法解析 ODEPy 类型注解，证明 language=odepy 确实走了分发
    expect(
      stage(makeFlat({ id: 'c1', inputs: ['u'], params: { body: odepyBody } }), registry).ok,
    ).toBe(false);

    const python = JSON.stringify(
      stage(makeFlat({ id: 'c1', inputs: ['u'], params: { body: STATIC_BODY } }), registry),
    );
    expect(
      JSON.stringify(
        stage(
          makeFlat({
            id: 'c1',
            inputs: ['u'],
            params: { body: STATIC_BODY, language: 'python-subset' },
          }),
          registry,
        ),
      ),
    ).toBe(python);
  });
});

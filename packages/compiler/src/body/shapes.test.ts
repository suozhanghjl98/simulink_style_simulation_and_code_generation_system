/**
 * P2 数组方言在 body 层的集成单测（V07 / V09 / V10 / V16 / V14 标量回归）。
 *
 * 通过 mock dispatch 精确控制 ParsedBody（与 p2-odepy-integration 约定的扩展字段），
 * 独立验证 elaborateBody 的形状派生、ROM 透传、跨方言诊断与 u__0.. 标量名保全。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IRStatement } from '@ode/contracts';
import { EXTENDED_DIAGNOSTIC_CODES } from '../../../contracts/src/constants';
import { elaborateBody } from './elaborateBody';
import { emitOpNodes } from './nodes';
import { normalizeStatements, type ParsedBody } from './parser';
import { createMockFunctionRegistry } from './mockRegistry';
import { makeFlat } from './fixtures';
import { rewriteIRConstants } from '../localParams';

const { mockParse } = vi.hoisted(() => ({ mockParse: vi.fn() }));
vi.mock('../../../odepy/src/dispatch', () => ({ parseBodyForLanguage: mockParse }));

const registry = createMockFunctionRegistry();
const VEC3_BODY = 'def scale(u: vec[3,float64]) -> (y: vec[3,float64]):\n    y = 2.0 * u\n    return y';

function vec3Parsed(): ParsedBody {
  const statements: IRStatement[] = [0, 1, 2].map((i) => ({
    kind: 'local_assign',
    name: `y__${i}`,
    expr: {
      kind: 'binary',
      op: '*',
      left: { kind: 'literal', value: 2 },
      right: { kind: 'input', port: `u__${i}` },
    },
  }));
  statements.push({
    kind: 'return',
    values: [0, 1, 2].map((i) => ({ kind: 'local', name: `y__${i}` })),
  });
  return {
    statements,
    violations: [],
    ranges: statements.map((statement) => ({ statement, start: 0, end: VEC3_BODY.length })),
    operators: [],
    constantsUsed: [],
    inputsUsed: ['u__0', 'u__1', 'u__2'],
    nonStandardFor: [],
    inputs: ['u'],
    outputs: ['y'],
    inputShapes: { u: 'vec[3]' },
    outputShapes: { y: 'vec[3]' },
  };
}

beforeEach(() => {
  mockParse.mockReset();
  mockParse.mockImplementation(() => vec3Parsed());
});

describe('body 层：三语言分流与端口形状派生', () => {
  it('V07：odepy vec[3] → vec[3] 透传 2×3 槽位形状且展开 IR 保留 u__0..', () => {
    const flat = makeFlat({
      id: 'c1',
      inputs: ['u'],
      params: {
        body: VEC3_BODY,
        language: 'odepy',
        inputShapes: { u: 'vec[3]' },
        outputShapes: { y: 'vec[3]' },
      },
    });
    const r = elaborateBody(flat, registry);
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
    expect(mockParse).toHaveBeenCalledWith(VEC3_BODY, 'odepy', expect.any(Object));
    expect(r.bodies.c1!.inputs).toEqual(['u']);
    expect(r.bodies.c1!.outputs).toEqual(['y']);
    expect(r.bodies.c1!.inputShapes).toEqual({ u: 'vec[3]' });
    expect(r.bodies.c1!.outputShapes).toEqual({ y: 'vec[3]' });
    // 2 个端口 × 3 个标量槽位：输入 u__0..2 与输出 y__0..2 各自独立
    const inputNodes = r.opNodes.filter((n) => n.kind === 'input');
    expect(inputNodes.map((n) => n.op)).toEqual(['input:u__0', 'input:u__1', 'input:u__2']);
    expect(r.opNodes.filter((n) => n.op === 'local_assign')).toHaveLength(3);
    expect(r.opNodes.every((n) => n.kind !== 'state-output')).toBe(true);
    expect(r.romConstants).toBeUndefined();
  });

  it('matlab-subset 同样透传端口形状，历史 python-subset 路径零新增字段', () => {
    const matlabFlat = makeFlat({
      id: 'c1',
      inputs: ['u'],
      params: {
        body: VEC3_BODY,
        language: 'matlab-subset',
        inputShapes: { u: 'vec[3]' },
        outputShapes: { y: 'vec[3]' },
      },
    });
    const m = elaborateBody(matlabFlat, registry);
    expect(m.ok).toBe(true);
    expect(mockParse).toHaveBeenCalledWith(VEC3_BODY, 'matlab-subset', expect.any(Object));
    expect(m.bodies.c1!.inputShapes).toEqual({ u: 'vec[3]' });

    mockParse.mockImplementation((_src: string, _lang: string | undefined, ctx: unknown) => ({
      statements: [{ kind: 'local_assign', name: 'y', expr: { kind: 'input', port: 'u' } },
        { kind: 'return', values: [{ kind: 'local', name: 'y' }] }],
      violations: [],
      ranges: [],
      operators: [],
      constantsUsed: [],
      inputsUsed: ['u'],
      nonStandardFor: [],
      inputs: ['u'],
      outputs: ['y'],
    }));
    const scalar = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['u'], params: { body: 'def f(u):\n    y = u\n    return y' } }),
      registry,
    );
    expect(scalar.ok).toBe(true);
    expect(mockParse).toHaveBeenCalledWith(expect.any(String), undefined, expect.any(Object));
    const serialized = JSON.stringify(scalar.bodies.c1);
    expect(serialized).not.toContain('inputShapes');
    expect(serialized).not.toContain('outputShapes');
    expect(serialized).not.toContain('romConstants');
    expect(scalar.romConstants).toBeUndefined();
  });
});

describe('body 层：常量矩阵 ROM 与跨方言诊断透传', () => {
  it('V09：clarke 常量矩阵 ROM 经 body 与结果级 additive 通道透传', () => {
    const A = [2 / 3, -1 / 3, -1 / 3, 0, 0.5773502691896258, -0.5773502691896258];
    const parsed = vec3Parsed();
    parsed.romConstants = { A: [...A] };
    parsed.constantsUsed = ['kp'];
    mockParse.mockImplementation(() => parsed);
    const r = elaborateBody(
      makeFlat({
        id: 'c1',
        inputs: ['u'],
        params: {
          body: 'def clarke(i: vec[3,float64]) -> (alpha: float64, beta: float64):\n    return 0, 0',
          language: 'odepy',
        },
      }),
      registry,
    );
    expect(r.ok).toBe(true);
    expect(r.bodies.c1!.romConstants).toEqual({ A });
    expect(r.romConstants).toEqual({ A });
    // 当前标量 constants 通道无法承载数组 ROM，不写入 body.constants
    expect(r.bodies.c1!.constants).toEqual({ kp: 2.5 });
  });

  it('V10 / V16：ParsedBody.violations 的码、端口、offset 与 hint 全量透传', () => {
    const parsed = vec3Parsed();
    parsed.violations = [
      { code: 'E_SHAPE', message: '形状不兼容 vec[3] 与 vec[2]', start: 4, end: 12, port: 'u' },
      { code: 'E_TYPE_RANGE', message: '下标越界', start: 20, end: 25, port: 'y' },
      {
        code: 'E_BODY_SYNTAX',
        message: 'matlab-subset 中出现 @',
        start: 30,
        end: 40,
        hint: 'MATLAB 风格请写 *；如需 NumPy 写法请将 language 改为 odepy',
      },
      { code: 'E_COMPUTE_STATE', message: '原地元素赋值', start: 41, end: 47, port: 'v' },
    ];
    mockParse.mockImplementation(() => parsed);
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['u'], params: { body: VEC3_BODY, language: 'matlab-subset' } }),
      registry,
    );
    expect(r.ok).toBe(false);
    const codes = r.diagnostics.map((d) => d.code);
    expect(codes).toContain(EXTENDED_DIAGNOSTIC_CODES.E_SHAPE);
    expect(codes).toContain(EXTENDED_DIAGNOSTIC_CODES.E_TYPE_RANGE);
    expect(codes).toContain('E_COMPUTE_STATE');
    expect(codes).toContain('E_BODY_SYNTAX');
    expect(r.diagnostics.every((d) => d.origin?.blockId === 'c1')).toBe(true);
    expect(r.diagnostics.every((d) => d.offset !== undefined)).toBe(true);
    expect(r.diagnostics.find((d) => d.code === 'E_SHAPE')?.origin?.port).toBe('u');
    expect(r.diagnostics.find((d) => d.code === 'E_BODY_SYNTAX')?.message)
      .toContain('language 改为 odepy');
  });

  it('前端已把 hint 拼入 message 时，elaborateBody 不重复追加', () => {
    const hint = 'MATLAB 风格请写 *；如需 NumPy 写法请将 language 改为 odepy';
    const parsed = vec3Parsed();
    parsed.violations = [{ code: 'E_BODY_SYNTAX', message: `混写 @；${hint}`, start: 0, end: 5, hint }];
    mockParse.mockImplementation(() => parsed);
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['u'], params: { body: VEC3_BODY, language: 'matlab-subset' } }),
      registry,
    );
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.message).toBe(`混写 @；${hint}`);
  });
});

describe('body 层：展开端口形状与 computePortSpecs 一致性（E_SHAPE）', () => {
  it('odepy / matlab-subset 形状不一致报 E_SHAPE，带端口与 offset 定位', () => {
    for (const language of ['odepy', 'matlab-subset']) {
      const r = elaborateBody(
        makeFlat({
          id: 'c1',
          inputs: ['u'],
          params: {
            body: VEC3_BODY,
            language,
            inputShapes: { u: 'vec[2]' },
            outputShapes: { y: 'mat[2,2]' },
          },
        }),
        registry,
      );
      expect(r.ok, language).toBe(false);
      const shapes = r.diagnostics.filter((d) => d.code === EXTENDED_DIAGNOSTIC_CODES.E_SHAPE);
      expect(shapes).toHaveLength(2);
      expect(shapes.map((d) => d.origin?.port).sort()).toEqual(['u', 'y']);
      expect(shapes.every((d) => d.offset !== undefined && d.offset.end > d.offset.start)).toBe(true);
      expect(shapes.some((d) => d.path.endsWith('/outputShapes/y'))).toBe(true);
    }
  });

  it('归一化等价类 vec[3] ≡ mat[3,1] 不误报 E_SHAPE', () => {
    const r = elaborateBody(
      makeFlat({
        id: 'c1',
        inputs: ['u'],
        params: {
          body: VEC3_BODY,
          language: 'odepy',
          inputShapes: { u: 'mat[3,1]' },
          outputShapes: { y: 'vec[3]' },
        },
      }),
      registry,
    );
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
  });

  it('python-subset 冻结：即使给出形状差异也不触发数组方言 E_SHAPE 检查', () => {
    const r = elaborateBody(
      makeFlat({
        id: 'c1',
        inputs: ['u'],
        params: {
          body: VEC3_BODY,
          language: 'python-subset',
          inputShapes: { u: 'vec[2]' },
        },
      }),
      registry,
    );
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
  });
});

describe('body 层：u__0.. 展开标量名与标量语义保全', () => {
  const expanded: IRStatement[] = [
    {
      kind: 'local_assign',
      name: 'y__0',
      expr: { kind: 'binary', op: '*', left: { kind: 'constant', name: 'kp' }, right: { kind: 'input', port: 'u__0' } },
    },
    { kind: 'return', values: [{ kind: 'local', name: 'y__0' }] },
  ];

  it('emitOpNodes 不改写 u__0.. 输入与局部名', () => {
    const opNodes = emitOpNodes(expanded, { blockId: 'c1', registry });
    expect(opNodes.some((n) => n.op === 'input:u__0' && n.out === 'in.u__0')).toBe(true);
    expect(opNodes.some((n) => n.op === 'constant:kp' && n.out === 'const.kp')).toBe(true);
    expect(opNodes.some((n) => n.op === 'local_assign' && n.kind === 'statement')).toBe(true);
    expect(opNodes.every((n) => n.kind !== 'state-output')).toBe(true);
  });

  it('normalizeStatements 接受已声明的展开标量输入名 u__0..', () => {
    const parsed = normalizeStatements(expanded, {
      blockId: 'c1',
      constants: { kp: 2.5 },
      inputs: ['u', 'u__0'],
      outputs: ['y'],
      tunableNames: [],
      registry,
    });
    expect(parsed.violations).toEqual([]);
    expect(parsed.statements).toEqual(expanded);
  });

  it('rewriteIRConstants 只重写常量节点，保留 u__0.. 与标量语义', () => {
    const rewritten = rewriteIRConstants(expanded, { kp: 'inst.kp' });
    expect(rewritten).toEqual([
      {
        kind: 'local_assign',
        name: 'y__0',
        expr: { kind: 'binary', op: '*', left: { kind: 'constant', name: 'inst.kp' }, right: { kind: 'input', port: 'u__0' } },
      },
      { kind: 'return', values: [{ kind: 'local', name: 'y__0' }] },
    ]);
  });

  it('结构化 IR 分支自动补全已声明基端口的展开输入名 u__0..', () => {
    const r = elaborateBody(
      makeFlat({ id: 'c1', inputs: ['u'], params: { statements: expanded } }),
      registry,
    );
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([]);
    expect(r.bodies.c1!.statements).toEqual(expanded);
  });
});

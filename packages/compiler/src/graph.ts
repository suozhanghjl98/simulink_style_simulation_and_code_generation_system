/**
 * T06：图构造与 C1/C2/C3 约束检查（独占写）。
 *
 * 输入只用 T00 冻结的 FlattenedModel / BodyIRMap / RateInfo，不导入同波次其它任务实现。
 * 纯函数：所有中间状态都装在 buildGraph 内部的 Ctx 里，无模块级可变状态。
 *
 * 记号：所有端点被规范化为 `blockId:port` 形式的 key；边界元素用 `@input:`
 * / `@const:` / `@lit:` / `@out:` 前缀，避免与真实块 ID 冲突。
 *
 * (S, F, E)：
 *   S —— Integrator / ZOH / UnitDelay 的输出端（源边界）；
 *   F —— 函数体展开的算子节点、外部输入、编译器常量；
 *   E —— 有向信号边（kind: signal | alias | state），每条信号带 period。
 *   状态元件内部 `u -> y` 用 kind:'state' 的边表示，它打破同拍组合环，
 *   不参与 C1/C2 的组合子图，也不参与 C3 反向闭包。
 */
import {
  DIAGNOSTIC_CODES,
  hasErrors,
  makeDiagnostic,
} from '../../contracts/src/index';
import { shapeSize } from '../../contracts/src/shape';
import type {
  BodyIRMap,
  BuildGraphResult,
  BuildGraphStage,
  Diagnostic,
  DiagnosticOrigin,
  Edge,
  Elaborated,
  FlattenedModel,
  FlattenedNode,
  FunctionBodyIR,
  GraphEndpoint,
  IRExpr,
  IRStatement,
  OpNode,
  Partition,
  Period,
  RateGroup,
  RateInfo,
  StateNode,
  ValueType,
} from '@ode/contracts';

/* --------------------------------- 端点解析 -------------------------------- */

type AliasTable = Map<string, string>;

/** 拆出带前缀引用 "B1:u" / "B1.u" / "B1/u" / "B1#u" 的 (base, port)；port 可含 '/'（如 dx/dt） */
function splitRef(s: string): [string, string] | undefined {
  const colon = s.indexOf(':');
  if (colon > 0) return [s.slice(0, colon), s.slice(colon + 1)];
  const m = /^(.*?)[./#](.+)$/.exec(s);
  return m ? [m[1], m[2]] : undefined;
}

/** 去掉已带的本块前缀（":" / "." / "/" / "#"），端口名其余部分原样保留（可含 '/'） */
function stripOwnPrefix(blockId: string, ref: string): string | undefined {
  for (const sep of [':', '.', '/', '#']) {
    const prefix = `${blockId}${sep}`;
    if (ref.startsWith(prefix) && ref.length > prefix.length) return ref.slice(prefix.length);
  }
  return undefined;
}

/** 块上下文里的端口名：本块前缀剥离，其余（含 dx/dt）原样保留，不交给 splitRef 误拆 */
function portNameOf(blockId: string, ref: string): string {
  return stripOwnPrefix(blockId, ref) ?? ref;
}

/**
 * 把块上下文里的端口引用规范化成 `blockId:port`：
 * - 本块前缀（i1:dx/dt / i1.dx/dt / i1/dx/dt / i1#dx/dt）→ i1:dx/dt；
 * - knownPorts 中的裸端口名（dx/dt）优先按端口名处理 → i1:dx/dt；
 * - 其它块前缀（B1:u / B1.u / B1/u / B1#u）→ 该块的规范 key，避免拼出 A:B:port。
 */
function portKey(blockId: string, ref: string, knownPorts?: readonly string[]): string {
  const own = stripOwnPrefix(blockId, ref);
  if (own !== undefined) return `${blockId}:${own}`;
  if (knownPorts?.includes(ref)) return `${blockId}:${ref}`;
  const split = splitRef(ref);
  if (split) return `${split[0]}:${split[1]}`;
  return `${blockId}:${ref}`;
}

function register(aliases: AliasTable, forms: string[], key: string): void {
  for (const f of forms) if (!aliases.has(f)) aliases.set(f, key);
}

function endpointKey(ep: GraphEndpoint): string {
  return ep.port !== undefined ? `${ep.id}:${ep.port}` : ep.id;
}

/** key -> GraphEndpoint（`:` 前为 id，后面整体为 port） */
function toEndpoint(key: string): GraphEndpoint {
  const i = key.indexOf(':');
  return i < 0 ? { id: key } : { id: key.slice(0, i), port: key.slice(i + 1) };
}

function keyPort(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(i + 1);
}

/** origin 总能唯一定位到块/端口；边界元素用 nodeId + port 定位 */
function originOf(key: string, extra: DiagnosticOrigin = {}): DiagnosticOrigin {
  const i = key.indexOf(':');
  const left = i < 0 ? key : key.slice(0, i);
  const port = i < 0 ? undefined : key.slice(i + 1);
  const base: DiagnosticOrigin = left.startsWith('@')
    ? { nodeId: key, ...(port ? { port } : {}) }
    : { blockId: left, ...(port ? { port } : {}), nodeId: key };
  return { ...base, ...extra };
}

function stateKindOf(type: FlattenedNode['type']): StateNode['kind'] | undefined {
  if (type === 'Integrator') return 'integrator';
  if (type === 'ZOH') return 'zoh';
  if (type === 'UnitDelay') return 'unitdelay';
  return undefined;
}

function isStateKind(type: FlattenedNode['type']): boolean {
  return stateKindOf(type) !== undefined;
}

/* ---------------------------------- 内部上下文 ------------------------------- */

interface InternalEdge {
  edge: Edge;
  from: string;
  to: string;
  kind: 'signal' | 'state' | 'alias';
}

interface Ctx {
  flat: FlattenedModel;
  bodies: BodyIRMap;
  rate: RateInfo;
  aliases: AliasTable;
  blocks: Map<string, FlattenedNode>;
  S: Map<string, StateNode>;
  F: Map<string, OpNode>;
  E: InternalEdge[];
  edgeKeys: Set<string>;
  diagnostics: Diagnostic[];
  /** 状态输入端点（C3 / 连续分区的根） */
  stateInputs: Map<string, StateNode['kind']>;
  /** 状态输出端点 -> StateNode */
  outputRoots: Set<string>;
}

function resolve(ctx: Ctx, ref: string | GraphEndpoint): string {
  const s = typeof ref === 'string' ? ref : endpointKey(ref);
  const hit = ctx.aliases.get(s);
  if (hit) return hit;
  const split = splitRef(s);
  if (split) {
    const canonical = `${split[0]}:${split[1]}`;
    const combined = ctx.aliases.get(canonical);
    if (combined) return combined;
    const base = ctx.aliases.get(split[0]);
    if (base && base !== split[0]) return `${base}:${split[1]}`;
    // 未连线的块输入端口按端口名回退到同名外部输入（可调量作为函数输入端口）
    const portAlias = ctx.aliases.get(split[1]);
    if (portAlias !== undefined && portAlias.startsWith('@input:')) return portAlias;
    return canonical;
  }
  return s;
}

function addF(ctx: Ctx, node: OpNode): void {
  if (!ctx.F.has(node.id)) ctx.F.set(node.id, node);
}

function addEdge(
  ctx: Ctx,
  from: string,
  to: string,
  spec: {
    id: string;
    period: Period;
    kind?: InternalEdge['kind'];
    signal?: string;
    shape?: string;
    dimension?: number;
    type?: ValueType;
  },
): void {
  const kind = spec.kind ?? 'signal';
  const dedupe = `${kind}|${from}|${to}`;
  if (ctx.edgeKeys.has(dedupe)) return;
  ctx.edgeKeys.add(dedupe);
  ctx.E.push({
    from,
    to,
    kind,
    edge: {
      id: spec.id,
      from: toEndpoint(from),
      to: toEndpoint(to),
      period: spec.period,
      ...(spec.signal ? { signal: spec.signal } : {}),
      ...(kind !== 'signal' ? { kind } : {}),
      ...(spec.shape !== undefined ? { shape: spec.shape } : {}),
      ...(spec.dimension !== undefined ? { dimension: spec.dimension } : {}),
      ...(spec.type !== undefined ? { type: spec.type } : {}),
    },
  });
}

function signalPeriods(ctx: Ctx): Record<string, Period> {
  return ctx.rate.signalPeriods ?? {};
}

/** 生成边/节点的周期：优先 signalPeriods 的显式登记，再退化到默认 */
function periodFor(
  ctx: Ctx,
  candidates: readonly (string | undefined)[],
  fallback: Period,
): Period {
  const sp = signalPeriods(ctx);
  for (const c of candidates) if (c !== undefined && sp[c] !== undefined) return sp[c];
  return fallback;
}

function defaultDiscretePeriod(ctx: Ctx): Period {
  const groups = ctx.rate.rateGroups ?? [];
  const base = groups.find((g) => g.k === ctx.rate.k_min) ?? groups[0];
  return base?.period ?? 'T_min';
}

function statePeriod(ctx: Ctx, node: FlattenedNode, kind: StateNode['kind']): Period {
  if (node.period !== undefined) return node.period;
  const explicit = periodFor(
    ctx,
    [node.id, portKey(node.id, node.outputs[0] ?? 'y', node.outputs)],
    '',
  );
  if (explicit) return explicit;
  const p = node.params as Record<string, unknown>;
  for (const name of ['samplePeriod', 'ts', 'T', 'T_i', 'period', 'sampleTime']) {
    const v = p[name];
    if (typeof v === 'string') return v;
    if (typeof v === 'number') {
      if (ctx.rate.T_min !== undefined && v === ctx.rate.T_min) return 'T_min';
      // k_i = T_i / h；按整数步数对齐到 rateGroups，再退化到 m*T_min
      const k = ctx.rate.h !== undefined && ctx.rate.h > 0 ? Math.round(v / ctx.rate.h) : 0;
      const group = (ctx.rate.rateGroups ?? []).find((g) => g.k === k);
      if (group) return group.period;
      const m = ctx.rate.T_min !== undefined && ctx.rate.T_min > 0 ? Math.round(v / ctx.rate.T_min) : 0;
      if (m > 0) return `${m}T_min`;
    }
  }
  return kind === 'integrator' ? 'continuous' : defaultDiscretePeriod(ctx);
}

/* --------------------------------- 构造 (S,F,E) ------------------------------ */

function buildAliases(ctx: Ctx): void {
  const { flat } = ctx;
  // 1) 块的端口优先，保证 "u"/"y" 这类短名不会被边界元素抢走
  for (const node of flat.nodes) {
    register(ctx.aliases, [node.id], node.id);
    const ports = [...node.inputs, ...node.outputs];
    for (const ref of ports) {
      const p = portNameOf(node.id, ref);
      const key = portKey(node.id, ref, ports);
      register(
        ctx.aliases,
        [p, ref, key, `${node.id}:${p}`, `${node.id}.${p}`, `${node.id}/${p}`, `${node.id}#${p}`],
        key,
      );
    }
  }
  // 2) 外部输入
  for (const inp of flat.boundaries.inputs ?? []) {
    const key = `@input:${inp.name}`;
    register(ctx.aliases, [
      inp.name,
      key,
      `input:${inp.name}`,
      `input.${inp.name}`,
      `@in:${inp.name}`,
      `boundary:input:${inp.name}`,
    ], key);
  }
  // 3) 编译器常量（flat.constants 与 boundaries.constants 都可能作为来源）
  const constNames = new Set<string>([
    ...Object.keys(flat.constants ?? {}),
    ...Object.keys(flat.boundaries.constants ?? {}),
  ]);
  for (const name of constNames) {
    const key = `@const:${name}`;
    register(ctx.aliases, [
      name,
      key,
      `const:${name}`,
      `constant:${name}`,
      `const.${name}`,
      `constants.${name}`,
      `boundary:constant:${name}`,
    ], key);
  }
  // 4) 对外输出端口
  const decls = [...(flat.outputs ?? []), ...(flat.boundaries.outputs ?? [])];
  const seen = new Set<string>();
  for (const out of decls) {
    if (seen.has(out.name)) continue;
    seen.add(out.name);
    const key = `@out:${out.name}`;
    ctx.outputRoots.add(key);
    register(ctx.aliases, [
      out.name,
      key,
      `@output:${out.name}`,
      `out:${out.name}`,
      `out.${out.name}`,
      `output:${out.name}`,
      `outputs.${out.name}`,
      `boundary:output:${out.name}`,
    ], key);
  }
}

function constantNode(ctx: Ctx, key: string, op: string): void {
  addF(ctx, {
    id: key,
    op,
    in: [],
    out: key,
    period: 'continuous',
    kind: 'constant',
  });
}

function buildBoundaryNodes(ctx: Ctx): void {
  for (const inp of ctx.flat.boundaries.inputs ?? []) {
    const key = `@input:${inp.name}`;
    addF(ctx, {
      id: key,
      op: 'input',
      in: [],
      out: key,
      period: periodFor(ctx, [inp.name, key], 'continuous'),
      kind: 'input',
    });
  }
  const consts = { ...(ctx.flat.boundaries.constants ?? {}), ...(ctx.flat.constants ?? {}) };
  for (const name of Object.keys(consts)) constantNode(ctx, `@const:${name}`, 'constant');
}

/** 每个状态块：S 记输出端、内部 state 边连接输入端 -> 输出端 */
function buildStateNodes(ctx: Ctx): void {
  for (const node of ctx.flat.nodes) {
    const kind = stateKindOf(node.type);
    if (!kind) continue;
    const period = statePeriod(ctx, node, kind);
    for (const ref of node.outputs) {
      const key = portKey(node.id, ref, node.outputs);
      ctx.S.set(key, {
        id: key,
        kind,
        blockId: node.id,
        port: portNameOf(node.id, ref),
        period,
      });
    }
    for (const ref of node.inputs) {
      const key = portKey(node.id, ref, node.inputs);
      ctx.stateInputs.set(key, kind);
      for (const out of node.outputs) {
        addEdge(ctx, key, portKey(node.id, out, node.outputs), {
          id: `state:${node.id}:${portNameOf(node.id, ref)}->${portNameOf(node.id, out)}`,
          period,
          kind: 'state',
        });
      }
    }
  }
}

/** 展平后残留的 Goto/From 视为零成本别名（正常输入里应已被 T03 消除） */
function buildAliasBlocks(ctx: Ctx): void {
  for (const node of ctx.flat.nodes) {
    if (node.type !== 'Goto' && node.type !== 'From') continue;
    const period = node.period ?? periodFor(ctx, [node.id], 'continuous');
    const ports = [...node.inputs, ...node.outputs];
    for (const input of node.inputs) {
      for (const output of node.outputs) {
        addEdge(ctx, portKey(node.id, input, ports), portKey(node.id, output, ports), {
          id: `alias:${node.id}:${portNameOf(node.id, input)}->${portNameOf(node.id, output)}`,
          period,
          kind: 'alias',
        });
      }
    }
  }
}

/* ------------------------------ 函数体展开为算子 DAG --------------------------- */

/** 定界循环在图上展开的次数上限；超出时保持通用循环节点（与静态展开上界一致） */
const MAX_UNROLLED_LOOP = 4096;

interface LowerState {
  /** 局部临时变量 → 当前值引用（`@lit:` / `@const:` / 端点键 / 算子节点 id） */
  env: Map<string, string>;
  /** 已返回路径的条件标志引用；undefined 表示尚未有任何 return 被求值 */
  ret: string | undefined;
  /** 各返回输出槽位在当前路径上的累计值引用 */
  outputs: Array<string | undefined>;
  /** 动态 for 循环体内沿用旧的局部变量别名边，避免未选路径/循环体节点被优化消除 */
  materializeLocals: boolean;
}

/**
 * 把受限函数体降级为纯算子 DAG（SSA 条件选择）：
 *  - 静态可判定 if_else 只展开选中分支；
 *  - 动态 if_else 以 mux(sel, then, else) 合并局部变量与各返回路径（speculative evaluation，
 *    函数体无状态副作用，语义等价）；嵌套 / elif / 提前 return 均按路径标志级联；
 *  - 定界 for 按 boundValue 展开并绑定循环索引为字面量；动态 for 保留通用语句节点。
 */
function expandBody(ctx: Ctx, blockId: string, body: FunctionBodyIR): void {
  const period = periodFor(ctx, [blockId, ...body.inputs], defaultDiscretePeriod(ctx));
  let counter = 0;
  let stmtCounter = 0;

  const wire = (from: string, to: string, kind: InternalEdge['kind'] = 'signal'): void =>
    addEdge(ctx, from, to, {
      id: `gen:${blockId}:${counter++}`,
      period: periodFor(ctx, [from, to], period),
      kind,
    });

  const litRef = (value: number): string => {
    const key = `@lit:${value}`;
    constantNode(ctx, key, 'literal');
    return key;
  };

  const operand = (e: IRExpr, env: Map<string, string>): string => {
    switch (e.kind) {
      case 'literal':
        return litRef(e.value);
      case 'constant': {
        const key = resolve(ctx, `const:${e.name}`);
        const finalKey = key === `const:${e.name}` || !key.startsWith('@const:') ? `@const:${e.name}` : key;
        constantNode(ctx, finalKey, 'constant');
        return finalKey;
      }
      case 'input':
        return resolve(ctx, { id: blockId, port: e.port });
      case 'local':
        return env.get(e.name) ?? `${blockId}:local:${e.name}`;
      case 'unary':
      case 'binary':
      case 'call': {
        const args = e.kind === 'unary' ? [e.arg] : e.kind === 'binary' ? [e.left, e.right] : e.args;
        const ins = args.map((arg) => operand(arg, env));
        const id = `${blockId}:op${counter++}`;
        addF(ctx, { id, op: e.op, in: ins, out: id, blockId, period, kind: 'operator' });
        for (const src of ins) wire(src, id);
        return id;
      }
    }
  };

  /** 条件选择算子：sel !== 0 取 a，否则取 b；两侧引用相同则直接复用 */
  const mux = (sel: string, a: string, b: string): string => {
    if (a === b) return a;
    const id = `${blockId}:op${counter++}`;
    addF(ctx, { id, op: 'mux', in: [sel, a, b], out: id, blockId, period, kind: 'operator' });
    wire(sel, id);
    wire(a, id);
    wire(b, id);
    return id;
  };

  const cloneState = (state: LowerState): LowerState => ({
    env: new Map(state.env),
    ret: state.ret,
    outputs: state.outputs.slice(),
    materializeLocals: state.materializeLocals,
  });

  const isAlwaysReturned = (state: LowerState): boolean => state.ret === '@lit:1';

  const execute = (list: readonly IRStatement[], state: LowerState): void => {
    for (const st of list) {
      if (isAlwaysReturned(state)) break; // return 之后同块不可达
      statement(st, state);
    }
  };

  const statement = (st: IRStatement, state: LowerState): void => {
    switch (st.kind) {
      case 'local_assign': {
        const value = operand(st.expr, state.env);
        if (state.materializeLocals) {
          const key = `${blockId}:local:${st.name}`;
          wire(value, key, 'alias');
          state.env.set(st.name, key);
        } else {
          state.env.set(st.name, value);
          // 局部变量赋值原先发一条 alias 边并占据一个生成计数；SSA 环境不再发边，
          // 仍保留该计数占位以维持既有节点/边 ID 序列与计划哈希稳定。
          counter += 1;
        }
        break;
      }
      case 'expr':
        operand(st.expr, state.env);
        break;
      case 'return': {
        const refs = st.values.map((value) => operand(value, state.env));
        const prevFlag = state.ret;
        // 数组方言静态展开后，return 的每个标量分量对应一个输出端口的连续元素；
        // 按各端口形状宽度分组取末分量接线，避免多输出端口只接到前 N 个分量。
        const outShapes = (body as FunctionBodyIR & { outputShapes?: Record<string, string> }).outputShapes;
        const widths = state.outputs.map((_, i) => {
          const name = body.outputs[i];
          const spec = name !== undefined ? outShapes?.[name] : undefined;
          if (spec === undefined || spec === 'scalar') return 1;
          try { return shapeSize(spec); } catch { return 1; }
        });
        const total = widths.reduce((sum, w) => sum + w, 0);
        if (total === refs.length && refs.length > state.outputs.length) {
          let cursor = 0;
          for (let i = 0; i < state.outputs.length; i += 1) {
            const next = refs[cursor + (widths[i] ?? 1) - 1];
            cursor += widths[i] ?? 1;
            if (next === undefined) continue;
            if (prevFlag === undefined) {
              state.outputs[i] = next;
            } else {
              const prev = state.outputs[i] ?? litRef(0);
              state.outputs[i] = mux(prevFlag, prev, next);
            }
          }
        } else {
          for (let i = 0; i < state.outputs.length && i < refs.length; i += 1) {
            const next = refs[i]!;
            if (prevFlag === undefined) {
              state.outputs[i] = next;
            } else {
              const prev = state.outputs[i] ?? litRef(0);
              state.outputs[i] = mux(prevFlag, prev, next);
            }
          }
        }
        state.ret = litRef(1);
        break;
      }
      case 'if_else': {
        if (st.staticallyDecidable === true && typeof st.branchValue === 'number') {
          execute(st.branchValue !== 0 ? st.then : st.else, state);
          break;
        }
        const cond = operand(st.condition, state.env);
        const thenState = cloneState(state);
        const elseState = cloneState(state);
        execute(st.then, thenState);
        execute(st.else, elseState);

        // 合并局部变量环境：分支未赋值时回退到进入 if 前的值
        const merged = new Map<string, string>();
        const names = new Set<string>([
          ...state.env.keys(),
          ...thenState.env.keys(),
          ...elseState.env.keys(),
        ]);
        for (const name of names) {
          const fallback = state.env.get(name) ?? `${blockId}:local:${name}`;
          const a = thenState.env.get(name) ?? fallback;
          const b = elseState.env.get(name) ?? fallback;
          merged.set(name, a === b ? a : mux(cond, a, b));
        }
        state.env = merged;

        // 合并返回标志
        if (thenState.ret === undefined && elseState.ret === undefined) {
          state.ret = undefined;
        } else {
          const tf = thenState.ret ?? litRef(0);
          const ef = elseState.ret ?? litRef(0);
          state.ret = tf === ef ? tf : mux(cond, tf, ef);
        }
        // 合并各输出端口的路径值
        for (let i = 0; i < state.outputs.length; i += 1) {
          const t = thenState.outputs[i];
          const e = elseState.outputs[i];
          if (t === undefined && e === undefined) {
            state.outputs[i] = undefined;
            continue;
          }
          const tv = t ?? litRef(0);
          const ev = e ?? litRef(0);
          state.outputs[i] = tv === ev ? tv : mux(cond, tv, ev);
        }
        break;
      }
      case 'for_loop': {
        if (
          st.staticallyBounded === true &&
          typeof st.boundValue === 'number' &&
          Number.isInteger(st.boundValue) &&
          st.boundValue >= 0 &&
          st.boundValue <= MAX_UNROLLED_LOOP
        ) {
          const prevIndex = state.env.get(st.index);
          for (let k = 0; k < st.boundValue; k += 1) {
            if (isAlwaysReturned(state)) break;
            state.env.set(st.index, litRef(k));
            execute(st.body, state);
          }
          if (prevIndex === undefined) state.env.delete(st.index);
          else state.env.set(st.index, prevIndex);
          break;
        }
        const bound = operand(st.bound, state.env);
        const id = `${blockId}:stmt${stmtCounter++}`;
        addF(ctx, { id, op: 'for_loop', in: [bound], out: id, blockId, period, kind: 'statement' });
        wire(bound, id);
        const prevMaterialize = state.materializeLocals;
        state.materializeLocals = true;
        execute(st.body, state);
        state.materializeLocals = prevMaterialize;
        break;
      }
    }
  };

  const state: LowerState = {
    env: new Map(),
    ret: undefined,
    outputs: new Array<string | undefined>(body.outputs.length).fill(undefined),
    materializeLocals: false,
  };
  execute(body.statements, state);
  const hasGuards = Array.isArray((ctx.flat as FlattenedModel & { guards?: unknown[] }).guards)
    && ((ctx.flat as FlattenedModel & { guards?: unknown[] }).guards?.length ?? 0) > 0;
  state.outputs.forEach((src, index) => {
    if (src === undefined) return;
    const out = body.outputs[index];
    if (out !== undefined) {
      wire(src, resolve(ctx, { id: blockId, port: out }));
      // 仅使能模型：把 Compute 输出端口别名直接指向最终算子，便于守卫判据准确绑定
      if (hasGuards) {
        ctx.aliases.set(`${blockId}:${out}`, src);
        ctx.aliases.set(`${blockId}.${out}`, src);
      }
    }
  });
}

/**
 * Constant 块：固定数值源，不占状态、不参与采样节拍。
 * 以 kind:'constant' 的 F 节点登记在输出端点键上（id = blockId:port），
 * 使下游边 from 端点可直接解析为常量而无需真实算子节点。
 */
function buildConstantBlocks(ctx: Ctx): void {
  for (const node of ctx.flat.nodes) {
    if (node.type !== 'Constant') continue;
    const params = (node.params ?? {}) as Record<string, unknown>;
    const raw = params.value;
    let value: number | string;
    if (Array.isArray(raw)) {
      // 数组常量按行主序扁平化为 JSON 数组字面量，供 plan.ts:parseArrayLiteral 解析
      const flat: number[] = [];
      for (const item of raw) {
        if (Array.isArray(item)) for (const v of item) flat.push(Number(v));
        else flat.push(Number(item));
      }
      if (flat.length === 0 || flat.some((v) => !Number.isFinite(v))) continue;
      value = JSON.stringify(flat);
    } else {
      value = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(value)) continue;
    }
    const outs = node.outputs.length > 0 ? node.outputs : ['y'];
    for (const ref of outs) {
      addF(ctx, {
        id: portKey(node.id, ref, outs),
        op: 'literal',
        in: [],
        out: value,
        period: 'continuous',
        blockId: node.id,
        kind: 'constant',
      });
    }
  }
}

/** 无函数体 IR 的 Compute 块：退化为一个 statement 节点，保留输入/输出连通性 */function buildOpaqueCompute(ctx: Ctx, node: FlattenedNode): void {
  const id = `${node.id}:compute`;
  const ins = node.inputs.map((p) => portKey(node.id, p, node.inputs));
  const period = node.period ?? periodFor(ctx, [node.id, ...ins], defaultDiscretePeriod(ctx));
  addF(ctx, { id, op: 'compute', in: ins, out: id, blockId: node.id, period, kind: 'statement' });
  for (const src of ins) {
    addEdge(ctx, src, id, { id: `gen:${node.id}:in:${keyPort(src)}`, period });
  }
  for (const out of node.outputs) {
    addEdge(ctx, id, portKey(node.id, out, node.outputs), {
      id: `gen:${node.id}:out:${portNameOf(node.id, out)}`,
      period,
    });
  }
}

function buildOperatorNodes(ctx: Ctx): void {
  for (const node of ctx.flat.nodes) {
    if (node.type !== 'Compute') continue;
    const body = ctx.bodies[node.id] ?? Object.values(ctx.bodies).find((b) => b.blockId === node.id);
    if (body) expandBody(ctx, node.id, body);
    else buildOpaqueCompute(ctx, node);
  }
  // 函数体 IR 可能登记了 flat.nodes 之外的块（只用于自检，仍展开以便 C1 检查）
  for (const [key, body] of Object.entries(ctx.bodies)) {
    if (body.blockId !== key || ctx.blocks.has(key)) continue;
    expandBody(ctx, body.blockId, body);
  }
}

/**
 * 类型块（Convert / TypeSpec）：作为 identity 算子节点接入计算图。
 *  - Convert：输入类型由上游决定，结果类型 = params.to（解释器按类型表做饱和转换）；
 *  - TypeSpec：输入与结果同为 params.type（两侧同型断言）。
 * 两者在图中各占一个普通算子节点，使其参与拓扑排序、分区与仿真执行。
 */
function buildTypedBlocks(ctx: Ctx): void {
  for (const node of ctx.flat.nodes) {
    if (node.type !== 'Convert' && node.type !== 'TypeSpec') continue;
    const ports = [...node.inputs, ...node.outputs];
    const uKey = portKey(node.id, 'u', ports);
    const yKey = portKey(node.id, 'y', ports);
    const period = node.period ?? periodFor(ctx, [node.id, uKey, yKey], defaultDiscretePeriod(ctx));
    const id = `${node.id}:op0`;
    addF(ctx, { id, op: 'identity', in: [uKey], out: id, blockId: node.id, period, kind: 'operator' });
    addEdge(ctx, uKey, id, { id: `gen:${node.id}:in`, period });
    addEdge(ctx, id, yKey, { id: `gen:${node.id}:out`, period });
  }
}

function buildFlatEdges(ctx: Ctx): void {
  for (const e of ctx.flat.edges) {
    const from = resolve(ctx, e.from);
    const to = resolve(ctx, e.to);
    const kind: InternalEdge['kind'] = e.kind === 'state' || e.kind === 'alias' ? e.kind : 'signal';
    addEdge(ctx, from, to, {
      id: e.id,
      period: periodFor(ctx, [e.id, e.signal, from, to], e.period),
      kind,
      signal: e.signal,
      shape: e.shape,
      dimension: e.dimension,
      type: e.type,
    });
  }
}

/* -------------------------- C1 / C2：环与状态元件 ---------------------------- */

export interface Cycle {
  vertices: string[];
  edgeIds: string[];
}

/** Tarjan SCC：返回大小 > 1 或含自环的强连通分量 */
export function stronglyConnectedCycles(
  vertices: Iterable<string>,
  adjacency: Map<string, string[]>,
): Cycle[] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const result: Cycle[] = [];
  let counter = 0;

  const visit = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      const set = new Set(comp);
      const hasSelfLoop = comp.some((x) => (adjacency.get(x) ?? []).includes(x));
      if (comp.length > 1 || hasSelfLoop) {
        const edgeIds = comp
          .flatMap((x) => (adjacency.get(x) ?? []).filter((y) => set.has(y)).map((y) => `${x}->${y}`))
          .sort();
        result.push({ vertices: comp.sort(), edgeIds });
      }
    }
  };

  for (const v of vertices) if (!index.has(v)) visit(v);
  return result.sort((a, b) => a.vertices.join('|').localeCompare(b.vertices.join('|')));
}

function adjacencyOf(ctx: Ctx, allowed: (key: string) => boolean): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const key of allowedVertices(ctx)) if (allowed(key)) adj.set(key, []);
  for (const e of ctx.E) {
    if (!allowed(e.from) || !allowed(e.to)) continue;
    adj.get(e.from)?.push(e.to);
  }
  return adj;
}

function allowedVertices(ctx: Ctx): string[] {
  const set = new Set<string>([...ctx.S.keys(), ...ctx.F.keys()]);
  for (const e of ctx.E) {
    set.add(e.from);
    set.add(e.to);
  }
  return [...set];
}

/**
 * C2：任意反馈环必含至少一个 S 元件。
 * 去掉 S 顶点（连同其入射边）后若仍有环，则该环不含任何状态元件；
 * 因为状态元件内部用 kind:'state' 边连到 S 输出端，合法反馈环在此被剪断。
 * 这同时也实现了 C1「算子子图必须 DAG」：不含 S 的环只能由算子/纯端点构成。
 */
export function findCyclesWithoutState(edges: readonly Edge[], stateKeys: ReadonlySet<string>): Cycle[] {
  const vertices = new Set<string>();
  const pairs: Array<[string, string]> = [];
  for (const e of edges) {
    const from = endpointKey(e.from);
    const to = endpointKey(e.to);
    vertices.add(from);
    vertices.add(to);
    pairs.push([from, to]);
  }
  const adj = new Map<string, string[]>();
  for (const v of vertices) if (!stateKeys.has(v)) adj.set(v, []);
  for (const [from, to] of pairs) if (adj.has(from) && adj.has(to)) adj.get(from)?.push(to);
  return stronglyConnectedCycles(adj.keys(), adj);
}

/**
 * C1 的显式口径：把纯端点压缩掉，只看算子节点之间的依赖关系。
 * S 输出端是源边界，压缩时不得穿过它（否则会把含状态元件的合法反馈环误判为组合环）。
 */
export function findOperatorCycles(
  edges: readonly Edge[],
  operatorIds: ReadonlySet<string>,
  stateKeys: ReadonlySet<string> = new Set(),
): Cycle[] {
  const usable = edges.filter(
    (e) => !stateKeys.has(endpointKey(e.from)) && !stateKeys.has(endpointKey(e.to)),
  );
  const adj = new Map<string, string[]>();
  for (const id of operatorIds) adj.set(id, []);
  const reachable = (origin: string, start: string, seen: Set<string>): void => {
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop() as string;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const e of usable) {
        if (endpointKey(e.from) !== cur) continue;
        const to = endpointKey(e.to);
        if (operatorIds.has(to)) adj.get(origin)?.push(to);
        else if (!stack.includes(to)) stack.push(to);
      }
    }
  };
  for (const id of operatorIds) {
    const seen = new Set<string>();
    for (const e of usable) {
      if (endpointKey(e.from) !== id) continue;
      const to = endpointKey(e.to);
      if (operatorIds.has(to)) adj.get(id)?.push(to);
      else reachable(id, to, seen);
    }
  }
  return stronglyConnectedCycles(adj.keys(), adj);
}

function loopDiagnostics(ctx: Ctx, cycles: readonly Cycle[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const cycle of cycles) {
    const members = new Set(cycle.vertices);
    const inner = ctx.E.filter((e) => members.has(e.from) && members.has(e.to));
    const line = inner.find((e) => !e.edge.id.startsWith('gen:') && !e.edge.id.startsWith('state:')) ?? inner[0];
    const anchor =
      cycle.vertices.find((v) => {
        const n = ctx.F.get(v);
        return !!n && (n.kind === 'operator' || n.kind === 'statement') && !!n.blockId;
      }) ?? cycle.vertices.find((v) => !v.startsWith('@')) ?? cycle.vertices[0];
    const origin: DiagnosticOrigin = originOf(anchor, {
      ...(line ? { lineId: line.edge.id, signal: line.edge.signal } : {}),
      partition: 'continuous',
    });
    out.push(
      makeDiagnostic(
        DIAGNOSTIC_CODES.E_LOOP_NO_STATE,
        `C1/C2：组合反馈环不含状态元件（环上 ${cycle.vertices.length} 个端点）：${cycle.vertices.join(' -> ')}`,
        line ? `/semantic/lines/${line.edge.id}` : '/graph/E',
        { origin },
      ),
    );
  }
  return out;
}

/* ------------------------------- C3 反向闭包 -------------------------------- */

export interface Closure {
  /** 闭包内的全部端点，含到达的源边界 */
  vertices: Set<string>;
  /** 闭包内被走过的边（不含 kind:'state' 的内部状态边） */
  edges: InternalEdgeView[];
  roots: string[];
}

export interface InternalEdgeView {
  id: string;
  from: string;
  to: string;
  edge: Edge;
  kind: InternalEdge['kind'];
}

/**
 * 从 roots 沿信号边反向走，遇到 S 输出端即停（源边界）。
 * 不依赖任何"离散分区"结论：闭包本身就是候选离散分区。
 */
export function reverseClosure(
  roots: Iterable<string>,
  edges: readonly Edge[],
  stateKeys: ReadonlySet<string>,
): Closure {
  const incoming = new Map<string, InternalEdgeView[]>();
  for (const e of edges) {
    const kind = e.kind ?? 'signal';
    if (kind === 'state') continue;
    const view: InternalEdgeView = {
      id: e.id,
      from: endpointKey(e.from),
      to: endpointKey(e.to),
      edge: e,
      kind,
    };
    const list = incoming.get(view.to) ?? [];
    list.push(view);
    incoming.set(view.to, list);
  }
  const vertices = new Set<string>();
  const used = new Map<string, InternalEdgeView>();
  const queue: string[] = [];
  const rootList = [...new Set(roots)].sort();
  for (const r of rootList) {
    if (!vertices.has(r)) {
      vertices.add(r);
      queue.push(r);
    }
  }
  while (queue.length) {
    const v = queue.shift() as string;
    if (stateKeys.has(v)) continue; // 源边界，不再向内追溯
    for (const e of incoming.get(v) ?? []) {
      if (!used.has(e.id)) used.set(e.id, e);
      if (!vertices.has(e.from)) {
        vertices.add(e.from);
        queue.push(e.from);
      }
    }
  }
  return {
    vertices,
    edges: [...used.values()].sort((a, b) => a.id.localeCompare(b.id)),
    roots: rootList,
  };
}

function discreteRoots(ctx: Ctx): string[] {
  const keys = new Set<string>();
  for (const [key, kind] of ctx.stateInputs) {
    if (kind === 'unitdelay') keys.add(key);
  }
  // 对外输出端口：只取真正出现在 E 中的（探针不参与计算图）
  for (const e of ctx.E) {
    if (ctx.outputRoots.has(e.to)) keys.add(e.to);
  }
  for (const key of ctx.outputRoots) {
    if (ctx.E.some((e) => e.to === key)) keys.add(key);
  }
  // 使能信号源与禁用输出源是守卫判据/复位的输入，纳入离散闭包 roots 以免被当作死代码裁剪
  const guards = (ctx.flat as FlattenedModel & { guards?: readonly { enableSource: { block: string; port: string }; outportSources?: ReadonlyArray<{ source: { block: string; port: string } }> }[] }).guards;
  for (const guard of guards ?? []) {
    keys.add(resolve(ctx, { id: guard.enableSource.block, port: guard.enableSource.port }));
    for (const out of guard.outportSources ?? []) {
      keys.add(resolve(ctx, { id: out.source.block, port: out.source.port }));
    }
  }
  return [...keys].sort();
}

function continuousRoots(ctx: Ctx): string[] {
  const keys = new Set<string>();
  for (const [key, kind] of ctx.stateInputs) {
    if (kind === 'integrator' || kind === 'zoh') keys.add(key);
  }
  return [...keys].sort();
}

/** 合并观测支路的闭包顶点与边，保持原分区的 roots 口径不变 */
function mergeObserverClosure(target: Closure, extra: Closure): Closure {
  const vertices = new Set(target.vertices);
  for (const v of extra.vertices) vertices.add(v);
  const edges = new Map(target.edges.map((e) => [e.id, e]));
  for (const e of extra.edges) if (!edges.has(e.id)) edges.set(e.id, e);
  return {
    vertices,
    edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)),
    roots: target.roots,
  };
}

/**
 * 纯观测支路保活：只连到 Observer.u 的计算链不在状态输入 / 对外输出的反向闭包内，
 * 若不放行则不进入任何执行分区，探针只能回退读到状态槽 0。
 * 按支路上游状态域并入连续或离散闭包（含 Integrator → 连续，避免误触发 C3），
 * 使观测支路真实求值并由 makePlan 绑定到真实槽位；纯常量支路仍走静态折叠。
 * observer.lineId 为展平前的原始线 id，故这里按规范化端点 + from 端点定位边，
 * 不依赖线 id 拼写。
 */
function withObserverClosures(
  ctx: Ctx,
  E: readonly Edge[],
  stateKeys: ReadonlySet<string>,
  discrete: Closure,
  continuous: Closure,
): { discrete: Closure; continuous: Closure } {
  const observers = ctx.flat.observers ?? [];
  if (observers.length === 0) return { discrete, continuous };
  const edgeById = new Map(E.map((e) => [e.id, e]));
  const observed = new Set<string>();
  for (const observer of observers) {
    const to = `${observer.blockId}:u`;
    const from = observer.from !== undefined
      ? `${observer.from.block}:${observer.from.port ?? ''}`
      : undefined;
    for (const e of ctx.E) {
      if (e.to !== to) continue;
      if (from !== undefined && e.from !== from &&
          !(observer.from !== undefined && observer.from.port === undefined &&
            e.from.startsWith(`${observer.from.block}:`))) continue;
      observed.add(e.edge.id);
    }
  }
  let d = discrete;
  let c = continuous;
  for (const edgeId of [...observed].sort()) {
    const edge = edgeById.get(edgeId);
    if (edge === undefined) continue;
    const closure = reverseClosure([endpointKey(edge.to)], E, stateKeys);
    const stateKinds = new Set(
      [...closure.vertices]
        .map((v) => ctx.S.get(v)?.kind)
        .filter((kind): kind is StateNode['kind'] => kind !== undefined),
    );
    const hasInput = [...closure.vertices].some((v) => v.startsWith('@input:'));
    // 纯常量观测链不进入分区，沿用 plan.ts 的 FunctionSpec.eval 静态折叠口径
    if (stateKinds.size === 0 && !hasInput) continue;
    const isContinuous = stateKinds.has('integrator') ||
      (stateKinds.size === 0 && closure.edges.every((e) => e.edge.period === 'continuous'));
    if (isContinuous) c = mergeObserverClosure(c, closure);
    else d = mergeObserverClosure(d, closure);
  }
  return { discrete: d, continuous: c };
}

function c3Diagnostics(ctx: Ctx, closure: Closure): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const key of [...closure.vertices].sort()) {
    const s = ctx.S.get(key);
    if (!s || s.kind !== 'integrator') continue;
    const entering = closure.edges.find((e) => e.from === key);
    const origin = originOf(key, {
      blockId: s.blockId,
      port: s.port,
      lineId: entering?.id,
      partition: 'discrete',
      ...(entering?.edge.signal ? { signal: entering.edge.signal } : {}),
    });
    out.push(
      makeDiagnostic(
        DIAGNOSTIC_CODES.E_DISCRETE_SRC,
        `C3：离散反向闭包遇到 Integrator 输出端 ${s.blockId}:${s.port}；连续状态只能经 ZOH 进入离散域`,
        entering ? `/graph/E/${entering.id}/from` : `/graph/S/${key}`,
        { origin },
      ),
    );
  }
  return out;
}

/* ---------------------------------- 分区 ----------------------------------- */

function matchingRateGroup(ctx: Ctx, period: Period): RateGroup | undefined {
  return (ctx.rate.rateGroups ?? []).find((g) => g.period === period);
}

function makePartition(
  id: string,
  kind: Partition['kind'],
  ctx: Ctx,
  closure: Closure,
  isDiscrete: boolean,
  diagnostics: Diagnostic[],
): Partition {
  const legal: string[] = [];
  for (const key of closure.vertices) {
    const s = ctx.S.get(key);
    const f = ctx.F.get(key);
    if (isDiscrete) {
      // 1/z 输出、ZOH 保持值、编译器常量、可调输入源
      if (s && (s.kind === 'unitdelay' || s.kind === 'zoh')) legal.push(key);
      if (f && f.kind === 'constant') legal.push(key);
      if (f && f.kind === 'input') {
        const decl = (ctx.flat.boundaries.inputs ?? []).find((i) => `@input:${i.name}` === key);
        if (!decl || decl.tunable !== false) legal.push(key);
      }
    } else {
      // Integrator 输出、外部输入、编译器常量
      if (s && s.kind === 'integrator') legal.push(key);
      if (f && (f.kind === 'input' || f.kind === 'constant')) legal.push(key);
    }
  }
  const periods = new Set(
    closure.edges.map((e) => e.edge.period).filter((p) => p !== 'continuous'),
  );
  const period: Period = isDiscrete
    ? (periods.size === 1 ? [...periods][0] : defaultDiscretePeriod(ctx))
    : 'continuous';
  const nodes: OpNode[] = [...ctx.F.values()]
    .filter((n) => closure.vertices.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const edges: Edge[] = closure.edges.map((e) => e.edge);
  return {
    id,
    kind,
    nodes,
    edges,
    roots: closure.roots.map(toEndpoint),
    legalSources: [...new Set(legal)].sort(),
    period,
    ...(isDiscrete && matchingRateGroup(ctx, period)
      ? { rateGroup: matchingRateGroup(ctx, period) }
      : {}),
    diagnostics,
  };
}

/* --------------------------------- 阶段入口 --------------------------------- */

function addDiagnostics(ctx: Ctx, list: readonly Diagnostic[]): void {
  const seen = new Set(ctx.diagnostics.map((d) => `${d.code}|${d.path}|${JSON.stringify(d.origin ?? {})}`));
  for (const d of list) {
    const k = `${d.code}|${d.path}|${JSON.stringify(d.origin ?? {})}`;
    if (!seen.has(k)) {
      seen.add(k);
      ctx.diagnostics.push(d);
    }
  }
}

export const buildGraph: BuildGraphStage = (
  flat: FlattenedModel,
  bodyIR: BodyIRMap,
  rateInfo: RateInfo,
): BuildGraphResult => {
  const ctx: Ctx = {
    flat,
    bodies: bodyIR,
    rate: rateInfo,
    aliases: new Map(),
    blocks: new Map(flat.nodes.map((n) => [n.id, n])),
    S: new Map(),
    F: new Map(),
    E: [],
    edgeKeys: new Set(),
    diagnostics: [],
    stateInputs: new Map(),
    outputRoots: new Set(),
  };

  buildAliases(ctx);
  buildFlatEdges(ctx);
  buildStateNodes(ctx);
  buildAliasBlocks(ctx);
  buildConstantBlocks(ctx);
  buildBoundaryNodes(ctx);
  buildOperatorNodes(ctx);
  buildTypedBlocks(ctx);

  const E: Edge[] = ctx.E.map((e) => e.edge);
  const stateKeys = new Set(ctx.S.keys());

  // C1/C2：不含 S 的环 == 组合环 == 未经状态元件的反馈环
  const cycles = findCyclesWithoutState(E, stateKeys);
  addDiagnostics(ctx, loopDiagnostics(ctx, cycles));
  // C1 显式口径（算子节点依赖图），只用于补充未被上面的环覆盖的算子环
  const opIds = new Set(
    [...ctx.F.values()]
      .filter((n) => n.kind === 'operator' || n.kind === 'statement')
      .map((n) => n.id),
  );
  const opCycles = findOperatorCycles(E, opIds, stateKeys);
  const covered = new Set(cycles.flatMap((c) => c.vertices));
  const extra = opCycles.filter((c) => !c.vertices.every((v) => covered.has(v)));
  if (extra.length) addDiagnostics(ctx, loopDiagnostics(ctx, extra));

  // 输入阶段已产生的诊断（E_RATE / W_DYNAMIC_FLOW 等）随图保留；警告不阻断
  addDiagnostics(ctx, rateInfo.diagnostics ?? []);
  for (const body of Object.values(bodyIR)) addDiagnostics(ctx, body.warnings ?? []);

  // C3：先做闭包（不依赖分区），再由闭包构造候选离散分区
  const dBase = reverseClosure(discreteRoots(ctx), E, stateKeys);
  const cBase = reverseClosure(continuousRoots(ctx), E, stateKeys);
  const { discrete: dClosure, continuous: cClosure } =
    withObserverClosures(ctx, E, stateKeys, dBase, cBase);
  const c3 = c3Diagnostics(ctx, dClosure);
  addDiagnostics(ctx, c3);

  const discrete = makePartition('discrete', 'discrete', ctx, dClosure, true, c3);
  const continuous = makePartition('continuous', 'continuous', ctx, cClosure, false, []);
  const partitions = [continuous, discrete];

  const graph: Elaborated = {
    S: [...ctx.S.values()].sort((a, b) => a.id.localeCompare(b.id)),
    F: [...ctx.F.values()].sort((a, b) => a.id.localeCompare(b.id)),
    E,
    rateInfo,
    partitions,
    diagnostics: [...ctx.diagnostics],
  };
  return {
    ok: !hasErrors(ctx.diagnostics),
    diagnostics: [...ctx.diagnostics],
    graph,
    partitions,
  };
};

export default buildGraph;

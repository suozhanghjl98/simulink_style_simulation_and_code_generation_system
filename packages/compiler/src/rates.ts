/**
 * T05 采样周期推断与 rateGroups（W1，仅依赖 T00 冻结契约）。
 *
 * 口径（03 号 2.3 / 02 号 1.2.3–1.2.4）：
 *  - `ZOH` / `1/z` 的采样周期取显式 `T_i` 或 `default`；`Compute` 输出周期取各输入周期的 gcd；
 *    编译器常量不携带周期，连续侧信号只经 ZOH 进入离散域。
 *  - 全局最小采样周期 `T_min = k_min*h`（`h` 为仿真步长）；所有显式 `T_i` 必须满足
 *    `T_i = m_i*T_min`（等价于 `k_i = m_i*k_min`，`k_i = T_i/h`），否则报 `E_RATE`。
 *  - `default` 由输入分析周期确定，多输入取 gcd；输入全为编译器常量或连续侧信号时回退 `T_min`。
 *  - 到期判定 `n mod k_i == 0`；离散分区按 `T_i` 分组为 `rateGroups`。
 *
 * 内部一律用整数步数 `k = T/h` 表示离散周期，gcd 与整除校验因此不受浮点误差影响。
 * `options.h` 覆盖 `config.solver.h`：改 `h` 后 `T_min` 不变、`k_min` 重算并重新校验整除性。
 */
import type {
  Diagnostic,
  Edge,
  FlattenedModel,
  FlattenedNode,
  GraphEndpoint,
  InferRatesResult,
  InferRatesStage,
  Period,
  PeriodAssignment,
  RateGroup,
  RateInfo,
} from '@ode/contracts';
// 运行期值导入走相对路径：根 vitest.config.ts 未配置 resolve.alias，Vite 不读 tsconfig.paths。
// 类型导入仍用冻结别名 `@ode/contracts`（import type 被 esbuild 擦除，不参与运行期解析）。
import {
  DIAGNOSTIC_CODES,
  gcd,
  hasErrors,
  isDue,
  makeDiagnostic,
} from '../../contracts/src/index';

export { isDue } from '../../contracts/src/index';

/** 可覆盖步长 / 显式指定全局最小采样周期（供改 h 后重算与下游按契约注入） */
export interface InferRatesOptions {
  h?: number;
  T_min?: number;
}

/** `params` 中可能出现的采样周期参数名（简要方案记作 `ts`；兼容常见别名） */
export const PERIOD_PARAM_KEYS = [
  'ts',
  'Ts',
  'TS',
  'T',
  'sampleTime',
  'samplePeriod',
  'sample_time',
  'period',
] as const;

const STATE_TYPES: ReadonlySet<string> = new Set(['ZOH', 'UnitDelay']);
const ALIAS_TYPES: ReadonlySet<string> = new Set(['Goto', 'From']);
export const CONTINUOUS_PERIOD: Period = 'continuous';
/** 无法从离散模块推导步长时的默认宏步（连续-only 或全部 default） */
export const DEFAULT_SOLVER_H = 0.01;

/** 两个正采样周期的最大公约步长（浮点容差，0.02/0.03 → 0.01） */
export function gcdSampleTimes(a: number, b: number): number {
  let x = Math.max(a, b);
  let y = Math.min(a, b);
  if (!(x > 0) || !(y > 0)) return 0;
  for (let i = 0; i < 100; i += 1) {
    const q = Math.round(x / y);
    const r = Math.abs(x - q * y);
    if (r <= 1e-9 * Math.max(1, x)) return y;
    x = y;
    y = r;
    if (!(y > 0)) return x;
  }
  return y;
}

/**
 * 由离散系统自身的采样周期推导基本步长：
 * ZOH/UnitDelay 的显式数值 ts 取“最大公约步长”（多周期情形即最小公步长）；
 * 没有显式数值周期（连续-only / 全 default）时回退 DEFAULT_SOLVER_H。
 */
export function deriveDiscreteStep(nodes: readonly FlattenedNode[]): number | undefined {
  const periods: number[] = [];
  for (const node of nodes) {
    if (!STATE_TYPES.has(node.type)) continue;
    const spec = readPeriodSpec(node);
    if (spec.kind === 'numeric' && Number.isFinite(spec.value) && spec.value > 0) {
      periods.push(spec.value);
    }
  }
  if (periods.length === 0) return undefined;
  let step = periods[0];
  for (let i = 1; i < periods.length; i += 1) {
    step = gcdSampleTimes(step, periods[i]);
    if (!(step > 0)) return undefined;
  }
  return step;
}

type PeriodValue =
  | { kind: 'discrete'; k: number }
  | { kind: 'continuous' }
  | { kind: 'constant' }
  | { kind: 'unknown' };

type PeriodSpec =
  | { kind: 'numeric'; value: number; key: string }
  | { kind: 'symbolic'; m: number; key: string }
  | { kind: 'steps'; k: number; key: string }
  | { kind: 'default'; key?: string }
  | { kind: 'invalid'; raw: unknown; key: string };

/** 端点规范键：`id` 或 `id:port`，用于信号周期索引与定位 */
export function endpointKey(endpoint: GraphEndpoint | string): string {
  if (typeof endpoint === 'string') return endpoint;
  return endpoint.port === undefined || endpoint.port === ''
    ? endpoint.id
    : `${endpoint.id}:${endpoint.port}`;
}

/** 精确整数倍商；带浮点容差，非整数或非正返回 undefined */
export function divideExact(a: number, b: number): number | undefined {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return undefined;
  const q = a / b;
  const r = Math.round(q);
  const tol = 1e-9 * Math.max(1, Math.abs(q));
  if (r <= 0 || Math.abs(q - r) > tol) return undefined;
  return r;
}

/** `k`（以 h 为单位的步数）→ 契约中的符号周期 `"T_min" | "m*T_min"` */
export function periodLabel(k: number, k_min: number): Period {
  if (k_min > 0 && Number.isInteger(k) && k % k_min === 0) {
    const m = k / k_min;
    return m === 1 ? 'T_min' : `${m}*T_min`;
  }
  return `${k}*h`;
}

/** 解析符号 / 数值周期字符串为步数；`continuous` / `constant` / `default` 返回 undefined */
export function stepsForPeriod(period: Period | undefined, k_min: number): number | undefined {
  if (period === undefined) return undefined;
  const s = String(period).trim();
  if (s === '' || /^(continuous|constant|default)$/i.test(s)) return undefined;
  if (/^T_min$/i.test(s)) return k_min;
  const mul = /^(\d+(?:\.\d+)?)\s*\*?\s*T_min$/i.exec(s);
  if (mul) {
    const m = Number(mul[1]);
    return Number.isInteger(m) && m > 0 ? m * k_min : undefined;
  }
  const steps = /^(\d+(?:\.\d+)?)\s*\*?\s*h$/i.exec(s);
  if (steps) {
    const k = Number(steps[1]);
    return Number.isInteger(k) && k > 0 ? k : undefined;
  }
  const num = Number(s);
  return Number.isFinite(num) && num > 0 && Number.isInteger(num) ? num : undefined;
}

/** 步数数组的 gcd（复用契约冻结的 gcd 纯函数） */
export function gcdSteps(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) acc = gcd(acc, values[i]);
  return acc > 0 ? acc : undefined;
}

/** `n mod k_i == 0` 到期判定；接受 RateGroup 或步数 k */
export function isDueAt(n: number, groupOrK: RateGroup | number): boolean {
  return isDue(n, typeof groupOrK === 'number' ? groupOrK : groupOrK.k);
}

/** 步序号 n 上到期的 rateGroups（顺序与 rateGroups 一致） */
export function dueRateGroups(n: number, rateInfo: RateInfo): RateGroup[] {
  return rateInfo.rateGroups.filter((group) => isDueAt(n, group));
}

function classifyPeriod(raw: unknown, key: string): PeriodSpec {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0
      ? { kind: 'numeric', value: raw, key }
      : { kind: 'invalid', raw, key };
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    // 展平阶段可能把 period 写成 'continuous'/'constant'；等价于未声明离散周期 → 由输入推断
    if (/^(default|continuous|constant)$/i.test(s)) return { kind: 'default', key };
    if (/^T_min$/i.test(s)) return { kind: 'symbolic', m: 1, key };
    const mul = /^(\d+(?:\.\d+)?)\s*\*?\s*T_min$/i.exec(s);
    if (mul) {
      const m = Number(mul[1]);
      return Number.isInteger(m) && m > 0
        ? { kind: 'symbolic', m, key }
        : { kind: 'invalid', raw, key };
    }
    const steps = /^(\d+(?:\.\d+)?)\s*\*?\s*h$/i.exec(s);
    if (steps) {
      const k = Number(steps[1]);
      return Number.isInteger(k) && k > 0 ? { kind: 'steps', k, key } : { kind: 'invalid', raw, key };
    }
    const num = Number(s);
    if (s !== '' && Number.isFinite(num) && num > 0) return { kind: 'numeric', value: num, key };
  }
  return { kind: 'invalid', raw, key };
}

/** 读取节点采样周期声明；未设置视为 `default`（周期可设置，默认由输入推断） */
export function readPeriodSpec(node: FlattenedNode): PeriodSpec {
  const params = node.params ?? {};
  for (const key of PERIOD_PARAM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return classifyPeriod(params[key], key);
    }
  }
  if (node.period !== undefined && node.period !== '') {
    return classifyPeriod(node.period, 'period');
  }
  return { kind: 'default' };
}

function sameValue(a: PeriodValue, b: PeriodValue): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'discrete' && b.kind === 'discrete' ? a.k === b.k : true;
}

/**
 * 采样周期推断主入口。无副作用纯函数：只读取 `FlattenedModel`，返回 `RateInfo` 与 `E_RATE` 诊断。
 * 与冻结签名 `InferRatesStage` 兼容（第二参数可选）。
 */
export function inferRates(
  flattened: FlattenedModel,
  options: InferRatesOptions = {},
): InferRatesResult {
  const diagnostics: Diagnostic[] = [];
  const nodes: FlattenedNode[] = flattened.nodes ?? [];
  const edges: Edge[] = flattened.edges ?? [];
  const solver = flattened.config?.solver;
  const explicitH = options.h ?? solver?.h ?? solver?.step;
  const derivedH = deriveDiscreteStep(nodes);
  const hasDiscreteState = nodes.some((node) => STATE_TYPES.has(node.type));
  // 纯连续且未显式给 h：不存在离散系统，也不产生任何离散步长（tick.h 缺省）。
  if (explicitH === undefined && derivedH === undefined && !hasDiscreteState) {
    const assignments: PeriodAssignment[] = [...nodes]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((node) => ({
        nodeId: node.id,
        period: CONTINUOUS_PERIOD,
        k: 0,
        source: node.type === 'Integrator' ? 'continuous' : 'continuous',
      }));
    const signalPeriods: Record<string, Period> = {};
    for (const node of nodes) {
      signalPeriods[node.id] = CONTINUOUS_PERIOD;
      for (const port of node.outputs ?? []) {
        signalPeriods[endpointKey({ id: node.id, port })] = CONTINUOUS_PERIOD;
      }
    }
    for (const edge of edges) {
      for (const key of [edge.id, edge.signal, endpointKey(edge.from), endpointKey(edge.to)]) {
        if (key) signalPeriods[key] = CONTINUOUS_PERIOD;
      }
    }
    return {
      ok: true,
      diagnostics,
      rateInfo: {
        rateGroups: [],
        assignments,
        signalPeriods,
        diagnostics,
      },
    };
  }
  const h = explicitH !== undefined ? explicitH : (derivedH ?? DEFAULT_SOLVER_H);
  const nodeIndexById = new Map<string, number>();
  const nodeById = new Map<string, FlattenedNode>();
  nodes.forEach((node, i) => {
    nodeById.set(node.id, node);
    nodeIndexById.set(node.id, i);
  });
  const constants = {
    ...(flattened.boundaries?.constants ?? {}),
    ...(flattened.constants ?? {}),
  };
  const inputNames = new Set((flattened.boundaries?.inputs ?? []).map((decl) => decl.name));

  const nodePath = (node: FlattenedNode, key?: string): string => {
    const idx = nodeIndexById.get(node.id) ?? 0;
    return `/semantic/blocks/${idx}/params${key ? `/${key}` : ''}`;
  };
  const report = (
    message: string,
    path: string,
    origin: Diagnostic['origin'],
  ): void => {
    diagnostics.push(makeDiagnostic(DIAGNOSTIC_CODES.E_RATE, message, path, { origin }));
  };

  // 1. 步长 h 与 T_min = k_min*h
  let k_min = 1;
  if (!Number.isFinite(h) || h <= 0) {
    report(
      `仿真步长 h 必须为正有限数（收到 ${String(h)}），无法建立 T_min = k_min*h`,
      '/semantic/config/solver/h',
      {},
    );
  }

  const specs = new Map<string, PeriodSpec>();
  const explicitK = new Map<string, number>();
  const symbolicM = new Map<string, number>();
  const defaultStateIds = new Set<string>();
  const explicitStateIds = new Set<string>();

  let minExplicitK: number | undefined;
  if (Number.isFinite(h) && h > 0) {
    for (const node of nodes) {
      if (!STATE_TYPES.has(node.type)) continue;
      const spec = readPeriodSpec(node);
      specs.set(node.id, spec);
      if (spec.kind === 'numeric') {
        const k = divideExact(spec.value, h);
        if (k === undefined) {
          report(
            `显式采样周期 T_i=${spec.value} 不是步长 h=${h} 的整数倍（T_i/h 必须为整数）`,
            nodePath(node, spec.key),
            { blockId: node.id },
          );
        } else {
          explicitK.set(node.id, k);
          explicitStateIds.add(node.id);
          minExplicitK = minExplicitK === undefined ? k : Math.min(minExplicitK, k);
        }
      } else if (spec.kind === 'steps') {
        explicitK.set(node.id, spec.k);
        explicitStateIds.add(node.id);
        minExplicitK = minExplicitK === undefined ? spec.k : Math.min(minExplicitK, spec.k);
      } else if (spec.kind === 'symbolic') {
        symbolicM.set(node.id, spec.m);
        explicitStateIds.add(node.id);
      } else if (spec.kind === 'invalid') {
        report(
          `采样周期声明 ${String(spec.raw)} 非法：须为正数、'default' 或 'm*T_min'`,
          nodePath(node, spec.key),
          { blockId: node.id },
        );
      } else {
        defaultStateIds.add(node.id);
      }
    }

    if (options.T_min !== undefined) {
      const override = divideExact(options.T_min, h);
      if (override === undefined) {
        report(
          `显式 T_min=${options.T_min} 不是步长 h=${h} 的整数倍（k_min 必须为整数）`,
          '/semantic/config/solver/h',
          {},
        );
      } else {
        k_min = override;
      }
    } else if (minExplicitK !== undefined) {
      k_min = minExplicitK;
    }
  }
  const T_min = k_min * h;

  // 2. 输入边索引：兼容 edge.id / signal / 端点键 / 端口名 等展平实现约定
  const inputEdges = new Map<string, Edge[]>();
  for (const node of nodes) {
    const seen = new Set<number>();
    const found: Edge[] = [];
    const tokens = new Set<string>([
      node.id,
      ...(node.inputs ?? []).map((t) => String(t)),
      ...(node.inputs ?? []).map((t) => `${node.id}:${t}`),
    ]);
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i];
      const toKey = endpointKey(edge.to);
      const isToNode = edge.to.id === node.id || toKey.startsWith(`${node.id}:`);
      const viaToken =
        tokens.has(edge.id) ||
        (edge.signal !== undefined && tokens.has(edge.signal)) ||
        tokens.has(toKey) ||
        tokens.has(endpointKey(edge.from)) ||
        tokens.has(edge.from.id);
      if ((isToNode || viaToken) && !seen.has(i)) {
        seen.add(i);
        found.push(edge);
      }
    }
    inputEdges.set(node.id, found);
  }

  const isConstantSource = (edge: Edge): boolean => {
    const id = edge.from.id;
    const key = endpointKey(edge.from);
    return (
      Object.prototype.hasOwnProperty.call(constants, id) ||
      Object.prototype.hasOwnProperty.call(constants, key) ||
      Object.prototype.hasOwnProperty.call(constants, edge.from.port ?? '') ||
      id.startsWith('const.') ||
      (edge.from.port ?? '').startsWith('const.')
    );
  };

  const values = new Map<string, PeriodValue>();
  for (const node of nodes) {
    let initial: PeriodValue = { kind: 'unknown' };
    if (node.type === 'Integrator') initial = { kind: 'continuous' };
    else if (STATE_TYPES.has(node.type) && explicitK.has(node.id)) {
      initial = { kind: 'discrete', k: explicitK.get(node.id)! };
    } else if (STATE_TYPES.has(node.type) && symbolicM.has(node.id)) {
      initial = { kind: 'discrete', k: symbolicM.get(node.id)! * k_min };
    }
    values.set(node.id, initial);
  }

  const producerValue = (edge: Edge): PeriodValue => {
    const producer = nodeById.get(edge.from.id);
    if (producer) return values.get(producer.id) ?? { kind: 'unknown' };
    if (isConstantSource(edge)) return { kind: 'constant' };
    if (inputNames.has(edge.from.id) || inputNames.has(endpointKey(edge.from))) {
      return { kind: 'continuous' };
    }
    const hint = stepsForPeriod(edge.period, k_min);
    return hint === undefined ? { kind: 'continuous' } : { kind: 'discrete', k: hint };
  };

  // 3. 定点迭代：default 推断 + Compute/alias 的 gcd 传播
  // anchoredDefaults：无离散输入、已回退到 T_min 的 default 状态元件，不再被后续迭代改写
  const anchoredDefaults = new Set<string>();
  const settle = (): void => {
    const maxIterations = nodes.length * 2 + edges.length + 4;
    for (let iter = 0; iter < maxIterations; iter += 1) {
      let changed = false;
      for (const node of nodes) {
        if (node.type === 'Integrator' || explicitStateIds.has(node.id) || anchoredDefaults.has(node.id)) {
          continue;
        }
        const current = values.get(node.id) ?? { kind: 'unknown' };
        const inputs = (inputEdges.get(node.id) ?? []).map(producerValue);
        const discrete = inputs
          .filter((v): v is { kind: 'discrete'; k: number } => v.kind === 'discrete')
          .map((v) => v.k);
        const g = gcdSteps(discrete);
        let next: PeriodValue;
        if (g !== undefined) next = { kind: 'discrete', k: g };
        else if (inputs.some((v) => v.kind === 'unknown')) next = { kind: 'unknown' };
        else next = { kind: 'continuous' };
        if (defaultStateIds.has(node.id) && next.kind !== 'discrete') {
          next = { kind: 'unknown' }; // 状态元件必须落在离散域，未收敛时留待回退 T_min
        }
        if (!sameValue(current, next)) {
          values.set(node.id, next);
          changed = true;
        }
      }
      if (!changed) break;
    }
  };

  settle();
  // 无离散输入的 default（含纯 default 反馈环）回退 T_min，再传播一次
  for (const id of defaultStateIds) {
    if ((values.get(id) ?? { kind: 'unknown' }).kind !== 'discrete') {
      values.set(id, { kind: 'discrete', k: k_min });
      anchoredDefaults.add(id);
    }
  }
  settle();
  for (const node of nodes) {
    if ((values.get(node.id) ?? { kind: 'unknown' }).kind === 'unknown') {
      values.set(node.id, { kind: 'continuous' });
    }
  }

  // 4. T_i = m_i*T_min 整除校验（显式与 gcd 传播结果一并校验）
  for (const node of nodes) {
    if (!STATE_TYPES.has(node.type)) continue;
    const k = explicitK.get(node.id);
    if (k === undefined || k_min <= 0) continue;
    const m = divideExact(k, k_min);
    if (m === undefined) {
      report(
        `显式采样周期 T_i=${k}*h 不是 T_min=${k_min}*h 的整数倍（要求 T_i = m_i*T_min）`,
        nodePath(node, (specs.get(node.id) as { key?: string } | undefined)?.key),
        { blockId: node.id },
      );
    }
  }
  for (const node of nodes) {
    const value = values.get(node.id);
    if (!value || value.kind !== 'discrete' || explicitStateIds.has(node.id)) continue;
    if (k_min > 0 && divideExact(value.k, k_min) === undefined) {
      report(
        `推断周期 ${value.k}*h 不是 T_min=${k_min}*h 的整数倍（gcd 传播后仍须对齐）`,
        nodePath(node),
        { blockId: node.id },
      );
    }
  }

  // 5. signalPeriods / assignments / rateGroups
  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const signalPeriods: Record<string, Period> = {};
  // 节点输出端口也登记周期，便于下游按端点键查询未被连线消费的信号
  for (const node of sortedNodes) {
    const value = values.get(node.id) ?? { kind: 'continuous' as const };
    const period: Period = value.kind === 'discrete' ? periodLabel(value.k, k_min) : CONTINUOUS_PERIOD;
    signalPeriods[node.id] = period; // 下游 periodFor(ctx,[node.id]) 的兼容键
    for (const port of node.outputs ?? []) {
      signalPeriods[endpointKey({ id: node.id, port })] = period;
    }
  }
  for (const edge of edges) {
    const value = producerValue(edge);
    const period: Period = value.kind === 'discrete' ? periodLabel(value.k, k_min) : CONTINUOUS_PERIOD;
    const keys = [edge.id, edge.signal, endpointKey(edge.from), endpointKey(edge.to)].filter(
      (k): k is string => typeof k === 'string' && k !== '',
    );
    for (const key of keys) signalPeriods[key] = period;
  }

  const assignments: PeriodAssignment[] = sortedNodes.map((node) => {
    const value = values.get(node.id) ?? { kind: 'continuous' as const };
    const spec = specs.get(node.id);
    let source: PeriodAssignment['source'] = 'continuous';
    if (value.kind === 'discrete') {
      if (explicitStateIds.has(node.id)) source = 'explicit';
      else if (defaultStateIds.has(node.id)) source = 'default';
      else source = 'gcd';
    } else if (spec?.kind === 'default' && STATE_TYPES.has(node.type)) source = 'default';
    // 编译器常量是边界元素而非节点，故 assignments 中不会出现 source='constant'
    const k = value.kind === 'discrete' ? value.k : 0;
    const m = k > 0 && k_min > 0 ? divideExact(k, k_min) : undefined;
    const assignment: PeriodAssignment = {
      nodeId: node.id,
      period: value.kind === 'discrete' ? periodLabel(k, k_min) : CONTINUOUS_PERIOD,
      k,
      source,
    };
    if (m !== undefined) assignment.m = m;
    return assignment;
  });

  const groupKs = new Set<number>([k_min]);
  for (const assignment of assignments) if (assignment.k > 0) groupKs.add(assignment.k);
  const rateGroups: RateGroup[] = [...groupKs]
    .sort((a, b) => a - b)
    .map((k) => {
      const m = k_min > 0 ? divideExact(k, k_min) : undefined;
      const group: RateGroup = {
        period: periodLabel(k, k_min),
        k,
        tasks: assignments.filter((a) => a.k === k).map((a) => a.nodeId),
      };
      if (m !== undefined) group.m = m;
      return group;
    });

  const rateInfo: RateInfo = {
    h,
    T_min,
    k_min,
    rateGroups,
    assignments,
    signalPeriods,
    diagnostics,
  };
  return { ok: !hasErrors(diagnostics), diagnostics, rateInfo };
}

/** 冻结签名适配检查（编译期）：options 为可选第二参数，不影响 InferRatesStage 赋值兼容 */
export const inferRatesStage: InferRatesStage = inferRates;

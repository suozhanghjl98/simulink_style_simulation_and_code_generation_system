/**
 * T15：逐位比对与首个不一致定位。
 *
 * IEEE-754 binary64 位模式比较（含 -0 与 NaN 的位级差异）；
 * 首个不一致返回 seq / 槽位 / 信号名三要素，供 formatMismatch 打印定位信息。
 */
import type { ComparisonResult, ExecutionTrace, Mismatch, TraceStep } from './types';

const bitsBuffer = new DataView(new ArrayBuffer(8));

/** IEEE-754 binary64 位模式（16 位十六进制，大写补零） */
export function bitsOf(value: number): string {
  bitsBuffer.setFloat64(0, value, false);
  const hi = bitsBuffer.getUint32(0, false).toString(16).padStart(8, '0');
  const lo = bitsBuffer.getUint32(4, false).toString(16).padStart(8, '0');
  return `0x${(hi + lo).toUpperCase()}`;
}

/** 严格逐位相等（位模式相同；NaN 也按位模式区分） */
export function bitwiseEqual(a: number, b: number): boolean {
  return bitsOf(a) === bitsOf(b);
}

function mismatch(
  seq: number,
  category: Mismatch['category'],
  signal: string,
  left: number,
  right: number,
  slot?: number,
): Mismatch {
  return {
    seq,
    ...(slot !== undefined ? { slot } : {}),
    signal,
    category,
    interpreterValue: left,
    generatedValue: right,
    interpreterBits: bitsOf(left),
    generatedBits: bitsOf(right),
    message: `seq=${seq} slot=${slot === undefined ? '-' : slot} signal=${signal} ` +
      `category=${category} interpreter=${left} (${bitsOf(left)}) ` +
      `generated=${right} (${bitsOf(right)})`,
  };
}

/** 单步内比对输出、状态与槽位；返回首个不一致（无则 undefined） */
export function compareStep(left: TraceStep, right: TraceStep): Mismatch | undefined {
  const outputNames = [...new Set([...Object.keys(left.outputs), ...Object.keys(right.outputs)])].sort();
  for (const name of outputNames) {
    const a = left.outputs[name] ?? 0;
    const b = right.outputs[name] ?? 0;
    if (!bitwiseEqual(a, b)) return mismatch(left.seq, 'output', name, a, b);
  }
  for (let i = 0; i < Math.max(left.x_d.length, right.x_d.length); i += 1) {
    const a = left.x_d[i] ?? 0;
    const b = right.x_d[i] ?? 0;
    if (!bitwiseEqual(a, b)) return mismatch(left.seq, 'state', `x_d[${i}]`, a, b, i);
  }
  for (let i = 0; i < Math.max(left.zoh.length, right.zoh.length); i += 1) {
    const a = left.zoh[i] ?? 0;
    const b = right.zoh[i] ?? 0;
    if (!bitwiseEqual(a, b)) return mismatch(left.seq, 'state', `zoh[${i}]`, a, b, i);
  }
  // 槽位向量只有解释执行两侧都记录时才比对（编译驱动器不导出 v[]）
  if (left.slots !== undefined && right.slots !== undefined) {
    const leftSlots = left.slots;
    const rightSlots = right.slots;
    for (let i = 0; i < Math.max(leftSlots.length, rightSlots.length); i += 1) {
      const a = leftSlots[i] ?? 0;
      const b = rightSlots[i] ?? 0;
      if (!bitwiseEqual(a, b)) return mismatch(left.seq, 'slots', `v[${i}]`, a, b, i);
    }
  }
  return undefined;
}

function countValues(step: TraceStep): number {
  return Object.keys(step.outputs).length + step.x_d.length + step.zoh.length +
    (step.slots?.length ?? 0);
}

/** 逐 seq 比对两条轨迹，首个不一致即返回（可定位信息齐全） */
export function compareTraces(
  interpreter: ExecutionTrace,
  generated: ExecutionTrace,
): ComparisonResult {
  let comparedValues = 0;
  const steps = Math.min(interpreter.steps.length, generated.steps.length);
  for (let seq = 0; seq < steps; seq += 1) {
    const left = interpreter.steps[seq];
    const right = generated.steps[seq];
    const found = compareStep(left, right);
    if (found) {
      return {
        equal: false,
        comparedSteps: seq,
        comparedValues: comparedValues + countValues(left),
        firstMismatch: found,
      };
    }
    comparedValues += countValues(left);
  }
  const lengthMismatch = interpreter.steps.length !== generated.steps.length
    ? mismatch(
      steps, 'output', 'step-count',
      interpreter.steps.length, generated.steps.length,
    )
    : undefined;
  return {
    equal: lengthMismatch === undefined,
    comparedSteps: steps,
    comparedValues,
    ...(lengthMismatch ? { firstMismatch: lengthMismatch } : {}),
  };
}

/** 首个不一致的可读定位信息（比对失败时打印） */
export function formatMismatch(result: ComparisonResult): string {
  if (result.equal) return `逐位一致：${result.comparedSteps} 步 / ${result.comparedValues} 个值`;
  const found = result.firstMismatch;
  if (!found) return '比对失败但缺少定位信息';
  return [
    'T15 等价性比对失败（首个不一致）:',
    `  seq    : ${found.seq}`,
    `  slot   : ${found.slot === undefined ? '-' : found.slot}`,
    `  signal : ${found.signal}`,
    `  category: ${found.category}`,
    `  interpreter: ${found.interpreterValue} (${found.interpreterBits})`,
    `  generated-c: ${found.generatedValue} (${found.generatedBits})`,
  ].join('\n');
}

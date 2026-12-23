/**
 * 零点（过零）检测算法自测：插值时刻、精确零点、平台零、死区/回差、去抖、
 * 非有限值、重复/回退时间、流式与批量一致、二分定位与 sign 非连续信号配合。
 */
import { describe, expect, it } from 'vitest';
import {
  ZeroCrossingDetector,
  analyzeZeroCrossings,
  bisectZero,
  createBisectionLocator,
  createZeroCrossingDetector,
  detectZeroCrossings,
  detectZeroCrossingsSamples,
  estimateZeroTime,
} from './zeroCrossing';

const sign = (x: number): number => (x < 0 ? -1 : x > 0 ? 1 : 0);

describe('相邻异号与线性插值', () => {
  it('由正到负：falling，过零时刻按端点线性插值', () => {
    const events = detectZeroCrossings([0, 1, 2, 3], [1, 1, -1, -1]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      index: 0,
      direction: 'falling',
      t0: 1,
      t1: 2,
      tZero: 1.5,
      y0: 1,
      y1: -1,
      fromSign: 1,
      toSign: -1,
      method: 'linear',
    });
  });

  it('由负到正：rising，非等间隔时间同样按区间插值', () => {
    const events = detectZeroCrossings([0, 0.5, 2.5], [-2, 2, 2]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      direction: 'rising',
      t0: 0,
      t1: 0.5,
      tZero: 0.25,
      y0: -2,
      y1: 2,
      fromSign: -1,
      toSign: 1,
      method: 'linear',
    });
  });

  it('多次交替穿越：方向交替、事件序号递增', () => {
    const events = detectZeroCrossings([0, 1, 2, 3, 4, 5], [-1, 1, 2, -1, -2, 3]);
    expect(events.map((e) => e.direction)).toEqual(['rising', 'falling', 'rising']);
    expect(events.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(events.map((e) => e.tZero)).toEqual([0.5, 2 + 2 / 3, 4 + 2 / 5]);
  });

  it('estimateZeroTime：端点为零直接返回端点，退化区间返回中点', () => {
    expect(estimateZeroTime(2, 0, 3, 5)).toBe(2);
    expect(estimateZeroTime(2, -5, 3, 0)).toBe(3);
    expect(estimateZeroTime(2, 1, 3, 1)).toBe(2.5);
    expect(estimateZeroTime(0, -3, 3, 3)).toBe(1.5);
  });
});

describe('精确零点与平台零', () => {
  it('采样恰好为 0：取该时刻为 tZero，method=exact', () => {
    const events = detectZeroCrossings([0, 1, 2], [-1, 0, 1]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      direction: 'rising',
      t0: 0,
      t1: 2,
      tZero: 1,
      y0: -1,
      y1: 1,
      method: 'exact',
    });
  });

  it('连续多个 0：只产生一次事件，tZero 取首个 0 采样时刻', () => {
    const result = analyzeZeroCrossings([0, 1, 2, 3, 4, 5], [-1, 0, 0, 0, 0, 1]);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      direction: 'rising',
      t0: 0,
      t1: 5,
      tZero: 1,
      method: 'exact',
    });
    expect(result.stats.zeroSamples).toBe(4);
  });

  it('触零后回到同侧不产生事件；开头/结尾的 0 不产生事件', () => {
    expect(detectZeroCrossings([0, 1, 2], [1, 0, 1])).toEqual([]);
    expect(detectZeroCrossings([0, 1, 2], [-1, 0, -1])).toEqual([]);
    expect(detectZeroCrossings([0, 1, 2], [0, 0, 0])).toEqual([]);
    expect(detectZeroCrossings([0, 1, 2, 3], [0, 0, 1, -1])).toHaveLength(1);
    expect(detectZeroCrossings([0, 1, 2, 3], [1, -1, 0, 0])[0]).toMatchObject({
      direction: 'falling',
      tZero: 0.5,
    });
  });

  it('触零后继续同侧穿越：以触零前的最后非零采样为左端点', () => {
    const events = detectZeroCrossings([0, 1, 2, 3, 4], [-1, -1, 0, 1, 1]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t0: 1, t1: 3, tZero: 2, y0: -1, y1: 1, method: 'exact' });
  });
});

describe('死区 / 回差与去抖', () => {
  it('threshold 死区抑制零点附近的毛刺，只在真正越界时触发', () => {
    const events = detectZeroCrossings(
      [0, 1, 2, 3, 4, 5],
      [-1, 0.05, -0.05, 0.08, -1, 1],
      { threshold: 0.1 },
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      direction: 'rising',
      t0: 4,
      t1: 5,
      tZero: 4.5,
      y0: -1,
      y1: 1,
      method: 'linear',
    });
  });

  it('死区内没有精确 0 时不按 exact 处理，仍按端点插值', () => {
    const events = detectZeroCrossings([0, 1, 2, 3], [-1, -0.02, 0.02, 1], { threshold: 0.05 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ t0: 0, t1: 3, tZero: 1.5, method: 'linear' });
  });

  it('hysteresis 与 threshold 同口径，同时给出取较大值', () => {
    const y = [-1, 0.15, -0.15, 1];
    const t = [0, 1, 2, 3];
    expect(detectZeroCrossings(t, y, { hysteresis: 0.2 })).toHaveLength(1);
    expect(detectZeroCrossings(t, y, { threshold: 0.1, hysteresis: 0.2 })[0]).toMatchObject({
      t0: 0,
      t1: 3,
    });
    // 0.15 超过 0.1 死区，因此 -1 -> 0.15、0.15 -> -0.15、-0.15 -> 1 都构成真实穿越
    expect(detectZeroCrossings(t, y, { threshold: 0.1, hysteresis: 0.05 })).toHaveLength(3);
  });

  it('minInterval 去抖：过密事件被抑制，状态仍切换不重复触发', () => {
    const t = [0, 1, 2, 3, 4];
    const y = [-1, 1, -1, 1, -1];
    const all = detectZeroCrossings(t, y);
    expect(all).toHaveLength(4);
    const result = analyzeZeroCrossings(t, y, { minInterval: 1.5 });
    // 0.5 触发；1.5 与 0.5 相距 1.0 < 1.5 抑制；2.5 与 0.5 相距 2.0 触发；3.5 抑制
    expect(result.events.map((e) => e.tZero)).toEqual([0.5, 2.5]);
    expect(result.events.map((e) => e.index)).toEqual([0, 1]);
    expect(result.stats.suppressed).toBe(2);
    expect(result.stats.events).toBe(2);
  });

  it('minInterval 边界：恰好等于间隔时保留事件', () => {
    const events = detectZeroCrossings([0, 1, 2, 3, 4], [-1, 1, -1, 1, -1], { minInterval: 1 });
    expect(events.map((e) => e.tZero)).toEqual([0.5, 1.5, 2.5, 3.5]);
  });
});

describe('非有限值与时间戳稳健性', () => {
  it('默认忽略 NaN / Infinity 的 y 与 t，并保持跨缺失样本的穿越检测', () => {
    const result = analyzeZeroCrossings(
      [0, 1, 2, 3, 4, 5],
      [-1, NaN, Infinity, -Infinity, 1, 2],
    );
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ t0: 0, t1: 4, tZero: 2, y0: -1, y1: 1 });
    expect(result.stats.skippedNonFinite).toBe(3);
    expect(result.stats.acceptedSamples).toBe(3);

    const badT = analyzeZeroCrossings([0, NaN, 1, Infinity, 2], [-1, -1, -1, -1, 1]);
    expect(badT.events).toHaveLength(1);
    expect(badT.events[0]).toMatchObject({ t0: 1, t1: 2, tZero: 1.5 });
    expect(badT.stats.skippedNonFinite).toBe(2);
  });

  it("nonFinite: 'error' 时拒绝非有限样本", () => {
    const detector = new ZeroCrossingDetector({ nonFinite: 'error' });
    expect(() => detector.push(0, NaN)).toThrow(RangeError);
    expect(() => detector.push(Infinity, 1)).toThrow(RangeError);
    expect(() => detector.push(0, 1)).not.toThrow();
  });

  it('重复 / 回退时间戳被忽略，不产生虚假过零', () => {
    const result = analyzeZeroCrossings(
      [0, 1, 1, 2, 0.5, 3],
      [-1, -1, 1, -1, 1, -1],
    );
    expect(result.events).toEqual([]);
    expect(result.stats.skippedOutOfOrder).toBe(2);
    expect(result.stats.acceptedSamples).toBe(4);
  });

  it('重复时间上的相反符号不触发事件', () => {
    const events = detectZeroCrossings([0, 1, 1], [-1, -1, 1]);
    expect(events).toEqual([]);
  });

  it('长度不一致或非法选项抛 RangeError', () => {
    expect(() => detectZeroCrossings([0, 1], [1])).toThrow(RangeError);
    expect(() => new ZeroCrossingDetector({ threshold: -1 })).toThrow(RangeError);
    expect(() => new ZeroCrossingDetector({ minInterval: Infinity })).toThrow(RangeError);
    expect(() => new ZeroCrossingDetector({ hysteresis: NaN })).toThrow(RangeError);
  });
});

describe('流式与批量一致', () => {
  it('逐点 push 与 detectZeroCrossings / analyzeZeroCrossings 逐字段一致', () => {
    const t = Array.from({ length: 200 }, (_, i) => i * 0.05);
    const y = t.map((x) => Math.sin(1.7 * x) + 0.3 * Math.cos(0.4 * x));
    const options = { threshold: 0.02, minInterval: 0.2 };
    const detector = createZeroCrossingDetector(options);
    const streamed = [];
    for (let i = 0; i < t.length; i += 1) {
      const event = detector.push(t[i] as number, y[i] as number);
      if (event) streamed.push(event);
    }
    const batch = analyzeZeroCrossings(t, y, options);
    expect(streamed).toEqual(batch.events);
    expect(batch.events).toEqual(detectZeroCrossings(t, y, options));
    expect(detector.stats()).toEqual(batch.stats);
    expect(batch.events.length).toBeGreaterThan(3);
    for (const event of batch.events) {
      expect(event.tZero).toBeGreaterThanOrEqual(event.t0);
      expect(event.tZero).toBeLessThanOrEqual(event.t1);
      expect(event.fromSign).toBe(-event.toSign);
    }
  });

  it('pushMany 只返回本次新增事件；reset 后重新开始', () => {
    const detector = new ZeroCrossingDetector();
    expect(detector.pushMany([0, 1], [-1, 1])).toHaveLength(1);
    expect(detector.pushMany([2, 3], [1, -1])).toHaveLength(1);
    expect(detector.events).toHaveLength(2);
    expect(detector.stats()).toMatchObject({ samples: 4, events: 2, lastSign: -1, lastTime: 3 });
    detector.reset();
    expect(detector.events).toEqual([]);
    expect(detector.stats()).toMatchObject({
      samples: 0,
      events: 0,
      lastSign: 0,
      lastTime: undefined,
      suppressed: 0,
    });
    expect(detector.push(0, 1)).toBeNull();
    expect(detector.stats().lastSign).toBe(1);
  });

  it('样本序列重载 detectZeroCrossingsSamples 与批量一致', () => {
    const samples = [
      { t: 0, y: -1 },
      { t: 1, y: 0 },
      { t: 2, y: 1 },
      { t: 3, y: 0 },
      { t: 4, y: -1 },
    ];
    const events = detectZeroCrossingsSamples(samples);
    expect(events.map((e) => [e.direction, e.tZero, e.method])).toEqual([
      ['rising', 1, 'exact'],
      ['falling', 3, 'exact'],
    ]);
  });
});

describe('二分定位与 sign 非连续信号', () => {
  it('bisectZero：连续函数求根、端点为零、同号与非法区间', () => {
    const root = bisectZero((t) => t - 1, 0, 3);
    expect(root).not.toBeNull();
    expect(root!.t).toBeCloseTo(1, 12);
    expect(root!.iterations).toBeGreaterThan(0);
    expect(bisectZero((t) => t, 0, 2)).toMatchObject({ t: 0, iterations: 0, value: 0 });
    expect(bisectZero((t) => t - 2, 0, 2)).toMatchObject({ t: 2, iterations: 0, value: 0 });
    expect(bisectZero((t) => t * t + 1, 0, 2)).toBeNull();
    expect(bisectZero((t) => t, 2, 2)).toBeNull();
    expect(bisectZero((t) => t, 3, 1)).toBeNull();
    expect(bisectZero(() => NaN, 0, 1)).toBeNull();
  });

  it('bisectZero 对不可插值的 sign 跳变仍收敛到跳变点', () => {
    const jump = 2.3;
    const root = bisectZero((t) => sign(t - jump), 0, 4, { maxIterations: 80 });
    expect(root).not.toBeNull();
    expect(root!.t).toBeCloseTo(jump, 12);
  });

  it('rootLocator 命中时 method=bisection；返回 null 时回退线性插值', () => {
    const jump = 2.3;
    const located = detectZeroCrossings(
      [0, 1, 2, 3, 4],
      [-1, -1, -1, 1, 1],
      { rootLocator: createBisectionLocator((t) => sign(t - jump)) },
    );
    expect(located).toHaveLength(1);
    expect(located[0]).toMatchObject({ direction: 'rising', t0: 2, t1: 3, method: 'bisection' });
    expect(located[0].tZero).toBeCloseTo(jump, 10);

    const fallback = detectZeroCrossings(
      [0, 1, 2, 3],
      [-1, -1, 1, 1],
      { rootLocator: () => null },
    );
    expect(fallback[0]).toMatchObject({ tZero: 1.5, method: 'linear' });

    const outOfRange = detectZeroCrossings(
      [0, 1, 2, 3],
      [-1, -1, 1, 1],
      { rootLocator: () => 99 },
    );
    expect(outOfRange[0]).toMatchObject({ tZero: 1.5, method: 'linear' });
  });

  it('与 sign 非连续信号配合：精确零与平台零都能被检测', () => {
    const t = [0, 1, 2, 3, 4, 5, 6];
    const y = [1, 1, 0, -1, -1, 0, 1].map(sign);
    const events = detectZeroCrossings(t, y);
    expect(events.map((e) => [e.direction, e.tZero, e.t0, e.t1, e.method])).toEqual([
      ['falling', 2, 1, 3, 'exact'],
      ['rising', 5, 4, 6, 'exact'],
    ]);
  });

  it('与 sign(sin(t)) 方波配合：两个半周期各产生一次方向相反的过零', () => {
    const h = 0.01;
    const t: number[] = [];
    const y: number[] = [];
    for (let i = 0; i <= 700; i += 1) {
      const x = i * h;
      t.push(x);
      y.push(sign(Math.sin(x)));
    }
    const events = detectZeroCrossings(t, y);
    expect(events.map((e) => e.direction)).toEqual(['falling', 'rising']);
    expect(events[0]!.tZero).toBeCloseTo(Math.PI, 2);
    expect(events[1]!.tZero).toBeCloseTo(2 * Math.PI, 2);
  });
});

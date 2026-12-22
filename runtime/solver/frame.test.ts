/**
 * T12 帧缓冲与 min/max 降采样单测。
 * 只读冻结契约（createValidator('Frame') / Frame 类型）+ 构造的探针数据，
 * 不 import 同波次其他任务卡实现。
 */
import { describe, expect, it } from 'vitest';
import { createValidator, type Frame, type FrameSignal } from '@ode/contracts';
import {
  createFrameBuffer,
  FrameBuffer,
  frameColumnCount,
  DEFAULT_MAX_POINTS,
  DEFAULT_MAX_SIGNALS,
  DEFAULT_PIXEL_WIDTH,
} from './frame';

const validateFrame = createValidator('Frame');

function feed(
  buffer: FrameBuffer,
  n: number,
  value: (t: number, k: number) => number | number[],
  t0 = 0,
  h = 1e-3,
  signalCount = 1,
): void {
  const vector = new Float64Array(signalCount);
  for (let k = 0; k < n; k++) {
    const t = t0 + k * h;
    const raw = value(t, k);
    if (typeof raw === 'number') vector[0] = raw;
    else for (let s = 0; s < signalCount; s++) vector[s] = raw[s] ?? 0;
    buffer.push(t, vector);
  }
}

function maxOf(signal: FrameSignal): number {
  return Math.max(...(signal.max ?? signal.v ?? []));
}
function minOf(signal: FrameSignal): number {
  return Math.min(...(signal.min ?? signal.v ?? []));
}

describe('Frame 字段契约 / createValidator(Frame)', () => {
  it('emit 产出的帧通过 Schema 校验，字段与列长度满足契约', () => {
    const buffer = createFrameBuffer({
      signals: [{ id: 'x0', name: '位移', unit: 'm' }],
      pixelWidth: 16,
      maxPoints: 64,
    });
    feed(buffer, 1000, (t) => Math.sin(2 * Math.PI * t));
    const frame = buffer.emit('running');

    expect(validateFrame(frame).valid).toBe(true);
    expect(frame.kind).toBe('frame');
    expect(frame.seq).toBe(0);
    expect(frame.state).toBe('running');
    expect(frame.t0).toBe(0);
    expect(frame.t1).toBeCloseTo(999e-3, 12);
    expect(frame.window).toEqual({ maxSignals: DEFAULT_MAX_SIGNALS, maxPoints: 64 });
    expect(frame.signals).toHaveLength(1);
    const s = frame.signals[0];
    expect(s.id).toBe('x0');
    expect(s.name).toBe('位移');
    expect(s.unit).toBe('m');
    expect(s.v).toBeUndefined();
    expect(s.min).toBeDefined();
    expect(s.max).toBeDefined();
    expect(s.t?.length).toBeLessThanOrEqual(16);
    expect(s.min?.length).toBe(s.t?.length);
    expect(s.max?.length).toBe(s.t?.length);
    const t = s.t ?? [];
    for (let i = 0; i < t.length; i++) {
      expect(s.min?.[i]).toBeLessThanOrEqual(s.max?.[i] as number);
      if (i > 0) expect(t[i]).toBeGreaterThan(t[i - 1]);
    }
    expect(frameColumnCount(frame)).toBe(t.length);
  });

  it('缺字段与非法 signal 组合被 Schema 明确拒绝', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth: 8 });
    feed(buffer, 10, () => 1);
    const frame = buffer.emit();
    const missingState = { ...frame } as Record<string, unknown>;
    delete missingState.state;
    const r1 = validateFrame(missingState);
    expect(r1.valid).toBe(false);
    expect(r1.errors.some((e) => e.path === '/state')).toBe(true);

    const badSignal = { ...frame, signals: [{ id: 'x0', t: [0, 1] }] };
    const r2 = validateFrame(badSignal);
    expect(r2.valid).toBe(false);
    expect(r2.errors.some((e) => e.keyword === 'anyOf')).toBe(true);

    expect(validateFrame({ ...frame, kind: 'cmd' }).valid).toBe(false);
    expect(validateFrame({ ...frame, seq: 1.5 }).valid).toBe(false);
  });

  it('默认值与构造参数非法时报错', () => {
    const buffer = createFrameBuffer({ signals: [] });
    expect(buffer.stats().pixelWidth).toBe(DEFAULT_PIXEL_WIDTH);
    expect(buffer.stats().maxPoints).toBe(DEFAULT_MAX_POINTS);
    expect(buffer.stats().maxSignals).toBe(DEFAULT_MAX_SIGNALS);
    expect(() => createFrameBuffer({ signals: [], pixelWidth: 0 })).toThrow(RangeError);
    expect(() => createFrameBuffer({ signals: [], maxPoints: -1 })).toThrow(RangeError);
    expect(() => createFrameBuffer({ signals: [], startSeq: -1 })).toThrow(RangeError);
    // @ts-expect-error 故意传非法 mode
    expect(() => createFrameBuffer({ signals: [], mode: 'bogus' })).toThrow(RangeError);
    expect(() => buffer.push(Number.NaN, [0])).toThrow(RangeError);
  });
});

describe('min/max 包络保留尖峰', () => {
  it('远多于像素列数的样本中，单次正负尖峰均被包络保留', () => {
    const pixelWidth = 8;
    const spike = 1e6;
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth });
    const n = 5000;
    const h = 1e-4;
    feed(
      buffer,
      n,
      (_t, k) => (k === 1234 ? spike : k === 4321 ? -spike : Math.sin(k * 0.01)),
      0,
      h,
    );
    const frame = buffer.emit();
    const s = frame.signals[0];
    expect(validateFrame(frame).valid).toBe(true);
    expect(s.t?.length).toBeLessThanOrEqual(pixelWidth);
    expect(maxOf(s)).toBe(spike);
    expect(minOf(s)).toBe(-spike);
    // 包络覆盖全部样本：各桶极值不能越过全局极值，且 t 覆盖整帧时间范围。
    expect(frame.t0).toBe(0);
    expect(frame.t1).toBeCloseTo((n - 1) * h, 12);
    expect(buffer.stats().compactions).toBeGreaterThan(0);
    expect(buffer.stats().peakColumns).toBeLessThanOrEqual(pixelWidth);
  });

  it('每列 min<=max，包络列在反复合桶后仍单调覆盖时间区间', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'a' }, { id: 'b' }], pixelWidth: 16 });
    const vector = new Float64Array(2);
    for (let k = 0; k < 100_000; k++) {
      vector[0] = k % 2 === 0 ? k : -k;
      vector[1] = Math.sin(k);
      buffer.push(k * 1e-6, vector);
    }
    const frame = buffer.emit();
    expect(validateFrame(frame).valid).toBe(true);
    expect(frameColumnCount(frame)).toBeLessThanOrEqual(16);
    for (const s of frame.signals) {
      expect(s.t?.length).toBe(s.min?.length);
      expect(s.t?.length).toBe(s.max?.length);
      for (let i = 0; i < (s.t?.length ?? 0); i++) {
        expect(s.min?.[i]).toBeLessThanOrEqual(s.max?.[i] as number);
      }
    }
    expect(maxOf(frame.signals[0])).toBe(99_998);
    expect(minOf(frame.signals[0])).toBe(-99_999);
  });

  it('sample 模式生成等间隔抽样列并通过 Schema 的 v 分支', () => {
    const buffer = createFrameBuffer({
      signals: [{ id: 'x0' }],
      pixelWidth: 8,
      mode: 'sample',
    });
    const n = 2000;
    feed(buffer, n, (_t, k) => k);
    const frame = buffer.emit();
    const s = frame.signals[0];
    expect(validateFrame(frame).valid).toBe(true);
    expect(s.v).toBeDefined();
    expect(s.min).toBeUndefined();
    expect(s.max).toBeUndefined();
    expect(s.v?.length).toBeLessThanOrEqual(8);
    expect(s.v?.length).toBe(s.t?.length);
    expect(s.v?.[0]).toBe(0);
    for (let i = 1; i < (s.v?.length ?? 0); i++) {
      expect((s.v as number[])[i]).toBeGreaterThan((s.v as number[])[i - 1]);
    }
  });
});

describe('传输量与步长解耦', () => {
  it('步长减半（样本数加倍）时每帧列数与传输字节数保持有界', () => {
    const pixelWidth = 32;
    const frames = 20;
    const run = (samplesPerFrame: number, h: number): { bytes: number; columns: number; maxBytes: number } => {
      const buffer = createFrameBuffer({
        signals: [{ id: 'x0' }],
        pixelWidth,
        maxPoints: 10_000,
      });
      let bytes = 0;
      let columns = 0;
      let maxBytes = 0;
      for (let f = 0; f < frames; f++) {
        const t0 = f * 0.04 + h * 0; // 帧时间窗固定，步长变化只改变样本密度
        feed(buffer, samplesPerFrame, (t) => Math.sin(2 * Math.PI * t), t0, h);
        const frame = buffer.emit();
        const size = JSON.stringify(frame).length;
        bytes += size;
        maxBytes = Math.max(maxBytes, size);
        columns = Math.max(columns, frameColumnCount(frame));
        expect(frameColumnCount(frame)).toBeLessThanOrEqual(pixelWidth);
        expect(validateFrame(frame).valid).toBe(true);
      }
      expect(buffer.stats().samples).toBe(samplesPerFrame * frames);
      return { bytes, columns, maxBytes };
    };

    const coarse = run(1000, 0.04 / 1000);
    const fine = run(2000, 0.04 / 2000);
    expect(fine.columns).toBeLessThanOrEqual(pixelWidth);
    expect(fine.columns).toBeLessThan(coarse.columns * 1.5);
    expect(fine.bytes).toBeLessThan(coarse.bytes * 1.5);
    expect(fine.maxBytes).toBeLessThan(coarse.maxBytes * 1.5);
    // 帧大小上界与样本密度无关：只由 pixelWidth 决定。
    expect(fine.maxBytes).toBeLessThan(pixelWidth * 120);
  });
});

describe('零每步分配 / 长跑内存稳定 / 滚动窗口', () => {
  it('十万步、多帧运行后预分配缓冲身份与字节数不变', () => {
    const buffer = createFrameBuffer({
      signals: [{ id: 'x0' }],
      pixelWidth: 16,
      maxPoints: 256,
    });
    const before = buffer.debugBuffers();
    const bytes = buffer.stats().bufferBytes;
    const vector = new Float64Array(1);
    for (let f = 0; f < 50; f++) {
      for (let k = 0; k < 2000; k++) {
        vector[0] = Math.sin(k + f);
        buffer.push(f * 2 + k * 1e-3, vector);
      }
      buffer.emit();
      expect(buffer.stats().bucketCapacity).toBe(1);
    }
    const after = buffer.debugBuffers();
    expect(after.bucketT0).toBe(before.bucketT0);
    expect(after.bucketT1).toBe(before.bucketT1);
    expect(after.bucketN).toBe(before.bucketN);
    for (let s = 0; s < after.signals.length; s++) {
      expect(after.signals[s].min).toBe(before.signals[s].min);
      expect(after.signals[s].max).toBe(before.signals[s].max);
      expect(after.signals[s].v).toBe(before.signals[s].v);
    }
    expect(buffer.stats().bufferBytes).toBe(bytes);
    expect(buffer.stats().samples).toBe(100_000);
    expect(buffer.stats().compactions).toBeGreaterThan(0);
    expect(buffer.stats().peakColumns).toBeLessThanOrEqual(16);
  });

  it('滚动窗口超限丢弃最旧列，但保留列的尖峰包络不丢失', () => {
    const maxPoints = 64;
    const pixelWidth = 16;
    const buffer = createFrameBuffer({
      signals: [{ id: 'x0' }],
      pixelWidth,
      maxPoints,
    });
    const bytes = buffer.stats().bufferBytes;
    const spike = 987_654;
    for (let f = 0; f < 100; f++) {
      feed(buffer, 500, (_t, k) => (k === 250 ? spike : Math.sin(k * 0.05)), f, 1e-3);
      buffer.emit();
      const stats = buffer.stats();
      expect(stats.historyPoints).toBeLessThanOrEqual(maxPoints);
      expect(stats.historyFrames).toBeLessThanOrEqual(maxPoints + 1);
      for (const frame of buffer.getHistoryFrames()) {
        expect(validateFrame(frame).valid).toBe(true);
        for (const s of frame.signals) {
          expect(s.t?.length).toBe(s.min?.length);
          expect(s.t?.length).toBe(s.max?.length);
          for (let i = 0; i < (s.t?.length ?? 0); i++) {
            expect(s.min?.[i]).toBeLessThanOrEqual(s.max?.[i] as number);
          }
        }
      }
    }
    const stats = buffer.stats();
    expect(stats.droppedPoints).toBeGreaterThan(0);
    expect(stats.droppedFrames).toBeGreaterThan(0);
    expect(stats.historyPoints).toBeLessThanOrEqual(maxPoints);
    expect(stats.bufferBytes).toBe(bytes);
    const retained = buffer.getHistoryFrames();
    expect(retained.length).toBeGreaterThan(0);
    // 每个保留帧（含被裁掉最旧列后剩下的部分）都仍带有该帧的尖峰包络或已从最旧端整体丢弃。
    for (const frame of retained) {
      const s = frame.signals[0];
      if ((s.t?.length ?? 0) > 0 && frame.t0 >= 99 - 1) {
        expect(maxOf(s)).toBe(spike);
      }
    }
    expect(maxOf(retained[retained.length - 1].signals[0])).toBe(spike);
  });

  it('clearHistory / reset 只清数据，不改 seq 与预分配缓冲', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth: 8 });
    const before = buffer.debugBuffers();
    feed(buffer, 20, (_t, k) => k);
    buffer.reset();
    const empty = buffer.emit();
    expect(frameColumnCount(empty)).toBe(0);
    expect(empty.t0).toBe(empty.t1);
    expect(validateFrame(empty).valid).toBe(true);
    feed(buffer, 20, (_t, k) => k, 1);
    const frame = buffer.emit('paused');
    expect(frame.seq).toBe(1);
    expect(frame.state).toBe('paused');
    expect(frame.t0).toBe(1);
    buffer.clearHistory();
    expect(buffer.getHistoryFrames()).toHaveLength(0);
    expect(buffer.stats().historyPoints).toBe(0);
    expect(buffer.debugBuffers().bucketT0).toBe(before.bucketT0);
    expect(buffer.stats().seq).toBe(2);
  });
});

describe('seq 连续无重复 / 多信号 / 输入形式', () => {
  it('长跑 200 帧 seq 从 0 连续单调，可用 startSeq 续接', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth: 8, maxPoints: 128 });
    const seqs: number[] = [];
    for (let f = 0; f < 200; f++) {
      feed(buffer, 100, (_t, k) => k, f, 1e-3);
      const frame = buffer.emit(f % 2 === 0 ? 'running' : 'paused');
      seqs.push(frame.seq);
    }
    expect(seqs).toEqual(Array.from({ length: 200 }, (_v, i) => i));
    expect(new Set(seqs).size).toBe(200);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe(seqs[i - 1] + 1);
    expect(buffer.stats().seq).toBe(200);

    const resumed = createFrameBuffer({ signals: [{ id: 'x0' }], startSeq: 42 });
    feed(resumed, 3, () => 1);
    expect(resumed.emit().seq).toBe(42);
    feed(resumed, 3, () => 1);
    expect(resumed.emit('finished').seq).toBe(43);
  });

  it('maxSignals 上限、record 形式输入与多信号列一致', () => {
    const buffer = createFrameBuffer({
      signals: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }],
      maxSignals: 2,
      pixelWidth: 8,
    });
    for (let k = 0; k < 500; k++) {
      buffer.push(k * 1e-3, { a: Math.sin(k), b: k, c: 3, d: 4, e: 5 });
    }
    const frame = buffer.emit();
    expect(validateFrame(frame).valid).toBe(true);
    expect(frame.signals.map((s) => s.id)).toEqual(['a', 'b']);
    expect(frame.signals[0].t).toBe(frame.signals[1].t);
    expect(frame.signals[0].min?.length).toBe(frame.signals[1].max?.length);
    expect(maxOf(frame.signals[1])).toBeGreaterThan(400);
    const stats = buffer.stats();
    expect(stats.maxSignals).toBe(2);
    expect(stats.samples).toBe(500);
  });

  it('非有限探针值被归零计数，帧仍是合法 JSON 数值列', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth: 8 });
    buffer.push(0, [Number.NaN]);
    buffer.push(1e-3, [Number.POSITIVE_INFINITY]);
    buffer.push(2e-3, [7]);
    const frame = buffer.emit();
    expect(validateFrame(frame).valid).toBe(true);
    expect(buffer.stats().nonFiniteValues).toBe(2);
    expect(maxOf(frame.signals[0])).toBe(7);
    expect(minOf(frame.signals[0])).toBe(0);
    expect(() => JSON.parse(JSON.stringify(frame))).not.toThrow();
  });

  it('t0/t1 跨帧连续，空帧不推进时间', () => {
    const buffer = createFrameBuffer({ signals: [{ id: 'x0' }], pixelWidth: 8 });
    feed(buffer, 10, (_t, k) => k, 0, 0.1);
    const f1 = buffer.emit();
    const f2 = buffer.emit();
    expect(f1.t0).toBe(0);
    expect(f1.t1).toBeCloseTo(0.9, 12);
    expect(f2.t0).toBe(f1.t1);
    expect(f2.t1).toBe(f1.t1);
    expect(f2.seq).toBe(f1.seq + 1);
    feed(buffer, 10, (_t, k) => k, 1, 0.1);
    const f3 = buffer.emit();
    expect(f3.t0).toBe(1);
    expect(f3.t1).toBeCloseTo(1.9, 12);
    expect(validateFrame(f3).valid).toBe(true);
    const frames: Frame[] = [f1, f2, f3];
    expect(frames.map((f) => f.seq)).toEqual([0, 1, 2]);
  });
});

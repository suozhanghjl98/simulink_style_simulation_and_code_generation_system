/**
 * T24 / 1.4.7「实时绘图」：真实求解探针 → T12 createFrameBuffer → Frame
 * → T21 ScopeController（FrameSequencer + RollingSignal）→ 绘制适配器。
 *
 * 只有最终绘制适配器使用 ScopeController 的 `createAdapter` 注入点做 headless 记录，
 * 帧、seq、包络、滚动窗口与曲线数据全部来自真实实现。
 */
import { describe, expect, it } from 'vitest';
import { createValidator, formatViolations, type Frame } from '@ode/contracts';
import { ScopeController } from '../../apps/web/src/ui/scope';
import type { AlignedData, ScopeAdapter } from '../../apps/web/src/ui/scope/types';
import { createFrameBuffer } from '../../runtime/solver/frame';
import { compiledSemantic, solverOf } from './support';
import { ringSemantic } from '../verification/models';

const frameValidator = createValidator('Frame');

interface Recording {
  data: AlignedData;
  calls: number;
  destroy(): void;
}

function scope(maxPoints = 64): { controller: ScopeController; adapters: Map<string, Recording> } {
  const adapters = new Map<string, Recording>();
  const controller = new ScopeController({
    createAdapter: (id): ScopeAdapter => {
      const record: Recording = { data: [[]], calls: 0, destroy() {} };
      adapters.set(id, record);
      return {
        setData(data: AlignedData): void {
          record.data = data;
          record.calls += 1;
        },
        destroy: record.destroy,
      };
    },
    maxPoints,
  });
  controller.configure(ringSemantic());
  return { controller, adapters };
}

describe('T24-C14 实时绘图：min/max 包络、seq 与长跑内存稳定', () => {
  it('T24-C14 真实求解探针经帧缓冲进示波器：Frame Schema 合法、seq 单调、包络保留尖峰', () => {
    const { controller, adapters } = scope(64);
    const fb = createFrameBuffer({ signals: [{ id: 'p', name: 'p' }], pixelWidth: 4, maxPoints: 16, mode: 'minmax' });
    const solver = solverOf(compiledSemantic(ringSemantic()));
    const SPIKE = 42;
    const steps = solver.run(100);
    for (let i = 0; i < steps.length; i += 1) {
      fb.push(steps[i].time, { p: i === 37 ? SPIKE : steps[i].probes.p });
    }
    const frame = fb.emit('running');
    expect(formatViolations(frameValidator(frame))).toEqual([]);
    expect(frame.kind).toBe('frame');
    expect(frame.seq).toBe(0);
    expect(frame.signals[0].min?.length).toBe(frame.signals[0].t?.length);
    expect(frame.signals[0].max?.length).toBe(frame.signals[0].t?.length);
    expect(frame.signals[0].max).toContain(SPIKE);
    expect(controller.onFrame(frame)).toEqual([0]);
    const snap = controller.snapshot();
    expect(snap.lastSeq).toBe(0);
    expect(snap.series[0].mode).toBe('envelope');
    expect(snap.series[0].id).toBe('a2'); // 规范曲线 id = probe.signal
    expect(adapters.get('a2')?.data.length).toBe(3); // t / min / max
    expect(adapters.get('a2')?.data[2]).toContain(SPIKE);
    expect(fb.stats().compactions).toBeGreaterThan(0);
    expect(fb.stats().bufferBytes).toBeGreaterThan(0);
    controller.destroy();
  });

  it('T24-C14 长跑帧率与步长解耦、内存有界、seq 无重复无回退', () => {
    const { controller, adapters } = scope(32);
    const fb = createFrameBuffer({ signals: [{ id: 'p' }], pixelWidth: 8, maxPoints: 64, mode: 'minmax' });
    const solver = solverOf(compiledSemantic(ringSemantic()));
    try {
      const frames: Frame[] = [];
      for (let k = 0; k < 60; k += 1) {
        for (const step of solver.run(20)) fb.push(step.time, step.probes);
        frames.push(fb.emit('running'));
      }
      const bytes = fb.stats().bufferBytes; // 预分配缓冲恒定
      for (const frame of frames) expect(controller.onFrame(frame)).toEqual([frame.seq]);
      expect(fb.stats().bufferBytes).toBe(bytes);
      const snap = controller.snapshot();
      expect(snap.lastSeq).toBe(59);
      expect(snap.appliedFrames).toBe(60);
      expect(snap.duplicateFrames).toBe(0);
      expect(snap.staleFrames).toBe(0);
      expect(snap.pendingFrames).toBe(0);
      expect(snap.series).toHaveLength(1);
      expect(snap.series[0].points).toBeLessThanOrEqual(32);
      expect(snap.droppedPoints).toBeGreaterThan(0);
      expect(adapters.get('a2')?.calls).toBe(60); // 绘制次数只由帧数决定
      expect(adapters.get('a2')?.data[0]).toHaveLength(32);
      // 乱序 / 重复帧不回写曲线，也不回退 seq
      const before = adapters.get('a2')!.calls;
      controller.onFrame(frames[30]);
      controller.onFrame(frames[59]);
      expect(controller.snapshot().lastSeq).toBe(59);
      expect(controller.snapshot().staleFrames).toBeGreaterThan(0);
      expect(adapters.get('a2')!.calls).toBe(before);
    } finally {
      controller.destroy();
    }
  });
});

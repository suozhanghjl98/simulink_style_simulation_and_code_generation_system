/**
 * T26 第 4 组：真实求解器探针数据 → createFrameBuffer → emit → Frame Schema 校验，
 * 并验证 min/max 包络在桶合并（降采样）后仍保留尖峰。
 */
import { describe, expect, it } from 'vitest';
import { createValidator, formatViolations } from '@ode/contracts';
import { compile } from '../../packages/compiler/src/index';
import { createInterpreter } from '../../runtime/solver/interp';
import { createEulerSolver } from '../../runtime/solver/euler';
import { createFrameBuffer } from '../../runtime/solver/frame';
import { ringSemantic } from './models';

const frameValidator = createValidator('Frame');

describe('T26-G4 帧缓冲与 Frame Schema', () => {
  it('G4.1 消费真实求解器探针数据后 emit 的帧通过 Frame Schema，seq 单调递增', () => {
    const r = compile(ringSemantic(), { cache: false });
    expect(r.ok).toBe(true);
    const interp = createInterpreter(r.computePlan!);
    const solver = createEulerSolver(r.executable!, {
      continuousEval: interp.eval,
      discreteEval: interp.eval,
    });
    const fb = createFrameBuffer({ signals: [{ id: 'p', name: 'p', unit: '1' }], pixelWidth: 8 });
    const steps = solver.run(6);
    for (const step of steps) fb.push(step.time, { p: step.probes.p });
    const frame = fb.emit('running');
    const report = frameValidator(frame);
    expect(formatViolations(report)).toEqual([]);
    expect(report.valid).toBe(true);
    expect(frame.kind).toBe('frame');
    expect(frame.seq).toBe(0);
    expect(frame.t0).toBe(steps[0].time);
    expect(frame.t1).toBe(steps[steps.length - 1].time);
    expect(frame.signals[0].min?.length).toBe(frame.signals[0].t?.length);
    expect(frame.signals[0].max?.length).toBe(frame.signals[0].t?.length);
    fb.push(0.06, { p: 1 });
    expect(fb.emit('paused').seq).toBe(1);
    expect(fb.stats().emitCount).toBe(2);
  });

  it('G4.2 尖峰由 min/max 包络保留（pixelWidth=4 强制多次桶合并）', () => {
    const fb = createFrameBuffer({
      signals: [{ id: 's' }, { id: 'r' }],
      pixelWidth: 4,
      maxPoints: 16,
      mode: 'minmax',
    });
    const SPIKE = 42;
    const LOW = -7;
    for (let i = 0; i < 100; i += 1) {
      const value = i === 37 ? SPIKE : i === 61 ? LOW : Math.sin(i / 10);
      fb.push(i * 0.01, [value, -value]);
    }
    const frame = fb.emit('running');
    const report = frameValidator(frame);
    expect(formatViolations(report)).toEqual([]);
    expect(frame.signals[0].t!.length).toBeLessThanOrEqual(4);
    expect(frame.signals[0].max).toContain(SPIKE);
    expect(frame.signals[0].min).toContain(LOW);
    expect(frame.signals[1].min).toContain(-SPIKE);
    expect(frame.signals[1].max).toContain(-LOW);
    expect(fb.stats().compactions).toBeGreaterThan(0);
  });
});

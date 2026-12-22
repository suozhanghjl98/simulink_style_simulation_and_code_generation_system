/**
 * 「绘图数据全部保留，直到下一次运行」验收。
 *
 * - retainAll 下不丢点、忽略内核的 maxPoints 收紧与本地 windowSpan；
 * - reattach 只换绘制适配器，RollingSignal 数据与 FrameSequencer 状态连续；
 * - reset 仍是唯一清空边界；默认（retainAll 未开启）有界滚动行为不变。
 * 帧数据全部为构造的 mock Frame，绘制由 RecordingAdapter 记录。
 */
import { describe, expect, it } from 'vitest';
import { GrowableColumn, RollingColumn, RollingSignal } from './rolling';
import { ScopeController } from './scopeController';
import {
  AdapterHub,
  defaultProbes,
  envelopeSignal,
  mockFrame,
  mockSemantic,
  valueSignal,
} from './scopeFixtures';

describe('retainAll：保留全部绘图数据', () => {
  it('追加 9000 点后 points === 9000、droppedPoints === 0、首末与旧点逐位不变', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({
      createAdapter: hub.create,
      retainAll: true,
      maxPoints: 64,
      windowSpan: 0.05,
    });
    controller.configure(mockSemantic(defaultProbes()));

    const frames = 90;
    const perFrame = 100;
    for (let seq = 0; seq < frames; seq += 1) {
      const t: number[] = [];
      const v: number[] = [];
      for (let i = 0; i < perFrame; i += 1) {
        const k = seq * perFrame + i;
        t.push(k);
        v.push(k * 2);
      }
      // 内核仍可能下发 maxPoints；retainAll 下它不得收紧点数上限
      controller.onFrame(mockFrame(seq, [valueSignal('x0', t, v)], { window: { maxPoints: 3 } }));
    }

    const snap = controller.snapshot();
    expect(snap.series).toHaveLength(1);
    expect(snap.series[0].points).toBe(9000);
    expect(snap.droppedPoints).toBe(0);
    expect(snap.series[0].firstT).toBe(0);
    expect(snap.series[0].lastT).toBe(8999);
    expect(snap.adapterCalls).toBe(frames);

    const data = controller.getData('l1')!;
    expect(data).toHaveLength(2);
    expect(data[0]).toHaveLength(9000);
    expect(data[1]).toHaveLength(9000);
    expect(data[0][0]).toBe(0);
    expect(data[0][8999]).toBe(8999);
    expect(data[1][0]).toBe(0);
    expect(data[1][8999]).toBe(17998);
    // 4096 之前的旧点没有被滚动窗口覆盖或裁掉
    expect(data[0][4095]).toBe(4095);
    expect(data[0][4096]).toBe(4096);
    expect(data[1][4096]).toBe(8192);
    expect(hub.byId.get('l1')?.data).toEqual(data);
  });

  it('envelope 曲线全量保留：三列严格等长，早期尖峰不丢', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true, maxPoints: 8 });
    controller.configure(mockSemantic(defaultProbes()));
    expect(controller.setProbeEnabled('p1', true)).toBe(true);
    for (let seq = 0; seq < 1500; seq += 1) {
      controller.onFrame(mockFrame(seq, [envelopeSignal(
        'x1', [seq], [seq === 3 ? -5e5 : -1], [seq === 3 ? 5e5 : 1],
      )]));
    }
    const data = controller.getData('l2')!;
    expect(data).toHaveLength(3);
    expect(data.every((col) => col.length === 1500)).toBe(true);
    expect(data[0][0]).toBe(0);
    expect(data[0][1499]).toBe(1499);
    expect(data[1][3]).toBe(-5e5);
    expect(data[2][3]).toBe(5e5);
    expect(controller.snapshot().droppedPoints).toBe(0);
  });

  it('RollingSignal 直接用法：capacity 无界、setLimits 不裁数据、clear 清空全部列', () => {
    const signal = new RollingSignal('s', 'value', 4, 10, true);
    for (let i = 0; i < 20; i += 1) {
      expect(signal.append(valueSignal('s', [i], [i + 1])).appended).toBe(1);
    }
    expect(signal.capacity).toBe(Number.POSITIVE_INFINITY);
    expect(signal.points).toBe(20);
    expect(signal.droppedPoints).toBe(0);
    expect(signal.firstT()).toBe(0);
    expect(signal.lastT()).toBe(19);
    signal.setLimits(2, 0);
    expect(signal.points).toBe(20);
    expect(signal.data()).toEqual([Array.from({ length: 20 }, (_, i) => i), Array.from({ length: 20 }, (_, i) => i + 1)]);
    signal.clear();
    expect(signal.points).toBe(0);
    expect(signal.data()).toEqual([[], []]);
    expect(signal.firstT()).toBeUndefined();
    expect(signal.lastT()).toBeUndefined();
  });

  it('GrowableColumn 与 RollingColumn 同接口：at/push/dropFront/toArray/clear/overwritten', () => {
    const grow = new GrowableColumn();
    const bounded = new RollingColumn(4);
    expect(grow.limit).toBe(Number.POSITIVE_INFINITY);
    expect(bounded.limit).toBe(4);
    for (const col of [grow, bounded]) {
      for (let i = 0; i < 2500; i += 1) col.push(i);
      expect(col.at(-1)).toBeNaN();
      expect(col.at(col.length)).toBeNaN();
      col.dropFront(2);
      expect(col.at(0)).toBe(grow === col ? 2 : 2498);
      col.clear();
      expect(col.length).toBe(0);
      expect(col.toArray()).toEqual([]);
      expect(col.overwritten).toBe(grow === col ? 0 : 2496);
    }
    expect(grow.length).toBe(0);
    for (let i = 0; i < 2500; i += 1) grow.push(i);
    expect(grow.length).toBe(2500);
    expect(grow.at(1023)).toBe(1023);
    expect(grow.at(1024)).toBe(1024);
    expect(grow.at(2499)).toBe(2499);
    grow.dropFront(1500);
    expect(grow.toArray()).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1500));
    expect(grow.overwritten).toBe(0);
  });
});

describe('reattach：重挂 DOM 容器不丢曲线、不重建排序器', () => {
  it('销毁旧适配器、新适配器收到完整 setData，lastSeq 与数据连续', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true });
    controller.configure(mockSemantic(defaultProbes()));
    for (let seq = 0; seq < 10; seq += 1) {
      controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq], [seq * 2])]));
    }
    const ts = Array.from({ length: 10 }, (_, i) => i);
    const vs = Array.from({ length: 10 }, (_, i) => i * 2);
    const before = controller.snapshot();
    expect(before.lastSeq).toBe(9);
    expect(before.appliedFrames).toBe(10);
    expect(controller.getData('l1')).toEqual([ts, vs]);
    const old = hub.byId.get('l1')!;
    expect(old.destroyed).toBe(false);

    controller.reattach();

    const fresh = hub.byId.get('l1')!;
    expect(fresh).not.toBe(old);
    expect(old.destroyed).toBe(true);
    expect(fresh.data).toEqual([ts, vs]);
    expect(fresh.calls).toBe(1);
    expect(fresh.shown.get(1)).toBe(true);
    const after = controller.snapshot();
    expect(after.lastSeq).toBe(9);
    expect(after.appliedFrames).toBe(before.appliedFrames);
    expect(after.pendingFrames).toBe(before.pendingFrames);
    expect(after.duplicateFrames).toBe(before.duplicateFrames);
    expect(after.series[0].points).toBe(10);
    expect(after.droppedPoints).toBe(0);
    expect(after.adapterCalls).toBeGreaterThanOrEqual(before.adapterCalls);
    expect(controller.getData('l1')).toEqual([ts, vs]);

    // 排序器未被重建：下一帧按原 seq 连续提交，不出现重复/过期判定
    expect(controller.onFrame(mockFrame(10, [valueSignal('x0', [10], [20])]))).toEqual([10]);
    const next = controller.snapshot();
    expect(next.lastSeq).toBe(10);
    expect(next.duplicateFrames).toBe(0);
    expect(next.staleFrames).toBe(0);
    expect(controller.getData('l1')).toEqual([[...ts, 10], [...vs, 20]]);
  });

  it('多次 reattach 与隐藏选择态：每次重画完整数据并恢复可见性', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true });
    controller.configure(mockSemantic(defaultProbes()));
    controller.selectSignals([]);
    controller.selectSignals(['l1']);
    for (let seq = 0; seq < 5; seq += 1) {
      controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq], [seq])]));
    }
    controller.selectSignals([]); // 数据仍在，只是隐藏
    controller.reattach();
    expect(hub.byId.get('l1')?.data[0]).toEqual([0, 1, 2, 3, 4]);
    expect(hub.byId.get('l1')?.shown.get(1)).toBe(false);
    controller.reattach();
    expect(hub.byId.get('l1')?.data[0]).toEqual([0, 1, 2, 3, 4]);
    expect(controller.snapshot().lastSeq).toBe(4);
    expect(controller.snapshot().series[0].points).toBe(5);
  });
});

describe('reset 与默认滚动窗口边界', () => {
  it('reset() 后数据全清、适配器销毁，只有下一次运行才重新建曲线', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true });
    controller.configure(mockSemantic(defaultProbes()));
    for (let seq = 0; seq < 6; seq += 1) {
      controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq], [seq])]));
    }
    const adapter = hub.byId.get('l1')!;
    controller.reset();
    expect(controller.getData('l1')).toBeUndefined();
    expect(controller.snapshot().series).toEqual([]);
    expect(controller.snapshot().droppedPoints).toBe(0);
    expect(adapter.destroyed).toBe(true);
    expect(controller.snapshot().lastSeq).toBe(5); // 排序器状态不变
    expect(controller.onFrame(mockFrame(6, [valueSignal('x0', [6], [6])]))).toEqual([6]);
    expect(controller.getData('l1')).toEqual([[6], [6]]);
  });

  it('retainAll 未开启时保留既有滚动窗口与内核 maxPoints 收紧行为', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 64 });
    controller.configure(mockSemantic(defaultProbes()));
    for (let seq = 0; seq < 200; seq += 1) {
      controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq], [seq * 2])]));
    }
    expect(controller.snapshot().series[0].points).toBe(64);
    expect(controller.snapshot().droppedPoints).toBe(136);
    expect(controller.getData('l1')![0][0]).toBe(136);

    controller.onFrame(mockFrame(200, [valueSignal('x0', [200], [400])], { window: { maxPoints: 3 } }));
    const after = controller.snapshot();
    expect(after.series[0].points).toBe(3);
    expect(controller.getData('l1')).toEqual([[198, 199, 200], [396, 398, 400]]);
    expect(hub.byId.get('l1')?.data[0]).toHaveLength(3);
  });

  it('retainAll 下 maxSignals 收紧仍生效，但不影响点数', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true, maxSignals: 4 });
    controller.configure(mockSemantic(defaultProbes()));
    controller.setProbeEnabled('p1', true);
    for (let seq = 0; seq < 20; seq += 1) {
      controller.onFrame(mockFrame(seq, [
        valueSignal('x0', [seq], [seq]),
        valueSignal('x1', [seq], [seq]),
      ], { window: { maxPoints: 2, maxSignals: 1 } }));
    }
    expect(controller.snapshot().series).toHaveLength(1);
    expect(controller.snapshot().series[0].points).toBe(20);
    expect(controller.snapshot().skippedSignals).toBe(20);
    expect(hub.byId.size).toBe(1);
  });
});

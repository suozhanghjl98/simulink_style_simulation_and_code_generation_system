/**
 * T21 验收：长跑帧率与步长解耦/内存稳定；尖峰由 min/max 包络保留；
 * seq 乱序/重复被正确处理；前端无语义计算。
 *
 * 帧数据全部为构造的 mock Frame，不 import 同批其他卡实现；
 * uPlot 由 RecordingAdapter mock 绘制适配器替代，便于 node 环境运行。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ScopeController } from './scopeController';
import { buildAliasMap, catalogIds, enabledProbeIds } from './signals';
import {
  AdapterHub,
  defaultProbes,
  envelopeSignal,
  mockFrame,
  mockSemantic,
  valueSignal,
} from './scopeFixtures';

describe('seq 增量绘制：重复/乱序/缺口重排', () => {
  it('按 seq 单调追加，重复与过期帧不回写曲线', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 1000 });
    controller.configure(mockSemantic(defaultProbes()));

    for (let seq = 0; seq < 4; seq += 1) {
      expect(controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq], [seq * 2])]))).toEqual([seq]);
    }
    expect(hub.byId.get('l1')?.data).toEqual([[0, 1, 2, 3], [0, 2, 4, 6]]);
    expect(hub.byId.get('l1')?.calls).toBe(4);

    controller.onFrame(mockFrame(3, [valueSignal('x0', [3], [999])]));
    controller.onFrame(mockFrame(1, [valueSignal('x0', [1], [999])]));
    const snap = controller.snapshot();
    expect(snap.duplicateFrames).toBe(1);
    expect(snap.staleFrames).toBe(1);
    expect(snap.lastSeq).toBe(3);
    expect(hub.byId.get('l1')?.data).toEqual([[0, 1, 2, 3], [0, 2, 4, 6]]);
    expect(hub.byId.get('l1')?.calls).toBe(4);
  });

  it('缺口帧先缓冲，补齐后按 seq 升序连续提交', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPendingFrames: 8 });
    controller.configure(mockSemantic(defaultProbes()));
    controller.onFrame(mockFrame(0, [valueSignal('x0', [0], [0])]));

    expect(controller.onFrame(mockFrame(3, [valueSignal('x0', [3], [6])]))).toEqual([]);
    expect(controller.onFrame(mockFrame(2, [valueSignal('x0', [2], [4])]))).toEqual([]);
    expect(controller.snapshot().pendingFrames).toBe(2);
    expect(controller.onFrame(mockFrame(1, [valueSignal('x0', [1], [2])]))).toEqual([1, 2, 3]);
    expect(controller.snapshot().pendingFrames).toBe(0);
    expect(hub.byId.get('l1')?.data).toEqual([[0, 1, 2, 3], [0, 2, 4, 6]]);
  });

  it('缓冲达到上限时跳过缺口强制推进，缓冲有界且 lastSeq 单调', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPendingFrames: 2 });
    controller.configure(mockSemantic(defaultProbes()));
    controller.onFrame(mockFrame(10, [valueSignal('x0', [10], [10])]));
    controller.onFrame(mockFrame(11, [valueSignal('x0', [11], [11])]));
    expect(controller.onFrame(mockFrame(12, [valueSignal('x0', [12], [12])]))).toEqual([10, 11, 12]);

    const snap = controller.snapshot();
    expect(snap.gapFrames).toBeGreaterThanOrEqual(1);
    expect(snap.pendingFrames).toBe(0);
    expect(snap.lastSeq).toBe(12);
    controller.onFrame(mockFrame(9, [valueSignal('x0', [9], [9])]));
    controller.onFrame(mockFrame(12, [valueSignal('x0', [12], [999])]));
    expect(controller.snapshot().lastSeq).toBe(12);
    expect(hub.byId.get('l1')?.data[1]).toEqual([10, 11, 12]);
  });
});

describe('长跑：帧率与步长解耦、滚动窗口外数据丢弃、内存稳定', () => {
  it('3000 帧可变点数：绘制次数只由帧数决定，曲线点数恒定有界且数值逐位不变', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({
      createAdapter: hub.create,
      maxPoints: 64,
      maxSignals: 4,
      maxPendingFrames: 4,
    });
    controller.configure(mockSemantic(defaultProbes()));
    const frames = 3000;
    for (let seq = 0; seq < frames; seq += 1) {
      // 每帧点数 1..5 变化，模拟步长/采样密度变化；前端不读取任何步长配置
      const n = 1 + (seq % 5);
      const t: number[] = [];
      const v: number[] = [];
      for (let i = 0; i < n; i += 1) {
        t.push(seq * 0.01 + i * 0.001);
        v.push(seq * 100 + i);
      }
      controller.onFrame(mockFrame(seq, [valueSignal('x0', t, v)]));
    }
    const snap = controller.snapshot();
    expect(snap.adapterCalls).toBe(frames); // 帧驱动，与每帧点数（步长）解耦
    expect(snap.series).toHaveLength(1);
    expect(snap.series[0].points).toBeLessThanOrEqual(64);
    expect(snap.pendingFrames).toBe(0);
    expect(snap.lastSeq).toBe(frames - 1);
    expect(snap.droppedPoints).toBeGreaterThan(0);
    expect(hub.byId.get('l1')?.data[0]).toHaveLength(64);
    expect(hub.byId.get('l1')?.data[1]).toHaveLength(64);

    // 无重采样/推导：末尾数据与原帧列逐位相同
    const lastSeq = frames - 1;
    const tail = 1 + (lastSeq % 5);
    const expectedT = Array.from({ length: tail }, (_, i) => lastSeq * 0.01 + i * 0.001);
    const expectedV = Array.from({ length: tail }, (_, i) => lastSeq * 100 + i);
    expect(hub.byId.get('l1')?.data[0].slice(-tail)).toEqual(expectedT);
    expect(hub.byId.get('l1')?.data[1].slice(-tail)).toEqual(expectedV);
    // 窗口外的时间点已被丢弃
    expect(snap.series[0].firstT).toBeGreaterThan(snap.series[0].lastT! - 1);
  });

  it('按仿真时间裁剪窗口，且内核 window 元数据只可收紧上限', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({
      createAdapter: hub.create,
      maxPoints: 1000,
      windowSpan: 0.05,
    });
    controller.configure(mockSemantic(defaultProbes()));
    for (let seq = 0; seq < 40; seq += 1) {
      controller.onFrame(mockFrame(seq, [valueSignal('x0', [seq * 0.01], [seq])]));
    }
    const before = controller.snapshot();
    expect(before.series[0].points).toBeLessThan(40);
    expect(before.series[0].firstT).toBeGreaterThanOrEqual(before.series[0].lastT! - 0.05);

    controller.onFrame(mockFrame(40, [valueSignal('x0', [0.4], [40])], { window: { maxPoints: 3 } }));
    const after = controller.snapshot();
    expect(after.series[0].points).toBeLessThanOrEqual(3);
    expect(hub.byId.get('l1')?.data[1]).toHaveLength(after.series[0].points);
  });

  it('帧内任意 id 不产生新曲线：曲线数受 maxSignals 与目录双重约束', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 10, maxSignals: 2 });
    controller.configure(mockSemantic(defaultProbes()));
    for (let seq = 0; seq < 20; seq += 1) {
      controller.onFrame(mockFrame(seq, [
        valueSignal('x0', [seq], [seq]),
        valueSignal('ghost', [seq], [seq]),
        valueSignal('another-ghost', [seq], [seq]),
      ]));
    }
    expect(hub.byId.size).toBe(1);
    expect(controller.snapshot().skippedSignals).toBe(40);
    expect(controller.snapshot().series).toHaveLength(1);
  });
});

describe('尖峰由 min/max 包络保留', () => {
  it('envelope 帧原样生成 [t, min, max]，尖峰与谷值逐位保留', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 32 });
    controller.configure(mockSemantic(defaultProbes()));
    expect(controller.setProbeEnabled('p1', true)).toBe(true);

    const ts: number[] = [];
    const mins: number[] = [];
    const maxs: number[] = [];
    for (let seq = 0; seq < 6; seq += 1) {
      const t = seq * 0.02;
      const min = seq === 3 ? -1e6 : -1 - seq;
      const max = seq === 3 ? 1e6 : 1 + seq;
      ts.push(t); mins.push(min); maxs.push(max);
      controller.onFrame(mockFrame(seq, [envelopeSignal('x1', [t], [min], [max])]));
    }
    expect(hub.modes.get('l2')).toBe('envelope');
    expect(controller.getData('l2')).toEqual([ts, mins, maxs]);
    expect(hub.byId.get('l2')?.data[2]).toContain(1e6);
    expect(hub.byId.get('l2')?.data[1]).toContain(-1e6);

    expect(controller.setProbeEnabled('p1', false)).toBe(true);
    expect(hub.byId.get('l2')?.shown.get(1)).toBe(false);
    expect(hub.byId.get('l2')?.shown.get(2)).toBe(false);
    const calls = hub.byId.get('l2')?.calls;
    controller.onFrame(mockFrame(6, [envelopeSignal('x1', [0.12], [-7], [7])]));
    expect(hub.byId.get('l2')?.calls).toBe(calls);
    expect(controller.setProbeEnabled('p1', true)).toBe(true);
    expect(hub.byId.get('l2')?.shown.get(1)).toBe(true);
  });

  it('滚动窗口按点数丢弃旧点，但最近的尖峰仍在包络内', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 4 });
    controller.configure(mockSemantic(defaultProbes()));
    controller.setProbeEnabled('p1', true);
    for (let seq = 0; seq < 10; seq += 1) {
      const spike = seq === 8;
      controller.onFrame(mockFrame(seq, [envelopeSignal(
        'x1', [seq], [spike ? -5e5 : -1], [spike ? 5e5 : 1],
      )]));
    }
    const data = controller.getData('l2')!;
    expect(data).toHaveLength(3);
    expect(data[0]).toHaveLength(4);
    expect(data[1]).toHaveLength(4);
    expect(data[2]).toHaveLength(4);
    expect(data[2]).toContain(5e5);
    expect(data[1]).toContain(-5e5);
    expect(controller.snapshot().droppedPoints).toBeGreaterThan(0);
  });

  it('列形状不符或模式切换被拒绝，不补点、不推导', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, maxPoints: 20 });
    controller.configure(mockSemantic(defaultProbes()));
    controller.onFrame(mockFrame(0, [valueSignal('x0', [0, 1], [1])]));
    expect(controller.getData('l1')).toBeUndefined();
    controller.onFrame(mockFrame(1, [
      { id: 'x0', t: [1], min: [0] } as never,
    ]));
    expect(controller.getData('l1')).toBeUndefined();
    controller.onFrame(mockFrame(2, [valueSignal('x0', [2], [2])]));
    expect(controller.getData('l1')).toEqual([[2], [2]]);
    controller.onFrame(mockFrame(3, [envelopeSignal('x0', [3], [0], [1])]));
    expect(controller.getData('l1')).toEqual([[2], [2]]);
  });
});

describe('探针开关与信号选择绑定 semantic 契约 + 前端无语义计算', () => {
  it('目录只由 semantic.config.probes / semantic.lines[].id 映射而来', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create });
    const catalog = controller.configure(mockSemantic(defaultProbes()));
    expect(catalog.probes.map((p) => [p.id, p.lineId, p.enabled])).toEqual([
      ['p0', 'l1', true],
      ['p1', 'l2', false],
    ]);
    expect(catalog.lines.map((l) => l.id)).toEqual(['l1', 'l2']);
    expect(catalogIds(catalog)).toEqual(['l1', 'l2']);
    expect(enabledProbeIds(catalog)).toEqual(['l1']);
    expect(buildAliasMap(catalog).get('x0')).toEqual({ id: 'l1', origin: 'probe' });
    expect(controller.snapshot().visibleIds).toEqual(['l1']);

    expect(controller.selectSignals(['l2', 'ghost'])).toEqual(['l2']);
    controller.onFrame(mockFrame(0, [
      valueSignal('x1', [0], [42]),
      valueSignal('x0', [0], [7]),
    ]));
    expect(controller.getData('l2')).toEqual([[0], [42]]);
    // 数据采集与显示解耦：未显示/未勾选的目录内信号同样追加数据列
    expect(controller.getData('l1')).toEqual([[0], [7]]);
    // 旧绘制适配器只跟随显示选择：隐藏曲线不触发 setData
    expect(hub.byId.get('l1')?.calls).toBe(0);
    expect(hub.byId.get('l2')?.calls).toBe(1);
    expect(controller.selectSignals(['p0'])).toEqual(['l1']); // 探针别名归一化
    expect(controller.setProbeEnabled('missing', true)).toBe(false);
  });

  it('重新绑定语义时清理越界曲线，选择态回到 semantic 的探针开关', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create });
    controller.configure(mockSemantic(defaultProbes()));
    controller.onFrame(mockFrame(0, [valueSignal('x0', [0], [1])]));
    const oldAdapter = hub.byId.get('l1');
    controller.configure(mockSemantic([
      { id: 'p0', name: 'x0', signal: 'l1', enabled: false },
      { id: 'p1', name: 'x1', signal: 'l2', enabled: true },
    ]));
    expect(oldAdapter?.destroyed).toBe(false);
    expect(oldAdapter?.shown.get(1)).toBe(false); // 探针关闭只隐藏旧适配器，不影响采集
    expect(controller.snapshot().visibleIds).toEqual(['l2']);
    const hiddenCalls = oldAdapter?.calls;
    controller.onFrame(mockFrame(1, [valueSignal('x0', [1], [9])]));
    expect(controller.getData('l1')).toEqual([[0, 1], [1, 9]]); // 隐藏曲线仍持续采集数据
    expect(oldAdapter?.calls).toBe(hiddenCalls); // 隐藏曲线不驱动旧绘制适配器
    controller.onFrame(mockFrame(2, [valueSignal('x1', [2], [8])]));
    expect(controller.getData('l2')).toEqual([[2], [8]]);

    // 语义中移除 l1 后，越界的曲线与其适配器一并销毁
    controller.configure(mockSemantic([
      { id: 'p1', name: 'x1', signal: 'l2', enabled: true },
    ], ['l2']));
    expect(oldAdapter?.destroyed).toBe(true);
    expect(controller.getData('l1')).toBeUndefined();
  });

  it('源码静态检查：只做类型引用契约，不含语义计算/重采样/仿真/步长读取', () => {
    const dir = fileURLToPath(new URL('.', import.meta.url));
    const sources = readdirSync(dir).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'scopeFixtures.ts',
    );
    expect(sources.length).toBeGreaterThanOrEqual(5);
    const forbidden = /semanticHash|validate\(|validateSchema|compile\(|advance\(|interpolat|resampl|deriv|simulat|solverConfig|Math\.(sin|cos|sqrt|exp|tanh|atan2)|from ['"][^'"]*(compiler|controls|store|runtime)/;
    for (const name of sources) {
      const raw = readFileSync(`${dir}/${name}`, 'utf8');
      const code = raw.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(forbidden.test(code), `${name} 含前端语义计算/重采样痕迹`).toBe(false);
      for (const line of code.split('\n')) {
        if (line.includes('@ode/contracts')) {
          expect(line.trim().startsWith('import type'), `${name}: ${line}`).toBe(true);
        }
      }
    }
    // 控制器构造选项不接收步长 / 求解器配置
    const options = { createAdapter: new AdapterHub().create, maxPoints: 8, windowSpan: 1 };
    expect('h' in options).toBe(false);
    expect('step' in options).toBe(false);
    expect(() => new ScopeController(options)).not.toThrow();
  });
});


describe('数据采集与绘制分离 + 状态订阅', () => {
  it('subscribe 通知与 getRevision 单调递增：configure / 有效帧 / reset', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create });
    const seen: number[] = [];
    const off = controller.subscribe(() => seen.push(controller.getRevision()));
    expect(controller.getRevision()).toBe(0);
    controller.configure(mockSemantic(defaultProbes()));
    expect(controller.getRevision()).toBe(1);
    expect(seen).toEqual([1]);
    controller.onFrame(mockFrame(0, [valueSignal('x0', [0], [1])]));
    expect(controller.getRevision()).toBe(2);
    expect(seen).toEqual([1, 2]);
    // 重复帧未提交：不通知、不递增
    expect(controller.onFrame(mockFrame(0, [valueSignal('x0', [0], [999])]))).toEqual([]);
    expect(controller.getRevision()).toBe(2);
    expect(seen).toEqual([1, 2]);
    controller.reset();
    expect(controller.getRevision()).toBe(3);
    expect(seen).toEqual([1, 2, 3]);
    off();
    controller.onFrame(mockFrame(1, [valueSignal('x0', [1], [2])]));
    expect(controller.getRevision()).toBe(4);
    expect(seen).toEqual([1, 2, 3]);
  });

  it('隐藏/未选曲线仍持续采集，getSeriesMode 区分 value / envelope', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true });
    controller.configure(mockSemantic(defaultProbes()));
    expect(controller.getSeriesMode('l1')).toBeUndefined();
    expect(controller.getSeriesMode('l2')).toBeUndefined();
    controller.selectSignals(['l2']);
    for (let seq = 0; seq < 3; seq += 1) {
      controller.onFrame(mockFrame(seq, [
        valueSignal('x0', [seq], [seq * 2]),
        envelopeSignal('x1', [seq], [-(seq + 1)], [seq + 1]),
      ]));
    }
    expect(controller.getSeriesMode('l1')).toBe('value');
    expect(controller.getSeriesMode('l2')).toBe('envelope');
    expect(controller.getData('l1')).toEqual([[0, 1, 2], [0, 2, 4]]);
    expect(controller.getData('l2')).toEqual([[0, 1, 2], [-1, -2, -3], [1, 2, 3]]);
    expect(hub.byId.get('l1')?.calls).toBe(0);
    expect(hub.byId.get('l2')?.calls).toBe(3);
    expect(controller.snapshot().adapterCalls).toBe(3);

    // configure 关闭全部探针：隐藏曲线仍留在目录内，继续采集数据列
    controller.configure(mockSemantic([
      { id: 'p0', name: 'x0', signal: 'l1', enabled: false },
      { id: 'p1', name: 'x1', signal: 'l2', enabled: false },
    ]));
    expect(controller.snapshot().visibleIds).toEqual([]);
    controller.onFrame(mockFrame(3, [valueSignal('x0', [3], [6])]));
    expect(controller.getData('l1')).toEqual([[0, 1, 2, 3], [0, 2, 4, 6]]);
    expect(controller.snapshot().adapterCalls).toBe(3);
  });

  it('envelope 隐藏曲线：禁用后新帧仍追加 min/max 三列', () => {
    const hub = new AdapterHub();
    const controller = new ScopeController({ createAdapter: hub.create, retainAll: true });
    controller.configure(mockSemantic(defaultProbes()));
    controller.selectSignals([]);
    controller.onFrame(mockFrame(0, [envelopeSignal('x1', [0], [-5], [5])]));
    controller.onFrame(mockFrame(1, [envelopeSignal('x1', [1], [-6], [6])]));
    expect(controller.getData('l2')).toEqual([[0, 1], [-5, -6], [5, 6]]);
    expect(hub.byId.get('l2')?.calls).toBe(0);
    expect(controller.snapshot().visibleIds).toEqual([]);
  });
});

/** T21 测试夹具：构造的 mock Frame / Semantic / 绘制适配器，不依赖同波次其他卡。 */
import type { Frame, FrameSignal, Semantic } from '@ode/contracts';
import type { AlignedData, ScopeAdapter, SignalMode } from './types';

export class RecordingAdapter implements ScopeAdapter {
  data: AlignedData = [[]];
  calls = 0;
  shown = new Map<number, boolean>();
  destroyed = false;

  setData(data: AlignedData): void {
    this.data = data;
    this.calls += 1;
  }

  setSeriesShown(seriesIdx: number, show: boolean): void {
    this.shown.set(seriesIdx, show);
  }

  destroy(): void {
    this.destroyed = true;
  }
}

export class AdapterHub {
  readonly byId = new Map<string, RecordingAdapter>();
  readonly modes = new Map<string, SignalMode>();

  create = (id: string, mode: SignalMode): ScopeAdapter => {
    const adapter = new RecordingAdapter();
    this.byId.set(id, adapter);
    this.modes.set(id, mode);
    return adapter;
  };
}

export function mockFrame(
  seq: number,
  signals: FrameSignal[],
  options: { t0?: number; t1?: number; window?: Frame['window'] } = {},
): Frame {
  return {
    kind: 'frame',
    seq,
    t0: options.t0 ?? seq * 0.04,
    t1: options.t1 ?? (seq + 1) * 0.04,
    signals,
    state: 'running',
    ...(options.window ? { window: options.window } : {}),
  };
}

export function valueSignal(id: string, t: number[], v: number[]): FrameSignal {
  return { id, t, v };
}

export function envelopeSignal(id: string, t: number[], min: number[], max: number[]): FrameSignal {
  return { id, t, min, max };
}

/** 两份不同 view 的语义用例在 T23；此处只构造最小合法 Semantic。 */
export function mockSemantic(
  probes: NonNullable<Semantic['config']['probes']>,
  lineIds: string[] = ['l1', 'l2'],
): Semantic {
  return {
    blocks: [],
    lines: lineIds.map((id) => ({
      id,
      from: { block: 'a', port: 'o' },
      to: { block: 'b', port: 'i' },
    })),
    boundaries: { inputs: [], constants: {} },
    config: {
      solver: { type: 'fixed-step-euler', h: 0.001, stop: 10 },
      probes,
    },
  };
}

export function defaultProbes(): NonNullable<Semantic['config']['probes']> {
  return [
    { id: 'p0', name: 'x0', signal: 'l1', enabled: true },
    { id: 'p1', name: 'x1', signal: 'l2', enabled: false },
  ];
}

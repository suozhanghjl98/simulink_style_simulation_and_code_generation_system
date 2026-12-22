/**
 * T22 运行控制：编译 / 运行 / 暂停 / 继续 / 单帧 / 停止 / set_param。
 *
 * 每个控制动作用 FrameChannel.send 发出 `{kind:"cmd",seq,cmd}`，等待
 * `{kind:"ack",seq}`；`kind` 区分帧与命令，帧交给订阅者，本卡不绘图。
 * set_param 的非法目标在本地拒绝（不发送、不消耗 seq），合法目标的生效
 * 时机由服务端 ack（帧边界）保证，并在结果中标注 effectiveAt。
 */
import { makeDiagnostic, type ExecutablePlan, type SetParamResult } from '@ode/contracts';
import { FrameChannel } from './frameChannel';
import {
  normalizeInputSources,
  validateSetParamTarget,
  type InputSourceSpec,
  type TunableInput,
} from './inputSources';
import type { AckResult, FrameChannelOptions, FrameListener } from './types';

export interface RunControllerOptions extends Partial<Omit<FrameChannelOptions, 'url'>> {
  /** 已构造的通道；给出时忽略 url 与通道选项。 */
  channel?: FrameChannel;
  url?: string;
  /** 可调输入源白名单（ExecutablePlan.inputSources 语义）。 */
  inputSources?: InputSourceSpec;
  plan?: Pick<ExecutablePlan, 'inputSources'>;
}

/** set_param 结果：冻结的 SetParamResult + 因果序号。 */
export type ParamChangeResult = SetParamResult & { seq?: number };

export class RunController {
  readonly channel: FrameChannel;
  private allowed: Map<string, TunableInput>;

  constructor(options: RunControllerOptions) {
    if (options.channel) {
      this.channel = options.channel;
    } else {
      if (!options.url) {
        throw new Error('RunController requires { channel } or { url }');
      }
      const { url, ...channelOptions } = options;
      this.channel = new FrameChannel({
        ...channelOptions,
        url,
      });
    }
    this.allowed = normalizeInputSources(options.plan ?? options.inputSources);
  }

  get tunableNames(): string[] {
    return [...this.allowed.keys()].sort();
  }

  get lastAckSeq(): number {
    return this.channel.lastAckSeq;
  }

  get seq(): number {
    return this.channel.seq;
  }

  connect(): this {
    this.channel.connect();
    return this;
  }

  /** 编译产物更新后刷新白名单；只认 inputSources，不读 view、不做语义推导。 */
  setPlan(plan: Pick<ExecutablePlan, 'inputSources'>): void {
    this.allowed = normalizeInputSources(plan);
  }

  setInputSources(spec: InputSourceSpec): void {
    this.allowed = normalizeInputSources(spec);
  }

  compile(): Promise<AckResult> {
    return this.channel.send('compile');
  }

  /** 空/缺省表示不限；非法值本地拒绝，不发送也不消耗 seq。 */
  run(stop?: number): Promise<AckResult> {
    if (stop === undefined) return this.channel.send('run');
    if (!Number.isFinite(stop) || stop <= 0) {
      return Promise.resolve({
        seq: this.seq,
        ok: false,
        diagnostic: makeDiagnostic('E_PARAM', 'stop time must be a finite positive number', '/stop'),
      });
    }
    return this.channel.send('run', { stop });
  }

  pause(): Promise<AckResult> {
    return this.channel.send('pause');
  }

  resume(): Promise<AckResult> {
    return this.channel.send('resume');
  }

  /** 单帧推进（02 号 1.4.1 的"单帧"）。 */
  singleFrame(): Promise<AckResult> {
    return this.channel.send('single-frame');
  }

  stop(): Promise<AckResult> {
    return this.channel.send('stop');
  }

  /** 只作用于可调输入源；非法目标本地拒绝，合法目标在帧边界生效。 */
  async setParam(name: string, value: number): Promise<ParamChangeResult> {
    const diagnostic = validateSetParamTarget(name, value, this.allowed);
    if (diagnostic) return { ok: false, diagnostic };
    const ack = await this.channel.send('set_param', { name, value });
    return {
      ok: ack.ok,
      seq: ack.seq,
      ...(ack.ok ? { effectiveAt: 'frame-boundary' as const } : {}),
      ...(ack.diagnostic ? { diagnostic: ack.diagnostic } : {}),
    };
  }

  onFrame(listener: FrameListener): () => void {
    return this.channel.onFrame(listener);
  }

  close(): void {
    this.channel.close();
  }
}

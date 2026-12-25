// @vitest-environment jsdom
/** T22 运行控制 UI：按钮/表单折成 cmd，诊断回显，无绘图与语义计算。 */
import { WebSocket as WsWebSocket } from 'ws';
import type { Diagnostic, SolverConfig } from '@ode/contracts';
import { MockRuntimeServer } from './mockRuntimeServer';
import { createRunControlPanel } from './panel';
import { RunController } from './runController';
import type { SocketFactory, SocketLike } from './types';

const createSocket: SocketFactory = (url: string): SocketLike =>
  new WsWebSocket(url) as unknown as SocketLike;

function click(button: Element): void {
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('createRunControlPanel', () => {
  let server: MockRuntimeServer;
  let controller: RunController;

  beforeEach(async () => {
    document.body.replaceChildren();
    server = await MockRuntimeServer.start({ frameBeforeAck: false });
    controller = new RunController({
      url: server.url,
      createSocket,
      reconnectDelayMs: 20,
      inputSources: ['u'],
    });
    controller.connect();
    await controller.channel.waitForOpen();
  });

  afterEach(async () => {
    controller.close();
    await server.close();
    document.body.replaceChildren();
  });

  it('五个按钮与 cmd 一一对应，状态回显 ack.seq', async () => {
    const diagnostics: Diagnostic[] = [];
    const panel = createRunControlPanel(controller, {
      onDiagnostic: (d) => diagnostics.push(d),
    });
    document.body.appendChild(panel.element);
    const buttons = Array.from(panel.element.querySelectorAll('button[data-cmd]'));
    expect(buttons.map((b) => b.getAttribute('data-cmd'))).toEqual([
      'run',
      'pause',
      'resume',
      'single-frame',
      'stop',
      'set_param',
    ]);
    for (const button of buttons.slice(0, 5)) click(button);
    await vi.waitFor(() => expect(server.commands.length).toBe(5), {
      interval: 2,
      timeout: 3000,
    });
    expect(server.commands.map((e) => e.message.cmd)).toEqual([
      'run',
      'pause',
      'resume',
      'single-frame',
      'stop',
    ]);
    await vi.waitFor(() => expect(panel.status.textContent).toContain('ack.seq=5'), {
      interval: 2,
      timeout: 3000,
    });
    expect(diagnostics).toEqual([]);
    panel.dispose();
    expect(panel.element.childElementCount).toBe(0);
  });

  it('停止时间输入：初值来自 stopTime，run 携带 stop 并回显停止时刻；清空表示不限', async () => {
    const panel = createRunControlPanel(controller, { stopTime: 0.3 });
    document.body.appendChild(panel.element);
    const input = panel.element.querySelector('[data-testid="stop-time"]') as HTMLInputElement;
    const runButton = panel.element.querySelector('button[data-cmd="run"]') as HTMLElement;
    expect(input.type).toBe('number');
    expect(input.step).toBe('any');
    expect(input.value).toBe('0.3');
    expect(panel.element.textContent).toContain('停止时间 t');

    click(runButton);
    await vi.waitFor(() => expect(server.commands.length).toBe(1), {
      interval: 2,
      timeout: 3000,
    });
    expect(server.commands[0].message).toMatchObject({ kind: 'cmd', cmd: 'run', stop: 0.3 });
    await vi.waitFor(() => expect(panel.status.textContent).toContain('停止于 t=0.3'), {
      interval: 2,
      timeout: 3000,
    });
    expect(panel.status.textContent).toContain('run ack.seq=1');

    input.value = '';
    click(runButton);
    await vi.waitFor(() => expect(server.commands.length).toBe(2), {
      interval: 2,
      timeout: 3000,
    });
    expect('stop' in server.commands[1].message).toBe(false);
  });

  it('停止时间非法值给出可见错误状态且不发送；非正初值输入框为空', async () => {
    const diagnostics: Diagnostic[] = [];
    const errors: Error[] = [];
    const panel = createRunControlPanel(controller, {
      stopTime: 0,
      onDiagnostic: (d) => diagnostics.push(d),
      onError: (e) => errors.push(e),
    });
    document.body.appendChild(panel.element);
    const input = panel.element.querySelector('[data-testid="stop-time"]') as HTMLInputElement;
    const runButton = panel.element.querySelector('button[data-cmd="run"]') as HTMLElement;
    expect(input.value).toBe('');

    input.value = '-1';
    click(runButton);
    expect(panel.status.textContent).toContain('停止时间');
    expect(panel.status.textContent).toContain('有限正数');
    expect(server.commands.length).toBe(0);
    expect(controller.seq).toBe(0);
    expect(diagnostics[0].code).toBe('E_PARAM');
    expect(errors).toHaveLength(1);
  });

  it('set_param 表单：可调源发送命令，非法目标本地拒绝并回显诊断', async () => {
    const diagnostics: Diagnostic[] = [];
    const panel = createRunControlPanel(controller, {
      onDiagnostic: (d) => diagnostics.push(d),
    });
    document.body.appendChild(panel.element);
    const name = panel.element.querySelector('[data-testid="param-name"]') as HTMLInputElement;
    const value = panel.element.querySelector('[data-testid="param-value"]') as HTMLInputElement;
    const setButton = panel.element.querySelector('button[data-cmd="set_param"]') as HTMLElement;

    name.value = 'u';
    value.value = '3.5';
    click(setButton);
    await vi.waitFor(() => expect(server.commands.length).toBe(1), {
      interval: 2,
      timeout: 3000,
    });
    expect(server.commands[0].message).toMatchObject({
      kind: 'cmd',
      cmd: 'set_param',
      name: 'u',
      value: 3.5,
    });
    await vi.waitFor(() => expect(panel.status.textContent).toContain('生效于帧边界'), {
      interval: 2,
      timeout: 3000,
    });

    name.value = 'kp';
    click(setButton);
    await vi.waitFor(() => expect(panel.status.textContent).toContain('可调输入源'), {
      interval: 2,
      timeout: 3000,
    });
    expect(server.commands.length).toBe(1); // 非法目标未发送
    expect(diagnostics.length).toBe(1);
    expect(diagnostics[0].code).toBe('E_PARAM');
    expect(controller.seq).toBe(1);
  });

  it('求解器设置：类型/容差/最小最大步长回调；非法步长区间本地拒绝', () => {
    const changes: SolverConfig[] = [];
    const diagnostics: Diagnostic[] = [];
    const panel = createRunControlPanel(controller, {
      initialSolver: { type: 'ode45', absTol: 1e-5, relTol: 1e-4, minStep: 1e-5, maxStep: 0.02 },
      onSolverConfigChange: (config) => changes.push(config),
      onDiagnostic: (d) => diagnostics.push(d),
    });
    document.body.appendChild(panel.element);
    const q = (id: string): HTMLInputElement | HTMLSelectElement =>
      panel.element.querySelector(`[data-testid="${id}"]`) as HTMLInputElement | HTMLSelectElement;
    expect(q('solver-type').value).toBe('ode45');
    expect(panel.element.querySelector('[data-testid="solver-h"]')).toBeNull();
    expect(panel.element.querySelector('[data-testid="solver-step-auto"]')?.textContent).toContain('自动');
    expect(q('solver-abs-tol').value).toBe('0.00001');
    expect(q('solver-rel-tol').value).toBe('0.0001');
    expect(Array.from((q('solver-type') as HTMLSelectElement).options).map((o) => o.value)).toEqual([
      'ode45', 'ode23', 'ode113', 'ode15s', 'ode23s', 'ode23t', 'ode23tb', 'odeN',
    ]);
    // 自适应求解器：容差/步长边界可用，odeN 阶数禁用
    expect((q('solver-abs-tol') as HTMLInputElement).disabled).toBe(false);
    expect((q('solver-rel-tol') as HTMLInputElement).disabled).toBe(false);
    expect((q('solver-min-step') as HTMLInputElement).disabled).toBe(false);
    expect((q('solver-max-step') as HTMLInputElement).disabled).toBe(false);
    expect((q('solver-order') as HTMLInputElement).disabled).toBe(true);

    q('solver-type').value = 'ode23';
    q('solver-type').dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({
      type: 'ode23', absTol: 1e-5, relTol: 1e-4, minStep: 1e-5, maxStep: 0.02,
    });
    expect(changes.at(-1)?.h).toBeUndefined();

    // 最小步长大于最大步长：本地拒绝并回显诊断，不回调
    q('solver-min-step').value = '0.05';
    q('solver-min-step').dispatchEvent(new Event('change'));
    expect(changes).toHaveLength(1);
    expect(diagnostics.at(-1)?.code).toBe('E_PARAM');
    expect(panel.status.textContent).toContain('最小步长');

    q('solver-type').value = 'odeN';
    q('solver-type').dispatchEvent(new Event('change'));
    // odeN 非自适应：仅步长与阶数可用，容差/步长边界禁用
    expect((q('solver-abs-tol') as HTMLInputElement).disabled).toBe(true);
    expect((q('solver-rel-tol') as HTMLInputElement).disabled).toBe(true);
    expect((q('solver-min-step') as HTMLInputElement).disabled).toBe(true);
    expect((q('solver-max-step') as HTMLInputElement).disabled).toBe(true);
    expect((q('solver-order') as HTMLInputElement).disabled).toBe(false);
    q('solver-order').value = '3';
    q('solver-order').dispatchEvent(new Event('change'));
    const last = changes.at(-1);
    expect(last).toMatchObject({ type: 'odeN', order: 3 });
    expect(last?.h).toBeUndefined();
    expect(last?.absTol).toBeUndefined();
    expect(last?.relTol).toBeUndefined();
    expect(last?.minStep).toBeUndefined();
    expect(last?.maxStep).toBeUndefined();
    panel.dispose();
  });

  it('fixed-step-euler：容差/步长边界/阶数全部禁用，界面不提供步长输入', () => {
    const changes: SolverConfig[] = [];
    const panel = createRunControlPanel(controller, {
      initialSolver: { type: 'fixed-step-euler' },
      onSolverConfigChange: (config) => changes.push(config),
    });
    document.body.appendChild(panel.element);
    const q = (id: string): HTMLInputElement | HTMLSelectElement =>
      panel.element.querySelector(`[data-testid="${id}"]`) as HTMLInputElement | HTMLSelectElement;
    expect(panel.element.querySelector('[data-testid="solver-h"]')).toBeNull();
    for (const id of ['solver-abs-tol', 'solver-rel-tol', 'solver-min-step', 'solver-max-step', 'solver-order']) {
      expect((q(id) as HTMLInputElement).disabled, id).toBe(true);
    }
    q('solver-type').value = 'ode45';
    q('solver-type').dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode45', absTol: 1e-6, relTol: 1e-3 });
    expect(changes.at(-1)?.h).toBeUndefined();
    expect(changes.at(-1)?.adaptiveRollback).toBe(true);
    panel.dispose();
  });

  it('自适应回退选项：可切换启用/禁用并随 SolverConfig 下发，非自适应求解器禁用', () => {
    const changes: SolverConfig[] = [];
    const panel = createRunControlPanel(controller, {
      initialSolver: { type: 'ode45', adaptiveRollback: false },
      onSolverConfigChange: (config) => changes.push(config),
    });
    document.body.appendChild(panel.element);
    const q = (id: string): HTMLSelectElement =>
      panel.element.querySelector(`[data-testid="${id}"]`) as HTMLSelectElement;
    const rollback = q('solver-adaptive-rollback');
    expect(rollback.value).toBe('false');
    expect(rollback.disabled).toBe(false);

    rollback.value = 'true';
    rollback.dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode45', adaptiveRollback: true });

    rollback.value = 'false';
    rollback.dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode45', adaptiveRollback: false });

    q('solver-type').value = 'odeN';
    q('solver-type').dispatchEvent(new Event('change'));
    expect(rollback.disabled).toBe(true);
    expect(changes.at(-1)).toMatchObject({ type: 'odeN' });
    expect(changes.at(-1)?.adaptiveRollback).toBeUndefined();
    panel.dispose();
  });

  it('停止时间随求解器设置回调持久化，清空时下发 undefined，且保留未展示的 precisionMode', () => {
    const changes: SolverConfig[] = [];
    const diagnostics: Diagnostic[] = [];
    const panel = createRunControlPanel(controller, {
      initialSolver: { type: 'ode45', stop: 1, precisionMode: 'fast' },
      onSolverConfigChange: (config) => changes.push(config),
      onDiagnostic: (d) => diagnostics.push(d),
    });
    document.body.appendChild(panel.element);
    const q = (id: string): HTMLInputElement | HTMLSelectElement =>
      panel.element.querySelector(`[data-testid="${id}"]`) as HTMLInputElement | HTMLSelectElement;

    q('stop-time').value = '3.5';
    q('stop-time').dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode45', stop: 3.5, precisionMode: 'fast' });

    q('solver-type').value = 'ode23';
    q('solver-type').dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode23', stop: 3.5, precisionMode: 'fast' });

    q('stop-time').value = '';
    q('stop-time').dispatchEvent(new Event('change'));
    expect(changes.at(-1)).toMatchObject({ type: 'ode23', stop: undefined, precisionMode: 'fast' });

    q('stop-time').value = '-2';
    q('stop-time').dispatchEvent(new Event('change'));
    expect(diagnostics.at(-1)?.code).toBe('E_PARAM');
    expect(changes).toHaveLength(3);
    panel.dispose();
  });
});

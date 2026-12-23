/**
 * T22 运行控制 UI：与 RunController 一一对应的按钮与 set_param 表单。
 * 用原生 DOM 构建（不引入 JSX / @xyflow/react，不触碰 ModelDocument）。
 */
import { makeDiagnostic, type Diagnostic } from '@ode/contracts';
import type { AckResult } from './types';
import type { RunController } from './runController';

export interface RunControlPanel {
  readonly element: HTMLElement;
  readonly status: HTMLElement;
  dispose(): void;
}

type Action = 'compile' | 'run' | 'pause' | 'resume' | 'singleFrame' | 'stop';

const BUTTONS: ReadonlyArray<{ action: Action; cmd: string; label: string }> = [
  { action: 'compile', cmd: 'compile', label: '编译' },
  { action: 'run', cmd: 'run', label: '运行' },
  { action: 'pause', cmd: 'pause', label: '暂停' },
  { action: 'resume', cmd: 'resume', label: '继续' },
  { action: 'singleFrame', cmd: 'single-frame', label: '单帧' },
  { action: 'stop', cmd: 'stop', label: '停止' },
];

export interface RunControlPanelOptions {
  document?: Document;
  /** 停止时间初值；缺省/非正数表示不限（输入框为空） */
  stopTime?: number;
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  onError?: (error: Error) => void;
  /** 控制动作 ack 后的通知（装配层据此在作业切换时重置显示层状态） */
  onAction?: (cmd: string, ack: AckResult) => void;
  /** 发送 compile / run 前先把前端模型同步到后端（保存语义/视图） */
  beforeAction?: (action: 'compile' | 'run') => Promise<void> | void;
}

export function createRunControlPanel(
  controller: RunController,
  options: RunControlPanelOptions = {},
): RunControlPanel {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createRunControlPanel requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'run-controls');

  const status = doc.createElement('div');
  status.setAttribute('data-testid', 'control-status');
  status.textContent = 'idle';

  const bar = doc.createElement('div');

  const stopLabel = doc.createElement('label');
  stopLabel.textContent = '停止时间 t';
  const stopInput = doc.createElement('input');
  stopInput.type = 'number';
  stopInput.step = 'any';
  stopInput.setAttribute('data-testid', 'stop-time');
  if (options.stopTime !== undefined && Number.isFinite(options.stopTime) && options.stopTime > 0) {
    stopInput.value = String(options.stopTime);
  }
  stopLabel.appendChild(stopInput);
  bar.appendChild(stopLabel);

  for (const { action, cmd, label } of BUTTONS) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('data-cmd', cmd);
    button.addEventListener('click', () => {
      // run 的停止时间先在本地校验：非法值立即给出可见诊断，不触发后端同步/命令
      if (action === 'run') {
        const raw = stopInput.value.trim();
        if (raw !== '') {
          const parsed = Number(raw);
          if (!Number.isFinite(parsed) || parsed <= 0) {
            status.textContent = 'run 停止时间必须是有限正数';
            const err = new Error('stop time must be a finite positive number');
            options.onDiagnostic?.(makeDiagnostic('E_PARAM', err.message, '/stop'));
            options.onError?.(err);
            return;
          }
        }
      }
      const execute = (): void => {
        let pending: Promise<AckResult>;
        let successSuffix = '';
        if (action === 'run') {
          const raw = stopInput.value.trim();
          if (raw === '') {
            pending = controller.run();
          } else {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed) || parsed <= 0) {
              status.textContent = 'run 停止时间必须是有限正数';
              const err = new Error('stop time must be a finite positive number');
              options.onDiagnostic?.(makeDiagnostic('E_PARAM', err.message, '/stop'));
              options.onError?.(err);
              return;
            }
            pending = controller.run(parsed);
            successSuffix = ` 停止于 t=${String(parsed)}`;
          }
        } else {
          pending = Promise.resolve(controller[action]());
        }
        void pending
          .then((ack) => {
            status.textContent = `${cmd} ack.seq=${ack.seq}${ack.ok ? successSuffix : ' 失败'}`;
            options.onAction?.(cmd, ack);
            if (ack.diagnostic) options.onDiagnostic?.(ack.diagnostic);
          })
          .catch((error: unknown) => {
            const err = error instanceof Error ? error : new Error(String(error));
            status.textContent = `${cmd} 失败：${err.message}`;
            options.onError?.(err);
          });
      };
      if (action === 'compile' || action === 'run') {
        let prepared: Promise<void> | void;
        try {
          prepared = options.beforeAction?.(action);
        } catch (error: unknown) {
          const err = error instanceof Error ? error : new Error(String(error));
          status.textContent = `${cmd} 失败：${err.message}`;
          options.onError?.(err);
          return;
        }
        if (prepared && typeof prepared.then === 'function') {
          status.textContent = '同步模型中…';
          void prepared.then(execute, (error: unknown) => {
            const err = error instanceof Error ? error : new Error(String(error));
            status.textContent = `${cmd} 失败：${err.message}`;
            options.onError?.(err);
          });
          return;
        }
      }
      execute();
    });
    bar.appendChild(button);
  }
  element.appendChild(bar);

  const form = doc.createElement('div');
  const nameInput = doc.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = '可调输入源名';
  nameInput.setAttribute('data-testid', 'param-name');
  const valueInput = doc.createElement('input');
  valueInput.type = 'number';
  valueInput.step = 'any';
  valueInput.setAttribute('data-testid', 'param-value');
  const setButton = doc.createElement('button');
  setButton.type = 'button';
  setButton.textContent = '设置参数';
  setButton.setAttribute('data-cmd', 'set_param');
  setButton.addEventListener('click', () => {
    const name = nameInput.value;
    const value = Number(valueInput.value);
    void Promise.resolve(controller.setParam(name, value))
      .then((result) => {
        if (result.ok) {
          status.textContent = `set_param ${name} 生效于帧边界 (ack.seq=${String(result.seq)})`;
        } else {
          const diagnostic = result.diagnostic;
          status.textContent = diagnostic?.message ?? `set_param ${name} 被拒绝`;
          if (diagnostic) options.onDiagnostic?.(diagnostic);
        }
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        status.textContent = `set_param ${name} 失败：${err.message}`;
        options.onError?.(err);
      });
  });
  form.appendChild(nameInput);
  form.appendChild(valueInput);
  form.appendChild(setButton);
  element.appendChild(form);

  element.appendChild(status);

  return {
    element,
    status,
    dispose() {
      element.replaceChildren();
    },
  };
}

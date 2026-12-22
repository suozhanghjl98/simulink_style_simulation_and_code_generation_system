/**
 * T22 运行控制 UI：与 RunController 一一对应的按钮与 set_param 表单。
 * 用原生 DOM 构建（不引入 JSX / @xyflow/react，不触碰 ModelDocument）。
 */
import type { Diagnostic } from '@ode/contracts';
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
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  onError?: (error: Error) => void;
  /** 控制动作 ack 后的通知（装配层据此在作业切换时重置显示层状态） */
  onAction?: (cmd: string, ack: AckResult) => void;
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
  for (const { action, cmd, label } of BUTTONS) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('data-cmd', cmd);
    button.addEventListener('click', () => {
      void Promise.resolve(controller[action]())
        .then((ack) => {
          status.textContent = `${cmd} ack.seq=${ack.seq}${ack.ok ? '' : ' 失败'}`;
          options.onAction?.(cmd, ack);
          if (ack.diagnostic) options.onDiagnostic?.(ack.diagnostic);
        })
        .catch((error: unknown) => {
          const err = error instanceof Error ? error : new Error(String(error));
          status.textContent = `${cmd} 失败：${err.message}`;
          options.onError?.(err);
        });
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

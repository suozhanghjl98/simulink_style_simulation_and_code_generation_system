/**
 * T22 运行控制 UI：与 RunController 一一对应的按钮与 set_param 表单。
 * 用原生 DOM 构建（不引入 JSX / @xyflow/react，不触碰 ModelDocument）。
 */
import {
  makeDiagnostic,
  SELECTABLE_SOLVER_TYPES,
  type Diagnostic,
  type SolverConfig,
} from '@ode/contracts';
import type { AckResult } from './types';
import type { RunController } from './runController';

export interface RunControlPanel {
  readonly element: HTMLElement;
  readonly status: HTMLElement;
  /** 文档整体替换（加载/新建工程）后同步求解器设置与停止时间控件 */
  syncSolverConfig(solver?: Partial<SolverConfig>): void;
  dispose(): void;
}

type Action = 'run' | 'pause' | 'resume' | 'singleFrame' | 'stop';

const BUTTONS: ReadonlyArray<{ action: Action; cmd: string; label: string }> = [
  { action: 'run', cmd: 'run', label: '运行' },
  { action: 'pause', cmd: 'pause', label: '暂停' },
  { action: 'resume', cmd: 'resume', label: '继续' },
  { action: 'singleFrame', cmd: 'single-frame', label: '单帧' },
  { action: 'stop', cmd: 'stop', label: '停止' },
];

/** 求解器是否支持自适应回退/容差/步长边界设置（非自适应求解器不适用） */
export function solverSupportsAdaptiveRollback(type: string): boolean {
  return type !== 'fixed-step-euler' && type !== 'odeN';
}

export interface RunControlPanelOptions {
  document?: Document;
  /** 停止时间初值；缺省/非正数表示不限（输入框为空） */
  stopTime?: number;
  onDiagnostic?: (diagnostic: Diagnostic) => void;
  onError?: (error: Error) => void;
  /** 控制动作 ack 后的通知（装配层据此在作业切换时重置显示层状态） */
  onAction?: (cmd: string, ack: AckResult) => void;
  /** 发送 run 前先把前端模型同步到后端（保存语义/视图）；编译由仿真页「编译与诊断」面板触发 */
  beforeAction?: (action: 'run') => Promise<void> | void;
  /** 求解器配置初值；缺省取 odeN/默认容差 */
  initialSolver?: Partial<SolverConfig>;
  /** 求解器类型 / 容差 / 步长变化回调（合法性已在面板内校验） */
  onSolverConfigChange?: (config: SolverConfig) => void;
}

export function createRunControlPanel(
  controller: RunController,
  options: RunControlPanelOptions = {},
): RunControlPanel {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('createRunControlPanel requires a DOM document');

  const element = doc.createElement('div');
  element.setAttribute('data-testid', 'run-controls');
  element.className = 'run-controls-grid';

  const status = doc.createElement('div');
  status.setAttribute('data-testid', 'control-status');
  status.className = 'run-status';
  status.textContent = 'idle';

  const bar = doc.createElement('div');
  bar.className = 'run-grid run-grid--actions';

  /* ----------------------------- 求解器设置 ----------------------------- */
  const solverFromPartial = (solver?: Partial<SolverConfig>): SolverConfig => ({
    type: solver?.type ?? 'odeN',
    ...(solver?.stop !== undefined ? { stop: solver.stop } : {}),
    ...(solver?.absTol !== undefined
      ? { absTol: solver.absTol }
      : solver?.tolerance !== undefined
        ? { absTol: solver.tolerance }
        : { absTol: 1e-6 }),
    relTol: solver?.relTol ?? 1e-3,
    minStep: solver?.minStep ?? 1e-6,
    maxStep: solver?.maxStep ?? 0.01,
    adaptiveRollback: solver?.adaptiveRollback ?? true,
    ...(solver?.order !== undefined ? { order: solver.order } : {}),
    ...(solver?.precisionMode !== undefined ? { precisionMode: solver.precisionMode } : {}),
  });
  const initial = solverFromPartial(options.initialSolver);

  const solverBox = doc.createElement('div');
  solverBox.setAttribute('data-testid', 'solver-settings');
  solverBox.className = 'run-section';
  const solverTitle = doc.createElement('h3');
  solverTitle.className = 'run-section-title';
  solverTitle.textContent = '求解器设置';
  solverBox.appendChild(solverTitle);
  const solverGrid = doc.createElement('div');
  solverGrid.className = 'run-grid run-grid--solver';
  solverBox.appendChild(solverGrid);

  const field = (labelText: string, control: HTMLElement, extraClass = ''): HTMLLabelElement => {
    const label = doc.createElement('label');
    label.className = extraClass ? `run-field ${extraClass}` : 'run-field';
    label.textContent = labelText;
    label.appendChild(control);
    return label;
  };

  const solverSelect = doc.createElement('select');
  solverSelect.setAttribute('data-testid', 'solver-type');
  const types: string[] = [...SELECTABLE_SOLVER_TYPES];
  const currentType = String(initial.type ?? 'odeN');
  if (!types.includes(currentType)) types.unshift(currentType);
  for (const type of types) {
    const option = doc.createElement('option');
    option.value = type;
    option.textContent = type === 'odeN' ? 'odeN (non-adaptive)' : type;
    solverSelect.appendChild(option);
  }
  solverSelect.value = currentType;
  solverGrid.appendChild(field('求解器', solverSelect, 'run-field--full'));

  const numberInput = (testid: string, value: number | undefined): HTMLInputElement => {
    const input = doc.createElement('input');
    input.type = 'number';
    input.step = 'any';
    input.setAttribute('data-testid', testid);
    if (value !== undefined && Number.isFinite(value)) input.value = String(value);
    return input;
  };
  const absInput = numberInput('solver-abs-tol', initial.absTol);
  const relInput = numberInput('solver-rel-tol', initial.relTol);
  const minInput = numberInput('solver-min-step', initial.minStep);
  const maxInput = numberInput('solver-max-step', initial.maxStep);
  const orderInput = numberInput('solver-order', initial.order ?? 4);
  const rollbackSelect = doc.createElement('select');
  rollbackSelect.setAttribute('data-testid', 'solver-adaptive-rollback');
  for (const [value, label] of [
    ['true', '启用（自适应步长，失败试探步回退重算）'],
    ['false', '禁用（不回退，按 MaxStep 定步长推进）'],
  ] as const) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    rollbackSelect.appendChild(option);
  }
  rollbackSelect.value = initial.adaptiveRollback === false ? 'false' : 'true';
  const autoStepField = doc.createElement('div');
  autoStepField.className = 'run-field run-field--full run-field-auto';
  autoStepField.setAttribute('data-testid', 'solver-step-auto');
  autoStepField.textContent = '离散步长 h：自动（仅离散系统；由离散模块的最小采样周期确定，纯连续系统不使用）';
  solverGrid.appendChild(autoStepField);
  solverGrid.appendChild(field('自适应回退', rollbackSelect, 'run-field--full'));
  solverGrid.appendChild(field('odeN 阶数 (1-4)', orderInput));
  solverGrid.appendChild(field('绝对容差 AbsTol', absInput));
  solverGrid.appendChild(field('相对容差 RelTol', relInput));
  solverGrid.appendChild(field('最小步长 MinStep', minInput));
  solverGrid.appendChild(field('最大步长 MaxStep', maxInput));

  const usesTolerances = solverSupportsAdaptiveRollback;
  const usesStepBounds = usesTolerances;
  const usesOrder = (type: string): boolean => type === 'odeN';

  /** 按当前求解器禁用无效参数，并给出原因提示 */
  const applySolverFieldState = (type: string): void => {
    const setDisabled = (control: HTMLInputElement | HTMLSelectElement, disabled: boolean, reason: string): void => {
      control.disabled = disabled;
      if (disabled) control.title = reason;
      else control.removeAttribute('title');
    };
    const toleranceReason = '当前求解器不使用容差参数';
    const boundsReason = '当前求解器不使用最小/最大步长';
    const orderReason = '仅 odeN 支持设置阶数';
    const rollbackReason = '当前求解器为非自适应，不使用自适应回退';
    setDisabled(absInput, !usesTolerances(type), toleranceReason);
    setDisabled(relInput, !usesTolerances(type), toleranceReason);
    setDisabled(minInput, !usesStepBounds(type), boundsReason);
    setDisabled(maxInput, !usesStepBounds(type), boundsReason);
    setDisabled(orderInput, !usesOrder(type), orderReason);
    setDisabled(rollbackSelect, !usesTolerances(type), rollbackReason);
  };

  let lastSolver = initial;
  const emitSolverChange = (): void => {
    const type = solverSelect.value;
    applySolverFieldState(type);
    const reject = (message: string, pointer: string): void => {
      status.textContent = message;
      options.onDiagnostic?.(makeDiagnostic('E_PARAM', message, pointer));
    };
    const rawStop = stopInput.value.trim();
    const stop = rawStop === '' ? undefined : Number(rawStop);
    if (stop !== undefined && (!Number.isFinite(stop) || stop <= 0)) {
      return reject('停止时间必须是有限正数', '/solverConfig/stop');
    }
    // h 由编译器按离散模块最小采样周期自动推导，界面不再手工设置
    const next: SolverConfig = {
      ...(lastSolver.precisionMode !== undefined ? { precisionMode: lastSolver.precisionMode } : {}),
      type,
      ...(stop === undefined ? { stop: undefined } : { stop }),
    };
    if (usesTolerances(type)) {
      const absTol = Number(absInput.value);
      const relTol = Number(relInput.value);
      if (!Number.isFinite(absTol) || absTol <= 0) return reject('绝对容差必须为正数', '/solverConfig/absTol');
      if (!Number.isFinite(relTol) || relTol <= 0) return reject('相对容差必须为正数', '/solverConfig/relTol');
      next.absTol = absTol;
      next.relTol = relTol;
      next.adaptiveRollback = rollbackSelect.value !== 'false';
    }
    if (usesStepBounds(type)) {
      const minStep = Number(minInput.value);
      const maxStep = Number(maxInput.value);
      if (!Number.isFinite(minStep) || minStep <= 0) return reject('最小步长必须为正数', '/solverConfig/minStep');
      if (!Number.isFinite(maxStep) || maxStep <= 0) return reject('最大步长必须为正数', '/solverConfig/maxStep');
      if (minStep > maxStep) return reject('最小步长不能大于最大步长', '/solverConfig/minStep');
      next.minStep = minStep;
      next.maxStep = maxStep;
    }
    if (usesOrder(type)) {
      const order = Number(orderInput.value);
      if (!Number.isInteger(order) || order < 1 || order > 4) {
        return reject('odeN 阶数必须是 1..4 的整数', '/solverConfig/order');
      }
      next.order = order;
    }
    lastSolver = next;
    status.textContent = `求解器：${type === 'odeN' ? 'odeN (non-adaptive)' : type}`;
    options.onSolverConfigChange?.(next);
  };
  applySolverFieldState(solverSelect.value);
  for (const control of [solverSelect, absInput, relInput, minInput, maxInput, orderInput, rollbackSelect]) {
    control.addEventListener('change', emitSolverChange);
  }
  element.appendChild(solverBox);

  const stopLabel = doc.createElement('label');
  stopLabel.className = 'run-field run-field--full';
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

  // 停止时间属于求解器配置：输入变化即写回语义文档，保存工程时不会丢失
  stopInput.addEventListener('change', () => {
    const raw = stopInput.value.trim();
    const stop = raw === '' ? undefined : Number(raw);
    if (stop !== undefined && (!Number.isFinite(stop) || stop <= 0)) {
      status.textContent = '停止时间必须是有限正数';
      options.onDiagnostic?.(makeDiagnostic('E_PARAM', '停止时间必须是有限正数', '/stop'));
      return;
    }
    lastSolver = {
      ...lastSolver,
      ...(stop === undefined ? { stop: undefined } : { stop }),
    };
    options.onSolverConfigChange?.(lastSolver);
  });

  /** 加载 / 新建工程替换文档后，把面板控件同步到新文档的求解器配置 */
  const syncSolverConfig = (solver?: Partial<SolverConfig>): void => {
    const next = solverFromPartial(solver);
    if (!types.includes(next.type)) types.unshift(next.type);
    solverSelect.value = next.type;
    absInput.value = String(next.absTol);
    relInput.value = String(next.relTol);
    minInput.value = String(next.minStep);
    maxInput.value = String(next.maxStep);
    orderInput.value = String(next.order ?? 4);
    rollbackSelect.value = next.adaptiveRollback === false ? 'false' : 'true';
    stopInput.value =
      next.stop !== undefined && Number.isFinite(next.stop) && next.stop > 0 ? String(next.stop) : '';
    applySolverFieldState(next.type);
    lastSolver = next;
    status.textContent = 'idle';
  };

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
      if (action === 'run') {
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
  const actionSection = doc.createElement('div');
  actionSection.className = 'run-section';
  const actionTitle = doc.createElement('h3');
  actionTitle.className = 'run-section-title';
  actionTitle.textContent = '运行控制';
  actionSection.appendChild(actionTitle);
  actionSection.appendChild(bar);
  element.appendChild(actionSection);

  const form = doc.createElement('div');
  form.className = 'run-section';
  const formTitle = doc.createElement('h3');
  formTitle.className = 'run-section-title';
  formTitle.textContent = '可调参数';
  form.appendChild(formTitle);
  const formGrid = doc.createElement('div');
  formGrid.className = 'run-grid run-grid--param';
  form.appendChild(formGrid);

  const nameField = doc.createElement('label');
  nameField.className = 'run-field';
  nameField.textContent = '参数名';
  const nameInput = doc.createElement('input');
  nameInput.type = 'text';
  nameInput.placeholder = '可调输入源名';
  nameInput.setAttribute('data-testid', 'param-name');
  nameField.appendChild(nameInput);
  const valueField = doc.createElement('label');
  valueField.className = 'run-field';
  valueField.textContent = '参数值';
  const valueInput = doc.createElement('input');
  valueInput.type = 'number';
  valueInput.step = 'any';
  valueInput.setAttribute('data-testid', 'param-value');
  valueField.appendChild(valueInput);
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
  formGrid.appendChild(nameField);
  formGrid.appendChild(valueField);
  formGrid.appendChild(setButton);
  element.appendChild(form);

  element.appendChild(status);

  return {
    element,
    status,
    syncSolverConfig,
    dispose() {
      element.replaceChildren();
    },
  };
}

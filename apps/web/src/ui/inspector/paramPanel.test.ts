// @vitest-environment jsdom
/** T20 参数面板：Schema 驱动、uiSchema 仅外观、调参产生纯语义 Command */
import { act } from 'react';
import type { BlockSpec, Command } from '@ode/contracts';
import {
  COMPUTE_SPEC,
  GOTO_SPEC,
  INTEGRATOR_SPEC,
  SIGNAL_READ_SPEC,
  SIGNAL_WRITE_SPEC,
  UNIT_DELAY_SPEC,
  ZOH_SPEC,
} from '../../../../../packages/blockspecs/src/index';
import { assertAppearanceOnlyUiSchema, appearanceUiSchema } from './appearance';
import { createParamPanel, fieldFromDiagnosticPath } from './paramPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string, eventName = 'input'): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event(eventName, { bubbles: true }));
  });
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function setup(spec = INTEGRATOR_SPEC, params: Record<string, unknown> = { x0: 0 }) {
  const commands: Command[] = [];
  let panel!: ReturnType<typeof createParamPanel>;
  act(() => {
    panel = createParamPanel({
      spec,
      blockId: 'b1',
      params,
      dispatch: (cmd) => commands.push(cmd),
    });
    document.body.appendChild(panel.element);
  });
  return {
    commands,
    panel,
    dispose() {
      act(() => panel.dispose());
      document.body.replaceChildren();
    },
  };
}

describe('createParamPanel（rjsf by BlockSpec.params）', () => {
  it('字段完全来自 Schema properties，uiSchema 只含外观键', () => {
    const { panel, dispose } = setup();
    expect(panel.schema).toBe(INTEGRATOR_SPEC.params);
    expect(panel.element.querySelector('#root_x0')).not.toBeNull();
    expect((panel.element.querySelector('#root_x0') as HTMLInputElement).type).toBe('number');
    for (const key of Object.keys(panel.uiSchema)) {
      expect(key === 'ui:order' || key === 'ui:submitButtonOptions' || !key.includes(':')).toBe(true);
    }
    expect(appearanceUiSchema(ZOH_SPEC)['ui:order']).toEqual(['ts']);
    const computeUi = appearanceUiSchema(COMPUTE_SPEC);
    expect(computeUi['ui:order']).toEqual(['body', 'bodySource', 'scriptFile', 'language']);
    expect((computeUi.body as Record<string, unknown>)['ui:widget']).toBe('hidden');
    expect((computeUi.bodySource as Record<string, unknown>)['ui:widget']).toBe('hidden');
    expect((computeUi.scriptFile as Record<string, unknown>)['ui:widget']).toBe('hidden');
    expect((computeUi.language as Record<string, unknown> | undefined)?.['ui:widget']).not.toBe(
      'hidden',
    );
    dispose();
  });

  it('调参只产生一条 target=semantic 的 set-param Command，不含 view/几何', () => {
    const { commands, panel, dispose } = setup();
    const input = panel.element.querySelector('#root_x0') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setValue?.call(input, '2.5');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { x0: 2.5 } },
    });
    const payload = commands[0].payload as { blockId: string; params: Record<string, unknown> };
    expect(Object.keys(payload).sort()).toEqual(['blockId', 'params']);
    expect(Object.keys(payload.params)).toEqual(['x0']);
    expect('view' in payload).toBe(false);
    dispose();
  });

  it('setParams 外部回写不产生 Command；uiSchema 语义改写被拒绝', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 'default' });
    act(() => panel.setParams({ ts: 0.1 }));
    expect(commands).toEqual([]);
    expect(() => assertAppearanceOnlyUiSchema({ properties: { x0: { type: 'number' } } })).toThrow(
      /不得改写 Schema 语义键/,
    );
    expect(() => assertAppearanceOnlyUiSchema({ x0: { 'ui:placeholder': '初值' } })).not.toThrow();
    expect(() =>
      createParamPanel({
        spec: INTEGRATOR_SPEC,
        blockId: 'b1',
        params: {},
        dispatch: () => {},
        uiSchema: { required: ['x0'] },
      }),
    ).toThrow(/不得改写 Schema 语义键/);
    dispose();
  });

  it('挂载时 rjsf 自动补默认值不产生 set-param（新加块不污染历史/语义）', () => {
    const { commands, dispose } = setup(UNIT_DELAY_SPEC, {});
    expect(commands).toEqual([]);
    dispose();
  });

  it('用户编辑后外部回写先前值仍能同步表单并保留焦点', () => {
    const { commands, panel, dispose } = setup(INTEGRATOR_SPEC, { x0: 1 });
    const input = panel.element.querySelector('#root_x0') as HTMLInputElement;
    input.focus();
    setInputValue(input, '5');
    expect(commands).toHaveLength(1);
    expect(input.value).toBe('5');
    act(() => panel.setParams({ x0: 1 }));
    expect(input.value).toBe('1');
    expect(panel.element.querySelector('#root_x0')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(commands).toHaveLength(1);
    dispose();
  });

  it('ZOH 的 ts oneOf 选项有明确标题，选 default 时无冗余下拉，切到指定周期后可输入正数', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 'default' });
    const selector = panel.element.querySelector(
      '#root_ts__oneof_select',
    ) as HTMLSelectElement | null;
    expect(selector).not.toBeNull();
    expect(Array.from(selector!.options).map((option) => option.textContent)).toEqual([
      '指定周期',
      '使用 default',
      '参数引用',
    ]);
    // 选「使用 default」时下面不再出现可见的下拉菜单（只有 oneOf 分支选择器一个 select）
    expect(panel.element.querySelectorAll('select')).toHaveLength(1);
    const defaultControl = panel.element.querySelector('#root_ts') as HTMLInputElement | null;
    expect(defaultControl === null || defaultControl.type === 'hidden').toBe(true);
    const tsSchema = ZOH_SPEC.params.properties?.ts;
    expect(tsSchema?.oneOf?.[0]).toMatchObject({ title: '指定周期', type: 'number', exclusiveMinimum: 0 });
    expect(tsSchema?.oneOf?.[1]).toMatchObject({ title: '使用 default', enum: ['default'] });
    setSelectValue(selector!, '0');
    const input = panel.element.querySelector('#root_ts') as HTMLInputElement | null;
    expect(input?.type).toBe('number');
    commands.length = 0;
    setInputValue(input!, '0.25');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { ts: 0.25 } },
    });
    // 切回 default 后数值输入框消失
    setSelectValue(selector!, '1');
    expect(panel.element.querySelectorAll('select')).toHaveLength(1);
    const backToDefault = panel.element.querySelector('#root_ts') as HTMLInputElement | null;
    expect(backToDefault === null || backToDefault.type === 'hidden').toBe(true);
    dispose();
  });

  it('数据类型下拉包含 9 种类型与浮点/整型 default，选择 default 提交占位值', () => {
    const { commands, panel, dispose } = setup(UNIT_DELAY_SPEC, { ts: 'default', x0: 0, dtype: 'float64' });
    const select = panel.element.querySelector('#root_dtype') as HTMLSelectElement | null;
    expect(select).not.toBeNull();
    const labels = Array.from(select!.options).map((option) => option.textContent);
    expect(labels).toEqual([
      '',
      'bool',
      'int8',
      'int16',
      'int32',
      'uint8',
      'uint16',
      'uint32',
      'float32',
      'float64',
      '浮点 default',
      '整型 default',
    ]);
    commands.length = 0;
    const floatDefault = Array.from(select!.options).find(
      (option) => option.textContent === '浮点 default',
    );
    expect(floatDefault).toBeDefined();
    setSelectValue(select!, floatDefault!.value);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { dtype: 'defaultFloat' } },
    });
    dispose();
  });

  it('非法 ts 显示字段错误且不 dispatch；改为合法后恢复 dispatch', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 0.5 });
    const input = panel.element.querySelector('#root_ts') as HTMLInputElement;
    expect(input.type).toBe('number');
    expect(input.value).toBe('0.5');

    setInputValue(input, '0');
    expect(commands).toHaveLength(0);
    expect(input.value).toBe('0');
    const error = panel.element.querySelector('#root_ts__error');
    expect(error).not.toBeNull();
    expect(error?.textContent ?? '').toContain('> 0');

    setInputValue(input, '-1');
    expect(commands).toHaveLength(0);
    expect(panel.element.querySelector('#root_ts__error')).not.toBeNull();

    setInputValue(input, '1.5');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { ts: 1.5 } },
    });
    expect(panel.element.querySelector('#root_ts__error')).toBeNull();
    dispose();
  });

  it('setParams 同值 no-op：不重挂载输入节点、不丢焦点；不同值同步表单', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 0.5 });
    const input = panel.element.querySelector('#root_ts') as HTMLInputElement;
    input.focus();
    act(() => panel.setParams({ ts: 0.5 }));
    expect(panel.element.querySelector('#root_ts')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(commands).toEqual([]);

    expect(panel.highlightField('/semantic/blocks/0/params/ts')).toBe('ts');
    expect(input.getAttribute('data-diagnostic-highlight')).toBe('true');
    act(() => panel.setParams({ ts: 1.25 }));
    const next = panel.element.querySelector('#root_ts') as HTMLInputElement;
    expect(next).toBe(input);
    expect(input.value).toBe('1.25');
    expect(commands).toEqual([]);
    // 外部同步重渲染不破坏已有高亮
    expect(panel.element.getAttribute('data-highlight-field')).toBe('ts');
    expect(next.getAttribute('data-diagnostic-highlight')).toBe('true');
    panel.clearHighlight();
    expect(next.hasAttribute('data-diagnostic-highlight')).toBe(false);
    dispose();
  });

  it('setParams 从 default 分支切到数值分支后，数值输入框同步新值', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 'default' });
    act(() => panel.setParams({ ts: 2 }));
    const input = panel.element.querySelector('#root_ts') as HTMLInputElement;
    expect(input.type).toBe('number');
    expect(input.value).toBe('2');
    expect(commands).toEqual([]);
    dispose();
  });

  it('Signal Write 参数表单：变量名/数据类型/初值（数值或参数引用）由 Schema 自动渲染', () => {
    const { commands, panel, dispose } = setup(SIGNAL_WRITE_SPEC, {
      name: 'x_prev',
      dtype: 'float64',
    });
    const nameInput = panel.element.querySelector('#root_name') as HTMLInputElement | null;
    expect(nameInput).not.toBeNull();
    expect(nameInput!.value).toBe('x_prev');

    const dtypeSelect = panel.element.querySelector('#root_dtype') as HTMLSelectElement | null;
    expect(dtypeSelect).not.toBeNull();
    const dtypeLabels = Array.from(dtypeSelect!.options).map((option) => option.textContent);
    for (const label of [
      'bool',
      'int8',
      'int16',
      'int32',
      'uint8',
      'uint16',
      'uint32',
      'float32',
      'float64',
      '浮点 default',
      '整型 default',
    ]) {
      expect(dtypeLabels).toContain(label);
    }

    // 初值 oneOf：数值字面量 / 参数引用（标识符）两条分支
    const x0Selector = panel.element.querySelector(
      '#root_x0__oneof_select',
    ) as HTMLSelectElement | null;
    expect(x0Selector).not.toBeNull();
    expect(Array.from(x0Selector!.options).map((option) => option.textContent)).toEqual([
      '数值',
      '参数引用',
    ]);

    commands.length = 0;
    setSelectValue(x0Selector!, '1');
    const x0RefInput = panel.element.querySelector('#root_x0') as HTMLInputElement | null;
    expect(x0RefInput).not.toBeNull();
    expect(x0RefInput!.type).toBe('text');
    setInputValue(x0RefInput!, 'kp');
    const refCommand = commands[commands.length - 1];
    expect(refCommand).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { name: 'x_prev', dtype: 'float64', x0: 'kp' } },
    });

    commands.length = 0;
    setSelectValue(x0Selector!, '0');
    const x0NumInput = panel.element.querySelector('#root_x0') as HTMLInputElement | null;
    expect(x0NumInput).not.toBeNull();
    expect(x0NumInput!.type).toBe('number');
    setInputValue(x0NumInput!, '1.5');
    expect(commands[commands.length - 1]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { name: 'x_prev', dtype: 'float64', x0: 1.5 } },
    });
    dispose();
  });

  it('Signal Read 参数表单：仅变量名，编辑即提交 set-param', () => {
    const { commands, panel, dispose } = setup(SIGNAL_READ_SPEC, { name: 'x_prev' });
    const nameInput = panel.element.querySelector('#root_name') as HTMLInputElement | null;
    expect(nameInput).not.toBeNull();
    expect(nameInput!.value).toBe('x_prev');
    setInputValue(nameInput!, 'x_latched');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'b1', params: { name: 'x_latched' } },
    });
    dispose();
  });

  it('仅隐藏字段时隐藏参数框；Compute 现有可见 language，body 隐藏字段仍保留供诊断高亮定位', () => {
    const bodyOnlySpec: BlockSpec = {
      ...COMPUTE_SPEC,
      params: {
        ...COMPUTE_SPEC.params,
        properties: { body: COMPUTE_SPEC.params.properties!.body },
        required: ['body'],
      },
    };
    const bodyOnly = setup(bodyOnlySpec, { body: 'def f(u):\n    return u' });
    expect(bodyOnly.panel.element.hidden).toBe(true);
    expect(bodyOnly.panel.element.querySelector('form')).not.toBeNull();
    expect(bodyOnly.panel.highlightField('/semantic/blocks/0/params/body')).toBe('body');
    bodyOnly.dispose();

    const compute = setup(COMPUTE_SPEC, { body: 'def f(u):\n    return u' });
    expect(compute.panel.element.hidden).toBe(false);
    const language = compute.panel.element.querySelector('#root_language') as HTMLSelectElement | null;
    expect(language).not.toBeNull();
    expect(language!.tagName).toBe('SELECT');
    expect(Array.from(language!.options).map((option) => option.textContent)).toEqual([
      'python-subset',
      'odepy',
      'matlab-subset',
    ]);
    expect(compute.panel.element.querySelector('#root_body')).not.toBeNull();
    expect(compute.panel.highlightField('/semantic/blocks/0/params/body')).toBe('body');
    compute.dispose();

    const emptySpec: BlockSpec = {
      ...INTEGRATOR_SPEC,
      params: {
        ...INTEGRATOR_SPEC.params,
        title: '子模块参数',
        properties: {},
        required: [],
      },
    };
    const empty = setup(emptySpec, {});
    expect(empty.panel.element.hidden).toBe(true);
    empty.dispose();
  });

  it('commitOnBlurFields 仅外观：输入过程不派发 Command，失焦提交，Esc 与外部回写同步草稿', () => {
    const commands: Command[] = [];
    let panel!: ReturnType<typeof createParamPanel>;
    act(() => {
      panel = createParamPanel({
        spec: GOTO_SPEC,
        blockId: 'g1',
        params: { tag: 'old', scope: 'local' },
        dispatch: (cmd) => commands.push(cmd),
        commitOnBlurFields: { tag: 'goto-tag-input' },
      });
      document.body.appendChild(panel.element);
    });
    const input = panel.element.querySelector(
      '[data-testid="goto-tag-input"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();
    expect(input).toBe(panel.element.querySelector('#root_tag'));
    setInputValue(input!, 'new');
    expect(commands).toEqual([]);
    act(() => {
      input!.dispatchEvent(new Event('blur'));
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      kind: 'set-param',
      target: 'semantic',
      payload: { blockId: 'g1', params: { tag: 'new', scope: 'local' } },
    });

    act(() => panel.setParams({ tag: 'authoritative', scope: 'local' }));
    expect(input!.value).toBe('authoritative');
    setInputValue(input!, 'draft');
    act(() => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(input!.value).toBe('authoritative');
    expect(commands).toHaveLength(1);
    act(() => panel.dispose());
    document.body.replaceChildren();
  });

  it('JSON Pointer 定位到表单字段并高亮', () => {
    const { panel, dispose } = setup(ZOH_SPEC, { ts: 'default' });
    expect(fieldFromDiagnosticPath('/semantic/blocks/0/params/ts', ['ts'])).toBe('ts');
    expect(fieldFromDiagnosticPath('/semantic/lines/1/to/port', ['ts'])).toBeUndefined();
    expect(panel.highlightField('/semantic/blocks/0/params/ts')).toBe('ts');
    expect(panel.element.getAttribute('data-highlight-field')).toBe('ts');
    expect(
      panel.element.querySelector('#root_ts')?.getAttribute('data-diagnostic-highlight'),
    ).toBe('true');
    panel.clearHighlight();
    expect(panel.element.hasAttribute('data-highlight-field')).toBe(false);
    dispose();
  });
});

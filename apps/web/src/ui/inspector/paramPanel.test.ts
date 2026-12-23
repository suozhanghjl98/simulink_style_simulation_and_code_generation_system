// @vitest-environment jsdom
/** T20 参数面板：Schema 驱动、uiSchema 仅外观、调参产生纯语义 Command */
import { act } from 'react';
import type { Command } from '@ode/contracts';
import {
  COMPUTE_SPEC,
  INTEGRATOR_SPEC,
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
    expect(appearanceUiSchema(COMPUTE_SPEC)['ui:order']).toEqual(['body', 'inputs', 'outputs']);
    expect((appearanceUiSchema(COMPUTE_SPEC).body as Record<string, unknown>)['ui:widget']).toBe('hidden');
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

  it('ZOH 的 ts oneOf 选项有明确标题，切换到指定周期后可输入正数', () => {
    const { commands, panel, dispose } = setup(ZOH_SPEC, { ts: 'default' });
    const selector = panel.element.querySelector(
      '#root_ts__oneof_select',
    ) as HTMLSelectElement | null;
    expect(selector).not.toBeNull();
    expect(Array.from(selector!.options).map((option) => option.textContent)).toEqual([
      '指定周期',
      '使用 default',
    ]);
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

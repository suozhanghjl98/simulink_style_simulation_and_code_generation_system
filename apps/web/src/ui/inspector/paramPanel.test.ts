// @vitest-environment jsdom
/** T20 参数面板：Schema 驱动、uiSchema 仅外观、调参产生纯语义 Command */
import { act } from 'react';
import type { Command } from '@ode/contracts';
import { COMPUTE_SPEC, INTEGRATOR_SPEC, ZOH_SPEC } from '../../../../../packages/blockspecs/src/index';
import { assertAppearanceOnlyUiSchema, appearanceUiSchema } from './appearance';
import { createParamPanel, fieldFromDiagnosticPath } from './paramPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

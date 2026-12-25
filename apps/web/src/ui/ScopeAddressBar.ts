/**
 * 子模块作用域地址栏（面包屑）：主模型 / 子模块 / …
 *
 * 与画布共用同一形态，`readonly=true` 时渲染为静态提示（span，无点击与跳转），
 * 供局部参数页按当前作用域展示只读提示；交互版可点击任意一级切换编辑层级。
 */
import { createElement } from 'react';
import type { ReactElement } from 'react';
import type { ModelDocument } from '@ode/contracts';
import type { ScopeFrame } from '../store';

export interface ScopeCrumb {
  readonly label: string;
  readonly depth: number;
}

/** 当前作用域面包屑：根标签用文档名称/主模型，子级回退实例 view label → 定义名 → 定义/实例 ID */
export function scopeCrumbs(
  document: ModelDocument,
  stack: readonly ScopeFrame[],
): ReadonlyArray<ScopeCrumb> {
  const rawRootName = (document.name ?? '').trim();
  const rootName =
    rawRootName && rawRootName.toLowerCase() !== 'untitled' ? rawRootName : '主模型';
  const crumbs: Array<ScopeCrumb> = [{ label: rootName, depth: 0 }];
  stack.forEach((frame, index) => {
    const def = document.semantic.subsystems?.[frame.definitionId];
    const parentView =
      index === 0 ? document.view : document.view?.subsystems?.[stack[index - 1]?.definitionId ?? ''];
    const node = (parentView?.nodes ?? []).find((item) => item.id === frame.instanceId);
    const instanceLabel = typeof node?.label === 'string' ? node.label.trim() : '';
    const defName = typeof def?.name === 'string' ? def.name.trim() : '';
    const label = instanceLabel || defName || frame.definitionId || frame.instanceId;
    crumbs.push({ label, depth: index + 1 });
  });
  return crumbs;
}

export interface ScopeAddressBarProps {
  document: ModelDocument;
  stack: readonly ScopeFrame[];
  /** 交互模式下的层级跳转回调；readonly=true 时不提供 */
  onJump?: (depth: number) => void;
  /** 静态提示模式：与画布同形，但不允许点击切换作用域 */
  readonly?: boolean;
}

export function ScopeAddressBar(props: ScopeAddressBarProps): ReactElement {
  const { document, stack, onJump, readonly = false } = props;
  const crumbs = scopeCrumbs(document, stack);
  const lastDepth = crumbs.length - 1;
  return createElement(
    'nav',
    {
      className: `scope-address-bar${readonly ? ' scope-address-bar--readonly' : ''}`,
      'data-testid': 'scope-address-bar',
      'aria-label': '当前作用域',
      ...(readonly ? { 'data-readonly': 'true' } : {}),
    },
    createElement('span', { className: 'scope-address-title' }, '作用域'),
    ...crumbs.flatMap((crumb, index) => {
      const isCurrent = index === lastDepth;
      const item = readonly || !onJump
        ? createElement(
            'span',
            {
              key: `crumb-${String(crumb.depth)}`,
              className: `scope-crumb${isCurrent ? ' is-current' : ''}`,
              'data-testid': `scope-crumb-${String(crumb.depth)}`,
              'data-depth': String(crumb.depth),
              ...(isCurrent ? { 'aria-current': 'location', title: '当前作用域' } : {}),
            },
            crumb.label,
          )
        : createElement(
            'button',
            {
              key: `crumb-${String(crumb.depth)}`,
              type: 'button',
              className: `scope-crumb${isCurrent ? ' is-current' : ''}`,
              'data-testid': `scope-crumb-${String(crumb.depth)}`,
              'data-depth': String(crumb.depth),
              ...(isCurrent ? { 'aria-current': 'location' } : {}),
              title: isCurrent ? '当前作用域' : '切换到此层级',
              onClick: () => onJump(crumb.depth),
            },
            crumb.label,
          );
      return index === 0
        ? [item]
        : [createElement('span', { key: `sep-${String(index)}`, className: 'scope-sep', 'aria-hidden': true }, '/'), item];
    }),
  );
}

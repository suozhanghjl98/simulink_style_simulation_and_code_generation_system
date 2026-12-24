/**
 * 侧栏通用交互：折叠为窄条 + 拖拽调宽（建模 / 仿真结果 / 代码生成页共用）。
 *
 * 纯 UI 行为，不接触 ModelDocument；样式与 .panel-column / .panel-resize-handle 配套。
 */
import { createElement, type PointerEvent as ReactPointerEvent, type ReactElement } from 'react';

/** 折叠后的侧栏窄条宽度（px） */
export const PANEL_RAIL_WIDTH = 28;

export function clampPanelWidth(width: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(width)));
}

/** 侧栏拖拽调宽手柄：direction=1 表示手柄位于面板右侧（向右拖变宽），-1 表示位于左侧 */
export function PanelResizeHandle(props: {
  width: number;
  min: number;
  max: number;
  direction: 1 | -1;
  side: 'left' | 'right';
  label?: string;
  testId?: string;
  onResize: (width: number) => void;
}): ReactElement {
  const {
    width,
    min,
    max,
    direction,
    side,
    label = side === 'left' ? '调整块库宽度' : '调整检查器宽度',
    testId = `panel-resize-${side}`,
    onResize,
  } = props;
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const body = document.body;
    body.classList.add('is-resizing-panel');
    const onMove = (moveEvent: PointerEvent): void => {
      onResize(clampPanelWidth(startWidth + direction * (moveEvent.clientX - startX), min, max));
    };
    const onEnd = (): void => {
      body.classList.remove('is-resizing-panel');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };
  return createElement('div', {
    className: `panel-resize-handle panel-resize-handle-${side}`,
    'data-testid': testId,
    role: 'separator',
    'aria-orientation': 'vertical',
    'aria-label': label,
    title: '拖动调整宽度',
    onPointerDown,
  });
}

/** 可折叠侧栏标题栏：标题 + 折叠按钮 */
export function CollapsiblePanelHead(props: {
  title: string;
  arrow: string;
  collapseLabel: string;
  testId: string;
  onCollapse: () => void;
}): ReactElement {
  return createElement(
    'div',
    { className: 'panel-head' },
    createElement('h2', { className: 'panel-title' }, props.title),
    createElement(
      'button',
      {
        type: 'button',
        className: 'panel-collapse-button',
        'data-testid': props.testId,
        title: props.collapseLabel,
        'aria-label': props.collapseLabel,
        onClick: props.onCollapse,
      },
      props.arrow,
    ),
  );
}

/** 折叠后的侧栏窄条：点击重新展开 */
export function CollapsedPanelRail(props: {
  label: string;
  expandLabel: string;
  testId: string;
  onExpand: () => void;
}): ReactElement {
  return createElement(
    'button',
    {
      type: 'button',
      className: 'panel-rail',
      'data-testid': props.testId,
      title: props.expandLabel,
      'aria-label': props.expandLabel,
      onClick: props.onExpand,
    },
    props.label,
  );
}

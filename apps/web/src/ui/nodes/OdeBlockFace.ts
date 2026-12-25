/**
 * 画板与模型库共用的模块外观绘制（纯 DOM，不依赖 @xyflow/react）。
 *
 * 端口名、方向、锚点与端口文字全部来自传入的 `ports`，纵向位置由
 * `adapter/geometry.portAnchors` 统一派生，与画板完全同源；
 * 画板通过 `renderPort` 注入 React Flow `Handle`，模型库预览用默认静态端口元素。
 */
import { createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { NodeAppearance, PortSpec } from '@ode/contracts';
import { portAnchors, type Point } from '../../adapter/geometry';
import { resolveNodeAppearance } from '../../adapter/nodeAppearance';

export interface OdeBlockFaceProps {
  readonly width: number;
  readonly height: number;
  readonly blockType: string;
  /** 底部显示名称；模型库封装预览留空，名称由卡片下方标题承担 */
  readonly label: string;
  /** 中心主符号；缺省回退到 blockType */
  readonly symbol?: string;
  readonly detail?: string;
  readonly ports: readonly PortSpec[];
  readonly anchors?: Record<string, Point>;
  readonly appearance?: NodeAppearance;
  readonly compact?: boolean;
  readonly thin?: boolean;
  readonly focused?: boolean;
  readonly focusedPort?: string;
  readonly matchHighlight?: boolean;
  readonly dragInvalid?: boolean;
  readonly ghost?: boolean;
  readonly showPortLabels?: boolean;
  readonly shapePoints?: string;
  /** 画板缩放控制点等置于根元素开头的附加内容 */
  readonly leading?: ReactNode;
  /** 自定义端口元素；缺省渲染与画板 Handle 同定位的静态元素 */
  readonly renderPort?: (
    port: PortSpec,
    anchor: Point,
    isOut: boolean,
    className: string,
    focused: boolean,
  ) => ReactNode;
  /** 附加到根元素的 data-* 属性 */
  readonly dataAttributes?: Record<string, string>;
}

export function OdeBlockFace(props: OdeBlockFaceProps): ReactElement {
  const {
    width,
    height,
    blockType,
    label,
    symbol,
    detail,
    ports,
    anchors: anchorOverride,
    appearance,
    compact,
    thin,
    focused,
    focusedPort,
    matchHighlight,
    dragInvalid,
    ghost,
    showPortLabels = true,
    shapePoints,
    leading,
    renderPort,
    dataAttributes,
  } = props;
  const anchors: Record<string, Point> = {
    ...portAnchors(ports, width, height),
    ...(anchorOverride ?? {}),
  };
  const colors = resolveNodeAppearance(blockType, appearance);
  const centerSymbol = symbol ?? blockType;
  const centerDetail = typeof detail === 'string' && detail.length > 0 ? detail : undefined;
  return createElement(
    'div',
    {
      className: 'ode-block',
      style: {
        width,
        height,
        position: 'relative',
        boxSizing: 'border-box',
        color: colors.text,
        // Goto / From 容器透明，填充与描边交给内联 SVG 五边形
        ...(shapePoints === undefined
          ? { backgroundColor: colors.background, borderColor: colors.border }
          : {}),
      },
      'data-block-type': blockType,
      ...(compact ? { 'data-compact': 'true' } : {}),
      ...(thin ? { 'data-thin': 'true' } : {}),
      ...(focused ? { 'data-node-focused': 'true' } : {}),
      ...(matchHighlight ? { 'data-match-highlight': 'true' } : {}),
      ...(dragInvalid ? { 'data-drag-invalid': 'true' } : {}),
      ...(ghost ? { 'data-ghost': 'true' } : {}),
      ...(dataAttributes ?? {}),
    },
    ...(leading ? [leading] : []),
    // Goto / From 五边形标签：内联 SVG polygon（填充+描边），绝对定位铺满、不拦截指针、位于文字下层
    ...(shapePoints !== undefined
      ? [
          createElement(
            'svg',
            {
              key: 'shape',
              className: 'ode-node-shape',
              viewBox: `0 0 ${width} ${height}`,
              width,
              height,
              'aria-hidden': 'true',
            },
            createElement('polygon', {
              points: shapePoints,
              fill: colors.background,
              stroke: colors.border,
              strokeWidth: 1,
            }),
          ),
        ]
      : []),
    // 模块自身的固有标签（类型/符号）居中，可带小字细节；底部名称由 label 承担
    createElement(
      'span',
      { className: 'ode-block-type' },
      centerSymbol,
      ...(centerDetail !== undefined
        ? [createElement('span', { key: 'detail', className: 'ode-block-detail' }, centerDetail)]
        : []),
    ),
    createElement('span', { className: 'ode-block-label' }, label),
    ...ports.flatMap((port) => {
      const isOut = port.direction === 'out';
      const anchor = anchors[port.name] ?? { x: 0, y: 0 };
      const portFocused = focusedPort !== undefined && focusedPort === port.name;
      const className = `ode-port ode-port-${isOut ? 'out' : 'in'}${portFocused ? ' ode-port-focused' : ''}`;
      const portLabel = showPortLabels
        ? createElement(
            'span',
            {
              key: `label:${port.direction}:${port.name}`,
              className: `ode-port-label ode-port-label-${isOut ? 'out' : 'in'}`,
              style: { top: anchor.y, ...(isOut ? { right: 6 } : { left: 6 }) },
              'data-port-name': port.name,
              'data-direction': port.direction,
              ...(portFocused ? { 'data-port-focused': 'true' } : {}),
            },
            port.name,
          )
        : null;
      const portElement = renderPort
        ? renderPort(port, anchor, isOut, className, portFocused)
        : createElement('span', {
            key: `handle:${port.direction}:${port.name}`,
            className,
            style: { top: anchor.y, left: anchor.x },
            'data-port-name': port.name,
            'data-direction': port.direction,
            ...(portFocused ? { 'data-port-focused': 'true' } : {}),
          });
      return [
        // 内部紧邻端口的端口名文字（隐藏时仅不渲染文字，端口与锚点不变）
        ...(portLabel ? [portLabel] : []),
        // 端口黑三角；inline top/left 让三角中心落在锚点上
        portElement,
      ];
    }),
    ...(dragInvalid
      ? [
          createElement('span', {
            key: 'drag-invalid-overlay',
            className: 'ode-block-drag-invalid',
            'aria-hidden': 'true',
          }),
        ]
      : []),
  );
}

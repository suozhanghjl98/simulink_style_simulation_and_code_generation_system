/**
 * 端口视图的纯派生工具（T19）。
 *
 * 唯一的端口名来源是 `BlockSpec.ports`；本模块只做方向分组与 handle 标识，
 * 不定义、不猜测、不覆盖任何端口名。
 */
import type { BlockSpec, PortSpec } from '@ode/contracts';

/** handle 标识由方向 + 端口名拼成，端口名仍取自 PortSpec.name */
export function portHandleId(port: PortSpec): string {
  return `${port.direction}:${port.name}`;
}

export interface PortsByDirection {
  readonly inputs: readonly PortSpec[];
  readonly outputs: readonly PortSpec[];
}

/** 从 spec.ports 派生输入/输出两组，顺序与注册表一致 */
export function portsByDirection(spec: BlockSpec): PortsByDirection {
  return Object.freeze({
    inputs: Object.freeze(spec.ports.filter((port) => port.direction === 'in')),
    outputs: Object.freeze(spec.ports.filter((port) => port.direction === 'out')),
  });
}

/** 校验画布节点携带的端口签名与 BlockSpec.ports 完全一致（供 mock 画布/适配层使用） */
export function canvasPortsMatchSpec(
  spec: BlockSpec,
  canvasPorts: readonly PortSpec[],
): boolean {
  const expected = spec.ports.map(portHandleId);
  const actual = canvasPorts.map(portHandleId);
  return expected.length === actual.length && expected.every((id, i) => id === actual[i]);
}

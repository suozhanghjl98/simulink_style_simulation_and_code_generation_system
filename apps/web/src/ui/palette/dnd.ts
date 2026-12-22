/**
 * 块库 → 画布的拖拽协议（T19）。
 *
 * MIME 载荷只携带块类型 ID；落点（画布适配层 / mock 画布）用 BlockRegistry
 * 查回 BlockSpec，端口名始终由 BlockSpec.ports 派生。
 */
import type { BlockRegistry, BlockSpec } from '@ode/contracts';
import type { BlockDragPayload } from './types';

export const PALETTE_DND_MIME = 'application/x-ode-block-spec';

/** 与 jsdom / DataTransfer / React SyntheticEvent 共用的最小接口 */
export interface DragTransferLike {
  setData(format: string, data: string): void;
  getData(format: string): string;
  effectAllowed?: string;
  dropEffect?: string;
}

export function encodeBlockDrag(spec: BlockSpec): string {
  const payload: BlockDragPayload = { blockType: spec.id };
  return JSON.stringify(payload);
}

export function decodeBlockDrag(
  data: string | null | undefined,
  registry: BlockRegistry,
): BlockSpec | undefined {
  if (!data) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const blockType = (parsed as Record<string, unknown>).blockType;
  if (typeof blockType !== 'string' || !registry.has(blockType)) return undefined;
  return registry.get(blockType);
}

export function writeBlockDrag(transfer: DragTransferLike, spec: BlockSpec): void {
  transfer.effectAllowed = 'copy';
  transfer.setData(PALETTE_DND_MIME, encodeBlockDrag(spec));
}

export function readBlockDrag(
  transfer: DragTransferLike | null | undefined,
  registry: BlockRegistry,
): BlockSpec | undefined {
  if (!transfer) return undefined;
  return decodeBlockDrag(transfer.getData(PALETTE_DND_MIME), registry);
}

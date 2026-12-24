/**
 * 模块外观配色：按块类型给出默认填充/边框/文字色，叠加 view 节点上的自定义颜色。
 *
 * 纯数据与纯函数，不依赖 DOM / store；默认色与 index.html 中的 CSS 兜底色保持一致。
 * 自定义颜色只影响显示，不进入语义哈希。
 */
import type { NodeAppearance } from '@ode/contracts';

export interface ResolvedNodeAppearance {
  readonly background: string;
  readonly border: string;
  readonly text: string;
}

const DEFAULT_TEXT = '#24324c';
const FALLBACK_APPEARANCE: ResolvedNodeAppearance = Object.freeze({
  background: '#ffffff',
  border: '#7d8fb3',
  text: DEFAULT_TEXT,
});

/** 各块类型默认配色（与 index.html 中模块类型 CSS 配色一致） */
export const DEFAULT_NODE_APPEARANCE: Readonly<Record<string, ResolvedNodeAppearance>> = Object.freeze({
  Integrator: { background: '#eaf3ff', border: '#4b83d6', text: DEFAULT_TEXT },
  UnitDelay: { background: '#f0ecff', border: '#8b6fd6', text: DEFAULT_TEXT },
  ZOH: { background: '#fff4e6', border: '#dda24b', text: DEFAULT_TEXT },
  Compute: { background: '#eafaf3', border: '#4aa987', text: DEFAULT_TEXT },
  Constant: { background: '#fff9db', border: '#d4a72c', text: DEFAULT_TEXT },
  Goto: { background: '#f3f0ff', border: '#7c5cd6', text: DEFAULT_TEXT },
  From: { background: '#f3f0ff', border: '#7c5cd6', text: DEFAULT_TEXT },
  SignalWrite: { background: '#e8f5e9', border: '#2e7d32', text: DEFAULT_TEXT },
  SignalRead: { background: '#e3f2fd', border: '#1565c0', text: DEFAULT_TEXT },
  Subsystem: { background: '#eef2ff', border: '#5468d4', text: DEFAULT_TEXT },
  Inport: { background: '#e6fcf5', border: '#12b886', text: DEFAULT_TEXT },
  Outport: { background: '#fff0f6', border: '#d6336c', text: DEFAULT_TEXT },
});

/** 指定块类型的默认配色；未登记类型回退到通用白底灰框 */
export function defaultNodeAppearance(blockType: string | undefined | null): ResolvedNodeAppearance {
  return DEFAULT_NODE_APPEARANCE[String(blockType ?? '')] ?? FALLBACK_APPEARANCE;
}

/** 校验并规范化 #rgb / #rrggbb → 小写 #rrggbb；非法值返回 undefined */
export function normalizeNodeColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const hex = trimmed.slice(1).toLowerCase();
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return undefined;
}

/** 清理外部传入的外观对象：仅保留合法的三种颜色字段；无有效字段时返回 undefined */
export function sanitizeNodeAppearance(raw: unknown): NodeAppearance | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const background = normalizeNodeColor(source.background);
  const border = normalizeNodeColor(source.border);
  const text = normalizeNodeColor(source.text);
  const next: NodeAppearance = {
    ...(background !== undefined ? { background } : {}),
    ...(border !== undefined ? { border } : {}),
    ...(text !== undefined ? { text } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

/** 解析有效颜色：自定义字段优先，缺省回退到块类型默认色 */
export function resolveNodeAppearance(
  blockType: string | undefined | null,
  appearance?: NodeAppearance | null,
): ResolvedNodeAppearance {
  const defaults = defaultNodeAppearance(blockType);
  if (!appearance) return defaults;
  return {
    background: normalizeNodeColor(appearance.background) ?? defaults.background,
    border: normalizeNodeColor(appearance.border) ?? defaults.border,
    text: normalizeNodeColor(appearance.text) ?? defaults.text,
  };
}

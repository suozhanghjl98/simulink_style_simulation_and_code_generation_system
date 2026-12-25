/**
 * 当前作用域可见参数投影（纯函数，只读）。
 *
 * 与编译器 `expandSubsystems.ts` 的作用域口径一致：
 * - 全局参数 `semantic.parameters` 始终可见，优先级最低；
 * - 子模块定义内可见的局部参数 = 从根到当前实例路径上各层定义的局部参数，
 *   内层遮蔽外层；不在当前作用域链上的其它定义局部参数不可见。
 *
 * 本模块只负责把可见层级展开为带「定义层级 / 来源路径 / 生效状态」的展示行，
 * 不推导参数语义，也不产生任何命令。
 */
import { DTYPE_CHOICE_LABELS, type DtypeChoice, type ModelDocument } from '@ode/contracts';
import type { ScopeFrame } from '../../store/ephemeralStore';

export type VisibleParamLevel = 'global' | 'local';

export interface ScopePathSegment {
  readonly depth: number;
  readonly label: string;
  readonly definitionId: string;
  readonly instanceId: string;
}

export interface VisibleParamRow {
  readonly name: string;
  readonly level: VisibleParamLevel;
  /** 0=全局；1..stack.length=沿作用域链由外到内的局部定义 */
  readonly depth: number;
  readonly definitionId?: string;
  readonly instanceId?: string;
  /** 完整来源路径（含文档名与定义 ID），用于 title 提示与 data-source-path */
  readonly sourcePath: string;
  /** 表格内紧凑来源路径（根统一显示「主模型」，保留各层实例标签与定义 ID） */
  readonly sourceDisplay: string;
  readonly typeText: string;
  readonly valueText: string;
  readonly flagsText: string;
  /** 被更深层的同名局部参数遮蔽（不生效） */
  readonly shadowed: boolean;
  /** 属于当前作用域栈顶定义，可在局部参数页直接编辑 */
  readonly editable: boolean;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rootNameOf(document: ModelDocument): string {
  const raw = (document.name ?? '').trim();
  return raw && raw.toLowerCase() !== 'untitled' ? raw : '主模型';
}

/** 定义显示名：def.name 优先，缺省回退定义 ID */
export function definitionDisplayName(document: ModelDocument, definitionId: string): string {
  const name = document.semantic.subsystems?.[definitionId]?.name?.trim();
  return name || definitionId;
}

/** 当前作用域面包屑段（与 app.ts 的 scopeCrumbs 同口径：实例标签 → 定义名 → 定义 ID） */
export function scopePathSegments(
  document: ModelDocument,
  stack: readonly ScopeFrame[],
): ReadonlyArray<ScopePathSegment> {
  return stack.map((frame, index) => {
    const def = document.semantic.subsystems?.[frame.definitionId];
    const parentView =
      index === 0
        ? document.view
        : document.view?.subsystems?.[stack[index - 1]?.definitionId ?? ''];
    const node = (parentView?.nodes ?? []).find((item) => item.id === frame.instanceId);
    const instanceLabel = typeof node?.label === 'string' ? node.label.trim() : '';
    const defName = typeof def?.name === 'string' ? def.name.trim() : '';
    return {
      depth: index + 1,
      label: instanceLabel || defName || frame.definitionId || frame.instanceId,
      definitionId: frame.definitionId,
      instanceId: frame.instanceId,
    };
  });
}

function sourcePathOf(
  rootName: string,
  segments: readonly ScopePathSegment[],
  depth: number,
): { full: string; display: string } {
  const frameLabels = segments.slice(0, depth).map((segment) =>
    segment.label === segment.definitionId
      ? segment.label
      : `${segment.label} (${segment.definitionId})`,
  );
  if (depth === 0) {
    return {
      full: `${rootName} / 全局参数（semantic.parameters）`,
      display: '主模型 / 全局参数',
    };
  }
  return {
    full: [rootName, ...frameLabels].join(' / '),
    display: ['主模型', ...frameLabels].join(' / '),
  };
}

function typeTextOf(raw: unknown): string {
  if (typeof raw === 'string') return DTYPE_CHOICE_LABELS[raw as DtypeChoice] ?? raw;
  return String(raw ?? '');
}

function valueTextOf(raw: unknown): string {
  if (raw === undefined || raw === null) return '（无缺省值）';
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : String(raw);
  return JSON.stringify(raw);
}

/** 展开当前作用域可见的全部参数行（全局在前，局部沿作用域链由外到内） */
export function visibleParamRows(
  document: ModelDocument,
  stack: readonly ScopeFrame[],
): VisibleParamRow[] {
  const rootName = rootNameOf(document);
  const segments = scopePathSegments(document, stack);
  const rows: VisibleParamRow[] = [];

  const globalPath = sourcePathOf(rootName, segments, 0);
  const globals = document.semantic.parameters ?? {};
  for (const name of Object.keys(globals).sort(compareNames)) {
    const decl = globals[name];
    rows.push({
      name,
      level: 'global',
      depth: 0,
      sourcePath: globalPath.full,
      sourceDisplay: globalPath.display,
      typeText: typeTextOf(decl?.type),
      valueText: valueTextOf(decl?.value),
      flagsText: `${decl?.kind === 'constant' ? '常数' : '参数'} · ${decl?.tunable === true ? '可调' : '固定'}`,
      shadowed: false,
      editable: false,
    });
  }

  stack.forEach((frame, index) => {
    const def = document.semantic.subsystems?.[frame.definitionId];
    const params = def?.parameters ?? {};
    const depth = index + 1;
    const path = sourcePathOf(rootName, segments, depth);
    const editable = index === stack.length - 1;
    for (const name of Object.keys(params).sort(compareNames)) {
      const decl = params[name];
      rows.push({
        name,
        level: 'local',
        depth,
        definitionId: frame.definitionId,
        instanceId: frame.instanceId,
        sourcePath: path.full,
        sourceDisplay: path.display,
        typeText: typeTextOf(decl?.type),
        valueText: valueTextOf(decl?.default),
        flagsText: decl?.external === true ? '外部可设' : '仅定义内',
        shadowed: false,
        editable,
      });
    }
  });

  // 内层同名参数遮蔽外层或全局参数：最后出现的声明生效
  const winner = new Map<string, number>();
  rows.forEach((row, index) => winner.set(row.name, index));
  return rows.map((row, index) => ({
    ...row,
    shadowed: winner.get(row.name) !== index,
  }));
}

/** 判断某个名称在当前作用域内是否被比 givenDepth 更深的声明遮蔽 */
export function isShadowedName(
  name: string,
  givenDepth: number,
  rows: readonly Pick<VisibleParamRow, 'name' | 'depth'>[],
): boolean {
  return rows.some((row) => row.name === name && row.depth > givenDepth);
}

/**
 * 信号表纯派生：从 ModelDocument.semantic 中的 Signal Write / Signal Read 块
 * 生成只读视图数据与前端就地校验，不写文档、不推导编译语义。
 *
 * 纪律：
 * - 信号变量没有独立的持久化表，唯一来源是 Signal Write 块的 params（name/dtype/x0）；
 * - 读端、所属作用域、重名计数均按块字段实时派生；
 * - 校验只做标识符/数值格式与重名，类型范围与引用合法性由编译器诊断。
 */
import type { DtypeChoice, ModelDocument, SemanticBlock } from '@ode/contracts';
import { DTYPE_CHOICES, DTYPE_CHOICE_LABELS } from '@ode/contracts';

/** 信号变量名标识符（与 Signal Write 的 name 块参数 schema 同口径） */
export const SIGNAL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface SignalReadRef {
  blockId: string;
  scopeId?: string;
  scopeLabel: string;
}

export interface SignalRow {
  writeBlockId: string;
  scopeId?: string;
  scopeLabel: string;
  name: string;
  /** 空串表示未声明 dtype（编译时按输入类型推定） */
  dtype: DtypeChoice | '';
  /** 初值展示文本：空串表示未设置（缺省 0），否则为数值或全局参数名 */
  x0: string;
  reads: SignalReadRef[];
  /** 同名 Signal Write 数量；> 1 时编译器报 E_SIGNAL_WRITERS */
  writerCount: number;
}

interface ScopeScan {
  scopeId?: string;
  scopeLabel: string;
  blocks: readonly SemanticBlock[];
}

function scopesOf(document: ModelDocument): ScopeScan[] {
  const list: ScopeScan[] = [
    { scopeLabel: '根作用域', blocks: document.semantic.blocks ?? [] },
  ];
  const defs = document.semantic.subsystems ?? {};
  for (const id of Object.keys(defs).sort()) {
    const def = defs[id];
    const name = typeof def?.name === 'string' ? def.name.trim() : '';
    list.push({
      scopeId: id,
      scopeLabel: name !== '' ? name : id,
      blocks: def?.blocks ?? [],
    });
  }
  return list;
}

function paramsOf(block: SemanticBlock): Record<string, unknown> {
  return block.params ?? {};
}

function rawName(block: SemanticBlock): string {
  const value = paramsOf(block).name;
  return typeof value === 'string' ? value.trim() : '';
}

/** 块参数文本化：数值取规范字符串，字符串去空白，其余视为未设置 */
export function signalText(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value.trim();
  return '';
}

function rawDtype(block: SemanticBlock): string {
  const value = paramsOf(block).dtype;
  return typeof value === 'string' ? value : '';
}

/** 派生信号表：每个 Signal Write 块一行，按变量名 / 块 ID 排序 */
export function buildSignalTable(document: ModelDocument): SignalRow[] {
  const scopes = scopesOf(document);
  const writes: Array<{ block: SemanticBlock; scope: ScopeScan }> = [];
  const reads: Array<{ block: SemanticBlock; scope: ScopeScan }> = [];
  for (const scope of scopes) {
    for (const block of scope.blocks) {
      if (block.type === 'SignalWrite') writes.push({ block, scope });
      else if (block.type === 'SignalRead') reads.push({ block, scope });
    }
  }
  const nameCounts = new Map<string, number>();
  for (const { block } of writes) {
    const name = rawName(block);
    if (name === '') continue;
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const rows: SignalRow[] = writes.map(({ block, scope }) => {
    const name = rawName(block);
    const matchedReads: SignalReadRef[] = [];
    if (name !== '') {
      for (const read of reads) {
        if (rawName(read.block) !== name) continue;
        matchedReads.push({
          blockId: read.block.id,
          ...(read.scope.scopeId !== undefined ? { scopeId: read.scope.scopeId } : {}),
          scopeLabel: read.scope.scopeLabel,
        });
      }
    }
    matchedReads.sort((a, b) => (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
    return {
      writeBlockId: block.id,
      ...(scope.scopeId !== undefined ? { scopeId: scope.scopeId } : {}),
      scopeLabel: scope.scopeLabel,
      name,
      dtype: rawDtype(block) as DtypeChoice | '',
      x0: signalText(paramsOf(block).x0),
      reads: matchedReads,
      writerCount: name === '' ? 1 : (nameCounts.get(name) ?? 1),
    };
  });
  rows.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.writeBlockId < b.writeBlockId ? -1 : 1,
  );
  return rows;
}

/** 可编辑行草稿：保留原始文本，非法编辑不派发命令 */
export interface SignalRowDraft {
  writeBlockId: string;
  name: string;
  /** '' 表示未指定类型 */
  dtype: string;
  x0: string;
}

export function makeSignalDrafts(document: ModelDocument): SignalRowDraft[] {
  return buildSignalTable(document).map((row) => ({
    writeBlockId: row.writeBlockId,
    name: row.name,
    dtype: row.dtype,
    x0: row.x0,
  }));
}

export function signalNameError(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed === '') return '信号名不能为空';
  if (!SIGNAL_NAME_PATTERN.test(trimmed)) {
    return '信号名须为标识符（字母或下划线开头，仅含字母、数字、下划线）';
  }
  return undefined;
}

export function signalX0Error(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  if (Number.isFinite(Number(trimmed))) return undefined;
  if (SIGNAL_NAME_PATTERN.test(trimmed)) return undefined;
  return '初值必须为有限数值或全局参数名';
}

/** 行校验：写端块 ID → 错误消息（重名双方都标记） */
export function validateSignalDrafts(drafts: readonly SignalRowDraft[]): Map<string, string> {
  const errors = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const draft of drafts) {
    const trimmed = draft.name.trim();
    if (trimmed !== '') counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  for (const draft of drafts) {
    const trimmed = draft.name.trim();
    const message =
      signalNameError(draft.name) ??
      ((counts.get(trimmed) ?? 0) > 1
        ? `信号名「${trimmed}」重复（同一变量只允许一个写端）`
        : undefined) ??
      signalX0Error(draft.x0);
    if (message !== undefined) errors.set(draft.writeBlockId, message);
  }
  return errors;
}

/** 初值文本 → 命令值：空串 → null（删除字段）、有限数值 → number、标识符 → 参数名 */
export function parseSignalX0(text: string): number | string | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (Number.isFinite(Number(trimmed))) return Number(trimmed);
  if (SIGNAL_NAME_PATTERN.test(trimmed)) return trimmed;
  return undefined;
}

export interface SignalEditPayload {
  name: string;
  dtype: string | null;
  x0: number | string | null;
}

/** 合法草稿 → set-signal 载荷字段；非法返回 undefined */
export function signalEditFromDraft(draft: SignalRowDraft): SignalEditPayload | undefined {
  if (signalNameError(draft.name) !== undefined || signalX0Error(draft.x0) !== undefined) {
    return undefined;
  }
  const x0 = parseSignalX0(draft.x0);
  if (x0 === undefined) return undefined;
  const dtype = draft.dtype.trim();
  return { name: draft.name.trim(), dtype: dtype === '' ? null : dtype, x0 };
}

/* --------------------------- 文档签名（外部回写判定） --------------------------- */

interface WriteSnapshot {
  writeBlockId: string;
  name: string;
  dtype: string;
  x0: string;
}

function writeSnapshots(document: ModelDocument): WriteSnapshot[] {
  const out: WriteSnapshot[] = [];
  const order: string[] = [];
  const map = new Map<string, WriteSnapshot>();
  for (const scope of scopesOf(document)) {
    for (const block of scope.blocks) {
      if (block.type !== 'SignalWrite') continue;
      order.push(block.id);
      map.set(block.id, {
        writeBlockId: block.id,
        name: rawName(block),
        dtype: rawDtype(block),
        x0: signalText(paramsOf(block).x0),
      });
    }
  }
  for (const id of order.sort()) {
    const snap = map.get(id);
    if (snap) out.push(snap);
  }
  return out;
}

function joinSnapshots(rows: readonly WriteSnapshot[]): string {
  return rows
    .map((row) => [row.writeBlockId, row.name, row.dtype, row.x0].join('\u0000'))
    .join('\u0001');
}

/** 当前文档所有写端块的规范签名（用于识别外部回写：撤销/重做/加载） */
export function signalTableSignature(document: ModelDocument): string {
  return joinSnapshots(writeSnapshots(document));
}

/** 对某一行应用编辑后的预期签名（用于识别自身派发的回声，保持输入节点与焦点） */
export function signalEditSignature(
  document: ModelDocument,
  writeBlockId: string,
  edit: SignalRowDraft,
): string {
  const payload = signalEditFromDraft(edit);
  const snapshots = writeSnapshots(document).map((snap) => {
    if (snap.writeBlockId !== writeBlockId) return snap;
    return {
      writeBlockId: snap.writeBlockId,
      name: payload?.name ?? edit.name.trim(),
      dtype: payload?.dtype ?? '',
      x0: payload?.x0 === null || payload?.x0 === undefined ? '' : String(payload.x0),
    };
  });
  return joinSnapshots(snapshots);
}

/** 类型下拉选项：固定 DTYPE_CHOICES + 未指定；未知旧值追加兜底项 */
export function signalDtypeOptions(current: string): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [
    { value: '', label: '未指定' },
    ...DTYPE_CHOICES.map((choice) => ({ value: choice, label: DTYPE_CHOICE_LABELS[choice] })),
  ];
  if (current !== '' && !(DTYPE_CHOICES as readonly string[]).includes(current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

/**
 * Inport dtype → TypeSpec 断言降级（纯函数，validate 之后、expandSubsystems 之前）。
 *
 * 子模块定义内的 Inport 标签在展开阶段会被消除，其 dtype 约束若不保留，
 * 整模型类型化仿真就看不到输入接口类型。本阶段对带 dtype 的 Inport 标签插入
 * 一个 TypeSpec 块（`type` = 标签 dtype）：`标签:y → TypeSpec:u`，
 * `TypeSpec:y → 原消费者`。Outport 不再声明 dtype（输出类型由上游驱动信号推断）。
 * TypeSpec 两侧同型（严格断言，不做隐式转换），与组件代码生成对标签类型的
 * 口径一致：跨类型连接需显式插入 Convert 块。
 * 不带 dtype 的标签保持原样（旧模型展开结果逐字段不变）。
 */
import type { Line, NormalizedSemantic, SemanticBlock, SubsystemDef } from '@ode/contracts';
import { DTYPE_CHOICES } from '@ode/contracts';
import { INPORT_OUTPUT_PORT } from '../../blockspecs/src/blockPorts';

function readDtype(block: SemanticBlock): string | undefined {
  const params = block.params as Record<string, unknown> | undefined;
  const raw = params?.dtype;
  return typeof raw === 'string' && (DTYPE_CHOICES as readonly string[]).includes(raw) ? raw : undefined;
}

function lowerDef(def: SubsystemDef): SubsystemDef {
  const blocks = Array.isArray(def.blocks) ? def.blocks : [];
  const lines = Array.isArray(def.lines) ? def.lines : [];
  const usedIds = new Set<string>();
  for (const block of blocks) if (block) usedIds.add(String(block.id));
  for (const line of lines) if (line) usedIds.add(String(line.id));
  const unique = (base: string): string => {
    let id = base;
    let n = 1;
    while (usedIds.has(id)) {
      id = `${base}_${n}`;
      n += 1;
    }
    usedIds.add(id);
    return id;
  };

  const addedBlocks: SemanticBlock[] = [];
  const addedLines: Line[] = [];
  let nextLines: Line[] = [...lines];
  for (const block of blocks) {
    if (!block) continue;
    const dtype = readDtype(block);
    if (dtype === undefined) continue;
    const type = String(block.type);
    if (type === 'Inport') {
      const consumers = nextLines.filter((line) => line && line.from && line.from.block === block.id);
      if (consumers.length === 0) continue;
      const tsId = unique(`__ts__${String(block.id)}`);
      const inLineId = unique(`${tsId}__in`);
      addedBlocks.push({ id: tsId, type: 'TypeSpec', params: { type: dtype } });
      nextLines = nextLines.map((line) => (
        line && line.from && line.from.block === block.id
          ? { ...line, from: { block: tsId, port: INPORT_OUTPUT_PORT } }
          : line
      ));
      addedLines.push({
        id: inLineId,
        from: { block: String(block.id), port: INPORT_OUTPUT_PORT },
        to: { block: tsId, port: 'u' },
      });
    }
  }
  if (addedBlocks.length === 0) return def;
  return {
    ...def,
    blocks: [...blocks, ...addedBlocks],
    lines: [...nextLines, ...addedLines],
  };
}

/** 对全部子模块定义中的带 dtype 接口标签插入 TypeSpec 断言块；无改动时原样返回 */
export function lowerTypedLabels(normalized: NormalizedSemantic): NormalizedSemantic {
  const defs = normalized.subsystems;
  if (!defs || typeof defs !== 'object') return normalized;
  const nextDefs: Record<string, SubsystemDef> = {};
  let changed = false;
  for (const [defId, def] of Object.entries(defs)) {
    if (!def || typeof def !== 'object') {
      nextDefs[defId] = def;
      continue;
    }
    const lowered = lowerDef(def);
    if (lowered !== def) changed = true;
    nextDefs[defId] = lowered;
  }
  if (!changed) return normalized;
  return { ...normalized, subsystems: nextDefs };
}

export default lowerTypedLabels;

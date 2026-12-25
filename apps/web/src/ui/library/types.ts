/**
 * 模型库资产契约：与装配层 / 服务层共享的固定类型。
 */
import type { ModelDocument, SubsystemDef, View } from '@ode/contracts';

export type LibraryAssetKind = 'subsystem' | 'template';

export interface LibraryAssetRecord {
  schemaVersion: 1;
  id: string;
  kind: LibraryAssetKind;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
  definition?: SubsystemDef;
  view?: View;
  document?: ModelDocument;
  createdAt?: string;
  updatedAt?: string;
}

export interface LibraryAssetSummary {
  id: string;
  kind: LibraryAssetKind;
  name: string;
  description?: string;
  category?: string;
  tags?: string[];
  blocks: number;
  lines: number;
  ports: string[];
  /** 封装输入端口名（按定义内 Inport 顺序）；仅子模块资产提供 */
  inputPorts?: string[];
  /** 封装输出端口名（按定义内 Outport 顺序）；仅子模块资产提供 */
  outputPorts?: string[];
  parameters: number;
  updatedAt?: string;
  validation: { ok: boolean; diagnostics: string[] };
}

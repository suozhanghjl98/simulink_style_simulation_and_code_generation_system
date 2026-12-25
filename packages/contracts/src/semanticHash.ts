/**
 * 语义哈希（T00 冻结）：规范化 JSON → SHA-256（小写十六进制）。
 * - 规范化顺序：块 ID → 端口名；对象键顺序无关；数组按语义键重排。
 * - 绝不读取 ModelDocument.view：view 不同 / 几何扰动 / 删除 view 结果一致。
 * - 纯函数实现，不依赖 node:crypto，可在浏览器与 Node 复用。
 * 算法常量见 constants.SEMANTIC_HASH_ALGORITHM / SEMANTIC_HASH_CANONICALIZATION。
 */
import type {
  Boundaries,
  Line,
  OutputDecl,
  SemanticBlock,
  SemanticConfig,
  Semantic,
  SubsystemDef,
} from './model';
import type { NormalizedSemantic } from './ir';
import { compilerCacheKey } from './constants';

export { compilerCacheKey };

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** 稳定序列化：对象键排序、数组保序、undefined/NaN/Infinity → null、-0 → 0 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(Object.is(value, -0) ? 0 : value) : 'null';
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => stableStringify(item)).join(',')}]`;
      }
      const record = value as UnknownRecord;
      const parts: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const item = record[key];
        if (item !== undefined) {
          parts.push(`${JSON.stringify(key)}:${stableStringify(item)}`);
        }
      }
      return `{${parts.join(',')}}`;
    }
    default:
      return 'null';
  }
}

/** 规范化 JSON 文本（golden 哈希同口径） */
export function canonicalJson(value: unknown): string {
  return stableStringify(value);
}

/** 规范化 JSON 的 SHA-256（T23 golden ComputePlan 哈希入口） */
export function hashCanonicalJson(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function endpointKey(endpoint: unknown): string {
  if (!isRecord(endpoint)) return '';
  return `${String(endpoint.block ?? '')}\u0000${String(endpoint.port ?? '')}`;
}

function lineKey(line: Line): string {
  return [
    endpointKey(line.from),
    endpointKey(line.to),
    String(line.id ?? ''),
  ].join('\u0000');
}

function idKey(value: unknown): string {
  return isRecord(value) ? String(value.id ?? '') : '';
}

/**
 * 规范化子模块定义表：定义键排序，定义内块按 ID、连线按端点键排序。
 * 仅当存在非空定义表时返回对象（保持无子模块旧文档的规范化结果逐字节不变）。
 */
function normalizeSubsystems(raw: unknown): Record<string, SubsystemDef> | undefined {
  if (!isRecord(raw)) return undefined;
  const keys = Object.keys(raw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.length === 0) return undefined;
  const out: Record<string, SubsystemDef> = {};
  for (const key of keys) {
    const def = isRecord(raw[key]) ? (raw[key] as UnknownRecord) : {};
    const blocks = asArray<SemanticBlock>(def.blocks)
      .map((block) => (isRecord(block) ? ({ ...block } as SemanticBlock) : block))
      .sort((a, b) => idKey(a).localeCompare(idKey(b)));
    const lines = asArray<Line>(def.lines).slice().sort((a, b) => {
      const ka = lineKey(a);
      const kb = lineKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    let parameters: Record<string, import('./model').LocalParameterDecl> | undefined;
    if (isRecord(def.parameters)) {
      const paramKeys = Object.keys(def.parameters).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      if (paramKeys.length > 0) {
        parameters = {};
        for (const paramKey of paramKeys) {
          const entry = def.parameters[paramKey];
          if (!isRecord(entry)) continue;
          parameters[paramKey] = {
            type: String(entry.type) as import('./model').LocalParameterDecl['type'],
            ...(typeof entry.default === 'number' ? { default: entry.default } : {}),
            ...(entry.external === true ? { external: true } : {}),
          };
        }
      }
    }
    let enable: import('./model').EnableSpec | undefined;
    if (isRecord(def.enable)) {
      const rawEnable = def.enable;
      enable = {
        ...(typeof rawEnable.portName === 'string' ? { portName: rawEnable.portName } : {}),
        ...(rawEnable.statesWhenEnabling === 'hold' || rawEnable.statesWhenEnabling === 'reset'
          ? { statesWhenEnabling: rawEnable.statesWhenEnabling }
          : {}),
        ...(rawEnable.disabledOutput === 'hold' || rawEnable.disabledOutput === 'reset'
          ? { disabledOutput: rawEnable.disabledOutput }
          : {}),
        ...(typeof rawEnable.initialOutput === 'number' && Number.isFinite(rawEnable.initialOutput)
          ? { initialOutput: rawEnable.initialOutput }
          : {}),
      };
    }
    out[key] = {
      ...(typeof def.name === 'string' ? { name: def.name } : {}),
      ...(parameters ? { parameters } : {}),
      ...(enable ? { enable } : {}),
      blocks,
      lines,
    };
  }
  return out;
}

/** 从 ModelDocument 或裸 Semantic 中抽语义段；view 完全不参与 */
function extractSemantic(input: unknown): UnknownRecord {
  if (isRecord(input) && 'semantic' in input && isRecord(input.semantic)) {
    return input.semantic;
  }
  return isRecord(input) ? input : {};
}

/**
 * 规范化参数值：有限数值或有限数值组成的一维/二维数组（二维行长度一致）原样保留；
 * 非法值回退为 NaN（稳定序列化为 null），不抛错。
 * 标量输入保持与既有 Number(entry.value) 一致，确保历史模型语义哈希逐字节不变。
 */
export function normalizeParameterValue(value: unknown): number | number[] | number[][] {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (!Array.isArray(value)) return Number(value);
  if (value.length === 0) return Number.NaN;
  const first: unknown = value[0];
  if (typeof first === 'number') {
    if (!value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
      return Number.NaN;
    }
    return (value as number[]).slice();
  }
  if (Array.isArray(first)) {
    const cols = first.length;
    if (cols === 0) return Number.NaN;
    const rows: number[][] = [];
    for (const row of value) {
      if (!Array.isArray(row) || row.length !== cols) return Number.NaN;
      if (!row.every((item) => typeof item === 'number' && Number.isFinite(item))) {
        return Number.NaN;
      }
      rows.push((row as number[]).slice());
    }
    return rows;
  }
  return Number.NaN;
}

/**
 * 按"块 ID → 端口名"排序重建边表与节点顺序，去掉无关字段，输出 NormalizedSemantic。
 * 纯函数：不修改入参。
 */
export function normalizeSemantic(input: Semantic | unknown): NormalizedSemantic {
  const raw = extractSemantic(input);

  // 复制而非原地排序，保证输入不变
  const blocks = asArray<SemanticBlock>(raw.blocks)
    .map((block) => (isRecord(block) ? ({ ...block } as SemanticBlock) : block))
    .sort((a, b) => idKey(a).localeCompare(idKey(b)));

  const lines = asArray<Line>(raw.lines).slice().sort((a, b) => {
    const ka = lineKey(a);
    const kb = lineKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const boundaries: Boundaries = isRecord(raw.boundaries)
    ? ({ ...raw.boundaries } as unknown as Boundaries)
    : { inputs: [], constants: {} };

  const config: SemanticConfig = isRecord(raw.config)
    ? ({ ...raw.config } as unknown as SemanticConfig)
    : { solver: { type: 'fixed-step-euler', h: 0 } };

  const constants: Record<string, number> = {
    ...(isRecord(boundaries.constants) ? (boundaries.constants as Record<string, number>) : {}),
    ...(isRecord(raw.constants) ? (raw.constants as Record<string, number>) : {}),
  };

  const inputs = asArray<Boundaries['inputs'][number]>(boundaries.inputs)
    .slice()
    .sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
  const probes = asArray<SemanticConfig['probes'] extends (infer P)[] | undefined ? P : never>(
    config.probes,
  )
    .slice()
    .sort((a, b) =>
      `${String(a?.signal ?? '')}\u0000${String(a?.name ?? '')}`.localeCompare(
        `${String(b?.signal ?? '')}\u0000${String(b?.name ?? '')}`,
      ),
    );
  const outputs: OutputDecl[] = asArray<OutputDecl>(raw.outputs ?? boundaries.outputs)
    .slice()
    .sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));

  const subsystems = normalizeSubsystems(raw.subsystems);
  let parameters: Record<string, import('./model').ParameterDecl> | undefined;
  if (isRecord(raw.parameters)) {
    const keys = Object.keys(raw.parameters).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (keys.length > 0) {
      parameters = {};
      for (const key of keys) {
        const entry = raw.parameters[key];
        if (isRecord(entry)) {
          parameters[key] = {
            value: normalizeParameterValue(entry.value),
            type: String(entry.type) as import('./model').ParameterDecl['type'],
            ...(typeof entry.shape === 'string' ? { shape: entry.shape } : {}),
            ...(entry.kind === 'constant' || entry.kind === 'parameter' ? { kind: entry.kind } : {}),
            ...(typeof entry.tunable === 'boolean' ? { tunable: entry.tunable } : {}),
          };
        }
      }
    }
  }

  return {
    blocks,
    lines,
    boundaries: { ...boundaries, inputs, constants, ...(boundaries.outputs ? { outputs } : {}) },
    config: { ...config, ...(config.probes ? { probes } : {}) },
    constants,
    outputs,
    blockOrder: blocks.map((block) => String(block?.id ?? '')),
    lineOrder: lines.map((line) => String(line?.id ?? '')),
    ...(parameters ? { parameters } : {}),
    ...(subsystems ? { subsystems } : {}),
  };
}

/** 语义哈希：键顺序不同、view 不同、几何扰动三组输入结果一致 */
export function semanticHash(input: Semantic | unknown): string {
  return sha256Hex(stableStringify(normalizeSemantic(input)));
}

/** T09 缓存键 = semanticHash + COMPILER_VERSION */
export function semanticCacheKey(input: Semantic | unknown, version?: string): string {
  return compilerCacheKey(semanticHash(input), version);
}

/* ------------------------------ 纯 TS SHA-256 ----------------------------- */

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/** 纯函数 SHA-256：UTF-8 字符串或字节数组 → 64 位小写十六进制 */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const data = new Uint8Array(paddedLen);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  data[paddedLen - 8] = (hi >>> 24) & 0xff;
  data[paddedLen - 7] = (hi >>> 16) & 0xff;
  data[paddedLen - 6] = (hi >>> 8) & 0xff;
  data[paddedLen - 5] = hi & 0xff;
  data[paddedLen - 4] = (lo >>> 24) & 0xff;
  data[paddedLen - 3] = (lo >>> 16) & 0xff;
  data[paddedLen - 2] = (lo >>> 8) & 0xff;
  data[paddedLen - 1] = lo & 0xff;

  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const W = new Array<number>(64).fill(0);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      W[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = W[i - 15];
      const w2 = W[i - 2];
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0];
    let b = H[1];
    let c = H[2];
    let d = H[3];
    let e = H[4];
    let f = H[5];
    let g = H[6];
    let h = H[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  return H.map((word) => word.toString(16).padStart(8, '0')).join('');
}

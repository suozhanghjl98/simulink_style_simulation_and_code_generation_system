'use strict';
/**
 * T25 契约一致性与代码审计（只读、无副作用、可负例自检）。
 *
 * 运行方式：
 *   pnpm -w run audit                       正常审计；任何越界引用 → 非零退出码
 *   node scripts/audit.ts --inject-violation=<xyflow|view|malloc|sink>
 *                                          注入一条虚拟越界引用，用于证明规则生效（应退出 1）
 *   node scripts/audit.ts --selftest-negative
 *                                          负例自检：逐个 spawn 注入模式，断言其退出码非零且命中规则 ID
 *
 * 实现约束：只用 Node 22 可擦除的 TS 语法（类型标注 / interface / as），无 TS 专有运行时语法，
 * 因此 `node scripts/audit.ts` 可直接执行；同时满足 `tsc --noEmit -p tsconfig.json` strict 检查。
 * 本脚本不 import 任何同批次任务卡的实现，只对已完成产物做静态扫描。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const REPORT_REL = 'docs/04-assets/audit-report.md';
const DOC_REL = 'docs/04-执行任务分解.md';
const CARDS_REL = 'docs/04-assets/task-cards.json';
const ADAPTER_PREFIX = 'apps/web/src/adapter/';
const LINT_CONFIG_REL = '.eslintrc.json';
// 拼装而非字面量：避免本审计脚本自身被"库 API 只在 adapter 导入"的粗粒度扫描命中
const XYFLOW_PKG = '@xyflow' + '/' + 'react';

interface SourceEntry {
  rel: string;
  text: string;
}
interface RuleResult {
  id: string;
  invariant: string;
  title: string;
  failures: string[];
  evidence: string[];
}

/** 负例注入：虚拟文件参与与真实文件完全相同的扫描路径 */
const VIRTUAL: SourceEntry[] = [];

function read(rel: string): string | null {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
}

function readJson(rel: string): any {
  const text = read(rel);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toRel(full: string): string {
  return path.relative(ROOT, full).split(path.sep).join('/');
}

function walk(dir: string, out: string[]): void {
  let entries: any[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isFile()) continue;
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

function repoFiles(): string[] {
  const out: string[] = [];
  for (const dir of ['apps', 'packages', 'runtime', 'services', 'tests', 'scripts', 'examples']) {
    walk(path.join(ROOT, dir), out);
  }
  return out;
}

function byExtension(exts: RegExp): SourceEntry[] {
  const out: SourceEntry[] = [];
  for (const full of repoFiles()) {
    if (!exts.test(full)) continue;
    out.push({ rel: toRel(full), text: fs.readFileSync(full, 'utf8') });
  }
  return out;
}

/** 所有源码级文件（含虚拟负例） */
function sources(): SourceEntry[] {
  return byExtension(/\.(ts|tsx|js|jsx|mjs|cjs)$/).concat(
    VIRTUAL.filter((v: SourceEntry): boolean => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(v.rel)),
  );
}

/** C 生成产物（含虚拟负例） */
function cArtifacts(): SourceEntry[] {
  return byExtension(/\.(c|h)$/).concat(
    VIRTUAL.filter((v: SourceEntry): boolean => /\.(c|h)$/.test(v.rel)),
  );
}

/** 夹具 JSON（含虚拟负例），排除根配置与文档资产 */
function jsonArtifacts(): SourceEntry[] {
  const out: SourceEntry[] = [];
  for (const full of repoFiles()) {
    const rel = toRel(full);
    if (!/\.json$/.test(rel)) continue;
    if (!/^(examples|tests|packages\/contracts\/fixtures)\//.test(rel)) continue;
    out.push({ rel, text: fs.readFileSync(full, 'utf8') });
  }
  return out.concat(VIRTUAL.filter((v: SourceEntry): boolean => /\.json$/.test(v.rel)));
}

/** 仅去掉注释，保留字符串字面量（用于模块说明符抽取） */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 去掉注释与字符串字面量内容，保留代码结构（用于字段读取/语法结构判断） */
function stripCommentsAndStrings(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += '""';
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 抽出 ESM / CJS 的模块说明符；注释里的说明性文字不算引用 */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const code = stripComments(text);
  // 语句级正则取模块说明符；注释/断言文字中的库名不构成引用
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) out.push(match[1]);
  }
  return out;
}

function markdownLinks(section: string): string[] {
  return [...section.matchAll(/\]\(([^)]+)\)/g)].map((m: RegExpMatchArray): string => m[1]);
}

function canon(s: string): string {
  return s
    .replace(/`/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/[\s，。；、：:.,"']/g, '');
}

/** 解析 TS 接口的顶层字段名（花括号配平，忽略注释与嵌套对象/函数类型） */
function interfaceFields(text: string, name: string): string[] {
  const start = new RegExp('export interface ' + name + '\\s*\\{').exec(text);
  if (!start) return [];
  const clean = stripCommentsAndStrings(text);
  const start2 = new RegExp('export interface ' + name + '\\s*\\{').exec(clean);
  if (!start2) return [];
  let i = start2.index + start2[0].length;
  let depth = 1;
  let body = '';
  while (i < clean.length && depth > 0) {
    const ch = clean[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
    body += ch;
    i += 1;
  }
  const fields: string[] = [];
  let d = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_$][\w$]*)\??\s*:/.exec(line);
    if (m && d === 0) fields.push(m[1]);
    for (const ch of line) {
      if (ch === '{' || ch === '(' || ch === '[') d += 1;
      else if (ch === '}' || ch === ')' || ch === ']') d = Math.max(0, d - 1);
    }
  }
  return fields;
}

function quotedArray(text: string, name: string): string[] {
  const m = new RegExp('(?:export\\s+const\\s+)?' + name + '(?:\\s*:[^=]+)?\\s*=\\s*\\[([^\\]]*)\\]', 's').exec(text);
  if (!m) return [];
  return [...m[1].matchAll(/'([^']+)'/g)].map((x: RegExpMatchArray): string => x[1]);
}

function result(id: string, invariant: string, title: string, failures: string[], evidence: string[]): RuleResult {
  return { id, invariant, title, failures, evidence };
}

/* ------------------------------ 规则实现 ------------------------------ */

/** C01：task-cards.json 与 04 号文档第 4 节 26 张卡一致 */
function ruleCards(): RuleResult {
  const failures: string[] = [];
  const cardsDoc = readJson(CARDS_REL);
  const doc = read(DOC_REL);
  if (!cardsDoc || doc === null) return result('C01', 'I1–I7', '派发视图一致性', ['缺少 task-cards.json 或 04 号文档'], []);
  const cards: any[] = Array.isArray(cardsDoc.cards) ? cardsDoc.cards : [];
  const docLines = doc.split(/\r?\n/);
  const docCards: { id: string; title: string; lines: string[] }[] = [];
  let cur: { id: string; title: string; lines: string[] } | null = null;
  for (const line of docLines) {
    const m = /^### (T\d\d) (.+)$/.exec(line);
    if (m) { cur = { id: m[1], title: m[2], lines: [] }; docCards.push(cur); continue; }
    if (/^## /.test(line)) { cur = null; continue; }
    if (cur) cur.lines.push(line);
  }
  const expected = Array.from({ length: 26 }, (_: unknown, i: number): string => 'T' + String(i).padStart(2, '0'));
  const ids = cards.map((c: any): string => String(c.id));
  const missing = expected.filter((id: string): boolean => !ids.includes(id));
  if (missing.length) failures.push('task-cards.json 缺少任务 ID: ' + missing.join(', '));
  if (docCards.length !== 26) failures.push('04 号文档第 4 节任务卡数不是 26: ' + docCards.length);
  if (cards.length !== 26) failures.push('task-cards.json 卡数不是 26: ' + cards.length);
  const waves = [...new Set(cards.map((c: any): string => String(c.wave)))].sort();
  if (waves.join(',') !== 'W0,W1,W2,W3,W4') failures.push('波次覆盖异常: ' + waves.join(','));
  if (!Array.isArray(cardsDoc.waves) || cardsDoc.waves.join(',') !== 'W0,W1,W2,W3,W4') failures.push('waves 字段异常');
  if (!cardsDoc.gates || !cardsDoc.gates.G4 || String(cardsDoc.gates.G4).indexOf('audit') < 0) failures.push('G4 关卡未包含 audit');

  const findSection = (lines: string[], prefix: string): { header: string; items: string[] } => {
    const idx = lines.findIndex((l: string): boolean => l.startsWith(prefix));
    if (idx < 0) return { header: '', items: [] };
    const head = lines[idx].replace(new RegExp('^' + prefix + '：?'), '').trim();
    const items: string[] = head ? [head] : [];
    let k = idx + 1;
    while (k < lines.length && /^\s+\d+\./.test(lines[k])) {
      items.push(lines[k].replace(/^\s+\d+\.\s*/, ''));
      k += 1;
    }
    return { header: lines[idx], items };
  };

  for (const dc of docCards) {
    const card = cards.find((c: any): boolean => String(c.id) === dc.id);
    if (!card) { failures.push(dc.id + ' 文档有卡、JSON 无卡'); continue; }
    if (String(card.title) !== dc.title) failures.push(dc.id + ' 标题不一致');
    const waveLine = dc.lines.find((l: string): boolean => l.startsWith('- 波次/依赖'));
    if (!waveLine) { failures.push(dc.id + ' 文档缺波次/依赖行'); continue; }
    const note = waveLine.replace(/^- 波次\/依赖：?/, '').trim();
    if (String(card.wave) !== note.split('/')[0].trim()) failures.push(dc.id + ' 波次不一致');
    if (String(card.dependencyNote) !== note) failures.push(dc.id + ' dependencyNote 与文档不一致');
    const depPart = note.split('；')[0].split('/').slice(1).join('/');
    const deps = new Set<string>();
    for (const m of depPart.matchAll(/T(\d\d)[–—-]T(\d\d)/g)) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      for (let n = a; n <= b; n += 1) deps.add('T' + String(n).padStart(2, '0'));
    }
    const withoutRanges = depPart.replace(/T\d\d[–—-]T\d\d/g, '');
    for (const m of withoutRanges.matchAll(/\bT\d\d\b/g)) deps.add(m[0]);
    const docDeps = [...deps].sort();
    const jsonDeps = [...new Set<string>((Array.isArray(card.deps) ? card.deps : []).map(String))].sort();
    if (docDeps.join(',') !== jsonDeps.join(',')) {
      failures.push(dc.id + ' 依赖不一致: 文档=' + docDeps.join(',') + ' JSON=' + jsonDeps.join(','));
    }
    const ownsLine = dc.lines.find((l: string): boolean => l.startsWith('- 独占写'));
    const docOwns = ownsLine ? [...ownsLine.matchAll(/`([^`]+)`/g)].map((m: RegExpMatchArray): string => m[1]).sort() : [];
    const jsonOwns = (Array.isArray(card.owns) ? card.owns : []).map(String).sort();
    if (docOwns.join(',') !== jsonOwns.join(',')) {
      failures.push(dc.id + ' 独占写不一致: 文档=' + docOwns.join(',') + ' JSON=' + jsonOwns.join(','));
    }
    const fields = ['wave', 'deps', 'owns', 'checks', 'content'];
    for (const field of fields) {
      if (!Array.isArray(card[field]) && field !== 'wave') failures.push(dc.id + ' 缺字段 ' + field);
      else if (field === 'wave' && !card[field]) failures.push(dc.id + ' 缺字段 wave');
    }
    const checks = findSection(dc.lines, '- 检验目标');
    if (canon(checks.items.join('；')) !== canon((card.checks || []).join('；'))) {
      failures.push(dc.id + ' 检验目标字段与文档不一致');
    }
    const content = findSection(dc.lines, '- 执行内容');
    if (canon(content.items.join('；')) !== canon((card.content || []).join('；'))) {
      failures.push(dc.id + ' 执行内容与文档不一致');
    }
  }
  return result('C01', 'I1–I7', 'task-cards.json 与 04 号文档第 4 节一致（26 卡/波次/依赖/独占写/检验目标）', failures,
    [DOC_REL + ' 第 4 节', CARDS_REL, 'packages/contracts/src/audit.cjs']);
}

/** C02：四份 Schema 与 schema.ts 的 SCHEMA_IDS/requiredFields/createValidator 对齐 */
function ruleSchemas(): RuleResult {
  const failures: string[] = [];
  const names = ['ModelDocument', 'ComputePlan', 'ExecutablePlan', 'Frame'];
  const schemaTs = read('packages/contracts/src/schema.ts');
  if (schemaTs === null) return result('C02', 'I1–I7', '四份 Schema 与校验工具', ['缺少 schema.ts'], []);
  const ids = new Set<string>();
  for (const name of names) {
    const rel = 'packages/contracts/schema/' + name + '.schema.json';
    const schema = readJson(rel);
    if (!schema) { failures.push('缺少或无法解析 ' + rel); continue; }
    if (!schema.$id || ids.has(schema.$id)) failures.push(name + '.schema.json 的 $id 缺失或重复');
    ids.add(schema.$id);
    const expectedId = 'https://ode-contracts.local/schema/' + name + '.schema.json';
    if (schema.$id !== expectedId) failures.push(name + ' 的 $id 与 SCHEMA_IDS 约定不符');
    if (schemaTs.indexOf("'" + expectedId + "'") < 0) failures.push('schema.ts 的 SCHEMA_IDS 缺少 ' + name);
    if (!Array.isArray(schema.required) || schema.required.length === 0) failures.push(name + ' 无必填字段');
    if (!schema.properties || Object.keys(schema.properties).length === 0) failures.push(name + ' 无 properties');
  }
  for (const symbol of ['export const SCHEMAS', 'export const SCHEMA_IDS', 'export function createValidator', 'export function getSchema', 'export function requiredFields', 'SCHEMAS[name] as { required?: string[] }']) {
    if (schemaTs.indexOf(symbol) < 0) failures.push('schema.ts 缺少 ' + symbol);
  }
  return result('C02', 'I1–I7', '四份 Schema 存在、$id 唯一、requiredFields/getSchema/createValidator 齐备', failures,
    ['packages/contracts/src/schema.ts', 'packages/contracts/src/schema.test.ts', 'packages/contracts/src/contracts.test.ts']);
}

/** C03：ComputePlan / ExecutablePlan / Frame（及 ModelDocument）字段级一致 */
function ruleFields(): RuleResult {
  const failures: string[] = [];
  const plansTs = read('packages/contracts/src/plans.ts');
  const modelTs = read('packages/contracts/src/model.ts');
  if (plansTs === null || modelTs === null) {
    return result('C03', 'I1–I7', 'Schema ↔ TS 字段级一致', ['缺少 plans.ts 或 model.ts'], []);
  }
  const map: Record<string, { file: string; text: string }> = {
    ComputePlan: { file: 'packages/contracts/src/plans.ts', text: plansTs },
    ExecutablePlan: { file: 'packages/contracts/src/plans.ts', text: plansTs },
    Frame: { file: 'packages/contracts/src/plans.ts', text: plansTs },
    ModelDocument: { file: 'packages/contracts/src/model.ts', text: modelTs },
  };
  for (const [name, info] of Object.entries(map)) {
    const schema = readJson('packages/contracts/schema/' + name + '.schema.json');
    if (!schema) { failures.push('缺少 ' + name + ' Schema'); continue; }
    const fields = interfaceFields(info.text, name);
    if (fields.length === 0) { failures.push(info.file + ' 未找到 interface ' + name); continue; }
    for (const required of schema.required || []) {
      if (!fields.includes(required)) failures.push(name + ' 的必填字段 ' + required + ' 不在 ' + info.file + ' 的接口中');
    }
    for (const prop of Object.keys(schema.properties || {})) {
      if (!fields.includes(prop)) failures.push(name + ' 的 Schema 属性 ' + prop + ' 不在 ' + info.file + ' 的接口中');
    }
  }
  return result('C03', 'I1–I7', 'ComputePlan/ExecutablePlan/Frame 与四份 Schema 字段级一致', failures,
    ['packages/contracts/src/plans.ts', 'packages/contracts/src/model.ts', 'packages/contracts/src/schema.test.ts']);
}

/** C04：sources 固定槽位与状态布局对齐 */
function ruleSources(): RuleResult {
  const failures: string[] = [];
  const cp = readJson('packages/contracts/schema/ComputePlan.schema.json');
  const ep = readJson('packages/contracts/schema/ExecutablePlan.schema.json');
  const constants = read('packages/contracts/src/constants.ts');
  const plansTs = read('packages/contracts/src/plans.ts');
  const planTs = read('packages/compiler/src/plan.ts');
  const c99 = read('runtime/codegen/c99.ts');
  const state = read('runtime/solver/state.ts');
  if (!cp || !ep || constants === null || plansTs === null) {
    return result('C04', 'I5', 'sources 固定槽位 ↔ 状态布局', ['缺少契约/布局文件'], []);
  }
  const source = cp.definitions && cp.definitions.Source;
  if (!source) failures.push('ComputePlan.schema.json 缺 definitions.Source');
  else {
    const required = (source.required || []).slice().sort().join(',');
    if (required !== 'id,kind,slot') failures.push('Source.required 应为 slot/kind/id，实际 ' + required);
    const kinds = (source.properties && source.properties.kind && source.properties.kind.enum) || [];
    const frozen = quotedArray(constants, 'SOURCE_KINDS');
    if (kinds.slice().sort().join(',') !== frozen.slice().sort().join(',')) {
      failures.push('Source.kind 枚举与 SOURCE_KINDS 不一致');
    }
    for (const k of ['unitdelay-state', 'zoh-latch', 'integrator-state']) {
      if (!kinds.includes(k)) failures.push('Source.kind 缺少状态槽位 ' + k);
    }
    if (String(cp.properties.sources.description).indexOf('固定槽位') < 0) failures.push('sources 未声明固定槽位语义');
    const tsFields = interfaceFields(plansTs, 'Source').sort().join(',');
    const schemaFields = Object.keys(source.properties || {}).sort().join(',');
    if (tsFields !== schemaFields) failures.push('Source 接口字段与 Schema 不一致: ' + tsFields + ' vs ' + schemaFields);
  }
  const layout = ep.definitions && ep.definitions.StateLayout;
  const groups = ['continuous', 'discrete', 'zoh'];
  if (!layout) failures.push('ExecutablePlan.schema.json 缺 definitions.StateLayout');
  else {
    if ((layout.required || []).slice().sort().join(',') !== groups.join(',')) failures.push('StateLayout 三组不齐');
    const entry = ep.definitions && ep.definitions.StateLayoutEntry;
    const slotDesc = entry && entry.properties && entry.properties.slot && entry.properties.slot.description;
    if (String(slotDesc).indexOf('ComputePlan.sources') < 0) failures.push('StateLayoutEntry.slot 未声明对应 ComputePlan.sources 固定槽位');
  }
  const tsLayout = interfaceFields(plansTs, 'StateLayout').sort().join(',');
  if (tsLayout !== groups.join(',')) failures.push('plans.ts StateLayout 与 Schema 三组不一致');
  if (interfaceFields(plansTs, 'StateLayoutEntry').indexOf('slot') < 0) failures.push('StateLayoutEntry 缺 slot 对齐字段');
  if (state !== null) {
    if (quotedArray(state, 'STATE_GROUPS').join(',') !== groups.join(',')) failures.push('state.ts STATE_GROUPS 与布局三组不一致');
    if (state.indexOf('bySlot') < 0) failures.push('state.ts 缺固定槽位 → 紧凑状态下标映射');
  }
  if (planTs !== null) {
    const code = stripCommentsAndStrings(planTs);
    // 固定源槽位必须独立于复用区间：pushSource 以固定游标发号，复用扫描从
    // fixedSlots（固定源跨度总和 + 循环体窗口）之后起算，pinned 槽位不回收入 free。
    const exclusion: Array<[RegExp, string]> = [
      [/\bslot:\s*fixedSourceSlots\b/, 'pushSource 未以固定游标 fixedSourceSlots 分配源槽位'],
      [/\bfixedSlots:\s*fixedSourceSlots\s*\+\s*loopBodySlots\b/, 'GraphContext.fixedSlots 未涵盖固定源槽位跨度'],
      [/linearScanSlots\([^)]*ctx\.fixedSlots/, 'linearScanSlots 未以 ctx.fixedSlots 作为复用起始槽位'],
      [/\blet\s+next\s*=\s*firstSlot\b/, 'linearScanSlots 未从 firstSlot 起算复用槽位'],
      [/\bif\s*\(\s*!live\[j\]\.pinned\s*\)/, 'linearScanSlots 未把固定/pinned 槽位排除出 free 复用池'],
      [/\btoken\s*>=\s*0\s*&&\s*token\s*<\s*ctx\.fixedSlots\b/, 'resolveRef 未以 fixedSlots 界定固定源槽位窗口'],
    ];
    for (const [re, msg] of exclusion) {
      if (!re.test(code)) failures.push('plan.ts ' + msg);
    }
    // 固定槽位必须按 size/shape 跨度顺序连续分配：游标从 0 起，先按当前游标发号，
    // 再按 span（缺省 1）推进，并登记多元素源起始槽位形状；总槽位数不小于固定区。
    const spanOrder: Array<[RegExp, string]> = [
      [/\blet\s+fixedSourceSlots\s*=\s*0\b/, '未初始化固定源槽位游标'],
      [/\bconst\s+span\s*=\s*size\s*!==\s*undefined[\s\S]*?\?\s*size\s*:\s*1\b/, 'pushSource 未按 size 推导槽位跨度（缺省 1）'],
      [/\bfixedSourceSlots\s*\+=\s*span\b/, 'pushSource 未按跨度 span 推进固定槽位游标'],
      [/\bslotShapes\[src\.slot\]\s*=\s*spec\b/, 'pushSource 未登记多元素源起始槽位形状'],
      [/\bconst\s+slots\s*=\s*Math\.max\(assign\.slots,\s*ctx\.fixedSlots\)/, 'ComputePlan.slots 未保证覆盖固定槽位'],
    ];
    for (const [re, msg] of spanOrder) {
      if (!re.test(code)) failures.push('plan.ts ' + msg);
    }
    const allocAt = code.search(/\bslot:\s*fixedSourceSlots\b/);
    const advanceAt = code.search(/\bfixedSourceSlots\s*\+=\s*span\b/);
    if (allocAt >= 0 && advanceAt >= 0 && allocAt > advanceAt) {
      failures.push('plan.ts 固定槽位游标推进早于槽位分配（破坏按跨度顺序分配）');
    }
    if (/\b(?:fixedSourceSlots|fixedSlots)\s*(?::|\+=|=)\s*sources\.length\b/.test(code)) {
      failures.push('plan.ts 固定槽位退化为按 sources.length 计数（未按跨度累计）');
    }
  }
  if (c99 !== null) {
    if (c99.indexOf('real_t v[${slots}]') < 0) failures.push('c99.ts 未产出静态槽位数组 real_t v[slots]');
    for (const k of ['unitdelay-state', 'zoh-latch']) {
      if (c99.indexOf("case '" + k + "'") < 0) failures.push('c99.ts 缺固定槽位映射 ' + k);
    }
  }
  return result('C04', 'I5', 'sources 固定槽位、SOURCE_KINDS、StateLayout 三组与 bySlot 对齐', failures,
    ['packages/contracts/schema/ComputePlan.schema.json', 'packages/contracts/schema/ExecutablePlan.schema.json',
      'packages/compiler/src/plan.test.ts', 'runtime/solver/state.ts', 'runtime/codegen/c99.test.ts']);
}

/** C05：@xyflow/react 只在 apps/web/src/adapter/** 导入 */
function ruleXyflow(): RuleResult {
  const failures: string[] = [];
  let adapterImports = 0;
  for (const file of sources()) {
    for (const spec of specifiers(file.text)) {
      if (spec !== XYFLOW_PKG && !spec.startsWith(XYFLOW_PKG + '/')) continue;
      if (!file.rel.startsWith(ADAPTER_PREFIX)) {
        failures.push('越界引用 ' + spec + ' @ ' + file.rel + '（仅允许 ' + ADAPTER_PREFIX + '）');
      } else adapterImports += 1;
    }
  }
  if (adapterImports === 0) failures.push('adapter 目录未找到唯一的库 API 桥接导入');
  const lint = readJson(LINT_CONFIG_REL);
  if (!lint || !lint.rules || !lint.rules['no-restricted-imports'] || lint.rules['no-restricted-imports'][0] !== 'error') {
    failures.push(LINT_CONFIG_REL + ' 缺少 no-restricted-imports: error');
  } else {
    const rule = lint.rules['no-restricted-imports'][1] || {};
    const paths = (rule.paths || []).map((p: any): string => String(p.name));
    if (!paths.includes(XYFLOW_PKG)) failures.push('lint 规则未限制 ' + XYFLOW_PKG);
    const groups = (rule.patterns || []).flatMap((p: any): string[] => (p.group || []).map(String));
    if (!groups.some((g: string): boolean => g.startsWith(XYFLOW_PKG + '/'))) failures.push('lint 规则未限制库子路径');
    const overrides = lint.overrides || [];
    const allowed = overrides.filter((o: any): boolean =>
      (o.rules || {})['no-restricted-imports'] === 'off' &&
      (o.files || []).every((f: string): boolean => f.startsWith(ADAPTER_PREFIX)));
    if (allowed.length === 0) failures.push('lint override 未只在 adapter 目录放行');
  }
  return result('C05', 'I1', '库 API 只在 apps/web/src/adapter/** 导入 + lint 规则兜底', failures,
    ['.eslintrc.json', 'apps/web/src/adapter/xyflow.ts', 'apps/web/src/adapter/adapter.test.ts']);
}

/** C06：编译器实现不读 view 字段、不依赖 Web 框架 */
function ruleCompilerPurity(): RuleResult {
  const failures: string[] = [];
  const webFrameworks = /^(react|react-dom|vite|next|vue|express|fastify|zustand|jsdom|uplot|jquery)(\/|$)/;
  let implCount = 0;
  for (const file of sources()) {
    if (!file.rel.startsWith('packages/compiler/')) continue;
    if (/\.(test|spec)\.(ts|tsx|js)$/.test(file.rel)) continue;
    implCount += 1;
    const clean = stripCommentsAndStrings(file.text);
    if (/\.\s*view\b/.test(clean) || /\[\s*['"]view['"]\s*\]/.test(clean)) {
      failures.push('编译器实现读取 view 字段 @ ' + file.rel);
    }
    for (const spec of specifiers(file.text)) {
      if (spec === XYFLOW_PKG || spec.startsWith(XYFLOW_PKG + '/') || webFrameworks.test(spec)) {
        failures.push('编译器实现引入 Web 框架依赖 ' + spec + ' @ ' + file.rel);
      }
    }
  }
  if (implCount === 0) failures.push('未扫描到编译器实现文件');
  const hash = read('packages/compiler/src/index.ts');
  if (hash !== null && hash.indexOf('绝不读取 view') < 0) failures.push('index.ts 未声明 headless/view 无关约束');
  return result('C06', 'I1', 'packages/compiler/** 无 view 字段读取、无 Web 框架依赖', failures,
    ['packages/compiler/src/index.ts', 'packages/compiler/src/semanticHash.ts', 'packages/compiler/src/index.test.ts']);
}

const ALLOC_RE = /\b(malloc|calloc|realloc|free|alloca)\s*\(/;

/** C07：生成代码无 malloc / 递归 */
function ruleCodegen(): RuleResult {
  const failures: string[] = [];
  const c99 = read('runtime/codegen/c99.ts');
  const report = read('runtime/codegen/report.ts');
  const test = read('runtime/codegen/c99.test.ts');
  if (c99 !== null) {
    // 只取生成器实际会打印到 C 文件的字符串/模板字面量
    const literals: string[] = [];
    for (const m of c99.matchAll(/'([^'\\]*(?:\\.[^'\\]*)*)'/g)) literals.push(m[1]);
    for (const m of c99.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)) literals.push(m[1]);
    for (const m of c99.matchAll(/`([^`]*)`/g)) literals.push(m[1]);
    const emitted = literals.join('\n');
    const bad = ALLOC_RE.exec(emitted);
    if (bad) failures.push('生成器模板出现动态分配调用 ' + bad[1]);
    if (c99.indexOf('static void model_compute(') < 0) failures.push('c99.ts 缺唯一静态计算函数 model_compute');
    if (c99.indexOf('model_compute(s, in, out, due)') < 0) failures.push('model_step 未复用唯一计算函数');
  } else failures.push('缺少 runtime/codegen/c99.ts');
  if (report !== null) {
    if (report.indexOf('export function checkC99Invariants') < 0) failures.push('report.ts 缺 checkC99Invariants');
    if (report.indexOf('E_RECURSION') < 0) failures.push('report.ts 缺递归调用图检测');
    if (report.indexOf('FORBIDDEN_ALLOCATORS') < 0) failures.push('report.ts 缺动态分配禁用规则');
    if (report.indexOf('CODEGEN_INVARIANTS') < 0) failures.push('report.ts 缺 I1–I7 代码生成侧证据');
  } else failures.push('缺少 runtime/codegen/report.ts');
  if (test !== null && test.indexOf('无 malloc / 递归') < 0) failures.push('c99.test.ts 缺无 malloc/递归断言');
  // C 生成产物（若存在）：禁用分配器、禁用自调用/互递归
  let artifacts = 0;
  for (const file of cArtifacts()) {
    artifacts += 1;
    const clean = stripCommentsAndStrings(file.text);
    const bad = ALLOC_RE.exec(clean);
    if (bad) failures.push('生成代码含动态分配 ' + bad[1] + ' @ ' + file.rel);
    for (const m of file.text.matchAll(/\b(?:static\s+)?void\s+(\w+)\s*\([^)]*\)\s*\{/g)) {
      const name = m[1];
      const start = file.text.indexOf('{', m.index);
      let depth = 0;
      let end = start;
      for (; end < file.text.length; end += 1) {
        if (file.text[end] === '{') depth += 1;
        else if (file.text[end] === '}') { depth -= 1; if (depth === 0) break; }
      }
      const body = file.text.slice(start + 1, end);
      if (new RegExp('\\b' + name + '\\s*\\(').test(body)) failures.push('生成代码递归自调用 ' + name + ' @ ' + file.rel);
    }
  }
  return result('C07', 'I7', '生成代码无 malloc / 递归（生成器模板 + C 产物 + 静态断言）', failures,
    ['runtime/codegen/c99.ts', 'runtime/codegen/report.ts', 'runtime/codegen/c99.test.ts', '生成产物 ' + artifacts + ' 份']);
}

/** C08：sinks 仅 unitdelay */
function ruleSinks(): RuleResult {
  const failures: string[] = [];
  const cp = readJson('packages/contracts/schema/ComputePlan.schema.json');
  const constants = read('packages/contracts/src/constants.ts');
  const c99 = read('runtime/codegen/c99.ts');
  const planTs = read('packages/compiler/src/plan.ts');
  const sink = cp && cp.definitions && cp.definitions.Sink;
  if (!sink || sink.properties.kind.const !== 'unitdelay') failures.push('Schema 的 Sink.kind 未固定为 unitdelay');
  if (constants !== null) {
    const kinds = quotedArray(constants, 'SINK_KINDS');
    if (kinds.join(',') !== 'unitdelay') failures.push('SINK_KINDS 不是唯一 unitdelay');
  }
  if (c99 !== null && c99.indexOf("sink.kind !== 'unitdelay'") < 0) failures.push('c99.ts 未拒绝非 unitdelay sink');
  if (planTs !== null && planTs.indexOf("kind: 'unitdelay'") < 0) failures.push('plan.ts 未产出 unitdelay sink');
  // 夹具 JSON 递归查找 sinks 数组
  const visit = (value: any, where: string): void => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) visit(value[i], where + '/' + i);
      return;
    }
    if (value && typeof value === 'object') {
      if (Array.isArray(value.sinks)) {
        for (const s of value.sinks) {
          if (s && s.kind !== undefined && s.kind !== 'unitdelay') {
            failures.push('越界 sink.kind=' + String(s.kind) + ' @ ' + where + '/sinks');
          }
        }
      }
      for (const [k, v] of Object.entries(value)) visit(v, where + '/' + k);
    }
  };
  for (const file of jsonArtifacts()) {
    try { visit(JSON.parse(file.text), file.rel); } catch { /* 非 JSON 夹具忽略 */ }
  }
  return result('C08', 'I5', 'sinks 仅 unitdelay（Schema const / SINK_KINDS / 生成器拒绝 / 夹具扫描）', failures,
    ['packages/contracts/schema/ComputePlan.schema.json', 'packages/contracts/src/constants.ts',
      'packages/contracts/src/schema.test.ts', 'packages/compiler/src/plan.test.ts', 'runtime/codegen/c99.test.ts']);
}

/** C10：I2/I3/I4/I6/I7 的支撑性静态检查 */
function ruleInvariantSupport(): RuleResult {
  const failures: string[] = [];
  const constants = read('packages/contracts/src/constants.ts');
  const graph = read('packages/compiler/src/graph.ts');
  const parser = read('packages/compiler/src/body/parser.ts');
  const runtimeTs = read('packages/contracts/src/runtime.ts');
  const blocks = read('packages/blockspecs/src/blocks.ts');
  const expectedTypes = ['Integrator', 'ZOH', 'UnitDelay', 'Compute', 'Constant', 'Goto', 'From', 'Observer', 'SignalWrite', 'SignalRead', 'Subsystem', 'Inport', 'Outport', 'TypeSpec', 'Convert'];
  if (constants !== null) {
    if (quotedArray(constants, 'BLOCK_TYPES').sort().join(',') !== expectedTypes.slice().sort().join(',')) {
      failures.push('I2 BLOCK_TYPES 不是封闭块类型集合');
    }
    for (const code of ['E_LOOP_NO_STATE', 'E_DISCRETE_SRC', 'E_GOTO_TAG', 'E_COMPUTE_STATE', 'E_RATE', 'W_DYNAMIC_FLOW']) {
      if (constants.indexOf(code) < 0) failures.push('冻结诊断码缺失 ' + code);
    }
  } else failures.push('缺少 constants.ts');
  if (graph !== null) {
    if (graph.indexOf('E_LOOP_NO_STATE') < 0) failures.push('I4 graph.ts 缺组合环诊断');
    if (graph.indexOf('E_DISCRETE_SRC') < 0) failures.push('I5 graph.ts 缺离散闭包诊断');
    if (!/cycle|环|topolog|拓扑/i.test(graph)) failures.push('I4 graph.ts 缺环/拓扑检查');
  } else failures.push('缺少 graph.ts');
  if (parser !== null) {
    if (parser.indexOf('E_COMPUTE_STATE') < 0) failures.push('I3 parser.ts 缺持久状态拒绝');
    if (parser.indexOf('setInterval') < 0) failures.push('I3 parser.ts 缺副作用/隐式时间黑名单');
  } else failures.push('缺少 parser.ts');
  if (blocks !== null) {
    for (const t of expectedTypes.slice(0, 4)) {
      if (blocks.indexOf(t) < 0) failures.push('I2 blocks.ts 缺注册块 ' + t);
    }
  }
  const nine = ['create', 'init', 'advance', 'set_param', 'read_probe', 'pause', 'resume', 'stop', 'close'];
  if (runtimeTs !== null) {
    const iface = runtimeTs.slice(runtimeTs.indexOf('export interface SolverRuntime'));
    const body = iface.slice(0, iface.indexOf('\n}'));
    const found = nine.filter((m: string): boolean => new RegExp('\\b' + m + '\\s*\\(').test(body));
    if (found.length !== 9) failures.push('I6 SolverRuntime 九方法不齐: ' + found.join(','));
  } else failures.push('缺少 runtime.ts');
  for (const file of sources()) {
    // I7 约束前端生产代码；*.test.ts 的真实实现交叉验证不进入前端 bundle
    if (!file.rel.startsWith('apps/web/') || file.rel.endsWith('.test.ts')) continue;
    for (const spec of specifiers(file.text)) {
      if (/(^|\/)(packages\/compiler|runtime\/solver|runtime\/codegen)($|\/)/.test(spec) ||
          /@ode\/(compiler|solver|codegen)/.test(spec)) {
        failures.push('I7 前端引入后端计算实现 ' + spec + ' @ ' + file.rel);
      }
    }
  }
  return result('C10', 'I2/I3/I4/I6/I7', '块类型封闭、运算无状态、组合环、求解器可替换、前后端分离', failures,
    ['packages/contracts/src/constants.ts', 'packages/contracts/src/runtime.ts',
      'packages/compiler/src/graph.ts', 'packages/compiler/src/body/parser.ts', 'packages/blockspecs/src/blocks.ts']);
}

/** C09：审计报告覆盖 I1–I7，每条有可点击证据与测试名/ID */
function ruleReport(): RuleResult {
  const failures: string[] = [];
  const report = read(REPORT_REL);
  if (report === null) return result('C09', 'I1–I7', '审计报告证据', ['缺少 ' + REPORT_REL], []);
  if (report.indexOf('待 T24 集成后复核') < 0) failures.push('报告未标注待 T24 集成后复核项');
  const sections: Record<string, string> = {};
  const heads = [...report.matchAll(/^### (I[1-7])\b[^\n]*$/gm)];
  for (let i = 0; i < heads.length; i += 1) {
    sections[heads[i][1]] = report.slice(heads[i].index, i + 1 < heads.length ? heads[i + 1].index : report.length);
  }
  const testSources = sources().filter((s: SourceEntry): boolean => /\.(test|spec)\.(ts|tsx)$/.test(s.rel));
  for (let n = 1; n <= 7; n += 1) {
    const key = 'I' + n;
    const section = sections[key];
    if (!section) { failures.push('报告缺 ' + key + ' 章节'); continue; }
    const links = markdownLinks(section);
    const resolved = links.filter((link: string): boolean => {
      if (/^(https?:|#)/.test(link)) return false;
      return fs.existsSync(path.resolve(ROOT, 'docs/04-assets', link));
    });
    if (resolved.length < 2) failures.push(key + ' 可点击证据链接不足（解析到 ' + resolved.length + ' 个）');
    const tokens = [...section.matchAll(/`([^`]+)`/g)].map((m: RegExpMatchArray): string => m[1]);
    const named = tokens.filter((t: string): boolean =>
      t.length > 5 && !t.includes('/') && testSources.some((s: SourceEntry): boolean =>
        s.text.indexOf("it('" + t + "'") >= 0 || s.text.indexOf('it("' + t + '"') >= 0));
    if (named.length === 0) failures.push(key + ' 缺可定位的测试名（未在任何 it() 中找到）');
    if (section.indexOf('AUD-' + key) < 0) failures.push(key + ' 缺稳定测试/证据 ID AUD-' + key);
  }
  return result('C09', 'I1–I7', '审计报告逐条覆盖 I1–I7，含相对路径链接与测试名/ID', failures,
    [REPORT_REL, 'packages/contracts/src/schema.test.ts', 'apps/web/src/adapter/adapter.test.ts']);
}

function runRules(): RuleResult[] {
  return [
    ruleCards(), ruleSchemas(), ruleFields(), ruleSources(), ruleXyflow(),
    ruleCompilerPurity(), ruleCodegen(), ruleSinks(), ruleInvariantSupport(), ruleReport(),
  ];
}

/* ------------------------------ 命令入口 ------------------------------ */

const INJECTIONS: Record<string, { rel: string; text: string; label: string }> = {
  xyflow: {
    rel: 'apps/web/src/ui/nodes/__audit_negative.ts',
    text: 'export { Handle } from ' + "'" + XYFLOW_PKG + "';",
    label: '库 API 越界导入',
  },
  view: {
    rel: 'packages/compiler/src/__audit_negative.ts',
    text: 'export function bad(doc: any): unknown { return doc.view.nodes; }',
    label: '编译器读取 view 字段',
  },
  malloc: {
    rel: 'examples/__audit_negative.c',
    text: 'void model_compute(void) { void *p = malloc(8); model_compute(); (void)p; }',
    label: '生成代码 malloc / 递归',
  },
  sink: {
    rel: 'examples/__audit_negative.json',
    text: '{"sinks":[{"name":"bad","slot":0,"kind":"zoh"}]}',
    label: 'sinks 非 unitdelay',
  },
};

function inject(key: string): boolean {
  const item = INJECTIONS[key];
  if (!item) return false;
  VIRTUAL.push({ rel: item.rel, text: item.text });
  return true;
}

function printSummary(rules: RuleResult[]): number {
  let failed = 0;
  for (const rule of rules) {
    if (rule.failures.length === 0) {
      console.log('PASS [' + rule.id + '] ' + rule.title);
    } else {
      failed += 1;
      console.log('FAIL [' + rule.id + '] ' + rule.title);
      for (const f of rule.failures) console.log('       - ' + f);
    }
  }
  return failed;
}

function main(): void {
  const argv = process.argv.slice(2);
  const selftest = argv.indexOf('--selftest-negative') >= 0;
  const injectArg = argv.find((a: string): boolean => a.startsWith('--inject-violation='));

  if (selftest) {
    console.log('负例自检：注入越界引用并断言审计返回非零退出码');
    let ok = true;
    for (const key of Object.keys(INJECTIONS)) {
      const child = spawnSync(process.execPath, [...process.execArgv, __filename, '--inject-violation=' + key], {
        cwd: ROOT, encoding: 'utf8',
      });
      const out = (child.stdout || '') + (child.stderr || '');
      const detected = child.status !== 0 && /FAIL \[/.test(out);
      console.log((detected ? 'PASS' : 'FAIL') + ' 负例 ' + key + ' (' + INJECTIONS[key].label + ') exit=' + child.status);
      for (const line of out.split(/\r?\n/).filter((l: string): boolean => l.startsWith('FAIL [') || l.startsWith('       - 越界') || l.startsWith('       - 生成代码') || l.startsWith('       - 编译器'))) {
        console.log('       ' + line.trim());
      }
      if (!detected) ok = false;
    }
    console.log(ok ? '负例自检 OK：所有越界引用均返回非零退出码' : '负例自检 FAIL');
    process.exit(ok ? 0 : 1);
  }

  if (injectArg) {
    const key = injectArg.split('=')[1];
    if (!inject(key)) {
      console.error('未知注入类型: ' + key);
      process.exit(2);
    }
    console.log('注入负例：' + INJECTIONS[key].label + ' → ' + INJECTIONS[key].rel);
  }

  const rules = runRules();
  const failed = printSummary(rules);
  // 修复轮后：T14 stdio.ts、T15 equivalence.ts、T23 fixtures/examples 均已落地，
  // 不再列入 PENDING；仅 T24 的 e2e 用例与 verify.ts 仍待集成。
  // 判定口径按"实际内容"而非字符串路径：目录以非 .gitkeep 内容文件为准，文件以存在为准。
  // 口径修正理由：旧实现用 p.path.replace('/**', '') 判存在，对 'examples/** 夹具' 得到
  // 'examples 夹具' 这一不存在的伪路径，导致已落地的夹具被误报为 SKIP。
  const pending = [
    { path: 'tests/e2e', note: 'T24 独占写，当前仅 .gitkeep 占位，待 T24 集成后复核', dir: true },
    { path: 'scripts/verify.ts', note: 'T24 独占写，待 T24 集成后复核', dir: false },
  ];
  for (const p of pending) {
    const full = path.join(ROOT, p.path);
    const landed = p.dir
      ? fs.existsSync(full) && fs.readdirSync(full).some((name: string): boolean => name !== '.gitkeep')
      : fs.existsSync(full);
    if (!landed) console.log('SKIP [PENDING-T24] ' + p.path + (p.dir ? '/**' : '') + '：' + p.note);
  }
  if (failed > 0) {
    console.error('audit FAIL: ' + failed + ' 条规则未通过（越界引用返回非零退出码）');
    process.exit(1);
  }
  console.log('audit OK: ' + rules.length + ' 条规则全绿；负例自检见 --selftest-negative');
}

main();

'use strict';
/**
 * T00 基线一致性检查（只读、无副作用）。
 * T25 会在 scripts/audit.ts 中扩展为 I1–I7 的完整审计；本文件是 W0 即可运行的门槛。
 * 注意：pnpm 内建 `pnpm audit` 与同名 script 冲突，请用 `pnpm -w run audit` 调用本脚本。
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..', '..');
const failures = [];
const readJson = (relative) =>
  JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));

// 1. task-cards.json 机读派发视图完整性
const cardsDoc = readJson(path.join('docs', '04-assets', 'task-cards.json'));
const cards = cardsDoc.cards || [];
const expectedIds = Array.from({ length: 26 }, (_, i) => `T${String(i).padStart(2, '0')}`);
const ids = cards.map((card) => card.id);
const missing = expectedIds.filter((id) => !ids.includes(id));
if (missing.length) failures.push(`task-cards.json 缺少任务 ID: ${missing.join(', ')}`);
const malformed = cards.filter(
  (card) =>
    !card.id ||
    !card.wave ||
    !Array.isArray(card.deps) ||
    !Array.isArray(card.owns) ||
    !Array.isArray(card.checks) ||
    !Array.isArray(card.content),
);
if (malformed.length) failures.push(`任务卡字段不全: ${malformed.map((c) => c.id).join(', ')}`);
const waves = [...new Set(cards.map((card) => card.wave))].sort();
if (waves.join(',') !== 'W0,W1,W2,W3,W4') failures.push(`波次覆盖异常: ${waves.join(',')}`);

// 2. 四份 Schema 存在且 $id 唯一
const schemaNames = ['ModelDocument', 'ComputePlan', 'ExecutablePlan', 'Frame'];
const schemaIds = new Set();
for (const name of schemaNames) {
  const file = path.join(root, 'packages', 'contracts', 'schema', `${name}.schema.json`);
  if (!fs.existsSync(file)) {
    failures.push(`缺少 Schema: ${name}.schema.json`);
    continue;
  }
  const schema = readJson(path.join('packages', 'contracts', 'schema', `${name}.schema.json`));
  if (!schema.$id || schemaIds.has(schema.$id)) failures.push(`${name}.schema.json 的 $id 缺失或重复`);
  schemaIds.add(schema.$id);
  if (!Array.isArray(schema.required) || schema.required.length === 0) {
    failures.push(`${name}.schema.json 无必填字段（缺字段反例无法定位路径）`);
  }
}

// 3. lint 配置的 @xyflow/react 限制规则存在
const eslintConfig = readJson('.eslintrc.json');
const restricted = eslintConfig.rules && eslintConfig.rules['no-restricted-imports'];
if (!restricted || restricted[0] !== 'error') {
  failures.push('.eslintrc.json 缺少 no-restricted-imports: error');
}

if (failures.length) {
  for (const failure of failures) console.error(`audit FAIL: ${failure}`);
  process.exit(1);
}
console.log(`audit OK: ${cards.length} cards, waves=${waves.join('/')}, ${schemaNames.length} schemas, lint rule present`);

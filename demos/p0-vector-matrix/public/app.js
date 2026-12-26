/* P0 向量与矩阵原生支持 demo 前端：仅负责交互与展示，全部规则由服务端真实实现计算 */
const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

async function api(action, payload = {}) {
  const response = await fetch('/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, payload }),
  });
  const data = await response.json();
  return data.ok ? { result: data.result } : { error: data.error };
}

function errorBox(error) {
  return `<div class="box err"><span class="code">${esc(error.code ?? 'E_ERROR')}</span> ${esc(error.message)}</div>`;
}

function kv(pairs) {
  return `<div class="kv">${pairs.map(([k, v]) =>
    `<div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>`).join('')}</div>`;
}

function slotGrid(rows, cols, size, values = null) {
  if (!rows || !cols) return '';
  let html = '<table class="slot-table"><thead><tr><th>(i,j)</th>';
  for (let c = 0; c < cols; c++) html += `<th>col ${c}</th>`;
  html += '</tr></thead><tbody>';
  for (let r = 0; r < rows; r++) {
    html += `<tr><th>row ${r}</th>`;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const val = values && idx < values.length ? values[idx] : '';
      html += `<td><span class="slot-idx">slot ${idx}</span><span class="slot-val">(${r},${c})${val !== '' ? ' = ' + esc(val) : ''}</span></td>`;
    }
    html += '</tr>';
  }
  html += '</tbody></table>';
  return `<div class="hint">共 ${size} 个连续标量槽位；偏移 = row × ${cols} + col</div>${html}`;
}

function flattenValues(value) {
  if (Array.isArray(value)) return value.flatMap(flattenValues);
  return [value];
}

/* ---------------- 1. ShapeSpec 解析 ---------------- */
async function runParse() {
  const spec = $('parse-spec').value.trim();
  const { result, error } = await api('parseShape', { spec });
  if (error) {
    $('parse-result').innerHTML = errorBox(error);
    $('parse-grid').innerHTML = '<div class="hint">无法生成槽位布局。</div>';
    return;
  }
  $('parse-result').innerHTML =
    `<div class="status ok">解析通过</div>` +
    kv([
      ['canonical (rows, cols)', `(${result.canonical.rows}, ${result.canonical.cols})`],
      ['formatShape', result.formatted],
      ['shapeSize / 槽位数', result.size],
    ]);
  $('parse-grid').innerHTML = slotGrid(result.canonical.rows, result.canonical.cols, result.size);
}

/* ---------------- 2. 历史规范化 ---------------- */
async function runLegacy() {
  const rawDim = $('legacy-dim').value.trim();
  const dimension = rawDim === '' || rawDim === 'undefined' ? undefined : Number(rawDim);
  const { result, error } = await api('normalizeLegacyShape', {
    type: $('legacy-type').value,
    dimension,
  });
  if (error) {
    $('legacy-result').innerHTML = errorBox(error);
    return;
  }
  const parsed = await api('parseShape', { spec: result.spec });
  $('legacy-result').innerHTML =
    `<div class="status ok">规范化为 <code>${esc(result.spec)}</code></div>` +
    kv([['ShapeSpec', result.spec], ['槽位数', result.size]]);
  if (!parsed.error) {
    $('legacy-result').innerHTML += slotGrid(parsed.result.canonical.rows, parsed.result.canonical.cols, result.size);
  }
}

/* ---------------- 3. 等价与广播 ---------------- */
async function runBroadcast() {
  const a = $('bc-a').value.trim();
  const b = $('bc-b').value.trim();
  const [eq, bc] = await Promise.all([
    api('equivalentShape', { a, b }),
    api('canBroadcast', { a, b }),
  ]);
  let html = '<div class="status neutral">图连线等价类（equivalentShape）</div>';
  html += errorBoxOrValue(eq, (r) => r.equivalent ? 'true — 可直接连线' : 'false — 不可直接连线');
  html += '<div class="status neutral" style="margin-top:10px">方言函数体广播（canBroadcast）</div>';
  html += errorBoxOrValue(bc, (r) => r.result === null
    ? 'null — 形状不兼容（禁止单行 ↔ 单列自动转换）'
    : `(${r.result.rows}, ${r.result.cols})，共 ${r.size} 个槽位`);
  $('bc-result').innerHTML = html;
  if (!bc.error && bc.result.result) {
    const { rows, cols } = bc.result.result;
    $('bc-grid').innerHTML = slotGrid(rows, cols, bc.result.size);
  } else {
    $('bc-grid').innerHTML = '<div class="hint">无广播结果。</div>';
  }
}

function errorBoxOrValue(response, format) {
  return response.error ? errorBox(response.error) : `<div class="box">${esc(format(response.result))}</div>`;
}

/* ---------------- 4. 数组初值 ---------------- */
async function runArray() {
  let value;
  try {
    value = JSON.parse($('array-input').value);
  } catch (err) {
    $('array-result').innerHTML = errorBox({ code: 'E_JSON', message: err.message });
    $('array-slots').innerHTML = '';
    return;
  }
  const { result, error } = await api('inferArrayShape', { value });
  if (error) {
    $('array-result').innerHTML = errorBox(error);
    $('array-slots').innerHTML = '';
    return;
  }
  const parsed = await api('parseShape', { spec: result.spec });
  $('array-result').innerHTML =
    `<div class="status ok">推导为 <code>${esc(result.spec)}</code></div>` +
    kv([['ShapeSpec', result.spec], ['槽位数', result.size]]);
  const flat = flattenValues(value);
  $('array-slots').innerHTML = slotGrid(parsed.result.canonical.rows, parsed.result.canonical.cols, result.size, flat);
}

/* ---------------- 5. 规模护栏 ---------------- */
async function runLimits() {
  const payload = {
    dynamicSignalElements: Number($('lim-signal').value),
    romElements: Number($('lim-rom').value),
    totalSlots: Number($('lim-slots').value),
    loopBound: Number($('lim-loop').value),
  };
  const { result, error } = await api('checkShapeLimits', payload);
  $('limits-result').innerHTML = error
    ? errorBox(error)
    : '<div class="box ok">四项均未超过绝对上限，检查通过。</div>';
}

/* ---------------- 6. 形状静态检查演示 ---------------- */
async function runChecker() {
  let doc;
  try {
    doc = JSON.parse($('checker-input').value);
  } catch (err) {
    $('checker-diagnostics').innerHTML = errorBox({ code: 'E_JSON', message: err.message });
    return;
  }
  const { result, error } = await api('staticShapeCheck', { doc });
  if (error) {
    $('checker-diagnostics').innerHTML = errorBox(error);
    return;
  }
  const s = result.summary;
  $('checker-summary').innerHTML = [
    ['连线', s.lines], ['参数', s.parameters],
    ['总槽位', s.totalSlots], ['ROM 元素', s.romElements], ['单信号最大元素', s.dynamicSignalElements],
  ].map(([k, v]) => `<div class="summary-item">${k}: <b>${esc(v)}</b></div>`).join('');

  if (result.diagnostics.length === 0) {
    $('checker-diagnostics').innerHTML = '<div class="box ok"><span class="status ok">0 条诊断</span> 形状检查通过。</div>';
  } else {
    $('checker-diagnostics').innerHTML =
      `<div class="status err">${result.diagnostics.length} 条诊断</div>` +
      result.diagnostics.map((d) => `<div class="box err"><span class="code">${esc(d.code)}</span> ${esc(d.message)}` +
        (d.offset ? `<div class="offset">offset: ${d.offset.start}–${d.offset.end}</div>` : '') + '</div>').join('');
  }
  const shapes = new Map();
  for (const p of doc.inputs ?? []) shapes.set(`input:${p.name}`, p.shape ?? 'scalar');
  for (const p of doc.outputs ?? []) shapes.set(`output:${p.name}`, p.shape ?? 'scalar');
  for (const p of doc.ports ?? []) shapes.set(`${p.block}:${p.port}`, p.shape ?? 'scalar');
  $('checker-lines').innerHTML = (doc.lines ?? []).map((line) => {
    const from = shapes.get(`${line.from.block}:${line.from.port}`) ?? 'scalar';
    const to = shapes.get(`${line.to.block}:${line.to.port}`) ?? 'scalar';
    return `<div class="line-card"><span class="code">${esc(line.id)}</span>` +
      `<span>${esc(line.from.block)}.${esc(line.from.port)} <b>${esc(from)}</b></span>` +
      `<span class="arrow">→</span>` +
      `<span>${esc(line.to.block)}.${esc(line.to.port)} <b>${esc(to)}</b></span>` +
      (line.shape !== undefined ? `<span class="offset">连线声明: ${esc(line.shape)}</span>` : '') + '</div>';
  }).join('') || '<div class="hint">无连线。</div>';
}

/* ---------------- 7. Schema 校验 ---------------- */
async function runSchema() {
  let value;
  try {
    value = JSON.parse($('schema-input').value);
  } catch (err) {
    $('schema-result').innerHTML = errorBox({ code: 'E_JSON', message: err.message });
    return;
  }
  const { result, error } = await api('schemaValidate', { name: $('schema-name').value, value });
  if (error) {
    $('schema-result').innerHTML = errorBox(error);
    return;
  }
  if (result.valid) {
    $('schema-result').innerHTML = '<div class="status ok">校验通过</div><div class="box ok">所有字段符合 Schema 约束。</div>';
  } else {
    $('schema-result').innerHTML =
      `<div class="status err">${result.violations.length} 处违规</div>` +
      '<ul class="violation-list">' + result.violations.map((v) =>
        `<li><span class="path">${esc(v.path)}</span> — ${esc(v.message)}</li>`).join('') + '</ul>';
  }
}

/* ---------------- 8. 语义哈希与方言 ---------------- */
async function runHash() {
  let semantic;
  try {
    semantic = JSON.parse($('hash-input').value);
  } catch (err) {
    $('hash-result').innerHTML = errorBox({ code: 'E_JSON', message: err.message });
    return;
  }
  const { result, error } = await api('semanticInfo', { semantic });
  $('hash-result').innerHTML = error ? errorBox(error) :
    kv([
      ['semanticHash', result.hash],
      ['参数规范化结果', JSON.stringify(result.normalizedParameters)],
      ['规范化含 shape 字段', String(result.normalizedHasShape)],
    ]);
}

async function loadConstants() {
  const { result, error } = await api('constants');
  if (error) return;
  $('parse-pattern').innerHTML = `正则：<code>${esc(result.SHAPE_PATTERN)}</code>`;
  $('limits-table').querySelector('tbody').innerHTML = [
    ['MAX_STATIC_DIM', result.MAX_STATIC_DIM, '静态展开每维阈值（超出降级，不报错）'],
    ['MAX_STATIC_STATEMENTS', result.MAX_STATIC_STATEMENTS, '单 Compute 静态展开语句上限'],
    ['MAX_DYNAMIC_SIGNAL_ELEMENTS', result.MAX_DYNAMIC_SIGNAL_ELEMENTS, '单动态信号元素绝对上限'],
    ['MAX_ROM_ELEMENTS', result.MAX_ROM_ELEMENTS, '单只读 ROM / 参数数组绝对上限'],
    ['MAX_TOTAL_SLOTS', result.MAX_TOTAL_SLOTS, '单模型总标量槽位绝对上限'],
    ['MODEL_MAX_LOOP', result.MODEL_MAX_LOOP, '运行期循环上界绝对上限'],
    ['E_INDEX_OOB', result.E_INDEX_OOB, '运行期下标越界故障码（P4）'],
  ].map(([k, v, desc]) => `<tr><td><code>${k}</code></td><td><b>${v}</b></td><td>${desc}</td></tr>`).join('');

  const langs = result.languageEnum;
  const langResults = await Promise.all(langs.map((l) => api('languageCheck', { language: l })));
  const invalid = await api('languageCheck', { language: 'c-subset' });
  $('language-result').innerHTML =
    `<div class="kv"><div class="k">COMPUTE_SPEC.params.language.enum</div><div class="v">${esc(JSON.stringify(langs))}</div></div>` +
    langs.map((l, i) => `<div class="box ${langResults[i].result?.valid ? 'ok' : 'err'}"><code>${esc(l)}</code> — validateBlockParams: <b>${langResults[i].result?.valid}</b></div>`).join('') +
    `<div class="box err"><code>c-subset</code> — validateBlockParams: <b>${invalid.result?.valid}</b>（非法语言被拒）</div>`;
  $('diag-codes').innerHTML =
    kv([
      [result.E_SHAPE, `${result.E_SHAPE_SEVERITY} — 形状不兼容 / 端口冲突 / 单行↔单列 / 数组条件`],
      [result.E_SHAPE_RANGE, `${result.E_SHAPE_RANGE_SEVERITY} — 绝对资源规模超限`],
    ]) + `<div class="hint">shapeDiagnostic 统一输出 <code>{ code, message, offset?: { start, end } }</code>，P0 仅提供工具，未接入编译器。</div>`;
}

async function loadCase(url, targetId) {
  const response = await fetch(url);
  const text = await response.text();
  if (targetId) $(targetId).value = text;
  return text;
}

/* ---------------- 交互绑定 ---------------- */
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.panel').forEach((p) =>
      p.classList.toggle('active', p.dataset.panel === btn.dataset.tab));
  });
});

document.querySelectorAll('[data-action]').forEach((btn) => {
  btn.addEventListener('click', () => ({
    'run-parse': runParse,
    'run-legacy': runLegacy,
    'run-broadcast': runBroadcast,
    'run-array': runArray,
    'run-limits': runLimits,
    'run-checker': runChecker,
    'run-schema': runSchema,
    'run-hash': runHash,
  }[btn.dataset.action])());
});

document.querySelectorAll('[data-chips]').forEach((group) => {
  group.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = group.dataset.chips;
      if (kind === 'parse' || kind === 'legacy' || kind === 'array') {
        const target = $(group.dataset.target);
        target.value = btn.dataset.value === 'undefined' ? '' : btn.dataset.value;
        if (kind === 'parse') await runParse();
        if (kind === 'legacy') {
          $('legacy-type').value = btn.dataset.value === 'undefined' ? 'vector' : 'real';
          await runLegacy();
        }
        if (kind === 'array') await runArray();
      } else if (kind === 'pairs') {
        $('bc-a').value = btn.dataset.a;
        $('bc-b').value = btn.dataset.b;
        await runBroadcast();
      } else if (kind === 'limits') {
        const edge = btn.dataset.preset === 'edge';
        $('lim-signal').value = edge ? 4096 : 4097;
        $('lim-rom').value = edge ? 8192 : 8193;
        $('lim-slots').value = edge ? 65536 : 65537;
        $('lim-loop').value = edge ? 1024 : 1025;
        await runLimits();
      } else if (kind === 'checker') {
        await loadCase(btn.dataset.case, 'checker-input');
        await runChecker();
      } else if (kind === 'schema') {
        await loadCase(btn.dataset.case, 'schema-input');
        $('schema-name').value = btn.dataset.case.includes('odem') ? 'OdemDocument' : 'ModelDocument';
        await runSchema();
      }
    });
  });
});

/* ---------------- 初始化 ---------------- */
await loadConstants();
await loadCase('/cases/checker-valid.json', 'checker-input');
await loadCase('/cases/model-vector-valid.json', 'schema-input');
$('hash-input').value = JSON.stringify({
  blocks: [{ id: 'b1', type: 'Integrator', params: { x0: 0 } }],
  lines: [{ id: 'l1', from: { block: 'b1', port: 'y' }, to: { block: 'b2', port: 'u' }, shape: 'vec[3]' }],
  boundaries: {
    inputs: [{ name: 'u', type: 'real', shape: 'vec[3]', default: [0, 1, 2] }],
    constants: { kp: 0.5 },
    outputs: [{ name: 'y', shape: 'vec[3]' }],
  },
  parameters: {
    kp: { value: 0.5, type: 'float64' },
    v: { value: [1, 2, 3], type: 'float64', shape: 'vec[3]' },
    R: { value: [[0, -1], [1, 0]], type: 'float64' },
  },
}, null, 2);
await Promise.all([runParse(), runLegacy(), runBroadcast(), runArray(), runLimits(), runChecker(), runSchema(), runHash()]);

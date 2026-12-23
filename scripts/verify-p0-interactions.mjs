/**
 * P0 建模页交互浏览器验收脚本（Chrome headless + CDP，不依赖 Playwright）。
 *
 * 前置：`pnpm -w run demo:build` 后 `pnpm -w run demo` 运行于 127.0.0.1:4173。
 * 运行：`node scripts/verify-p0-interactions.mjs`
 * 覆盖：固有标签与底部名称样式/拖块/模块缩放/拖入新增与复制/连线新增-非法-删除-改接/
 *      属性与标签编辑/完整诊断与定位/快捷键/单摆模型运行与示波器。
 *
 * 纪律：仅通过真实 DOM 事件与鼠标键盘事件驱动页面；使用页面暴露的服务只读取证。
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const BASE = 'http://127.0.0.1:4173';
const WAIT = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (!CHROME) {
  console.error('未找到 Chrome/Edge，可用 CHROME_PATH 指定');
  process.exit(2);
}

const serverResponse = await fetch(`${BASE}/health`).catch(() => null);
if (!serverResponse || !serverResponse.ok) {
  console.error(`demo 服务未运行：请先执行 pnpm -w run demo（${BASE}）`);
  process.exit(2);
}

const debugPort = 9600 + Math.floor(Math.random() * 200);
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ode-p0-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

async function waitForDebug() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = list.find((item) => item.type === 'page');
      if (page) return page;
    } catch {
      // still booting
    }
    await WAIT(150);
  }
  throw new Error('Chrome 调试端口未就绪');
}

const pageTarget = await waitForDebug();
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
let msgId = 0;
const pending = new Map();
const exceptions = [];
ws.on('message', (raw) => {
  const message = JSON.parse(String(raw));
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  } else if (message.method === 'Runtime.exceptionThrown') {
    exceptions.push(message.params?.exceptionDetails?.text ?? 'exception');
  }
});
await new Promise((resolve) => ws.on('open', resolve));
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
await send('Runtime.enable');
await send('Page.enable');

const evaluate = async (expression) => {
  const response = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.result?.exceptionDetails) {
    throw new Error(
      `页面执行失败: ${JSON.stringify(response.result.exceptionDetails).slice(0, 400)}`,
    );
  }
  return response.result?.result?.value;
};

const mouse = (type, x, y, extra = {}) =>
  send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: 'left',
    buttons: type === 'mousePressed' ? 1 : type === 'mouseMoved' ? 1 : 0,
    clickCount: 1,
    ...extra,
  });
const click = async (x, y) => {
  await mouse('mouseMoved', x, y, { buttons: 0 });
  await mouse('mousePressed', x, y);
  await mouse('mouseReleased', x, y, { buttons: 0 });
};
const drag = async (x1, y1, x2, y2, steps = 12) => {
  await mouse('mouseMoved', x1, y1, { buttons: 0 });
  await mouse('mousePressed', x1, y1);
  for (let i = 1; i <= steps; i += 1) {
    await mouse('mouseMoved', x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps, {
      buttons: 1,
    });
    await WAIT(12);
  }
  await mouse('mouseReleased', x2, y2, { buttons: 0 });
};

const HELPERS = `
window.__p0 = {
  services() {
    const el = document.querySelector('[data-testid="app-root"]');
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let fiber = el[key];
    while (fiber) {
      if (fiber.memoizedProps && fiber.memoizedProps.services) return fiber.memoizedProps.services;
      fiber = fiber.return;
    }
    return null;
  },
  nodeRect(id) {
    const el = document.querySelector('.react-flow__node[data-id="' + id + '"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  },
  handleRect(nodeId, port) {
    const el = document.querySelector('.react-flow__node[data-id="' + nodeId + '"] .react-flow__handle[data-handleid="' + port + '"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  },
  state() {
    const services = window.__p0.services();
    const doc = services.store.getDocument();
    const history = services.store.getHistory();
    return {
      blocks: doc.semantic.blocks.map((b) => ({ id: b.id, type: b.type, params: b.params })),
      lines: doc.semantic.lines,
      views: (doc.view && doc.view.nodes) || [],
      undo: history.undo.length,
      redo: history.redo.length,
      hash: services.store.getSemanticHash(),
      selection: services.adapter.getSelection(),
      focus: services.adapter.getFocus(),
      ui: services.modelUi.getState(),
    };
  },
  pathPoints(edgeId) {
    const path = document.querySelector('.react-flow__edge[data-id="' + edgeId + '"] .react-flow__edge-path');
    if (!path) return null;
    const nums = (path.getAttribute('d').match(/-?\\d+(?:\\.\\d+)?/g) || []).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    return pts;
  },
};
`;

let loadSeq = 0;
async function loadFresh(label) {
  loadSeq += 1;
  const tag = `p0-${label}-${Date.now()}-${loadSeq}`;
  await send('Page.navigate', { url: `${BASE}/?v=${tag}#/model` });
  for (let i = 0; i < 100; i += 1) {
    await WAIT(120);
    const ready = await evaluate(
      `Boolean(location.search.includes(${JSON.stringify(tag)}) && document.readyState === 'complete' && document.querySelector('[data-testid="app-root"]') && document.querySelector('[data-testid="model-diagnostics"]') && document.querySelectorAll('.react-flow__edge-path').length >= 4)`,
    );
    if (ready) {
      await WAIT(300);
      await evaluate(HELPERS);
      return;
    }
  }
  throw new Error(`页面未就绪：${label}`);
}

const getState = async () => JSON.parse(await evaluate('JSON.stringify(window.__p0.state())'));
const handle = async (nodeId, port) =>
  JSON.parse(await evaluate(`JSON.stringify(window.__p0.handleRect(${JSON.stringify(nodeId)}, ${JSON.stringify(port)}))`));
const nodeRect = async (nodeId) =>
  JSON.parse(await evaluate(`JSON.stringify(window.__p0.nodeRect(${JSON.stringify(nodeId)}))`));

async function setNativeValue(selector, value, tag = 'input') {
  const result = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 'missing';
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(${JSON.stringify(tag)}, { bubbles: true }));
    return 'ok';
  })()`);
  if (result !== 'ok') throw new Error(`未找到输入控件 ${selector}`);
}

async function waitCompileDone() {
  for (let i = 0; i < 60; i += 1) {
    const status = await evaluate(`document.querySelector('[data-testid="compile-status"]')?.textContent`);
    if (status && status !== '编译中') return status;
    await WAIT(150);
  }
  return '编译中';
}

async function clickCompile() {
  await evaluate(`document.querySelector('[data-testid="compile-model-button"]').click()`);
  return waitCompileDone();
}

async function addUnitDelayByDrop() {
  await evaluate(`(() => {
    const canvas = document.querySelector('[data-testid="editor-canvas"]');
    const r = canvas.getBoundingClientRect();
    const clientX = r.left + r.width * 0.55;
    const clientY = r.top + r.height * 0.78;
    const dt = new DataTransfer();
    dt.setData('application/x-ode-block-spec', JSON.stringify({ blockType: 'UnitDelay' }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      canvas.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX, clientY, dataTransfer: dt }));
    }
  })()`);
  await WAIT(450);
}

const results = [];
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
async function scenario(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, pass: false, error: error instanceof Error ? error.message : String(error) });
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/* ------------------------------- 场景 ------------------------------- */

async function clickNode(id) {
  const rect = await nodeRect(id);
  assert(rect, `未找到节点 ${id}`);
  await click(rect.x + rect.w / 2, rect.y + rect.h / 2);
  await WAIT(400);
}

async function clickEdge(edgeId) {
  const point = JSON.parse(
    await evaluate(`(() => {
      const p = document.querySelector('.react-flow__edge[data-id="${edgeId}"] .react-flow__edge-path');
      if (!p) return 'null';
      const len = p.getTotalLength();
      const q = p.getPointAtLength(len * 0.5);
      const sp = new DOMPoint(q.x, q.y).matrixTransform(p.getScreenCTM());
      return JSON.stringify({ x: sp.x, y: sp.y });
    })()`),
  );
  assert(point, `未找到连线 ${edgeId}`);
  await click(point.x, point.y);
  await WAIT(400);
}

async function dropBlock(blockType) {
  await evaluate(`(() => {
    const canvas = document.querySelector('[data-testid="editor-canvas"]');
    const r = canvas.getBoundingClientRect();
    const clientX = r.left + r.width * 0.55;
    const clientY = r.top + r.height * 0.78;
    const dt = new DataTransfer();
    dt.setData('application/x-ode-block-spec', JSON.stringify({ blockType: ${JSON.stringify(blockType)} }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      canvas.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX, clientY, dataTransfer: dt }));
    }
  })()`);
  await WAIT(500);
}

async function edgeGeometry() {
  return JSON.parse(
    await evaluate(`JSON.stringify([...document.querySelectorAll('.react-flow__edge-path')].map((p) => {
      const id = p.closest('.react-flow__edge').getAttribute('data-id');
      return { id, pts: window.__p0.pathPoints(id) };
    }))`),
  );
}

function assertEdgesGridOrthogonal(edges, label) {
  for (const edge of edges) {
    assert(edge.pts && edge.pts.length >= 2, `${label}：边 ${edge.id} 至少 2 点`);
    for (let i = 0; i < edge.pts.length; i += 1) {
      const [x, y] = edge.pts[i];
      assert(Math.abs(x % 20) < 1e-6 && Math.abs(y % 20) < 1e-6, `${label}：折点应在 20px 网格 (${x},${y})`);
      if (i > 0) {
        const [px, py] = edge.pts[i - 1];
        assert(px === x || py === y, `${label}：连线应保持正交`);
      }
    }
    const [sx, sy] = edge.pts[0];
    const [sx2, sy2] = edge.pts[1];
    assert(sy2 === sy && sx2 - sx >= 20 - 1e-6, `${label}：边 ${edge.id} 输出引线应向右至少延伸一格`);
    const n = edge.pts.length;
    const [ex, ey] = edge.pts[n - 1];
    const [ex2, ey2] = edge.pts[n - 2];
    assert(ey2 === ey && ex - ex2 >= 20 - 1e-6, `${label}：边 ${edge.id} 输入引线应从左侧至少延伸一格`);
  }
}

async function resizeHandleCenter(position) {
  return JSON.parse(
    await evaluate(`JSON.stringify((() => {
      const el = document.querySelector('.react-flow__resize-control.handle.${position}');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })())`),
  );
}

await scenario('初始状态：工具条/诊断/7 节点 7 连线；中心固有标签与底部名称样式', async () => {
  await loadFresh('initial');
  const disabled = JSON.parse(
    await evaluate(`JSON.stringify([...document.querySelectorAll('[data-testid="canvas-toolbar"] button')].map((b) => [b.getAttribute('data-testid'), b.disabled]))`),
  );
  const map = Object.fromEntries(disabled);
  assert(map['undo-button'] && map['redo-button'] && map['delete-selected-button'] && map['duplicate-button'], '初始撤销/重做/删除/复制应禁用');
  assert(map['compile-model-button'] === false, '编译按钮应可用');
  const status = await evaluate(`document.querySelector('[data-testid="compile-status"]').textContent`);
  assert(status === '待编译', `初始编译状态应为待编译，实际 ${status}`);
  assert((await evaluate(`document.querySelectorAll('[data-testid="model-diagnostic-item"]').length`)) === 0, '初始诊断应为空');
  const state = await getState();
  assert(state.views.length === 7 && state.lines.length === 7, '单摆 demo（含 3 个观测器）应为 7 节点 7 连线');
  const labels = JSON.parse(
    await evaluate(`JSON.stringify([...document.querySelectorAll('.react-flow__node')].map((el) => {
      const block = el.querySelector('.ode-block');
      const br = block.getBoundingClientRect();
      const t = el.querySelector('.ode-block-type');
      const l = el.querySelector('.ode-block-label');
      const tr = t.getBoundingClientRect();
      const lr = l.getBoundingClientRect();
      const ts = getComputedStyle(t);
      const ls = getComputedStyle(l);
      return {
        id: el.getAttribute('data-id'), blockType: el.querySelector('.ode-block').getAttribute('data-block-type'),
        typeText: t.textContent, labelText: l.textContent,
        typeCenterOffset: Math.abs((tr.left + tr.width / 2) - (br.left + br.width / 2)),
        labelBottomGap: br.bottom - lr.bottom,
        labelFont: ls.fontFamily, labelSize: ls.fontSize,
        typeFontSize: ts.fontSize,
      };
    }))`),
  );
  const displayNames = { Integrator: '∫', ZOH: 'ZOH', UnitDelay: '1/z', Compute: 'func', Observer: '观测器' };
  for (const node of labels) {
    assert(node.typeText === displayNames[node.blockType], `${node.id} 中心应显示类型名 ${displayNames[node.blockType]}，实际 ${node.typeText}`);
    assert(node.typeCenterOffset < 2, `${node.id} 固有标签应水平居中`);
    assert(node.labelText.trim().length > 0, `${node.id} 底部应显示自定义名称`);
    assert(node.labelBottomGap >= 0 && node.labelBottomGap <= 8, `${node.id} 名称应贴底显示，gap=${node.labelBottomGap}`);
    assert(/serif/i.test(node.labelFont), `${node.id} 名称应为衬线体，实际 ${node.labelFont}`);
    assert(node.labelSize === '11px' && Number.parseFloat(node.labelSize) < Number.parseFloat(node.typeFontSize), `${node.id} 名称应比模块正文小一号`);
  }
  assert((await evaluate(`document.querySelectorAll('.react-flow__resize-control').length`)) === 0, '未选中时不应显示缩放手柄');
});

await scenario('拖块：非法位置拒绝、合法拖动网格吸附/重路由/一次撤销复原/语义哈希不变', async () => {
  await loadFresh('drag');
  const before = await getState();
  const rect = await nodeRect('i_omega');
  const zoom = Number(
    await evaluate(`(/scale\\(([-\\d.]+)\\)/.exec(document.querySelector('.react-flow__viewport').style.transform) || [])[1]`),
  );
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  // 向下拖向观测器：y=220 仍合法，继续拖到 y>=240 时进入非法预览
  // （模块跟随指针显示半透明红色覆盖、连线冻结在最后合法位置、不写 store、不弹提示）
  await mouse('mouseMoved', cx, cy, { buttons: 0 });
  await mouse('mousePressed', cx, cy);
  for (let i = 1; i <= 14; i += 1) {
    await mouse('mouseMoved', cx, cy + (120 * zoom * i) / 14, { buttons: 1 });
    await WAIT(14);
  }
  await WAIT(350);
  const held = await getState();
  const heldNode = held.views.find((item) => item.id === 'i_omega');
  assert(heldNode.x === 480 && heldNode.y === 220, `非法预览期间 store 应保留最后合法位置 (480,220)，实际 (${heldNode.x},${heldNode.y})`);
  assert(held.undo - before.undo === 1, `受阻拖动只应产生 1 条历史，实际 +${held.undo - before.undo}`);
  const noticeDuringDrag = await evaluate(`document.querySelector('[data-testid="canvas-notice"]')?.textContent || ''`);
  assert(noticeDuringDrag.length === 0, '非法拖动位置不应弹出提示');
  const previewInfo = JSON.parse(
    await evaluate(`JSON.stringify((() => {
      const block = document.querySelector('.react-flow__node[data-id="i_omega"] .ode-block');
      const overlay = block?.querySelector('.ode-block-drag-invalid');
      const cs = overlay ? getComputedStyle(overlay) : null;
      return {
        flag: block?.getAttribute('data-drag-invalid') || '',
        hasOverlay: Boolean(overlay),
        bg: cs?.backgroundColor || '',
        pointerEvents: cs?.pointerEvents || '',
      };
    })())`),
  );
  assert(previewInfo.flag === 'true' && previewInfo.hasOverlay, '非法移动模块应带 data-drag-invalid 与红色覆盖层');
  assert(previewInfo.bg.includes('rgba(217, 48, 37'), `红色覆盖应为半透明红色，实际 ${previewInfo.bg}`);
  assert(previewInfo.pointerEvents === 'none', '红色覆盖层不应拦截指针事件');
  const previewRect = await nodeRect('i_omega');
  assert(previewRect.y >= rect.y + 100 * zoom, '非法移动模块应继续跟随指针显示在非法位置');
  const frozenEdges = await edgeGeometry();
  await mouse('mouseReleased', cx, cy + 120 * zoom, { buttons: 0 });
  await WAIT(500);
  const blocked = await getState();
  const blockedNode = blocked.views.find((item) => item.id === 'i_omega');
  assert(blockedNode.x === 480 && blockedNode.y === 220, `松手应回到最后合法位置 (480,220)，实际 (${blockedNode.x},${blockedNode.y})`);
  assert(blocked.hash === before.hash, '被拒绝的拖动不应改变语义哈希');
  assert(blocked.undo - before.undo === 1, `受阻拖动只应产生 1 条历史，实际 +${blocked.undo - before.undo}`);
  const afterInvalid = JSON.parse(
    await evaluate(`JSON.stringify((() => {
      const block = document.querySelector('.react-flow__node[data-id="i_omega"] .ode-block');
      return { flag: block?.getAttribute('data-drag-invalid') || '', overlay: Boolean(block?.querySelector('.ode-block-drag-invalid')) };
    })())`),
  );
  assert(afterInvalid.flag === '' && !afterInvalid.overlay, '松手回到合法位置后应清除红色非法覆盖');
  assert((await evaluate(`document.querySelector('[data-testid="canvas-notice"]')?.textContent || ''`)).length === 0, '松手后也不应出现提示');
  assert(JSON.stringify(await edgeGeometry()) === JSON.stringify(frozenEdges), '非法预览期间连线应冻结在最后合法位置不变');
  assertEdgesGridOrthogonal(await edgeGeometry(), '受阻拖动后');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(400);
  assert((await getState()).views.find((item) => item.id === 'i_omega').y === 200, '撤销一次应回到拖前坐标');
  // 合法上移 120：途经位置均可严格路由，最终吸附到 y=80
  await drag(cx, cy, cx, cy - 120 * zoom, 14);
  await WAIT(500);
  const moved = await getState();
  const node = moved.views.find((item) => item.id === 'i_omega');
  assert(node.x === 480 && node.y === 80, `i_omega 应吸附到 (480,80)，实际 (${node.x},${node.y})`);
  assert(moved.hash === before.hash, '拖块不应改变语义哈希');
  assert(moved.undo - before.undo === 1, `一次拖拽应只产生 1 条历史，实际 +${moved.undo - before.undo}`);
  const edges = await edgeGeometry();
  assert(edges.length === 7, `拖块后仍应有 7 条边，实际 ${edges.length}`);
  assertEdgesGridOrthogonal(edges, '拖块');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(400);
  assert((await getState()).views.find((item) => item.id === 'i_omega').y === 200, '撤销一次应回到拖前坐标');
  await evaluate(`document.querySelector('[data-testid="redo-button"]').click()`);
  await WAIT(400);
  assert((await getState()).views.find((item) => item.id === 'i_omega').y === 80, '重做应回到拖后坐标');
});

await scenario('模块缩放：选中显示手柄、拖拽改尺寸吸附网格、单条撤销、连线重排', async () => {
  await loadFresh('resize');
  const before = await getState();
  // 选观测器：右下扩展 40x40 仍保留模块净距且全部连线可严格路由
  await clickNode('obs_theta');
  assert((await evaluate(`document.querySelector('.react-flow__node[data-id="obs_theta"]')?.classList.contains('selected')`)), '选中节点应带 selected 样式');
  const controls = await evaluate(`document.querySelectorAll('.react-flow__resize-control').length`);
  assert(controls === 8, `选中后应显示 8 个缩放控制（4 边+4 角），实际 ${controls}`);
  const pivot = await resizeHandleCenter('bottom.right');
  assert(pivot, '应存在右下角缩放手柄');
  await drag(pivot.x, pivot.y, pivot.x + 40, pivot.y + 40, 12);
  await WAIT(600);
  const after = await getState();
  const sized = after.views.find((item) => item.id === 'obs_theta');
  assert(sized.w > 160 && sized.h > 80, `拖拽后宽高应增大，实际 ${sized.w}x${sized.h}`);
  assert(sized.w % 20 === 0 && sized.h % 20 === 0, `缩放尺寸应吸附 20px 网格，实际 ${sized.w}x${sized.h}`);
  assert(after.hash === before.hash, '缩放只改变 view，不应改变语义哈希');
  assert(after.undo - before.undo === 1, `整次缩放应只产生 1 条历史，实际 +${after.undo - before.undo}`);
  const history = JSON.parse(
    await evaluate(`JSON.stringify(window.__p0.services().store.getHistory().undo.at(-1).cmd.payload)`),
  );
  assert(typeof history.coalesce === 'string' && history.coalesce.startsWith('resize-'), '缩放历史应携带 resize 合并 token');
  const canvasNode = await evaluate(`JSON.stringify(window.__p0.services().adapter.getCanvas().nodes.find((n) => n.id === 'obs_theta'))`);
  assert(JSON.parse(canvasNode).w === sized.w && JSON.parse(canvasNode).h === sized.h, '画布几何应同步新的尺寸');
  assertEdgesGridOrthogonal(await edgeGeometry(), '缩放后');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  const undone = await getState();
  assert(undone.views.find((item) => item.id === 'obs_theta').w === 160 && undone.views.find((item) => item.id === 'obs_theta').h === 80, '撤销一次应恢复 160x80');
});

await scenario('拖入新增与复制模块：落点网格/无重叠/参数深拷贝/一次撤销', async () => {
  await loadFresh('addcopy');
  const before = await getState();
  await dropBlock('UnitDelay');
  const added = await getState();
  const unit = added.views.find((item) => item.id.startsWith('UnitDelay-'));
  assert(unit, '拖入后应新增 UnitDelay 节点');
  assert(unit.x % 20 === 0 && unit.y % 20 === 0, '拖入节点落点应吸附网格');
  assert(added.undo - before.undo === 1, `拖入新增应只产生 1 条历史，实际 +${added.undo - before.undo}`);
  assert(added.selection.nodeIds.includes(unit.id), '新增后应自动选中新模块');
  const overlaps = added.views.filter((item) => item.id !== unit.id).filter((item) => !(
    item.x + item.w + 20 <= unit.x || unit.x + unit.w + 20 <= item.x ||
    item.y + item.h + 20 <= unit.y || unit.y + unit.h + 20 <= item.y
  ));
  assert(overlaps.length === 0, `新增节点应与已有模块保持 20px 净距：${JSON.stringify(overlaps.map((o) => o.id))}`);

  await clickNode('sin_th');
  const beforeDup = await getState();
  await evaluate(`document.querySelector('[data-testid="duplicate-button"]').click()`);
  await WAIT(500);
  const dupState = await getState();
  const dupId = dupState.selection.nodeIds[0];
  assert(dupId && dupId !== 'sin_th' && dupState.blocks.length === beforeDup.blocks.length + 1, '复制应新增块并选中新块');
  const dupView = dupState.views.find((item) => item.id === dupId);
  assert(dupView && dupView.x % 20 === 0 && dupView.y % 20 === 0, '复制节点位置应吸附网格');
  const sourceBlock = dupState.blocks.find((item) => item.id === 'sin_th');
  const dupBlock = dupState.blocks.find((item) => item.id === dupId);
  assert(dupBlock.type === sourceBlock.type, '复制块类型应一致');
  assert(JSON.stringify(dupBlock.params) === JSON.stringify(sourceBlock.params), '复制块参数应深拷贝一致');
  assert(dupBlock.params !== sourceBlock.params, '复制块参数不应共享引用');
  assert(dupState.undo - beforeDup.undo === 1, '复制应只产生 1 条历史');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  assert(!(await getState()).blocks.some((item) => item.id === dupId), '撤销一次应删除复制块');
});

await scenario('属性编辑：参数/标签/失焦保持/Compute 属性/撤销回写', async () => {
  await loadFresh('props');
  await clickNode('i_theta');
  const identity = await evaluate(`document.querySelector('[data-testid="block-identity"]')?.textContent ?? ''`);
  assert(identity.includes('i_theta') && identity.includes('∫'), `应显示块 ID 与类型（∫），实际 ${identity}`);
  assert((await evaluate(`document.querySelector('[data-testid="block-label-input"]')?.value`)) === '角度 θ', '显示名称初值应为 角度 θ');
  const refs = await evaluate(`(() => {
    window.__inspRef = document.querySelector('[data-testid="inspector"]');
    window.__x0Ref = document.querySelector('#root_x0');
    return Boolean(window.__x0Ref);
  })()`);
  assert(refs, '应渲染 Integrator x0 输入框');
  const hashBefore = (await getState()).hash;
  await setNativeValue('#root_x0', '5');
  await WAIT(400);
  const edited = await getState();
  assert(edited.blocks.find((item) => item.id === 'i_theta').params.x0 === 5, 'x0 修改应写入语义');
  assert(edited.hash !== hashBefore, '修改语义参数应改变语义哈希');
  assert(await evaluate(`document.activeElement === window.__x0Ref && document.querySelector('#root_x0') === window.__x0Ref && document.querySelector('[data-testid="inspector"]') === window.__inspRef`), '编辑参数不应失焦或重建检查器');
  await setNativeValue('[data-testid="block-label-input"]', '摆角 θ');
  await WAIT(400);
  const labeled = await getState();
  assert(labeled.views.find((item) => item.id === 'i_theta').label === '摆角 θ', '显示名称应写入 view');
  assert(labeled.hash === edited.hash, '显示名称只写 view 不应改变语义哈希');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  assert((await evaluate(`document.querySelector('[data-testid="block-label-input"]')?.value`)) === '角度 θ', '撤销应回写旧标签');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  assert((await evaluate(`document.querySelector('#root_x0')?.value`)) === '0.2', '撤销应回写 x0 旧值');
  assert((await getState()).blocks.find((item) => item.id === 'i_theta').params.x0 === 0.2, '撤销应恢复语义 x0=0.2');

  await clickNode('sin_th');
  assert((await evaluate(`document.querySelectorAll('[data-testid="body-input"]').length`)) === 1, 'Compute 应只有一份函数体编辑器');
  assert(await evaluate(`document.querySelector('#root_inputs') === null && document.querySelector('#root_outputs') === null`), 'Compute 参数面板不应再渲染 inputs/outputs 端口名字段');
  const bodyRef = await evaluate(`(() => { window.__bodyRef = document.querySelector('[data-testid="body-input"]'); return Boolean(window.__bodyRef); })()`);
  assert(bodyRef, '应存在函数体编辑器');
  const nextBody = 'def f(u):\n    return sin(add(u, 0))';
  await setNativeValue('[data-testid="body-input"]', nextBody);
  await WAIT(400);
  const bodyEdited = await getState();
  assert(bodyEdited.blocks.find((item) => item.id === 'sin_th').params.body === nextBody, '函数体修改应写入语义');
  assert(await evaluate(`document.activeElement === window.__bodyRef && document.querySelector('[data-testid="body-input"]') === window.__bodyRef`), '函数体编辑不应失焦/重建');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  assert((await evaluate(`document.querySelector('[data-testid="body-input"]')?.value`)) === 'def f(u):\n    return sin(u)', '撤销应回写旧函数体');
});

await scenario('连线：新增/非法提示/选中删除与撤销/改接', async () => {
  await loadFresh('connect');
  await dropBlock('UnitDelay');
  const before = await getState();
  const src = await handle('sin_th', 'y');
  const dst = await handle('UnitDelay-1', 'u');
  await drag(src.x, src.y, dst.x, dst.y, 14);
  await WAIT(600);
  const connected = await getState();
  const newLine = connected.lines.find((line) => line.id === 'line-1');
  assert(newLine && newLine.from.block === 'sin_th' && newLine.from.port === 'y' && newLine.to.block === 'UnitDelay-1' && newLine.to.port === 'u', '合法连线应生成 line-1');
  assert(connected.lines.length === before.lines.length + 1, '连线数应 +1');
  assert(connected.undo - before.undo === 1, '连线应只产生 1 条历史');
  let edgeVisible = false;
  for (let i = 0; i < 20; i += 1) {
    edgeVisible = Boolean(await evaluate(`Boolean(document.querySelector('.react-flow__edge[data-id="line-1"]'))`));
    if (edgeVisible) break;
    await WAIT(150);
  }
  assert(edgeVisible, '画布应出现 line-1');

  const linesBeforeInvalid = connected.lines.length;
  const outTarget = await handle('i_omega', 'x');
  await drag(src.x, src.y, outTarget.x, outTarget.y, 12);
  await WAIT(450);
  const invalid = await getState();
  assert(invalid.lines.length === linesBeforeInvalid, '输出→输出不应写入模型');
  const notice = await evaluate(`document.querySelector('[data-testid="canvas-notice"]')?.textContent ?? ''`);
  assert(notice.includes('只能从输出端口连接到输入端口'), `非法连接应显示提示，实际 ${notice}`);

  await clickEdge('line-1');
  const deleteBtn = await evaluate(`document.querySelector('[data-testid="delete-selected-button"]').disabled`);
  assert(deleteBtn === false, '选中连线后删除按钮应可用');
  await evaluate(`document.querySelector('[data-testid="delete-selected-button"]').click()`);
  await WAIT(450);
  assert(!(await getState()).lines.some((line) => line.id === 'line-1'), '删除选中应移除 line-1');
  await evaluate(`document.querySelector('[data-testid="undo-button"]').click()`);
  await WAIT(450);
  assert((await getState()).lines.some((line) => line.id === 'line-1'), '撤销应恢复 line-1');

  const updater = JSON.parse(
    await evaluate(`(() => {
      const p = document.querySelector('.react-flow__edge[data-id="line-1"] .react-flow__edgeupdater-target');
      if (!p) return 'null';
      const r = p.getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`),
  );
  assert(updater, '应存在改接端点手柄');
  const newTarget = await handle('sin_th', 'u');
  await drag(updater.x, updater.y, newTarget.x, newTarget.y, 12);
  await WAIT(500);
  const reconnected = (await getState()).lines.find((line) => line.id === 'line-1');
  assert(reconnected && reconnected.to.block === 'sin_th' && reconnected.to.port === 'u', '改接应保持 line-1 并更新目标端口');
});

await scenario('键盘：Delete 删除选中连线、Ctrl+Z 撤销', async () => {
  await loadFresh('keys');
  await clickEdge('L1');
  const selected = (await getState()).selection;
  assert(selected.edgeIds.includes('L1'), '点击应选中 L1');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
  await WAIT(450);
  assert(!(await getState()).lines.some((line) => line.id === 'L1'), 'Delete 键应删除选中连线');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
  await WAIT(450);
  assert((await getState()).lines.some((line) => line.id === 'L1'), 'Ctrl+Z 应撤销删除');
});

await scenario('编译诊断：失败列表、字符区间高亮与节点聚焦、修改语义清空', async () => {
  await loadFresh('compile');
  const okStatus = await clickCompile();
  assert(okStatus === '已编译', `单摆模型应编译成功，实际 ${okStatus}`);
  assert((await evaluate(`document.querySelector('[data-testid="diagnostic-count"]').textContent`)) === '诊断 0', '成功编译应 0 诊断');
  await clickNode('sin_th');
  await setNativeValue('[data-testid="body-input"]', 'def f(u):\n    return add(u, ');
  await WAIT(400);
  assert((await evaluate(`document.querySelector('[data-testid="compile-status"]').textContent`)) === '待编译', '修改语义后应回到待编译');
  const failed = await clickCompile();
  assert(failed === '编译失败', `非法函数体应编译失败，实际 ${failed}`);
  const diag = JSON.parse(
    await evaluate(`JSON.stringify({ count: document.querySelectorAll('[data-testid="model-diagnostic-item"]').length, first: (() => { const e = document.querySelector('[data-testid="model-diagnostic-item"]'); return e ? { code: e.getAttribute('data-code'), text: e.innerText } : null; })() })`),
  );
  assert(diag.count > 0 && diag.first.code === 'E_BODY_SYNTAX', `应列出 E_BODY_SYNTAX 诊断，实际 ${JSON.stringify(diag)}`);

  await clickNode('i_theta');
  await WAIT(300);
  await evaluate(`document.querySelector('[data-testid="model-diagnostic-item"]').click()`);
  await WAIT(700);
  const locate = JSON.parse(
    await evaluate(`JSON.stringify({
      sel: window.__p0.services().adapter.getSelection(),
      inspectorId: document.querySelector('[data-testid="inspector"]')?.getAttribute('data-block-id'),
      nodeFocused: [...document.querySelectorAll('[data-node-focused="true"]')].map((e) => e.closest('.react-flow__node')?.getAttribute('data-id')),
      active: document.querySelector('[data-testid="model-diagnostic-item"]')?.getAttribute('data-active'),
      bodyValue: document.querySelector('[data-testid="body-input"]')?.value,
      selection: [document.querySelector('[data-testid="body-input"]')?.selectionStart, document.querySelector('[data-testid="body-input"]')?.selectionEnd],
      mark: document.querySelector('[data-testid="body-offset-highlight"]')?.textContent ?? null,
    })`),
  );
  assert(locate.sel.nodeIds[0] === 'sin_th' && locate.inspectorId === 'sin_th', '点击诊断应切到目标块 sin_th');
  assert(locate.nodeFocused.includes('sin_th'), '目标节点应出现聚焦标记');
  assert(locate.active === 'true', '当前诊断条目应高亮');
  assert(locate.mark !== null || locate.selection.some((v) => typeof v === 'number' && v > 0), '应高亮/选中函数体字符区间');

  await setNativeValue('[data-testid="body-input"]', 'def f(u):\n    return sin(u)');
  await WAIT(500);
  const fixed = await getState();
  assert(fixed.ui.compile === 'dirty' && fixed.ui.diagnostics.length === 0, '语义修改后应清空旧诊断并回到待编译');
});

await scenario('属性修改对编译/运行生效：后端同步、单摆 theta 波形输出', async () => {
  await loadFresh('runsync');
  await clickNode('i_theta');
  await setNativeValue('#root_x0', '0.3');
  await WAIT(400);
  await evaluate(`document.querySelector('[data-testid="nav-run"]').click()`);
  await WAIT(500);
  const stop = await evaluate(`document.querySelector('[data-testid="stop-time"]')?.value`);
  assert(stop === '2', `停止时间初值应为 2，实际 ${stop}`);
  await setNativeValue('[data-testid="stop-time"]', '0.5');
  await evaluate(`document.querySelector('[data-testid="run-controls"] button[data-cmd="run"]').click()`);
  let status = '';
  for (let i = 0; i < 80; i += 1) {
    await WAIT(200);
    status = await evaluate(`document.querySelector('[data-testid="control-status"]').textContent`);
    if (status.includes('run ack') || status.includes('失败')) break;
  }
  assert(status.includes('run ack'), `运行应成功：${status}`);
  const saved = JSON.parse(
    await evaluate(`(async () => {
      const r = await fetch('/models/default');
      const d = await r.json();
      return JSON.stringify(d.semantic.blocks.find((b) => b.id === 'i_theta').params);
    })()`),
  );
  assert(saved.x0 === 0.3, '后端保存的语义应包含修改后的 x0=0.3');
  await evaluate(`document.querySelector('[data-testid="nav-results"]').click()`);
  await WAIT(900);
  const scope = JSON.parse(
    await evaluate(`JSON.stringify((() => {
      const el = document.querySelector('[data-testid="scope-host"]');
      const sn = el.querySelector('.uplot canvas') ? el.querySelector('.uplot canvas').width : 0;
      const fiberRoot = document.querySelector('[data-testid="app-root"]');
      const key = Object.keys(fiberRoot).find((k) => k.startsWith('__reactFiber$'));
      let f = fiberRoot[key];
      while (f && !(f.memoizedProps && f.memoizedProps.services)) f = f.return;
      const snap = f.memoizedProps.services.scope.snapshot();
      return { hasPlot: Boolean(el.querySelector('.uplot')), canvasWidth: sn, series: snap.series, appliedFrames: snap.appliedFrames };
    })())`),
  );
  assert(scope.hasPlot && scope.canvasWidth > 0, '结果页应显示示波器绘图');
  const series = scope.series.find((item) => item.id === 'obs_theta');
  assert(series && series.points >= 40, `应收到 obs_theta 观测器数据点，实际 ${JSON.stringify(scope.series)}`);
});

/* ------------------------------- 汇总 ------------------------------- */

const pageErrors = exceptions.filter((text) => !/ResizeObserver/.test(text));
ws.close();
chrome.kill();
await WAIT(100);
try {
  fs.rmSync(profileDir, { recursive: true, force: true });
} catch {
  // profile cleanup best effort
}
const failed = results.filter((item) => !item.pass);
console.log('');
console.log(`P0 验收：${results.length - failed.length}/${results.length} 通过；页面异常 ${pageErrors.length} 条`);
if (failed.length > 0) {
  for (const item of failed) console.log(`  - ${item.name}: ${item.error}`);
}
if (pageErrors.length > 0) console.log('页面异常:', pageErrors.slice(0, 5));
process.exit(failed.length > 0 || pageErrors.length > 0 ? 1 : 0);

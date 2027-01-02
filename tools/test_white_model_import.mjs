#!/usr/bin/env node
/**
 * 白模导入入口 / 实体工坊提示与重试行为测试（无 GUI、无网络）。
 * 直接读取当前 src/shell/editors.js 与 src/embedded/entity.js 的真实源码；
 * 使用最小 .bbmodel / .geo.json fixture 驱动真实解析函数与外壳导入流程。
 * 用法：node tools/test_white_model_import.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDITORS = fs.readFileSync(path.join(ROOT, 'src/shell/editors.js'), 'utf8');
const TUTORIAL = fs.readFileSync(path.join(ROOT, 'src/shell/tutorial.js'), 'utf8');
const ENTITY_JS = fs.readFileSync(path.join(ROOT, 'src/embedded/entity.js'), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok - ' + name);
  } catch (err) {
    failures.push(name);
    console.error('not ok - ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

/* ---------------- 源码提取 ---------------- */
function sliceFunction(src, name) {
  const m = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(src);
  if (!m) throw new Error('找不到函数 ' + name);
  const start = m.index;
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error('函数未闭合 ' + name);
  return src.slice(start, end + 2);
}
function sliceConst(src, name) {
  const m = new RegExp('^const ' + name + ' = .*;$', 'm').exec(src);
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}
function decodeEmbedded(name) {
  const raw = fs.readFileSync(path.join(ROOT, 'src/embedded', name + '.js'), 'utf8');
  const re = new RegExp('window\\.EMBEDDED_SOURCES\\["' + name + '"\\]\\s*=\\s*"([A-Za-z0-9+/=\\s]+)"');
  const m = re.exec(raw);
  if (!m) throw new Error(name + '.js: 找不到 EMBEDDED_SOURCES 负载');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8');
}
const ENTITY_HTML = decodeEmbedded('entity');
const ENTITY_SCRIPT = ENTITY_HTML.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];

/* ---------------- 真实解析器（只取解析所需函数，不改内嵌文件） ---------------- */
const PARSER_CONST_NAMES = [
  'FACE_ORDER', 'IDENTITY_XFORM', 'MAX_MODEL_FILE_BYTES',
  'MAX_IMPORTED_CUBES', 'MAX_IMPORTED_TEX', 'WHITE_MODEL_ATLAS'
];
const PARSER_FUNCTION_NAMES = [
  'modelNum', 'modelVec3', 'modelBaseName', 'loadImageURL', 'buildGuideRegions',
  'texOutOfRange', 'finalizeImportedModel', 'modelPoint', 'rotationXform',
  'applyXform', 'xformMul', 'isIdentityXform', 'cubeUV',
  'parseBbmodel', 'parseGeoModel', 'parseWhiteModel'
];
const parserSource = [
  ...PARSER_CONST_NAMES.map(n => sliceConst(ENTITY_SCRIPT, n)),
  ...PARSER_FUNCTION_NAMES.map(n => sliceFunction(ENTITY_SCRIPT, n))
].join('\n');
const parserCtx = vm.createContext({
  console,
  Image: class { constructor() { throw new Error('fixtures must not load embedded images'); } }
});
vm.runInContext(parserSource, parserCtx, { filename: 'entity-parser-extracted.js' });
const parseWhiteModel = parserCtx.parseWhiteModel;

/* ---------------- 真实 tiny fixtures ---------------- */
const TINY_BBMODEL = JSON.stringify({
  meta: { format_version: '5.0' },
  name: 'tiny',
  resolution: { width: 16, height: 16 },
  textures: [],
  elements: [{
    uuid: 'cube-1',
    name: 'body',
    from: [0, 0, 0],
    to: [16, 16, 16],
    uv_offset: [0, 0]
  }],
  outliner: [{ name: 'root', origin: [0, 0, 0], rotation: [0, 0, 0], children: ['cube-1'] }]
});
const TINY_GEO = JSON.stringify({
  format_version: '1.12.0',
  'minecraft:geometry': [{
    description: {
      identifier: 'geometry.tiny',
      texture_width: 32,
      texture_height: 32,
      visible_bounds_width: 2,
      visible_bounds_height: 2.5,
      visible_bounds_offset: [0, 0.75, 0]
    },
    bones: [{
      name: 'root',
      pivot: [0, 0, 0],
      cubes: [{ origin: [-4, 0, -4], size: [8, 8, 8], uv: [0, 0] }]
    }]
  }]
});
const INVALID_JSON = '{not valid json';

/* ---------------- 外壳导入流程环境 ---------------- */
function makeShellEnv(options = {}) {
  const elements = new Map();
  const toasts = [];
  const newTabs = [];
  const touched = [];
  let saves = 0;
  let refreshes = 0;
  let iframesCreated = 0;
  const saveQueue = (options.saveResults || []).slice();

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add(...names) { names.forEach(n => set.add(n)); },
      remove(...names) { names.forEach(n => set.delete(n)); },
      contains(name) { return set.has(name); },
      toggle(name, force) {
        const on = force === undefined ? !set.has(name) : !!force;
        if (on) set.add(name); else set.delete(name);
        return on;
      }
    };
  }
  function makeEl(tag = 'div', id = '') {
    let _id = id;
    const el = {
      tagName: String(tag).toUpperCase(),
      type: '',
      accept: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      textContent: '',
      innerHTML: '',
      className: '',
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      parentElement: null,
      parentNode: null,
      listeners: Object.create(null),
      clicked: 0,
      classList: makeClassList(),
      addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); },
      removeEventListener() {},
      appendChild(child) { child.parentElement = this; child.parentNode = this; this.children.push(child); if (child.id) elements.set(child.id, child); return child; },
      insertBefore(child, ref) {
        child.parentElement = this; child.parentNode = this;
        const i = this.children.indexOf(ref);
        if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child);
        if (child.id) elements.set(child.id, child);
        return child;
      },
      remove() {
        if (this.parentElement) {
          const i = this.parentElement.children.indexOf(this);
          if (i >= 0) this.parentElement.children.splice(i, 1);
        }
      },
      click() { this.clicked++; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      querySelector() { return null; }
    };
    Object.defineProperty(el, 'id', {
      get() { return _id; },
      set(v) { _id = String(v || ''); if (_id) elements.set(_id, el); }
    });
    return el;
  }

  const modal = makeEl('div', 'modal');
  const dlgTitle = makeEl('h4', 'dlgTitle');
  const dlgBody = makeEl('div', 'dlgBody');
  const dlgOk = makeEl('button', 'dlgOk');
  const dlgCancel = makeEl('button', 'dlgCancel');
  const dlgName = makeEl('input', 'dlgName');
  const dlgOpen = makeEl('input', 'dlgOpen');
  const wmHint = makeEl('div', 'wmHint');
  const wmStatus = makeEl('span', 'wmStatus');
  dlgOpen.checked = true;
  modal.classList.add('on');
  [modal, dlgTitle, dlgBody, dlgOk, dlgCancel, dlgName, dlgOpen, wmHint, wmStatus].forEach(el => elements.set(el.id, el));

  const canvasTarget = makeEl('div', 'entityCanvasTarget');
  canvasTarget.innerHTML = '<canvas id="cv"></canvas>';
  const ctx = {
    measureText: () => ({ width: 10 }),
    fillRect() {}, clearRect() {}, drawImage() {}, save() {}, restore() {},
    translate() {}, rotate() {}, scale() {}, fillText() {},
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    putImageData() {}
  };
  const canvas = {
    width: 640, height: 480, style: {},
    getContext: () => ctx,
    getBoundingClientRect: () => ({ width: 640, height: 480, left: 0, top: 0 }),
    toDataURL: () => 'data:image/png;base64,AAAA'
  };

  const body = makeEl('body');
  body.appendChild = function (child) {
    child.parentElement = body; child.parentNode = body; this.children.push(child);
    if (child.id) elements.set(child.id, child);
    return child;
  };

  const document = {
    body,
    documentElement: { style: {} },
    head: { appendChild() {} },
    getElementById(id) { return elements.get(id) || null; },
    querySelector(sel) {
      if (typeof sel === 'string' && sel[0] === '#') return elements.get(sel.slice(1)) || null;
      if (sel === '.layout') return null;
      if (sel === '.tb') return null;
      return null;
    },
    querySelectorAll() { return []; },
    createElement(tag) {
      const lower = String(tag).toLowerCase();
      if (lower === 'iframe') {
        iframesCreated++;
        const win = {
          ES: {
            async importModelText() { throw new Error('stub importModelText not configured'); },
            snapshot() { return null; }
          }
        };
        return {
          tagName: 'IFRAME',
          style: {},
          attrs: {},
          srcdoc: '',
          listeners: Object.create(null),
          removed: false,
          contentWindow: win,
          setAttribute(k, v) { this.attrs[k] = String(v); },
          addEventListener(type, fn, opts) {
            (this.listeners[type] || (this.listeners[type] = [])).push(fn);
            if (type === 'load') {
              setTimeout(() => {
                const list = this.listeners.load ? this.listeners.load.splice(0) : [];
                list.forEach(f => f.call(this));
              }, 0);
            }
          },
          remove() { this.removed = true; }
        };
      }
      if (lower === 'canvas') return canvas;
      return makeEl(lower);
    },
    addEventListener() {},
    removeEventListener() {}
  };
  document.documentElement.style = {};

  class FakeFileReader {
    readAsText(file) {
      setTimeout(() => {
        if (file && file.readError) {
          if (typeof this.onerror === 'function') this.onerror();
          return;
        }
        this.result = file && file.text != null ? String(file.text) : '';
        if (typeof this.onload === 'function') this.onload();
      }, 0);
    }
  }

  const ws = options.ws || {
    id: 'ws1', name: '默认工作区',
    cats: [{ id: 'cat1', name: '默认', open: true, cards: [] }]
  };
  let currentWs = ws;
  let folderRef = null;
  const openDialogCalls = [];
  const newWorkspaceCalls = [];

  const env = {
    ws, elements, toasts, newTabs, touched, iframesCreated: () => iframesCreated,
    saves: () => saves, refreshes: () => refreshes,
    openDialogCalls, newWorkspaceCalls,
    ctx: null,
    setFolder(f) { folderRef = f; },
    setCurrentWS(w) { currentWs = w; },
    get input() { return elements.get('whiteModelPick') || null; },
    get wmStatus() { return elements.get('wmStatus'); },
    get modalOn() { return elements.get('modal').classList.contains('on'); },
    get dlgName() { return elements.get('dlgName'); }
  };

  const sandbox = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Object, Array, String, Error,
    esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    ENTITY_PRESETS: { armor:{ profile:'humanoid', label:'人形盔甲', badge:'实体', meta:'人形盔甲 · 64×32 · 2 纹理', kind:'vanilla_armor' } },
    PWEntityProfiles: { get: () => null, list: () => [] },
    iconSVG: () => '<svg></svg>', paintIcons: () => {},
    document, FileReader: FakeFileReader,
    $: sel => (typeof sel === 'string' && sel[0] === '#') ? (elements.get(sel.slice(1)) || null) : null,
    $$: () => [],
    WS: [ws],
    dlgPick: 'white_model',
    dlgCat: 'cat1',
    whiteModelPickReq: null,
    whiteModelDlgCtx: null,
    currentWS: () => currentWs,
    cats: () => currentWs ? currentWs.cats : [],
    findCat: id => (currentWs ? currentWs.cats.find(c => c.id === id) : null) || null,
    currentFolder: () => folderRef,
    uidWs: () => 'u-default',
    embedSource: () => '<html></html>',
    openNewDialog(...args) { openDialogCalls.push(args); },
    newWorkspace(after) { newWorkspaceCalls.push(after); },
    saveData() {
      saves++;
      if (saveQueue.length) return saveQueue.shift();
      return options.saveDefault !== false;
    },
    toast(msg) { toasts.push(String(msg)); },
    touchRecent(card) { touched.push(card); },
    newTab(kind, name, card) { newTabs.push({ kind, name, card }); },
    refreshList() { refreshes++; },
    parseWhiteModel,
    makeSnapshot(profile) {
      return {
        armor: {
          kind: profile.kind,
          profile: 'imported',
          custom: {
            name: profile.name,
            badge: profile.badge,
            w: profile.w,
            h: profile.h,
            kind: profile.kind,
            layers: profile.layers,
            regions: profile.regions,
            model: profile.model,
            textures: { atlas: 'data:image/png;base64,AAAA' }
          },
          textures: { atlas: 'data:image/png;base64,AAAA' }
        },
        meta: profile.name + ' · ' + profile.w + '×' + profile.h + ' · 白模',
        thumb: 'data:image/png;base64,AAAA'
      };
    }
  };

  env.ctx = vm.createContext(sandbox);
  const shellSource = [
    sliceConst(EDITORS, 'WHITE_MODEL_MAX_BYTES'),
    sliceConst(EDITORS, 'WHITE_MODEL_HINT_TITLE'),
    sliceConst(EDITORS, 'WHITE_MODEL_HINT_LINES'),
    sliceFunction(EDITORS, 'whiteModelTargetContext'),
    sliceFunction(EDITORS, 'whiteModelTargetText'),
    sliceFunction(EDITORS, 'resolveNewDialogInit'),
    sliceFunction(EDITORS, 'newDialogPrimaryLabel'),
    sliceFunction(EDITORS, 'syncNewDialogPrimaryLabel'),
    sliceFunction(EDITORS, 'openWhiteModelImportDialog'),
    sliceFunction(EDITORS, 'whiteModelDialogHintHTML'),
    sliceFunction(EDITORS, 'whiteModelBaseName'),
    sliceFunction(EDITORS, 'clearWhiteModelDialogBusy'),
    sliceFunction(EDITORS, 'closeDialog'),
    sliceFunction(EDITORS, 'setWhiteModelDialogStatus'),
    sliceFunction(EDITORS, 'setWhiteModelDialogBusy'),
    sliceFunction(EDITORS, 'whiteModelDialogAvailable'),
    sliceFunction(EDITORS, 'pickWhiteModelFile'),
    sliceFunction(EDITORS, 'resolveWhiteModelCommitTarget'),
    sliceFunction(EDITORS, 'rollbackWhiteModelCard'),
    sliceFunction(EDITORS, 'runWhiteModelImport'),
    sliceFunction(EDITORS, 'createWhiteModelCard'),
    sliceFunction(EDITORS, 'openNewDialog'),
    sliceFunction(EDITORS, 'doCreate')
  ].join('\n');
  vm.runInContext(shellSource, env.ctx, { filename: 'editors-white-model-extracted.js' });

  /* 解析成功后用真实解析结果构造与内嵌 snapshot() 同形的快照 */
  env.makeEs = (mode = 'real') => {
    let snap = null;
    const es = {
      async importModelText(name, text) {
        if (mode === 'false') return false;
        let j;
        try {
          j = JSON.parse(text);
        } catch (_) {
          throw new Error('不是有效的 JSON（需要 .bbmodel 或 .geo.json）');
        }
        const profile = await parseWhiteModel(j, name || 'white_model.bbmodel');
        snap = sandbox.makeSnapshot(profile);
        return true;
      },
      snapshot() { return snap; }
    };
    return es;
  };

  return env;
}

function makeFile(name, text, extra = {}) {
  const value = text == null ? '' : String(text);
  return Object.assign({
    name,
    text: value,
    size: Buffer.byteLength(value, 'utf8')
  }, extra);
}

/* 给指定 iframe 挂上真实解析 ES（document.createElement 在各测试中按需替换） */
function attachIframeFactory(env, mode) {
  const realCreate = env.ctx.document.createElement;
  env.ctx.document.createElement = function (tag) {
    const el = realCreate.call(this, tag);
    if (String(tag).toLowerCase() === 'iframe') {
      el.contentWindow.ES = env.makeEs(mode);
    }
    return el;
  };
}

/* ---------------- 测试：提示文案 / 限制一致性 ---------------- */
await test('新建内容白模提示在选择器前展示格式、静态单图集、限制与目标位置', () => {
  const env = makeShellEnv();
  const targetCtx = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' }).ctx;
  const html = env.ctx.whiteModelDialogHintHTML(targetCtx);
  for (const token of ['.bbmodel', '.geo.json', '建议优先 .bbmodel', '仅静态', '单图集', '24 MB', '4000', '2048×2048',
    '目标位置', '工作区「默认工作区」', '大类「默认」', '文件夹（无 / 大类别根目录）', '选择模型文件…']) {
    assert.ok(html.includes(token), '提示缺少 ' + token);
  }
  assert.match(EDITORS, /whiteModelDialogHintHTML\(init\.ctx\)/);
  assert.match(EDITORS, /wmHint\s*\)\s*wmHint\.classList\.toggle\('on', pick === 'white_model'\)/);
  assert.ok(EDITORS.includes('data-pick="white_model"'), '新建内容中保留导入白模入口');
  assert.ok(TUTORIAL.includes('2048×2048') && TUTORIAL.includes('方块 ≤ 4000'), '教程与实现限制一致');
});

await test('限制常量与内嵌解析器实现一致', () => {
  const env = makeShellEnv();
  const shellConsts = vm.runInContext('({ WHITE_MODEL_MAX_BYTES, WHITE_MODEL_HINT_TITLE, WHITE_MODEL_HINT_LINES })', env.ctx);
  const parserConsts = vm.runInContext('({ MAX_MODEL_FILE_BYTES, MAX_IMPORTED_CUBES, MAX_IMPORTED_TEX })', parserCtx);
  assert.equal(shellConsts.WHITE_MODEL_MAX_BYTES, parserConsts.MAX_MODEL_FILE_BYTES);
  assert.equal(shellConsts.WHITE_MODEL_MAX_BYTES, 24 * 1024 * 1024);
  assert.equal(parserConsts.MAX_IMPORTED_CUBES, 4000);
  assert.equal(parserConsts.MAX_IMPORTED_TEX, 2048);
  assert.ok(shellConsts.WHITE_MODEL_HINT_LINES.includes('4000'));
  assert.ok(shellConsts.WHITE_MODEL_HINT_LINES.includes('2048×2048'));
});

await test('真实 tiny .bbmodel 与 .geo.json fixture 可被真实解析器解析', async () => {
  const bb = await parseWhiteModel(JSON.parse(TINY_BBMODEL), 'tiny.bbmodel');
  assert.match(bb.layers[0].desc, /Blockbench \.bbmodel/);
  assert.equal(bb.w, 16);
  assert.equal(bb.h, 16);
  assert.equal(bb.model.parts.length, 1);
  assert.match(bb.hint, /1 个方块 · 6 个 UV 面/);
  assert.equal(bb.model.parts[0].boxes[0].faces.north.uv.length, 4);

  const geo = await parseWhiteModel(JSON.parse(TINY_GEO), 'tiny.geo.json');
  assert.match(geo.layers[0].desc, /Bedrock \.geo\.json/);
  assert.equal(geo.w, 32);
  assert.equal(geo.h, 32);
  assert.equal(geo.model.parts.length, 1);
  assert.match(geo.hint, /1 个方块 · 6 个 UV 面/);

  await assert.rejects(
    () => parseWhiteModel({ foo: 1 }, 'bad.json'),
    /目前支持 Blockbench \.bbmodel 与 Bedrock \.geo\.json/
  );
  await assert.rejects(
    () => parseWhiteModel({
      'minecraft:geometry': [{
        description: { texture_width: 4096, texture_height: 16 },
        bones: [{ name: 'b', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
      }]
    }, 'wide.geo.json'),
    /超过支持上限 2048×2048/
  );
});

/* ---------------- 测试：新建导入取消 / 失败 / 重试 / 成功 ---------------- */
await test('取消文件选择保持新建弹窗与用户输入，不建卡；随后可在原入口重试', async () => {
  const env = makeShellEnv();
  attachIframeFactory(env);
  env.dlgName.value = '我的白模';
  env.ctx.doCreate();

  assert.ok(env.modalOn, '打开文件选择器时新建弹窗应保持');
  assert.equal(env.dlgName.value, '我的白模');
  assert.equal(env.ws.cats[0].cards.length, 0);
  assert.equal(env.input.clicked, 1);

  env.input.oncancel();
  assert.ok(env.modalOn, '取消选择后新建弹窗仍在');
  assert.equal(env.dlgName.value, '我的白模');
  assert.equal(env.ws.cats[0].cards.length, 0);
  assert.equal(env.saves(), 0);
  assert.equal(env.ctx.whiteModelPickReq, null);
  assert.match(env.wmStatus.textContent, /取消/);
  assert.match(env.wmStatus.textContent, /输入已保留/);
  assert.match(env.wmStatus.textContent, /重试/);
  assert.equal(env.iframesCreated(), 0, '取消选择不应创建解析 iframe');

  // 在原入口重试并成功
  env.ctx.doCreate();
  assert.equal(env.input.clicked, 2, '重试应重新打开原文件选择器');
  assert.ok(env.modalOn);
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();

  assert.equal(env.ws.cats[0].cards.length, 1);
  assert.equal(env.ws.cats[0].cards[0].name, '我的白模');
  assert.equal(env.ws.cats[0].cards[0].armor.custom.w, 16);
  assert.equal(env.saves(), 1);
  assert.equal(env.modalOn, false);
  assert.equal(env.newTabs.length, 1);
  assert.equal(env.newTabs[0].kind, 'entity');
  assert.match(env.toasts.at(-1), /已导入白模：我的白模/);
});

await test('异常文件不建卡、不改输入与已有列表，提示失败后可重试', async () => {
  const env = makeShellEnv();
  attachIframeFactory(env);
  env.ws.cats[0].cards.push({ id: 'existing', name: '已有卡' });
  env.dlgName.value = '失败后仍保留';
  env.ctx.doCreate();
  env.input.files = [makeFile('bad.bbmodel', INVALID_JSON)];
  await env.input.onchange();

  assert.equal(env.ws.cats[0].cards.length, 1, '失败不得建卡');
  assert.equal(env.ws.cats[0].cards[0].id, 'existing');
  assert.equal(env.saves(), 0);
  assert.equal(env.modalOn, true, '失败后保留新建弹窗');
  assert.equal(env.dlgName.value, '失败后仍保留');
  assert.equal(env.newTabs.length, 0);
  assert.equal(env.touched.length, 0);
  assert.match(env.wmStatus.textContent, /导入失败/);
  assert.match(env.wmStatus.textContent, /不是有效的 JSON/);
  assert.match(env.wmStatus.textContent, /未创建卡片/);
  assert.match(env.wmStatus.textContent, /输入已保留/);
  assert.match(env.wmStatus.textContent, /重试/);
  assert.equal(env.ctx.whiteModelPickReq, null);

  // 同入口重试成功；已有卡仍在
  env.ctx.doCreate();
  env.input.files = [makeFile('tiny.geo.json', TINY_GEO)];
  await env.input.onchange();
  assert.equal(env.ws.cats[0].cards.length, 2);
  assert.equal(env.ws.cats[0].cards[0].name, '失败后仍保留');
  assert.equal(env.ws.cats[0].cards[0].armor.custom.w, 32);
  assert.ok(env.ws.cats[0].cards.some(c => c.id === 'existing'));
  assert.equal(env.modalOn, false);
});

await test('超大文件在解析前被拒绝，不建卡且保留弹窗可重试', async () => {
  const env = makeShellEnv();
  attachIframeFactory(env);
  env.dlgName.value = '大文件';
  env.ctx.doCreate();
  env.input.files = [makeFile('huge.bbmodel', TINY_BBMODEL, { size: 24 * 1024 * 1024 + 1 })];
  await env.input.onchange();

  assert.equal(env.ws.cats[0].cards.length, 0);
  assert.equal(env.saves(), 0);
  assert.equal(env.iframesCreated(), 0, '超过 24 MB 不应创建解析 iframe');
  assert.equal(env.modalOn, true);
  assert.equal(env.dlgName.value, '大文件');
  assert.match(env.wmStatus.textContent, /文件超过 24 MB/);
  assert.match(env.wmStatus.textContent, /输入已保留/);
  assert.match(env.wmStatus.textContent, /重试/);
});

await test('解析器返回 false / 超时等异常不建卡并可重试', async () => {
  const env = makeShellEnv();
  attachIframeFactory(env, 'false');
  env.ctx.doCreate();
  env.input.files = [makeFile('cancel.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(env.ws.cats[0].cards.length, 0);
  assert.equal(env.modalOn, true);
  assert.match(env.wmStatus.textContent, /导入被取消|已取消/);

  // 解析器缺失 -> 资源异常 -> 不建卡
  const env2 = makeShellEnv();
  attachIframeFactory(env2);
  env2.ctx.embedSource = () => '';
  env2.ctx.doCreate();
  env2.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env2.input.onchange();
  assert.equal(env2.ws.cats[0].cards.length, 0);
  assert.equal(env2.modalOn, true);
  assert.match(env2.wmStatus.textContent, /实体编辑器资源缺失/);
});

/* ---------------- 测试：saveData() false 回滚 ---------------- */
await test('saveData 返回 false 时回滚插入、默认分类与本次新建副作用，保留弹窗并重试', async () => {
  const env = makeShellEnv({ ws: { id: 'ws1', cats: [] }, saveResults: [false, true] });
  attachIframeFactory(env);
  env.dlgName.value = '保存失败白模';
  env.ctx.doCreate();
  assert.equal(env.ws.cats.length, 0, '选择文件前不应创建空默认分类');
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();

  assert.equal(env.saves(), 1);
  assert.equal(env.ws.cats.length, 0, '保存失败应回滚临时默认分类');
  assert.equal(env.modalOn, true, '保存失败应保留新建弹窗');
  assert.equal(env.dlgName.value, '保存失败白模', '保存失败应保留输入');
  assert.equal(env.newTabs.length, 0, '保存失败不得打开标签');
  assert.equal(env.touched.length, 0, '保存失败不得写入最近打开');
  assert.equal(env.refreshes(), 0, '保存失败不得刷新列表');
  assert.match(env.wmStatus.textContent, /保存失败/);
  assert.match(env.wmStatus.textContent, /输入已保留/);
  assert.match(env.wmStatus.textContent, /重试/);
  assert.equal(env.toasts.some(t => /已导入白模/.test(t)), false, '保存失败不得提示成功');
  assert.ok(env.toasts.some(t => /导入白模失败：保存失败/.test(t)));

  // 重试：保存成功才建卡并打开
  env.ctx.doCreate();
  assert.equal(env.input.clicked, 2);
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(env.saves(), 2);
  assert.equal(env.ws.cats.length, 1);
  assert.equal(env.ws.cats[0].cards.length, 1);
  assert.equal(env.ws.cats[0].cards[0].name, '保存失败白模');
  assert.equal(env.modalOn, false);
  assert.equal(env.newTabs.length, 1);
  assert.match(env.toasts.at(-1), /已导入白模/);
});

await test('空分类工作区在取消/无效文件/关闭弹窗时都没有副作用，成功时才创建默认分类', async () => {
  const env = makeShellEnv({ ws: { id: 'ws1', cats: [] } });
  attachIframeFactory(env);
  env.dlgName.value = '空分类重试';
  env.ctx.doCreate();
  assert.equal(env.ws.cats.length, 0, '打开选择器前不创建默认分类');
  env.input.oncancel();
  assert.equal(env.ws.cats.length, 0, '取消不应留下空默认分类');
  assert.equal(env.modalOn, true);

  env.ctx.doCreate();
  env.input.files = [makeFile('bad.bbmodel', INVALID_JSON)];
  await env.input.onchange();
  assert.equal(env.ws.cats.length, 0, '无效文件不应留下空默认分类');
  assert.equal(env.modalOn, true);
  assert.equal(env.dlgName.value, '空分类重试');

  env.ctx.doCreate();
  env.ctx.closeDialog();
  assert.equal(env.ws.cats.length, 0, '关闭弹窗不应留下空默认分类');

  // 成功时才创建默认分类并放入卡片
  env.elements.get('modal').classList.add('on');
  env.ctx.doCreate();
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(env.ws.cats.length, 1);
  assert.equal(env.ws.cats[0].cards.length, 1);
  assert.equal(env.modalOn, false);
});

await test('已有分类时 saveData false 只回滚卡片，不删除原分类', async () => {
  const env = makeShellEnv({ saveResults: [false] });
  attachIframeFactory(env);
  env.ws.cats[0].cards.push({ id: 'existing', name: '已有卡' });
  env.dlgName.value = '新建白模';
  env.ctx.doCreate();
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(env.ws.cats.length, 1);
  assert.equal(env.ws.cats[0].cards.length, 1);
  assert.equal(env.ws.cats[0].cards[0].id, 'existing');
  assert.equal(env.modalOn, true);
  assert.equal(env.dlgName.value, '新建白模');
  assert.ok(env.toasts.some(t => /导入白模失败：保存失败/.test(t)));
});

await test('保存成功但未勾选立即打开时刷新列表而不是开标签', async () => {
  const env = makeShellEnv();
  attachIframeFactory(env);
  env.elements.get('dlgOpen').checked = false;
  env.ctx.doCreate();
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(env.ws.cats[0].cards.length, 1);
  assert.equal(env.newTabs.length, 0);
  assert.equal(env.refreshes(), 1);
  assert.equal(env.saves(), 1);
  assert.equal(env.modalOn, false);
});

await test('文件名回退与默认名称', () => {
  const env = makeShellEnv();
  assert.equal(env.ctx.whiteModelBaseName('My Model.geo.json'), 'My Model');
  assert.equal(env.ctx.whiteModelBaseName('tiny.bbmodel'), 'tiny');
  assert.equal(env.ctx.whiteModelBaseName(''), '白模');
});

/* ---------------- 测试：新建目标解析、直达入口与事务提交校验 ---------------- */
function makeTwoCatEnv() {
  const f2 = { id: 'f2', name: '第二类文件夹', type: 'folder', cards: [] };
  const ws = {
    id: 'ws1', name: '创作项目',
    cats: [
      { id: 'cat1', name: '第一类', open: true, cards: [] },
      { id: 'cat2', name: '第二类', open: true, cards: [f2] }
    ]
  };
  const env = makeShellEnv({ ws });
  env.setFolder({ cat: ws.cats[1], folder: f2 });
  return { env, ws, f2 };
}

await test('新建目标解析：通用入口优先当前文件夹所属大类；显式分类用指定分类，否则现有默认', () => {
  const { env, ws, f2 } = makeTwoCatEnv();
  // 通用入口（无显式分类）→ 当前文件夹所属第二类及其文件夹
  const auto = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' });
  assert.equal(auto.pick, 'white_model');
  assert.equal(auto.catId, 'cat2');
  assert.equal(auto.ctx.cat, ws.cats[1]);
  assert.equal(auto.ctx.folder, f2);
  const autoText = env.ctx.whiteModelTargetText(auto.ctx);
  assert.match(autoText, /创作项目/);
  assert.match(autoText, /第二类/);
  assert.match(autoText, /第二类文件夹/);
  assert.match(autoText, /工作区/);
  assert.match(autoText, /大类/);
  assert.match(autoText, /文件夹/);

  // 显式第一类 → 第一类根目录，不使用当前文件夹
  const explicitOther = env.ctx.resolveNewDialogInit('cat1', { pick: 'white_model' });
  assert.equal(explicitOther.catId, 'cat1');
  assert.equal(explicitOther.ctx.cat, ws.cats[0]);
  assert.equal(explicitOther.ctx.folder, null);
  const otherText = env.ctx.whiteModelTargetText(explicitOther.ctx);
  assert.match(otherText, /第一类/);
  assert.match(otherText, /文件夹（无 \/ 大类别根目录）/);
  assert.ok(!otherText.includes('第二类文件夹'));

  // 显式当前文件夹所属第二类 → 保留当前文件夹
  const explicitSame = env.ctx.resolveNewDialogInit('cat2', { pick: 'white_model' });
  assert.equal(explicitSame.ctx.cat, ws.cats[1]);
  assert.equal(explicitSame.ctx.folder, f2);

  // 不在文件夹内 → 现有默认（第一个大类）
  env.setFolder(null);
  const fallback = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' });
  assert.equal(fallback.catId, 'cat1');
  assert.equal(fallback.ctx.folder, null);

  // 非白模入口同样遵循当前文件夹大类偏好，但保持默认 pick
  env.setFolder({ cat: ws.cats[1], folder: f2 });
  const plain = env.ctx.resolveNewDialogInit(null, {});
  assert.equal(plain.pick, 'tex');
  assert.equal(plain.catId, 'cat2');
  assert.equal(plain.ctx.folder, f2);
});

await test('openNewDialog 实际渲染与预选：白模直达预选实体/白模，显示目标与“选择模型文件…”；普通入口保持创建', () => {
  const { env, ws, f2 } = makeTwoCatEnv();
  env.ctx.openNewDialog(null, { pick: 'white_model' });
  assert.equal(env.ctx.dlgPick, 'white_model');
  assert.equal(env.ctx.dlgCat, 'cat2');
  assert.equal(env.dlgName.value, '新建白模');
  assert.equal(env.elements.get('dlgOk').textContent, '选择模型文件…');
  assert.equal(env.modalOn, true);
  const html = env.elements.get('dlgBody').innerHTML;
  assert.ok(html.includes('data-pick="white_model"'));
  assert.ok(html.includes('id="wmHint"'));
  assert.match(html, /id="wmTarget"[^>]*>目标位置：工作区「创作项目」 \/ 大类「第二类」 \/ 文件夹「第二类文件夹」/);
  assert.equal(env.ctx.whiteModelDlgCtx.cat, ws.cats[1]);
  assert.equal(env.ctx.whiteModelDlgCtx.folder, f2);

  // 显式其它大类
  env.ctx.openNewDialog('cat1', { pick: 'white_model' });
  assert.equal(env.ctx.dlgCat, 'cat1');
  const html2 = env.elements.get('dlgBody').innerHTML;
  assert.match(html2, /大类「第一类」/);
  assert.match(html2, /文件夹（无 \/ 大类别根目录）/);
  assert.equal(env.ctx.whiteModelDlgCtx.folder, null);

  // 非白模普通入口：仍优先当前文件夹所属大类，但主按钮保持“创建”
  env.ctx.openNewDialog(null);
  assert.equal(env.ctx.dlgPick, 'tex');
  assert.equal(env.ctx.dlgCat, 'cat2');
  assert.equal(env.ctx.whiteModelDlgCtx.folder, f2);
  assert.equal(env.elements.get('dlgOk').textContent, '创建');
  assert.equal(env.dlgName.value, '新建纹理');
  assert.match(env.elements.get('dlgBody').innerHTML, /id="wmHint"/, '模板仍保留白模提示节点，但当前 pick 不是白模时不显示');

  // 无工作区时目标提示明确
  env.setCurrentWS(null);
  env.ctx.openNewDialog(null, { pick: 'white_model' });
  assert.match(env.elements.get('dlgBody').innerHTML, /工作区（未选择，请先新建工作区）/);
  assert.equal(env.elements.get('dlgOk').textContent, '选择模型文件…');
});

await test('白模按钮命名：白模主按钮为“选择模型文件…”，忙碌/取消/失败后保持该名称；其它入口仍为“创建”', () => {
  const env = makeShellEnv();
  const ok = env.elements.get('dlgOk');
  env.ctx.dlgPick = 'white_model';
  env.ctx.syncNewDialogPrimaryLabel();
  assert.equal(ok.textContent, '选择模型文件…');
  env.ctx.setWhiteModelDialogBusy(true);
  assert.equal(ok.textContent, '解析中…');
  assert.equal(ok.disabled, true);
  env.ctx.setWhiteModelDialogBusy(false);
  assert.equal(ok.textContent, '选择模型文件…');
  assert.equal(ok.disabled, false);
  env.ctx.dlgPick = 'tex';
  env.ctx.syncNewDialogPrimaryLabel();
  assert.equal(ok.textContent, '创建');
  assert.equal(env.ctx.newDialogPrimaryLabel('white_model'), '选择模型文件…');
  assert.equal(env.ctx.newDialogPrimaryLabel('tex'), '创建');
});

await test('白模直达入口：预选实体/白模；显式分类可覆盖；无工作区时先新建再直达', () => {
  const { env, ws, f2 } = makeTwoCatEnv();
  env.ctx.dlgPick = 'sentinel';
  env.ctx.openWhiteModelImportDialog();
  assert.equal(env.ctx.dlgPick, 'white_model');
  assert.equal(env.ctx.dlgCat, 'cat2');
  assert.equal(env.ctx.whiteModelDlgCtx.cat, ws.cats[1]);
  assert.equal(env.ctx.whiteModelDlgCtx.folder, f2);
  assert.equal(env.dlgName.value, '新建白模');
  assert.equal(env.elements.get('dlgOk').textContent, '选择模型文件…');
  assert.equal(env.modalOn, true);

  env.ctx.openWhiteModelImportDialog('cat1');
  assert.equal(env.ctx.dlgCat, 'cat1');
  assert.equal(env.ctx.whiteModelDlgCtx.cat, ws.cats[0]);
  assert.equal(env.ctx.whiteModelDlgCtx.folder, null);
  assert.equal(env.ctx.dlgPick, 'white_model');

  // 无工作区：先新建工作区，完成后自动打开预选白模的新建内容
  env.setCurrentWS(null);
  env.ctx.dlgPick = 'sentinel2';
  env.ctx.openWhiteModelImportDialog();
  assert.equal(env.newWorkspaceCalls.length, 1);
  assert.equal(env.ctx.dlgPick, 'sentinel2', '未建工作区前不直接打开弹窗');
  assert.match(env.toasts.at(-1), /先新建一个工作区/);
  env.setCurrentWS(env.ws);
  env.newWorkspaceCalls[0]();
  assert.equal(env.ctx.dlgPick, 'white_model');
  assert.equal(env.ctx.dlgCat, 'cat2', '新工作区/当前文件夹上下文下仍正确解析目标');
  assert.equal(env.dlgName.value, '新建白模');
  assert.equal(env.elements.get('dlgOk').textContent, '选择模型文件…');
});

await test('教程实际卡片数据与渲染：白模卡带导入白模直达、草稿/保存与 ZIP/JSON 备份说明', () => {
  const modified = TUTORIAL.replace('  return {\n    chapters: CHAPTERS,',
    '  globalThis.__TUT = { CHAPTERS, renderCardHTML, runAction };\n  return {\n    chapters: CHAPTERS,');
  assert.notEqual(modified, TUTORIAL, '应注入教程测试钩子');
  const calls = { open: [], toast: [], newWs: [] };
  const sandbox = {
    console,
    esc: s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])),
    currentWS: () => ({ id: 'ws1' }),
    openNewDialog: (...args) => calls.open.push(args),
    newWorkspace: after => calls.newWs.push(after),
    toast: msg => calls.toast.push(String(msg))
  };
  vm.createContext(sandbox);
  vm.runInContext(modified, sandbox, { filename: 'tutorial-behavior.js' });
  const tut = sandbox.__TUT;
  assert.ok(tut);
  const card = tut.CHAPTERS.flatMap(c => c.cards).find(c => /导入外部白模/.test(c.title));
  assert.ok(card, '应找到白模教程卡');
  assert.equal(card.action.id, 'new_content');
  assert.equal(card.action.label, '导入白模');
  assert.equal(card.action.pick, 'white_model');
  const html = tut.renderCardHTML(card, 0);
  assert.match(html, /data-tut-action="new_content"/);
  assert.match(html, /data-tut-pick="white_model"/);
  assert.match(html, />导入白模</);
  const copy = [card.summary, ...(card.steps || []), card.tip || ''].join('\n');
  assert.match(copy, /应用回白模.*实体工坊草稿/s);
  assert.match(copy, /保存回仓库/);
  assert.match(copy, /资源包 ZIP.*只导出白模贴图|资源包 ZIP 目前只导出白模贴图/s);
  assert.match(copy, /JSON 工作区备份.*几何/s);
  tut.runAction(card.action.id, { pick: card.action.pick });
  assert.deepEqual(calls.open.at(-1), [null, { pick: 'white_model' }]);
  sandbox.currentWS = () => null;
  tut.runAction(card.action.id, { pick: card.action.pick });
  assert.equal(calls.newWs.length, 1);
  sandbox.openNewDialog = (...args) => calls.open.push(args);
  calls.newWs[0]();
  assert.deepEqual(calls.open.at(-1), [null, { pick: 'white_model' }]);
});

await test('创作工作区首页生成“导入白模”直达按钮，并由 bindHome 绑定到直达弹窗', () => {
  const LIB = fs.readFileSync(path.join(ROOT, 'src/shell/library.js'), 'utf8');
  const ws = { id: 'ws1', name: '项目', cats: [{ id: 'cat1', name: '默认', open: true, cards: [] }] };
  const S = { query: '', sort: 'default', mode: 'grid', selectMode: false, folder: null, picked: new Set() };
  const htmlCtx = vm.createContext({
    console, S, esc: s => String(s == null ? '' : s), iconSVG: () => '',
    modHomeSlotHTML: () => '', currentWS: () => ws, cats: () => ws.cats,
    currentFolder: () => null, cardCount: () => 0, pickCount: () => 0,
    catHTML: () => '', folderHTML: () => '', emptyCatsHTML: () => ''
  });
  vm.runInContext(sliceFunction(LIB, 'homeHTML'), htmlCtx, { filename: 'library-home-extracted.js' });
  const homeHtml = htmlCtx.homeHTML();
  assert.match(homeHtml, /id="btnWhiteModelDirect"[^>]*>导入白模</);

  let opened = 0;
  const button = { onclick: null };
  const bindCtx = vm.createContext({
    console, $: sel => sel === '#btnWhiteModelDirect' ? button : null,
    $$: () => [], S: { folder: null }, updateSelBar: () => {},
    openWhiteModelImportDialog: () => { opened++; }
  });
  vm.runInContext(sliceFunction(LIB, 'bindHome'), bindCtx, { filename: 'library-bind-extracted.js' });
  bindCtx.bindHome();
  assert.equal(typeof button.onclick, 'function');
  button.onclick();
  assert.equal(opened, 1, '点击工作区直达按钮应打开白模导入入口');
});

await test('第二个大类文件夹内导入白模：卡片写入该文件夹，不污染其它分类', async () => {
  const { env, ws, f2 } = makeTwoCatEnv();
  attachIframeFactory(env);
  const init = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' });
  env.ctx.whiteModelDlgCtx = init.ctx;
  env.ctx.dlgCat = init.catId;
  env.dlgName.value = '第二类文件夹白模';
  env.ctx.doCreate();
  // 选文件前就能从提示看到工作区/大类/文件夹
  assert.match(env.ctx.whiteModelTargetText(init.ctx), /创作项目.*第二类.*第二类文件夹/s);
  env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
  await env.input.onchange();
  assert.equal(f2.cards.length, 1);
  assert.equal(f2.cards[0].name, '第二类文件夹白模');
  assert.equal(ws.cats[0].cards.length, 0);
  assert.equal(ws.cats[1].cards.length, 1, '仅包含原文件夹卡片');
  assert.equal(env.modalOn, false);
  assert.equal(env.saves(), 1);
});

await test('事务提交前目标被删除/移动：不建卡、不写入别处、保留输入并提示具体原因', async () => {
  // 文件夹被移走（从第二类移到第一类）
  {
    const { env, ws, f2 } = makeTwoCatEnv();
    attachIframeFactory(env);
    const init = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' });
    env.ctx.whiteModelDlgCtx = init.ctx;
    env.dlgCat = 'cat2';
    env.dlgName.value = '移动目标后不写';
    env.ctx.doCreate();
    ws.cats[1].cards = ws.cats[1].cards.filter(c => c !== f2);
    ws.cats[0].cards.push(f2);
    env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
    await env.input.onchange();
    assert.equal(f2.cards.length, 0, '移动后的原文件夹不得写入');
    assert.equal(ws.cats[0].cards.length, 1, '不能误写进文件夹现在所属的第一类');
    assert.equal(env.saves(), 0);
    assert.equal(env.modalOn, true);
    assert.equal(env.dlgName.value, '移动目标后不写');
    assert.match(env.wmStatus.textContent, /文件夹已删除或移动/);
    assert.match(env.wmStatus.textContent, /输入已保留/);
  }
  // 文件夹被删除
  {
    const { env, ws, f2 } = makeTwoCatEnv();
    attachIframeFactory(env);
    const init = env.ctx.resolveNewDialogInit(null, { pick: 'white_model' });
    env.ctx.whiteModelDlgCtx = init.ctx;
    env.ctx.dlgCat = 'cat2';
    env.dlgName.value = '删除文件夹后不写';
    env.ctx.doCreate();
    ws.cats[1].cards = [];
    env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
    await env.input.onchange();
    assert.equal(ws.cats[1].cards.length, 0);
    assert.equal(ws.cats[0].cards.length, 0);
    assert.equal(env.saves(), 0);
    assert.equal(env.modalOn, true);
    assert.equal(env.dlgName.value, '删除文件夹后不写');
    assert.match(env.wmStatus.textContent, /文件夹已删除或移动/);
    assert.match(env.wmStatus.textContent, /输入已保留/);
  }
  // 大类被删除
  {
    const { env, ws } = makeTwoCatEnv();
    attachIframeFactory(env);
    env.setFolder(null);
    const init = env.ctx.resolveNewDialogInit('cat2', { pick: 'white_model' });
    env.ctx.whiteModelDlgCtx = init.ctx;
    env.ctx.dlgCat = 'cat2';
    env.dlgName.value = '删除大类后不写';
    env.ctx.doCreate();
    ws.cats = ws.cats.filter(c => c.id !== 'cat2');
    env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
    await env.input.onchange();
    assert.equal(ws.cats.length, 1);
    assert.equal(ws.cats[0].cards.length, 0);
    assert.equal(env.saves(), 0);
    assert.equal(env.modalOn, true);
    assert.equal(env.dlgName.value, '删除大类后不写');
    assert.match(env.wmStatus.textContent, /大类已删除或移动/);
    assert.match(env.wmStatus.textContent, /输入已保留/);
  }
  // 原工作区已切换 / 被删除
  {
    const { env, ws } = makeTwoCatEnv();
    attachIframeFactory(env);
    const init = env.ctx.resolveNewDialogInit('cat2', { pick: 'white_model' });
    env.ctx.whiteModelDlgCtx = init.ctx;
    env.ctx.dlgCat = 'cat2';
    env.dlgName.value = '工作区切换后不写';
    env.ctx.doCreate();
    env.setCurrentWS({ id: 'ws2', name: '另一个', cats: [] });
    env.input.files = [makeFile('tiny.bbmodel', TINY_BBMODEL)];
    await env.input.onchange();
    assert.equal(ws.cats[0].cards.length, 0);
    assert.equal(ws.cats[1].cards.length, 1);
    assert.equal(env.saves(), 0);
    assert.equal(env.modalOn, true);
    assert.equal(env.dlgName.value, '工作区切换后不写');
    assert.match(env.wmStatus.textContent, /原工作区已切换/);
    assert.match(env.wmStatus.textContent, /输入已保留/);
  }
});

await test('非白模入口行为保持：文件夹内普通新建仍进文件夹；显式其它分类仍进分类根目录', () => {
  const { env, ws, f2 } = makeTwoCatEnv();
  const init = env.ctx.resolveNewDialogInit(null, {});
  assert.equal(init.pick, 'tex');
  env.ctx.dlgPick = init.pick;
  env.ctx.dlgCat = init.catId;
  env.ctx.whiteModelDlgCtx = init.ctx;
  env.dlgName.value = '普通纹理';
  env.elements.get('dlgOpen').checked = false;
  env.ctx.doCreate();
  assert.equal(f2.cards.length, 1);
  assert.equal(f2.cards[0].name, '普通纹理');
  assert.equal(ws.cats[0].cards.length, 0);
  assert.equal(ws.cats[1].cards.length, 1);
  assert.equal(env.modalOn, false);
  assert.equal(env.refreshes(), 1);

  // 显式第一类（当前文件夹在第二类）→ 第一类根目录
  const env2 = makeShellEnv({
    ws: {
      id: 'ws1', name: '创作项目',
      cats: [
        { id: 'cat1', name: '第一类', open: true, cards: [] },
        { id: 'cat2', name: '第二类', open: true, cards: [{ id: 'f2', name: '第二类文件夹', type: 'folder', cards: [] }] }
      ]
    }
  });
  env2.setFolder({ cat: env2.ws.cats[1], folder: env2.ws.cats[1].cards[0] });
  env2.ctx.dlgPick = 'tex';
  env2.ctx.dlgCat = 'cat1';
  env2.dlgName.value = '显式第一类纹理';
  env2.elements.get('dlgOpen').checked = false;
  env2.ctx.doCreate();
  assert.equal(env2.ws.cats[0].cards.length, 1);
  assert.equal(env2.ws.cats[0].cards[0].name, '显式第一类纹理');
  assert.equal(env2.ws.cats[1].cards[0].cards.length, 0, '不应写进当前文件夹');
});

/* ---------------- 测试：实体工坊注入提示 / 取消 / 失败重试 ---------------- */
function makeWorkshopEnv() {
  const toasts = [];
  const listeners = new Map();
  function makeEl(tag = 'div', id = '') {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: id || '',
      className: '',
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      children: [],
      parentElement: null,
      parentNode: null,
      listeners: Object.create(null),
      appendChild(child) {
        child.parentElement = this; child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this; child.parentNode = this;
        const i = this.children.indexOf(ref);
        if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
        if (this.id) listeners.set(this.id + ':' + type, fn);
      },
      click() { this.clicked = (this.clicked || 0) + 1; }
    };
    return el;
  }
  const app = makeEl('div');
  app.className = 'app';
  const tb = makeEl('div'); tb.className = 'tb';
  const layout = makeEl('main'); layout.className = 'layout';
  app.appendChild(tb); app.appendChild(layout);
  const btnModelImport = makeEl('button', 'btnModelImport');
  const fileModel = makeEl('input', 'fileModel');
  const byId = new Map([['btnModelImport', btnModelImport], ['fileModel', fileModel]]);
  const document = {
    body: app,
    createElement(tag) {
      const el = makeEl(tag);
      Object.defineProperty(el, 'id', {
        get() { return this._id || ''; },
        set(v) { this._id = String(v || ''); if (this._id) byId.set(this._id, el); }
      });
      return el;
    },
    querySelector(sel) {
      if (sel === '.layout') return layout;
      if (sel === '.tb') return tb;
      return null;
    },
    getElementById(id) { return byId.get(id) || null; }
  };
  const state = { model: 'original', draft: 'original', importCalls: 0, listener: null };
  const win = {
    ES: {
      setModelImportListener(fn) { state.listener = typeof fn === 'function' ? fn : null; return true; }
    },
    toast(msg) { toasts.push(String(msg)); },
    async importModelFile(file) {
      state.importCalls++;
      if (!file) return false;
      if (file.kind === 'ok') {
        state.model = 'tiny';
        state.draft = 'updated';
        win.toast('已导入白模：tiny · 1 个部件 · 16×16');
        if (state.listener) state.listener({ ok: true, fileName: 'tiny.bbmodel' });
        return true;
      }
      if (file.kind === 'cancel') {
        win.toast('白模导入失败：已取消');
        if (state.listener) state.listener({ ok: false, cancelled: true, error: '导入已取消' });
        return false;
      }
      if (file.kind === 'throw') {
        win.toast('白模导入失败：模拟异常');
        if (state.listener) state.listener({ ok: false, error: '模拟异常' });
        return false;
      }
      win.toast('白模导入失败：不是有效的 JSON（需要 .bbmodel 或 .geo.json）');
      if (state.listener) state.listener({ ok: false, error: '不是有效的 JSON（需要 .bbmodel 或 .geo.json）' });
      return false;
    }
  };
  const fr = { contentDocument: document, contentWindow: win };
  return { fr, win, document, state, app, tb, layout, btnModelImport, fileModel, toasts };
}

await test('实体工坊注入可见格式/限制提示，并在原入口给出取消/失败重试反馈', async () => {
  const env = makeWorkshopEnv();
  const wired = wireWorkshop(env);
  assert.equal(wired, true);
  const note = env.app.children.find(c => c.id === 'pwWmNote');
  assert.ok(note, '应注入提示条');
  assert.deepEqual(env.app.children.map(c => c.id || c.className), ['tb', 'pwWmNote', 'layout']);
  const head = note.children.find(c => c.className === 'pw-wm-head');
  const lines = note.children.find(c => c.className === 'pw-wm-lines');
  const status = note.children.find(c => c.id === 'pwWmStatus');
  for (const token of ['.bbmodel', '.geo.json', '建议优先 .bbmodel', '仅静态', '单图集', '24 MB', '4000', '2048×2048']) {
    assert.ok((head.textContent + ' ' + lines.textContent).includes(token), '工坊提示缺少 ' + token);
  }
  assert.equal(status.dataset.kind, 'info');
  assert.match(status.textContent, /失败或取消不会改变当前模型与草稿/);
  assert.match(status.textContent, /重试/);
  // 使用明确的 ES 结果回调，不改写 iframe 的 importModelFile / toast 全局
  const origImport = env.win.importModelFile;
  const origToast = env.win.toast;
  assert.equal(typeof env.state.listener, 'function', '应注册实体导入结果回调');
  assert.equal(env.win.importModelFile, origImport, '不得替换 importModelFile');
  assert.equal(env.win.toast, origToast, '不得代理 toast');

  // 点击按钮先看到提示（选择器前/后）；取消不改变模型
  env.btnModelImport.listeners.click.forEach(fn => fn());
  assert.match(status.textContent, /请选择 \.bbmodel \/ \.geo\.json/);
  env.fileModel.listeners.change.forEach(fn => fn());
  assert.match(status.textContent, /正在解析白模/);
  env.fileModel.listeners.cancel.forEach(fn => fn());
  assert.equal(status.dataset.kind, 'warn');
  assert.match(status.textContent, /已取消文件选择/);
  assert.match(status.textContent, /当前模型与草稿未改变/);
  assert.match(status.textContent, /重试/);
  assert.equal(env.state.model, 'original');
  assert.equal(env.state.draft, 'original');

  // 失败不改变模型/草稿，详细原因可见，可重试
  const ok1 = await env.win.importModelFile({ kind: 'bad' });
  assert.equal(ok1, false);
  assert.equal(status.dataset.kind, 'err');
  assert.match(status.textContent, /不是有效的 JSON/);
  assert.match(status.textContent, /当前模型与草稿未改变/);
  assert.match(status.textContent, /重试/);
  assert.equal(env.state.model, 'original');
  assert.equal(env.state.draft, 'original');

  // 重试成功
  const ok2 = await env.win.importModelFile({ kind: 'ok' });
  assert.equal(ok2, true);
  assert.equal(status.dataset.kind, 'ok');
  assert.match(status.textContent, /已导入白模/);
  assert.equal(env.state.model, 'tiny');
  assert.equal(env.state.importCalls, 2);

  // 再次注入不重复插入，也不重复注册/替换
  assert.equal(wireWorkshop(env), true);
  assert.equal(env.app.children.filter(c => c.id === 'pwWmNote').length, 1);
  assert.equal(env.win.importModelFile, origImport);
  await env.win.importModelFile({ kind: 'ok' });
  assert.equal(env.state.importCalls, 3, '再次注入不应叠加包装');
});

await test('实体工坊结果回调：取消/异常保留模型并提示原因；非实体编辑器不注入', async () => {
  const env = makeWorkshopEnv();
  wireWorkshop(env);
  const status = env.app.children.find(c => c.id === 'pwWmNote')
    .children.find(c => c.id === 'pwWmStatus');
  const okCancel = await env.win.importModelFile({ kind: 'cancel' });
  assert.equal(okCancel, false);
  assert.equal(env.state.model, 'original');
  assert.equal(env.state.draft, 'original');
  assert.equal(status.dataset.kind, 'warn');
  assert.match(status.textContent, /取消/);
  assert.match(status.textContent, /未改变/);

  const okErr = await env.win.importModelFile({ kind: 'throw' });
  assert.equal(okErr, false);
  assert.equal(env.state.model, 'original');
  assert.equal(env.state.draft, 'original');
  assert.equal(status.dataset.kind, 'err');
  assert.match(status.textContent, /模拟异常/);
  assert.match(status.textContent, /未改变/);
  assert.match(status.textContent, /重试/);

  const other = makeWorkshopEnv();
  assert.equal(wireWorkshop(other, 'block'), false);
  assert.equal(other.app.children.some(c => c.id === 'pwWmNote'), false);
});

await test('实体 importModelFile 保持布尔契约并通过显式回调报告导入结果', async () => {
  const constSrc = ENTITY_SCRIPT.match(/^const MAX_MODEL_FILE_BYTES = .*;$/m)[0];
  const listenerDecl = ENTITY_SCRIPT.match(/^let modelImportListener = null;$/m)[0];
  const sandbox = {
    console, MAX_MODEL_FILE_BYTES: 24 * 1024 * 1024,
    toasts: [],
    async readTextFile(file) {
      if (file.readError) throw new Error('读取文件失败');
      return file.text || '';
    },
    async importModelText(name, text) {
      if (text === 'bad') throw new Error('不是有效的 JSON（需要 .bbmodel 或 .geo.json）');
      if (text === 'false') return false;
      return true;
    },
    toast(msg) { sandbox.toasts.push(String(msg)); }
  };
  vm.createContext(sandbox);
  const src = [
    constSrc, listenerDecl,
    sliceFunction(ENTITY_SCRIPT, 'setModelImportListener'),
    sliceFunction(ENTITY_SCRIPT, 'reportModelImport'),
    sliceFunction(ENTITY_SCRIPT, 'importModelFile')
  ].join('\n');
  vm.runInContext(src, sandbox, { filename: 'entity-import-callback.js' });

  const events = [];
  assert.equal(sandbox.setModelImportListener(r => events.push(r)), true);
  assert.equal(await sandbox.importModelFile({ name: 'big.bbmodel', size: 24 * 1024 * 1024 + 1 }), false);
  assert.equal(events.at(-1).ok, false);
  assert.match(events.at(-1).error, /24 MB/);

  assert.equal(await sandbox.importModelFile({ name: 'err.bbmodel', text: '', readError: true }), false);
  assert.match(events.at(-1).error, /读取文件失败/);

  assert.equal(await sandbox.importModelFile({ name: 'bad.bbmodel', text: 'bad' }), false);
  assert.match(events.at(-1).error, /不是有效的 JSON/);

  assert.equal(await sandbox.importModelFile({ name: 'cancel.bbmodel', text: 'false' }), false);
  assert.equal(events.at(-1).cancelled, true);

  assert.equal(await sandbox.importModelFile({ name: 'tiny.bbmodel', text: '{"ok":1}' }), true);
  assert.equal(events.at(-1).ok, true);
  assert.equal(events.at(-1).fileName, 'tiny.bbmodel');
  assert.ok(sandbox.toasts.some(t => /白模导入失败/.test(t)));
});

function wireWorkshop(env, kind = 'entity') {
  const ctx = vm.createContext({
    console,
    WHITE_MODEL_HINT_TITLE: '仅支持 Blockbench .bbmodel 与 Bedrock .geo.json · 建议优先 .bbmodel',
    WHITE_MODEL_HINT_LINES: '仅静态 rest 姿态（不播放动画）· 仅单图集（1 张贴图）· 文件 ≤ 24 MB · 方块 ≤ 4000 · 贴图 ≤ 2048×2048'
  });
  const src = [
    sliceFunction(EDITORS, 'whiteModelCleanError'),
    sliceFunction(EDITORS, 'wireWhiteModelWorkshop')
  ].join('\n');
  vm.runInContext(src, ctx, { filename: 'editors-workshop-extracted.js' });
  return ctx.wireWhiteModelWorkshop(env.fr, { kind });
}

/* ---------------- 结果 ---------------- */
if (failures.length) {
  console.error('\nWHITE MODEL IMPORT FAIL (' + failures.length + ' failed, ' + passed + ' passed)');
  process.exit(1);
}
console.log('\nWHITE MODEL IMPORT PASS (' + passed + ' tests)');

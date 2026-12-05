#!/usr/bin/env node
/**
 * 首页「继续编辑 / 待处理」轻量状态测试。
 *
 * 用法：node --test tools/test_mod_workspace_home.mjs
 *
 * 全部使用内存 localStorage 和假的 workspace 记录；不打开 IndexedDB、
 * 不访问文件系统、不读取用户真实工程目录。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_SRC = path.join(ROOT, 'src/shell/mod-workspace.js');
const UI_SRC = path.join(ROOT, 'src/shell/mod-workspace-ui.js');
const UI_KEY = 'pixelWorkshop_modWorkspacesUI_v1';
const MAIN_KEY = 'pixelWorkshop_v1';

class FakeElement {
  constructor(tag){
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.className = '';
    this.dataset = {};
    this.attributes = {};
    this.hidden = false;
    this.textContent = '';
    this.innerHTML = '';
    this.isConnected = undefined;
  }
  get childNodes(){ return this.children; }
  append(...nodes){
    for(const node of nodes){
      if(node === undefined || node === null) continue;
      this.children.push(typeof node === 'object' ? node : String(node));
    }
  }
  replaceChildren(...nodes){
    this.children.length = 0;
    this.append(...nodes);
  }
  setAttribute(name, value){ this.attributes[name] = String(value); }
  getAttribute(name){ return this.attributes[name]; }
}

function fakeDocument(){
  return { createElement(tag){ return new FakeElement(tag); } };
}

function textOf(node){
  if(!node || typeof node !== 'object') return String(node || '');
  return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
}

function nodesOf(root){
  const out = [];
  const walk = node => {
    if(!node || typeof node !== 'object') return;
    out.push(node);
    (node.children || []).forEach(walk);
  };
  walk(root);
  return out;
}

class MemoryStorage {
  constructor(initial){
    this.map = new Map(Object.entries(initial || {}));
    this.failWrites = false;
    this.writes = 0;
  }
  getItem(key){ return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value){
    if(this.failWrites) throw new Error('quota exceeded');
    this.writes++;
    this.map.set(String(key), String(value));
  }
  removeItem(key){ this.map.delete(key); }
  clear(){ this.map.clear(); }
}

function fakeIndexedDB(options){
  const drafts = (options && options.drafts) || {};
  const keyOf = key => Array.isArray(key) ? key.join('\u0000') : String(key);
  return {
    open(){
      const request = {};
      setTimeout(() => {
        const database = {
          transaction(){
            return {
              objectStore(name){
                return {
                  get(key){
                    const result = {};
                    setTimeout(() => {
                      result.result = name === 'drafts' ? drafts[keyOf(key)] : undefined;
                      if(result.onsuccess) result.onsuccess();
                    }, 0);
                    return result;
                  }
                };
              }
            };
          }
        };
        request.result = database;
        if(request.onsuccess) request.onsuccess();
      }, 0);
      return request;
    }
  };
}

function loadWorkspace(storage, extra){
  const context = {
    localStorage:storage,
    document:fakeDocument(),
    setTimeout,
    clearTimeout,
    console,
    Date, Math, JSON, Object, String, Number, Boolean, Error, Map, Set, Promise,
    iconSVG(){ return '<svg></svg>'; },
    toast(message){ (context.toasts || (context.toasts = [])).push(String(message)); }
  };
  Object.assign(context, extra || {});
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  const source = fs.readFileSync(WORKSPACE_SRC, 'utf8') + '\n;globalThis.__PWModWorkspace = PWModWorkspace;';
  vm.runInContext(source, context, { filename:WORKSPACE_SRC });
  return { api:context.__PWModWorkspace, context };
}

function loadUI(){
  const window = {};
  const context = {
    window,
    location:{ search:'' },
    console,
    Date, Math, JSON, Object, String, Number, Boolean, Error, Map, Set, Promise,
    setTimeout,
    clearTimeout
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(UI_SRC, 'utf8'), context, { filename:UI_SRC });
  return window.ModWorkspaceUI;
}

function workspace(id, name){
  return { id, name, root:{ adapter:'native', id, path:'D:/sandbox/' + id, readOnly:false } };
}

function mark(path, textureId, base, pending = true){
  return { path, textureId, base, pending, appliedAt:1 };
}

function setup(api, rows){
  const t = api._stateForTests;
  t.setWorkspaces(rows || []);
  t.setRootsLoaded(true);
  return t;
}

test('轻量状态按模组保存最后路径，不写主存档', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha'), workspace('w2', 'Beta')]);
  const w1 = { workspace:{ id:'w1', name:'Alpha' } };
  const w2 = { workspace:{ id:'w2', name:'Beta' } };

  t.rememberOpened(w1, 'assets/alpha/textures/block/one.png', 'alpha:block/one');
  t.rememberOpened(w2, 'assets/beta/textures/item/two.png', 'beta:item/two');
  t.flushUiStore();

  const store = t.readUiStore();
  assert.equal(store.workspaces.w1.lastPath, 'assets/alpha/textures/block/one.png');
  assert.equal(store.workspaces.w1.lastTextureId, 'alpha:block/one');
  assert.equal(store.workspaces.w2.lastPath, 'assets/beta/textures/item/two.png');
  assert.equal(store.workspaces.w2.lastTextureId, 'beta:item/two');
  assert.equal(storage.getItem(MAIN_KEY), null, '不得写 pixelWorkshop_v1');
  assert.ok(storage.getItem(UI_KEY), '必须写独立的轻量状态键');

  const snapshot = t.homeSnapshot();
  assert.equal(snapshot.workspaceCount, 2);
  assert.equal(snapshot.continues.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.continues.map(row => row.workspaceId).sort())), ['w1', 'w2']);
  assert.equal(snapshot.continues.find(row => row.workspaceId === 'w1').path, 'assets/alpha/textures/block/one.png');
});

test('搜索词与网格 / 列表状态按模组隔离并截断', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha'), workspace('w2', 'Beta')]);

  t.patchUiEntry('w1', { query:'block glow', mode:'list' });
  t.patchUiEntry('w2', { query:'item', mode:'grid' });
  t.flushUiStore();

  const store = t.readUiStore();
  assert.equal(store.workspaces.w1.query, 'block glow');
  assert.equal(store.workspaces.w1.mode, 'list');
  assert.equal(store.workspaces.w2.query, 'item');
  assert.equal(store.workspaces.w2.mode, 'grid');

  t.patchUiEntry('w1', { query:'x'.repeat(260), mode:'unexpected' });
  t.flushUiStore();
  const reread = t.readUiStore().workspaces.w1;
  assert.equal(reread.query.length, 200);
  assert.equal(reread.mode, 'grid');
});

test('待处理数量只统计待应用草稿，冲突需要真实核对证据', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha')]);
  const pathA = 'assets/alpha/textures/block/a.png';
  const pathB = 'assets/alpha/textures/block/b.png';
  const pathC = 'assets/alpha/textures/block/c.png';
  const session = {
    workspace:{ id:'w1', name:'Alpha' },
    marks:new Map([
      [pathA, mark(pathA, 'alpha:block/a', 'fp-a')],
      [pathB, mark(pathB, 'alpha:block/b', 'fp-b', false)],
      [pathC, mark(pathC, 'alpha:block/c', 'fp-c')]
    ])
  };

  t.syncPendingFromMarks(session);
  let snapshot = t.homeSnapshot();
  assert.equal(snapshot.counts.total, 2, '已应用草稿不进入待处理');
  assert.equal(snapshot.counts.draft, 2);
  assert.equal(snapshot.counts.conflict, 0);
  assert.ok(snapshot.pending.every(row => row.checkedAt === 0), '从未核对时不能带核对时间');
  assert.ok(snapshot.pending.every(row => row.state === 'draft'), '未核对时只能显示草稿待应用');

  t.noteCheck(session, pathA, 'conflict');
  t.noteCheck(session, pathC, 'clean');
  t.flushUiStore();
  snapshot = t.homeSnapshot();
  assert.equal(snapshot.counts.conflict, 1);
  assert.equal(snapshot.counts.draft, 1);
  const conflict = snapshot.pending.find(row => row.path === pathA);
  assert.equal(conflict.state, 'conflict');
  assert.ok(conflict.checkedAt > 0);
  const clean = snapshot.pending.find(row => row.path === pathC);
  assert.equal(clean.state, 'draft');
  assert.ok(clean.checkedAt > 0, '核对过可以记录时间，但不得显示“文件未变”状态');
  assert.ok(!snapshot.pending.some(row => row.state === 'clean'));
});

test('基线变化后旧冲突证据失效，变回未核对草稿', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha')]);
  const texturePath = 'assets/alpha/textures/block/a.png';
  const session = { workspace:{ id:'w1', name:'Alpha' }, marks:new Map([
    [texturePath, mark(texturePath, 'alpha:block/a', 'fp-1')]
  ]) };

  t.syncPendingFromMarks(session);
  t.noteCheck(session, texturePath, 'conflict');
  assert.equal(t.homeSnapshot().pending[0].state, 'conflict');

  session.marks.set(texturePath, mark(texturePath, 'alpha:block/a', 'fp-2'));
  t.syncPendingFromMarks(session);
  const row = t.homeSnapshot().pending[0];
  assert.equal(row.state, 'draft', '基线变了，旧冲突不能继续声称磁盘已变化');
  assert.equal(row.checkedAt, 0);

  session.marks.set(texturePath, mark(texturePath, 'alpha:block/a', 'fp-2', false));
  t.syncPendingFromMarks(session);
  assert.equal(t.homeSnapshot().counts.total, 0, '已应用后移除待处理');
});

test('保存草稿保留同基线的冲突，rebase 或新基线会清除旧证据', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha')]);
  const texturePath = 'assets/alpha/textures/block/a.png';
  const record = { workspaceId:'w1', path:texturePath, textureId:'alpha:block/a', base:'fp-1', pending:true };
  const session = { workspace:{ id:'w1', name:'Alpha' }, marks:new Map([
    [texturePath, mark(texturePath, 'alpha:block/a', 'fp-1')]
  ]) };

  t.markDraftPending(session, record);
  t.noteCheck(session, texturePath, 'conflict');
  assert.equal(t.homeSnapshot().pending[0].state, 'conflict');

  t.markDraftPending(session, {...record, base:'fp-1'});
  assert.equal(t.homeSnapshot().pending[0].state, 'conflict', '擦除草稿图层不能声称磁盘恢复');

  t.markDraftPending(session, {...record, base:'fp-2'});
  const rebased = t.homeSnapshot().pending[0];
  assert.equal(rebased.state, 'draft');
  assert.equal(rebased.checkedAt, 0);
});

test('跨模组数量、排序与路径精确对应', () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha'), workspace('w2', 'Beta')]);
  const alphaPath = 'assets/alpha/textures/block/a.png';
  const betaPath = 'assets/beta/textures/block/b.png';

  t.patchUiEntry('w1', { lastPath:alphaPath, lastTextureId:'alpha:block/a', lastOpenedAt:100 });
  t.patchUiEntry('w2', { lastPath:betaPath, lastTextureId:'beta:block/b', lastOpenedAt:200 });
  t.syncPendingFromMarks({ workspace:{ id:'w1' }, marks:new Map([
    [alphaPath, mark(alphaPath, 'alpha:block/a', 'fp-a')]
  ]) });
  t.syncPendingFromMarks({ workspace:{ id:'w2' }, marks:new Map([
    [betaPath, mark(betaPath, 'beta:block/b', 'fp-b')]
  ]) });
  t.noteCheck({ workspace:{ id:'w2' }, marks:new Map([
    [betaPath, mark(betaPath, 'beta:block/b', 'fp-b')]
  ]) }, betaPath, 'missing');
  t.flushUiStore();

  const snapshot = t.homeSnapshot();
  assert.equal(snapshot.workspaceCount, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.continues.map(row => row.workspaceId))), ['w2', 'w1']);
  assert.equal(snapshot.continues[0].pendingCount, 1);
  assert.equal(snapshot.counts.total, 2);
  assert.equal(snapshot.counts.missing, 1);
  assert.equal(snapshot.pending[0].state, 'missing');
  assert.equal(snapshot.pending[0].path, betaPath);
  assert.equal(snapshot.pending[1].path, alphaPath);
});

test('首页 DOM 渲染继续编辑与待处理，不宣称未核对文件未变', async () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha')]);
  const pathA = 'assets/alpha/textures/block/a.png';
  const pathB = 'assets/alpha/textures/block/b.png';
  t.patchUiEntry('w1', { lastPath:pathA, lastTextureId:'alpha:block/a', lastOpenedAt:100 });
  const session = { workspace:{ id:'w1', name:'Alpha' }, marks:new Map([
    [pathA, mark(pathA, 'alpha:block/a', 'fp-a')],
    [pathB, mark(pathB, 'alpha:block/b', 'fp-b')]
  ]) };
  t.syncPendingFromMarks(session);
  t.noteCheck(session, pathA, 'conflict');

  const host = new FakeElement('div');
  host.isConnected = true;
  await api.mountHome(host);

  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 1);
  assert.equal(host.children[0].className, 'mod-home');
  const text = textOf(host);
  assert.match(text, /模组工作区/);
  assert.match(text, /已关联 1 个/);
  assert.match(text, /Alpha/);
  assert.match(text, /继续编辑/);
  assert.match(text, /待处理 2/);
  assert.match(text, /磁盘已变化/);
  assert.match(text, /草稿待应用/);
  assert.match(text, /未核对磁盘/);
  assert.match(text, /上次核对/);
  assert.ok(!text.includes('文件未变'));

  const rows = nodesOf(host).filter(node => /(?:^| )mh-row(?: |$)/.test(node.className || ''));
  assert.equal(rows.length, 3, '一条继续编辑 + 两条待处理');
  const buttons = nodesOf(host).filter(node => /(?:^| )mh-btn(?: |$)/.test(node.className || ''));
  assert.ok(buttons.some(node => node.textContent === '继续编辑' && node.dataset.mhAct === 'resume'));
  assert.ok(buttons.some(node => node.textContent === '续编' && node.dataset.mhAct === 'resume'));
  assert.ok(buttons.filter(node => node.textContent === '对比' && node.dataset.mhAct === 'open').length >= 3);
  assert.ok(rows.every(row => row.dataset.mhPath && row.dataset.mhWs === 'w1'));
  assert.ok(rows.some(row => row.dataset.mhPath === pathA));
  assert.ok(rows.some(row => row.dataset.mhPath === pathB));
});

test('没有关联模组时首页挂载点保持隐藏', async () => {
  const storage = new MemoryStorage();
  const { api } = loadWorkspace(storage);
  setup(api, []);
  const host = new FakeElement('div');
  host.isConnected = true;
  await api.mountHome(host);
  assert.equal(host.hidden, true);
  assert.equal(host.children.length, 0);
});

test('缺失路径只报告缺失，不打开同工作区的其他纹理', async () => {
  const storage = new MemoryStorage();
  const missingPath = 'assets/alpha/textures/block/missing.png';
  const existingPath = 'assets/alpha/textures/block/ok.png';
  const tabs = [];
  const reads = [];
  const { api } = loadWorkspace(storage, {
    indexedDB:fakeIndexedDB(),
    ModWorkspaceFS:{
      async read(root, path){
        reads.push(path);
        if(path === missingPath){
          const error = new Error('纹理路径不存在');
          error.code = 'missing';
          throw error;
        }
        return { png:'AAAA', mcmeta:null, fingerprint:'fp-ok' };
      },
      async checkPermission(){ return true; }
    },
    S:{ tabs, active:null },
    activeTab(){ return null; },
    newTab(kind, title, payload){
      const tab = { id:tabs.length + 1, kind, title, payload };
      tabs.push(tab);
      return tab;
    },
    async shellImageSize(){ return { w:16, h:16 }; },
    textureFrameSize(){ return { w:16, h:16, frames:1 }; },
    parseTextureMcmeta(value){
      if(typeof value === 'string'){
        try{ value = JSON.parse(value.replace(/^\uFEFF/, '')); }catch(_){ return null; }
      }
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    }
  });
  const session = {
    workspace:{ id:'w1', name:'Alpha' },
    root:{ adapter:'native', id:'w1', path:'D:/sandbox/w1', readOnly:false },
    entries:new Map([[existingPath, { id:'alpha:block/ok', path:existingPath }]]),
    marks:new Map()
  };

  await assert.rejects(
    () => api._stateForTests.openTexture(session, missingPath, 'alpha:block/missing'),
    /不存在/
  );
  assert.deepEqual(reads, [missingPath], '只尝试用户点击的那条相对路径');
  assert.equal(tabs.length, 0, '缺失时不得打开任何其他纹理');

  await api._stateForTests.openTexture(session, existingPath, 'alpha:block/ok');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].payload.modWorkspace.path, existingPath);
  assert.equal(tabs[0].payload.modWorkspace.textureId, 'alpha:block/ok');
  assert.equal(api._stateForTests.readUiStore().workspaces.w1.lastPath, existingPath);
});

test('重开后点击续编：无权限仍按原路径打开已保存草稿，不读磁盘', async () => {
  const storage = new MemoryStorage();
  const texturePath = 'assets/alpha/textures/block/a.png';
  const { api:first } = loadWorkspace(storage);
  const firstState = first._stateForTests;
  firstState.rememberOpened(
    { workspace:{ id:'w1', name:'Alpha' } },
    texturePath,
    'alpha:block/a'
  );
  firstState.flushUiStore();

  const tabs = [];
  const reads = [];
  const draft = {
    workspaceId:'w1',
    path:texturePath,
    textureId:'alpha:block/a',
    base:'fp-old',
    sourceMeta:null,
    mcmeta:null,
    pending:true,
    revision:'r1',
    card:{ name:'a', full:'data:image/png;base64,AAAA', texSize:{ w:16, h:16, frames:1 } }
  };
  const workspaceRecord = workspace('w1', 'Alpha');
  workspaceRecord.root = { adapter:'browser', readOnly:true, mode:'read' };
  const { api } = loadWorkspace(storage, {
    indexedDB:fakeIndexedDB({ drafts:{ [['w1', texturePath].join('\u0000')]:draft } }),
    ModWorkspaceFS:{
      async read(root, path){ reads.push(path); throw Object.assign(new Error('未授权'), { code:'permission' }); },
      async checkPermission(){ return false; }
    },
    S:{ tabs, active:null },
    activeTab(){ return null; },
    newTab(kind, title, payload){
      const tab = { id:tabs.length + 1, kind, title, payload };
      tabs.push(tab);
      return tab;
    },
    async shellImageSize(){ return { w:16, h:16 }; },
    textureFrameSize(){ return { w:16, h:16, frames:1 }; },
    parseTextureMcmeta(){ return null; }
  });
  api._stateForTests.setWorkspaces([workspaceRecord]);
  api._stateForTests.setRootsLoaded(true);

  const opened = await api.resumeLast('w1');
  assert.equal(opened, true);
  assert.deepEqual(reads, [], '有本地草稿时续编不应读取磁盘');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].payload.modWorkspace.workspaceId, 'w1');
  assert.equal(tabs[0].payload.modWorkspace.path, texturePath);
  assert.equal(tabs[0].payload.modWorkspace.textureId, 'alpha:block/a');
  assert.equal(tabs[0].payload.modWorkspace.base, 'fp-old');
});

test('重开后真实指纹比较才产生磁盘冲突，否则保持普通草稿', async () => {
  const storage = new MemoryStorage();
  const pathConflict = 'assets/alpha/textures/block/conflict.png';
  const pathClean = 'assets/alpha/textures/block/clean.png';
  const draft = (path, textureId, base) => ({
    workspaceId:'w1', path, textureId, base, sourceMeta:null, mcmeta:null,
    pending:true, revision:'r-' + textureId,
    card:{ name:path.split('/').pop(), full:'data:image/png;base64,AAAA', texSize:{ w:16, h:16, frames:1 } }
  });
  const { api } = loadWorkspace(storage, {
    indexedDB:fakeIndexedDB({ drafts:{
      [['w1', pathConflict].join('\u0000')]:draft(pathConflict, 'alpha:block/conflict', 'fp-old'),
      [['w1', pathClean].join('\u0000')]:draft(pathClean, 'alpha:block/clean', 'fp-same')
    } }),
    ModWorkspaceFS:{
      async read(root, path){
        return { png:'AAAA', mcmeta:null,
          fingerprint:path === pathConflict ? 'fp-new' : 'fp-same' };
      },
      async checkPermission(){ return true; }
    },
    S:{ tabs:[], active:null },
    activeTab(){ return null; },
    newTab(){ throw new Error('select 测试不应打开新标签'); },
    async shellImageSize(){ return { w:16, h:16 }; },
    textureFrameSize(){ return { w:16, h:16, frames:1 }; },
    parseTextureMcmeta(){ return null; }
  });
  const t = api._stateForTests;
  const session = {
    workspace:{ id:'w1', name:'Alpha' },
    root:{ adapter:'native', id:'w1', path:'D:/sandbox/w1', readOnly:false },
    entries:new Map([
      [pathConflict, { id:'alpha:block/conflict', path:pathConflict }],
      [pathClean, { id:'alpha:block/clean', path:pathClean }]
    ]),
    marks:new Map([
      [pathConflict, mark(pathConflict, 'alpha:block/conflict', 'fp-old')],
      [pathClean, mark(pathClean, 'alpha:block/clean', 'fp-same')]
    ]),
    checks:new Map(), loaded:true, needsReconnect:false, selection:0,
    selectedPath:null, detail:null
  };
  t.syncPendingFromMarks(session);
  assert.equal(t.homeSnapshot().counts.conflict, 0, '未比较前不能预设磁盘冲突');

  await t.select(session, pathConflict);
  assert.equal(session.checks.get(pathConflict), 'conflict');
  assert.equal(session.detail.status, 'conflict');
  assert.ok(session.detail.draft);
  assert.equal(t.homeSnapshot().pending.find(row => row.path === pathConflict).state, 'conflict');

  await t.select(session, pathClean);
  assert.equal(session.checks.has(pathClean), false);
  assert.equal(session.detail.status, 'draft');
  const cleanRow = t.homeSnapshot().pending.find(row => row.path === pathClean);
  assert.equal(cleanRow.state, 'draft');
  assert.ok(cleanRow.checkedAt > 0, '真实读取后记录核对时间，但不标记为冲突');
});

test('未检测到访问方式时选择资源根先说明并重新探测，不跨 await 调起 picker', async () => {
  const storage = new MemoryStorage();
  let detectCalls = 0;
  let pickCalls = 0;
  const { api, context } = loadWorkspace(storage, {
    ModWorkspaceFS:{
      async detect(options){
        detectCalls++;
        assert.equal(options && options.fresh, true);
        return 'browser';
      },
      async pick(){ pickCalls++; return null; }
    },
    S:{ tabs:[], active:null },
    activeTab(){ return null; },
    $(){ return null; }
  });
  const session = { workspace:{ id:'w1', name:'Alpha' }, root:null,
    error:'', notice:'', busy:false, loading:false };

  await api._stateForTests.pick(session);
  assert.equal(pickCalls, 0, '探测未完成前不能调用目录选择器');
  assert.match(session.error, /重新检测|没有检测到/);
  assert.ok(context.toasts.some(text => text.includes('重新检测')));

  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(detectCalls, 1);
  assert.equal(api._stateForTests.getMode(), 'browser');
  assert.match(session.notice, /再点一次/);

  await api._stateForTests.pick(session);
  assert.equal(pickCalls, 1, '用户再次点击后才调用目录选择器');
});

test('损坏存储、异常写入与缺失模组都能安全回退', async () => {
  const storage = new MemoryStorage({ [UI_KEY]: '{ not json' });
  const { api, context } = loadWorkspace(storage);
  const t = api._stateForTests;
  assert.deepEqual(JSON.parse(JSON.stringify(t.readUiStore())), { v:1, workspaces:{} });

  t.patchUiEntry('w1', { name:'Alpha' });
  t.rememberOpened({ workspace:{ id:'w1', name:'Alpha' } }, 'assets/a/textures/x.png', 'a:x');
  t.flushUiStore();
  assert.ok(storage.getItem(UI_KEY).startsWith('{'));

  storage.failWrites = true;
  assert.doesNotThrow(() => t.rememberOpened({ workspace:{ id:'w2', name:'Beta' } }, 'assets/b/textures/y.png', 'b:y'));
  assert.doesNotThrow(() => t.flushUiStore());

  t.setWorkspaces([]);
  t.setRootsLoaded(true);
  const opened = await api.openAt('missing-workspace', 'assets/a/textures/x.png', 'a:x');
  assert.equal(opened, false);
  assert.ok(context.toasts.some(text => text.includes('不存在')));
  const resumed = await api.resumeLast('missing-workspace', 'assets/a/textures/x.png', 'a:x');
  assert.equal(resumed, false);
});

test('异常 spec 不会进入待处理视图', () => {
  const storage = new MemoryStorage({ [UI_KEY]: JSON.stringify({ workspaces:{
    '': { lastPath:'assets/x.png' },
    w1: {
      name:123,
      lastPath:{ bad:true },
      query:['blocks'],
      mode:'huge',
      pending:{
        'assets/a.png': { state:'clean', checkedAt:'never', textureId:7 },
        '': { state:'conflict' },
        'assets/b.png': null
      }
    }
  } }) });
  const { api } = loadWorkspace(storage);
  const t = setup(api, [workspace('w1', 'Alpha')]);
  const store = t.readUiStore();
  assert.equal(store.workspaces[''], undefined);
  assert.equal(store.workspaces.w1.name, '');
  assert.equal(store.workspaces.w1.lastPath, '');
  assert.equal(store.workspaces.w1.query, '');
  assert.equal(store.workspaces.w1.mode, 'grid');
  assert.equal(Object.keys(store.workspaces.w1.pending).length, 1);
  const row = store.workspaces.w1.pending['assets/a.png'];
  assert.equal(row.state, 'draft');
  assert.equal(row.checkedAt, 0);
  assert.equal(t.homeSnapshot().counts.total, 1);
});

test('UI 轻量状态归一化自检', () => {
  const api = loadUI();
  assert.ok(api && typeof api.create === 'function');
  const report = api.selfTest();
  assert.equal(report.ok, true, JSON.stringify(report.results));
});

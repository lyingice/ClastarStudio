import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const assetsSrc = readFileSync(new URL('src/shell/assets.js', root), 'utf8');
const librarySrc = readFileSync(new URL('src/shell/library.js', root), 'utf8');
const assetsCss = readFileSync(new URL('styles/assets.css', root), 'utf8');

const extract = (src, name, indent = '') => {
  const fn = src.match(new RegExp(`^${indent}(?:async )?function ${name}\\([^\\n]*\\{[\\s\\S]*?^${indent}\\}`, 'm'))?.[0];
  assert.ok(fn, '找不到函数 ' + name);
  return fn;
};
const json = value => JSON.parse(JSON.stringify(value));

function setupCopy({cats, selectValue = 'catB', saveOk = true, promptValue = null, workspaceMode = 'project'} = {}){
  const projectCats = cats || [
    {id:'catA', name:'分类A', open:true, cards:[]},
    {id:'catB', name:'分类B', open:true, cards:[]}
  ];
  const ws = {id:'ws1', name:'项目', cats:projectCats};
  const assetsLib = {id:'assets', name:'素材库', assetLibrary:true, cats:[]};
  const notices = [], state = {copyCat:'', copyWs:''};
  let catSeq = 0;
  const sel = {value:selectValue, options:projectCats.map(c => ({value:c.id}))};
  const page = {querySelector:query => query === '#asCopyCat' ? sel : null};
  const sandbox = {
    WS:[ws, assetsLib], state, page, JSON,
    currentWS:() => workspaceMode === 'assets' ? assetsLib : workspaceMode === 'none' ? null : ws,
    assetById:() => ({
      id:'asset1', name:'素材', meta:'16×16', thumb:'thumb', full:'full',
      ref:{namespace:'minecraft', path:'a.png', category:'block', width:16, height:16, favorite:false}
    }),
    toast:message => notices.push(message),
    uidWs:() => 'newcat' + (++catSeq),
    saveData:() => saveOk,
    refreshList:() => {},
    renderStatus:() => {},
    isTextureAnimation:() => false,
    prompt:() => promptValue
  };
  vm.createContext(sandbox);
  vm.runInContext(extract(assetsSrc, 'copyToProject', '  '), sandbox);
  return {sandbox, ws, assetsLib, notices, state, sel,
    run: () => vm.runInContext('copyToProject("asset1")', sandbox)};
}

test('素材库复制到工作区使用详情里选中的大分类并提示目标路径', async () => {
  const {run, ws, notices, state, sel} = setupCopy({selectValue:'catB'});
  await run();
  assert.equal(ws.cats[0].cards.length, 0);
  assert.equal(ws.cats[1].cards.length, 1);
  assert.equal(ws.cats[1].cards[0].name, '素材');
  assert.equal(state.copyCat, 'catB');
  assert.equal(state.copyWs, 'ws1');
  assert.equal(sel.value, 'catB');
  assert.equal(notices.at(-1), '已复制到工作区：项目 → 分类B');
});

test('选择新建大分类时提示输入，创建分类并写入；同名复用；取消中止', async () => {
  const created = setupCopy({selectValue:'__new', promptValue:'新分类'});
  await created.run();
  assert.equal(created.ws.cats.length, 3);
  const added = created.ws.cats.find(c => c.name === '新分类');
  assert.ok(added);
  assert.equal(added.open, true);
  assert.equal(added.cards.length, 1);
  assert.equal(created.notices.at(-1), '已复制到工作区：项目 → 新分类');

  const reused = setupCopy({selectValue:'__new', promptValue:'分类B'});
  await reused.run();
  assert.equal(reused.ws.cats.length, 2);
  assert.equal(reused.ws.cats[1].cards.length, 1);
  assert.equal(reused.notices.at(-1), '已复制到工作区：项目 → 分类B');

  const canceled = setupCopy({selectValue:'__new', promptValue:null});
  await canceled.run();
  assert.equal(canceled.ws.cats.length, 2);
  assert.equal(canceled.ws.cats.reduce((n, c) => n + c.cards.length, 0), 0);
  assert.equal(canceled.notices.length, 0);
});

test('空分类工作区复制时允许新建；保存失败回滚新建的分类和卡片', async () => {
  const empty = setupCopy({cats:[], selectValue:'__new', promptValue:'首个分类'});
  await empty.run();
  assert.equal(empty.ws.cats.length, 1);
  assert.equal(empty.ws.cats[0].name, '首个分类');
  assert.equal(empty.ws.cats[0].cards.length, 1);

  const failed = setupCopy({selectValue:'__new', promptValue:'临时分类', saveOk:false});
  await failed.run();
  assert.equal(failed.ws.cats.length, 2);
  assert.ok(!failed.ws.cats.some(c => c.name === '临时分类'));
  assert.equal(failed.ws.cats.reduce((n, c) => n + c.cards.length, 0), 0);
  assert.ok(failed.notices.at(-1).includes('未能保存'));

  const failedExisting = setupCopy({selectValue:'catB', saveOk:false});
  await failedExisting.run();
  assert.equal(failedExisting.ws.cats.length, 2);
  assert.equal(failedExisting.ws.cats[1].cards.length, 0, '失败时不能删除原有分类');
});

test('素材库/无项目工作区时拒绝复制', async () => {
  const assets = setupCopy({workspaceMode:'assets'});
  await assets.run();
  assert.equal(assets.notices.at(-1), '请先新建或切换到项目工作区');
  assert.equal(assets.assetsLib.cats.length, 0);

  const none = setupCopy({workspaceMode:'none'});
  await none.run();
  assert.equal(none.notices.at(-1), '请先新建或切换到项目工作区');
});

test('素材库详情面板与样式包含目标分类选择和状态重置', () => {
  assert.match(assetsSrc, /id="asCopyCat"/);
  assert.match(assetsSrc, /＋ 新建大分类…/);
  assert.match(assetsSrc, /copyTargetSelectHTML\(\)/);
  assert.match(assetsSrc, /e\.target\.id !== 'asCopyCat'/);
  assert.match(assetsSrc, /state\.copyWs !== ws\.id/);
  assert.match(assetsSrc, /disabled title="\$\{esc\(hint\)\}"/);
  assert.match(assetsCss, /\.as-copy-row\{/);
  assert.match(assetsCss, /\.as-copy-select\{/);
  assert.match(assetsCss, /\.li-cat-row\{/);
  assert.match(assetsCss, /\.li-cat-select\{/);
});

test('加载图像弹窗包含 shLiCat、分类默认值与 __new，并传递 categoryId', () => {
  const modal = extract(librarySrc, 'openShellLoadImageModal');
  assert.match(modal, /id="shLiCat"/);
  assert.match(modal, /存放到大分类/);
  assert.match(modal, /默认（自动创建）/);
  assert.match(modal, /value="__new"/);
  assert.match(modal, /S\.folder && S\.folder\.catId/);
  assert.ok((modal.match(/categoryId: target\.catId/g) || []).length >= 2, '增添/编辑都要传 categoryId');
  assert.match(librarySrc, /function shellLoadPickCategory\(/);
});

test('openShellLoadImageModal 分类选择支持新建/复用/取消/拒绝素材库', () => {
  let promptValue = '新类别';
  let ws = {id:'ws1', name:'项目', cats:[{id:'catA', name:'分类A', cards:[]}]};
  const notices = [];
  const select = {value:'catA'};
  const sandbox = {
    currentWS:() => ws,
    $:selector => selector === '#shLiCat' ? select : null,
    toast:message => notices.push(message),
    uidWs:() => 'catNew',
    prompt:() => promptValue
  };
  vm.createContext(sandbox);
  vm.runInContext(extract(librarySrc, 'shellLoadPickCategory'), sandbox);
  const pick = code => vm.runInContext(code, sandbox);

  assert.deepEqual(json(pick('shellLoadPickCategory()')), {catId:'catA', catName:'分类A'});

  select.value = '__new';
  const created = json(pick('shellLoadPickCategory()'));
  assert.deepEqual(created, {catId:'catNew', catName:'新类别'});
  assert.equal(ws.cats.length, 2);
  assert.equal(ws.cats[1].cards.length, 0);
  assert.equal(ws.cats[1].open, true);

  promptValue = '新类别';
  assert.deepEqual(json(pick('shellLoadPickCategory()')), {catId:'catNew', catName:'新类别'});
  assert.equal(ws.cats.length, 2, '同名分类复用');

  promptValue = null;
  assert.equal(pick('shellLoadPickCategory()'), null, '取消不关闭弹窗');

  ws = {id:'assets', assetLibrary:true, cats:[]};
  assert.equal(pick('shellLoadPickCategory()'), null);
  assert.equal(notices.at(-1), '请先新建或切换到项目工作区');
});

test('createCardFromImageElement 按 opts.categoryId 写入指定分类', () => {
  const ws = {id:'ws1', name:'项目', cats:[
    {id:'catA', name:'分类A', cards:[]},
    {id:'catB', name:'分类B', cards:[]}
  ]};
  const saved = [];
  const sandbox = {
    S:{wsId:'ws1', folder:null, query:'', sel:null},
    WS:[ws],
    currentWS:() => ws,
    buildCardFromImageElement:() => ({id:'card1', name:'a', meta:''}),
    uidWs:() => 'newcat',
    saveData:() => { saved.push(json(ws)); return true; },
    refreshList:() => {},
    renderWorkspaces:() => {},
    toast:() => {},
    $:() => null
  };
  vm.createContext(sandbox);
  vm.runInContext(extract(librarySrc, 'createCardFromImageElement'), sandbox);
  const card = vm.runInContext('createCardFromImageElement("a.png", {}, {categoryId:"catB"})', sandbox);
  assert.equal(card.id, 'card1');
  assert.equal(ws.cats[0].cards.length, 0);
  assert.equal(ws.cats[1].cards.length, 1);
  assert.equal(ws.cats[1].cards[0].id, 'card1');
  assert.equal(saved.length, 1);
});

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const source = file => readFileSync(new URL('../src/shell/' + file + '.js', import.meta.url), 'utf8');
const core = source('core'), library = source('library'), editors = source('editors'), plugins = source('plugins');
const extract = (src, name, indent = '') => {
  const fn = src.match(new RegExp(`^${indent}(?:async )?function ${name}\\([^\\n]*\\{[\\s\\S]*?^${indent}\\}`, 'm'))?.[0];
  assert.ok(fn, '找不到函数 ' + name);
  return fn;
};
const json = value => JSON.parse(JSON.stringify(value));
const imageUrl = 'data:image/png;base64,AA==';
const originalMeta = {
  animation:{width:16, height:8, frametime:4, frames:[{index:3, time:5}, 0, 3], interpolate:true, extra:'keep'},
  texture:{blur:false}, extra:{custom:1}
};

function setup(w = 32, h = 16){
  const S = {tabs:[], active:null}, saved = [], sourceCards = [{id:'original', name:'原图', full:imageUrl, mcmeta:structuredClone(originalMeta)}];
  const ws = {id:'project', cats:[{id:'cat', cards:[]}]};
  const assets = {id:'assets', assetLibrary:true, cats:[{id:'assetCat', cards:sourceCards}]};
  const notices = [];
  let nextId = 0, workspace = ws, folder = null, allowSave = true, closeConfirm;
  const sandbox = {
    S, WS:[ws, assets], structuredClone,
    Image:class { async decode(){ this.naturalWidth = w; this.naturalHeight = h; } },
    location:new URL('https://local.test/'), URL,
    fetch(){ assert.fail('内嵌素材不应该触发网络请求'); },
    makeThumbInfo:() => ({url:imageUrl, w:16, h:16}),
    newTab(kind, title, payload){
      const tab = {id:++nextId, kind, title, payload};
      S.tabs.push(tab); S.active = tab.id;
      return tab;
    },
    activeTab:() => S.tabs.find(t => t.id === S.active),
    currentWS:() => workspace, currentFolder:() => folder,
    uidWs:() => 'w' + (++nextId),
    saveData(){ if(allowSave) saved.push(json([ws, assets])); return allowSave; },
    isTextureEditor:kind => ['tex','ctex','anim'].includes(kind),
    flushPaintTab:() => false,
    touchRecent(){}, renderWorkspaces(){}, renderTabs(){}, renderContent(){}, renderStatus(){},
    $:() => null, document:{querySelector:() => null},
    toast:message => notices.push(message),
    confirmDialog(_title, _message, _label, confirm){ closeConfirm = confirm; }
  };
  vm.createContext(sandbox);
  const api = vm.runInContext([
    ...['parseTextureMcmeta','cardTextureMcmeta','textureFrameSize','cardTextureFrameSize','texturePreviewLabel','normCard','closeTab']
      .map(name => extract(core, name)),
    ...['textureTabKind','temporaryImageData','openTemporaryCard','checkTemporaryTextureSize','readTemporaryTexture','openTemporaryTexture']
      .map(name => extract(library, name)),
    ...['findCardAnywhere','clearDirty','isModelEditorTab','flushEditorAutoSave','saveEditorTab','saveTemporaryCard','textureEditorOutput','saveTextureEditor']
      .map(name => extract(editors, name)),
    ...['need','temporaryBlockCard','editTemporary'].map(name => extract(plugins, name, '  ')),
    '({openTemporaryTexture, openTemporaryCard, closeTab, saveEditorTab, isModelEditorTab, temporaryBlockCard, editTemporary})'
  ].join('\n'), sandbox);
  return {api, S, ws, assets, sourceCards, saved, notices, sandbox,
    setWorkspace:value => { workspace = value; }, setFolder:value => { folder = value; },
    failStorage:() => { allowSave = false; }, restoreStorage:() => { allowSave = true; },
    discardConfirmed:() => closeConfirm()};
}

function attachTextureEditor(tab, animation){
  let markSaved = 0;
  const size = tab.payload.texSize;
  const doc = {querySelectorAll:() => []};
  const mcmeta = {animation};
  tab._textureReady = true;
  tab._copyCanvasMeta = structuredClone(mcmeta);
  tab._frame = {contentDocument:doc, contentWindow:{
    CT:{getSize:() => size, snapshot:() => ({columns:2, mcmeta}), markSaved:() => {markSaved++;}},
    buildStripCanvas({columns}){
      assert.equal(columns, 2, '保存副本维持原来的图集列数');
      return {width:size.w * columns, height:size.h * (size.frames / columns), toDataURL:() => imageUrl};
    },
    buildMcmeta:() => mcmeta
  }};
  return () => markSaved;
}

test('从原图打开临时动画，独立 ID、原始图集布局和元数据，丢弃不入库', async () => {
  const {api, S, ws, saved, sourceCards, discardConfirmed} = setup();
  const original = sourceCards[0];
  const tab = await api.openTemporaryTexture({name:original.name, url:original.full, mcmeta:original.mcmeta});
  assert.equal(tab.kind, 'anim');
  assert.equal(tab.payload._temp, true);
  assert.notEqual(tab.payload.id, original.id);
  assert.equal(tab.payload.full, original.full);
  assert.deepEqual(json(tab.payload.texSize), {w:16,h:8,frames:4});
  assert.deepEqual(json(tab.payload.mcmeta), originalMeta);
  tab.payload.mcmeta.animation.frametime = 7;
  tab._dirty = true;
  api.closeTab(tab.id);
  assert.ok(S.tabs.includes(tab), '丢弃前需要确认');
  discardConfirmed();
  assert.equal(S.tabs.length, 0);
  assert.equal(saved.length, 0);
  assert.equal(ws.cats[0].cards.length, 0);
  assert.deepEqual(original.mcmeta, originalMeta);
});

test('原图不自动按缩略图打开，超出画布能力时不截断', async () => {
  const large = setup(2049, 16);
  await assert.rejects(large.api.openTemporaryTexture({url:imageUrl, anim:false}), /画布不支持/);
  const many = setup(16, 1040);
  await assert.rejects(many.api.openTemporaryTexture({url:imageUrl, anim:true}), /最多 64 帧/);
  await assert.rejects(many.api.openTemporaryTexture({url:null}), /没有可用的原图/);
  const ordinary = setup(32, 64);
  const tab = await ordinary.api.openTemporaryTexture({url:imageUrl, anim:false});
  assert.deepEqual(json(tab.payload.texSize), {w:32,h:64,frames:1});
  assert.equal(large.S.tabs.length + many.S.tabs.length, 0);
  assert.equal(await ordinary.api.openTemporaryTexture({url:imageUrl, stillCurrent:() => false}), null);
  assert.equal(ordinary.S.tabs.length, 1);
});

test('拒绝写进素材库，保存失败回滚分类，手动保存才创建独立新卡片', async () => {
  const {api, ws, assets, saved, sourceCards, setWorkspace, failStorage, restoreStorage} = setup();
  const tab = await api.openTemporaryTexture({name:'动画', url:imageUrl, mcmeta:originalMeta});
  const markCount = attachTextureEditor(tab, originalMeta.animation);
  tab._dirty = true;
  const temp = tab.payload;
  assert.equal(api.saveEditorTab(tab, {silent:true}), false);
  assert.equal(saved.length, 0);
  setWorkspace(assets);
  assert.equal(api.saveEditorTab(tab), false);
  assert.equal(assets.cats[0].cards.length, 1);
  setWorkspace(ws); ws.cats.length = 0; failStorage();
  assert.equal(api.saveEditorTab(tab), false);
  assert.equal(ws.cats.length, 0);
  assert.equal(tab.payload, temp);
  assert.equal(tab._dirty, true);
  assert.equal(markCount(), 0);
  restoreStorage();
  assert.equal(api.saveEditorTab(tab), true);
  assert.equal(saved.length, 1);
  assert.equal(ws.cats[0].cards.length, 1);
  const card = ws.cats[0].cards[0];
  assert.equal(tab.payload, card);
  assert.equal(card._temp, undefined);
  assert.deepEqual(json(card.mcmeta), originalMeta);
  assert.deepEqual(sourceCards[0].mcmeta, originalMeta);
  assert.equal(markCount(), 1);
  assert.equal(api.saveEditorTab(tab), true);
  assert.equal(ws.cats[0].cards.length, 1);
});

test('临时 3D 方块绕过自动保存，手动保存将副本放进当前文件夹', () => {
  const {api, S, ws, saved, setFolder} = setup();
  const raw = {name:'临时方块', block:{model:'cube_all', textures:{all:imageUrl}, mcmeta:{all:{frametime:4}}}};
  const tab = api.openTemporaryCard('block', api.temporaryBlockCard(raw));
  const snapshot = {block:{model:'cube_all', textures:{all:imageUrl}, mcmeta:{all:{frametime:7}}}, thumb:imageUrl, meta:'1 材质'};
  tab._frame = {contentWindow:{BS:{snapshot:() => snapshot}}};
  tab._tempBlockReady = true; tab._dirty = true;
  assert.equal(api.isModelEditorTab(tab), false);
  assert.equal(api.saveEditorTab(tab, {silent:true}), false);
  assert.equal(saved.length, 0);
  api.closeTab(tab.id);
  assert.equal(S.tabs.length, 1);
  const folder = {cards:[]};
  setFolder({cat:ws.cats[0], folder});
  assert.equal(api.saveEditorTab(tab), true);
  assert.equal(api.isModelEditorTab(tab), true);
  assert.equal(folder.cards.length, 1);
  assert.equal(raw.block.mcmeta.all.frametime, 4);
  assert.equal(folder.cards[0].block.mcmeta.all.frametime, 7);
  snapshot.block.mcmeta.all.frametime = 9;
  assert.equal(folder.cards[0].block.mcmeta.all.frametime, 7);
});

test('扩展接口只接受当前扩展的独立内嵌素材，不继承工程卡身份', async () => {
  const {api, sandbox, S, saved} = setup();
  const plugin = {manifest:{permissions:['library.read']}, enabled:true};
  const caller = sandbox.newTab('plugin', '素材扩展', {pluginId:'test'});
  caller._pluginFrame = {isConnected:true};
  sandbox.pluginOf = () => plugin;
  await assert.rejects(api.editTemporary(caller, plugin, {data:'https://local.test/example.png'}), /内嵌图片/);
  const raw = {name:'一块方块', id:'original', create:{}, ref:{path:'source'}, block:{model:'custom', textures:{material:imageUrl}, custom:{elements:[{
    from:[0,0,0], to:[16,16,16], faces:{north:{texture:'#material', uv:[0,0,16,16], rotation:90}}
  }]}}};
  assert.equal(await api.editTemporary(caller, plugin, {card:raw}), true);
  const copy = S.tabs.at(-1).payload;
  assert.notEqual(copy.id, raw.id);
  assert.equal(copy.create, undefined);
  assert.equal(copy.ref, undefined);
  assert.equal(copy.block.custom.elements[0].faces.north.rotation, 90);
  assert.equal(saved.length, 0);
  await assert.rejects(api.editTemporary(caller, plugin, {data:imageUrl}), /当前素材扩展/);
  S.active = caller.id;
  plugin.manifest.permissions = [];
  await assert.rejects(api.editTemporary(caller, plugin, {data:imageUrl}), /library\.read/);
});

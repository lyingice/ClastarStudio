#!/usr/bin/env node
/**
 * 模型库 Blockbench 桥接定向测试（无 Blockbench / 无网络）
 * 用法：node tools/test_models_bridge.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_SRC = fs.readFileSync(path.join(ROOT, 'integrations/blockbench/clastar-bridge.js'), 'utf8');
const MODELS_SRC = fs.readFileSync(path.join(ROOT, 'src/shell/models.js'), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn){
  try{
    await fn();
    passed++;
    console.log('ok - ' + name);
  }catch(err){
    failures.push(name);
    console.error('not ok - ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}
function loadBridge(){
  let src = PLUGIN_SRC.replace('  function addActions(){',
    '  globalThis.__clastarBridgeTest = {\n' +
    '    onMessage, loadProject, syncToClastar, getSession:()=>session,\n' +
    '    capabilities:CAPABILITIES, bindings:projectBindings\n' +
    '  };\n' +
    '  function addActions(){');
  assert(src.includes('__clastarBridgeTest'), 'plugin test hook injected');
  const messages = [];
  const quick = [];
  const fakeWin = { postMessage(msg){ messages.push(msg); } };
  const context = {
    console,
    window: { addEventListener(){}, removeEventListener(){} },
    location: { origin:'http://localhost:8080' },
    localStorage: { getItem(){ return null; }, setItem(){} },
    Blockbench: {
      showQuickMessage(msg){ quick.push(msg); },
      showMessageBox(){}
    },
    Dialog: class { show(){} hide(){} },
    Action: class { constructor(){} delete(){} },
    MenuBar: { addAction(){} },
    Plugin: { register(){} },
    Codecs: {
      project: {
        load(project){
          context.Project = {
            name: project && project.name ? project.name : 'Project',
            saved:false, thumbnail:null,
            updateThumbnail(){}
          };
          return context.Project;
        },
        compile(project){ return { name:project && project.name || 'compiled', meta:{} }; }
      }
    },
    Project: { name:'initial', saved:true, updateThumbnail(){} },
    setTimeout, clearTimeout
  };
  context.globalThis = context;
  vm.runInNewContext(src, context, { filename:'clastar-bridge.js' });
  return { bridge:context.__clastarBridgeTest, context, messages, quick, fakeWin };
}
function hello(t, nonce){
  t.bridge.onMessage({
    data:{ __clastar:1, type:'clastar:hello', nonce },
    origin:'http://localhost:8080',
    source:t.fakeWin
  });
}
function load(t, id, name){
  t.bridge.onMessage({
    data:{ __clastar:1, type:'clastar:load', nonce:t.bridge.getSession().nonce, id, name,
      project:{ meta:{ format_version:'4.10' }, name } },
    origin:'http://localhost:8080',
    source:t.fakeWin
  });
  return t.context.Project;
}
function saves(t){ return t.messages.filter(m => m.type === 'bb:save'); }

function loadModels(){
  let src = MODELS_SRC.replace('_state: state, _bridge: bridge,',
    '_openInBlockbenchCopy: openInBlockbenchCopy, _openPartTextureTemporary: openPartTextureTemporary, ' +
    '_onMessage: onMessage, _applySave: applyBridgeSave, ' +
    '_state: state, _bridge: bridge,');
  assert(src.includes('_openInBlockbenchCopy'), 'models test hook injected');
  src += '\n;globalThis.__PWModels = PWModels;';
  const toasts = [];
  const sent = [];
  const dialogs = [];
  const fakeWin = { closed:false, postMessage(msg){ sent.push(msg); } };
  const context = {
    console,
    crypto: { getRandomValues(a){ a.fill(9); return a; } },
    parseTextureMcmeta(value){
      if(typeof value === 'string'){ try{ value = JSON.parse(value); }catch(_){ return null; } }
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    },
    toast(msg){ toasts.push(msg); },
    confirmDialog(title, text, okText, onOk){ dialogs.push({ title, text, okText, onOk }); },
    openTemporaryTexture: async payload => { context.__tempPayload = payload; },
    setInterval(){ return 1; }, clearInterval(){},
    setTimeout(){ return 1; }, clearTimeout(){},
    requestAnimationFrame(){ return 1; }, cancelAnimationFrame(){},
    location: { search:'' }, navigator: {}, document: { addEventListener(){} }
  };
  context.window = context;
  context.open = () => fakeWin;
  context.globalThis = context;
  vm.runInNewContext(src, context, { filename:'models.js' });
  const models = context.__PWModels;
  const raw = { meta:{}, textures:[] };
  const part = { id:'p1', name:'part', role:'static', axis:'y', raw };
  const set = { id:'s1', name:'Set', parts:[part] };
  models._getSets().push(set);
  return { models, context, sent, toasts, dialogs, fakeWin, set, part, raw };
}
function ready(t, caps, nonce = t.models._bridge.nonce){
  t.models._onMessage({
    data:{ __clastar:1, nonce, type:'bb:ready', version:'0.2.0', capabilities:caps },
    source:t.fakeWin
  });
}

await test('插件握手宣告 projectBinding / temporaryProject 能力，不再依赖全局 loadId', () => {
  const t = loadBridge();
  hello(t, 'n1');
  const readyMsg = t.messages.find(m => m.type === 'bb:ready');
  assert(readyMsg, 'bb:ready sent');
  assert.equal(readyMsg.capabilities.projectBinding, true);
  assert.equal(readyMsg.capabilities.temporaryProject, true);
  assert.equal(readyMsg.version, '0.2.0');
  assert.equal(t.bridge.getSession().nonce, 'n1');
  assert.equal('loadId' in t.bridge.getSession(), false, 'session.loadId removed');
});

await test('插件按实际 Project 对象绑定 ID，切回临时项目仍发送临时 token', () => {
  const t = loadBridge();
  hello(t, 'n1');
  const tempProject = load(t, 'tc_1', 'temp');
  assert.equal(t.messages.filter(m => m.type === 'bb:loaded').at(-1).id, 'tc_1');
  const normalProject = load(t, 'p1', 'normal');
  assert.equal(t.messages.filter(m => m.type === 'bb:loaded').at(-1).id, 'p1');

  t.context.Project = tempProject; // 用户在 Blockbench 切回临时 Project
  t.bridge.syncToClastar();
  assert.equal(saves(t).at(-1).id, 'tc_1');

  t.context.Project = normalProject;
  t.bridge.syncToClastar();
  assert.equal(saves(t).at(-1).id, 'p1');

  const before = saves(t).length;
  t.context.Project = { name:'manual', saved:true, updateThumbnail(){} };
  t.bridge.syncToClastar();
  assert.equal(saves(t).length, before, '未授权/非本会话 Project 不发送');
  assert(t.quick.some(msg => /不是本会话/.test(msg) && /未发送/.test(msg)));
});

await test('同一会话重握手保留绑定；新 nonce 失效并拒绝发送', () => {
  const t = loadBridge();
  hello(t, 'n1');
  const normalProject = load(t, 'p1', 'normal');
  hello(t, 'n1'); // 同会话重握手
  t.context.Project = normalProject;
  t.bridge.syncToClastar();
  assert.equal(saves(t).at(-1).id, 'p1', 'same nonce keeps binding');

  hello(t, 'n2'); // 新会话
  const before = saves(t).length;
  t.context.Project = normalProject;
  t.bridge.syncToClastar();
  assert.equal(saves(t).length, before, 'new nonce cannot reuse old binding');

  const n2Project = load(t, 'p2', 'n2 project');
  t.context.Project = n2Project;
  t.bridge.syncToClastar();
  assert.equal(saves(t).at(-1).id, 'p2', 'new session binds new load');
});

await test('旧会话的延迟载入不回传给新会话，且不授权新会话同步', () => {
  const t = loadBridge();
  hello(t, 'n1');
  hello(t, 'n2');
  const before = t.messages.filter(m => m.type === 'bb:loaded').length;
  t.bridge.loadProject({ id:'tc_old', name:'old-session', project:{ meta:{}, name:'old-session' } }, 'n1');
  assert.equal(t.messages.filter(m => m.type === 'bb:loaded').length, before, 'stale bb:loaded suppressed');
  assert.equal(t.bridge.bindings.get(t.context.Project).nonce, 'n1');
  const beforeSaves = saves(t).length;
  t.bridge.syncToClastar();
  assert.equal(saves(t).length, beforeSaves, 'stale binding not authorized in new session');
  assert(t.quick.some(msg => /不是本会话/.test(msg)));
});

await test('旧插件无能力 flag：临时模型被拒绝，正常 BB 编辑仍发送', () => {
  const t = loadModels();
  t.models._bridge.nonce = 'old';
  t.models._bridge.win = t.fakeWin;
  t.models._bridge.ready = false;
  ready(t, null, 'old');
  assert.equal(t.models._bridge.ready, true);
  assert.equal(t.models._bridge.supportsTemp, false);

  t.models._openInBlockbenchCopy(t.set, t.part);
  assert.equal(t.sent.length, 0, 'unsupported plugin receives no temp load');
  assert(t.toasts.some(msg => /不支持临时模型/.test(msg) && /下载/.test(msg)));

  t.models.openInBlockbench(t.set, t.part);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].id, 'p1', 'normal BB edit unchanged');
});

await test('旧插件已连接时可强制重握手，接收新版能力', () => {
  const t = loadModels();
  t.models._bridge.nonce = 'old';
  t.models._bridge.win = t.fakeWin;
  t.models._bridge.ready = false;
  ready(t, null, 'old');
  assert.equal(t.models._bridge.supportsTemp, false);

  t.models.connect();
  assert.equal(t.models._bridge.ready, false, 'reconnect drops stale ready state');
  assert.equal(t.models._bridge.supportsTemp, false);
  ready(t, { projectBinding:true, temporaryProject:true });
  assert.equal(t.models._bridge.ready, true);
  assert.equal(t.models._bridge.supportsTemp, true);
});

await test('仅 temporaryProject 不够，两个能力齐备后才允许临时模型', () => {
  const t = loadModels();
  t.models._bridge.nonce = 'cap';
  t.models._bridge.win = t.fakeWin;
  t.models._bridge.ready = false;
  ready(t, { temporaryProject:true }, 'cap');
  assert.equal(t.models._bridge.supportsTemp, false, 'projectBinding required');

  ready(t, { projectBinding:true, temporaryProject:true }, 'cap'); // 同会话补发能力
  assert.equal(t.models._bridge.supportsTemp, true);
  t.models._openInBlockbenchCopy(t.set, t.part);
  assert.equal(t.sent.length, 1);
  assert(/^tc_/.test(t.sent[0].id), 'temp token sent');
  assert.equal(t.models._bridge.temp.token, t.sent[0].id);
});

await test('连接前排队的临时请求按握手能力决定发送或丢弃', () => {
  const unsupported = loadModels();
  unsupported.models._openInBlockbenchCopy(unsupported.set, unsupported.part);
  assert(unsupported.models._bridge.pending && unsupported.models._bridge.pending.temp);
  const oldNonce = unsupported.models._bridge.nonce;
  ready(unsupported, null, oldNonce);
  assert.equal(unsupported.models._bridge.pending, null);
  assert.equal(unsupported.sent.length, 0);
  assert(unsupported.toasts.some(msg => /不支持临时模型/.test(msg)));

  const supported = loadModels();
  supported.models._openInBlockbenchCopy(supported.set, supported.part);
  const newNonce = supported.models._bridge.nonce;
  ready(supported, { projectBinding:true, temporaryProject:true }, newNonce);
  assert.equal(supported.models._bridge.pending, null);
  assert.equal(supported.sent.length, 1);
  assert(/^tc_/.test(supported.sent[0].id));
  assert.equal(supported.models._bridge.temp.token, supported.sent[0].id);
});

await test('临时 token 只能暂存副本；无 ID / 过期 tc_ / 再次同步都不写源模型', () => {
  const t = loadModels();
  t.models._bridge.nonce = 'n';
  t.models._bridge.win = t.fakeWin;
  t.models._bridge.ready = true;
  t.models._bridge.supportsTemp = true;
  t.models._bridge.pending = { setId:'s1', partId:'p1' };

  t.models._onMessage({
    data:{ __clastar:1, nonce:'n', type:'bb:save', project:{ hacked:true } },
    source:t.fakeWin
  });
  assert.equal(t.part.raw, t.raw, 'missing id must not overwrite');
  assert(t.toasts.some(msg => /缺少工程 ID/.test(msg)));

  t.models._onMessage({
    data:{ __clastar:1, nonce:'n', type:'bb:save', id:'tc_expired', project:{ hacked:true } },
    source:t.fakeWin
  });
  assert.equal(t.part.raw, t.raw, 'expired temp id must not overwrite normal part');

  t.models._openInBlockbenchCopy(t.set, t.part);
  const token = t.sent.at(-1).id;
  const copyRaw = { meta:{ format_version:'4.10' }, name:'copy', textures:[] };
  t.models._onMessage({
    data:{ __clastar:1, nonce:'n', type:'bb:save', id:token, name:'copy', project:copyRaw },
    source:t.fakeWin
  });
  assert.equal(t.part.raw, t.raw, 'temp save leaves source untouched');
  assert(t.models._bridge.tempResult, 'temp result staged');
  assert.equal(t.models._bridge.tempResult.raw, copyRaw);

  const staged = t.models._bridge.tempResult;
  t.models._onMessage({
    data:{ __clastar:1, nonce:'n', type:'bb:save', id:'tc_other', project:{ bad:true } },
    source:t.fakeWin
  });
  assert.equal(t.models._bridge.tempResult, staged, 'unimported result not overwritten');
  assert.equal(t.part.raw, t.raw);
});

await test('模型纹理临时编辑保留：原始 data URL + 无 mcmeta 按静态处理', async () => {
  const t = loadModels();
  t.raw.textures = [{ name:'plain.png', source:'data:image/png;base64,AAAA' }];
  await t.models._openPartTextureTemporary('p1', 0);
  assert.equal(t.context.__tempPayload.url, 'data:image/png;base64,AAAA');
  assert.equal(JSON.stringify(t.context.__tempPayload.mcmeta), '{}');
  assert.equal(t.raw.textures[0].source, 'data:image/png;base64,AAAA');
});

if(failures.length){
  console.error(`\n${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`\n${passed} passed`);

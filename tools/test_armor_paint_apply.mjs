#!/usr/bin/env node
/**
 * 实体/盔甲绘画回写行为测试（无 GUI、无网络）。
 * 覆盖：单帧、尺寸、父实体/模型代次校验、实体同步写入确认、草稿保留、
 * 以及 ctex 触屏竖条 #mBar 的应用按钮注入。
 * 用法：node tools/test_armor_paint_apply.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDITORS = fs.readFileSync(path.join(ROOT, 'src/shell/editors.js'), 'utf8');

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

function sliceFunction(src, name) {
  const m = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(src);
  if (!m) throw new Error('找不到函数 ' + name);
  const start = m.index;
  const end = src.indexOf('\n}', start);
  if (end < 0) throw new Error('函数未闭合 ' + name);
  return src.slice(start, end + 2);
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

/* 构造带合法 PNG 签名 + IHDR 宽高的小图片 data URL；extra 用来区分内容。 */
function pngDataUrl(w, h, extra = '') {
  const head = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(w, 16);
  head.writeUInt32BE(h, 20);
  return 'data:image/png;base64,' + Buffer.concat([head, Buffer.from(String(extra))]).toString('base64');
}

/* ---------------- 真实嵌入实体逻辑（只提取本次相关函数） ---------------- */
function makeEntityEnv() {
  const posted = [];
  const calls = {
    toasts: [], dirty: 0, loadTexture: [], render: 0, select: [],
    updateChrome: 0
  };
  const sandbox = {
    console,
    atob: s => Buffer.from(String(s), 'base64').toString('binary'),
    toast(msg) { calls.toasts.push(String(msg)); },
    updateChrome() { calls.updateChrome++; },
    loadAllTextures() {},
    loadTexture(key, cb) { calls.loadTexture.push(key); },
    renderAll() { calls.render++; },
    selectSlot(key) { calls.select.push(key); },
    dirty() { calls.dirty++; },
    thumbData() { return 'thumb'; },
    renderProfileOptions() {},
    registerCustomProfile() { return true; },
    parent: { postMessage(msg) { posted.push(msg); } },
    window: {},
    posted
  };
  const base = `
const CUSTOM_PROFILE_ID = 'imported';
const PROFILE_ORDER = ['humanoid'];
const PROFILES = {
  humanoid: {
    name:'人形盔甲', badge:'原版盔甲', mode:'humanoid', w:64, h:32, kind:'vanilla_armor', hint:'h',
    layers:[
      {key:'layer1',name:'层 1 · 头盔 / 胸甲',short:'层 1',desc:'头盔 · 胸甲',uv:'uv'},
      {key:'layer2',name:'层 2 · 护腿',short:'层 2',desc:'护腿',uv:'uv'}
    ],
    regions:{ layer1:[], layer2:[] }
  }
};
let PROFILE = PROFILES.humanoid, LAYERS = PROFILE.layers, REGIONS = PROFILE.regions;
let templateGen = 0, dirtyFlag = false;
const state = { profile:'humanoid', textures:{}, paths:{}, sel:'layer1' };
let texShade = {};
`;
  const names = [
    'profileLayers', 'setProfile', 'setProfiles', 'loadArmor',
    'paintReject', 'pngDataUrlSize', 'writeArmorPaint', 'paintSlot', 'snapshot'
  ];
  const funcs = names.map(n => sliceFunction(ENTITY_SCRIPT, n)).join('\n');
  const api = vm.runInContext(base + funcs + `
;({
  state, PROFILES, posted,
  writeArmorPaint, setProfile, setProfiles, loadArmor, paintSlot, snapshot,
  getGen(){ return templateGen; },
  getProfile(){ return PROFILE; },
  getLayers(){ return LAYERS; }
})`, vm.createContext(sandbox), { filename: 'entity-armor-extracted.js' });
  return { api, posted, calls };
}

/* ---------------- 测试：模板代次与同步写入 ---------------- */
await test('模板代次：换 profile / 重新装入模型递增，普通 snapshot 保存不失效', () => {
  const { api } = makeEntityEnv();
  const oldPng = pngDataUrl(64, 32, 'old');
  api.loadArmor({ profile: 'humanoid', textures: { layer1: oldPng } });
  assert.equal(api.getGen(), 1);
  api.paintSlot('layer1');
  const msg = api.posted.at(-1);
  assert.equal(msg.type, 'paint');
  assert.equal(msg.slot, 'layer1');
  assert.equal(msg.width, 64);
  assert.equal(msg.height, 32);
  assert.equal(msg.templateGen, 1, 'paint 消息应携带当前模板代次');

  api.snapshot();
  api.snapshot();
  assert.equal(api.getGen(), 1, '普通保存 / 快照不应使代次失效');

  api.loadArmor({ profile: 'humanoid', textures: { layer1: oldPng } });
  assert.equal(api.getGen(), 2, '重新装入模型应递增代次');

  api.setProfile('humanoid', {}, {});
  assert.equal(api.getGen(), 3, '切换 / 重设 profile 应递增代次');
});

await test('模板代次：插件 profile 列表替换或移除当前 profile 时失效', () => {
  const { api } = makeEntityEnv();
  const png32 = pngDataUrl(32, 32, 'p');
  api.loadArmor({});
  const pluginProfile = {
    id: 'demo:creature', name: '演示生物', w: 32, h: 32,
    slots: [{ key: 'atlas', name: '图集', desc: 'd' }],
    model: { parts: [{ boxes: [{ from: [0, 0, 0], to: [8, 8, 8] }] }] }
  };
  api.setProfiles([pluginProfile]);
  assert.equal(api.getGen(), 1, '当前仍为人形盔甲时更新插件列表不失效');
  api.setProfile('demo:creature', {}, {});
  assert.equal(api.getGen(), 2);
  const res = api.writeArmorPaint({ slot: 'atlas', data: png32, width: 32, height: 32, templateGen: 2 });
  assert.equal(res.ok, true);

  api.setProfiles([pluginProfile]);
  assert.equal(api.getGen(), 3, '当前插件 profile 被替换应失效');
  api.setProfiles([]);
  assert.equal(api.getGen(), 4, '当前 profile 被移除回退时应失效');
});

await test('实体同步写入校验：槽位/代次/尺寸/PNG/数据，全部失败不改状态', () => {
  const { api, calls } = makeEntityEnv();
  const oldPng = pngDataUrl(64, 32, 'old');
  const newPng = pngDataUrl(64, 32, 'new');
  const png32 = pngDataUrl(32, 32, 'small');
  api.loadArmor({ profile: 'humanoid', textures: { layer1: oldPng } });
  const gen = api.getGen();

  let res = api.writeArmorPaint({ slot: 'missing', data: newPng, width: 64, height: 32, templateGen: gen });
  assert.equal(res.ok, false);
  assert.match(res.reason, /槽位不存在/);

  res = api.writeArmorPaint({ slot: 'layer1', data: newPng, width: 64, height: 32 });
  assert.equal(res.ok, false);
  assert.match(res.reason, /缺少模型代次校验/);

  res = api.writeArmorPaint({ slot: 'layer1', data: newPng, width: 64, height: 32, templateGen: gen - 1 });
  assert.equal(res.ok, false);
  assert.match(res.reason, /模型或类型已更换/);

  res = api.writeArmorPaint({ slot: 'layer1', data: newPng, width: 32, height: 32, templateGen: gen });
  assert.equal(res.ok, false);
  assert.match(res.reason, /画布尺寸 32×32 与当前模型\/槽位 64×32 不一致/);

  res = api.writeArmorPaint({ slot: 'layer1', data: png32, width: 64, height: 32, templateGen: gen });
  assert.equal(res.ok, false);
  assert.match(res.reason, /图片尺寸 32×32 与当前模型\/槽位 64×32 不一致/);

  res = api.writeArmorPaint({ slot: 'layer1', data: 'not-an-image', width: 64, height: 32, templateGen: gen });
  assert.equal(res.ok, false);
  assert.match(res.reason, /不是有效的图片数据/);

  assert.equal(api.state.textures.layer1, oldPng, '所有失败都不得改动当前纹理');
  assert.equal(calls.dirty, 0);
  assert.equal(calls.loadTexture.length, 0);
  assert.equal(calls.toasts.length, 0);

  res = api.writeArmorPaint({ slot: 'layer1', data: newPng, width: 64, height: 32, templateGen: gen });
  assert.equal(res.ok, true);
  assert.equal(res.slot, 'layer1');
  assert.equal(res.width, 64);
  assert.equal(res.height, 32);
  assert.equal(api.state.textures.layer1, newPng);
  assert.equal(calls.dirty, 1);
  assert.deepEqual(calls.select, ['layer1']);
  assert.match(calls.toasts.at(-1), /已应用绘画/);
  assert.equal(api.getGen(), gen, '写入贴图不是模型替换，不应改变代次');
});

/* ---------------- 测试：外壳 openArmorPaint / applyPaintToArmor ---------------- */
function makeShellApplyEnv() {
  const calls = {
    toasts: [], cleared: [], activated: [], closed: [], newTabs: [],
    markSaved: 0, writes: 0, builds: 0, writeArgs: []
  };
  const S = { tabs: [] };
  const ctx = vm.createContext({
    console, S, Date, Math, Number, String,
    PWEntityProfiles: { get: () => null },
    newTab(kind, name, payload) {
      const tab = { id: payload.id, kind, name, payload, _dirty: true };
      S.tabs.push(tab);
      calls.newTabs.push(tab);
      return tab;
    },
    toast(msg) { calls.toasts.push(String(msg)); },
    clearDirty(tab) { calls.cleared.push(tab.id); tab._dirty = false; },
    activateTab(id) { calls.activated.push(id); },
    closeTab(id) {
      calls.closed.push(id);
      const i = S.tabs.findIndex(tab => tab.id === id);
      if (i >= 0) S.tabs.splice(i, 1);
    }
  });
  vm.runInContext([
    sliceFunction(EDITORS, 'openArmorPaint'),
    sliceFunction(EDITORS, 'applyPaintToArmor')
  ].join('\n'), ctx, { filename: 'editors-armor-paint-extracted.js' });
  return { ctx, S, calls };
}

function openPaintSession(env, entityApi, newPng) {
  const entityFrame = {
    contentWindow: {
      ES: {
        writeArmorPaint(...args) {
          env.calls.writes++;
          env.calls.writeArgs.push(args[0]);
          return entityApi.writeArmorPaint(...args);
        }
      }
    }
  };
  const entityTab = { id: 'ent1', kind: 'entity', payload: { id: 'card1' }, _frame: entityFrame };
  env.S.tabs.push(entityTab);
  entityApi.paintSlot('layer1');
  const msg = entityApi.posted.at(-1);
  env.ctx.openArmorPaint(entityTab, msg);
  const paintTab = env.S.tabs.find(t => t.kind === 'ctex');
  return { entityFrame, entityTab, paintTab, msg, newPng };
}

function attachPaintFrame(env, session, size, png) {
  session.paintTab._frame = {
    contentWindow: {
      CT: {
        getSize() { return size; },
        buildStripCanvas() {
          env.calls.builds++;
          return { toDataURL() { return png; } };
        },
        markSaved() { env.calls.markSaved++; }
      }
    }
  };
}

function makeReadyEntity() {
  const ent = makeEntityEnv();
  ent.api.loadArmor({ profile: 'humanoid', textures: { layer1: pngDataUrl(64, 32, 'old') } });
  return ent;
}

await test('openArmorPaint 记录原实体帧/卡片/槽位/尺寸/模板代次，同代次复用、换代不误用旧稿', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const session = openPaintSession(env, ent.api);
  assert.equal(env.calls.newTabs.length, 1);
  const ap = session.paintTab.payload.armorPaint;
  assert.equal(ap.entityTab, 'ent1');
  assert.equal(ap.entityCardId, 'card1');
  assert.equal(ap.slot, 'layer1');
  assert.equal(ap.width, 64);
  assert.equal(ap.height, 32);
  assert.equal(ap.templateGen, 1);
  assert.equal(ap._entityFrame, session.entityFrame);
  assert.equal(ap._entityWindow, session.entityFrame.contentWindow);
  assert.equal(session.paintTab.payload.ctex.w, 64);
  assert.equal(session.paintTab.payload.ctex.h, 32);

  // 同代次/同实体重新打开：复用原绘画标签
  ent.api.paintSlot('layer1');
  env.ctx.openArmorPaint(session.entityTab, ent.api.posted.at(-1));
  assert.equal(env.calls.newTabs.length, 1);
  assert.deepEqual(env.calls.activated, [session.paintTab.id]);

  // 模型重新装入后：旧草稿保留，但新绘画用新标签（旧代次不再匹配）
  ent.api.loadArmor({ profile: 'humanoid', textures: { layer1: pngDataUrl(64, 32, 'reload') } });
  ent.api.paintSlot('layer1');
  env.ctx.openArmorPaint(session.entityTab, ent.api.posted.at(-1));
  assert.equal(env.calls.newTabs.length, 2);
  assert.equal(env.calls.newTabs[1].payload.armorPaint.templateGen, 2);
  assert.ok(env.S.tabs.includes(session.paintTab), '旧代次草稿不应被关闭');
});

await test('有效回写：实体确认写入后才清脏、关闭绘画标签并切回实体', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const newPng = pngDataUrl(64, 32, 'new');
  const session = openPaintSession(env, ent.api, newPng);
  attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, newPng);

  const ok = env.ctx.applyPaintToArmor(session.paintTab);
  assert.equal(ok, true);
  assert.equal(env.calls.writes, 1);
  assert.equal(env.calls.writeArgs[0].slot, 'layer1');
  assert.equal(env.calls.writeArgs[0].templateGen, 1);
  assert.equal(env.calls.writeArgs[0].width, 64);
  assert.equal(env.calls.writeArgs[0].height, 32);
  assert.equal(ent.api.state.textures.layer1, newPng);
  assert.ok(ent.calls.dirty >= 1, '实体写入后应标记脏');
  assert.deepEqual(env.calls.cleared, [session.paintTab.id]);
  assert.equal(session.paintTab._dirty, false);
  assert.equal(env.calls.markSaved, 1);
  assert.deepEqual(env.calls.activated, ['ent1']);
  assert.deepEqual(env.calls.closed, [session.paintTab.id]);
  assert.equal(env.S.tabs.includes(session.paintTab), false);
  assert.equal(env.S.tabs.includes(session.entityTab), true);
  assert.match(env.calls.toasts.at(-1), /已应用回盔甲/);
  assert.match(env.calls.toasts.at(-1), /草稿/);
  assert.match(env.calls.toasts.at(-1), /保存回仓库/);
});

await test('无效帧：多帧画布拒绝回写，保留草稿且不调用实体写入', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const session = openPaintSession(env, ent.api);
  attachPaintFrame(env, session, { w: 64, h: 32, frames: 2 }, pngDataUrl(64, 32, 'new'));
  const ok = env.ctx.applyPaintToArmor(session.paintTab);
  assert.equal(ok, false);
  assert.equal(env.calls.builds, 0, '多帧时不应生成条带图');
  assert.equal(env.calls.writes, 0);
  assert.deepEqual(env.calls.cleared, []);
  assert.deepEqual(env.calls.closed, []);
  assert.equal(env.calls.markSaved, 0);
  assert.equal(session.paintTab._dirty, true);
  assert.equal(env.S.tabs.includes(session.paintTab), true);
  assert.equal(ent.api.state.textures.layer1, pngDataUrl(64, 32, 'old'));
  const toast = env.calls.toasts.at(-1);
  assert.match(toast, /单帧/);
  assert.match(toast, /2 帧/);
  assert.match(toast, /草稿已保留/);
});

await test('尺寸不匹配：拒绝回写，保留草稿且不调用实体写入', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const session = openPaintSession(env, ent.api);
  attachPaintFrame(env, session, { w: 32, h: 32, frames: 1 }, pngDataUrl(32, 32, 'new'));
  const ok = env.ctx.applyPaintToArmor(session.paintTab);
  assert.equal(ok, false);
  assert.equal(env.calls.builds, 0);
  assert.equal(env.calls.writes, 0);
  assert.deepEqual(env.calls.cleared, []);
  assert.deepEqual(env.calls.closed, []);
  assert.equal(session.paintTab._dirty, true);
  assert.equal(env.S.tabs.includes(session.paintTab), true);
  assert.equal(ent.api.state.textures.layer1, pngDataUrl(64, 32, 'old'));
  const toast = env.calls.toasts.at(-1);
  assert.match(toast, /尺寸不匹配/);
  assert.match(toast, /64×32/);
  assert.match(toast, /32×32/);
  assert.match(toast, /草稿已保留/);
});

await test('目标模型已被替换（代次失效）：实体拒绝写入，保留草稿且身份不变', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const session = openPaintSession(env, ent.api);
  const reloadedPng = pngDataUrl(64, 32, 'reloaded');
  ent.api.loadArmor({ profile: 'humanoid', textures: { layer1: reloadedPng } });
  assert.equal(ent.api.getGen(), 2);
  attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));

  const ok = env.ctx.applyPaintToArmor(session.paintTab);
  assert.equal(ok, false);
  assert.equal(env.calls.writes, 1, '应交给实体同步校验并拒绝');
  assert.equal(ent.api.state.textures.layer1, reloadedPng, '旧代次绘画不得覆盖新模型贴图');
  assert.deepEqual(env.calls.cleared, []);
  assert.deepEqual(env.calls.closed, []);
  assert.equal(env.calls.markSaved, 0);
  assert.equal(session.paintTab._dirty, true);
  assert.equal(env.S.tabs.includes(session.paintTab), true);
  const toast = env.calls.toasts.at(-1);
  assert.match(toast, /模型或类型已更换/);
  assert.match(toast, /草稿已保留/);
});

await test('父实体已关闭/iframe 已替换/页面已重新载入：拒绝回写并保留草稿', () => {
  // 1) 父实体标签关闭
  {
    const env = makeShellApplyEnv();
    const ent = makeReadyEntity();
    const session = openPaintSession(env, ent.api);
    attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));
    env.S.tabs = env.S.tabs.filter(t => t !== session.entityTab);
    assert.equal(env.ctx.applyPaintToArmor(session.paintTab), false);
    assert.equal(env.calls.writes, 0);
    assert.equal(session.paintTab._dirty, true);
    assert.equal(env.S.tabs.includes(session.paintTab), true);
    assert.match(env.calls.toasts.at(-1), /父实体标签已关闭/);
    assert.match(env.calls.toasts.at(-1), /草稿已保留/);
    assert.equal(ent.api.state.textures.layer1, pngDataUrl(64, 32, 'old'));
  }
  // 2) 父实体 iframe 被替换（同 id 重新打开）
  {
    const env = makeShellApplyEnv();
    const ent = makeReadyEntity();
    const session = openPaintSession(env, ent.api);
    attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));
    const oldFrame = session.entityTab._frame;
    session.entityTab._frame = {
      contentWindow: {
        ES: { writeArmorPaint: (...args) => ent.api.writeArmorPaint(...args) }
      }
    };
    assert.notEqual(session.entityTab._frame, oldFrame);
    assert.equal(env.ctx.applyPaintToArmor(session.paintTab), false);
    assert.equal(env.calls.writes, 0);
    assert.equal(session.paintTab._dirty, true);
    assert.equal(env.S.tabs.includes(session.paintTab), true);
    assert.match(env.calls.toasts.at(-1), /重新打开或更换/);
    assert.match(env.calls.toasts.at(-1), /草稿已保留/);
    assert.equal(ent.api.state.textures.layer1, pngDataUrl(64, 32, 'old'));
  }
  // 3) 同一 iframe 内页面重新载入（contentWindow 换掉）
  {
    const env = makeShellApplyEnv();
    const ent = makeReadyEntity();
    const session = openPaintSession(env, ent.api);
    attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));
    const frame = session.entityTab._frame;
    frame.contentWindow = {
      ES: { writeArmorPaint: (...args) => ent.api.writeArmorPaint(...args) }
    };
    assert.equal(env.ctx.applyPaintToArmor(session.paintTab), false);
    assert.equal(env.calls.writes, 0);
    assert.equal(session.paintTab._dirty, true);
    assert.equal(env.S.tabs.includes(session.paintTab), true);
    assert.match(env.calls.toasts.at(-1), /重新载入/);
    assert.match(env.calls.toasts.at(-1), /草稿已保留/);
  }
  // 4) 父实体卡片更换
  {
    const env = makeShellApplyEnv();
    const ent = makeReadyEntity();
    const session = openPaintSession(env, ent.api);
    attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));
    session.entityTab.payload.id = 'card-other';
    assert.equal(env.ctx.applyPaintToArmor(session.paintTab), false);
    assert.equal(env.calls.writes, 0);
    assert.equal(session.paintTab._dirty, true);
    assert.equal(env.S.tabs.includes(session.paintTab), true);
    assert.match(env.calls.toasts.at(-1), /卡片已更换/);
    assert.match(env.calls.toasts.at(-1), /草稿已保留/);
  }
});

await test('实体缺少同步写入接口时不清脏、不关标签并提示原因', () => {
  const env = makeShellApplyEnv();
  const ent = makeReadyEntity();
  const session = openPaintSession(env, ent.api);
  attachPaintFrame(env, session, { w: 64, h: 32, frames: 1 }, pngDataUrl(64, 32, 'new'));
  session.entityFrame.contentWindow.ES = {}; // 旧接口/尚未就绪
  assert.equal(env.ctx.applyPaintToArmor(session.paintTab), false);
  assert.equal(env.calls.writes, 0);
  assert.equal(session.paintTab._dirty, true);
  assert.equal(env.S.tabs.includes(session.paintTab), true);
  assert.equal(env.calls.markSaved, 0);
  assert.match(env.calls.toasts.at(-1), /实体工坊校验接口不可用/);
  assert.match(env.calls.toasts.at(-1), /草稿已保留/);
});

/* ---------------- 测试：ctex 触屏竖条 #mBar 应用按钮 ---------------- */
function makeCtexInjectEnv() {
  function makeClassList() {
    const set = new Set();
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
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      className: '',
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      children: [],
      parentElement: null,
      classList: makeClassList(),
      listeners: Object.create(null),
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      },
      querySelector(sel) {
        const attr = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(sel);
        const find = node => {
          for (const child of node.children) {
            if (attr) {
              const key = attr[1].replace(/-([a-z])/g, (m, c) => c.toUpperCase());
              if (child.dataset && child.dataset[key] === attr[2]) return child;
            }
            const nested = find(child);
            if (nested) return nested;
          }
          return null;
        };
        return find(this);
      }
    };
    return el;
  }
  const row = makeEl('div');
  row.className = 'tb';
  const tbImport = makeEl('div', 'tbImport');
  row.appendChild(tbImport);
  const mBar = makeEl('nav', 'mBar');
  const byId = new Map([['tbImport', tbImport], ['mBar', mBar]]);
  const document = {
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) { return sel === '.tb' ? row : null; },
    createElement(tag) { return makeEl(tag); },
    addEventListener() {}
  };
  return { document, row, tbImport, mBar };
}

await test('ctex 移动竖条 #mBar 注入“应用回白模”按钮并使用紧凑样式类', () => {
  const env = makeCtexInjectEnv();
  const ctx = vm.createContext({
    console,
    isTextureEditor: kind => kind === 'tex' || kind === 'ctex' || kind === 'anim'
  });
  vm.runInContext([
    sliceFunction(EDITORS, 'editorMobileBar'),
    sliceFunction(EDITORS, 'injectEditorActions')
  ].join('\n'), ctx, { filename: 'editors-mobile-inject-extracted.js' });
  const fr = { contentDocument: env.document };
  const tab = { kind: 'ctex', payload: { armorPaint: { label: '白模' } } };
  ctx.injectEditorActions(fr, tab);
  const applyBtn = env.mBar.children.find(c => c.dataset.shell === 'apply-mobile');
  assert.ok(applyBtn, '#mBar 中应注入应用按钮');
  assert.equal(applyBtn.textContent, '应用回白模');
  assert.equal(applyBtn.title, '把绘画结果应用回白模实体草稿（之后还需在实体标签页点「保存回仓库」）');
  assert.ok(applyBtn.classList.contains('pw-mobile-apply'), '窄竖条按钮应带紧凑样式类');
  assert.match(EDITORS, /#mBar button\.pw-mobile-apply/);
  assert.match(EDITORS, /d\.getElementById\('mbar'\) \|\| d\.getElementById\('mBar'\)/);
  // 桌面横向工具条仍保留原有按钮命名
  assert.ok(env.row.children.some(c => c.textContent === '应用回白模' && c.dataset.shell === 'save'));
});

/* ---------------- 结果 ---------------- */
if (failures.length) {
  console.error('\nARMOR PAINT APPLY FAIL (' + failures.length + ' failed, ' + passed + ' passed)');
  process.exit(1);
}
console.log('\nARMOR PAINT APPLY PASS (' + passed + ' tests)');

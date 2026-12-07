#!/usr/bin/env node
/**
 * MCP 纹理配色候选定向测试（无浏览器 / 无网络 / 不触碰真实工程）
 * 用法：node tools/test_mcp_texture_preview.mjs
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'src/shell/mcp-texture-preview.js');
const CSS_PATH = path.join(ROOT, 'styles/mcp-texture-preview.css');

let passed = 0;
const failures = [];
async function test(name, fn){
  try{
    await fn();
    passed++;
    console.log('ok - ' + name);
  }catch(error){
    failures.push(name);
    console.error('not ok - ' + name);
    console.error(error && error.stack ? error.stack : error);
  }
}
const json = value => JSON.parse(JSON.stringify(value));
function decodeDataURL(url){
  assert.match(url, /^data:image\/png;base64,/);
  return JSON.parse(Buffer.from(url.slice('data:image/png;base64,'.length), 'base64').toString('utf8'));
}
function makePixels(width, height){
  return new Uint8ClampedArray(width * height * 4);
}
function setPixel(data, offset, r, g, b, a = 255){
  data[offset] = r;
  data[offset + 1] = g;
  data[offset + 2] = b;
  data[offset + 3] = a;
}
function pixelAt(data, offset){
  return Array.from(data.slice(offset, offset + 4));
}
function assertRGB(data, offset, r, g, b, a){
  assert.deepEqual(pixelAt(data, offset), [r, g, b, a]);
}

function setup(){
  const state = { tabs:[], active:null, lastEditor:null };
  const events = [];
  const toasts = [];
  const opens = [];
  const canvases = [];
  const links = [];
  const messageListeners = [];
  const documentListeners = new Map();
  let fakeNow = 1000000;
  let onToDataURL = null;

  function genericElement(tag){
    const element = {
      tagName:String(tag).toUpperCase(),
      id:'', className:'', type:'', rel:'', href:'', hidden:false,
      style:{}, dataset:{}, children:[], parentNode:null, innerHTML:'', textContent:'',
      _listeners:new Map(),
      setAttribute(name, value){ this[name] = value; },
      getAttribute(name){ return this[name]; },
      appendChild(child){
        this.children.push(child);
        if(child) child.parentNode = this;
        return child;
      },
      addEventListener(type, fn){
        if(!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      },
      dispatchEvent(event){
        const list = this._listeners.get(event.type) || [];
        list.forEach(fn => fn(event));
      }
    };
    return element;
  }

  function canvasElement(){
    const canvas = genericElement('canvas');
    canvas.width = 0;
    canvas.height = 0;
    canvas._data = null;
    canvas._draw = null;
    const ctx = {
      imageSmoothingEnabled:true,
      createImageData(width, height){
        return { width, height, data:new Uint8ClampedArray(width * height * 4) };
      },
      putImageData(imageData){
        canvas._data = new Uint8ClampedArray(imageData.data);
      },
      getImageData(_x, _y, width, height){
        return {
          width, height,
          data:new Uint8ClampedArray(canvas._data || new Uint8ClampedArray(width * height * 4))
        };
      },
      drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh){
        canvas._draw = {sx, sy, sw, sh, dx, dy, dw, dh};
        canvas._thumb = true;
      }
    };
    canvas.getContext = () => ctx;
    canvas.toDataURL = () => {
      if(onToDataURL) onToDataURL();
      const body = {
        w:canvas.width,
        h:canvas.height,
        data:canvas._data ? Array.from(canvas._data) : null,
        draw:canvas._draw
      };
      return 'data:image/png;base64,' + Buffer.from(JSON.stringify(body)).toString('base64');
    };
    canvases.push(canvas);
    return canvas;
  }

  const head = genericElement('head');
  const body = genericElement('body');
  const documentElement = genericElement('html');
  const document = {
    baseURI:'https://app.local/',
    head,
    body,
    documentElement,
    activeElement:null,
    createElement(tag){
      if(String(tag).toLowerCase() === 'canvas') return canvasElement();
      return genericElement(tag);
    },
    getElementById(){ return null; },
    querySelector(){ return null; },
    addEventListener(type, fn){
      if(!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(fn);
    },
    dispatchEvent(event){
      events.push(event);
      const list = documentListeners.get(event.type) || [];
      list.forEach(fn => fn(event));
      return true;
    }
  };
  document.documentElement.appendChild(head);
  document.documentElement.appendChild(body);

  class FakeCustomEvent{
    constructor(type, init){
      this.type = type;
      this.detail = init && init.detail;
    }
  }
  class FakeEvent{
    constructor(type){
      this.type = type;
    }
  }

  const sandbox = {
    console,
    document,
    location:{ href:'https://app.local/' },
    URL,
    structuredClone,
    CustomEvent:FakeCustomEvent,
    Event:FakeEvent,
    Date:{ now:() => fakeNow },
    crypto:webcrypto,
    setTimeout,
    clearTimeout,
    isTextureEditor:kind => kind === 'tex' || kind === 'ctex' || kind === 'anim',
    activeTab:() => state.tabs.find(tab => tab.id === state.active) || null,
    S:state,
    toast:message => toasts.push(message),
    openTemporaryTexture:async options => {
      opens.push(options);
      return { kind:'anim', payload:{ _temp:true, name:options.name } };
    },
    addEventListener(type, fn){
      if(type === 'message') messageListeners.push(fn);
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const source = fs.readFileSync(MODULE_PATH, 'utf8') +
    '\n;globalThis.__PWMcpTexturePreview = PWMcpTexturePreview;';
  vm.runInContext(source, sandbox, { filename:'src/shell/mcp-texture-preview.js' });

  function addTab(options){
    const tab = {
      id:options.tabId || 101,
      kind:options.kind || 'tex',
      title:options.name || '测试纹理',
      payload:options.payload || { id:options.sourceId || 'card1', name:options.name || '测试纹理' },
      _textureReady:true,
      _dirty:!!options.dirty,
      _modEditRevision:Number(options.modRevision) || 0,
      _frame:null
    };
    state.tabs.push(tab);
    state.active = tab.id;
    return tab;
  }

  function attachEditor(tab, options){
    const width = options.width;
    const height = options.height;
    const frameWidth = options.frameWidth;
    const frameHeight = options.frameHeight;
    const frames = options.frames;
    const pixels = new Uint8ClampedArray(options.pixels);
    const mcmeta = options.mcmeta;
    let busy = false;
    let buildCalls = 0;
    const stripCanvas = {
      width, height,
      getContext(){
        return {
          getImageData(_x, _y, w, h){
            return { width:w, height:h, data:new Uint8ClampedArray(pixels) };
          }
        };
      }
    };
    const contentWindow = {
      CT:{
        isBusy:() => busy,
        getSize:() => ({ w:frameWidth, h:frameHeight, frames }),
        buildStripCanvas(){
          buildCalls++;
          if(busy) throw new Error('busy canvas should not be read');
          return stripCanvas;
        }
      },
      buildMcmeta:() => structuredClone(mcmeta)
    };
    tab._frame = { contentWindow };
    return {
      setBusy(value){ busy = !!value; },
      buildCalls:() => buildCalls,
      contentWindow
    };
  }

  return {
    sandbox,
    state,
    events,
    toasts,
    opens,
    canvases,
    links,
    messageListeners,
    api:sandbox.__PWMcpTexturePreview,
    addTab,
    attachEditor,
    advance(ms){ fakeNow += ms; },
    setOnToDataURL(fn){ onToDataURL = fn; },
    document
  };
}

function standardPixels(){
  const data = makePixels(4, 2);
  setPixel(data, 0, 255, 0, 0, 255);     // frame 0: 红
  setPixel(data, 4, 0, 255, 0, 128);     // frame 0: 半透明绿
  setPixel(data, 8, 0, 0, 255, 255);     // frame 0: 蓝
  setPixel(data, 12, 255, 0, 0, 0);      // frame 0: 全透明，隐藏 RGB 不应改
  setPixel(data, 16, 255, 0, 0, 64);     // frame 1: 半透明红
  setPixel(data, 20, 0, 0, 255, 255);    // frame 1: 蓝
  setPixel(data, 24, 0, 255, 0, 255);    // frame 1: 绿
  setPixel(data, 28, 255, 0, 0, 255);    // frame 1: 红
  return data;
}
const fullMcmeta = {
  animation:{
    width:2, height:2, frametime:3, interpolate:true,
    frames:[0, { index:1, time:7 }, { index:99, time:2 }, 'bad'],
    custom:'不要出站'
  },
  texture:{ blur:true, clamp:false, custom:'不要出站' },
  layers:[{ path:'C:/Users/secret/skin.png', data:'secret' }],
  reference:'file:///C:/secret/reference.png',
  custom:{ path:'C:/secret/custom.json' }
};

function standardSetup(){
  const env = setup();
  const tab = env.addTab({
    sourceId:'card1', name:'测试纹理',
    payload:{ id:'card1', name:'测试纹理', mcmeta:fullMcmeta }
  });
  const editor = env.attachEditor(tab, {
    width:4, height:2, frameWidth:2, frameHeight:2, frames:2,
    pixels:standardPixels(), mcmeta:fullMcmeta
  });
  return { env, tab, editor };
}

await test('context 只返回最小元数据，mcmeta 过滤路径/图层/自定义段', async () => {
  const { env } = standardSetup();
  const context = await env.api.context();
  assert.deepEqual(Object.keys(context).sort(), [
    'colors', 'frameHeight', 'frameWidth', 'frames', 'height', 'mcmeta', 'name', 'sourceId', 'width'
  ]);
  assert.match(context.sourceId, /^[0-9a-f]{32}$/);
  assert.notEqual(context.sourceId, 'card1', '不能回传卡片 ID');
  assert.equal(context.name, '测试纹理');
  assert.equal(context.width, 4);
  assert.equal(context.height, 2);
  assert.equal(context.frameWidth, 2);
  assert.equal(context.frameHeight, 2);
  assert.equal(context.frames, 2);
  assert.deepEqual(json(context.colors), ['#0000ff', '#00ff00', '#ff0000']);
  assert.deepEqual(json(context.mcmeta), {
    animation:{
      width:2, height:2, frametime:3, interpolate:true,
      frames:[0, { index:1, time:7 }]
    },
    texture:{ blur:true }
  });
  const wire = JSON.stringify(context);
  assert.ok(!wire.includes('secret'), '上下文中不能出现用户路径或自定义数据');
  assert.ok(!wire.includes('layers'));
  assert.ok(!wire.includes('reference'));
  assert.ok(!wire.includes('data:image'), 'context 不回传图像');
});

await test('context 同页复用快照；忙碌时拒绝且不读取合成条带', async () => {
  const { env, tab, editor } = standardSetup();
  const first = await env.api.context();
  const firstId = first.sourceId;
  assert.equal(editor.buildCalls(), 1);
  const second = await env.api.context();
  assert.equal(editor.buildCalls(), 1, '同一份干净快照应复用内存');
  assert.match(second.sourceId, /^[0-9a-f]{32}$/);
  assert.notEqual(second.sourceId, firstId, '每次 context 都应生成新的随机 sourceId');
  editor.setBusy(true);
  await assert.rejects(env.api.context(), error => error.code === 'PW_MCP_BUSY' && /浮动选区/.test(error.message));
  assert.equal(editor.buildCalls(), 1, '忙碌时不能调用 buildStripCanvas');
  editor.setBusy(false);
  tab._dirty = true;
  await env.api.context();
  assert.equal(editor.buildCalls(), 2, '有未保存修改时 context 应重新拍摄');
});

await test('context 颜色数量遵守服务端 64 色上限', async () => {
  const env = setup();
  const tab = env.addTab({ sourceId:'many-colors', name:'多色纹理' });
  const pixels = makePixels(8, 9);
  for(let i = 0; i < 65; i++){
    setPixel(pixels, i * 4, i, (i * 3) & 255, (i * 7) & 255, 255);
  }
  env.attachEditor(tab, {
    width:8, height:9, frameWidth:8, frameHeight:9, frames:1,
    pixels, mcmeta:{}
  });
  const context = await env.api.context();
  assert.equal(context.colors.length, 64);
  context.colors.forEach(color => assert.match(color, /^#[0-9a-f]{6}$/));
});

await test('大图色频统计按 65,536 个均匀像素采样，不拖死 Map/sort', async () => {
  const env = setup();
  const tab = env.addTab({ sourceId:'large-colors', name:'大图' });
  const pixels = makePixels(512, 512);
  setPixel(pixels, 0, 255, 0, 0, 255);    // 像素 0：采样点
  setPixel(pixels, 4, 0, 255, 0, 255);    // 像素 1：不在 4 像素间隔的采样点上
  setPixel(pixels, 16, 0, 0, 255, 255);   // 像素 4：采样点
  env.attachEditor(tab, {
    width:512, height:512, frameWidth:512, frameHeight:512, frames:1,
    pixels, mcmeta:{}
  });
  const context = await env.api.context();
  assert.deepEqual(json(context.colors), ['#0000ff', '#ff0000']);
  assert.ok(!context.colors.includes('#00ff00'), '未采样的颜色不应进入上下文');
});

await test('没有 crypto 时拒绝生成 sourceId，不允许 Math.random 退化', async () => {
  const env = setup();
  const tab = env.addTab({ sourceId:'no-crypto', name:'无随机源' });
  const pixels = makePixels(1, 1);
  setPixel(pixels, 0, 1, 2, 3, 255);
  env.attachEditor(tab, {
    width:1, height:1, frameWidth:1, frameHeight:1, frames:1,
    pixels, mcmeta:{}
  });
  delete env.sandbox.crypto;
  await assert.rejects(env.api.context(), error =>
    error.code === 'PW_MCP_NO_CRYPTO' && /加密随机源/.test(error.message));
});

await test('context 对模组工作区列表明确引导打开画布', async () => {
  const env = setup();
  env.addTab({ kind:'mod-workspace', name:'模组工作区', payload:'ws1' });
  await assert.rejects(env.api.context(), error =>
    error.code === 'PW_MCP_OPEN_CANVAS' && /双击选中纹理打开画布/.test(error.message));
  assert.equal(env.opens.length, 0);
  assert.equal(env.canvases.length, 0);
});

await test('preview 原子应用到所有帧，alpha 不变，返回轻量元数据', async () => {
  const { env } = standardSetup();
  const context = await env.api.context();
  const result = await env.api.preview({
    sourceId:context.sourceId,
    variants:[{
      name:'冷色替换',
      colors:{ '#ff0000':'#112233', '#00ff00':'#445566' }
    }]
  });
  assert.deepEqual(json(Object.keys(result).sort()), ['count', 'previewId']);
  assert.equal(result.count, 1);
  assert.equal(typeof result.previewId, 'string');
  assert.equal(JSON.stringify(result).includes('data:image'), false);
  assert.equal(env.api.count(), 1);

  const fullCanvas = env.canvases.filter(canvas =>
    canvas.width === 4 && canvas.height === 2 && canvas._data && canvas._data.length === 32 && !canvas._thumb).at(-1);
  assert.ok(fullCanvas, '应生成完整条带候选图');
  const output = fullCanvas._data;
  assertRGB(output, 0, 0x11, 0x22, 0x33, 255);
  assertRGB(output, 4, 0x44, 0x55, 0x66, 128);
  assertRGB(output, 8, 0, 0, 255, 255);
  assertRGB(output, 12, 255, 0, 0, 0);       // 全透明像素的隐藏 RGB 保持
  assertRGB(output, 16, 0x11, 0x22, 0x33, 64); // 第二帧同样应用
  assertRGB(output, 20, 0, 0, 255, 255);
  assertRGB(output, 24, 0x44, 0x55, 0x66, 255);
  assertRGB(output, 28, 0x11, 0x22, 0x33, 255);
  assert.equal(fullCanvas.width, 4, '布局宽度保持');
  assert.equal(fullCanvas.height, 2, '布局高度保持');

  const change = env.events.filter(event => event.type === 'pw-mcp-previews-change').at(-1);
  assert.ok(change);
  assert.equal(change.detail.count, 1);
  assert.equal(change.detail.reason, 'preview');
  assert.equal(change.detail.previewId, result.previewId);
  assert.ok(env.toasts.some(message => message.includes('未写入原纹理')));

  const panel = env.document.body.children.find(child => child.id === 'pwMcpPreviewPanel');
  assert.ok(panel, '面板应已创建');
  assert.equal(panel.hidden, true, 'preview 不应自动打开/抢焦点');
  const badge = env.document.body.children.find(child => child.id === 'pwMcpPreviewBadge');
  assert.ok(badge);
  assert.equal(badge.hidden, false, '候选存在时应出现可见入口');
  assert.equal(
    env.document.head.children.some(child => child.id === 'pw-mcp-texture-css'),
    false,
    '样式已由 index 静态加载，模块不能动态重复注入'
  );
  assert.ok(panel.innerHTML.includes('原图'), '面板需要原图对照');
  assert.ok(panel.innerHTML.includes('候选'), '面板需要候选对照');
});

await test('openCandidate 复用 openTemporaryTexture，保留完整内存 mcmeta 且不自动写回', async () => {
  const { env } = standardSetup();
  const context = await env.api.context();
  await env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'候选 A', colors:{ '#ff0000':'#abcdef' } }]
  });
  const fullCanvas = env.canvases.filter(canvas =>
    canvas.width === 4 && canvas.height === 2 && canvas._data && !canvas._thumb).at(-1);
  const expectedURL = fullCanvas.toDataURL('image/png');
  const tab = await env.api.openCandidate(0);
  assert.ok(tab && tab.payload._temp);
  assert.equal(env.opens.length, 1, '只有显式打开候选才调用临时画布');
  const options = env.opens[0];
  assert.equal(options.name, '候选 A');
  assert.equal(options.url, expectedURL);
  assert.deepEqual(json(options.texSize), { w:2, h:2, frames:2 });
  assert.equal(options.anim, true);
  assert.deepEqual(json(options.mcmeta), fullMcmeta, '内存候选保留完整自定义段与动画元数据');
  assert.equal(env.api.count(), 1, '打开候选不自动保存/清理候选');
});

await test('单帧候选保留原稿自定义 animation/texture 段，不回传出站', async () => {
  const env = setup();
  const sourceMeta = {
    animation:{ frametime:2, custom:'x' },
    texture:{ blur:true },
    layers:[{ path:'C:/secret' }]
  };
  const tab = env.addTab({
    sourceId:'static1', name:'静态纹理',
    payload:{ id:'static1', name:'静态纹理', mcmeta:sourceMeta }
  });
  const pixels = makePixels(1, 1);
  setPixel(pixels, 0, 10, 20, 30, 255);
  env.attachEditor(tab, {
    width:1, height:1, frameWidth:1, frameHeight:1, frames:1,
    pixels, mcmeta:sourceMeta
  });
  const context = await env.api.context();
  assert.deepEqual(json(context.mcmeta), { animation:{ frametime:2 }, texture:{ blur:true } });
  assert.ok(!JSON.stringify(context).includes('secret'));
  await env.api.preview({ sourceId:context.sourceId, variants:[{ name:'静态候选', colors:{ '#0a141e':'#ffffff' } }] });
  await env.api.openCandidate(0);
  assert.deepEqual(json(env.opens[0].mcmeta), sourceMeta);
  assert.equal(env.opens[0].anim, false);
});

await test('工程/导入 mcmeta：保留自定义段和原稿布局，实时字段覆盖', async () => {
  const env = setup();
  const sourceMeta = {
    animation:{ width:2, height:2, frametime:5, frames:[0, 1], custom:'keep-animation' },
    texture:{ blur:false, custom:'keep-texture' },
    gui:{ scaling:{ type:'stretch' } },
    villager:{ hat:'minecraft:hat' },
    layers:[{ path:'C:/secret/layer.png' }]
  };
  const liveMeta = {
    animation:{ width:2, height:2, frametime:2, interpolate:true, frames:[1, 0] },
    texture:{ blur:true }
  };
  const tab = env.addTab({
    sourceId:'project1', name:'工程纹理',
    payload:{ id:'project1', name:'工程纹理', mcmeta:sourceMeta, modWorkspace:{ textureId:'demo:block/path' } }
  });
  const pixels = standardPixels();
  env.attachEditor(tab, {
    width:4, height:2, frameWidth:2, frameHeight:2, frames:2,
    pixels, mcmeta:liveMeta
  });
  const context = await env.api.context();
  assert.deepEqual(json(context.mcmeta), {
    animation:{ width:2, height:2, frametime:2, interpolate:true, frames:[1, 0] },
    texture:{ blur:true }
  });
  assert.ok(!JSON.stringify(context).includes('secret'));
  assert.ok(!JSON.stringify(context).includes('custom'));
  await env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'工程候选', colors:{ '#ff0000':'#010203' } }]
  });
  await env.api.openCandidate(0);
  assert.deepEqual(json(env.opens[0].mcmeta), {
    animation:{ width:2, height:2, frametime:2, interpolate:true, frames:[1, 0], custom:'keep-animation' },
    texture:{ blur:true, custom:'keep-texture' },
    gui:{ scaling:{ type:'stretch' } },
    villager:{ hat:'minecraft:hat' },
    layers:[{ path:'C:/secret/layer.png' }]
  });
});

await test('没有原稿 animation 时，不把编辑器默认 animation 带进候选', async () => {
  const env = setup();
  const tab = env.addTab({ sourceId:'plain1', name:'普通静态纹理' });
  const pixels = makePixels(1, 1);
  setPixel(pixels, 0, 9, 8, 7, 255);
  env.attachEditor(tab, {
    width:1, height:1, frameWidth:1, frameHeight:1, frames:1,
    pixels, mcmeta:{ animation:{ frametime:1 } }
  });
  const context = await env.api.context();
  assert.deepEqual(json(context.mcmeta), {});
  await env.api.preview({ sourceId:context.sourceId, variants:[{ name:'无动画', colors:{ '#090807':'#111111' } }] });
  await env.api.openCandidate(0);
  assert.deepEqual(json(env.opens[0].mcmeta), {});
});

await test('校验 1–4 候选、每个最多 64 映射，失败不替换已有候选', async () => {
  const { env } = standardSetup();
  const context = await env.api.context();
  await env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'保留候选', colors:{ '#ff0000':'#010203' } }]
  });
  const before = env.api.count();

  await assert.rejects(env.api.preview({
    sourceId:context.sourceId,
    variants:Array.from({ length:5 }, (_, index) => ({
      name:'超量 ' + index, colors:{ '#ff0000':'#010203' }
    }))
  }), /最多 4 个/);
  assert.equal(env.api.count(), before);

  const tooMany = {};
  for(let i = 0; i < 65; i++){
    tooMany['#' + i.toString(16).padStart(6, '0')] = '#ffffff';
  }
  await assert.rejects(env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'超量映射', colors:tooMany }]
  }), /最多 64 条/);
  assert.equal(env.api.count(), before);

  await assert.rejects(env.api.preview({
    sourceId:context.sourceId,
    variants:[
      { name:'合法', colors:{ '#ff0000':'#010203' } },
      { name:'非法', colors:{ red:'#ffffff' } }
    ]
  }), /无效颜色/);
  assert.equal(env.api.count(), before, '整批候选原子失败，不能留下半批');
});

await test('来源切换、编辑、过期、撤销都会拒绝旧快照', async () => {
  const { env, tab, editor } = standardSetup();
  const context = await env.api.context();
  let token = context.sourceId;

  await assert.rejects(env.api.preview({
    sourceId:'00000000',
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_SOURCE_CHANGED');
  assert.equal(env.api.count(), 0);

  tab._dirty = true;
  await assert.rejects(env.api.preview({
    sourceId:token,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_SOURCE_CHANGED');
  assert.equal(env.api.count(), 0);

  tab._dirty = false;
  token = (await env.api.context()).sourceId;
  editor.setBusy(true);
  await assert.rejects(env.api.preview({
    sourceId:token,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_BUSY');
  assert.equal(env.api.count(), 0, '忙碌时只是拒绝，不清空候选');
  editor.setBusy(false);

  await env.api.preview({
    sourceId:token,
    variants:[{ name:'保留', colors:{ '#ff0000':'#111111' } }]
  });
  assert.equal(env.api.count(), 1);
  const beforeRevoke = env.api.count();
  const revoked = env.api.revoke();
  assert.deepEqual(json(revoked), { revoked:true, count:beforeRevoke });
  assert.equal(env.api.count(), beforeRevoke, 'revoke 保留已生成候选供用户查看');
  const last = env.events.filter(event => event.type === 'pw-mcp-previews-change').at(-1);
  assert.equal(last.detail.reason, 'revoke');
  assert.equal(last.detail.count, beforeRevoke);
  await assert.rejects(env.api.preview({
    sourceId:token,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_NO_CONTEXT');

  token = (await env.api.context()).sourceId;
  env.advance(120001);
  await assert.rejects(env.api.preview({
    sourceId:token,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_STALE');
});

await test('卡片保存或恢复原图后旧快照失效', async () => {
  const { env, tab } = standardSetup();
  const context = await env.api.context();
  tab.payload.full = 'data:image/png;base64,AA==';
  await assert.rejects(env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_SOURCE_CHANGED' && /卡片/.test(error.message));
  assert.equal(env.api.count(), 0);
});

await test('编辑器报告 dirty 时当前快照失效；生成中的 revoke 不产出候选', async () => {
  const { env, tab, editor } = standardSetup();
  const context = await env.api.context();
  assert.equal(env.messageListeners.length, 1);
  env.messageListeners[0]({
    data:{ __pwCtex:1, type:'dirty' },
    source:tab._frame.contentWindow
  });
  await assert.rejects(env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'x', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_REVOKED');

  const refreshed = await env.api.context();
  env.setOnToDataURL(() => {
    env.setOnToDataURL(null);
    env.api.revoke();
  });
  await assert.rejects(env.api.preview({
    sourceId:refreshed.sourceId,
    variants:[{ name:'会被撤销', colors:{ '#ff0000':'#111111' } }]
  }), error => error.code === 'PW_MCP_REVOKED');
  assert.equal(env.api.count(), 0, '撤销时正在处理的候选不能落进面板');
  editor.setBusy(false);
});

await test('open 只显示面板不抢焦点；关闭后可见入口回到徽标', async () => {
  const { env } = standardSetup();
  const document = env.document;
  const context = await env.api.context();
  await env.api.preview({
    sourceId:context.sourceId,
    variants:[{ name:'面板候选', colors:{ '#ff0000':'#111111' } }]
  });
  const panel = document.body.children.find(child => child.id === 'pwMcpPreviewPanel');
  const badge = document.body.children.find(child => child.id === 'pwMcpPreviewBadge');
  assert.equal(panel.hidden, true);
  assert.equal(env.api.open(), true);
  assert.equal(panel.hidden, false);
  assert.equal(badge.hidden, true, '面板打开时徽标收起');
  assert.equal(document.activeElement, null, 'open 不自动抢焦点');
  env.api.close();
  assert.equal(panel.hidden, true);
  assert.equal(badge.hidden, false);
  assert.ok(panel.innerHTML.includes('面板候选'));
  assert.ok(panel.innerHTML.includes('不会自动写回原纹理'));
});

const missing = [];
if(!fs.existsSync(MODULE_PATH)) missing.push(MODULE_PATH);
if(!fs.existsSync(CSS_PATH)) missing.push(CSS_PATH);
if(missing.length){
  console.error('缺少文件：' + missing.join(', '));
  process.exitCode = 1;
}else{
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if(failures.length){
    console.error('失败用例：\n- ' + failures.join('\n- '));
    process.exitCode = 1;
  }
}

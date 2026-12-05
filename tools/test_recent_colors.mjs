#!/usr/bin/env node
/**
 * 最近颜色宿主 / 取色器专项测试。
 * 直接读取当前 src/shell/recent-colors.js 与 src/shell/editors.js，不依赖 GUI。
 * 用法：node tools/test_recent_colors.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RECENT_PATH = path.join(ROOT, 'src/shell/recent-colors.js');
const EDITORS_PATH = path.join(ROOT, 'src/shell/editors.js');
const RECENT_SRC = fs.readFileSync(RECENT_PATH, 'utf8');
const EDITORS_SRC = fs.readFileSync(EDITORS_PATH, 'utf8');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) pass++;
  else { fail++; failures.push(name + (extra ? '  → ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected));
}

const KEY = 'pixelWorkshop_recentColors_v1';
const MODE_KEY = 'pixelWorkshop_recentColorsMode_v1';
const EVENT = 'pw-recent-colors-change';

/* 按函数名截取真实源码（跳过字符串 / 模板 / 注释 / 正则花括号）。 */
function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  const brace = src.indexOf('{', start);
  let depth = 0, quote = null, escape = false, lineComment = false, blockComment = false;
  for (let i = brace; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i++; } continue; }
    if (quote) {
      if (escape) { escape = false; continue; }
      if (c === '\\') { escape = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; i++; continue; }
    if (c === '/' && n === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('函数 ' + name + ' 括号不完整');
}

/* 截取 editors.js 中某个 document.addEventListener(...) 调用。 */
function extractListenerCall(src, eventName, fromIndex = 0) {
  const needle = "document.addEventListener('" + eventName + "'";
  const start = src.indexOf(needle, fromIndex);
  if (start < 0) throw new Error('找不到监听：' + eventName);
  const open = src.indexOf('(', start);
  let depth = 0, quote = null, escape = false, lineComment = false, blockComment = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (lineComment) { if (c === '\n') lineComment = false; continue; }
    if (blockComment) { if (c === '*' && n === '/') { blockComment = false; i++; } continue; }
    if (quote) {
      if (escape) { escape = false; continue; }
      if (c === '\\') { escape = true; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && n === '/') { lineComment = true; i++; continue; }
    if (c === '/' && n === '*') { blockComment = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) {
        const semi = src.indexOf(';', i);
        return src.slice(start, semi >= 0 ? semi + 1 : i + 1);
      }
    }
  }
  throw new Error('监听调用括号不完整：' + eventName);
}

/* ---------------- src/shell/recent-colors.js ---------------- */
function makeRecentEnv(store, options = {}) {
  const failWrite = new Set(options.failWrite || []);
  const calls = { get: [], set: [] };
  const documentEvents = [];
  const windowListeners = Object.create(null);
  const localStorage = {
    getItem(key) {
      calls.get.push(key);
      return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null;
    },
    setItem(key, value) {
      calls.set.push([key, String(value)]);
      if (failWrite.has(key)) throw new Error('storage write failed');
      store[key] = String(value);
    }
  };
  class Event {
    constructor(type, init) { this.type = type; Object.assign(this, init || {}); }
  }
  const document = {
    dispatchEvent(ev) { documentEvents.push(ev.type); }
  };
  const window = {
    addEventListener(type, fn) { windowListeners[type] = fn; }
  };
  const sandbox = { console, window, document, localStorage, Event };
  vm.createContext(sandbox);
  vm.runInContext(RECENT_SRC, sandbox, { filename: 'recent-colors.js' });
  return {
    api: window.PWRecentColors,
    store,
    calls,
    documentEvents,
    windowListeners,
    localStorage,
    sandbox
  };
}

{
  /* v1 兼容：6 位颜色 normalize、去重、保留首次出现顺序、限制 12 个 */
  const store = {};
  store[KEY] = JSON.stringify([
    '#FFFFFF', '#ffffff', '#000000', 'red', '#123456', '#123456',
    '#ABCDEF', '#abcdef', '#010203', '#040506', '#070809', '#0A0B0C',
    '#0D0E0F', '#101112', '#131415', '#161718', '#191A1B', 123, null
  ]);
  const env = makeRecentEnv(store);
  const expected = [
    '#ffffff', '#000000', '#123456', '#abcdef', '#010203', '#040506',
    '#070809', '#0a0b0c', '#0d0e0f', '#101112', '#131415', '#161718'
  ];
  eq('v1 兼容：规范化、去重、截断 12', env.api.colors(), expected);
  const copy = env.api.colors();
  copy[0] = '#999999';
  eq('colors() 返回副本，不污染内部', env.api.colors(), expected);
  eq('v1 配置 limit=12', env.api.config().limit, 12);

  const broken = makeRecentEnv({ [KEY]: '{bad json', [MODE_KEY]: 'bogus' });
  eq('v1 损坏 JSON 安全回退为空', broken.api.colors(), []);
  eq('v1 非法模式回退 persistent', broken.api.config().mode, 'persistent');
}

{
  /* persistent：写穿 localStorage，重建实例恢复 */
  const store = {};
  const first = makeRecentEnv(store);
  first.api.remember('#111111');
  const second = first.api.remember('#222222');
  eq('persistent remember 前插', second, ['#222222', '#111111']);
  eq('persistent remember 去重并前移', first.api.remember('#111111'), ['#111111', '#222222']);
  eq('persistent 写回 localStorage', JSON.parse(store[KEY]), ['#111111', '#222222']);
  ok('persistent 变更派发宿主事件', first.documentEvents.includes(EVENT));

  const rebuilt = makeRecentEnv(store);
  eq('persistent 重建恢复历史', rebuilt.api.colors(), ['#111111', '#222222']);
  eq('persistent 重建模式', rebuilt.api.config().mode, 'persistent');
}

{
  /* session：新实例从空开始，不读 persistent 表也不污染它 */
  const store = {};
  store[KEY] = JSON.stringify(['#111111']);
  const first = makeRecentEnv(store);
  eq('session 切换前 persistent 可见', first.api.colors(), ['#111111']);
  const cfg = first.api.setMode('session');
  eq('session setMode 返回模式', cfg.mode, 'session');
  eq('session 新启为空', first.api.colors(), []);
  eq('session 模式写入 localStorage', store[MODE_KEY], 'session');
  eq('session remember 只进会话', first.api.remember('#abcdef'), ['#abcdef']);
  eq('session 不写 persistent 表', JSON.parse(store[KEY]), ['#111111']);

  const rebuilt = makeRecentEnv(store);
  eq('session 重建模式仍为 session', rebuilt.api.config().mode, 'session');
  eq('session 重建后仍为空', rebuilt.api.colors(), []);
}

{
  /* off：不读、不写历史；切回 persistent 后原历史重新可见 */
  const store = {};
  store[KEY] = JSON.stringify(['#111111', '#222222']);
  const env = makeRecentEnv(store);
  eq('off 切换前历史可见', env.api.colors(), ['#111111', '#222222']);
  eq('off setMode 返回模式', env.api.setMode('off').mode, 'off');
  eq('off 模式颜色为空', env.api.colors(), []);
  const rawBefore = store[KEY];
  eq('off remember 返回空且不改历史', env.api.remember('#abcdef'), []);
  eq('off 不写 persistent 表', store[KEY], rawBefore);
  eq('off 模式写入 localStorage', store[MODE_KEY], 'off');

  env.api.setMode('persistent');
  eq('off 切回 persistent 后历史恢复可见', env.api.colors(), ['#111111', '#222222']);
}

{
  /* 跨窗口已提交的新版本优先于本实例旧表 */
  const store = {};
  store[KEY] = JSON.stringify(['#111111']);
  const env = makeRecentEnv(store);
  store[KEY] = JSON.stringify(['#222222', '#333333']); // 另一个窗口直接写入，尚无 storage 事件
  const result = env.api.remember('#444444');
  eq('remember 前先刷新同源新版本', result, ['#444444', '#222222', '#333333']);
  eq('跨窗口更新写回结果', JSON.parse(store[KEY]), ['#444444', '#222222', '#333333']);

  store[KEY] = JSON.stringify(['#555555']);
  env.windowListeners.storage({ key: KEY, storageArea: env.localStorage });
  eq('storage 事件刷新跨窗口历史', env.api.colors(), ['#555555']);
}

{
  /* localStorage 写失败：内存回退，不抛错；模式写失败也保持当前模式 */
  const store = {};
  store[KEY] = JSON.stringify(['#111111']);
  const env = makeRecentEnv(store, { failWrite: [KEY] });
  let threw = false, out = null;
  try { out = env.api.remember('#222222'); } catch (_) { threw = true; }
  ok('persistent 写失败不抛错', threw === false);
  eq('persistent 写失败内存回退', out, ['#222222', '#111111']);
  eq('persistent 写失败 colors 仍可用', env.api.colors(), ['#222222', '#111111']);
  eq('persistent 写失败不破坏磁盘旧值', store[KEY], JSON.stringify(['#111111']));
  eq('写失败后继续 remember 仍走内存', env.api.remember('#333333'), ['#333333', '#222222', '#111111']);

  const modeStore = {};
  const modeEnv = makeRecentEnv(modeStore, { failWrite: [MODE_KEY] });
  modeEnv.api.setMode('session');
  eq('模式写失败仍切换内存模式', modeEnv.api.config().mode, 'session');
  modeStore[MODE_KEY] = 'persistent';
  modeEnv.windowListeners.storage({ key: MODE_KEY, storageArea: modeEnv.localStorage });
  eq('模式写失败后本地模式不被旧值覆盖', modeEnv.api.config().mode, 'session');
}

/* ---------------- editors.js：宿主事件转发不写画笔 ---------------- */
{
  const listenerSrc = extractListenerCall(EDITORS_SRC, EVENT, EDITORS_SRC.indexOf('function embeddedColorPickerScript'));
  ok('editors.js 存在宿主事件转发', listenerSrc.includes('for(const tab of S.tabs)') && listenerSrc.includes('dispatchEvent'));
  ok('宿主事件转发不写画笔/历史', !/setBrush|setColor|remember\s*\(/.test(listenerSrc));
  const docA = { events: [], dispatchEvent(ev) { this.events.push(ev.type); } };
  const docB = { events: [], dispatchEvent(ev) { this.events.push(ev.type); } };
  const pluginDoc = { events: [], dispatchEvent(ev) { this.events.push(ev.type); } };
  const S = {
    tabs: [
      { _frame: { contentDocument: docA } },
      { _frame: { contentDocument: docB } },
      { _frame: { contentDocument: pluginDoc }, _pluginFrame: {} },
      { _frame: null },
      { _frame: { contentDocument: null } }
    ]
  };
  const select = { value: 'persistent' };
  let brushWrites = 0;
  let rememberCalls = 0;
  const listeners = Object.create(null);
  class Event {
    constructor(type, init) { this.type = type; Object.assign(this, init || {}); }
  }
  const sandbox = {
    console,
    S,
    Event,
    document: { addEventListener(type, fn) { listeners[type] = fn; } },
    $: selector => selector === '#setRecentColors' ? select : null,
    PWRecentColors: {
      config: () => ({ mode: 'off', limit: 12 }),
      remember: () => { rememberCalls++; }
    },
    setBrush: () => { brushWrites++; },
    setColor: () => { brushWrites++; }
  };
  vm.createContext(sandbox);
  vm.runInContext(listenerSrc, sandbox, { filename: 'editors-recent-listener.js' });
  ok('宿主事件监听已注册', typeof listeners[EVENT] === 'function');
  listeners[EVENT]();

  eq('切页事件转发到普通编辑器 A', docA.events, [EVENT]);
  eq('切页事件转发到普通编辑器 B', docB.events, [EVENT]);
  eq('插件面板 iframe 不转发', pluginDoc.events, []);
  eq('切页事件更新模式选择框', select.value, 'off');
  eq('切页事件不写画笔', brushWrites, 0);
  eq('切页事件不调用 remember', rememberCalls, 0);
}

/* ---------------- editors.js：注入 picker 小型 DOM stub ---------------- */
function createElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    type: '',
    value: '',
    className: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    isConnected: false,
    dataset: {},
    attributes: {},
    style: {},
    children: [],
    parentElement: null,
    listeners: Object.create(null),
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(ev) {
      ev.target = this;
      (this.events || (this.events = [])).push(ev);
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
      if (name === 'id') this.id = String(value);
      if (name === 'type') this.type = String(value);
      if (name.startsWith('data-')) {
        const key = name.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
        this.dataset[key] = String(value);
      }
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    },
    appendChild(child) {
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    },
    remove() {
      this.isConnected = false;
      if (this.parentElement) {
        const index = this.parentElement.children.indexOf(this);
        if (index >= 0) this.parentElement.children.splice(index, 1);
      }
    },
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
    },
    focus() { this.focused = true; },
    select() { this.selected = true; },
    setPointerCapture() {},
    releasePointerCapture() {},
    closest(selector) { return matches(this, selector) ? this : null; },
    contains(node) { return node === this || this.children.includes(node); },
    querySelector(selector) { return findChild(this, selector); },
    querySelectorAll(selector) { return findAllChildren(this, selector); }
  };
  return el;
}
function matches(el, selector) {
  if (!el) return false;
  if (selector === 'i') return el.tagName === 'I';
  if (selector === 'input[type="color"]') return el.tagName === 'INPUT' && el.type === 'color';
  if (selector === 'input') return el.tagName === 'INPUT';
  if (selector[0] === '.') return String(el.className).split(/\s+/).includes(selector.slice(1));
  if (selector[0] === '#') return el.id === selector.slice(1);
  return false;
}
function findChild(root, selector) {
  for (const child of root.children) {
    if (matches(child, selector)) return child;
    const nested = findChild(child, selector);
    if (nested) return nested;
  }
  return null;
}
function findAllChildren(root, selector) {
  const out = [];
  for (const child of root.children) {
    if (matches(child, selector)) out.push(child);
    out.push(...findAllChildren(child, selector));
  }
  return out;
}
function makePickerParts() {
  const sv = createElement('div');
  sv.className = 'epc-sv';
  sv._rect = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
  const svDot = createElement('i');
  sv.appendChild(svDot);

  const hue = createElement('div');
  hue.className = 'epc-hue';
  hue._rect = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
  const hueDot = createElement('i');
  hue.appendChild(hueDot);

  const hexIn = createElement('input');
  hexIn.type = 'text';
  const rr = createElement('input');
  const gg = createElement('input');
  const bb = createElement('input');
  const prev = createElement('span');
  const chips = createElement('div');
  const chipsRow = createElement('div');
  chipsRow.appendChild(chips);
  const close = createElement('button');
  return { sv, svDot, hue, hueDot, hexIn, rr, gg, bb, prev, chips, close };
}
function makePickerDiv() {
  const pop = createElement('div');
  const parts = makePickerParts();
  pop._rect = { left: 0, top: 0, width: 232, height: 180, right: 232, bottom: 180 };
  pop.querySelector = selector => {
    if (selector === '.epc-sv') return parts.sv;
    if (selector === '.epc-hue') return parts.hue;
    if (selector === '.epc-hex input') return parts.hexIn;
    if (selector === '.epc-rgb input') return parts.rr;
    if (selector === '.epc-prev') return parts.prev;
    if (selector === '.epc-chips') return parts.chips;
    if (selector === '.epc-x') return parts.close;
    return findChild(pop, selector);
  };
  pop.querySelectorAll = selector => selector === '.epc-rgb input' ? [parts.rr, parts.gg, parts.bb] : [];
  pop.contains = node => node === pop || [
    parts.sv, parts.svDot, parts.hue, parts.hueDot, parts.hexIn,
    parts.rr, parts.gg, parts.bb, parts.prev, parts.chips, parts.close
  ].includes(node);
  return pop;
}

function makePickerEnv() {
  const documentListeners = Object.create(null);
  const head = createElement('head');
  const body = createElement('body');
  const inputs = new Map();
  const recent = {
    list: ['#111111'],
    calls: [],
    config() { return { mode: 'persistent', limit: 12 }; },
    colors() { return this.list.slice(); },
    remember(hex) {
      this.calls.push(hex);
      this.list = [hex, ...this.list.filter(h => h !== hex)].slice(0, 12);
      return this.list.slice();
    }
  };
  const document = {
    head,
    body,
    activeElement: null,
    addEventListener(type, fn) {
      (documentListeners[type] || (documentListeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const list = documentListeners[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    createElement(tag) { return tag === 'div' ? makePickerDiv() : createElement(tag); },
    querySelector(selector) {
      const match = /#([\w-]+)/.exec(selector);
      return match ? inputs.get(match[1]) || null : null;
    },
    dispatchEvent(ev) { (this.events || (this.events = [])).push(ev); }
  };
  const window = {
    parent: { PWRecentColors: recent },
    addEventListener() {},
    removeEventListener() {}
  };
  class Event {
    constructor(type, init) { this.type = type; Object.assign(this, init || {}); }
  }
  const sandbox = {
    console,
    document,
    window,
    Event,
    innerWidth: 1000,
    innerHeight: 800
  };
  vm.createContext(sandbox);
  const source = extractFunction(EDITORS_SRC, 'embeddedColorPickerBootstrap');
  vm.runInContext('(' + source + ')();', sandbox, { filename: 'embedded-color-picker.js' });

  function addAnchor(id, value, noRecent) {
    const input = createElement('input');
    input.id = id;
    input.type = 'color';
    input.value = value;
    input.isConnected = true;
    input._rect = { left: 10, top: 10, width: 60, height: 20, right: 70, bottom: 30 };
    if (noRecent) input.setAttribute('data-pw-no-recent', '1');
    inputs.set(id, input);
    body.appendChild(input);
    return input;
  }
  function dispatchDocument(type, ev) {
    const list = (documentListeners[type] || []).slice();
    for (const fn of list) {
      if (!(documentListeners[type] || []).includes(fn)) continue;
      fn(ev);
    }
  }
  function open(anchor) {
    const ev = {
      type: 'pointerdown',
      target: anchor,
      button: 0,
      preventDefault() {},
      stopPropagation() {}
    };
    dispatchDocument('pointerdown', ev);
    return body.children[body.children.length - 1];
  }
  function fire(el, type, x, y, pointerId = 1) {
    const ev = {
      type,
      target: el,
      button: 0,
      isPrimary: true,
      pointerId,
      clientX: x,
      clientY: y,
      preventDefault() {},
      stopPropagation() {}
    };
    for (const fn of (el.listeners[type] || []).slice()) fn(ev);
    return ev;
  }
  return { document, window, recent, inputs, addAnchor, open, fire, body };
}
function countEvents(el, type) {
  return (el.events || []).filter(ev => ev.type === type).length;
}

{
  /* 拖动松手：input 预览，pointerup 只提交一次 change + remember */
  const env = makePickerEnv();
  const anchor = env.addAnchor('picker', '#000000');
  const pop = env.open(anchor);
  const sv = pop.querySelector('.epc-sv');
  env.fire(sv, 'pointerdown', 50, 50);
  env.fire(sv, 'pointermove', 100, 0);
  ok('拖动中只派发 input 预览', countEvents(anchor, 'input') >= 2 && countEvents(anchor, 'change') === 0,
    'input=' + countEvents(anchor, 'input') + ' change=' + countEvents(anchor, 'change'));
  env.fire(sv, 'pointerup', 100, 0);
  eq('松手后提交一次 change', countEvents(anchor, 'change'), 1);
  eq('松手颜色正确', anchor.value, '#ff0000');
  eq('松手 remember 一次', env.recent.calls, ['#ff0000']);
}

{
  /* pointercancel：恢复起始颜色，不提交、不记历史 */
  const env = makePickerEnv();
  const anchor = env.addAnchor('cancel', '#000000');
  const pop = env.open(anchor);
  const sv = pop.querySelector('.epc-sv');
  env.fire(sv, 'pointerdown', 50, 50);
  env.fire(sv, 'pointermove', 100, 0);
  env.fire(sv, 'pointercancel', 100, 0);
  eq('取消不派发 change', countEvents(anchor, 'change'), 0);
  eq('取消恢复起始颜色', anchor.value, '#000000');
  eq('取消不记历史', env.recent.calls, []);
}

{
  /* data-pw-no-recent：仍提交 change，但跳过历史 */
  const env = makePickerEnv();
  const anchor = env.addAnchor('noRecent', '#000000', true);
  const pop = env.open(anchor);
  const sv = pop.querySelector('.epc-sv');
  env.fire(sv, 'pointerdown', 50, 50);
  env.fire(sv, 'pointermove', 100, 0);
  env.fire(sv, 'pointerup', 100, 0);
  eq('no-recent 仍提交 change', countEvents(anchor, 'change'), 1);
  eq('no-recent 颜色提交', anchor.value, '#ff0000');
  eq('no-recent 不记历史', env.recent.calls, []);
}

{
  /* HEX change 也走提交 + 历史，3 位会被展开 */
  const env = makePickerEnv();
  const anchor = env.addAnchor('hexInput', '#000000');
  const pop = env.open(anchor);
  const hexIn = pop.querySelector('.epc-hex input');
  hexIn.value = '#123456';
  for (const fn of (hexIn.listeners.change || []).slice()) fn();
  eq('HEX change 提交颜色', anchor.value, '#123456');
  eq('HEX change 派发一次 change', countEvents(anchor, 'change'), 1);
  eq('HEX change 记历史', env.recent.calls, ['#123456']);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) {
  console.error('\nFailures:');
  failures.forEach(item => console.error(' - ' + item));
  process.exit(1);
}

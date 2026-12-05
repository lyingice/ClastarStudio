#!/usr/bin/env node
/**
 * 画布色卡 / 最近颜色回归测试。
 * 直接解码当前 src/embedded/ctex.js 的内嵌 HTML，不依赖 tools/.decoded/ctex.html。
 * 用法：node tools/test_canvas_palette.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

/* ---------------- 真实载荷 ---------------- */
function decodeCtex() {
  const raw = fs.readFileSync(path.join(ROOT, 'src/embedded/ctex.js'), 'utf8');
  const m = /window\.EMBEDDED_SOURCES\["ctex"\]\s*=\s*"([A-Za-z0-9+/=\s]+)"/.exec(raw);
  if (!m) throw new Error('ctex.js: 找不到 EMBEDDED_SOURCES["ctex"] base64 负载');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8');
}
function between(src, start, end) {
  const a = src.indexOf(start);
  if (a < 0) throw new Error('缺少起始标记：' + start);
  const b = src.indexOf(end, a + start.length);
  if (b < 0) throw new Error('缺少结束标记：' + end);
  return src.slice(a + start.length, b);
}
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

const html = decodeCtex();
ok('解码载荷为完整 HTML', /^<!DOCTYPE html>/i.test(html) && html.includes('</html>'));
ok('载荷包含真实画布脚本', html.includes('window.PW = {'));

/* ---------------- <script> 语法 ---------------- */
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
ok('找到内联 <script>', scripts.length > 0);
scripts.forEach((body, i) => {
  try {
    new vm.Script(body, { filename: 'ctex-inline-' + i + '.js' });
    ok('内联脚本 #' + i + ' vm 语法', true);
  } catch (e) {
    ok('内联脚本 #' + i + ' vm 语法', false, e.message);
  }
});
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctex-check-'));
  try {
    scripts.forEach((body, i) => {
      const file = path.join(dir, 'inline-' + i + '.js');
      fs.writeFileSync(file, body, 'utf8');
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    });
    ok('node --check 内联脚本', true);
  } catch (e) {
    ok('node --check 内联脚本', false, (e.stderr && e.stderr.toString()) || e.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 工具 ---------------- */
const RECENT_LS = 'pixelWorkshop_recentColors_v1';
const PALETTE_MIME = 'application/x-pw-palette-swatch';
function normHex(v) {
  const h = String(v || '').replace('#', '');
  return /^[0-9a-f]{6}$/i.test(h) ? '#' + h.toLowerCase() : null;
}
function hx(h) {
  h = String(h || '').replace('#', '');
  if (h.length !== 6) return [0, 0, 0];
  return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
}
function hexOf(c) {
  return '#' + c.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}
function makeClassList() {
  const set = new Set();
  return {
    add(...names) { names.forEach(n => set.add(n)); },
    remove(...names) { names.forEach(n => set.delete(n)); },
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      return on;
    },
    contains(name) { return set.has(name); },
    _set: set
  };
}
function makeButton(index) {
  const listeners = Object.create(null);
  return {
    dataset: index === undefined ? {} : { palIndex: String(index), palRender: '0' },
    classList: makeClassList(),
    draggable: false,
    isConnected: true,
    style: { setProperty(k, v) { this[k] = v; } },
    title: '',
    type: '',
    onclick: null,
    oncontextmenu: null,
    onkeydown: null,
    setAttribute(k, v) { this[k] = String(v); },
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    dispatch(type, event) { (listeners[type] || []).slice().forEach(fn => fn(event)); },
    focus() { this.focused = true; },
    select() { this.selected = true; }
  };
}
function makePaletteBox(buttons) {
  return { children: buttons, isConnected: true, dataset: { palRender: '0' } };
}
function makeDataTransfer() {
  const data = Object.create(null);
  return {
    types: [],
    effectAllowed: '',
    dropEffect: '',
    data,
    setData(type, value) { if (!this.types.includes(type)) this.types.push(type); data[type] = String(value); },
    getData(type) { return data[type] || ''; }
  };
}
function event(dt) {
  return {
    dataTransfer: dt,
    preventDefault() { this.prevented = true; },
    stopPropagation() { this.stopped = true; }
  };
}

/* ---------------- 色卡拖动 / 改色 ---------------- */
const paletteSrc = between(html, '/* PW_PALETTE_DRAG_BEGIN */', '/* PW_PALETTE_DRAG_END */');
ok('色卡拖动代码来自真实载荷', paletteSrc.includes('PALETTE_DRAG_MIME') && paletteSrc.includes('validatePaletteDrop'));

function makePaletteSandbox() {
  const clock = { now: 1000 };
  const palette = { id: 'p1', colors: ['#aa0000', '#00bb00', '#0000cc', '#ffff00'] };
  let active = palette;
  const calls = { setColor: [], setBgColor: [], save: 0, render: 0, toast: [], pick: 0, remove: 0, edit: 0 };
  const editEls = {
    '#palEditColor': { value: '#000000', focus() {}, select() {} },
    '#palEditHex': { value: '#000000', focus() {}, select() {} },
    '#palEditRow': { style: { display: 'none' } }
  };
  const document = { createElement() { return makeButton(); } };
  const ctx = {
    console,
    document,
    palette,
    calls,
    editEls,
    palSelected: 1,
    normHex,
    hx,
    setColor(c) { calls.setColor.push(c); },
    setBgColor(c) { calls.setBgColor.push(c); },
    activePalette() { return active; },
    savePalettes() { calls.save++; },
    renderPalette() { calls.render++; },
    toast(m) { calls.toast.push(m); },
    Date: { now() { return clock.now; } },
    $: s => editEls[s] || null
  };
  vm.createContext(ctx);
  vm.runInContext(paletteSrc, ctx, { filename: 'ctex-palette.js' });
  return { ctx, palette, calls, clock, editEls, setActive(next) { active = next; } };
}

{
  const t = makePaletteSandbox();
  const direct = t.ctx.paletteDragPayload(t.palette, 1, 'drag-token-1');
  eq('拖动载荷带 v2 token、色卡 ID 和索引', direct,
    { v: 2, paletteId: 'p1', from: 1, color: '#00bb00', token: 'drag-token-1' });
  eq('无效起始索引不生成载荷', t.ctx.paletteDragPayload(t.palette, 9, 'drag-token-1'), null);

  eq('drop 校验同色卡有效索引', t.ctx.validatePaletteDrop(t.palette, direct, 3),
    { from: 1, to: 3, color: '#00bb00' });
  eq('drop 拒绝其他色卡 ID', t.ctx.validatePaletteDrop(t.palette, { ...direct, paletteId: 'p2' }, 3), null);
  eq('drop 拒绝无效来源索引', t.ctx.validatePaletteDrop(t.palette, { ...direct, from: 9 }, 3), null);
  eq('drop 拒绝无效目标索引', t.ctx.validatePaletteDrop(t.palette, direct, 9), null);
  eq('drop 拒绝颜色不匹配的陈旧载荷', t.ctx.validatePaletteDrop(t.palette, { ...direct, color: '#000000' }, 3), null);
  eq('drop 拒绝同位置', t.ctx.validatePaletteDrop(t.palette, direct, 1), null);

  eq('向后拖动 splice 语义', t.ctx.paletteReorder(['#a', '#b', '#c', '#d'], 0, 2), ['#b', '#c', '#a', '#d']);
  eq('向前拖动 splice 语义', t.ctx.paletteReorder(['#a', '#b', '#c', '#d'], 2, 0), ['#c', '#a', '#b', '#d']);
  eq('同位置不产生新顺序', t.ctx.paletteReorder(['#a', '#b'], 0, 0), null);

  /* 选中高亮按索引映射，[A,B,A,C] 的第二个 A 不会被 indexOf 拉到开头 */
  eq('选中索引随源色块移动', t.ctx.paletteMoveIndex(1, 1, 3), 3);
  eq('选中索引随向后插入左移', t.ctx.paletteMoveIndex(2, 0, 2), 1);
  eq('选中索引随向前插入右移', t.ctx.paletteMoveIndex(2, 3, 1), 3);
  eq('重复颜色重排顺序', t.ctx.paletteReorder(['#aa0000', '#00bb00', '#aa0000', '#0000cc'], 3, 1),
    ['#aa0000', '#0000cc', '#00bb00', '#aa0000']);
  eq('重复颜色选中原索引 2 映射到 3', t.ctx.paletteMoveIndex(2, 3, 1), 3);

  const sw = t.ctx.paletteSwatch('#112233', '测试', () => t.calls.pick++, () => t.calls.remove++, () => t.calls.edit++);
  const click = { shiftKey: false, detail: 1, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  sw.onclick(click);
  eq('点色只设置画笔', t.calls.setColor.at(-1), [17, 34, 51]);
  eq('点色回调保留选中', t.calls.pick, 1);
  sw.onclick({ shiftKey: true, detail: 1, preventDefault() {}, stopPropagation() {} });
  eq('Shift+点击设置背景色', t.calls.setBgColor.at(-1), [17, 34, 51]);
  ok('色块不再绑定双击改色', sw.ondblclick === undefined || sw.ondblclick === null);
  sw.oncontextmenu({ shiftKey: false, preventDefault() {}, stopPropagation() {} });
  eq('普通右键删除仍保留', t.calls.remove, 1);
  const setBeforeShiftEdit = t.calls.setColor.length;
  const removeBeforeShiftEdit = t.calls.remove;
  const editBeforeShiftEdit = t.calls.edit;
  sw.oncontextmenu({ shiftKey: true, preventDefault() {}, stopPropagation() {} });
  eq('Shift+右键打开改色', t.calls.edit, editBeforeShiftEdit + 1);
  eq('Shift+右键不删除', t.calls.remove, removeBeforeShiftEdit);
  eq('Shift+右键不设置画笔', t.calls.setColor.length, setBeforeShiftEdit);
  sw.onkeydown({ key: 'F2', preventDefault() {}, stopPropagation() {} });
  eq('F2 打开改色', t.calls.edit, editBeforeShiftEdit + 2);
  eq('F2 不设置画笔', t.calls.setColor.length, setBeforeShiftEdit);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  t.ctx.palSelected = 1;
  const brushBeforeShow = t.calls.setColor.length;
  t.ctx.showPaletteEdit(1);
  eq('改色入口不设置画笔', t.calls.setColor.length, brushBeforeShow);
  eq('改色行显示', t.editEls['#palEditRow'].style.display, 'flex');
  eq('改色行读入当前颜色', t.editEls['#palEditHex'].value, '#00bb00');
  const brushBeforeEdit = t.calls.setColor.length;
  const saveBeforeEdit = t.calls.save;
  t.editEls['#palEditHex'].value = '#123456';
  t.ctx.applyPaletteEdit();
  eq('改色只改色卡颜色', t.palette.colors[1], '#123456');
  eq('改色保留选中高亮', t.ctx.palSelected, 1);
  eq('改色不改画笔', t.calls.setColor.length, brushBeforeEdit);
  ok('改色写入色卡存储', t.calls.save > saveBeforeEdit);
  eq('改色完成后收起行', t.editEls['#palEditRow'].style.display, 'none');

  /* 拖动排序：同一 palette 对象/ID，独立 MIME，实际目标索引 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  t.ctx.palSelected = 1;
  const buttons = [0, 1, 2, 3].map(i => makeButton(i));
  const box = makePaletteBox(buttons);
  t.ctx.bindPaletteDrag(box);
  const dt = makeDataTransfer();
  const start = event(dt);
  buttons[0].dispatch('dragstart', start);
  ok('拖动使用独立 MIME', dt.types.includes(PALETTE_MIME) && !dt.types.includes('text/plain'), JSON.stringify(dt.types));
  ok('拖动阻止冒泡到其他面板', start.stopped === true);
  const dragPayload = JSON.parse(dt.getData(PALETTE_MIME));
  eq('拖动载荷属于当前色卡', dragPayload.paletteId, 'p1');
  ok('拖动载荷带本次 token', dragPayload.v === 2 && typeof dragPayload.token === 'string' && dragPayload.token.length > 0);
  const over = event(dt);
  buttons[2].dispatch('dragover', over);
  ok('有效目标允许 drop', over.prevented === true && over.stopped === true);
  ok('向后拖动显示后插入标记', buttons[2].classList.contains('drop-after'));
  const setBeforeDrag = t.calls.setColor.length;
  const saveBeforeDrag = t.calls.save;
  buttons[2].dispatch('drop', event(dt));
  eq('拖动只在当前色卡内排序', t.palette.colors, ['#00bb00', '#0000cc', '#aa0000', '#ffff00']);
  eq('拖动不改画笔', t.calls.setColor.length, setBeforeDrag);
  ok('拖动写回同一色卡', t.calls.save === saveBeforeDrag + 1);
  eq('拖动后保留选中色', t.ctx.palSelected, 0);
  ok('drop 后清除拖动状态', !buttons[0].classList.contains('dragging'));

  const swAfter = t.ctx.paletteSwatch('#ffffff', '测试', null, null, () => {});
  const clickAfterDrag = { shiftKey: false, detail: 1, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  const setBeforeSuppressed = t.calls.setColor.length;
  swAfter.onclick(clickAfterDrag);
  eq('拖动结束后的点击不取色', t.calls.setColor.length, setBeforeSuppressed);
  ok('拖动结束后的点击被取消', clickAfterDrag.prevented === true);
  t.clock.now += 500;
  swAfter.onclick({ shiftKey: false, detail: 1, preventDefault() {}, stopPropagation() {} });
  eq('拖动抑制窗口过后恢复点色', t.calls.setColor.length, setBeforeSuppressed + 1);

  /* 重复颜色 [A,B,A,C]：高亮必须按选中索引映射，而不是 indexOf(hex) */
  t.palette.colors = ['#aa0000', '#00bb00', '#aa0000', '#0000cc'];
  t.ctx.palSelected = 2;
  const dupButtons = [0, 1, 2, 3].map(i => makeButton(i));
  const dupBox = makePaletteBox(dupButtons);
  t.ctx.bindPaletteDrag(dupBox);
  const dupDt = makeDataTransfer();
  dupButtons[3].dispatch('dragstart', event(dupDt));
  const dupOver = event(dupDt);
  dupButtons[1].dispatch('dragover', dupOver);
  ok('向前拖动显示前插入标记', dupButtons[1].classList.contains('drop-before'));
  dupButtons[1].dispatch('drop', event(dupDt));
  eq('重复颜色重排顺序', t.palette.colors, ['#aa0000', '#0000cc', '#00bb00', '#aa0000']);
  eq('重复颜色选中索引映射而非 indexOf', t.ctx.palSelected, 3);

  /* 取消拖动清状态 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttons2 = [0, 1, 2, 3].map(i => makeButton(i));
  const box2 = makePaletteBox(buttons2);
  t.ctx.bindPaletteDrag(box2);
  const dt2 = makeDataTransfer();
  buttons2[0].dispatch('dragstart', event(dt2));
  ok('拖动开始标记源色块', buttons2[0].classList.contains('dragging'));
  buttons2[0].dispatch('dragend', event(dt2));
  ok('取消拖动清除标记', !buttons2[0].classList.contains('dragging'));
  const saveBeforeCancel = t.calls.save;
  const cancelDrop = event(dt2);
  buttons2[2].dispatch('drop', cancelDrop);
  eq('取消后 drop 不改顺序', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('取消后 drop 不写存储', t.calls.save, saveBeforeCancel);
  ok('取消后 drop 不拦截默认行为', cancelDrop.prevented !== true && cancelDrop.stopped !== true);

  /* 换卡/重渲染清理：cancelPaletteDrag 清标记，旧载荷不能继续生效 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsCancel = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsCancel));
  const dtCancel = makeDataTransfer();
  buttonsCancel[0].dispatch('dragstart', event(dtCancel));
  t.ctx.cancelPaletteDrag(true);
  ok('换卡/取消清理拖动标记', !buttonsCancel[0].classList.contains('dragging'));
  const saveBeforeSwitchDrop = t.calls.save;
  const switchDrop = event(dtCancel);
  buttonsCancel[2].dispatch('drop', switchDrop);
  eq('换卡后旧 drop 不改顺序', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('换卡后旧 drop 不写存储', t.calls.save, saveBeforeSwitchDrop);
  ok('换卡后旧 drop 不拦截默认行为', switchDrop.prevented !== true && switchDrop.stopped !== true);
  ok('renderPalette 递增渲染序号并清理拖动', /paletteRenderSeq\+\+/.test(html) && /cancelPaletteDrag\(true\)/.test(html));

  /* 同一 MIME 但色卡 ID 不同 / token 不同 / 源索引不同 / 色卡对象不同 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttons3 = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttons3));
  const dt3 = makeDataTransfer();
  buttons3[0].dispatch('dragstart', event(dt3));
  dt3.setData(PALETTE_MIME, JSON.stringify({ ...JSON.parse(dt3.getData(PALETTE_MIME)), paletteId: 'p2' }));
  const saveBeforeWrongId = t.calls.save;
  const wrongIdDrop = event(dt3);
  buttons3[2].dispatch('drop', wrongIdDrop);
  eq('拒绝其他色卡 ID 的 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝其他色卡 ID 不写存储', t.calls.save, saveBeforeWrongId);
  ok('其他色卡 ID 不拦截默认行为', wrongIdDrop.prevented !== true && wrongIdDrop.stopped !== true);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsToken = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsToken));
  const dtToken = makeDataTransfer();
  buttonsToken[0].dispatch('dragstart', event(dtToken));
  dtToken.setData(PALETTE_MIME, JSON.stringify({ ...JSON.parse(dtToken.getData(PALETTE_MIME)), token: 'old-token' }));
  const saveBeforeWrongToken = t.calls.save;
  const wrongTokenDrop = event(dtToken);
  buttonsToken[2].dispatch('drop', wrongTokenDrop);
  eq('拒绝旧 token 的 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝旧 token 不写存储', t.calls.save, saveBeforeWrongToken);
  ok('旧 token 不拦截默认行为', wrongTokenDrop.prevented !== true && wrongTokenDrop.stopped !== true);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsFrom = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsFrom));
  const dtFrom = makeDataTransfer();
  buttonsFrom[0].dispatch('dragstart', event(dtFrom));
  dtFrom.setData(PALETTE_MIME, JSON.stringify({ ...JSON.parse(dtFrom.getData(PALETTE_MIME)), from: 1 }));
  const saveBeforeWrongFrom = t.calls.save;
  const wrongFromDrop = event(dtFrom);
  buttonsFrom[2].dispatch('drop', wrongFromDrop);
  eq('拒绝源索引不匹配的 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝源索引不匹配不写存储', t.calls.save, saveBeforeWrongFrom);
  ok('源索引不匹配不拦截默认行为', wrongFromDrop.prevented !== true && wrongFromDrop.stopped !== true);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsObject = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsObject));
  const dtObject = makeDataTransfer();
  buttonsObject[0].dispatch('dragstart', event(dtObject));
  t.setActive({ id: 'p1', colors: t.palette.colors.slice() });
  const saveBeforeWrongObject = t.calls.save;
  const wrongObjectDrop = event(dtObject);
  buttonsObject[2].dispatch('drop', wrongObjectDrop);
  eq('拒绝同 ID 但不同色卡对象的 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝不同色卡对象不写存储', t.calls.save, saveBeforeWrongObject);
  ok('不同色卡对象不拦截默认行为', wrongObjectDrop.prevented !== true && wrongObjectDrop.stopped !== true);
  t.setActive(t.palette);

  /* 当前已连上 / 同一渲染 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsDisconnected = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsDisconnected));
  const dtDisconnected = makeDataTransfer();
  buttonsDisconnected[0].dispatch('dragstart', event(dtDisconnected));
  buttonsDisconnected[0].isConnected = false;
  const saveBeforeDisconnected = t.calls.save;
  const disconnectedDrop = event(dtDisconnected);
  buttonsDisconnected[2].dispatch('drop', disconnectedDrop);
  eq('断开的源色块不接受 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('断开源不写存储', t.calls.save, saveBeforeDisconnected);
  ok('断开源不拦截默认行为', disconnectedDrop.prevented !== true && disconnectedDrop.stopped !== true);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsRender = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsRender));
  const dtRender = makeDataTransfer();
  buttonsRender[0].dispatch('dragstart', event(dtRender));
  buttonsRender[2].dataset.palRender = '99';
  const saveBeforeRender = t.calls.save;
  const renderDrop = event(dtRender);
  buttonsRender[2].dispatch('drop', renderDrop);
  eq('不同渲染的目标不接受 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('不同渲染目标不写存储', t.calls.save, saveBeforeRender);
  ok('不同渲染目标不拦截默认行为', renderDrop.prevented !== true && renderDrop.stopped !== true);

  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttons4 = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttons4));
  const dt4 = makeDataTransfer();
  buttons4[0].dispatch('dragstart', event(dt4));
  buttons4[2].dataset.palIndex = '99';
  const saveBeforeBadIndex = t.calls.save;
  const badIndexDrop = event(dt4);
  buttons4[2].dispatch('drop', badIndexDrop);
  eq('拒绝无效目标索引', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝无效目标索引不写存储', t.calls.save, saveBeforeBadIndex);
  ok('无效目标索引不拦截默认行为', badIndexDrop.prevented !== true && badIndexDrop.stopped !== true);

  /* dataset 索引存在，但实际目标元素不是它声明的那个色块 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttons5 = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttons5));
  const dt5 = makeDataTransfer();
  buttons5[0].dispatch('dragstart', event(dt5));
  buttons5[2].dataset.palIndex = '1';
  const saveBeforeWrongTarget = t.calls.save;
  const wrongTargetDrop = event(dt5);
  buttons5[2].dispatch('drop', wrongTargetDrop);
  eq('拒绝实际目标与索引不一致的 drop', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('拒绝实际目标不一致不写存储', t.calls.save, saveBeforeWrongTarget);
  ok('实际目标不一致不拦截默认行为', wrongTargetDrop.prevented !== true && wrongTargetDrop.stopped !== true);

  /* 旧 v1 / 无专用载荷不得回退内部 drag */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsOld = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsOld));
  const dtOld = makeDataTransfer();
  buttonsOld[0].dispatch('dragstart', event(dtOld));
  dtOld.setData(PALETTE_MIME, JSON.stringify({ v: 1, paletteId: 'p1', from: 0, color: '#aa0000' }));
  const saveBeforeOld = t.calls.save;
  const oldDrop = event(dtOld);
  buttonsOld[2].dispatch('drop', oldDrop);
  eq('旧 v1 载荷不回退内部 drag', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('旧 v1 载荷不写存储', t.calls.save, saveBeforeOld);
  ok('旧 v1 载荷不拦截默认行为', oldDrop.prevented !== true && oldDrop.stopped !== true);
  buttonsOld[0].dispatch('dragend', event(dtOld));

  /* 文件 / 非色卡 MIME 不拦导入；拖动活跃时也一样 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttonsFile = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsFile));
  const fileDt = makeDataTransfer();
  fileDt.types.push('Files');
  const fileOver = event(fileDt);
  buttonsFile[2].dispatch('dragover', fileOver);
  ok('文件 dragover 不显示色卡插入目标', fileOver.prevented !== true);
  const saveBeforeFile = t.calls.save;
  const fileDrop = event(fileDt);
  buttonsFile[2].dispatch('drop', fileDrop);
  eq('文件 drop 不改顺序', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('文件 drop 不写存储', t.calls.save, saveBeforeFile);
  ok('文件 drop 不被拦截', fileDrop.prevented !== true && fileDrop.stopped !== true);

  const buttonsFileActive = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttonsFileActive));
  const dtFileActive = makeDataTransfer();
  buttonsFileActive[0].dispatch('dragstart', event(dtFileActive));
  const fileActiveDt = makeDataTransfer();
  fileActiveDt.types.push('Files');
  const fileActiveDrop = event(fileActiveDt);
  buttonsFileActive[2].dispatch('drop', fileActiveDrop);
  eq('拖动活跃时文件 drop 不改顺序', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  ok('拖动活跃时文件 drop 不被拦截', fileActiveDrop.prevented !== true && fileActiveDrop.stopped !== true);
  buttonsFileActive[0].dispatch('dragend', event(dtFileActive));

  /* 普通 text/plain 拖放不能进入色卡排序 */
  t.palette.colors = ['#aa0000', '#00bb00', '#0000cc', '#ffff00'];
  const buttons6 = [0, 1, 2, 3].map(i => makeButton(i));
  t.ctx.bindPaletteDrag(makePaletteBox(buttons6));
  const foreign = makeDataTransfer();
  foreign.types.push('text/plain');
  const foreignOver = event(foreign);
  buttons6[2].dispatch('dragover', foreignOver);
  ok('非色卡 MIME 不显示插入目标', foreignOver.prevented !== true);
  const saveBeforeForeign = t.calls.save;
  const foreignDrop = event(foreign);
  buttons6[2].dispatch('drop', foreignDrop);
  eq('非色卡 MIME 不改顺序', t.palette.colors, ['#aa0000', '#00bb00', '#0000cc', '#ffff00']);
  eq('非色卡 MIME 不写存储', t.calls.save, saveBeforeForeign);
  ok('非色卡 MIME 不拦截默认行为', foreignDrop.prevented !== true && foreignDrop.stopped !== true);
  ok('drop 不回退内部 drag 载荷', !paletteSrc.includes('transferred||drag'));
}

/* ---------------- 最近颜色：宿主 API / 回退 ---------------- */
const recentSrc = between(html, '/* PW_RECENT_COLORS_BEGIN */', '/* PW_RECENT_COLORS_END */');
ok('最近颜色代码来自真实载荷', recentSrc.includes('PWRecentColors') && recentSrc.includes('pw-recent-colors-change'));
ok('原生 change 有 isTrusted 闸口', /isTrusted\s*===\s*true/.test(recentSrc));
ok('不用 iframe 旧表直接覆盖 setColor', !/state\.recent=\[hex,\.\.\.state\.recent/.test(recentSrc));

function makeInput(value) {
  const listeners = Object.create(null);
  return {
    value,
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
    dispatch(type, extra) { (listeners[type] || []).slice().forEach(fn => fn(Object.assign({ target: this }, extra || {}))); },
    focus() { this.focused = true; },
    select() { this.selected = true; }
  };
}
function makeRecentSandbox(mode) {
  const store = Object.create(null);
  const calls = { remember: [], setItem: [], getItem: [] };
  let hostList = ['#112233', '#445566'];
  let config = { mode: 'persistent', limit: 12 };
  const picker = makeInput('#010101');
  const mColor = makeInput('#010101');
  const hexIn = { value: '#010101' };
  const bgPicker = makeInput('#000000');
  const recentBox = { hidden: false, innerHTML: '', replaceChildren() { this.innerHTML = ''; this.replaced = true; } };
  const documentListeners = Object.create(null);
  const document = {
    addEventListener(type, fn) { (documentListeners[type] || (documentListeners[type] = [])).push(fn); }
  };
  const state = { color: [232, 232, 232], bgColor: [0, 0, 0], recent: [] };
  const localStorage = {
    getItem(key) { calls.getItem.push(key); return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
    setItem(key, value) { calls.setItem.push([key, String(value)]); store[key] = String(value); }
  };
  const host = {
    colors() { return hostList.slice(); },
    remember(hex) {
      calls.remember.push(hex);
      hostList = [hex, ...hostList.filter(h => h !== hex)];
      return hostList.slice();
    },
    config() { return { ...config }; }
  };
  const window = mode === 'host' ? { parent: { PWRecentColors: host } }
    : mode === 'embedded-no-api' ? { parent: {} }
    : { parent: null };
  const sandbox = {
    console,
    document,
    state,
    localStorage,
    calls,
    normHex,
    hexOf,
    hx,
    window,
    $: s => ({ '#picker': picker, '#mColor': mColor, '#hexIn': hexIn, '#bgPicker': bgPicker, '#recent': recentBox }[s] || null),
    $$: () => []
  };
  vm.createContext(sandbox);
  vm.runInContext('const RECENT_LS = ' + JSON.stringify(RECENT_LS) + ';\n' + recentSrc, sandbox, { filename: 'ctex-recent.js' });
  return {
    sandbox, store, calls, picker, mColor, recentBox, documentListeners,
    getHost: () => hostList,
    setHost: list => { hostList = list.slice(); },
    setConfig: next => { config = { ...next }; }
  };
}

{
  const t = makeRecentSandbox('host');
  t.sandbox.bindRecentColorEvents();
  t.sandbox.loadRecent();
  eq('宿主最近色初始化', t.sandbox.state.recent, ['#112233', '#445566']);

  t.sandbox.setColor([1, 2, 3]);
  eq('setColor 经宿主 remember 一次', t.calls.remember, ['#010203']);
  eq('setColor 使用宿主返回顺序', t.sandbox.state.recent[0], '#010203');
  ok('宿主模式不写 iframe 旧表', !Object.prototype.hasOwnProperty.call(t.store, RECENT_LS));

  t.sandbox.bindColorPreviewInput(t.picker);
  const rememberedBefore = t.calls.remember.length;
  t.picker.value = '#abcdef';
  t.picker.dispatch('input', { isTrusted: false });
  eq('合成 input 只预览画笔', t.sandbox.state.color, [171, 205, 239]);
  eq('合成 input 不写最近色', t.calls.remember.length, rememberedBefore);
  t.picker.dispatch('change', { isTrusted: false });
  eq('注入 picker 的合成 change 不重复记录', t.calls.remember.length, rememberedBefore);
  t.picker.value = '#fedcba';
  t.picker.dispatch('change', { isTrusted: true });
  eq('原生可信 change 记录一次', t.calls.remember.slice(rememberedBefore), ['#fedcba']);

  t.setHost(['#334455']);
  ok('宿主变化事件监听存在', Array.isArray(t.documentListeners['pw-recent-colors-change']));
  t.documentListeners['pw-recent-colors-change'][0]();
  eq('宿主变化事件刷新列表', t.sandbox.state.recent, ['#334455']);

  t.setConfig({ mode: 'off', limit: 12 });
  t.sandbox.loadRecent();
  eq('off 模式清空最近色', t.sandbox.state.recent, []);
  ok('off 模式隐藏最近色', t.recentBox.hidden === true);
ok('最近色隐藏有显式样式', /\.recent\[hidden\]\{display:none!important\}/.test(html));
  const rememberOff = t.calls.remember.length;
  t.sandbox.setColor([9, 9, 9]);
  eq('off 模式不记录最近色', t.calls.remember.length, rememberOff);

  t.setConfig({ mode: 'persistent', limit: 2 });
  t.setHost(['#111111', '#222222', '#333333']);
  t.sandbox.loadRecent();
  eq('limit 截断宿主列表', t.sandbox.state.recent, ['#111111', '#222222']);

  /* 宿主存在时，本 iframe localStorage 里的陈旧表不能覆盖宿主列表 */
  t.store[RECENT_LS] = JSON.stringify(['#deadbe']);
  t.setConfig({ mode: 'persistent', limit: 10 });
  t.setHost(['#112233']);
  t.sandbox.loadRecent();
  eq('宿主列表优先于陈旧 localStorage', t.sandbox.state.recent, ['#112233']);
  t.sandbox.setColor([1, 2, 3]);
  eq('setColor 不覆盖陈旧 localStorage 表', t.store[RECENT_LS], JSON.stringify(['#deadbe']));
}

{
  const t = makeRecentSandbox('embedded-no-api');
  t.store[RECENT_LS] = JSON.stringify(['#deadbe']);
  t.sandbox.loadRecent();
  eq('嵌入但 API 未就绪时不读旧表', t.sandbox.state.recent, []);
  t.sandbox.setColor([1, 2, 3]);
  eq('嵌入但 API 未就绪时不写旧表', t.store[RECENT_LS], JSON.stringify(['#deadbe']));
}

{
  const t = makeRecentSandbox('standalone');
  t.store[RECENT_LS] = JSON.stringify(['#deadbe']);
  t.sandbox.loadRecent();
  eq('独立 HTML 读取 legacy 最近色', t.sandbox.state.recent, ['#deadbe']);
  t.sandbox.setColor([1, 2, 3]);
  eq('独立 HTML 写入 legacy 最近色', JSON.parse(t.store[RECENT_LS]), ['#010203', '#deadbe']);
}

/* ---------------- 跨工具 PW.setBrush / 吸管 ---------------- */
{
  const pwStart = html.indexOf('window.PW = {');
  const pwEnd = html.indexOf('\nloadDockState();', pwStart);
  ok('找到 PW 桥', pwStart >= 0 && pwEnd > pwStart);
  const pwSrc = html.slice(pwStart, pwEnd);
  const palette = { id: 'p1', colors: ['#aa0000'] };
  const calls = [];
  const pwState = { color: [0, 0, 0] };
  const ctx = {
    console,
    normHex,
    hx,
    hexOf,
    state: pwState,
    setColor(c) { calls.push(c); pwState.color = c.slice(); },
    activePalette() { return palette; },
    savePalettes() {},
    renderPalette() {},
    window: {}
  };
  vm.createContext(ctx);
  vm.runInContext(pwSrc, ctx, { filename: 'ctex-pw.js' });
  eq('PW.setBrush 有效颜色返回 true', ctx.window.PW.setBrush('#123456'), true);
  eq('PW.setBrush 走 setColor', calls.at(-1), [18, 52, 86]);
  eq('PW.getBrush 读回画笔色', ctx.window.PW.getBrush(), '#123456');
  eq('PW.setBrush 无效颜色返回 false', ctx.window.PW.setBrush('nope'), false);
}

{
  const pickSrc = extractFunction(html, 'pick');
  const calls = { fg: [], bg: [] };
  const ctx = {
    W: 4,
    compositeBuffer() { return [10, 20, 30, 255, 0, 0, 0, 0]; },
    setColor(c) { calls.fg.push(c); },
    setBgColor(c) { calls.bg.push(c); }
  };
  vm.createContext(ctx);
  vm.runInContext(pickSrc, ctx, { filename: 'ctex-pick.js' });
  ctx.pick(0, 0, false);
  eq('吸管设置前景色', calls.fg.at(-1), [10, 20, 30]);
  ctx.pick(0, 0, true);
  eq('吸管右键设置背景色', calls.bg.at(-1), [10, 20, 30]);
}

/* ---------------- boot / UI 结构 ---------------- */
const bootTail = html.slice(html.lastIndexOf('loadDockState();'));
ok('boot 先加载最近色', /loadRecent\(\);/.test(bootTail));
ok('boot 初始化默认色不写最近色', /setColor\(\[232,232,232\],\s*\{remember:false\}\)/.test(bootTail));
ok('boot 不再用旧的无参 setColor 默认色', !/setColor\(\[232,232,232\]\);/.test(bootTail));
ok('最近色监听挂在 document 事件', /document\.addEventListener\('pw-recent-colors-change'/.test(recentSrc));
ok('最近色不使用 postMessage', !/parent\.postMessage|window\.postMessage/.test(recentSrc));
ok('前景 picker 走预览/提交绑定', /bindColorPreviewInput\(\$\('#picker'\)\)/.test(html));
ok('顶部 mColor 走预览/提交绑定', /bindColorPreviewInput\(\$\('#mColor'\)\)/.test(html));
ok('前景 picker 不再在 input 直接 setColor', !/\$\('#picker'\)\.addEventListener\('input',\s*e\s*=>\s*setColor/.test(html));
ok('hex 输入保留提交路径', /\$\('#hexIn'\)\.addEventListener\('change'/.test(html) && /setColor\(hx\(h\)\)/.test(html));
ok('改色 input 声明 data-pw-no-recent', /id="palEditColor"[^>]*data-pw-no-recent/.test(html));
{
  const start = html.indexOf("$('#palEditColor').addEventListener('input'");
  const end = html.indexOf("$('#palEditHex').addEventListener('input'", start);
  ok('改色 input 绑定存在', start >= 0 && end > start);
  const bindCode = start >= 0 && end > start ? html.slice(start, end) : '';
  ok('改色 input 只预览、不写画笔/最近历史', bindCode.length > 0 && !/setColor|rememberRecent|PWRecentColors/.test(bindCode));
}
ok('选中高亮改用 outline', /\.pal button\[aria-pressed=true\]\{outline:/.test(html));
ok('插入指示用伪元素', /\.pal button\.drop-before::before/.test(html) && /\.pal button\.drop-after::after/.test(html));
ok('改色按钮存在', /id="palEditSel"/.test(html));
ok('改色行存在', /id="palEditRow"/.test(html));
ok('色块不再绑定双击改色', !/ondblclick/.test(paletteSrc));
ok('色块提示 Shift+右键/F2 改色', /Shift\+右键\/F2/.test(html));
ok('改色按钮提示无画笔入口', /Shift\+右键色块或按 F2/.test(html));

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) {
  console.error('\nFailures:');
  failures.forEach(item => console.error(' - ' + item));
  process.exit(1);
}

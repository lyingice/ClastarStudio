#!/usr/bin/env node
/**
 * 嵌入编辑器（ctex / anim）图层变换与撤销状态回归测试。
 * 直接解码 src/embedded/{ctex,anim}.js 的真实 HTML，提取内联 JS 中的纯逻辑函数到 vm 测试。
 * DOM 事件 / 键盘焦点 / 实际渲染需在浏览器中验证，本测试覆盖纯逻辑部分。
 * 用法：node tools/test_editor_state.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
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

/* ---------------- 载荷解码与函数提取 ---------------- */
function decodeEmbedded(name) {
  const raw = fs.readFileSync(path.join(ROOT, 'src/embedded', name + '.js'), 'utf8');
  const re = new RegExp('window\\.EMBEDDED_SOURCES\\["' + name + '"\\]\\s*=\\s*"([A-Za-z0-9+/=\\s]+)"');
  const m = re.exec(raw);
  if (!m) throw new Error(name + '.js: 找不到 EMBEDDED_SOURCES 负载');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8');
}
function extractScript(html, name) {
  const m = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error(name + ': 找不到内联 <script>');
  return m[1];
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
function loadHtml(name) {
  const embedded = decodeEmbedded(name);
  const decodedPath = path.join(ROOT, 'tools/.decoded', name + '.html');
  const decoded = fs.existsSync(decodedPath) ? fs.readFileSync(decodedPath, 'utf8') : null;
  return { html: embedded, decoded, script: extractScript(embedded, name) };
}

const ctex = loadHtml('ctex');
const anim = loadHtml('anim');

/* ---------------- 载荷同步校验 ---------------- */
if (ctex.decoded !== null) ok('ctex embedded 与 decoded HTML 同步', ctex.html === ctex.decoded);
if (anim.decoded !== null) ok('anim embedded 与 decoded HTML 同步', anim.html === anim.decoded);
ok('ctex 内含图层变换按钮', ['lyFlipH', 'lyFlipV', 'lyRotCW', 'lyRotCCW'].every(id => ctex.html.includes('id="' + id + '"')));
ok('ctex 图层变换按钮 title 正确',
  ctex.html.includes('title="水平翻转当前图层"') &&
  ctex.html.includes('title="垂直翻转当前图层"') &&
  ctex.html.includes('title="顺时针旋转当前图层 90°"') &&
  ctex.html.includes('title="逆时针旋转当前图层 90°"'));
ok('ctex 顶栏标题标明整张纹理',
  ctex.html.includes('id="btnFlipH" title="水平翻转整张纹理"') &&
  ctex.html.includes('id="btnRotCW" title="顺时针旋转整张纹理 90°"'));
ok('ctex chkMoveAll 文案涵盖图层变换',
  /id="chkMoveAll"[\s\S]{0,30}移动 \/ 微调 \/ 图层变换作用于所有帧/.test(ctex.html) ||
  ctex.html.includes('移动 / 微调 / 图层变换作用于所有帧'));
ok('anim redrawAll 末尾调用 updateButtons', extractFunction(anim.script, 'redrawAll').includes('updateButtons()'));

/* ---------------- 翻转 / 旋转参考实现 ---------------- */
function makeSrc(w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const p = y * w + x;
    out[i] = (p * 37 + 11) & 255;
    out[i + 1] = (p * 73 + 29) & 255;
    out[i + 2] = (p * 109 + 47) & 255;
    out[i + 3] = ((p % 5) * 50 + 5) & 255;
  }
  return out;
}
function rotateCell(src, w, h, kind) {
  const swap = kind === 'rotCW' || kind === 'rotCCW';
  const rw = swap ? h : w, rh = swap ? w : h;
  const dst = new Uint8ClampedArray(rw * rh * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let nx = x, ny = y;
    if (kind === 'flipH') nx = w - 1 - x;
    else if (kind === 'flipV') ny = h - 1 - y;
    else if (kind === 'rotCW') { nx = h - 1 - y; ny = x; }
    else if (kind === 'rotCCW') { nx = y; ny = w - 1 - x; }
    const si = (y * w + x) * 4, di = (ny * rw + nx) * 4;
    for (let k = 0; k < 4; k++) dst[di + k] = src[si + k];
  }
  return dst;
}
function refTransformLayerKeepSize(src, w, h, kind) {
  if (kind === 'flipH' || kind === 'flipV' || w === h) return rotateCell(src, w, h, kind);
  const rot = rotateCell(src, w, h, kind);
  const rw = h, rh = w;
  const dst = new Uint8ClampedArray(w * h * 4);
  const ox = Math.floor((w - rw) / 2), oy = Math.floor((h - rh) / 2);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const dx = x + ox, dy = y + oy;
    if (dx < 0 || dy < 0 || dx >= w || dy >= h) continue;
    const si = (y * rw + x) * 4, di = (dy * w + dx) * 4;
    for (let k = 0; k < 4; k++) dst[di + k] = rot[si + k];
  }
  return dst;
}

/* ---------------- transformLayerKeepSize 纯逻辑 ---------------- */
{
  const ctx = vm.createContext({ structuredClone });
  vm.runInContext(['transformCellBuf', 'transformLayerKeepSize']
    .map(n => extractFunction(ctex.script, n)).join('\n'), ctx);
  const actx = vm.createContext({ structuredClone });
  vm.runInContext(['transformCellBuf', 'transformLayerKeepSize']
    .map(n => extractFunction(anim.script, n)).join('\n'), actx);

  const dims = [[4, 2], [2, 4], [5, 3], [3, 5], [4, 4], [1, 3], [3, 1], [7, 7]];
  const kinds = ['flipH', 'flipV', 'rotCW', 'rotCCW'];
  let allOk = true, allAnimSame = true, sizeOk = true, transparencyOk = true;
  for (const [w, h] of dims) {
    for (const kind of kinds) {
      const src = makeSrc(w, h);
      const got = ctx.transformLayerKeepSize(src, w, h, kind);
      const want = refTransformLayerKeepSize(src, w, h, kind);
      if (!got || Object.prototype.toString.call(got) !== '[object Uint8ClampedArray]' || got.length !== w * h * 4) sizeOk = false;
      if (JSON.stringify([...got]) !== JSON.stringify([...want])) allOk = false;
      const gotA = actx.transformLayerKeepSize(src, w, h, kind);
      if (JSON.stringify([...got]) !== JSON.stringify([...gotA])) allAnimSame = false;
    }
  }
  ok('transformLayerKeepSize 始终不改变画布尺寸', sizeOk);
  ok('transformLayerKeepSize 翻转/旋转像素与参考实现一致', allOk);
  ok('ctex 与 anim 的 transformLayerKeepSize 结果一致', allAnimSame);

  // 非正方形 90° 旋转：按中心裁剪/留透明，画布尺寸不变
  const w = 4, h = 2, src = makeSrc(w, h);
  const cw = ctx.transformLayerKeepSize(src, w, h, 'rotCW');
  const ccw = ctx.transformLayerKeepSize(src, w, h, 'rotCCW');
  for (let y = 0; y < h; y++) {
    if (cw[(y * w + 0) * 4 + 3] !== 0 || cw[(y * w + 3) * 4 + 3] !== 0) transparencyOk = false;
    if (ccw[(y * w + 0) * 4 + 3] !== 0 || ccw[(y * w + 3) * 4 + 3] !== 0) transparencyOk = false;
  }
  ok('非正方形 90° 旋转中心裁剪区域外保持透明', transparencyOk && cw.length === w * h * 4 && ccw.length === w * h * 4);
  ok('非正方形 90° 旋转保留中心两列像素', cw[(0 * w + 1) * 4 + 3] !== 0 && cw[(0 * w + 2) * 4 + 3] !== 0);
}

/* ---------------- ctex transformLayer 行为 ---------------- */
{
  const records = [];
  const ctx = vm.createContext({
    structuredClone,
    W: 4, H: 2, curLayer: 0, curFrame: 0,
    doc: { frames: 2 },
    state: { moveAll: true },
    sel: { float: null },
    lightBase: 'stale',
    clamp: (v, a, b) => Math.max(a, Math.min(b, v)),
    pushUndo: () => records.push('pushUndo'),
    commitFloat: () => records.push('commitFloat'),
    clearSelection: v => records.push('clearSelection:' + v),
    refreshCompositeFrames: () => records.push('refreshCompositeFrames'),
    syncDoc: () => records.push('syncDoc'),
    draw: () => records.push('draw'),
    renderLayers: () => records.push('renderLayers'),
    dirty: () => records.push('dirty'),
    toast: msg => records.push('toast:' + msg),
    layers: null
  });
  vm.runInContext(['activeLayer', 'frameTargets', 'transformCellBuf', 'transformLayerKeepSize', 'transformLayer']
    .map(n => extractFunction(ctex.script, n)).join('\n'), ctx);

  const mk = () => [makeSrc(4, 2), makeSrc(4, 2), makeSrc(4, 2)];
  const l0 = { id: 'l0', cells: mk() };
  const l1 = { id: 'l1', cells: mk() };
  const l0Orig = l0.cells.map(c => new Uint8ClampedArray(c));
  const l1Orig = l1.cells.map(c => new Uint8ClampedArray(c));
  ctx.layers = [l0, l1];
  ctx.curLayer = 0;
  ctx.curFrame = 0;
  ctx.state.moveAll = true;
  ctx.sel = { float: {} };
  records.length = 0;

  ctx.transformLayer('flipH');
  ok('transformLayer 只改当前图层（不动其它图层）',
    JSON.stringify([...l1.cells[0]]) === JSON.stringify([...l1Orig[0]]) &&
    JSON.stringify([...l1.cells[1]]) === JSON.stringify([...l1Orig[1]]));
  ok('transformLayer moveAll 时作用于当前图层所有帧',
    JSON.stringify([...l0.cells[0]]) === JSON.stringify([...refTransformLayerKeepSize(l0Orig[0], 4, 2, 'flipH')]) &&
    JSON.stringify([...l0.cells[1]]) === JSON.stringify([...refTransformLayerKeepSize(l0Orig[1], 4, 2, 'flipH')]));
  ok('transformLayer 只压一次撤销', records.filter(x => x === 'pushUndo').length === 1);
  ok('transformLayer 调用顺序 refreshCompositeFrames 在 syncDoc 之前',
    records.indexOf('refreshCompositeFrames') >= 0 &&
    records.indexOf('refreshCompositeFrames') < records.indexOf('syncDoc'));
  ok('transformLayer 调用 clearSelection(false) / commitFloat(false)',
    records.includes('clearSelection:false') && records.includes('commitFloat'));
  ok('transformLayer 清空 lightBase 并刷新界面与脏标记',
    ctx.lightBase === null && records.includes('draw') && records.includes('renderLayers') && records.includes('dirty'));
  ok('transformLayer 提示文案正确', records.includes('toast:已水平翻转图层'));

  // 非正方形旋转保持尺寸 + 未勾选 moveAll 只改当前帧
  const l0b = { id: 'l0b', cells: mk() };
  const l0bOrig = l0b.cells.map(c => new Uint8ClampedArray(c));
  ctx.layers = [l0b];
  ctx.curLayer = 0;
  ctx.curFrame = 1;
  ctx.state.moveAll = false;
  ctx.sel = { float: {} };
  records.length = 0;
  ctx.transformLayer('rotCW');
  ok('transformLayer 非正方形旋转不改变 cell 尺寸',
    l0b.cells[0].length === 4 * 2 * 4 && l0b.cells[1].length === 4 * 2 * 4);
  ok('transformLayer 非 moveAll 只改当前帧',
    JSON.stringify([...l0b.cells[0]]) === JSON.stringify([...l0bOrig[0]]) &&
    JSON.stringify([...l0b.cells[1]]) === JSON.stringify([...refTransformLayerKeepSize(l0bOrig[1], 4, 2, 'rotCW')]));
  ok('transformLayer 旋转提示文案正确', records.includes('toast:已顺时针旋转图层 90°'));
}

/* ---------------- ctex applySnap / updateUndoButtons ---------------- */
{
  const calls = [];
  const ctx = vm.createContext({
    structuredClone,
    sel: { float: {} },
    W: 1, H: 1, mc: {}, curLayer: 0, curFrame: 0, lightBase: 'x',
    doc: { frames: 1 },
    layers: [
      { id: 'a', name: 'A', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false, cells: [] },
      { id: 'b', name: 'B', visible: true, opacity: 1, blend: 'normal', clip: false, clipAll: false, cells: [] },
      { id: 'old', name: 'O', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false, cells: [] }
    ],
    clearSelection: v => calls.push('clearSelection:' + v),
    resetFrameView: () => calls.push('resetFrameView'),
    syncFrameMode: () => calls.push('syncFrameMode'),
    refreshCompositeFrames: () => calls.push('refreshCompositeFrames'),
    syncDoc: () => calls.push('syncDoc'),
    fit: () => calls.push('fit'),
    draw: () => calls.push('draw'),
    renderLayers: () => calls.push('renderLayers'),
    dirty: () => calls.push('dirty'),
    updateUndoButtons: () => calls.push('updateUndoButtons'),
    clamp: (v, a, b) => Math.max(a, Math.min(b, v))
  });
  vm.runInContext(extractFunction(ctex.script, 'applySnap'), ctx);
  const snap = {
    w: 8, h: 6, frames: 2, curLayer: 99, curFrame: 5, mc: { frametime: 3 },
    layers: [
      { id: 'a', name: 'A2', visible: true, opacity: 0.5, blend: 'multiply', clip: true, clipAll: true,
        cells: [[1, 2, 3, 4], [5, 6, 7, 8]] },
      { id: 'b', name: 'B2', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false,
        cells: [[9, 10, 11, 12], [13, 14, 15, 16]] },
      { id: 'c', name: 'C2', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false,
        cells: [[17, 18, 19, 20], [21, 22, 23, 24]] }
    ]
  };
  ctx.applySnap(snap);
  ok('applySnap 恢复画布/帧数与元数据', ctx.W === 8 && ctx.H === 6 && ctx.doc.frames === 2 && ctx.mc.frametime === 3);
  ok('applySnap 按 id 保留当前仍存在图层的 visible',
    ctx.layers[0].visible === false && ctx.layers[1].visible === true);
  ok('applySnap 新恢复图层使用快照 visible', ctx.layers.length === 3 && ctx.layers[2].id === 'c' && ctx.layers[2].visible === false);
  ok('applySnap 按 id 映射恢复其它属性', ctx.layers[0].name === 'A2' && ctx.layers[0].opacity === 0.5 && ctx.layers[0].blend === 'multiply');
  ok('applySnap 恢复 layers 深拷贝 cells', ctx.layers[0].cells[0] !== snap.layers[0].cells[0] &&
    JSON.stringify(ctx.layers[0].cells[0]) === JSON.stringify(snap.layers[0].cells[0]));
  ok('applySnap curLayer 越界 clamp 到 layers.length-1', ctx.curLayer === 2);
  ok('applySnap curFrame 越界 clamp 到 frames-1', ctx.curFrame === 1);
  ok('applySnap 先 refreshCompositeFrames 再 syncDoc',
    calls.indexOf('refreshCompositeFrames') >= 0 && calls.indexOf('syncDoc') > calls.indexOf('refreshCompositeFrames'));
  ok('applySnap 后刷新画布/图层缩略图/按钮并标脏',
    calls.includes('fit') && calls.includes('draw') && calls.includes('renderLayers') && calls.includes('dirty') &&
    calls.includes('updateUndoButtons') && ctx.lightBase === null);
  ok('applySnap 清空浮动选区状态', ctx.sel.float === null && calls.includes('clearSelection:false'));
}
{
  function makeBtn() {
    const classes = new Set();
    return {
      style: {}, title: '', attrs: {}, disabled: false,
      classList: {
        toggle(n, force) { const on = force === undefined ? !classes.has(n) : !!force; if (on) classes.add(n); else classes.delete(n); return on; },
        contains(n) { return classes.has(n); }
      },
      setAttribute(k, v) { this.attrs[k] = String(v); }
    };
  }
  const btns = { '#btnUndo': makeBtn(), '#btnRedo': makeBtn() };
  const ctx = vm.createContext({
    state: { undo: [], redo: [] },
    $: sel => btns[sel] || null
  });
  vm.runInContext(extractFunction(ctex.script, 'updateUndoButtons'), ctx);
  ctx.updateUndoButtons();
  ok('updateUndoButtons 空栈视觉状态与提示',
    btns['#btnUndo'].classList.contains('off') && btns['#btnUndo'].attrs['aria-disabled'] === 'true' &&
    btns['#btnUndo'].style.opacity === '.42' && btns['#btnUndo'].title === '没有可撤销的操作' &&
    btns['#btnRedo'].title === '没有可重做的操作');
  ok('updateUndoButtons 不使用 disabled（点击仍可提示）',
    btns['#btnUndo'].disabled === false && btns['#btnRedo'].disabled === false);
  ctx.state.undo.push({}); ctx.state.redo.push({});
  ctx.updateUndoButtons();
  ok('updateUndoButtons 有历史时恢复可用视觉状态',
    !btns['#btnUndo'].classList.contains('off') && btns['#btnUndo'].attrs['aria-disabled'] === 'false' &&
    btns['#btnUndo'].style.opacity === '' && btns['#btnUndo'].title.includes('撤销') &&
    !btns['#btnRedo'].classList.contains('off') && btns['#btnRedo'].title.includes('重做'));
}

/* ---------------- anim restoreDoc / doUndo / doRedo ---------------- */
{
  const calls = [];
  const ctx = vm.createContext({
    structuredClone,
    doc: { w: 4, h: 4, frames: 2, curLayer: 0, curFrame: 0, layers: [] },
    state: { undo: [], redo: [] },
    lightBase: 'x',
    clamp: (v, a, b) => Math.max(a, Math.min(b, v)),
    redrawAll: () => calls.push('redrawAll'),
    updateButtons: () => calls.push('updateButtons'),
    toast: msg => calls.push('toast:' + msg)
  });
  vm.runInContext(['deepDoc', 'restoreDoc', 'doUndo', 'doRedo']
    .map(n => extractFunction(anim.script, n)).join('\n'), ctx);

  const makeLayer = (id, visible, data) => ({ id, name: id, visible, opacity: 1, blend: 'normal', clip: false,
    clipAll: false, cells: [new Uint8ClampedArray(data), new Uint8ClampedArray(data)] });
  ctx.doc.layers = [makeLayer('a', false, [1, 2, 3, 4]), makeLayer('b', true, [5, 6, 7, 8])];
  const snap = { w: 2, h: 2, frames: 1, curLayer: 99, curFrame: 9,
    layers: [
      { id: 'a', name: 'A2', visible: true, opacity: 0.4, blend: 'screen', clip: true, clipAll: true,
        cells: [new Uint8ClampedArray([10, 11, 12, 13])] },
      { id: 'b', name: 'B2', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false,
        cells: [new Uint8ClampedArray([14, 15, 16, 17])] },
      { id: 'c', name: 'C2', visible: false, opacity: 1, blend: 'normal', clip: false, clipAll: false,
        cells: [new Uint8ClampedArray([18, 19, 20, 21])] }
    ] };
  ctx.restoreDoc(snap);
  ok('anim restoreDoc 按 id 保留当前 visible', ctx.doc.layers[0].visible === false && ctx.doc.layers[1].visible === true);
  ok('anim restoreDoc 新恢复图层使用快照 visible', ctx.doc.layers[2].id === 'c' && ctx.doc.layers[2].visible === false);
  ok('anim restoreDoc 恢复尺寸与 clamp 索引', ctx.doc.w === 2 && ctx.doc.h === 2 && ctx.doc.frames === 1 &&
    ctx.doc.curLayer === 2 && ctx.doc.curFrame === 0);
  ok('anim restoreDoc 恢复其它图层属性', ctx.doc.layers[0].name === 'A2' && ctx.doc.layers[0].opacity === 0.4 &&
    ctx.doc.layers[0].blend === 'screen');

  // cell 撤销不改变 visible
  ctx.doc.w = 4; ctx.doc.h = 1; ctx.doc.frames = 2; ctx.doc.curLayer = 0; ctx.doc.curFrame = 0;
  const visibleLayer = makeLayer('v', false, [1, 2, 3, 4]);
  visibleLayer.cells[0] = new Uint8ClampedArray([1, 1, 1, 1]);
  const before = new Uint8ClampedArray([2, 2, 2, 2]);
  visibleLayer.cells[1] = new Uint8ClampedArray([9, 9, 9, 9]);
  ctx.doc.layers = [visibleLayer];
  ctx.state.undo = [{ type: 'cell', li: 0, fi: 0, data: before }];
  ctx.state.redo = [];
  calls.length = 0;
  ctx.doUndo();
  ok('anim cell 撤销恢复 cell 且不改 visible',
    JSON.stringify([...visibleLayer.cells[0]]) === JSON.stringify([2, 2, 2, 2]) && visibleLayer.visible === false);
  ok('anim doUndo 提示已撤销并刷新按钮',
    calls.includes('redrawAll') && calls.includes('updateButtons') && calls.includes('toast:已撤销') &&
    calls.indexOf('redrawAll') < calls.indexOf('updateButtons'));
  calls.length = 0;
  ctx.doRedo();
  ok('anim cell 重做恢复 cell 且不改 visible',
    JSON.stringify([...visibleLayer.cells[0]]) === JSON.stringify([1, 1, 1, 1]) && visibleLayer.visible === false &&
    calls.includes('redrawAll') && calls.includes('updateButtons') && calls.includes('toast:已重做'));

  // doc 撤销保留当前 visible
  visibleLayer.cells[0] = new Uint8ClampedArray([5, 5, 5, 5]);
  ctx.state.undo = [{ type: 'doc', data: { w: 4, h: 1, frames: 2, curLayer: 0, curFrame: 0,
    layers: [{ id: 'v', name: 'V2', visible: true, opacity: 1, blend: 'normal', clip: false, clipAll: false,
      cells: [new Uint8ClampedArray([7, 7, 7, 7]), new Uint8ClampedArray([8, 8, 8, 8])] }] } }];
  ctx.state.redo = [];
  ctx.doUndo();
  ok('anim doc 撤销按 id 保留当前 visible',
    ctx.doc.layers[0].id === 'v' && ctx.doc.layers[0].visible === false &&
    JSON.stringify([...ctx.doc.layers[0].cells[0]]) === JSON.stringify([7, 7, 7, 7]));

  // 空栈提示
  ctx.state.undo = []; ctx.state.redo = []; calls.length = 0;
  ctx.doUndo();
  ok('anim 空撤销栈提示', calls.includes('toast:没有可撤销的操作') && calls.includes('updateButtons'));
  calls.length = 0;
  ctx.doRedo();
  ok('anim 空重做栈提示', calls.includes('toast:没有可重做的操作') && calls.includes('updateButtons'));
}

/* ---------------- 汇总 ---------------- */
console.log(`pass ${pass}  fail ${fail}`);
if (fail) {
  failures.forEach(f => console.error('FAIL: ' + f));
  process.exit(1);
}

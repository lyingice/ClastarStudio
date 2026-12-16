#!/usr/bin/env node
/**
 * 1.2.0 批次一回归测试：
 * - 参考对照与浮窗参考图色卡主流排序对齐（Blockbench 色相桶 + 明度）及排序模式切换
 * - 色卡取色/提色整合与 .hex/.gpl 解析
 * - 图层透明锁定（Lock Alpha）与单笔不透明度上限矩阵（Alpha Matrix）
 * - 通道曲线 LUT（Catmull-Rom）与反相
 * - 平铺预览与动画洋葱皮结构校验
 *
 * 用法：node tools/test_canvas_batch1.mjs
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
  else { fail++; failures.push(name + (extra ? '  -> ' + extra : '')); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected),
    'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected));
}

function decodeCtex() {
  const raw = fs.readFileSync(path.join(ROOT, 'src/embedded/ctex.js'), 'utf8');
  const m = /window\.EMBEDDED_SOURCES\["ctex"\]\s*=\s*"([A-Za-z0-9+/=\s]+)"/.exec(raw);
  if (!m) throw new Error('ctex.js: 找不到 EMBEDDED_SOURCES["ctex"] base64 负载');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8');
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
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] || '';
ok('加载 ctex 脚本成功', script.length > 10000);

/* 1. 参考对照色卡主流排序对齐 */
{
  const src = [
    'clamp', 'hexOf', 'hx', 'normHex',
    'paletteSortHexes', 'sortPaletteHexesByMode', 'extractSortedPaletteFromRgba', 'parsePaletteText'
  ].map(name => extractFunction(script, name)).join('\n');
  const sandbox = { refPalSortMode: 'mainstream', Math, Map, Set, Array };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'ctex-pal-sort.js' });

  /* 构造频次顺序为：蓝(3) > 红(2) > 灰(1)，验证主流排序输出为 灰 -> 红 -> 蓝 */
  const rgba = new Uint8ClampedArray([
    0, 80, 220, 255,   0, 80, 220, 255,   0, 80, 220, 255,
    220, 20, 20, 255,  220, 20, 20, 255,
    120, 120, 120, 255,
    0, 0, 0, 0
  ]);
  const resMain = sandbox.extractSortedPaletteFromRgba(rgba, 24, 'mainstream');
  eq('参考提取 raw 保持频次降序', resMain.raw, ['#0050dc', '#dc1414', '#787878']);
  eq('参考提取主流排序对齐 Blockbench 色相桶', resMain.sorted, ['#787878', '#dc1414', '#0050dc']);
  eq('freq 模式保留频次顺序', sandbox.sortPaletteHexesByMode(resMain.raw, 'freq'), ['#0050dc', '#dc1414', '#787878']);
  eq('lum 模式按明度升序', sandbox.sortPaletteHexesByMode(['#ffffff', '#101010', '#808080'], 'lum'), ['#101010', '#808080', '#ffffff']);

  /* .gpl 与 .hex 色卡解析 */
  const gpl = 'GIMP Palette\nName: Test\n#\n255 0 0 Red\n 0  255  0 Green\n16 32 48 Dark\n';
  eq('解析 GIMP .gpl 色卡', sandbox.parsePaletteText(gpl), ['#ff0000', '#00ff00', '#102030']);
  const hexTxt = '#AABBCC\n112233\n#aabbcc\nnot-a-color\n';
  eq('解析 .hex 色卡并去重', sandbox.parsePaletteText(hexTxt), ['#aabbcc', '#112233']);
}

/* 2. 色卡整合 DOM 结构校验 */
ok('移除重复的 palPickSel 按钮', !html.includes('id="palPickSel"'));
ok('新增并入当前色卡按钮 extMerge', html.includes('id="extMerge"'));
ok('新增整理排序按钮 palSort', html.includes('id="palSort"'));
ok('参考对照含排序下拉 ccRefPalSort', html.includes('id="ccRefPalSort"'));
ok('palFile 支持 .hex / .gpl / 图片', /id="palFile"[^>]*\.hex/.test(html) && /id="palFile"[^>]*\.gpl/.test(html));

/* 3. Lock Alpha + Alpha Matrix 绘画逻辑测试 */
{
  const src = [
    'clamp', 'applyPixelWrite', 'px', 'beginPerfectStroke', 'endPerfectStroke', 'restorePixel'
  ].map(name => extractFunction(script, name)).join('\n');
  const cell = new Uint8ClampedArray(4 * 4); // 2x2
  // (0,0) 不透明红，(1,0) 透明，(0,1) 半透明蓝(alpha=128)
  cell.set([200, 0, 0, 255], 0);
  cell.set([0, 0, 200, 128], 8);
  const layer = { alphaLock: true, cells: [cell] };
  const sandbox = {
    W: 2, H: 2, curFrame: 0,
    doc: { frames: 1 },
    sel: { rect: null, mask: null },
    state: { paintAll: false },
    strokeSnap: null, strokeSnapAll: null, strokeAlphaMap: null, strokeTrail: [],
    activeLayer: () => layer,
    dataBuf: () => layer.cells[0],
    selHas: () => true,
    Uint8ClampedArray, Uint8Array, Math
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'ctex-paint.js' });

  sandbox.beginPerfectStroke();
  sandbox.px(1, 0, [0, 255, 0, 255]); // 透明像素在锁透下不可写入
  eq('Lock Alpha 保护透明像素不被写入', Array.from(cell.slice(4, 8)), [0, 0, 0, 0]);
  sandbox.px(0, 1, [0, 255, 0, 255]); // 半透明像素保留原 alpha=128
  eq('Lock Alpha 保留原有半透明通道', Array.from(cell.slice(8, 12)), [0, 255, 0, 128]);
  sandbox.px(0, 0, [0, 0, 0, 0]); // 锁透下橡皮不擦除 alpha
  eq('Lock Alpha 保护已有像素不被擦透', Array.from(cell.slice(0, 4)), [200, 0, 0, 255]);
  sandbox.endPerfectStroke();

  /* 测试单笔不透明度上限矩阵（Alpha Matrix）：同一笔反复经过同一像素不叠加变脏 */
  layer.alphaLock = false;
  cell.fill(0);
  cell.set([0, 0, 0, 255], 0); // (0,0) 黑底
  sandbox.beginPerfectStroke();
  sandbox.px(0, 0, [255, 255, 255, 128]);
  const firstPass = Array.from(cell.slice(0, 4));
  sandbox.px(0, 0, [255, 255, 255, 128]);
  const secondPass = Array.from(cell.slice(0, 4));
  eq('Alpha Matrix 单笔重复经过不叠加', secondPass, firstPass);
  ok('半透明单笔产生中间灰而非纯白', firstPass[0] > 100 && firstPass[0] < 150, 'got ' + firstPass[0]);
  sandbox.restorePixel(0, 0);
  eq('restorePixel 还原像素并清除 Alpha Matrix', Array.from(cell.slice(0, 4)), [0, 0, 0, 255]);
  sandbox.px(0, 0, [255, 255, 255, 128]);
  eq('restorePixel 后同笔可再次上色', Array.from(cell.slice(0, 4)), firstPass);
  sandbox.endPerfectStroke();
}

/* 4. 曲线 Catmull-Rom LUT 逻辑测试 */
{
  const src = ['clamp', 'evalCurvePoints', 'buildCurveLUT'].map(name => extractFunction(script, name)).join('\n');
  const sandbox = { Math, Uint8Array };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'ctex-curves.js' });

  const idLut = sandbox.buildCurveLUT([[0, 0], [1, 1]]);
  ok('恒等曲线 LUT 端点与中点不变', idLut[0] === 0 && idLut[128] === 128 && idLut[255] === 255);
  const brightLut = sandbox.buildCurveLUT([[0, 0], [0.5, 0.75], [1, 1]]);
  ok('提亮中调曲线提升中灰且保持单调合法', brightLut[128] > 175 && brightLut[128] <= 255 && brightLut[0] === 0 && brightLut[255] === 255,
    'mid=' + brightLut[128]);
  const invertLut = sandbox.buildCurveLUT([[0, 1], [1, 0]]);
  ok('反向曲线正确反转端点与中点', invertLut[0] === 255 && invertLut[255] === 0 && Math.abs(invertLut[128] - 127) <= 1);
}

/* 5. 平铺预览、洋葱皮、曲线/反相控件结构校验 */
ok('画布包含平铺预览按钮与背景画布', html.includes('id="btnTiled"') && html.includes('id="tileBg"'));
ok('画布包含洋葱皮快捷按钮与设置项', html.includes('id="frOnion"') && html.includes('id="frOnionMode"') && html.includes('id="frOnionAbove"'));
ok('图层面板包含锁定透明像素开关', html.includes('id="lyAlphaLock"'));
ok('像素调整面板包含曲线与反相按钮', html.includes('id="btnAdjCurves"') && html.includes('id="btnAdjInvert"'));

console.log(`\nBATCH1 PASS/FAIL: ${pass} passed, ${fail} failed`);
if (failures.length) {
  console.error('\nFailures:');
  failures.forEach(item => console.error(' - ' + item));
  process.exit(1);
}

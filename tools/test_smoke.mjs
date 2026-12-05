#!/usr/bin/env node
/**
 * 行为冒烟测试：补 check_repo.py（只做结构检查）不能覆盖的那部分。
 * 用法：node tools/test_smoke.mjs
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { pass++; }
  else { fail++; failures.push(name + (extra ? '  → ' + extra : '')); }
}

/* ---------- 1. 结构导出（NBT writer） ---------- */
const S = require(path.join(ROOT, 'src/shell/structure-nbt.js'));

const self = await S.__selftest();
ok('structure __selftest', self.ok === true, 'checks=' + (self.checks || []).length);

const gz = await S.writeLitematic({
  name: 'smoke', size: [2, 2, 2],
  palette: ['minecraft:air', 'minecraft:stone'],
  blocks: new Uint32Array([1, 1, 1, 1, 1, 1, 1, 1])
});
ok('gzip magic', gz[0] === 0x1f && gz[1] === 0x8b, 'got ' + gz[0] + ',' + gz[1]);
ok('gzip 非空', gz.length > 100, 'len=' + gz.length);

/* 越界索引必须报错，不能静默写坏文件 */
let threw = false;
try {
  await S.writeLitematic({
    name: 'bad', size: [2, 2, 2],
    palette: ['minecraft:air'],
    blocks: new Uint32Array([5, 0, 0, 0, 0, 0, 0, 0])
  });
} catch (_) { threw = true; }
ok('越界索引报错', threw);

/* 体积上限 */
threw = false;
try {
  S.buildLitematic({
    name: 'huge', size: [300, 300, 300],
    palette: ['minecraft:air'],
    blocks: new Uint32Array(27000000)
  });
} catch (_) { threw = true; }
ok('超 1600 万格报错', threw);

/* ---------- 2. 卡片规整（normCard 必须原样透传 block.custom / create） ---------- */
const coreSrc = fs.readFileSync(path.join(ROOT, 'src/shell/core.js'), 'utf8');
ok('core.js 有 normCard', /function normCard\s*\(/.test(coreSrc));
ok('normCard 透传 block', /out\.block\s*=\s*c\.block/.test(coreSrc));
ok('normCard 透传 create', /out\.create\s*=\s*c\.create/.test(coreSrc));

/* ---------- 3. 导出的模型路径规则 ---------- */
const exSrc = fs.readFileSync(path.join(ROOT, 'src/shell/exporter.js'), 'utf8');
ok('exporter 有 block.custom 分支', /c\.block\s*&&\s*c\.block\.custom/.test(exSrc));
ok('导出 models/block', /models\/block\//.test(exSrc));
ok('导出 blockstates', /blockstates\//.test(exSrc));

/* ---------- 4. 插件 RPC 面 ---------- */
const plugSrc = fs.readFileSync(path.join(ROOT, 'src/shell/plugins.js'), 'utf8');
for (const m of ['library.list', 'assets.fetchTextures', 'structure.writeLitematic', 'download']) {
  ok('RPC ' + m, plugSrc.includes("'" + m + "'"));
}
ok('editorPanels 校验存在', /validateEditorPanels/.test(plugSrc));
ok('editorPanels 构建存在', /function panelHTML/.test(plugSrc));

/* ---------- 5. 静态清单一致性（check_repo 已做，这里只兜住最常见的手滑） ---------- */
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/static_manifest.json'), 'utf8'));
for (const a of manifest.sw_assets || []) {
  const p = path.join(ROOT, a.replace(/^\.\//, ''));
  ok('sw_asset 存在 ' + a, fs.existsSync(p));
}

const gifPage = fs.readFileSync(path.join(ROOT, 'plugins/gif-export/plugin.html'), 'utf8');
const gifScript = gifPage.match(/<script>([\s\S]*?)<\/script>/)[1];
const crops = [];
const gifControls = new Map();
const gifSandbox = {
  window: { addEventListener() {}, parent: { postMessage() {} } },
  document: {
    querySelector(id) {
      if (!gifControls.has(id)) gifControls.set(id, { addEventListener() {}, querySelector() { return null; }, appendChild() {} });
      return gifControls.get(id);
    },
    createElement() {
      return {
        style: {},
        getContext() {
          let crop;
          return {
            clearRect() {},
            drawImage(_image, x, y) { crop = [x, y]; crops.push(crop); },
            getImageData() { return { data: Uint8ClampedArray.of(32 * crop[0], 32 * crop[1], 0, 255) }; },
            createImageData() { return { data: new Uint8ClampedArray(4) }; },
            putImageData() {}
          };
        }
      };
    }
  },
  crops
};
vm.createContext(gifSandbox);
gifSandbox.document.querySelector('#previewWrap').getBoundingClientRect = () => ({width: 100, height: 100});
const gifResult = await vm.runInContext(gifScript.replace('})();', `return (async () => {
  playing = false;
  q('#delay').value = '';
  current = {frameW: 2, frameH: 3, frameCount: 4, animation: {frametime: 2, frames: [{index: 3, time: 5}, 0, 3, 70]}};
  await decodeFrames({naturalWidth: 4, naturalHeight: 6});
  const delays = frameCache.map((_, i) => playbackDelay(i));
  const bytes = encodeGif({width: 1, height: 1, frames: frameCache.map(frame => frame.pixels), delays, loop: true});
  return {delays, bytes};
})();\n})();`), gifSandbox);
ok('GIF 网格取样与重复帧缓存', JSON.stringify(crops) === '[[2,3],[0,0]]');
ok('GIF 原始播放序列时长', JSON.stringify(gifResult.delays) === '[250,100,100]');
const gceDelays = [];
for (let i = 0; i < gifResult.bytes.length - 5; i++) {
  const b = gifResult.bytes;
  if (b[i] === 0x21 && b[i + 1] === 0xf9 && b[i + 2] === 4) gceDelays.push(b[i + 4] | b[i + 5] << 8);
}
ok('GIF 文件写入每帧时长', JSON.stringify(gceDelays) === '[25,10,10]');

/* ---------- 6. 自定义纹理选区 ---------- */
const ctexEmbedded = fs.readFileSync(path.join(ROOT, 'src/embedded/ctex.js'), 'utf8');
const ctexBase64 = ctexEmbedded.match(/window\.EMBEDDED_SOURCES\["ctex"\]\s*=\s*"([A-Za-z0-9+/=]+)"/)?.[1];
if (!ctexBase64) throw new Error('找不到编码后的 ctex HTML');
const ctexHtml = Buffer.from(ctexBase64, 'base64').toString('utf8');
const ctexScript = ctexHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!ctexScript) throw new Error('找不到 ctex 经典脚本');
const selectionSrc = ['selectionBounds', 'maskFromDrag', 'maskFromColor', 'combineSelectionMasks'].map(name => {
  const declaration = ctexScript.match(new RegExp(`^function ${name}\\([^\\n]*\\{[\\s\\S]*?^\\}`, 'm'))?.[0];
  if (!declaration) throw new Error('找不到 ctex 选区函数 ' + name);
  return declaration;
}).join('\n');

let activePixels;
const selectionVm = vm.createContext({ W: 5, H: 4, Uint8Array, dataBuf: () => activePixels });
const { maskFromDrag, maskFromColor, combineSelectionMasks } = vm.runInContext(
  `${selectionSrc}\n({ maskFromDrag, maskFromColor, combineSelectionMasks })`, selectionVm
);
function checkMask(name, mask, ...rows) {
  const actual = Array.from(mask).join(',');
  const expected = [...rows.join('')].join(',');
  ok('ctex ' + name, mask instanceof Uint8Array && actual === expected, `预期 ${expected}，实际 ${actual}`);
}

checkMask('矩形反向拖动并裁剪', maskFromDrag({ mode: 'rect', x0: 2, y0: 2, x1: -1, y1: 1 }),
  '00000', '11100', '11100', '00000');
checkMask('偶数尺寸椭圆选区对称', maskFromDrag({ mode: 'ellipse', x0: 0, y0: 0, x1: 3, y1: 3 }),
  '01100', '11110', '11110', '01100');
checkMask('单像素椭圆选区', maskFromDrag({ mode: 'ellipse', x0: 4, y0: 3, x1: 4, y1: 3 }),
  '00000', '00000', '00000', '00001');
const lassoDrag = { mode: 'lasso', x0: 0, y0: 0, x1: 0, y1: 3 };
checkMask('套索闭合凹多边形并裁剪', maskFromDrag({ ...lassoDrag,
  path: [[-0.2, 0.2], [3.8, 0.2], [3.8, 1.2], [1.8, 1.2], [1.8, 3.8], [-0.2, 3.8]]
}), '11110', '11000', '11000', '11000');
checkMask('两点套索选区为空', maskFromDrag({ ...lassoDrag, path: [[0.2, 0.2], [0.2, 3.8]] }),
  '00000', '00000', '00000', '00000');

selectionVm.W = 4;
selectionVm.H = 3;
const seed = [40, 50, 60, 128];
activePixels = Uint8ClampedArray.from([
  ...seed, 45, 45, 65, 128, 40, 50, 66, 128, ...seed,
  46, 50, 60, 128, ...seed, 40, 50, 60, 127, 90, 80, 70, 0,
  10, 20, 30, 0, 40, 56, 60, 128, ...seed, 0, 0, 0, 0
]);
checkMask('魔棒仅走四邻且容差包含临界值', maskFromColor(0, 0, 5, true), '1100', '0100', '0000');
checkMask('全画布颜色匹配逐通道计算且 alpha 必须相同', maskFromColor(0, 0, 5, false), '1101', '0100', '0010');
checkMask('零容差精确匹配', maskFromColor(0, 0, 0, false), '1001', '0100', '0010');
checkMask('透明像素忽略 RGB 且连通不跨行', maskFromColor(3, 1, 0, true), '0000', '0001', '0001');
checkMask('全画布颜色匹配包含不相连的透明像素', maskFromColor(3, 1, 0, false), '0000', '0001', '1001');
activePixels = new Uint8ClampedArray(4 * selectionVm.W * selectionVm.H);
checkMask('魔棒使用当前像素缓冲区', maskFromColor(0, 0, 0, false), '1111', '1111', '1111');

const baseMask = Uint8Array.of(1, 1, 0, 0);
const nextMask = Uint8Array.of(0, 1, 1, 0);
for (const [op, withBase, withoutBase] of [
  ['new', '0110', '0110'], ['add', '1110', '0110'],
  ['sub', '1000', '0000'], ['int', '0100', '0000']
]) {
  checkMask('合并选区 ' + op, combineSelectionMasks(baseMask, nextMask, op), withBase);
  checkMask('从空集合合并选区 ' + op, combineSelectionMasks(null, nextMask, op), withoutBase);
}

/* ---------- 7. 模组纹理保持已知的图集布局与元数据 ---------- */
const modEditorSrc = fs.readFileSync(path.join(ROOT, 'src/shell/editors.js'), 'utf8');
const extract = (src, name) => src.match(new RegExp(`^function ${name}\\([^\\n]*\\{[\\s\\S]*?^\\}`, 'm'))?.[0] || '';
const modEditorVM = vm.createContext({makeThumbInfo:() => ({url:'thumb', w:16, h:16})});
const captureTexture = vm.runInContext([
  ...['parseTextureMcmeta', 'cardTextureMcmeta', 'textureFrameSize'].map(name => extract(coreSrc, name)),
  extract(modEditorSrc, 'textureEditorOutput'), 'textureEditorOutput'
].join('\n'), modEditorVM);
function projectOutput(card, frames, columns, animation, initial){
  const size = {w:16, h:16, frames};
  const win = {CT:{getSize:() => size, snapshot:() => ({columns})}, buildMcmeta:() => ({animation}),
    buildStripCanvas:({columns}) => ({width:16 * columns, height:16 * Math.ceil(frames / columns), toDataURL:() => 'data:image/png;base64,AAA='})};
  return captureTexture(win, {kind:'anim', _modCanvasMeta:{animation:initial}}, card, true);
}
const oldAnimation = {width:16, height:16, frametime:4, frames:[0,1,2,3], keep:'保留'};
const originalCard = {texSize:{w:16,h:16,frames:4}, mcmeta:{animation:oldAnimation, texture:{blur:false}, extra:{custom:1}}};
const tiled = projectOutput(originalCard, 4, 2, {frametime:4,width:16,height:16}, {frametime:4,width:16,height:16});
ok('工程动画保持双列图集与明确帧序列', tiled.cv.width === 32 && tiled.cv.height === 32 && JSON.stringify(tiled.next.mcmeta.animation) === JSON.stringify(oldAnimation));
ok('工程动作保留未知区段与显式 false', tiled.next.mcmeta.extra.custom === 1 && tiled.next.mcmeta.texture.blur === false);
const oneFrame = projectOutput(originalCard, 1, 1, {frametime:4}, {frametime:4,width:16,height:16});
ok('工程动画缩成一帧仍保留动画并去掉失效帧序列', oneFrame.next.anim && oneFrame.next.mcmeta.animation.frametime === 4 && !('frames' in oneFrame.next.mcmeta.animation));
const minimalMeta = {animation:{frametime:4}};
const vertical = projectOutput({texSize:{w:16,h:16,frames:5}, mcmeta:minimalMeta}, 5, 1, {frametime:4}, {frametime:4});
ok('只画像素时不会展开原来隐式的帧尺寸', JSON.stringify(vertical.next.mcmeta) === JSON.stringify(minimalMeta));

/* ---------- 结果 ---------- */
console.log('\n' + (fail === 0 ? 'SMOKE PASS' : 'SMOKE FAIL') + '  pass=' + pass + ' fail=' + fail);
if (fail) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}

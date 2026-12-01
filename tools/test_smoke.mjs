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

/* ---------- 结果 ---------- */
console.log('\n' + (fail === 0 ? 'SMOKE PASS' : 'SMOKE FAIL') + '  pass=' + pass + ' fail=' + fail);
if (fail) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}

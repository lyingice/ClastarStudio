#!/usr/bin/env node
/**
 * 1.2.0 批次二回归测试：变种工坊固定区域保护选区系统
 * 用法：node tools/test_variant_mask.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jsSrc = fs.readFileSync(path.join(ROOT, 'src/shell/variants.js'), 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'styles/variants.css'), 'utf8');

const storage = Object.create(null);
const context = vm.createContext({
  console,
  Buffer,
  Uint8Array,
  Uint8ClampedArray,
  Int32Array,
  Float32Array,
  Set,
  Map,
  Math,
  localStorage: {
    getItem(k) { return Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null; },
    setItem(k, v) { storage[k] = String(v); }
  },
  document: { createElement() { return {}; } }
});
vm.runInContext(jsSrc, context, { filename: 'src/shell/variants.js' });

const {
  variantEncodeMask,
  variantDecodeMask,
  variantResampleMask,
  variantMagicWandMask,
  variantApplyPresetMask,
  variantBuildProtectedFlags,
  variantComputePixels,
  variantSetMask,
  variantGetMask,
  variantHasMask,
  variantMaskSummary
} = context;

function makeRgba(pixels) {
  const out = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach((p, i) => {
    out[i * 4] = p[0];
    out[i * 4 + 1] = p[1];
    out[i * 4 + 2] = p[2];
    out[i * 4 + 3] = p[3];
  });
  return out;
}

let pass = 0;
function check(name, fn) {
  fn();
  pass++;
  console.log('✔ ' + name);
}

check('位打包蒙版编解码无损往返且空蒙版返回空串', () => {
  const empty = new Uint8Array(256);
  assert.equal(variantEncodeMask(empty), '');
  const m = new Uint8Array(256);
  m[0] = 1; m[7] = 1; m[8] = 1; m[129] = 1; m[255] = 1;
  const b64 = variantEncodeMask(m);
  assert.ok(b64.length > 0);
  const back = variantDecodeMask(b64, 256);
  assert.deepEqual(Array.from(back), Array.from(m));
});

check('蒙版跨分辨率重采样（16x16 <-> 32x32）保持相对区域', () => {
  const m16 = new Uint8Array(16 * 16);
  for (let y = 8; y < 16; y++) for (let x = 0; x < 8; x++) m16[y * 16 + x] = 1;
  const m32 = variantResampleMask(m16, 16, 16, 32, 32);
  assert.equal(m32[16 * 32 + 0], 1);
  assert.equal(m32[31 * 32 + 15], 1);
  assert.equal(m32[0 * 32 + 31], 0);
  assert.equal(m32[15 * 32 + 0], 0);
});

check('魔棒连通选区遵守容差与四邻域，不跨透明缝隙', () => {
  // 4x2 图：左边 2x2 为相近棕色（木柄），第 3 列透明，第 4 列同色棕色不连通
  const brownA = [120, 80, 40, 255];
  const brownB = [128, 84, 44, 255];
  const clear = [0, 0, 0, 0];
  const blade = [200, 200, 220, 255];
  const data = makeRgba([
    brownA, brownB, clear, brownA,
    brownB, blade,  clear, brownA
  ]);
  const wand = variantMagicWandMask(data, 4, 2, 0, 0, 10);
  assert.deepEqual(Array.from(wand), [1, 1, 0, 0, 1, 0, 0, 0]);
});

check('预设模板 sword_handle 保护左下剑柄并保留右上剑刃可换色', () => {
  const opaque = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) { opaque[i * 4] = 150; opaque[i * 4 + 3] = 255; }
  const m = variantApplyPresetMask('sword_handle', 16, 16, opaque);
  assert.equal(m[15 * 16 + 0], 1);   // 左下角柄尾受保护
  assert.equal(m[13 * 16 + 2], 1);   // 柄身受保护
  assert.equal(m[1 * 16 + 14], 0);   // 右上剑尖参与换色
  assert.equal(m[2 * 16 + 13], 0);   // 剑刃主体参与换色
});

check('预设模板 tool_handle 与 border 正确划分区域', () => {
  const opaque = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) { opaque[i * 4] = 150; opaque[i * 4 + 3] = 255; }
  const tool = variantApplyPresetMask('tool_handle', 16, 16, opaque);
  assert.equal(tool[15 * 16 + 0], 1); // 柄底
  assert.equal(tool[10 * 16 + 5], 1); // 斜柄中段
  assert.equal(tool[2 * 16 + 13], 0); // 右上工具头不被保护
  const border = variantApplyPresetMask('border', 16, 16, opaque);
  assert.equal(border[0], 1);
  assert.equal(border[8 * 16 + 8], 0);
});

check('variantComputePixels 保留受保护像素原色，且只按未保护区拉伸明度区间', () => {
  // 4x1 图：
  // px0: 很暗的木柄 (20, 12, 8) -> 被蒙版保护
  // px1: 剑身暗部 (120, 120, 120) -> 未保护
  // px2: 剑身亮部 (220, 220, 220) -> 未保护
  // px3: 透明像素 (0, 0, 0, 0)
  const src = makeRgba([
    [20, 12, 8, 255],
    [120, 120, 120, 255],
    [220, 220, 220, 255],
    [0, 0, 0, 0]
  ]);
  const mask = new Uint8Array([1, 0, 0, 0]);
  const ramp = ['#0000ff', '#00ff00']; // 暗端纯蓝 -> 亮端纯绿
  const out = variantComputePixels(src, 4, 1, ramp, {
    autoStretch: true,
    protectEdge: false,
    preserveBlack: false,
    invert: false,
    contrast: 1,
    gamma: 1
  }, { w: 4, h: 1, mask });

  // px0 原样保留木柄原色
  assert.deepEqual(Array.from(out.slice(0, 4)), [20, 12, 8, 255]);
  // px1 是未保护区最暗点，经 autoStretch 后应精确落到色阶暗端 #0000ff（不被木柄 20 亮度拉偏）
  assert.deepEqual(Array.from(out.slice(4, 8)), [0, 0, 255, 255]);
  // px2 是未保护区最亮点，应落到色阶亮端 #00ff00
  assert.deepEqual(Array.from(out.slice(8, 12)), [0, 255, 0, 255]);
  // px3 透明保持透明
  assert.equal(out[15], 0);
});

check('同色豁免按容差保护匹配像素且跳过透明像素', () => {
  const src = makeRgba([
    [140, 90, 40, 255], // 精确匹配豁免色
    [146, 94, 36, 255], // 在容差内
    [220, 220, 220, 255], // 明显不同，参与换色
    [140, 90, 40, 0] // 透明
  ]);
  const entry = { w: 4, h: 1, bits: '', exemptColors: ['#8c5a28'], colorTol: 12 };
  const flags = variantBuildProtectedFlags(src, 4, 1, entry);
  assert.deepEqual(Array.from(flags), [1, 1, 0, 0]);
  const out = variantComputePixels(src, 4, 1, ['#102030', '#aabbcc'], {
    autoStretch: false, protectEdge: false, preserveBlack: false
  }, entry);
  assert.deepEqual(Array.from(out.slice(0, 4)), [140, 90, 40, 255]);
  assert.deepEqual(Array.from(out.slice(4, 8)), [146, 94, 36, 255]);
  assert.notDeepEqual(Array.from(out.slice(8, 12)), [220, 220, 220, 255]);
});

check('保护配置持久化存取与清空行为', () => {
  const m = new Uint8Array(16);
  m[2] = 1; m[3] = 1;
  variantSetMask('asset-sword', { w: 4, h: 4, bits: variantEncodeMask(m), exemptColors: ['#8C5A28'], colorTol: 22 });
  assert.equal(variantHasMask('asset-sword'), true);
  const loaded = variantGetMask('asset-sword');
  assert.deepEqual(Array.from(loaded.exemptColors), ['#8c5a28']);
  assert.equal(loaded.colorTol, 22);
  assert.equal(variantMaskSummary(loaded), '2 px 蒙版 · 1 豁免色');
  variantSetMask('asset-sword', null);
  assert.equal(variantHasMask('asset-sword'), false);
});

check('UI 模板与样式包含保护选区编辑弹窗及快捷入口', () => {
  for (const id of ['varMaskEdit', 'varMaskModal', 'varMaskCanvas', 'varMaskPreview', 'varMaskInvert', 'varMaskCopyAll', 'varExemptList']) {
    assert.ok(jsSrc.includes('id="' + id + '"'), 'variants.js 缺少 #' + id);
  }
  for (const cls of ['.var-mask-modal', '.var-row-mask-btn', '.var-exempt-chip', '.var-src-mask-dot']) {
    assert.ok(cssSrc.includes(cls), 'variants.css 缺少样式 ' + cls);
  }
});

console.log(`\nVARIANT MASK PASS: ${pass} passed, 0 failed`);

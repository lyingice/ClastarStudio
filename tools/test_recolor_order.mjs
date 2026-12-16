import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/shell/recolor.js', import.meta.url), 'utf8');
const context = vm.createContext({ console, document: { addEventListener(){} } });
vm.runInContext(source, context, { filename: 'src/shell/recolor.js' });
const {
  recolorExtract,
  recolorSortPaletteHexes,
  recolorSortClusterColors
} = context;

function imageData(pixels, width = pixels.length, height = 1){
  const data = new Uint8ClampedArray(pixels.length * 4);
  pixels.forEach((p, i) => {
    data[i * 4] = p[0];
    data[i * 4 + 1] = p[1];
    data[i * 4 + 2] = p[2];
    data[i * 4 + 3] = p[3];
  });
  return { data, width, height };
}
function hex(r, g, b){ return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join(''); }

/* 与 tools/.decoded/ctex.html 的 paletteSortHexes 同款，作为对齐基准。 */
function paletteSortReference(hexes){
  const groups = { gray: [], red: [], orange: [], yellow: [], green: [], blue: [], magenta: [] };
  const rgbOf = value => {
    const m = /^#([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(value);
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  };
  const dist = (a, b) => Math.sqrt((a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2);
  for(const value of hexes){
    const rgb = rgbOf(value);
    const diff = Math.abs(rgb[0]-rgb[1]) + Math.abs(rgb[1]-rgb[2]) + Math.abs(rgb[0]-rgb[2]);
    if(diff < 74){ groups.gray.push(value); continue; }
    const distances = {
      red: dist(rgb, [250, 0, 0]),
      orange: dist(rgb, [240, 127, 0]) * 1.4,
      yellow: dist(rgb, [265, 240, 0]) * 1.4,
      green: dist(rgb, [0, 255, 0]),
      blue: dist(rgb, [0, 50, 240]),
      magenta: dist(rgb, [255, 0, 255]) * 1.4
    };
    const closest = Object.keys(distances).reduce((a, b) => distances[a] < distances[b] ? a : b);
    groups[closest].push(value);
  }
  const out = [];
  for(const key of ['gray', 'red', 'orange', 'yellow', 'green', 'blue', 'magenta']){
    groups[key].sort((a, b) => {
      const ra = rgbOf(a), rb = rgbOf(b);
      return (ra[0] + ra[1] + ra[2]) - (rb[0] + rb[1] + rb[2]);
    });
    out.push(...groups[key]);
  }
  return out;
}

/* 1. 色相桶顺序与桶内 RGB 总和排序 */
const buckets = ['#ffffff', '#ff0000', '#ff8000', '#ffff00', '#00ff00', '#0000ff', '#ff00ff'];
assert.deepEqual([...recolorSortPaletteHexes(buckets)], [
  '#ffffff', '#ff0000', '#ff8000', '#ffff00', '#00ff00', '#0000ff', '#ff00ff'
]);

/* 2. 蓝色桶内按 RGB 总和而不是亮度：旧实现会把 #0000ff 排在 #007070 前 */
assert.deepEqual([...recolorSortPaletteHexes(['#0000ff', '#007070'])], ['#007070', '#0000ff']);

/* 3. 与色卡参考排序逐项一致（含灰色、彩色和不同频次） */
const sample = [
  '#ffffff', '#000000', '#777777', '#ff0000', '#c00000', '#ff8000',
  '#ffff00', '#00ff00', '#007070', '#0000ff', '#ff00ff', '#c06060'
];
assert.deepEqual([...recolorSortPaletteHexes(sample)], paletteSortReference(sample));

/* 4. 置换源色不再按频次排序：低频深红仍排在高频亮红前 */
const sourcePixels = [
  ...Array.from({ length: 12 }, () => [255, 0, 0, 255]),
  [192, 0, 0, 255],
  ...Array.from({ length: 3 }, () => [0, 96, 96, 255])
];
const exact = recolorExtract(imageData(sourcePixels), 'exact', 6);
assert.deepEqual([...exact.colors].map(c => c.hex), ['#c00000', '#ff0000', '#006060']);
assert.equal(exact.unique, 3);
assert.equal(exact.truncated, false);
assert.equal(exact.colors[0].count, 1);
assert.equal(exact.colors[1].count, 12);

/* 5. 半透明像素保持原有排除规则 */
const withAlpha = recolorExtract(imageData([
  [255, 0, 0, 127],
  [0, 255, 0, 128]
]), 'exact', 6);
assert.deepEqual([...withAlpha.colors].map(c => c.hex), ['#00ff00']);

/* 6. 超过 30 色只截取色卡排序后的前 30 个，并标记 truncated */
const grays = Array.from({ length: 31 }, (_, i) => [i, i, i, 255]);
const truncated = recolorExtract(imageData(grays), 'exact', 6);
assert.equal(truncated.unique, 31);
assert.equal(truncated.colors.length, 30);
assert.equal(truncated.colors[0].hex, '#000000');
assert.equal(truncated.colors[29].hex, '#1d1d1d');
assert.equal(truncated.truncated, true);

/* 7. 合并相近色主色按像素数降序，同数量按 HEX */
const clusters = [
  { hex: '#00ff00', count: 3 },
  { hex: '#ff0000', count: 6 },
  { hex: '#0000ff', count: 3 }
];
assert.deepEqual(
  [...recolorSortClusterColors(clusters)].map(c => c.hex),
  ['#ff0000', '#0000ff', '#00ff00']
);

console.log('RECOLOR ORDER PASS');

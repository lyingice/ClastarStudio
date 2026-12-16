import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const read = rel => fs.readFileSync(new URL(rel, root), 'utf8');

const source = read('src/shell/slicer.js');
const sandbox = {
  console,
  Math,
  Date,
  Set,
  Map,
  Uint8Array,
  Uint8ClampedArray,
  Int32Array,
  Array,
  Object,
  Number,
  String,
  Boolean,
  document: {},
  window: {}
};
const context = vm.createContext(sandbox);
vm.runInContext(source + '\nthis.__PWSlicer = PWSlicer;', context, { filename: 'src/shell/slicer.js' });
const S = context.__PWSlicer;
assert.ok(S && typeof S.sliceGrid === 'function', 'PWSlicer 应正确暴露算法 API');

function makeRgba(w, h, rects = []){
  const buf = new Uint8ClampedArray(w * h * 4);
  for(const r of rects){
    const a = r.a ?? 255;
    for(let y = r.y; y < r.y + r.h; y++){
      for(let x = r.x; x < r.x + r.w; x++){
        if(x < 0 || y < 0 || x >= w || y >= h) continue;
        const idx = (y * w + x) * 4;
        buf[idx] = r.r ?? 200;
        buf[idx + 1] = r.g ?? 120;
        buf[idx + 2] = r.b ?? 80;
        buf[idx + 3] = a;
      }
    }
  }
  return buf;
}

const plain = v => JSON.parse(JSON.stringify(v));

let passed = 0;
function test(name, fn){
  fn();
  passed++;
  console.log('PASS:', name);
}

test('regionHasOpaque 透明阈值判定', () => {
  const buf = makeRgba(8, 8, [
    { x: 1, y: 1, w: 2, h: 2, a: 7 },
    { x: 5, y: 5, w: 1, h: 1, a: 8 }
  ]);
  assert.equal(S.regionHasOpaque(buf, 8, 8, 0, 0, 4, 4, 8), false);
  assert.equal(S.regionHasOpaque(buf, 8, 8, 4, 4, 4, 4, 8), true);
});

test('sliceGrid 网格拆分、跳过空块与偏移间距', () => {
  const buf = makeRgba(64, 32, [
    { x: 2, y: 2, w: 4, h: 4 },
    { x: 34, y: 2, w: 4, h: 4 },
    { x: 18, y: 20, w: 4, h: 4 }
  ]);
  const nonEmpty = plain(S.sliceGrid(buf, 64, 32, { cellW: 16, cellH: 16, skipEmpty: true }));
  assert.equal(nonEmpty.length, 3);
  assert.deepEqual(
    nonEmpty.map(s => [s.row, s.col, s.x, s.y, s.w, s.h, s.index]),
    [
      [0, 0, 0, 0, 16, 16, 1],
      [0, 2, 32, 0, 16, 16, 2],
      [1, 1, 16, 16, 16, 16, 3]
    ]
  );

  const allCells = plain(S.sliceGrid(buf, 64, 32, { cellW: 16, cellH: 16, skipEmpty: false }));
  assert.equal(allCells.length, 8);

  const gapped = plain(S.sliceGrid(buf, 64, 32, {
    cellW: 12, cellH: 12, offsetX: 2, offsetY: 2, gapX: 4, gapY: 4, skipEmpty: false
  }));
  assert.equal(gapped.length, 8);
  assert.equal(gapped[1].x, 18);
  assert.equal(gapped[4].y, 18);

  const capped = plain(S.sliceGrid(null, 64, 64, { cellW: 1, cellH: 1, skipEmpty: false }));
  assert.equal(capped.length, 512);
});

test('sliceIslands 连通岛检测、噪点过滤、合并间距与阅读顺序', () => {
  const buf = makeRgba(48, 32, [
    { x: 26, y: 3, w: 6, h: 5 },  // row 0 right
    { x: 3, y: 2, w: 5, h: 6 },   // row 0 left
    { x: 10, y: 4, w: 4, h: 3 },  // 2px to the right of (3..7) -> gap is 2px (x=8,9)
    { x: 14, y: 18, w: 8, h: 8 }, // row 1
    { x: 45, y: 30, w: 1, h: 1 }  // 1px stray noise
  ]);

  const separate = plain(S.sliceIslands(buf, 48, 32, { mergeGap: 0, minPixels: 2 }));
  assert.equal(separate.length, 4);
  assert.deepEqual(
    separate.map(s => [s.row, s.col, s.x, s.y, s.w, s.h]),
    [
      [0, 0, 3, 2, 5, 6],
      [0, 1, 10, 4, 4, 3],
      [0, 2, 26, 3, 6, 5],
      [1, 0, 14, 18, 8, 8]
    ]
  );

  // mergeGap=2 -> r=3, bridges x=7 to x=10 (dx=3)
  const merged = plain(S.sliceIslands(buf, 48, 32, { mergeGap: 2, minPixels: 2 }));
  assert.equal(merged.length, 3);
  assert.deepEqual([merged[0].x, merged[0].y, merged[0].w, merged[0].h], [3, 2, 11, 6]);
  assert.equal(merged[2].row, 1);
});

test('mergeSlices 合并多个相邻切片并重排序号', () => {
  const slices = [
    { id: 'a', index: 1, row: 0, col: 0, x: 0, y: 0, w: 16, h: 16, enabled: true, customName: 'door_top' },
    { id: 'b', index: 2, row: 0, col: 1, x: 16, y: 0, w: 16, h: 16, enabled: true, customName: 'other' },
    { id: 'c', index: 3, row: 1, col: 0, x: 0, y: 16, w: 16, h: 16, enabled: true, customName: '' }
  ];
  const merged = plain(S.mergeSlices(slices, ['a', 'c']));
  assert.equal(merged.length, 2);
  assert.deepEqual([merged[0].x, merged[0].y, merged[0].w, merged[0].h], [0, 0, 16, 32]);
  assert.equal(merged[0].customName, 'door_top');
  assert.equal(merged[0].index, 1);
  assert.equal(merged[1].id, 'b');
  assert.equal(merged[1].index, 2);

  const unchanged = plain(S.mergeSlices(slices, ['a']));
  assert.equal(unchanged.length, 3);
});

test('resolveNormalizedSize 尺寸规整策略', () => {
  assert.deepEqual(plain(S.resolveNormalizedSize(12, 10, 'keep')), { w: 12, h: 10 });
  assert.deepEqual(plain(S.resolveNormalizedSize(12, 10, 'auto_pow2')), { w: 16, h: 16 });
  assert.deepEqual(plain(S.resolveNormalizedSize(20, 14, 'auto_pow2')), { w: 32, h: 32 });
  assert.deepEqual(plain(S.resolveNormalizedSize(40, 40, 'auto_pow2')), { w: 64, h: 64 });
  assert.deepEqual(plain(S.resolveNormalizedSize(90, 30, 'auto_pow2')), { w: 128, h: 128 });
  assert.deepEqual(plain(S.resolveNormalizedSize(150, 100, 'auto_pow2')), { w: 150, h: 150 });
  assert.deepEqual(plain(S.resolveNormalizedSize(16, 16, '32')), { w: 32, h: 32 });
  assert.deepEqual(plain(S.resolveNormalizedSize(48, 16, '32')), { w: 48, h: 32 });
});

test('pairSlicesToBlocks 四种方块配对规则与禁用过滤', () => {
  const mk = (id, enabled = true, customName = '') => ({ id, enabled, customName });
  const list = [mk('s1', true, 'stone'), mk('s2', false), mk('s3'), mk('s4'), mk('s5'), mk('s6'), mk('s7'), mk('s8')];

  const single = plain(S.pairSlicesToBlocks(list, 'single', 'pack'));
  assert.equal(single.length, 7);
  assert.equal(single[0].name, 'stone');
  assert.deepEqual(single[0].slots, { all: 's1' });
  assert.equal(single[1].slots.all, 's3');

  const col2 = plain(S.pairSlicesToBlocks(list.slice(0, 4), 'column2', 'log'));
  assert.equal(col2.length, 2);
  assert.deepEqual(col2[0].slots, { top: 's1', side: 's3' });
  assert.deepEqual(col2[1].slots, { top: 's4', side: 's4' });

  const tb3 = plain(S.pairSlicesToBlocks(list.slice(0, 5), 'tb_side3', 'grass'));
  assert.equal(tb3.length, 2);
  assert.deepEqual(tb3[0].slots, { top: 's1', side: 's3', bottom: 's4' });
  assert.deepEqual(tb3[1].slots, { top: 's5', side: 's5', bottom: 's5' });

  const six6 = plain(S.pairSlicesToBlocks(list, 'six6', 'furnace'));
  assert.equal(six6.length, 2);
  assert.deepEqual(six6[0].slots, {
    top: 's1', bottom: 's3', north: 's4', south: 's5', east: 's6', west: 's7'
  });
  assert.deepEqual(six6[1].slots, {
    top: 's8', bottom: 's8', north: 's8', south: 's8', east: 's8', west: 's8'
  });
});

test('formatSliceName 模板占位符与非法字符清理', () => {
  assert.equal(
    S.formatSliceName('{base}_r{row}_c{col}_{index}', { base: 'ores:2026', row: 2, col: 3, index: 7 }),
    'ores_2026_r2_c3_7'
  );
  assert.equal(S.formatSliceName('a/b*c?d', { base: 'x', index: 1 }), 'a_b_c_d');
});

test('壳层与静态清单接入校验', () => {
  const coreJs = read('src/shell/core.js');
  const extJs = read('src/shell/extensions.js');
  const edJs = read('src/shell/editors.js');
  const html = read('index.html');
  const sw = read('sw.js');
  const manifest = JSON.parse(read('tools/static_manifest.json'));

  assert.match(coreJs, /t\.kind\s*===\s*'slicer'/);
  assert.match(coreJs, /PWSlicer\.mount\(t,\s*eds\)/);
  assert.match(extJs, /id:\s*'atlas-slicer'/);
  assert.match(extJs, /'atlas-slicer':\s*'slicer'/);
  assert.match(edJs, /slice-atlas/);
  assert.match(edJs, /PWSlicer\.open/);
  assert.match(html, /styles\/slicer\.css/);
  assert.match(html, /src\/shell\/slicer\.js/);
  assert.match(sw, /\.\/styles\/slicer\.css/);
  assert.match(sw, /\.\/src\/shell\/slicer\.js/);
  assert.ok(manifest.sw_assets.includes('./styles/slicer.css'));
  assert.ok(manifest.sw_assets.includes('./src/shell/slicer.js'));
});

console.log(`ATLAS SLICER PASS (${passed} tests)`);

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const CORE_BEGIN = '/* ==== COVER_OUTLINE_CORE_BEGIN ==== */';
const CORE_END = '/* ==== COVER_OUTLINE_CORE_END ==== */';
const pluginPath = new URL('../plugins/cover-outline/plugin.html', import.meta.url);
const sourceLabel = 'plugins/cover-outline/plugin.html (inline marked block)';

function extractMarkedScript(text) {
  const begin = text.indexOf(CORE_BEGIN);
  if (begin === -1) throw new Error('plugin.html is missing ' + CORE_BEGIN);
  const end = text.indexOf(CORE_END, begin + CORE_BEGIN.length);
  if (end === -1) throw new Error('plugin.html is missing ' + CORE_END);
  return text.slice(begin, end + CORE_END.length);
}

// Single source of truth: execute exactly the marked block shipped inside
// plugin.html. There is no second copy of the core in tools/.
const coreSource = extractMarkedScript(readFileSync(pluginPath, 'utf8'));

const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(coreSource, sandbox, { filename: sourceLabel });
const core = sandbox.CoverOutline;

function makeImage(width, height) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

function setPixel(image, x, y, rgba) {
  const index = (y * image.width + x) * 4;
  image.data[index] = rgba[0];
  image.data[index + 1] = rgba[1];
  image.data[index + 2] = rgba[2];
  image.data[index + 3] = rgba[3];
}

function fillRect(image, x0, y0, x1, y1, rgba) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) setPixel(image, x, y, rgba);
  }
}

function getPixel(image, x, y) {
  const index = (y * image.width + x) * 4;
  return [
    image.data[index],
    image.data[index + 1],
    image.data[index + 2],
    image.data[index + 3]
  ];
}

function render(image, options) {
  return core.render(image.data, image.width, image.height, options);
}

test('核心是带标记的经典脚本，可由 VM 加载', t => {
  t.diagnostic('core source: ' + sourceLabel);
  assert.ok(coreSource.includes(CORE_BEGIN), 'missing begin marker');
  assert.ok(coreSource.includes(CORE_END), 'missing end marker');

  const esmLines = coreSource.split(/\r?\n/).filter(line => /^\s*(?:import|export)\b/.test(line));
  assert.deepEqual(esmLines, [], 'core must not contain static import/export');

  assert.equal(typeof core, 'object');
  assert.equal(typeof core.render, 'function');
  assert.equal(typeof core.getOutputSize, 'function');
  assert.equal(typeof core.parseColor, 'function');
  assert.equal(core.VERSION, '1.0.0');
});

test('round 描边扩张画布、保留原图、外部透明且不改输入', () => {
  const image = makeImage(5, 5);
  fillRect(image, 1, 1, 3, 3, [255, 0, 0, 255]);
  const before = Uint8ClampedArray.from(image.data);

  const result = render(image, { radius: 1, shape: 'round' });

  assert.equal(result.width, 7);
  assert.equal(result.height, 7);
  assert.deepEqual(Object.keys(result).sort(), ['data', 'height', 'width']);
  assert.equal(result.data.length, 7 * 7 * 4);

  // Original pixels are shifted by radius and keep exact RGBA.
  assert.deepEqual(getPixel(result, 2, 2), [255, 0, 0, 255]);
  assert.deepEqual(getPixel(result, 3, 3), [255, 0, 0, 255]);

  // Straight-edge white outline.
  assert.deepEqual(getPixel(result, 2, 1), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 1, 2), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 5, 2), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 2, 5), [255, 255, 255, 255]);

  // Euclidean round corner: diagonal at distance sqrt(2) is outside radius 1.
  assert.deepEqual(getPixel(result, 1, 1), [0, 0, 0, 0]);
  assert.deepEqual(getPixel(result, 0, 0), [0, 0, 0, 0]);

  // Two pixels away is outside the outline.
  assert.deepEqual(getPixel(result, 2, 6), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(image.data), Array.from(before), 'input must not be mutated');
});

test('白边到画布边缘不裁边；round 与 pixel 角形状不同', () => {
  const image = makeImage(1, 1);
  setPixel(image, 0, 0, [10, 20, 30, 255]);

  const round = render(image, { radius: 2, shape: 'round' });
  assert.equal(round.width, 5);
  assert.equal(round.height, 5);
  assert.deepEqual(getPixel(round, 2, 2), [10, 20, 30, 255]);
  assert.deepEqual(getPixel(round, 0, 2), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(round, 4, 2), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(round, 2, 0), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(round, 2, 4), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(round, 1, 1), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(round, 0, 1), [0, 0, 0, 0]);
  assert.deepEqual(getPixel(round, 0, 0), [0, 0, 0, 0]);

  const pixel = render(image, { radius: 2, shape: 'pixel' });
  assert.equal(pixel.width, 5);
  assert.deepEqual(getPixel(pixel, 2, 2), [10, 20, 30, 255]);
  assert.deepEqual(getPixel(pixel, 0, 0), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(pixel, 4, 0), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(pixel, 0, 4), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(pixel, 4, 4), [255, 255, 255, 255]);

  // shape is optional and defaults to round.
  const defaultShape = render(image, { radius: 2 });
  assert.deepEqual(getPixel(defaultShape, 0, 0), [0, 0, 0, 0]);
});

test('radius 64 可用，欧氏边界按距离平方判定', () => {
  const image = makeImage(1, 1);
  setPixel(image, 0, 0, [0, 0, 255, 255]);

  const result = render(image, { radius: 64 });
  assert.equal(result.width, 129);
  assert.equal(result.height, 129);
  assert.deepEqual(getPixel(result, 64, 64), [0, 0, 255, 255]);

  // Axis distance 64 is included; 64^2 + 1^2 is not.
  assert.deepEqual(getPixel(result, 0, 64), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 64, 0), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 0, 63), [0, 0, 0, 0]);
  assert.deepEqual(getPixel(result, 63, 0), [0, 0, 0, 0]);

  // 45^2 + 45^2 = 4050 <= 4096; 46^2 + 46^2 = 4232 > 4096.
  assert.deepEqual(getPixel(result, 19, 19), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 18, 18), [0, 0, 0, 0]);
  assert.deepEqual(getPixel(result, 0, 0), [0, 0, 0, 0]);
});

test('threshold 只控制描边种子，所有 alpha>0 原像素都保留', () => {
  const image = makeImage(9, 9);
  setPixel(image, 4, 4, [0, 0, 0, 255]);
  setPixel(image, 1, 1, [255, 0, 0, 10]); // isolated low-alpha noise
  setPixel(image, 4, 5, [255, 0, 0, 10]); // low-alpha pixel next to the solid shape

  const result = render(image, { radius: 1, threshold: 16 });

  // Opaque content is preserved exactly.
  assert.deepEqual(getPixel(result, 5, 5), [0, 0, 0, 255]);

  // The isolated alpha=10 pixel is not erased and does not generate an outline.
  assert.deepEqual(getPixel(result, 2, 2), [255, 0, 0, 10]);
  assert.deepEqual(getPixel(result, 1, 2), [0, 0, 0, 0]);

  // The low-alpha pixel next to the solid shape is source-over on white.
  // 10/255 red over opaque white gives [255,245,245,255].
  assert.deepEqual(getPixel(result, 5, 6), [255, 245, 245, 255]);
  assert.deepEqual(getPixel(result, 4, 5), [255, 255, 255, 255]);

  // threshold=255 disables outline generation but must not hide opaque content.
  const noOutline = render(image, { radius: 1, threshold: 255 });
  assert.deepEqual(getPixel(noOutline, 5, 5), [0, 0, 0, 255]);
  assert.deepEqual(getPixel(noOutline, 2, 2), [255, 0, 0, 10]);
  assert.deepEqual(getPixel(noOutline, 5, 6), [255, 0, 0, 10]);
  assert.deepEqual(getPixel(noOutline, 4, 5), [0, 0, 0, 0]);

  // threshold=0 includes the noise as an outline seed, but source pixels remain.
  const noisyOutline = render(image, { radius: 1, threshold: 0 });
  assert.deepEqual(getPixel(noisyOutline, 2, 2), [255, 245, 245, 255]);
  assert.deepEqual(getPixel(noisyOutline, 1, 2), [255, 255, 255, 255]);
});

test('描边颜色与 source-over alpha 合成正确', () => {
  const semi = makeImage(1, 1);
  setPixel(semi, 0, 0, [255, 0, 0, 128]);
  const result = render(semi, { radius: 1, color: [0, 0, 255] });

  assert.deepEqual(getPixel(result, 0, 1), [0, 0, 255, 255]);
  assert.deepEqual(getPixel(result, 1, 0), [0, 0, 255, 255]);
  // 128/255 red over opaque blue.
  assert.deepEqual(getPixel(result, 1, 1), [128, 0, 127, 255]);

  const opaque = makeImage(1, 1);
  setPixel(opaque, 0, 0, [12, 34, 56, 255]);
  const preserved = render(opaque, { radius: 1, color: [200, 100, 50] });
  assert.deepEqual(getPixel(preserved, 1, 1), [12, 34, 56, 255]);
  assert.deepEqual(getPixel(preserved, 0, 1), [200, 100, 50, 255]);

  const translucentOutline = render(opaque, { radius: 1, color: [200, 100, 50, 128] });
  assert.deepEqual(getPixel(translucentOutline, 0, 1), [200, 100, 50, 128]);
});

test('零 alpha 的 RGB 杂值不会产生描边，输出保持全透明', () => {
  const image = makeImage(3, 3);
  fillRect(image, 0, 0, 2, 2, [255, 0, 0, 0]);

  const result = render(image, { radius: 2, threshold: 0 });
  assert.equal(result.width, 7);
  assert.equal(result.height, 7);
  assert.ok(Array.from(result.data).every(value => value === 0));
});

function bruteForceRender(image, radius, shape, threshold, color) {
  const outWidth = image.width + radius * 2;
  const outHeight = image.height + radius * 2;
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const colorAlpha = color[3] == null ? 255 : color[3];

  for (let y = 0; y < outHeight; y++) {
    for (let x = 0; x < outWidth; x++) {
      const pixel = (y * outWidth + x) * 4;
      let isOutline = false;

      for (let sy = 0; sy < image.height && !isOutline; sy++) {
        for (let sx = 0; sx < image.width; sx++) {
          const sourceIndex = (sy * image.width + sx) * 4;
          if (image.data[sourceIndex + 3] <= threshold) continue;
          const dx = sx + radius - x;
          const dy = sy + radius - y;
          const inside = shape === 'round'
            ? dx * dx + dy * dy <= radius * radius
            : Math.max(Math.abs(dx), Math.abs(dy)) <= radius;
          if (inside) {
            isOutline = true;
            break;
          }
        }
      }

      if (colorAlpha !== 0 && isOutline) {
        out[pixel] = color[0];
        out[pixel + 1] = color[1];
        out[pixel + 2] = color[2];
        out[pixel + 3] = colorAlpha;
      }

      const sx = x - radius;
      const sy = y - radius;
      if (sx < 0 || sx >= image.width || sy < 0 || sy >= image.height) continue;

      const sourceIndex = (sy * image.width + sx) * 4;
      const sourceAlpha = image.data[sourceIndex + 3];
      if (sourceAlpha === 0) continue;

      if (sourceAlpha === 255) {
        out[pixel] = image.data[sourceIndex];
        out[pixel + 1] = image.data[sourceIndex + 1];
        out[pixel + 2] = image.data[sourceIndex + 2];
        out[pixel + 3] = 255;
        continue;
      }

      const destAlpha = out[pixel + 3];
      if (destAlpha === 0) {
        out[pixel] = image.data[sourceIndex];
        out[pixel + 1] = image.data[sourceIndex + 1];
        out[pixel + 2] = image.data[sourceIndex + 2];
        out[pixel + 3] = sourceAlpha;
        continue;
      }

      const sourceWeight = sourceAlpha * 255;
      const destWeight = destAlpha * (255 - sourceAlpha);
      const weightSum = sourceWeight + destWeight;
      out[pixel] = (image.data[sourceIndex] * sourceWeight + out[pixel] * destWeight) / weightSum;
      out[pixel + 1] =
        (image.data[sourceIndex + 1] * sourceWeight + out[pixel + 1] * destWeight) / weightSum;
      out[pixel + 2] =
        (image.data[sourceIndex + 2] * sourceWeight + out[pixel + 2] * destWeight) / weightSum;
      out[pixel + 3] = weightSum / 255;
    }
  }

  return out;
}

test('随机小图与暴力逐像素结果一致（round/pixel、阈值、alpha 合成）', () => {
  let seed = 0x12345678;
  function random() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  }

  const thresholds = [0, 1, 8, 16, 64, 128, 200, 255];
  for (let caseIndex = 0; caseIndex < 80; caseIndex++) {
    const width = 1 + Math.floor(random() * 7);
    const height = 1 + Math.floor(random() * 7);
    const radius = 1 + Math.floor(random() * 4);
    const shape = random() < 0.5 ? 'round' : 'pixel';
    const threshold = thresholds[Math.floor(random() * thresholds.length)];
    const color = [
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      [0, 1, 64, 128, 200, 254, 255][Math.floor(random() * 7)]
    ];

    const image = makeImage(width, height);
    for (let i = 0; i < image.data.length; i += 4) {
      image.data[i] = Math.floor(random() * 256);
      image.data[i + 1] = Math.floor(random() * 256);
      image.data[i + 2] = Math.floor(random() * 256);
      const alphaPick = random();
      image.data[i + 3] = alphaPick < 0.25
        ? 0
        : alphaPick < 0.5
          ? 255
          : Math.floor(random() * 256);
    }

    const actual = render(image, { radius, shape, threshold, color });
    const expected = bruteForceRender(image, radius, shape, threshold, color);

    assert.deepEqual(
      Array.from(actual.data),
      Array.from(expected),
      'mismatch at randomized case ' + caseIndex +
        ' (width=' + width + ', height=' + height + ', radius=' + radius +
        ', shape=' + shape + ', threshold=' + threshold + ')'
    );
  }
});

test('参数、尺寸和像素上限校验带稳定 error.code', () => {
  const pixel = new Uint8ClampedArray(4);

  assert.throws(() => core.render(pixel, 1, 1, { radius: 0 }), error => error.code === 'INVALID_RADIUS');
  assert.throws(() => core.render(pixel, 1, 1, { radius: 65 }), error => error.code === 'INVALID_RADIUS');
  assert.throws(() => core.render(pixel, 1, 1, { radius: 1.5 }), error => error.code === 'INVALID_RADIUS');
  assert.throws(() => core.render(pixel, 1, 1, { shape: 'hard' }), error => error.code === 'INVALID_SHAPE');
  assert.throws(() => core.render(pixel, 1, 1, { threshold: -1 }), error => error.code === 'INVALID_THRESHOLD');
  assert.throws(() => core.render(pixel, 1, 1, { threshold: 256 }), error => error.code === 'INVALID_THRESHOLD');
  assert.throws(() => core.render(pixel, 1, 1, { threshold: 1.5 }), error => error.code === 'INVALID_THRESHOLD');
  assert.throws(() => core.render(pixel, 1, 1, { color: [1, 2] }), error => error.code === 'INVALID_COLOR');
  assert.throws(() => core.render(pixel, 1, 1, { color: '#12' }), error => error.code === 'INVALID_COLOR');
  assert.throws(() => core.render(pixel, 1, 1, 'bad'), error => error.code === 'INVALID_OPTIONS');

  assert.throws(() => core.render(pixel, 0, 1, {}), error => error.code === 'INVALID_WIDTH');
  assert.throws(() => core.render(pixel, 1, 0, {}), error => error.code === 'INVALID_HEIGHT');
  assert.throws(() => core.render(pixel, 4097, 1, {}), error => error.code === 'INVALID_WIDTH');
  assert.throws(() => core.render(pixel, 1, 4097, {}), error => error.code === 'INVALID_HEIGHT');

  // 2049 * 4096 > 8Mi; validation rejects before touching data.
  assert.throws(() => core.render(null, 2049, 4096, {}), error => error.code === 'LIMIT_SOURCE_PIXELS');
  assert.throws(() => core.render(new Uint8ClampedArray(3), 1, 1, {}), error => error.code === 'INVALID_DATA');
  assert.throws(() => core.render(null, 1, 1, {}), error => error.code === 'INVALID_DATA');
});

test('getOutputSize 与 parseColor 辅助接口', () => {
  const size = core.getOutputSize(100, 50, 8);
  assert.equal(size.width, 116);
  assert.equal(size.height, 66);
  assert.equal(size.pixels, 7656);
  assert.equal(size.offsetX, 8);
  assert.equal(size.offsetY, 8);

  const maxSourceSize = core.getOutputSize(4096, 2048, 64);
  assert.equal(maxSourceSize.width, 4224);
  assert.equal(maxSourceSize.height, 2176);
  assert.ok(maxSourceSize.pixels <= core.LIMITS.maxOutputPixels);

  assert.throws(() => core.getOutputSize(1, 1, 0), error => error.code === 'INVALID_RADIUS');

  assert.deepEqual(Array.from(core.parseColor('#fff')), [255, 255, 255, 255]);
  assert.deepEqual(Array.from(core.parseColor('#0f08')), [0, 255, 0, 136]);
  assert.deepEqual(Array.from(core.parseColor('#ff000080')), [255, 0, 0, 128]);
  assert.deepEqual(Array.from(core.parseColor([1, 2, 3])), [1, 2, 3, 255]);
  assert.deepEqual(Array.from(core.parseColor({ r: 4, g: 5, b: 6, a: 7 })), [4, 5, 6, 7]);
  assert.throws(() => core.parseColor([255.6, 0, 0]), error => error.code === 'INVALID_COLOR');
});

test('大图与 radius 64 在时间界内完成，不做半径迭代膨胀', t => {
  const image = makeImage(2048, 1024);
  fillRect(image, 600, 200, 1447, 823, [200, 100, 50, 255]);

  const started = performance.now();
  const result = render(image, { radius: 64, shape: 'round', threshold: 8 });
  const elapsed = performance.now() - started;
  t.diagnostic('2048x1024 radius=64 round: ' + elapsed.toFixed(1) + ' ms');

  assert.equal(result.width, 2176);
  assert.equal(result.height, 1152);
  assert.equal(result.data.length, 2176 * 1152 * 4);
  assert.deepEqual(getPixel(result, 1088, 576), [200, 100, 50, 255]);
  assert.deepEqual(getPixel(result, 600, 576), [255, 255, 255, 255]);
  assert.deepEqual(getPixel(result, 599, 576), [0, 0, 0, 0]);
  assert.ok(elapsed < 8000, 'render took ' + elapsed.toFixed(1) + 'ms');
});

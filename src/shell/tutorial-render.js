/* ============================================================
   像素工坊 · 教程示例图离屏渲染（纯 Canvas，无外部依赖）
   ------------------------------------------------------------
   教程卡片需要「功能效果示例图」，本文件在运行时用离屏 Canvas 把它画出来：
   不引入任何库、不发网络请求、不往 DOM 里塞任何节点，只返回 PNG dataURL。

   用法（经典 script，直接挂全局，没有 import / export）：
     var url = PWTutorialRender.render('pixel-perfect');
     var url2 = PWTutorialRender.render('dither', { size: [192, 96] });
     PWTutorialRender.KINDS;   // ['pixel-perfect', 'gradient', 'dither', 'onion-skin', 'line-snap']

   约定：
     · 未知 kind、或当前环境没有 canvas → 返回 ''（调用方按「不插图」降级）
     · 同一 kind + 同一尺寸只画一次，结果进 cache（Map），重复调用零开销
     · 所有几何都落整像素，imageSmoothingEnabled 全程关闭，输出 image/png
   ============================================================ */
var PWTutorialRender = (function () {
  'use strict';

  var VERSION = '1.0.0';

  /* ---------------- 统一配色：深底 + 项目绿，不用蓝灰 ---------------- */
  var C = {
    bg:        '#1a1a1a',   // 画布底色（与教程页面同色）
    panel:     '#232323',   // 左右对比时单个面板的底色
    divider:   '#101010',   // 面板分隔线 / 边框
    green:     '#4c9a2a',   // 主色（暗）
    greenLit:  '#6fc244',   // 主色（亮）
    greenPale: '#a8e07c',   // 高光
    ghost:     '#d9534f',   // 洋葱皮「上一帧」残影（红）
    ink:       '#8a8a8a',   // 说明标签
    inkLit:    '#d9d9d9'    // 说明标签（亮）
  };

  /* ---------------- 基础绘制工具 ---------------- */

  /* 整像素矩形。所有绘制都走这里，保证放大后边缘不出现半像素模糊 */
  function px(ctx, x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y),
                 Math.max(1, Math.round(w || 1)), Math.max(1, Math.round(h || 1)));
  }

  /* 1px 描边矩形（给色块加个硬边，免得和深色底糊在一起） */
  function strokeRect1(ctx, x, y, w, h, color) {
    px(ctx, x, y, w, 1, color);
    px(ctx, x, y + h - 1, w, 1, color);
    px(ctx, x, y, 1, h, color);
    px(ctx, x + w - 1, y, 1, h, color);
  }

  /* 像素圆盘（实心）：逐行算弦长再整行填充，天然抗住缩放 */
  function disc(ctx, cx, cy, r, color) {
    var R = Math.max(1, Math.round(r));
    for (var dy = -R; dy <= R; dy++) {
      var half = Math.floor(Math.sqrt(Math.max(0, R * R - dy * dy)));
      px(ctx, Math.round(cx) - half, Math.round(cy) + dy, half * 2 + 1, 1, color);
    }
  }

  /* 像素圆环（空心），给色标圆点描边用 */
  function ring(ctx, cx, cy, r, color) {
    var R = Math.max(1, Math.round(r));
    for (var dy = -R; dy <= R; dy++) {
      var half = Math.floor(Math.sqrt(Math.max(0, R * R - dy * dy)));
      px(ctx, Math.round(cx) - half, Math.round(cy) + dy, 1, 1, color);
      px(ctx, Math.round(cx) + half, Math.round(cy) + dy, 1, 1, color);
    }
  }

  /* 棋盘底（给「渐变叠加」做底纹） */
  function checker(ctx, x, y, w, h, cell, c1, c2) {
    for (var yy = 0; yy < h; yy += cell) {
      for (var xx = 0; xx < w; xx += cell) {
        var on = ((Math.floor(xx / cell) + Math.floor(yy / cell)) % 2) === 0;
        px(ctx, x + xx, y + yy,
           Math.min(cell, w - xx), Math.min(cell, h - yy), on ? c1 : c2);
      }
    }
  }

  /* 左右对比图的公共框架：底色 + 两片面板 + 中间 2px 分隔线，返回中线 x */
  function splitBase(ctx, W, H) {
    var mid = Math.floor(W / 2);
    px(ctx, 0, 0, W, H, C.bg);
    px(ctx, 0, 0, mid - 1, H, C.panel);
    px(ctx, mid + 1, 0, W - mid - 1, H, C.panel);
    px(ctx, mid - 1, 0, 2, H, C.divider);
    return mid;
  }

  /* ---------------- 3×5 点阵小标签（RAW / CLEAN / DITHER …） ----------------
     自己画字而不是用 ctx.fillText：小图上系统字体会糊，点阵字放大后依旧硬边。 */
  var FONT = {
    'A': ['010', '101', '111', '101', '101'],
    'B': ['110', '101', '110', '101', '110'],
    'C': ['011', '100', '100', '100', '011'],
    'D': ['110', '101', '101', '101', '110'],
    'E': ['111', '100', '110', '100', '111'],
    'F': ['111', '100', '110', '100', '100'],
    'G': ['011', '100', '101', '101', '011'],
    'H': ['101', '101', '111', '101', '101'],
    'I': ['111', '010', '010', '010', '111'],
    'J': ['001', '001', '001', '101', '010'],
    'K': ['101', '101', '110', '101', '101'],
    'L': ['100', '100', '100', '100', '111'],
    'M': ['101', '111', '111', '101', '101'],
    'N': ['101', '111', '101', '101', '101'],
    'O': ['010', '101', '101', '101', '010'],
    'P': ['110', '101', '110', '100', '100'],
    'Q': ['010', '101', '101', '110', '011'],
    'R': ['110', '101', '110', '101', '101'],
    'S': ['011', '100', '010', '001', '110'],
    'T': ['111', '010', '010', '010', '010'],
    'U': ['101', '101', '101', '101', '010'],
    'V': ['101', '101', '101', '010', '010'],
    'W': ['101', '101', '111', '111', '101'],
    'X': ['101', '101', '010', '101', '101'],
    'Y': ['101', '101', '010', '010', '010'],
    'Z': ['111', '001', '010', '100', '111'],
    '0': ['111', '101', '101', '101', '111'],
    '1': ['010', '110', '010', '010', '111'],
    '2': ['110', '001', '010', '100', '111'],
    '3': ['110', '001', '010', '001', '110'],
    '4': ['101', '101', '111', '001', '001'],
    '5': ['111', '100', '110', '001', '110'],
    '6': ['011', '100', '111', '101', '111'],
    '7': ['111', '001', '010', '010', '010'],
    '8': ['111', '101', '111', '101', '111'],
    '9': ['111', '101', '111', '001', '110'],
    '-': ['000', '000', '111', '000', '000'],
    '.': ['000', '000', '000', '000', '010'],
    ' ': ['000', '000', '000', '000', '000']
  };

  function textWidth(text) {
    return String(text).length * 4 - 1;   // 每字符 3px 宽 + 1px 间隔
  }

  function drawText(ctx, text, x, y, color) {
    var s = String(text).toUpperCase();
    var ox = Math.round(x), oy = Math.round(y);
    ctx.fillStyle = color;
    for (var i = 0; i < s.length; i++) {
      var glyph = FONT[s.charAt(i)] || FONT[' '];
      for (var r = 0; r < 5; r++) {
        var row = glyph[r];
        for (var c = 0; c < 3; c++) {
          if (row.charAt(c) === '1') ctx.fillRect(ox + i * 4 + c, oy + r, 1, 1);
        }
      }
    }
  }

  /* ---------------- 颜色工具 ---------------- */
  function lerpRgb(a, b, k) {
    return [
      Math.round(a[0] + (b[0] - a[0]) * k),
      Math.round(a[1] + (b[1] - a[1]) * k),
      Math.round(a[2] + (b[2] - a[2]) * k)
    ];
  }
  function rgbToCss(rgb) {
    return 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
  }
  /* 在色标数组上按 0~1 取色（两段之间线性插值，得到「中间色」） */
  function sampleGradient(stops, t) {
    var first = stops[0], last = stops[stops.length - 1];
    if (t <= first.p) return first.c;
    if (t >= last.p) return last.c;
    for (var i = 0; i < stops.length - 1; i++) {
      var a = stops[i], b = stops[i + 1];
      if (t >= a.p && t <= b.p) {
        var span = Math.max(1e-6, b.p - a.p);
        return lerpRgb(a.c, b.c, (t - a.p) / span);
      }
    }
    return last.c;
  }

  /* ============================================================
     1. pixel-perfect —— 左「未过滤」锯齿对角线 / 右「完美像素」干净对角线
     ============================================================ */

  /* 斜线公共几何：内边距 + 顶部留给标签的空白 + 可用跨度 */
  function diagGeom(panelW, H) {
    var pad = Math.max(6, Math.round(H * 0.16));
    var labelH = 14;
    var span = Math.min(Math.round(panelW * 0.78), H - pad - labelH);
    if (span < 10) span = 10;
    return { pad: pad, span: span, y0: H - pad };
  }

  /* 每级台阶长度故意不统一（4/1/3/2/1…），模拟未做像素对齐的斜线 */
  var RAGGED_RUNS = [4, 1, 3, 2, 1, 3, 1, 4, 2, 1, 3, 2];

  /* 左：一段长一段短的 1px 阶梯，拐角处再补一块 3×3「拐角像素」，边缘全是毛刺 */
  function drawJaggedDiagonal(ctx, x0, y0, span) {
    var x = x0, y = y0, i = 0, guard = 0;
    while (y > y0 - span && guard++ < 80) {
      var run = RAGGED_RUNS[i % RAGGED_RUNS.length];
      if (x + run > x0 + span + 2) run = Math.max(1, x0 + span + 2 - x);  // 收尾
      if (y - run < y0 - span) run = Math.max(1, y - (y0 - span));
      px(ctx, x, y, run, 2, C.green);                       // 横段（2px 粗）
      px(ctx, x + run - 1, y - run, 2, run + 1, C.green);   // 竖段（2px 粗）
      // 未过滤的典型症状：拐角外侧还多出「拐角像素」，拐点鼓成一块疙瘩
      px(ctx, x + run + 1, y - run - 1, 2, 2, C.green);
      px(ctx, x + run + 1, y - run + 2, 1, 1, C.green);
      x += run; y -= run; i++;
    }
  }

  /* 右：严格 45°，每级只走 1px；横向给 2px，让相邻两级共用 1 列像素，
     像素之间「边贴边」而不是「角碰角」，线条因此连续顺滑。
     thick 控制垂直方向的重复行数，加粗后仍是均匀的 45° 边，不会出现锯齿 */
  function drawPerfectDiagonal(ctx, x0, y0, span, color, thick) {
    var n = thick || 2;
    for (var t = 0; t <= span; t++) {
      for (var k = 0; k < n; k++) {
        px(ctx, x0 + t, y0 - t - k, 2, 1, color || C.greenLit);
      }
    }
  }

  function drawPixelPerfect(ctx, W, H) {
    var mid = splitBase(ctx, W, H);
    var g = diagGeom(mid - 1, H);

    // 左：未过滤的锯齿对角线
    drawJaggedDiagonal(ctx, g.pad, g.y0, g.span);
    // 右：完美像素的干净对角线
    drawPerfectDiagonal(ctx, mid + 1 + g.pad, g.y0, g.span);

    drawText(ctx, 'RAW', g.pad + 1, 3, C.ink);
    drawText(ctx, 'CLEAN', mid + 1 + g.pad + 1, 3, C.greenPale);
  }

  /* ============================================================
     2. gradient —— 横向彩色渐变 + 色标圆点（含「叠加」效果）
     ============================================================ */
  function drawGradient(ctx, W, H) {
    px(ctx, 0, 0, W, H, C.bg);

    // 4 个多色相色标：深紫 → 品红 → 橙 → 暖黄
    var stops = [
      { p: 0.00, c: [62, 26, 84] },
      { p: 0.34, c: [168, 56, 108] },
      { p: 0.66, c: [222, 122, 58] },
      { p: 1.00, c: [246, 214, 104] }
    ];

    var padX = Math.max(4, Math.round(W * 0.08));
    var bandX = padX;
    var bandW = W - padX * 2;
    var topY = Math.max(3, Math.round(H * 0.10));
    var bandH = Math.max(8, Math.round(H * 0.42));
    var mixY = topY + bandH + Math.max(3, Math.round(H * 0.08));
    var mixH = Math.max(6, Math.round(H * 0.16));
    var markY = H - Math.max(6, Math.round(H * 0.10));

    var x, t, rgb;

    // 主渐变：逐列取色（最近邻，不做插值羽化），保留像素感
    for (x = 0; x < bandW; x++) {
      t = bandW > 1 ? x / (bandW - 1) : 0;
      rgb = sampleGradient(stops, t);
      px(ctx, bandX + x, topY, 1, bandH, rgbToCss(rgb));
    }
    strokeRect1(ctx, bandX - 1, topY - 1, bandW + 2, bandH + 2, C.divider);

    // 叠加演示：同一条渐变以 42% 不透明度压在深色棋盘上
    checker(ctx, bandX, mixY, bandW, mixH, Math.max(2, Math.round(H / 16)), '#262626', '#303030');
    ctx.save();
    ctx.globalAlpha = 0.42;
    for (x = 0; x < bandW; x++) {
      t = bandW > 1 ? x / (bandW - 1) : 0;
      px(ctx, bandX + x, mixY, 1, mixH, rgbToCss(sampleGradient(stops, t)));
    }
    ctx.restore();
    strokeRect1(ctx, bandX - 1, mixY - 1, bandW + 2, mixH + 2, C.divider);

    // 色标圆点：与渐变横向一一对齐，底下接一根 1px 引线
    var dotR = Math.max(3, Math.round(H * 0.075));   // 够大才不会像个空心圈
    for (var i = 0; i < stops.length; i++) {
      var sx = bandX + Math.round(stops[i].p * (bandW - 1));
      px(ctx, sx, mixY + mixH, 1, Math.max(1, markY - dotR - (mixY + mixH)), C.divider);
      disc(ctx, sx, markY, dotR, rgbToCss(stops[i].c));
      ring(ctx, sx, markY, dotR, C.inkLit);
    }
  }

  /* ============================================================
     3. dither —— 左：4×4 Bayer 网点抖动 / 右：同明度的纯色块
     ============================================================ */
  var BAYER4 = [
    [0, 8, 2, 10],
    [12, 4, 14, 6],
    [3, 11, 1, 9],
    [15, 7, 13, 5]
  ];

  function drawDither(ctx, W, H) {
    var mid = splitBase(ctx, W, H);
    var pad = Math.max(4, Math.round(H * 0.14));
    var cell = Math.max(2, Math.round(H / 16));                 // 点阵单元 4px
    var areaY = Math.max(12, Math.round(H * 0.22));             // 避开顶部标签
    var areaH = H - areaY - pad;
    var lw = Math.floor(W / 2) - pad * 2 - 1;
    var lx = pad;
    var rx = mid + 1 + pad;
    var rw = W - rx - pad;
    if (lw < 8 || rw < 8 || areaH < 8) return;

    // 左：Bayer 4×4 有序抖动，绿 / 深灰各占一半 → 远看就是一块中间调的绿
    for (var yy = 0; yy < areaH; yy += cell) {
      for (var xx = 0; xx < lw; xx += cell) {
        var th = (BAYER4[Math.floor(yy / cell) % 4][Math.floor(xx / cell) % 4] + 0.5) / 16;
        px(ctx, lx + xx, areaY + yy,
           Math.min(cell, lw - xx), Math.min(cell, areaH - yy),
           th < 0.5 ? C.green : '#2c2c2c');
      }
    }
    strokeRect1(ctx, lx - 1, areaY - 1, lw + 2, areaH + 2, C.divider);

    // 右：抖动想模拟出来的那个纯色（两种颜色的中点色），不做任何网点
    var midRgb = lerpRgb([0x4c, 0x9a, 0x2a], [0x2c, 0x2c, 0x2c], 0.5);
    px(ctx, rx, areaY, rw, areaH, rgbToCss(midRgb));
    strokeRect1(ctx, rx - 1, areaY - 1, rw + 2, areaH + 2, C.divider);

    drawText(ctx, 'DITHER', lx + 1, 3, C.greenPale);
    drawText(ctx, 'SOLID', rx + 1, 3, C.inkLit);
  }

  /* ============================================================
     4. onion-skin —— 上一帧半透明残影 + 当前帧实心（洋葱皮）
     ============================================================ */

  /* 以 (ox,oy) 为轴心画一条像素手臂；alpha 由调用方控制，用来做残影 */
  function drawArm(ctx, ox, oy, deg, len, color, alpha) {
    var rad = deg * Math.PI / 180;
    var steps = Math.max(8, Math.round(len));
    ctx.save();
    ctx.globalAlpha = alpha;
    for (var i = 0; i <= steps; i++) {
      var t = i / steps;
      px(ctx, ox + Math.cos(rad) * len * t - 1,
            oy + Math.sin(rad) * len * t - 1, 3, 3, color);   // 3px 粗的像素笔杆
    }
    // 末端方块（手/笔刷），让姿态更容易辨认
    px(ctx, ox + Math.cos(rad) * len - 3, oy + Math.sin(rad) * len - 3, 7, 7, color);
    ctx.restore();
  }

  function drawOnionSkin(ctx, W, H) {
    px(ctx, 0, 0, W, H, C.bg);

    var pivotX = Math.round(W * 0.5);
    var pivotY = Math.round(H * 0.86);
    var len = Math.round(H * 0.62);

    // 上一帧：红色 38% 透明残影（洋葱皮的经典配色）
    drawArm(ctx, pivotX, pivotY, -125, len, C.ghost, 0.38);
    // 当前帧：实心主色，盖在残影上
    drawArm(ctx, pivotX, pivotY, -55, len, C.greenLit, 1);
    // 轴心
    disc(ctx, pivotX, pivotY, 3, C.green);

    // 图例
    px(ctx, 4, 4, 3, 3, C.ghost);
    drawText(ctx, 'PREV', 10, 3, C.ink);
    px(ctx, W - 4 - textWidth('NOW') - 5, 4, 3, 3, C.greenLit);
    drawText(ctx, 'NOW', W - 4 - textWidth('NOW'), 3, C.greenPale);
  }

  /* ============================================================
     5. line-snap —— 自由角度斜线 vs 吸附到 45° 的斜线
     ============================================================ */

  /* 淡淡的 45° 参考虚线：两边的吸附目标 */
  function guide45(ctx, x0, y0, span) {
    for (var t = 0; t <= span; t += 5) {
      px(ctx, x0 + t, y0 - t, Math.min(2, span - t + 1), 1, '#3b3b3b');
    }
  }

  /* 自由角度：约 23°，斜率不是 1，逐列落点会出现 1~2px 的粗细错落 */
  function drawFreeLine(ctx, x0, y0, span, slope) {
    for (var x = 0; x <= span; x++) {
      var y = y0 - Math.round(x * slope);
      px(ctx, x0 + x, y, 2, 2, C.green);
    }
  }

  function drawLineSnap(ctx, W, H) {
    var mid = splitBase(ctx, W, H);
    var g = diagGeom(mid - 1, H);

    // 左：同一参考线，但线条没吸附——角度自由，边缘一格一格
    guide45(ctx, g.pad, g.y0, g.span);
    drawFreeLine(ctx, g.pad, g.y0, Math.round(g.span * 0.96), 0.42);

    // 右：吸附到 45°，正好压在参考虚线上
    guide45(ctx, mid + 1 + g.pad, g.y0, g.span);
    drawPerfectDiagonal(ctx, mid + 1 + g.pad, g.y0, g.span);

    drawText(ctx, 'FREE', g.pad + 1, 3, C.ink);
    drawText(ctx, 'SNAP', mid + 1 + g.pad + 1, 3, C.greenPale);
  }

  /* ============================================================
     registry + 渲染入口
     ============================================================ */
  var DEFAULT_SIZE = [128, 64];

  var DRAWERS = {
    'pixel-perfect': { size: [128, 64], draw: drawPixelPerfect },
    'gradient':      { size: [128, 64], draw: drawGradient },
    'dither':        { size: [128, 64], draw: drawDither },
    'onion-skin':    { size: [128, 64], draw: drawOnionSkin },
    'line-snap':     { size: [128, 64], draw: drawLineSnap }
  };

  var KINDS = ['pixel-perfect', 'gradient', 'dither', 'onion-skin', 'line-snap'];

  var cache = new Map();   // key: 'kind@WxH' → PNG dataURL

  function clampInt(v, min, max) {
    v = Math.round(Number(v));
    if (!isFinite(v)) return min;
    return Math.max(min, Math.min(max, v));
  }

  /* opts.size 支持 [w,h] 或 { w, h }；其余 opts 项不影响画面，也就不进缓存 key */
  function normalizeSize(size) {
    var w = DEFAULT_SIZE[0], h = DEFAULT_SIZE[1];
    if (Object.prototype.toString.call(size) === '[object Array]') {
      if (size.length >= 2) { w = size[0]; h = size[1]; }
    } else if (size && typeof size === 'object') {
      w = size.w != null ? size.w : size.width;
      h = size.h != null ? size.h : size.height;
    }
    return [clampInt(w, 32, 1024), clampInt(h, 24, 1024)];
  }

  function createCanvas(w, h) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    var cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    return cv;
  }

  /* 主入口：画一张示例图并返回 dataURL；画不出来就返回 ''（调用方跳过插图） */
  function render(kind, opts) {
    var name = String(kind == null ? '' : kind).trim();
    var def = DRAWERS[name];
    if (!def) return '';

    var o = opts || {};
    var size = normalizeSize(o.size || def.size || DEFAULT_SIZE);
    var w = size[0], h = size[1];
    var key = name + '@' + w + 'x' + h;
    if (cache.has(key)) return cache.get(key);

    var cv = createCanvas(w, h);
    if (!cv || !cv.getContext) return '';
    var ctx = cv.getContext('2d');
    if (!ctx) return '';

    // 全程关掉平滑：像素风不能被浏览器糊掉
    ctx.imageSmoothingEnabled = false;
    ctx.mozImageSmoothingEnabled = false;
    ctx.webkitImageSmoothingEnabled = false;
    ctx.msImageSmoothingEnabled = false;

    var url = '';
    try {
      def.draw(ctx, w, h);
      url = cv.toDataURL('image/png');
    } catch (err) {
      url = '';   // 单张示例图失败不能连累教程页面
    }
    if (url) cache.set(key, url);
    return url;
  }

  return {
    version: VERSION,
    /* 支持的 kind 列表（供教程侧校验 / 遍历预热） */
    KINDS: KINDS,
    /* kind → PNG dataURL；未知 kind 或环境不支持返回 '' */
    render: render,
    /* 该 kind 是否存在 */
    has: function (kind) {
      return !!DRAWERS[String(kind == null ? '' : kind).trim()];
    },
    /* 清缓存（例如切换主题或想重新生成时） */
    clearCache: function () {
      cache.clear();
    }
  };
})();

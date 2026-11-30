/* ============================================================
   Minecraft 结构文件导出（.litematic）
   - 纯前端、无依赖：手写大端 NBT writer + 连续位打包（跨 long 边界）+ gzip
   - 经典脚本，无构建；通过 window.PWStructure 暴露
   - 索引顺序与 Litematica 一致：index = (y * zSize + z) * xSize + x
   ============================================================ */
(function (root, factory) {
  var api = factory();
  if (root) root.PWStructure = api;
  if (typeof module === 'object' && module !== null && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  /* ---------- 常量 ---------- */
  var TAG = {
    end: 0, byte: 1, short: 2, int: 3, long: 4, float: 5, double: 6,
    byteArray: 7, string: 8, list: 9, compound: 10, intArray: 11, longArray: 12
  };
  var MAX_VOLUME = 16000000;        /* Litematica 单区域上限，超过无法在游戏内载入 */
  var DEFAULT_DATA_VERSION = 3465;  /* 1.20.1 */
  var SOFTWARE = 'Pixel Workshop';

  /* ---------- 大端 NBT writer ---------- */
  function Writer() { this.buf = new ArrayBuffer(8192); this.view = new DataView(this.buf); this.pos = 0; }
  Writer.prototype = {
    need: function (n) {
      if (this.pos + n <= this.buf.byteLength) return;
      var cap = this.buf.byteLength;
      while (cap < this.pos + n) cap *= 2;
      var next = new ArrayBuffer(cap);
      new Uint8Array(next).set(new Uint8Array(this.buf, 0, this.pos));
      this.buf = next;
      this.view = new DataView(next);
    },
    u8: function (v) { this.need(1); this.view.setUint8(this.pos, v & 0xff); this.pos += 1; },
    u16: function (v) { this.need(2); this.view.setUint16(this.pos, v & 0xffff); this.pos += 2; },
    u32: function (v) { this.need(4); this.view.setUint32(this.pos, v >>> 0); this.pos += 4; },
    /* Java 版 NBT 字符串是「修改版 UTF-8」，代理对按单个 UTF-16 码元各编 3 字节 */
    str: function (s) {
      s = String(s == null ? '' : s);
      var bytes = [], i, c;
      for (i = 0; i < s.length; i++) {
        c = s.charCodeAt(i);
        if (c > 0 && c < 0x80) bytes.push(c);
        else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
      if (bytes.length > 0xffff) throw new Error('NBT 字符串超过 65535 字节：' + s.slice(0, 24));
      this.u16(bytes.length);
      this.need(bytes.length);
      new Uint8Array(this.buf, this.pos, bytes.length).set(bytes);
      this.pos += bytes.length;
    },
    /* 具名标签头：类型字节 + 名字 */
    head: function (type, name) { this.u8(type); this.str(name); },
    end: function () { this.u8(TAG.end); },
    /* 无名 compound 体（列表元素用，元素不带类型字节与名字） */
    object: function (body) { body(this); this.end(); },
    tByte: function (name, v) { this.head(TAG.byte, name); this.u8(v & 0xff); },
    tShort: function (name, v) { this.head(TAG.short, name); this.u16(v & 0xffff); },
    tInt: function (name, v) { this.head(TAG.int, name); this.u32(v); },
    tString: function (name, v) { this.head(TAG.string, name); this.str(v); },
    tLong: function (name, v) {
      this.head(TAG.long, name);
      this.u32(Math.floor(v / 4294967296));  /* 高 32 位在前 */
      this.u32(v >>> 0);
    },
    tCompound: function (name, body) { this.head(TAG.compound, name); body(this); this.end(); },
    tList: function (name, itemType, count) { this.head(TAG.list, name); this.u8(itemType); this.u32(count); },
    /* words 为 Uint32Array，偶数下标是低位、奇数下标是高位（每 2 个 32 位字构成一个 NBT long） */
    tLongArray: function (name, words, longCount) {
      this.head(TAG.longArray, name);
      this.u32(longCount);
      for (var i = 0; i < longCount; i++) { this.u32(words[i * 2 + 1]); this.u32(words[i * 2]); }
    },
    bytes: function () { return new Uint8Array(this.buf, 0, this.pos); }
  };

  /* ---------- 工具 ---------- */
  function isAir(name) {
    var n = String(name || '').replace(/^minecraft:/, '');
    return n === 'air' || n === 'cave_air' || n === 'void_air';
  }
  function normalizeEntry(entry) {
    if (typeof entry === 'string') {
      var name = entry.trim();
      if (!name) throw new Error('方块调色板里出现空名字');
      return { name: name, properties: null };
    }
    if (entry && typeof entry === 'object') {
      var n = String(entry.name || entry.Name || '').trim();
      if (!n) throw new Error('方块调色板条目缺少 name');
      var props = entry.properties || entry.Properties || null;
      return { name: n, properties: props && typeof props === 'object' ? props : null };
    }
    throw new Error('方块调色板条目类型不支持：' + typeof entry);
  }
  /* 调色板去重：按 (名字 + 排序后的属性) 归并，返回唯一表与「旧索引 → 新索引」映射 */
  function dedupePalette(palette) {
    var unique = [], map = [], seen = Object.create(null), i, e, key;
    for (i = 0; i < palette.length; i++) {
      e = normalizeEntry(palette[i]);
      key = e.name;
      if (e.properties) {
        var keys = Object.keys(e.properties).sort();
        key += '[' + keys.map(function (k) { return k + '=' + e.properties[k]; }).join(',') + ']';
      }
      if (!(key in seen)) { seen[key] = unique.length; unique.push(e); }
      map.push(seen[key]);
    }
    return { palette: unique, remap: map };
  }
  function normalizeSize(size) {
    if (!size || size.length !== 3) throw new Error('size 必须是 [x,y,z]');
    var out = [];
    for (var i = 0; i < 3; i++) {
      var v = size[i];
      if (!isFinite(v) || Math.floor(v) !== v || v < 1) throw new Error('size[' + i + '] 必须是正整数：' + v);
      out.push(v);
    }
    return out;
  }
  /* 每格位宽：与 Litematica 的 max(2, 32-nlz(n-1)) 等价；用整数算法，避免浮点误差让两侧位宽不一致 */
  function bitsForPalette(n) {
    var bits = 2;
    while ((1 << bits) < n) bits++;
    return bits;
  }
  /* 文件格式版本：与 Litematica 的 MCSchematic 版本对应 */
  function litematicVersionFor(dataVersion) {
    if (dataVersion >= 3837) return 7;
    if (dataVersion >= 2860) return 6;
    return dataVersion >= 1631 ? 5 : 4;
  }
  /* 连续位打包：把索引流写进 long 数组，允许一个索引跨 long 边界。
     直接吃 blocks + remap（不建中间索引数组，1600 万格时省下 64MB）。 */
  function packBlockStates(blocks, remap, paletteLength, volume, bits) {
    if (bits > 32) throw new Error('调色板过大，单格需要 ' + bits + ' 位，超出支持范围');
    var longCount = Math.ceil(volume * bits / 64);
    var words = new Uint32Array(longCount * 2);
    for (var i = 0; i < volume; i++) {
      var raw = blocks[i];
      if (typeof raw !== 'number' || raw < 0 || raw >= paletteLength || Math.floor(raw) !== raw) {
        throw new Error('blocks[' + i + '] 引用了不存在的调色板索引：' + raw);
      }
      var index = remap[raw];
      var bit = i * bits, word = bit >>> 5, shift = bit & 31;
      words[word] |= index << shift;
      if (shift + bits > 32) words[word + 1] |= index >>> (32 - shift);
    }
    return { words: words, longCount: longCount };
  }
  /* 调色板条目：列表元素没有名字，只写 compound 体 */
  function writePaletteEntry(w, entry) {
    w.object(function (e) {
      e.tString('Name', entry.name);
      if (!entry.properties) return;
      e.head(TAG.compound, 'Properties');
      var keys = Object.keys(entry.properties);
      for (var k = 0; k < keys.length; k++) e.tString(keys[k], String(entry.properties[keys[k]]));
      e.end();
    });
  }

  /* ---------- 组装未压缩的 .litematic NBT ---------- */
  function buildLitematic(options) {
    var o = options || {};
    var size = normalizeSize(o.size);
    var width = size[0], height = size[1], depth = size[2];
    var volume = width * height * depth;
    if (volume > MAX_VOLUME) throw new Error('体积 ' + volume + ' 格超出 Litematica 的 1600 万格上限，请缩小选区');
    var dataVersion = o.dataVersion === undefined ? DEFAULT_DATA_VERSION : (o.dataVersion | 0);
    if (dataVersion < 0) throw new Error('dataVersion 无效：' + o.dataVersion);
    if (!o.palette || !o.palette.length) throw new Error('palette 不能为空');
    var blocks = o.blocks;
    if (!blocks || typeof blocks.length !== 'number') throw new Error('blocks 必须是索引数组');
    if (blocks.length !== volume) throw new Error('blocks 长度 ' + blocks.length + ' 与体积 ' + volume + ' 不一致');

    var deduped = dedupePalette(o.palette), palette = deduped.palette, remap = deduped.remap;
    var bits = bitsForPalette(palette.length);
    var packed = packBlockStates(blocks, remap, palette.length, volume, bits);  /* 顺带校验索引 */
    var totalBlocks = 0, i;
    for (i = 0; i < volume; i++) if (!isAir(palette[remap[blocks[i]]].name)) totalBlocks++;
    var version = litematicVersionFor(dataVersion);
    var now = Date.now();
    var origin = o.origin && o.origin.length === 3 ? o.origin : [0, 0, 0];

    function vec(values) {
      return function (w) { w.tInt('x', values[0]); w.tInt('y', values[1]); w.tInt('z', values[2]); };
    }

    var w = new Writer();
    w.head(TAG.compound, '');                       /* 根标签，名字为空 */
    w.tInt('Version', version);
    if (dataVersion >= 3120) w.tInt('SubVersion', 1);
    w.tInt('MinecraftDataVersion', dataVersion);
    w.tCompound('Metadata', function (m) {
      m.tString('Name', o.name || 'structure');
      m.tString('Author', o.author || SOFTWARE);
      m.tString('Description', o.description || '');
      m.tLong('TimeCreated', now);
      m.tLong('TimeModified', now);
      m.tInt('RegionCount', 1);
      var putCount = version === 4 ? 'tLong' : 'tInt';
      m[putCount]('TotalBlocks', totalBlocks);
      m[putCount]('TotalVolume', volume);
      m.tCompound('EnclosingSize', vec(size));
    });
    w.tCompound('Regions', function (regions) {
      regions.tCompound(String(o.regionName || 'Main'), function (r) {
        r.tCompound('Position', vec(origin));
        r.tCompound('Size', vec(size));
        r.tList('BlockStatePalette', TAG.compound, palette.length);
        for (var p = 0; p < palette.length; p++) writePaletteEntry(r, palette[p]);
        r.tLongArray('BlockStates', packed.words, packed.longCount);
        r.tList('TileEntities', TAG.compound, 0);
        r.tList('Entities', TAG.compound, 0);
        r.tList('PendingBlockTicks', TAG.compound, 0);
        if (version >= 5) r.tList('PendingFluidTicks', TAG.compound, 0);
      });
    });
    w.end();
    return w.bytes();
  }

  /* ---------- gzip（压缩交给浏览器 CompressionStream） ---------- */
  function gzip(bytes) {
    return new Promise(function (resolve, reject) {
      if (typeof CompressionStream !== 'function') {
        reject(new Error('当前环境不支持 CompressionStream("gzip")，无法生成压缩的 .litematic'));
        return;
      }
      var stream, writer, chunks = [], total = 0, reader;
      try {
        stream = new CompressionStream('gzip');
        writer = stream.writable.getWriter();
      } catch (e) { reject(e); return; }
      reader = stream.readable.getReader();
      function pump() {
        reader.read().then(function (step) {
          if (step.done) {
            var out = new Uint8Array(total), at = 0;
            for (var i = 0; i < chunks.length; i++) { out.set(chunks[i], at); at += chunks[i].length; }
            resolve(out);
            return;
          }
          chunks.push(step.value);
          total += step.value.length;
          pump();
        }, reject);
      }
      pump();
      writer.write(bytes).then(function () { return writer.close(); }).catch(reject);
    });
  }

  function writeLitematic(options) {
    return new Promise(function (resolve, reject) {
      var raw;
      try { raw = buildLitematic(options); } catch (e) { reject(e); return; }
      gzip(raw).then(resolve, reject);
    });
  }

  /* ---------- 最小 NBT 读取器（只为自检 / 交叉验证） ---------- */
  function Reader(input) { this.b = input instanceof Uint8Array ? input : new Uint8Array(input); this.p = 0; }
  Reader.prototype = {
    need: function (n) { if (this.p + n > this.b.length) throw new Error('NBT 数据被截断'); },
    u8: function () { this.need(1); return this.b[this.p++]; },
    u16: function () { this.need(2); var v = (this.b[this.p] << 8) | this.b[this.p + 1]; this.p += 2; return v; },
    i32: function () { this.need(4); var p = this.p; this.p += 4; return (this.b[p] << 24) | (this.b[p + 1] << 16) | (this.b[p + 2] << 8) | this.b[p + 3]; },
    u32: function () { return this.i32() >>> 0; },
    str: function () {
      var n = this.u16(), out = '', i = this.p, end = this.p + n;
      this.need(n);
      while (i < end) {
        var c = this.b[i++];
        if (c < 0x80) out += String.fromCharCode(c);
        else if (c < 0xe0) out += String.fromCharCode(((c & 0x1f) << 6) | (this.b[i++] & 0x3f));
        else out += String.fromCharCode(((c & 0x0f) << 12) | ((this.b[i++] & 0x3f) << 6) | (this.b[i++] & 0x3f));
      }
      this.p = end; return out;
    },
    payload: function (type) {
      var i, n, arr;
      switch (type) {
        case TAG.byte: return this.u8();
        case TAG.short: return this.u16();
        case TAG.int: return this.i32();
        case TAG.long: var hi = this.u32(); return hi * 4294967296 + this.u32();
        case TAG.string: return this.str();
        case TAG.byteArray: n = this.i32(); this.need(n); arr = this.b.subarray(this.p, this.p + n); this.p += n; return arr;
        case TAG.longArray:
          n = this.i32(); arr = new Uint32Array(n * 2);
          for (i = 0; i < n; i++) { arr[i * 2 + 1] = this.u32(); arr[i * 2] = this.u32(); }
          return arr;
        case TAG.list:
          var item = this.u8(), len = this.i32(), list = [];
          for (i = 0; i < len; i++) list.push(this.payload(item));
          return list;
        case TAG.compound:
          var obj = {};
          for (;;) {
            var t = this.u8();
            if (t === TAG.end) break;
            obj[this.str()] = this.payload(t);
          }
          return obj;
        default: throw new Error('不支持的 NBT 标签类型：' + type);
      }
    },
    root: function () {
      var type = this.u8();
      if (type !== TAG.compound) throw new Error('根标签不是 compound');
      var name = this.str();
      return { name: name, value: this.payload(TAG.compound) };
    }
  };
  /* 按索引还原位打包的方块索引（与 packBlockStates 对称） */
  function unpackIndices(words, volume, bits) {
    var out = new Uint32Array(volume), mask = (1 << bits) - 1;
    for (var i = 0; i < volume; i++) {
      var bit = i * bits, word = bit >>> 5, shift = bit & 31;
      var v = words[word] >>> shift;
      if (shift + bits > 32) v |= words[word + 1] << (32 - shift);
      out[i] = v & mask;
    }
    return out;
  }

  /* ---------- 自检：3×3×3 全石头，导出 → 解回 ---------- */
  function selftest() {
    var report = { checks: [] };
    function check(ok, label) {
      if (!ok) { var err = new Error('自检失败：' + label); err.report = report; throw err; }
      report.checks.push(label);
    }
    var raw;
    try {
      raw = buildLitematic({
        name: 'selftest',
        author: SOFTWARE,
        size: [3, 3, 3],
        palette: ['minecraft:stone'],
        blocks: new Uint32Array(27),      /* 27 格全部引用索引 0 = stone */
        dataVersion: 3465
      });
      check(raw instanceof Uint8Array, '未压缩 NBT 是 Uint8Array（' + raw.length + ' 字节）');
      var root = new Reader(raw).root(), v = root.value;
      check(root.name === '', '根标签名为空');
      check(v.Version === 6 && v.SubVersion === 1, 'Version=6 / SubVersion=1');
      check(v.MinecraftDataVersion === 3465, 'MinecraftDataVersion=3465');
      check(v.Metadata && v.Metadata.RegionCount === 1, 'Metadata.RegionCount=1');
      check(v.Metadata.TotalBlocks === 27 && v.Metadata.TotalVolume === 27, 'TotalBlocks/TotalVolume=27');
      var region = v.Regions.Main;
      check(region.Size.x === 3 && region.Size.y === 3 && region.Size.z === 3, 'Region.Size=3×3×3');
      check(region.BlockStatePalette.length === 1 && region.BlockStatePalette[0].Name === 'minecraft:stone', '调色板只有 minecraft:stone');
      check(region.BlockStates.length === 2, 'BlockStates=1 个 long（32×2 字）');
      var idx = unpackIndices(region.BlockStates, 27, 2);
      var allStone = true;
      for (var i = 0; i < 27; i++) if (idx[i] !== 0) allStone = false;
      check(allStone, '27 格解回索引全为 0（stone）');
      report.rawBytes = raw.length;
    } catch (e) { return Promise.reject(e); }

    /* 3 位跨 long 边界：5 色调色板 + 105 格，索引必须逐格还原 */
    var p5 = ['minecraft:stone', 'minecraft:dirt', 'minecraft:grass_block', 'minecraft:sand', 'minecraft:gravel'];
    var size5 = [7, 3, 5], vol5 = 105, blocks5 = new Uint32Array(vol5);
    for (var j = 0; j < vol5; j++) blocks5[j] = j % 5;
    var raw5 = buildLitematic({ size: size5, palette: p5, blocks: blocks5, dataVersion: 3465, name: 'bits3' });
    var r5 = new Reader(raw5).root().value.Regions.Main;
    check(r5.BlockStates.length === Math.ceil(vol5 * 3 / 64) * 2, '3 位打包 long 数正确');
    var back5 = unpackIndices(r5.BlockStates, vol5, 3), ok5 = true;
    for (var k = 0; k < vol5; k++) if (back5[k] !== k % 5) ok5 = false;
    check(ok5, '3 位索引跨 long 边界逐格还原（105 格）');

    return gzip(raw).then(function (gz) {
      check(gz[0] === 0x1f && gz[1] === 0x8b, 'gzip 魔数 1f 8b');
      report.gzipBytes = gz.length;
      report.volume = 27; report.version = 6; report.ok = true;
      return report;
    });
  }

  return {
    TAG: TAG,
    MAX_VOLUME: MAX_VOLUME,
    DEFAULT_DATA_VERSION: DEFAULT_DATA_VERSION,
    writeLitematic: writeLitematic,      /* Promise<Uint8Array>（gzip 压缩后的 .litematic） */
    buildLitematic: buildLitematic,      /* Uint8Array（未压缩 NBT，调试 / 自检用） */
    gzip: gzip,
    litematicVersionFor: litematicVersionFor,
    bitsForPalette: bitsForPalette,
    __readNbt: function (bytes) { return new Reader(bytes).root(); },
    __unpackIndices: unpackIndices,
    __selftest: selftest
  };
});

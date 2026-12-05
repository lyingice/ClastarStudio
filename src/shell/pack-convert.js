/* ============================================================
   JAR / ZIP -> 本地内容包（textures / blocks / create）
   ------------------------------------------------------------
   - 常规 <script> 引入，全局 const PWPackConvert
   - await PWPackConvert.convert(kind, input[, options])
       kind: 'textures' | 'blocks' | 'create'
       input: File / Blob / ArrayBuffer
       返回 { blob, entries, textures }
       entries 与 PWArchive.read(blob) 一致；
       textures 为只读 PNG 头得到的 [{name,width,height}]
   - await PWPackConvert.textureIndex(entries)
       对已持久化包的 entries 复用同一 PNG 头校验，返回相同结构
   - 只复制选中条目的压缩 payload 重打包，不展开整份原版 JAR
   - 固定 DOS 时间 + 名称排序，相同内容得到相同字节
   ============================================================ */
const PWPackConvert = (() => {
  const LIMITS = Object.freeze({
    maxInputBytes: 1024 * 1024 * 1024,
    maxEntries: 50000,
    maxCentralDirBytes: 64 * 1024 * 1024,
    maxEntrySize: 128 * 1024 * 1024,
    maxTotalSize: 512 * 1024 * 1024,
    maxCompressedSize: 512 * 1024 * 1024,
    maxTotalCompressedSize: 512 * 1024 * 1024,
    maxSelectedEntries: 30000,
    maxOutputBytes: 128 * 1024 * 1024
  });
  const KINDS = new Set(['textures', 'blocks', 'create']);
  const PNG_HEADER_BYTES = 24;
  const PNG_MAX_SIDE = 32768;
  const PNG_MAX_PIXELS = 16 * 1024 * 1024;
  const PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
  const RE_TEXTURE_PNG = /^textures\/.+\.png$/i;
  const RE_TEXTURE_META = /\.png\.mcmeta$/i;
  const RE_MODELS_JSON = /^models\/.+\.json$/i;
  const RE_BLOCKSTATES_JSON = /^blockstates\/.+\.json$/i;
  const RE_LANG_JSON = /^lang\/.+\.json$/i;
  const RE_ITEMS_JSON = /^items\/.+\.json$/i;
  /* Create 的 OBJ/MTL 模型文本（当前都在 models/ 下；放宽到 assets/create 任意位置避免漏文件） */
  const RE_MODEL_TEXT = /\.(?:obj|mtl)$/i;

  function normalizeOptions(options){
    const out = {};
    Object.keys(LIMITS).forEach(key => { out[key] = LIMITS[key]; });
    if(options && typeof options === 'object'){
      Object.keys(LIMITS).forEach(key => {
        const value = options[key];
        if(typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
      });
    }
    out.verifyCRC = !!(options && options.verifyCRC);
    return out;
  }

  function inputSize(input){
    if(input instanceof ArrayBuffer) return input.byteLength;
    if(ArrayBuffer.isView(input)) return input.byteLength;
    if(input && typeof input.size === 'number') return input.size;
    return null;
  }

  async function toArrayBuffer(input){
    if(input instanceof ArrayBuffer) return input;
    if(ArrayBuffer.isView(input)){
      return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
    }
    if(input && typeof input.arrayBuffer === 'function') return await input.arrayBuffer();
    throw new Error('输入必须是 File / Blob / ArrayBuffer');
  }

  /* 严格相对路径；拒绝绝对路径、盘符、空段、'.' / '..'、控制字符和 Windows 非法字符 */
  function safePath(raw){
    const original = String(raw == null ? '' : raw);
    if(!original || original.length > 4096 || original.indexOf('\0') >= 0) return '';
    const path = original.replace(/\\/g, '/');
    if(path[0] === '/' || /^[A-Za-z]:/.test(path)) return '';
    const parts = path.split('/');
    const out = [];
    for(let i = 0; i < parts.length; i++){
      const part = parts[i];
      if(!part || part === '.' || part === '..') return '';
      if(/[\u0000-\u001f\u007f\\:*?"<>|]/.test(part) || /[. ]$/.test(part)) return '';
      out.push(part);
    }
    return out.join('/');
  }

  function isSafeNamespace(ns){
    return /^[A-Za-z0-9_.-]+$/.test(ns) && ns !== '.' && ns !== '..';
  }

  function assetInfo(path){
    const m = /^assets\/([^/]+)\/(.+)$/.exec(path);
    if(!m || !isSafeNamespace(m[1])) return null;
    return {ns:m[1], nsKey:m[1].toLowerCase(), rest:m[2]};
  }

  function isIgnored(path){
    if(/(^|\/)__MACOSX(\/|$)/i.test(path)) return true;
    if(/(^|\/)\._/.test(path)) return true;
    if(/(^|\/)pack\.png$/i.test(path)) return true;
    return false;
  }

  function scanEntries(entries){
    const out = [];
    for(const entry of entries || []){
      if(!entry || entry.dir) continue;
      const path = safePath(entry.name);
      if(!path || isIgnored(path)) continue;
      out.push({entry, path, lower:path.toLowerCase(), info:assetInfo(path)});
    }
    return out;
  }

  function isTexturePng(item){
    return !!item.info && RE_TEXTURE_PNG.test(item.info.rest);
  }

  function isPngMeta(item){
    return RE_TEXTURE_META.test(item.path);
  }

  function readU32BE(bytes, off){
    return (((bytes[off] << 24) >>> 0) + (bytes[off + 1] << 16) + (bytes[off + 2] << 8) + bytes[off + 3]) >>> 0;
  }

  function pngSize(head){
    if(!head || head.length < PNG_HEADER_BYTES) return null;
    for(let i = 0; i < PNG_SIG.length; i++){
      if(head[i] !== PNG_SIG[i]) return null;
    }
    if(head[12] !== 0x49 || head[13] !== 0x48 || head[14] !== 0x44 || head[15] !== 0x52) return null;
    if(readU32BE(head, 8) !== 13) return null;
    const width = readU32BE(head, 16);
    const height = readU32BE(head, 20);
    if(width <= 0 || height <= 0) return null;
    /* 不限制动画帧数/时长，只限制单边和总像素，长动画条带仍可保留 */
    if(width > PNG_MAX_SIDE || height > PNG_MAX_SIDE) return null;
    if(width * height > PNG_MAX_PIXELS) return null;
    return {width, height};
  }

  /* 只读取 PNG 前 24 字节；entry.peek 会在达到上限后取消解压流 */
  async function pngSizeOf(entry){
    let head;
    try{
      head = await entry.peek(PNG_HEADER_BYTES);
    }catch(err){
      throw new Error('PNG 读取失败：' + entry.name + '（' + (err && err.message || err) + '）');
    }
    return pngSize(head);
  }

  async function validPngs(items, predicate){
    const out = [];
    for(const item of items){
      if(!predicate(item)) continue;
      const size = await pngSizeOf(item.entry);
      if(size){
        item.pngSize = size;
        out.push(item);
      }
    }
    return out;
  }

  function textureRows(items){
    return items.map(item => ({
      name:item.path,
      width:item.pngSize.width,
      height:item.pngSize.height
    })).sort((a, b) => a.name < b.name ? -1 : (a.name > b.name ? 1 : 0));
  }

  function withPngMeta(scanned, validItems){
    const selected = new Set(validItems.map(item => item.entry));
    /* 基路径必须精确匹配；只有 .png.mcmeta 后缀允许大小写不同 */
    const bases = new Set(validItems.map(item => item.path));
    for(const item of scanned){
      if(!isPngMeta(item)) continue;
      const base = item.path.replace(/\.mcmeta$/i, '');
      if(bases.has(base)) selected.add(item.entry);
    }
    return scanned.filter(item => selected.has(item.entry)).map(item => item.entry);
  }

  /* 输出前拒绝重复规范路径；重复条目会让配对/去重产生首末错配 */
  function assertUniqueSelected(entries){
    const seen = new Set();
    for(const entry of entries){
      const path = safePath(entry.name);
      if(!path) throw new Error('输出包含不安全路径：' + entry.name);
      if(seen.has(path)) throw new Error('输出包含重复路径：' + path);
      seen.add(path);
    }
  }

  function noTextureError(kind){
    if(kind === 'create') return new Error('没有找到可用的纹理：需要 assets/create/textures 下的 PNG');
    if(kind === 'textures') return new Error('没有找到可用的纹理：需要 assets/<命名空间>/textures 下的 PNG，或普通路径 PNG');
    return new Error('没有找到可用的纹理：需要 assets/<命名空间>/textures 下的 PNG');
  }

  async function selectTextures(scanned){
    const assetsPngs = await validPngs(scanned, isTexturePng);
    if(assetsPngs.length){
      return {entries:withPngMeta(scanned, assetsPngs), textures:textureRows(assetsPngs)};
    }
    /* 兼容素材库旧入口：完全没有 assets/<ns>/textures 合法 PNG 时，保留普通路径 PNG+mcmeta */
    const loose = scanned.filter(item => !item.lower.startsWith('assets/') && /\.png$/i.test(item.path));
    const loosePngs = await validPngs(loose, () => true);
    if(!loosePngs.length) throw noTextureError('textures');
    return {entries:withPngMeta(scanned, loosePngs), textures:textureRows(loosePngs)};
  }

  async function selectBlocks(scanned){
    const pngs = await validPngs(scanned, isTexturePng);
    if(!pngs.length) throw noTextureError('blocks');
    const selected = new Set(withPngMeta(scanned, pngs));
    for(const item of scanned){
      if(!item.info) continue;
      const rest = item.info.rest;
      if(RE_MODELS_JSON.test(rest) || RE_BLOCKSTATES_JSON.test(rest) || RE_LANG_JSON.test(rest)){
        selected.add(item.entry);
      }
    }
    return {
      entries:scanned.filter(item => selected.has(item.entry)).map(item => item.entry),
      textures:textureRows(pngs)
    };
  }

  async function selectCreate(scanned){
    const scoped = scanned.filter(item => item.info && item.info.nsKey === 'create');
    const pngs = await validPngs(scoped, isTexturePng);
    if(!pngs.length) throw noTextureError('create');
    const selected = new Set(withPngMeta(scoped, pngs));
    for(const item of scoped){
      const rest = item.info.rest;
      if(RE_MODELS_JSON.test(rest) || RE_BLOCKSTATES_JSON.test(rest) || RE_LANG_JSON.test(rest) ||
         RE_ITEMS_JSON.test(rest) || RE_MODEL_TEXT.test(rest)){
        selected.add(item.entry);
      }
    }
    return {
      entries:scoped.filter(item => selected.has(item.entry)).map(item => item.entry),
      textures:textureRows(pngs)
    };
  }

  async function prepare(kind, input, options){
    const k = String(kind || '').toLowerCase();
    if(!KINDS.has(k)) throw new Error('不支持的转换类型：' + kind + '（可选 textures / blocks / create）');
    if(typeof PWArchive === 'undefined' || typeof PWArchive.read !== 'function' || typeof PWArchive.repack !== 'function'){
      throw new Error('缺少压缩模块 PWArchive');
    }
    const limits = normalizeOptions(options);
    const size = inputSize(input);
    if(size != null && size > limits.maxInputBytes){
      throw new Error('输入文件过大：' + size + ' > ' + limits.maxInputBytes);
    }
    const buf = await toArrayBuffer(input);
    if(buf.byteLength > limits.maxInputBytes){
      throw new Error('输入文件过大：' + buf.byteLength + ' > ' + limits.maxInputBytes);
    }
    const entries = await PWArchive.read(buf, {
      maxEntries: limits.maxEntries,
      maxCentralDirBytes: limits.maxCentralDirBytes,
      maxEntrySize: limits.maxEntrySize,
      maxTotalSize: limits.maxTotalSize,
      maxCompressedSize: limits.maxCompressedSize,
      maxTotalCompressedSize: limits.maxTotalCompressedSize
    });
    const scanned = scanEntries(entries);
    let result;
    if(k === 'textures') result = await selectTextures(scanned);
    else if(k === 'blocks') result = await selectBlocks(scanned);
    else result = await selectCreate(scanned);
    if(!result.entries.length) throw noTextureError(k);
    assertUniqueSelected(result.entries);
    if(result.entries.length > limits.maxSelectedEntries){
      throw new Error('输出文件数超过限制：' + result.entries.length + ' > ' + limits.maxSelectedEntries);
    }
    return {kind:k, limits, buf, selected:result.entries, textures:result.textures};
  }

  async function convert(kind, input, options){
    const prep = await prepare(kind, input, options);
    const blob = await PWArchive.repack(prep.buf, prep.selected, {
      maxEntries: prep.limits.maxSelectedEntries,
      maxEntrySize: prep.limits.maxEntrySize,
      maxTotalSize: prep.limits.maxTotalSize,
      maxCompressedSize: prep.limits.maxCompressedSize,
      maxTotalCompressedSize: prep.limits.maxTotalCompressedSize,
      maxOutputBytes: prep.limits.maxOutputBytes,
      verifyCRC: prep.limits.verifyCRC
    });
    const entries = await PWArchive.read(blob, {
      maxEntries: prep.limits.maxSelectedEntries,
      maxCentralDirBytes: prep.limits.maxCentralDirBytes,
      maxEntrySize: prep.limits.maxEntrySize,
      maxTotalSize: prep.limits.maxTotalSize,
      maxCompressedSize: prep.limits.maxCompressedSize,
      maxTotalCompressedSize: prep.limits.maxTotalCompressedSize
    });
    return {blob, entries, textures:prep.textures};
  }

  /* 小型元数据索引：不返回 blob，供上层做懒加载/去重；PNG 只读前 24 字节 */
  async function index(kind, input, options){
    const prep = await prepare(kind, input, options);
    const pngSizes = new Map(prep.textures.map(item => [item.name, item]));
    const entries = [];
    for(const entry of prep.selected){
      const row = {
        name: entry.name,
        size: entry.size,
        compressedSize: entry.compressedSize,
        method: entry.method,
        crc: entry.crc
      };
      const png = pngSizes.get(entry.name) || pngSizes.get(safePath(entry.name));
      if(png){
        row.width = png.width;
        row.height = png.height;
      }
      entries.push(row);
    }
    entries.sort((a, b) => a.name < b.name ? -1 : (a.name > b.name ? 1 : 0));
    return {kind:prep.kind, entries, textures:prep.textures};
  }

  /* 已持久化包（PWArchive.read 返回的 entries）的轻量纹理索引；复用同一 PNG 头校验 */
  async function textureIndex(entries){
    if(!Array.isArray(entries)) throw new Error('textureIndex 需要 PWArchive.read 返回的 entries 数组');
    const textures = [];
    for(const entry of entries){
      if(!entry || entry.dir || !/\.png$/i.test(entry.name)) continue;
      const path = safePath(entry.name);
      if(!path || isIgnored(path)) continue;
      const size = await pngSizeOf(entry);
      if(size) textures.push({name:path, width:size.width, height:size.height});
    }
    textures.sort((a, b) => a.name < b.name ? -1 : (a.name > b.name ? 1 : 0));
    return textures;
  }

  return {convert, index, textureIndex, export:index, LIMITS};
})();

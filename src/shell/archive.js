/* ============================================================
   ZIP 读写 / 下载（无第三方依赖）
   - 写：Store（不压缩），兼容所有资源包工具 / 系统解压
   - 读：Store + Deflate（DecompressionStream）
   ============================================================ */
const PWArchive = (() => {
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for(let n = 0; n < 256; n++){
      let c = n;
      for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes){
    let c = 0xFFFFFFFF;
    for(let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8');

  function strBytes(s){ return enc.encode(String(s)); }
  function u16(v){ return new Uint8Array([v & 255, (v >>> 8) & 255]); }
  function u32(v){ return new Uint8Array([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]); }
  function concat(parts){
    let n = 0;
    parts.forEach(p => n += p.length);
    const out = new Uint8Array(n);
    let o = 0;
    parts.forEach(p => { out.set(p, o); o += p.length; });
    return out;
  }
  function dosTime(d){
    d = d || new Date();
    const year = Math.max(1980, d.getFullYear());
    return {
      time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31),
      date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31)
    };
  }
  /* 固定 1980-01-01 00:00:00，保证相同内容重打包得到相同字节（不写当前时间/源 JAR 时间） */
  const FIXED_DOS = {time:0, date:(1 << 5) | 1};
  function toBytes(data){
    if(data instanceof Uint8Array) return data;
    if(data instanceof ArrayBuffer) return new Uint8Array(data);
    if(data && data.buffer instanceof ArrayBuffer) return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    if(typeof data === 'string') return strBytes(data);
    return new Uint8Array(0);
  }

  /* 仅接受严格相对路径：拒绝绝对路径、盘符、空段、'.' / '..'、控制字符和 Windows 非法字符 */
  function assertSafeEntryName(name){
    const s = String(name == null ? '' : name).replace(/\\/g, '/');
    if(!s || s.length > 4096 || s.indexOf('\0') >= 0) throw new Error('不安全的 ZIP 条目路径：' + s);
    if(s[0] === '/' || /^[A-Za-z]:/.test(s)) throw new Error('不安全的 ZIP 条目路径：' + s);
    const parts = s.split('/');
    for(let i = 0; i < parts.length; i++){
      const part = parts[i];
      if(!part || part === '.' || part === '..' || /[\u0000-\u001f\u007f\\:*?"<>|]/.test(part) || /[. ]$/.test(part)){
        throw new Error('不安全的 ZIP 条目路径：' + s);
      }
    }
    return s;
  }

  function entryOrder(a, b){
    const an = String(a && a.name || ''), bn = String(b && b.name || '');
    if(an !== bn) return an < bn ? -1 : 1;
    const ac = (a && a.crc >>> 0) || 0, bc = (b && b.crc >>> 0) || 0;
    if(ac !== bc) return ac < bc ? -1 : 1;
    const as = (a && a.size >>> 0) || 0, bs = (b && b.size >>> 0) || 0;
    if(as !== bs) return as < bs ? -1 : 1;
    const az = (a && a.compressedSize >>> 0) || 0, bz = (b && b.compressedSize >>> 0) || 0;
    if(az !== bz) return az < bz ? -1 : 1;
    const am = (a && a.method >>> 0) || 0, bm = (b && b.method >>> 0) || 0;
    return am - bm;
  }

  /* files: [{name, data: Uint8Array|string, date?}] */
  function create(files){
    const locals = [];
    const centrals = [];
    let offset = 0;
    (files || []).forEach(f => {
      let name = String(f.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if(!name || /\/$/.test(name)) return;
      const nameB = strBytes(name);
      const data = toBytes(f.data);
      const crc = crc32(data);
      const dt = dosTime(f.date);
      const local = concat([
        u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(dt.time), u16(dt.date),
        u32(crc), u32(data.length), u32(data.length), u16(nameB.length), u16(0),
        nameB, data
      ]);
      locals.push(local);
      const central = concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(dt.time), u16(dt.date),
        u32(crc), u32(data.length), u32(data.length), u16(nameB.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(offset), nameB
      ]);
      centrals.push(central);
      offset += local.length;
    });
    const cd = concat(centrals);
    const eocd = concat([
      u32(0x06054b50), u16(0), u16(0), u16(centrals.length), u16(centrals.length),
      u32(cd.length), u32(offset), u16(0)
    ]);
    return new Blob([...locals, cd, eocd], {type:'application/zip'});
  }

  function findEOCD(view, len){
    const min = Math.max(0, len - 22 - 65535);
    for(let i = len - 22; i >= min; i--){
      if(view.getUint32(i, true) === 0x06054b50) return i;
    }
    return -1;
  }

  async function inflateRaw(bytes){
    if(typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压 Deflate，请用 Chrome / Edge / Safari 新版本打开');
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /* 有上限的完整解压：超过 maxBytes 立即中止，避免 zip bomb 占满内存 */
  async function inflateRawLimited(bytes, maxBytes){
    if(typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压 Deflate，请用 Chrome / Edge / Safari 新版本打开');
    const ds = new DecompressionStream('deflate-raw');
    const reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
    const chunks = [];
    let total = 0;
    try{
      for(;;){
        const r = await reader.read();
        if(r.done) break;
        const value = r.value;
        if(!value || !value.length) continue;
        total += value.length;
        if(total > maxBytes) throw new Error('ZIP 解压后大小超过限制（>' + maxBytes + ' 字节）');
        chunks.push(value);
      }
    }finally{
      try{ await reader.cancel(); }catch(_){}
    }
    return concat(chunks);
  }

  /* 只解压前 maxBytes 字节后取消流；用于安全读取 PNG 文件头 */
  async function inflateRawPrefix(bytes, maxBytes){
    if(typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压 Deflate，请用 Chrome / Edge / Safari 新版本打开');
    const ds = new DecompressionStream('deflate-raw');
    const reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
    const chunks = [];
    let total = 0;
    try{
      while(total < maxBytes){
        const r = await reader.read();
        if(r.done) break;
        const value = r.value;
        if(!value || !value.length) continue;
        const take = value.subarray(0, Math.min(value.length, maxBytes - total));
        if(take.length){
          chunks.push(take.slice());
          total += take.length;
        }
        if(total >= maxBytes) break;
      }
    }finally{
      try{ await reader.cancel(); }catch(_){}
    }
    return concat(chunks);
  }

  /* blob / ArrayBuffer -> {name, dir, size, data(limit?), peek(n?)}[]
     options 可选：maxEntries / maxCentralDirBytes / maxEntrySize / maxTotalSize /
     maxCompressedSize / maxTotalCompressedSize。不传时行为与旧版一致。 */
  async function read(input, options){
    const opts = options || {};
    const maxEntries = Number.isFinite(opts.maxEntries) ? opts.maxEntries : Infinity;
    const maxCentralDirBytes = Number.isFinite(opts.maxCentralDirBytes) ? opts.maxCentralDirBytes : Infinity;
    const maxEntrySize = Number.isFinite(opts.maxEntrySize) ? opts.maxEntrySize : Infinity;
    const maxTotalSize = Number.isFinite(opts.maxTotalSize) ? opts.maxTotalSize : Infinity;
    const maxCompressedSize = Number.isFinite(opts.maxCompressedSize) ? opts.maxCompressedSize : Infinity;
    const maxTotalCompressedSize = Number.isFinite(opts.maxTotalCompressedSize) ? opts.maxTotalCompressedSize : Infinity;
    const buf = input instanceof ArrayBuffer ? input : await input.arrayBuffer();
    const view = new DataView(buf);
    const len = buf.byteLength;
    const eocd = findEOCD(view, len);
    if(eocd < 0) throw new Error('不是有效的 ZIP（找不到目录结尾）');
    const count = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOff = view.getUint32(eocd + 16, true);
    if(cdOff === 0xFFFFFFFF || cdSize === 0xFFFFFFFF) throw new Error('不支持 ZIP64 压缩包');
    if(count > maxEntries) throw new Error('ZIP 文件数超过限制：' + count + ' > ' + maxEntries);
    if(cdSize > maxCentralDirBytes) throw new Error('ZIP 目录超过大小限制：' + cdSize + ' > ' + maxCentralDirBytes);
    if(cdOff + cdSize > len) throw new Error('ZIP 目录损坏');
    const entries = [];
    let p = cdOff;
    let totalSize = 0, totalCompressed = 0;
    for(let i = 0; i < count; i++){
      if(p + 46 > len || view.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP 目录项损坏');
      const flags = view.getUint16(p + 8, true);
      const method = view.getUint16(p + 10, true);
      const crc = view.getUint32(p + 16, true);
      const csize = view.getUint32(p + 20, true);
      const usize = view.getUint32(p + 24, true);
      const nameLen = view.getUint16(p + 28, true);
      const extraLen = view.getUint16(p + 30, true);
      const commentLen = view.getUint16(p + 32, true);
      const localOff = view.getUint32(p + 42, true);
      if(p + 46 + nameLen + extraLen + commentLen > len) throw new Error('ZIP 目录项越界');
      if(csize === 0xFFFFFFFF || usize === 0xFFFFFFFF || localOff === 0xFFFFFFFF) throw new Error('不支持 ZIP64 条目');
      const nameBytes = new Uint8Array(buf, p + 46, nameLen);
      let name = dec.decode(nameBytes);
      if(!(flags & 0x800)){
        /* 无 UTF-8 标记：先按 UTF-8 严格解码，再尝试 GBK（中文 Windows 压缩包常见） */
        try{
          name = new TextDecoder('utf-8', {fatal:true}).decode(nameBytes);
        }catch(_){
          try{ name = new TextDecoder('gbk').decode(nameBytes); }
          catch(__){ name = new TextDecoder('iso-8859-1').decode(nameBytes); }
        }
      }
      name = name.replace(/\\/g, '/');
      if(localOff + 30 > len || view.getUint32(localOff, true) !== 0x04034b50) throw new Error('ZIP 文件头损坏：' + name);
      const lNameLen = view.getUint16(localOff + 26, true);
      const lExtraLen = view.getUint16(localOff + 28, true);
      const dataOff = localOff + 30 + lNameLen + lExtraLen;
      if(dataOff + csize > len) throw new Error('ZIP 条目数据越界：' + name);
      if(usize > maxEntrySize) throw new Error('ZIP 条目解压后超过大小限制：' + name + '（' + usize + ' > ' + maxEntrySize + '）');
      if(csize > maxCompressedSize) throw new Error('ZIP 条目压缩后超过大小限制：' + name + '（' + csize + ' > ' + maxCompressedSize + '）');
      totalSize += usize;
      totalCompressed += csize;
      if(totalSize > maxTotalSize) throw new Error('ZIP 解压后总大小超过限制：' + totalSize + ' > ' + maxTotalSize);
      if(totalCompressed > maxTotalCompressedSize) throw new Error('ZIP 压缩后总大小超过限制：' + totalCompressed + ' > ' + maxTotalCompressedSize);
      const localFlags = view.getUint16(localOff + 6, true);
      const localMethod = view.getUint16(localOff + 8, true);
      const localCrc = view.getUint32(localOff + 14, true);
      const localCsize = view.getUint32(localOff + 18, true);
      const localUsize = view.getUint32(localOff + 22, true);
      const encrypted = !!(flags & 0x0001) || !!(flags & 0x0040) || !!(flags & 0x2000) ||
        !!(localFlags & 0x0001) || !!(localFlags & 0x0040) || !!(localFlags & 0x2000);
      const entry = {
        name,
        dir: /\/$/.test(name),
        size: usize,
        compressedSize: csize,
        crc,
        method,
        encrypted,
        async data(limit, options){
          const maxBytes = typeof limit === 'number' && Number.isFinite(limit) ? limit : (limit && Number.isFinite(limit.maxBytes) ? limit.maxBytes : Infinity);
          const checkCRC = maxBytes !== Infinity && !(options && options.skipCRC);
          if(encrypted) throw new Error('ZIP 条目已加密，无法读取：' + name);
          if(usize > maxBytes) throw new Error('ZIP 条目解压后超过大小限制：' + name + '（' + usize + ' > ' + maxBytes + '）');
          const raw = new Uint8Array(buf, dataOff, csize);
          if(method === 0){
            if(raw.length !== usize) throw new Error('ZIP Store 条目大小不一致：' + name);
            if(checkCRC && crc32(raw) !== (crc >>> 0)) throw new Error('ZIP CRC 校验失败：' + name);
            return raw;
          }
          if(method === 8){
            const out = maxBytes === Infinity ? await inflateRaw(raw) : await inflateRawLimited(raw, maxBytes);
            if(out.length !== usize) throw new Error('ZIP 解压大小与目录不一致：' + name);
            if(checkCRC && crc32(out) !== (crc >>> 0)) throw new Error('ZIP CRC 校验失败：' + name);
            return out;
          }
          throw new Error('不支持的 ZIP 压缩方式：' + method + '（' + name + '）');
        },
        /* 只读取解压后的前 n 字节；用于 PNG 文件头等小范围检查，不展开整个条目 */
        async peek(n){
          const want = Math.max(0, Math.min(Number(n) || 0, usize));
          if(encrypted) throw new Error('ZIP 条目已加密，无法读取：' + name);
          if(want === 0) return new Uint8Array(0);
          const raw = new Uint8Array(buf, dataOff, csize);
          if(method === 0) return raw.subarray(0, Math.min(want, raw.length));
          if(method === 8) return inflateRawPrefix(raw, want);
          throw new Error('不支持的 ZIP 压缩方式：' + method + '（' + name + '）');
        }
      };
      Object.defineProperty(entry, '_meta', {
        value:{localOff, dataOff, method, flags, crc, csize, usize,
          localFlags, localMethod, localCrc, localCsize, localUsize, encrypted},
        enumerable:false
      });
      entries.push(entry);
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  /* 复制已选条目的 Store/Deflate payload 重打包：
     - 不展开原 JAR，只重写 ZIP metadata（本地头/中央目录）
     - 保留 CRC / 压缩方式 / 压缩数据
     - 固定 DOS 时间并按名称排序，保证相同内容得到相同字节
     - 条目缺少 _meta 时回退为有限解压 + Store 重组 */
  async function repack(input, entries, options){
    const opts = options || {};
    const maxEntries = Number.isFinite(opts.maxEntries) ? opts.maxEntries : Infinity;
    const maxEntrySize = Number.isFinite(opts.maxEntrySize) ? opts.maxEntrySize : Infinity;
    const maxTotalSize = Number.isFinite(opts.maxTotalSize) ? opts.maxTotalSize : Infinity;
    const maxCompressedSize = Number.isFinite(opts.maxCompressedSize) ? opts.maxCompressedSize : Infinity;
    const maxTotalCompressedSize = Number.isFinite(opts.maxTotalCompressedSize) ? opts.maxTotalCompressedSize : Infinity;
    const maxOutputBytes = Number.isFinite(opts.maxOutputBytes) ? opts.maxOutputBytes : Infinity;
    const verifyCRC = !!opts.verifyCRC;
    const buf = input instanceof ArrayBuffer ? input : await input.arrayBuffer();
    const view = new DataView(buf);
    const len = buf.byteLength;
    const selected = (entries || []).filter(e => e && !e.dir).slice().sort(entryOrder);
    if(selected.length > 0xFFFF) throw new Error('输出文件数超过 ZIP 上限：' + selected.length + ' > 65535');
    if(selected.length > maxEntries) throw new Error('输出文件数超过限制：' + selected.length + ' > ' + maxEntries);
    const locals = [];
    const centrals = [];
    const seenNames = new Set();
    let offset = 0, centralBytes = 0, totalSize = 0, totalCompressed = 0;
    for(const e of selected){
      const name = assertSafeEntryName(e.name);
      if(seenNames.has(name)) throw new Error('输出包含重复路径：' + name);
      seenNames.add(name);
      const nameB = strBytes(name);
      if(nameB.length > 0xFFFF) throw new Error('ZIP 条目名过长：' + name);
      const meta = e._meta;
      let method, crc, csize, usize, payload;
      if(meta && (meta.method === 0 || meta.method === 8)){
        if(meta.encrypted) throw new Error('ZIP 条目已加密，无法处理：' + name);
        if(meta.localOff + 30 > len || view.getUint32(meta.localOff, true) !== 0x04034b50) throw new Error('ZIP 文件头损坏：' + name);
        const localMethod = view.getUint16(meta.localOff + 8, true);
        if(localMethod !== meta.method) throw new Error('ZIP 压缩方式不一致：' + name);
        const hasDescriptor = !!(meta.flags & 0x0008);
        const localCrc = view.getUint32(meta.localOff + 14, true);
        const localCsize = view.getUint32(meta.localOff + 18, true);
        const localUsize = view.getUint32(meta.localOff + 22, true);
        if(!hasDescriptor){
          if(localCrc !== (meta.crc >>> 0)) throw new Error('ZIP CRC 不一致：' + name);
          if(localCsize !== (meta.csize >>> 0) || localUsize !== (meta.usize >>> 0)) throw new Error('ZIP 条目大小不一致：' + name);
        }
        if(meta.dataOff + meta.csize > len) throw new Error('ZIP 条目数据越界：' + name);
        if(meta.method === 0 && meta.csize !== meta.usize) throw new Error('ZIP Store 条目大小不一致：' + name);
        if(meta.method === 8 && meta.csize === 0 && meta.usize > 0) throw new Error('ZIP Deflate 条目压缩数据为空：' + name);
        method = meta.method;
        crc = meta.crc >>> 0;
        csize = meta.csize >>> 0;
        usize = meta.usize >>> 0;
        payload = new Uint8Array(buf, meta.dataOff, csize);
        if(verifyCRC){
          if(typeof e.data !== 'function') throw new Error('ZIP 条目缺少读取方法：' + name);
          /* data(limit) 默认也会校验 CRC；这里跳过，统一由 repack 只算一次 */
          const plain = await e.data(usize, {skipCRC:true});
          if(crc32(plain) !== crc) throw new Error('ZIP CRC 校验失败：' + name);
        }
      }else{
        if(typeof e.data !== 'function') throw new Error('ZIP 条目缺少读取方法：' + name);
        const plain = await e.data(maxEntrySize, {skipCRC:true});
        method = 0;
        crc = crc32(plain);
        csize = usize = plain.length;
        payload = plain;
        if(meta && meta.crc != null && crc !== (meta.crc >>> 0)) throw new Error('ZIP CRC 校验失败：' + name);
      }
      if(usize > maxEntrySize) throw new Error('ZIP 条目解压后超过大小限制：' + name + '（' + usize + ' > ' + maxEntrySize + '）');
      if(csize > maxCompressedSize) throw new Error('ZIP 条目压缩后超过大小限制：' + name + '（' + csize + ' > ' + maxCompressedSize + '）');
      totalSize += usize;
      totalCompressed += csize;
      if(totalSize > maxTotalSize) throw new Error('ZIP 解压后总大小超过限制：' + totalSize + ' > ' + maxTotalSize);
      if(totalCompressed > maxTotalCompressedSize) throw new Error('ZIP 压缩后总大小超过限制：' + totalCompressed + ' > ' + maxTotalCompressedSize);
      const dt = FIXED_DOS;
      const local = concat([
        u32(0x04034b50), u16(20), u16(0x0800), u16(method), u16(dt.time), u16(dt.date),
        u32(crc), u32(csize), u32(usize), u16(nameB.length), u16(0),
        nameB, payload
      ]);
      const central = concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(method), u16(dt.time), u16(dt.date),
        u32(crc), u32(csize), u32(usize), u16(nameB.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(offset), nameB
      ]);
      if(offset + local.length + centralBytes + central.length + 22 > maxOutputBytes){
        throw new Error('输出 ZIP 超过大小限制：>' + maxOutputBytes);
      }
      locals.push(local);
      centrals.push(central);
      offset += local.length;
      centralBytes += central.length;
      if(offset > 0xFFFFFFFF) throw new Error('输出 ZIP 超过 4 GiB，不支持 ZIP64');
    }
    const cd = concat(centrals);
    if(offset + cd.length + 22 > maxOutputBytes) throw new Error('输出 ZIP 超过大小限制：>' + maxOutputBytes);
    const eocd = concat([
      u32(0x06054b50), u16(0), u16(0), u16(centrals.length), u16(centrals.length),
      u32(cd.length), u32(offset), u16(0)
    ]);
    return new Blob([...locals, cd, eocd], {type:'application/zip'});
  }

  function dataURLBytes(url){
    const s = String(url || '');
    const comma = s.indexOf(',');
    if(comma < 0) return new Uint8Array(0);
    const meta = s.slice(0, comma), body = s.slice(comma + 1);
    if(/;base64/i.test(meta)){
      const bin = atob(body);
      const out = new Uint8Array(bin.length);
      for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return strBytes(decodeURIComponent(body));
  }
  function bytesDataURL(bytes, mime){
    let bin = '';
    const chunk = 0x8000;
    for(let i = 0; i < bytes.length; i += chunk){
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return 'data:' + (mime || 'application/octet-stream') + ';base64,' + btoa(bin);
  }
  function blobToDataURL(blob){
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result));
      fr.onerror = () => rej(fr.error || new Error('读取失败'));
      fr.readAsDataURL(blob);
    });
  }
  function download(blob, filename){
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url; a.download = filename || 'download.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  function safeName(s, fallback){
    let n = String(s == null ? '' : s).trim();
    n = n.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').replace(/^\.+|\.+$/g, '');
    return n || fallback || 'untitled';
  }
  function slug(s, fallback){
    let n = String(s == null ? '' : s).trim().toLowerCase();
    n = n.replace(/['’]/g, '').replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    return n || fallback || 'texture';
  }
  return {create, read, repack, assertSafeEntryName, crc32, dataURLBytes, bytesDataURL, blobToDataURL, download, safeName, slug};
})();

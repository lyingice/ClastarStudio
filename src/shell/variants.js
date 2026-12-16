/* ============================================================
   变种工坊：母版明度 → 材质色阶 → 批量变种
   ============================================================ */
const VARIANT_PRESETS = [
  {id:'iron',     name:'铁',       colors:['#353535','#5a5a5a','#6e6e6e','#8a8a8a','#c5c5c5','#ffffff']},
  {id:'steel',    name:'钢',       colors:['#2b2b2e','#424243','#585858','#726e6e','#919090','#ffffff']},
  {id:'copper',   name:'铜',       colors:['#25120b','#7e3c26','#9c472b','#ba5835','#ef8868','#fbc3b6']},
  {id:'bronze',   name:'青铜',     colors:['#702f15','#a45720','#b87025','#dc9043','#f8b687','#fddad2']},
  {id:'brass',    name:'黄铜',     colors:['#602f24','#8b5237','#bb804b','#f3c364','#fff1a8','#fffef5']},
  {id:'gold',     name:'金',       colors:['#752802','#c37812','#e6ac15','#fbdc4e','#fefaac','#ffffff']},
  {id:'silver',   name:'银',       colors:['#303841','#56616f','#7d8b99','#a1adb9','#c6d1dc','#ffffff']},
  {id:'zinc',     name:'锌',       colors:['#213b3f','#44635b','#7d8777','#a1b99b','#c5f2cc','#ffffff']},
  {id:'amethyst', name:'紫水晶',   colors:['#1d132f','#5f4297','#8765c5','#b992f3','#ebbaeb','#fffdd5']},
  {id:'emerald',  name:'绿宝石',   colors:['#002d00','#007313','#00a22b','#28e670','#8bf7b3','#dbffeb']},
  {id:'diamond',  name:'钻石',     colors:['#07201c','#11727a','#1aaaa7','#2ce0d8','#a1fbe8','#ffffff']},
  {id:'ruby',     name:'红宝石',   colors:['#2d0000','#470300','#720500','#a50c00','#d91a10','#ff5a5a']},
  {id:'lapis',    name:'青金石',   colors:['#052463','#173e8d','#1a4fa2','#3c65c9','#6a8fe7','#aec3f3']},
  {id:'wood',     name:'木头',     colors:['#231b0f','#755b33','#987743','#ac8d53','#bc9860','#dcc6a4']},
  {id:'obsidian', name:'黑曜石',   colors:['#000001','#06030b','#100c1c','#271e3d','#3b2754','#8d829c']},
  {id:'ice',      name:'冰',       colors:['#243555','#6b9dfb','#6ca3fd','#74abfe','#8eb8fe','#a9c8ff']},
  {id:'toxic',    name:'剧毒',     colors:['#1e3508','#3f6f0e','#5fa818','#7cc92f','#a6e35c','#ddff9e']},
  {id:'netherite',name:'下界合金', colors:['#111111','#31292a','#3b393b','#484548','#5a575a','#aeadae']},
  {id:'quartz',   name:'石英',     colors:['#26201f','#84756e','#b5a28f','#d8cebf','#e6e0d8','#f7f5f2']},
  {id:'sculk',    name:'幽匿',     colors:['#0d1217','#07272f','#10444b','#1d5e63','#08a1a6','#83ecf3']}
];
const VARIANT_LS_OPTIONS = 'pixelWorkshop_variantOptions_v1';
const VARIANT_LS_CUSTOMS = 'pixelWorkshop_variantCustoms_v1';
const VARIANT_LS_OVERRIDES = 'pixelWorkshop_variantOverrides_v1';
const VARIANT_LS_MASKS = 'pixelWorkshop_variantMasks_v1';
const VARIANT_DEFAULT_OPTIONS = {
  autoStretch:true, protectEdge:true, preserveBlack:true, invert:false,
  contrast:1, gamma:1, pattern:'{name}_{ramp}', output:'flat'
};
const VARIANT_MAX_SOURCES = 24;
const VARIANT_MIN_STOPS = 2;
const VARIANT_MAX_STOPS = 8;
const VARIANT_MASK_PRESETS = [
  { id:'sword_handle', name:'剑柄', hint:'保护左下对角剑柄与护手区域（适合剑/匕首）' },
  { id:'tool_handle',  name:'工具柄', hint:'保护斜向木柄区域（适合镐/斧/铲/锄）' },
  { id:'bottom_half',  name:'下半部', hint:'保护画布下半部分' },
  { id:'top_half',     name:'上半部', hint:'保护画布上半部分' },
  { id:'border',       name:'外框', hint:'保护最外圈边缘像素' }
];

function variantValidHex(hex){ return /^#[0-9a-f]{6}$/i.test(String(hex || '')); }
function variantCleanColors(list, fallback){
  const out = [];
  (Array.isArray(list) ? list : []).forEach(h => {
    const v = String(h || '').toLowerCase();
    if(variantValidHex(v)) out.push(v);
  });
  if(out.length < VARIANT_MIN_STOPS){
    const base = (Array.isArray(fallback) ? fallback : []).map(h => String(h).toLowerCase()).filter(variantValidHex);
    return (base.length >= VARIANT_MIN_STOPS ? base : ['#222222','#eeeeee']).slice(0, VARIANT_MIN_STOPS);
  }
  if(out.length > VARIANT_MAX_STOPS) out.length = VARIANT_MAX_STOPS;
  return out;
}
function variantStopLabels(n){
  const table = {
    2:['暗部','高光'],
    3:['暗部','中间','高光'],
    4:['暗部','中暗','中亮','高光'],
    5:['暗部','深色','中间','浅色','高光'],
    6:['暗部','深色','中暗','中亮','浅色','高光'],
    7:['暗部','深色','暗中间','中间','亮中间','浅色','高光'],
    8:['暗部','深色','暗中间','中暗','中亮','亮中间','浅色','高光']
  };
  return table[n] || Array.from({length:n}, (_,i) => i === 0 ? '暗部' : i === n-1 ? '高光' : ('色 ' + (i + 1)));
}

function variantOptions(){
  const o = Object.assign({}, VARIANT_DEFAULT_OPTIONS);
  try{
    const saved = JSON.parse(localStorage.getItem(VARIANT_LS_OPTIONS) || '{}');
    if(saved && typeof saved === 'object') Object.assign(o, saved);
  }catch(_){}
  return o;
}
function variantSaveOptions(o){
  try{ localStorage.setItem(VARIANT_LS_OPTIONS, JSON.stringify(o)); }catch(_){}
}
function variantLoadCustoms(){
  try{
    const a = JSON.parse(localStorage.getItem(VARIANT_LS_CUSTOMS) || '[]');
    return Array.isArray(a) ? a.filter(x => x && x.id && Array.isArray(x.colors)).map(x => ({
      id:String(x.id), name:String(x.name || '自定义色阶'),
      colors:variantCleanColors(x.colors, [x.colors[0], x.colors[0]]), custom:true
    })) : [];
  }catch(_){ return []; }
}
function variantLoadOverrides(){
  try{
    const o = JSON.parse(localStorage.getItem(VARIANT_LS_OVERRIDES) || '{}');
    return (o && typeof o === 'object') ? o : {};
  }catch(_){ return {}; }
}
function variantSaveCustoms(list){
  try{ localStorage.setItem(VARIANT_LS_CUSTOMS, JSON.stringify(list)); }catch(_){}
  VARIANT_CUSTOMS = list;
}
function variantSaveOverrides(map){
  try{ localStorage.setItem(VARIANT_LS_OVERRIDES, JSON.stringify(map)); }catch(_){}
  VARIANT_OVERRIDES = map;
}
let VARIANT_CUSTOMS = variantLoadCustoms();
let VARIANT_OVERRIDES = variantLoadOverrides();

/* ---------------- 固定区域屏蔽 / 保护蒙版 ---------------- */
function variantBytesToB64(bytes){
  let bin = '';
  for(let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
}
function variantB64ToBytes(b64){
  if(typeof atob === 'function'){
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}
function variantEncodeMask(mask){
  if(!mask || !mask.length) return '';
  const packed = new Uint8Array(Math.ceil(mask.length / 8));
  let any = false;
  for(let i = 0; i < mask.length; i++){
    if(mask[i]){ packed[i >> 3] |= (1 << (i & 7)); any = true; }
  }
  return any ? variantBytesToB64(packed) : '';
}
function variantDecodeMask(b64, count){
  const out = new Uint8Array(count);
  if(!b64 || !count) return out;
  try{
    const packed = variantB64ToBytes(String(b64));
    for(let i = 0; i < count; i++){
      const byteIdx = i >> 3;
      if(byteIdx >= packed.length) break;
      if((packed[byteIdx] >> (i & 7)) & 1) out[i] = 1;
    }
  }catch(_){}
  return out;
}
function variantResampleMask(mask, ow, oh, nw, nh){
  const out = new Uint8Array(nw * nh);
  if(!mask || !ow || !oh || !nw || !nh) return out;
  if(ow === nw && oh === nh){
    out.set(mask.subarray(0, nw * nh));
    return out;
  }
  for(let y = 0; y < nh; y++){
    const sy = Math.min(oh - 1, Math.floor((y + 0.5) * oh / nh));
    for(let x = 0; x < nw; x++){
      const sx = Math.min(ow - 1, Math.floor((x + 0.5) * ow / nw));
      out[y * nw + x] = mask[sy * ow + sx] ? 1 : 0;
    }
  }
  return out;
}
function variantCleanMaskEntry(raw){
  if(!raw || typeof raw !== 'object') return null;
  const w = Math.max(0, Math.min(2048, Math.floor(+raw.w || 0)));
  const h = Math.max(0, Math.min(2048, Math.floor(+raw.h || 0)));
  const bits = typeof raw.bits === 'string' ? raw.bits : '';
  const exemptColors = [];
  const seen = new Set();
  (Array.isArray(raw.exemptColors) ? raw.exemptColors : []).forEach(c => {
    const v = String(c || '').toLowerCase();
    if(variantValidHex(v) && !seen.has(v)){ seen.add(v); exemptColors.push(v); }
  });
  const colorTol = variantClamp(Math.round(raw.colorTol === undefined ? 18 : +raw.colorTol), 0, 120);
  if(!bits && !exemptColors.length) return null;
  return { w, h, bits, exemptColors, colorTol };
}
function variantLoadMasks(){
  const out = Object.create(null);
  try{
    const raw = JSON.parse(localStorage.getItem(VARIANT_LS_MASKS) || '{}');
    if(raw && typeof raw === 'object'){
      for(const [k, v] of Object.entries(raw)){
        const clean = variantCleanMaskEntry(v);
        if(clean) out[k] = clean;
      }
    }
  }catch(_){}
  return out;
}
function variantSaveMasks(map){
  VARIANT_MASKS = map || Object.create(null);
  try{ localStorage.setItem(VARIANT_LS_MASKS, JSON.stringify(VARIANT_MASKS)); }catch(_){}
}
let VARIANT_MASKS = variantLoadMasks();
function variantGetMask(assetId){
  return assetId && VARIANT_MASKS[assetId] ? VARIANT_MASKS[assetId] : null;
}
function variantSetMask(assetId, entry){
  if(!assetId) return;
  const clean = variantCleanMaskEntry(entry);
  if(clean) VARIANT_MASKS[assetId] = clean;
  else delete VARIANT_MASKS[assetId];
  variantSaveMasks(VARIANT_MASKS);
}
function variantMaskPixelCount(entry){
  if(!entry || !entry.bits || !entry.w || !entry.h) return 0;
  const m = variantDecodeMask(entry.bits, entry.w * entry.h);
  let n = 0;
  for(let i = 0; i < m.length; i++) if(m[i]) n++;
  return n;
}
function variantMaskSummary(entry){
  if(!entry) return '';
  const px = variantMaskPixelCount(entry);
  const cs = (entry.exemptColors || []).length;
  const parts = [];
  if(px) parts.push(px + ' px 蒙版');
  if(cs) parts.push(cs + ' 豁免色');
  return parts.join(' · ');
}
function variantHasMask(assetId){
  const e = variantGetMask(assetId);
  return !!(e && (e.bits || (e.exemptColors && e.exemptColors.length)));
}
function variantBuildProtectedFlags(srcData, w, h, maskEntry){
  const n = w * h;
  const flags = new Uint8Array(n);
  if(!maskEntry) return flags;
  if(maskEntry.mask instanceof Uint8Array){
    const mw = maskEntry.w || w, mh = maskEntry.h || h;
    const resampled = variantResampleMask(maskEntry.mask, mw, mh, w, h);
    for(let i = 0; i < n; i++){
      if(resampled[i] && srcData[i * 4 + 3] >= 8) flags[i] = 1;
    }
  } else if(maskEntry.bits && maskEntry.w && maskEntry.h){
    const decoded = variantDecodeMask(maskEntry.bits, maskEntry.w * maskEntry.h);
    const resampled = variantResampleMask(decoded, maskEntry.w, maskEntry.h, w, h);
    for(let i = 0; i < n; i++){
      if(resampled[i] && srcData[i * 4 + 3] >= 8) flags[i] = 1;
    }
  }
  const exempt = Array.isArray(maskEntry.exemptColors) ? maskEntry.exemptColors.map(variantHexRgb) : [];
  if(exempt.length){
    const tol = variantClamp(Math.round(maskEntry.colorTol === undefined ? 18 : +maskEntry.colorTol), 0, 120);
    const tol2 = tol * tol * 3;
    for(let i = 0; i < n; i++){
      if(flags[i]) continue;
      const p = i * 4;
      if(srcData[p + 3] < 8) continue;
      const r = srcData[p], g = srcData[p + 1], b = srcData[p + 2];
      for(let k = 0; k < exempt.length; k++){
        const c = exempt[k];
        const dr = r - c.r, dg = g - c.g, db = b - c.b;
        if(dr * dr + dg * dg + db * db <= tol2){ flags[i] = 1; break; }
      }
    }
  }
  return flags;
}
function variantMagicWandMask(srcData, w, h, sx, sy, tol){
  const out = new Uint8Array(w * h);
  if(sx < 0 || sy < 0 || sx >= w || sy >= h) return out;
  const si = (sy * w + sx) * 4;
  if(srcData[si + 3] < 8) return out;
  const sr = srcData[si], sg = srcData[si + 1], sb = srcData[si + 2];
  const limit = variantClamp(Math.round(tol || 0), 0, 120);
  const matches = idx => {
    const p = idx * 4;
    if(srcData[p + 3] < 8) return false;
    return Math.abs(srcData[p] - sr) <= limit &&
      Math.abs(srcData[p + 1] - sg) <= limit &&
      Math.abs(srcData[p + 2] - sb) <= limit;
  };
  const start = sy * w + sx;
  const stack = new Int32Array(w * h);
  let sp = 0;
  stack[sp++] = start;
  out[start] = 1;
  while(sp > 0){
    const idx = stack[--sp];
    const cy = Math.floor(idx / w), cx = idx - cy * w;
    if(cx > 0){ const ni = idx - 1; if(!out[ni] && matches(ni)){ out[ni] = 1; stack[sp++] = ni; } }
    if(cx < w - 1){ const ni = idx + 1; if(!out[ni] && matches(ni)){ out[ni] = 1; stack[sp++] = ni; } }
    if(cy > 0){ const ni = idx - w; if(!out[ni] && matches(ni)){ out[ni] = 1; stack[sp++] = ni; } }
    if(cy < h - 1){ const ni = idx + w; if(!out[ni] && matches(ni)){ out[ni] = 1; stack[sp++] = ni; } }
  }
  return out;
}
function variantApplyPresetMask(presetId, w, h, srcData){
  const out = new Uint8Array(w * h);
  const opaqueAt = i => !srcData || srcData[i * 4 + 3] >= 8;
  for(let y = 0; y < h; y++){
    const ny = (y + 0.5) / h;
    for(let x = 0; x < w; x++){
      const i = y * w + x;
      if(!opaqueAt(i)) continue;
      const nx = (x + 0.5) / w;
      let hit = false;
      if(presetId === 'sword_handle'){
        /* 标准 MC 对角线剑：左下角剑柄与十字护手 */
        hit = (nx <= 0.48 && ny >= 0.52) || ((nx + (1 - ny)) <= 0.64 && nx <= 0.58 && ny >= 0.42);
      }else if(presetId === 'tool_handle'){
        /* 标准 MC 对角线工具柄（镐/斧/铲/锄）：沿 (0, h-1) -> (0.62w, 0.38h) 斜柄 */
        const diagDist = Math.abs(nx - (1 - ny));
        hit = nx <= 0.62 && ny >= 0.38 && diagDist <= 0.16;
      }else if(presetId === 'bottom_half'){
        hit = ny >= 0.5;
      }else if(presetId === 'top_half'){
        hit = ny < 0.5;
      }else if(presetId === 'border'){
        const bw = Math.max(1, Math.round(Math.min(w, h) / 16));
        hit = x < bw || y < bw || x >= w - bw || y >= h - bw;
      }
      if(hit) out[i] = 1;
    }
  }
  return out;
}

function variantRamps(){
  const builtins = VARIANT_PRESETS.map(p => Object.assign({}, p, {
    colors:variantCleanColors(VARIANT_OVERRIDES[p.id] || p.colors, p.colors),
    builtin:true
  }));
  return builtins.concat(VARIANT_CUSTOMS.map(x => Object.assign({}, x, {
    colors:variantCleanColors(x.colors, [x.colors[0], x.colors[0]]), builtin:false
  })));
}
function variantRamp(id){
  return variantRamps().find(r => r.id === id) || variantRamps()[0];
}
function variantHexRgb(hex){
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if(!m) return {r:128,g:128,b:128};
  const n = parseInt(m[1], 16);
  return {r:(n>>16)&255, g:(n>>8)&255, b:n&255};
}
function variantRgbHex(r,g,b){
  return '#' + [r,g,b].map(x => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2,'0')).join('');
}
function variantLum(r,g,b){ return 0.2126*r + 0.7152*g + 0.0722*b; }
function variantClamp(v,a,b){ return Math.max(a, Math.min(b, v)); }
function variantSampleRamp(colors, t){
  const stops = colors.map(variantHexRgb);
  if(!stops.length) return {r:128,g:128,b:128};
  if(stops.length === 1) return stops[0];
  t = variantClamp(t, 0, 1) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t));
  const f = t - i;
  const a = stops[i], b = stops[i+1];
  return {
    r:a.r + (b.r - a.r) * f,
    g:a.g + (b.g - a.g) * f,
    b:a.b + (b.b - a.b) * f
  };
}

function variantAssetsAll(){
  if(typeof recolorAllAssets !== 'function') return [];
  return recolorAllAssets().filter(a => a && typeof a.data === 'string' && a.data.startsWith('data:image'));
}
function variantAssetTitle(asset){
  if(!asset) return '纹理';
  const slot = asset.slot === 'full' ? '' : ' · ' + (asset.label || asset.slot);
  return asset.cardName + slot;
}
function variantAssetBase(asset){
  const raw = String(asset.cardName || 'texture') + (asset.slot === 'full' ? '' : '_' + String(asset.slot || '').replace(/[:]/g, '_'));
  const ascii = raw.replace(/[^\x20-\x7e]/g, '').trim();
  const tail = String(asset.cardId || '').replace(/[^a-z0-9]/gi, '').slice(-8);
  return PWArchive.slug(ascii || tail, 'texture');
}
function variantAssetDimsLabel(asset){
  return asset.wsName ? asset.wsName : '';
}
function variantOptsKey(o){
  return [o.autoStretch,o.protectEdge,o.preserveBlack,o.invert,o.contrast,o.gamma].join('|');
}

/* ---------------- 图像处理 ---------------- */
function variantLoadImage(state, asset){
  if(state.images.has(asset.id)) return state.images.get(asset.id);
  const p = new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('图片读取失败'));
    im.src = asset.data;
  });
  state.images.set(asset.id, p);
  return p;
}
function variantComputePixels(d, w, h, rampColors, opts, maskEntry){
  const n = w * h;
  const o = Object.assign({}, VARIANT_DEFAULT_OPTIONS, opts || {});
  const protectedFlags = variantBuildProtectedFlags(d, w, h, maskEntry);
  const lums = new Float32Array(n);
  let min = 255, max = 0;
  const opaque = [];
  for(let i = 0; i < n; i++){
    const p = i * 4;
    if(d[p + 3] < 8){ lums[i] = -1; continue; }
    const l = variantLum(d[p], d[p + 1], d[p + 2]);
    lums[i] = l;
    /* 只统计未保护区的明度区间，避免木柄/宝石等固定部位拉偏主体色阶拉伸 */
    if(!protectedFlags[i]){
      if(l < min) min = l;
      if(l > max) max = l;
      opaque.push(l);
    }
  }
  const range = max - min;
  const stretch = o.autoStretch && range > 3;
  opaque.sort((a, b) => a - b);
  const median = opaque.length ? opaque[Math.floor(opaque.length * 0.55)] : 128;
  const od = new Uint8ClampedArray(n * 4);
  const colors = Array.isArray(rampColors) && rampColors.length ? rampColors : ['#222222', '#eeeeee'];
  const c0 = variantHexRgb(colors[0]);
  for(let y = 0; y < h; y++){
    for(let x = 0; x < w; x++){
      const i = y * w + x, p = i * 4;
      if(d[p + 3] < 8){ od[p + 3] = 0; continue; }
      if(protectedFlags[i]){
        od[p] = d[p]; od[p + 1] = d[p + 1]; od[p + 2] = d[p + 2]; od[p + 3] = d[p + 3];
        continue;
      }
      let l = lums[i];
      if(stretch) l = (l - min) / range * 255;
      const isBlack = d[p] < 20 && d[p + 1] < 20 && d[p + 2] < 20;
      if(o.preserveBlack && isBlack){
        od[p] = 0; od[p + 1] = 0; od[p + 2] = 0; od[p + 3] = d[p + 3];
        continue;
      }
      let edge = false;
      if(o.protectEdge){
        const aAt = (xx, yy) => (xx < 0 || yy < 0 || xx >= w || yy >= h) ? 0 : d[(yy * w + xx) * 4 + 3];
        edge = aAt(x - 1, y) < 16 || aAt(x + 1, y) < 16 || aAt(x, y - 1) < 16 || aAt(x, y + 1) < 16;
      }
      if(edge && l <= median * 0.96){
        od[p] = c0.r; od[p + 1] = c0.g; od[p + 2] = c0.b; od[p + 3] = d[p + 3];
        continue;
      }
      let t = variantClamp(l / 255, 0, 1);
      if(o.contrast !== 1) t = variantClamp((t - 0.5) * o.contrast + 0.5, 0, 1);
      if(o.gamma !== 1) t = Math.pow(t, o.gamma);
      if(o.invert) t = 1 - t;
      const c = variantSampleRamp(colors, t);
      od[p] = Math.round(c.r); od[p + 1] = Math.round(c.g); od[p + 2] = Math.round(c.b); od[p + 3] = d[p + 3];
    }
  }
  return od;
}
async function variantRender(asset, ramp, opts, state, maskOverride){
  const st = state || { images:new Map() };
  const im = await variantLoadImage(st, asset);
  const w = im.naturalWidth, h = im.naturalHeight;
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', {willReadFrequently:true});
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(im, 0, 0);
  const src = ctx.getImageData(0, 0, w, h);
  const maskEntry = maskOverride !== undefined ? maskOverride : variantGetMask(asset && asset.id);
  const od = variantComputePixels(src.data, w, h, ramp.colors, opts, maskEntry);
  ctx.putImageData(new ImageData(od, w, h), 0, 0);
  return cv;
}
function variantDrawPreview(canvas, src, maskEntry){
  if(!canvas || !src) return;
  const g = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  g.clearRect(0, 0, w, h);
  for(let y = 0; y < h; y += 8) for(let x = 0; x < w; x += 8){
    g.fillStyle = ((x / 8 | 0) + (y / 8 | 0)) % 2 ? '#2d2d2d' : '#232323';
    g.fillRect(x, y, 8, 8);
  }
  const iw = src.naturalWidth || src.width, ih = src.naturalHeight || src.height;
  const s = Math.min((w - 4) / iw, (h - 4) / ih);
  const ox = (w - iw * s) / 2, oy = (h - ih * s) / 2;
  g.imageSmoothingEnabled = false;
  g.drawImage(src, ox, oy, iw * s, ih * s);
  if(maskEntry && (maskEntry.bits || maskEntry.mask || (maskEntry.exemptColors && maskEntry.exemptColors.length))){
    try{
      const tmp = document.createElement('canvas');
      tmp.width = iw; tmp.height = ih;
      const tg = tmp.getContext('2d', {willReadFrequently:true});
      tg.imageSmoothingEnabled = false;
      tg.drawImage(src, 0, 0, iw, ih);
      const flags = variantBuildProtectedFlags(tg.getImageData(0, 0, iw, ih).data, iw, ih, maskEntry);
      const ov = document.createElement('canvas');
      ov.width = iw; ov.height = ih;
      const og = ov.getContext('2d');
      const img = og.createImageData(iw, ih);
      let any = false;
      for(let i = 0; i < flags.length; i++){
        if(!flags[i]) continue;
        any = true;
        const p = i * 4;
        img.data[p] = 255; img.data[p + 1] = 86; img.data[p + 2] = 64; img.data[p + 3] = 126;
      }
      if(any){
        og.putImageData(img, 0, 0);
        g.drawImage(ov, ox, oy, iw * s, ih * s);
      }
    }catch(_){}
  }
}
function variantThumb(cv){
  const t = document.createElement('canvas'); t.width = t.height = 16;
  const g = t.getContext('2d'); g.imageSmoothingEnabled = false;
  g.drawImage(cv, 0, 0, 16, 16);
  return t.toDataURL('image/png');
}
function variantFullData(cv){
  const cap = 2048;
  const s = Math.min(1, cap / Math.max(cv.width, cv.height));
  if(s >= 1) return cv.toDataURL('image/png');
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(cv.width*s));
  c.height = Math.max(1, Math.round(cv.height*s));
  c.getContext('2d').drawImage(cv,0,0,c.width,c.height);
  return c.toDataURL('image/png');
}

/* ---------------- 页面 ---------------- */
function openVariantLab(cardId){
  if(typeof PWExtensions !== 'undefined' && !PWExtensions.isEnabled('variant-lab')){
    toast('「变种工坊」已在设置里关闭');
    return;
  }
  let assetId = null;
  if(cardId && typeof recolorCardAssets === 'function'){
    const hit = findCardAnywhere(cardId);
    if(hit && hit.card){
      const assets = recolorCardAssets(hit.card, hit.ws);
      if(assets.length) assetId = assets[0].id;
    }
  }
  const exist = S.tabs.find(t => t.kind === 'variant');
  if(exist){
    if(assetId && exist._variant && !exist._variant.sources.has(assetId)){
      exist._variant.sources.add(assetId);
      if(exist._pane && exist._variant.assets.some(a => a.id === assetId)){
        variantRenderSources(exist, exist._pane);
        variantScheduleMatrix(exist, exist._pane);
      }
    }
    activateTab(exist.id);
    return;
  }
  newTab('variant', '变种工坊', assetId ? { assetId } : null);
}
function variantPageHTML(){
  return `
  <div class="variant-page">
    <div class="content-head rec-head var-head">
      <div class="crumbs"><b>变种工坊</b><span>母版明度 → 材质色阶 · 批量产出</span></div>
      <div class="tools">
        <button class="btn sm" id="varRefresh">刷新仓库</button>
        <button class="btn sm" id="varExport">导出 ZIP</button>
        <button class="btn pri" id="varSave">保存到仓库</button>
      </div>
    </div>
    <div class="scroll var-scroll">
      <div class="var-layout">
        <aside class="var-side var-left">
          <section class="var-block var-sources-block">
            <div class="var-block-head"><h3>母版纹理 <span id="varSrcCount">0</span></h3><button class="var-mini" id="varSrcClear">清空</button></div>
            <div class="var-src-search"><input id="varSearch" placeholder="搜索纹理 / 工作区…" autocomplete="off"><button class="var-mini" id="varSrcAll">全选</button></div>
            <div class="var-sources" id="varSources"></div>
          </section>
          <section class="var-block var-ramps-block">
            <div class="var-block-head"><h3>材质色阶 <span id="varRampCount">0</span></h3></div>
            <div class="var-ramps" id="varRamps"></div>
          </section>
        </aside>

        <section class="var-center">
          <div class="var-center-head">
            <div><h3>变种矩阵</h3><span id="varMatrixHint">勾选母版和色阶后自动生成</span></div>
            <div class="var-legend"><i class="ok"></i>导出 <i class="off"></i>跳过</div>
          </div>
          <div class="var-matrix" id="varMatrix"></div>
          <div class="var-progress" id="varProgress"></div>
        </section>

        <aside class="var-side var-right">
          <section class="var-block">
            <div class="var-block-head"><h3>编辑色阶</h3><span id="varActiveRampName">铁</span></div>
            <div class="var-ramp-editor" id="varRampEditor"></div>
          </section>
          <section class="var-block">
            <div class="var-block-head"><h3>当前对比与保护区</h3><button type="button" class="var-mini var-mask-trigger" id="varMaskEdit" title="编辑当前母版的固定保护选区与豁免颜色">编辑保护区…</button></div>
            <div class="var-compare">
              <figure><figcaption>原图 <em id="varMaskTag" class="var-mask-badge" hidden>已保护</em></figcaption><canvas id="varCmpBefore" width="128" height="128" title="双击打开保护选区编辑器"></canvas></figure>
              <figure><figcaption>变种</figcaption><canvas id="varCmpAfter" width="128" height="128"></canvas></figure>
            </div>
            <div class="var-compare-label" id="varCmpLabel">—</div>
            <div class="var-mask-bar">
              <span class="var-mask-stat" id="varMaskStat">未设置保护区（整图参与换色）</span>
              <div class="var-mask-quick">
                <button type="button" class="var-mini" data-var-quick-preset="sword_handle" title="一键保护左下对角剑柄">剑柄</button>
                <button type="button" class="var-mini" data-var-quick-preset="tool_handle" title="一键保护斜向工具木柄">工具柄</button>
                <button type="button" class="var-mini" id="varMaskClearQuick" title="清除当前母版的保护蒙版与豁免色">清空</button>
              </div>
            </div>
          </section>
          <section class="var-block">
            <div class="var-block-head"><h3>处理选项</h3></div>
            <label class="var-check"><input type="checkbox" id="varAutoStretch"> 自动拉伸明度区间</label>
            <label class="var-check"><input type="checkbox" id="varProtectEdge"> 描边保护</label>
            <label class="var-check"><input type="checkbox" id="varPreserveBlack"> 保留纯黑描边</label>
            <label class="var-check"><input type="checkbox" id="varInvert"> 反转明暗</label>
            <div class="var-range"><label>对比</label><input type="range" id="varContrast" min="0.5" max="2" step="0.05" value="1"><output id="varContrastV">1.00</output></div>
            <div class="var-range"><label>Gamma</label><input type="range" id="varGamma" min="0.5" max="2" step="0.05" value="1"><output id="varGammaV">1.00</output></div>
          </section>
          <section class="var-block">
            <div class="var-block-head"><h3>命名与输出</h3></div>
            <label class="var-field">命名模板<input id="varPattern" value="{name}_{ramp}" spellcheck="false"></label>
            <label class="var-field">输出方式<select id="varOutput"><option value="flat">平铺 ZIP</option><option value="folders">按色阶分文件夹</option></select></label>
            <p class="var-hint">占位符：<code>{name}</code> 母版名 · <code>{ramp}</code> 色阶 ID · <code>{rampName}</code> 色阶名</p>
          </section>
        </aside>
      </div>
    </div>
    <div class="var-empty" id="varEmpty" hidden>
      <div class="var-empty-ico">${iconSVG('shape', 40)}</div>
      <b>还没有可处理的纹理</b>
      <p>先在内容库里新建或导入纹理，再回来刷新。</p>
      <button class="btn pri" id="varEmptyGo">去内容库</button>
    </div>
    <div class="var-mask-modal" id="varMaskModal" hidden role="dialog" aria-modal="true" aria-label="保护选区编辑器">
      <div class="var-mask-dlg">
        <div class="var-mask-head">
          <div>
            <b id="varMaskTitle">固定区域保护编辑器</b>
            <span id="varMaskSub">红色区域保留原图颜色不参与变种换色，且不影响金属主体的明度拉伸</span>
          </div>
          <button type="button" class="var-mini" id="varMaskClose" title="关闭 (Esc)">✕</button>
        </div>
        <div class="var-mask-body">
          <div class="var-mask-stage-col">
            <div class="var-mask-toolbar">
              <div class="var-mask-seg" id="varMaskTools" role="group" aria-label="蒙版工具">
                <button type="button" class="on" data-mask-tool="brush" title="画笔：左键涂抹保护，右键擦除保护">画笔</button>
                <button type="button" data-mask-tool="eraser" title="橡皮：擦除保护区">橡皮</button>
                <button type="button" data-mask-tool="rect" title="矩形：左键拖框保护，右键拖框取消保护">矩形</button>
                <button type="button" data-mask-tool="wand" title="魔棒：点击按容差保护连通同色区域（右键取消）">魔棒</button>
                <button type="button" data-mask-tool="exempt" title="吸管豁免：点击原图像素，将该颜色加入豁免列表">吸管豁免</button>
              </div>
              <label class="var-mask-inline" id="varMaskBrushRow">笔刷
                <select id="varMaskBrushSize"><option value="1">1px</option><option value="2">2px</option><option value="3">3px</option><option value="4">4px</option></select>
              </label>
              <label class="var-mask-inline">容差<input type="range" id="varMaskTol" min="0" max="80" step="1" value="18"><output id="varMaskTolV">18</output></label>
            </div>
            <div class="var-mask-canvases">
              <figure>
                <figcaption>编辑保护区（左键保护 · 右键擦除）</figcaption>
                <div class="var-mask-board"><canvas id="varMaskCanvas" width="288" height="288"></canvas></div>
              </figure>
              <figure>
                <figcaption>实时变种预览（<span id="varMaskRampLabel">—</span>）</figcaption>
                <div class="var-mask-board"><canvas id="varMaskPreview" width="288" height="288"></canvas></div>
              </figure>
            </div>
            <div class="var-mask-actions-row">
              <button type="button" class="var-mini" id="varMaskUndo" disabled>撤销</button>
              <button type="button" class="var-mini" id="varMaskInvert">反选保护区</button>
              <button type="button" class="var-mini" id="varMaskClear">清空蒙版与豁免</button>
              <button type="button" class="var-mini" id="varMaskCopyAll" title="将当前保护蒙版与豁免色复制到所有已勾选母版（不同尺寸自动适配）">复制到全部已选母版</button>
              <span class="var-mask-count" id="varMaskDlgStat">0 px</span>
            </div>
          </div>
          <aside class="var-mask-side">
            <div class="var-mask-sec">
              <h4>快捷保护模板</h4>
              <div class="var-mask-presets" id="varMaskPresets">
                ${VARIANT_MASK_PRESETS.map(p => `<button type="button" class="var-mini" data-mask-preset="${esc(p.id)}" title="${esc(p.hint)}">${esc(p.name)}</button>`).join('')}
              </div>
              <p class="var-hint">套用模板后可用画笔 / 橡皮 / 魔棒微调；也可先用魔棒选主体再点「反选保护区」。</p>
            </div>
            <div class="var-mask-sec">
              <h4>同色豁免列表</h4>
              <div class="var-exempt-list" id="varExemptList"></div>
              <p class="var-hint">选「吸管豁免」点击左图任意像素，或点下方常用色，容差内所有同色像素自动免于换色。</p>
            </div>
          </aside>
        </div>
        <div class="var-mask-foot">
          <span class="var-hint">修改会自动保存到当前母版，并同步到变种矩阵、仓库保存与 ZIP 导出。</span>
          <button type="button" class="btn pri sm" id="varMaskDone">完成</button>
        </div>
      </div>
    </div>
  </div>`;
}

function variantState(t){
  if(t._variant) return t._variant;
  const opts = variantOptions();
  const ramps = variantRamps();
  const st = {
    assets: [], sources:new Set(), rampOn:new Set(['iron','copper','gold','amethyst']),
    activeRamp: ramps[0] ? ramps[0].id : null, activeAsset:null,
    cellOn:new Map(), opts, images:new Map(), token:0, timer:null, busy:false
  };
  t._variant = st;
  return st;
}
function variantSelectedAssets(t){
  const st = variantState(t);
  return st.assets.filter(a => st.sources.has(a.id));
}
function variantSelectedRamps(t){
  const st = variantState(t);
  return variantRamps().filter(r => st.rampOn.has(r.id));
}
function variantRefreshAssets(t, pane, keep){
  const st = variantState(t);
  const all = variantAssetsAll();
  st.assets = all;
  const present = new Set(all.map(a => a.id));
  [...st.sources].forEach(id => { if(!present.has(id)) st.sources.delete(id); });
  const empty = pane.querySelector('#varEmpty');
  if(empty) empty.hidden = all.length > 0;
  if(!st.sources.size && t.payload && t.payload.assetId){
    const a = all.find(x => x.id === t.payload.assetId);
    if(a) st.sources.add(a.id);
  }
  if(!st.sources.size){
    const current = all.filter(a => a.wsId === S.wsId).slice(0, 6);
    (current.length ? current : all.slice(0, 6)).forEach(a => st.sources.add(a.id));
  }
  if(st.activeAsset && !all.some(a => a.id === st.activeAsset)) st.activeAsset = null;
  if(!st.activeAsset){
    const first = variantSelectedAssets(t)[0] || all[0];
    st.activeAsset = first ? first.id : null;
  }
  variantRenderSources(t, pane);
  variantRenderRamps(t, pane);
  variantRenderEditor(t, pane);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
}

function variantRenderSources(t, pane){
  const st = variantState(t);
  const box = pane.querySelector('#varSources');
  if(!box) return;
  const q = String((pane.querySelector('#varSearch')?.value) || '').trim().toLowerCase();
  const list = st.assets.filter(a => !q || (a.cardName + ' ' + a.wsName + ' ' + a.label).toLowerCase().includes(q));
  const count = pane.querySelector('#varSrcCount');
  if(count) count.textContent = st.sources.size + '/' + st.assets.length;
  if(!list.length){
    box.innerHTML = '<div class="var-empty-small">没有匹配的纹理</div>';
    return;
  }
  box.innerHTML = list.slice(0, 400).map(a => {
    const on = st.sources.has(a.id);
    const masked = variantHasMask(a.id);
    return `<label class="var-src${on ? ' on' : ''}${st.activeAsset === a.id ? ' active' : ''}" title="${esc(a.cardName + ' · ' + (a.label || a.slot))}">
      <input type="checkbox" data-var-src="${esc(a.id)}"${on ? ' checked' : ''}>
      <span class="var-src-thumb"><img src="${a.data}" alt="" loading="lazy"></span>
      <span class="var-src-info"><b>${esc(a.cardName)}${masked ? '<i class="var-src-mask-dot" title="已设置固定保护区">保护</i>' : ''}</b><span>${esc(a.label || a.slot)} · ${esc(a.wsName || '')}</span></span>
    </label>`;
  }).join('') + (list.length > 400 ? '<div class="var-empty-small">只显示前 400 张，请用搜索缩小范围</div>' : '');
}

function variantRenderRamps(t, pane){
  const st = variantState(t);
  const box = pane.querySelector('#varRamps');
  if(!box) return;
  const ramps = variantRamps();
  const count = pane.querySelector('#varRampCount');
  if(count) count.textContent = st.rampOn.size + '/' + ramps.length;
  box.innerHTML = ramps.map(r => {
    const on = st.rampOn.has(r.id);
    const active = st.activeRamp === r.id;
    return `<div class="var-ramp${active ? ' active' : ''}">
      <input type="checkbox" data-var-ramp-toggle="${esc(r.id)}"${on ? ' checked' : ''} title="是否加入矩阵">
      <button type="button" class="var-ramp-main" data-var-ramp-edit="${esc(r.id)}">
        <span class="var-ramp-swatches">${r.colors.map(c => `<i style="background:${esc(c)}"></i>`).join('')}</span>
        <b>${esc(r.name)}</b>
        <span class="var-ramp-id">${esc(r.id)}</span>
      </button>
      ${r.builtin ? '' : `<button type="button" class="var-ramp-del" data-var-ramp-del="${esc(r.id)}" title="删除自定义色阶">×</button>`}
    </div>`;
  }).join('');
}
function variantRenderEditor(t, pane){
  const st = variantState(t);
  const box = pane.querySelector('#varRampEditor');
  if(!box) return;
  if(window.PWColorPicker) PWColorPicker.close();
  const ramp = variantRamp(st.activeRamp);
  if(!ramp){ box.innerHTML = ''; return; }
  const nameEl = pane.querySelector('#varActiveRampName');
  if(nameEl) nameEl.textContent = ramp.name;
  const labels = variantStopLabels(ramp.colors.length);
  box.innerHTML = `
    <div class="var-ramp-name-row">
      <input id="varRampName" value="${esc(ramp.name)}" maxlength="18" spellcheck="false"${ramp.builtin ? ' title="内置色阶不能直接改名；输入新名字后点「存为新色阶」"' : ''}>
      <button class="var-mini" id="varRampSave">存为新色阶</button>
    </div>
    <div class="var-stop-hint">从暗到亮 ${ramp.colors.length} 个色标 · 点击色块调整</div>
    <div class="var-stops">
      ${ramp.colors.map((c,i) => `<div class="var-stop">
        <button type="button" class="var-stop-swatch" data-var-stop-pick="${i}" style="background:${esc(c)}" title="${esc(c.toUpperCase())} · ${esc(labels[i])}"></button>
        <span class="var-stop-label">${esc(labels[i])}</span>
        <input class="var-stop-hex" data-var-stop-hex="${i}" value="${esc(c.toUpperCase())}" maxlength="7" spellcheck="false" aria-label="${esc(labels[i])}色值">
        ${ramp.colors.length > VARIANT_MIN_STOPS ? `<button type="button" class="var-stop-del" data-var-stop-del="${i}" title="删除这个色标">×</button>` : ''}
      </div>`).join('')}
    </div>
    <button type="button" class="var-stop-add" id="varStopAdd"${ramp.colors.length >= VARIANT_MAX_STOPS ? ' disabled' : ''}>＋ 添加色标</button>
    <div class="var-ramp-preview" id="varRampPreview" style="background:linear-gradient(90deg,${ramp.colors.map(esc).join(',')})"></div>
    <div class="var-ramp-actions">
      ${ramp.builtin ? '<button class="var-mini" id="varRampReset">恢复预设</button>' : '<button class="var-mini" id="varRampDelete">删除此色阶</button>'}
      <span>${ramp.builtin ? '内置色阶 · 可改色 / 加色标 / 存为新色阶' : '自定义色阶 · 可增删色标'}</span>
    </div>`;

  box.querySelectorAll('[data-var-stop-pick]').forEach(btn => {
    btn.addEventListener('click', () => {
      const r = variantRamp(st.activeRamp);
      if(!r) return;
      const idx = +btn.dataset.varStopPick;
      if(!r.colors[idx]) return;
      if(!window.PWColorPicker) return;
      PWColorPicker.open(btn, {
        title: `${r.name} · ${variantStopLabels(r.colors.length)[idx] || ('色 ' + (idx + 1))}`,
        color: r.colors[idx],
        swatches: r.colors,
        onInput(hex){ variantSetStopColor(t, pane, idx, hex); },
        onClose(){
          const now = variantRamp(st.activeRamp);
          if(now) variantPersistRamp(now);
        }
      });
    });
  });
  box.querySelectorAll('[data-var-stop-hex]').forEach(inp => {
    inp.addEventListener('change', () => {
      const idx = +inp.dataset.varStopHex;
      const hex = variantNormalizeHex(inp.value);
      const r = variantRamp(st.activeRamp);
      if(!hex){
        if(r && r.colors[idx]) inp.value = r.colors[idx].toUpperCase();
        return;
      }
      variantSetStopColor(t, pane, idx, hex, true);
      if(r) variantPersistRamp(variantRamp(st.activeRamp));
    });
  });
  box.querySelectorAll('[data-var-stop-del]').forEach(btn => {
    btn.addEventListener('click', () => variantRemoveStop(t, pane, +btn.dataset.varStopDel));
  });
  const add = box.querySelector('#varStopAdd');
  if(add) add.onclick = () => variantAddStop(t, pane);
  const nameInp = box.querySelector('#varRampName');
  if(nameInp) nameInp.addEventListener('input', () => {
    const r = variantRamp(st.activeRamp);
    if(!r || r.builtin) return;
    r.name = nameInp.value.trim() || '自定义色阶';
    const saved = VARIANT_CUSTOMS.find(x => x.id === r.id);
    if(saved) saved.name = r.name;
    try{ localStorage.setItem(VARIANT_LS_CUSTOMS, JSON.stringify(VARIANT_CUSTOMS)); }catch(_){}
    variantRenderRamps(t, pane);
    const activeName = pane.querySelector('#varActiveRampName');
    if(activeName) activeName.textContent = r.name;
  });
  const save = box.querySelector('#varRampSave');
  if(save) save.onclick = () => variantSaveCustomRamp(t, pane);
  const reset = box.querySelector('#varRampReset');
  if(reset) reset.onclick = () => {
    const r = variantRamp(st.activeRamp);
    if(!r || !r.builtin) return;
    if(VARIANT_OVERRIDES[r.id]){
      delete VARIANT_OVERRIDES[r.id];
      variantSaveOverrides(VARIANT_OVERRIDES);
      variantRenderRamps(t, pane);
      variantRenderEditor(t, pane);
      variantUpdateCompare(t, pane);
      variantScheduleMatrix(t, pane);
      toast('已恢复「' + r.name + '」预设');
    }
  };
  const del = box.querySelector('#varRampDelete');
  if(del) del.onclick = () => {
    const r = variantRamp(st.activeRamp);
    if(!r || r.builtin) return;
    VARIANT_CUSTOMS = VARIANT_CUSTOMS.filter(x => x.id !== r.id);
    variantSaveCustoms(VARIANT_CUSTOMS);
    st.rampOn.delete(r.id);
    if(st.activeRamp === r.id) st.activeRamp = (variantRamps()[0] || {}).id || null;
    variantRenderRamps(t, pane);
    variantRenderEditor(t, pane);
    variantScheduleMatrix(t, pane);
    toast('已删除自定义色阶');
  };
}

function variantNormalizeHex(v){
  let h = String(v || '').trim().replace(/^#/, '');
  if(/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g, '$&$&');
  return /^[0-9a-f]{6}$/i.test(h) ? ('#' + h.toLowerCase()) : null;
}
function variantApplyRampColors(ramp){
  if(!ramp) return;
  const colors = ramp.colors.slice();
  if(ramp.builtin) VARIANT_OVERRIDES[ramp.id] = colors;
  else {
    const saved = VARIANT_CUSTOMS.find(x => x.id === ramp.id);
    if(saved) saved.colors = colors;
  }
}
let variantPersistTimer = null;
function variantPersistSoon(ramp){
  clearTimeout(variantPersistTimer);
  variantPersistTimer = setTimeout(() => {
    variantPersistTimer = null;
    variantPersistRamp(ramp);
  }, 260);
}
function variantPaintRampRow(pane, ramp){
  if(!pane || !ramp) return;
  const btn = pane.querySelector(`[data-var-ramp-edit="${cssEscape(ramp.id)}"]`);
  if(!btn) return;
  const cells = btn.querySelectorAll('.var-ramp-swatches i');
  cells.forEach((el, i) => { if(ramp.colors[i]) el.style.background = ramp.colors[i]; });
}
function variantSetStopColor(t, pane, idx, hex, immediate){
  const st = variantState(t);
  const ramp = variantRamp(st.activeRamp);
  if(!ramp || !variantValidHex(hex) || !ramp.colors[idx]) return;
  hex = hex.toLowerCase();
  ramp.colors[idx] = hex;
  variantApplyRampColors(ramp);
  const box = pane.querySelector('#varRampEditor');
  if(box){
    const sw = box.querySelector(`[data-var-stop-pick="${idx}"]`);
    if(sw){ sw.style.background = hex; sw.title = hex.toUpperCase(); }
    const hi = box.querySelector(`[data-var-stop-hex="${idx}"]`);
    if(hi && document.activeElement !== hi) hi.value = hex.toUpperCase();
    const prev = box.querySelector('#varRampPreview');
    if(prev) prev.style.background = 'linear-gradient(90deg,' + ramp.colors.join(',') + ')';
  }
  variantPaintRampRow(pane, ramp);
  if(immediate) variantPersistRamp(ramp);
  else variantPersistSoon(ramp);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
}
function variantAddStop(t, pane){
  const st = variantState(t);
  const ramp = variantRamp(st.activeRamp);
  if(!ramp || ramp.colors.length >= VARIANT_MAX_STOPS) return;
  let best = 0, bestD = -1;
  for(let i=0;i<ramp.colors.length-1;i++){
    const a = variantHexRgb(ramp.colors[i]), b = variantHexRgb(ramp.colors[i+1]);
    const d = Math.abs(variantLum(a.r,a.g,a.b) - variantLum(b.r,b.g,b.b));
    if(d > bestD){ bestD = d; best = i; }
  }
  const a = variantHexRgb(ramp.colors[best]), b = variantHexRgb(ramp.colors[best+1]);
  const mid = variantRgbHex((a.r+b.r)/2, (a.g+b.g)/2, (a.b+b.b)/2);
  ramp.colors.splice(best + 1, 0, mid);
  variantApplyRampColors(ramp);
  variantPersistRamp(ramp);
  variantRenderRamps(t, pane);
  variantRenderEditor(t, pane);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
  toast('已添加色标，可继续调色');
}
function variantRemoveStop(t, pane, idx){
  const st = variantState(t);
  const ramp = variantRamp(st.activeRamp);
  if(!ramp || ramp.colors.length <= VARIANT_MIN_STOPS) return;
  if(idx < 0 || idx >= ramp.colors.length) return;
  if(window.PWColorPicker) PWColorPicker.close();
  ramp.colors.splice(idx, 1);
  variantApplyRampColors(ramp);
  variantPersistRamp(ramp);
  variantRenderRamps(t, pane);
  variantRenderEditor(t, pane);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
  toast('已删除色标');
}
function variantPersistRamp(ramp){
  if(!ramp) return;
  clearTimeout(variantPersistTimer);
  variantPersistTimer = null;
  variantApplyRampColors(ramp);
  if(ramp.builtin){
    VARIANT_OVERRIDES[ramp.id] = ramp.colors.slice();
    variantSaveOverrides(VARIANT_OVERRIDES);
  }else{
    const saved = VARIANT_CUSTOMS.find(x => x.id === ramp.id);
    if(saved){
      saved.colors = ramp.colors.slice();
      saved.name = ramp.name;
      variantSaveCustoms(VARIANT_CUSTOMS);
    }
  }
}
function variantSaveCustomRamp(t, pane){
  const st = variantState(t);
  const r = variantRamp(st.activeRamp);
  if(!r) return;
  const nameEl = pane.querySelector('#varRampName');
  let name = (nameEl && nameEl.value.trim()) || (r.name + ' 副本');
  if(r.builtin && name === r.name) name = r.name + ' 副本';
  const id = 'custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2,5);
  VARIANT_CUSTOMS.push({ id, name, colors:r.colors.slice(), custom:true });
  variantSaveCustoms(VARIANT_CUSTOMS);
  st.activeRamp = id;
  st.rampOn.add(id);
  variantRenderRamps(t, pane);
  variantRenderEditor(t, pane);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
  toast('已新增色阶「' + name + '」，可继续增删色标');
}

function variantUpdateCompare(t, pane){
  const st = variantState(t);
  const asset = st.assets.find(a => a.id === st.activeAsset) || variantSelectedAssets(t)[0];
  const ramp = variantRamp(st.activeRamp);
  const before = pane.querySelector('#varCmpBefore');
  const after = pane.querySelector('#varCmpAfter');
  const label = pane.querySelector('#varCmpLabel');
  const stat = pane.querySelector('#varMaskStat');
  const tag = pane.querySelector('#varMaskTag');
  const clrBtn = pane.querySelector('#varMaskClearQuick');
  const editBtn = pane.querySelector('#varMaskEdit');
  if(!asset || !ramp || !before || !after){
    if(stat) stat.textContent = '请先选择母版纹理';
    if(tag) tag.hidden = true;
    if(clrBtn) clrBtn.disabled = true;
    if(editBtn) editBtn.disabled = true;
    return;
  }
  const maskEntry = variantGetMask(asset.id);
  const summary = variantMaskSummary(maskEntry);
  if(stat) stat.textContent = summary ? ('已保护：' + summary) : '未设置保护区（整图参与换色）';
  if(tag) tag.hidden = !summary;
  if(clrBtn) clrBtn.disabled = !summary;
  if(editBtn) editBtn.disabled = false;
  const token = (st.cmpToken = (st.cmpToken || 0) + 1);
  if(label) label.textContent = asset.cardName + ' · ' + ramp.name;
  variantLoadImage(st, asset).then(im => {
    if(token !== st.cmpToken) return;
    variantDrawPreview(before, im, maskEntry);
  }).catch(() => {});
  variantRender(asset, ramp, st.opts, st, maskEntry).then(cv => {
    if(token !== st.cmpToken) return;
    variantDrawPreview(after, cv);
  }).catch(() => {});
}

function variantScheduleMatrix(t, pane){
  const st = variantState(t);
  clearTimeout(st.timer);
  st.timer = setTimeout(() => variantRenderMatrix(t, pane), 220);
}
async function variantRenderMatrix(t, pane){
  const st = variantState(t);
  const token = ++st.token;
  const assets = variantSelectedAssets(t);
  const ramps = variantSelectedRamps(t);
  const box = pane.querySelector('#varMatrix');
  const progress = pane.querySelector('#varProgress');
  const hint = pane.querySelector('#varMatrixHint');
  if(!box) return;
  if(!assets.length || !ramps.length){
    box.innerHTML = '<div class="var-empty-small">在左侧至少勾选一张母版和一个材质色阶</div>';
    if(progress) progress.textContent = '';
    if(hint) hint.textContent = '选择母版和色阶后自动生成';
    return;
  }
  if(hint) hint.textContent = assets.length + ' 张母版 × ' + ramps.length + ' 个色阶';
  box.innerHTML = assets.map(a => {
    const masked = variantHasMask(a.id);
    return `
    <div class="var-row" data-var-row="${esc(a.id)}">
      <div class="var-row-head-wrap">
        <button type="button" class="var-row-head" data-var-active-asset="${esc(a.id)}" title="点击切换对比预览">
          <span class="var-row-thumb"><img src="${a.data}" alt="" loading="lazy"></span>
          <span><b>${esc(a.cardName)}</b><span>${esc(a.label || a.slot)}</span></span>
        </button>
        <button type="button" class="var-row-mask-btn${masked ? ' on' : ''}" data-var-open-mask="${esc(a.id)}" title="${masked ? '已设置保护区 · 点击编辑' : '设置固定区域保护选区'}">${masked ? '保护中' : '保护区'}</button>
      </div>
      <div class="var-cells">
        ${ramps.map(r => {
          const key = a.id + '::' + r.id;
          const on = st.cellOn.get(key) !== false;
          return `<button type="button" class="var-cell${on ? '' : ' off'}" data-var-cell="${esc(key)}" title="${esc(r.name)}">
            <canvas width="72" height="72" data-var-canvas="${esc(key)}"></canvas>
            <span>${esc(r.name)}</span>
          </button>`;
        }).join('')}
      </div>
    </div>`;
  }).join('');
  if(progress) progress.textContent = '正在生成 0 / ' + (assets.length * ramps.length);
  let done = 0;
  for(const a of assets){
    for(const r of ramps){
      if(token !== st.token) return;
      try{
        const cv = await variantRender(a, r, st.opts, st);
        const cvEl = box.querySelector('[data-var-canvas="' + cssEscape(a.id + '::' + r.id) + '"]');
        if(cvEl) variantDrawPreview(cvEl, cv);
      }catch(_){}
      done++;
      if(done % 3 === 0 && progress) progress.textContent = '正在生成 ' + done + ' / ' + (assets.length * ramps.length);
      if(done % 2 === 0) await new Promise(r => requestAnimationFrame(r));
    }
  }
  if(token === st.token && progress) progress.textContent = '已生成 ' + done + ' 个变种';
}
function cssEscape(s){ return String(s).replace(/["\\]/g, '\\$&'); }

/* ---------------- 导出 / 保存 ---------------- */
function variantCellItems(t){
  const st = variantState(t);
  const assets = variantSelectedAssets(t);
  const ramps = variantSelectedRamps(t);
  const out = [];
  assets.forEach(a => ramps.forEach(r => {
    if(st.cellOn.get(a.id + '::' + r.id) !== false) out.push({ asset:a, ramp:r });
  }));
  return out;
}
function variantFileName(asset, ramp, pattern){
  let name = String(pattern || '{name}_{ramp}')
    .replace(/\{name\}/g, variantAssetBase(asset))
    .replace(/\{rampName\}/g, PWArchive.slug(ramp.name, ramp.id))
    .replace(/\{ramp\}/g, ramp.id);
  name = PWArchive.safeName(name, 'variant').replace(/\s+/g, '_').replace(/\.png$/i, '');
  return name + '.png';
}
async function variantExport(t, pane){
  const st = variantState(t);
  if(st.busy) return;
  const items = variantCellItems(t);
  if(!items.length){ toast('矩阵里还没有要导出的变种'); return; }
  st.busy = true;
  const btn = pane.querySelector('#varExport');
  const saveBtn = pane.querySelector('#varSave');
  const progress = pane.querySelector('#varProgress');
  if(btn){ btn.disabled = true; btn.textContent = '打包中…'; }
  if(saveBtn) saveBtn.disabled = true;
  try{
    const files = [];
    const used = new Set();
    const manifest = [];
    let i = 0;
    for(const item of items){
      const cv = await variantRender(item.asset, item.ramp, st.opts, st);
      const raw = variantFileName(item.asset, item.ramp, st.opts.pattern);
      let name = raw;
      let n = 2;
      while(used.has(name.toLowerCase())){
        name = raw.replace(/\.png$/i, '_' + n + '.png');
        n++;
      }
      used.add(name.toLowerCase());
      const path = st.opts.output === 'folders' ? 'variants/' + item.ramp.id + '/' + name : name;
      const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
      if(blob) files.push({ name:path, data:new Uint8Array(await blob.arrayBuffer()) });
      const maskEntry = variantGetMask(item.asset.id);
      manifest.push({
        source:item.asset.cardName, slot:item.asset.slot, sourceWorkspace:item.asset.wsName,
        ramp:item.ramp.id, rampName:item.ramp.name, colors:item.ramp.colors.slice(),
        protectedPixels:variantMaskPixelCount(maskEntry),
        exemptColors:maskEntry ? maskEntry.exemptColors.slice() : [],
        file:path
      });
      i++;
      if(progress) progress.textContent = '正在打包 ' + i + ' / ' + items.length;
      if(i % 3 === 0) await new Promise(r => requestAnimationFrame(r));
    }
    files.push({ name:'variants.json', data:JSON.stringify({
      v:1, generatedAt:new Date().toISOString(), pattern:st.opts.pattern,
      options:st.opts, items:manifest
    }, null, 2) });
    const zip = PWArchive.create(files);
    PWArchive.download(zip, '变种纹理-' + new Date().toISOString().slice(0,10) + '.zip');
    toast('已导出 ' + items.length + ' 张变种 + variants.json');
    if(progress) progress.textContent = '已导出 ' + items.length + ' 张变种';
  }catch(err){
    console.error(err);
    toast('导出失败：' + (err.message || err));
  }finally{
    st.busy = false;
    if(btn){ btn.disabled = false; btn.textContent = '导出 ZIP'; }
    if(saveBtn) saveBtn.disabled = false;
  }
}
async function variantSaveToLibrary(t, pane){
  const st = variantState(t);
  if(st.busy) return;
  if(!currentWS()){ toast('先选一个工作区'); return; }
  const items = variantCellItems(t);
  if(!items.length){ toast('矩阵里还没有要保存的变种'); return; }
  st.busy = true;
  const btn = pane.querySelector('#varSave');
  const exp = pane.querySelector('#varExport');
  const progress = pane.querySelector('#varProgress');
  if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
  if(exp) exp.disabled = true;
  try{
    const ws = currentWS();
    let cat = ws.cats.find(c => c.name === '变种生成');
    if(!cat){ cat = { id:uidWs(), name:'变种生成', open:true, cards:[] }; ws.cats.unshift(cat); }
    let i = 0;
    for(const item of items){
      const cv = await variantRender(item.asset, item.ramp, st.opts, st);
      const name = variantFileName(item.asset, item.ramp, st.opts.pattern).replace(/\.png$/i, '');
      const full = variantFullData(cv);
      const thumb = variantThumb(cv);
      const maskEntry = variantGetMask(item.asset.id);
      cat.cards.unshift({
        id:'v' + Date.now().toString(36) + Math.random().toString(36).slice(2,5),
        name,
        meta:cv.width + '×' + cv.height + ' · ' + item.ramp.name + ' · 变种',
        badge:'变种',
        type:'item',
        thumb, full,
        variant:{
          source:item.asset.cardId, slot:item.asset.slot, ramp:item.ramp.id, colors:item.ramp.colors.slice(),
          protectedPixels:variantMaskPixelCount(maskEntry),
          exemptColors:maskEntry ? maskEntry.exemptColors.slice() : []
        }
      });
      i++;
      if(progress) progress.textContent = '正在保存 ' + i + ' / ' + items.length;
      if(i % 3 === 0) await new Promise(r => requestAnimationFrame(r));
    }
    saveData(); renderWorkspaces();
    if($('#catList')) refreshList();
    renderStatus();
    toast('已保存 ' + items.length + ' 个变种到「变种生成」');
    if(progress) progress.textContent = '已保存 ' + items.length + ' 个变种到仓库';
  }catch(err){
    console.error(err);
    toast('保存失败：' + (err.message || err));
  }finally{
    st.busy = false;
    if(btn){ btn.disabled = false; btn.textContent = '保存到仓库'; }
    if(exp) exp.disabled = false;
  }
}

/* ---------------- 保护选区编辑器 ---------------- */
function variantLinePoints(x0, y0, x1, y1, cb){
  let dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx - dy;
  for(;;){
    cb(x0, y0);
    if(x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if(e2 > -dy){ err -= dy; x0 += sx; }
    if(e2 < dx){ err += dx; y0 += sy; }
  }
}
function variantMaskState(t){
  const st = variantState(t);
  if(!st.maskEd){
    st.maskEd = {
      open:false, asset:null, im:null, srcData:null, w:16, h:16,
      mask:null, exemptColors:[], colorTol:18,
      tool:'brush', brush:1, dragging:false, dragVal:1, lastPt:null, rectDrag:null,
      undo:[]
    };
  }
  return st.maskEd;
}
function variantMaskEntryFromEditor(ed){
  if(!ed || !ed.mask) return null;
  return variantCleanMaskEntry({
    w:ed.w, h:ed.h,
    bits:variantEncodeMask(ed.mask),
    exemptColors:ed.exemptColors.slice(),
    colorTol:ed.colorTol
  });
}
function variantMaskPushUndo(ed, pane){
  ed.undo.push({
    mask:new Uint8Array(ed.mask),
    exemptColors:ed.exemptColors.slice(),
    colorTol:ed.colorTol
  });
  if(ed.undo.length > 20) ed.undo.shift();
  const btn = pane.querySelector('#varMaskUndo');
  if(btn) btn.disabled = !ed.undo.length;
}
function variantMaskCommit(t, pane, redrawList){
  const ed = variantMaskState(t);
  if(!ed.asset) return;
  const entry = variantMaskEntryFromEditor(ed);
  variantSetMask(ed.asset.id, entry);
  variantMaskDraw(t, pane);
  variantUpdateCompare(t, pane);
  variantScheduleMatrix(t, pane);
  if(redrawList) variantRenderSources(t, pane);
}
function variantMaskRenderExempt(t, pane){
  const ed = variantMaskState(t);
  const box = pane.querySelector('#varExemptList');
  if(!box) return;
  if(!ed.exemptColors.length){
    box.innerHTML = '<div class="var-exempt-empty">暂无豁免色 · 用「吸管豁免」点选左图颜色</div>';
    return;
  }
  box.innerHTML = ed.exemptColors.map((hex, i) => `
    <span class="var-exempt-chip">
      <i style="background:${esc(hex)}"></i>
      <code>${esc(hex.toUpperCase())}</code>
      <button type="button" data-exempt-del="${i}" title="移除该豁免色">×</button>
    </span>`).join('');
}
function variantMaskCanvasGeom(cv, w, h){
  const cw = cv.width, ch = cv.height;
  const s = Math.min((cw - 8) / w, (ch - 8) / h);
  const ox = (cw - w * s) / 2, oy = (ch - h * s) / 2;
  return { s, ox, oy };
}
function variantMaskDraw(t, pane){
  const st = variantState(t);
  const ed = variantMaskState(t);
  if(!ed.open || !ed.im || !ed.srcData) return;
  const cv = pane.querySelector('#varMaskCanvas');
  const pv = pane.querySelector('#varMaskPreview');
  if(!cv || !pv) return;
  const { w, h } = ed;
  const g = cv.getContext('2d');
  const cw = cv.width, ch = cv.height;
  g.clearRect(0, 0, cw, ch);
  for(let y = 0; y < ch; y += 8) for(let x = 0; x < cw; x += 8){
    g.fillStyle = ((x / 8 | 0) + (y / 8 | 0)) % 2 ? '#2d2d2d' : '#232323';
    g.fillRect(x, y, 8, 8);
  }
  const { s, ox, oy } = variantMaskCanvasGeom(cv, w, h);
  g.imageSmoothingEnabled = false;
  g.drawImage(ed.im, ox, oy, w * s, h * s);

  const liveEntry = { w, h, mask:ed.mask, exemptColors:ed.exemptColors, colorTol:ed.colorTol };
  const flags = variantBuildProtectedFlags(ed.srcData, w, h, liveEntry);
  let protectedCount = 0;
  let totalOpaque = 0;
  const ov = document.createElement('canvas');
  ov.width = w; ov.height = h;
  const og = ov.getContext('2d');
  const ovImg = og.createImageData(w, h);
  for(let i = 0; i < w * h; i++){
    if(ed.srcData[i * 4 + 3] >= 8) totalOpaque++;
    if(flags[i]){
      protectedCount++;
      const p = i * 4;
      ovImg.data[p] = 255; ovImg.data[p + 1] = 74; ovImg.data[p + 2] = 56; ovImg.data[p + 3] = 138;
    }
  }
  og.putImageData(ovImg, 0, 0);
  g.drawImage(ov, ox, oy, w * s, h * s);

  if(s >= 6){
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    g.lineWidth = 1;
    g.beginPath();
    for(let x = 0; x <= w; x++){ const gx = Math.round(ox + x * s) + 0.5; g.moveTo(gx, oy); g.lineTo(gx, oy + h * s); }
    for(let y = 0; y <= h; y++){ const gy = Math.round(oy + y * s) + 0.5; g.moveTo(ox, gy); g.lineTo(ox + w * s, gy); }
    g.stroke();
  }
  if(ed.rectDrag){
    const r = ed.rectDrag;
    const x0 = Math.min(r.x0, r.x1), y0 = Math.min(r.y0, r.y1);
    const rw = Math.abs(r.x1 - r.x0) + 1, rh = Math.abs(r.y1 - r.y0) + 1;
    g.save();
    g.strokeStyle = r.val ? '#ff6a55' : '#6fc244';
    g.lineWidth = 2;
    g.setLineDash([4, 3]);
    g.strokeRect(ox + x0 * s + 1, oy + y0 * s + 1, rw * s - 2, rh * s - 2);
    g.restore();
  }

  /* 右侧实时变种预览 */
  const ramp = variantRamp(st.activeRamp);
  const rampLabel = pane.querySelector('#varMaskRampLabel');
  if(rampLabel) rampLabel.textContent = ramp ? ramp.name : '—';
  if(ramp){
    const outPixels = variantComputePixels(ed.srcData, w, h, ramp.colors, st.opts, liveEntry);
    const outCv = document.createElement('canvas');
    outCv.width = w; outCv.height = h;
    outCv.getContext('2d').putImageData(new ImageData(outPixels, w, h), 0, 0);
    variantDrawPreview(pv, outCv);
  }
  const dlgStat = pane.querySelector('#varMaskDlgStat');
  if(dlgStat){
    dlgStat.textContent = `已保护 ${protectedCount} / ${totalOpaque} 不透明像素` + (ed.exemptColors.length ? ` · ${ed.exemptColors.length} 豁免色` : '');
  }
}
async function variantOpenMaskEditor(t, pane, assetId){
  const st = variantState(t);
  const targetId = assetId || st.activeAsset || (variantSelectedAssets(t)[0] && variantSelectedAssets(t)[0].id);
  const asset = st.assets.find(a => a.id === targetId);
  if(!asset){ toast('请先选择一张母版纹理'); return; }
  st.activeAsset = asset.id;
  const ed = variantMaskState(t);
  try{
    const im = await variantLoadImage(st, asset);
    const w = im.naturalWidth, h = im.naturalHeight;
    const tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    const ctx = tmp.getContext('2d', {willReadFrequently:true});
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(im, 0, 0);
    const srcData = ctx.getImageData(0, 0, w, h).data;
    const saved = variantGetMask(asset.id);
    ed.open = true;
    ed.asset = asset;
    ed.im = im;
    ed.srcData = srcData;
    ed.w = w; ed.h = h;
    ed.mask = (saved && saved.bits && saved.w && saved.h)
      ? variantResampleMask(variantDecodeMask(saved.bits, saved.w * saved.h), saved.w, saved.h, w, h)
      : new Uint8Array(w * h);
    ed.exemptColors = saved ? saved.exemptColors.slice() : [];
    ed.colorTol = saved ? saved.colorTol : 18;
    ed.dragging = false; ed.rectDrag = null; ed.lastPt = null;
    ed.undo = [];

    const modal = pane.querySelector('#varMaskModal');
    const title = pane.querySelector('#varMaskTitle');
    const tolEl = pane.querySelector('#varMaskTol');
    const tolV = pane.querySelector('#varMaskTolV');
    const undoBtn = pane.querySelector('#varMaskUndo');
    if(title) title.textContent = '固定区域保护 · ' + variantAssetTitle(asset) + ' (' + w + '×' + h + ')';
    if(tolEl) tolEl.value = String(ed.colorTol);
    if(tolV) tolV.textContent = String(ed.colorTol);
    if(undoBtn) undoBtn.disabled = true;
    if(modal) modal.hidden = false;
    variantMaskRenderExempt(t, pane);
    variantMaskDraw(t, pane);
    variantUpdateCompare(t, pane);
  }catch(_){
    toast('读取母版图像失败');
  }
}
function variantCloseMaskEditor(t, pane){
  const ed = variantMaskState(t);
  if(!ed.open) return;
  ed.open = false;
  ed.dragging = false;
  ed.rectDrag = null;
  const modal = pane.querySelector('#varMaskModal');
  if(modal) modal.hidden = true;
  variantRenderSources(t, pane);
  variantUpdateCompare(t, pane);
}
async function variantApplyQuickPreset(t, pane, presetId){
  const st = variantState(t);
  const asset = st.assets.find(a => a.id === st.activeAsset) || variantSelectedAssets(t)[0];
  if(!asset){ toast('先选择一张母版纹理'); return; }
  try{
    const im = await variantLoadImage(st, asset);
    const w = im.naturalWidth, h = im.naturalHeight;
    const tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = h;
    const ctx = tmp.getContext('2d', {willReadFrequently:true});
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(im, 0, 0);
    const srcData = ctx.getImageData(0, 0, w, h).data;
    const mask = variantApplyPresetMask(presetId, w, h, srcData);
    const prev = variantGetMask(asset.id);
    variantSetMask(asset.id, {
      w, h, bits:variantEncodeMask(mask),
      exemptColors:prev ? prev.exemptColors.slice() : [],
      colorTol:prev ? prev.colorTol : 18
    });
    const preset = VARIANT_MASK_PRESETS.find(p => p.id === presetId);
    variantRenderSources(t, pane);
    variantUpdateCompare(t, pane);
    variantScheduleMatrix(t, pane);
    toast('已套用「' + (preset ? preset.name : presetId) + '」保护模板，可点「编辑保护区…」继续微调');
  }catch(_){
    toast('套用模板失败');
  }
}

/* ---------------- 绑定 ---------------- */
function variantBind(t, pane){
  const q = s => pane.querySelector(s);
  const st = variantState(t);
  const on = (el, ev, fn) => { if(el) el.addEventListener(ev, fn); };

  on(q('#varRefresh'), 'click', () => { variantRefreshAssets(t, pane, true); toast('已刷新仓库纹理'); });
  on(q('#varExport'), 'click', () => variantExport(t, pane));
  on(q('#varSave'), 'click', () => variantSaveToLibrary(t, pane));
  on(q('#varEmptyGo'), 'click', goHome);
  on(q('#varSearch'), 'input', () => variantRenderSources(t, pane));
  on(q('#varSrcAll'), 'click', () => {
    st.assets.slice(0, VARIANT_MAX_SOURCES).forEach(a => st.sources.add(a.id));
    variantRenderSources(t, pane); variantScheduleMatrix(t, pane);
  });
  on(q('#varSrcClear'), 'click', () => {
    st.sources.clear(); variantRenderSources(t, pane); variantScheduleMatrix(t, pane);
  });
  on(q('#varSources'), 'change', e => {
    const cb = e.target.closest('[data-var-src]');
    if(!cb) return;
    const id = cb.dataset.varSrc;
    if(cb.checked){
      if(st.sources.size >= VARIANT_MAX_SOURCES){ cb.checked = false; toast('一次最多处理 ' + VARIANT_MAX_SOURCES + ' 张母版'); return; }
      st.sources.add(id);
    }else st.sources.delete(id);
    const row = cb.closest('.var-src'); if(row) row.classList.toggle('on', cb.checked);
    const count = q('#varSrcCount'); if(count) count.textContent = st.sources.size + '/' + st.assets.length;
    variantScheduleMatrix(t, pane);
  });
  on(q('#varSources'), 'click', e => {
    const row = e.target.closest('.var-src');
    if(!row || e.target.closest('input')) return;
    const id = row.querySelector('[data-var-src]')?.dataset.varSrc;
    if(id){ st.activeAsset = id; variantRenderSources(t, pane); variantUpdateCompare(t, pane); }
  });
  on(q('#varRamps'), 'change', e => {
    const cb = e.target.closest('[data-var-ramp-toggle]');
    if(!cb) return;
    if(cb.checked) st.rampOn.add(cb.dataset.varRampToggle);
    else st.rampOn.delete(cb.dataset.varRampToggle);
    const count = q('#varRampCount'); if(count) count.textContent = st.rampOn.size + '/' + variantRamps().length;
    variantScheduleMatrix(t, pane);
  });
  on(q('#varRamps'), 'click', e => {
    const del = e.target.closest('[data-var-ramp-del]');
    if(del){ e.stopPropagation(); return; }
    const b = e.target.closest('[data-var-ramp-edit]');
    if(b){ st.activeRamp = b.dataset.varRampEdit; variantRenderRamps(t, pane); variantRenderEditor(t, pane); variantUpdateCompare(t, pane); }
  });
  on(q('#varMatrix'), 'click', e => {
    const maskBtn = e.target.closest('[data-var-open-mask]');
    if(maskBtn){
      e.stopPropagation();
      variantOpenMaskEditor(t, pane, maskBtn.dataset.varOpenMask);
      return;
    }
    const cell = e.target.closest('[data-var-cell]');
    if(cell){
      const key = cell.dataset.varCell;
      const off = st.cellOn.get(key) === false;
      st.cellOn.set(key, off);
      cell.classList.toggle('off', !off);
      return;
    }
    const head = e.target.closest('[data-var-active-asset]');
    if(head){ st.activeAsset = head.dataset.varActiveAsset; variantRenderSources(t, pane); variantUpdateCompare(t, pane); }
  });

  /* 保护选区快捷入口 */
  on(q('#varMaskEdit'), 'click', () => variantOpenMaskEditor(t, pane));
  on(q('#varCmpBefore'), 'dblclick', () => variantOpenMaskEditor(t, pane));
  pane.querySelectorAll('[data-var-quick-preset]').forEach(btn => {
    btn.addEventListener('click', () => variantApplyQuickPreset(t, pane, btn.dataset.varQuickPreset));
  });
  on(q('#varMaskClearQuick'), 'click', () => {
    const asset = st.assets.find(a => a.id === st.activeAsset) || variantSelectedAssets(t)[0];
    if(!asset) return;
    variantSetMask(asset.id, null);
    variantRenderSources(t, pane);
    variantUpdateCompare(t, pane);
    variantScheduleMatrix(t, pane);
    toast('已清空当前母版的保护区');
  });

  /* 保护选区编辑器弹窗事件 */
  const ed = variantMaskState(t);
  on(q('#varMaskClose'), 'click', () => variantCloseMaskEditor(t, pane));
  on(q('#varMaskDone'), 'click', () => variantCloseMaskEditor(t, pane));
  on(q('#varMaskModal'), 'click', e => { if(e.target === q('#varMaskModal')) variantCloseMaskEditor(t, pane); });
  on(q('#varMaskTools'), 'click', e => {
    const btn = e.target.closest('[data-mask-tool]');
    if(!btn) return;
    ed.tool = btn.dataset.maskTool;
    q('#varMaskTools').querySelectorAll('button').forEach(b => b.classList.toggle('on', b === btn));
    const brushRow = q('#varMaskBrushRow');
    if(brushRow) brushRow.hidden = !(ed.tool === 'brush' || ed.tool === 'eraser');
  });
  on(q('#varMaskBrushSize'), 'change', e => { ed.brush = variantClamp(parseInt(e.target.value, 10) || 1, 1, 4); });
  on(q('#varMaskTol'), 'input', e => {
    ed.colorTol = variantClamp(parseInt(e.target.value, 10) || 0, 0, 80);
    const outV = q('#varMaskTolV'); if(outV) outV.textContent = String(ed.colorTol);
    variantMaskCommit(t, pane, false);
  });
  on(q('#varMaskUndo'), 'click', () => {
    const snap = ed.undo.pop();
    if(!snap) return;
    ed.mask = snap.mask;
    ed.exemptColors = snap.exemptColors;
    ed.colorTol = snap.colorTol;
    const tolEl = q('#varMaskTol'), tolV = q('#varMaskTolV');
    if(tolEl) tolEl.value = String(ed.colorTol);
    if(tolV) tolV.textContent = String(ed.colorTol);
    const undoBtn = q('#varMaskUndo'); if(undoBtn) undoBtn.disabled = !ed.undo.length;
    variantMaskRenderExempt(t, pane);
    variantMaskCommit(t, pane, false);
  });
  on(q('#varMaskInvert'), 'click', () => {
    if(!ed.mask || !ed.srcData) return;
    variantMaskPushUndo(ed, pane);
    for(let i = 0; i < ed.mask.length; i++){
      if(ed.srcData[i * 4 + 3] < 8){ ed.mask[i] = 0; continue; }
      ed.mask[i] = ed.mask[i] ? 0 : 1;
    }
    variantMaskCommit(t, pane, false);
    toast('已反选保护区域');
  });
  on(q('#varMaskClear'), 'click', () => {
    if(!ed.mask) return;
    variantMaskPushUndo(ed, pane);
    ed.mask.fill(0);
    ed.exemptColors = [];
    variantMaskRenderExempt(t, pane);
    variantMaskCommit(t, pane, false);
    toast('已清空保护蒙版与豁免颜色');
  });
  on(q('#varMaskCopyAll'), 'click', async () => {
    const selected = variantSelectedAssets(t);
    if(!ed.asset || selected.length <= 1){ toast('请先在左侧勾选多张母版'); return; }
    let copied = 0;
    for(const a of selected){
      if(a.id === ed.asset.id) continue;
      try{
        const im = await variantLoadImage(st, a);
        const tw = im.naturalWidth, th = im.naturalHeight;
        const resampled = variantResampleMask(ed.mask, ed.w, ed.h, tw, th);
        variantSetMask(a.id, {
          w:tw, h:th,
          bits:variantEncodeMask(resampled),
          exemptColors:ed.exemptColors.slice(),
          colorTol:ed.colorTol
        });
        copied++;
      }catch(_){}
    }
    variantRenderSources(t, pane);
    variantScheduleMatrix(t, pane);
    toast('已将当前保护配置复制到其余 ' + copied + ' 张母版');
  });
  on(q('#varMaskPresets'), 'click', e => {
    const btn = e.target.closest('[data-mask-preset]');
    if(!btn || !ed.mask || !ed.srcData) return;
    variantMaskPushUndo(ed, pane);
    ed.mask = variantApplyPresetMask(btn.dataset.maskPreset, ed.w, ed.h, ed.srcData);
    variantMaskCommit(t, pane, false);
    toast('已套用模板「' + btn.textContent + '」');
  });
  on(q('#varExemptList'), 'click', e => {
    const del = e.target.closest('[data-exempt-del]');
    if(!del) return;
    const idx = +del.dataset.exemptDel;
    if(idx < 0 || idx >= ed.exemptColors.length) return;
    variantMaskPushUndo(ed, pane);
    ed.exemptColors.splice(idx, 1);
    variantMaskRenderExempt(t, pane);
    variantMaskCommit(t, pane, false);
  });

  const maskCv = q('#varMaskCanvas');
  if(maskCv){
    const ptOf = e => {
      const r = maskCv.getBoundingClientRect();
      const cx = (e.clientX - r.left) * maskCv.width / Math.max(1, r.width);
      const cy = (e.clientY - r.top) * maskCv.height / Math.max(1, r.height);
      const { s, ox, oy } = variantMaskCanvasGeom(maskCv, ed.w, ed.h);
      const px = variantClamp(Math.floor((cx - ox) / s), 0, ed.w - 1);
      const py = variantClamp(Math.floor((cy - oy) / s), 0, ed.h - 1);
      return [px, py];
    };
    const stampBrush = (px, py, val) => {
      const b = ed.brush || 1, half = Math.floor((b - 1) / 2);
      for(let dy = 0; dy < b; dy++) for(let dx = 0; dx < b; dx++){
        const xx = px - half + dx, yy = py - half + dy;
        if(xx < 0 || yy < 0 || xx >= ed.w || yy >= ed.h) continue;
        const idx = yy * ed.w + xx;
        if(val && ed.srcData[idx * 4 + 3] < 8) continue;
        ed.mask[idx] = val;
      }
    };
    maskCv.addEventListener('contextmenu', e => e.preventDefault());
    maskCv.addEventListener('pointerdown', e => {
      if(!ed.open || !ed.mask || (e.button !== 0 && e.button !== 2)) return;
      e.preventDefault();
      const [px, py] = ptOf(e);
      const isRight = e.button === 2;
      if(ed.tool === 'exempt'){
        const p = (py * ed.w + px) * 4;
        if(ed.srcData[p + 3] < 8){ toast('透明像素无法加入豁免色'); return; }
        const hex = variantRgbHex(ed.srcData[p], ed.srcData[p + 1], ed.srcData[p + 2]);
        if(ed.exemptColors.includes(hex)){ toast('该颜色已在豁免列表中'); return; }
        variantMaskPushUndo(ed, pane);
        ed.exemptColors.push(hex);
        variantMaskRenderExempt(t, pane);
        variantMaskCommit(t, pane, false);
        toast('已豁免颜色 ' + hex.toUpperCase());
        return;
      }
      if(ed.tool === 'wand'){
        const hit = variantMagicWandMask(ed.srcData, ed.w, ed.h, px, py, ed.colorTol);
        let cnt = 0;
        for(let i = 0; i < hit.length; i++) if(hit[i]) cnt++;
        if(!cnt) return;
        variantMaskPushUndo(ed, pane);
        const val = isRight ? 0 : 1;
        for(let i = 0; i < hit.length; i++) if(hit[i]) ed.mask[i] = val;
        variantMaskCommit(t, pane, false);
        return;
      }
      variantMaskPushUndo(ed, pane);
      try{ maskCv.setPointerCapture(e.pointerId); }catch(_){}
      ed.dragging = true;
      ed.dragVal = (ed.tool === 'eraser' || isRight) ? 0 : 1;
      if(ed.tool === 'rect'){
        ed.rectDrag = { x0:px, y0:py, x1:px, y1:py, val:ed.dragVal };
        variantMaskDraw(t, pane);
        return;
      }
      ed.lastPt = [px, py];
      stampBrush(px, py, ed.dragVal);
      variantMaskDraw(t, pane);
    });
    maskCv.addEventListener('pointermove', e => {
      if(!ed.dragging || !ed.open) return;
      const [px, py] = ptOf(e);
      if(ed.rectDrag){
        ed.rectDrag.x1 = px; ed.rectDrag.y1 = py;
        variantMaskDraw(t, pane);
        return;
      }
      const lp = ed.lastPt || [px, py];
      variantLinePoints(lp[0], lp[1], px, py, (x, y) => stampBrush(x, y, ed.dragVal));
      ed.lastPt = [px, py];
      variantMaskDraw(t, pane);
    });
    const finishDrag = () => {
      if(!ed.dragging) return;
      ed.dragging = false;
      ed.lastPt = null;
      if(ed.rectDrag){
        const r = ed.rectDrag; ed.rectDrag = null;
        const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1);
        const y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
        for(let y = y0; y <= y1; y++) for(let x = x0; x <= x1; x++){
          const idx = y * ed.w + x;
          if(r.val && ed.srcData[idx * 4 + 3] < 8) continue;
          ed.mask[idx] = r.val;
        }
      }
      variantMaskCommit(t, pane, false);
    };
    maskCv.addEventListener('pointerup', finishDrag);
    maskCv.addEventListener('pointercancel', finishDrag);
  }
  pane.addEventListener('keydown', e => {
    if(e.key === 'Escape' && ed.open){ e.preventDefault(); variantCloseMaskEditor(t, pane); }
  });

  /* options */
  const bindCheck = (sel, key) => {
    const el = q(sel); if(!el) return;
    el.checked = !!st.opts[key];
    el.addEventListener('change', () => {
      st.opts[key] = el.checked; variantSaveOptions(st.opts);
      variantUpdateCompare(t, pane); variantScheduleMatrix(t, pane);
    });
  };
  bindCheck('#varAutoStretch','autoStretch');
  bindCheck('#varProtectEdge','protectEdge');
  bindCheck('#varPreserveBlack','preserveBlack');
  bindCheck('#varInvert','invert');
  const bindRange = (sel, out, key) => {
    const el = q(sel), o = q(out); if(!el) return;
    el.value = st.opts[key];
    if(o) o.textContent = (+st.opts[key]).toFixed(2);
    el.addEventListener('input', () => {
      st.opts[key] = +el.value;
      if(o) o.textContent = (+el.value).toFixed(2);
      variantSaveOptions(st.opts); variantUpdateCompare(t, pane); variantScheduleMatrix(t, pane);
    });
  };
  bindRange('#varContrast','#varContrastV','contrast');
  bindRange('#varGamma','#varGammaV','gamma');
  const pat = q('#varPattern');
  if(pat){ pat.value = st.opts.pattern; pat.addEventListener('input', () => { st.opts.pattern = pat.value || '{name}_{ramp}'; variantSaveOptions(st.opts); }); }
  const out = q('#varOutput');
  if(out){ out.value = st.opts.output; out.addEventListener('change', () => { st.opts.output = out.value; variantSaveOptions(st.opts); }); }

  /* 点击色阶的删除按钮 */
  on(q('#varRamps'), 'click', e => {
    const del = e.target.closest('[data-var-ramp-del]');
    if(!del) return;
    const id = del.dataset.varRampDel;
    VARIANT_CUSTOMS = VARIANT_CUSTOMS.filter(x => x.id !== id);
    variantSaveCustoms(VARIANT_CUSTOMS);
    st.rampOn.delete(id);
    if(st.activeRamp === id) st.activeRamp = (variantRamps()[0] || {}).id || null;
    variantRenderRamps(t, pane); variantRenderEditor(t, pane); variantScheduleMatrix(t, pane);
    toast('已删除自定义色阶');
  });
}

function mountVariantLab(t, host){
  const pane = document.createElement('div');
  pane.className = 'ed-pane variant-pane on';
  pane.dataset.tab = t.id;
  pane.innerHTML = variantPageHTML();
  host.appendChild(pane);
  t._pane = pane;
  variantBind(t, pane);
  variantRefreshAssets(t, pane, false);
}

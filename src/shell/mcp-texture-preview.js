/* ============================================================
   MCP 纹理配色候选（只读上下文 / 本地人工预览）
   ------------------------------------------------------------
   - 全局 const PWMcpTexturePreview，同时挂 window.PWMcpTexturePreview 方便桥接调用
   - context()：从当前活动的内置纹理画布读取一份有界像素快照，返回最小元数据
   - preview(args)：只吃 context 缓存的同一份快照，生成 1–4 个换色候选
   - 候选只进入工坊内的可见面板；打开时复用 openTemporaryTexture，
     只有用户在画布里手动「保存为新卡片」才会入库，绝不由 Agent 写回
   - 不扫描工程目录、不读取模组磁盘、不联网、不修改原编辑器
   - 外部可见的 mcmeta 只保留 animation / texture 的有界字段
   ============================================================ */
const PWMcpTexturePreview = (() => {
  'use strict';

  const SNAPSHOT_TTL_MS = 120000;
  const MAX_VARIANTS = 4;
  const MAX_MAPPINGS = 64;
  /* 与 tools/clastar_mcp.py 的 MAX_TEXTURE_COLORS 保持一致。 */
  const MAX_CONTEXT_COLORS = 64;
  const MAX_COLOR_SAMPLES = 65536;      // 颜色频传统计上限；映射仍逐像素作用于全部帧
  const MAX_PIXELS = 16777216;          // 16 Mi 像素，与纹理编辑器条带上限一致
  const MAX_EDGE = 16384;
  const MAX_FRAME_EDGE = 2048;
  const MAX_FRAMES = 64;
  const MAX_MCMETA_FRAMES = 256;        // 动画序列最多保留 256 项
  const MAX_NAME = 80;
  const HAS_DOCUMENT = typeof document !== 'undefined';

  let snapshot = null;
  let snapshotSeq = 0;
  let contextEpoch = 0;
  let previewSeq = 0;
  let currentPreviewId = null;
  let candidates = [];
  let selectedIndex = 0;
  let panel = null;
  let badge = null;
  let panelEventsBound = false;

  /* ---------------- 基础工具 ---------------- */
  function fail(code, message){
    const error = new Error(message);
    error.code = code;
    return error;
  }
  function isTextureKind(kind){
    try{
      if(typeof isTextureEditor === 'function') return !!isTextureEditor(kind);
    }catch(_){}
    return kind === 'tex' || kind === 'ctex' || kind === 'anim';
  }
  function getActiveTab(){
    try{
      if(typeof activeTab === 'function') return activeTab() || null;
    }catch(_){}
    try{
      if(typeof S !== 'undefined' && Array.isArray(S.tabs)){
        return S.tabs.find(tab => tab && tab.id === S.active) || null;
      }
    }catch(_){}
    return null;
  }
  function isTabOpen(tab){
    if(!tab) return false;
    try{
      return typeof S !== 'undefined' && Array.isArray(S.tabs) && S.tabs.indexOf(tab) >= 0;
    }catch(_){ return false; }
  }
  function deepClone(value){
    if(value === null || value === undefined) return value;
    if(typeof structuredClone === 'function'){
      try{ return structuredClone(value); }catch(_){}
    }
    try{ return JSON.parse(JSON.stringify(value)); }
    catch(_){ return Array.isArray(value) ? [] : {}; }
  }
  function normalizeHex(value){
    if(typeof value !== 'string') return null;
    const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
    return match ? '#' + match[1].toLowerCase() : null;
  }
  function hexOfRgb(r, g, b){
    return '#' + [r, g, b].map(value =>
      Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
    ).join('');
  }
  function intIn(value, min, max){
    const n = Number(value);
    if(!Number.isFinite(n) || Math.floor(n) !== n || n < min || n > max) return null;
    return n;
  }
  function escapeHTML(value){
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
    }[ch]));
  }
  function notify(message){
    try{
      if(typeof toast === 'function'){ toast(message); return; }
    }catch(_){}
    try{ if(typeof console !== 'undefined' && console.info) console.info(message); }catch(_){}
  }
  /* 对 MCP 只暴露不透明的随机会话 ID；工程纹理 ID、卡片 ID、标签 ID 一律不出站。
     必须是 16 字节（32 位小写 hex）的加密随机值；没有 crypto 就拒绝，不退化为 Math.random。 */
  function newSourceId(){
    if(typeof crypto === 'undefined' || !crypto || typeof crypto.getRandomValues !== 'function'){
      throw fail('PW_MCP_NO_CRYPTO', '浏览器没有可用的加密随机源，不能安全生成纹理上下文 ID。');
    }
    const bytes = new Uint8Array(16);
    try{
      crypto.getRandomValues(bytes);
    }catch(_){
      throw fail('PW_MCP_NO_CRYPTO', '加密随机源读取失败，不能安全生成纹理上下文 ID。');
    }
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  function cleanName(value, fallback){
    const name = String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim();
    return (name || fallback).slice(0, MAX_NAME);
  }
  function sourceNameOf(tab){
    const payload = (tab && tab.payload) || {};
    const mod = payload.modWorkspace;
    if(mod && typeof mod === 'object'){
      return cleanName(payload.name || tab.title, '模组纹理');
    }
    return cleanName(payload.name || tab.title, '未命名纹理');
  }

  /* ---------------- 像素快照 ---------------- */
  /* 色频统计最多均匀采样 65,536 个像素，避免大图随机色把 Map/sort 拖死；
     preview 的换色仍然对快照里的全部像素逐像素精确匹配。 */
  function extractColors(data){
    const counts = new Map();
    const pixels = data.length >>> 2;
    const samples = Math.min(pixels, MAX_COLOR_SAMPLES);
    const span = samples > 1 ? samples - 1 : 1;
    for(let i = 0; i < samples; i++){
      const pixel = samples > 1 ? Math.floor(i * (pixels - 1) / span) : 0;
      const offset = pixel * 4;
      if(data[offset + 3] === 0) continue;
      const key = (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const entries = [...counts.entries()];
    if(entries.length > MAX_CONTEXT_COLORS){
      entries.sort((a, b) => (b[1] - a[1]) || (a[0] - b[0]));
      entries.length = MAX_CONTEXT_COLORS;
    }else{
      entries.sort((a, b) => a[0] - b[0]);
    }
    return entries.map(([key]) => hexOfRgb(key >> 16, (key >> 8) & 255, key & 255));
  }

  /* 对外只暴露动画 / 纹理相关字段，并做长度与类型限制。
     路径、参考图、图层、自定义段一律不出站。 */
  function outboundMcmeta(value){
    const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const out = {};
    const animation = src.animation;
    if(animation && typeof animation === 'object' && !Array.isArray(animation)){
      const clean = {};
      const width = intIn(animation.width, 1, MAX_FRAME_EDGE);
      const height = intIn(animation.height, 1, MAX_FRAME_EDGE);
      const frametime = intIn(animation.frametime, 1, 2147483647);
      if(width !== null) clean.width = width;
      if(height !== null) clean.height = height;
      if(frametime !== null) clean.frametime = frametime;
      if(animation.interpolate === true) clean.interpolate = true;
      if(Array.isArray(animation.frames)){
        const frames = [];
        for(const entry of animation.frames){
          if(frames.length >= MAX_MCMETA_FRAMES) break;
          if(Number.isInteger(entry) && entry >= 0 && entry < MAX_FRAMES){
            frames.push(entry);
            continue;
          }
          if(entry && typeof entry === 'object' && !Array.isArray(entry)){
            const index = intIn(entry.index, 0, MAX_FRAMES - 1);
            if(index === null) continue;
            const time = intIn(entry.time, 1, 2147483647);
            frames.push(time === null ? index : { index, time });
          }
        }
        if(frames.length) clean.frames = frames;
      }
      if(Object.keys(clean).length) out.animation = clean;
    }
    const texture = src.texture;
    if(texture && typeof texture === 'object' && !Array.isArray(texture)){
      const clean = {};
      if(texture.blur === true) clean.blur = true;
      if(texture.clamp === true) clean.clamp = true;
      if(Object.keys(clean).length) out.texture = clean;
    }
    return out;
  }
  function sourceMcmetaOf(tab){
    let value = null;
    try{
      if(typeof cardTextureMcmeta === 'function') value = cardTextureMcmeta(tab.payload);
    }catch(_){}
    if(!value){
      const payload = (tab && tab.payload) || {};
      value = payload.mcmeta || (payload.ref && payload.ref.mcmeta) || null;
      if(typeof value === 'string'){
        try{ value = JSON.parse(value.replace(/^\uFEFF/, '')); }catch(_){ value = null; }
      }
    }
    const meta = deepClone(value);
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  }
  /* 沿用 textureEditorOutput 的思路：以原卡 .mcmeta 为底，只让当前编辑器
     对 animation / texture 的已知字段覆盖；路径、图层、参考图等自定义段保留在
     内存候选里。这里不调用 CT.snapshot() / 保存 / markSaved。 */
  function isDefaultFrameSequence(value, count){
    if(!Array.isArray(value) || value.length !== count) return false;
    for(let i = 0; i < count; i++) if(value[i] !== i) return false;
    return true;
  }
  function mergedMcmeta(sourceMeta, liveMeta, frames){
    const merged = deepClone(sourceMeta && typeof sourceMeta === 'object' && !Array.isArray(sourceMeta)
      ? sourceMeta : {});
    const sourceAnim = merged.animation && typeof merged.animation === 'object' && !Array.isArray(merged.animation)
      ? merged.animation : null;
    const animated = frames > 1 || !!sourceAnim;
    if(!animated){
      delete merged.animation;
    }else{
      const liveAnim = liveMeta && liveMeta.animation && typeof liveMeta.animation === 'object'
        && !Array.isArray(liveMeta.animation) ? liveMeta.animation : null;
      const nextAnim = sourceAnim ? {...sourceAnim} : {};
      if(liveAnim){
        const width = intIn(liveAnim.width, 1, MAX_FRAME_EDGE);
        const height = intIn(liveAnim.height, 1, MAX_FRAME_EDGE);
        const frametime = intIn(liveAnim.frametime, 1, 2147483647);
        /* width/height 只在实时状态明确提供时覆盖；否则保留原稿布局字段。 */
        if(width !== null) nextAnim.width = width;
        if(height !== null) nextAnim.height = height;
        if(frametime !== null) nextAnim.frametime = frametime;
        if(liveAnim.interpolate === true) nextAnim.interpolate = true;
        else if(sourceAnim && sourceAnim.interpolate === false) nextAnim.interpolate = false;
        else delete nextAnim.interpolate;
        if(Array.isArray(liveAnim.frames)) nextAnim.frames = deepClone(liveAnim.frames);
        else if(!isDefaultFrameSequence(sourceAnim && sourceAnim.frames, frames)) delete nextAnim.frames;
      }
      merged.animation = nextAnim;
    }
    const sourceTexture = merged.texture && typeof merged.texture === 'object' && !Array.isArray(merged.texture)
      ? merged.texture : null;
    const liveTexture = liveMeta && liveMeta.texture && typeof liveMeta.texture === 'object'
      && !Array.isArray(liveMeta.texture) ? liveMeta.texture : null;
    if(liveMeta){
      const nextTexture = sourceTexture ? {...sourceTexture} : {};
      /* 原稿显式的 blur:false / clamp:false 保留；只有实时值发生变化时才改。 */
      if(liveTexture && liveTexture.blur === true) nextTexture.blur = true;
      else if(!(sourceTexture && sourceTexture.blur === false)) delete nextTexture.blur;
      if(liveTexture && liveTexture.clamp === true) nextTexture.clamp = true;
      else if(!(sourceTexture && sourceTexture.clamp === false)) delete nextTexture.clamp;
      if(Object.keys(nextTexture).length) merged.texture = nextTexture;
      else delete merged.texture;
    }
    return merged;
  }
  function openMcmeta(fullMcmeta){
    return deepClone(fullMcmeta && typeof fullMcmeta === 'object' && !Array.isArray(fullMcmeta)
      ? fullMcmeta : {});
  }

  function captureFromTab(tab){
    if(!tab) throw fail('PW_MCP_NO_CANVAS', '当前没有活动的纹理画布。');
    if(tab._textureReady === false) throw fail('PW_MCP_NO_CANVAS', '纹理画布还在载入，请稍后再读取上下文。');
    const frame = tab._frame;
    const win = frame && frame.contentWindow;
    if(!win) throw fail('PW_MCP_NO_CANVAS', '纹理画布尚未准备好，请打开一张纹理后再读取上下文。');
    const CT = win.CT;
    if(!CT || typeof CT.getSize !== 'function' || typeof CT.buildStripCanvas !== 'function'){
      throw fail('PW_MCP_NO_CANVAS', '当前标签没有可读取的内置纹理画布。');
    }
    if(typeof CT.isBusy !== 'function'){
      throw fail('PW_MCP_UNSAFE', '当前编辑器不支持安全检查，暂时不能提取纹理快照。');
    }
    if(CT.isBusy()){
      throw fail('PW_MCP_BUSY', '画布正在绘制或存在浮动选区。请先完成或取消当前操作，再读取上下文。');
    }

    const size = CT.getSize() || {};
    const frameWidth = intIn(size.w, 1, MAX_FRAME_EDGE);
    const frameHeight = intIn(size.h, 1, MAX_FRAME_EDGE);
    const frames = intIn(size.frames == null ? 1 : size.frames, 1, MAX_FRAMES);
    if(frameWidth === null || frameHeight === null || frames === null){
      throw fail('PW_MCP_UNSAFE', '画布尺寸无效，无法建立安全快照。');
    }

    const sourceMeta = sourceMcmetaOf(tab);
    let liveMeta = null;
    try{
      if(typeof win.buildMcmeta === 'function') liveMeta = deepClone(win.buildMcmeta() || {});
    }catch(_){ liveMeta = null; }
    if(liveMeta && (typeof liveMeta !== 'object' || Array.isArray(liveMeta))) liveMeta = null;
    const fullMcmeta = mergedMcmeta(sourceMeta, liveMeta, frames);

    /* buildStripCanvas 在 CT 内会提交浮动选区；上面的 isBusy 已排除该情况。
       这里只读取合成条带，不调用任何保存 / 写回接口。 */
    const canvas = CT.buildStripCanvas();
    if(!canvas || typeof canvas.getContext !== 'function'){
      throw fail('PW_MCP_UNSAFE', '画布无法导出合成条带。');
    }
    const width = intIn(canvas.width, 1, MAX_EDGE);
    const height = intIn(canvas.height, 1, MAX_EDGE);
    if(width === null || height === null || width * height > MAX_PIXELS){
      throw fail('PW_MCP_TOO_LARGE', '这张纹理的合成条带超出预览快照上限，无法读取。');
    }
    const ctx = canvas.getContext('2d', { willReadFrequently:true });
    if(!ctx || typeof ctx.getImageData !== 'function'){
      throw fail('PW_MCP_UNSAFE', '画布像素读取不可用。');
    }
    const imageData = ctx.getImageData(0, 0, width, height);
    if(!imageData || !imageData.data || imageData.data.length !== width * height * 4){
      throw fail('PW_MCP_UNSAFE', '画布像素数据不完整。');
    }
    const data = new Uint8ClampedArray(imageData.data);
    const payload = tab.payload || {};
    return {
      version: ++snapshotSeq,
      sourceId: '',                 // 每次 context() 成功返回时重新生成
      name: sourceNameOf(tab),
      width,
      height,
      frameWidth,
      frameHeight,
      frames,
      fullMcmeta,
      colors: extractColors(data),
      data,
      tab,
      frame,
      frameWindow: win,
      dirty: !!tab._dirty,
      modRevision: Number(tab._modEditRevision) || 0,
      cardFullRef: payload.full || null,
      cardMetaRef: payload.mcmeta || null,
      capturedAt: Date.now(),
      invalidated: false
    };
  }

  function publicContext(snap){
    return {
      sourceId: snap.sourceId,
      name: snap.name,
      width: snap.width,
      height: snap.height,
      frameWidth: snap.frameWidth,
      frameHeight: snap.frameHeight,
      frames: snap.frames,
      mcmeta: outboundMcmeta(snap.fullMcmeta),
      colors: snap.colors.slice()
    };
  }

  function invalidateSnapshot(){
    if(snapshot) snapshot.invalidated = true;
    snapshot = null;
    contextEpoch++;
  }

  function snapshotFresh(snap){
    return !!snap && !snap.invalidated && (Date.now() - snap.capturedAt) <= SNAPSHOT_TTL_MS;
  }
  function contextReusable(tab, snap){
    if(!snapshotFresh(snap)) return false;
    if(snap.tab !== tab || snap.frame !== tab._frame) return false;
    if(tab._textureReady === false) return false;
    /* 有未保存修改时 context() 主动重拍，避免长时间复用脏快照 */
    if(tab._dirty) return false;
    if(!!tab._dirty !== snap.dirty) return false;
    if((Number(tab._modEditRevision) || 0) !== snap.modRevision) return false;
    const payload = tab.payload || {};
    if((payload.full || null) !== snap.cardFullRef) return false;
    if((payload.mcmeta || null) !== snap.cardMetaRef) return false;
    try{
      const size = tab._frame.contentWindow.CT.getSize();
      if(!size) return false;
      if(Number(size.w) !== snap.frameWidth || Number(size.h) !== snap.frameHeight
        || Number(size.frames == null ? 1 : size.frames) !== snap.frames) return false;
    }catch(_){ return false; }
    return true;
  }

  async function context(){
    const tab = getActiveTab();
    if(!tab){
      invalidateSnapshot();
      throw fail('PW_MCP_NO_CANVAS', '当前没有打开纹理画布。请先打开或切到一张纹理画布。');
    }
    if(tab.kind === 'mod-workspace'){
      invalidateSnapshot();
      throw fail('PW_MCP_OPEN_CANVAS',
        '当前在模组工作区列表。请先双击选中纹理打开画布，再读取上下文；' +
        '第一版不会直接从列表读取磁盘或草稿像素，以免误用旧图。');
    }
    if(!isTextureKind(tab.kind)){
      invalidateSnapshot();
      let hint = '';
      try{
        if(typeof S !== 'undefined' && S.lastEditor != null && Array.isArray(S.tabs)){
          const last = S.tabs.find(item => item && item.id === S.lastEditor);
          if(last) hint = '上次打开的画布是「' + String(last.title || '未命名') + '」，切回后再读取。';
        }
      }catch(_){}
      throw fail('PW_MCP_NO_CANVAS', '当前活动标签不是内置纹理画布。' + hint);
    }

    if(contextReusable(tab, snapshot)){
      /* 复用已有像素快照时也要拒绝忙碌状态，避免把正在进行中的笔画当成稳定上下文。 */
      try{
        const busy = tab._frame && tab._frame.contentWindow && tab._frame.contentWindow.CT
          && typeof tab._frame.contentWindow.CT.isBusy === 'function'
          && tab._frame.contentWindow.CT.isBusy();
        if(busy){
          throw fail('PW_MCP_BUSY', '画布正在绘制或存在浮动选区。请先完成或取消当前操作，再读取上下文。');
        }
      }catch(error){
        if(error && error.code) throw error;
      }
      /* 同一份内存快照复用，但每次 context() 都换新的不透明 sourceId。 */
      snapshot.sourceId = newSourceId();
      snapshot.capturedAt = Date.now();
      return publicContext(snapshot);
    }

    /* 先确认加密随机源可用，再重拍像素，避免无意义的大图读取。 */
    const sourceId = newSourceId();
    invalidateSnapshot();
    const next = captureFromTab(tab);
    next.sourceId = sourceId;
    snapshot = next;
    return publicContext(next);
  }

  /* ---------------- 候选生成 ---------------- */
  function normalizeVariants(value){
    if(!Array.isArray(value) || value.length < 1){
      throw fail('PW_MCP_INVALID_ARGS', 'variants 必须是 1–4 个候选的数组。');
    }
    if(value.length > MAX_VARIANTS){
      throw fail('PW_MCP_INVALID_ARGS', '一次最多 ' + MAX_VARIANTS + ' 个配色候选。');
    }
    return value.map((raw, index) => {
      if(!raw || typeof raw !== 'object' || Array.isArray(raw)){
        throw fail('PW_MCP_INVALID_ARGS', '第 ' + (index + 1) + ' 个候选格式无效。');
      }
      const colors = raw.colors;
      if(!colors || typeof colors !== 'object' || Array.isArray(colors)){
        throw fail('PW_MCP_INVALID_ARGS', '第 ' + (index + 1) + ' 个候选缺少 colors 映射。');
      }
      const keys = Object.keys(colors);
      if(!keys.length){
        throw fail('PW_MCP_INVALID_ARGS', '第 ' + (index + 1) + ' 个候选至少需要一个颜色映射。');
      }
      if(keys.length > MAX_MAPPINGS){
        throw fail('PW_MCP_INVALID_ARGS', '每个候选最多 ' + MAX_MAPPINGS + ' 条颜色映射。');
      }
      const mapping = new Map();
      const pairs = [];
      for(const key of keys){
        const source = normalizeHex(key);
        const target = normalizeHex(colors[key]);
        if(!source || !target){
          throw fail('PW_MCP_INVALID_ARGS',
            '第 ' + (index + 1) + ' 个候选包含无效颜色；映射必须是 #rrggbb。');
        }
        if(mapping.has(source)){
          throw fail('PW_MCP_INVALID_ARGS',
            '第 ' + (index + 1) + ' 个候选有重复的颜色键：' + source);
        }
        mapping.set(source, target);
        pairs.push([source, target]);
      }
      const name = cleanName(raw.name, '候选 ' + (index + 1));
      return { name, mapping, pairs, mappingCount:mapping.size };
    });
  }

  function mappingLookup(mapping){
    const lookup = new Map();
    mapping.forEach((target, source) => {
      const key = [
        parseInt(source.slice(1, 3), 16),
        parseInt(source.slice(3, 5), 16),
        parseInt(source.slice(5, 7), 16)
      ];
      lookup.set((key[0] << 16) | (key[1] << 8) | key[2], [
        parseInt(target.slice(1, 3), 16),
        parseInt(target.slice(3, 5), 16),
        parseInt(target.slice(5, 7), 16)
      ]);
    });
    return lookup;
  }

  /* 整张合成条带一次性替换；所有帧共用一个条带，因此天然覆盖全部帧。
     alpha 原样保留；完全透明像素的隐藏 RGB 也不动。 */
  function applyMapping(data, lookup){
    const out = new Uint8ClampedArray(data.length);
    out.set(data);
    for(let i = 0; i < out.length; i += 4){
      if(out[i + 3] === 0) continue;
      const key = (out[i] << 16) | (out[i + 1] << 8) | out[i + 2];
      const rgb = lookup.get(key);
      if(rgb){
        out[i] = rgb[0];
        out[i + 1] = rgb[1];
        out[i + 2] = rgb[2];
      }
    }
    return out;
  }

  function makeCanvas(data, width, height){
    if(!HAS_DOCUMENT || typeof document.createElement !== 'function'){
      throw fail('PW_MCP_UNAVAILABLE', '当前页面无法生成预览图。');
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently:true });
    if(!ctx) throw fail('PW_MCP_UNAVAILABLE', '当前页面无法生成预览图。');
    ctx.imageSmoothingEnabled = false;
    let imageData = null;
    if(typeof ctx.createImageData === 'function'){
      imageData = ctx.createImageData(width, height);
      imageData.data.set(data);
    }else if(typeof ImageData === 'function'){
      imageData = new ImageData(data, width, height);
    }
    if(!imageData) throw fail('PW_MCP_UNAVAILABLE', '当前页面无法生成预览图。');
    ctx.putImageData(imageData, 0, 0);
    return canvas;
  }

  function thumbSize(sourceWidth, sourceHeight){
    const max = 160;
    const scale = Math.min(1, max / Math.max(sourceWidth, sourceHeight));
    return {
      width: Math.max(1, Math.round(sourceWidth * scale)),
      height: Math.max(1, Math.round(sourceHeight * scale))
    };
  }
  function makeThumb(canvas, snap){
    const sourceWidth = snap.frames > 1 ? snap.frameWidth : canvas.width;
    const sourceHeight = snap.frames > 1 ? snap.frameHeight : canvas.height;
    const size = thumbSize(sourceWidth, sourceHeight);
    const thumb = document.createElement('canvas');
    thumb.width = size.width;
    thumb.height = size.height;
    const ctx = thumb.getContext('2d');
    if(!ctx) return '';
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(canvas, 0, 0, sourceWidth, sourceHeight, 0, 0, size.width, size.height);
    return thumb.toDataURL('image/png');
  }
  /* 原图缩略图直接从快照数据最近邻采样，不额外保留一张完整原图 canvas。 */
  function makeThumbFromData(data, width, height, snap){
    const sourceWidth = snap.frames > 1 ? snap.frameWidth : width;
    const sourceHeight = snap.frames > 1 ? snap.frameHeight : height;
    const size = thumbSize(sourceWidth, sourceHeight);
    const thumb = document.createElement('canvas');
    thumb.width = size.width;
    thumb.height = size.height;
    const ctx = thumb.getContext('2d', { willReadFrequently:true });
    if(!ctx) return '';
    let imageData = null;
    if(typeof ctx.createImageData === 'function'){
      imageData = ctx.createImageData(size.width, size.height);
    }else if(typeof ImageData === 'function'){
      imageData = new ImageData(size.width, size.height);
    }
    if(!imageData) return '';
    for(let y = 0; y < size.height; y++){
      const sy = Math.min(sourceHeight - 1, Math.floor(y * sourceHeight / size.height));
      for(let x = 0; x < size.width; x++){
        const sx = Math.min(sourceWidth - 1, Math.floor(x * sourceWidth / size.width));
        const from = (sy * width + sx) * 4;
        const to = (y * size.width + x) * 4;
        imageData.data[to] = data[from];
        imageData.data[to + 1] = data[from + 1];
        imageData.data[to + 2] = data[from + 2];
        imageData.data[to + 3] = data[from + 3];
      }
    }
    ctx.putImageData(imageData, 0, 0);
    return thumb.toDataURL('image/png');
  }

  function nextPreviewId(){
    previewSeq++;
    return 'mcp-tex-' + Date.now().toString(36) + '-' + previewSeq.toString(36);
  }

  function assertSnapshotUsable(snap){
    if(!snap || snap.invalidated){
      throw fail('PW_MCP_REVOKED', '纹理上下文快照已撤销，请重新调用 context()。');
    }
    if(!snapshotFresh(snap)){
      invalidateSnapshot();
      throw fail('PW_MCP_STALE', '纹理上下文快照已过期，请重新调用 context()。');
    }
    const tab = snap.tab;
    if(!isTabOpen(tab) || getActiveTab() !== tab || tab._frame !== snap.frame){
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '当前纹理来源已切换或画布已关闭，请重新调用 context()。');
    }
    if(tab._textureReady === false){
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '纹理画布已重新载入，请重新调用 context()。');
    }
    if(!!tab._dirty !== snap.dirty
      || (Number(tab._modEditRevision) || 0) !== snap.modRevision){
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '纹理在读取上下文后发生了修改，请重新调用 context()。');
    }
    const payload = tab.payload || {};
    if((payload.full || null) !== snap.cardFullRef || (payload.mcmeta || null) !== snap.cardMetaRef){
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '纹理卡片已在读取上下文后更新，请重新调用 context()。');
    }
    const win = tab._frame && tab._frame.contentWindow;
    const CT = win && win.CT;
    if(!CT){
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '纹理画布已不可用，请重新调用 context()。');
    }
    if(typeof CT.isBusy === 'function' && CT.isBusy()){
      throw fail('PW_MCP_BUSY', '画布正在绘制或存在浮动选区。请先完成或取消当前操作。');
    }
    try{
      const size = CT.getSize();
      if(!size || Number(size.w) !== snap.frameWidth || Number(size.h) !== snap.frameHeight
        || Number(size.frames == null ? 1 : size.frames) !== snap.frames){
        invalidateSnapshot();
        throw fail('PW_MCP_SOURCE_CHANGED', '纹理尺寸已变化，请重新调用 context()。');
      }
    }catch(error){
      if(error && error.code) throw error;
      invalidateSnapshot();
      throw fail('PW_MCP_SOURCE_CHANGED', '纹理画布状态已变化，请重新调用 context()。');
    }
  }

  async function preview(args){
    if(!args || typeof args !== 'object' || Array.isArray(args)){
      throw fail('PW_MCP_INVALID_ARGS', 'preview 参数必须是 {sourceId, variants}。');
    }
    const unknown = Object.keys(args).filter(key => key !== 'sourceId' && key !== 'variants');
    if(unknown.length){
      throw fail('PW_MCP_INVALID_ARGS', 'preview 不接受未知参数：' + unknown.join(', '));
    }
    const snap = snapshot;
    if(!snap){
      throw fail('PW_MCP_NO_CONTEXT', '还没有可用的纹理快照。请先调用 context()。');
    }
    if(args.sourceId !== snap.sourceId){
      throw fail('PW_MCP_SOURCE_CHANGED', 'sourceId 与当前上下文不一致，请重新调用 context()。');
    }
    const variants = normalizeVariants(args.variants);
    assertSnapshotUsable(snap);

    const startEpoch = contextEpoch;
    const startSnapshot = snap;
    const previewId = nextPreviewId();
    const pending = [];
    /* 原图缩略图只用于本地并排对照，不进入 context / preview 回包。 */
    const originalThumb = makeThumbFromData(snap.data, snap.width, snap.height, snap);

    for(let i = 0; i < variants.length; i++){
      if(contextEpoch !== startEpoch || snapshot !== startSnapshot || startSnapshot.invalidated){
        throw fail('PW_MCP_REVOKED', '纹理上下文已在生成候选时撤销，候选未保存。');
      }
      const variant = variants[i];
      const data = applyMapping(snap.data, mappingLookup(variant.mapping));
      const canvas = makeCanvas(data, snap.width, snap.height);
      const dataURL = canvas.toDataURL('image/png');
      if(typeof dataURL !== 'string' || !dataURL.startsWith('data:image/png')){
        throw fail('PW_MCP_UNAVAILABLE', '第 ' + (i + 1) + ' 个候选无法生成 PNG。');
      }
      pending.push({
        index: i,
        name: variant.name,
        mappingCount: variant.mappingCount,
        pairs: variant.pairs.slice(),
        sourceId: snap.sourceId,
        sourceName: snap.name,
        width: snap.width,
        height: snap.height,
        frameWidth: snap.frameWidth,
        frameHeight: snap.frameHeight,
        frames: snap.frames,
        texSize: { w:snap.frameWidth, h:snap.frameHeight, frames:snap.frames },
        /* 内存候选共享同一份完整 mcmeta；只有打开临时画布时再复制。 */
        mcmeta: snap.fullMcmeta,
        dataURL,
        thumb: makeThumb(canvas, snap),
        originalThumb
      });
    }

    if(contextEpoch !== startEpoch || snapshot !== startSnapshot || startSnapshot.invalidated){
      throw fail('PW_MCP_REVOKED', '纹理上下文已在生成候选时撤销，候选未保存。');
    }

    /* 全部候选都成功后才替换面板内容，避免半批候选出现。 */
    candidates = pending;
    currentPreviewId = previewId;
    selectedIndex = 0;
    try{
      ensureUI();
      renderPanel();
      updateBadge();
    }catch(_){}
    announce('preview');
    notify('MCP 已生成 ' + pending.length + ' 个配色候选（未写入原纹理）。' +
      '点击右下角「MCP 配色候选」查看。');
    return { previewId, count: pending.length };
  }

  /* ---------------- 候选面板 ---------------- */
  function bindPanelEvents(){
    if(!panel || panelEventsBound) return;
    panelEventsBound = true;
    panel.addEventListener('click', event => {
      const target = event.target;
      if(!target || typeof target.closest !== 'function') return;
      if(target.closest('[data-mcp-close]')){
        closePanel();
        return;
      }
      const openButton = target.closest('[data-mcp-open]');
      if(openButton){
        const index = Number(openButton.dataset.mcpOpen);
        openCandidate(index).catch(error => {
          notify('打开临时画布失败：' + ((error && error.message) || error));
        });
        return;
      }
      const card = target.closest('[data-mcp-index]');
      if(card){
        const index = Number(card.dataset.mcpIndex);
        if(Number.isInteger(index) && index >= 0 && index < candidates.length){
          selectedIndex = index;
          renderPanel();
        }
      }
    });
    panel.addEventListener('keydown', event => {
      if(event.key === 'Escape') closePanel();
    });
  }

  function ensureUI(){
    if(!HAS_DOCUMENT || typeof document.createElement !== 'function') return false;
    if(panel && badge) return true;
    const host = document.body || document.documentElement;
    if(!host || typeof host.appendChild !== 'function') return false;
    if(!panel){
      panel = document.createElement('aside');
      panel.id = 'pwMcpPreviewPanel';
      panel.className = 'pw-mcp-tex-panel';
      panel.hidden = true;
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'false');
      panel.setAttribute('aria-label', 'MCP 配色候选');
      host.appendChild(panel);
      bindPanelEvents();
    }
    if(!badge){
      badge = document.createElement('button');
      badge.id = 'pwMcpPreviewBadge';
      badge.type = 'button';
      badge.className = 'pw-mcp-tex-badge';
      badge.hidden = true;
      badge.addEventListener('click', () => open());
      host.appendChild(badge);
    }
    return true;
  }

  function candidateSourceLine(){
    const first = candidates[0];
    if(first){
      return {
        name: first.sourceName || first.sourceId,
        detail: first.width + '×' + first.height + ' · 每帧 ' +
          first.frameWidth + '×' + first.frameHeight + ' · ' + first.frames + ' 帧'
      };
    }
    if(snapshot){
      return {
        name: snapshot.name || snapshot.sourceId,
        detail: snapshot.width + '×' + snapshot.height + ' · 每帧 ' +
          snapshot.frameWidth + '×' + snapshot.frameHeight + ' · ' + snapshot.frames + ' 帧'
      };
    }
    return null;
  }

  function emptyStateHTML(){
    let hint = '还没有配色候选。请让外部 Agent 先读取当前纹理画布上下文，再提交 1–4 个换色候选。';
    try{
      const tab = getActiveTab();
      if(tab && tab.kind === 'mod-workspace'){
        hint = '当前在模组工作区列表。请先双击选中纹理打开画布，再读取上下文；' +
          '第一版不会从列表直接读取磁盘或草稿像素。';
      }
    }catch(_){}
    const source = candidateSourceLine();
    return '<div class="pw-mcp-tex-empty">' +
      '<b>等待配色候选</b>' +
      '<p>' + escapeHTML(hint) + '</p>' +
      (source ? '<p class="pw-mcp-tex-source">当前快照：<strong>' + escapeHTML(source.name) +
        '</strong><span>' + escapeHTML(source.detail) + '</span></p>' : '') +
      '</div>';
  }

  function renderPanel(){
    if(!panel) return;
    const source = candidateSourceLine();
    let body;
    if(!candidates.length){
      body = emptyStateHTML();
    }else{
      const selected = candidates[Math.max(0, Math.min(selectedIndex, candidates.length - 1))] || candidates[0];
      const cards = candidates.map((candidate, index) =>
        '<button type="button" class="pw-mcp-tex-card' +
          (index === selectedIndex ? ' is-selected' : '') +
          '" data-mcp-index="' + index + '" aria-pressed="' + (index === selectedIndex ? 'true' : 'false') + '">' +
          '<span class="pw-mcp-tex-thumb"><img src="' + escapeHTML(candidate.thumb) + '" alt=""></span>' +
          '<span class="pw-mcp-tex-card-name">' + escapeHTML(candidate.name) + '</span>' +
          '<span class="pw-mcp-tex-card-meta">' + candidate.mappingCount + ' 个映射 · ' +
            candidate.frames + ' 帧</span>' +
        '</button>'
      ).join('');
      body =
        '<div class="pw-mcp-tex-source">来源：<strong>' + escapeHTML(source ? source.name : '') +
          '</strong><span>' + escapeHTML(source ? source.detail : '') + '</span></div>' +
        '<div class="pw-mcp-tex-grid">' + cards + '</div>' +
        '<div class="pw-mcp-tex-detail">' +
          '<div class="pw-mcp-tex-compare">' +
            '<figure class="pw-mcp-tex-compare-item">' +
              '<figcaption>原图</figcaption>' +
              '<span class="pw-mcp-tex-preview"><img src="' +
                escapeHTML(selected.originalThumb || selected.thumb) + '" alt="原图"></span>' +
            '</figure>' +
            '<figure class="pw-mcp-tex-compare-item">' +
              '<figcaption>候选</figcaption>' +
              '<span class="pw-mcp-tex-preview"><img src="' + escapeHTML(selected.thumb) + '" alt="候选"></span>' +
            '</figure>' +
          '</div>' +
          '<div class="pw-mcp-tex-detail-text">' +
            '<b>' + escapeHTML(selected.name) + '</b>' +
            '<span>' + selected.width + '×' + selected.height + ' · 每帧 ' +
              selected.frameWidth + '×' + selected.frameHeight + ' · ' + selected.frames + ' 帧 · ' +
              selected.mappingCount + ' 个映射</span>' +
            '<span>' + selected.pairs.slice(0, 4).map(pair =>
              '<i style="background:' + escapeHTML(pair[0]) + '"></i>' +
              '<em>→</em><i style="background:' + escapeHTML(pair[1]) + '"></i>'
            ).join(' ') + (selected.mappingCount > 4 ? ' …' : '') + '</span>' +
          '</div>' +
        '</div>';
    }
    panel.innerHTML =
      '<div class="pw-mcp-tex-head">' +
        '<b>MCP 配色候选</b>' +
        '<span class="pw-mcp-tex-count">' + candidates.length + ' / ' + MAX_VARIANTS + '</span>' +
        '<button type="button" class="pw-mcp-tex-close" data-mcp-close aria-label="关闭候选面板">×</button>' +
      '</div>' +
      '<div class="pw-mcp-tex-body">' + body + '</div>' +
      '<div class="pw-mcp-tex-foot">' +
        (candidates.length
          ? '<button type="button" class="btn sm pri" data-mcp-open="' + selectedIndex + '">打开临时画布</button>'
          : '') +
        '<span>不会自动写回原纹理；只有在画布里手动「保存为新卡片」才会入库。</span>' +
      '</div>';
  }

  function updateBadge(){
    if(!badge) return;
    const count = candidates.length;
    badge.hidden = count === 0 || !!(panel && !panel.hidden);
    if(!badge.hidden){
      badge.innerHTML = '<span>MCP 配色候选</span><b>' + count + '</b>';
      badge.setAttribute('aria-label', '打开 MCP 配色候选面板，共 ' + count + ' 个');
    }
  }

  function open(){
    if(!ensureUI() || !panel) return false;
    panel.hidden = false;
    selectedIndex = Math.max(0, Math.min(selectedIndex, Math.max(0, candidates.length - 1)));
    renderPanel();
    updateBadge();
    return true;
  }

  function closePanel(){
    if(panel) panel.hidden = true;
    updateBadge();
  }

  async function openCandidate(index){
    const i = Number(index);
    if(!Number.isInteger(i) || i < 0 || i >= candidates.length){
      throw fail('PW_MCP_INVALID_ARGS', '找不到这个配色候选。');
    }
    const candidate = candidates[i];
    if(typeof openTemporaryTexture !== 'function'){
      throw fail('PW_MCP_UNAVAILABLE', '当前页面无法打开临时画布。');
    }
    const result = await openTemporaryTexture({
      name: candidate.name,
      url: candidate.dataURL,
      mcmeta: openMcmeta(candidate.mcmeta),
      texSize: { w:candidate.frameWidth, h:candidate.frameHeight, frames:candidate.frames },
      anim: candidate.frames > 1
    });
    if(result) closePanel();
    return result;
  }

  function count(){
    return candidates.length;
  }

  function revoke(){
    const hadSnapshot = !!snapshot;
    invalidateSnapshot();
    announce('revoke');
    return { revoked: hadSnapshot, count: candidates.length };
  }

  function announce(reason){
    if(!HAS_DOCUMENT || typeof document.dispatchEvent !== 'function') return;
    const detail = {
      count: candidates.length,
      previewId: currentPreviewId,
      sourceId: (candidates[0] && candidates[0].sourceId) || (snapshot && snapshot.sourceId) || '',
      reason
    };
    try{
      let event = null;
      if(typeof CustomEvent === 'function'){
        event = new CustomEvent('pw-mcp-previews-change', { detail });
      }else if(typeof Event === 'function'){
        event = new Event('pw-mcp-previews-change');
        try{ event.detail = detail; }catch(_){}
      }
      if(event) document.dispatchEvent(event);
    }catch(_){}
  }

  /* 编辑器第一次变脏时会让当前快照失效；context() 会重新拍摄。 */
  try{
    if(typeof window !== 'undefined' && typeof window.addEventListener === 'function'){
      window.addEventListener('message', event => {
        const data = event && event.data;
        if(!data || data.__pwCtex !== 1 || data.type !== 'dirty') return;
        if(snapshot && snapshot.frameWindow === event.source) snapshot.invalidated = true;
      });
    }
  }catch(_){}

  const API = { context, preview, open, revoke, count, openCandidate, close:closePanel };
  try{ window.PWMcpTexturePreview = API; }catch(_){}
  return API;
})();

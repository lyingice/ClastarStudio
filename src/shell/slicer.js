/* ============================================================
   大图拆卡（Atlas Slicer）
   ------------------------------------------------------------
   把单张大画布纹理（图集 / 精灵表 / 一画布多贴图）批量拆解为：
   1) 独立平面纹理卡片（支持规则网格、智能连通抠岛、合并相邻格、尺寸规整、导出 ZIP）
   2) 3D 方块卡片（支持单格/2格柱状/3格顶侧底/6格六面自动配对与手动槽位指派）
   ============================================================ */
const PWSlicer = (() => {
  const MAX_SLICES = 512;

  /* ---------------- 纯算法核心（可供单元测试直接调用） ---------------- */
  function clampInt(v, min, max, fallback){
    const n = Math.floor(Number(v));
    if(!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }
  function regionHasOpaque(rgba, imgW, imgH, x, y, w, h, alphaThreshold = 8){
    const x0 = Math.max(0, x), y0 = Math.max(0, y);
    const x1 = Math.min(imgW, x + w), y1 = Math.min(imgH, y + h);
    for(let yy = y0; yy < y1; yy++){
      let idx = (yy * imgW + x0) * 4 + 3;
      for(let xx = x0; xx < x1; xx++, idx += 4){
        if(rgba[idx] >= alphaThreshold) return true;
      }
    }
    return false;
  }
  function formatSliceName(pattern, vars){
    const base = String(vars.base || 'atlas').trim().replace(/[\\/:*?"<>|]/g, '_') || 'atlas';
    const raw = String(pattern || '{base}_{index}')
      .replace(/\{base\}/g, base)
      .replace(/\{index\}/g, String(vars.index ?? 1))
      .replace(/\{row\}/g, String(vars.row ?? 0))
      .replace(/\{col\}/g, String(vars.col ?? 0));
    return raw.trim().replace(/[\\/:*?"<>|]+/g, '_').slice(0, 64) || (base + '_' + (vars.index ?? 1));
  }
  function sliceGrid(rgba, imgW, imgH, opts = {}){
    const cellW = clampInt(opts.cellW, 1, Math.max(1, imgW), 16);
    const cellH = clampInt(opts.cellH, 1, Math.max(1, imgH), 16);
    const offsetX = clampInt(opts.offsetX, 0, Math.max(0, imgW - 1), 0);
    const offsetY = clampInt(opts.offsetY, 0, Math.max(0, imgH - 1), 0);
    const gapX = clampInt(opts.gapX, 0, 512, 0);
    const gapY = clampInt(opts.gapY, 0, 512, 0);
    const skipEmpty = opts.skipEmpty !== false;
    const stepX = cellW + gapX;
    const stepY = cellH + gapY;
    const out = [];
    let row = 0;
    for(let y = offsetY; y + cellH <= imgH && out.length < MAX_SLICES; y += stepY, row++){
      let col = 0;
      for(let x = offsetX; x + cellW <= imgW && out.length < MAX_SLICES; x += stepX, col++){
        if(skipEmpty && rgba && !regionHasOpaque(rgba, imgW, imgH, x, y, cellW, cellH)) continue;
        const idx = out.length + 1;
        out.push({
          id:'s_' + idx + '_' + x + '_' + y,
          index:idx, row, col, x, y, w:cellW, h:cellH,
          enabled:true, customName:''
        });
      }
    }
    return out;
  }
  function sliceIslands(rgba, imgW, imgH, opts = {}){
    if(!rgba || imgW <= 0 || imgH <= 0) return [];
    const alphaThreshold = clampInt(opts.alphaThreshold, 1, 255, 8);
    const mergeGap = clampInt(opts.mergeGap, 0, 6, 1);
    const minPixels = clampInt(opts.minPixels, 1, 10000, 2);
    const n = imgW * imgH;
    const visited = new Uint8Array(n);
    const queue = new Int32Array(n);
    const boxes = [];
    const r = Math.max(1, mergeGap + 1);

    for(let start = 0; start < n; start++){
      if(visited[start] || rgba[start * 4 + 3] < alphaThreshold) continue;
      let qh = 0, qt = 0;
      queue[qt++] = start;
      visited[start] = 1;
      let minX = imgW, minY = imgH, maxX = 0, maxY = 0, count = 0;
      while(qh < qt){
        const cur = queue[qh++];
        const cy = Math.floor(cur / imgW), cx = cur - cy * imgW;
        count++;
        if(cx < minX) minX = cx;
        if(cx > maxX) maxX = cx;
        if(cy < minY) minY = cy;
        if(cy > maxY) maxY = cy;
        const y0 = Math.max(0, cy - r), y1 = Math.min(imgH - 1, cy + r);
        const x0 = Math.max(0, cx - r), x1 = Math.min(imgW - 1, cx + r);
        for(let ny = y0; ny <= y1; ny++){
          const rowOff = ny * imgW;
          for(let nx = x0; nx <= x1; nx++){
            const ni = rowOff + nx;
            if(visited[ni] || rgba[ni * 4 + 3] < alphaThreshold) continue;
            visited[ni] = 1;
            queue[qt++] = ni;
          }
        }
      }
      if(count >= minPixels){
        boxes.push({ x:minX, y:minY, w:maxX - minX + 1, h:maxY - minY + 1, pixels:count });
      }
    }
    /* 按行带从上到下、行内从左到右排序，符合视觉阅读习惯 */
    boxes.sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    for(const box of boxes){
      const band = rows.find(r => box.y < r.bottom && (box.y + box.h) > r.top);
      if(band){
        band.items.push(box);
        band.top = Math.min(band.top, box.y);
        band.bottom = Math.max(band.bottom, box.y + box.h);
      }else{
        rows.push({ top:box.y, bottom:box.y + box.h, items:[box] });
      }
    }
    const out = [];
    rows.forEach((band, ri) => {
      band.items.sort((a, b) => a.x - b.x || a.y - b.y);
      band.items.forEach((box, ci) => {
        if(out.length >= MAX_SLICES) return;
        const idx = out.length + 1;
        out.push({
          id:'i_' + idx + '_' + box.x + '_' + box.y,
          index:idx, row:ri, col:ci, x:box.x, y:box.y, w:box.w, h:box.h,
          enabled:true, customName:''
        });
      });
    });
    return out;
  }
  function mergeSlices(slices, selectedIds){
    const ids = new Set(Array.isArray(selectedIds) ? selectedIds : [...(selectedIds || [])]);
    const targets = slices.filter(s => ids.has(s.id));
    if(targets.length < 2) return slices.slice();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let firstIdx = -1;
    slices.forEach((s, i) => {
      if(ids.has(s.id)){
        if(firstIdx < 0) firstIdx = i;
        minX = Math.min(minX, s.x);
        minY = Math.min(minY, s.y);
        maxX = Math.max(maxX, s.x + s.w);
        maxY = Math.max(maxY, s.y + s.h);
      }
    });
    const merged = {
      id:'m_' + Date.now().toString(36) + '_' + minX + '_' + minY,
      index:1, row:targets[0].row, col:targets[0].col,
      x:minX, y:minY, w:maxX - minX, h:maxY - minY,
      enabled:true, customName:targets[0].customName || ''
    };
    const next = [];
    slices.forEach((s, i) => {
      if(i === firstIdx) next.push(merged);
      if(!ids.has(s.id)) next.push(s);
    });
    next.forEach((s, i) => { s.index = i + 1; });
    return next;
  }
  function resolveNormalizedSize(w, h, normMode){
    if(!normMode || normMode === 'keep') return { w, h };
    if(normMode === 'auto_pow2'){
      const m = Math.max(w, h);
      const target = m <= 16 ? 16 : m <= 32 ? 32 : m <= 64 ? 64 : m <= 128 ? 128 : m;
      return { w:target, h:target };
    }
    const fixed = clampInt(normMode, 8, 512, 16);
    return { w:Math.max(fixed, w), h:Math.max(fixed, h) };
  }
  function pairSlicesToBlocks(slices, rule, baseName){
    const active = (Array.isArray(slices) ? slices : []).filter(s => s && s.enabled !== false);
    const base = String(baseName || 'block').trim() || 'block';
    const out = [];
    if(rule === 'single'){
      active.forEach((s, i) => {
        out.push({
          id:'blk_' + (i + 1),
          name:s.customName || (base + '_block_' + (i + 1)),
          model:'cube',
          slots:{ all:s.id }
        });
      });
      return out;
    }
    if(rule === 'column2'){
      for(let i = 0; i < active.length; i += 2){
        const top = active[i], side = active[i + 1] || top;
        const n = Math.floor(i / 2) + 1;
        out.push({
          id:'blk_' + n,
          name:base + '_col_' + n,
          model:'column',
          slots:{ top:top.id, side:side.id }
        });
      }
      return out;
    }
    if(rule === 'tb_side3'){
      for(let i = 0; i < active.length; i += 3){
        const top = active[i];
        const side = active[i + 1] || top;
        const bottom = active[i + 2] || top;
        const n = Math.floor(i / 3) + 1;
        out.push({
          id:'blk_' + n,
          name:base + '_block_' + n,
          model:'tb_side',
          slots:{ top:top.id, side:side.id, bottom:bottom.id }
        });
      }
      return out;
    }
    if(rule === 'six6'){
      for(let i = 0; i < active.length; i += 6){
        const g = active.slice(i, i + 6);
        const fb = g[0];
        const n = Math.floor(i / 6) + 1;
        out.push({
          id:'blk_' + n,
          name:base + '_six_' + n,
          model:'six',
          slots:{
            top:g[0]?.id || fb.id,
            bottom:g[1]?.id || fb.id,
            north:g[2]?.id || g[1]?.id || fb.id,
            south:g[3]?.id || g[2]?.id || fb.id,
            east:g[4]?.id || g[2]?.id || fb.id,
            west:g[5]?.id || g[2]?.id || fb.id
          }
        });
      }
      return out;
    }
    return out;
  }

  /* ---------------- 浏览器端 Canvas 切片提取与 3D 等距方块缩略图 ---------------- */
  function extractSliceCanvas(im, slice, normMode, alignMode){
    const dstSize = resolveNormalizedSize(slice.w, slice.h, normMode);
    const cv = document.createElement('canvas');
    cv.width = dstSize.w; cv.height = dstSize.h;
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    let dx = 0, dy = 0;
    if(dstSize.w > slice.w) dx = Math.floor((dstSize.w - slice.w) / 2);
    if(dstSize.h > slice.h){
      dy = alignMode === 'bottom' ? (dstSize.h - slice.h) : Math.floor((dstSize.h - slice.h) / 2);
    }
    g.drawImage(im, slice.x, slice.y, slice.w, slice.h, dx, dy, slice.w, slice.h);
    return cv;
  }
  function renderIsoBlockThumb(slotCanvases, size = 96){
    const cv = document.createElement('canvas');
    cv.width = size; cv.height = size;
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    const topImg = slotCanvases.top || slotCanvases.all || slotCanvases.side;
    const leftImg = slotCanvases.south || slotCanvases.side || slotCanvases.all || topImg;
    const rightImg = slotCanvases.east || slotCanvases.side || slotCanvases.all || leftImg;
    if(!topImg && !leftImg && !rightImg) return cv;

    const r = size * 0.36;
    const dx = r * 0.866;
    const dy = r * 0.5;
    const cx = size * 0.5;
    const cy = size * 0.5;

    const drawQuad = (img, p0, p1, p2, shadeAlpha) => {
      if(!img) return;
      const iw = img.width || img.naturalWidth || 16;
      const ih = img.height || img.naturalHeight || 16;
      g.save();
      g.transform(
        (p1[0] - p0[0]) / iw, (p1[1] - p0[1]) / iw,
        (p2[0] - p0[0]) / ih, (p2[1] - p0[1]) / ih,
        p0[0], p0[1]
      );
      g.imageSmoothingEnabled = false;
      g.drawImage(img, 0, 0, iw, ih);
      if(shadeAlpha > 0){
        g.fillStyle = 'rgba(0,0,0,' + shadeAlpha + ')';
        g.fillRect(0, 0, iw, ih);
      }
      g.restore();
    };
    // 顶面菱形
    drawQuad(topImg, [cx, cy - 2 * dy], [cx + dx, cy - dy], [cx - dx, cy - dy], 0);
    // 左前侧面
    drawQuad(leftImg, [cx - dx, cy - dy], [cx, cy], [cx - dx, cy + dy], 0.16);
    // 右前侧面
    drawQuad(rightImg, [cx, cy], [cx + dx, cy - dy], [cx, cy + 2 * dy], 0.34);
    return cv;
  }

  /* ---------------- 工具页面与状态 ---------------- */
  const MODEL_SLOTS = {
    cube:['all'],
    column:['top', 'side'],
    tb_side:['top', 'side', 'bottom'],
    six:['top', 'bottom', 'north', 'south', 'east', 'west']
  };
  const SLOT_LABEL = {
    all:'全部六面', top:'顶面', side:'侧面', bottom:'底面',
    north:'北面', south:'南面', east:'东面', west:'西面'
  };

  function slicerState(t){
    if(t._slicer) return t._slicer;
    t._slicer = {
      sourceName:'', im:null, rgba:null, imgW:0, imgH:0,
      mode:'grid',
      cellW:16, cellH:16, offsetX:0, offsetY:0, gapX:0, gapY:0, skipEmpty:true,
      mergeGap:1, minPixels:2, normMode:'keep', alignMode:'center',
      outputKind:'texture',
      pattern:'{base}_{index}',
      blockRule:'tb_side3',
      targetWsId:'',
      targetCat:'大图拆卡',
      zoom:0,
      slices:[],
      selected:new Set(),
      sliceDataCache:new Map(),
      manualBlocks:[],
      activeManualSlot:null,
      busy:false
    };
    return t._slicer;
  }

  function open(opts = {}){
    if(typeof PWExtensions !== 'undefined' && !PWExtensions.isEnabled('atlas-slicer')){
      toast('「大图拆卡」已在设置里关闭');
      return;
    }
    const exist = S.tabs.find(t => t.kind === 'slicer');
    if(exist){
      activateTab(exist.id);
      if(opts && opts.dataUrl && exist._pane){
        loadSourceUrl(exist, exist._pane, opts.dataUrl, opts.name || '画布图集');
      }
      return;
    }
    newTab('slicer', '大图拆卡', opts && opts.dataUrl ? { dataUrl:opts.dataUrl, name:opts.name || '画布图集' } : null);
  }

  function pageHTML(){
    return `
    <div class="slicer-page">
      <div class="content-head rec-head sl-head">
        <div class="crumbs">
          <b>大图拆卡</b>
          <span>把大画布图集批量拆成独立纹理卡片或 3D 方块卡片</span>
        </div>
        <div class="tools">
          <button type="button" class="btn sm" id="slImportPng">导入本地 PNG</button>
          <button type="button" class="btn sm" id="slPickLib">从仓库挑选</button>
          <button type="button" class="btn sm" id="slExportZip" disabled>导出 PNG ZIP</button>
          <button type="button" class="btn pri" id="slCommit" disabled>写入工作区</button>
        </div>
      </div>
      <div class="sl-body">
        <aside class="sl-side sl-left">
          <section class="sl-block">
            <h3>1 · 拆解方式</h3>
            <div class="sl-seg" id="slModeSeg">
              <button type="button" class="on" data-sl-mode="grid">规则网格</button>
              <button type="button" data-sl-mode="islands">智能抠岛</button>
            </div>
            <div id="slGridOpts">
              <div class="sl-presets" id="slGridPresets">
                <button type="button" class="sl-mini" data-sl-cell="16">16×16</button>
                <button type="button" class="sl-mini" data-sl-cell="32">32×32</button>
                <button type="button" class="sl-mini" data-sl-cell="64">64×64</button>
              </div>
              <div class="sl-pair">
                <label class="sl-field">宽<input type="number" id="slCellW" min="1" max="1024" value="16"></label>
                <label class="sl-field">高<input type="number" id="slCellH" min="1" max="1024" value="16"></label>
              </div>
              <div class="sl-pair">
                <label class="sl-field">偏移 X<input type="number" id="slOffX" min="0" max="1024" value="0"></label>
                <label class="sl-field">偏移 Y<input type="number" id="slOffY" min="0" max="1024" value="0"></label>
              </div>
              <div class="sl-pair">
                <label class="sl-field">间距 X<input type="number" id="slGapX" min="0" max="256" value="0"></label>
                <label class="sl-field">间距 Y<input type="number" id="slGapY" min="0" max="256" value="0"></label>
              </div>
              <label class="sl-check"><input type="checkbox" id="slSkipEmpty" checked> 自动跳过全透明空格</label>
            </div>
            <div id="slIslandOpts" hidden>
              <div class="sl-pair">
                <label class="sl-field">邻近合并(px)<input type="number" id="slMergeGap" min="0" max="6" value="1"></label>
                <label class="sl-field">最小像素<input type="number" id="slMinPx" min="1" max="256" value="2"></label>
              </div>
              <label class="sl-field">输出画布规整
                <select id="slNormMode">
                  <option value="keep">保持外接框原尺寸</option>
                  <option value="16">规整到 16×16</option>
                  <option value="32">规整到 32×32</option>
                  <option value="64">规整到 64×64</option>
                  <option value="auto_pow2">自动向上对齐 (16/32/64)</option>
                </select>
              </label>
              <label class="sl-field">对齐方式
                <select id="slAlignMode">
                  <option value="center">居中对齐</option>
                  <option value="bottom">底部对齐（适合道具/植物）</option>
                </select>
              </label>
            </div>
          </section>

          <section class="sl-block">
            <h3>2 · 产出类型</h3>
            <div class="sl-seg" id="slOutKindSeg">
              <button type="button" class="on" data-sl-out="texture">平面纹理卡片</button>
              <button type="button" data-sl-out="block">3D 方块卡片</button>
            </div>
            <div id="slTexOutOpts">
              <label class="sl-field">命名模板<input id="slPattern" value="{base}_{index}" spellcheck="false"></label>
              <p class="sl-hint">占位符：<code>{base}</code> 图集名 · <code>{index}</code> 序号 · <code>{row}</code> 行 · <code>{col}</code> 列</p>
            </div>
            <div id="slBlockOutOpts" hidden>
              <label class="sl-field">方块配对规则
                <select id="slBlockRule">
                  <option value="single">单格 → 六面同图 (cube)</option>
                  <option value="column2">每 2 格 → 顶底 + 侧 (column)</option>
                  <option value="tb_side3" selected>每 3 格 → 顶 / 侧 / 底 (tb_side)</option>
                  <option value="six6">每 6 格 → 顶底北南东西 (six)</option>
                  <option value="manual">手动指派槽位</option>
                </select>
              </label>
              <div id="slManualControls" hidden>
                <button type="button" class="btn sm" id="slAddManualBlock" style="width:100%;justify-content:center">＋ 新增方块草稿</button>
                <p class="sl-hint">先点右侧某个方块的槽位，再点中间大画布上的切片即可完成绑定。</p>
              </div>
            </div>
          </section>

          <section class="sl-block">
            <h3>3 · 写入目标</h3>
            <label class="sl-field">目标工作区<select id="slTargetWs"></select></label>
            <label class="sl-field">大类别名称<input id="slTargetCat" value="大图拆卡" maxlength="32"></label>
            <div class="sl-summary" id="slSummary">尚未载入大画布</div>
          </section>
        </aside>

        <section class="sl-center">
          <div class="sl-stage-bar">
            <span id="slSrcInfo">拖入 PNG 大图，或点右上角「从仓库挑选」</span>
            <div class="sl-stage-acts">
              <button type="button" class="sl-mini" id="slMultiToggle" title="开启后可直接点选多个切片（触屏设备免按 Shift）">多选</button>
              <button type="button" class="sl-mini" id="slSelectAll">全选</button>
              <button type="button" class="sl-mini" id="slSelectNone">取消选</button>
              <button type="button" class="sl-mini" id="slMergeSel" disabled title="将多选的相邻切片合并成一个整体（适合 16×32 门/高草）">合并选中格</button>
              <button type="button" class="sl-mini" id="slResetSlices">重新切分</button>
              <select id="slZoom" class="sl-zoom" aria-label="画布缩放">
                <option value="0">适应视图</option>
                <option value="1">1×</option>
                <option value="2">2×</option>
                <option value="4">4×</option>
                <option value="8">8×</option>
              </select>
            </div>
          </div>
          <div class="sl-canvas-wrap" id="slCanvasWrap">
            <canvas id="slCanvas"></canvas>
            <div class="sl-empty" id="slEmpty">
              <b>拖入一张大画布 PNG 开始拆卡</b>
              <p>适合把 128×128、256×256 或任意大图上的多枚 16× / 32× 贴图一键拆分成独立卡片，或直接拼装成 3D 方块卡片。</p>
              <div class="sl-empty-btns">
                <button type="button" class="btn pri sm" id="slEmptyPng">选择 PNG 文件</button>
                <button type="button" class="btn sm" id="slEmptyLib">从仓库挑选纹理</button>
              </div>
            </div>
          </div>
          <div class="sl-stage-foot">单击选切片（Shift 或点「多选」可合并相邻格） · 右键或在右侧列表切换启用 / 跳过</div>
        </section>

        <aside class="sl-side sl-right">
          <div class="sl-block sl-out-block">
            <div class="sl-out-head">
              <h3 id="slOutTitle">产出预览</h3>
              <span id="slOutCount">0</span>
            </div>
            <div class="sl-out-list" id="slOutList">
              <div class="sl-empty-small">载入大图后这里会实时预览所有待生成的卡片</div>
            </div>
          </div>
        </aside>
      </div>
      <input type="file" id="slFileInput" accept="image/png,image/webp,image/jpeg,image/gif" hidden>
    </div>`;
  }

  function populateWorkspaces(t, pane){
    const st = slicerState(t);
    const sel = pane.querySelector('#slTargetWs');
    if(!sel) return;
    const list = typeof projectWorkspaces === 'function' ? projectWorkspaces() : WS.filter(w => !w.assetLibrary);
    if(!list.length){
      sel.innerHTML = '<option value="">请先新建创作工作区</option>';
      st.targetWsId = '';
      return;
    }
    const cur = currentWS();
    if(!st.targetWsId || !list.some(w => w.id === st.targetWsId)){
      st.targetWsId = (cur && !cur.assetLibrary) ? cur.id : list[0].id;
    }
    sel.innerHTML = list.map(w => `<option value="${esc(w.id)}"${w.id === st.targetWsId ? ' selected' : ''}>${esc(w.name)}</option>`).join('');
    sel.value = st.targetWsId;
  }

  function getSliceCanvas(st, slice){
    if(!st.im || !slice) return null;
    const norm = st.mode === 'islands' ? st.normMode : 'keep';
    const key = [slice.id, slice.x, slice.y, slice.w, slice.h, norm, st.alignMode].join('|');
    if(st.sliceDataCache.has(key)) return st.sliceDataCache.get(key);
    const cv = extractSliceCanvas(st.im, slice, norm, st.alignMode);
    st.sliceDataCache.set(key, cv);
    return cv;
  }

  function rebuildSlices(t, pane){
    const st = slicerState(t);
    st.selected.clear();
    st.sliceDataCache.clear();
    if(!st.im || !st.rgba){
      st.slices = [];
      renderAll(t, pane);
      return;
    }
    if(st.mode === 'grid'){
      st.slices = sliceGrid(st.rgba, st.imgW, st.imgH, {
        cellW:st.cellW, cellH:st.cellH, offsetX:st.offsetX, offsetY:st.offsetY,
        gapX:st.gapX, gapY:st.gapY, skipEmpty:st.skipEmpty
      });
    }else{
      st.slices = sliceIslands(st.rgba, st.imgW, st.imgH, {
        mergeGap:st.mergeGap, minPixels:st.minPixels
      });
    }
    renderAll(t, pane);
  }

  function currentBlockPlans(st){
    const base = st.sourceName.replace(/\.[^.]+$/, '') || 'atlas';
    if(st.blockRule === 'manual') return st.manualBlocks;
    return pairSlicesToBlocks(st.slices, st.blockRule, base);
  }

  function drawCanvas(t, pane){
    const st = slicerState(t);
    const cv = pane.querySelector('#slCanvas');
    const wrap = pane.querySelector('#slCanvasWrap');
    const empty = pane.querySelector('#slEmpty');
    if(!cv || !wrap) return;
    if(empty) empty.hidden = !!st.im;
    if(!st.im){
      cv.width = 1; cv.height = 1;
      return;
    }
    const maxW = Math.max(240, wrap.clientWidth - 24);
    const maxH = Math.max(200, wrap.clientHeight - 24);
    const autoScale = Math.max(1, Math.min(8, Math.floor(Math.min(maxW / st.imgW, maxH / st.imgH)) || Math.min(maxW / st.imgW, maxH / st.imgH)));
    const scale = st.zoom > 0 ? st.zoom : autoScale;
    st._drawScale = scale;
    const cw = Math.max(1, Math.round(st.imgW * scale));
    const ch = Math.max(1, Math.round(st.imgH * scale));
    if(cv.width !== cw || cv.height !== ch){ cv.width = cw; cv.height = ch; }
    const g = cv.getContext('2d');
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, cw, ch);
    for(let y = 0; y < ch; y += 12) for(let x = 0; x < cw; x += 12){
      g.fillStyle = ((x / 12 | 0) + (y / 12 | 0)) % 2 ? '#2b2b2b' : '#212121';
      g.fillRect(x, y, 12, 12);
    }
    g.drawImage(st.im, 0, 0, st.imgW, st.imgH, 0, 0, cw, ch);

    st.slices.forEach(s => {
      const rx = s.x * scale, ry = s.y * scale, rw = s.w * scale, rh = s.h * scale;
      const isSel = st.selected.has(s.id);
      g.save();
      if(!s.enabled){
        g.fillStyle = 'rgba(0,0,0,0.45)';
        g.fillRect(rx, ry, rw, rh);
        g.setLineDash([4, 3]);
        g.strokeStyle = 'rgba(180,180,180,0.5)';
        g.lineWidth = 1;
        g.strokeRect(rx + 0.5, ry + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));
      }else{
        if(isSel){
          g.fillStyle = 'rgba(111,194,68,0.24)';
          g.fillRect(rx, ry, rw, rh);
        }
        g.strokeStyle = isSel ? '#8ff25c' : '#58b434';
        g.lineWidth = isSel ? 2 : 1;
        g.strokeRect(rx + 0.5, ry + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));
      }
      if(rw >= 18 && rh >= 16){
        const lbl = String(s.index);
        g.font = 'bold 10px ui-monospace,Consolas,monospace';
        const tw = g.measureText(lbl).width + 6;
        g.fillStyle = isSel ? '#4c9a2a' : (s.enabled ? 'rgba(18,18,18,0.82)' : 'rgba(40,40,40,0.75)');
        g.fillRect(rx + 1, ry + 1, tw, 13);
        g.fillStyle = s.enabled ? '#f2f2f2' : '#999';
        g.textBaseline = 'top';
        g.fillText(lbl, rx + 4, ry + 2);
      }
      g.restore();
    });
  }

  function renderOutputList(t, pane){
    const st = slicerState(t);
    const listEl = pane.querySelector('#slOutList');
    const countEl = pane.querySelector('#slOutCount');
    const titleEl = pane.querySelector('#slOutTitle');
    const summaryEl = pane.querySelector('#slSummary');
    const commitBtn = pane.querySelector('#slCommit');
    const zipBtn = pane.querySelector('#slExportZip');
    const mergeBtn = pane.querySelector('#slMergeSel');
    if(mergeBtn) mergeBtn.disabled = st.selected.size < 2;
    if(!listEl) return;

    const enabledSlices = st.slices.filter(s => s.enabled);
    const base = st.sourceName.replace(/\.[^.]+$/, '') || 'atlas';

    if(!st.im){
      if(countEl) countEl.textContent = '0';
      if(commitBtn) commitBtn.disabled = true;
      if(zipBtn) zipBtn.disabled = true;
      if(summaryEl) summaryEl.textContent = '尚未载入大画布';
      listEl.innerHTML = '<div class="sl-empty-small">载入大图后这里会实时预览所有待生成的卡片</div>';
      return;
    }

    if(st.outputKind === 'texture'){
      if(titleEl) titleEl.textContent = '平面纹理卡片';
      if(countEl) countEl.textContent = String(enabledSlices.length);
      if(commitBtn) commitBtn.disabled = !enabledSlices.length;
      if(zipBtn) zipBtn.disabled = !enabledSlices.length;
      if(summaryEl) summaryEl.textContent = `源图 ${st.imgW}×${st.imgH} · 有效切片 ${enabledSlices.length} / ${st.slices.length}`;
      if(!st.slices.length){
        listEl.innerHTML = '<div class="sl-empty-small">当前参数下没有非空切片，请调整尺寸或切分模式</div>';
        return;
      }
      listEl.innerHTML = st.slices.map(s => {
        const name = s.customName || formatSliceName(st.pattern, { base, index:s.index, row:s.row, col:s.col });
        const dstSize = resolveNormalizedSize(s.w, s.h, st.mode === 'islands' ? st.normMode : 'keep');
        return `<div class="sl-out-item${s.enabled ? '' : ' off'}${st.selected.has(s.id) ? ' sel' : ''}" data-sl-item="${esc(s.id)}">
          <canvas width="40" height="40" data-sl-thumb="${esc(s.id)}"></canvas>
          <div class="sl-out-info">
            <input class="sl-name-in" data-sl-rename="${esc(s.id)}" value="${esc(name)}" spellcheck="false" title="点击修改该切片名称">
            <span>#${s.index} · ${dstSize.w}×${dstSize.h} · (${s.x},${s.y})</span>
          </div>
          <button type="button" class="sl-mini" data-sl-toggle="${esc(s.id)}" title="切换启用 / 跳过">${s.enabled ? '✓' : '×'}</button>
        </div>`;
      }).join('');
      st.slices.forEach(s => {
        const th = listEl.querySelector('[data-sl-thumb="' + s.id.replace(/["\\]/g, '\\$&') + '"]');
        if(!th) return;
        const sc = getSliceCanvas(st, s);
        if(!sc) return;
        const g = th.getContext('2d');
        g.imageSmoothingEnabled = false;
        g.clearRect(0, 0, 40, 40);
        const k = Math.min(36 / sc.width, 36 / sc.height);
        g.drawImage(sc, (40 - sc.width * k) / 2, (40 - sc.height * k) / 2, sc.width * k, sc.height * k);
      });
    }else{
      if(titleEl) titleEl.textContent = '3D 方块卡片';
      const plans = currentBlockPlans(st);
      const byId = new Map(st.slices.map(s => [s.id, s]));
      if(countEl) countEl.textContent = String(plans.length);
      if(commitBtn) commitBtn.disabled = !plans.length;
      if(zipBtn) zipBtn.disabled = !enabledSlices.length;
      if(summaryEl) summaryEl.textContent = `源图 ${st.imgW}×${st.imgH} · 可拼装 ${plans.length} 张 3D 方块卡片`;
      if(!plans.length){
        listEl.innerHTML = st.blockRule === 'manual'
          ? '<div class="sl-empty-small">点左侧「＋ 新增方块草稿」，再把切片分配到顶/侧/底槽位</div>'
          : '<div class="sl-empty-small">当前没有可用于拼装方块的切片</div>';
        return;
      }
      listEl.innerHTML = plans.map((bp, bi) => {
        const slotKeys = MODEL_SLOTS[bp.model] || Object.keys(bp.slots);
        const slotHtml = slotKeys.map(sk => {
          const sid = bp.slots[sk];
          const sl = sid ? byId.get(sid) : null;
          const activeSlot = st.blockRule === 'manual' && st.activeManualSlot &&
            st.activeManualSlot.blockIdx === bi && st.activeManualSlot.slot === sk;
          return `<button type="button" class="sl-slot-tag${activeSlot ? ' picking' : ''}${sl ? ' filled' : ''}"
            data-sl-manual-slot="${bi}:${esc(sk)}" ${st.blockRule === 'manual' ? '' : 'disabled'}
            title="${esc(SLOT_LABEL[sk] || sk)}">${esc(SLOT_LABEL[sk] || sk)}${sl ? (' #' + sl.index) : ' · 空'}</button>`;
        }).join('');
        return `<div class="sl-blk-item" data-sl-blk="${bi}">
          <canvas width="56" height="56" data-sl-blk-thumb="${bi}"></canvas>
          <div class="sl-blk-body">
            <div class="sl-blk-top">
              <input class="sl-name-in" data-sl-blk-name="${bi}" value="${esc(bp.name)}" spellcheck="false" ${st.blockRule === 'manual' ? '' : 'readonly'}>
              ${st.blockRule === 'manual' ? `<select class="sl-blk-model" data-sl-blk-model="${bi}">
                <option value="cube"${bp.model === 'cube' ? ' selected' : ''}>全同</option>
                <option value="column"${bp.model === 'column' ? ' selected' : ''}>柱状</option>
                <option value="tb_side"${bp.model === 'tb_side' ? ' selected' : ''}>顶侧底</option>
                <option value="six"${bp.model === 'six' ? ' selected' : ''}>六面</option>
              </select><button type="button" class="sl-mini" data-sl-blk-del="${bi}" title="删除草稿">×</button>` : `<em class="sl-model-badge">${esc(bp.model)}</em>`}
            </div>
            <div class="sl-slot-row">${slotHtml}</div>
          </div>
        </div>`;
      }).join('');
      plans.forEach((bp, bi) => {
        const th = listEl.querySelector(`[data-sl-blk-thumb="${bi}"]`);
        if(!th) return;
        const slotCvs = Object.create(null);
        for(const [sk, sid] of Object.entries(bp.slots)){
          const s = byId.get(sid);
          if(s) slotCvs[sk] = getSliceCanvas(st, s);
        }
        const iso = renderIsoBlockThumb(slotCvs, 56);
        th.getContext('2d').drawImage(iso, 0, 0);
      });
    }
  }

  function renderAll(t, pane){
    const st = slicerState(t);
    const info = pane.querySelector('#slSrcInfo');
    if(info){
      info.textContent = st.im
        ? `${st.sourceName} · ${st.imgW}×${st.imgH} · ${st.slices.filter(s => s.enabled).length} 枚有效切片`
        : '拖入 PNG 大图，或点右上角「从仓库挑选」';
    }
    populateWorkspaces(t, pane);
    drawCanvas(t, pane);
    renderOutputList(t, pane);
  }

  function loadSourceUrl(t, pane, dataUrl, name){
    const st = slicerState(t);
    const im = new Image();
    im.onload = () => {
      st.im = im;
      st.sourceName = String(name || 'atlas.png');
      st.imgW = im.naturalWidth;
      st.imgH = im.naturalHeight;
      const tmp = document.createElement('canvas');
      tmp.width = st.imgW; tmp.height = st.imgH;
      const g = tmp.getContext('2d', { willReadFrequently:true });
      g.imageSmoothingEnabled = false;
      g.drawImage(im, 0, 0);
      st.rgba = g.getImageData(0, 0, st.imgW, st.imgH).data;
      st.manualBlocks = [];
      st.activeManualSlot = null;
      rebuildSlices(t, pane);
      toast(`已载入「${st.sourceName}」(${st.imgW}×${st.imgH})，识别到 ${st.slices.length} 枚切片`);
    };
    im.onerror = () => toast('图像载入失败');
    im.src = dataUrl;
  }

  function loadSourceFile(t, pane, file){
    if(!file) return;
    const fr = new FileReader();
    fr.onload = () => loadSourceUrl(t, pane, String(fr.result), file.name);
    fr.onerror = () => toast('文件读取失败');
    fr.readAsDataURL(file);
  }

  function openRepoPicker(t, pane){
    const assets = typeof recolorAllAssets === 'function'
      ? recolorAllAssets().filter(a => a && typeof a.data === 'string' && a.data.startsWith('data:image'))
      : [];
    if(!assets.length){ toast('仓库里还没有可拆分的纹理'); return; }
    const overlay = document.createElement('div');
    overlay.className = 'sl-picker-modal';
    overlay.innerHTML = `
      <div class="sl-picker-dlg">
        <div class="sl-picker-head">
          <b>从仓库挑选大画布纹理</b>
          <input id="slPickerQ" placeholder="搜索纹理名称…" autocomplete="off">
          <button type="button" class="sl-mini" id="slPickerClose">✕</button>
        </div>
        <div class="sl-picker-grid" id="slPickerGrid"></div>
      </div>`;
    const renderGrid = q => {
      const kw = String(q || '').trim().toLowerCase();
      const hits = assets.filter(a => !kw || (a.cardName + ' ' + a.wsName).toLowerCase().includes(kw)).slice(0, 120);
      overlay.querySelector('#slPickerGrid').innerHTML = hits.map(a => `
        <button type="button" class="sl-picker-card" data-pick-id="${esc(a.id)}">
          <img src="${a.data}" alt="">
          <b>${esc(a.cardName)}</b>
          <span>${esc(a.wsName || '')}</span>
        </button>`).join('') || '<div class="sl-empty-small">没有匹配的纹理</div>';
    };
    renderGrid('');
    overlay.querySelector('#slPickerQ').addEventListener('input', e => renderGrid(e.target.value));
    overlay.querySelector('#slPickerClose').onclick = () => overlay.remove();
    overlay.addEventListener('click', e => {
      if(e.target === overlay){ overlay.remove(); return; }
      const c = e.target.closest('[data-pick-id]');
      if(!c) return;
      const hit = assets.find(a => a.id === c.dataset.pickId);
      overlay.remove();
      if(hit) loadSourceUrl(t, pane, hit.data, hit.cardName);
    });
    pane.querySelector('.slicer-page').appendChild(overlay);
  }

  async function commitToWorkspace(t, pane){
    const st = slicerState(t);
    if(st.busy || !st.im) return;
    const list = typeof projectWorkspaces === 'function' ? projectWorkspaces() : WS.filter(w => !w.assetLibrary);
    const ws = list.find(w => w.id === st.targetWsId) || currentWS();
    if(!ws || ws.assetLibrary){ toast('请先选择一个创作工作区'); return; }
    const catName = String(st.targetCat || '').trim() || (st.outputKind === 'block' ? '拆卡方块' : '大图拆卡');
    const base = st.sourceName.replace(/\.[^.]+$/, '') || 'atlas';
    let cat = ws.cats.find(c => c.name === catName);
    let createdCat = false;
    if(!cat){
      cat = { id:uidWs(), name:catName, open:true, cards:[] };
      ws.cats.unshift(cat);
      createdCat = true;
    }
    const added = [];
    st.busy = true;
    try{
      if(st.outputKind === 'texture'){
        const targets = st.slices.filter(s => s.enabled);
        if(!targets.length){ toast('没有启用的切片可写入'); return; }
        for(const s of targets){
          const cv = getSliceCanvas(st, s);
          const full = cv.toDataURL('image/png');
          const thumbInfo = typeof makeThumbInfo === 'function' ? makeThumbInfo(cv, cv.width, cv.height) : { url:full, w:cv.width, h:cv.height };
          const name = s.customName || formatSliceName(st.pattern, { base, index:s.index, row:s.row, col:s.col });
          const card = {
            id:'sl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            name,
            meta:cv.width + '×' + cv.height + ' · 拆卡',
            badge:'拆卡',
            type:'item',
            thumb:thumbInfo.url, thumbW:thumbInfo.w, thumbH:thumbInfo.h, full
          };
          cat.cards.unshift(card);
          added.push(card);
        }
      }else{
        const plans = currentBlockPlans(st);
        const byId = new Map(st.slices.map(s => [s.id, s]));
        if(!plans.length){ toast('没有可写入的方块卡片'); return; }
        for(const bp of plans){
          const textures = Object.create(null);
          const slotCvs = Object.create(null);
          for(const [sk, sid] of Object.entries(bp.slots)){
            const s = byId.get(sid);
            if(!s) continue;
            const cv = getSliceCanvas(st, s);
            slotCvs[sk] = cv;
            textures[sk] = cv.toDataURL('image/png');
          }
          if(!Object.keys(textures).length) continue;
          const isoThumb = renderIsoBlockThumb(slotCvs, 96).toDataURL('image/png');
          const card = (typeof PWBlockAssets !== 'undefined' && PWBlockAssets.createBlockCardPayload)
            ? PWBlockAssets.createBlockCardPayload({ name:bp.name, model:bp.model, textures, thumb:isoThumb })
            : {
                id:'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
                name:bp.name, meta:'方块 · ' + bp.model, badge:'方块', type:'block',
                thumb:isoThumb, block:{ model:bp.model, textures }
              };
          cat.cards.unshift(card);
          added.push(card);
        }
      }
      if(!added.length){ toast('没有生成有效卡片'); return; }
      if(saveData() === false){
        cat.cards = cat.cards.filter(c => !added.includes(c));
        if(createdCat && !cat.cards.length) ws.cats = ws.cats.filter(c => c !== cat);
        toast('保存失败：本地存储空间不足');
        return;
      }
      renderWorkspaces();
      if(typeof refreshList === 'function' && document.getElementById('catList')) refreshList();
      renderStatus();
      toast(`已写入 ${added.length} 张${st.outputKind === 'block' ? '方块' : '纹理'}卡片到「${ws.name} / ${catName}」`);
    }catch(err){
      console.error(err);
      toast('写入工作区失败：' + (err.message || err));
    }finally{
      st.busy = false;
    }
  }

  async function exportSlicesZip(t, pane){
    const st = slicerState(t);
    if(st.busy || !st.im) return;
    const targets = st.slices.filter(s => s.enabled);
    if(!targets.length){ toast('没有启用的切片可导出'); return; }
    st.busy = true;
    try{
      const base = st.sourceName.replace(/\.[^.]+$/, '') || 'atlas';
      const files = [];
      const used = new Set();
      for(const s of targets){
        const cv = getSliceCanvas(st, s);
        const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
        if(!blob) continue;
        let name = (s.customName || formatSliceName(st.pattern, { base, index:s.index, row:s.row, col:s.col })) + '.png';
        let n = 2;
        while(used.has(name.toLowerCase())){
          name = name.replace(/\.png$/i, '_' + n + '.png');
          n++;
        }
        used.add(name.toLowerCase());
        files.push({ name, data:new Uint8Array(await blob.arrayBuffer()) });
      }
      const zip = PWArchive.create(files);
      PWArchive.download(zip, base + '-slices.zip');
      toast(`已导出 ${files.length} 张拆分 PNG`);
    }catch(err){
      toast('导出 ZIP 失败：' + (err.message || err));
    }finally{
      st.busy = false;
    }
  }

  function bind(t, pane){
    const st = slicerState(t);
    const q = s => pane.querySelector(s);
    const on = (el, ev, fn) => { if(el) el.addEventListener(ev, fn); };

    const openFile = () => q('#slFileInput')?.click();
    on(q('#slImportPng'), 'click', openFile);
    on(q('#slEmptyPng'), 'click', openFile);
    on(q('#slPickLib'), 'click', () => openRepoPicker(t, pane));
    on(q('#slEmptyLib'), 'click', () => openRepoPicker(t, pane));
    on(q('#slFileInput'), 'change', e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if(f) loadSourceFile(t, pane, f);
    });
    on(q('#slCommit'), 'click', () => commitToWorkspace(t, pane));
    on(q('#slExportZip'), 'click', () => exportSlicesZip(t, pane));

    /* 拖拽 PNG 进入 */
    const pageEl = q('.slicer-page');
    on(pageEl, 'dragover', e => {
      if(e.dataTransfer && [...e.dataTransfer.types].includes('Files')){
        e.preventDefault(); pageEl.classList.add('drop-on');
      }
    });
    on(pageEl, 'dragleave', e => {
      if(!pageEl.contains(e.relatedTarget)) pageEl.classList.remove('drop-on');
    });
    on(pageEl, 'drop', e => {
      pageEl.classList.remove('drop-on');
      const f = e.dataTransfer?.files?.[0];
      if(!f || !/^image\//.test(f.type)) return;
      e.preventDefault();
      loadSourceFile(t, pane, f);
    });

    /* 切分模式 */
    on(q('#slModeSeg'), 'click', e => {
      const b = e.target.closest('[data-sl-mode]'); if(!b) return;
      st.mode = b.dataset.slMode;
      q('#slModeSeg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      q('#slGridOpts').hidden = st.mode !== 'grid';
      q('#slIslandOpts').hidden = st.mode !== 'islands';
      rebuildSlices(t, pane);
    });
    on(q('#slGridPresets'), 'click', e => {
      const b = e.target.closest('[data-sl-cell]'); if(!b) return;
      const sz = +b.dataset.slCell || 16;
      st.cellW = sz; st.cellH = sz;
      q('#slCellW').value = String(sz);
      q('#slCellH').value = String(sz);
      rebuildSlices(t, pane);
    });
    const bindNum = (sel, key) => on(q(sel), 'change', e => {
      st[key] = parseInt(e.target.value, 10) || 0;
      rebuildSlices(t, pane);
    });
    bindNum('#slCellW', 'cellW');
    bindNum('#slCellH', 'cellH');
    bindNum('#slOffX', 'offsetX');
    bindNum('#slOffY', 'offsetY');
    bindNum('#slGapX', 'gapX');
    bindNum('#slGapY', 'gapY');
    bindNum('#slMergeGap', 'mergeGap');
    bindNum('#slMinPx', 'minPixels');
    on(q('#slSkipEmpty'), 'change', e => { st.skipEmpty = e.target.checked; rebuildSlices(t, pane); });
    on(q('#slNormMode'), 'change', e => { st.normMode = e.target.value; st.sliceDataCache.clear(); renderOutputList(t, pane); });
    on(q('#slAlignMode'), 'change', e => { st.alignMode = e.target.value; st.sliceDataCache.clear(); renderOutputList(t, pane); });

    /* 产出类型 */
    on(q('#slOutKindSeg'), 'click', e => {
      const b = e.target.closest('[data-sl-out]'); if(!b) return;
      st.outputKind = b.dataset.slOut;
      q('#slOutKindSeg').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      q('#slTexOutOpts').hidden = st.outputKind !== 'texture';
      q('#slBlockOutOpts').hidden = st.outputKind !== 'block';
      const catIn = q('#slTargetCat');
      if(catIn && (catIn.value === '大图拆卡' || catIn.value === '拆卡方块')){
        st.targetCat = st.outputKind === 'block' ? '拆卡方块' : '大图拆卡';
        catIn.value = st.targetCat;
      }
      renderOutputList(t, pane);
    });
    on(q('#slPattern'), 'input', e => { st.pattern = e.target.value || '{base}_{index}'; renderOutputList(t, pane); });
    on(q('#slBlockRule'), 'change', e => {
      st.blockRule = e.target.value;
      q('#slManualControls').hidden = st.blockRule !== 'manual';
      if(st.blockRule === 'manual' && !st.manualBlocks.length){
        st.manualBlocks.push({ id:'mblk_1', name:'自定义方块_1', model:'tb_side', slots:{} });
      }
      renderOutputList(t, pane);
    });
    on(q('#slAddManualBlock'), 'click', () => {
      const n = st.manualBlocks.length + 1;
      st.manualBlocks.push({ id:'mblk_' + n, name:'自定义方块_' + n, model:'tb_side', slots:{} });
      renderOutputList(t, pane);
    });
    on(q('#slTargetWs'), 'change', e => { st.targetWsId = e.target.value; });
    on(q('#slTargetCat'), 'input', e => { st.targetCat = e.target.value; });

    /* 舞台操作 */
    on(q('#slSelectAll'), 'click', () => { st.slices.forEach(s => { if(s.enabled) st.selected.add(s.id); }); renderAll(t, pane); });
    on(q('#slSelectNone'), 'click', () => { st.selected.clear(); renderAll(t, pane); });
    on(q('#slMergeSel'), 'click', () => {
      if(st.selected.size < 2) return;
      st.slices = mergeSlices(st.slices, st.selected);
      st.selected.clear();
      st.sliceDataCache.clear();
      renderAll(t, pane);
      toast('已合并选中的切片');
    });
    on(q('#slMultiToggle'), 'click', e => {
      st.multiMode = !st.multiMode;
      e.currentTarget.classList.toggle('on', st.multiMode);
    });
    on(q('#slResetSlices'), 'click', () => rebuildSlices(t, pane));
    on(q('#slZoom'), 'change', e => { st.zoom = Number(e.target.value) || 0; drawCanvas(t, pane); });

    /* 画布点击交互 */
    const cv = q('#slCanvas');
    if(cv){
      const hitSlice = e => {
        if(!st.im) return null;
        const r = cv.getBoundingClientRect();
        const px = (e.clientX - r.left) * st.imgW / Math.max(1, r.width);
        const py = (e.clientY - r.top) * st.imgH / Math.max(1, r.height);
        return st.slices.find(s => px >= s.x && px < s.x + s.w && py >= s.y && py < s.y + s.h) || null;
      };
      cv.addEventListener('contextmenu', e => {
        e.preventDefault();
        const hit = hitSlice(e);
        if(!hit) return;
        hit.enabled = !hit.enabled;
        if(!hit.enabled) st.selected.delete(hit.id);
        renderAll(t, pane);
      });
      cv.addEventListener('click', e => {
        const hit = hitSlice(e);
        if(!hit) return;
        if(st.outputKind === 'block' && st.blockRule === 'manual' && st.activeManualSlot){
          const bp = st.manualBlocks[st.activeManualSlot.blockIdx];
          if(bp){
            bp.slots[st.activeManualSlot.slot] = hit.id;
            st.activeManualSlot = null;
            renderOutputList(t, pane);
            toast(`已绑定切片 #${hit.index}`);
            return;
          }
        }
        if(e.shiftKey || st.multiMode){
          if(st.selected.has(hit.id)) st.selected.delete(hit.id);
          else st.selected.add(hit.id);
        }else{
          const wasOnly = st.selected.size === 1 && st.selected.has(hit.id);
          st.selected.clear();
          if(!wasOnly) st.selected.add(hit.id);
        }
        renderAll(t, pane);
      });
    }

    /* 右侧产出列表交互 */
    on(q('#slOutList'), 'input', e => {
      const ren = e.target.closest('[data-sl-rename]');
      if(ren){
        const s = st.slices.find(x => x.id === ren.dataset.slRename);
        if(s) s.customName = ren.value.trim();
        return;
      }
      const bname = e.target.closest('[data-sl-blk-name]');
      if(bname){
        const bp = st.manualBlocks[+bname.dataset.slBlkName];
        if(bp) bp.name = bname.value.trim() || bp.name;
      }
    });
    on(q('#slOutList'), 'change', e => {
      const mSel = e.target.closest('[data-sl-blk-model]');
      if(mSel){
        const bp = st.manualBlocks[+mSel.dataset.slBlkModel];
        if(bp){ bp.model = mSel.value; renderOutputList(t, pane); }
      }
    });
    on(q('#slOutList'), 'click', e => {
      const tog = e.target.closest('[data-sl-toggle]');
      if(tog){
        const s = st.slices.find(x => x.id === tog.dataset.slToggle);
        if(s){ s.enabled = !s.enabled; if(!s.enabled) st.selected.delete(s.id); renderAll(t, pane); }
        return;
      }
      const delBlk = e.target.closest('[data-sl-blk-del]');
      if(delBlk){
        st.manualBlocks.splice(+delBlk.dataset.slBlkDel, 1);
        st.activeManualSlot = null;
        renderOutputList(t, pane);
        return;
      }
      const slotBtn = e.target.closest('[data-sl-manual-slot]');
      if(slotBtn && !slotBtn.disabled){
        const [bi, sk] = slotBtn.dataset.slManualSlot.split(':');
        st.activeManualSlot = { blockIdx:+bi, slot:sk };
        renderOutputList(t, pane);
        toast('请在中间大画布上点击要绑定到「' + (SLOT_LABEL[sk] || sk) + '」的切片');
      }
    });
  }

  function mount(t, host){
    const pane = document.createElement('div');
    pane.className = 'ed-pane slicer-pane on';
    pane.dataset.tab = t.id;
    pane.innerHTML = pageHTML();
    host.appendChild(pane);
    t._pane = pane;
    bind(t, pane);
    populateWorkspaces(t, pane);
    if(t.payload && t.payload.dataUrl){
      loadSourceUrl(t, pane, t.payload.dataUrl, t.payload.name || '画布图集');
    }else{
      renderAll(t, pane);
    }
  }

  return {
    open, mount,
    sliceGrid, sliceIslands, mergeSlices, pairSlicesToBlocks,
    formatSliceName, resolveNormalizedSize, regionHasOpaque, renderIsoBlockThumb
  };
})();

/* ============================================================
   智能 ZIP 导入 / 仓库素材选择器
   ============================================================ */
const PWImport = (() => {
  const CAT_ORDER = [
    '方块纹理', '物品纹理', '实体装备', '实体纹理', '盔甲',
    '界面纹理', '粒子', '画', '环境', '字体', '杂项', '其他图片'
  ];
  const ENTITY_EQUIP = {
    humanoid: {profile:'humanoid', slot:'layer1', label:'人形盔甲'},
    humanoid_leggings: {profile:'humanoid', slot:'layer2', label:'人形盔甲'}
  };
  const PROFILE_LABEL = {humanoid:'人形盔甲'};

  function extName(p){ return String(p).split('/').pop().replace(/\.[^.]+$/, ''); }
  function dirOf(p){ const a = String(p).split('/'); a.pop(); return a.join('/'); }
  function joinPath(a, b){ return [a, b].filter(Boolean).join('/'); }

  function classify(path){
    let p = String(path).replace(/\\/g, '/');
    let ns = '';
    let rel = p;
    const m = p.match(/^assets\/([^/]+)\/textures\/(.+)$/i);
    if(m){ ns = m[1]; rel = m[2]; }
    const parts = rel.split('/');
    const file = parts[parts.length - 1];
    const base = file.replace(/\.png$/i, '');
    const dirs = parts.slice(0, -1);
    let cat = '其他图片', sub = dirs.join('/'), badge = '纹理', kind = 'texture';

    if(dirs[0] === 'entity' && dirs[1] === 'equipment' && ENTITY_EQUIP[dirs[2]]){
      cat = '实体装备';
      sub = dirs.slice(3).join('/');
      badge = ENTITY_EQUIP[dirs[2]].label;
      kind = 'equipment';
    } else if(dirs[0] === 'models' && dirs[1] === 'armor'){
      cat = '盔甲';
      sub = dirs.slice(2).join('/');
      badge = '人形盔甲';
      kind = 'legacy_armor';
    } else if(dirs[0] === 'entity' && dirs[1] === 'equipment'){
      cat = '实体装备'; sub = dirs.slice(2).join('/'); badge = '实体装备';
    } else if(dirs[0] === 'entity'){
      cat = '实体纹理'; sub = dirs.slice(1).join('/'); badge = '实体';
    } else if(dirs[0] === 'block'){
      cat = '方块纹理'; sub = dirs.slice(1).join('/'); badge = '方块';
    } else if(dirs[0] === 'item'){
      cat = '物品纹理'; sub = dirs.slice(1).join('/'); badge = '物品';
    } else if(dirs[0] === 'gui' || dirs[0] === 'container'){
      cat = '界面纹理'; sub = dirs.slice(1).join('/'); badge = '界面';
    } else if(dirs[0] === 'particle'){
      cat = '粒子'; sub = dirs.slice(1).join('/'); badge = '粒子';
    } else if(dirs[0] === 'painting'){
      cat = '画'; sub = dirs.slice(1).join('/'); badge = '画';
    } else if(dirs[0] === 'environment' || dirs[0] === 'colormap'){
      cat = '环境'; sub = dirs.slice(1).join('/'); badge = '环境';
    } else if(dirs[0] === 'font'){
      cat = '字体'; sub = dirs.slice(1).join('/'); badge = '字体';
    } else if(dirs[0] === 'misc' || dirs[0] === 'effect'){
      cat = '杂项'; sub = dirs.slice(1).join('/'); badge = '杂项';
    } else if(m){
      cat = '其他图片'; sub = dirs.join('/'); badge = '纹理';
    }
    return {cat, sub, badge, ns, rel, base, kind, orig:path};
  }

  function armorInfo(path){
    let p = String(path).replace(/\\/g, '/');
    let m = p.match(/^assets\/([^/]+)\/textures\/entity\/equipment\/(humanoid|humanoid_leggings)\/(.+)\.png$/i);
    if(m){
      const map = ENTITY_EQUIP[m[2]];
      const base = m[3].split('/').pop();
      return {profile:map.profile, slot:map.slot, base, ns:m[1], path:p, kind:'equipment',
        cat:'实体装备', sub:m[3].split('/').slice(0,-1).join('/'), sourceDir:m[2]};
    }
    m = p.match(/^assets\/([^/]+)\/textures\/models\/armor\/(.+)\.png$/i);
    if(m){
      let base = m[2].split('/').pop();
      let slot = null;
      const lm = base.match(/^(.*?)_layer_([12])$/i);
      if(lm){ base = lm[1]; slot = lm[2] === '2' ? 'layer2' : 'layer1'; }
      return {profile:'humanoid', slot:slot || 'layer1', base, ns:m[1], path:p, kind:'legacy_armor',
        cat:'盔甲', sub:m[2].split('/').slice(0,-1).join('/'), sourceDir:'models/armor'};
    }
    return null;
  }

  function readImage(blob){
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const im = new Image();
      im.onload = () => { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      im.src = url;
    });
  }
  function encodeImage(img, cap){
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const thumb = makeThumbInfo(img, w, h);
    const sc = Math.min(1, cap / Math.max(w, h));
    const fc = document.createElement('canvas');
    fc.width = Math.max(1, Math.round(w * sc));
    fc.height = Math.max(1, Math.round(h * sc));
    const fg = fc.getContext('2d');
    fg.imageSmoothingEnabled = false;
    fg.drawImage(img, 0, 0, fc.width, fc.height);
    return {thumb:thumb.url, thumbW:thumb.w, thumbH:thumb.h, full:fc.toDataURL('image/png'), w, h};
  }
  async function mapLimit(items, limit, fn){
    const out = new Array(items.length);
    let i = 0;
    async function worker(){
      while(i < items.length){
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    }
    await Promise.all(Array.from({length:Math.min(limit, items.length)}, worker));
    return out;
  }

  function ensureWs(name){
    const w = {id:uidWs(), name, cats:[]};
    WS.push(w);
    S.wsId = w.id; S.folder = null; S.query = ''; S.sel = null;
    clearPicks();
    return w;
  }
  function getCat(ws, name){
    let c = ws.cats.find(x => x.name === name);
    if(!c){ c = {id:uidWs(), name, open:true, cards:[]}; ws.cats.push(c); }
    return c;
  }
  function getFolder(cat, sub){
    if(!sub) return null;
    const label = sub.split('/').filter(Boolean).join(' / ');
    if(!label) return null;
    let f = cat.cards.find(c => c.type === 'folder' && c.name === label);
    if(!f){ f = {id:'f' + Date.now().toString(36) + Math.random().toString(36).slice(2,4), name:label, type:'folder', badge:'文件夹', meta:'文件夹 · 0 项', cards:[]}; cat.cards.push(f); }
    return f;
  }
  function placeCard(ws, card, catName, sub){
    const cat = getCat(ws, catName);
    const folder = getFolder(cat, sub);
    if(folder) folder.cards.push(card); else cat.cards.push(card);
  }

  async function importZip(file){
    let entries;
    try{ entries = await PWArchive.read(file); }
    catch(err){ toast('ZIP 解析失败：' + (err.message || err)); return { imported:0, failed:0, total:0 }; }
    const pngs = entries.filter(e => !e.dir && /\.png$/i.test(e.name) && !/^__MACOSX\//i.test(e.name)
      && !/(^|\/)pack\.png$/i.test(e.name) && !/(^|\/)\._/.test(e.name));
    if(!pngs.length){ toast('这个 ZIP 里没有 PNG 纹理'); return { imported:0, failed:0, total:0 }; }

    const metaEntries = new Map();
    for(const e of entries){
      if(e.dir || !/\.png\.mcmeta$/i.test(e.name)) continue;
      try{
        const text = new TextDecoder('utf-8').decode(await e.data()).replace(/^\uFEFF/, '');
        metaEntries.set(e.name.replace(/\\/g, '/').replace(/\.mcmeta$/i, ''), parseTextureMcmeta(text));
      }
      catch(_){}
    }
    if(pngs.length > 500) toast('这个包有 ' + pngs.length + ' 张 PNG，可能需要一点时间…');
    else toast('正在解析 ' + pngs.length + ' 张 PNG…');

    const infos = await mapLimit(pngs, 10, async e => {
      const path = e.name.replace(/\\/g, '/');
      try{
        const blob = new Blob([await e.data()], {type:'image/png'});
        const img = await readImage(blob);
        const meta = metaEntries.get(path) || null;
        const size = textureFrameSize(img.naturalWidth, img.naturalHeight, meta);
        const enc = encodeImage(img, meta?.animation || size.frames > 1 ? Infinity : 128);
        if(size.frames > 1){
          const ti = makeThumbInfo(img, size.w, size.h);
          enc.thumb = ti.url; enc.thumbW = ti.w; enc.thumbH = ti.h;
        }
        return {path, ...enc, meta, size};
      }catch(err){ return {path, error:err.message || String(err)}; }
    });
    const good = infos.filter(x => !x.error);
    if(!good.length){ toast('PNG 都读取失败了'); return { imported:0, failed:infos.length, total:pngs.length }; }

    const zipName = file.name.replace(/\.zip$/i, '').trim() || '导入资源包';
    const ws = ensureWs(zipName);
    const armorGroups = new Map();
    const counts = {};
    let imported = 0, failed = infos.length - good.length;

    for(const info of good){
      const ai = armorInfo(info.path);
      if(ai){
        const key = [ai.cat, ai.sub, ai.profile, ai.base, ai.ns].join('|');
        let g = armorGroups.get(key);
        if(!g){
          g = {profile:ai.profile, base:ai.base, cat:ai.cat, sub:ai.sub, ns:ai.ns, textures:{}, paths:{}, first:info};
          armorGroups.set(key, g);
        }
        g.textures[ai.slot] = info.full;
        g.paths[ai.slot] = info.path;
        continue;
      }
      const cls = classify(info.path);
      const {meta, size} = info;
      const {frames} = size;
      const isAnim = frames > 1;
      const card = {
        id:'i' + Date.now().toString(36) + Math.random().toString(36).slice(2,6),
        name:info.path.split('/').pop().replace(/\.png$/i, ''),
        meta:texturePreviewLabel(size) + ' · ZIP',
        badge:isAnim ? '动画' : cls.badge,
        anim:isAnim,
        type:'item',
        thumb:info.thumb,
        thumbW:info.thumbW,
        thumbH:info.thumbH,
        full:info.full,
        texSize:size,
        packPath:info.path,
        packNs:cls.ns
      };
      if(meta && typeof meta === 'object') card.mcmeta = meta;
      if(cls.kind === 'equipment') card.badge = cls.badge;
      placeCard(ws, card, cls.cat, cls.sub);
      counts[cls.cat] = (counts[cls.cat] || 0) + 1;
      imported++;
    }

    for(const g of armorGroups.values()){
      const slots = Object.keys(g.textures);
      if(!slots.length) continue;
      const label = PROFILE_LABEL[g.profile] || '实体装备';
      const card = {
        id:'i' + Date.now().toString(36) + Math.random().toString(36).slice(2,6),
        name:g.base,
        meta:label + (g.profile === 'humanoid' ? ' · 64×32 · ' + slots.length + ' 层' : ' · 实体装备'),
        badge:label,
        type:'item',
        thumb:g.first.thumb,
        armor:{
          kind:g.profile === 'humanoid' ? 'vanilla_armor' : 'entity_equipment',
          profile:g.profile,
          textures:g.textures,
          paths:g.paths
        }
      };
      /* 用第一张纹理生成 3D 缩略图会依赖编辑器；这里先用纹理本身做卡片图 */
      card.thumb = g.textures.layer1 || g.textures.body || g.first.thumb;
      placeCard(ws, card, g.cat, g.sub);
      counts[g.cat] = (counts[g.cat] || 0) + 1;
      imported++;
    }

    /* 大类别按固定顺序排列 */
    ws.cats.sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a.name), ib = CAT_ORDER.indexOf(b.name);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    if(!ws.cats.length) getCat(ws, '其他图片');
    S.wsId = ws.id; S.folder = null; S.query = '';
    const saved = saveData();
    renderWorkspaces();
    const t = activeTab();
    if(!t || t.kind !== 'home') newTab('home', '首页'); else renderContent();
    renderStatus();

    const cats = ws.cats.filter(c => c.cards.length).map(c => c.name + ' ' + countCards(c)).join(' · ');
    if(saved){
      toast('已导入 ' + imported + ' 项到「' + ws.name + '」' + (failed ? '，失败 ' + failed : ''));
      if(cats) setTimeout(() => toast(cats), 700);
    }else{
      toast('已打开「' + ws.name + '」，但未保存到本地。请先导出备份，再关闭软件。');
    }
    return { wsId: ws.id, workspaceName: ws.name, imported, failed, total: pngs.length, saved };
  }

  function countCards(cat){
    return cat.cards.reduce((n, c) => n + (c.type === 'folder' ? (c.cards ? c.cards.length : 0) : 1), 0);
  }

  /* ============================================================
     仓库素材选择器
     ============================================================ */
  function libraryAssetTexture(asset){
    if(asset.kind === 'texture') return asset.card;
    if(asset.kind === 'block') return blockMaterialCard(asset.card.block, asset.slot);
    if(asset.kind === 'create') return {mcmeta:asset.card.create.slots[asset.slot]?.mcmeta};
    return {};
  }

  /* 白模图集的存档约定：激活自定义模型时图集在 armor.textures.atlas；
     切回人形/其它 profile 后 custom 仍保留，图集在 armor.custom.textures.atlas。 */
  function armorAtlasUrl(card){
    const arm = card && card.armor;
    if(!arm) return null;
    const t = arm.textures || {};
    const custom = (arm.custom && typeof arm.custom === 'object') ? arm.custom : null;
    const customAtlas = custom && custom.textures && typeof custom.textures.atlas === 'string' && custom.textures.atlas
      ? custom.textures.atlas : null;
    const activeAtlas = typeof t.atlas === 'string' && t.atlas ? t.atlas : null;
    /* 白模当前激活时 profile 固定为 imported，armor.textures.atlas 才是当前有效图集；
       切回人形或第三方模板后 custom 仍保留，此时仅用 custom.textures.atlas，
       不能把第三方模板自己的 atlas 槽误标成白模图集。 */
    if(arm.profile === 'imported') return activeAtlas || customAtlas || null;
    if(customAtlas) return customAtlas;
    if(!custom && arm.profile === 'humanoid') return activeAtlas || null;
    return null;
  }
  function assetKindLabel(asset){
    if(!asset) return '纹理';
    if(asset.kind === 'armor') return asset.slot === 'atlas' ? '白模图集' : '盔甲层';
    if(asset.kind === 'composite') return '复合面';
    if(asset.kind === 'atlas') return '复合整图';
    if(asset.kind === 'block') return '方块材质';
    return '纹理';
  }
  function assetMatchesQuery(asset, query){
    if(!asset) return false;
    const q = String(query || '').trim().toLowerCase();
    if(!q) return true;
    const hay = [
      asset.name, asset.ws && asset.ws.name, asset.cat && asset.cat.name, asset.label,
      asset.kind === 'armor' && asset.slot === 'atlas' ? '白模 白模图集 图集 atlas' : ''
    ].filter(Boolean).join(' ').toLowerCase();
    return q.split(/\s+/).every(term => hay.includes(term));
  }

  function collectAssets(){
    const out = [];
    WS.forEach(w => {
      w.cats.forEach(cat => {
        const visit = (c, folder) => {
          if(!c) return;
          if(c.type === 'folder' && Array.isArray(c.cards)){ c.cards.forEach(x => visit(x, c)); return; }
          const push = (url, kind, slot, label) => {
            if(!url) return;
            out.push({url, kind, slot, label, card:c, ws:w, cat, folder, name:c.name + (label ? ' · ' + label : '')});
          };
          if(c.armor){
            const t = c.armor.textures || {};
            const order = c.armor.profile === 'humanoid' ? ['layer1','layer2'] : ['body'];
            order.forEach(s => { if(t[s]) push(t[s], 'armor', s, s === 'layer1' ? '层 1' : s === 'layer2' ? '层 2' : '主体'); });
            const atlas = armorAtlasUrl(c);
            if(atlas) push(atlas, 'armor', 'atlas', '白模图集');
          } else if(c.composite){
            const t = c.composite.sources || [];
            t.forEach((url, i) => { if(url) push(url, 'composite', i, '面 ' + (i + 1)); });
            out.push({url:null, kind:'atlas', slot:null, label:'整图', card:c, ws:w, cat, folder,
              name:c.name + ' · 整图 128×128',
              makeUrl:() => PWPack.compositeCanvas(c).then(cv => cv.toDataURL('image/png'))});
          } else if(c.block){
            const t = c.block.textures || {};
            Object.keys(t).forEach(k => { if(t[k]) push(t[k], 'block', k, k); });
          } else if(Array.isArray(c.create?.slots)){
            c.create.slots.forEach((slot, i) => { if(slot?.data) push(slot.data, 'create', i, slot.label || slot.id || '材质'); });
          } else {
            const url = c.full || c.thumb;
            if(url) push(url, 'texture', null, '');
          }
        };
        cat.cards.forEach(c => visit(c, null));
      });
    });
    if(typeof PWAssets !== 'undefined' && PWAssets.localAssets){
      PWAssets.localAssets().forEach(({card, cat}) => {
        const url = card.ref.localURL || card.full || card.thumb || null;
        if(!url && !card.packId) return;
        out.push({
          url, kind:'texture', slot:null, label:card.ref.path, card,
          ws:{name:card.packId ? card.ref.source : '原版素材'}, cat, folder:null,
          name:card.name,
          makeUrl:card.packId ? () => PWAssets.packTextureURL(card) : null
        });
      });
    }
    return out;
  }

  async function openLibraryPicker(opts){
    opts = opts || {};
    if(typeof PWAssets !== 'undefined' && PWAssets.ensureLocal) await PWAssets.ensureLocal();
    const all = collectAssets();
    const old = document.getElementById('libPicker');
    if(old) old.remove();
    const mask = document.createElement('div');
    mask.className = 'pack-modal lib-picker';
    mask.id = 'libPicker';
    mask.innerHTML =
      '<div class="pack-dlg picker-dlg" role="dialog" aria-label="从仓库选择素材">' +
        '<div class="pack-head"><div><h3>' + esc(opts.title || '从仓库选择素材') + '</h3>' +
          '<p>共 <b>' + all.length + '</b> 张可用图片</p></div>' +
          '<button class="pack-x" data-close title="关闭">✕</button></div>' +
        '<div class="picker-search"><input id="libPickQ" placeholder="搜索作品 / 工作区…" autocomplete="off">' +
          (opts.onTemporary ? '<select id="libPickMode" aria-label="素材使用方式"><option value="import">导入当前编辑器</option><option value="temporary">临时编辑副本</option></select>' : '') +
        '</div>' +
        '<div class="picker-grid" id="libPickGrid"></div>' +
        '<div class="pack-foot"><span class="picker-hint">只显示仓库里已经有图片的纹理 / 材质 / 盔甲层 / 白模图集</span>' +
          '<button class="btn light" data-close>取消</button></div>' +
      '</div>';
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelectorAll('[data-close]').forEach(b => b.onclick = close);
    mask.addEventListener('pointerdown', e => { if(e.target === mask) close(); });
    const grid = mask.querySelector('#libPickGrid');
    const input = mask.querySelector('#libPickQ');
    const mode = mask.querySelector('#libPickMode');
    let query = '', loading = false;
    if(!all.length){
      grid.innerHTML = '<div class="picker-empty">仓库里还没有可用图片。<br>先导入 PNG，或新建一张纹理。</div>';
    }
    function render(){
      const list = all.filter(a => assetMatchesQuery(a, query));
      if(!list.length){
        grid.innerHTML = '<div class="picker-empty">没有匹配的图片</div>';
        return;
      }
      grid.innerHTML = list.slice(0, 300).map((a, i) =>
        '<button type="button" class="pick-item" data-i="' + all.indexOf(a) + '" title="' + esc(a.ws.name + ' / ' + a.name) + '">' +
          '<span class="pick-thumb">' + (a.card.packId ? PWAssets.packPreviewHTML(a.card)
            : texturePreviewHTML(libraryAssetTexture(a), a.kind === 'texture' ? a.card.thumb || a.url : a.url || a.card.thumb, {lazy:true, full:a.url})) + '</span>' +
          '<span class="pick-info"><b>' + esc(a.name) + '</b><span>' + esc(a.ws.name) + ' · ' + esc(a.cat.name) + '</span></span>' +
          '<span class="pick-kind">' + esc(assetKindLabel(a)) + '</span>' +
        '</button>').join('');
      if(list.length > 300) grid.insertAdjacentHTML('beforeend', '<div class="picker-empty">只显示前 300 张，请用搜索缩小范围</div>');
    }
    render();
    input.addEventListener('input', () => { query = input.value; render(); });
    grid.addEventListener('click', async e => {
      const b = e.target.closest('[data-i]');
      if(!b || loading) return;
      const asset = all[+b.dataset.i];
      if(!asset) return;
      const temporary = mode?.value === 'temporary';
      const stillCurrent = () => mask.isConnected && b.isConnected;
      loading = b.disabled = true;
      input.disabled = true;
      if(mode) mode.disabled = true;
      try{
        if(!asset.url && asset.makeUrl) asset.url = await asset.makeUrl();
        if(!stillCurrent()) return;
        if(!asset.url) throw new Error('这张图还没有可用的图片');
        if(temporary){
          if(await opts.onTemporary(asset, stillCurrent)) close();
        }else{
          close();
          await opts.onPick?.(asset);
        }
      }catch(err){
        if(!temporary || stillCurrent()) toast((temporary ? '打开临时编辑失败：' : '读取失败：') + (err.message || err));
      }finally{
        loading = b.disabled = false;
        input.disabled = false;
        if(mode) mode.disabled = false;
      }
    });
    setTimeout(() => input.focus(), 30);
  }

  function bindGlobal(){
    const zip = document.getElementById('zipPick');
    if(zip){
      zip.addEventListener('change', e => {
        const f = e.target.files && e.target.files[0];
        e.target.value = '';
        if(f) importZip(f);
      });
    }
    /* 拖入 ZIP 或一次拖入多张 PNG */
    window.addEventListener('drop', e => {
      if(!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      /* window 捕获先于素材库面板。素材库自己接收归档和图片。 */
      if(e.target.closest?.('.asset-pane')) return;
      const files = [...e.dataTransfer.files];
      const zips = files.filter(f => /\.zip$/i.test(f.name) || f.type === 'application/zip');
      if(zips.length){
        e.preventDefault(); e.stopPropagation();
        try{ if(typeof showDrop === 'function') showDrop(false); dragDepth = 0; }catch(_){}
        importZip(zips[0]);
        return;
      }
      if(files.length > 1 && files.some(f => /^image\//.test(f.type))){
        e.preventDefault(); e.stopPropagation();
        try{ if(typeof showDrop === 'function') showDrop(false); dragDepth = 0; }catch(_){}
        if(!currentWS()){ toast('先新建一个工作区'); return; }
        files.filter(f => /^image\//.test(f.type)).forEach(f => importImage(f));
      }
    }, true);
  }

  return {importZip, openLibraryPicker, collectAssets, libraryAssetTexture, armorAtlasUrl, assetMatchesQuery, assetKindLabel, classify, encodeImage, bindGlobal};
})();
document.addEventListener('DOMContentLoaded', () => { try{ PWImport.bindGlobal(); }catch(e){} });

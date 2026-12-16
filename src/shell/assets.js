/* ============================================================
   素材库：原版 / 模组纹理参考
   - 旧卡片和单图仍在隐藏的 assetLibrary 工作区
   - JAR / ZIP 素材来自独立本地包；只在需要时读取 PNG
   ============================================================ */
const PWAssets = (() => {
  const WS_NAME = '素材库';
  const GROUPS = ['原版', '模组', '本地'];
  const CAT_LABEL = {
    block:'方块', item:'物品', entity:'实体', equipment:'实体装备', gui:'界面',
    particle:'粒子', painting:'画', environment:'环境', font:'字体', effect:'效果',
    misc:'杂项', models:'模型', textures:'纹理', other:'其他',
    trims:'盔甲纹饰', mob_effect:'状态效果', map:'地图', colormap:'着色地图'
  };
  let page = null;
  let localCatalog = null;
  let localCache = null;
  let localPromise = null;
  let packPromise = null, packError = '', importing = false;
  const packs = new Map(), packCards = new Map();
  const archiveCache = new Map(), opening = new Map();
  const PACK_CACHE_BYTES = 96 * 1024 * 1024;
  const META_BYTES = 256 * 1024;
  const PACK_FAV_KEY = 'pixelWorkshop_packFavorites_v1';
  const packFavorites = new Set();
  try{
    const ids = JSON.parse(localStorage.getItem(PACK_FAV_KEY) || '[]');
    if(Array.isArray(ids)) ids.forEach(id => packFavorites.add(id));
  }catch(_){}
  const CAT_RANK = { block:0, item:1, entity:2, particle:3, trims:4, painting:5, environment:6, effect:7, mob_effect:8, gui:9, map:10, colormap:11, models:12, misc:13, font:14, other:15 };
  let state = { query:'', group:'全部', ns:'全部', cat:'全部', pack:'', fav:false, sort:'name', selected:null, page:0, pageSize:120, copyCat:'', copyWs:'' };
  let lastFilterFP = '';   /* 筛选条件变了就回到第 1 页 */

  /* ---------------- 素材库分支注册表（平面纹理 / 方块卡片 / 预留实体等扩展分支） ---------------- */
  const BRANCH_LS = 'pixelWorkshop_assetBranch_v1';
  const branchRegistry = new Map();
  let branchInstances = new Map();
  let activeBranchId = 'textures';
  try{
    const savedBranch = localStorage.getItem(BRANCH_LS);
    if(savedBranch && /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(savedBranch)) activeBranchId = savedBranch;
  }catch(_){}

  function emitBranchEvent(name, detail){
    try{ document.dispatchEvent(new CustomEvent(name, { detail })); }catch(_){}
  }
  function listBranches(){
    return [...branchRegistry.values()]
      .sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id))
      .map(b => ({
        id:b.id, name:b.name, icon:b.icon, subtitle:b.subtitle,
        order:b.order, builtin:!!b.builtin, badge:b.badge || '', source:b.source || 'builtin'
      }));
  }
  function getBranch(id){ return branchRegistry.get(String(id || '')) || null; }
  function activeBranch(){
    if(branchRegistry.has(activeBranchId)) return activeBranchId;
    return 'textures';
  }
  function registerBranch(def){
    if(!def || typeof def !== 'object') throw new Error('素材库分支定义无效');
    const id = String(def.id || '').trim();
    if(!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id)) throw new Error('分支 ID 格式无效：' + id);
    const name = String(def.name || '').trim();
    if(!name) throw new Error('分支缺少名称：' + id);
    if(id !== 'textures' && typeof def.mount !== 'function') throw new Error('分支缺少 mount(host, api) 方法：' + id);
    const entry = {
      id,
      name:name.slice(0, 24),
      icon:String(def.icon || 'grid'),
      subtitle:String(def.subtitle || def.description || '').slice(0, 120),
      order:Number.isFinite(+def.order) ? +def.order : 100,
      builtin:!!def.builtin,
      badge:String(def.badge || '').slice(0, 12),
      source:String(def.source || (def.builtin ? 'builtin' : 'extension')),
      mount:typeof def.mount === 'function' ? def.mount : null,
      getCount:typeof def.getCount === 'function' ? def.getCount : null
    };
    branchRegistry.set(id, entry);
    if(page?.isConnected){
      renderBranchBar(page);
      if(activeBranchId === id) switchBranch(id, page);
    }
    emitBranchEvent('pw-assets-branches-change', { branches:listBranches(), active:activeBranch() });
    return entry;
  }
  function unregisterBranch(id){
    const key = String(id || '');
    if(!key || key === 'textures') return false;
    const prev = branchRegistry.get(key);
    if(!prev) return false;
    const inst = branchInstances.get(key);
    if(inst){
      try{ inst.handle?.destroy?.(); }catch(_){}
      try{ inst.el?.remove(); }catch(_){}
      branchInstances.delete(key);
    }
    branchRegistry.delete(key);
    if(activeBranchId === key){
      activeBranchId = 'textures';
      try{ localStorage.setItem(BRANCH_LS, activeBranchId); }catch(_){}
      if(page?.isConnected) switchBranch('textures', page);
    }else if(page?.isConnected){
      renderBranchBar(page);
    }
    emitBranchEvent('pw-assets-branches-change', { branches:listBranches(), active:activeBranch() });
    return true;
  }
  /* 注册默认内置分支：平面纹理 */
  branchRegistry.set('textures', {
    id:'textures', name:'平面纹理', icon:'tex',
    subtitle:'原版 / 模组纹理 · 作为参考图或导入仓库',
    order:10, builtin:true, badge:'', source:'builtin', mount:null, getCount:() => allCards().length
  });

  function ensureWorkspace(){
    let w = WS.find(x => x.assetLibrary);
    if(!w){
      w = { id:'assets-' + Date.now().toString(36), name:WS_NAME, assetLibrary:true, cats:[] };
      WS.push(w);
    }
    GROUPS.forEach(name => {
      if(!w.cats.some(c => c.name === name)) w.cats.push({ id:uidWs(), name, open:true, cards:[] });
    });
    return w;
  }
  function workspace(){ return ensureWorkspace(); }
  function localCards(){
    if(localCache) return localCache;
    const items = localCatalog && Array.isArray(localCatalog.items) ? localCatalog.items : [];
    localCache = items.map(item => {
      const mcmeta = parseTextureMcmeta(item.mcmeta);
      const size = textureFrameSize(item.width, item.height, mcmeta || {});
      return {
        card:{
          id:'vanilla:' + item.path,
          name:item.name,
          meta:'原版 · ' + texturePreviewLabel(size) + ' · ' + (CAT_LABEL[item.category] || item.category),
          badge:'原版', type:'item', local:true, anim:size.frames > 1, texSize:size,
          thumb:item.url, full:item.url,
          ref:{
            namespace:'minecraft', path:item.path, category:item.category, group:'原版',
            source:item.source || ('Minecraft ' + (localCatalog.version || '') + ' · 本地内容包'),
            width:item.width, height:item.height, addedAt:0, favorite:false,
            mcmeta, localURL:item.url
          }
        },
        cat:{ name:'原版' }
      };
    });
    return localCache;
  }
  function localAssets(){ return [...localCards(), ...packCards.values()]; }
  function allCards(){
    const out = [];
    const w = WS.find(x => x.assetLibrary);
    if(w) w.cats.forEach(cat => cat.cards.forEach(c => { if(c && c.ref && c.type !== 'folder') out.push({ card:c, cat }); }));
    return out.concat(localAssets());
  }
  function rememberArchive(id, size, entries){
    const archive = {size, entries, byName:new Map(entries.map(e => [e.name, e]))};
    archiveCache.delete(id);
    archiveCache.set(id, archive);
    let total = 0;
    for(const cached of archiveCache.values()) total += cached.size;
    while(total > PACK_CACHE_BYTES && archiveCache.size > 1){
      const oldest = archiveCache.keys().next().value;
      total -= archiveCache.get(oldest).size;
      archiveCache.delete(oldest);
    }
    return archive;
  }
  async function packArchive(id){
    const cached = archiveCache.get(id);
    if(cached){ archiveCache.delete(id); archiveCache.set(id, cached); return cached; }
    if(!opening.has(id)) opening.set(id, PWLocalPacks.open('textures', id).then(pack => {
      if(!pack) throw new Error('本地内容包不存在');
      if(!packs.has(id)) throw new Error('本地内容包已移除');
      return rememberArchive(id, pack.blob.size, pack.entries);
    }).finally(() => opening.delete(id)));
    return opening.get(id);
  }
  async function buildPackCards(entries, textures){
    const metaEntries = new Map();
    const dec = new TextDecoder();
    for(const e of entries){
      if(/\.png\.mcmeta$/i.test(e.name)) metaEntries.set(e.name.replace(/\.mcmeta$/i, ''), e);
    }
    if(!textures.length) throw new Error('本地内容包内没有可用的纹理');
    const rows = [];
    for(const {name:path, width, height} of textures){
      const cls = classify(path);
      let mcmeta = null;
      const sidecar = metaEntries.get(path);
      if(sidecar){
        try{ mcmeta = parseTextureMcmeta(dec.decode(await sidecar.data(META_BYTES))); }catch(_){}
      }
      const size = textureFrameSize(width, height, mcmeta);
      const name = path.split('/').pop().replace(/\.png$/i, '');
      const card = {
        name, type:'item', anim:size.frames > 1, texSize:size,
        meta:`${texturePreviewLabel(size)} · ${cls.namespace} · ${CAT_LABEL[cls.category] || cls.category}`,
        badge:size.frames > 1 ? '动画' : '素材',
        ref:{...cls, path, width, height, mcmeta}
      };
      rows.push({card, cat:{name:cls.group}});
    }
    return rows;
  }
  function putPack(pack, rows){
    for(const row of packs.get(pack.id)?.rows || []) packCards.delete(row.card.id);
    packs.set(pack.id, {...pack, rows});
    for(const row of rows){
      const {card} = row;
      card.id = 'pack:' + pack.id + ':' + card.ref.path;
      card.packId = pack.id;
      Object.assign(card.ref, {source:pack.name, addedAt:pack.updatedAt, favorite:packFavorites.has(card.id)});
      packCards.set(card.id, row);
    }
    pluginTexCache.clear();
  }
  let loadingPacks = false;
  function ensurePacks(){
    if(!packPromise){
      loadingPacks = true;
      packError = '';
      packPromise = (async () => {
        for(const pack of await PWLocalPacks.list('textures')){
          packs.set(pack.id, pack);
          try{
            const archive = await packArchive(pack.id);
            const textures = await PWPackConvert.textureIndex(archive.entries);
            putPack(pack, await buildPackCards(archive.entries, textures));
          }catch(err){
            pack.error = err.message || String(err);
            archiveCache.delete(pack.id);
          }
        }
      })().catch(err => {
        packError = err.message || String(err);
      }).finally(() => {
        if(packError) packPromise = null;
        loadingPacks = false;
        if(page?.isConnected) render(page);
      });
    }
    return packPromise;
  }
  async function readPackTexture(card){
    const entry = (await packArchive(card.packId)).byName.get(card.ref.path);
    if(!entry) throw new Error('本地内容包中找不到这张纹理');
    return new Blob([await entry.data(Math.min(entry.size, PWLocalPacks.MAX_BYTES))], {type:'image/png'});
  }
  async function packTextureURL(card){ return blobToDataURL(await readPackTexture(card)); }

  function ensureLegacy(){
    if(localPromise) return localPromise;
    localPromise = fetch('local/vanilla/catalog.json', { cache:'no-store', signal:AbortSignal.timeout(4500) })
      .then(res => {
        if(!res.ok) return null;
        return res.json();
      })
      .then(d => {
        if(d && Array.isArray(d.items)){
          localCatalog = d;
          localCache = null;
        }
        return localCatalog;
      })
      .catch(() => null)
      .finally(() => {
        if(!localCatalog) localPromise = null;
        if(page) render(page);
      });
    return localPromise;
  }
  function ensureLocal(){ return Promise.all([ensureLegacy(), ensurePacks()]); }
  function init(){ ensureLegacy(); }
  function cardById(id){ return packCards.get(id) || allCards().find(x => x.card.id === id) || null; }
  function groupOf(ref){ return ref.group || (ref.namespace === 'minecraft' ? '原版' : ref.namespace === 'local' ? '本地' : '模组'); }

  const previewQueue = [];
  let previewing = 0;
  function pumpPreviews(){
    while(previewing < 4 && previewQueue.length){
      const task = previewQueue.shift();
      previewing++;
      const done = () => { previewing--; pumpPreviews(); };
      task().then(done, done);
    }
  }
  customElements.define('pw-pack-preview', class extends HTMLElement {
    connectedCallback(){
      const token = this.previewToken = {};
      PWTexturePreviews.track(this, () => {
        PWTexturePreviews.untrack(this);
        previewQueue.push(async () => {
          if(this.previewToken !== token) return;
          try{
            const card = packCards.get(this.dataset.id)?.card;
            if(!card) throw new Error('素材已移除');
            const blob = await readPackTexture(card);
            if(this.previewToken !== token) return;
            this.previewURL = URL.createObjectURL(blob);
            this.innerHTML = texturePreviewHTML(card, this.previewURL, {alt:this.dataset.alt});
            const img = this.querySelector('img');
            if(img) await img.decode();
          }catch(_){
            if(this.previewToken !== token) return;
            this.textContent = '预览不可用';
            if(this.previewURL) URL.revokeObjectURL(this.previewURL);
            this.previewURL = null;
          }
        });
        pumpPreviews();
        return Infinity;
      });
    }
    disconnectedCallback(){
      PWTexturePreviews.untrack(this);
      this.previewToken = null;
      if(this.previewURL) URL.revokeObjectURL(this.previewURL);
      this.previewURL = null;
      this.replaceChildren();
    }
  });
  function packPreviewHTML(card, alt){
    return `<pw-pack-preview data-id="${esc(card.id)}"${alt ? ` data-alt="${esc(alt)}"` : ''}></pw-pack-preview>`;
  }

  function open(branchId){
    if(typeof PWExtensions !== 'undefined' && !PWExtensions.isEnabled('asset-library')){
      toast('「素材库」已在设置里关闭'); return;
    }
    if(branchId && branchRegistry.has(branchId)){
      activeBranchId = branchId;
      try{ localStorage.setItem(BRANCH_LS, activeBranchId); }catch(_){}
    }
    ensureWorkspace();
    const exist = S.tabs.find(t => t.kind === 'assets');
    if(exist){
      activateTab(exist.id);
      if(page?.isConnected) switchBranch(activeBranch(), page);
      return;
    }
    newTab('assets', '素材库');
  }
  function openBranch(branchId){
    if(branchId && !branchRegistry.has(branchId)){
      toast('素材库分支不存在：' + branchId);
      return false;
    }
    open(branchId || activeBranch());
    return true;
  }

  function renderBranchBar(pane){
    if(!pane) return;
    const list = listBranches();
    const cur = activeBranch();
    const curDef = getBranch(cur) || list[0];
    const subEl = pane.querySelector('#asBranchSub');
    if(subEl) subEl.textContent = curDef ? (curDef.subtitle || '') : '';
    const tabsEl = pane.querySelector('#asBranchTabs');
    if(tabsEl){
      tabsEl.innerHTML = list.map(b => `
        <button type="button" class="as-branch-tab${b.id === cur ? ' on' : ''}" data-as-branch="${esc(b.id)}" title="${esc(b.subtitle || b.name)}">
          <span class="ico">${iconSVG(b.icon || 'grid', 13)}</span>${esc(b.name)}${b.badge ? `<em>${esc(b.badge)}</em>` : ''}
        </button>`).join('');
    }
    const selEl = pane.querySelector('#asBranchSelect');
    if(selEl){
      selEl.innerHTML = list.map(b => `<option value="${esc(b.id)}"${b.id === cur ? ' selected' : ''}>${esc(b.name)}</option>`).join('');
      selEl.value = cur;
    }
    const texTools = pane.querySelector('#asTexTools');
    if(texTools) texTools.hidden = cur !== 'textures';
  }

  function switchBranch(branchId, pane){
    const targetPane = pane || page;
    const nextId = branchRegistry.has(branchId) ? branchId : 'textures';
    const prevId = activeBranchId;
    activeBranchId = nextId;
    try{ localStorage.setItem(BRANCH_LS, activeBranchId); }catch(_){}
    if(targetPane && targetPane.isConnected){
      renderBranchBar(targetPane);
      const texPane = targetPane.querySelector('[data-branch-pane="textures"]');
      if(texPane) texPane.hidden = nextId !== 'textures';
      if(prevId && prevId !== nextId && branchInstances.has(prevId)){
        try{ branchInstances.get(prevId).handle?.onDeactivate?.(); }catch(_){}
      }
      const hosts = targetPane.querySelector('#asBranchHosts');
      if(hosts){
        hosts.hidden = nextId === 'textures';
        hosts.querySelectorAll('[data-branch-pane]').forEach(el => {
          el.hidden = el.dataset.branchPane !== nextId;
        });
        if(nextId !== 'textures'){
          let inst = branchInstances.get(nextId);
          if(!inst || !inst.el?.isConnected){
            const def = getBranch(nextId);
            const el = document.createElement('div');
            el.className = 'as-branch-pane';
            el.dataset.branchPane = nextId;
            hosts.appendChild(el);
            const api = {
              branchId:nextId,
              openBranch:id => openBranch(id),
              resolveTextures,
              importPluginTextures,
              ensureLocal,
              notify:msg => toast(msg)
            };
            let handle = null;
            try{ handle = def && typeof def.mount === 'function' ? def.mount(el, api) : null; }
            catch(err){
              console.error('挂载素材库分支失败:', nextId, err);
              el.innerHTML = '<div class="as-empty"><b>分支加载失败</b>' + esc(err && err.message || String(err)) + '</div>';
            }
            inst = { el, handle };
            branchInstances.set(nextId, inst);
          }
          try{ inst.handle?.onActivate?.(); }catch(_){}
        }
      }
    }
    emitBranchEvent('pw-assets-branch-active', { branchId:nextId });
  }

  function pageHTML(){
    return `
    <div class="asset-page">
      <div class="content-head rec-head as-head">
        <div class="crumbs as-crumbs">
          <b>素材库</b>
          <div class="as-branch-switcher">
            <div class="as-branch-tabs" id="asBranchTabs" role="tablist" aria-label="素材库分支"></div>
            <label class="as-branch-drop" title="切换素材库分支">
              <select id="asBranchSelect" aria-label="选择素材库分支"></select>
            </label>
          </div>
          <span id="asBranchSub">原版 / 模组纹理 · 作为参考图或导入仓库</span>
        </div>
        <div class="tools" id="asTexTools">
          <button class="btn sm" id="asPng">导入 PNG</button>
          <button class="btn sm" id="asZip">导入 ZIP / JAR</button>
          <button class="btn sm" id="asDir">导入文件夹</button>
          <button class="btn sm" id="asLocalHelp">本地素材说明</button>
        </div>
      </div>
      <div class="as-branch-pane as-branch-textures" data-branch-pane="textures">
        <div class="scroll as-scroll">
          <div class="as-layout">
            <aside class="as-side">
              <div class="as-summary" id="asSummary"></div>
              <div class="as-block">
                <h3>来源</h3>
                <div class="as-groups" id="asGroups"></div>
              </div>
              <div class="as-block as-packs">
                <label class="as-field">已保存的内容包<select id="asPack"><option value="">全部素材</option></select></label>
                <div id="asPackNote" class="as-tip" role="status"></div>
                <button type="button" class="btn sm" id="asRemovePack" hidden>移除所选内容包</button>
              </div>
              <div class="as-block">
                <label class="as-field">命名空间<select id="asNs"><option value="全部">全部</option></select></label>
                <label class="as-field">分类<select id="asCat"><option value="全部">全部</option></select></label>
                <label class="as-field">排序<select id="asSort">
                  <option value="name">名称</option><option value="recent">最近导入</option><option value="size">尺寸</option>
                </select></label>
              </div>
            </aside>
            <main class="as-main">
              <div class="as-toolbar">
                <label class="search as-search">${iconSVG('search',12)}<input id="asSearch" placeholder="搜索名称 / 路径 / 命名空间…" autocomplete="off"></label>
                <label class="as-fav"><input type="checkbox" id="asFav"> 只看收藏</label>
                <span id="asCount" class="as-count"></span>
              </div>
              <div class="as-grid" id="asGrid"></div>
              <div class="as-pager" id="asPager" hidden></div>
            </main>
            <aside class="as-detail" id="asDetail">
              <div class="as-detail-empty">选一张素材查看详情<br><span>可直接设为编辑器参考图</span></div>
            </aside>
          </div>
        </div>
      </div>
      <div class="as-branch-hosts" id="asBranchHosts" hidden></div>
      <div class="as-importing" id="asImporting" hidden>
        <div><b>正在导入素材…</b><span id="asProgress">准备中</span><div class="as-bar"><i id="asBar"></i></div></div>
      </div>
      <input type="file" id="asFilePng" accept="image/*" multiple hidden>
      <input type="file" id="asFileZip" accept=".zip,.jar,application/zip,application/java-archive" hidden>
      <input type="file" id="asFileDir" webkitdirectory directory multiple accept="image/*" hidden>
    </div>`;
  }

  function mount(t, host){
    ensureWorkspace();
    for(const inst of branchInstances.values()){
      try{ inst.handle?.destroy?.(); }catch(_){}
    }
    branchInstances.clear();
    const pane = document.createElement('div');
    pane.className = 'ed-pane asset-pane on';
    pane.dataset.tab = t.id;
    pane.innerHTML = pageHTML();
    host.appendChild(pane);
    t._pane = pane;
    page = pane;
    bind(pane);
    ensureLocal();
    render(pane);
    switchBranch(activeBranch(), pane);
  }

  function bind(pane){
    const q = s => pane.querySelector(s);
    const tabsEl = q('#asBranchTabs');
    if(tabsEl) tabsEl.addEventListener('click', e => {
      const btn = e.target.closest('[data-as-branch]');
      if(btn) switchBranch(btn.dataset.asBranch, pane);
    });
    const selEl = q('#asBranchSelect');
    if(selEl) selEl.addEventListener('change', () => switchBranch(selEl.value, pane));
    q('#asPng').onclick = () => q('#asFilePng').click();
    q('#asLocalHelp').onclick = () => showLocalPackHelp('vanilla');
    q('#asZip').onclick = () => q('#asFileZip').click();
    q('#asDir').onclick = () => q('#asFileDir').click();
    q('#asFilePng').onchange = async e => {
      const files = [...(e.target.files || [])];
      e.target.value = '';
      if(files.length) await importLoose(files);
    };
    q('#asFileZip').onchange = async e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if(f) await importArchive(f);
    };
    q('#asFileDir').onchange = async e => {
      const files = [...(e.target.files || [])].filter(f => /^image\//.test(f.type));
      e.target.value = '';
      if(files.length) await importLoose(files);
    };
    /* 搜索防抖：4770 张时每敲一个字都全量过滤 + 重排会很卡 */
    let searchTimer = 0;
    q('#asSearch').addEventListener('input', e => {
      state.query = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => render(pane), 140);
    });
    q('#asFav').checked = state.fav;
    q('#asSearch').value = state.query;
    q('#asSort').value = state.sort;
    q('#asFav').addEventListener('change', e => { state.fav = e.target.checked; render(pane); });
    q('#asPack').addEventListener('change', e => {
      state.pack = e.target.value;
      resetPackFilter();
      render(pane);
    });
    q('#asRemovePack').onclick = () => removePack(state.pack);
    q('#asNs').addEventListener('change', e => { state.ns = e.target.value; render(pane); });
    q('#asCat').addEventListener('change', e => { state.cat = e.target.value; render(pane); });
    q('#asSort').addEventListener('change', e => { state.sort = e.target.value; render(pane); });
    q('#asGroups').addEventListener('click', e => {
      const b = e.target.closest('[data-group]'); if(!b) return;
      state.group = b.dataset.group; render(pane);
    });
    q('#asPager').addEventListener('click', e => {
      const b = e.target.closest('[data-page]'); if(!b || b.disabled) return;
      state.page = Math.max(0, state.page + (+b.dataset.page || 0));
      render(pane);
      q('#asGrid').scrollTop = 0;
      try{ pane.querySelector('#asGrid').scrollIntoView({ block:'start' }); }catch(_){}
    });
    q('#asPager').addEventListener('change', e => {
      if(e.target.id !== 'asPageSize') return;
      state.pageSize = Math.max(30, +e.target.value || 120);
      state.page = 0;
      render(pane);
    });
    q('#asGrid').addEventListener('click', e => {
      const c = e.target.closest('[data-asset]'); if(!c) return;
      state.selected = c.dataset.asset;
      renderDetail(pane);
      q('#asGrid').querySelectorAll('[data-asset]').forEach(x => x.classList.toggle('on', x.dataset.asset === state.selected));
    });
    q('#asGrid').addEventListener('dblclick', e => {
      const c = e.target.closest('[data-asset]'); if(!c) return;
      state.selected = c.dataset.asset; renderDetail(pane); useAsReference(c.dataset.asset);
    });
    q('#asDetail').addEventListener('click', e => {
      const b = e.target.closest('[data-as-act]'); if(!b) return;
      const act = b.dataset.asAct;
      if(act === 'ref') useAsReference(state.selected);
      else if(act === 'temporary') editTemporary(state.selected, b);
      else if(act === 'copy') copyToProject(state.selected);
      else if(act === 'path') copyPath(state.selected);
      else if(act === 'fav') toggleFavorite(state.selected, pane);
      else if(act === 'del') deleteAsset(state.selected, pane);
    });
    q('#asDetail').addEventListener('change', e => {
      if(!e.target || e.target.id !== 'asCopyCat') return;
      const ws = currentWS();
      state.copyCat = e.target.value || '';
      state.copyWs = ws && !ws.assetLibrary ? ws.id : '';
    });
    const area = q('.asset-page');
    pane.addEventListener('dragover', e => {
      if(e.dataTransfer && [...e.dataTransfer.types].includes('Files')){ e.preventDefault(); e.stopPropagation(); area.classList.add('drop-on'); }
    }, true);
    pane.addEventListener('dragleave', e => { if(!pane.contains(e.relatedTarget)) area.classList.remove('drop-on'); }, true);
    pane.addEventListener('drop', async e => {
      if(!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault(); e.stopPropagation(); area.classList.remove('drop-on');
      dragDepth = 0; showDrop(false);
      const files=[...e.dataTransfer.files];
      const archives=files.filter(f => /\.(zip|jar)$/i.test(f.name) || /zip|java-archive/.test(f.type));
      const images=files.filter(f => /^image\//.test(f.type));
      for(const a of archives) await importArchive(a);
      if(images.length) await importLoose(images);
    }, true);
  }

  function resetPackFilter(){
    Object.assign(state, {query:'', group:'全部', ns:'全部', cat:'全部', fav:false, selected:null, page:0});
    if(!page?.isConnected) return;
    page.querySelector('#asSearch').value = '';
    page.querySelector('#asFav').checked = false;
  }
  function renderPacks(pane){
    const select = pane.querySelector('#asPack');
    const list = [...packs.values()].sort((a,b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name, 'zh'));
    select.innerHTML = '<option value="">全部素材</option>' + list.map(pack =>
      `<option value="${esc(pack.id)}">${esc(pack.name)}${pack.error ? '（无法读取）' : ''}</option>`).join('');
    if(!packs.has(state.pack)) state.pack = '';
    select.value = state.pack;
    const selected = packs.get(state.pack);
    pane.querySelector('#asRemovePack').hidden = !selected || loadingPacks;
    const bytes = list.reduce((n, pack) => n + pack.size, 0);
    const size = bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB';
    pane.querySelector('#asPackNote').textContent = loadingPacks ? '正在索引已保存的内容包…'
      : packError ? '本地包读取失败：' + packError
      : selected?.error ? '无法读取：' + selected.error
      : list.length ? `${list.length} 个包 · ${size}`
      : '导入 ZIP / JAR 后自动保存，下次打开无需原文件。';
  }
  function render(pane){
    if(!pane?.isConnected) return;
    renderPacks(pane);
    const all = allCards();
    const cards = state.pack ? packs.get(state.pack)?.rows || [] : all;
    const q = pane.querySelector('#asSummary');
    const total = cards.length;
    const localCount = cards.filter(x => x.card.local).length;
    const bytes = cards.reduce((n,x) => n + (x.card.local ? 0 : (x.card.full ? x.card.full.length : 0)), 0);
    const packedCount = packCards.size;
    const summaryBits = [];
    if(localCount) summaryBits.push(localCount + ' 原版引用（本地）');
    if(packedCount && !state.pack) summaryBits.push(packedCount + ' 张来自内容包');
    if(bytes) summaryBits.push((bytes/1024/1024).toFixed(1) + ' MB 卡片数据');
    if(q) q.innerHTML = `<b>${total}</b> 张素材<span>${summaryBits.join(' · ') || '本地素材库'}</span>`;
    const counts = {全部:total, 原版:0, 模组:0, 本地:0, 收藏:0};
    cards.forEach(x => {
      const g=groupOf(x.card.ref); counts[g]=(counts[g]||0)+1;
      if(x.card.ref.favorite) counts.收藏++;
    });
    const gb = pane.querySelector('#asGroups');
    if(gb) gb.innerHTML = ['全部','原版','模组','本地','收藏'].map(g =>
      `<button class="as-group${state.group===g?' on':''}" data-group="${g}">${g}<em>${counts[g]||0}</em></button>`).join('');
    const nsSel=pane.querySelector('#asNs'), catSel=pane.querySelector('#asCat');
    if(nsSel){
      const old=state.ns;
      const names=[...new Set(cards.map(x=>x.card.ref.namespace||'local'))].sort();
      nsSel.innerHTML='<option value="全部">全部</option>'+names.map(n=>`<option value="${esc(n)}">${esc(n)}</option>`).join('');
      nsSel.value = names.includes(old)||old==='全部'?old:'全部'; state.ns=nsSel.value;
    }
    if(catSel){
      const old=state.cat;
      const cs=[...new Set(cards.map(x=>x.card.ref.category||'other'))].sort();
      catSel.innerHTML='<option value="全部">全部</option>'+cs.map(c=>`<option value="${esc(c)}">${esc(CAT_LABEL[c]||c)}</option>`).join('');
      catSel.value = cs.includes(old)||old==='全部'?old:'全部'; state.cat=catSel.value;
    }
    const fp = [state.query, state.group, state.ns, state.cat, state.pack, state.sort, state.fav].join('|');
    if(fp !== lastFilterFP){ lastFilterFP = fp; state.page = 0; }
    const list=filtered(cards);
    /* 素材库动辄几千张，一次全塞进 DOM 会明显卡顿：分页 + 图片懒加载 */
    const PAGE_SIZE = +(state.pageSize || 120);
    const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if(state.page >= totalPages) state.page = totalPages - 1;
    if(state.page < 0) state.page = 0;
    const pageStart = state.page * PAGE_SIZE;
    const pageList = list.slice(pageStart, pageStart + PAGE_SIZE);
    const grid=pane.querySelector('#asGrid');
    const count=pane.querySelector('#asCount');
    if(count) count.textContent=cards.length ? `${list.length} / ${cards.length}` : '';
    if(grid){
      if(!list.length){
        const label = loadingPacks ? '正在索引本地内容包…' : total ? '没有符合筛选条件的素材' : '没有可显示的素材';
        grid.innerHTML = `<div class="as-empty"><b>${label}</b>${!total && !loadingPacks && !state.pack
          ? '<span>拖入 PNG、模组 JAR 或资源包 ZIP。<br>导入后可以查看、收藏，或在编辑器里作为参考图。</span>' : ''}</div>`;
      }else{
        grid.innerHTML=pageList.map(x=>{
          const c=x.card, r=c.ref;
          const anim=isTextureAnimation(c)?'<i class="as-badge anim">动画</i>':'';
          const fav=r.favorite?'<i class="as-badge fav">★</i>':'';
          return `<button class="as-card${state.selected===c.id?' on':''}" data-asset="${esc(c.id)}" title="${esc(c.name+' · '+(r.namespace||'local')+'/'+(r.path||''))}">
            <span class="as-thumb">${c.packId ? packPreviewHTML(c) : texturePreviewHTML(c, c.thumb || c.full, {lazy:true})}</span>
            <span class="as-name">${esc(c.name)}</span>
            <span class="as-meta">${esc(r.namespace||'local')} · ${esc(CAT_LABEL[r.category]||r.category||'其他')}</span>
            ${anim}${fav}
          </button>`;
        }).join('');
      }
    }
    const pager = pane.querySelector('#asPager');
    if(pager){
      if(totalPages <= 1){ pager.hidden = true; pager.innerHTML = ''; }
      else{
        pager.hidden = false;
        pager.innerHTML =
          '<button type="button" class="btn sm" data-page="-1"' + (state.page <= 0 ? ' disabled' : '') + '>上一页</button>' +
          '<span class="as-pager-info">第 <b>' + (state.page + 1) + '</b> / ' + totalPages + ' 页 · 共 ' + list.length + ' 张</span>' +
          '<button type="button" class="btn sm" data-page="1"' + (state.page >= totalPages - 1 ? ' disabled' : '') + '>下一页</button>' +
          '<select class="sel sm" id="asPageSize" title="每页数量">' +
            [60, 120, 240, 480].map(n => '<option value="' + n + '"' + (n === PAGE_SIZE ? ' selected' : '') + '>' + n + ' / 页</option>').join('') +
          '</select>';
      }
    }

    renderDetail(pane);
    paintIcons(page);
  }
  /* 搜索用的拼接串按卡片缓存，避免每次过滤都重新拼接 + toLowerCase */
  function searchBlob(c, r){
    if(c.__q == null){
      c.__q = (c.name + ' ' + (r.path||'') + ' ' + (r.namespace||'') + ' ' + (CAT_LABEL[r.category]||r.category||'')).toLowerCase();
    }
    return c.__q;
  }
  function filtered(cards){
    const q=state.query.trim().toLowerCase();
    return cards.filter(x=>{
      const c=x.card, r=c.ref;
      if(state.group==='收藏' && !r.favorite) return false;
      if(state.group!=='全部' && state.group!=='收藏' && groupOf(r)!==state.group) return false;
      if(state.ns!=='全部' && (r.namespace||'local')!==state.ns) return false;
      if(state.cat!=='全部' && (r.category||'other')!==state.cat) return false;
      if(state.fav && !r.favorite) return false;
      if(q && searchBlob(c, r).indexOf(q) < 0) return false;
      return true;
    }).sort((a,b)=>{
      if(state.sort==='recent') return (b.card.ref.addedAt||0)-(a.card.ref.addedAt||0);
      if(state.sort==='size') return (b.card.ref.width||0)*(b.card.ref.height||0)-(a.card.ref.width||0)*(a.card.ref.height||0);
      if(a.card.local || b.card.local){
        const ca=CAT_RANK[a.card.ref.category] ?? 99, cb=CAT_RANK[b.card.ref.category] ?? 99;
        if(ca !== cb) return ca-cb;
      }
      return String(a.card.name).localeCompare(String(b.card.name),'zh');
    });
  }
  function copyTargetFor(ws){
    if(!ws || ws.assetLibrary) return { canCopy:false, catId:'' };
    if(state.copyWs !== ws.id){
      state.copyWs = ws.id;
      state.copyCat = '';
    }
    const catIds = new Set(ws.cats.map(cat => cat.id));
    if(state.copyCat && state.copyCat !== '__new' && !catIds.has(state.copyCat)) state.copyCat = '';
    const folderCat = S.folder && S.folder.catId;
    let catId = '';
    if(folderCat && catIds.has(folderCat)) catId = folderCat;
    else if(state.copyCat === '__new' || catIds.has(state.copyCat)) catId = state.copyCat;
    else if(ws.cats.length) catId = ws.cats[0].id;
    else catId = '__new';
    return { canCopy:true, catId };
  }
  function copyTargetSelectHTML(){
    const ws = currentWS();
    const info = copyTargetFor(ws);
    if(!info.canCopy){
      const hint = ws && ws.assetLibrary ? '当前是素材库，请先新建/切换项目工作区' : '请先新建/切换项目工作区';
      return `<div class="as-copy-row">
        <label class="as-copy-label" for="asCopyCat">目标大分类</label>
        <select class="as-copy-select" id="asCopyCat" disabled title="${esc(hint)}"><option value="">${esc(hint)}</option></select>
      </div>`;
    }
    const options = ws.cats.map(cat =>
      `<option value="${esc(cat.id)}"${cat.id === info.catId ? ' selected' : ''}>${esc(cat.name)}</option>`).join('') +
      `<option value="__new"${info.catId === '__new' ? ' selected' : ''}>＋ 新建大分类…</option>`;
    return `<div class="as-copy-row">
      <label class="as-copy-label" for="asCopyCat">目标大分类</label>
      <select class="as-copy-select" id="asCopyCat" title="复制到工作区时存放到这个大分类">${options}</select>
    </div>`;
  }
  function renderDetail(pane){
    const box=pane && pane.querySelector('#asDetail');
    if(!box) return;
    const hit=state.selected?cardById(state.selected):null;
    if(!hit){ box.innerHTML='<div class="as-detail-empty">选一张素材查看详情<br><span>可直接设为编辑器参考图</span></div>'; return; }
    const c=hit.card, r=c.ref;
    const size=cardTextureFrameSize(c, r.width, r.height);
    box.innerHTML = `
      <div class="as-preview">${c.packId ? packPreviewHTML(c, c.name) : texturePreviewHTML(c, c.full || c.thumb, {alt:c.name})}</div>
      <h3>${esc(c.name)}</h3>
      <div class="as-detail-meta">
        <div><span>来源</span><b>${esc(groupOf(r))}</b></div>
        <div><span>命名空间</span><b>${esc(r.namespace||'local')}</b></div>
        <div><span>分类</span><b>${esc(CAT_LABEL[r.category]||r.category||'其他')}</b></div>
        <div><span>${size.frames > 1 ? '帧尺寸' : '尺寸'}</span><b>${texturePreviewLabel(size)}</b></div>
        <div><span>路径</span><b title="${esc(r.path||'')}">${esc(r.path||'')}</b></div>
        ${r.source?`<div><span>来源包</span><b title="${esc(r.source)}">${esc(r.source)}</b></div>`:''}
        ${cardTextureMcmeta(c)?.animation?'<div><span>动画</span><b>有 .mcmeta</b></div>':''}
      </div>
      ${copyTargetSelectHTML()}
      <div class="as-detail-actions">
        <button class="btn pri" data-as-act="temporary" title="打开独立副本，不修改原素材">临时编辑</button>
        <button class="btn" data-as-act="ref">设为参考图</button>
        <button class="btn" data-as-act="copy">复制到工作区</button>
        <button class="btn sm" data-as-act="path">复制路径</button>
        ${c.local ? '<span class="as-local-note">本地原版资产 · 不随 GitHub 上传</span>' : `<button class="btn sm" data-as-act="fav">${r.favorite?'取消收藏':'收藏'}</button>${c.packId ? '' : '<button class="btn sm danger" data-as-act="del">删除</button>'}`}
      </div>
      <p class="as-detail-tip">双击素材可直接设为参考图。参考图会进入当前/最近一次动画编辑器的「参考图」面板。</p>`;
  }

  /* ---------------- 导入 ---------------- */
  async function importLoose(files){
    const w=workspace();
    showImport(true, `准备导入 ${files.length} 张 PNG…`);
    let added=0, dup=0, failed=0, done=0;
    for(const file of files){
      try{
        const im=await imageOfFile(file);
        const rec=encodeImage(im, 256);
        const name=file.name.replace(/\.[^.]+$/,'');
        const path='local/'+file.name;
        if(exists(w,'local',path)){ dup++; }
        else{
          addCard(w,'本地',{
            id:'a'+Date.now().toString(36)+Math.random().toString(36).slice(2,5),
            name, meta:rec.w+'×'+rec.h+' · 本地', badge:'素材', type:'item',
            thumb:rec.thumb, full:rec.full,
            ref:{namespace:'local',path,category:'other',group:'本地',source:file.name,width:rec.w,height:rec.h,addedAt:Date.now(),favorite:false}
          });
          added++;
        }
      }catch(_){ failed++; }
      done++;
      updateImport(done, files.length, `已处理 ${done}/${files.length}`);
    }
    saveData();
    showImport(false);
    render(page);
    toast(`素材库：新增 ${added}，重复 ${dup}${failed?'，失败 '+failed:''}`);
  }

  async function importArchive(file){
    if(importing || removingPack) return;
    importing = true;
    showImport(true, `筛选 ${file.name} 中的纹理…`);
    let converted = false;
    try{
      await ensurePacks();
      const {blob, entries, textures} = await PWPackConvert.convert('textures', file, {
        maxOutputBytes:PWLocalPacks.MAX_BYTES, verifyCRC:true
      });
      const rows = await buildPackCards(entries, textures);
      converted = true;
      updateImport(2, 3, `正在保存 ${rows.length} 张纹理到本地内容包…`);
      const pack = await PWLocalPacks.save('textures', file.name, blob);
      const duplicate = packs.has(pack.id);
      putPack(pack, rows);
      rememberArchive(pack.id, blob.size, entries);
      state.pack = pack.id;
      resetPackFilter();
      toast(duplicate ? `已保存相同内容包（${rows.length} 张），没有重复存储` : `已保存 ${rows.length} 张纹理到本地包，下次打开会自动恢复`);
      return pack;
    }catch(err){
      toast((converted ? '未能保存本地包，原有素材未变：' : '导入失败：') + (err.message || err));
    }finally{
      importing = false;
      showImport(false);
    }
  }

  function classify(path){
    const m=/^assets\/([^/]+)\/textures\/(.+)$/i.exec(path);
    if(m){
      const namespace=m[1], rel=m[2];
      const category=(rel.split('/')[0]||'other').toLowerCase();
      return {namespace,category,group:namespace==='minecraft'?'原版':'模组'};
    }
    return {namespace:'local',category:'other',group:'本地'};
  }
  function exists(w,namespace,path){
    return w.cats.some(cat => cat.cards.some(c => c.ref && c.ref.namespace===namespace && c.ref.path===path));
  }
  function addCard(w,groupName,card){
    let cat=w.cats.find(c=>c.name===groupName);
    if(!cat){ cat={id:uidWs(),name:groupName,open:true,cards:[]}; w.cats.push(cat); }
    cat.cards.unshift(card);
  }
  function imageOfFile(file){ return imageOfBlob(file); }
  function imageOfBlob(blob){
    return new Promise((resolve,reject)=>{
      const url=URL.createObjectURL(blob); const im=new Image();
      im.onload=()=>{ URL.revokeObjectURL(url); resolve(im); };
      im.onerror=()=>{ URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
      im.src=url;
    });
  }
  function encodeImage(im,cap){
    const w=im.naturalWidth||im.width, h=im.naturalHeight||im.height;
    const thumb=makeThumbInfo(im,w,h);
    const sc=Math.min(1, cap/Math.max(w,h));
    const fc=document.createElement('canvas');
    fc.width=Math.max(1,Math.round(w*sc)); fc.height=Math.max(1,Math.round(h*sc));
    const fg=fc.getContext('2d'); fg.imageSmoothingEnabled=false; fg.drawImage(im,0,0,fc.width,fc.height);
    return {thumb:thumb.url,thumbW:thumb.w,thumbH:thumb.h,full:fc.toDataURL('image/png'),w,h};
  }
  function showImport(on,msg){
    if(!page) return;
    const box=page.querySelector('#asImporting');
    if(box) box.hidden=!on;
    if(msg) updateImport(0,1,msg);
    if(!on && page) render(page);
  }
  function updateImport(current,total,msg){
    if(!page) return;
    const p=page.querySelector('#asProgress'), bar=page.querySelector('#asBar');
    if(p) p.textContent=msg||'';
    if(bar) bar.style.width=Math.round(current/Math.max(1,total)*100)+'%';
  }

  /* ---------------- 操作 ---------------- */
  function assetById(id){
    const hit=cardById(id); return hit?hit.card:null;
  }
  function editorForReference(){
    const active=activeTab();
    const isRefEditor = t => t && t._frame && (t.kind === 'anim' || t.kind === 'tex' || t.kind === 'ctex');
    if(isRefEditor(active)) return active;
    const last=S.tabs.find(t=>t.id===S.lastEditor && isRefEditor(t));
    if(isRefEditor(last)) return last;
    const any=S.tabs.slice().reverse().find(isRefEditor);
    return any||null;
  }
  async function editTemporary(id, button){
    const card = assetById(id);
    if(!card || button.disabled) return;
    const stillCurrent = () => button.isConnected && state.selected === id && activeTab()?.kind === 'assets';
    button.disabled = true;
    try{
      const url = card.packId ? await packTextureURL(card) : card.ref.localURL || card.full;
      await openTemporaryTexture({name:card.name, url, mcmeta:cardTextureMcmeta(card), texSize:card.texSize, anim:!!card.anim, stillCurrent});
    }catch(err){ toast('打开临时编辑失败：' + err.message); }
    finally{ button.disabled = false; }
  }
  async function useAsReference(id){
    const c=assetById(id); if(!c){ toast('先选一张素材'); return; }
    const t=editorForReference();
    if(!t || !t._frame){ toast('先打开一个纹理 / 动画编辑器，再点「设为参考图」'); return; }
    try{
      const w=t._frame.contentWindow;
      const source = c.packId ? await packTextureURL(c) : c.full || c.thumb;
      const url=await textureReferenceURL(source, c);
      if(!S.tabs.includes(t) || typeof w.rpLoadImage!=='function') throw new Error('当前编辑器没有参考图面板');
      activateTab(t.id);
      w.rpLoadImage(url);
      toast('已设为参考图：'+c.name);
    }catch(err){
      toast('设置参考图失败：'+err.message);
    }
  }
  async function copyPath(id){
    const c=assetById(id); if(!c) return;
    const text=c.ref.path||c.name;
    try{ await navigator.clipboard.writeText(text); toast('已复制路径：'+text); }
    catch(_){ toast('复制失败，路径：'+text); }
  }
  function toggleFavorite(id,pane){
    const c=assetById(id); if(!c) return;
    if(c.local){ toast('原版资产不支持收藏'); return; }
    const favorite = !c.ref.favorite;
    if(c.packId){
      const next = new Set(packFavorites);
      if(favorite) next.add(id); else next.delete(id);
      try{ localStorage.setItem(PACK_FAV_KEY, JSON.stringify([...next])); }
      catch(_){ toast('收藏未保存：本地存储空间不足或不可用'); return; }
      if(favorite) packFavorites.add(id); else packFavorites.delete(id);
    }
    c.ref.favorite = favorite;
    const saved = c.packId || saveData();
    render(pane||page);
    toast(!saved ? '收藏变更未保存' : favorite ? '已收藏' : '已取消收藏');
  }
  async function copyToProject(id){
    const c=assetById(id); if(!c) return;
    const ws=currentWS();
    if(!ws || ws.assetLibrary){ toast('请先新建或切换到项目工作区'); return; }
    if(state.copyWs !== ws.id){
      state.copyWs = ws.id;
      state.copyCat = '';
    }
    const sel = page && page.querySelector('#asCopyCat');
    let choice = sel ? sel.value : (state.copyCat || '');
    if(!choice && !ws.cats.length) choice = '__new';
    let newCatName = null;
    if(choice === '__new'){
      const raw = typeof prompt === 'function' ? prompt('新建大分类名称', '') : null;
      if(raw == null) return;
      newCatName = String(raw).trim();
      if(!newCatName){ toast('大分类名称不能为空'); return; }
    }
    const copy=JSON.parse(JSON.stringify(c));
    if(c.packId){
      try{
        const blob = await readPackTexture(c);
        const im = await imageOfBlob(blob);
        const size = cardTextureFrameSize(c, im.naturalWidth, im.naturalHeight);
        const ti = makeThumbInfo(im, size.w, size.h);
        Object.assign(copy, {full:await blobToDataURL(blob), thumb:ti.url, thumbW:ti.w, thumbH:ti.h});
      }catch(err){ toast('读取本地纹理失败：'+err.message); return; }
      delete copy.packId;
      delete copy.__q;
    }else if(c.local && c.ref && c.ref.localURL){
      try{
        const res=await fetch(c.ref.localURL);
        if(!res.ok) throw new Error('HTTP '+res.status);
        const im=await imageOfBlob(await res.blob());
        const size=cardTextureFrameSize(c, im.naturalWidth, im.naturalHeight);
        const rec=encodeImage(im,size.frames > 1 ? Infinity : 256);
        const ti=size.frames > 1 ? makeThumbInfo(im, size.w, size.h) : null;
        copy.thumb=ti ? ti.url : rec.thumb;
        copy.thumbW=ti ? ti.w : rec.thumbW;
        copy.thumbH=ti ? ti.h : rec.thumbH;
        copy.full=rec.full;
        copy.ref.width=rec.w; copy.ref.height=rec.h;
        if(size.frames > 1){
          copy.texSize=size;
          copy.anim=true;
        }
        copy.ref.localURL=null;
      }catch(err){ toast('读取原版纹理失败：'+err.message); return; }
    }
    if(!WS.includes(ws)){ toast('目标工作区已不存在'); return; }
    copy.local=false;
    copy.id='a'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
    copy.badge=isTextureAnimation(copy)?'动画':'素材'; copy.meta=(copy.meta||'')+' · 来自素材库';
    let target = null, createdCat = null;
    if(newCatName){
      target = ws.cats.find(cat => cat.name === newCatName) || null;
      if(!target){
        target = {id:uidWs(), name:newCatName, open:true, cards:[]};
        ws.cats.push(target);
        createdCat = target;
      }
    }else{
      target = ws.cats.find(cat => cat.id === choice) || null;
      if(!target && ws.cats.length) target = ws.cats[0];
      if(!target){
        target = {id:uidWs(), name:'默认', open:true, cards:[]};
        ws.cats.push(target);
        createdCat = target;
      }
    }
    target.cards.unshift(copy);
    if(!saveData()){
      target.cards.shift();
      if(createdCat){
        const idx = ws.cats.indexOf(createdCat);
        if(idx >= 0) ws.cats.splice(idx, 1);
      }
      toast('未能保存到工作区，素材仍保留在素材库中');
      return;
    }
    state.copyCat = target.id;
    state.copyWs = ws.id;
    if(sel && target){
      if(![...sel.options].some(o => o.value === target.id) && typeof document !== 'undefined'){
        const opt = document.createElement('option');
        opt.value = target.id;
        opt.textContent = target.name;
        const newOpt = sel.querySelector('option[value="__new"]');
        if(newOpt) sel.insertBefore(opt, newOpt); else sel.appendChild(opt);
      }
      sel.value = target.id;
    }
    refreshList(); renderStatus();
    toast('已复制到工作区：'+ws.name+' → '+target.name);
  }
  let removingPack = false;
  function removePack(id){
    const pack = packs.get(id);
    if(!pack || removingPack || importing || loadingPacks) return;
    confirmDialog('移除本地内容包', `从素材库移除「${pack.name}」？原始 JAR / ZIP 和已复制到工作区的卡片不会被删除。`, '移除内容包', async () => {
      if(removingPack || importing || !packs.has(id)) return;
      removingPack = true;
      try{
        await PWLocalPacks.remove('textures', id);
        packs.delete(id);
        archiveCache.delete(id);
        for(const {card} of pack.rows || []){
          packCards.delete(card.id);
          packFavorites.delete(card.id);
          if(state.selected === card.id) state.selected = null;
        }
        try{ localStorage.setItem(PACK_FAV_KEY, JSON.stringify([...packFavorites])); }catch(_){}
        pluginTexCache.clear();
        if(state.pack === id) state.pack = '';
        render(page);
        toast('已移除本地内容包：' + pack.name);
      }catch(err){ toast('未能移除本地内容包：' + err.message); }
      finally{ removingPack = false; }
    });
  }
  function deleteAsset(id,pane){
    const c=assetById(id); if(!c) return;
    if(c.local || c.packId){ toast('这张素材来自内容包'); return; }
    confirmDialog('删除素材','确定从素材库删除「'+c.name+'」？','删除',()=>{
      for(const w of WS){
        if(!w.assetLibrary) continue;
        w.cats.forEach(cat=>{ cat.cards=cat.cards.filter(x=>x.id!==id); });
      }
      state.selected=null; saveData(); render(pane||page);
      toast('已删除素材');
    });
  }

  const pluginTexCache = new Map();
  async function blobToDataURL(blob){
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(fr.error || new Error('读取失败'));
      fr.readAsDataURL(blob);
    });
  }
  async function resolveTextures(paths, refresh){
    await ensureLocal();
    const want = [...new Set((Array.isArray(paths) ? paths : []).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 400);
    const out = Object.create(null);
    if(!want.length) return out;
    const packMap = new Map();
    const wanted = new Set(want);
    for(const {card} of packCards.values()){
      const path = card.ref.path;
      if(!wanted.has(path)) continue;
      const existing = packMap.get(path);
      if(!existing || card.ref.addedAt > existing.ref.addedAt) packMap.set(path, card);
    }
    const localMap = new Map();
    localCards().forEach(entry => {
      const card = entry && entry.card;
      if(card && card.ref && card.ref.path && card.ref.localURL) localMap.set(card.ref.path, card);
    });
    const customMap = new Map();
    for(const w of WS){
      if(!w.assetLibrary) continue;
      for(const cat of (w.cats || [])){
        for(const c of (cat.cards || [])){
          if(c.ref && c.ref.path && !customMap.has(c.ref.path)) customMap.set(c.ref.path, c);
        }
      }
    }
    const pending = [];
    for(const p of want){
      if(!refresh && pluginTexCache.has(p)){
        out[p] = pluginTexCache.get(p);
        continue;
      }
      const packed = packMap.get(p), legacy = localMap.get(p), custom = customMap.get(p);
      if(refresh) pluginTexCache.delete(p);
      if(packed || legacy) pending.push({path:p, packed, legacy, custom});
      else if(custom) out[p] = custom.full || custom.thumb;
    }
    let next = 0;
    const read = async () => {
      while(next < pending.length){
        const {path, packed, legacy, custom} = pending[next++];
        let data;
        if(packed){
          try{ data = await packTextureURL(packed); }catch(_){}
        }
        if(!data && legacy){
          try{
            const res = await fetch(legacy.ref.localURL, {cache:refresh ? 'reload' : 'default', signal:AbortSignal.timeout(5000)});
            const blob = res.ok ? await res.blob() : null;
            if(blob?.type === 'image/png' && blob.size) data = await blobToDataURL(blob);
          }catch(_){}
        }
        if(data){
          if(!packed && data.length <= 128 * 1024){
            pluginTexCache.set(path, data);
            if(pluginTexCache.size > 400) pluginTexCache.delete(pluginTexCache.keys().next().value);
          }
          out[path] = data;
        }else if(custom && (custom.full || custom.thumb)) out[path] = custom.full || custom.thumb;
      }
    };
    await Promise.all(Array.from({ length:Math.min(8, pending.length) }, read));
    return out;
  }
  async function importPluginTextures(items){
    const list = Array.isArray(items) ? items.slice(0, 800) : [];
    const w = workspace();
    let dup = 0, failed = 0;
    const added = new Set();
    for(const item of list){
      if(!item || !item.path || !item.data) continue;
      try{
        const path = String(item.path).replace(/\\/g, '/');
        const cls = classify(path);
        const ns = item.namespace || cls.namespace || 'mod';
        if(exists(w, ns, path)){ dup++; continue; }
        const mcmeta = parseTextureMcmeta(item.mcmeta);
        let thumb = item.data, full = item.data, width = +item.width || 16, height = +item.height || 16;
        let thumbW = null, thumbH = null;
        try{
          const blob = await (await fetch(item.data)).blob();
          const im = await imageOfBlob(blob);
          const size = textureFrameSize(im.naturalWidth, im.naturalHeight, mcmeta);
          const rec = encodeImage(im, size.frames > 1 || mcmeta?.animation ? Infinity : 256);
          thumb = rec.thumb; thumbW = rec.thumbW; thumbH = rec.thumbH;
          if(size.frames > 1){
            const ti = makeThumbInfo(im, size.w, size.h);
            thumb = ti.url; thumbW = ti.w; thumbH = ti.h;
          }
          full = rec.full; width = rec.w; height = rec.h;
        }catch(_){}
        const name = item.name || path.split('/').pop().replace(/\.png$/i, '');
        const catSlug = item.category || cls.category || 'block';
        const size = textureFrameSize(width, height, mcmeta);
        const {frames} = size;
        const card = {
          id:'a' + Date.now().toString(36) + Math.random().toString(36).slice(2,6),
          name,
          meta:`${texturePreviewLabel(size)} · ${ns} · ${CAT_LABEL[catSlug] || catSlug}`,
          badge: frames > 1 ? '动画' : '素材',
          anim: frames > 1,
          type:'item',
          thumb, thumbW, thumbH, full,
          ref:{
            namespace:ns, path, category:catSlug, group:cls.group || '模组',
            source:item.source || '机械动力扩展', width, height,
            addedAt:Date.now(), favorite:false, mcmeta
          }
        };
        if(frames > 1 || mcmeta?.animation) card.texSize = size;
        if(mcmeta) card.mcmeta = mcmeta;
        addCard(w, cls.group || '模组', card);
        added.add(card);
      }catch(_){ failed++; }
    }
    if(added.size && !saveData()){
      for(const cat of w.cats) cat.cards = cat.cards.filter(card => !added.has(card));
      return {added:0, dup, failed:failed + added.size, total:list.length, saved:false};
    }
    if(added.size && page?.isConnected) render(page);
    return {added:added.size, dup, failed, total:list.length, saved:true};
  }

  return {
    open, openBranch, mount, init,
    registerBranch, unregisterBranch, branches:listBranches, getBranch, activeBranch,
    ensureLocal, localAssets, packPreviewHTML, packTextureURL, ensureWorkspace,
    allCards, useAsReference, importLoose, importArchive, resolveTextures, importPluginTextures
  };
})();

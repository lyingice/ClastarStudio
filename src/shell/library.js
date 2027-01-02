/* ---------- 当前工作区 ---------- */
function currentWS(){ return WS.find(w => w.id === S.wsId) || null; }
function cats(){ const w = currentWS(); return w ? w.cats : []; }

function findCat(id){ return cats().find(c => c.id === id) || null; }
function createSlotKey(slot){
  return String((slot && (slot.packPath || slot.id || slot.label)) || '');
}
function findCreateSlot(card, key){
  const slots = card && card.create && Array.isArray(card.create.slots) ? card.create.slots : null;
  if(!slots || !key) return null;
  return slots.find(slot => {
    const k = createSlotKey(slot);
    return k === key || slot.id === key || slot.packPath === key || slot.label === key;
  }) || null;
}
function updateCreateCardTexture(cardId, slotKey, data, mcmeta){
  if(!cardId || !slotKey || typeof data !== 'string') return null;
  const hit = (typeof findCardAnywhere === 'function')
    ? findCardAnywhere(cardId)
    : (findCard(cardId) || null);
  if(!hit || !hit.card) return null;
  const slot = findCreateSlot(hit.card, slotKey);
  if(!slot) return null;
  slot.data = data;
  if(mcmeta !== undefined) slot.mcmeta = mcmeta || null;
  saveData();
  return { card:hit.card, slot, hit };
}

/* 导入时的原始材质：只记录用户第一次进入画布编辑的那个槽位，
   避免给每张卡都复制一份大数据；方块编辑器保存时会整体替换 block 字段，
   所以原图放在卡片顶层而不是 block 里面。 */
function rememberBlockOriginal(card, slot, data, meta, size){
  if(!card || !slot || typeof data !== 'string' || !data) return false;
  const box = card.blockOriginals || (card.blockOriginals = {});
  if(box[slot]) return false;
  box[slot] = {
    data,
    meta: meta || null,
    w: size && Number(size.w) || null,
    h: size && Number(size.h) || null
  };
  if(typeof saveSoon === 'function') saveSoon();
  return true;
}
function blockOriginalOf(card, slot){
  return card && card.blockOriginals && card.blockOriginals[slot] || null;
}
function rememberCreateOriginal(card, slotKey, data, mcmeta, size){
  if(!card || !slotKey || typeof data !== 'string' || !data) return false;
  const box = card.createOriginals || (card.createOriginals = {});
  if(box[slotKey]) return false;
  box[slotKey] = {
    data,
    mcmeta: mcmeta || null,
    w: size && Number(size.w) || null,
    h: size && Number(size.h) || null
  };
  if(typeof saveSoon === 'function') saveSoon();
  return true;
}
function createOriginalOf(card, slotKey){
  return card && card.createOriginals && card.createOriginals[slotKey] || null;
}
function findCard(id){
  for(const cat of cats()){
    const i = cat.cards.findIndex(c => c.id === id);
    if(i >= 0) return { cat, card: cat.cards[i], index: i, list: cat.cards };
    for(const f of cat.cards){
      if(f.type === 'folder' && f.cards){
        const j = f.cards.findIndex(c => c.id === id);
        if(j >= 0) return { cat, folder: f, card: f.cards[j], index: j, list: f.cards };
      }
    }
  }
  return null;
}
function currentFolder(){
  if(!S.folder) return null;
  const cat = findCat(S.folder.catId);
  if(!cat){ S.folder = null; return null; }
  const f = cat.cards.find(c => c.id === S.folder.cardId);
  if(!f || !f.cards){ S.folder = null; return null; }
  return { cat, folder: f };
}
function catOpen(cat){ return S.query.trim() ? true : cat.open !== false; }
function cardCount(w){ return w.cats.reduce((n, c) => n + c.cards.length, 0); }

/* ---------------- 卡片移动：拖拽 / 移动到文件夹 ---------------- */
/* 目标：{ cat, folder|null, before|null }；before 为 null 时追加到末尾 */
function moveTargetList(target){
  if(!target || !target.cat) return null;
  return target.folder ? (Array.isArray(target.folder.cards) ? target.folder.cards : null) : target.cat.cards;
}
function workspaceFolders(){
  const out = [];
  cats().forEach(cat => {
    (cat.cards || []).forEach(card => {
      if(card && card.type === 'folder' && Array.isArray(card.cards)) out.push({ cat, folder:card });
    });
  });
  return out;
}
function resolveMoveIds(ids){
  const seen = new Set();
  return (ids || []).filter(id => {
    if(!id || seen.has(id)) return false;
    seen.add(id);
    return !!findCard(id);
  });
}
function moveCardsTo(ids, target){
  const list = moveTargetList(target);
  if(!list) return false;
  const unique = resolveMoveIds(ids);
  const hits = unique.map(id => findCard(id)).filter(Boolean);
  if(!hits.length) return false;
  if(target.folder){
    for(const hit of hits){
      if(hit.card.type === 'folder'){ toast('文件夹不能放进文件夹'); return false; }
      if(hit.card.id === target.folder.id){ toast('不能把文件夹移入自身'); return false; }
    }
  }
  if(target.before && !target.cat.cards.includes(target.before) && !(target.folder && target.folder.cards.includes(target.before))) target.before = null;
  const cards = hits.map(hit => hit.card);
  const moving = new Set(cards);
  const affected = new Set(hits.map(hit => hit.list));
  affected.forEach(arr => {
    for(let i = arr.length - 1; i >= 0; i--){ if(moving.has(arr[i])) arr.splice(i, 1); }
  });
  let at = list.length;
  if(target.before){
    const idx = list.indexOf(target.before);
    if(idx >= 0) at = idx;
  }
  list.splice(at, 0, ...cards);
  saveData();
  refreshList();
  renderWorkspaces();
  const where = target.folder ? '文件夹「' + target.folder.name + '」' : '「' + target.cat.name + '」';
  toast(cards.length > 1 ? `已移动 ${cards.length} 项到${where}` : `已移动到${where}`);
  return true;
}
function openMoveDialog(ids, onDone){
  ids = resolveMoveIds(ids);
  if(!ids.length) return;
  const cards = ids.map(id => findCard(id).card);
  const hasFolder = cards.some(c => c.type === 'folder');
  const folders = workspaceFolders().filter(entry => !ids.includes(entry.folder.id));
  const catRows = cats().map(cat => {
    const label = hasFolder ? '移到大类别根目录' : '放到大类别根目录';
    return '<div class="opt mv-opt" data-mv-cat="' + esc(cat.id) + '">' +
      '<div class="oi">' + iconSVG('folder', 16) + '</div>' +
      '<div class="ot"><b>' + esc(cat.name) + '</b><span>' + label + ' · ' + cat.cards.length + ' 项</span></div></div>';
  }).join('');
  const folderRows = hasFolder ? '' : folders.map(entry =>
    '<div class="opt mv-opt" data-mv-cat="' + esc(entry.cat.id) + '" data-mv-folder="' + esc(entry.folder.id) + '">' +
    '<div class="oi">' + iconSVG('folder', 16) + '</div>' +
    '<div class="ot"><b>' + esc(entry.folder.name) + '</b><span>' + esc(entry.cat.name) + ' · ' + (entry.folder.cards || []).length + ' 项</span></div></div>'
  ).join('');
  $('#dlgTitle').innerHTML = iconSVG('folder', 14) + ' 移动到';
  $('#dlgBody').innerHTML =
    '<div class="hintline" style="text-align:left;margin:0 0 8px;font-size:11.5px">' +
      (cards.length > 1 ? '已选 ' + cards.length + ' 项。' : '') +
      '选择目标文件夹或大类别。列表里没有合适的文件夹时可以新建一个。' +
    '</div>' +
    (folderRows ? '<div class="mv-sec">文件夹</div>' + folderRows : '<div class="hintline" style="text-align:left;font-size:11.5px;margin:0 0 6px">还没有文件夹，可以在下方新建。</div>') +
    '<div class="mv-sec">大类别</div>' + catRows +
    (hasFolder ? '<div class="hintline" style="text-align:left;font-size:11.5px;margin:6px 0 0">文件夹不能再嵌套文件夹，只能移动到大类别根目录。</div>' : '') +
    (hasFolder ? '' : '<button type="button" class="btn sm" id="mvNewFolder" style="width:100%;justify-content:center;margin-top:10px">＋ 新建文件夹并移动</button>');
  dlgOkFn = () => closeDialog();
  $('#dlgOk').textContent = '关闭';
  $('#dlgCancel').style.display = 'none';
  $('#modal').classList.add('on');
  paintIcons($('#modal'));
  const body = $('#dlgBody');
  body.onclick = e => {
    const row = e.target.closest('[data-mv-cat]');
    if(row){
      const cat = findCat(row.dataset.mvCat);
      if(!cat) return;
      const folderId = row.dataset.mvFolder || null;
      const folder = folderId ? cat.cards.find(c => c.id === folderId && c.type === 'folder') : null;
      if(folderId && !folder) return;
      if(moveCardsTo(ids, { cat, folder, before:null })){
        closeDialog();
        if(typeof onDone === 'function') onDone();
      }
      return;
    }
    if(e.target.closest('#mvNewFolder')){
      const first = findCard(ids[0]);
      const cat = first ? first.cat : cats()[0];
      if(!cat){ toast('先新建一个大类别'); return; }
      askName('新建文件夹', '新文件夹 ' + ((cat.cards || []).filter(c => c.type === 'folder').length + 1), name => {
        const folder = { id:'f' + Date.now().toString(36), name, meta:'文件夹 · 0 项', badge:'文件夹', type:'folder', cards:[] };
        cat.cards.unshift(folder);
        if(moveCardsTo(ids, { cat, folder, before:null })){
          closeDialog();
          if(typeof onDone === 'function') onDone();
        }
      });
    }
  };
}


function sortCards(arr){
  if(S.sort === 'name') arr.sort((a,b) => a.name.localeCompare(b.name, 'zh'));
  else if(S.sort === 'type') arr.sort((a,b) => (a.badge || '').localeCompare(b.badge || ''));
  return arr;
}
function filterCards(list){
  let arr = list.slice();
  if(S.query.trim()){
    const q = S.query.trim().toLowerCase();
    arr = arr.filter(c => (c.name + ' ' + (c.badge || '')).toLowerCase().includes(q));
  }
  return sortCards(arr);
}
function catCards(cat){ return filterCards(cat.cards); }
function visibleCount(){ return cats().reduce((n, c) => n + catCards(c).length, 0); }

/* ---------------- 多选 ---------------- */
function pickCount(){ return S.picked ? S.picked.size : 0; }
function clearPicks(){
  if(S.picked) S.picked.clear();
  S.selectMode = false;
}
function setSelectMode(on){
  S.selectMode = !!on;
  if(!S.selectMode && S.picked) S.picked.clear();
  if(S.selectMode){
    const t = activeTab();
    if(!t || t.kind !== 'home') goHome();
  }
  renderContent();
  renderStatus();
  if(S.selectMode) toast('点作品多选 · 再点一次取消');
}
function togglePick(id){
  if(!S.picked) S.picked = new Set();
  if(S.picked.has(id)) S.picked.delete(id); else S.picked.add(id);
  $$('#catList .card[data-card]').forEach(el => {
    if(el.dataset.card === id){
      el.classList.toggle('picked', S.picked.has(id));
      const box = el.querySelector('.pickbox');
      if(box) box.classList.toggle('on', S.picked.has(id));
    }
  });
  updateSelBar();
  renderStatus();
}
function visiblePickIds(){
  const out = [];
  if(currentFolder()){
    filterCards(currentFolder().folder.cards).forEach(c => { if(c.type !== 'folder') out.push(c.id); });
  } else {
    cats().forEach(cat => filterCards(cat.cards).forEach(c => {
      if(c.type === 'folder'){
        if(c.cards) c.cards.forEach(x => out.push(x.id));
      } else out.push(c.id);
    }));
  }
  return out;
}
function updateSelBar(){
  const n = pickCount();
  const cnt = $('#msCount');
  if(cnt) cnt.textContent = String(n);
  const go = $('#msExport');
  if(go) go.disabled = n === 0;
  const all = $('#msAll');
  if(all) all.textContent = '全选';
}


/* ---------- 左栏工作区列表 ---------- */
function renderWorkspaces(){
  const tc = $('#trashCount');
  if(tc) tc.textContent = TRASH.length ? String(TRASH.length) : '';
  const projects = projectWorkspaces();
  const wc = $('#wsCount');
  if(wc) wc.textContent = projects.length ? String(projects.length) : '';
  const box = $('#wsList'); if(!box) return;
  box.innerHTML = projects.length ? projects.map(w => `
    <button class="nav ${w.id === S.wsId ? 'on' : ''}" data-ws="${w.id}">
      <span class="ico">${iconSVG('folder', 16)}</span>
      <span class="ws-name">${esc(w.name)}</span>
      <span class="ws-count">${cardCount(w)}</span>
    </button>`).join('') : '<div class="rail-empty">还没有工作区<br>点右上角 ＋ 新建一个</div>';
  if(typeof renderQuickRail === 'function') renderQuickRail();
}

function selectWorkspace(id){
  const w = WS.find(w => w.id === id);
  if(!w || w.assetLibrary) return;
  S.wsId = id; S.sel = null; S.folder = null; S.query = '';
  clearPicks();
  saveSoon(); renderWorkspaces();
  const t = activeTab();
  if(!t || t.kind !== 'home') goHome();
  else { renderContent(); renderStatus(); }
}
function newWorkspace(after){
  askName('新建工作区', '新工作区 ' + (projectWorkspaces().length + 1), name => {
    const w = { id: uidWs(), name, cats: [{ id: uidWs(), name: '默认', open: true, cards: [] }] };
    WS.push(w);
    saveData();
    selectWorkspace(w.id);
    toast(`已新建工作区「${name}」`);
    if(typeof after === 'function') after(w);
  });
}
function deleteWorkspace(w){
  confirmDialog('删除工作区', `「${w.name}」里的 ${cardCount(w)} 个内容会一起删掉，这个操作不能撤销。`, '删除', () => {
    WS = WS.filter(x => x.id !== w.id);
    if(S.wsId === w.id){ S.wsId = (projectWorkspaces()[0] || {}).id || null; clearPicks(); }
    saveData(); renderWorkspaces();
    const t = activeTab();
    if(t && t.kind === 'home') renderContent();
    renderStatus();
    toast('已删除工作区');
  });
}

/* ---------- 渲染 ---------- */
function modHomeSlotHTML(){
  return (typeof PWModWorkspace !== 'undefined' && typeof PWModWorkspace.mountHome === 'function')
    ? '<div class="mod-home-slot" id="modHome"></div>'
    : '';
}
function homeHTML(){
  const modHome = modHomeSlotHTML();
  const ws = currentWS();
  if(!ws){
    return `${modHome}<div class="welcome">
      <div class="wel-ico">${iconSVG('grid', 44)}</div>
      <h2>还没有工作区</h2>
      <p>工作区相当于一个项目 / 一个模组。建一个，然后在里面按大类别收纳贴图与动画。</p>
      <button class="btn pri" id="wsAddBig">＋ 新建工作区</button>
      ${(typeof PWExtensions === 'undefined' || PWExtensions.isEnabled('color-studio')) ? '<button class="btn" id="welColor" style="margin-left:8px">色彩拓展</button>' : ''}
      <button class="btn" id="welTutorial" style="margin-left:8px">使用教程</button>
    </div>`;
  }
  const list = S.query.trim() ? cats() : cats();
  return `
    <div class="content-head">
      <div class="crumbs">${currentFolder()
          ? `<a class="crumb-link" id="crumbRoot">${esc(ws.name)}</a> <span>/</span> <b>${esc(currentFolder().folder.name)}</b>`
          : `<b>${esc(ws.name)}</b>`}</div>
      <div class="tools">
        <label class="search">${iconSVG('search', 12)}
          <input id="q" placeholder="搜索…" value="${esc(S.query)}">
        </label>
        <button class="btn" id="btnWhiteModelDirect" title="导入 Blockbench .bbmodel 或 Bedrock .geo.json 白模">导入白模</button>
        <button class="btn" id="btnSort">排序：${S.sort==='name'?'名称':S.sort==='type'?'类型':'默认'}</button>
        <button class="btn" id="btnMode">${S.mode==='grid'?'网格':'列表'}</button>
        <button class="btn ${S.selectMode?'pri':''}" id="btnSelect">${S.selectMode?'多选中':'多选'}</button>
      </div>
    </div>
    ${S.selectMode ? `<div class="ms-bar" id="msBar">
      <span class="ms-count"><b id="msCount">${pickCount()}</b> 已选</span>
      <button class="btn sm" id="msAll">全选</button>
      <button class="btn sm" id="msNone">清空</button>
      <button class="btn sm pri" id="msExport"${pickCount() ? '' : ' disabled'}>导出资源包</button>
      <button class="btn sm" id="msDone">完成</button>
    </div>` : ''}
    <div class="scroll">
      ${modHome}
      <div class="sect">
        ${currentFolder() ? '' : `<div class="cq-head">
          <h3>大类别<span class="count" id="totalCount">${cats().length}</span>
            <span class="cq-tip" id="catTip">${cardCount(ws)} 个内容</span>
          </h3>
          <button class="btn sm" id="catAdd" title="新建一个大类别">＋ 新建大类别</button>
        </div>`}
        <div id="catList">${currentFolder() ? folderHTML() : (cats().length ? cats().map(catHTML).join('') : emptyCatsHTML())}</div>
      </div>
    </div>`;
}

/* ---------------- 最近打开 / 回收站 ---------------- */
function libThumbHTML(c){
  if(c && (c.thumb || c.full)) return texturePreviewHTML(c, undefined, {lazy:true});
  return iconSVG('tex', 18);
}
function recentHTML(){
  const rows = [];
  RECENT.forEach(r => {
    const hit = findCardAnywhere(r.cardId);
    if(!hit) return;
    const c = hit.card;
    const ws = WS.find(w => w.id === r.wsId);
    rows.push('<div class="lib-row" data-open-ws="' + r.wsId + '" data-open-card="' + c.id + '">' +
      '<div class="lt">' + libThumbHTML(c) + '</div>' +
      '<div class="ln"><b>' + esc(c.name) + '</b><span>' + esc(ws ? ws.name : '（工作区已删除）') +
      ' · ' + esc(c.badge || '') + '</span></div></div>');
  });
  return '<div class="content-head"><div class="crumbs"><b>最近打开</b></div></div>' +
    '<div class="scroll"><div class="sect">' +
    (rows.length ? '<div class="lib-list">' + rows.join('') + '</div>'
                 : '<div class="lib-empty">还没有打开过任何内容</div>') +
    '</div></div>';
}
function trashHTML(){
  const rows = TRASH.map(r => {
    return '<div class="lib-row" data-trash="' + r.id + '">' +
      '<div class="lt">' + libThumbHTML(r) + '</div>' +
      '<div class="ln"><b>' + esc(r.name) + '</b><span>' + esc(r._wsName || '') +
      ' · ' + (r._at ? new Date(r._at).toLocaleDateString() : '') + '</span></div>' +
      '<div class="lb"><button class="btn sm" data-act="restore" data-id="' + r.id + '">还原</button>' +
      '<button class="btn sm" data-act="purge" data-id="' + r.id + '">彻底删除</button></div></div>';
  });
  return '<div class="content-head"><div class="crumbs"><b>回收站</b><span style="margin-left:10px;color:#7c7c7c">' + TRASH.length + ' 项</span></div></div>' +
    '<div class="scroll"><div class="sect">' +
    (rows.length ? '<div class="lib-list">' + rows.join('') + '</div>'
                 : '<div class="lib-empty">回收站是空的</div>') +
    '</div></div>';
}
function restoreTrash(id){
  const i = TRASH.findIndex(x => x.id === id); if(i < 0) return;
  const rec = TRASH[i];
  const ws = WS.find(w => w.id === rec._ws);
  if(!ws){ toast('原来的工作区已经删了，无法还原'); return; }
  let target = ws.cats.find(c => c.id === rec._cat);
  if(target && rec._folder){
    const f = target.cards.find(c => c.id === rec._folder && c.type === 'folder');
    if(f) target = f;
  }
  if(!target){
    if(!ws.cats.length) ws.cats.push({ id: uidWs(), name: '已还原', open: true, cards: [] });
    target = ws.cats[0];
  }
  const card = Object.assign({}, rec);
  delete card._ws; delete card._wsName; delete card._cat; delete card._folder; delete card._at;
  target.cards.unshift(card);
  TRASH.splice(i, 1);
  saveData();
  S.wsId = ws.id;
  renderWorkspaces(); renderContent(); renderStatus();
  toast('已还原「' + card.name + '」');
}
function purgeTrash(id){
  const i = TRASH.findIndex(x => x.id === id); if(i < 0) return;
  const name = TRASH[i].name;
  TRASH.splice(i, 1);
  saveData(); renderContent(); renderStatus();
  toast('已彻底删除「' + name + '」');
}
function bindLib(t){
  const root = $('#repoView');
  if(t.kind === 'recent'){
    root.querySelectorAll('[data-open-card]').forEach(el => el.onclick = () => {
      const wsId = el.dataset.openWs;
      if(wsId && wsId !== S.wsId){
        S.wsId = wsId; saveSoon(); renderWorkspaces();
      }
      const hit = findCardAnywhere(el.dataset.openCard);
      if(!hit){ toast('这张卡已经不在了'); renderContent(); return; }
      openCard(el.dataset.openCard);
    });
  } else {
    root.querySelectorAll('[data-act]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      if(b.dataset.act === 'restore') restoreTrash(b.dataset.id);
      else purgeTrash(b.dataset.id);
    });
  }
}

function emptyCatsHTML(){
  return `<div class="welcome small">
    <div class="wel-ico">${iconSVG('plus', 34)}</div>
    <h2>这个工作区还没有大类别</h2>
    <p>大类别可以按模组 / 用途分，比如「RPG 武器包」「建筑方块」。</p>
    <button class="btn pri" id="catAddBig">＋ 新建大类别</button>
  </div>`;
}

function folderHTML(){
  const cur = currentFolder();
  if(!cur) return '';
  const f = cur.folder;
  const cards = filterCards(f.cards);
  return `<section class="cat" data-cat="${cur.cat.id}">
    <div class="cat-head">
      <span class="cat-dot"></span>
      <span class="cat-name">${esc(f.name)}</span>
      <span class="count">${cards.length}</span>
      <span class="cat-crumb">${esc(cur.cat.name)}</span>
      <button class="cat-toggle" id="folderBack"><span>返回</span><i class="tri" style="transform:rotate(90deg)">▼</i></button>
    </div>
    <div class="grid ${S.mode==='list'?'list':''}" id="catList">
      ${cards.map(cardHTML).join('')}${S.selectMode ? '' : addCardHTML(cur.cat.id)}
    </div>
  </section>`;
}

function catHTML(cat){
  const cards = catCards(cat);
  const open = catOpen(cat);
  return `<section class="cat ${open ? '' : 'closed'}" data-cat="${cat.id}">
    <div class="cat-head">
      <span class="cat-dot"></span>
      <span class="cat-name">${esc(cat.name)}</span>
      <span class="count">${cards.length}</span>
      <button class="cat-toggle" data-cat-toggle="${cat.id}" title="展开 / 收纳">
        <span>${open ? '收起' : '展开'}</span><i class="tri">▼</i>
      </button>
    </div>
    <div class="grid ${S.mode==='list'?'list':''}">
      ${cards.map(cardHTML).join('')}${S.selectMode ? '' : addCardHTML(cat.id)}
    </div>
  </section>`;
}

function cardHTML(c){
  const isFolder = c.type === 'folder';
  if(isFolder && c.cards) c.meta = '文件夹 · ' + c.cards.length + ' 项';
  const badge = c.badge ? `<span class="badge">${esc(c.badge)}</span>` : '';
  const picked = S.selectMode && S.picked && S.picked.has(c.id);
  const pickbox = S.selectMode ? `<span class="pickbox ${picked ? 'on' : ''}" aria-hidden="true">✓</span>` : '';
  if(c.block || c.armor || c.composite || c.create){
    const isArmor = !!c.armor;
    const img = c.thumb ? `<img src="${c.thumb}" alt="" draggable="false">` : '';
    const empty = c.thumb ? '' : `<span class="thumb-empty-ico">${iconSVG(isArmor ? 'entity' : 'box',40)}</span>`;
    return `<div class="card ${S.sel===c.id?'sel':''} ${picked ? 'picked' : ''} ${S.selectMode ? 'selecting' : ''}" data-card="${c.id}" draggable="${S.selectMode ? 'false' : 'true'}" data-type="${isArmor ? 'armor' : (c.create ? 'create' : 'block')}">
      <div class="thumb block-thumb">${img}${empty}${badge}${pickbox}</div>
      <div class="cname">${esc(c.name)}</div>
      <div class="cmeta">${esc(c.meta || '')}</div>
    </div>`;
  }
  let thumb;
  if(isFolder){
    thumb = `<div class="thumb">${iconSVG('folder', 56)}${badge}${pickbox}</div>`;
  } else if(c.thumb || c.full){
    thumb = `<div class="thumb">${texturePreviewHTML(c, undefined, {lazy:true})}${badge}${pickbox}</div>`;
  } else if(c.colors){
    thumb = `<div class="thumb"><canvas width="16" height="16" data-swatch="1"
      data-colors='${JSON.stringify(c.colors)}' data-style="${c.style || 'noise'}"
      data-seed="${hash(c.id)}"></canvas>${badge}${pickbox}</div>`;
  } else {
    thumb = `<div class="thumb empty-thumb">${badge}${pickbox}</div>`;
  }
  return `<div class="card ${S.sel===c.id?'sel':''} ${picked ? 'picked' : ''} ${S.selectMode ? 'selecting' : ''}" data-card="${c.id}" draggable="${S.selectMode ? 'false' : 'true'}" data-type="${c.type||'item'}">
    ${thumb}
    <div class="cname">${esc(c.name)}</div>
    <div class="cmeta">${esc(c.meta || '')}</div>
  </div>`;
}
function addCardHTML(catId){
  return `<div class="card add" data-add="${catId || ''}">
    <div class="thumb"><span class="add-plus">＋</span></div>
    <div class="cname">新建内容</div>
    <div class="cmeta">或拖入 PNG</div>
  </div>`;
}
function hash(s){ let h = 2166136261; for(let i=0;i<s.length;i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h>>>0) % 9999 + 1; }

/* 只重画列表：搜索 / 折叠时不重建输入框 */
function refreshList(){
  const list = $('#catList'); if(!list) return;
  list.innerHTML = currentFolder() ? folderHTML() : (cats().length ? cats().map(catHTML).join('') : emptyCatsHTML());
  hydrateThumbs(list); paintIcons(list);
  const tc = $('#totalCount'); if(tc) tc.textContent = cats().length;
  const tip = $('#catTip'); if(tip) tip.textContent = cardCount(currentWS()) + ' 个内容';
  renderWorkspaces();
  renderStatus();
  saveSoon();
}

let cardDragIds = [];
let cardDropEl = null;
function clearCardDrop(){
  if(cardDropEl){
    cardDropEl.classList.remove('drop-into', 'drop-before');
    cardDropEl = null;
  }
}
function cardDropTarget(el){
  if(!el || !el.closest) return null;
  const cardEl = el.closest('[data-card]');
  if(cardEl){
    const hit = findCard(cardEl.dataset.card);
    if(!hit) return null;
    if(hit.card.type === 'folder'){
      if(cardDragIds.includes(hit.card.id)) return null;
      return { cat:hit.cat, folder:hit.card, before:null, el:cardEl, into:true };
    }
    return { cat:hit.cat, folder:hit.folder || null, before:hit.card, el:cardEl, into:false };
  }
  const back = el.closest('#folderBack, #crumbRoot');
  if(back && currentFolder()){
    const cur = currentFolder();
    return { cat:cur.cat, folder:null, before:null, el:back, into:true };
  }
  const cur = currentFolder();
  if(cur && el.closest('#catList')) return { cat:cur.cat, folder:cur.folder, before:null, el:el.closest('.cat'), into:true };
  const catEl = el.closest('.cat');
  if(catEl){
    const cat = findCat(catEl.dataset.cat);
    if(cat) return { cat, folder:null, before:null, el:catEl, into:true };
  }
  return null;
}
function cardDropValid(target){
  if(!target) return false;
  if(!target.folder) return true;
  /* 文件夹只有一层：在文件夹视图里只允许拖回当前文件夹，不接受拖进另一个文件夹 */
  const cur = currentFolder();
  if(cur && target.folder.id !== cur.folder.id) return false;
  return !cardDragIds.some(id => {
    const hit = findCard(id);
    return hit && (hit.card.type === 'folder' || hit.card.id === target.folder.id);
  });
}

function bindHome(){
  const modHome = $('#modHome');
  if(modHome && typeof PWModWorkspace !== 'undefined' && typeof PWModWorkspace.mountHome === 'function'){
    PWModWorkspace.mountHome(modHome);
  }
  const crumb = $('#crumbRoot'); if(crumb) crumb.onclick = () => { S.folder = null; renderContent(); };
  if($('#catAdd')) $('#catAdd').onclick = () => newCategory();
  if($('#catAddBig')) $('#catAddBig').onclick = () => newCategory();
  if($('#wsAddBig')) $('#wsAddBig').onclick = () => newWorkspace();
  if($('#welColor')) $('#welColor').onclick = openColorStudio;
  if($('#welTutorial')) $('#welTutorial').onclick = () => { if(typeof PWTutorial !== 'undefined') PWTutorial.openManual(); };
  if($('#btnWhiteModelDirect')) $('#btnWhiteModelDirect').onclick = () => {
    if(typeof openWhiteModelImportDialog === 'function') openWhiteModelImportDialog();
  };
  if($('#btnSelect')) $('#btnSelect').onclick = () => setSelectMode(!S.selectMode);
  if($('#msAll')) $('#msAll').onclick = () => {
    visiblePickIds().forEach(id => S.picked.add(id));
    $$('#catList .card[data-card]').forEach(el => {
      el.classList.add('picked');
      const box = el.querySelector('.pickbox'); if(box) box.classList.add('on');
    });
    updateSelBar(); renderStatus();
  };
  if($('#msNone')) $('#msNone').onclick = () => {
    S.picked.clear();
    $$('#catList .card[data-card]').forEach(el => {
      el.classList.remove('picked');
      const box = el.querySelector('.pickbox'); if(box) box.classList.remove('on');
    });
    updateSelBar(); renderStatus();
  };
  if($('#msExport')) $('#msExport').onclick = () => {
    if(!pickCount()){ toast('先选几个作品'); return; }
    PWPack.openDialog([...S.picked]);
  };
  if($('#msDone')) $('#msDone').onclick = () => setSelectMode(false);
  updateSelBar();

  const list = $('#catList');
  if(list){
    let pressTimer = null, pressStart = null, pressCard = null, longPressAt = 0;
    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = null; pressStart = null; pressCard = null;
    };
    list.addEventListener('pointerdown', e => {
      if(e.pointerType !== 'touch') return;
      const card = e.target.closest('[data-card]');
      if(!card) return;
      cancelPress();
      pressStart = {x:e.clientX, y:e.clientY};
      pressCard = card;
      pressTimer = setTimeout(() => {
        if(!pressCard) return;
        longPressAt = Date.now();
        window._pwLongPressAt = longPressAt;
        try{ navigator.vibrate && navigator.vibrate(12); }catch(_){}
        openCtx(pressStart.x, pressStart.y, pressCard.dataset.card);
        pressTimer = null;
      }, 520);
    }, {passive:true});
    list.addEventListener('pointermove', e => {
      if(!pressStart || !pressTimer) return;
      if(Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > 9) cancelPress();
    }, {passive:true});
    ['pointerup','pointercancel','pointerleave'].forEach(ev => list.addEventListener(ev, cancelPress, {passive:true}));
    list.addEventListener('click', e => {
      if(longPressAt && Date.now() - longPressAt < 750){
        e.preventDefault(); e.stopPropagation();
        longPressAt = 0;
        return;
      }
      /* 文件夹返回按钮会在 refreshList 时重建，必须走事件委托 */
      if(e.target.closest('#folderBack')){
        S.folder = null;
        renderContent();
        return;
      }
      const tgl = e.target.closest('[data-cat-toggle]');
      if(tgl){
        const cat = findCat(tgl.dataset.catToggle);
        if(cat && !S.query.trim()){ cat.open = !(cat.open !== false); refreshList(); }
        return;
      }
      const card = e.target.closest('[data-card]');
      if(S.selectMode){
        if(card) togglePick(card.dataset.card);
        return;
      }
      const add = e.target.closest('[data-add]');
      if(add){ openNewDialog(add.dataset.add); return; }
      if(!card) return;
      S.sel = card.dataset.card;
      $$('#catList .card').forEach(x => x.classList.toggle('sel', x.dataset.card === S.sel));
      renderStatus();
      const hit = findCard(card.dataset.card);
      if(hit && hit.card.block && shellMobile()) openBlockPreview(hit.card);
      if(hit && hit.card.composite && shellMobile()) openCompositePreview(hit.card);
      if(hit && hit.card.armor && shellMobile()) openArmorPreview(hit.card);
    });

    list.addEventListener('dblclick', e => {
      const card = e.target.closest('[data-card]');
      if(!card) return;
      if(S.selectMode){
        const hit = findCard(card.dataset.card);
        if(hit && hit.card.type === 'folder'){ S.folder = { catId: hit.cat.id, cardId: hit.card.id }; renderContent(); }
        return;
      }
      openCard(card.dataset.card);
    });

    list.addEventListener('contextmenu', e => {
      const card = e.target.closest('[data-card]');
      if(card){
        e.preventDefault();
        if(window._pwLongPressAt && Date.now() - window._pwLongPressAt < 900) return;
        openCtx(e.clientX, e.clientY, card.dataset.card);
        return;
      }
      const head = e.target.closest('.cat-head');
      if(head){ e.preventDefault(); openCtxCat(e.clientX, e.clientY, head.closest('.cat').dataset.cat); }
    });

    /* 卡片拖拽：放到文件夹卡片上移入文件夹；放到卡片上插入到它前面；放到分类上移到分类根 */
    list.addEventListener('dragstart', e => {
      if(S.selectMode){ e.preventDefault(); return; }
      const cardEl = e.target.closest('[data-card]');
      if(!cardEl || !list.contains(cardEl)) return;
      const id = cardEl.dataset.card;
      let ids = (S.picked && S.picked.has(id) && S.picked.size > 1) ? [...S.picked] : [id];
      cardDragIds = resolveMoveIds(ids);
      if(!cardDragIds.length){ e.preventDefault(); return; }
      try{
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', cardDragIds.join('\n'));
      }catch(_){}
      $$('#catList .card[data-card]').forEach(el => {
        if(cardDragIds.includes(el.dataset.card)) el.classList.add('dragging');
      });
    });
    list.addEventListener('dragover', e => {
      if(!cardDragIds.length) return;
      const target = cardDropTarget(e.target);
      if(!cardDropValid(target)){ clearCardDrop(); return; }
      e.preventDefault();
      try{ e.dataTransfer.dropEffect = 'move'; }catch(_){}
      if(cardDropEl !== target.el){
        clearCardDrop();
        cardDropEl = target.el;
        cardDropEl.classList.add(target.into ? 'drop-into' : 'drop-before');
      }
    });
    list.addEventListener('dragleave', e => {
      if(!list.contains(e.relatedTarget)) clearCardDrop();
    });
    list.addEventListener('drop', e => {
      if(!cardDragIds.length) return;
      const target = cardDropTarget(e.target);
      if(!cardDropValid(target)){ clearCardDrop(); return; }
      e.preventDefault();
      e.stopPropagation();
      const ids = cardDragIds.slice();
      cardDragIds = [];
      clearCardDrop();
      $$('#catList .card.dragging').forEach(el => el.classList.remove('dragging'));
      moveCardsTo(ids, target);
    });
    list.addEventListener('dragend', () => {
      cardDragIds = [];
      clearCardDrop();
      $$('#catList .card.dragging').forEach(el => el.classList.remove('dragging'));
    });
  }

  if($('#q')) $('#q').addEventListener('input', e => { S.query = e.target.value; refreshList(); });
  if($('#btnSort')) $('#btnSort').addEventListener('click', () => {
    S.sort = S.sort === 'custom' ? 'name' : S.sort === 'name' ? 'type' : 'custom';
    $('#btnSort').textContent = '排序：' + (S.sort === 'name' ? '名称' : S.sort === 'type' ? '类型' : '默认');
    refreshList();
  });
  if($('#btnMode')) $('#btnMode').addEventListener('click', () => {
    S.mode = S.mode === 'grid' ? 'list' : 'grid';
    $('#btnMode').textContent = S.mode === 'grid' ? '网格' : '列表';
    refreshList();
  });
}

/* ---------- 新建大类别 ---------- */
function newCategory(){
  if(!currentWS()){ toast('先新建一个工作区'); return; }
  askName('新建大类别', '新大类别 ' + (cats().length + 1), name => {
    cats().push({ id: uidWs(), name, open: true, cards: [] });
    saveData();
    refreshList();
    toast(`已新建大类别「${name}」`);
  });
}

/* ---------------- 右键菜单 ---------------- */
function placeCtx(x, y){
  const ctx = $('#ctx');
  ctx.classList.add('on');
  const r = ctx.getBoundingClientRect();
  ctx.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  ctx.style.top  = Math.min(y, innerHeight - r.height - 6) + 'px';
  return ctx;
}

function trashCardById(id){
  const hit = findCard(id); if(!hit) return;
  const c = hit.card;
  const rec = JSON.parse(JSON.stringify(c));
  rec._ws = currentWS() ? currentWS().id : null;
  rec._wsName = currentWS() ? currentWS().name : '';
  rec._cat = hit.cat.id;
  rec._folder = hit.folder ? hit.folder.id : null;
  rec._at = Date.now();
  TRASH.unshift(rec);
  (hit.list || hit.cat.cards).splice(hit.index, 1);
  if(S.sel === id) S.sel = null;
  if(S.picked){
    S.picked.delete(id);
    if(c.type === 'folder' && Array.isArray(c.cards)) c.cards.forEach(x => S.picked.delete(x.id));
  }
  saveData(); refreshList();
  toast(`已移入回收站：${c.name}`);
}
function openCtx(x, y, id){
  const hit = findCard(id); if(!hit) return;
  const c = hit.card;
  const ctx = $('#ctx');
  const canVariant = (typeof PWExtensions === 'undefined' || PWExtensions.isEnabled('variant-lab'))
    && typeof recolorCardHasAssets === 'function' && recolorCardHasAssets(c);
  const moveIds = (S.picked && S.picked.has(id) && S.picked.size > 1) ? [...S.picked] : [id];
  ctx.innerHTML =
    '<button data-act="open">' + iconSVG('tex',13) + '打开</button>' +
    (canVariant ? '<button data-act="variant">' + iconSVG('shape',13) + '变种工坊</button>' : '') +
    (c.type !== 'folder' && typeof PWBridge !== 'undefined'
      ? '<button data-act="dsh-ref">' + iconSVG('ai',13) + '复制 DSH 引用</button>'
      : '') +
    '<button data-act="move">' + iconSVG('folder',13) + (c.type === 'folder' ? '移动到分类…' : '移动到文件夹…') + '</button>' +
    '<button data-act="pick">' + iconSVG('select',13) + '加入多选</button>' +
    '<button data-act="ren">' + iconSVG('brush',13) + '重命名</button>' +
    '<button data-act="dup">' + iconSVG('plus',13) + '复制一份</button>' +
    '<div class="sep"></div>' +
    '<button data-act="del" class="danger">' + iconSVG('trash',13) + '删除</button>';
  placeCtx(x, y);
  ctx.onclick = e => {
    const btn = e.target.closest('[data-act]'); if(!btn) return;
    const act = btn.dataset.act;
    ctx.classList.remove('on');
    if(act === 'open') openCard(id);
    if(act === 'dsh-ref' && typeof PWBridge !== 'undefined') PWBridge.copyRef(c.id);
    if(act === 'variant') openVariantLab(c.id);
    if(act === 'move') openMoveDialog(moveIds);
    if(act === 'pick'){
      if(!S.selectMode) setSelectMode(true);
      if(!S.picked.has(c.id)) togglePick(c.id);
    }
    if(act === 'ren') askName('重命名', c.name, v => { c.name = v; saveData(); refreshList(); toast('已重命名'); });
    if(act === 'dup'){
      const copy = JSON.parse(JSON.stringify(c));
      copy.id = c.id + '_c' + Date.now();
      copy.name = c.name + ' 副本';
      copy.meta = '刚刚 · 副本';
      (hit.list || hit.cat.cards).splice(hit.index + 1, 0, copy);
      saveData(); refreshList(); toast('已复制一份');
    }
    if(act === 'del') trashCardById(id);
  };
}

function openCtxCat(x, y, id){
  const cat = findCat(id); if(!cat) return;
  const ctx = $('#ctx');
  ctx.innerHTML =
    '<button data-act="new">' + iconSVG('plus',13) + '在此新建</button>' +
    '<button data-act="ren">' + iconSVG('brush',13) + '重命名大类别</button>' +
    '<div class="sep"></div>' +
    '<button data-act="del" class="danger">' + iconSVG('trash',13) + '删除大类别</button>';
  placeCtx(x, y);
  ctx.onclick = e => {
    const btn = e.target.closest('[data-act]'); if(!btn) return;
    const act = btn.dataset.act;
    ctx.classList.remove('on');
    if(act === 'new') openNewDialog(cat.id);
    if(act === 'ren') askName('重命名大类别', cat.name, v => { cat.name = v; saveData(); refreshList(); });
    if(act === 'del'){
      const arr = cats();
      if(arr.length <= 1){ toast('至少留一个大类别'); return; }
      arr.splice(arr.indexOf(cat), 1);
      saveData(); refreshList(); toast(`已删除大类别「${cat.name}」`);
    }
  };
}

function openCtxWs(x, y, id){
  const w = WS.find(v => v.id === id); if(!w) return;
  const ctx = $('#ctx');
  ctx.innerHTML =
    '<button data-act="ren">' + iconSVG('brush',13) + '重命名工作区</button>' +
    '<button data-act="newcat">' + iconSVG('plus',13) + '新建大类别</button>' +
    '<div class="sep"></div>' +
    '<button data-act="del" class="danger">' + iconSVG('trash',13) + '删除工作区</button>';
  placeCtx(x, y);
  ctx.onclick = e => {
    const btn = e.target.closest('[data-act]'); if(!btn) return;
    const act = btn.dataset.act;
    ctx.classList.remove('on');
    if(act === 'ren') askName('重命名工作区', w.name, v => { w.name = v; saveData(); renderWorkspaces(); renderContent(); });
    if(act === 'newcat'){ selectWorkspace(w.id); newCategory(); }
    if(act === 'del') deleteWorkspace(w);
  };
}

document.addEventListener('click', e => {
  if(!e.target.closest('#ctx')) $('#ctx').classList.remove('on');
});

/* ---------------- 缩略图与图像入库 ---------------- */
const THUMB_MAX = 128;
function thumbTargetSize(w, h, max){
  const iw = Math.max(1, Math.round(+w || 1));
  const ih = Math.max(1, Math.round(+h || 1));
  const side = Math.min(max || THUMB_MAX, Math.max(16, iw, ih));
  return { side, w:iw, h:ih };
}
function makeThumbInfo(src, srcW, srcH, opts){
  const rawW = srcW || src.naturalWidth || src.width || 16;
  const rawH = srcH || src.naturalHeight || src.height || 16;
  const max = Math.max(16, Math.min(256, Number(opts && opts.max) || THUMB_MAX));
  const target = thumbTargetSize(rawW, rawH, max);
  const side = target.side;
  const sc = Math.min(side / target.w, side / target.h);
  const dw = Math.max(1, Math.round(target.w * sc));
  const dh = Math.max(1, Math.round(target.h * sc));
  const tc = document.createElement('canvas');
  tc.width = tc.height = side;
  const tg = tc.getContext('2d');
  tg.imageSmoothingEnabled = false;
  tg.clearRect(0, 0, side, side);
  tg.drawImage(src, 0, 0, target.w, target.h, Math.floor((side - dw) / 2), Math.floor((side - dh) / 2), dw, dh);
  return {url:tc.toDataURL('image/png'), w:side, h:side};
}
function makeThumbDataURL(src, srcW, srcH, opts){
  return makeThumbInfo(src, srcW, srcH, opts).url;
}

function buildCardFromImageElement(fileName, img, opts){
  opts = opts || {};
  const iw = img.naturalWidth || img.width || 16;
  const ih = img.naturalHeight || img.height || 16;
  const mcmeta = parseTextureMcmeta(opts.mcmeta);
  const sourceSize = textureFrameSize(iw, ih, mcmeta || (opts.anim !== false && iw <= 256 ? null : {}));
  const animated = sourceSize.frames > 1;
  const cap = animated ? Infinity : 2048;
  const sc = Math.min(1, cap / Math.max(iw, ih));
  const fw = Math.max(1, Math.round(iw * sc));
  const fh = Math.max(1, Math.round(ih * sc));
  const fc = document.createElement('canvas');
  fc.width = fw; fc.height = fh;
  const fg = fc.getContext('2d'); fg.imageSmoothingEnabled = false;
  fg.drawImage(img, 0, 0, fw, fh);
  const full = fc.toDataURL('image/png');

  const size = animated ? sourceSize : {w:fw, h:fh, frames:1};
  const {frames} = size;
  const thumb = makeThumbInfo(fc, size.w, size.h);
  const baseName = String(fileName || '图像').replace(/\.[a-z0-9]+$/i, '') || '图像';
  const card = {
    id: 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2,5),
    name: baseName,
    meta: texturePreviewLabel(size) + ' · 刚刚',
    badge: frames > 1 ? '动画' : '纹理',
    anim: frames > 1,
    texSize: size,
    thumb: thumb.url,
    thumbW: thumb.w,
    thumbH: thumb.h,
    full
  };
  if(mcmeta) card.mcmeta = mcmeta;
  return card;
}

function textureTabKind(card){
  if(!card) return 'tex';
  if(card.anim) return 'anim';
  const w = card.texSize && +card.texSize.w;
  const h = card.texSize && +card.texSize.h;
  return (w && h && (w !== 16 || h !== 16)) ? 'ctex' : 'tex';
}

function createCardFromImageElement(fileName, img, opts){
  opts = opts || {};
  let ws = null;
  if(opts.workspaceId){
    ws = WS.find(w => w.id === opts.workspaceId && !w.assetLibrary) || null;
    if(!ws) throw new Error('找不到目标工作区：' + opts.workspaceId);
  }else{
    ws = currentWS();
    if(!ws){ toast('先新建一个工作区'); return null; }
  }
  const card = buildCardFromImageElement(fileName, img, opts);
  let cat = opts.categoryId ? ws.cats.find(c => c.id === opts.categoryId) : null;
  if(!cat) cat = ws.cats[0];
  if(!cat){
    cat = { id: uidWs(), name: '默认', open: true, cards: [] };
    ws.cats.push(cat);
  }
  cat.cards.unshift(card);
  if((!opts.stayCurrent || opts.openEdit) && S.wsId !== ws.id){
    S.wsId = ws.id;
    S.sel = null;
  }
  if(!opts.stayCurrent){
    S.folder = null; S.query = '';
  }
  saveData();
  if(S.wsId === ws.id && $('#catList')) refreshList();
  else renderWorkspaces();
  if(opts.openEdit){
    touchRecent(card);
    newTab(textureTabKind(card), card.name, card);
  }
  return card;
}

function temporaryImageData(value){
  return typeof value === 'string' && /^data:image\/(?:png|jpe?g|webp|gif|bmp|x-ms-bmp);base64,/i.test(value);
}
function openTemporaryCard(kind, card){
  let id;
  do{ id = 't' + uidWs().slice(1); }
  while(findCardAnywhere(id) || S.tabs.some(t => t.payload?.id === id));
  card.id = id;
  card._temp = true;
  const tab = newTab(kind, '临时 · ' + card.name, card);
  toast('临时副本 · 保存为新卡片前不会入库');
  return tab;
}

function checkTemporaryTextureSize(w, h, size){
  if(!w || !h || size.w > 2048 || size.h > 2048 || size.frames > 64 || w > 16384 || h > 16384 || w * h > 16777216){
    throw new Error('画布不支持此原图：每帧最大 2048×2048，最多 64 帧，总像素上限为 16 Mi');
  }
}

async function readTemporaryTexture({name, url, mcmeta, texSize, anim, stillCurrent}){
  if(!url) throw new Error('这项素材没有可用的原图');
  const maxBytes = 72 * 1024 * 1024;
  if(!temporaryImageData(url)){
    const source = new URL(url, location.href);
    if(!/^https?:$/.test(source.protocol) || source.origin !== location.origin){
      throw new Error('只能打开本地纹理或已内嵌的图片');
    }
    const response = await fetch(source, {redirect:'error'});
    if(!response.ok) throw new Error('读取原图失败（HTTP ' + response.status + '）');
    const blob = await response.blob();
    if(blob.size > maxBytes) throw new Error('原图文件过大');
    url = await PWArchive.blobToDataURL(blob);
  }
  if(!temporaryImageData(url)) throw new Error('不支持的图片格式');
  if(url.length > Math.ceil(maxBytes * 4 / 3) + 64) throw new Error('原图文件过大');
  if(stillCurrent && !stillCurrent()) return null;
  const image = new Image();
  image.src = url;
  try{ await image.decode(); }catch(_){ throw new Error('原图读取失败'); }
  if(stillCurrent && !stillCurrent()) return null;
  const {naturalWidth:w, naturalHeight:h} = image;
  const meta = parseTextureMcmeta(mcmeta);
  const size = cardTextureFrameSize({texSize, anim:anim ?? (!meta && w <= 256), mcmeta:meta}, w, h);
  checkTemporaryTextureSize(w, h, size);
  const thumb = makeThumbInfo(image, size.w, size.h);
  const card = {
    name:String(name || '纹理').trim().replace(/\.(?:png|jpe?g|webp|gif|bmp)$/i, '').slice(0, 100) || '纹理',
    full:url, thumb:thumb.url, thumbW:thumb.w, thumbH:thumb.h, texSize:size,
    anim:size.frames > 1 || !!meta?.animation, mcmeta:meta && structuredClone(meta),
    badge:size.frames > 1 || meta?.animation ? '动画' : '纹理',
    meta:texturePreviewLabel(size) + ' · 临时'
  };
  return card;
}

async function openTemporaryTexture(options){
  const card = await readTemporaryTexture(options);
  if(!card || (options.stillCurrent && !options.stillCurrent())) return null;
  return openTemporaryCard(textureTabKind(card), card);
}

function handleEditorLoadImageAction(d){
  if(!d || !d.dataURL) return;
  if(d.action === 'temp'){
    openTemporaryTexture({name:d.name, url:d.dataURL, mcmeta:d.mcmeta})
      .catch(err => toast('打开临时编辑失败：' + err.message));
    return;
  }
  const img = new Image();
  img.onload = () => {
    const isEdit = d.action === 'edit';
    const card = createCardFromImageElement(d.name || 'image.png', img, {
      stayCurrent: !isEdit,
      openEdit: isEdit,
      mcmeta: d.mcmeta
    });
    if(card && !isEdit){
      toast('已增添到当前工作区：' + card.name);
    }
  };
  img.onerror = () => toast('图像读取失败');
  img.src = d.dataURL;
}

function findTargetTextureEditorTab(){
  const ok = x => x && x._frame && (x.kind === 'tex' || x.kind === 'ctex' || x.kind === 'anim');
  const a = activeTab();
  if(ok(a)) return a;
  if(typeof S !== 'undefined' && S.lastEditor){
    const last = S.tabs.find(x => x.id === S.lastEditor && ok(x));
    if(last) return last;
  }
  return (typeof S !== 'undefined' && Array.isArray(S.tabs))
    ? S.tabs.slice().reverse().find(ok)
    : null;
}

function shellLoadPickCategory(){
  const ws = currentWS();
  if(!ws || ws.assetLibrary){ toast('请先新建或切换到项目工作区'); return null; }
  const sel = $('#shLiCat');
  const value = sel ? sel.value : '';
  if(value === '__new'){
    const raw = typeof prompt === 'function' ? prompt('新建大分类名称', '') : null;
    if(raw == null) return null;
    const name = String(raw).trim();
    if(!name){ toast('大分类名称不能为空'); return null; }
    let cat = ws.cats.find(c => c.name === name);
    if(!cat){
      cat = { id: uidWs(), name, open: true, cards: [] };
      ws.cats.push(cat);
    }
    return { catId: cat.id, catName: cat.name };
  }
  if(value){
    const cat = ws.cats.find(c => c.id === value);
    if(cat) return { catId: cat.id, catName: cat.name };
  }
  if(ws.cats.length) return { catId: ws.cats[0].id, catName: ws.cats[0].name };
  return { catId: '', catName: '默认' };
}

function openShellLoadImageModal(fileName, dataURL, img){
  const iw = img.naturalWidth || img.width || 16;
  const ih = img.naturalHeight || img.height || 16;
  const edTab = findTargetTextureEditorTab();
  const size = textureFrameSize(iw, ih, iw <= 256 ? null : {});
  const preview = {anim:size.frames > 1, texSize:size};
  const ws = currentWS();
  const canStore = !!(ws && !ws.assetLibrary);
  const noWsHint = ws && ws.assetLibrary ? '需先切换到项目工作区' : '需先新建一个工作区';
  let catOptions = '';
  if(!canStore){
    catOptions = '<option value="">' + noWsHint + '</option>';
  }else if(ws.cats.length){
    const folderCatId = S.folder && S.folder.catId;
    const defaultId = folderCatId && ws.cats.some(c => c.id === folderCatId) ? folderCatId : ws.cats[0].id;
    catOptions = ws.cats.map(cat =>
      '<option value="' + esc(cat.id) + '"' + (cat.id === defaultId ? ' selected' : '') + '>' + esc(cat.name) + '</option>').join('');
    catOptions += '<option value="__new">＋ 新建大分类…</option>';
  }else{
    catOptions = '<option value="">默认（自动创建）</option><option value="__new">＋ 新建大分类…</option>';
  }
  $('#dlgTitle').innerHTML = iconSVG('tex', 14) + '加载图像';
  $('#dlgBody').innerHTML =
    '<div class="li-head">' +
      '<div class="li-thumb">' + texturePreviewHTML(preview, dataURL) + '</div>' +
      '<div class="li-meta">' +
        '<div class="li-name">' + esc(fileName || 'image.png') + '</div>' +
        '<div class="li-dim">' + texturePreviewLabel(size) + ' · 像素</div>' +
      '</div>' +
    '</div>' +
    '<div class="li-cat-row">' +
      '<label class="li-cat-label" for="shLiCat">存放到大分类</label>' +
      '<select id="shLiCat" class="li-cat-select"' + (canStore ? '' : ' disabled') + '>' + catOptions + '</select>' +
    '</div>' +
    (canStore ? '' : '<div class="li-cat-note">' + noWsHint + '后才能把图像存入仓库。</div>') +
    '<div class="li-sec">添加到项目</div>' +
    '<div class="li-list">' +
      '<button type="button" class="li-item" id="shLiLayer"' + (edTab ? '' : ' disabled') + '>' +
        '<span class="li-ico">' + iconSVG('tex', 15) + '</span>' +
        '<span class="li-txt"><b>作为图层添加</b><span>' + (edTab ? '添加到已打开的「' + esc(edTab.title) + '」新图层' : '需先打开一个纹理或动画标签页') + '</span></span>' +
        '<span class="li-arr">›</span>' +
      '</button>' +
      '<button type="button" class="li-item" id="shLiRef"' + (edTab ? '' : ' disabled') + '>' +
        '<span class="li-ico">' + iconSVG('shape', 15) + '</span>' +
        '<span class="li-txt"><b>参考图像</b><span>' + (edTab ? '载入「' + esc(edTab.title) + '」的参考画布与调色盘' : '需先打开一个纹理或动画标签页') + '</span></span>' +
        '<span class="li-arr">›</span>' +
      '</button>' +
      '<button type="button" class="li-item" id="shLiAdd"' + (canStore ? '' : ' disabled') + '>' +
        '<span class="li-ico">' + iconSVG('plus', 15) + '</span>' +
        '<span class="li-txt"><b>增添图像</b><span>' + (canStore ? '作为新卡片存入当前工作区仓库（留在当前视图）' : noWsHint) + '</span></span>' +
        '<span class="li-arr">›</span>' +
      '</button>' +
    '</div>' +
    '<div class="li-sec">新建项目</div>' +
    '<div class="li-list">' +
      '<button type="button" class="li-item" id="shLiEdit"' + (canStore ? '' : ' disabled') + '>' +
        '<span class="li-ico">' + iconSVG('brush', 15) + '</span>' +
        '<span class="li-txt"><b>编辑图像</b><span>' + (canStore ? '按原始尺寸创建新卡片并立即打开编辑' : noWsHint) + '</span></span>' +
        '<span class="li-arr">›</span>' +
      '</button>' +
    '</div>' +
    '<div class="li-sec">临时编辑</div>' +
    '<div class="li-list">' +
      '<button type="button" class="li-item" id="shLiTemp">' +
        '<span class="li-ico">' + iconSVG('tex', 15) + '</span>' +
        '<span class="li-txt"><b>临时编辑图像</b><span>不加入仓库；按「保存为新卡片」后才创建卡片</span></span>' +
        '<span class="li-arr">›</span>' +
      '</button>' +
    '</div>';

  dlgOkFn = null;
  if($('#dlgOk')) $('#dlgOk').style.display = 'none';
  if($('#dlgCancel')){ $('#dlgCancel').style.display = ''; $('#dlgCancel').textContent = '关闭'; }
  $('#modal').classList.add('on');
  paintIcons($('#modal'));

  if($('#shLiLayer') && edTab){
    $('#shLiLayer').onclick = async () => {
      closeDialog();
      try{
        const w = edTab._frame.contentWindow;
        const frame = await texturePoster(dataURL, preview);
        w.importAsLayer(frame, {fitMode:(size.w > w.doc.w || size.h > w.doc.h) ? 'expand' : 'keep', allFrames:true, name:String(fileName || '导入图层').replace(/\.[a-z0-9]+$/i, '')});
        activateTab(edTab.id);
        toast('已作为图层添加到「' + edTab.title + '」');
      }catch(e){ toast('添加图层失败'); }
    };
  }
  if($('#shLiRef') && edTab){
    $('#shLiRef').onclick = async () => {
      closeDialog();
      try{
        const w = edTab._frame.contentWindow;
        if(typeof w.rpLoadImage === 'function'){
          w.rpLoadImage(await textureReferenceURL(dataURL, preview));
          if(typeof w.rpCenterShow === 'function') w.rpCenterShow(true);
          activateTab(edTab.id);
          toast('已载入为参考图像：' + fileName);
        }
      }catch(e){ toast('载入参考图失败'); }
    };
  }
  if($('#shLiAdd')){
    $('#shLiAdd').onclick = () => {
      const target = shellLoadPickCategory();
      if(!target) return;
      closeDialog();
      const card = createCardFromImageElement(fileName, img, { stayCurrent: true, openEdit: false, categoryId: target.catId });
      if(card){
        const t = activeTab();
        if(t && t.kind === 'home') renderContent();
        toast('已增添到当前工作区：' + card.name + '（' + iw + '×' + ih + '）' + (target.catName ? ' · ' + target.catName : ''));
      }
    };
  }
  if($('#shLiEdit')){
    $('#shLiEdit').onclick = () => {
      const target = shellLoadPickCategory();
      if(!target) return;
      closeDialog();
      createCardFromImageElement(fileName, img, { stayCurrent: false, openEdit: true, categoryId: target.catId });
    };
  }
  if($('#shLiTemp')){
    $('#shLiTemp').onclick = () => {
      closeDialog();
      openTemporaryTexture({name:fileName, url:dataURL})
        .catch(err => toast('打开临时编辑失败：' + err.message));
    };
  }
}

/* ---------------- 导入图片 ---------------- */
function importImage(file){
  if(!file || (!/^image\//.test(file.type) && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || ''))){ toast('只支持图片文件'); return; }
  const fr = new FileReader();
  fr.onload = () => {
    const dataURL = String(fr.result || '');
    const img = new Image();
    img.onload = () => openShellLoadImageModal(file.name || 'image.png', dataURL, img);
    img.onerror = () => toast('这个文件读不出来');
    img.src = dataURL;
  };
  fr.onerror = () => toast('文件读取失败');
  fr.readAsDataURL(file);
}

/* ---------------- 拖拽 ---------------- */
let dragDepth = 0;
function showDrop(on){ $('#drop').classList.toggle('on', on); }
window.addEventListener('dragenter', e => {
  if(!e.dataTransfer || ![...e.dataTransfer.types].includes('Files') || e.target.closest?.('.asset-pane')) return;
  dragDepth++; showDrop(true);
});
window.addEventListener('dragover', e => {
  if(e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault();
});
window.addEventListener('dragleave', e => {
  if(!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if(!dragDepth) showDrop(false);
});
window.addEventListener('drop', e => {
  if(!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  e.preventDefault(); dragDepth = 0; showDrop(false);
  importImage(e.dataTransfer.files[0]);
});

function touchRecent(card){
  if(!card) return;
  RECENT = RECENT.filter(r => !(r.wsId === S.wsId && r.cardId === card.id));
  RECENT.unshift({ wsId:S.wsId, cardId:card.id, at:Date.now() });
  if(RECENT.length > 40) RECENT.length = 40;
  saveSoon();
}

function openCard(id){
  const hit = findCard(id); if(!hit) return;
  const c = hit.card;
  if(S.selectMode) clearPicks();
  touchRecent(c);
  if(typeof renderQuickRail === 'function') renderQuickRail();
  if(c.type === 'folder'){
    S.folder = { catId: hit.cat.id, cardId: c.id };
    S.query = '';
    renderContent();
    return;
  }
  if(c.model){ toast('模型编辑器已经移除（原型保留在 model_studio.html）'); return; }
  if(c.create && typeof PWPlugins !== 'undefined'){
    PWPlugins.openTool(c.create.pluginId || 'create-texture', c.create.toolId || 'create-blocks', { cardId:c.id, title:(c.create.zhName || c.name) });
    return;
  }
  if(c.composite){ openCompositePreview(c); return; }
  if(c.block){ openBlockPreview(c); return; }
  if(c.armor){ openArmorPreview(c); return; }
  if(c.ctex){ newTab('ctex', c.name, c); return; }
  newTab(c.anim ? 'anim' : 'tex', c.name, c);
}


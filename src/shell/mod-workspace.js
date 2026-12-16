/* 模组工作区：授权目录是工程产物的来源，IndexedDB 只保存绑定和可编辑草稿。 */
const PWModWorkspace = (() => {
  const sessions = new Map();
  const workspaces = new Map();
  const pngPrefix = 'data:image/png;base64,';
  const UI_KEY = 'pixelWorkshop_modWorkspacesUI_v1';
  const HOME_ROWS_MAX = 6;
  let dbPromise, mode, modePromise, startupError, mounted, picking = false;
  let uiCache = null, uiSaveTimer = 0, rootsReady = null, rootsLoaded = false;
  let homeHost = null, homeEpoch = 0;

  function openDB(){
    if(!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('pixelWorkshop_modWorkspaces', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('roots', {keyPath:'id'});
        db.createObjectStore('drafts', {keyPath:['workspaceId', 'path']});
        const marks = db.createObjectStore('marks', {keyPath:['workspaceId', 'path']});
        marks.createIndex('workspace', 'workspaceId');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => { dbPromise = null; throw error; });
    return dbPromise;
  }

  async function get(store, request){
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const req = request(db.transaction(store).objectStore(store));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function put(stores, records){
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('本地草稿存储被中断'));
      try{ stores.forEach((name, i) => tx.objectStore(name).put(records[i])); }
      catch(error){ tx.abort(); reject(error); }
    });
  }

  /* ---------------- 轻量 UI 状态（与草稿、主存档分开） ---------------- */
  function text(value, max){
    return typeof value === 'string' ? value.slice(0, max || 260) : '';
  }
  function textureIdFromPath(path){
    const match = String(path || '').replace(/\\/g, '/').match(/^assets\/([^/]+)\/textures\/(.+)\.png$/i);
    return match ? match[1] + ':' + match[2] : '';
  }
  function stamp(value){ return Number.isFinite(value) ? value : 0; }
  function normalizePendingEntry(path, raw){
    if(typeof path !== 'string' || !path || !raw || typeof raw !== 'object') return null;
    return {
      path,
      textureId:text(raw.textureId, 260),
      state:raw.state === 'conflict' || raw.state === 'missing' ? raw.state : 'draft',
      pending:raw.pending !== false,
      base:text(raw.base, 260),
      checkedAt:stamp(raw.checkedAt),
      updatedAt:stamp(raw.updatedAt)
    };
  }
  function normalizeUiEntry(raw){
    if(!raw || typeof raw !== 'object') return null;
    const entry = {
      name:text(raw.name, 160),
      lastPath:text(raw.lastPath, 1200),
      lastTextureId:text(raw.lastTextureId, 260),
      lastOpenedAt:stamp(raw.lastOpenedAt),
      query:text(raw.query, 200),
      mode:raw.mode === 'list' ? 'list' : 'grid',
      pending:{},
      updatedAt:stamp(raw.updatedAt)
    };
    if(raw.pending && typeof raw.pending === 'object'){
      for(const [path, item] of Object.entries(raw.pending)){
        const pending = normalizePendingEntry(path, item);
        if(pending) entry.pending[path] = pending;
      }
    }
    return entry;
  }
  function normalizeUiStore(raw){
    const out = {v:1, workspaces:{}};
    if(!raw || typeof raw !== 'object' || !raw.workspaces || typeof raw.workspaces !== 'object') return out;
    for(const [id, data] of Object.entries(raw.workspaces)){
      if(typeof id !== 'string' || !id) continue;
      const entry = normalizeUiEntry(data);
      if(entry) out.workspaces[id] = entry;
    }
    return out;
  }
  function readUiStore(){
    if(uiCache) return uiCache;
    let parsed = null;
    try{ parsed = JSON.parse(localStorage.getItem(UI_KEY) || 'null'); }catch(_){}
    uiCache = normalizeUiStore(parsed);
    return uiCache;
  }
  function flushUiStore(){
    if(uiSaveTimer){ clearTimeout(uiSaveTimer); uiSaveTimer = 0; }
    try{ localStorage.setItem(UI_KEY, JSON.stringify(readUiStore())); }catch(_){}
  }
  function saveUiSoon(){
    if(uiSaveTimer) return;
    uiSaveTimer = setTimeout(() => { uiSaveTimer = 0; flushUiStore(); }, 160);
  }
  function uiEntry(id, create = true){
    if(typeof id !== 'string' || !id) return null;
    const store = readUiStore();
    if(!store.workspaces[id] && create) store.workspaces[id] = normalizeUiEntry({});
    return store.workspaces[id] || null;
  }
  function patchUiEntry(id, patch, noSave){
    const entry = uiEntry(id);
    if(!entry) return null;
    if(patch && typeof patch === 'object') Object.assign(entry, patch);
    entry.name = text(entry.name, 160);
    entry.lastPath = text(entry.lastPath, 1200);
    entry.lastTextureId = text(entry.lastTextureId, 260);
    entry.lastOpenedAt = stamp(entry.lastOpenedAt);
    entry.query = text(entry.query, 200);
    entry.mode = entry.mode === 'list' ? 'list' : 'grid';
    entry.updatedAt = Date.now();
    if(!noSave) saveUiSoon();
    return entry;
  }
  function uiWorkspace(id){
    const entry = uiEntry(id, false);
    if(!entry) return null;
    return {name:entry.name, lastPath:entry.lastPath, lastTextureId:entry.lastTextureId,
      lastOpenedAt:entry.lastOpenedAt, query:entry.query, mode:entry.mode, pending:entry.pending};
  }
  function pendingFor(session, path){
    return uiWorkspace(session?.workspace?.id)?.pending?.[path] || null;
  }
  function setPending(session, path, patch){
    if(!session?.workspace?.id || !path) return;
    const entry = uiEntry(session.workspace.id);
    if(!entry) return;
    const prev = entry.pending[path] || {};
    const base = patch && patch.base !== undefined ? patch.base : prev.base;
    let state = patch && patch.state ? patch.state : (prev.state || 'draft');
    if(state !== 'conflict' && state !== 'missing') state = 'draft';
    const checkedAt = patch && patch.checkedAt !== undefined ? patch.checkedAt
      : (base && prev.base && base !== prev.base ? 0 : prev.checkedAt);
    const merged = normalizePendingEntry(path, {
      ...prev, ...patch, path, base, state,
      textureId:(patch && patch.textureId) || prev.textureId || '',
      pending:true,
      updatedAt:(patch && patch.updatedAt) || prev.updatedAt || Date.now(),
      checkedAt
    });
    if(!merged) return;
    entry.pending[path] = merged;
    entry.updatedAt = Date.now();
    saveUiSoon();
    maybeRenderHome();
  }
  function removePending(session, path){
    const entry = uiEntry(session?.workspace?.id, false);
    if(!entry || !path || !entry.pending[path]) return;
    delete entry.pending[path];
    entry.updatedAt = Date.now();
    saveUiSoon();
    maybeRenderHome();
  }
  function markDraftPending(session, record){
    const prev = pendingFor(session, record.path);
    const sameBase = !!prev && prev.base === record.base;
    const state = sameBase && prev.state === 'conflict' ? 'conflict'
      : sameBase && prev.state === 'missing' ? 'missing' : 'draft';
    setPending(session, record.path, {
      textureId:record.textureId,
      base:record.base,
      state,
      checkedAt:sameBase ? prev.checkedAt : 0,
      updatedAt:Date.now()
    });
  }
  function noteCheck(session, path, state){
    const mark = session?.marks?.get(path);
    if(!mark || !mark.pending) return;
    setPending(session, path, {
      textureId:mark.textureId,
      base:mark.base || '',
      state:state === 'conflict' || state === 'missing' ? state : 'draft',
      checkedAt:Date.now()
    });
  }
  function syncPendingFromMarks(session){
    if(!session?.workspace?.id) return;
    const entry = uiEntry(session.workspace.id);
    const next = {};
    for(const mark of session.marks.values()){
      if(!mark || !mark.pending) continue;
      const prev = entry.pending[mark.path];
      const sameBase = !!prev && prev.base === mark.base;
      const state = sameBase && (prev.state === 'conflict' || prev.state === 'missing') ? prev.state : 'draft';
      next[mark.path] = normalizePendingEntry(mark.path, {
        textureId:mark.textureId,
        state,
        pending:true,
        base:mark.base || '',
        checkedAt:sameBase ? prev.checkedAt : 0,
        updatedAt:(prev && prev.updatedAt) || mark.appliedAt || 0
      });
    }
    entry.pending = next;
    entry.updatedAt = Date.now();
    saveUiSoon();
  }
  function rememberOpened(session, path, textureId){
    const id = session?.workspace?.id;
    if(!id || !path) return;
    patchUiEntry(id, {
      name:session.workspace.name || '',
      lastPath:path,
      lastTextureId:text(textureId, 260),
      lastOpenedAt:Date.now()
    });
  }
  function homeSnapshot(){
    const store = readUiStore();
    const ids = new Set();
    for(const ws of workspaces.values()) ids.add(ws.id);
    if(!rootsLoaded) Object.keys(store.workspaces).forEach(id => ids.add(id));
    const continues = [], pending = [];
    for(const id of ids){
      const ws = workspaces.get(id);
      const entry = store.workspaces[id];
      if(!ws && rootsLoaded) continue;
      const name = (ws && ws.name) || entry?.name || '关联模组';
      const rows = entry && entry.pending ? Object.values(entry.pending).filter(row => row && row.pending !== false) : [];
      for(const row of rows){
        pending.push({...row, workspaceId:id, workspaceName:name});
      }
      if(entry && entry.lastPath){
        continues.push({
          workspaceId:id,
          workspaceName:name,
          path:entry.lastPath,
          textureId:entry.lastTextureId,
          openedAt:entry.lastOpenedAt || 0,
          query:entry.query || '',
          mode:entry.mode === 'list' ? 'list' : 'grid',
          pendingCount:rows.length
        });
      }
    }
    const counts = {draft:0, conflict:0, missing:0, total:pending.length};
    pending.forEach(row => {
      if(row.state === 'conflict') counts.conflict++;
      else if(row.state === 'missing') counts.missing++;
      else counts.draft++;
    });
    const rank = {conflict:0, missing:1, draft:2};
    pending.sort((a, b) => (rank[a.state] ?? 3) - (rank[b.state] ?? 3)
      || (b.checkedAt || b.updatedAt || 0) - (a.checkedAt || a.updatedAt || 0));
    continues.sort((a, b) => b.openedAt - a.openedAt);
    return {workspaceCount:ids.size, continues, pending, counts, rootsLoaded};
  }

  function draftFor(session, path){
    return get('drafts', s => s.get([session.workspace.id, path]));
  }

  async function persistDraft(session, record){
    const {workspaceId, path, textureId, base, pending, appliedAt, revision} = record;
    const mark = {workspaceId, path, textureId, base, pending, appliedAt, revision};
    await put(['drafts', 'marks'], [record, mark]);
    session.marks.set(path, mark);
    if(record.pending) markDraftPending(session, record);
    else removePending(session, path);
  }

  function view(t){ return t && (t.kind === 'mod-workspace' || t.payload?.modWorkspace); }
  function activeWorkspace(t){ return t?.kind === 'mod-workspace' ? t.payload : t?.payload?.modWorkspace?.workspaceId; }
  function message(error){ return error && (error.message || String(error)) || '操作失败'; }
  function fail(session, error){
    session.error = message(error);
    if(session.root && ['permission', 'unavailable', 'root', 'root-missing', 'unauthorized'].includes(error?.code)) session.needsReconnect = true;
    paint(session);
    if(!visible(session)) toast(session.error);
  }

  function renderRail(){
    const host = $('#modWsList');
    if(!host) return;
    const current = activeWorkspace(activeTab());
    host.replaceChildren();
    for(const ws of workspaces.values()){
      const button = document.createElement('button');
      button.className = 'nav sm' + (ws.id === current ? ' on' : '');
      button.type = 'button';
      button.title = ws.root.path || ws.name;
      button.innerHTML = '<span class="ico">' + iconSVG('folder', 15) + '</span><span class="ws-name"></span>';
      button.querySelector('.ws-name').textContent = ws.name;
      button.onclick = () => show(ws.id);
      host.appendChild(button);
    }
    $('#modWsAdd')?.classList.toggle('on', current === null && activeTab()?.kind === 'mod-workspace');
  }

  function homeEl(tag, cls, value){
    const node = document.createElement(tag);
    if(cls) node.className = cls;
    if(value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }
  function homeIcon(kind){
    const span = homeEl('span', 'mh-ico');
    try{ span.innerHTML = typeof iconSVG === 'function' ? iconSVG(kind === 'pending' ? 'tex' : 'folder', 14) : ''; }catch(_){}
    return span;
  }
  function homeTag(label, kind){
    return homeEl('span', 'mh-tag' + (kind ? ' is-' + kind : ''), label);
  }
  function homeWhen(value){
    if(!value) return '';
    try{
      return new Date(value).toLocaleString('zh-CN', {month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false});
    }catch(_){ return ''; }
  }
  function homeBaseName(path){
    const parts = String(path || '').split(/[\\/]/);
    return parts[parts.length - 1] || String(path || '');
  }
  function homeStatus(state){
    return state === 'conflict' ? '磁盘已变化'
      : state === 'missing' ? '路径丢失'
      : state === 'draft' ? '草稿待应用' : '待处理';
  }
  function homeEvidence(item){
    if(item.state === 'conflict' || item.state === 'missing'){
      return item.checkedAt ? '上次核对 ' + homeWhen(item.checkedAt) : '待核对';
    }
    return item.checkedAt ? '已核对 ' + homeWhen(item.checkedAt) : '未核对磁盘';
  }
  function homeButton(label, act, primary){
    const button = homeEl('button', 'mh-btn' + (primary ? ' pri' : ''), label);
    button.type = 'button';
    button.dataset.mhAct = act;
    return button;
  }
  function homeRow(item, kind){
    const row = homeEl('div', 'mh-row' + (kind === 'pending' ? ' is-' + item.state : ''));
    row.dataset.mhWs = item.workspaceId;
    row.dataset.mhPath = item.path;
    row.dataset.mhTexture = item.textureId || '';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.title = '点击打开这张纹理对比；不会自动扫描目录或写回磁盘。';
    row.append(homeIcon(kind));
    const main = homeEl('div', 'mh-main');
    main.append(homeEl('b', null, kind === 'continue' ? item.workspaceName : homeBaseName(item.path)));
    main.append(homeEl('span', null, kind === 'continue'
      ? item.path
      : item.workspaceName + ' · ' + item.path));
    row.append(main);
    const meta = homeEl('div', 'mh-meta');
    if(kind === 'continue'){
      if(item.pendingCount) meta.append(homeTag('待处理 ' + item.pendingCount, 'draft'));
      const when = homeWhen(item.openedAt);
      if(when) meta.append(homeEl('span', 'mh-when', when));
    }else{
      meta.append(homeTag(homeStatus(item.state), item.state));
      meta.append(homeEl('span', 'mh-when', homeEvidence(item)));
    }
    row.append(meta);
    const actions = homeEl('div', 'mh-actions');
    actions.append(homeButton(kind === 'continue' ? '继续编辑' : '续编', 'resume', true));
    actions.append(homeButton('对比', 'open'));
    row.append(actions);
    return row;
  }
  function renderHome(){
    const host = homeHost;
    if(!host || host.isConnected === false) return;
    const snapshot = homeSnapshot();
    host.replaceChildren();
    if(!snapshot.workspaceCount && !snapshot.continues.length && !snapshot.pending.length){
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const section = homeEl('section', 'mod-home');
    section.setAttribute('aria-label', '模组工作区');
    const head = homeEl('div', 'mh-head');
    const title = homeEl('div', 'mh-title');
    title.append(homeEl('i', 'mh-mark'), homeEl('b', null, '模组工作区'));
    title.append(homeEl('span', 'mh-count', '已关联 ' + snapshot.workspaceCount + ' 个'));
    head.append(title, homeEl('span', 'mh-sub', snapshot.rootsLoaded
      ? '草稿只在本机，不会自动写回'
      : startupError ? '部分关联模组未加载，显示上次轻量状态' : '正在读取关联模组…'));
    section.append(head);

    const cols = homeEl('div', 'mh-cols');
    const continueCol = homeEl('div', 'mh-col');
    const continueHead = homeEl('div', 'mh-colhead');
    continueHead.append(homeEl('b', null, '继续编辑'), homeEl('span', 'mh-pill', snapshot.continues.length));
    continueHead.append(homeEl('span', 'mh-note', '按模组记住上次路径'));
    continueCol.append(continueHead);
    const continueBody = homeEl('div', 'mh-body');
    if(!snapshot.continues.length){
      continueBody.append(homeEl('div', 'mh-empty', '还没有打开过模组纹理'));
    }else{
      snapshot.continues.slice(0, HOME_ROWS_MAX).forEach(item => continueBody.append(homeRow(item, 'continue')));
      if(snapshot.continues.length > HOME_ROWS_MAX){
        continueBody.append(homeEl('div', 'mh-more', '还有 ' + (snapshot.continues.length - HOME_ROWS_MAX) + ' 个模组'));
      }
    }
    continueCol.append(continueBody);
    cols.append(continueCol);

    const pendingCol = homeEl('div', 'mh-col');
    const pendingHead = homeEl('div', 'mh-colhead');
    pendingHead.append(homeEl('b', null, '待处理'), homeEl('span', 'mh-pill', snapshot.counts.total));
    const chips = homeEl('span', 'mh-chips');
    if(snapshot.counts.conflict) chips.append(homeTag('变化 ' + snapshot.counts.conflict, 'conflict'));
    if(snapshot.counts.missing) chips.append(homeTag('丢失 ' + snapshot.counts.missing, 'missing'));
    if(snapshot.counts.draft) chips.append(homeTag('草稿 ' + snapshot.counts.draft, 'draft'));
    if(!chips.childNodes.length) chips.append(homeEl('span', 'mh-note', '无'));
    pendingHead.append(chips);
    pendingCol.append(pendingHead);
    const pendingBody = homeEl('div', 'mh-body');
    if(!snapshot.pending.length){
      pendingBody.append(homeEl('div', 'mh-empty', '没有待处理的本地草稿'));
    }else{
      snapshot.pending.slice(0, HOME_ROWS_MAX).forEach(item => pendingBody.append(homeRow(item, 'pending')));
      if(snapshot.pending.length > HOME_ROWS_MAX){
        pendingBody.append(homeEl('div', 'mh-more', '还有 ' + (snapshot.pending.length - HOME_ROWS_MAX) + ' 项'));
      }
    }
    pendingCol.append(pendingBody);
    cols.append(pendingCol);
    section.append(cols);
    host.append(section);
  }
  function maybeRenderHome(){
    if(homeHost && homeHost.isConnected !== false) renderHome();
  }
  function bindHomeHost(host){
    host.onclick = event => {
      const target = event.target;
      if(!target || typeof target.closest !== 'function') return;
      const row = target.closest('[data-mh-ws]');
      if(!row) return;
      const id = row.dataset.mhWs, path = row.dataset.mhPath, textureId = row.dataset.mhTexture;
      const action = target.closest('[data-mh-act]');
      if(action && action.dataset.mhAct === 'resume'){
        event.preventDefault();
        event.stopPropagation();
        resumeFromHome(id, path, textureId);
        return;
      }
      event.preventDefault();
      openAt(id, path, textureId);
    };
    host.onkeydown = event => {
      if(event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
      if(!target || typeof target.closest !== 'function' || target.closest('button')) return;
      const row = target.closest('[data-mh-ws]');
      if(!row) return;
      event.preventDefault();
      openAt(row.dataset.mhWs, row.dataset.mhPath, row.dataset.mhTexture);
    };
  }
  async function resumeFromHome(id, path, textureId){
    const opened = await resumeLast(id, path, textureId);
    if(!opened){
      const session = sessions.get(id);
      if(session?.busy || session?.loading) return false;
      await openAt(id, path, textureId);
    }
    return opened;
  }
  async function hydrateHomePending(){
    const list = [...workspaces.values()];
    await Promise.all(list.map(async workspace => {
      const session = sessions.get(workspace.id);
      if(session?.marksLoaded){
        syncPendingFromMarks(session);
        return;
      }
      const marks = await get('marks', s => s.index('workspace').getAll(workspace.id));
      const map = new Map(marks.map(mark => [mark.path, mark]));
      if(session){
        session.marks = map;
        session.marksLoaded = true;
        syncPendingFromMarks(session);
      }else{
        syncPendingFromMarks({workspace, marks:map});
      }
    }));
  }
  async function mountHome(host){
    if(!host) return;
    homeHost = host;
    bindHomeHost(host);
    const epoch = ++homeEpoch;
    renderHome();
    try{ if(rootsReady) await rootsReady; }catch(_){}
    if(epoch !== homeEpoch || homeHost !== host) return;
    renderHome();
    try{ await hydrateHomePending(); }catch(_){}
    if(epoch !== homeEpoch || homeHost !== host) return;
    renderHome();
  }

  function detectMode(fresh){
    if(modePromise) return modePromise;
    modePromise = ModWorkspaceFS.detect(fresh ? {fresh:true} : undefined)
      .then(value => { mode = value; return value; })
      .catch(() => { mode = null; return null; })
      .finally(() => { modePromise = null; });
    return modePromise;
  }

  async function init(){
    $('#modWsAdd').onclick = () => show(null);
    rootsReady = get('roots', s => s.getAll()).then(rows => {
      rows.forEach(ws => { if(!workspaces.has(ws.id)) workspaces.set(ws.id, ws); });
      rootsLoaded = true;
      for(const ws of workspaces.values()) patchUiEntry(ws.id, {name:ws.name || ''}, true);
      flushUiStore();
      renderRail();
      maybeRenderHome();
    }).catch(error => {
      startupError = '无法读取本地模组工作区：' + message(error);
    });
    await Promise.all([rootsReady.catch(() => {}), detectMode(false)]);
    if(mounted) paint(mounted.session);
    maybeRenderHome();
  }

  function show(id){
    closeDrawers();
    const tab = S.tabs.find(t => t.kind === 'mod-workspace' && t.payload === id);
    if(tab) activateTab(tab.id);
    else newTab('mod-workspace', workspaces.get(id)?.name || '关联模组', id);
  }

  async function ensureWorkspace(id){
    if(workspaces.has(id)) return workspaces.get(id);
    try{
      if(rootsReady) await rootsReady;
      if(workspaces.has(id)) return workspaces.get(id);
      const workspace = await get('roots', s => s.get(id));
      if(workspace){
        workspaces.set(workspace.id, workspace);
        patchUiEntry(workspace.id, {name:workspace.name || ''});
        renderRail();
        return workspace;
      }
    }catch(_){}
    return null;
  }

  async function quickOpen(session, path, textureId){
    if(!session || !path) return;
    const hadFullScan = session.loaded && !session.quickView;
    session.quickView = !hadFullScan;
    session.quickPath = path;
    session.error = '';
    session.notice = hadFullScan ? '已打开首页记录。' : '已打开首页记录；没有扫描整个资源目录。';
    try{ await loadMarks(session); }catch(_){}
    if(session.quickView) session.entries.clear();
    if(!session.entries.has(path)){
      const mark = session.marks.get(path);
      session.entries.set(path, {id:mark?.textureId || text(textureId, 260) || textureIdFromPath(path) || path,
        path, mcmeta:null, quick:true});
    }
    session.loaded = true;
    session.started = true;
    session.needsReconnect = false;
    if(!session.root){
      session.needsReconnect = true;
      session.error = '资源根不可用，请重新连接原目录。';
    }else{
      try{
        if(!await ModWorkspaceFS.checkPermission(session.root, 'read')){
          session.needsReconnect = true;
          session.error = '无法读取资源根，请重新连接原目录。';
        }
      }catch(_){
        session.needsReconnect = true;
        session.error = '无法读取资源根，请重新连接原目录。';
      }
    }
    session.selectedPath = path;
    await select(session, path);
    paint(session);
  }

  async function openAt(id, path, textureId){
    if(typeof id !== 'string' || !id || typeof path !== 'string' || !path) return false;
    const workspace = await ensureWorkspace(id);
    if(!workspace){
      toast('这个关联模组已不存在。');
      maybeRenderHome();
      return false;
    }
    const session = sessionFor(id);
    session.quickTarget = {path, textureId:text(textureId, 260)};
    show(id);
    return true;
  }

  async function resumeLast(id, path, textureId){
    const workspace = await ensureWorkspace(id);
    if(!workspace){
      toast('这个关联模组已不存在。');
      maybeRenderHome();
      return false;
    }
    const saved = uiWorkspace(id) || {};
    const target = text(path, 1200) || saved.lastPath;
    if(!target){
      toast('还没有可以继续的纹理。');
      return false;
    }
    const session = sessionFor(id);
    if(!session.marksLoaded){
      try{ await loadMarks(session); }catch(_){}
    }
    const known = text(textureId, 260)
      || (target === saved.lastPath ? saved.lastTextureId : '')
      || session.marks.get(target)?.textureId || '';
    return run(session, () => openTexture(session, target, known));
  }

  function sessionFor(id){
    if(!sessions.has(id)){
      const workspace = workspaces.get(id);
      const saved = uiWorkspace(id);
      sessions.set(id, {workspace, root:workspace?.root, entries:new Map(), marks:new Map(), checks:new Map(),
        marksLoaded:false, marksPromise:null, quickTarget:null, quickView:false, quickPath:null,
        ui:{query:saved?.query || '', mode:saved?.mode === 'list' ? 'list' : 'grid'},
        selectedPath:null, detail:null, warnings:[], epoch:0, selection:0, previewVersion:0});
    }
    return sessions.get(id);
  }

  async function loadMarks(session, force){
    if(!session?.workspace?.id) return session?.marks || new Map();
    if(session.marksLoaded && !force) return session.marks;
    if(session.marksPromise) return session.marksPromise;
    session.marksPromise = get('marks', s => s.index('workspace').getAll(session.workspace.id)).then(marks => {
      session.marks = new Map(marks.map(mark => [mark.path, mark]));
      session.marksLoaded = true;
      syncPendingFromMarks(session);
      return session.marks;
    }).finally(() => { session.marksPromise = null; });
    return session.marksPromise;
  }

  function setSessionUi(session, value){
    if(!session?.workspace?.id) return;
    const query = text(value?.query, 200);
    const mode = value?.mode === 'list' ? 'list' : 'grid';
    session.ui = {query, mode};
    patchUiEntry(session.workspace.id, {query, mode});
  }

  function unmount(){
    if(!mounted) return;
    mounted.ui.destroy?.();
    mounted = null;
  }

  function mount(host, tab){
    const session = sessionFor(tab.payload);
    if(mounted?.host !== host || mounted?.session !== session){
      unmount();
      host.replaceChildren();
      mounted = {host, session, ui:ModWorkspaceUI.create(host, {
        pick:() => pick(session), reconnect:() => reconnect(session), refresh:() => refresh(session, true),
        rename:() => rename(session),
        select:path => select(session, path), thumbnail:path => thumbnail(session, path),
        open:path => run(session, () => openTexture(session, path)),
        apply:path => run(session, () => apply(session, path)),
        rebase:path => run(session, () => rebase(session, path)),
        discard:path => run(session, () => discardDraft(session, path)), importDraft:path => importDraft(session, path),
        ui:value => setSessionUi(session, value)
      })};
    }
    renderRail();
    paint(session);
    if(session.quickTarget){
      const target = session.quickTarget;
      session.quickTarget = null;
      quickOpen(session, target.path, target.textureId);
    }else if(session.root && !session.started) refresh(session);
  }

  function visible(session){ return mounted?.session === session && activeTab()?.kind === 'mod-workspace'; }
  function status(session, path){
    const mark = session.marks.get(path);
    return session.checks.get(path) || (mark ? (mark.pending ? 'draft' : 'applied') : session.root?.readOnly ? 'readOnly' : 'source');
  }

  function paint(session){
    if(!visible(session)) return;
    const unreachable = session.needsReconnect || session.loading || !session.loaded;
    const entries = [...session.entries.values()].map(entry => ({...entry, status:status(session, entry.path)}));
    for(const mark of session.marks.values()){
      if(session.quickView && mark.path !== session.quickPath) continue;
      if(!session.entries.has(mark.path)) entries.push({id:mark.textureId, path:mark.path, mcmeta:null,
        status:unreachable ? (mark.pending ? 'draft' : 'applied') : 'missing'});
    }
    mounted.ui.render({available:mode === undefined ? null : !!mode,
      workspace:session.workspace || {id:null, name:'关联模组'}, entries, selectedPath:session.selectedPath,
      detail:session.detail, error:session.error || startupError, notice:session.notice, warnings:session.warnings,
      loading:session.loading || (!session.root && mode === undefined), busy:session.busy || picking,
      needsReconnect:session.needsReconnect, previewVersion:session.previewVersion, uiState:session.ui});
    $('#sbPath').textContent = '模组工作区' + (session.workspace ? ' / ' + session.workspace.name : '');
    $('#sbSel').textContent = session.entries.get(session.selectedPath)?.id || '';
    $('#sbCount').textContent = entries.length + ' 张纹理';
  }

  async function run(session, action){
    if(session.busy || session.loading) return false;
    session.busy = true; session.error = ''; session.notice = '';
    paint(session);
    try{ return await action(); }
    catch(error){ fail(session, error); return false; }
    finally{ session.busy = false; paint(session); }
  }

  async function equalRoot(a, b){
    if(a.adapter !== b.adapter) return false;
    if(a.adapter === 'native') return a.id === b.id;
    return !!(a.handle && b.handle && await a.handle.isSameEntry(b.handle));
  }

  async function pick(session){
    if(picking) return;
    const knownMode = session.root?.adapter || mode;
    if(!knownMode){
      const message = '还没有检测到可用的资源目录访问方式。正在重新检测；完成后请再点一次「选择资源根」。';
      session.error = message;
      session.notice = '';
      paint(session);
      if(!visible(session)) toast(message);
      if(!session.modeProbe){
        const probe = detectMode(true);
        session.modeProbe = probe;
        probe.then(value => {
          if(session.modeProbe === probe) session.modeProbe = null;
          if(picking) return;
          if(value){
            session.error = '';
            session.notice = '已重新检测到资源目录访问方式，请再点一次「选择资源根」。';
          }else{
            session.error = '当前环境没有可用的资源目录选择方式。请使用桌面版，或支持目录选择的浏览器。';
          }
          paint(session);
          if(!visible(session)) toast(session.error || session.notice);
        });
      }
      return;
    }
    picking = true; session.error = '';
    if(!mode) mode = knownMode;
    paint(session);
    try{
      const adapter = session.root?.adapter || knownMode;
      if(mode && adapter !== mode) throw new Error('请在原先关联此目录的桌面版或浏览器里重新连接。');
      const root = await ModWorkspaceFS.pick(adapter, {mode:adapter === 'native' ? 'readwrite' : 'read'});
      if(!root) return;
      // 网页不能确认目录的物理父路径，不开放工程写回。
      if(root.adapter === 'browser') root.readOnly = true;
      let workspace;
      for(const ws of workspaces.values()){
        if(await equalRoot(ws.root, root)){ workspace = ws; break; }
      }
      if(session.root && workspace?.id !== session.workspace.id){
        throw new Error('这不是原来的资源目录。请重新选择原目录，或通过左栏关联成新的模组工作区。');
      }
      if(!workspace){
        const parent = root.path?.replace(/\\/g, '/').match(/\/(?:src\/main|shared)\/resources\/?$/);
        const projectName = parent && root.path.replace(/\\/g, '/').slice(0, parent.index).split('/').pop();
        workspace = {id:uidWs(), name:projectName || root.name, root};
      }
      const saved = {...workspace, root};
      await put(['roots'], [saved]);
      workspaces.set(saved.id, saved);
      patchUiEntry(saved.id, {name:saved.name || ''});
      const target = sessionFor(saved.id);
      target.workspace = saved; target.root = root;
      const destination = S.tabs.find(t => t.kind === 'mod-workspace' && t.payload === saved.id);
      const binder = S.tabs.find(t => t.kind === 'mod-workspace' && t.payload === null);
      if(!destination && binder && activeTab() === binder){
        binder.payload = saved.id; binder.title = saved.name;
        renderTabs(); renderContent();
      }else show(saved.id);
      if(!target.loading) await refresh(target, true);
    }catch(error){ fail(session, error); }
    finally{
      picking = false; renderRail();
      if(mounted) paint(mounted.session);
    }
  }

  function rename(session){
    if(!session.workspace || session.busy || session.loading) return;
    askName('重命名模组工作区', session.workspace.name, name => run(session, async () => {
      const saved = {...session.workspace, name};
      await put(['roots'], [saved]);
      session.workspace = saved;
      workspaces.set(saved.id, saved);
      patchUiEntry(saved.id, {name:saved.name || ''});
      const tab = S.tabs.find(t => t.kind === 'mod-workspace' && t.payload === saved.id);
      if(tab) tab.title = name;
      renderTabs(); renderRail();
    }));
  }

  async function reconnect(session){
    if(session.root?.adapter === 'browser'){
      if(session.busy) return;
      // requestPermission 必须直接在点击回调中触发。
      try{
        if(await ModWorkspaceFS.permission(session.root, 'read')) return refresh(session, true);
        session.notice = '未获得读取权限。可以重新选择原资源目录。';
        paint(session);
      }catch(error){ fail(session, error); }
      return;
    }
    return pick(session);
  }

  async function refresh(session, explicit = false){
    if(!session.root || session.loading || session.busy) return;
    session.started = true; session.loading = true; session.error = '';
    session.needsReconnect = false; session.warnings = [];
    session.quickView = false; session.quickPath = null; session.quickTarget = null;
    const epoch = ++session.epoch;
    try{
      paint(session);
      await loadMarks(session, true);
      if(!await ModWorkspaceFS.checkPermission(session.root, 'read')){
        session.needsReconnect = true;
        throw new Error('无法读取资源根，请重新连接原目录。');
      }
      const report = await ModWorkspaceFS.list(session.root);
      session.root = {...session.root, ...report.root};
      if(session.root.adapter === 'browser') session.root.readOnly = true;
      session.workspace = {...session.workspace, root:session.root};
      session.entries = new Map(report.textures.map(entry => [entry.path, entry]));
      session.checks.clear();
      for(const mark of session.marks.values()){
        if(mark.pending && !session.entries.has(mark.path)) noteCheck(session, mark.path, 'missing');
      }
      session.warnings = report.warnings || [];
      session.loaded = true;
      session.previewVersion++;
      if(explicit) session.notice = '已重新扫描工程目录。';
    }catch(error){
      session.loaded = false;
      if(error.code === 'missing') session.needsReconnect = true;
      fail(session, error);
    }finally{
      session.loading = false;
      paint(session);
    }
    if(!session.entries.has(session.selectedPath) && !session.marks.has(session.selectedPath)){
      session.selectedPath = session.entries.keys().next().value || session.marks.keys().next().value || null;
      session.detail = null;
      ++session.selection;
      paint(session);
    }
    if(session.selectedPath) await select(session, session.selectedPath);
    if(!session.loaded || session.epoch !== epoch) return;
    // 重扫时核对有草稿的纹理；不读取其他非可见 PNG。
    const checks = [...session.marks.values()].filter(mark => session.entries.has(mark.path) && mark.path !== session.selectedPath);
    async function verify(){
      while(checks.length && session.epoch === epoch){
        const mark = checks.shift();
        let state;
        try{
          const source = await ModWorkspaceFS.read(session.root, mark.path);
          state = mark.base !== source.fingerprint ? 'conflict' : 'clean';
        }catch(error){ if(error.code === 'missing') state = 'missing'; }
        if(state && session.epoch === epoch && session.marks.get(mark.path) === mark){
          if(state === 'conflict' || state === 'missing') session.checks.set(mark.path, state);
          noteCheck(session, mark.path, state);
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(checks.length, 3)}, verify));
    if(session.epoch === epoch) paint(session);
  }

  async function select(session, path){
    if(!path || !(session.entries.has(path) || session.marks.has(path))) return;
    session.selectedPath = path;
    const selection = ++session.selection;
    session.detail = {path, status:status(session, path), loading:true};
    paint(session);
    let original, draft, errorText, mcmeta;
    try{
      if(session.marks.has(path)) draft = await draftFor(session, path);
      if(session.loaded && session.entries.has(path) && !session.needsReconnect){
        const source = await ModWorkspaceFS.read(session.root, path);
        original = pngPrefix + source.png;
        mcmeta = source.mcmeta;
        if(selection === session.selection){
          if(draft && draft.base !== source.fingerprint){
            session.checks.set(path, 'conflict');
            noteCheck(session, path, 'conflict');
          }else{
            session.checks.delete(path);
            if(draft) noteCheck(session, path, 'clean');
          }
        }
      }else if(session.loaded && !session.entries.has(path)){
        session.checks.set(path, 'missing');
        noteCheck(session, path, 'missing');
      }else if(draft) errorText = '无法读取磁盘原图；仍可打开已保存的草稿。';
      else if(session.loaded || session.needsReconnect) errorText = '无法读取磁盘原图；请重新连接或刷新。';
    }catch(error){
      if(selection !== session.selection) return;
      if(error.code === 'missing'){
        session.checks.set(path, 'missing');
        noteCheck(session, path, 'missing');
      }
      errorText = message(error);
    }
    if(selection !== session.selection) return;
    const state = status(session, path);
    session.detail = {path, status:state, original, draft:draft?.card.full, appliedAt:draft?.appliedAt, mcmeta,
      conflict:state === 'conflict', error:errorText};
    paint(session);
  }

  async function thumbnail(session, path){
    if(!session.entries.has(path) || session.needsReconnect) return '';
    const source = await ModWorkspaceFS.read(session.root, path);
    const image = await texturePoster(pngPrefix + source.png, {mcmeta:parseTextureMcmeta(source.mcmeta)});
    const width = image.naturalWidth || image.width, height = image.naturalHeight || image.height;
    const scale = Math.min(1, 88 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }

  async function textureCard(full, mcmeta, name){
    const {w, h} = await shellImageSize(full);
    if(!w || !h) throw new Error('这张 PNG 无法解码。');
    const texSize = textureFrameSize(w, h, mcmeta || {});
    const animation = mcmeta?.animation;
    if(animation && (typeof animation !== 'object' || Array.isArray(animation) ||
      ['width', 'height'].some(key => key in animation && (!Number.isInteger(animation[key]) || animation[key] <= 0)) ||
      w % (animation.width || (animation.height ? w : Math.min(w, h))) ||
      h % (animation.height || (animation.width ? h : Math.min(w, h))))){
      throw new Error('.png.mcmeta 的帧尺寸与 PNG 不匹配，已保留磁盘原文件。');
    }
    if(texSize.w > 2048 || texSize.h > 2048 || texSize.frames > 64 || w > 16384 || h > 16384 || w * h > 16777216){
      throw new Error('贴图超过画布支持的尺寸或帧数。可以查看，但不能编辑，以免被缩放。');
    }
    return {name, full, mcmeta, texSize, anim:!!animation};
  }

  function editorFor(session, path){
    return S.tabs.find(t => t.payload?.modWorkspace?.workspaceId === session.workspace.id && t.payload.modWorkspace.path === path);
  }

  async function openTexture(session, path, knownTextureId){
    const existing = editorFor(session, path);
    if(existing){
      rememberOpened(session, path, existing.payload?.modWorkspace?.textureId || knownTextureId);
      activateTab(existing.id);
      return true;
    }
    const stored = await draftFor(session, path);
    const textureId = session.entries.get(path)?.id || stored?.textureId
      || text(knownTextureId, 260) || textureIdFromPath(path);
    if(!textureId) throw new Error('找不到这个工程纹理。');
    let card, base, sourceMeta;
    if(stored){
      ({card, base, sourceMeta} = stored);
    }else{
      const source = await ModWorkspaceFS.read(session.root, path);
      const mcmeta = parseTextureMcmeta(source.mcmeta);
      if(source.mcmeta !== null && !mcmeta) throw new Error('磁盘上的 .png.mcmeta 不是有效的 JSON 对象，无法安全打开。');
      card = await textureCard(pngPrefix + source.png, mcmeta, textureId.split('/').pop().split(':').pop());
      base = source.fingerprint;
      sourceMeta = source.mcmeta;
    }
    const title = card.name + ' · 模组';
    newTab(card.anim || card.texSize.frames > 1 ? 'anim' : 'tex', title, {...card,
      modWorkspace:{workspaceId:session.workspace.id, path, textureId, base, sourceMeta}});
    rememberOpened(session, path, textureId);
    return true;
  }

  function jsonKey(value){
    if(Array.isArray(value)) return '[' + value.map(jsonKey).join(',') + ']';
    if(value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + jsonKey(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }

  function metaText(meta, sourceMeta){
    if(!meta && sourceMeta === null) return null;
    const value = meta || {};
    if(sourceMeta !== null && jsonKey(parseTextureMcmeta(sourceMeta)) === jsonKey(value)) return sourceMeta;
    return JSON.stringify(value, null, 2) + '\n';
  }

  async function saveEditor(t, next){
    const binding = t.payload.modWorkspace;
    const session = sessionFor(binding.workspaceId);
    if(session.busy || session.loading) throw new Error('工程正在处理，请等这次操作结束再保存草稿。');
    const record = {workspaceId:binding.workspaceId, path:binding.path, textureId:binding.textureId,
      base:binding.base, sourceMeta:binding.sourceMeta, mcmeta:metaText(next.mcmeta, binding.sourceMeta),
      card:{...next, name:t.payload.name}, pending:true, revision:uidWs()};
    await persistDraft(session, record);
    t.payload = {...record.card, modWorkspace:binding};
    session.notice = '草稿已保存，未修改模组文件。';
    if(session.selectedPath === binding.path) select(session, binding.path);
    else paint(session);
  }

  function importDraft(session, path){
    if(!session.entries.has(path) || session.busy || session.loading) return;
    PWImport.openLibraryPicker({title:'为工程纹理选择创作草稿', onPick:asset => run(session, async () => {
      const existing = editorFor(session, path);
      if(existing) throw new Error('请先保存并关闭这张纹理的画布，再更换草稿。');
      const current = await draftFor(session, path);
      if(current && !await new Promise(resolve => {
        const modal = document.createElement('dialog');
        modal.className = 'mod-workspace-replace';
        modal.setAttribute('aria-label', '替换模组草稿');
        modal.innerHTML = '<form method="dialog" class="dlg"><h4>替换模组草稿？</h4><div class="bd">只替换此纹理在像素工坊里的草稿，不会修改创作原稿或模组文件。</div><div class="ft"><button class="btn" value="cancel" autofocus>取消</button><button class="btn pri" value="replace">替换草稿</button></div></form>';
        modal.addEventListener('close', () => { resolve(modal.returnValue === 'replace'); modal.remove(); }, {once:true});
        document.body.appendChild(modal); modal.showModal();
      })) return;
      const source = await ModWorkspaceFS.read(session.root, path);
      const from = PWImport.libraryAssetTexture(asset);
      if(asset.kind === 'texture' && !from.full && asset.url === from.thumb && !from.ref?.localURL){
        throw new Error('所选卡片只有缩略图，不能用它替换工程原图。请选择有原图的作品。');
      }
      const result = await fetch(from.full || asset.url);
      if(!result.ok) throw new Error('无法读取所选创作纹理。');
      const blob = await result.blob();
      if(blob.type !== 'image/png') throw new Error('请选择 PNG 纹理。');
      const full = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      const sourceMeta = parseTextureMcmeta(source.mcmeta);
      if(source.mcmeta !== null && !sourceMeta) throw new Error('请先修正磁盘上的 .png.mcmeta，再关联草稿。');
      const textureId = session.entries.get(path).id;
      const fromMeta = cardTextureMcmeta(from);
      const meta = {...sourceMeta, ...fromMeta};
      if(sourceMeta?.animation && !fromMeta?.animation){
        throw new Error('目标是动画纹理。请选择带动画参数的原稿，或在目标画布里直接编辑帧。');
      }
      const card = await textureCard(full, Object.keys(meta).length ? meta : null, textureId.split('/').pop().split(':').pop());
      if(asset.kind === 'texture' && from.animDoc) card.animDoc = from.animDoc;
      const base = current?.base || source.fingerprint;
      const rawMeta = current ? current.sourceMeta : source.mcmeta;
      await persistDraft(session, {workspaceId:session.workspace.id, path, textureId, base,
        sourceMeta:rawMeta, mcmeta:metaText(card.mcmeta, rawMeta), card, pending:true, revision:uidWs()});
      session.notice = '已关联一份草稿副本，创作原稿和模组文件未变。';
      await select(session, path);
    })}).catch(error => fail(session, error));
  }

  async function discardDraft(session, path){
    if(editorFor(session, path)) throw new Error('请先关闭这张纹理的画布。');
    const record = await draftFor(session, path);
    if(!record) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'mod-workspace-replace';
    dialog.setAttribute('aria-label', '放弃本地草稿');
    dialog.innerHTML = '<form method="dialog" class="dlg"><h4>放弃这张纹理的本地草稿？</h4><div class="bd">只移除像素工坊的图层草稿。磁盘原图、.png.mcmeta 和创作原稿不会被改动。</div><div class="ft"><button class="btn" value="cancel" autofocus>取消</button><button class="btn pri" value="discard">放弃草稿</button></div></form>';
    const confirmed = await new Promise(resolve => {
      dialog.addEventListener('close', () => { resolve(dialog.returnValue === 'discard'); dialog.remove(); }, {once:true});
      document.body.appendChild(dialog); dialog.showModal();
    });
    if(!confirmed) return;
    const db = await openDB();
    const key = [session.workspace.id, path];
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['drafts', 'marks'], 'readwrite');
      const drafts = tx.objectStore('drafts');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('草稿已经变化，没有放弃任何内容。'));
      const current = drafts.get(key);
      current.onsuccess = () => {
        if(current.result?.revision !== record.revision){ tx.abort(); return; }
        drafts.delete(key); tx.objectStore('marks').delete(key);
      };
    });
    session.marks.delete(path);
    session.checks.delete(path);
    removePending(session, path);
    if(!session.entries.has(path)){
      session.selectedPath = session.entries.keys().next().value || null;
      session.detail = null;
    }
    session.notice = '已放弃本地草稿，模组文件未修改。';
    if(session.selectedPath) await select(session, session.selectedPath);
  }

  function planFor(session, record, source, rebase = false){
    const files = [{path:record.path, op:record.card.full === pngPrefix + source.png ? 'unchanged' : 'update'}];
    if(record.mcmeta !== null || source.mcmeta !== null) files.push({path:record.path + '.mcmeta',
      op:source.mcmeta === record.mcmeta ? 'unchanged' : source.mcmeta === null ? 'create' : 'update',
      before:source.mcmeta, after:record.mcmeta});
    return {textureId:record.textureId, rootPath:session.root.path, path:record.path,
      original:pngPrefix + source.png, draft:record.card.full, files, rebase};
  }

  async function apply(session, path){
    if(session.root?.adapter !== 'native' || session.root.readOnly) throw new Error('这个资源目录是只读的，不能应用到模组。');
    if(session.needsReconnect) throw new Error('请先重新连接这个资源目录。');
    const t = editorFor(session, path);
    if(t?._dirty || t?._modSaving) throw new Error('请先在画布里保存草稿，再应用到模组。');
    const record = await draftFor(session, path);
    if(!record?.pending) throw new Error('这张纹理没有待应用的草稿。');
    let source;
    try{ source = await ModWorkspaceFS.read(session.root, path); }
    catch(error){ if(error.code === 'missing') await select(session, path); throw error; }
    if(source.fingerprint !== record.base){
      await select(session, path);
      throw new Error('磁盘上的 PNG 或 .png.mcmeta 已变化。请先比较现状，未覆盖任何文件。');
    }
    if(source.mcmeta !== null && record.mcmeta === null) throw new Error('草稿不能删除已有的 .png.mcmeta。');
    if(!await ModWorkspaceUI.confirm(planFor(session, record, source))) return false;
    const latest = await draftFor(session, path);
    if(latest?.revision !== record.revision || t?._dirty || t?._modSaving){
      throw new Error('确认期间草稿有变化，请重新预检。');
    }
    let result;
    try{
      result = await ModWorkspaceFS.apply(session.root, path, {expected:record.base,
        png:record.card.full.slice(pngPrefix.length), mcmeta:record.mcmeta});
    }catch(error){ await select(session, path); throw error; }
    session.previewVersion++;
    if(record.mcmeta !== null){
      const entry = session.entries.get(path);
      if(entry) session.entries.set(path, {...entry, mcmeta:path + '.mcmeta'});
    }
    const applied = {...record, pending:false, base:result.fingerprint, sourceMeta:record.mcmeta, appliedAt:Date.now()};
    if(t?.payload?.modWorkspace){
      t.payload.modWorkspace.base = applied.base;
      t.payload.modWorkspace.sourceMeta = applied.sourceMeta;
    }
    try{ await persistDraft(session, applied); }
    catch(error){
      await select(session, path);
      throw new Error('模组文件已确认写入，但未能更新本地草稿状态：' + message(error));
    }
    session.notice = result.changed ? '已应用到模组，图层草稿已保留。' : '与磁盘一致，未重写文件。';
    toast(session.notice);
    await select(session, path);
    return true;
  }

  async function rebase(session, path){
    if(session.root?.readOnly || session.root?.adapter !== 'native') return;
    const t = editorFor(session, path);
    if(t?._dirty || t?._modSaving) throw new Error('请先保存画布，再确认新的磁盘基线。');
    const record = await draftFor(session, path);
    if(!record) return;
    const source = await ModWorkspaceFS.read(session.root, path);
    if(source.fingerprint === record.base){ await select(session, path); return; }
    if(source.mcmeta !== null && record.mcmeta === null){
      throw new Error('磁盘新增了 .png.mcmeta，而草稿不含元数据。请备份草稿，重新从磁盘打开后再手动合并。');
    }
    if(!await ModWorkspaceUI.confirm(planFor(session, record, source, true))) return;
    if((await draftFor(session, path))?.revision !== record.revision) throw new Error('草稿已变化，请重新比较。');
    const rebased = {...record, base:source.fingerprint, sourceMeta:source.mcmeta, pending:true, revision:uidWs()};
    await persistDraft(session, rebased);
    noteCheck(session, path, 'clean');
    if(t?.payload?.modWorkspace){
      t.payload.modWorkspace.base = rebased.base;
      t.payload.modWorkspace.sourceMeta = rebased.sourceMeta;
    }
    session.notice = '已保留草稿并采用新的磁盘基线。还没有写入模组。';
    await select(session, path);
  }

  function editorWritable(t){
    const root = sessionFor(t.payload.modWorkspace.workspaceId).root;
    return root?.adapter === 'native' && !root.readOnly;
  }

  function applyEditor(t){
    const binding = t.payload.modWorkspace;
    const session = sessionFor(binding.workspaceId);
    if(t._dirty || t._modSaving){ toast('请先保存草稿，再应用到模组。'); return; }
    return run(session, () => apply(session, binding.path));
  }

  function syncStatus(t){
    if(t?.kind === 'mod-workspace') paint(sessionFor(t.payload));
    else if(t?.payload?.modWorkspace){
      const session = sessionFor(t.payload.modWorkspace.workspaceId);
      $('#sbPath').textContent = (session.workspace?.name || '模组工作区') + ' / ' + t.title;
      $('#sbSel').textContent = t.payload.modWorkspace.textureId;
      $('#sbCount').textContent = '1 张纹理';
    }
  }

  async function importStagedAsset({ pngDataUrl, mcmetaText = null, resourceLocation = null, title = '' }){
    if(!pngDataUrl || !String(pngDataUrl).startsWith('data:image/png')) throw new Error('暂存交付缺少有效 PNG 图像。');
    const targetPath = resourceLocation && resourceLocation.includes(':')
      ? 'assets/' + resourceLocation.split(':')[0] + '/textures/' + resourceLocation.split(':')[1] + '.png'
      : null;
    const activeSessions = [...sessions.values()].filter(s => s.root && s.entries && s.entries.size);
    if(!activeSessions.length){
      throw new Error('请先在左侧栏打开并关联目标模组工作区，再导入暂存收据进行预检。');
    }
    let chosenSession = null;
    let chosenPath = null;
    if(targetPath){
      for(const s of activeSessions){
        if(s.entries.has(targetPath)){ chosenSession = s; chosenPath = targetPath; break; }
      }
    }
    if(!chosenSession){
      chosenSession = activeSessions[0];
      chosenPath = chosenSession.selectedPath || chosenSession.entries.keys().next().value;
    }
    if(!chosenPath || !chosenSession.entries.has(chosenPath)){
      throw new Error('当前模组工作区未找到可匹配的现有纹理；若是新增文件，请直接从暂存区手动复制到模组目录。');
    }
    await run(chosenSession, async () => {
      if(editorFor(chosenSession, chosenPath)) throw new Error('请先保存并关闭该纹理的画布，再导入暂存收据。');
      const source = await ModWorkspaceFS.read(chosenSession.root, chosenPath);
      const current = await draftFor(chosenSession, chosenPath);
      const parsedMeta = mcmetaText ? parseTextureMcmeta(mcmetaText) : null;
      const textureId = chosenSession.entries.get(chosenPath).id;
      const card = await textureCard(pngDataUrl, parsedMeta, title || textureId.split('/').pop().split(':').pop());
      const base = current?.base || source.fingerprint;
      const rawMeta = current ? current.sourceMeta : source.mcmeta;
      await persistDraft(chosenSession, {
        workspaceId: chosenSession.workspace.id,
        path: chosenPath,
        textureId,
        base,
        sourceMeta: rawMeta,
        mcmeta: metaText(card.mcmeta, rawMeta),
        card,
        pending: true,
        revision: uidWs()
      });
      chosenSession.notice = '已从协作暂存收据载入草稿，尚未写入磁盘；请核对差异后点「应用到模组」。';
      show(chosenSession.workspace.id);
      await select(chosenSession, chosenPath);
    });
    return { workspaceId: chosenSession.workspace.id, path: chosenPath };
  }

  const API = {init, mount, unmount, renderRail, show, view, syncStatus, saveEditor, editorWritable, applyEditor,
    mountHome, resumeLast, openAt, homeSnapshot, importStagedAsset};
  try{
    Object.defineProperty(API, '_stateForTests', {value:{
      normalizeUiStore, readUiStore, flushUiStore, patchUiEntry, uiWorkspace,
      syncPendingFromMarks, markDraftPending, noteCheck, removePending, rememberOpened,
      homeSnapshot, openTexture, sessionFor, pick, select, getMode:() => mode,
      setWorkspaces(rows){ workspaces.clear(); rows.forEach(ws => workspaces.set(ws.id, ws)); },
      setRootsLoaded(value){ rootsLoaded = !!value; },
      homes:() => workspaces
    }, enumerable:false, configurable:true});
  }catch(_){}
  return API;
})();

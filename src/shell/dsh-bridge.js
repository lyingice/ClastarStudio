/* ============================================================
   DSH / MCP 资产索引与引用桥接
   ------------------------------------------------------------
   目标：让工作区定稿的纹理、方块材质、动画、装备、模型导出为
   确定性结构化索引 (index.json) 与实体文件，避免 AI 幻觉路径或
   重新捏造贴图。
   ============================================================ */
const PWBridge = (() => {
  const LS_NS = 'pw_dsh_namespace';
  const LS_LAST = 'pw_dsh_last_sync';
  const BRIDGE_SCHEMA = 'clastar.dsh.asset-index/v1';

  /* MCP 通过本机回环队列和页面通信。旧只读动作可以自动连接；
     当前纹理与配色候选使用单独的手动配对，不接受旧通道的调用。 */
  const LS_QUEUE_PORT = 'pw_dsh_queue_port';
  const LS_QUEUE_AUTO = 'pw_dsh_queue_auto';
  const QUEUE_PORTS = [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774];
  const QUEUE_PROTOCOL = 'clastar.dsh.action/v1';
  const QUEUE_POLL_WAIT = 1500;
  const QUEUE_OPS = ['probe', 'render_block', 'get_layers'];
  const TEXTURE_OPS = new Set(['get_texture_context', 'preview_texture_variants']);
  let textureConnection = null;
  let textureError = '';
  const channel = {
    running: false,
    endpoint: '',
    port: 0,
    serverInfo: null,
    polling: false,
    lastPollAt: 0,
    lastReplyAt: 0,
    handled: 0,
    failed: 0,
    lastError: '',
    startedAt: 0
  };

  function getNamespace(){
    try{
      const saved = localStorage.getItem(LS_NS);
      if(saved && saved.trim()) return slugify(saved, 'pixel_workshop');
    }catch(_){}
    const ws = typeof currentWS === 'function' ? currentWS() : null;
    return slugify(ws && ws.name, 'pixel_workshop');
  }
  function setNamespace(ns){
    const clean = slugify(ns, 'pixel_workshop');
    try{ localStorage.setItem(LS_NS, clean); }catch(_){}
    return clean;
  }
  function slugify(s, fallback){
    if(typeof PWArchive !== 'undefined' && PWArchive.slug){
      return PWArchive.slug(s, fallback);
    }
    const clean = String(s || '').trim().toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return clean || fallback || 'asset';
  }
  function dataUrlToBase64(url){
    const s = String(url || '');
    const idx = s.indexOf(',');
    return idx >= 0 ? s.slice(idx + 1) : '';
  }
  function base64ToBytes(b64){
    if(!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function stripNsPrefix(path){
    return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  }
  function dimsOf(c){
    if(c && c.ctex && c.ctex.w && c.ctex.h) return c.ctex.w + 'x' + c.ctex.h;
    if(c && c.anim && c.frames && c.frames.length){
      const w = c.anim.w || 16, h = c.anim.h || 16;
      return w + 'x' + h + ' (' + c.frames.length + 'f)';
    }
    if(c && c.composite) return '128x128 (composite)';
    if(c && c.w && c.h) return c.w + 'x' + c.h;
    return '';
  }
  function inferKind(card, cat){
    if(!card) return 'texture';
    if(card.armor) return 'armor';
    /* 机械动力扩展的卡片是方块族（多槽位 + 分支模型），统一按 block 建引用，
       否则会因卡片所在大类别名称不同而在 block / texture 之间漂移。 */
    if(card.create) return 'block';
    if(card.block || card.composite) return 'block';
    if(card.anim) return 'anim';
    const p = String(card.packPath || '');
    if(/\/textures\/block\//.test(p)) return 'block';
    if(/\/textures\/item\//.test(p)) return 'item';
    if(/\/textures\/entity\//.test(p) || card.profile === 'armor') return 'equip';
    const catName = String((cat && cat.name) || '');
    if(/方块|block/i.test(catName)) return 'block';
    if(/物品|武器|工具|道具|item/i.test(catName)) return 'item';
    if(/盔甲|护甲|实体|equip/i.test(catName)) return 'equip';
    return 'texture';
  }
  /* 机械动力卡片的结构化元数据：只保留索引需要的字段，不带 dataURL / 分支几何 */
  function createMetaOf(card){
    const cr = card && card.create;
    if(!cr) return null;
    const slots = Array.isArray(cr.slots) ? cr.slots : [];
    return {
      pluginId: cr.pluginId || null,
      blockId: cr.blockId || cr.family || null,
      family: cr.family || cr.blockId || null,
      zhName: cr.zhName || null,
      category: cr.category || null,
      textureCount: cr.textureCount || slots.length,
      stateCount: cr.stateCount || null,
      hasCT: !!cr.hasCT,
      hasAnimation: !!cr.hasAnimation,
      hasScroll: !!cr.hasScroll,
      states: Array.isArray(cr.states) ? cr.states.slice(0, 80) : [],
      models: Array.isArray(cr.models) ? cr.models.slice(0, 80) : [],
      blockstates: Array.isArray(cr.blockstates) ? cr.blockstates.slice(0, 8) : [],
      slots: slots.slice(0, 64).map(s => ({
        role: s.role || null,
        kind: s.kind || null,
        name: s.name || s.label || null,
        path: s.packPath || null,
        vanilla: !!s.vanilla,
        grid: s.grid || null,
        animated: !!s.mcmeta
      }))
    };
  }
  async function dimensionsOf(card){
    const d = dimsOf(card);
    if(d) return d;
    if(card && card.create && Array.isArray(card.create.slots)){
      const slot = card.create.slots.find(s => s && s.data);
      if(slot){
        try{ const m = await measureImage(slot.data); if(m && m.w) return m.w + 'x' + m.h; }catch(_){}
      }
    }
    return '';
  }
  /* 机械动力卡片的稳定英文 slug：
     新卡有 family / blockId；旧卡从 blockstates 路径或首个纹理路径反推，
     避免中文卡名统一退化成 block / block_2。 */
  function createFamilyOf(card){
    const cr = card && card.create;
    if(!cr) return '';
    if(cr.family) return String(cr.family);
    if(cr.blockId) return String(cr.blockId);
    const bs = Array.isArray(cr.blockstates) ? String(cr.blockstates[0] || '') : '';
    const bm = /(?:^|\/)blockstates\/([^/]+)\.json$/i.exec(bs);
    if(bm) return bm[1];
    const slots = Array.isArray(cr.slots) ? cr.slots : [];
    for(const slot of slots){
      const p = String(slot && slot.packPath || '');
      const pm = /\/textures\/block\/([^/]+)\.png$/i.exec(p);
      if(pm) return pm[1].replace(/(?:_connected|_inner|_top|_window_single|_window|_single)$/i, '');
    }
    return '';
  }
  function slugBaseOf(card){
    if(card && card.create) return createFamilyOf(card) || card.name;
    return card && card.name;
  }
  function uniqueKey(used, key){
    if(!used.has(key)){ used.add(key); return key; }
    let n = 2;
    while(used.has(key + '_' + n)) n++;
    const out = key + '_' + n;
    used.add(out);
    return out;
  }

  function armorEntries(c, ns, slug){
    const textures = (c.armor && c.armor.textures) || {};
    const profile = (c.armor && c.armor.profile) || 'armor';
    const out = [];
    const add = (role, path) => {
      const url = textures[role];
      if(!url) return;
      out.push({
        role,
        path,
        encoding: 'base64',
        mime: 'image/png',
        data: dataUrlToBase64(url)
      });
    };
    if(profile === 'armor'){
      add('layer1', 'assets/' + ns + '/textures/models/armor/' + slug + '_layer_1.png');
      add('layer2', 'assets/' + ns + '/textures/models/armor/' + slug + '_layer_2.png');
      add('body', 'assets/' + ns + '/textures/entity/equipment/humanoid/' + slug + '.png');
    } else {
      add('body', 'assets/' + ns + '/textures/entity/' + profile + '/' + slug + '.png');
    }
    return out;
  }

  async function extractCardFiles(c, cat, ns, slug){
    const files = [];
    const kind = inferKind(c, cat);

    if(c.armor){
      return { kind, files: armorEntries(c, ns, slug), blockFaces: null, mcmeta: null };
    }
    if(c.composite){
      const sources = (c.composite && Array.isArray(c.composite.sources)) ? c.composite.sources : [];
      sources.forEach((url, i) => {
        if(!url) return;
        files.push({
          role: 'source_' + (i + 1),
          path: 'assets/' + ns + '/textures/block/' + slug + '_' + (i + 1) + '.png',
          encoding: 'base64',
          mime: 'image/png',
          data: dataUrlToBase64(url)
        });
      });
      if(typeof PWPack !== 'undefined' && PWPack.compositeCanvas){
        try{
          const cv = await PWPack.compositeCanvas(c);
          files.push({
            role: 'composite',
            path: 'assets/' + ns + '/textures/block/' + slug + '_composite.png',
            encoding: 'base64',
            mime: 'image/png',
            data: dataUrlToBase64(cv.toDataURL('image/png'))
          });
        }catch(_){}
      }
      return { kind, files, blockFaces: null, mcmeta: null };
    }
    if(c.create && Array.isArray(c.create.slots)){
      c.create.slots.forEach(slot => {
        if(!slot || !slot.data || !slot.packPath) return;
        const p = stripNsPrefix(slot.packPath);
        files.push({
          role: slot.role || 'slot',
          path: p,
          encoding: 'base64',
          mime: 'image/png',
          data: dataUrlToBase64(slot.data)
        });
        if(slot.mcmeta && typeof slot.mcmeta === 'object'){
          files.push({
            role: 'mcmeta',
            path: p + '.mcmeta',
            encoding: 'utf8',
            mime: 'application/json',
            data: JSON.stringify(slot.mcmeta, null, 2)
          });
        }
      });
      /* Create 是每个槽位各自带 mcmeta，资产级 mcmeta 没有单一含义；
         具体槽位的 animated / .mcmeta 路径见 create.slots 与 paths。 */
      return { kind, files, blockFaces: null, mcmeta: null };
    }
    if(c.block){
      const textures = (c.block && c.block.textures) || {};
      const keys = Object.keys(textures).filter(k => textures[k] && k !== 'particle');
      const blockFaces = {};
      if(keys.length === 1 && (keys[0] === 'all' || keys[0] === 'texture')){
        const p = 'assets/' + ns + '/textures/block/' + slug + '.png';
        blockFaces.all = p;
        files.push({
          role: 'all',
          path: p,
          encoding: 'base64',
          mime: 'image/png',
          data: dataUrlToBase64(textures[keys[0]])
        });
      } else {
        keys.forEach(k => {
          const face = slugify(k, 'face');
          const p = 'assets/' + ns + '/textures/block/' + slug + '_' + face + '.png';
          blockFaces[k] = p;
          files.push({
            role: k,
            path: p,
            encoding: 'base64',
            mime: 'image/png',
            data: dataUrlToBase64(textures[k])
          });
        });
      }
      return { kind: 'block', files, blockFaces, mcmeta: null };
    }

    const img = typeof cardImage === 'function' ? cardImage(c) : (c.img || c.thumb || null);
    if(!img) return { kind, files, blockFaces: null, mcmeta: null };
    const subDir = kind === 'block' ? 'block' : kind === 'equip' ? 'entity' : 'item';
    const path = c.packPath
      ? stripNsPrefix(c.packPath)
      : 'assets/' + ns + '/textures/' + subDir + '/' + slug + '.png';
    files.push({
      role: 'primary',
      path,
      encoding: 'base64',
      mime: 'image/png',
      data: dataUrlToBase64(img)
    });
    let mcmeta = null;
    if(c.anim || c.mcmeta){
      mcmeta = (c.mcmeta && typeof c.mcmeta === 'object') ? c.mcmeta : { animation: { frametime: 1 } };
      files.push({
        role: 'mcmeta',
        path: path + '.mcmeta',
        encoding: 'utf8',
        mime: 'application/json',
        data: JSON.stringify(mcmeta, null, 2)
      });
    }
    return { kind, files, blockFaces: null, mcmeta };
  }

  function walkCards(wsList){
    const out = [];
    wsList.forEach(ws => {
      if(!ws || !Array.isArray(ws.cats)) return;
      ws.cats.forEach(cat => {
        (cat.cards || []).forEach(c => {
          if(c.type === 'folder'){
            (c.cards || []).forEach(sub => {
              if(sub && sub.type !== 'folder') out.push({ ws, cat, folder: c, card: sub });
            });
          } else {
            out.push({ ws, cat, folder: null, card: c });
          }
        });
      });
    });
    return out;
  }

  async function collectModels(ns, includeFiles){
    const models = [];
    const modelFiles = [];
    if(typeof PWModels === 'undefined' || !PWModels.ensureLoaded) return { models, modelFiles };
    await PWModels.ensureLoaded();
    const sets = PWModels._getSets ? PWModels._getSets() : [];
    const usedSetSlugs = new Set();
    for(const set of sets){
      if(!set) continue;
      const setSlug = uniqueKey(usedSetSlugs, slugify(set.name, 'model_set'));
      const setRef = 'clastar:model:' + ns + ':' + setSlug;
      const parts = [];
      const usedPartSlugs = new Set();
      for(const part of (set.parts || [])){
        if(!part) continue;
        const pSlug = uniqueKey(usedPartSlugs, slugify(part.name, 'part'));
        const partPath = 'models/' + setSlug + '/' + pSlug + '.bbmodel';
        const partRef = setRef + '/' + pSlug;
        const raw = part.raw || (part.model ? JSON.stringify(part.model, null, 2) : '');
        const entry = {
          id: part.id,
          ref: partRef,
          name: part.name || pSlug,
          role: part.role || 'static',
          format: part.format || set.format || 'free',
          cubes: part.cubes || 0,
          bones: part.bones || 0,
          path: partPath
        };
        parts.push(entry);
        if(includeFiles && raw){
          modelFiles.push({ path: partPath, encoding: 'utf8', mime: 'application/json', data: raw, ref: partRef });
        }
      }
      models.push({
        id: set.id,
        ref: setRef,
        name: set.name || setSlug,
        format: set.format || 'free',
        updatedAt: set.updatedAt || null,
        parts
      });
    }
    return { models, modelFiles };
  }

  async function buildSnapshot(opts){
    opts = opts || {};
    const ns = opts.namespace ? slugify(opts.namespace, 'pixel_workshop') : getNamespace();
    const scope = opts.scope === 'current' ? 'current' : 'all';
    const includeFiles = opts.includeFiles !== false;
    const activeWs = typeof currentWS === 'function' ? currentWS() : null;
    let wsList = [];
    if(scope === 'current'){
      if(activeWs) wsList = [activeWs];
    } else if(typeof projectWorkspaces === 'function'){
      wsList = projectWorkspaces();
    } else if(typeof WS !== 'undefined' && Array.isArray(WS)){
      wsList = WS;
    }

    const items = walkCards(wsList);
    const usedRefs = new Set();
    const assets = [];
    const files = [];

    for(const item of items){
      const c = item.card;
      const kind = inferKind(c, item.cat);
      const baseSlug = slugify(slugBaseOf(c), kind);
      const refSlug = uniqueKey(usedRefs, kind + '\0' + baseSlug).split('\0')[1];
      const ref = 'clastar:' + kind + ':' + ns + ':' + refSlug;
      const extracted = await extractCardFiles(c, item.cat, ns, refSlug);
      /* 机械动力四个罐共用 Create 的同一组 packPath，直接按 packPath 落盘会互相覆盖。
         除兼容用的共享路径外，再给 Create 卡片写一份 cards/<refSlug>/ 独立副本；
         paths 仍保留原始目标路径，stagingPaths 指向独立副本（顺序一一对应）。 */
      const stagingDir = (includeFiles && c.create) ? ('cards/' + refSlug) : '';
      const stagingRefs = [];
      const fileRefs = extracted.files.map(f => {
        if(includeFiles && f.data){
          files.push({ path: f.path, encoding: f.encoding, mime: f.mime, data: f.data, ref });
          if(stagingDir){
            const staged = stagingDir + '/' + f.path;
            files.push({ path: staged, encoding: f.encoding, mime: f.mime, data: f.data, ref });
            stagingRefs.push(staged);
          }
        }
        return f.path;
      });
      /* 侧栏缩略图优先使用卡片自己的 3D / 自适应缩略图，而不是第一张槽位贴图 */
      let thumbnail = null;
      if(includeFiles && c.thumb && /^data:image\//i.test(c.thumb)){
        thumbnail = 'thumbnails/' + refSlug + '.png';
        files.push({ path: thumbnail, encoding: 'base64', mime: 'image/png', data: dataUrlToBase64(c.thumb), ref });
      }
      assets.push({
        id: c.id,
        ref,
        slug: refSlug,
        kind: extracted.kind || kind,
        source: c.create ? 'create' : (c.block ? 'block' : c.composite ? 'composite' : c.armor ? 'armor' : null),
        name: c.name || refSlug,
        badge: c.badge || '',
        dimensions: await dimensionsOf(c),
        workspaceId: item.ws.id,
        workspace: item.ws.name,
        category: item.cat.name,
        folder: item.folder ? item.folder.name : null,
        blockFaces: extracted.blockFaces,
        mcmeta: extracted.mcmeta,
        create: createMetaOf(c),
        thumbnail,
        stagingDir: stagingDir || undefined,
        stagingPaths: stagingRefs.length ? stagingRefs : undefined,
        paths: fileRefs
      });
    }

    const { models, modelFiles } = await collectModels(ns, includeFiles);
    modelFiles.forEach(f => files.push(f));

    const index = {
      schema: BRIDGE_SCHEMA,
      appVersion: typeof APP_VERSION !== 'undefined' ? APP_VERSION : '1.1.5',
      generatedAt: new Date().toISOString(),
      namespace: ns,
      activeWorkspaceId: activeWs ? activeWs.id : null,
      activeWorkspaceName: activeWs ? activeWs.name : null,
      counts: { assets: assets.length, models: models.length, files: files.length },
      assets,
      models
    };
    return { index, files };
  }

  async function buildCardEntry(cardId, ns){
    const hit = typeof findCardAnywhere === 'function' ? findCardAnywhere(cardId) : null;
    if(!hit || !hit.card || hit.card.type === 'folder') return null;
    const c = hit.card;
    const cleanNs = slugify(ns || getNamespace(), 'pixel_workshop');
    const kind = inferKind(c, hit.cat);
    const slug = slugify(slugBaseOf(c), kind);
    const ref = 'clastar:' + kind + ':' + cleanNs + ':' + slug;
    const extracted = await extractCardFiles(c, hit.cat, cleanNs, slug);
    return {
      id: c.id,
      ref,
      kind: extracted.kind || kind,
      source: c.create ? 'create' : (c.block ? 'block' : c.composite ? 'composite' : c.armor ? 'armor' : null),
      name: c.name || slug,
      dimensions: await dimensionsOf(c),
      create: createMetaOf(c),
      workspace: hit.ws ? hit.ws.name : '',
      category: hit.cat ? hit.cat.name : '',
      folder: hit.folder ? hit.folder.name : null,
      blockFaces: extracted.blockFaces,
      mcmeta: extracted.mcmeta,
      paths: extracted.files.map(f => f.path)
    };
  }

  async function copyText(text){
    if(navigator.clipboard && navigator.clipboard.writeText){
      try{ await navigator.clipboard.writeText(text); return true; }catch(_){}
    }
    try{
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    }catch(_){ return false; }
  }

  function formatPromptSnippet(entry){
    const lines = [
      '[' + entry.ref + '] ' + entry.name + (entry.dimensions ? ' (' + entry.dimensions + ')' : ''),
      '```json',
      JSON.stringify({
        ref: entry.ref,
        kind: entry.kind,
        name: entry.name,
        dimensions: entry.dimensions || undefined,
        paths: entry.paths,
        blockFaces: entry.blockFaces || undefined,
        mcmeta: entry.mcmeta || undefined
      }, null, 2),
      '```'
    ];
    return lines.join('\n');
  }

  async function copyRef(cardId){
    const entry = await buildCardEntry(cardId);
    if(!entry){ toast('无法生成资产引用'); return null; }
    const text = formatPromptSnippet(entry);
    const ok = await copyText(text);
    if(ok){
      toast('已复制 DSH 引用：' + entry.ref);
    } else {
      openTextPreview('复制 DSH 引用', text);
    }
    return entry;
  }

  async function probeLocalBridge(){
    try{
      const resp = await fetch('/api/dsh/health', { cache: 'no-store' });
      if(!resp.ok) return { ok: false };
      return await resp.json();
    }catch(_){ return { ok: false }; }
  }

  async function exportBridgeZip(snapshot){
    if(typeof PWArchive === 'undefined' || !PWArchive.create){
      throw new Error('缺少压缩打包模块 PWArchive');
    }
    const zipEntries = [
      { name: 'index.json', data: JSON.stringify(snapshot.index, null, 2) }
    ];
    snapshot.files.forEach(f => {
      const bytes = f.encoding === 'base64' ? base64ToBytes(f.data) : String(f.data || '');
      zipEntries.push({ name: 'files/' + stripNsPrefix(f.path), data: bytes });
    });
    const blob = PWArchive.create(zipEntries);
    PWArchive.download(blob, 'clastar-dsh-assets-' + snapshot.index.namespace + '.zip');
    return { ok: true, mode: 'zip', count: snapshot.index.counts.assets, modelsCount: snapshot.index.counts.models };
  }

  async function syncToLocal(opts){
    opts = opts || {};
    const snapshot = await buildSnapshot(opts);
    const payload = {
      index: snapshot.index,
      files: snapshot.files,
      prune: opts.prune !== false
    };
    try{
      const resp = await fetch('/api/dsh/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if(resp.ok){
        const res = await resp.json();
        try{
          localStorage.setItem(LS_LAST, JSON.stringify({
            at: snapshot.index.generatedAt,
            dir: res.dir || '',
            assets: snapshot.index.counts.assets,
            models: snapshot.index.counts.models
          }));
        }catch(_){}
        if(!opts.silent){
          toast('已同步 ' + snapshot.index.counts.assets + ' 个资产、' + snapshot.index.counts.models + ' 个模型到 DSH 索引');
        }
        return Object.assign({ ok: true, mode: 'local', index: snapshot.index }, res);
      }
      if(resp.status !== 404 && resp.status !== 405 && resp.status !== 501){
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + resp.status));
      }
    }catch(e){
      if(opts.noFallback) throw e;
    }

    if(opts.fallbackZip === false){
      return { ok: false, mode: 'static', index: snapshot.index };
    }
    const zipRes = await exportBridgeZip(snapshot);
    if(!opts.silent) toast('当前为纯静态页面，已导出 DSH 资产索引 ZIP');
    return Object.assign(zipRes, { index: snapshot.index });
  }

  function mcpConfigSnippet(options = {}){
    const env = {
      CLASTAR_DSH_BRIDGE_DIR: '~/.clastar-studio/dsh-bridge',
      CLASTAR_DSH_QUEUE_PORT: String(options.port || 8765)
    };
    if(options.key){
      env.CLASTAR_MCP_PAIRING_KEY = options.key;
      env.CLASTAR_DSH_QUEUE_PORTS = '1';
    }
    return JSON.stringify({
      mcpServers: {
        'clastar-studio-assets': {
          command: 'python',
          args: ['tools/clastar_mcp.py'],
          env
        }
      }
    }, null, 2);
  }

  /* ============================================================
     MCP 动作通道
     ============================================================ */
  function sleep(ms){ return new Promise(r => setTimeout(r, Math.max(0, ms | 0))); }

  function mkErr(code, message){
    const err = new Error(message || code);
    err.code = code || 'E_FAILED';
    return err;
  }

  function clampInt(value, low, high, fallback){
    const n = parseInt(value, 10);
    if(!isFinite(n)) return fallback;
    return Math.max(low, Math.min(high, n));
  }

  function queueBaseFor(port){ return 'http://127.0.0.1:' + port; }

  function savedQueuePort(){
    try{
      const port = parseInt(localStorage.getItem(LS_QUEUE_PORT) || '', 10);
      return (port > 0 && port < 65536) ? port : 0;
    }catch(_){ return 0; }
  }

  async function fetchJson(url, opts, timeoutMs){
    const useAbort = typeof AbortController === 'function';
    const ctrl = useAbort ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => { try{ ctrl.abort(); }catch(_){} }, Math.max(200, timeoutMs | 0)) : null;
    try{
      const init = Object.assign({ cache: 'no-store', credentials: 'omit', mode: 'cors' }, opts || {});
      if(ctrl) init.signal = ctrl.signal;
      const resp = await fetch(url, init);
      const text = await resp.text();
      let data = null;
      try{ data = text ? JSON.parse(text) : null; }catch(_){ data = null; }
      if(!resp.ok) throw mkErr('E_HTTP_' + resp.status, (data && (data.error || data.message)) || ('HTTP ' + resp.status));
      return data;
    }finally{
      if(timer) clearTimeout(timer);
    }
  }

  const PAIR_KEY = /^[A-Za-z0-9_-]{32,128}$/;
  function randomHex(bytes){
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), n => n.toString(16).padStart(2, '0')).join('');
  }
  function pairingPort(value){
    const text = String(value || '').trim();
    const port = Number(text);
    if(!/^\d{1,5}$/.test(text) || port < 1 || port > 65535) throw mkErr('E_PORT', '请输入实际 MCP 队列端口（1–65535）');
    return port;
  }

  function announceTextureState(){
    refreshTextureControls();
    document.dispatchEvent(new Event('pw-mcp-texture-channel-change'));
  }
  function disconnectTexture(reason = ''){
    const conn = textureConnection;
    textureConnection = null;
    textureError = reason;
    if(conn){
      conn.controller.abort();
      PWMcpTexturePreview.revoke();
      if(conn.ready && !reason){
        const release = {...conn, controller:new AbortController()};
        // 主动断开立即撤销本地快照，通知服务端释放窗口；失败时租约会自动到期。
        textureRequest(release, 'hello?release=1', null, 2500)
          .catch(() => {}).finally(() => { release.key = ''; });
      }
      conn.key = '';
    }
    announceTextureState();
  }
  async function textureRequest(conn, path, opts, timeoutMs){
    const ctrl = new AbortController();
    const signal = conn.controller.signal;
    if(signal.aborted) throw mkErr('E_DISCONNECTED', '纹理配对已断开');
    const abort = () => ctrl.abort();
    signal.addEventListener('abort', abort, {once:true});
    const timer = setTimeout(abort, timeoutMs);
    try{
      const res = await fetch(conn.base + '/api/dsh/queue/' + path, {
        ...opts, cache:'no-store', credentials:'omit', mode:'cors', redirect:'error', signal:ctrl.signal,
        headers:{...opts?.headers, 'X-Clastar-MCP-Key':conn.key, 'X-Clastar-MCP-Client':conn.client}
      });
      if(!res.ok){
        const detail = await res.json().catch(() => null);
        if(res.status === 409){
          if(detail?.code === 'E_JOB_EXPIRED') throw mkErr(detail.code, '纹理任务已超时');
          if(detail?.code === 'E_PAIR_LEASE_CONFLICT') throw mkErr(detail.code, '另一个像素工坊窗口正在使用纹理配对，先断开它，或稍后重试。');
          if(detail?.code === 'E_INSTANCE_MISMATCH') throw mkErr(detail.code, 'MCP 服务已重启，请重新配对。');
          throw mkErr('E_HTTP_409', '纹理配对已失效，请重新配对。');
        }
        const message = res.status === 401 || res.status === 403 ? '配对被拒绝：请检查密钥和页面来源。'
          : '本地 MCP 队列返回 HTTP ' + res.status;
        throw mkErr('E_HTTP_' + res.status, message);
      }
      return await res.json();
    }finally{
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }
  async function connectTexture(portValue, keyValue){
    if(textureConnection) return;
    const port = pairingPort(portValue);
    const key = String(keyValue || '').trim();
    if(!PAIR_KEY.test(key)) throw mkErr('E_KEY', '请输入 MCP 配置中的配对密钥（32–128 位字母、数字、短横线或下划线）');
    const conn = {port, base:queueBaseFor(port), key, client:randomHex(16), controller:new AbortController(), ready:false};
    textureConnection = conn;
    textureError = '';
    announceTextureState();
    try{
      // 先做无密钥能力检查；密钥只发给用户指定端口，不跟随重定向。
      const endpoint = conn.base + '/api/dsh/queue/hello';
      const info = await fetchJson(endpoint, {redirect:'error'}, 2500);
      if(textureConnection !== conn) return;
      if(!info?.ok || info.server !== 'clastar-dsh-queue' || info.protocol !== QUEUE_PROTOCOL ||
        info.texturePairing !== true || typeof info.instanceId !== 'string' || !/^[a-f0-9]{32}$/.test(info.instanceId)){
        throw mkErr('E_PAIRING', '该端口的 MCP 服务没有启用纹理配对');
      }
      const hello = await textureRequest(conn, 'hello', null, 3500);
      if(textureConnection !== conn) return;
      if(!hello?.ok || hello.server !== info.server || hello.protocol !== QUEUE_PROTOCOL ||
        hello.texturePairing !== true || hello.paired !== true || info.instanceId !== hello.instanceId){
        throw mkErr('E_PAIRING', '无法确认配对服务，或者 MCP 服务已重启。');
      }
      conn.instanceId = hello.instanceId;
      conn.ready = true;
      announceTextureState();
      pollTextureLoop(conn);
      toast('已配对外部 Agent · 可读取当前纹理并生成候选');
    }catch(err){
      if(textureConnection !== conn) return;
      disconnectTexture(err.code ? err.message : '连不上指定端口的本地 MCP 服务；请确认客户端已启动它。');
    }
  }

  async function pollTextureLoop(conn){
    try{
      while(textureConnection === conn){
        const payload = await textureRequest(conn, 'pending?scope=texture&wait=' + QUEUE_POLL_WAIT, null, QUEUE_POLL_WAIT + 4000);
        if(textureConnection !== conn) return;
        if(payload?.instanceId !== conn.instanceId){
          throw mkErr('E_INSTANCE', 'MCP 服务已重启，请重新配对。');
        }
        if(!payload.ok || payload.protocol !== QUEUE_PROTOCOL || payload.paired !== true || payload.scope !== 'texture' || !Array.isArray(payload.jobs)){
          throw mkErr('E_PAIRING', 'MCP 纹理通道响应无效，请重新配对。');
        }
        const jobs = payload.jobs;
        for(const job of jobs){
          if(textureConnection !== conn) return;
          if(!job?.id || !TEXTURE_OPS.has(job.op)) continue;
          const started = Date.now();
          let reply;
          try{
            const result = await (job.op === 'get_texture_context'
              ? PWMcpTexturePreview.context()
              : PWMcpTexturePreview.preview(job.args));
            reply = {ok:true, result};
          }catch(err){
            reply = {ok:false, code:err.code || 'E_TEXTURE', error:err.message || '纹理操作失败'};
          }
          if(textureConnection !== conn) return;
          try{
            await textureRequest(conn, 'reply', {
              method:'POST', headers:{'Content-Type':'application/json'},
              body:JSON.stringify({...reply, id:job.id, protocol:QUEUE_PROTOCOL, instanceId:conn.instanceId, durationMs:Date.now() - started})
            }, 8000);
          }catch(err){
            if(err.code !== 'E_JOB_EXPIRED') throw err;
          }
        }
        if(!jobs.length) await sleep(120);
      }
    }catch(err){
      if(textureConnection === conn) disconnectTexture(err.code ? err.message : '纹理通道连接中断，请重新配对。');
    }
  }

  async function discoverQueue(){
    const saved = savedQueuePort();
    const ports = QUEUE_PORTS.filter(p => p !== saved);
    if(saved) ports.unshift(saved);
    const probes = ports.map(port => fetchJson(queueBaseFor(port) + '/api/dsh/queue/hello', null, 900)
      .then(info => (info && info.ok && info.server === 'clastar-dsh-queue') ? { port: port, info: info } : null)
      .catch(() => null));
    const results = await Promise.all(probes);
    for(let i = 0; i < ports.length; i++){
      if(results[i]) return Object.assign({ base: queueBaseFor(ports[i]) }, results[i]);
    }
    return null;
  }

  function getChannelState(){
    return {
      running: channel.running,
      connected: !!(channel.running && channel.endpoint),
      endpoint: channel.endpoint,
      port: channel.port,
      protocol: QUEUE_PROTOCOL,
      ops: QUEUE_OPS.slice(),
      handled: channel.handled,
      failed: channel.failed,
      lastError: channel.lastError,
      lastPollAt: channel.lastPollAt || null,
      lastReplyAt: channel.lastReplyAt || null,
      startedAt: channel.startedAt || null,
      server: channel.serverInfo
    };
  }

  function channelBadgeText(){
    if(channel.running && channel.endpoint){
      return '已连接 · ' + channel.endpoint + ' · 已处理 ' + channel.handled +
        (channel.failed ? ' 个任务（失败 ' + channel.failed + '）' : ' 个任务');
    }
    if(channel.running) return '连接中…';
    return '未启用';
  }

  function refreshChannelBadge(){
    const el = document.getElementById('dshQueueState');
    if(!el) return;
    el.textContent = 'AI 只读动作通道：' + channelBadgeText();
    el.dataset.state = channel.running ? (channel.endpoint ? 'on' : 'wait') : 'off';
    el.style.color = (channel.running && channel.endpoint) ? 'var(--accent2, #6fc244)' : '';
    const btn = document.getElementById('dshQueueBtn');
    if(btn) btn.textContent = channel.running ? '断开' : '启用';
  }

  async function startActionChannel(opts){
    opts = opts || {};
    if(channel.running) return getChannelState();
    channel.running = true;
    channel.lastError = '';
    refreshChannelBadge();
    const found = await discoverQueue();
    if(!found){
      channel.running = false;
      channel.lastError = '未发现 MCP 动作队列：请先让 DSH 启动 tools/clastar_mcp.py（默认 127.0.0.1:8765）';
      refreshChannelBadge();
      return getChannelState();
    }
    channel.endpoint = found.base;
    channel.port = found.info.port || found.port;
    channel.serverInfo = found.info;
    channel.startedAt = Date.now();
    if(opts.remember !== false){
      try{
        localStorage.setItem(LS_QUEUE_PORT, String(channel.port));
        if(opts.auto !== false) localStorage.setItem(LS_QUEUE_AUTO, '1');
      }catch(_){}
    }
    if(!channel.polling) pollQueueLoop();
    refreshChannelBadge();
    if(!opts.silent) toast('AI 只读动作通道已连接：' + channel.endpoint);
    return getChannelState();
  }

  function stopActionChannel(opts){
    opts = opts || {};
    channel.running = false;
    channel.endpoint = '';
    channel.port = 0;
    channel.serverInfo = null;
    channel.lastError = '';
    try{ localStorage.removeItem(LS_QUEUE_AUTO); }catch(_){}
    refreshChannelBadge();
    if(!opts.silent) toast('AI 只读动作通道已断开');
    return getChannelState();
  }

  async function pollQueueLoop(){
    if(channel.polling) return;
    channel.polling = true;
    let failures = 0;
    try{
      while(channel.running){
        let payload = null;
        try{
          payload = await fetchJson(channel.endpoint + '/api/dsh/queue/pending?wait=' + QUEUE_POLL_WAIT, null, QUEUE_POLL_WAIT + 4000);
          failures = 0;
          channel.lastError = '';
          channel.lastPollAt = Date.now();
        }catch(err){
          failures++;
          channel.lastError = (err && err.message) || String(err);
          refreshChannelBadge();
          if(failures >= 2){
            const again = await discoverQueue();
            if(again){
              channel.endpoint = again.base;
              channel.port = again.info.port || again.port;
              channel.serverInfo = again.info;
              failures = 0;
            }
          }
          await sleep(Math.min(4000, 400 * failures));
          continue;
        }
        const jobs = (payload && payload.jobs) || [];
        for(const job of jobs){
          if(!channel.running) break;
          await runActionJob(job);
        }
        if(!jobs.length) await sleep(120);
      }
    }finally{
      channel.polling = false;
    }
  }

  async function runActionJob(job){
    const started = Date.now();
    let reply = null;
    try{
      if(!job || !job.id) throw mkErr('E_BAD_JOB', '收到的任务缺少 id');
      const result = await dispatchAction(job.op, job.args || {});
      reply = { id: job.id, ok: true, result: result, durationMs: Date.now() - started, protocol: QUEUE_PROTOCOL };
      channel.handled++;
    }catch(err){
      reply = {
        id: (job && job.id) || '',
        ok: false,
        error: (err && err.message) || String(err),
        code: (err && err.code) || 'E_FAILED',
        durationMs: Date.now() - started,
        protocol: QUEUE_PROTOCOL
      };
      channel.failed++;
      channel.lastError = reply.error;
    }
    channel.lastReplyAt = Date.now();
    try{
      await fetchJson(channel.endpoint + '/api/dsh/queue/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reply)
      }, 8000);
    }catch(err){
      channel.lastError = '回传失败：' + ((err && err.message) || err);
    }
    refreshChannelBadge();
    return reply;
  }

  async function dispatchAction(op, args){
    if(op === 'probe') return actionProbe(args);
    if(op === 'render_block') return actionRenderBlock(args);
    if(op === 'get_layers') return actionGetLayers(args);
    throw mkErr('E_UNKNOWN_OP', '未知动作：' + op);
  }

  /* ---------------- 只读动作 1：probe ---------------- */
  function allWorkspaces(){
    if(typeof projectWorkspaces === 'function') return projectWorkspaces();
    if(typeof WS !== 'undefined' && Array.isArray(WS)) return WS.filter(w => w && !w.assetLibrary);
    return [];
  }

  function countCards(ws){
    let n = 0;
    ((ws && ws.cats) || []).forEach(cat => {
      ((cat && cat.cards) || []).forEach(c => {
        if(!c) return;
        if(c.type === 'folder' && Array.isArray(c.cards)) n += c.cards.filter(x => x && x.type !== 'folder').length;
        else if(c.type !== 'folder') n += 1;
      });
    });
    return n;
  }

  function activeWsRef(){
    const ws = typeof currentWS === 'function' ? currentWS() : null;
    return ws ? { id: ws.id, name: ws.name } : null;
  }

  async function actionProbe(){
    let local = { ok: false };
    try{
      local = await Promise.race([
        probeLocalBridge(),
        sleep(1200).then(() => ({ ok: false, timeout: true }))
      ]);
    }catch(_){ local = { ok: false }; }
    const wsList = allWorkspaces();
    return {
      online: true,
      mode: (local && local.ok) ? 'local' : 'static',
      endpoint: channel.endpoint,
      queuePort: channel.port,
      protocol: QUEUE_PROTOCOL,
      appVersion: typeof APP_VERSION !== 'undefined' ? APP_VERSION : null,
      namespace: getNamespace(),
      bridgeDir: (local && (local.dir || local.bridgeDir)) || (channel.serverInfo && channel.serverInfo.bridgeDir) || null,
      localEndpoint: (local && local.ok) ? local : null,
      activeWorkspace: activeWsRef(),
      workspaces: wsList.map(ws => ({ id: ws.id, name: ws.name, cards: countCards(ws) })),
      counts: {
        workspaces: wsList.length,
        cards: wsList.reduce((n, ws) => n + countCards(ws), 0),
        models: (typeof PWModels !== 'undefined' && PWModels._getSets)
          ? ((PWModels._getSets() || []).length)
          : null
      },
      capabilities: QUEUE_OPS.slice(),
      ts: Date.now()
    };
  }

  /* ---------------- 只读动作 2：render_block ---------------- */
  /* ref 与 index.json 保持一致：同 kind + 同 slug 时用 _2/_3 去重 */
  let refMapCache = { at: 0, map: null };
  function refMap(){
    const now = Date.now();
    if(refMapCache.map && (now - refMapCache.at) < 1500) return refMapCache.map;
    const ns = getNamespace();
    const used = new Set();
    const map = {};
    walkCards(allWorkspaces()).forEach(it => {
      const c = it.card;
      if(!c) return;
      const kind = inferKind(c, it.cat);
      const baseSlug = slugify(slugBaseOf(c), kind);
      const slug = uniqueKey(used, kind + '\0' + baseSlug).split('\0')[1];
      map[c.id] = 'clastar:' + kind + ':' + ns + ':' + slug;
    });
    refMapCache = { at: now, map: map };
    return map;
  }

  /* 纯 slug（不套 fallback）：中文名得到空串，避免"任何中文名都等于同一个 slug" */
  function slugOf(text){
    return String(text == null ? '' : text).trim().toLowerCase()
      .replace(/['’]/g, '')
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
  }

  function cardRefOf(item){
    const c = (item && item.card) || {};
    const map = refMap();
    if(c.id && map[c.id]) return map[c.id];
    return 'clastar:' + inferKind(item && item.card, item && item.cat) + ':' + getNamespace() + ':' + slugify(slugBaseOf(c), 'block');
  }

  function findWorkshopCard(opts){
    opts = opts || {};
    const cardId = String(opts.cardId || '').trim();
    if(cardId){
      const hit = typeof findCardAnywhere === 'function' ? findCardAnywhere(cardId) : null;
      if(hit && hit.card && hit.card.type !== 'folder') return Object.assign({}, hit, { ref: cardRefOf(hit), kind: inferKind(hit.card, hit.cat) });
      throw mkErr('E_CARD_NOT_FOUND', '找不到卡片 id：' + cardId);
    }
    const rawName = String(opts.name || '').trim();
    if(!rawName) throw mkErr('E_ARGS', '缺少 name 或 cardId');
    const nsRaw = String(opts.namespace || '').trim();
    const nsLower = nsRaw.toLowerCase();
    const nsSlug = slugOf(nsRaw);
    const nsIsRaw = /[^\x00-\x7F]/.test(nsRaw);
    const isRef = rawName.indexOf('clastar:') === 0;
    const wantSlug = slugOf(isRef ? rawName.replace(/^clastar:[^:]+:[^:]+:/, '') : rawName);
    const pool = walkCards(allWorkspaces()).filter(it => {
      if(!it.card) return false;
      if(!nsRaw) return true;
      const wsName = String((it.ws && it.ws.name) || '').trim();
      if(nsIsRaw) return wsName.toLowerCase() === nsLower;
      return slugOf(wsName) === nsSlug;
    });
    const decorate = it => Object.assign({}, it, { ref: cardRefOf(it), kind: inferKind(it.card, it.cat) });
    if(isRef){
      const byRef = pool.find(it => cardRefOf(it) === rawName);
      if(byRef) return decorate(byRef);
    }
    const byName = pool.filter(it => String(it.card.name || '').trim() === rawName);
    if(byName.length) return decorate(byName[0]);
    if(wantSlug){
      const bySlug = pool.filter(it => slugOf(it.card.name) === wantSlug);
      if(bySlug.length) return decorate(bySlug[0]);
    }
    throw mkErr('E_CARD_NOT_FOUND', '找不到卡片：' + rawName + (nsRaw ? '（工作区 ' + nsRaw + '）' : ''));
  }

  function blockRig(){
    /* 这段函数会被 toString() 后注入 iframe：与内嵌渲染器同一作用域，
       因此能直接读写它的 state / ctx / texImg / draw。 */
    window.__pwTexReady = function(){
      try{
        const keys = Object.keys(state.textures || {});
        for(let i = 0; i < keys.length; i++){
          const k = keys[i];
          if(!state.textures[k]) continue;
          const im = texImg[k];
          if(!im || !im.complete || !im.naturalWidth) return false;
        }
        return true;
      }catch(_){ return true; }
    };
    window.__pwIso = function(size){
      size = Math.max(64, Math.min(2048, size | 0)) || 320;
      const off = document.createElement('canvas');
      off.width = off.height = size;
      const old = {
        ctx: ctx, W: W, H: H, DPR: DPR,
        yaw: state.yaw, pitch: state.pitch, zoom: state.zoom,
        hl: state.hl, grid: state.grid, sel: state.sel
      };
      try{
        ctx = off.getContext('2d');
        W = H = size;
        DPR = 1;
        state.yaw = -145; state.pitch = 25; state.zoom = 1;
        state.hl = false; state.grid = false; state.sel = null;
        draw();
      }finally{
        ctx = old.ctx; W = old.W; H = old.H; DPR = old.DPR;
        state.yaw = old.yaw; state.pitch = old.pitch; state.zoom = old.zoom;
        state.hl = old.hl; state.grid = old.grid; state.sel = old.sel;
      }
      return off.toDataURL('image/png');
    };
  }

  function blockRigScript(){
    return '<' + 'script>(' + blockRig.toString() + ')();</' + 'script>';
  }

  function loadImage(url, timeoutMs){
    return new Promise((resolve, reject) => {
      const im = new Image();
      const timer = setTimeout(() => reject(mkErr('E_IMG_TIMEOUT', '图片加载超时')), timeoutMs || 4000);
      im.onload = () => { clearTimeout(timer); resolve(im); };
      im.onerror = () => { clearTimeout(timer); reject(mkErr('E_IMG_LOAD', '图片加载失败')); };
      im.src = url;
    });
  }

  async function measureImage(url){
    if(!url) return null;
    try{
      const im = await loadImage(url, 3000);
      return { w: im.naturalWidth || im.width, h: im.naturalHeight || im.height };
    }catch(_){ return null; }
  }

  async function upscaleDataUrl(url, size){
    try{
      const im = await loadImage(url, 3000);
      if((im.naturalWidth || im.width) === size && (im.naturalHeight || im.height) === size) return url;
      const cv = document.createElement('canvas');
      cv.width = cv.height = size;
      const g = cv.getContext('2d');
      g.imageSmoothingEnabled = false;
      g.drawImage(im, 0, 0, size, size);
      return cv.toDataURL('image/png');
    }catch(_){ return url; }
  }

  async function renderBlockPng(card, size){
    const src = typeof embedSource === 'function' ? embedSource('block') : null;
    if(!src) throw mkErr('E_NO_RENDERER', '内嵌方块渲染器缺失（src/embedded/block.js 未加载）');
    const holder = document.createElement('div');
    holder.style.cssText = 'position:fixed;left:-20000px;top:-20000px;width:8px;height:8px;overflow:hidden;pointer-events:none;opacity:0';
    const fr = document.createElement('iframe');
    fr.setAttribute('aria-hidden', 'true');
    fr.setAttribute('tabindex', '-1');
    fr.style.cssText = 'width:256px;height:256px;border:0';
    fr.srcdoc = src.replace(/<\/body>/i, blockRigScript() + '</body>');
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(mkErr('E_RENDER_TIMEOUT', '内嵌方块渲染器加载超时')), 12000);
      fr.addEventListener('load', () => { clearTimeout(timer); resolve(true); }, { once: true });
    });
    holder.appendChild(fr);
    document.body.appendChild(holder);
    try{
      await loaded;
      const w = fr.contentWindow;
      if(!w || !w.BS || typeof w.BS.load !== 'function') throw mkErr('E_NO_RENDERER', '内嵌渲染器没有暴露 BS 接口');
      w.BS.load(card.block || {});
      try{ w.BS.setPreview(true); }catch(_){}
      const deadline = Date.now() + 4000;
      while(Date.now() < deadline){
        let ready = true;
        try{ ready = typeof w.__pwTexReady === 'function' ? w.__pwTexReady() : true; }catch(_){ ready = true; }
        if(ready) break;
        await sleep(40);
      }
      let url = '';
      for(let attempt = 0; attempt < 3; attempt++){
        try{ url = (typeof w.__pwIso === 'function' && w.__pwIso(size)) || ''; }catch(_){ url = ''; }
        if(!url || url.length < 512){
          try{
            const snap = w.BS.snapshot();
            if(snap && snap.thumb) url = await upscaleDataUrl(snap.thumb, size);
          }catch(_){}
        }
        if(url && url.length >= 512) break;
        await sleep(120);
      }
      if(!url || url.length < 512) throw mkErr('E_RENDER_EMPTY', '渲染没有产出图像');
      return url;
    }finally{
      try{ holder.remove(); }catch(_){}
    }
  }

  async function actionRenderBlock(args){
    const hit = findWorkshopCard({ cardId: args.cardId, name: args.name, namespace: args.namespace });
    const card = hit.card;
    const size = clampInt(args.size, 64, 2048, 320);
    const started = Date.now();
    /* 机械动力卡片没有 block 字段，但导入时已生成 3D 缩略图 / 主槽位纹理；
       用它做只读预览，避免 MCP 的 render_block 直接报 E_NOT_BLOCK。 */
    if(!card.block && card.create){
      const slots = Array.isArray(card.create.slots) ? card.create.slots : [];
      const slot = slots.find(s => s && s.data);
      const src = card.thumb || card.full || (slot && slot.data);
      if(!src) throw mkErr('E_RENDER_EMPTY', '该 Create 卡片没有缩略图或槽位纹理可渲染：' + (card.name || card.id));
      const png = await upscaleDataUrl(src, size);
      return {
        cardId: card.id,
        ref: hit.ref,
        name: card.name || hit.ref,
        kind: 'block',
        source: 'create',
        model: card.create.family || card.create.blockId || null,
        faces: slots.map(s => s && (s.role || s.name || s.packPath)).filter(Boolean).slice(0, 64),
        size, width: size, height: size, mime: 'image/png',
        workspace: hit.ws ? hit.ws.name : '',
        category: hit.cat ? hit.cat.name : '',
        preview: (card.thumb || card.full) ? 'card-thumb' : 'slot-texture',
        renderMs: Date.now() - started,
        dataUrl: png
      };
    }
    if(!card.block) throw mkErr('E_NOT_BLOCK', '该卡片不是方块材质卡（没有 block / create 数据）：' + (card.name || card.id));
    const png = await renderBlockPng(card, size);
    return {
      cardId: card.id,
      ref: hit.ref,
      name: card.name || hit.ref,
      kind: 'block',
      model: (card.block && card.block.model) || null,
      faces: (card.block && card.block.textures) ? Object.keys(card.block.textures) : [],
      size: size,
      width: size,
      height: size,
      mime: 'image/png',
      workspace: hit.ws ? hit.ws.name : '',
      category: hit.cat ? hit.cat.name : '',
      renderMs: Date.now() - started,
      dataUrl: png
    };
  }

  /* ---------------- 只读动作 3：get_layers ---------------- */
  function liveCtexLayers(card){
    const tabs = (typeof S !== 'undefined' && Array.isArray(S.tabs)) ? S.tabs : [];
    const tab = tabs.find(t => (t.kind === 'ctex' || t.kind === 'tex') && t._frame && t.payload &&
      (t.payload.id === card.id || t.payload === card));
    if(!tab) return null;
    try{
      const w = tab._frame.contentWindow;
      if(!w || typeof w.eval !== 'function') return null;
      const meta = w.eval('(function(){' +
        'var out={w:W,h:H,cur:curLayer,layers:[]};' +
        'for(var i=0;i<layers.length;i++){' +
          'var L=layers[i];var d=L.data||[];var used=false;' +
          'for(var j=3;j<d.length;j+=4){ if(d[j]){ used=true; break; } }' +
          'out.layers.push({name:L.name,blend:L.blend||"normal",opacity:(L.opacity===undefined?1:L.opacity),' +
            'visible:!!L.visible,clip:!!L.clip,clipAll:!!L.clipAll,hasPixels:used});' +
        '}' +
        'return out;})()');
      if(!meta || !Array.isArray(meta.layers)) return null;
      return {
        layerModel: 'ctex',
        layerSource: 'live-editor',
        size: { w: meta.w, h: meta.h },
        activeLayerIndex: meta.cur,
        layers: meta.layers.map((L, i) => ({
          index: i,
          name: L.name,
          blend: L.blend,
          opacity: L.opacity,
          visible: !!L.visible,
          clip: !!L.clip,
          clipAll: !!L.clipAll,
          size: { w: meta.w, h: meta.h },
          hasPixels: !!L.hasPixels
        })),
        note: '图层来自当前打开着的纹理编辑器（实时状态）。工坊只把 {w,h} 持久化到卡片，刷新后多图层会合并成一层。'
      };
    }catch(_){ return null; }
  }

  function framesFromMeta(meta){
    const anim = meta && meta.animation;
    if(!anim) return null;
    if(Array.isArray(anim.frames)) return anim.frames.length;
    return null;
  }

  async function structuredLayers(card){
    if(card.block){
      const textures = (card.block && card.block.textures) || {};
      const mcmeta = (card.block && card.block.mcmeta) || {};
      const keys = Object.keys(textures).filter(k => textures[k]);
      const layers = [];
      for(let i = 0; i < keys.length; i++){
        const key = keys[i];
        layers.push({
          index: i,
          slot: key,
          name: key,
          blend: null,
          opacity: null,
          visible: true,
          clip: false,
          size: await measureImage(textures[key]),
          frames: framesFromMeta(mcmeta[key]),
          animated: !!mcmeta[key]
        });
      }
      return {
        layerModel: 'block-faces',
        layerSource: 'card',
        model: (card.block && card.block.model) || null,
        layers: layers,
        note: '方块卡片按「材质槽位」组织，没有混合模式 / 透明度概念；每个槽位是一张独立贴图。'
      };
    }
    if(card.composite){
      const sources = (card.composite && Array.isArray(card.composite.sources)) ? card.composite.sources : [];
      const layers = [];
      for(let i = 0; i < sources.length; i++){
        if(!sources[i]) continue;
        layers.push({
          index: layers.length,
          slot: 'source_' + (i + 1),
          name: '复合源 ' + (i + 1),
          blend: null,
          opacity: null,
          visible: true,
          clip: false,
          size: await measureImage(sources[i])
        });
      }
      return {
        layerModel: 'composite-sources',
        layerSource: 'card',
        caseSize: (card.composite && card.composite.caseSize) || 1,
        layers: layers,
        note: '复合纹理卡片：图层是拼进方块纹理的源图，混合在渲染时按贴图叠加完成。'
      };
    }
    if(card.create && Array.isArray(card.create.slots)){
      const layers = [];
      for(const slot of card.create.slots){
        if(!slot) continue;
        layers.push({
          index: layers.length,
          slot: slot.role || 'slot',
          name: slot.role || slot.packPath || ('槽位 ' + (layers.length + 1)),
          blend: null,
          opacity: null,
          visible: true,
          clip: false,
          path: slot.packPath || null,
          size: await measureImage(slot.data),
          mcmeta: slot.mcmeta || null
        });
      }
      return {
        layerModel: 'create-slots',
        layerSource: 'card',
        source: 'create',
        create: createMetaOf(card),
        layers: layers,
        note: '创建器卡片：每个槽位对应资源包里的一张 PNG，没有混合模式。'
      };
    }
    if(card.armor){
      const textures = (card.armor && card.armor.textures) || {};
      const roles = Object.keys(textures).filter(k => textures[k]);
      const layers = [];
      for(let i = 0; i < roles.length; i++){
        layers.push({
          index: i,
          slot: roles[i],
          name: roles[i],
          blend: null,
          opacity: null,
          visible: true,
          clip: false,
          size: await measureImage(textures[roles[i]])
        });
      }
      return {
        layerModel: 'armor-textures',
        layerSource: 'card',
        profile: (card.armor && card.armor.profile) || 'armor',
        layers: layers,
        note: '装备 / 实体纹理卡片：按部位存多张纹理，没有混合模式。'
      };
    }
    return null;
  }

  async function actionGetLayers(args){
    const hit = findWorkshopCard({ cardId: args.cardId, name: args.name, namespace: args.namespace });
    const card = hit.card;
    const base = {
      cardId: card.id,
      name: card.name || card.id,
      ref: hit.ref,
      kind: hit.kind || inferKind(card, hit.cat),
      workspace: hit.ws ? hit.ws.name : '',
      category: hit.cat ? hit.cat.name : '',
      dimensions: dimsOf(card) || null
    };
    const live = liveCtexLayers(card);
    if(live) return Object.assign(base, live);
    const structured = await structuredLayers(card);
    if(structured) return Object.assign(base, structured);
    const img = typeof cardImage === 'function' ? cardImage(card) : (card.full || card.thumb || null);
    return Object.assign(base, {
      layerModel: 'single-texture',
      layerSource: 'flattened',
      layers: [{
        index: 0,
        name: card.name || '底图',
        blend: 'normal',
        opacity: 1,
        visible: true,
        clip: false,
        size: await measureImage(img)
      }],
      note: '该卡片是单张位图，没有独立图层；blend / opacity 固定为 normal / 1。'
    });
  }

  /* 上次启用过就把通道接回来（页面刷新后 AI 侧不用再点一次） */
  function autoStartChannel(){
    let auto = '0';
    try{ auto = localStorage.getItem(LS_QUEUE_AUTO) || '0'; }catch(_){}
    if(auto !== '1') return;
    setTimeout(() => {
      if(!channel.running) startActionChannel({ silent: true, auto: false });
    }, 1200);
  }
  if(document.readyState === 'loading'){
    document.addEventListener('DOMContentLoaded', autoStartChannel);
  }else{
    autoStartChannel();
  }

  function openTextPreview(title, text){
    const old = document.getElementById('dshTextModal');
    if(old) old.remove();
    const mask = document.createElement('div');
    mask.className = 'pack-modal';
    mask.id = 'dshTextModal';
    mask.innerHTML =
      '<div class="pack-dlg" role="dialog" style="width:min(540px,94vw)">' +
        '<div class="pack-head"><div><h3>' + esc(title) + '</h3></div>' +
          '<button class="pack-x" data-close>✕</button></div>' +
        '<div class="pack-body"><textarea class="dsh-code" readonly rows="10">' + esc(text) + '</textarea></div>' +
        '<div class="pack-foot"><button class="btn light" data-close>关闭</button>' +
          '<button class="btn pri" id="dshCopyAgain">复制内容</button></div>' +
      '</div>';
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelectorAll('[data-close]').forEach(b => b.onclick = close);
    mask.querySelector('#dshCopyAgain').onclick = async () => {
      if(await copyText(text)) toast('已复制到剪贴板');
    };
  }

  function refreshTextureControls(){
    const conn = textureConnection;
    const indicator = document.getElementById('quickMcpStatus');
    if(indicator) indicator.textContent = conn?.ready ? '共享中' : '';
    const shortcut = document.getElementById('btnMcpSharing');
    if(shortcut){
      shortcut.hidden = !conn?.ready;
      shortcut.onclick = openModal;
    }
    const box = document.getElementById('dshTexturePairing');
    if(!box) return;
    const state = box.querySelector('#dshTextureState');
    state.textContent = textureError || (conn?.ready ? '已配对 · 127.0.0.1:' + conn.port
      : conn ? '正在验证配对…' : '未配对 · 外部 Agent 不能读取当前纹理');
    const toggle = box.querySelector('#dshTextureToggle');
    toggle.textContent = conn ? '断开纹理配对' : '配对当前窗口';
    for(const control of box.querySelectorAll('input, #dshTextureConfig')) control.disabled = !!conn;
  }

  async function openModal(){
    const old = document.getElementById('dshBridgeModal');
    if(old) old.remove();
    const mask = document.createElement('div');
    mask.className = 'pack-modal';
    mask.id = 'dshBridgeModal';
    const ns = getNamespace();
    mask.innerHTML =
      '<div class="pack-dlg" role="dialog" aria-label="外部 Agent / MCP" style="width:min(640px,95vw)">' +
        '<div class="pack-head"><div><h3>外部 Agent / MCP</h3>' +
          '<p>为当前纹理生成配色候选，或向 DSH / MCP 交付已定稿的素材。</p></div>' +
          '<button class="pack-x" data-close title="关闭">✕</button></div>' +
        '<div class="pack-body">' +
          '<section id="dshTexturePairing" class="pack-preview" style="margin-bottom:10px">' +
            '<div class="pack-preview-head">当前纹理与配色候选</div>' +
            '<div style="padding:8px 10px">' +
              '<p class="pack-note">仅配对的本地服务可读取当前画布的尺寸、动画信息和颜色。候选不改原图，不写回模组。</p>' +
              '<div class="pack-grid" style="margin:8px 0">' +
                '<label>MCP 队列端口<input id="dshTexturePort" type="number" inputmode="numeric" min="1" max="65535" value="' + (textureConnection?.port || savedQueuePort() || 8765) + '"></label>' +
                '<label>配对密钥<input id="dshTextureKey" type="password" maxlength="128" autocomplete="off" spellcheck="false" placeholder="填写密钥，或复制配置生成"></label>' +
              '</div>' +
              '<p class="pack-note" role="status" id="dshTextureState"></p>' +
              '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:8px">' +
                '<button class="btn sm" id="dshTextureConfig" type="button">复制配对配置</button>' +
                '<button class="btn sm pri" id="dshTextureToggle" type="button">配对当前窗口</button>' +
                '<button class="btn sm" id="dshTexturePreviews" type="button">查看配色候选</button>' +
              '</div>' +
              '<p class="pack-note" style="margin-top:6px">先复制配置并让客户端启动 MCP，再点击配对。密钥不存入工坊；刷新后需重新配对。</p>' +
            '</div>' +
          '</section>' +
          '<div class="dsh-status" id="dshStatusBox">正在检测本地 DSH 桥接服务…</div>' +
          '<div id="dshQueueBox" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px;font-size:12px">' +
            '<span id="dshQueueState">AI 只读动作通道：未启用</span>' +
            '<button class="btn sm" id="dshQueueBtn" type="button">启用</button>' +
            '<button class="btn sm light" id="dshQueueRefreshBtn" type="button">刷新状态</button>' +
            '<span style="opacity:.65">需先让 DSH 启动 tools/clastar_mcp.py</span>' +
          '</div>' +
          '<div class="pack-grid" style="margin-top:8px">' +
            '<label>默认命名空间<input id="dshNsInput" value="' + esc(ns) + '" maxlength="48" spellcheck="false"></label>' +
            '<label>索引范围<select id="dshScopeSelect">' +
              '<option value="all">全部工作区（不含回收站）</option>' +
              '<option value="current">仅当前工作区</option>' +
            '</select></label>' +
          '</div>' +
          '<div class="dsh-toolbar">' +
            '<input id="dshSearchInput" placeholder="筛选资产名、引用句柄或路径…" autocomplete="off">' +
            '<button class="btn sm" id="dshCopyMcpBtn" type="button">复制 MCP 配置</button>' +
          '</div>' +
          '<div class="pack-preview"><div class="pack-preview-head">已索引内容 <span id="dshCountTag">0 项</span></div>' +
            '<div class="pack-paths dsh-list" id="dshAssetList">正在整理…</div></div>' +
        '</div>' +
        '<div class="pack-foot">' +
          '<button class="btn light" data-close>关闭</button>' +
          '<button class="btn" id="dshExportZipBtn" type="button">导出桥接 ZIP</button>' +
          '<button class="btn pri" id="dshSyncBtn" type="button">同步到 DSH 索引</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.querySelectorAll('[data-close]').forEach(b => b.onclick = close);
    mask.addEventListener('pointerdown', e => { if(e.target === mask) close(); });

    const nsInput = mask.querySelector('#dshNsInput');
    const scopeSel = mask.querySelector('#dshScopeSelect');
    const searchEl = mask.querySelector('#dshSearchInput');
    const listEl = mask.querySelector('#dshAssetList');
    const countTag = mask.querySelector('#dshCountTag');
    const statusBox = mask.querySelector('#dshStatusBox');
    const portInput = mask.querySelector('#dshTexturePort');
    const keyInput = mask.querySelector('#dshTextureKey');
    mask.querySelector('#dshTextureConfig').onclick = async () => {
      try{
        const port = pairingPort(portInput.value);
        if(!keyInput.value) keyInput.value = randomHex(32);
        const key = keyInput.value.trim();
        if(!PAIR_KEY.test(key)) throw mkErr('E_KEY', '配对密钥格式不正确');
        const cfg = mcpConfigSnippet({port, key});
        if(await copyText(cfg)) toast('已复制带配对密钥的 MCP 配置，请仅粘贴到本机客户端配置。');
        else openTextPreview('本机 MCP 配对配置（含密钥）', cfg);
      }catch(err){ toast(err.message); }
    };
    mask.querySelector('#dshTextureToggle').onclick = async () => {
      if(textureConnection){ disconnectTexture(); return; }
      try{ await connectTexture(portInput.value, keyInput.value); }
      catch(err){ toast(err.message); }
      if(textureConnection?.ready) keyInput.value = '';
    };
    mask.querySelector('#dshTexturePreviews').onclick = () => { close(); PWMcpTexturePreview.open(); };
    refreshTextureControls();

    let curSnap = null;
    async function refreshPreview(){
      const cleanNs = setNamespace(nsInput.value);
      curSnap = await buildSnapshot({ scope: scopeSel.value, namespace: cleanNs, includeFiles: false });
      const q = searchEl.value.trim().toLowerCase();
      const rows = [];
      curSnap.index.assets.forEach(a => {
        const hay = (a.name + ' ' + a.ref + ' ' + a.kind + ' ' + (a.paths || []).join(' ')).toLowerCase();
        if(q && !hay.includes(q)) return;
        rows.push({
          title: a.name,
          ref: a.ref,
          sub: a.kind + (a.dimensions ? ' · ' + a.dimensions : '') + ' · ' + a.workspace,
          payload: a
        });
      });
      curSnap.index.models.forEach(m => {
        const hay = (m.name + ' ' + m.ref + ' model ' + (m.format || '')).toLowerCase();
        if(q && !hay.includes(q)) return;
        rows.push({
          title: m.name,
          ref: m.ref,
          sub: 'model · ' + (m.parts ? m.parts.length : 0) + ' 个部件 · ' + (m.format || 'free'),
          payload: { ref: m.ref, kind: 'model', name: m.name, paths: (m.parts || []).map(p => p.path) }
        });
      });
      countTag.textContent = curSnap.index.counts.assets + ' 资产 / ' + curSnap.index.counts.models + ' 模型组';
      if(!rows.length){
        listEl.innerHTML = '<div class="more">暂无可索引内容，先在工作区创作或导入素材。</div>';
        return;
      }
      listEl.innerHTML = rows.slice(0, 60).map((r, idx) =>
        '<div class="dsh-row">' +
          '<div class="dsh-row-meta"><b>' + esc(r.title) + '</b><code>' + esc(r.ref) + '</code><span>' + esc(r.sub) + '</span></div>' +
          '<button class="btn sm" type="button" data-copy-idx="' + idx + '">复制引用</button>' +
        '</div>'
      ).join('') + (rows.length > 60 ? '<div class="more">… 还有 ' + (rows.length - 60) + ' 项（可用搜索筛选）</div>' : '');

      listEl.querySelectorAll('[data-copy-idx]').forEach(btn => {
        btn.onclick = async () => {
          const item = rows[+btn.dataset.copyIdx];
          if(!item) return;
          const text = formatPromptSnippet(item.payload);
          if(await copyText(text)) toast('已复制引用：' + item.ref);
          else openTextPreview('复制 DSH 引用', text);
        };
      });
    }

    async function refreshStatus(){
      const st = await probeLocalBridge();
      if(st && st.ok){
        statusBox.className = 'dsh-status ok';
        statusBox.innerHTML = '<b>本地 DSH 桥接已就绪</b> · 目录：<code>' + esc(st.dir || '~/.clastar-studio/dsh-bridge') + '</code>' +
          (st.indexExists ? '（已同步 ' + (st.assetsCount || 0) + ' 资产 / ' + (st.modelsCount || 0) + ' 模型）' : '（尚未同步）');
      } else {
        statusBox.className = 'dsh-status static';
        statusBox.innerHTML = '<b>纯静态页面模式</b> · 未检测到本地写入端点，可使用「复制引用」或「导出桥接 ZIP」供 DSH / MCP 导入。';
      }
    }

    nsInput.addEventListener('change', refreshPreview);
    scopeSel.addEventListener('change', refreshPreview);
    searchEl.addEventListener('input', refreshPreview);
    mask.querySelector('#dshCopyMcpBtn').onclick = async () => {
      const cfg = mcpConfigSnippet();
      if(await copyText(cfg)) toast('已复制 MCP 配置 JSON（tools/clastar_mcp.py）');
      else openTextPreview('MCP 配置 JSON', cfg);
    };
    mask.querySelector('#dshExportZipBtn').onclick = async () => {
      const snap = await buildSnapshot({ scope: scopeSel.value, namespace: setNamespace(nsInput.value), includeFiles: true });
      await exportBridgeZip(snap);
      toast('已导出 DSH 桥接 ZIP');
    };
    mask.querySelector('#dshSyncBtn').onclick = async () => {
      const btn = mask.querySelector('#dshSyncBtn');
      btn.disabled = true; btn.textContent = '同步中…';
      try{
        await syncToLocal({ scope: scopeSel.value, namespace: setNamespace(nsInput.value), includeFiles: true });
        await refreshStatus();
      }catch(err){
        toast('同步失败：' + (err && err.message ? err.message : String(err)));
      }finally{
        btn.disabled = false; btn.textContent = '同步到 DSH 索引';
      }
    };

    const queueBtn = mask.querySelector('#dshQueueBtn');
    queueBtn.onclick = async () => {
      queueBtn.disabled = true;
      try{
        if(channel.running) stopActionChannel({});
        else await startActionChannel({});
      }catch(err){
        toast('动作通道异常：' + ((err && err.message) || err));
      }finally{
        queueBtn.disabled = false;
        refreshChannelBadge();
      }
    };
    mask.querySelector('#dshQueueRefreshBtn').onclick = async () => {
      if(channel.running){
        const st = getChannelState();
        toast(st.connected ? ('动作通道已连接：' + st.endpoint + '（已处理 ' + st.handled + ' 个任务）') : ('动作通道未连接：' + (st.lastError || '未知原因')));
        refreshChannelBadge();
        return;
      }
      const st = await startActionChannel({});
      if(!st.connected) toast(st.lastError || '未发现 MCP 动作队列');
      refreshChannelBadge();
    };
    refreshChannelBadge();
    refreshStatus();
    refreshPreview();
  }

  return {
    getNamespace,
    setNamespace,
    buildSnapshot,
    buildCardEntry,
    copyRef,
    syncToLocal,
    probeLocalBridge,
    mcpConfigSnippet,
    openModal,
    /* 只读动作通道（AI 侧可调用，也可在控制台调试） */
    startActionChannel,
    stopActionChannel,
    actionChannelState: getChannelState,
    dispatchAction,
    findWorkshopCard,
    renderBlockPng
  };
})();
window.PWBridge = PWBridge;

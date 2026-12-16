/* ============================================================
   可选插件框架
   ------------------------------------------------------------
   - 插件包：manifest + 单文件 HTML（沙箱 iframe）
   - 安装：GitHub raw / GitHub 仓库 / release ZIP / 本地 ZIP / 官方目录
   - 宿主 API：仓库读写、ZIP 读取、下载、存储、toast
   - 不把插件代码直接注入主页面；插件只能通过 postMessage 调用宿主。
   ============================================================ */
const PWPlugins = (() => {
  const LS_KEY = 'pixelWorkshop_plugins_v1';
  const OFFICIAL = [
    {
      id:'create-texture',
      name:'机械动力方块扩展',
      icon:'box',
      description:'扫描 Create 模组 jar / 资源包，按方块族组织多分支模型与纹理，支持 3D / 动态预览、OBJ / MTL 只读预览、物品模型和分支纹理拆分。',
      source:'plugin.json'
    },
    {
      id:'gif-export',
      name:'GIF 导出',
      icon:'anim',
      description:'把仓库里的动画纹理（或本地动画 PNG 条带）逐帧编码成 GIF，支持帧间隔、循环次数与整数倍缩放。',
      source:'plugins/gif-export/manifest.json'
    }
  ];
  const ALLOWED_PERMISSIONS = new Set(['library.read','library.write','zip.read','download','network']);
  /* editorPanels 允许挂载的编辑器（与 editors.js mountEditor 归一化后的 kind 一致） */
  const EDITOR_KINDS = ['ctex','tex','anim','block','composite','entity','color'];
  let officialCatalog = OFFICIAL.slice();
  const MAX_VERSIONS = 3;
  let installed = {};          // id -> { manifest, html, source, enabled, installedAt, versions? }
  const archives = new Map();
  const localPackSessions = new WeakMap();
  const attachedHosts = new Map();
  const pluginAssetBranches = new Set();
  let archiveSeq = 0;
  let centerPane = null;
  /* 插件 ZIP API 的硬上限：输入文件、目录规模、单次 text/data 协议总量。
     单条 entry 同时受 entry.size 与条目上限约束，避免用解压炸弹撑爆宿主。 */
  const ZIP_MAX_INPUT_BYTES = 256 * 1024 * 1024;
  const ZIP_MAX_ENTRIES = 50000;
  const ZIP_MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
  const ZIP_TEXT_BATCH_LIMIT = Object.freeze({ maxEntryBytes: 16 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 });
  const ZIP_DATA_BATCH_LIMIT = Object.freeze({ maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 });
  const PACK_API_UNAVAILABLE = 'PACK_API_UNAVAILABLE';
  const API_UNAVAILABLE = 'API_UNAVAILABLE';

  function load(){
    try{
      const d = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      const raw = (d && (d.installed || d)) || {};
      if(raw && typeof raw === 'object'){
        for(const [id, p] of Object.entries(raw)){
          if(p && p.manifest && typeof p.html === 'string') installed[id] = p;
        }
      }
    }catch(_){ installed = {}; }
  }
  function save(options){
    try{ localStorage.setItem(LS_KEY, JSON.stringify({ v:1, installed })); return true; }
    catch(err){
      if(!(options && options.quiet)) toast('插件体积超出本地存储，安装失败');
      return false;
    }
  }
  function pluginOf(id){ return installed[id] || null; }
  function isEnabled(id){ const p = pluginOf(id); return !!(p && p.enabled !== false); }
  function list(){
    return Object.values(installed).map(p => ({
      manifest:p.manifest, source:p.source, enabled:p.enabled !== false, installedAt:p.installedAt
    })).sort((a,b) => String(a.manifest.name).localeCompare(String(b.manifest.name),'zh'));
  }
  function tools(){
    const out = [];
    Object.values(installed).forEach(p => {
      if(p.enabled === false) return;
      const m = p.manifest;
      if(m.id === 'block-library') return; // 已转正为素材库内置「方块卡片」分支
      (Array.isArray(m.tools) ? m.tools : []).forEach(tool => {
        out.push({
          pluginId:m.id, id:tool.id, key:m.id + '::' + tool.id,
          name:tool.name || m.name, title:tool.title || tool.name || m.name,
          icon:tool.icon || m.icon || 'box', desc:tool.description || m.description || ''
        });
      });
    });
    return out;
  }
  function tool(pluginId, toolId){
    const p = pluginOf(pluginId);
    if(!p || p.enabled === false) return null;
    return (p.manifest.tools || []).find(t => t.id === toolId) || null;
  }
  function syncPluginAssetBranches(){
    if(typeof PWAssets === 'undefined' || typeof PWAssets.registerBranch !== 'function') return;
    const nextIds = new Set();
    Object.values(installed).forEach(p => {
      if(!p || p.enabled === false || !p.manifest || !Array.isArray(p.manifest.assetBranches)) return;
      const m = p.manifest;
      m.assetBranches.forEach((br, idx) => {
        if(!br || !br.id || !br.name) return;
        const bid = String(br.id).trim();
        if(!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(bid) || bid === 'textures' || bid === 'blocks') return;
        nextIds.add(bid);
        pluginAssetBranches.add(bid);
        PWAssets.registerBranch({
          id:bid,
          name:br.name,
          icon:br.icon || m.icon || 'box',
          subtitle:br.description || m.description || '',
          order:Number.isFinite(+br.order) ? +br.order : (50 + idx),
          builtin:false,
          badge:'扩展',
          source:m.id,
          mount(hostEl){
            const fr = document.createElement('iframe');
            fr.className = 'as-branch-frame';
            fr.setAttribute('sandbox', 'allow-scripts allow-downloads');
            fr.setAttribute('title', br.name);
            fr.srcdoc = injectCSP(p.html, m.permissions || [], m.vendor || []);
            hostEl.innerHTML = '';
            hostEl.appendChild(fr);
            const session = attachBuiltinHost(fr, {
              plugin:p,
              toolDef:{ id:br.toolId || bid, name:br.name, title:br.name },
              payload:{ pluginId:m.id, toolId:br.toolId || bid, assetBranch:bid },
              extraContext:{ embeddedInAssets:true, assetBranch:bid }
            });
            fr.addEventListener('load', () => sendHostReady(session));
            return { destroy(){ detachBuiltinHost(fr); } };
          }
        });
      });
    });
    for(const oldId of [...pluginAssetBranches]){
      if(!nextIds.has(oldId)){
        PWAssets.unregisterBranch(oldId);
        pluginAssetBranches.delete(oldId);
      }
    }
  }
  function refresh(){
    syncPluginAssetBranches();
    if(typeof PWExtensions !== 'undefined') PWExtensions.renderShell();
    document.dispatchEvent(new CustomEvent('pw-plugins-change'));
  }

  /* ---------------- 编辑器面板（editorPanels 贡献点） ----------------
     插件可以声明若干「编辑器面板」，由 editors.js 在编辑器旁挂成侧栏。
     面板仍然跑在与工具页完全相同的 sandbox / CSP 里，只多一条「现在是面板模式」的握手消息。 */
  function normalizeKinds(kinds){
    const arr = (Array.isArray(kinds) ? kinds : [kinds])
      .map(k => String(k == null ? '' : k).trim()).filter(Boolean);
    return arr.filter((k, i) => arr.indexOf(k) === i);
  }
  function panelMatchesEditors(pn, kinds){
    const want = Array.isArray(pn.editors) ? pn.editors.map(k => String(k).trim()) : [];
    if(!want.length) return true;                       // 省略 editors = 所有编辑器
    if(!kinds.length) return false;
    return want.some(k => kinds.indexOf(k) >= 0);
  }
  /* 列出某个编辑器可用的面板（只会返回已启用插件的声明） */
  function editorPanels(kinds){
    const ks = normalizeKinds(kinds);
    const out = [];
    Object.values(installed).forEach(p => {
      if(!p || p.enabled === false) return;
      const m = p.manifest || {};
      (Array.isArray(m.editorPanels) ? m.editorPanels : []).forEach(pn => {
        if(!panelMatchesEditors(pn, ks)) return;
        out.push({
          pluginId:m.id, pluginName:m.name || m.id, pluginVersion:m.version || '',
          panelId:pn.id, title:pn.title || pn.id,
          editors:Array.isArray(pn.editors) ? pn.editors.slice() : []
        });
      });
    });
    return out;
  }
  function editorPanelOf(pluginId, panelId){
    const p = pluginOf(pluginId);
    if(!p || p.enabled === false) return null;
    const list = (p.manifest && Array.isArray(p.manifest.editorPanels)) ? p.manifest.editorPanels : [];
    const pn = list.find(x => x.id === panelId);
    return pn ? { panel:pn, entry:p } : null;
  }
  /* 面板模式引导脚本：告诉插件「你现在跑在面板模式」，并通知宿主可以下发上下文了 */
  function panelBootstrap(pluginId, panelId){
    const cfg = JSON.stringify({ __pwPanel:1, pluginId:String(pluginId), panelId:String(panelId) })
      .replace(/</g, '\\u003c');
    return '<script id="pw-panel-mode">(function(){' +
      'var C=' + cfg + ';' +
      'try{window.__PW_PANEL__=C;' +
        'if(document.documentElement)document.documentElement.setAttribute("data-pw-panel","1");}catch(e){}' +
      'function pwPanelHello(){try{parent.postMessage({__pwPanelMode:1,pluginId:C.pluginId,panelId:C.panelId},"*");}catch(e){}}' +
      'if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",pwPanelHello);}' +
      'else{pwPanelHello();}' +
      '})();<\/script>';
  }
  /* 面板 iframe 的 srcdoc：和工具页同一套 CSP（cspMeta / injectCSP），
     引导脚本紧跟 CSP meta 注入，插件自己的脚本执行时就已经能读到面板模式标志 */
  function panelHTML(pluginId, panelId){
    const hit = editorPanelOf(pluginId, panelId);
    if(!hit || !hit.entry.html) return null;
    const m = hit.entry.manifest || {};
    const head = cspMeta(m.permissions || []) + panelBootstrap(m.id, hit.panel.id);
    let html = String(hit.entry.html || '');
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, x => x + head) : head + html;
    return {
      html,
      title:hit.panel.title || hit.panel.id,
      plugin:{ id:m.id, name:m.name, version:m.version, official:!!m.official }
    };
  }

  /* ---------------- 安装 ---------------- */
  function normalizeInstallUrl(input){
    let s = String(input || '').trim();
    if(!s) throw new Error('请输入插件地址');
    if(/^[\w.-]+\/[\w.-]+$/.test(s)) s = 'https://github.com/' + s;
    if(/^github\.com\//.test(s)) s = 'https://' + s;
    try{
      const u = new URL(s, location.href);
      if(u.hostname === 'github.com'){
        const parts = u.pathname.split('/').filter(Boolean);
        if(parts.length >= 2){
          if(parts[2] === 'blob' && parts.length >= 5){
            return { kind:'manifest', url:'https://raw.githubusercontent.com/' + parts[0] + '/' + parts[1] + '/' + parts[3] + '/' + parts.slice(4).join('/') };
          }
          if(parts[2] === 'raw' && parts.length >= 5){
            return { kind:'manifest', url:'https://raw.githubusercontent.com/' + parts[0] + '/' + parts[1] + '/' + parts[3] + '/' + parts.slice(4).join('/') };
          }
          return { kind:'github-repo', owner:parts[0], repo:parts[1] };
        }
      }
      if(/\.zip(?:$|\?)/i.test(u.pathname + u.search)) return { kind:'zip', url:u.href };
      return { kind:'manifest', url:u.href };
    }catch(_){
      throw new Error('地址格式不正确');
    }
  }
  async function fetchText(url){
    const res = await fetch(url, {cache:'no-store'});
    if(!res.ok) throw new Error('下载失败 HTTP ' + res.status);
    return await res.text();
  }
  async function fetchManifest(manifestUrl){
    const text = await fetchText(manifestUrl);
    let manifest;
    try{ manifest = JSON.parse(text); }catch(_){ throw new Error('manifest 不是有效 JSON'); }
    validateManifest(manifest);
    return { manifest, manifestUrl };
  }
  function validateManifest(m){
    if(!m || typeof m !== 'object') throw new Error('缺少 manifest');
    if(!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(String(m.id || ''))) throw new Error('插件 id 不合法');
    if(!m.name) throw new Error('缺少插件名称');
    if(!m.version) throw new Error('缺少版本号');
    if(m.apiVersion && String(m.apiVersion) !== '1') throw new Error('插件 API 版本不兼容');
    if(!m.entry) throw new Error('缺少 entry');
    if(m.permissions && !Array.isArray(m.permissions)) throw new Error('permissions 必须是数组');
    (m.permissions || []).forEach(p => { if(!ALLOWED_PERMISSIONS.has(p)) throw new Error('未知权限：' + p); });
    if(m.tools && !Array.isArray(m.tools)) throw new Error('tools 必须是数组');
    (m.tools || []).forEach(t => { if(!t.id || !t.name) throw new Error('工具缺少 id / name'); });
    validateEditorPanels(m);
    if(m.entityProfiles != null){
      if(typeof PWEntityProfiles === 'undefined' || typeof PWEntityProfiles.validateProfiles !== 'function'){
        throw new Error('实体类型扩展模块未加载');
      }
      const result = PWEntityProfiles.validateProfiles(m.entityProfiles, m.id);
      if(!result.ok) throw new Error(result.errors.join('；'));
    }
    return true;
  }
  function validateEditorPanels(m){
    if(m.editorPanels && !Array.isArray(m.editorPanels)) throw new Error('editorPanels 必须是数组');
    const seen = new Set();
    (m.editorPanels || []).forEach(pn => {
      if(!pn || typeof pn !== 'object') throw new Error('editorPanels 每一项必须是对象');
      const id = String(pn.id || '');
      if(!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id)) throw new Error('编辑器面板 id 不合法：' + (id || '(空)'));
      if(seen.has(id)) throw new Error('编辑器面板 id 重复：' + id);
      seen.add(id);
      if(!pn.title || typeof pn.title !== 'string') throw new Error('编辑器面板「' + id + '」缺少 title');
      if(pn.editors !== undefined){
        if(!Array.isArray(pn.editors)) throw new Error('编辑器面板「' + id + '」的 editors 必须是数组');
        pn.editors.forEach(k => {
          if(typeof k !== 'string' || !k.trim()) throw new Error('编辑器面板「' + id + '」的 editors 只能是非空字符串');
          if(EDITOR_KINDS.indexOf(k.trim()) < 0) throw new Error('编辑器面板「' + id + '」声明了未知编辑器：' + k);
        });
      }
    });
  }
  function pluginSummary(m){
    const perms = (m.permissions || []).map(p => ({
      'library.read':'读取仓库', 'library.write':'写入仓库', 'zip.read':'读取 ZIP / jar',
      'download':'下载文件', 'network':'访问网络'
    }[p] || p));
    return '扩展：' + m.name + ' v' + m.version + '\n' +
      '来源标签：' + (m.official ? '官方可选' : '第三方') + '\n' +
      (m.description ? m.description + '\n' : '') +
      '\n权限：' + (perms.length ? perms.join('、') : '无') +
      '\n实体类型：' + ((m.entityProfiles && m.entityProfiles.length) || 0) + ' 个\n' +
      '插件在独立沙箱中运行，只能通过宿主 API 访问仓库。';
  }
  function normalizeVersions(list){
    return (Array.isArray(list) ? list : [])
      .filter(v => v && v.manifest && typeof v.html === 'string')
      .slice(0, MAX_VERSIONS);
  }
  function buildEntry(manifest, html, source, old){
    const entry = {
      manifest, html, source:String(source || ''), enabled:true, installedAt:Date.now()
    };
    if(old){
      entry.enabled = old.enabled !== false;
      entry.versions = [
        { manifest:old.manifest, html:old.html, installedAt:old.installedAt || Date.now() },
        ...normalizeVersions(old.versions)
      ].slice(0, MAX_VERSIONS);
    }
    return entry;
  }
  /* 真正落盘的安装逻辑：安装同 id 时把旧版本压入 entry.versions（最多 3 条）。
     保存失败会恢复旧 entry，并在 throwOnFail 时抛出明确错误。 */
  function commitInstall(manifest, html, source, options){
    validateManifest(manifest);
    if(typeof html !== 'string' || !html.trim()) throw new Error('插件 HTML 不能为空');
    const old = installed[manifest.id] || null;
    const entry = buildEntry(manifest, html, source, old);
    installed[manifest.id] = entry;
    if(!save({ quiet:!!(options && options.quietSave) })){
      if(old) installed[manifest.id] = old;
      else delete installed[manifest.id];
      if(options && options.throwOnFail){
        throw new Error('插件保存失败：浏览器本地存储空间不足，请清理扩展或减小插件体积');
      }
      return null;
    }
    refresh();
    if(!options || options.notify !== false) toast('已安装扩展：' + manifest.name);
    if(centerPane) renderCenter(centerPane);
    return entry;
  }
  function installPlugin(manifest, html, source){
    validateManifest(manifest);
    const old = installed[manifest.id];
    const doInstall = () => commitInstall(manifest, html, source);
    if(old){
      confirmDialog('更新扩展', '扩展「' + manifest.name + '」已经安装，是否覆盖安装？\n\n' + pluginSummary(manifest),
        '覆盖安装', doInstall);
    }else{
      confirmDialog('安装扩展', pluginSummary(manifest), '安装', doInstall);
    }
  }
  /* 供 AI 插件工坊 / 预览模态框使用：不弹二次确认，直接安装 */
  function installLocal(manifest, html, source){
    return commitInstall(manifest, html, source || 'AI 生成', { quietSave:true, throwOnFail:true });
  }
  function rollbackPlugin(id){
    const cur = installed[id];
    if(!cur) throw new Error('扩展不存在：' + id);
    const versions = normalizeVersions(cur.versions);
    if(!versions.length) throw new Error('扩展「' + (cur.manifest.name || id) + '」没有可回滚的历史版本');
    const prev = versions[0];
    const next = {
      manifest:prev.manifest,
      html:prev.html,
      source:cur.source,
      enabled:cur.enabled !== false,
      installedAt:Date.now(),
      versions:versions.slice(1)
    };
    installed[id] = next;
    if(!save({ quiet:true })){
      installed[id] = cur;
      throw new Error('回滚失败：浏览器本地存储空间不足');
    }
    closePluginTabs(id);
    refresh();
    if(centerPane) renderCenter(centerPane);
    toast('已回滚扩展：' + next.manifest.name + ' v' + next.manifest.version);
    return {
      ok:true, id, name:next.manifest.name, version:next.manifest.version,
      remainingVersions:next.versions.length
    };
  }
  function exportPlugin(id){
    const p = pluginOf(id);
    if(!p) throw new Error('扩展不存在：' + id);
    const m = p.manifest || {};
    const manifestText = JSON.stringify(m, null, 2);
    const files = [
      { name:'manifest.json', data:manifestText },
      { name:'plugin.html', data:String(p.html || '') }
    ];
    const filename = PWArchive.safeName(
      String(m.id || id) + '-' + String(m.version || '0') + '.zip', 'plugin.zip');
    PWArchive.download(PWArchive.create(files), filename);
    return {
      ok:true, id:m.id || id, name:m.name || '', version:m.version || '',
      filename, files:['manifest.json', 'plugin.html'],
      bytes:manifestText.length + String(p.html || '').length
    };
  }
  async function installFromManifestUrl(url, source){
    const absolute = new URL(url, location.href).href;
    const { manifest, manifestUrl } = await fetchManifest(absolute);
    const entryUrl = new URL(manifest.entry, manifestUrl).href;
    const html = await fetchText(entryUrl);
    installPlugin(manifest, html, source || manifestUrl);
  }
  async function installFromUrl(input){
    const target = normalizeInstallUrl(input);
    if(target.kind === 'zip'){
      const res = await fetch(target.url, {cache:'no-store'});
      if(!res.ok) throw new Error('下载 ZIP 失败 HTTP ' + res.status);
      await installFromZipBlob(await res.blob(), target.url);
      return;
    }
    if(target.kind === 'github-repo'){
      let lastErr = null;
      for(const branch of ['main','master']){
        try{
          const url = 'https://raw.githubusercontent.com/' + target.owner + '/' + target.repo + '/' + branch + '/plugin.json';
          await installFromManifestUrl(url, input);
          return;
        }catch(err){ lastErr = err; }
      }
      throw lastErr || new Error('仓库根目录没有 plugin.json');
    }
    await installFromManifestUrl(target.url, input);
  }
  async function installFromZipBlob(blob, source){
    const entries = await PWArchive.read(blob);
    const manifests = entries.filter(e => !e.dir && /(^|\/)(manifest|plugin)\.json$/i.test(e.name))
      .sort((a,b) => a.name.split('/').length - b.name.split('/').length);
    if(!manifests.length) throw new Error('ZIP 里没有 manifest.json / plugin.json');
    const mEntry = manifests[0];
    const text = new TextDecoder('utf-8').decode(await mEntry.data()).replace(/^\uFEFF/, '');
    let manifest;
    try{ manifest = JSON.parse(text); }catch(_){ throw new Error('manifest.json 不是有效 JSON'); }
    validateManifest(manifest);
    const dir = mEntry.name.replace(/[^/]*$/, '');
    let entryName = dir + manifest.entry.replace(/^\.?\//, '');
    let e = entries.find(x => x.name === entryName);
    if(!e) e = entries.find(x => x.name.endsWith('/' + manifest.entry) || x.name === manifest.entry);
    if(!e) throw new Error('ZIP 里找不到 entry：' + manifest.entry);
    const html = new TextDecoder('utf-8').decode(await e.data());
    installPlugin(manifest, html, source || '本地 ZIP');
  }

  /* ---------------- 插件页 ---------------- */
  function openPluginCenter(){
    const exist = S.tabs.find(t => t.kind === 'plugins');
    if(exist){ activateTab(exist.id); return; }
    newTab('plugins', '扩展中心');
  }
  function openTool(pluginId, toolId, payload){
    if(pluginId === 'block-library' && typeof PWAssets !== 'undefined' && typeof PWAssets.openBranch === 'function'){
      PWAssets.openBranch('blocks');
      toast('方块素材库已转正为素材库内置「方块卡片」分支');
      return;
    }
    const p = pluginOf(pluginId);
    if(!p){ toast('这个扩展还没有安装'); return; }
    if(p.enabled === false){ toast('扩展「' + p.manifest.name + '」已在扩展中心禁用'); return; }
    const t = tool(pluginId, toolId);
    if(!t){ toast('扩展工具不存在'); return; }
    const cardId = payload && payload.cardId || null;
    const exist = S.tabs.find(x => x.kind === 'plugin' && x.payload &&
      x.payload.pluginId === pluginId && x.payload.toolId === toolId &&
      (cardId ? x.payload.cardId === cardId : !x.payload.cardId));
    if(exist){
      activateTab(exist.id);
      return;
    }
    const tabTitle = (payload && payload.title) || t.title || t.name;
    newTab('plugin', tabTitle, { pluginId, toolId, cardId });
  }

  /* 只有显式声明 network 权限的插件才放宽 connect-src，默认仍然完全断网 */
  function cspMeta(perms){
    const allowNet = Array.isArray(perms) && perms.indexOf('network') >= 0;
    const connect = allowNet ? "connect-src * data: blob:" : "connect-src 'none'";
    return '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: blob: https:; media-src data: blob: https:; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; font-src data:; ' + connect + '; form-action \'none\'; base-uri \'none\';">';
  }
  function injectCSP(html, perms, vendors){
    const csp = cspMeta(perms);
    html = String(html || '');
    /* three.js 这类重型依赖由本体统一提供：插件在 manifest 里写 vendor:["three"] 就行，
       自己不用内联 669KB（那样每个插件都要占一份 localStorage，很容易撑爆）。
       源码在 index.html 启动时 fetch 进 window.__PW_VENDOR_THREE__。 */
    let head = csp;
    const want = Array.isArray(vendors) ? vendors : [];
    if(want.indexOf('three') >= 0 && window.__PW_VENDOR_THREE__){
      head += '<script>' + window.__PW_VENDOR_THREE__ + '</script>';
    }
    if(/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, m => m + head);
    return head + html;
  }
  function apiContext(t, p){
    const hit = t.payload && t.payload.cardId ? findCardAnywhere(t.payload.cardId) : null;
    return Object.assign({
      plugin:{ id:p.manifest.id, name:p.manifest.name, version:p.manifest.version, official:!!p.manifest.official },
      apiVersion:1, theme:S.theme,
      workspace: currentWS() ? { id:currentWS().id, name:currentWS().name } : null,
      workspaces: WS.map(w => ({ id:w.id, name:w.name, count:cardCount(w), assetLibrary:!!w.assetLibrary })),
      card: hit ? { id:hit.card.id, name:hit.card.name, badge:hit.card.badge, create:hit.card.create || null } : null
    }, t._extraContext || {});
  }
  function sendRaw(t, msg, transfer){
    try{ t._pluginFrame.contentWindow.postMessage(msg, '*', transfer || []); }catch(_){}
  }
  function sendEvent(t, type, data){
    sendRaw(t, { __pwPluginHost:1, type, data:data || {} });
  }
  function sendHostReady(t){
    const p = t._virtualPlugin || pluginOf(t.payload && t.payload.pluginId);
    const toolDef = t._virtualTool || (t.payload ? tool(t.payload.pluginId, t.payload.toolId) : null);
    sendRaw(t, {
      __pwPluginHost:1, type:'host-ready',
      plugin:p ? { id:p.manifest.id, name:p.manifest.name, version:p.manifest.version, official:!!p.manifest.official } : null,
      tool:toolDef,
      payload:t.payload || {},
      context:apiContext(t, p || {manifest:{}})
    });
  }
  function attachBuiltinHost(fr, spec){
    const session = {
      _pluginFrame:fr,
      _virtualPlugin:spec.plugin,
      _virtualTool:spec.toolDef || null,
      _builtinAssetHost:true,
      _extraContext:spec.extraContext || null,
      payload:spec.payload || {}
    };
    attachedHosts.set(fr, session);
    return session;
  }
  function detachBuiltinHost(fr){
    attachedHosts.delete(fr);
  }
  function mount(t, host){
    const p = pluginOf(t.payload && t.payload.pluginId);
    const pane = document.createElement('div');
    pane.className = 'ed-pane plugin-pane on';
    pane.dataset.tab = t.id;
    if(!p || !p.html){
      pane.innerHTML = '<div class="plugin-missing">扩展没有安装或已被删除。<br><button class="btn pri" onclick="PWPlugins.openPluginCenter()">打开扩展中心</button></div>';
      host.appendChild(pane);
      t._pane = pane;
      return;
    }
    const fr = document.createElement('iframe');
    fr.className = 'plugin-frame';
    fr.setAttribute('sandbox', 'allow-scripts allow-downloads');
    fr.setAttribute('title', p.manifest.name);
    fr.srcdoc = injectCSP(p.html, (p.manifest && p.manifest.permissions) || [], (p.manifest && p.manifest.vendor) || []);
    pane.appendChild(fr);
    host.appendChild(pane);
    t._pane = pane; t._frame = fr; t._pluginFrame = fr;
    fr.addEventListener('load', () => sendHostReady(t));
  }

  /* ---------------- 宿主 API ---------------- */
  function need(p, perm){
    const perms = (p && p.manifest && p.manifest.permissions) || [];
    if(!perms.includes(perm)) throw new Error('插件没有声明权限：' + perm);
  }
  function parseCardThumb(card){
    if(card.thumb) return card.thumb;
    if(card.full) return card.full;
    if(card.create && Array.isArray(card.create.slots)){
      const s = card.create.slots.find(x => x.data && !/connected|ct/i.test(x.kind || ''));
      if(s) return s.data;
      if(card.create.slots[0]) return card.create.slots[0].data;
    }
    return null;
  }
  function addCards(params){
    const cards = Array.isArray(params.cards) ? params.cards.slice(0, 500) : [];
    if(!cards.length) throw new Error('没有要导入的卡片');
    let payloadSize = 0;
    try{ payloadSize = JSON.stringify(cards).length; }catch(_){}
    if(payloadSize > 4 * 1024 * 1024) throw new Error('本次导入体积过大，请减少方块族/纹理数量后分批导入');
    let ws = params.workspaceId ? WS.find(w => w.id === params.workspaceId) : null;
    if(!ws && params.workspaceName){
      ws = WS.find(w => w.name === params.workspaceName);
      if(!ws){
        ws = { id:uidWs(), name:String(params.workspaceName).slice(0,60), cats:[] };
        WS.push(ws);
      }
    }
    if(!ws) ws = currentWS();
    if(!ws) throw new Error('没有可用工作区');
    S.wsId = ws.id; S.folder = null;
    let cat = ws.cats.find(c => c.name === (params.categoryName || '方块'));
    if(!cat){ cat = { id:uidWs(), name:String(params.categoryName || '方块').slice(0,60), open:true, cards:[] }; ws.cats.push(cat); }
    let folder = null;
    if(params.folderName){
      folder = cat.cards.find(c => c.type === 'folder' && c.name === params.folderName);
      if(!folder){
        folder = { id:'f'+Date.now().toString(36)+Math.random().toString(36).slice(2,5), name:String(params.folderName).slice(0,60), type:'folder', badge:'文件夹', meta:'文件夹 · 0 项', cards:[] };
        cat.cards.push(folder);
      }
    }
    const ids = [];
    cards.forEach(raw => {
      if(!raw || !raw.name) return;
      const c = normCard(raw);
      const thumb = parseCardThumb(c);
      if(!c.thumb && thumb) c.thumb = thumb;
      if(!c.full && thumb) c.full = thumb;
      if(findCardAnywhere(c.id)) c.id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
      (folder ? folder.cards : cat.cards).unshift(c);
      ids.push(c.id);
    });
    saveData();
    renderWorkspaces();
    if($('#catList')) refreshList();
    renderStatus();
    return { workspaceId:ws.id, categoryId:cat.id, added:ids.length, cards:ids };
  }
  function getCard(id){
    const hit = findCardAnywhere(id);
    if(!hit) return null;
    return { card:JSON.parse(JSON.stringify(hit.card)), workspace:{ id:hit.ws.id, name:hit.ws.name } };
  }
  function updateCard(params){
    const hit = params && params.id ? findCardAnywhere(params.id) : null;
    if(!hit || !hit.card) throw new Error('工作区里找不到这张卡片');
    const c = hit.card;
    if(params.thumb) c.thumb = params.thumb;
    if(params.full && params.full !== c.full){
      c.full = params.full;
      delete c.animDoc;
    }
    if(params.meta) c.meta = params.meta;
    if(c.create && Array.isArray(params.slots)) c.create.slots = params.slots;
    if(c.create && Array.isArray(params.branches)) c.create.branches = params.branches;
    if(params.armor && typeof params.armor === 'object') c.armor = params.armor;
    if(params.pluginData && typeof params.pluginData === 'object'){
      const size = JSON.stringify(params.pluginData).length;
      if(size > 256 * 1024) throw new Error('pluginData 超过 256KB');
      c.pluginData = params.pluginData;
    }
    c.updatedAt = Date.now();
    saveData();
    renderWorkspaces();
    if($('#catList')) refreshList();
    renderStatus();
    return { ok:true, id:c.id };
  }
  function listCards(params){
    params = params || {};
    const only = String(params.only || '');
    const limit = Math.min(3000, Math.max(1, +params.limit || 1200));
    const withThumb = !!params.withThumb;
    const out = [];
    const wsList = params.workspaceId
      ? WS.filter(w => w.id === params.workspaceId)
      : params.current ? [currentWS()].filter(Boolean) : WS;
    const walk = (w, cat, cards) => {
      for(const c of (cards || [])){
        if(out.length >= limit) return;
        if(c.type === 'folder'){ if(Array.isArray(c.cards)) walk(w, cat, c.cards); continue; }
        if(only === 'anim' && !isTextureAnimation(c)) continue;
        if(only === 'image' && !(c.full || c.thumb)) continue;
        if(only === 'create' && !c.create) continue;
        out.push({
          id:c.id, name:c.name, meta:c.meta || '', badge:c.badge || '',
          anim:isTextureAnimation(c), texSize:c.texSize || null,
          kind:c.create ? 'create' : c.armor ? 'armor' : c.composite ? 'composite' : c.block ? 'block' : c.ctex ? 'ctex' : c.anim ? 'anim' : 'tex',
          thumb:withThumb ? (c.thumb || null) : null,
          workspace:{ id:w.id, name:w.name }, category:cat.name
        });
      }
    };
    for(const w of wsList){
      for(const cat of (w.cats || [])) walk(w, cat, cat.cards);
    }
    return { total:out.length, truncated:out.length >= limit, cards:out };
  }
  function listLibrary(){
    return {
      current: currentWS() ? { id:currentWS().id, name:currentWS().name } : null,
      workspaces: WS.map(w => ({
        id:w.id, name:w.name, count:cardCount(w), assetLibrary:!!w.assetLibrary,
        cats:w.cats.map(c => ({ id:c.id, name:c.name, count:c.cards.length }))
      }))
    };
  }
  function ensureWorkspace(params){
    let ws = params.workspaceId ? WS.find(w => w.id === params.workspaceId) : null;
    if(!ws && params.name) ws = WS.find(w => w.name === params.name);
    if(!ws){
      ws = { id:uidWs(), name:String(params.name || '插件导入').slice(0,60), cats:[] };
      WS.push(ws);
      saveData(); renderWorkspaces();
    }
    return { id:ws.id, name:ws.name };
  }
  function registerArchive(entries, sessions){
    const id = 'a' + (++archiveSeq);
    const byName = new Map();
    for(const entry of entries){
      if(!entry.dir && !byName.has(entry.name)) byName.set(entry.name, entry);
    }
    sessions.set(id, { byName });
    // 各官方工具保留当前输入和上一个包；普通 ZIP 会话仍按原有上限处理。
    const max = sessions === archives ? 3 : 2;
    while(sessions.size > max) sessions.delete(sessions.keys().next().value);
    return { archiveId:id, entries:[...byName.values()].map(({name, size, method}) => ({name, size, method})) };
  }
  function zipInputBuffer(input){
    if(input instanceof ArrayBuffer) return input;
    /* 插件可能传 Uint8Array 视图；必须按 byteOffset/byteLength 截取，不能把整个底层 buffer 当 ZIP。 */
    if(ArrayBuffer.isView(input)) return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
    if(input && typeof input.arrayBuffer === 'function') return input.arrayBuffer();
    throw new Error('ZIP 数据格式不正确');
  }
  async function zipRead(params){
    const input = params.buffer;
    if(input == null) throw new Error('缺少 ZIP 数据');
    const declared = input instanceof ArrayBuffer ? input.byteLength
      : ArrayBuffer.isView(input) ? input.byteLength
      : (typeof input.size === 'number' ? input.size : null);
    if(declared != null && declared > ZIP_MAX_INPUT_BYTES) throw new Error('ZIP 文件超过大小限制（最大 256 MiB）');
    const buf = await zipInputBuffer(input);
    if(!buf.byteLength) throw new Error('缺少 ZIP 数据');
    if(buf.byteLength > ZIP_MAX_INPUT_BYTES) throw new Error('ZIP 文件超过大小限制（最大 256 MiB）');
    const entries = await PWArchive.read(buf, {
      maxEntries: ZIP_MAX_ENTRIES,
      maxCentralDirBytes: ZIP_MAX_CENTRAL_DIR_BYTES
    });
    return registerArchive(entries, archives);
  }
  function packApiUnavailable(message){
    const err = new Error(message);
    err.code = PACK_API_UNAVAILABLE;
    return err;
  }
  function localPackKind(p){
    const source = p.source;
    if(p.manifest.id === 'block-library' && source === 'plugins/block-library/manifest.json') return 'blocks';
    if(p.manifest.id === 'create-texture' && (source === 'plugin.json' || source === 'plugins/create-texture/manifest.json')) return 'create';
    /* 来源不可用是「API 不可用」而不是包损坏；前端只应据此回退旧 zip.read。 */
    throw packApiUnavailable('当前扩展安装来源不支持自动保存的本地内容包');
  }
  async function localPackCall(t, p, method, params){
    need(p, 'zip.read');
    if(typeof PWPackConvert === 'undefined' || typeof PWLocalPacks === 'undefined'){
      throw packApiUnavailable('本地内容包模块不可用');
    }
    const kind = localPackKind(p);
    if(!localPackSessions.has(t)) localPackSessions.set(t, new Map());
    const sessions = localPackSessions.get(t);
    if(method === 'pack.prepare'){
      const {blob, entries} = await PWPackConvert.convert(kind, params.buffer, {
        maxOutputBytes:PWLocalPacks.MAX_BYTES, verifyCRC:true
      });
      const result = registerArchive(entries, sessions);
      Object.assign(sessions.get(result.archiveId), {blob, name:params.name});
      return result;
    }
    if(method === 'pack.persist'){
      const pending = sessions.get(params.archiveId);
      if(!pending?.blob) throw new Error('没有待保存的归档，请重新选择');
      if(!pending.saving) pending.saving = PWLocalPacks.save(kind, pending.name, pending.blob)
        .then(saved => {
          if(!saved || !saved.id) throw new Error('本地内容包保存失败');
          delete pending.blob;
          return saved;
        })
        .finally(() => { delete pending.saving; });
      return pending.saving;
    }
    if(method === 'pack.restore'){
      const pack = await PWLocalPacks.latest(kind);
      if(!pack) return null;
      const {id, name, size, updatedAt} = pack;
      return {...registerArchive(pack.entries, sessions), id, name, size, updatedAt};
    }
    throw new Error('未知内容包操作');
  }
  async function readZipBatch(params, limit, decode, tab, guard){
    const archive = (localPackSessions.get(tab)?.get(params.archiveId) || archives.get(params.archiveId))?.byName;
    if(!archive) throw new Error('ZIP 会话已过期，请重新载入资源包');
    const names = Array.isArray(params.names) ? params.names.slice(0, limit) : [];
    const maxEntryBytes = guard ? guard.maxEntryBytes : Infinity;
    const maxTotalBytes = guard ? guard.maxTotalBytes : Infinity;
    const wanted = [];
    let totalBytes = 0;
    /* 先按目录声明大小做协议总额预检，避免边读边超限后才失败。 */
    for(const name of names){
      const entry = archive.get(name);
      if(!entry || entry.dir) continue;
      const size = Number(entry.size);
      if(!Number.isFinite(size) || size < 0) throw new Error('ZIP 条目大小无效：' + name);
      if(size > maxEntryBytes) throw new Error('ZIP 条目超过单次读取上限：' + name);
      totalBytes += size;
      if(totalBytes > maxTotalBytes) throw new Error('ZIP 单次读取总量超过上限');
      wanted.push({ entry, size });
    }
    const out = Object.create(null);
    const batchSize = 12;
    for(let i = 0; i < wanted.length; i += batchSize){
      const batch = wanted.slice(i, i + batchSize);
      const values = await Promise.all(batch.map(async item => {
        try{ return decode(await item.entry.data(item.size), item.entry.name); }catch(_){}
      }));
      for(let j = 0; j < batch.length; j++){
        if(values[j] !== undefined) out[batch[j].entry.name] = values[j];
      }
    }
    return out;
  }
  function zipTextBatch(params, tab){
    const dec = new TextDecoder('utf-8');
    return readZipBatch(params, 5000, bytes => dec.decode(bytes).replace(/^\uFEFF/, ''), tab, ZIP_TEXT_BATCH_LIMIT);
  }
  function zipDataURLs(params, tab){
    return readZipBatch(params, 500, (bytes, name) => {
      const mime = /\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : 'application/octet-stream';
      return PWArchive.bytesDataURL(bytes, mime);
    }, tab, ZIP_DATA_BATCH_LIMIT);
  }
  function isLocalPackApiUrl(url){
    if(!url || typeof url.pathname !== 'string') return false;
    let path = url.pathname;
    try{ path = decodeURIComponent(path); }catch(_){}
    path = path.replace(/\\/g, '/').toLowerCase();
    const parts = [];
    for(const part of path.split('/')){
      if(!part || part === '.') continue;
      if(part === '..'){ parts.pop(); continue; }
      parts.push(part);
    }
    const normalized = '/' + parts.join('/');
    return normalized === '/api/local-packs' || normalized.startsWith('/api/local-packs/');
  }
  async function netFetch(params){
    const raw = String(params.url || '').trim();
    if(!raw) throw new Error('缺少 URL');
    let url;
    try{ url = new URL(raw, location.href); }
    catch(_){ throw new Error('URL 格式不正确'); }
    if(url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只允许 http / https 地址');
    if(isLocalPackApiUrl(url)) throw new Error('不能通过 net.fetch 读取本机本地内容包接口');
    const max = Math.min(128 * 1024 * 1024, Math.max(1, +params.maxBytes || 64 * 1024 * 1024));
    const res = await fetch(url.href, { cache:'no-store' });
    /* 跟随重定向后再校验最终 URL，防止用第三方地址 302 到本地内容包接口。 */
    let finalUrl = null;
    try{ finalUrl = new URL(res.url || url.href); }catch(_){}
    if(finalUrl && isLocalPackApiUrl(finalUrl)) throw new Error('不能通过 net.fetch 读取本机本地内容包接口');
    if(!res.ok) throw new Error('HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    if(buf.byteLength > max) throw new Error('文件超过大小限制');
    return { buffer:buf, size:buf.byteLength, url:url.href };
  }
  function storageKey(id){ return 'pixelWorkshop_plugin_' + id; }
  function storageGet(t){
    try{ return JSON.parse(localStorage.getItem(storageKey(t.payload.pluginId)) || 'null'); }
    catch(_){ return null; }
  }
  function storageSet(t, value){
    try{ localStorage.setItem(storageKey(t.payload.pluginId), JSON.stringify(value)); return true; }
    catch(_){ return false; }
  }
  function temporaryBlockCard(raw){
    const bad = () => { throw new Error('临时方块的数据不完整或包含不支持的模型字段'); };
    const record = value => value && typeof value === 'object' && !Array.isArray(value);
    let data;
    try{
      const json = JSON.stringify(raw);
      if(json.length > 4 * 1024 * 1024) throw new Error('size');
      data = JSON.parse(json);
    }catch(_){ throw new Error('临时方块的素材过大或无法读取'); }
    const block = data?.block;
    if(!record(block) || !record(block.textures) || typeof data.name !== 'string') bad();
    const keyOK = key => /^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(key) && !Object.hasOwn(Object.prototype, key) && key !== 'prototype';
    const model = block.model;
    if(typeof model !== 'string' || !keyOK(model)) bad();
    const textures = Object.entries(block.textures);
    if(!textures.length || textures.length > 256 || textures.some(([key, url]) => !keyOK(key) || !temporaryImageData(url))) bad();
    const mcmeta = Object.fromEntries(Object.entries(record(block.mcmeta) ? block.mcmeta : {})
      .filter(([key, value]) => Object.hasOwn(block.textures, key) && record(value)));
    let custom = null;
    if(model === 'custom'){
      const source = block.custom;
      if(!record(source) || !Array.isArray(source.elements) || !source.elements.length || source.elements.length > 2048) bad();
      const vector = (value, length) => Array.isArray(value) && value.length === length && value.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6);
      const elements = source.elements.map(el => {
        if(!record(el) || !vector(el.from, 3) || !vector(el.to, 3) || !record(el.faces)) bad();
        const faces = Object.fromEntries(Object.entries(el.faces).map(([direction, face]) => {
          if(!['north','south','west','east','up','down'].includes(direction) || !record(face) ||
            typeof face.texture !== 'string' || !face.texture.startsWith('#') || !Object.hasOwn(block.textures, face.texture.slice(1))) bad();
          const out = { texture:face.texture };
          if(vector(face.uv, 4)) out.uv = face.uv;
          if([90,180,270].includes(face.rotation)) out.rotation = face.rotation;
          if(Number.isInteger(face.tintindex)) out.tintindex = face.tintindex;
          return [direction, out];
        }));
        if(!Object.keys(faces).length) bad();
        const result = {from:el.from, to:el.to, faces};
        if(el.shade === false) result.shade = false;
        if(el.rotation){
          const {axis, angle, origin, rescale} = el.rotation;
          if(!['x','y','z'].includes(axis) || !Number.isFinite(angle) || !vector(origin, 3)) bad();
          result.rotation = {axis, angle, origin, rescale:rescale === true};
        }
        return result;
      });
      const references = Object.fromEntries(Object.entries(record(source.textures) ? source.textures : {})
        .filter(([key, path]) => Object.hasOwn(block.textures, key) && typeof path === 'string' && /^[a-z0-9_\-.:/]{1,240}$/i.test(path)));
      custom = { name:'自定义模型', elements, textures:references };
    }
    return {
      name:data.name.trim().slice(0, 100) || '方块', badge:'方块', meta:'方块 · 临时',
      block:{model, custom, textures:Object.fromEntries(textures), mcmeta},
      thumb:temporaryImageData(data.thumb) ? data.thumb : undefined
    };
  }
  async function editTemporary(t, p, params){
    need(p, 'library.read');
    const stillCurrent = () => t._builtinAssetHost
      ? (activeTab()?.kind === 'assets' && !!t._pluginFrame?.isConnected)
      : (activeTab() === t && !!t._pluginFrame?.isConnected && pluginOf(t.payload.pluginId) === p && p.enabled !== false);
    if(!stillCurrent()) throw new Error('请在当前素材扩展中打开临时编辑');
    if(params.card){
      openTemporaryCard('block', temporaryBlockCard(params.card));
      return true;
    }
    if(!temporaryImageData(params.data)) throw new Error('临时编辑只接受内嵌图片');
    const name = typeof params.name === 'string' ? params.name : '纹理';
    return !!await openTemporaryTexture({name, url:params.data, mcmeta:params.mcmeta, anim:params.anim === true, stillCurrent});
  }
  async function apiCall(t, method, params){
    const p = t._virtualPlugin || pluginOf(t.payload.pluginId);
    if(!p) throw new Error('扩展不存在');
    if(method === 'context.get') return apiContext(t, p);
    if(method === 'toast'){ toast(String(params.message || '')); return true; }
    if(method === 'log'){ console.log('[plugin:' + p.manifest.id + ']', ...(params.args || [])); return true; }
    if(method === 'library.list'){ need(p, 'library.read'); return listLibrary(); }
    if(method === 'library.listCards'){ need(p, 'library.read'); return listCards(params); }
    if(method === 'library.getCard'){ need(p, 'library.read'); return getCard(params.id); }
    if(method === 'library.addCards'){ need(p, 'library.write'); return addCards(params); }
    if(method === 'library.updateCard'){ need(p, 'library.write'); return updateCard(params); }
    if(method === 'entity.listProfiles'){
      need(p, 'library.read');
      if(typeof PWEntityProfiles === 'undefined') throw new Error('实体类型扩展模块未加载');
      return { profiles:PWEntityProfiles.list() };
    }
    if(method === 'entity.registerProfile'){
      need(p, 'library.write');
      if(typeof PWEntityProfiles === 'undefined') throw new Error('实体类型扩展模块未加载');
      return PWEntityProfiles.register(params.profile, p.manifest.id, { persist:params.persist !== false });
    }
    if(method === 'entity.removeProfile'){
      need(p, 'library.write');
      if(typeof PWEntityProfiles === 'undefined') throw new Error('实体类型扩展模块未加载');
      return { ok:PWEntityProfiles.remove(params.id, p.manifest.id) };
    }
    if(method === 'create.editTexture'){
      need(p, 'library.write');
      if(typeof openCreatePaint !== 'function') throw new Error('画布编辑接口不可用');
      openCreatePaint(t, params);
      return true;
    }
    if(method === 'plugins.openTool'){
      openTool(params.pluginId || p.manifest.id, params.toolId || 'create-blocks', params.payload || {});
      return true;
    }
    if(method === 'workspace.create'){ need(p, 'library.write'); return ensureWorkspace(params); }
    if(method === 'pack.prepare' || method === 'pack.persist' || method === 'pack.restore') return localPackCall(t, p, method, params);
    if(method === 'zip.read'){ need(p, 'zip.read'); return zipRead(params); }
    if(method === 'zip.textBatch'){ need(p, 'zip.read'); return zipTextBatch(params, t); }
    if(method === 'zip.dataURLs'){ need(p, 'zip.read'); return zipDataURLs(params, t); }
    if(method === 'net.fetch'){ need(p, 'network'); return netFetch(params); }
    if(method === 'assets.editTemporary') return editTemporary(t, p, params);
    if(method === 'assets.fetchTextures'){
      need(p, 'library.read');
      if(typeof PWAssets === 'undefined' || !PWAssets.resolveTextures) return { textures:{} };
      return { textures: await PWAssets.resolveTextures(params.paths, params.refresh === true) };
    }
    if(method === 'assets.syncTextures'){
      need(p, 'library.write');
      if(typeof PWAssets === 'undefined' || !PWAssets.importPluginTextures) throw new Error('素材库模块不可用');
      return await PWAssets.importPluginTextures(params.items || []);
    }
    if(method === 'assets.openLibrary'){
      if(typeof PWAssets !== 'undefined' && PWAssets.open) PWAssets.open(params && params.branch);
      return true;
    }
    if(method === 'assets.listBranches'){
      if(typeof PWAssets === 'undefined' || !PWAssets.branches) return { branches:[], active:'textures' };
      return { branches:PWAssets.branches(), active:PWAssets.activeBranch() };
    }
    if(method === 'download'){
      need(p, 'download');
      const bytes = PWArchive.dataURLBytes('data:' + (params.mime || 'application/octet-stream') + ';base64,' + (params.base64 || ''));
      PWArchive.download(new Blob([bytes], {type:params.mime || 'application/octet-stream'}), params.filename || 'plugin-download');
      return true;
    }
    if(method === 'structure.writeLitematic'){
      /* 插件 iframe 是 opaque origin（sandbox 无 allow-same-origin），拿不到 window.PWStructure，
         所以由宿主代跑；字节走 base64 回传（Uint8Array 不能直接过 postMessage 的便利序列化）。 */
      need(p, 'download');
      if(typeof PWStructure === 'undefined' || !PWStructure.writeLitematic){
        throw new Error('结构导出模块未加载（structure-nbt.js）');
      }
      const bytes = await PWStructure.writeLitematic(params || {});
      let bin = '';
      const CH = 0x8000;
      for(let i = 0; i < bytes.length; i += CH){
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      }
      return { ok:true, bytes:bytes.length, base64:btoa(bin) };
    }
    if(method === 'zip.create'){
      need(p, 'download');
      const list = Array.isArray(params.files) ? params.files.slice(0, 8000) : [];
      if(!list.length) throw new Error('没有要打包的文件');
      let total = 0;
      const files = list.map(f => {
        const bytes = PWArchive.dataURLBytes('data:application/octet-stream;base64,' + (f.base64 || ''));
        total += bytes.length;
        return { name:f.name, data:bytes };
      });
      if(total > 100 * 1024 * 1024) throw new Error('打包文件超过 100 MB');
      PWArchive.download(PWArchive.create(files), params.filename || 'plugin-bundle.zip');
      return { files:files.length, bytes:total };
    }
    if(method === 'storage.get') return storageGet(t);
    if(method === 'storage.set') return storageSet(t, params.value);
    const unknown = new Error('未知 API：' + method);
    unknown.code = API_UNAVAILABLE;
    throw unknown;
  }
  /* ---------------- AI 只读预览宿主 ----------------
     预览 iframe 和正式插件一样是 opaque origin，但只开放只读 API。
     写操作统一报「预览模式只读」，避免 AI 生成的草稿在预览阶段改仓库。 */
  const PREVIEW_WRITE_METHODS = new Set([
    'library.addCards', 'library.updateCard', 'entity.registerProfile', 'entity.removeProfile',
    'create.editTexture', 'workspace.create',
    'assets.syncTextures', 'storage.set', 'download', 'zip.create',
    'structure.writeLitematic', 'plugins.openTool'
  ]);
  function previewNeed(manifest, permission){
    const perms = (manifest && Array.isArray(manifest.permissions)) ? manifest.permissions : [];
    if(perms.indexOf(permission) < 0) throw new Error('插件没有声明权限：' + permission);
  }
  function previewContext(manifest){
    const m = manifest || {};
    const ws = (typeof currentWS === 'function') ? currentWS() : null;
    return {
      plugin:{
        id:String(m.id || 'preview'), name:String(m.name || '插件预览'),
        version:String(m.version || ''), official:false
      },
      apiVersion:1,
      theme:(typeof S !== 'undefined' ? S.theme : 'grass'),
      workspace:ws ? { id:ws.id, name:ws.name } : null,
      workspaces:(typeof WS !== 'undefined' && Array.isArray(WS))
        ? WS.map(w => ({ id:w.id, name:w.name, count:(typeof cardCount === 'function' ? cardCount(w) : 0), assetLibrary:!!w.assetLibrary }))
        : [],
      card:null,
      preview:true
    };
  }
  function previewApi(method, params, manifest){
    params = params || {};
    const m = (manifest && typeof manifest === 'object') ? manifest : {};
    if(method === 'context.get') return previewContext(m);
    if(method === 'toast'){ toast(String(params.message || '')); return true; }
    if(method === 'log'){
      console.log('[plugin-preview]', ...(Array.isArray(params.args) ? params.args : []));
      return true;
    }
    if(method === 'library.list'){ previewNeed(m, 'library.read'); return listLibrary(); }
    if(method === 'library.listCards'){ previewNeed(m, 'library.read'); return listCards(params); }
    if(method === 'library.getCard'){ previewNeed(m, 'library.read'); return getCard(params.id); }
    if(method === 'entity.listProfiles'){
      previewNeed(m, 'library.read');
      if(typeof PWEntityProfiles === 'undefined') return { profiles:[] };
      return { profiles:PWEntityProfiles.list() };
    }
    if(method === 'assets.fetchTextures'){
      previewNeed(m, 'library.read');
      if(typeof PWAssets === 'undefined' || !PWAssets.resolveTextures) return { textures:{} };
      return Promise.resolve(PWAssets.resolveTextures(params.paths, params.refresh === true))
        .then(textures => ({ textures }));
    }
    if(method === 'zip.read'){ previewNeed(m, 'zip.read'); return zipRead(params); }
    if(method === 'zip.textBatch'){ previewNeed(m, 'zip.read'); return zipTextBatch(params); }
    if(method === 'zip.dataURLs'){ previewNeed(m, 'zip.read'); return zipDataURLs(params); }
    if(PREVIEW_WRITE_METHODS.has(method)) throw new Error('预览模式只读');
    throw new Error('预览模式只读：预览宿主不支持 ' + String(method || ''));
  }
  async function handleApi(t, d){
    const respond = (ok, result, error, code) => sendRaw(t, {
      __pwPluginHost:1, type:'api-result', requestId:d.requestId, ok, result, error:error || null, code:code || null
    });
    try{
      const result = await apiCall(t, d.method, d.params || {});
      respond(true, result);
    }catch(err){
      respond(false, null, err && err.message ? err.message : String(err), err && err.code || null);
    }
  }
  window.addEventListener('message', e => {
    const d = e.data;
    if(!d || d.__pwPluginHost !== 1) return;
    let t = S.tabs.find(x => x.kind === 'plugin' && x._pluginFrame && x._pluginFrame.contentWindow === e.source);
    if(!t){
      for(const [fr, session] of attachedHosts.entries()){
        if(!fr.isConnected){ attachedHosts.delete(fr); continue; }
        if(fr.contentWindow === e.source){ t = session; break; }
      }
    }
    if(!t) return;
    if(d.type === 'ready'){ sendHostReady(t); return; }
    if(d.type === 'api'){ handleApi(t, d); }
  });

  /* ---------------- 扩展中心 ---------------- */
  function settingsRowHTML(){
    const all = list(), active = all.filter(p => p.enabled).length;
    return '<div class="opt" data-set="plugins"><div class="oi">' + iconSVG('box',16) + '</div>' +
      '<div class="ot"><b>扩展中心</b><span>已安装 ' + all.length + ' 个 · 已启用 ' + active + ' 个</span>' +
      '<i class="ost">官方可选扩展 / GitHub / 本地 ZIP</i></div><span class="sc-manage">管理 ›</span></div>';
  }
  function officialHTML(){
    return officialCatalog.map(item => {
      const p = installed[item.id];
      const state = p ? (p.enabled ? '已启用' : '已禁用') : '未安装';
      return `<div class="pl-row">
        <div class="pl-ico">${iconSVG(item.icon || 'box', 20)}</div>
        <div class="pl-info"><b>${esc(item.name)}<em class="pl-badge">官方可选</em></b><span>${esc(item.description)}</span></div>
        <div class="pl-state">${state}</div>
        <div class="pl-actions">
          ${p ? `<button class="btn sm" data-pl-open="${esc(item.id)}">打开</button>
                 <button class="btn sm" data-pl-toggle="${esc(item.id)}">${p.enabled ? '禁用' : '启用'}</button>
                 <button class="btn sm" data-pl-update="${esc(item.id)}">重装</button>
                 <button class="btn sm danger" data-pl-remove="${esc(item.id)}">卸载</button>`
              : `<button class="btn sm pri" data-pl-install-official="${esc(item.id)}">安装</button>`}
        </div>
      </div>`;
    }).join('');
  }
  function installedHTML(){
    const arr = list();
    if(!arr.length) return '<div class="pl-empty">还没有安装可选扩展。安装后会出现在左侧「工具」里。</div>';
    return arr.map(p => {
      const m = p.manifest;
      return `<div class="pl-row">
        <div class="pl-ico">${iconSVG(m.icon || 'box', 20)}</div>
        <div class="pl-info"><b>${esc(m.name)}<em class="pl-badge${m.official ? '' : ' third'}">${m.official ? '官方' : '第三方'}</em></b>
          <span>v${esc(m.version)} · ${esc(p.source || '本地')}</span></div>
        <div class="pl-state">${p.enabled ? '已启用' : '已禁用'}</div>
        <div class="pl-actions">
          <button class="btn sm" data-pl-open="${esc(m.id)}">打开</button>
          <button class="btn sm" data-pl-toggle="${esc(m.id)}">${p.enabled ? '禁用' : '启用'}</button>
          <button class="btn sm danger" data-pl-remove="${esc(m.id)}">卸载</button>
        </div>
      </div>`;
    }).join('');
  }
  function mountCenter(t, host){
    const pane = document.createElement('div');
    pane.className = 'ed-pane plugin-center-pane on';
    pane.dataset.tab = t.id;
    pane.innerHTML = `
    <div class="plugin-center-page">
      <div class="content-head rec-head">
        <div class="crumbs"><b>扩展中心</b><span>官方可选 · GitHub · 本地 ZIP · 沙箱运行</span></div>
        <div class="tools"><button class="btn sm" id="plLocal">导入本地 ZIP</button></div>
      </div>
      <div class="scroll pl-scroll">
        <section class="pl-install">
          <h3>从 GitHub 安装</h3>
          <div class="pl-url-row">
            <input id="plUrl" placeholder="https://github.com/owner/repo 或 raw plugin.json / .zip 地址" spellcheck="false">
            <button class="btn pri" id="plUrlGo">安装</button>
          </div>
          <p>支持仓库根目录的 <code>plugin.json</code>、raw 文件地址、release ZIP 或本地 ZIP。安装前会显示权限。</p>
        </section>
        <section class="pl-section"><div class="pl-section-head"><h3>官方可选扩展</h3><span>按需安装，不进入核心包</span></div><div id="plOfficial">${officialHTML()}</div></section>
        <section class="pl-section"><div class="pl-section-head"><h3>已安装</h3><span>可在左侧「工具」里打开</span></div><div id="plInstalled">${installedHTML()}</div></section>
        <p class="pl-note">插件运行在独立 sandbox iframe 中，不能直接操作主页面或 localStorage。扩展被禁用后，工具入口和插件标签页会同步关闭。</p>
      </div>
      <input type="file" id="plFile" accept=".zip,application/zip" hidden>
    </div>`;
    host.appendChild(pane);
    t._pane = pane; centerPane = pane;
    bindCenter(pane);
  }
  function renderCenter(pane){
    if(!pane) return;
    const o = pane.querySelector('#plOfficial'), i = pane.querySelector('#plInstalled');
    if(o) o.innerHTML = officialHTML();
    if(i) i.innerHTML = installedHTML();
    const row = document.querySelector('[data-set="plugins"] .ot span');
    if(row){
      const all = list(), active = all.filter(p => p.enabled).length;
      row.textContent = '已安装 ' + all.length + ' 个 · 已启用 ' + active + ' 个';
    }
  }
  function closePluginTabs(id){
    S.tabs.filter(t => t.kind === 'plugin' && t.payload && t.payload.pluginId === id)
      .forEach(t => closeTab(t.id, true));
  }
  function setEnabled(id, on){
    const p = pluginOf(id);
    if(!p) return;
    p.enabled = !!on;
    save();
    if(!on) closePluginTabs(id);
    refresh();
    if(centerPane) renderCenter(centerPane);
    toast(on ? '已启用扩展：' + p.manifest.name : '已禁用扩展：' + p.manifest.name);
  }
  function remove(id, options){
    const p = pluginOf(id);
    if(!p) return { ok:false, error:'扩展不存在：' + id };
    const doRemove = () => {
      delete installed[id];
      if(!save({ quiet:true })){
        installed[id] = p;
        toast('卸载失败：浏览器本地存储不可用');
        return { ok:false, error:'卸载失败：浏览器本地存储不可用' };
      }
      closePluginTabs(id);
      refresh();
      if(centerPane) renderCenter(centerPane);
      toast('已卸载扩展');
      return { ok:true, id, name:(p.manifest && p.manifest.name) || id };
    };
    /* AI 工具已经走过 destructive 同意，可直接卸载；普通 UI 仍弹确认框 */
    if(options && options.confirm === false) return doRemove();
    confirmDialog('卸载扩展', '确定卸载「' + p.manifest.name + '」？不会删除插件导入的仓库内容。', '卸载', doRemove);
    return { ok:true, id, requiresConfirm:true };
  }
  function installOfficial(id){
    const item = officialCatalog.find(x => x.id === id);
    if(!item) return;
    installFromManifestUrl(item.source, item.source).catch(err => {
      toast('安装失败：' + err.message);
      console.error(err);
    });
  }
  function bindCenter(pane){
    const q = s => pane.querySelector(s);
    q('#plLocal').onclick = () => q('#plFile').click();
    q('#plFile').onchange = async e => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if(!f) return;
      try{ await installFromZipBlob(f, '本地 ZIP'); if(centerPane) renderCenter(centerPane); }
      catch(err){ toast('安装失败：' + err.message); }
    };
    q('#plUrlGo').onclick = async () => {
      const input = q('#plUrl');
      const btn = q('#plUrlGo');
      btn.disabled = true; btn.textContent = '安装中…';
      try{ await installFromUrl(input.value); input.value = ''; }
      catch(err){ toast('安装失败：' + err.message); }
      finally{ btn.disabled = false; btn.textContent = '安装'; if(centerPane) renderCenter(centerPane); }
    };
    q('#plUrl').addEventListener('keydown', e => { if(e.key === 'Enter') q('#plUrlGo').click(); });
    pane.addEventListener('click', e => {
      const btn = e.target.closest('button');
      if(!btn) return;
      const inst = btn.dataset.plInstallOfficial;
      const open = btn.dataset.plOpen;
      const tog = btn.dataset.plToggle;
      const upd = btn.dataset.plUpdate;
      const rem = btn.dataset.plRemove;
      if(inst){ installOfficial(inst); return; }
      if(open){
        const p = pluginOf(open);
        if(p && p.manifest.tools && p.manifest.tools[0]) openTool(open, p.manifest.tools[0].id);
        return;
      }
      if(tog){ setEnabled(tog, !isEnabled(tog)); return; }
      if(upd){
        const item = officialCatalog.find(x => x.id === upd);
        if(item) installFromManifestUrl(item.source, item.source).catch(err => toast('重装失败：' + err.message));
        return;
      }
      if(rem){ remove(rem); return; }
    });
  }

  async function syncOfficialUpdates(){
    for(const item of officialCatalog){
      const old = installed[item.id];
      if(!old) continue;
      if(old.source !== item.source && !(old.manifest && old.manifest.official)) continue;
      try{
        const absolute = new URL(item.source, location.href).href;
        const { manifest, manifestUrl } = await fetchManifest(absolute);
        if(String(manifest.version) === String(old.manifest && old.manifest.version || '')) continue;
        const entryUrl = new URL(manifest.entry, manifestUrl).href;
        const html = await fetchText(entryUrl);
        commitInstall(manifest, html, item.source, { quietSave:true, notify:false });
        if(centerPane && centerPane.isConnected) renderCenter(centerPane);
      }catch(_){}
    }
  }
  async function loadCatalog(){
    try{
      const res = await fetch('plugins/catalog.json', {cache:'no-store'});
      if(!res.ok) return;
      const d = await res.json();
      const list = Array.isArray(d) ? d : (d && d.plugins);
      if(Array.isArray(list) && list.length){
        officialCatalog = list.filter(x => x && x.id && x.name && x.source);
        if(centerPane) renderCenter(centerPane);
      }
    }catch(_){}
    syncOfficialUpdates();
  }

  /* ---------------- 启动 ---------------- */
  function init(){
    load();
    refresh();
    loadCatalog();
    document.addEventListener('click', e => {
      const b = e.target.closest('[data-plugin-tool]');
      if(!b) return;
      const parts = String(b.dataset.pluginTool).split('::');
      if(parts.length === 2) openTool(parts[0], parts[1]);
    });
    document.addEventListener('pw-plugins-change', () => {
      if(centerPane && centerPane.isConnected) renderCenter(centerPane);
    });
  }

  return {
    init, list, tools, tool, pluginOf, isEnabled, openTool,
    openPluginCenter, mountCenter, mount, settingsRowHTML,
    installFromUrl, installFromManifestUrl, installFromZipBlob,
    installLocal, rollbackPlugin, previewApi, exportPlugin,
    setEnabled, remove, refresh, injectCSP,
    attachBuiltinHost, detachBuiltinHost, sendHostReady,
    editorPanels, editorPanelOf, panelHTML, validateEditorPanels, validateManifest
  };
})();

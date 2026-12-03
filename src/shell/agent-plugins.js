/* ============================================================
   AI 插件工坊
   ------------------------------------------------------------
   - 草稿只存内存 Map，不写 localStorage
   - 校验 AI 生成的 manifest + 单文件 HTML
   - 预览宿主只读：写操作统一返回「预览模式只读」
   - 安装 / 版本回滚 / 卸载 / 导出复用 PWPlugins
   - 通过 window.PWAgentPlugins 暴露；工具自动注册到 window.PWAgent
   ============================================================ */
(() => {
  'use strict';

  const MAX_DRAFTS = 20;
  const MAX_MANIFEST_BYTES = 128 * 1024;
  const MAX_HTML_BYTES = 512 * 1024;
  const SDK_MAX_TEXT = 1200;
  const ALLOWED_PERMISSIONS = ['library.read', 'library.write', 'zip.read', 'download', 'network'];
  const EDITOR_KINDS = ['ctex', 'tex', 'anim', 'block', 'composite', 'entity', 'color'];
  const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;
  const PANEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

  /* manifest 校验与 HTML 危险模式扫描 */
  const FORBIDDEN_HTML = [
    { label:'parent.document', re:/\bparent\s*\.\s*document\b/i },
    { label:'top.document', re:/\btop\s*\.\s*document\b/i },
    { label:'document.cookie', re:/\bdocument\s*\.\s*cookie\b/i },
    { label:'localStorage', re:/\blocalStorage\b/i },
    { label:'sessionStorage', re:/\bsessionStorage\b/i },
    { label:'eval(', re:/\beval\s*\(/i },
    { label:'new Function', re:/\bnew\s+Function\b/i },
    { label:'WebSocket', re:/\bWebSocket\b/i },
    { label:'XMLHttpRequest', re:/\bXMLHttpRequest\b/i },
    { label:'fetch(', re:/\bfetch\s*\(/i },
    { label:'import(', re:/\bimport\s*\(/i },
    { label:'<script src=', re:/<script\b[^>]*\bsrc\s*=/i },
    { label:'window.open', re:/\bwindow\s*\.\s*open\s*\(/i }
  ];

  const drafts = new Map();   // draftId -> { manifest, html, createdAt, summary }
  let draftSeq = 0;
  let previewSession = null;

  /* ---------------- 基础工具 ---------------- */
  function getPlugins(){
    try{
      if(typeof PWPlugins !== 'undefined' && PWPlugins) return PWPlugins;
    }catch(_){}
    try{ return (typeof window !== 'undefined' && window.PWPlugins) || null; }
    catch(_){ return null; }
  }
  function getAgent(){
    try{ return (typeof window !== 'undefined' && window.PWAgent) || null; }
    catch(_){ return null; }
  }
  function errText(err){
    return err && err.message ? String(err.message) : String(err || '未知错误');
  }
  function toastMsg(msg){
    try{ if(typeof toast === 'function') toast(String(msg)); }catch(_){}
  }
  function escHTML(s){
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
    }[c]));
  }
  function shortValue(v){
    const s = String(v == null ? '' : v);
    return s.length > 40 ? s.slice(0, 40) + '…' : s;
  }
  function capText(v, max){
    const s = String(v == null ? '' : v);
    return s.length > max ? s.slice(0, max) + '…' : s;
  }
  const textEncoder = (typeof TextEncoder !== 'undefined') ? new TextEncoder() : null;
  function byteSize(s){
    s = String(s == null ? '' : s);
    if(textEncoder) return textEncoder.encode(s).length;
    try{ return encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, 'x').length; }
    catch(_){ return s.length; }
  }
  function cloneJSON(value){
    try{ return JSON.parse(JSON.stringify(value)); }
    catch(_){ return null; }
  }
  function requireString(args, key){
    const v = args && typeof args[key] === 'string' ? args[key].trim() : '';
    if(!v) throw new Error('缺少参数 ' + key);
    return v;
  }
  function clipText(text){
    text = String(text == null ? '' : text);
    if(text.length <= SDK_MAX_TEXT) return text;
    const cut = text.slice(0, SDK_MAX_TEXT - 1);
    const p = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('\n'));
    return (p > SDK_MAX_TEXT * 0.6 ? cut.slice(0, p + 1) : cut) + '…';
  }

  /* ---------------- 校验 ---------------- */
  function validate(manifest, html){
    try{
      return validateInner(manifest, html);
    }catch(err){
      return {
        ok:false, errors:['校验过程出错：' + errText(err)], warnings:[],
        permissions:[], size:0, manifestSize:0, toolsCount:0, panelsCount:0
      };
    }
  }
  function validateInner(manifest, html){
    const errors = [];
    const warnings = [];
    let permissions = [];
    let toolsCount = 0;
    let panelsCount = 0;
    let profilesCount = 0;
    let manifestSize = 0;
    let htmlSize = 0;

    if(!manifest || typeof manifest !== 'object' || Array.isArray(manifest)){
      errors.push('manifest 必须是对象');
    }else{
      const raw = cloneJSON(manifest);
      if(raw === null) errors.push('manifest 无法序列化为 JSON');
      else{
        manifestSize = byteSize(JSON.stringify(manifest));
        if(manifestSize >= MAX_MANIFEST_BYTES) errors.push('manifest JSON 必须小于 128KB');
      }

      if(typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)){
        errors.push('id 不合法：小写字母/数字开头，可含 _ 和 -，2-41 字符');
      }
      if(typeof manifest.name !== 'string' || !manifest.name.trim()) errors.push('缺少 name');
      if(typeof manifest.version === 'string'){
        if(!manifest.version.trim()) errors.push('缺少 version');
      }else if(typeof manifest.version === 'number' && Number.isFinite(manifest.version)){
        warnings.push('version 建议使用字符串');
      }else{
        errors.push('缺少 version');
      }
      if(typeof manifest.entry !== 'string' || !manifest.entry.trim()){
        errors.push('缺少 entry');
      }else if(!/\.html?$/i.test(manifest.entry.trim())){
        warnings.push('entry 通常应为 plugin.html');
      }
      if(manifest.apiVersion !== undefined && String(manifest.apiVersion) !== '1'){
        errors.push('apiVersion 只支持 1');
      }

      if(manifest.permissions !== undefined && manifest.permissions !== null){
        if(!Array.isArray(manifest.permissions)){
          errors.push('permissions 必须是数组');
        }else{
          permissions = manifest.permissions.slice();
          manifest.permissions.forEach(p => {
            if(typeof p !== 'string' || ALLOWED_PERMISSIONS.indexOf(p) < 0){
              errors.push('未知权限：' + shortValue(p));
            }
          });
          if(new Set(permissions).size !== permissions.length) warnings.push('permissions 有重复项');
          if(permissions.indexOf('network') >= 0) warnings.push('network 权限会允许插件通过宿主访问网络');
        }
      }

      if(manifest.tools !== undefined && manifest.tools !== null){
        if(!Array.isArray(manifest.tools)){
          errors.push('tools 必须是数组');
        }else{
          toolsCount = manifest.tools.length;
          const seen = new Set();
          manifest.tools.forEach((t, i) => {
            if(!t || typeof t !== 'object' || Array.isArray(t)){
              errors.push('tools[' + i + '] 必须是对象');
              return;
            }
            if(typeof t.id !== 'string' || !t.id.trim()) errors.push('tools[' + i + '] 缺少 id');
            else if(seen.has(t.id)) warnings.push('工具 id 重复：' + shortValue(t.id));
            else seen.add(t.id);
            if(typeof t.name !== 'string' || !t.name.trim()) errors.push('tools[' + i + '] 缺少 name');
          });
        }
      }

      if(manifest.editorPanels !== undefined && manifest.editorPanels !== null){
        if(!Array.isArray(manifest.editorPanels)){
          errors.push('editorPanels 必须是数组');
        }else{
          panelsCount = manifest.editorPanels.length;
          const seen = new Set();
          manifest.editorPanels.forEach((pn, i) => {
            if(!pn || typeof pn !== 'object' || Array.isArray(pn)){
              errors.push('editorPanels[' + i + '] 必须是对象');
              return;
            }
            const panelId = typeof pn.id === 'string' ? pn.id : '';
            if(!PANEL_ID_RE.test(panelId)) errors.push('editorPanels[' + i + '] id 不合法');
            else if(seen.has(panelId)) warnings.push('面板 id 重复：' + shortValue(panelId));
            else seen.add(panelId);
            if(typeof pn.title !== 'string' || !pn.title.trim()) errors.push('editorPanels[' + i + '] 缺少 title');
            if(pn.editors !== undefined){
              if(!Array.isArray(pn.editors)) errors.push('editorPanels[' + i + '] editors 必须是数组');
              else pn.editors.forEach(k => {
                if(typeof k !== 'string' || EDITOR_KINDS.indexOf(k.trim()) < 0){
                  errors.push('editorPanels[' + i + '] 未知编辑器：' + shortValue(k));
                }
              });
            }
          });
        }
      }

      if(manifest.entityProfiles !== undefined && manifest.entityProfiles !== null){
        if(!Array.isArray(manifest.entityProfiles)){
          errors.push('entityProfiles 必须是数组');
        }else{
          profilesCount = manifest.entityProfiles.length;
          if(profilesCount > 20) errors.push('entityProfiles 最多 20 个');
          const validator = (typeof window !== 'undefined' && window.PWEntityProfiles) ? window.PWEntityProfiles : null;
          if(!validator || typeof validator.validateProfiles !== 'function'){
            errors.push('实体类型扩展模块未加载，无法校验 entityProfiles');
          }else{
            const result = validator.validateProfiles(manifest.entityProfiles, String(manifest.id || 'plugin'));
            result.errors.forEach(err => errors.push(err));
            result.profiles.forEach(profile => {
              if(profile.model && profile.model.parts && profile.model.parts.length > 32)
                warnings.push('实体类型 ' + profile.id + ' 的模型部件较多，预览可能变慢');
            });
          }
        }
      }

      if(manifest.official === true) warnings.push('AI 生成的插件不建议声明 official');
      if(toolsCount === 0 && panelsCount === 0 && profilesCount === 0) warnings.push('没有声明 tools、editorPanels 或 entityProfiles，安装后没有入口');
      if(manifestSize > 96 * 1024) warnings.push('manifest 接近 128KB 上限');
    }

    if(typeof html !== 'string'){
      errors.push('html 必须是字符串');
    }else{
      htmlSize = byteSize(html);
      if(!html.trim()) errors.push('html 不能为空');
      else if(htmlSize > MAX_HTML_BYTES) errors.push('HTML 不能超过 512KB');
      if(!/<html\b/i.test(html) && !/<script\b/i.test(html)) errors.push('HTML 必须包含 <html 或 <script');
      if(htmlSize > 256 * 1024) warnings.push('HTML 超过 256KB，预览和安装会变慢');

      FORBIDDEN_HTML.forEach(item => {
        const idx = html.search(item.re);
        if(idx < 0) return;
        const line = html.slice(0, idx).split('\n').length;
        errors.push('HTML 含禁止模式：' + item.label + '（第 ' + line + ' 行）');
      });
    }

    return {
      ok:errors.length === 0,
      errors,
      warnings,
      permissions,
      size:htmlSize,
      manifestSize,
      toolsCount,
      panelsCount,
      profilesCount
    };
  }

  /* ---------------- SDK 文档（按短章节返回） ---------------- */
  const SDK_SECTIONS = {
    overview: {
      next:'manifest',
      text:
        '插件工坊生成「manifest + 单文件 HTML」插件。推荐流程：逐节阅读 SDK → plugin_draft 提交草稿 → ' +
        'plugin_preview 只读预览 → plugin_install 安装 → 用 plugin_list_installed / plugin_rollback / ' +
        'plugin_remove / plugin_export 管理。\n' +
        '限制：manifest JSON 必须小于 128KB；HTML 不超过 512KB 且必须包含 <html 或 <script>。' +
        '插件运行在 sandbox iframe 中，只能通过 parent.postMessage 与宿主握手，不能直接访问主页面、' +
        '本地存储、网络或加载外部脚本。预览宿主只读，写 API 一律返回「预览模式只读」。\n' +
        '建议阅读顺序：manifest → permissions → api → entity-profiles → html-skeleton → examples → security。'
    },
    manifest: {
      next:'permissions',
      text:
        'manifest 是 JSON 对象，必填字段：\n' +
        '- id：小写字母/数字开头，可含 _ 和 -，2-41 字符，例如 my-plugin。\n' +
        '- name：插件显示名。\n' +
        '- version：版本号，建议字符串，例如 1.0.0。\n' +
        '- entry：入口文件名，通常为 plugin.html；HTML 通过 plugin_draft 的 html 参数单独提交。\n' +
        '可选字段：apiVersion（固定 1）、description、icon、author、permissions、tools、editorPanels、' +
        'entityProfiles、vendor。\n' +
        '工具条目：tools 数组，每项至少 {id, name}，可加 title/icon/description。\n' +
        '编辑面板：editorPanels 数组，每项至少 {id, title}；editors 可选 ctex/tex/anim/block/composite/entity/color。\n' +
        '实体类型：entityProfiles 数组，项结构见 entity-profiles 章节；也可在运行时注册。\n' +
        'vendor 可写 ["three"] 使用宿主内置 three.js。\n' +
        '最小结构：{id:"my-plugin",name:"我的插件",version:"1.0.0",apiVersion:1,entry:"plugin.html",' +
        'permissions:["library.read"],tools:[{id:"main",name:"主工具"}]}'
    },
    permissions: {
      next:'api',
      text:
        '权限必须从白名单选择，由宿主强制执行：\n' +
        '- library.read：读取工作区、卡片和素材纹理（library.list / listCards / getCard / assets.fetchTextures / ' +
        'entity.listProfiles）。\n' +
        '- library.write：写工作区、更新卡片、创建纹理编辑、注册实体类型（addCards / updateCard / create.editTexture / ' +
        'workspace.create / assets.syncTextures / entity.registerProfile / entity.removeProfile）。\n' +
        '- zip.read：通过宿主读取 ZIP/jar（zip.read / zip.textBatch / zip.dataURLs）。\n' +
        '- download：通过宿主保存文件或打包 ZIP（download / zip.create / structure.writeLitematic）。\n' +
        '- network：允许宿主 net.fetch 发起网络请求；插件自身仍禁止 fetch、XMLHttpRequest、WebSocket、' +
        'import() 和外部 script。\n' +
        '不要声明用不到的权限。预览模式只允许只读方法，写方法返回「预览模式只读」。'
    },
    api: {
      next:'entity-profiles',
      text:
        '握手消息（全部带 __pwPluginHost:1）：\n' +
        '1) 插件→宿主：{type:"ready"}。\n' +
        '2) 宿主→插件：{type:"host-ready",plugin,tool,payload,context}，收到后才可以调用 API。\n' +
        '3) 插件→宿主：{type:"api",requestId,method,params}。\n' +
        '4) 宿主→插件：{type:"api-result",requestId,ok,result,error}，按 requestId 匹配 Promise。\n' +
        '只读 API：context.get；toast；log；library.list；library.listCards；library.getCard；' +
        'assets.fetchTextures；zip.read；zip.textBatch；zip.dataURLs；entity.listProfiles；storage.get。\n' +
        '写 API：library.addCards；library.updateCard；create.editTexture；workspace.create；' +
        'assets.syncTextures；entity.registerProfile；entity.removeProfile；storage.set。\n' +
        '其他：plugins.openTool；assets.openLibrary；download；zip.create；structure.writeLitematic；' +
        'net.fetch（需 network）。\n' +
        '预览宿主支持 context.get/toast/log/library.list/library.listCards/library.getCard/' +
        'assets.fetchTextures/entity.listProfiles/zip.*，其余方法会被拒绝。'
    },
    'entity-profiles': {
      next:'html-skeleton',
      text:
        'manifest.entityProfiles 数组用于注册实体类型（最多 20 个，每个 profile <256KB）：\n' +
        '每项：{id,name,badge?,hint?,textureSize:[w,h],slots:[{key,name,desc?,path?}],model:{parts:[...]}}。\n' +
        'id 不带冒号时自动加 pluginId: 前缀；带冒号时前缀必须与所属插件 id 一致。\n' +
        'slots 最多 16 个，同一 profile 共用纹理尺寸；slot.path 是资源包导出路径模板，可用 ' +
        '{ns}/{name}/{slot}/{profile}，不填时回退到通用 equipment 路径。\n' +
        'part：{id?,pivot?[x,y,z],rotation?[x,y,z],boxes:[...]}；rotation 为角度制，绕 pivot。\n' +
        'box：{from:[x,y,z],to:[x,y,z],slot?,uv?:[u,v],inflate?,faces?}；坐标是模型绝对坐标。\n' +
        'box.uv 用标准 cube UV；faces.{north,south,east,west,up,down} 可写 UV 数组或 {uv,slot}，用于多材质。\n' +
        '最多 64 parts / 1024 boxes。运行时 call("entity.registerProfile",{profile,persist?}) 需 library.write；' +
        'call("entity.listProfiles") 返回 {profiles}；call("entity.removeProfile",{id}) 删除。\n' +
        '最小例：{id:"void_beast",name:"虚空兽",textureSize:[64,64],slots:[{key:"body",name:"身体"}],' +
        'model:{parts:[{id:"body",boxes:[{from:[-4,0,-2],to:[4,12,2],slot:"body",uv:[0,0]}]}]}}'
    },
    'html-skeleton': {
      next:'examples',
      text:
        '单文件 HTML 结构：<!doctype html> + <html> + <head><meta charset="utf-8"><style>…</style></head> + ' +
        '<body> + <script>…</script>。\n' +
        '脚本要点：\n' +
        '- 用 Map 保存 pending，seq 生成 requestId；call(method, params) 返回 Promise。\n' +
        '- 先监听 window message，再执行 parent.postMessage({__pwPluginHost:1,type:"ready"},"*")。\n' +
        '- 收到 host-ready 后才发 API；context 里有 plugin、theme、workspace、workspaces、card。\n' +
        '- 收到 api-result 时按 requestId 取 pending，ok 为真 resolve(result)，否则 reject(error)。\n' +
        '- 所有 CSS 和 JS 内联；图片可用 data: 或 blob:；不要使用外部 script/link。'
    },
    examples: {
      next:'security',
      text:
        '示例 1（无权限，验证握手）：manifest 只含 id/name/version/entry；HTML 收到 host-ready 后调用 ' +
        'call("toast",{message:"已连接"})，并显示 context.workspace 的名称。\n' +
        '示例 2（library.read，列出卡片）：manifest 声明 permissions:["library.read"]；收到 host-ready 后调用 ' +
        'call("library.listCards",{limit:20,withThumb:false})，把 result.cards 的 name 渲染成列表；' +
        '点击条目再调用 call("library.getCard",{id}) 查看详情。\n' +
        '通用调用片段：var id=++seq; pending.set(id,{resolve:resolve,reject:reject}); ' +
        'parent.postMessage({__pwPluginHost:1,type:"api",requestId:id,method:method,params:params||{}},"*"); ' +
        'api-result 回来时先 pending.delete(id)，再按 ok 处理。'
    },
    security: {
      text:
        '禁止在 HTML 中出现（大小写不敏感）：parent.document、top.document、document.cookie、localStorage、' +
        'sessionStorage、eval(、new Function、WebSocket、XMLHttpRequest、fetch(、import(、<script src=、' +
        'window.open。允许 parent.postMessage。\n' +
        '不要在 HTML 注释或界面文案里写出这些词，扫描同样会命中。\n' +
        '其他限制：manifest < 128KB；HTML <= 512KB；不得读写 cookie/本地存储；不得加载外部脚本；' +
        '网络只能走宿主 net.fetch 且声明 network；文件保存走 download 或 zip.create。\n' +
        '预览是只读的，写操作会返回「预览模式只读」；安装后按 manifest 权限执行。\n' +
        '所有 API 调用都要带 requestId 并处理 api-result，不要假设宿主同步返回。'
    }
  };
  const SDK_ORDER = ['overview', 'manifest', 'permissions', 'api', 'entity-profiles', 'html-skeleton', 'examples', 'security'];

  function sdkRead(section){
    const raw = String(section == null ? '' : section).trim();
    const key = raw || 'overview';
    if(!Object.prototype.hasOwnProperty.call(SDK_SECTIONS, key)){
      const fallback = SDK_SECTIONS.overview;
      return {
        section:'overview',
        text:clipText('未知章节「' + (raw || '') + '」。' + fallback.text),
        next:fallback.next
      };
    }
    const hit = SDK_SECTIONS[key];
    const out = { section:key, text:clipText(hit.text) };
    if(hit.next) out.next = hit.next;
    return out;
  }

  /* ---------------- 草稿 ---------------- */
  function makeSummary(manifest){
    const m = manifest || {};
    const tools = Array.isArray(m.tools) ? m.tools : [];
    const panels = Array.isArray(m.editorPanels) ? m.editorPanels : [];
    return {
      id:capText(m.id, 80),
      name:capText(m.name, 120),
      version:capText(m.version, 40),
      description:capText(m.description, 200),
      permissions:Array.isArray(m.permissions) ? m.permissions.slice() : [],
      toolsCount:tools.length,
      panelsCount:panels.length,
      tools:tools.map(t => ({
        id:capText(t && t.id, 120),
        name:capText(t && (t.name || t.title), 120)
      })),
      panels:panels.map(p => ({
        id:capText(p && p.id, 120),
        title:capText(p && p.title, 120)
      }))
    };
  }
  function newDraftId(){
    draftSeq++;
    return 'draft_' + Date.now().toString(36) + '_' + draftSeq.toString(36) +
      Math.random().toString(36).slice(2, 5);
  }
  function saveDraft(manifest, html, summary){
    while(drafts.size >= MAX_DRAFTS){
      const oldest = drafts.keys().next().value;
      drafts.delete(oldest);
    }
    const draftId = newDraftId();
    const copy = cloneJSON(manifest);
    drafts.set(draftId, {
      manifest:copy !== null ? copy : manifest,
      html,
      createdAt:Date.now(),
      summary
    });
    return draftId;
  }
  function installDraft(draftId){
    const id = String(draftId == null ? '' : draftId).trim();
    const draft = drafts.get(id);
    if(!draft) return { ok:false, error:'草稿不存在或已过期，请重新调用 plugin_draft' };
    const check = validate(draft.manifest, draft.html);
    if(!check.ok){
      return { ok:false, error:'草稿校验失败', errors:check.errors.slice(0, 8) };
    }
    const plugins = getPlugins();
    if(!plugins || typeof plugins.installLocal !== 'function'){
      return { ok:false, error:'插件框架未加载' };
    }
    try{
      const entry = plugins.installLocal(draft.manifest, draft.html, 'AI 生成');
      if(!entry) return { ok:false, error:'安装失败：插件没有保存' };
      drafts.delete(id);
      if(previewSession && previewSession.draftId === id) closePreview();
      return {
        ok:true,
        id:entry.manifest.id,
        name:entry.manifest.name,
        version:entry.manifest.version,
        enabled:entry.enabled !== false
      };
    }catch(err){
      return { ok:false, error:errText(err) };
    }
  }

  /* ---------------- 预览模态框 / 只读宿主 ---------------- */
  function postToFrame(session, msg){
    try{ session.frame.contentWindow.postMessage(msg, '*'); }catch(_){}
  }
  function previewHostReady(session){
    const plugins = getPlugins();
    const m = session.draft.manifest || {};
    let context = {};
    try{
      if(plugins && typeof plugins.previewApi === 'function'){
        context = plugins.previewApi('context.get', {}, m);
      }
    }catch(_){ context = {}; }
    Promise.resolve(context).then(ctx => {
      if(previewSession !== session) return;
      postToFrame(session, {
        __pwPluginHost:1,
        type:'host-ready',
        plugin:{ id:m.id || 'preview', name:m.name || '插件预览', version:m.version || '', official:false },
        tool:null,
        payload:{ preview:true },
        context:ctx || {}
      });
    }, () => {});
  }
  function handlePreviewApi(session, data){
    const requestId = data.requestId;
    const respond = (ok, result, error) => {
      postToFrame(session, {
        __pwPluginHost:1,
        type:'api-result',
        requestId,
        ok:!!ok,
        result:ok ? result : null,
        error:error || null
      });
    };
    const plugins = getPlugins();
    if(!plugins || typeof plugins.previewApi !== 'function'){
      respond(false, null, '预览宿主不可用');
      return;
    }
    let out;
    try{
      out = plugins.previewApi(data.method, data.params || {}, session.draft.manifest);
    }catch(err){
      respond(false, null, errText(err));
      return;
    }
    Promise.resolve(out).then(result => respond(true, result), err => respond(false, null, errText(err)));
  }
  function closePreview(){
    const session = previewSession;
    if(!session) return false;
    previewSession = null;
    try{ window.removeEventListener('message', session.onMessage); }catch(_){}
    try{ document.removeEventListener('keydown', session.onKey); }catch(_){}
    try{ session.frame.srcdoc = ''; }catch(_){}
    try{
      if(session.modal && session.modal.parentNode) session.modal.parentNode.removeChild(session.modal);
    }catch(_){}
    return true;
  }
  function openPreview(draftId){
    const id = String(draftId == null ? '' : draftId).trim();
    const draft = drafts.get(id);
    if(!draft) throw new Error('草稿不存在或已过期，请重新调用 plugin_draft');
    const plugins = getPlugins();
    if(!plugins || typeof plugins.injectCSP !== 'function') throw new Error('插件框架未加载');
    if(typeof document === 'undefined' || !document.body) throw new Error('页面尚未就绪');

    closePreview();
    const m = draft.manifest || {};
    const installed = (typeof plugins.pluginOf === 'function') ? plugins.pluginOf(m.id) : null;
    const perms = Array.isArray(m.permissions) ? m.permissions : [];
    const note = '声明权限：' + (perms.length ? perms.join('、') : '无') + '。' + (installed
      ? '同 id 插件已安装，安装此草稿会覆盖当前版本，上一版可在扩展中心回滚。'
      : '安装后会出现在左侧「工具」和扩展中心；草稿在安装成功后清除。');

    const modal = document.createElement('div');
    modal.className = 'modal on';
    modal.setAttribute('data-pw-agent-plugin-preview', '1');
    modal.innerHTML =
      '<div class="dlg" style="width:min(960px,94vw);height:min(720px,88vh);max-height:88vh;display:flex;flex-direction:column">' +
        '<h4>插件预览<span style="margin-left:auto;font-weight:400;font-size:11px;color:#c9c9c9">' +
          escHTML(m.name || m.id || '') + ' v' + escHTML(m.version || '') + '</span></h4>' +
        '<div class="bd" style="flex:1;min-height:0;padding:0;display:flex;overflow:hidden">' +
          '<iframe title="插件预览" sandbox="allow-scripts allow-downloads" ' +
            'style="flex:1;width:100%;height:100%;border:0;background:#1a1a1a"></iframe>' +
        '</div>' +
        '<div class="ft" style="align-items:center;flex-wrap:wrap;padding-top:12px">' +
          '<span style="margin-right:auto;font-size:11px;line-height:1.5;color:#aaa;max-width:55%">' +
            '只读预览：写入操作会被拒绝。' + escHTML(note) + '</span>' +
          '<button class="btn light" data-pw-preview-close>关闭</button>' +
          '<button class="btn pri" data-pw-preview-install>安装此插件</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);

    const frame = modal.querySelector('iframe');
    const session = {
      draftId:id,
      draft,
      modal,
      frame,
      onMessage:null,
      onKey:null
    };
    previewSession = session;

    session.onMessage = e => {
      if(previewSession !== session) return;
      if(e.source !== frame.contentWindow) return;
      const data = e.data;
      if(!data || data.__pwPluginHost !== 1) return;
      if(data.type === 'ready'){ previewHostReady(session); return; }
      if(data.type === 'api'){ handlePreviewApi(session, data); }
    };
    session.onKey = e => {
      if(e.key === 'Escape') closePreview();
    };
    window.addEventListener('message', session.onMessage);
    document.addEventListener('keydown', session.onKey);

    modal.addEventListener('click', e => {
      if(e.target === modal) closePreview();
    });
    modal.querySelector('[data-pw-preview-close]').onclick = () => closePreview();
    const installBtn = modal.querySelector('[data-pw-preview-install]');
    installBtn.onclick = () => {
      if(installBtn.disabled) return;
      installBtn.disabled = true;
      installBtn.textContent = '安装中…';
      const res = installDraft(id);
      if(res.ok){
        closePreview();
      }else{
        installBtn.disabled = false;
        installBtn.textContent = '安装此插件';
        toastMsg('安装失败：' + (res.error || '未知错误'));
      }
    };

    try{
      frame.srcdoc = plugins.injectCSP(
        draft.html,
        Array.isArray(m.permissions) ? m.permissions : [],
        Array.isArray(m.vendor) ? m.vendor : []
      );
    }catch(err){
      closePreview();
      throw err;
    }
    return {
      ok:true,
      draftId:id,
      summary:draft.summary || makeSummary(draft.manifest)
    };
  }

  /* ---------------- 工具注册 ---------------- */
  function registerTools(){
    const agent = getAgent();
    if(!agent || typeof agent.registerTool !== 'function') return false;

    agent.registerTool({
      name:'plugin_sdk_read',
      description:'分节读取插件工坊 SDK 中文文档。用 section 选择 overview/manifest/permissions/api/html-skeleton/examples/security；每次返回 {section,text,next}，text 不超过 1200 字符，按 next 继续阅读。',
      parameters:{
        type:'object',
        properties:{
          section:{
            type:'string',
            enum:SDK_ORDER,
            description:'章节；省略时为 overview'
          }
        }
      },
      handler(args){
        return sdkRead(args && args.section);
      }
    });

    agent.registerTool({
      name:'plugin_draft',
      description:'校验 AI 生成的插件 manifest 和单文件 HTML，成功后保存为内存草稿。支持 entityProfiles 实体类型扩展。校验失败返回 {ok:false,errors}；成功返回 draftId、摘要、权限、警告、体积和 profilesCount，不回传 HTML。',
      parameters:{
        type:'object',
        properties:{
          manifest:{ type:'object', description:'插件 manifest 对象' },
          html:{ type:'string', description:'单文件插件 HTML 源码' }
        },
        required:['manifest', 'html']
      },
      handler(args){
        args = args || {};
        const check = validate(args.manifest, args.html);
        if(!check.ok){
          return { ok:false, errors:check.errors, warnings:check.warnings };
        }
        const summary = makeSummary(args.manifest);
        const draftId = saveDraft(args.manifest, args.html, summary);
        return {
          ok:true,
          draftId,
          summary,
          permissions:check.permissions,
          warnings:check.warnings,
          size:check.size,
          manifestSize:check.manifestSize,
          profilesCount:check.profilesCount || 0
        };
      }
    });

    agent.registerTool({
      name:'plugin_preview',
      description:'在只读预览模态框中打开草稿：sandbox iframe 加载注入 CSP 后的 HTML，支持 context.get/toast/log/library 只读查询和 assets.fetchTextures，写操作返回「预览模式只读」。模态框内可直接安装。',
      parameters:{
        type:'object',
        properties:{
          draftId:{ type:'string', description:'plugin_draft 返回的草稿 ID' }
        },
        required:['draftId']
      },
      handler(args){
        const draftId = requireString(args, 'draftId');
        return openPreview(draftId);
      }
    });

    agent.registerTool({
      name:'plugin_install',
      description:'把草稿安装为本地插件（覆盖同 id 旧版本时保留最多 3 个历史版本）。安装成功后清除草稿，返回 id/name/version/enabled。',
      parameters:{
        type:'object',
        properties:{
          draftId:{ type:'string', description:'plugin_draft 返回的草稿 ID' }
        },
        required:['draftId']
      },
      destructive:true,
      handler(args){
        const draftId = requireString(args, 'draftId');
        return installDraft(draftId);
      }
    });

    agent.registerTool({
      name:'plugin_list_installed',
      description:'列出已安装插件摘要：id/name/version/enabled/source/tools/panels/entityProfiles。不返回 HTML。',
      parameters:{ type:'object', properties:{} },
      handler(){
        const plugins = getPlugins();
        if(!plugins || typeof plugins.list !== 'function') throw new Error('插件框架未加载');
        const list = plugins.list() || [];
        return {
          count:list.length,
          plugins:list.map(p => {
            const m = p.manifest || {};
            return {
              id:capText(m.id, 80),
              name:capText(m.name, 120),
              version:capText(m.version, 40),
              enabled:p.enabled !== false,
              source:capText(p.source, 200),
              tools:(Array.isArray(m.tools) ? m.tools : []).map(t => ({
                id:capText(t && t.id, 120), name:capText(t && (t.name || t.title || t.id), 120)
              })),
              panels:(Array.isArray(m.editorPanels) ? m.editorPanels : []).map(pn => ({
                id:capText(pn && pn.id, 120), title:capText(pn && (pn.title || pn.id), 120)
              })),
              entityProfiles:(Array.isArray(m.entityProfiles) ? m.entityProfiles : []).map(pn => ({
                id:capText(pn && pn.id, 120), name:capText(pn && (pn.name || pn.id), 120)
              }))
            };
          })
        };
      }
    });

    agent.registerTool({
      name:'plugin_rollback',
      description:'把已安装插件回滚到上一个历史版本并刷新界面。没有历史版本时返回错误。',
      parameters:{
        type:'object',
        properties:{
          pluginId:{ type:'string', description:'已安装插件 id' }
        },
        required:['pluginId']
      },
      destructive:true,
      handler(args){
        const pluginId = requireString(args, 'pluginId');
        const plugins = getPlugins();
        if(!plugins || typeof plugins.rollbackPlugin !== 'function') throw new Error('插件框架未加载');
        const r = plugins.rollbackPlugin(pluginId);
        return {
          ok:true,
          id:r.id,
          name:r.name,
          version:r.version,
          remainingVersions:r.remainingVersions
        };
      }
    });

    agent.registerTool({
      name:'plugin_remove',
      description:'卸载已安装插件（不删除插件导入的仓库内容）。',
      parameters:{
        type:'object',
        properties:{
          pluginId:{ type:'string', description:'已安装插件 id' }
        },
        required:['pluginId']
      },
      destructive:true,
      handler(args){
        const pluginId = requireString(args, 'pluginId');
        const plugins = getPlugins();
        if(!plugins || typeof plugins.remove !== 'function') throw new Error('插件框架未加载');
        const r = plugins.remove(pluginId, { confirm:false });
        if(!r || !r.ok) throw new Error((r && r.error) || '卸载失败');
        return { ok:true, id:r.id, name:r.name };
      }
    });

    agent.registerTool({
      name:'plugin_export',
      description:'把已安装插件导出为 ZIP（manifest.json + plugin.html）并触发下载。',
      parameters:{
        type:'object',
        properties:{
          pluginId:{ type:'string', description:'已安装插件 id' }
        },
        required:['pluginId']
      },
      destructive:true,
      handler(args){
        const pluginId = requireString(args, 'pluginId');
        const plugins = getPlugins();
        if(!plugins || typeof plugins.exportPlugin !== 'function') throw new Error('插件框架未加载');
        const r = plugins.exportPlugin(pluginId);
        return {
          ok:true,
          id:r.id,
          name:r.name,
          version:r.version,
          filename:r.filename,
          files:r.files,
          bytes:r.bytes
        };
      }
    });

    return true;
  }

  if(typeof window !== 'undefined'){
    window.PWAgentPlugins = {
      init:registerTools,
      registerTools,
      validate,
      sdkRead,
      openPreview,
      installDraft,
      closePreview
    };
  }

  if(typeof document !== 'undefined'){
    if(document.readyState === 'loading'){
      document.addEventListener('DOMContentLoaded', registerTools, { once:true });
    }else{
      registerTools();
    }
  }
})();

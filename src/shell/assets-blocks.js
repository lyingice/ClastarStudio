/* ============================================================
   素材库 · 原生「方块卡片」分支（原 MC 方块素材库插件转正）
   ------------------------------------------------------------
   - 通过 PWAssets.registerBranch 注册为素材库一级内置分支（id: 'blocks'）
   - 完整复用原版/模组方块状态、Java 模型继承、Three.js 3D 等距渲染与本地内容包
   - 暴露 PWBlockAssets 公共方块卡片构造工具，供后续工具（如大图拆卡）组装 3D 方块卡片
   ============================================================ */
const PWBlockAssets = (() => {
  const SOURCE_URL = 'plugins/block-library/plugin.html';
  const VIRTUAL_MANIFEST = Object.freeze({
    id:'block-library',
    name:'方块卡片素材库',
    version:'1.2.0',
    apiVersion:1,
    official:true,
    icon:'box',
    permissions:['library.read', 'library.write', 'zip.read', 'network'],
    vendor:['three']
  });
  let cachedHtmlPromise = null;

  function loadSourceHtml(){
    if(!cachedHtmlPromise){
      cachedHtmlPromise = fetch(SOURCE_URL, { cache:'no-store' })
        .then(res => {
          if(!res.ok) throw new Error('读取内置方块素材模块失败（HTTP ' + res.status + '）');
          return res.text();
        })
        .catch(err => {
          cachedHtmlPromise = null;
          throw err;
        });
    }
    return cachedHtmlPromise;
  }

  function mountBranch(hostEl){
    hostEl.innerHTML = '<div class="as-empty"><b>正在载入方块卡片素材库…</b><span>首次进入将初始化 3D 方块渲染与原版模型索引</span></div>';
    let destroyed = false;
    let activeFrame = null;

    loadSourceHtml().then(html => {
      if(destroyed || !hostEl.isConnected) return;
      if(typeof PWPlugins === 'undefined' || typeof PWPlugins.attachBuiltinHost !== 'function'){
        hostEl.innerHTML = '<div class="as-empty"><b>宿主桥接未就绪</b>请刷新页面后重试</div>';
        return;
      }
      const fr = document.createElement('iframe');
      fr.className = 'as-branch-frame';
      fr.setAttribute('sandbox', 'allow-scripts allow-downloads');
      fr.setAttribute('title', '方块卡片素材库');
      fr.srcdoc = PWPlugins.injectCSP(html, VIRTUAL_MANIFEST.permissions, VIRTUAL_MANIFEST.vendor);
      hostEl.innerHTML = '';
      hostEl.appendChild(fr);
      activeFrame = fr;
      const session = PWPlugins.attachBuiltinHost(fr, {
        plugin:{
          manifest:VIRTUAL_MANIFEST,
          source:'plugins/block-library/manifest.json',
          enabled:true
        },
        toolDef:{ id:'block-library', name:'方块卡片', title:'方块卡片素材库' },
        payload:{ pluginId:'block-library', toolId:'block-library', assetBranch:'blocks' },
        extraContext:{ embeddedInAssets:true, assetBranch:'blocks' }
      });
      fr.addEventListener('load', () => {
        if(!destroyed && fr.isConnected) PWPlugins.sendHostReady(session);
      });
    }).catch(err => {
      if(destroyed || !hostEl.isConnected) return;
      hostEl.innerHTML = '<div class="as-empty"><b>方块素材库载入失败</b><span>' + esc(err && err.message || String(err)) + '</span></div>';
    });

    return {
      onActivate(){},
      onDeactivate(){},
      destroy(){
        destroyed = true;
        if(activeFrame && typeof PWPlugins !== 'undefined' && typeof PWPlugins.detachBuiltinHost === 'function'){
          PWPlugins.detachBuiltinHost(activeFrame);
        }
        activeFrame = null;
      }
    };
  }

  /* 公共方块卡片辅助器：根据贴图槽位生成标准可编辑方块卡片（供大图拆卡等模块复用） */
  function createBlockCardPayload({ name, model, textures, thumb, mcmeta } = {}){
    const allowedModels = new Set(['cube', 'column', 'tb_side', 'six', 'slab', 'stairs', 'cross', 'crop', 'carpet', 'pane']);
    const cleanTextures = Object.create(null);
    const raw = textures && typeof textures === 'object' ? textures : {};
    for(const [slot, data] of Object.entries(raw)){
      if(typeof data === 'string' && data.startsWith('data:image/')) cleanTextures[slot] = data;
    }
    const keys = Object.keys(cleanTextures);
    if(!keys.length) throw new Error('至少需要一张贴图才能组装方块卡片');
    let resolvedModel = allowedModels.has(model) ? model : 'cube';
    if(!model){
      if(cleanTextures.north || cleanTextures.south || cleanTextures.east || cleanTextures.west) resolvedModel = 'six';
      else if(cleanTextures.top && cleanTextures.bottom && cleanTextures.side) resolvedModel = 'tb_side';
      else if(cleanTextures.top && cleanTextures.side) resolvedModel = 'column';
      else resolvedModel = 'cube';
    }
    if(resolvedModel === 'cube' && !cleanTextures.all){
      cleanTextures.all = cleanTextures.side || cleanTextures.top || cleanTextures[keys[0]];
    }
    const preview = (typeof thumb === 'string' && thumb.startsWith('data:image/'))
      ? thumb
      : (cleanTextures.side || cleanTextures.all || cleanTextures.top || cleanTextures[keys[0]]);
    const block = { model:resolvedModel, textures:cleanTextures };
    if(mcmeta && typeof mcmeta === 'object' && Object.keys(mcmeta).length) block.mcmeta = mcmeta;
    return {
      id:'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name:String(name || '方块').trim().slice(0, 60) || '方块',
      meta:'方块 · ' + resolvedModel,
      badge:'方块',
      type:'block',
      thumb:preview,
      block
    };
  }

  function register(){
    if(typeof PWAssets === 'undefined' || typeof PWAssets.registerBranch !== 'function') return false;
    PWAssets.registerBranch({
      id:'blocks',
      name:'方块卡片',
      icon:'box',
      subtitle:'原版 / 模组 3D 方块模型 · 多选导入为可编辑方块卡片',
      order:20,
      builtin:true,
      badge:'',
      source:'builtin',
      mount:mountBranch
    });
    return true;
  }

  register();

  return { register, createBlockCardPayload, SOURCE_URL };
})();

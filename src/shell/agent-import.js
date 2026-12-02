/* ============================================================
   AI 素材导入工具
   - 通过用户手势打开本地文件选择器
   - 图片导入纹理库；ZIP 复用资源包导入；模型复用模型库导入
   - 只返回 ID / 名称 / 尺寸 / 数量，不把图片 dataURL 交给模型
   ============================================================ */
window.PWAgentImport = (() => {
  const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.bmp,.avif,image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif';
  const ZIP_ACCEPT = '.zip,application/zip';
  const MODEL_ACCEPT = '.bbmodel,.json,application/json';
  const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
  const ZIP_RE = /\.zip$/i;
  const MODEL_RE = /\.(bbmodel|json)$/i;

  function workspaces(){
    return (typeof WS !== 'undefined' && Array.isArray(WS)) ? WS : [];
  }

  function getImport(){
    if(typeof PWImport !== 'undefined' && PWImport) return PWImport;
    throw new Error('资源包导入模块尚未加载，请刷新页面后重试');
  }

  function getModels(){
    if(typeof PWModels !== 'undefined' && PWModels) return PWModels;
    throw new Error('模型库尚未加载，请刷新页面后重试');
  }

  function getAssets(){
    if(typeof PWAssets !== 'undefined' && PWAssets) return PWAssets;
    throw new Error('素材库尚未加载，请刷新页面后重试');
  }

  function isImageFile(file){
    return !!(file && (/^image\//i.test(file.type || '') || IMAGE_RE.test(file.name || '')));
  }

  function isZipFile(file){
    return !!(file && (ZIP_RE.test(file.name || '') || file.type === 'application/zip'));
  }

  function isModelFile(file){
    return !!(file && (MODEL_RE.test(file.name || '') || /json/i.test(file.type || '')));
  }

  /* 目标工作区：显式 ID 优先；否则当前工作区；再退到第一个项目工作区。 */
  function resolveWorkspace(workspaceId){
    const list = workspaces().filter(w => w && !w.assetLibrary);
    if(workspaceId !== undefined && workspaceId !== null && String(workspaceId).trim()){
      const id = String(workspaceId).trim();
      const found = list.find(w => w.id === id);
      if(!found) throw new Error('找不到指定工作区：' + id);
      return found;
    }
    const current = typeof currentWS === 'function' ? currentWS() : null;
    if(current && !current.assetLibrary) return current;
    if(list.length) return list[0];
    throw new Error('当前没有项目工作区，请先新建一个工作区再导入素材');
  }

  /* ---------------- 文件选择器 ---------------- */
  function pickFiles(accept, multiple = true){
    return new Promise((resolve, reject) => {
      if(typeof document === 'undefined' || !document.body){
        reject(new Error('当前环境无法打开文件选择器'));
        return;
      }
      let settled = false;
      let input = null;
      let focusTimer = 0;
      let guardTimer = 0;
      let sawBlur = false;

      const cleanup = () => {
        clearTimeout(focusTimer);
        clearTimeout(guardTimer);
        try{ window.removeEventListener('focus', onFocus); }catch(_){}
        try{ window.removeEventListener('blur', onBlur); }catch(_){}
        if(input){
          input.onchange = null;
          input.oncancel = null;
          try{ if(input.parentNode) input.parentNode.removeChild(input); }catch(_){}
        }
      };
      const finish = files => {
        if(settled) return;
        settled = true;
        cleanup();
        resolve(Array.isArray(files) ? files : []);
      };
      const fail = err => {
        if(settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err || '无法打开文件选择器')));
      };

      function onBlur(){
        sawBlur = true;
        clearTimeout(guardTimer);
      }
      function onFocus(){
        clearTimeout(focusTimer);
        focusTimer = setTimeout(() => finish([]), 600);
      }

      input = document.createElement('input');
      input.type = 'file';
      input.accept = accept || '';
      input.multiple = multiple !== false;
      input.tabIndex = -1;
      input.setAttribute('aria-hidden', 'true');
      input.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1px;height:1px;opacity:0;pointer-events:none;';
      input.onchange = () => finish([...(input.files || [])]);
      input.oncancel = () => finish([]);
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);
      document.body.appendChild(input);

      const activation = typeof navigator !== 'undefined' ? navigator.userActivation : null;
      if(activation && activation.isActive === false){
        fail(new Error('浏览器阻止了文件选择器：请直接点击工具确认按钮后重试'));
        return;
      }

      /* 没有 blur / change / focus 时，通常是 file input 被浏览器拦截。 */
      guardTimer = setTimeout(() => {
        if(settled || sawBlur) return;
        if(typeof document.hasFocus === 'function' && !document.hasFocus()) return;
        fail(new Error('文件选择器没有打开，可能被浏览器拦截；请点击工具确认按钮后重试'));
      }, 1800);

      try{ input.click(); }
      catch(err){ fail(new Error('无法打开文件选择器：' + (err.message || err))); }
    });
  }

  /* ---------------- 图片导入 ---------------- */
  function readImage(file){
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('读取文件失败：' + (file.name || '图片')));
      fr.onload = () => {
        const dataURL = String(fr.result || '');
        if(!dataURL){ reject(new Error('文件内容为空：' + (file.name || '图片'))); return; }
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片解码失败：' + (file.name || '图片')));
        img.src = dataURL;
      };
      fr.readAsDataURL(file);
    });
  }

  async function importTextureFiles(files, opts = {}){
    if(typeof createCardFromImageElement !== 'function')
      throw new Error('纹理入库模块尚未加载，请刷新页面后重试');
    const list = [...(files || [])];
    const ws = resolveWorkspace(opts.workspaceId);
    const cards = [];
    let failed = 0;

    for(const file of list){
      if(!isImageFile(file)){ failed++; continue; }
      try{
        const img = await readImage(file);
        const card = createCardFromImageElement(file.name || 'image.png', img, {
          stayCurrent:true,
          openEdit:false,
          mcmeta:opts.mcmeta,
          workspaceId:ws.id
        });
        if(!card) throw new Error('图片没有写入目标工作区');
        cards.push({
          id:card.id,
          name:card.name,
          badge:card.badge || '',
          meta:card.meta || ''
        });
      }catch(err){
        failed++;
        console.warn('AI 图片导入失败', file && file.name, err);
      }
    }
    return { ok:cards.length, failed, cards };
  }

  /* ---------------- ZIP 资源包导入 ---------------- */
  async function importZipFile(file){
    if(!file || !isZipFile(file)) throw new Error('请选择 .zip 资源包文件');
    const result = await getImport().importZip(file);
    if(!result || typeof result !== 'object')
      throw new Error('资源包导入没有返回结果，请刷新页面后重试');
    return result;
  }

  /* ---------------- 模型导入 ---------------- */
  function summarizeSet(set){
    return {
      id:set.id,
      name:set.name || '未命名模型集',
      parts:(set.parts || []).length
    };
  }

  async function importModelFiles(files, setId){
    const M = getModels();
    const all = [...(files || [])];
    const list = all.filter(isModelFile);
    const ignored = all.length - list.length;
    if(!list.length) throw new Error('请选择 .bbmodel 或 .json 模型文件');
    const targetId = setId !== undefined && setId !== null && String(setId).trim() ? String(setId).trim() : null;

    await M.ensureLoaded();
    if(targetId && !M.getSet(targetId)) throw new Error('模型集不存在：' + targetId);

    const before = new Set(M._getSets().map(s => s.id));
    const result = await M.importFiles(list, targetId);
    if(!result || typeof result !== 'object')
      throw new Error('模型导入没有返回结果，请刷新页面后重试');
    await M.ensureLoaded();

    let sets = [];
    if(targetId){
      const set = M.getSet(targetId);
      if(set) sets = [summarizeSet(set)];
    }else{
      sets = M._getSets().filter(s => !before.has(s.id)).map(summarizeSet);
      if(!sets.length && result.lastId){
        const set = M.getSet(result.lastId);
        if(set) sets = [summarizeSet(set)];
      }
    }
    return {
      ok:Number(result.ok) || 0,
      failed:(Number(result.fail) || 0) + ignored,
      lastId:result.lastId || null,
      sets
    };
  }

  /* ---------------- 素材库导入（可选接口） ---------------- */
  async function importAssetFiles(files){
    const A = getAssets();
    if(typeof A.importLoose !== 'function' || typeof A.importArchive !== 'function')
      throw new Error('当前版本素材库没有提供可安全调用的导入接口');
    const list = [...(files || [])];
    const images = [];
    const archives = [];
    let ignored = 0;
    for(const file of list){
      if(isZipFile(file)) archives.push(file);
      else if(isImageFile(file)) images.push(file);
      else ignored++;
    }

    for(const archive of archives) await A.importArchive(archive);
    if(images.length) await A.importLoose(images);

    return {
      images:images.length,
      archives:archives.length,
      ignored,
      workspace:'素材库',
      note:'素材库会自动跳过重复纹理；具体新增 / 重复数量以界面提示为准'
    };
  }

  function openFirstCard(workspaceId, cardId){
    if(typeof openCard !== 'function' || typeof S === 'undefined') return;
    try{
      if(S.wsId !== workspaceId){
        S.wsId = workspaceId;
        S.folder = null;
        S.query = '';
        if(typeof renderWorkspaces === 'function') renderWorkspaces();
        if(typeof renderContent === 'function') renderContent();
      }
      openCard(cardId);
    }catch(err){
      console.warn('导入后打开编辑器失败', err);
    }
  }

  /* ---------------- Agent 工具注册 ---------------- */
  function registerTools(){
    const agent = typeof window !== 'undefined' ? window.PWAgent : null;
    if(!agent || typeof agent.registerTool !== 'function') return false;

    agent.registerTool({
      name: 'import_texture_file',
      description: '破坏性操作：打开本地文件选择器，把一张或多张图片导入当前或指定项目工作区，作为纹理卡片保存。只读取本地图片，不上传网络；用户取消选择时返回 cancelled。',
      parameters: {
        type:'object',
        properties:{
          workspaceId:{ type:'string', description:'目标工作区 ID；省略时使用当前工作区' },
          openEditor:{ type:'boolean', description:'导入后是否打开第一张图片的纹理编辑器，默认 false' }
        }
      },
      destructive:true,
      handler: async function(args){
        args = args || {};
        const ws = resolveWorkspace(args.workspaceId);
        const files = await pickFiles(IMAGE_ACCEPT, true);
        if(!files.length) return { cancelled:true };
        const result = await importTextureFiles(files, { workspaceId:ws.id });
        if(args.openEditor === true && result.cards.length){
          openFirstCard(ws.id, result.cards[0].id);
        }
        return {
          cancelled:false,
          workspaceId:ws.id,
          workspaceName:ws.name,
          imported:result.ok,
          failed:result.failed,
          cards:result.cards,
          summary:'已导入 ' + result.ok + ' 张图片到「' + ws.name + '」' +
            (result.failed ? '，失败 ' + result.failed : '')
        };
      }
    });

    agent.registerTool({
      name: 'import_resource_pack_zip',
      description: '破坏性操作：打开本地文件选择器，选择一个 Minecraft 资源包 ZIP，解析其中的 PNG 与 .mcmeta，新建工作区并导入。只读取本地文件，不上传网络；用户取消选择时返回 cancelled。',
      parameters: { type:'object', properties:{} },
      destructive:true,
      handler: async function(){
        const files = await pickFiles(ZIP_ACCEPT, false);
        if(!files.length) return { cancelled:true };
        const result = await importZipFile(files[0]);
        const imported = Number(result.imported) || 0;
        const failed = Number(result.failed) || 0;
        const total = Number(result.total) || 0;
        return {
          cancelled:false,
          wsId:result.wsId || null,
          workspaceName:result.workspaceName || '',
          imported,
          failed,
          total,
          summary:result.wsId
            ? '已导入 ' + imported + ' 项到新工作区「' + result.workspaceName + '」' +
              (failed ? '，失败 ' + failed : '')
            : '没有从 ZIP 中导入纹理' + (failed ? '，失败 ' + failed : '')
        };
      }
    });

    agent.registerTool({
      name: 'import_model_file',
      description: '破坏性操作：打开本地文件选择器，把 .bbmodel 或 .json 模型导入模型库。省略 setId 时每个文件新建一个模型集；给定 setId 时作为新部件加入该模型集。只读取本地文件，不上传网络；用户取消选择时返回 cancelled。',
      parameters: {
        type:'object',
        properties:{
          setId:{ type:'string', description:'目标模型集 ID；省略时新建模型集' }
        }
      },
      destructive:true,
      handler: async function(args){
        args = args || {};
        const files = await pickFiles(MODEL_ACCEPT, true);
        if(!files.length) return { cancelled:true };
        const result = await importModelFiles(files, args.setId);
        const setText = result.sets.map(s => s.name + '（' + s.parts + ' 部件）').join('、');
        return {
          cancelled:false,
          imported:result.ok,
          failed:result.failed,
          lastId:result.lastId,
          sets:result.sets,
          summary:'模型库已导入 ' + result.ok + ' 项' + (result.failed ? '，失败 ' + result.failed : '') +
            (setText ? '：' + setText : '')
        };
      }
    });

    agent.registerTool({
      name: 'import_asset_files',
      description: '破坏性操作：打开本地文件选择器，把图片或 ZIP 资源包导入素材库（原版 / 模组 / 本地参考素材）。只读取本地文件，不上传网络；用户取消选择时返回 cancelled。',
      parameters: {
        type:'object',
        properties:{
          kind:{ type:'string', enum:['image','zip'], description:'导入类型：image 只选图片，zip 只选 ZIP；省略则允许混合选择' }
        }
      },
      destructive:true,
      handler: async function(args){
        args = args || {};
        const kind = args.kind === 'image' || args.kind === 'zip' ? args.kind : '';
        const accept = kind === 'image' ? IMAGE_ACCEPT : kind === 'zip' ? ZIP_ACCEPT : (IMAGE_ACCEPT + ',' + ZIP_ACCEPT);
        const files = await pickFiles(accept, kind !== 'zip');
        if(!files.length) return { cancelled:true };
        const result = await importAssetFiles(files);
        return Object.assign({ cancelled:false }, result, {
          summary:'素材库已处理 ' + (result.images + result.archives) + ' 个文件' +
            (result.ignored ? '，忽略 ' + result.ignored + ' 个不支持的文件' : '')
        });
      }
    });

    return true;
  }

  function waitForAgent(){
    if(registerTools()) return;
    if(typeof window === 'undefined' || typeof document === 'undefined') return;
    let tries = 0;
    const timer = setInterval(() => {
      if(registerTools() || ++tries >= 100) clearInterval(timer);
    }, 50);
    try{
      document.addEventListener('DOMContentLoaded', () => {
        if(registerTools()) clearInterval(timer);
      }, { once:true });
    }catch(_){}
  }

  waitForAgent();

  return {
    pickFiles,
    importTextureFiles,
    importZipFile,
    importModelFiles,
    importAssetFiles,
    _registerTools:registerTools
  };
})();

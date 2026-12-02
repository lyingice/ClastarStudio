/* ============================================================
   AI 助手：项目上下文 / 索引
   ------------------------------------------------------------
   - 经典脚本，无构建；通过 window.PWAgentContext 暴露
   - 快照 / 提示词只读元数据，不复制 dataURL
   - 索引按需扫描 + 5 秒内存缓存；不做嵌入，只做小写包含匹配
   - 加载时 window.PWAgent 已存在，直接注册只读工具
   ============================================================ */
(() => {
  const CACHE_TTL = 5000;
  const MAX_LIMIT = 100;
  const MAX_PROMPT = 800;
  const KIND_ORDER = { card:0, texture:1, model:2, asset:3, plugin:4 };
  const VALID_KINDS = new Set(['card', 'texture', 'model', 'asset', 'plugin']);
  const SLOT_NAMES = {
    all:'全部六面', north:'北面', south:'南面', east:'东面', west:'西面', up:'顶面', down:'底面',
    top:'顶面', side:'侧面', bottom:'底面', cross:'交叉平面', crop:'作物', plant:'植物',
    particle:'粒子', texture:'纹理'
  };
  const ARMOR_NAMES = { layer1:'层 1 · 头盔 / 胸甲 / 靴子', layer2:'层 2 · 护腿' };
  const ROLE_NAMES = ['独立 / 四边', '左右连接', '上下连接', '内角 / 交叉', '内部填充'];

  let cache = null;
  let cacheAt = 0;
  let cacheToken = 0;
  let building = null;

  /* ---------------- 基础工具 ---------------- */
  function str(value){ return value == null ? '' : String(value); }
  function lower(value){ return str(value).toLowerCase(); }
  function clampInt(value, fallback, min, max){
    const n = Number(value);
    if(!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  function errorMessage(err){
    if(err == null) return '未知错误';
    if(typeof err === 'string') return err;
    return err.message || String(err);
  }
  function safeWorkspaces(){
    try{
      if(typeof WS === 'undefined' || !Array.isArray(WS)) return [];
      return WS;
    }catch(_){ return []; }
  }
  function projectWorkspaces(){
    return safeWorkspaces().filter(w => w && !w.assetLibrary);
  }
  function currentProject(){
    try{
      if(typeof currentWS === 'function'){
        const w = currentWS();
        if(w && !w.assetLibrary) return w;
      }
    }catch(_){}
    try{
      if(typeof S !== 'undefined' && S && S.wsId){
        return safeWorkspaces().find(w => w && w.id === S.wsId && !w.assetLibrary) || null;
      }
    }catch(_){}
    return null;
  }
  function walkCards(cards, fn){
    (Array.isArray(cards) ? cards : []).forEach(card => {
      if(!card) return;
      if(card.type === 'folder'){
        walkCards(card.cards, fn);
        return;
      }
      fn(card);
    });
  }
  function countCards(ws){
    let n = 0;
    ((ws && Array.isArray(ws.cats)) ? ws.cats : []).forEach(cat => {
      walkCards(cat && cat.cards, () => { n++; });
    });
    return n;
  }
  function isAnimated(card){
    try{
      if(typeof isTextureAnimation === 'function') return !!isTextureAnimation(card);
    }catch(_){}
    return !!(card && card.anim);
  }

  /* 只列槽位 key / 标签，不读取或复制纹理数据 */
  function textureSlotsOfCard(card){
    const out = [];
    if(!card || card.type === 'folder') return out;
    if(card.full){
      out.push({
        slot: 'full',
        label: card.anim ? '主纹理 · 动画条带' : (card.ctex ? '主纹理 · 自定义纹理' : '主纹理'),
        kind: 'full'
      });
    }
    if(card.block && card.block.textures && typeof card.block.textures === 'object'){
      Object.keys(card.block.textures).forEach(key => {
        out.push({ slot:'block:' + key, label:'方块材质 · ' + (SLOT_NAMES[key] || key), kind:'block' });
      });
    }
    if(card.composite && Array.isArray(card.composite.sources)){
      card.composite.sources.forEach((_, i) => {
        out.push({ slot:'composite:' + i, label:'连接纹理 ' + (i + 1) + ' · ' + (ROLE_NAMES[i] || '来源'), kind:'composite' });
      });
    }
    if(card.armor && card.armor.textures && typeof card.armor.textures === 'object'){
      Object.keys(card.armor.textures).forEach(key => {
        out.push({ slot:'armor:' + key, label:'盔甲 · ' + (ARMOR_NAMES[key] || key), kind:'armor' });
      });
    }
    return out;
  }

  function locateCard(id){
    const cardId = str(id);
    if(!cardId) return null;
    try{
      if(typeof findCardAnywhere === 'function'){
        const hit = findCardAnywhere(cardId);
        if(hit && hit.card) return hit;
      }
    }catch(_){}
    for(const ws of safeWorkspaces()){
      for(const cat of (Array.isArray(ws.cats) ? ws.cats : [])){
        for(const card of (Array.isArray(cat.cards) ? cat.cards : [])){
          if(!card) continue;
          if(card.id === cardId && card.type !== 'folder') return { ws, cat, card };
          if(card.type === 'folder' && Array.isArray(card.cards)){
            const found = card.cards.find(item => item && item.id === cardId);
            if(found) return { ws, cat, folder:card, card:found };
          }
        }
      }
    }
    return null;
  }

  function activeTabInfo(){
    try{
      if(typeof S === 'undefined' || !S || !Array.isArray(S.tabs)) return null;
      const tab = S.tabs.find(t => t.id === S.active) || null;
      if(!tab) return null;
      return {
        id: tab.id,
        kind: tab.kind || '',
        title: tab.title || '',
        payloadId: tab.payload && tab.payload.id != null ? String(tab.payload.id) : null
      };
    }catch(_){ return null; }
  }

  /* ---------------- 上下文快照 / 提示词 ---------------- */
  function snapshot(){
    try{
      const tab = activeTabInfo();
      const ws = currentProject();
      const workspaceCards = ws ? countCards(ws) : 0;
      let cardInfo = null;
      if(tab && tab.payloadId){
        const hit = locateCard(tab.payloadId);
        if(hit && hit.card){
          const card = hit.card;
          const slots = textureSlotsOfCard(card);
          cardInfo = {
            id: card.id,
            name: card.name || '未命名',
            badge: card.badge || '',
            type: card.type || 'item',
            meta: card.meta || '',
            anim: isAnimated(card),
            workspace: hit.ws ? { id:hit.ws.id, name:hit.ws.name || '' } : null,
            textureSlots: slots,
            textureSlotCount: slots.length
          };
        }
      }
      return {
        activeTab: tab,
        workspace: ws ? {
          id: ws.id,
          name: ws.name || '',
          categories: (Array.isArray(ws.cats) ? ws.cats : []).length,
          cards: workspaceCards
        } : null,
        workspaceCardCount: workspaceCards,
        card: cardInfo
      };
    }catch(err){
      return { error: errorMessage(err) };
    }
  }

  function prompt(){
    try{
      const ws = currentProject();
      const tab = activeTabInfo();
      const bits = [];
      if(ws){
        bits.push('当前工作区「' + (ws.name || '未命名') + '」有 ' + countCards(ws) +
          ' 张卡片、' + (Array.isArray(ws.cats) ? ws.cats.length : 0) + ' 个分类。');
      }else{
        bits.push('当前没有打开的项目工作区。');
      }
      if(tab){
        let line = '当前标签「' + (tab.title || tab.kind || '未命名') + '」';
        if(tab.payloadId) line += '（对象 ID ' + tab.payloadId + '）';
        bits.push(line + '。');
        if(tab.payloadId){
          const hit = locateCard(tab.payloadId);
          if(hit && hit.card){
            const card = hit.card;
            bits.push('当前卡片「' + (card.name || '未命名') + '」（' +
              (card.badge || '纹理') + ' / ' + (card.type || 'item') +
              (isAnimated(card) ? ' / 动画' : '') + '，纹理槽 ' +
              textureSlotsOfCard(card).length + ' 个）。');
          }
        }
      }
      bits.push('上下文工具：context_get、project_overview、index_search、index_stats。' +
        '先检索再操作，不要编造 ID；写操作前先预览并等待确认；实际可用工具以工具列表为准。');
      let text = bits.join('');
      if(text.length > MAX_PROMPT) text = text.slice(0, MAX_PROMPT - 1) + '…';
      return text;
    }catch(_){ return ''; }
  }

  function invalidate(){
    cache = null;
    cacheAt = 0;
    cacheToken++;
  }
  try{
    document.addEventListener('pw-data-change', invalidate);
    document.addEventListener('pw-plugins-change', invalidate);
  }catch(_){}

  /* ---------------- 统计 ---------------- */
  async function countModels(){
    try{
      if(typeof PWModels !== 'undefined' && PWModels && typeof PWModels.ensureLoaded === 'function'){
        await PWModels.ensureLoaded();
        const sets = typeof PWModels._getSets === 'function' ? PWModels._getSets() : [];
        return Array.isArray(sets) ? sets.length : 0;
      }
    }catch(_){}
    return 0;
  }
  function countPlugins(){
    try{
      if(typeof PWPlugins !== 'undefined' && PWPlugins && typeof PWPlugins.list === 'function'){
        const list = PWPlugins.list();
        return Array.isArray(list) ? list.length : 0;
      }
    }catch(_){}
    return 0;
  }
  async function stats(){
    const list = projectWorkspaces();
    let cards = 0;
    let textures = 0;
    list.forEach(ws => {
      (Array.isArray(ws.cats) ? ws.cats : []).forEach(cat => {
        walkCards(cat && cat.cards, card => {
          cards++;
          textures += textureSlotsOfCard(card).length;
        });
      });
    });
    return {
      workspaces: list.length,
      cards,
      textures,
      models: await countModels(),
      plugins: countPlugins()
    };
  }

  /* ---------------- 索引 ---------------- */
  function field(text, weight, prefix){
    const s = lower(text);
    if(!s) return null;
    return { s, w:weight, p:prefix == null ? weight : prefix };
  }
  function scoreEntry(entry, tokens){
    const fields = entry._fields || [];
    let total = 0;
    for(const token of tokens){
      let best = -1;
      for(const f of fields){
        let score = -1;
        if(f.s === token) score = f.w * 2 + f.p;
        else if(f.s.startsWith(token)) score = f.w + f.p;
        else if(f.s.includes(token)) score = f.w;
        if(score > best) best = score;
      }
      if(best < 0) return -1;
      total += best;
    }
    return total;
  }

  async function buildIndex(){
    const items = [];
    const workspaces = projectWorkspaces();

    workspaces.forEach(ws => {
      const wsName = str(ws.name);
      (Array.isArray(ws.cats) ? ws.cats : []).forEach(cat => {
        const catName = str(cat && cat.name);
        walkCards(cat && cat.cards, card => {
          const name = str(card.name) || '未命名';
          const badge = str(card.badge);
          const type = str(card.type) || 'item';
          const meta = str(card.meta);
          const anim = isAnimated(card);
          items.push({
            kind:'card',
            id:str(card.id),
            name,
            workspace:wsName,
            meta,
            extra:{ badge, type, anim, category:catName, workspaceId:ws.id },
            _wsId:ws.id,
            _anim:anim,
            _fields:[
              field(name, 60, 90),
              field(meta, 20, 24),
              field(badge, 18, 22),
              field(type, 10, 12),
              field(catName, 16, 20),
              field(wsName, 8, 10),
              field(catName + ' / ' + name, 28, 34)
            ].filter(Boolean)
          });
          textureSlotsOfCard(card).forEach(slot => {
            const display = name + ' · ' + slot.label;
            items.push({
              kind:'texture',
              id:str(card.id) + '::' + slot.slot,
              name:display,
              workspace:wsName,
              meta:slot.label,
              extra:{
                cardId:card.id, cardName:name, slot:slot.slot, label:slot.label,
                kind:slot.kind, badge, anim, workspaceId:ws.id
              },
              _wsId:ws.id,
              _anim:anim,
              _fields:[
                field(display, 55, 80),
                field(slot.label, 30, 36),
                field(slot.slot, 35, 40),
                field(meta, 14, 16),
                field(badge, 10, 12),
                field(catName, 12, 14),
                field(wsName, 8, 10)
              ].filter(Boolean)
            });
          });
        });
      });
    });

    /* 模型库：异步加载，失败忽略 */
    try{
      if(typeof PWModels !== 'undefined' && PWModels && typeof PWModels.ensureLoaded === 'function'){
        await PWModels.ensureLoaded();
        const sets = typeof PWModels._getSets === 'function' ? PWModels._getSets() : [];
        (Array.isArray(sets) ? sets : []).forEach(set => {
          if(!set) return;
          const parts = Array.isArray(set.parts) ? set.parts : [];
          const partNames = parts.map(p => str(p && p.name)).filter(Boolean).join(' ');
          const name = str(set.name) || '未命名模型集';
          const meta = parts.length + ' 个部件' + (set.namespace ? ' · ' + set.namespace : '');
          items.push({
            kind:'model',
            id:str(set.id),
            name,
            workspace:null,
            meta,
            extra:{
              namespace:set.namespace || null,
              parts:parts.length,
              partNames:partNames.slice(0, 200),
              updatedAt:set.updatedAt || null
            },
            _wsId:null,
            _anim:false,
            _fields:[
              field(name, 60, 90),
              field(partNames, 25, 30),
              field(set.namespace, 22, 26),
              field(meta, 8, 10)
            ].filter(Boolean)
          });
        });
      }
    }catch(_){}

    /* 素材库：可选接口，失败忽略 */
    try{
      if(typeof PWAssets !== 'undefined' && PWAssets && typeof PWAssets.allCards === 'function'){
        const list = PWAssets.allCards();
        (Array.isArray(list) ? list : []).forEach(item => {
          const card = item && item.card;
          if(!card || !card.id) return;
          const ref = card.ref || {};
          const name = str(card.name) || '未命名素材';
          const meta = [ref.namespace, ref.category, ref.path].filter(Boolean).join(' · ');
          items.push({
            kind:'asset',
            id:str(card.id),
            name,
            workspace:null,
            meta,
            extra:{
              namespace:ref.namespace || null,
              category:ref.category || null,
              group:ref.group || null,
              path:ref.path || '',
              width:ref.width || null,
              height:ref.height || null,
              local:!!card.local
            },
            _wsId:null,
            _anim:false,
            _fields:[
              field(name, 60, 90),
              field(ref.path, 45, 55),
              field(ref.namespace, 24, 28),
              field(ref.category, 20, 24),
              field(ref.group, 16, 20),
              field(ref.source, 10, 12),
              field(card.meta, 12, 14)
            ].filter(Boolean)
          });
        });
      }
    }catch(_){}

    /* 已安装插件 */
    try{
      if(typeof PWPlugins !== 'undefined' && PWPlugins && typeof PWPlugins.list === 'function'){
        const list = PWPlugins.list();
        (Array.isArray(list) ? list : []).forEach(entry => {
          const manifest = (entry && entry.manifest) || {};
          if(!manifest.id) return;
          const tools = Array.isArray(manifest.tools) ? manifest.tools : [];
          const toolNames = tools.map(t => str(t && (t.name || t.title))).filter(Boolean).join(' ');
          const name = str(manifest.name) || str(manifest.id);
          items.push({
            kind:'plugin',
            id:str(manifest.id),
            name,
            workspace:null,
            meta:str(manifest.version ? 'v' + manifest.version : '') +
              (entry.enabled === false ? ' · 已停用' : ' · 已启用'),
            extra:{
              version:manifest.version || null,
              enabled:entry.enabled !== false,
              tools:tools.length,
              description:str(manifest.description).slice(0, 240)
            },
            _wsId:null,
            _anim:false,
            _fields:[
              field(name, 60, 90),
              field(manifest.id, 30, 36),
              field(manifest.description, 15, 18),
              field(toolNames, 20, 24)
            ].filter(Boolean)
          });
        });
      }
    }catch(_){}

    return items;
  }

  function getIndex(force){
    const now = Date.now();
    if(!force && cache && (now - cacheAt) < CACHE_TTL) return Promise.resolve(cache);
    if(building) return building;
    const token = cacheToken;
    building = buildIndex()
      .then(items => {
        if(token === cacheToken){
          cache = items;
          cacheAt = Date.now();
        }
        return items;
      })
      .catch(() => cache || [])
      .finally(() => { building = null; });
    return building;
  }

  async function search(query, opts){
    opts = opts || {};
    const words = lower(query).trim();
    const tokens = words ? words.split(/\s+/).filter(Boolean) : [];
    let kind = lower(opts.kind);
    if(kind && kind !== 'all'){
      if(kind.endsWith('s')) kind = kind.slice(0, -1);
    }else{
      kind = '';
    }
    if(kind && !VALID_KINDS.has(kind)) kind = '';
    const workspaceId = opts.workspaceId == null ? '' : str(opts.workspaceId);
    const animationOnly = opts.hasAnimation === true;
    const limit = clampInt(opts.limit, 30, 1, MAX_LIMIT);

    const items = await getIndex();
    const scored = [];
    items.forEach(item => {
      if(kind && item.kind !== kind) return;
      if(workspaceId && item._wsId !== workspaceId) return;
      if(animationOnly && !item._anim) return;
      if(tokens.length){
        const score = scoreEntry(item, tokens);
        if(score < 0) return;
        scored.push({ item, score });
      }else{
        scored.push({ item, score:0 });
      }
    });
    scored.sort((a, b) => {
      if(b.score !== a.score) return b.score - a.score;
      const kindDiff = (KIND_ORDER[a.item.kind] || 0) - (KIND_ORDER[b.item.kind] || 0);
      if(kindDiff) return kindDiff;
      return str(a.item.name).localeCompare(str(b.item.name), 'zh');
    });
    return scored.slice(0, limit).map(entry => ({
      kind:entry.item.kind,
      id:entry.item.id,
      name:entry.item.name,
      workspace:entry.item.workspace,
      meta:entry.item.meta || '',
      score:Math.round(entry.score),
      extra:entry.item.extra || {}
    }));
  }

  /* ---------------- 项目概览（供工具使用） ---------------- */
  async function projectOverview(workspaceId){
    let ws = null;
    if(workspaceId){
      ws = projectWorkspaces().find(w => w.id === workspaceId) || null;
      if(!ws) throw new Error('找不到指定工作区：' + workspaceId);
    }else{
      ws = currentProject();
      if(!ws) throw new Error('当前没有打开的项目工作区');
    }
    const byBadge = {};
    const byType = {};
    let cards = 0;
    let animations = 0;
    let textureSlots = 0;
    (Array.isArray(ws.cats) ? ws.cats : []).forEach(cat => {
      walkCards(cat && cat.cards, card => {
        cards++;
        const badge = str(card.badge) || '未分类';
        const type = str(card.type) || 'item';
        byBadge[badge] = (byBadge[badge] || 0) + 1;
        byType[type] = (byType[type] || 0) + 1;
        if(isAnimated(card)) animations++;
        textureSlots += textureSlotsOfCard(card).length;
      });
    });
    return {
      workspaceId: ws.id,
      name: ws.name || '',
      categories: (Array.isArray(ws.cats) ? ws.cats : []).length,
      cards,
      byBadge,
      byType,
      animations,
      textureSlots,
      models: await countModels()
    };
  }

  /* ---------------- 注册工具 ---------------- */
  function registerTools(){
    const api = window.PWAgent;
    if(!api || typeof api.registerTool !== 'function') return false;
    api.registerTool({
      name: 'context_get',
      description: '获取当前项目上下文：当前标签页、当前工作区、当前卡片（类型、徽标、纹理槽）和工作区卡片数量。只读，不含图片数据。',
      parameters: { type:'object', properties:{} },
      handler(){ return snapshot(); }
    });
    api.registerTool({
      name: 'project_overview',
      description: '查看一个工作区的项目概览：工作区名称、分类数、卡片数、按徽标/类型统计、动画卡片数、纹理槽位数和模型库模型集数量。省略 workspaceId 时使用当前工作区。',
      parameters: {
        type:'object',
        properties:{
          workspaceId:{ type:'string', description:'工作区 ID；省略时使用当前工作区' }
        }
      },
      handler(args){ return projectOverview(args && args.workspaceId); }
    });
    api.registerTool({
      name: 'index_search',
      description: '搜索项目卡片、纹理槽位、模型库、素材库和已安装插件。按名称 / 元信息 / 路径 / 槽位做小写包含匹配并给前缀加权，不做嵌入。query 留空时按类型列出前 N 项。只读，不修改数据。',
      parameters: {
        type:'object',
        properties:{
          query:{ type:'string', description:'搜索关键词；留空时按类型列出' },
          kind:{ type:'string', enum:['card','texture','model','asset','plugin'], description:'限定结果类型；省略则搜索全部' },
          workspaceId:{ type:'string', description:'限定项目工作区 ID（仅卡片 / 纹理）' },
          hasAnimation:{ type:'boolean', description:'为 true 时只返回动画卡片或动画纹理槽' },
          limit:{ type:'number', minimum:1, maximum:100, description:'最多返回数量，默认 30' }
        }
      },
      handler(args){ args = args || {}; return search(args.query, args); }
    });
    api.registerTool({
      name: 'index_stats',
      description: '返回当前项目索引统计：工作区数、卡片数、纹理槽位数、模型集数和已安装插件数。',
      parameters: { type:'object', properties:{} },
      handler(){ return stats(); }
    });
    return true;
  }
  if(!registerTools()){
    try{ document.addEventListener('DOMContentLoaded', registerTools, { once:true }); }catch(_){}
  }

  window.PWAgentContext = { snapshot, prompt, invalidate, stats, search };
})();

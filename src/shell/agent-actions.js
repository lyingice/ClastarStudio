/* ============================================================
   AI 助手：动作快照 / 撤销 / 审计
   ------------------------------------------------------------
   - 经典脚本，无构建；通过 window.PWAgentActions 暴露
   - 破坏性工具执行前对 WS/TRASH/RECENT/S.wsId 做内存 JSON 快照（最多 3 个）
   - 审计日志写入 localStorage，最多 200 条；不存 dataURL / 完整代码
   - 快照只存在内存中，刷新页面后失效
   ============================================================ */
(() => {
  const LS_AUDIT = 'pixelWorkshop_agentAudit_v1';
  const MAX_AUDIT = 200;
  const MAX_SNAPSHOTS = 3;
  const MAX_SNAPSHOT_CHARS = 6 * 1024 * 1024;
  const MAX_STRING = 160;
  const MAX_ARGS_JSON = 1800;
  const OMIT_KEYS = new Set(['dataurl', 'thumb', 'full', 'raw', 'html', 'code', 'script', 'base64', 'buffer']);

  const snapshots = [];
  let pendingSnapshot = null;
  let pendingNote = '';

  function errorMessage(err){
    if(err == null) return '未知错误';
    if(typeof err === 'string') return err;
    return err.message || String(err);
  }
  function truncate(text, limit){
    const s = String(text == null ? '' : text);
    if(s.length <= limit) return s;
    return s.slice(0, limit) + '…[截断 共' + s.length + '字]';
  }
  function clampInt(value, fallback, min, max){
    const n = Number(value);
    if(!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  /* ---------------- 审计数据脱敏 ---------------- */
  function sanitizeAuditValue(value, depth, seen){
    depth = depth || 0;
    seen = seen || new Set();
    if(typeof value === 'string'){
      if(/^data:/i.test(value)) return '[数据已省略]';
      return truncate(value, MAX_STRING);
    }
    if(value == null || typeof value !== 'object') return value;
    if(depth >= 3) return '[…]';
    if(seen.has(value)) return '[循环数据]';
    seen.add(value);
    let out;
    if(Array.isArray(value)){
      out = value.slice(0, 20).map(item => sanitizeAuditValue(item, depth + 1, seen));
    }else{
      out = {};
      Object.keys(value).slice(0, 30).forEach(key => {
        if(OMIT_KEYS.has(key.toLowerCase())){
          out[key] = '[已省略]';
          return;
        }
        out[key] = sanitizeAuditValue(value[key], depth + 1, seen);
      });
    }
    seen.delete(value);
    return out;
  }
  function argsSummary(args){
    if(args == null) return null;
    if(typeof args !== 'object') return truncate(args, MAX_STRING);
    const safe = sanitizeAuditValue(args);
    let text = '';
    try{ text = JSON.stringify(safe); }
    catch(_){ return '[参数无法序列化]'; }
    if(text && text.length > MAX_ARGS_JSON){
      return { truncated:true, preview:text.slice(0, MAX_ARGS_JSON) + '…' };
    }
    return safe;
  }
  function impactSummary(result, ok, error){
    const failed = ok === false || (result && typeof result === 'object' && result.error);
    if(failed){
      const msg = error || (result && result.error) || '未知错误';
      return truncate('失败：' + msg, 200);
    }
    if(result == null) return '完成';
    if(typeof result !== 'object') return truncate('返回 ' + result, 200);
    if(result.denied) return '用户拒绝';
    const bits = [];
    if(Array.isArray(result)) bits.push('返回 ' + result.length + ' 项');
    if(Array.isArray(result.variants)) bits.push('变种 ' + result.variants.length + ' 个');
    if(result.cardId) bits.push('卡片 ' + (result.cardName || result.cardId));
    if(result.assetId) bits.push('资产 ' + result.assetId);
    if(result.slot) bits.push('槽位 ' + result.slot);
    if(result.workspaceId) bits.push('工作区 ' + result.workspaceId);
    if(result.setId) bits.push('模型集 ' + result.setId);
    if(result.partId) bits.push('部件 ' + result.partId);
    if(result.draftId) bits.push('草稿 ' + result.draftId);
    if(result.pngCount != null) bits.push('PNG ' + result.pngCount + ' 张');
    if(result.fileCount != null) bits.push('文件 ' + result.fileCount + ' 个');
    if(result.filename) bits.push(String(result.filename));
    if(result.deleted) bits.push('已删除');
    if(result.opened) bits.push('已打开');
    if(result.restored) bits.push('已恢复快照');
    if(result.installed) bits.push('已安装');
    if(!bits.length){
      const keys = Object.keys(result).filter(key => !/^(dataurl|thumb|full)$/i.test(key));
      bits.push(keys.length ? '字段 ' + keys.slice(0, 3).join(', ') : '完成');
    }
    return truncate(bits.join(' · '), 200);
  }

  function readAudit(){
    try{
      const raw = localStorage.getItem(LS_AUDIT);
      if(!raw) return [];
      const data = JSON.parse(raw);
      if(Array.isArray(data)) return data;
      if(data && Array.isArray(data.entries)) return data.entries;
      return [];
    }catch(_){ return []; }
  }
  function writeAudit(list){
    try{
      localStorage.setItem(LS_AUDIT, JSON.stringify(list.slice(-MAX_AUDIT)));
      return true;
    }catch(_){ return false; }
  }

  /* ---------------- 快照 ---------------- */
  function beforeTool(name, args, tool){
    pendingSnapshot = null;
    pendingNote = '';
    try{
      if(!tool || !(tool.destructive || tool.snapshot === true)) return null;
      if(String(name) === 'undo_last_action') return null;
      if(typeof WS === 'undefined' || !Array.isArray(WS)){
        pendingNote = '快照跳过：项目数据尚未加载';
        return null;
      }
      const data = {
        v: 1,
        at: Date.now(),
        ws: WS,
        trash: (typeof TRASH !== 'undefined' ? TRASH : []),
        recent: (typeof RECENT !== 'undefined' ? RECENT : []),
        wsId: (typeof S !== 'undefined' && S ? S.wsId : null)
      };
      const text = JSON.stringify(data);
      if(text.length > MAX_SNAPSHOT_CHARS){
        pendingNote = '快照跳过：数据 ' + (text.length / (1024 * 1024)).toFixed(1) + 'MB，超过 6MB 上限';
        return null;
      }
      const id = 'snap_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
      snapshots.push({ id, at:data.at, tool:String(name || ''), text, size:text.length });
      while(snapshots.length > MAX_SNAPSHOTS) snapshots.shift();
      pendingSnapshot = { id };
      return id;
    }catch(err){
      pendingNote = '快照失败：' + truncate(errorMessage(err), 120);
      return null;
    }
  }

  function afterTool(name, args, result, ok, error){
    try{
      const snap = pendingSnapshot;
      const note = pendingNote;
      pendingSnapshot = null;
      pendingNote = '';
      const okFlag = ok !== false && !(result && typeof result === 'object' && result.error);
      const entry = {
        id: 'aud_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
        at: Date.now(),
        time: new Date().toISOString(),
        tool: String(name || ''),
        ok: okFlag,
        args: argsSummary(args),
        impact: impactSummary(result, okFlag, error)
      };
      if(snap) entry.snapshotId = snap.id;
      if(note) entry.note = truncate(note, 200);
      const list = readAudit();
      list.push(entry);
      if(!writeAudit(list) && !entry.note) entry.note = '审计日志写入失败（本地存储不可用）';
      return entry;
    }catch(_){
      pendingSnapshot = null;
      pendingNote = '';
      return null;
    }
  }

  /* ---------------- 撤销 ---------------- */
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
  function countProjectCards(){
    try{
      if(typeof WS === 'undefined' || !Array.isArray(WS)) return 0;
      let n = 0;
      WS.filter(w => w && !w.assetLibrary).forEach(ws => {
        (Array.isArray(ws.cats) ? ws.cats : []).forEach(cat => {
          walkCards(cat && cat.cards, () => { n++; });
        });
      });
      return n;
    }catch(_){ return 0; }
  }
  function cardExists(id){
    const cardId = String(id);
    try{
      if(typeof findCardAnywhere === 'function') return !!findCardAnywhere(cardId);
    }catch(_){}
    try{
      if(typeof WS === 'undefined' || !Array.isArray(WS)) return true;
      for(const ws of WS){
        for(const cat of (Array.isArray(ws.cats) ? ws.cats : [])){
          for(const card of (Array.isArray(cat.cards) ? cat.cards : [])){
            if(!card) continue;
            if(card.id === cardId) return true;
            if(card.type === 'folder' && Array.isArray(card.cards) &&
              card.cards.some(item => item && item.id === cardId)) return true;
          }
        }
      }
    }catch(_){ return true; }
    return false;
  }
  function closeMissingCardTabs(){
    const closed = [];
    try{
      if(typeof S === 'undefined' || !S || !Array.isArray(S.tabs)) return closed;
      const stale = S.tabs.filter(tab =>
        tab && tab.payload && typeof tab.payload.id === 'string' &&
        tab.payload.id && !cardExists(tab.payload.id)
      );
      stale.forEach(tab => {
        try{
          if(typeof closeTab !== 'function') return;
          closeTab(tab.id, true);
          closed.push(tab.title || tab.kind || String(tab.id));
        }catch(_){}
      });
    }catch(_){}
    return closed;
  }

  function undoLast(){
    try{
      const snap = snapshots.length ? snapshots[snapshots.length - 1] : null;
      if(!snap){
        return { error:'没有可撤销的快照。快照只保留本次页面最近 3 次破坏性操作，刷新页面后清空。' };
      }
      let data;
      try{ data = JSON.parse(snap.text); }
      catch(_){ return { error:'快照数据损坏，无法撤销' }; }
      if(!data || !Array.isArray(data.ws)) return { error:'快照数据不完整，无法撤销' };

      WS = data.ws;
      TRASH = Array.isArray(data.trash) ? data.trash : [];
      RECENT = Array.isArray(data.recent) ? data.recent : [];
      if(typeof S !== 'undefined' && S){
        const valid = data.wsId && WS.some(w => w.id === data.wsId && !w.assetLibrary);
        S.wsId = valid ? data.wsId : ((WS.find(w => !w.assetLibrary) || {}).id || null);
      }
      snapshots.pop();

      let saved = false;
      try{ if(typeof saveData === 'function') saved = saveData() !== false; }catch(_){}
      const closedTabs = closeMissingCardTabs();
      try{ if(typeof refreshList === 'function') refreshList(); }catch(_){}
      try{ if(typeof renderWorkspaces === 'function') renderWorkspaces(); }catch(_){}
      try{
        if(window.PWAgentContext && typeof window.PWAgentContext.invalidate === 'function'){
          window.PWAgentContext.invalidate();
        }
      }catch(_){}

      let workspace = null;
      try{
        if(typeof currentWS === 'function'){
          const ws = currentWS();
          if(ws) workspace = { id:ws.id, name:ws.name || '' };
        }
      }catch(_){}
      const summary = {
        restored: true,
        snapshotId: snap.id,
        snapshotAt: snap.at,
        action: snap.tool,
        workspace,
        cards: countProjectCards(),
        closedTabs
      };
      if(!saved) summary.warning = '本地存储写入失败，刷新后可能丢失恢复结果';
      if(/^model_/.test(snap.tool)) summary.note = '模型库数据不在快照范围内，模型改动未被撤销';
      return summary;
    }catch(err){
      return { error:'撤销失败：' + errorMessage(err) };
    }
  }

  function audit(limit){
    const n = clampInt(limit, 20, 1, 100);
    return readAudit().slice(-n).reverse();
  }

  /* ---------------- 注册工具 ---------------- */
  function registerTools(){
    const api = window.PWAgent;
    if(!api || typeof api.registerTool !== 'function') return false;
    api.registerTool({
      name: 'undo_last_action',
      description: '撤销最近一次 AI 破坏性操作：把项目数据（工作区、回收站、最近打开、当前工作区选择）恢复到该操作执行前的快照。只能撤销本次页面内保留的最多 3 次操作；模型库改动和已下载文件无法撤销。无参数。',
      parameters: { type:'object', properties:{} },
      destructive: false,
      handler(){ return undoLast(); }
    });
    api.registerTool({
      name: 'audit_log',
      description: '查看最近的 AI 工具审计日志（最新在前），包含工具名、时间、是否成功、参数摘要和影响摘要。不含图片数据与完整代码。',
      parameters: {
        type:'object',
        properties:{
          limit:{ type:'number', minimum:1, maximum:100, description:'返回条数，默认 20，最大 100' }
        }
      },
      handler(args){ return audit(args && args.limit); }
    });
    return true;
  }
  if(!registerTools()){
    try{ document.addEventListener('DOMContentLoaded', registerTools, { once:true }); }catch(_){}
  }

  window.PWAgentActions = { beforeTool, afterTool, undoLast, audit };
})();

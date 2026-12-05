/* 同一窗口内各画布和取色器共享历史，各自保留当前画笔色。 */
(function(){
  const KEY = 'pixelWorkshop_recentColors_v1';
  const MODE_KEY = 'pixelWorkshop_recentColorsMode_v1';
  const EVENT = 'pw-recent-colors-change';
  const LIMIT = 12;
  const MODES = ['persistent', 'session', 'off'];
  let savedRaw, saved = [], session = [];
  let mode = 'persistent';
  let localMode = false;

  function hexColor(value){
    if(typeof value !== 'string') return null;
    const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
    return match ? '#' + match[1].toLowerCase() : null;
  }
  function fromStorage(raw){
    try{
      const value = JSON.parse(raw);
      return Array.isArray(value) ? Array.from(new Set(value.map(hexColor).filter(Boolean))).slice(0, LIMIT) : [];
    }catch(_){ return []; }
  }
  function refreshSaved(){
    try{
      const raw = localStorage.getItem(KEY);
      if(raw !== savedRaw){ savedRaw = raw; saved = fromStorage(raw); }
    }catch(_){}
  }
  function refreshMode(){
    if(localMode) return;
    try{
      const value = localStorage.getItem(MODE_KEY);
      mode = MODES.includes(value) ? value : 'persistent';
    }catch(_){}
  }
  function colors(){
    if(mode === 'off') return [];
    return (mode === 'session' ? session : saved).slice();
  }
  function emit(){ document.dispatchEvent(new Event(EVENT)); }
  function config(){ return { mode, limit:LIMIT }; }
  function remember(value){
    const hex = hexColor(value);
    if(!hex || mode === 'off') return colors();
    // 先取同源其它窗口已提交的版本，不从某个编辑器的显示列表回写。
    const before = mode === 'session' ? session : saved;
    if(mode === 'persistent') refreshSaved();
    const list = mode === 'session' ? session : saved;
    if(list[0] !== hex){
      const next = [hex, ...list.filter(c => c !== hex)].slice(0, LIMIT);
      if(mode === 'session') session = next;
      else{
        saved = next;
        const raw = JSON.stringify(next);
        try{ localStorage.setItem(KEY, raw); savedRaw = raw; }catch(_){}
      }
    }
    if(before !== (mode === 'session' ? session : saved)) emit();
    return colors();
  }
  function setMode(next){
    if(!MODES.includes(next) || next === mode) return config();
    mode = next;
    try{ localStorage.setItem(MODE_KEY, mode); localMode = false; }
    catch(_){ localMode = true; }
    if(mode === 'persistent') refreshSaved();
    emit();
    return config();
  }

  refreshMode();
  refreshSaved();
  window.addEventListener('storage', e => {
    if(e.key !== null && e.key !== KEY && e.key !== MODE_KEY) return;
    try{ if(e.storageArea !== localStorage) return; }catch(_){ return; }
    refreshMode();
    refreshSaved();
    emit();
  });
  window.PWRecentColors = { colors, config, remember, setMode };
})();

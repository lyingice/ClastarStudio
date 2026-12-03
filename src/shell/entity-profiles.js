/* ============================================================
   实体类型扩展：插件 profile 注册表
   ------------------------------------------------------------
   - 插件 manifest.entityProfiles 可声明静态实体类型；
   - 插件运行时可通过 entity.registerProfile RPC 注册；
   - profile 使用宿主自有 cube/part schema，避免 CEM 坐标歧义；
   - 通过 window.PWEntityProfiles 暴露给外壳 / 插件 / AI。
   ============================================================ */
window.PWEntityProfiles = (() => {
  const LS_KEY = 'pixelWorkshop_entityProfiles_v1';
  const MAX_PROFILES_PER_PLUGIN = 20;
  const MAX_PROFILE_BYTES = 256 * 1024;
  const MAX_PARTS = 64;
  const MAX_BOXES = 1024;
  const MAX_BOXES_PER_PART = 256;
  const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}:[a-z0-9][a-z0-9._-]{0,63}$/i;
  const SLOT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
  const FACE_KEYS = ['north','south','east','west','up','down'];

  const runtime = new Map();      // profileId -> { profile, pluginId, source }
  const store = { v:1, plugins:{} };

  function errText(err){ return err && err.message ? err.message : String(err || '未知错误'); }
  function isNum(v){ return typeof v === 'number' && Number.isFinite(v); }
  function vec3(v, label){
    if(!Array.isArray(v) || v.length !== 3 || !v.every(isNum)) throw new Error(label + ' 必须是三个数字');
    return v.map(Number);
  }
  function uv2(v, label){
    if(!Array.isArray(v) || v.length !== 2 || !v.every(isNum)) throw new Error(label + ' 必须是两个数字 [u,v]');
    return v.map(Number);
  }
  function uv4(v, label){
    if(!Array.isArray(v) || v.length !== 4 || !v.every(isNum)) throw new Error(label + ' 必须是四个数字');
    return v.map(Number);
  }
  function clampSize(v, label){
    const n = Math.round(Number(v));
    if(!Number.isFinite(n) || n < 1 || n > 2048) throw new Error(label + ' 必须是 1–2048 的整数');
    return n;
  }
  function clone(value){
    try{ return JSON.parse(JSON.stringify(value)); }
    catch(_){ return null; }
  }
  function readStore(){
    try{
      const data = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
      if(data && data.v === 1 && data.plugins && typeof data.plugins === 'object') return data.plugins;
    }catch(_){}
    return {};
  }
  function writeStore(){
    try{ localStorage.setItem(LS_KEY, JSON.stringify({ v:1, plugins:store.plugins })); return true; }
    catch(_){ return false; }
  }

  function normalizeProfile(raw, pluginId){
    if(!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('profile 必须是对象');
    const plugin = String(pluginId || '').trim();
    if(!plugin) throw new Error('profile 缺少所属插件 id');
    const size = JSON.stringify(raw).length;
    if(size > MAX_PROFILE_BYTES) throw new Error('profile 体积超过 256KB');
    let id = String(raw.id || '').trim();
    if(!id) throw new Error('profile 缺少 id');
    if(!id.includes(':')) id = plugin + ':' + id;
    if(!ID_RE.test(id)) throw new Error('profile id 不合法：' + id + '（建议 pluginId:profileId）');
    const prefix = id.slice(0, id.indexOf(':')).toLowerCase();
    if(prefix !== plugin.toLowerCase())
      throw new Error('profile id 前缀必须是所属插件 id：' + plugin);
    const textureSize = raw.textureSize || [raw.w, raw.h];
    if(!Array.isArray(textureSize) || textureSize.length < 2) throw new Error('profile 缺少 textureSize [宽,高]');
    const w = clampSize(textureSize[0], 'textureSize[0]');
    const h = clampSize(textureSize[1], 'textureSize[1]');
    if(!Array.isArray(raw.slots) || !raw.slots.length) throw new Error('profile 至少需要一个纹理槽 slots');
    if(raw.slots.length > 16) throw new Error('profile 的 slots 最多 16 个');
    const seenSlots = new Set();
    const slots = raw.slots.map((slot, index) => {
      if(!slot || typeof slot !== 'object') throw new Error('slots[' + index + '] 必须是对象');
      const key = String(slot.key || '').trim();
      if(!SLOT_RE.test(key)) throw new Error('slots[' + index + '].key 不合法');
      if(seenSlots.has(key)) throw new Error('slots 重复：' + key);
      seenSlots.add(key);
      return {
        key,
        name: String(slot.name || key).slice(0, 40),
        desc: String(slot.desc || '').slice(0, 120),
        path: slot.path == null ? '' : String(slot.path).slice(0, 300)
      };
    });
    const model = raw.model && typeof raw.model === 'object' ? raw.model : null;
    if(!model || !Array.isArray(model.parts) || !model.parts.length) throw new Error('profile 缺少 model.parts');
    if(model.parts.length > MAX_PARTS) throw new Error('model.parts 最多 ' + MAX_PARTS + ' 个');
    let boxCount = 0;
    const parts = model.parts.map((part, pi) => {
      if(!part || typeof part !== 'object') throw new Error('model.parts[' + pi + '] 必须是对象');
      const boxes = Array.isArray(part.boxes) ? part.boxes : [];
      if(boxes.length > MAX_BOXES_PER_PART) throw new Error('model.parts[' + pi + '].boxes 最多 ' + MAX_BOXES_PER_PART + ' 个');
      const normBoxes = boxes.map((box, bi) => {
        boxCount++;
        if(boxCount > MAX_BOXES) throw new Error('模型方块总数最多 ' + MAX_BOXES + ' 个');
        if(!box || typeof box !== 'object') throw new Error('box[' + pi + ':' + bi + '] 必须是对象');
        const from = vec3(box.from, 'box.from');
        const to = vec3(box.to, 'box.to');
        const lo = from.map((v,i) => Math.min(v, to[i]));
        const hi = from.map((v,i) => Math.max(v, to[i]));
        if(lo.some(v => Math.abs(v) > 4096) || hi.some(v => Math.abs(v) > 4096))
          throw new Error('box[' + pi + ':' + bi + '] 坐标超出 -4096..4096');
        if(lo.some((v,i) => hi[i] - v < 0.0001)) throw new Error('box[' + pi + ':' + bi + '] 尺寸不能为 0');
        const slot = box.slot == null ? slots[0].key : String(box.slot);
        if(!seenSlots.has(slot)) throw new Error('box.slot 不存在：' + slot);
        const out = {
          from: lo, to: hi, slot,
          inflate: Math.max(0, Math.min(16, Number(box.inflate) || 0))
        };
        if(box.uv != null) out.uv = uv2(box.uv, 'box.uv');
        if(box.faces != null){
          if(typeof box.faces !== 'object' || Array.isArray(box.faces)) throw new Error('box.faces 必须是对象');
          out.faces = {};
          FACE_KEYS.forEach(face => {
            const value = box.faces[face];
            if(value == null) return;
            if(Array.isArray(value)){
              out.faces[face] = { uv: uv4(value, 'box.faces.' + face) };
            }else if(typeof value === 'object'){
              const fs = value.slot == null ? slot : String(value.slot);
              if(!seenSlots.has(fs)) throw new Error('box.faces.' + face + '.slot 不存在：' + fs);
              out.faces[face] = { slot:fs, uv: uv4(value.uv, 'box.faces.' + face + '.uv') };
            }else{
              throw new Error('box.faces.' + face + ' 必须是 UV 数组或 {uv,slot}');
            }
          });
        }
        return out;
      }).filter(Boolean);
      return {
        id: String(part.id || ('part' + pi)).slice(0, 40),
        pivot: part.pivot == null ? [0,0,0] : vec3(part.pivot, 'part.pivot'),
        rotation: part.rotation == null ? [0,0,0] : vec3(part.rotation, 'part.rotation'),
        boxes: normBoxes
      };
    });
    return {
      id: id.toLowerCase(),
      name: String(raw.name || id).slice(0, 48),
      badge: String(raw.badge || '实体').slice(0, 24),
      hint: String(raw.hint || (raw.name || id)).slice(0, 240),
      kind: String(raw.kind || 'entity_equipment').slice(0, 32),
      textureSize: [w,h], w, h,
      slots,
      model: { parts },
      pluginId: plugin,
      source: raw.source || 'plugin'
    };
  }

  function validateProfile(raw, pluginId){
    try{
      const profile = normalizeProfile(raw, pluginId);
      return { ok:true, profile };
    }catch(err){
      return { ok:false, error:errText(err) };
    }
  }
  function validateProfiles(list, pluginId){
    if(list == null) return { ok:true, profiles:[], errors:[] };
    if(!Array.isArray(list)) return { ok:false, profiles:[], errors:['entityProfiles 必须是数组'] };
    if(list.length > MAX_PROFILES_PER_PLUGIN) return { ok:false, profiles:[], errors:['entityProfiles 最多 ' + MAX_PROFILES_PER_PLUGIN + ' 个'] };
    const errors = [], profiles = [];
    list.forEach((raw, i) => {
      const r = validateProfile(raw, pluginId);
      if(r.ok) profiles.push(r.profile);
      else errors.push('entityProfiles[' + i + ']：' + r.error);
    });
    return { ok:errors.length === 0, profiles, errors };
  }

  function allPlugins(){
    try{
      if(typeof PWPlugins === 'undefined' || !PWPlugins || typeof PWPlugins.list !== 'function') return [];
      return PWPlugins.list().filter(p => p && p.manifest);
    }catch(_){ return []; }
  }
  function enabledPlugins(){
    return allPlugins().filter(p => p.enabled !== false);
  }
  function scan(){
    runtime.clear();
    const plugins = enabledPlugins();
    const installed = allPlugins();
    const installedIds = new Set(installed.map(p => String(p.manifest.id)));
    plugins.forEach(entry => {
      const pluginId = String(entry.manifest.id);
      const result = validateProfiles(entry.manifest.entityProfiles, pluginId);
      if(!result.ok){
        try{ console.warn('[entityProfiles] ' + pluginId, result.errors); }catch(_){}
      }
      result.profiles.forEach(profile => runtime.set(profile.id, { profile, pluginId, source:'manifest' }));
      const stored = store.plugins[pluginId];
      if(Array.isArray(stored)){
        const persisted = validateProfiles(stored, pluginId);
        persisted.profiles.forEach(profile => {
          if(!runtime.has(profile.id)) runtime.set(profile.id, { profile, pluginId, source:'runtime' });
        });
      }
    });
    /* 插件被删除 / 停用后清理持久化 profile */
    Object.keys(store.plugins).forEach(pluginId => {
      if(!installedIds.has(pluginId)) delete store.plugins[pluginId];
    });
    writeStore();
    document.dispatchEvent(new CustomEvent('pw-entity-profiles-change'));
    return list();
  }

  function register(raw, pluginId, opts){
    const plugin = String(pluginId || '').trim();
    if(!plugin) throw new Error('缺少插件 id');
    const profile = normalizeProfile(raw, plugin);
    const old = runtime.get(profile.id);
    if(old && old.pluginId !== plugin) throw new Error('profile id 已被其它插件占用：' + profile.id);
    runtime.set(profile.id, { profile, pluginId:plugin, source:'runtime' });
    if(!opts || opts.persist !== false){
      const list = Array.isArray(store.plugins[plugin]) ? store.plugins[plugin].slice() : [];
      const next = list.filter(p => {
        const id = String(p && p.id || '');
        const full = id.includes(':') ? id : plugin + ':' + id;
        return full.toLowerCase() !== profile.id;
      });
      next.push(clone(profile));
      store.plugins[plugin] = next.slice(-MAX_PROFILES_PER_PLUGIN);
      if(!writeStore()) throw new Error('实体类型保存失败：本地存储空间不足');
    }
    document.dispatchEvent(new CustomEvent('pw-entity-profiles-change'));
    return clone(profile);
  }

  function remove(id, pluginId){
    const profileId = String(id || '').trim().toLowerCase();
    const item = runtime.get(profileId);
    if(!item) return false;
    if(pluginId && item.pluginId !== String(pluginId)) throw new Error('不能删除其它插件的实体类型');
    runtime.delete(profileId);
    const list = Array.isArray(store.plugins[item.pluginId]) ? store.plugins[item.pluginId] : [];
    store.plugins[item.pluginId] = list.filter(p => {
      const raw = String(p && p.id || '');
      const full = raw.includes(':') ? raw : item.pluginId + ':' + raw;
      return full.toLowerCase() !== profileId;
    });
    writeStore();
    document.dispatchEvent(new CustomEvent('pw-entity-profiles-change'));
    return true;
  }
  function removePlugin(pluginId){
    const id = String(pluginId || '');
    let changed = false;
    for(const [key, item] of [...runtime]){
      if(item.pluginId === id){ runtime.delete(key); changed = true; }
    }
    if(store.plugins[id]){ delete store.plugins[id]; writeStore(); changed = true; }
    if(changed) document.dispatchEvent(new CustomEvent('pw-entity-profiles-change'));
  }

  function list(){
    return [...runtime.values()].map(item => clone(item.profile));
  }
  function get(id){
    const item = runtime.get(String(id || '').toLowerCase());
    return item ? clone(item.profile) : null;
  }
  function stats(){
    const plugins = new Set([...runtime.values()].map(item => item.pluginId));
    return { profiles:runtime.size, plugins:plugins.size };
  }
  function pluginProfiles(pluginId){
    const id = String(pluginId || '');
    return [...runtime.values()].filter(item => item.pluginId === id).map(item => clone(item.profile));
  }

  /* 初始化：读取持久化 runtime profile，并扫描已安装插件 */
  const initial = readStore();
  store.plugins = initial && typeof initial === 'object' ? initial : {};
  function init(){
    scan();
  }
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once:true });
  else setTimeout(init, 0);
  document.addEventListener('pw-plugins-change', scan);

  return {
    list, get, register, remove, removePlugin, scan, stats, pluginProfiles,
    validateProfile, validateProfiles,
    MAX_PROFILE_BYTES, MAX_PROFILES_PER_PLUGIN
  };
})();

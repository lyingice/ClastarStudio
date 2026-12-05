/* 导入包优先保存在桌面应用的数据目录；静态页面改用 IndexedDB。 */
const PWLocalPacks = (() => {
  const KINDS = ['textures', 'blocks', 'create'];
  const ROOT = '/api/local-packs';
  const MAX_BYTES = 128 * 1024 * 1024;
  const MAX_LOCAL_BYTES = 512 * 1024 * 1024;
  let adapterPromise, dbPromise;

  function assertKind(kind){
    if(!KINDS.includes(kind)) throw new Error('未知的本地内容包类型');
  }
  function assertId(id){
    if(!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的本地内容包 ID');
  }
  function safeName(name){
    const base = String(name || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f-\x9f]/g, '').replace(/:/g, '_').trim();
    return base && base !== '.' && base !== '..' ? Array.from(base).slice(0, 100).join('').trim() : '本地内容包.zip';
  }
  function newest(a,b){ return (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id); }
  function adapter(){
    if(!adapterPromise) adapterPromise = (async () => {
      if(location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return 'browser';
      // 桌面 API 暂时忙时仍走桌面存储，不把包误存到按端口隔离的 IndexedDB。
      if(globalThis.__CLASTAR_DESKTOP__ === true) return 'desktop';
      try{
        const res = await fetch(ROOT + '/health', {cache:'no-store', signal:AbortSignal.timeout(2500)});
        if(res.ok && (await res.json()).available === true) return 'desktop';
      }catch(_){}
      return 'browser';
    })();
    return adapterPromise;
  }
  async function desktop(url, options){
    const res = await fetch(ROOT + url, {cache:'no-store', signal:AbortSignal.timeout(60000), ...options});
    if(res.ok) return res;
    if(res.status === 404 && options?.method !== 'PUT') return null;
    const detail = await res.json().catch(() => null);
    throw new Error(detail?.error || '本地内容包存储不可用（HTTP ' + res.status + '）');
  }
  function openDB(){
    if(!dbPromise) dbPromise = new Promise((resolve, reject) => {
      if(!globalThis.indexedDB){ reject(new Error('当前环境无法保存本地内容包')); return; }
      const req = indexedDB.open('pixelWorkshop_localPacks', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('index', {keyPath:['kind','id']}).createIndex('kind', 'kind');
        req.result.createObjectStore('payloads', {keyPath:['kind','id']});
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('无法打开本地内容包数据库'));
    }).catch(err => { dbPromise = null; throw err; });
    return dbPromise;
  }
  async function useDB(stores, mode, operation){
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('本地内容包操作未完成'));
      try{ operation(tx, value => { result = value; }); }
      catch(err){ tx.abort(); reject(err); }
    });
  }
  function fields({id, name, size, updatedAt}){ return {id, name, size, updatedAt}; }
  async function list(kind){
    assertKind(kind);
    if(await adapter() === 'desktop'){
      const res = await desktop('/' + kind);
      return ((await res?.json())?.packs || []).sort(newest);
    }
    return useDB(['index'], 'readonly', (tx, resolve) => {
      const req = tx.objectStore('index').index('kind').getAll(kind);
      req.onsuccess = () => resolve(req.result.map(fields).sort(newest));
    });
  }
  async function read(kind, id){
    assertKind(kind); assertId(id);
    if(await adapter() === 'desktop') return (await desktop('/' + kind + '/' + id))?.blob() || null;
    return useDB(['payloads'], 'readonly', (tx, resolve) => {
      const req = tx.objectStore('payloads').get([kind,id]);
      req.onsuccess = () => resolve(req.result?.blob || null);
    });
  }
  async function save(kind, name, blob){
    assertKind(kind);
    if(!(blob instanceof Blob) || !blob.size || blob.size > MAX_BYTES) throw new Error('本地内容包大小须在 128 MiB 以内');
    if(!globalThis.crypto?.subtle) throw new Error('本地内容包需要桌面版、localhost 或 HTTPS');
    name = safeName(name);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const id = Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
    if(await adapter() === 'desktop'){
      const query = new URLSearchParams({name});
      const res = await desktop('/' + kind + '/' + id + '?' + query, {
        method:'PUT', headers:{'Content-Type':'application/zip'}, body:blob
      });
      return res.json();
    }
    // Ctrl+R 或正常退出不会影响已提交的事务。这个请求只减少浏览器自动回收的可能性。
    globalThis.navigator?.storage?.persist?.().catch(() => {});
    const record = {kind, id, name, size:blob.size, updatedAt:Date.now()};
    return useDB(['index','payloads'], 'readwrite', (tx, resolve) => {
      const index = tx.objectStore('index');
      const req = index.getAll();
      req.onsuccess = () => {
        const rows = req.result;
        const existing = rows.some(row => row.kind === kind && row.id === id);
        const total = rows.reduce((n, row) => n + row.size, 0);
        if(!existing && total + blob.size > MAX_LOCAL_BYTES){
          resolve(null);
          return;
        }
        if(!existing) tx.objectStore('payloads').put({kind, id, blob});
        index.put(record);
        resolve(fields(record));
      };
    }).then(saved => {
      if(!saved) throw new Error('本地内容包已达 512 MiB，请先清理不用的包');
      return saved;
    });
  }
  async function remove(kind, id){
    assertKind(kind); assertId(id);
    if(await adapter() === 'desktop'){
      const res = await desktop('/' + kind + '/' + id, {method:'DELETE'});
      return !!res;
    }
    await useDB(['index','payloads'], 'readwrite', tx => {
      tx.objectStore('index').delete([kind,id]);
      tx.objectStore('payloads').delete([kind,id]);
    });
    return true;
  }
  async function open(kind, id){
    const blob = await read(kind, id);
    if(!blob) return null;
    if(!blob.size || blob.size > MAX_BYTES) throw new Error('本地内容包大小无效');
    const limits = PWPackConvert.LIMITS;
    const entries = await PWArchive.read(blob, {...limits, maxEntries:limits.maxSelectedEntries});
    if(!entries.length) throw new Error('本地内容包没有可读条目');
    return {blob, entries};
  }
  async function latest(kind){
    let lastError;
    for(const entry of await list(kind)){
      try{
        const pack = await open(kind, entry.id);
        if(pack) return {...entry, ...pack};
      }catch(err){ lastError = err; }
    }
    if(lastError) throw lastError;
    return null;
  }

  return {list, read, open, save, remove, latest, adapter, MAX_BYTES};
})();

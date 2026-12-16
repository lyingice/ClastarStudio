/* ============================================================
   像素工坊多人协作 · 独立本地存储 (IndexedDB: clastar-collab-v1)
   按 instanceId + userId 隔离工作区投影、游标、本机卡片绑定、
   不可变提交快照、outbox 队列、冲突记录与同步租约。
   ============================================================ */
(function(root){
  'use strict';

  const DB_NAME = 'clastar-collab-v1';
  const DB_VERSION = 1;
  const STORES = ['workspaces', 'bindings', 'outbox', 'snapshots', 'conflicts', 'leases', 'meta'];

  function scopePrefix(instanceId, userId){
    return String(instanceId || '') + '::' + String(userId || '');
  }

  function makeKey(instanceId, userId, subId){
    return scopePrefix(instanceId, userId) + '::' + String(subId || '');
  }

  function cloneVal(val){
    if(val == null || typeof val !== 'object') return val;
    if(val instanceof Uint8Array) return new Uint8Array(val);
    if(typeof structuredClone === 'function'){
      try{ return structuredClone(val); }catch(_){}
    }
    return JSON.parse(JSON.stringify(val));
  }

  /* 内存后端（用于无 IndexedDB 的 Node 单测或受限环境） */
  class MemoryCollabDriver {
    constructor(){
      this._stores = new Map();
      for(const name of STORES) this._stores.set(name, new Map());
    }
    async get(storeName, key){
      const hit = this._stores.get(storeName)?.get(key);
      return hit === undefined ? null : cloneVal(hit);
    }
    async put(storeName, record){
      this._stores.get(storeName).set(record.key, cloneVal(record));
      return record;
    }
    async del(storeName, key){
      this._stores.get(storeName)?.delete(key);
    }
    async listByPrefix(storeName, prefix){
      const out = [];
      for(const [k, v] of this._stores.get(storeName).entries()){
        if(k.startsWith(prefix)) out.push(cloneVal(v));
      }
      return out;
    }
    async deleteByPrefix(storeName, prefix){
      const map = this._stores.get(storeName);
      for(const k of [...map.keys()]){
        if(k.startsWith(prefix)) map.delete(k);
      }
    }
    async tx(storeNames, fn){
      const ops = {
        get: (s, k) => this.get(s, k),
        put: (s, r) => this.put(s, r),
        del: (s, k) => this.del(s, k),
        listByPrefix: (s, p) => this.listByPrefix(s, p)
      };
      return await fn(ops);
    }
  }

  /* 浏览器 IndexedDB 后端 */
  class IndexedDBCollabDriver {
    constructor(dbName = DB_NAME){
      this._dbName = dbName;
      this._dbPromise = null;
    }
    _open(){
      if(this._dbPromise) return this._dbPromise;
      this._dbPromise = new Promise((resolve, reject) => {
        const req = root.indexedDB.open(this._dbName, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for(const name of STORES){
            if(!db.objectStoreNames.contains(name)){
              db.createObjectStore(name, { keyPath: 'key' });
            }
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      });
      return this._dbPromise;
    }
    _req(request){
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    async get(storeName, key){
      const db = await this._open();
      const tx = db.transaction([storeName], 'readonly');
      const res = await this._req(tx.objectStore(storeName).get(key));
      return res === undefined ? null : res;
    }
    async put(storeName, record){
      const db = await this._open();
      const tx = db.transaction([storeName], 'readwrite');
      await this._req(tx.objectStore(storeName).put(record));
      return record;
    }
    async del(storeName, key){
      const db = await this._open();
      const tx = db.transaction([storeName], 'readwrite');
      await this._req(tx.objectStore(storeName).delete(key));
    }
    async listByPrefix(storeName, prefix){
      const db = await this._open();
      const tx = db.transaction([storeName], 'readonly');
      const store = tx.objectStore(storeName);
      const range = root.IDBKeyRange.bound(prefix, prefix + '\uffff', false, false);
      const all = await this._req(store.getAll(range));
      return Array.isArray(all) ? all : [];
    }
    async deleteByPrefix(storeName, prefix){
      const db = await this._open();
      const tx = db.transaction([storeName], 'readwrite');
      const store = tx.objectStore(storeName);
      const range = root.IDBKeyRange.bound(prefix, prefix + '\uffff', false, false);
      await this._req(store.delete(range));
    }
    async tx(storeNames, fn){
      const db = await this._open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(storeNames, 'readwrite');
        let result;
        const ops = {
          get: (s, k) => this._req(t.objectStore(s).get(k)).then(v => (v === undefined ? null : v)),
          put: (s, r) => this._req(t.objectStore(s).put(r)),
          del: (s, k) => this._req(t.objectStore(s).delete(k)),
          listByPrefix: (s, p) => {
            const range = root.IDBKeyRange.bound(p, p + '\uffff', false, false);
            return this._req(t.objectStore(s).getAll(range)).then(v => (Array.isArray(v) ? v : []));
          }
        };
        Promise.resolve().then(() => fn(ops)).then(val => { result = val; }, err => {
          try{ t.abort(); }catch(_){}
          reject(err);
        });
        t.oncomplete = () => resolve(result);
        t.onerror = () => reject(t.error || new Error('IndexedDB transaction error'));
        t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
      });
    }
  }

  class CollabStore {
    constructor(driver){
      if(driver){
        this._driver = driver;
      }else if(typeof root.indexedDB !== 'undefined'){
        this._driver = new IndexedDBCollabDriver(DB_NAME);
      }else{
        this._driver = new MemoryCollabDriver();
      }
    }

    async requestPersistentStorage(){
      try{
        if(root.navigator && root.navigator.storage && typeof root.navigator.storage.persist === 'function'){
          return await root.navigator.storage.persist();
        }
      }catch(_){}
      return false;
    }

    /* ── 工作区投影与游标（同事务写入） ──────────────────────── */
    async saveWorkspaceSnapshot(instanceId, userId, snapshot){
      const wsId = snapshot.workspace.id;
      const key = makeKey(instanceId, userId, wsId);
      const record = {
        key,
        instanceId,
        userId,
        workspaceId: wsId,
        workspace: snapshot.workspace,
        members: snapshot.members || [],
        cards: snapshot.cards || [],
        cursor: Number(snapshot.cursor || 0),
        updatedAt: Date.now()
      };
      await this._driver.tx(['workspaces', 'bindings'], async (ops) => {
        await ops.put('workspaces', record);
        const bindings = await ops.listByPrefix('bindings', scopePrefix(instanceId, userId) + '::');
        const byCard = new Map(record.cards.map(c => [c.id, c]));
        for(const b of bindings){
          if(b.workspaceId !== wsId) continue;
          const card = byCard.get(b.cardId);
          if(card && card.headRevisionId !== b.currentHeadRevisionId){
            b.currentHeadRevisionId = card.headRevisionId;
            b.updatedAt = Date.now();
            await ops.put('bindings', b);
          }
        }
      });
      return record;
    }

    async getWorkspaceProjection(instanceId, userId, workspaceId){
      return await this._driver.get('workspaces', makeKey(instanceId, userId, workspaceId));
    }

    async listWorkspaceProjections(instanceId, userId){
      return await this._driver.listByPrefix('workspaces', scopePrefix(instanceId, userId) + '::');
    }

    async applyWorkspaceEvents(instanceId, userId, workspaceId, events, nextCursor, patchCardsById){
      const key = makeKey(instanceId, userId, workspaceId);
      return await this._driver.tx(['workspaces', 'bindings'], async (ops) => {
        const proj = await ops.get('workspaces', key);
        if(!proj) return null;
        let maxSeq = Number(proj.cursor || 0);
        const cards = new Map((proj.cards || []).map(c => [c.id, Object.assign({}, c)]));
        for(const ev of (events || [])){
          if(Number(ev.seq) <= maxSeq) continue;
          maxSeq = Number(ev.seq);
          const p = ev.payload || {};
          if(ev.type === 'card.created' && p.cardId && !cards.has(p.cardId)){
            cards.set(p.cardId, {
              id: p.cardId,
              workspaceId,
              kind: p.kind || 'minecraft.texture',
              title: p.title || '未命名',
              headRevisionId: null,
              releasedRevisionId: null,
              headReviewStatus: null,
              createdAt: ev.createdAt,
              updatedAt: ev.createdAt
            });
          }else if(ev.type === 'revision.created' && p.cardId){
            const cur = cards.get(p.cardId) || { id: p.cardId, workspaceId, kind: 'minecraft.texture', title: '未命名' };
            cur.headRevisionId = p.revisionId;
            cur.headReviewStatus = 'pending';
            cur.updatedAt = ev.createdAt;
            cards.set(p.cardId, cur);
          }else if(ev.type === 'review.updated' && p.cardId){
            const cur = cards.get(p.cardId);
            if(cur && cur.headRevisionId === p.revisionId){
              cur.headReviewStatus = p.status;
              cur.updatedAt = ev.createdAt;
            }
          }else if(ev.type === 'release.published' && p.cardId){
            const cur = cards.get(p.cardId);
            if(cur){
              cur.releasedRevisionId = p.revisionId;
              cur.releasedResourceLocation = p.resourceLocation || null;
              cur.updatedAt = ev.createdAt;
            }
          }else if(ev.type === 'release.withdrawn' && p.cardId){
            const cur = cards.get(p.cardId);
            if(cur && cur.releasedRevisionId === p.revisionId){
              cur.releasedRevisionId = null;
              cur.releasedResourceLocation = null;
              cur.updatedAt = ev.createdAt;
            }
          }
        }
        if(patchCardsById){
          for(const [cid, patch] of Object.entries(patchCardsById)){
            cards.set(cid, Object.assign(cards.get(cid) || {}, patch));
          }
        }
        proj.cards = [...cards.values()];
        proj.cursor = Math.max(maxSeq, Number(nextCursor || maxSeq));
        proj.updatedAt = Date.now();
        await ops.put('workspaces', proj);

        // 只更新绑定上的 currentHeadRevisionId，绝不覆盖打开画布时的 baseRevisionId
        const bindings = await ops.listByPrefix('bindings', scopePrefix(instanceId, userId) + '::');
        for(const b of bindings){
          if(b.workspaceId !== workspaceId) continue;
          const card = cards.get(b.cardId);
          if(card && card.headRevisionId !== b.currentHeadRevisionId){
            b.currentHeadRevisionId = card.headRevisionId;
            b.updatedAt = Date.now();
            await ops.put('bindings', b);
          }
        }
        return proj;
      });
    }

    /* ── 本机卡片 <-> 云端卡片关联（baseRevisionId 与 currentHeadRevisionId 分离） ── */
    async putBinding(instanceId, userId, binding){
      const key = makeKey(instanceId, userId, binding.bindingId);
      const record = Object.assign({}, binding, {
        key,
        instanceId,
        userId,
        updatedAt: Date.now()
      });
      return await this._driver.put('bindings', record);
    }

    async getBinding(instanceId, userId, bindingId){
      return await this._driver.get('bindings', makeKey(instanceId, userId, bindingId));
    }

    async listBindings(instanceId, userId){
      return await this._driver.listByPrefix('bindings', scopePrefix(instanceId, userId) + '::');
    }

    async findBindingByLocalCard(instanceId, userId, localCardId){
      const all = await this.listBindings(instanceId, userId);
      return all.find(b => b.localCardId === localCardId) || null;
    }

    async findBindingByCloudCard(instanceId, userId, workspaceId, cardId){
      const all = await this.listBindings(instanceId, userId);
      return all.find(b => b.workspaceId === workspaceId && b.cardId === cardId) || null;
    }

    /* ── Outbox（每张卡片一次只保留一条待提交操作，事务化写入不可变快照） ── */
    async enqueueSubmission(instanceId, userId, item, snapshotData){
      const cardScope = item.cardId || ('new:' + item.localCardId);
      const outboxKey = makeKey(instanceId, userId, cardScope);
      const snapKey = makeKey(instanceId, userId, item.opId);
      return await this._driver.tx(['outbox', 'snapshots'], async (ops) => {
        const existing = await ops.get('outbox', outboxKey);
        if(existing && ['queued', 'uploading', 'committing'].includes(existing.status)){
          const err = new Error('CARD_SUBMISSION_IN_FLIGHT');
          err.code = 'CARD_SUBMISSION_IN_FLIGHT';
          throw err;
        }
        const snapRec = {
          key: snapKey,
          instanceId,
          userId,
          opId: item.opId,
          manifest: snapshotData.manifest,
          artifacts: snapshotData.artifacts,
          createdAt: Date.now()
        };
        const outboxRec = {
          key: outboxKey,
          instanceId,
          userId,
          cardScope,
          opId: item.opId,
          idempotencyKey: item.idempotencyKey,
          cardCreateKey: item.cardCreateKey || null,
          workspaceId: item.workspaceId,
          cardId: item.cardId || null,
          localCardId: item.localCardId || null,
          bindingId: item.bindingId || null,
          baseRevisionId: item.baseRevisionId || null,
          title: item.title,
          status: 'queued',
          attempts: 0,
          nextRetryAt: 0,
          uploadIds: {},
          lastError: null,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        await ops.put('snapshots', snapRec);
        await ops.put('outbox', outboxRec);
        return outboxRec;
      });
    }

    async listOutbox(instanceId, userId){
      const items = await this._driver.listByPrefix('outbox', scopePrefix(instanceId, userId) + '::');
      items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return items;
    }

    async updateOutbox(record){
      record.updatedAt = Date.now();
      return await this._driver.put('outbox', record);
    }

    async getSnapshot(instanceId, userId, opId){
      return await this._driver.get('snapshots', makeKey(instanceId, userId, opId));
    }

    async completeOutbox(instanceId, userId, outboxRec, revision){
      const snapKey = makeKey(instanceId, userId, outboxRec.opId);
      await this._driver.tx(['outbox', 'snapshots', 'bindings'], async (ops) => {
        await ops.del('outbox', outboxRec.key);
        await ops.del('snapshots', snapKey);
        if(outboxRec.bindingId){
          const bKey = makeKey(instanceId, userId, outboxRec.bindingId);
          const b = await ops.get('bindings', bKey);
          if(b){
            b.cardId = revision.cardId;
            b.baseRevisionId = revision.id;
            b.currentHeadRevisionId = revision.id;
            b.updatedAt = Date.now();
            await ops.put('bindings', b);
          }
        }
      });
    }

    async moveOutboxToConflict(instanceId, userId, outboxRec, currentHeadRevisionId){
      const conflictKey = makeKey(instanceId, userId, outboxRec.opId);
      return await this._driver.tx(['outbox', 'conflicts'], async (ops) => {
        const conflict = {
          key: conflictKey,
          instanceId,
          userId,
          opId: outboxRec.opId,
          workspaceId: outboxRec.workspaceId,
          cardId: outboxRec.cardId,
          localCardId: outboxRec.localCardId,
          bindingId: outboxRec.bindingId,
          baseRevisionId: outboxRec.baseRevisionId,
          currentHeadRevisionId,
          title: outboxRec.title,
          createdAt: Date.now()
        };
        await ops.put('conflicts', conflict);
        await ops.del('outbox', outboxRec.key);
        return conflict;
      });
    }

    async listConflicts(instanceId, userId){
      return await this._driver.listByPrefix('conflicts', scopePrefix(instanceId, userId) + '::');
    }

    async removeConflict(instanceId, userId, opId, removeSnapshot = true){
      await this._driver.tx(['conflicts', 'snapshots'], async (ops) => {
        await ops.del('conflicts', makeKey(instanceId, userId, opId));
        if(removeSnapshot) await ops.del('snapshots', makeKey(instanceId, userId, opId));
      });
    }

    /* ── 退出账号清理：清理远端投影缓存，保留未提交队列供原账号重登继续 ── */
    async clearRemoteCacheForUser(instanceId, userId){
      const prefix = scopePrefix(instanceId, userId) + '::';
      await this._driver.deleteByPrefix('workspaces', prefix);
    }

    /* ── 多标签同步互斥：优先 Web Locks，回退 IndexedDB 租约 ───────── */
    async withSyncLock(instanceId, userId, fn, leaseMs = 15000){
      const lockName = 'clastar-collab-sync:' + scopePrefix(instanceId, userId);
      if(root.navigator && root.navigator.locks && typeof root.navigator.locks.request === 'function'){
        return await root.navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
          if(!lock) return { skipped: true, reason: 'lock_busy' };
          return await fn();
        });
      }
      const leaseKey = 'lease::' + lockName;
      const ownerId = 'tab-' + Math.random().toString(36).slice(2) + '-' + Date.now();
      const now = Date.now();
      const acquired = await this._driver.tx(['leases'], async (ops) => {
        const cur = await ops.get('leases', leaseKey);
        if(cur && cur.expiresAt > now && cur.ownerId !== ownerId){
          return false;
        }
        await ops.put('leases', { key: leaseKey, ownerId, expiresAt: now + leaseMs });
        return true;
      });
      if(!acquired) return { skipped: true, reason: 'lease_busy' };
      try{
        return await fn();
      }finally{
        await this._driver.tx(['leases'], async (ops) => {
          const cur = await ops.get('leases', leaseKey);
          if(cur && cur.ownerId === ownerId) await ops.del('leases', leaseKey);
        });
      }
    }
  }

  const exported = {
    DB_NAME,
    CollabStore,
    MemoryCollabDriver,
    IndexedDBCollabDriver,
    makeKey,
    scopePrefix
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.PWCollabStore = exported;
})(typeof window !== 'undefined' ? window : globalThis);

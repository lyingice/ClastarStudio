/* ============================================================
   像素工坊多人协作 · 快照适配器、REST 客户端与离线同步引擎
   - 从一次固定的 CT.snapshot() 生成白名单 pw-texture-source-v1 + PNG + .mcmeta
   - 处理网络退避重试、上传租约续期、幂等收据复用、409 冲突捕获、
     权限/格式错误暂停、游标过期快照恢复
   ============================================================ */
(function(root){
  'use strict';

  const API_BASE = '/api/collab/v1';

  /* ── 工具函数：UUID / SHA-256 / Base64 / UTF-8 ─────────────────── */
  function randomId(){
    if(root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if(root.crypto && root.crypto.getRandomValues) root.crypto.getRandomValues(bytes);
    else for(let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    return hex.slice(0,8) + '-' + hex.slice(8,12) + '-' + hex.slice(12,16) + '-' + hex.slice(16,20) + '-' + hex.slice(20);
  }

  function utf8Encode(str){
    return new TextEncoder().encode(String(str));
  }

  function dataUrlToBytes(dataUrl){
    if(typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) throw new Error('无效的 PNG Data URL');
    const comma = dataUrl.indexOf(',');
    if(comma < 0) throw new Error('无效的 PNG Data URL');
    const b64 = dataUrl.slice(comma + 1);
    if(typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToDataUrl(bytes, mime = 'image/png'){
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if(typeof Buffer !== 'undefined') return 'data:' + mime + ';base64,' + Buffer.from(u8).toString('base64');
    let bin = '';
    for(let i = 0; i < u8.length; i += 16384){
      bin += String.fromCharCode(...u8.subarray(i, i + 16384));
    }
    return 'data:' + mime + ';base64,' + btoa(bin);
  }

  async function sha256Hex(bytes){
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if(root.crypto && root.crypto.subtle && typeof root.crypto.subtle.digest === 'function'){
      const digest = await root.crypto.subtle.digest('SHA-256', u8);
      return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    if(typeof require === 'function'){
      const crypto = require('node:crypto');
      return crypto.createHash('sha256').update(u8).digest('hex');
    }
    throw new Error('当前环境缺少 SHA-256 支持（请使用 HTTPS 站点）');
  }

  /* ── 资源位置严格校验（对齐后端规则） ──────────────────────────── */
  const RL_NS_RE = /^[a-z0-9_.-]+$/;
  const RL_SEG_RE = /^[a-z0-9_.-]+$/;
  const RL_BAD_EXT = ['.png', '.mcmeta', '.json', '.jpg', '.jpeg', '.webp', '.zip'];

  function validateResourceLocation(raw){
    if(raw == null) return null;
    const val = String(raw).trim();
    if(!val) return null;
    if(val.length > 256 || val.includes('\\')) throw new Error('资源位置不能包含反斜杠或超过 256 字符');
    const parts = val.split(':');
    if(parts.length !== 2) throw new Error('资源位置格式必须为 namespace:path');
    const [ns, rel] = parts;
    if(!RL_NS_RE.test(ns) || ns === '.' || ns === '..') throw new Error('资源位置命名空间不合法');
    if(!rel || rel.startsWith('/') || rel.endsWith('/') || rel.includes('//')) throw new Error('资源位置路径不合法');
    const segs = rel.split('/');
    for(const seg of segs){
      if(!seg || seg === '.' || seg === '..' || !RL_SEG_RE.test(seg)) throw new Error('资源位置路径段不合法：' + seg);
    }
    const last = segs[segs.length - 1].toLowerCase();
    if(RL_BAD_EXT.some(ext => last.endsWith(ext))) throw new Error('资源位置不能带文件扩展名');
    return ns + ':' + rel;
  }

  /* ── 导出白名单快照适配器：从一次固定快照生成源稿/PNG/mcmeta/清单 ── */
  function sanitizeAnimDoc(animDoc){
    if(!animDoc || animDoc.v !== 1 || !Array.isArray(animDoc.layers) || !animDoc.layers.length){
      throw new Error('源稿缺少有效的 animDoc 图层数据');
    }
    const w = Math.trunc(Number(animDoc.w));
    const h = Math.trunc(Number(animDoc.h));
    const frames = Math.trunc(Number(animDoc.frames));
    const clean = {
      v: 1,
      w,
      h,
      frames,
      curLayer: Math.max(0, Math.trunc(Number(animDoc.curLayer) || 0)),
      curFrame: Math.max(0, Math.trunc(Number(animDoc.curFrame) || 0)),
      columns: Math.max(1, Math.trunc(Number(animDoc.columns) || 1)),
      mcmeta: animDoc.mcmeta && typeof animDoc.mcmeta === 'object' ? JSON.parse(JSON.stringify(animDoc.mcmeta)) : null,
      layers: animDoc.layers.map(L => ({
        name: String(L.name || '图层').slice(0, 120),
        visible: L.visible !== false,
        opacity: typeof L.opacity === 'number' ? Math.max(0, Math.min(1, L.opacity)) : 1,
        blend: String(L.blend || 'normal').slice(0, 32),
        clip: !!L.clip,
        clipAll: !!L.clipAll,
        cells: (L.cells || []).map(cell => {
          if(typeof cell?.raw === 'string') return { raw: cell.raw };
          return { pal: Array.isArray(cell?.pal) ? cell.pal.slice() : [], idx: String(cell?.idx || '') };
        })
      }))
    };
    return clean;
  }

  async function buildSubmissionBundle(input){
    // 白名单字段：绝不包含本地绝对路径、File System Access 句柄、模组绑定、插件状态或凭据
    const title = String(input.title || '未命名纹理').trim().slice(0, 120);
    if(!title) throw new Error('卡片标题不能为空');
    const resourceLocation = validateResourceLocation(input.resourceLocation);
    const animDoc = sanitizeAnimDoc(input.animDoc);
    const texSize = {
      w: animDoc.w,
      h: animDoc.h,
      frames: animDoc.frames
    };
    const pngBytes = input.pngBytes instanceof Uint8Array
      ? input.pngBytes
      : dataUrlToBytes(input.fullDataUrl);
    const pngWidth = Math.trunc(Number(input.pngWidth || animDoc.w));
    const pngHeight = Math.trunc(Number(input.pngHeight || (animDoc.h * animDoc.frames)));
    const mcmeta = input.mcmeta && typeof input.mcmeta === 'object' && Object.keys(input.mcmeta).length
      ? JSON.parse(JSON.stringify(input.mcmeta))
      : null;

    const sourceObj = {
      schemaVersion: 1,
      format: 'pw-texture-source-v1',
      texSize,
      animDoc,
      mcmeta
    };
    const sourceBytes = utf8Encode(JSON.stringify(sourceObj));
    const artifacts = {
      source: {
        format: 'pw-texture-source-v1',
        sha256: await sha256Hex(sourceBytes),
        size: sourceBytes.length
      },
      texture: {
        format: 'png',
        sha256: await sha256Hex(pngBytes),
        size: pngBytes.length
      }
    };
    const artifactPayloads = {
      source: sourceBytes,
      texture: pngBytes
    };

    if(mcmeta){
      const metaBytes = utf8Encode(JSON.stringify(mcmeta, null, 2) + '\n');
      artifacts.animationMeta = {
        format: 'mcmeta-json',
        sha256: await sha256Hex(metaBytes),
        size: metaBytes.length
      };
      artifactPayloads.animationMeta = metaBytes;
    }

    const manifest = {
      schemaVersion: 1,
      kind: 'minecraft.texture',
      title,
      resourceLocation,
      size: { width: pngWidth, height: pngHeight },
      animation: texSize.frames > 1
        ? { frameWidth: texSize.w, frameHeight: texSize.h, frameCount: texSize.frames }
        : null,
      artifacts,
      note: input.note ? String(input.note).trim().slice(0, 2000) : null
    };
    return { manifest, artifacts: artifactPayloads };
  }

  async function captureFromTextureEditor(win, t, sourceCard, options = {}){
    if(!win || !win.CT) throw new Error('纹理编辑器尚未就绪');
    if(typeof win.CT.isBusy === 'function' && win.CT.isBusy()){
      // 如果仅是浮动选区未提交，CT.snapshot() 会提交浮动选区；如果仍在拖拽绘制则拒绝
      if(!options.allowCommitFloat) throw new Error('画布正忙（正在绘制或调整选区），请完成当前操作后再提交');
    }
    const { cv, next } = root.textureEditorOutput(win, t, sourceCard || {}, false);
    return await buildSubmissionBundle({
      title: options.title || sourceCard?.name || t?.title || '未命名纹理',
      resourceLocation: options.resourceLocation ?? sourceCard?.resourceLocation ?? null,
      note: options.note || null,
      animDoc: next.animDoc,
      fullDataUrl: next.full,
      pngWidth: cv.width,
      pngHeight: cv.height,
      mcmeta: next.mcmeta || null
    });
  }

  /* ── REST 客户端 ───────────────────────────────────────────────── */
  class CollabApiError extends Error {
    constructor(status, code, message, details){
      super(message || code || ('HTTP ' + status));
      this.name = 'CollabApiError';
      this.status = status;
      this.code = code || 'HTTP_ERROR';
      this.details = details || {};
    }
  }

  class CollabApiClient {
    constructor(options = {}){
      this.baseUrl = (options.baseUrl || API_BASE).replace(/\/+$/, '');
      this.fetchImpl = options.fetch || (typeof fetch === 'function' ? fetch.bind(root) : null);
      this.csrfToken = options.csrfToken || null;
    }

    setCsrfToken(token){
      this.csrfToken = token || null;
    }

    async request(method, path, options = {}){
      if(!this.fetchImpl) throw new Error('fetch API unavailable');
      const headers = Object.assign({}, options.headers || {});
      if(['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && this.csrfToken){
        headers['X-CSRF-Token'] = this.csrfToken;
      }
      if(options.idempotencyKey){
        headers['Idempotency-Key'] = options.idempotencyKey;
      }
      let body;
      if(options.rawBytes !== undefined){
        body = options.rawBytes;
        headers['Content-Type'] = headers['Content-Type'] || 'application/octet-stream';
      }else if(options.json !== undefined){
        body = JSON.stringify(options.json);
        headers['Content-Type'] = 'application/json';
      }
      const resp = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers,
        body,
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if(options.responseType === 'bytes'){
        if(!resp.ok){
          let errPayload = {};
          try{ errPayload = await resp.json(); }catch(_){}
          throw new CollabApiError(resp.status, errPayload.code, errPayload.message, errPayload.details);
        }
        const buf = new Uint8Array(await resp.arrayBuffer());
        return { bytes: buf, sha256: resp.headers.get('x-content-sha256') || null, contentType: resp.headers.get('content-type') || '' };
      }
      const data = await resp.json().catch(() => ({}));
      if(!resp.ok){
        throw new CollabApiError(resp.status, data.code, data.message, data.details);
      }
      return data;
    }

    getInstance(){ return this.request('GET', '/instance'); }
    getSession(){ return this.request('GET', '/session'); }
    devLogin(email, displayName){ return this.request('POST', '/auth/dev/login', { json: { email, displayName } }); }
    joinRoom(roomCode, displayName){ return this.request('POST', '/auth/room/join', { json: { roomCode, displayName } }); }
    logout(){ return this.request('POST', '/auth/logout'); }
    listWorkspaces(){ return this.request('GET', '/workspaces'); }
    createWorkspace(name){ return this.request('POST', '/workspaces', { json: { name } }); }
    createInvitation(wsId, payload){ return this.request('POST', `/workspaces/${wsId}/invitations`, { json: payload }); }
    acceptInvitation(inviteId){ return this.request('POST', `/invitations/${inviteId}/accept`); }
    updateMember(wsId, userId, payload){ return this.request('PATCH', `/workspaces/${wsId}/members/${userId}`, { json: payload }); }
    removeMember(wsId, userId){ return this.request('DELETE', `/workspaces/${wsId}/members/${userId}`); }
    getSnapshot(wsId){ return this.request('GET', `/workspaces/${wsId}/snapshot`); }
    getEvents(wsId, after, limit = 100){ return this.request('GET', `/workspaces/${wsId}/events?after=${encodeURIComponent(after)}&limit=${encodeURIComponent(limit)}`); }
    createUpload(wsId, kind, sha256, size){ return this.request('POST', `/workspaces/${wsId}/uploads`, { json: { kind, sha256, size } }); }
    putUploadContent(wsId, uploadId, bytes){ return this.request('PUT', `/workspaces/${wsId}/uploads/${uploadId}/content`, { rawBytes: bytes }); }
    createCard(wsId, title, idempotencyKey){ return this.request('POST', `/workspaces/${wsId}/cards`, { json: { title, kind: 'minecraft.texture' }, idempotencyKey }); }
    listRevisions(wsId, cardId){ return this.request('GET', `/workspaces/${wsId}/cards/${cardId}/revisions`); }
    createRevision(wsId, cardId, payload, idempotencyKey){ return this.request('POST', `/workspaces/${wsId}/cards/${cardId}/revisions`, { json: payload, idempotencyKey }); }
    getRevision(wsId, cardId, revId){ return this.request('GET', `/workspaces/${wsId}/cards/${cardId}/revisions/${revId}`); }
    downloadArtifact(wsId, cardId, revId, kind){ return this.request('GET', `/workspaces/${wsId}/cards/${cardId}/revisions/${revId}/artifacts/${kind}`, { responseType: 'bytes' }); }
    createComment(wsId, cardId, revId, payload, idempotencyKey){ return this.request('POST', `/workspaces/${wsId}/cards/${cardId}/revisions/${revId}/comments`, { json: payload, idempotencyKey }); }
    submitReview(wsId, cardId, revId, payload, idempotencyKey){ return this.request('PUT', `/workspaces/${wsId}/cards/${cardId}/revisions/${revId}/review`, { json: payload, idempotencyKey }); }
    publishRelease(wsId, cardId, payload, idempotencyKey){ return this.request('PUT', `/workspaces/${wsId}/cards/${cardId}/release`, { json: payload, idempotencyKey }); }
    withdrawRelease(wsId, cardId, revId){ return this.request('DELETE', `/workspaces/${wsId}/cards/${cardId}/releases/${revId}`); }
    createShare(wsId, cardId, payload){ return this.request('POST', `/workspaces/${wsId}/cards/${cardId}/shares`, { json: payload }); }
    getShare(shareId){ return this.request('GET', `/card-shares/${shareId}`); }
    downloadShareArtifact(shareId, kind){ return this.request('GET', `/card-shares/${shareId}/artifacts/${kind}`, { responseType: 'bytes' }); }
    createShareComment(shareId, payload){ return this.request('POST', `/card-shares/${shareId}/comments`, { json: payload }); }
    revokeShare(shareId){ return this.request('DELETE', `/card-shares/${shareId}`); }
    listAgentGrants(){ return this.request('GET', '/agent-grants'); }
    createAgentGrant(payload){ return this.request('POST', '/agent-grants', { json: payload }); }
    revokeAgentGrant(grantId){ return this.request('DELETE', `/agent-grants/${grantId}`); }
    assignReviewer(wsId, cardId, revId, assigneeId){ return this.request('PATCH', `/workspaces/${wsId}/cards/${cardId}/revisions/${revId}/assignee`, { json: { assigneeId } }); }
    listConflictBranches(wsId, cardId){ return this.request('GET', `/workspaces/${wsId}/cards/${cardId}/conflict-branches`); }
    createConflictBranch(wsId, cardId, payload){ return this.request('POST', `/workspaces/${wsId}/cards/${cardId}/conflict-branches`, { json: payload }); }
    updateConflictBranchStatus(wsId, cardId, branchId, status){ return this.request('PATCH', `/workspaces/${wsId}/cards/${cardId}/conflict-branches/${branchId}`, { json: { status } }); }
    startDeviceAuth(clientName, scopeType = 'session', workspaceId = null){ return this.request('POST', '/auth/device/start', { json: { clientName, scopeType, workspaceId } }); }
    approveDeviceAuth(userCode, workspaceId = null){ return this.request('POST', '/auth/device/approve', { json: { userCode, workspaceId } }); }
    pollDeviceAuth(deviceCode){ return this.request('POST', '/auth/device/poll', { json: { deviceCode } }); }

    async desktopRequest(method, path, jsonBody){
      if(!this.fetchImpl) throw new Error('fetch API unavailable');
      const headers = jsonBody !== undefined ? { 'Content-Type': 'application/json' } : {};
      const resp = await this.fetchImpl(path, {
        method,
        headers,
        body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
        credentials: 'same-origin',
        cache: 'no-store'
      });
      const data = await resp.json().catch(() => ({}));
      if(!resp.ok) throw new CollabApiError(resp.status, data.code, data.message, data.details);
      return data;
    }
    getDesktopConfig(){ return this.desktopRequest('GET', '/api/desktop-collab/config'); }
    configureDesktop(payload){ return this.desktopRequest('POST', '/api/desktop-collab/config', payload); }
    disconnectDesktop(){ return this.desktopRequest('DELETE', '/api/desktop-collab/config'); }
    startDesktopHost(payload){ return this.desktopRequest('POST', '/api/desktop-collab/host/start', payload || {}); }
    stopDesktopHost(){ return this.desktopRequest('POST', '/api/desktop-collab/host/stop', {}); }
    rotateHostCode(){ return this.desktopRequest('POST', '/api/desktop-collab/host/rotate-code', {}); }
    pollDesktopDevice(deviceCode){ return this.desktopRequest('POST', '/api/desktop-collab/device/poll', { deviceCode }); }
    verifyDesktopReceipt(receiptPath){ return this.desktopRequest('POST', '/api/desktop-collab/stage-receipt/verify', { receiptPath }); }
  }

  /* ── 同步与离线队列引擎 ────────────────────────────────────────── */
  class CollabSyncEngine {
    constructor(store, api, options = {}){
      this.store = store;
      this.api = api;
      this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
      this.pollIntervalMs = options.pollIntervalMs || 15000;
      this.isOnline = options.isOnline || (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
      this._timer = null;
      this._session = null;
      this._activeWorkspaceId = null;
    }

    setSession(session){
      this._session = session && session.authenticated ? session : null;
      this.api.setCsrfToken(this._session ? this._session.csrfToken : null);
    }

    setActiveWorkspace(workspaceId){
      const changed = this._activeWorkspaceId !== (workspaceId || null);
      this._activeWorkspaceId = workspaceId || null;
      if(changed) this._connectStream();
    }

    _connectStream(){
      this._disconnectStream();
      if(!this._ctx() || !this._activeWorkspaceId || !this.isOnline()) return;
      if(typeof root.EventSource !== 'function') return;
      try{
        const url = this.api.baseUrl + '/workspaces/' + encodeURIComponent(this._activeWorkspaceId) + '/stream';
        const es = new root.EventSource(url, { withCredentials: true });
        this._eventSource = es;
        es.addEventListener('wakeup', () => {
          if(this._activeWorkspaceId) this.syncWorkspace(this._activeWorkspaceId).catch(() => {});
        });
        es.onerror = () => {
          // 代理中断或移动端挂起 SSE 时静默关闭，由短轮询和焦点唤醒无缝兜底
          this._disconnectStream();
        };
      }catch(_){}
    }

    _disconnectStream(){
      if(this._eventSource){
        try{ this._eventSource.close(); }catch(_){}
        this._eventSource = null;
      }
    }

    async pushConflictBranchToServer(conflict, title){
      const ctx = this._ctx();
      if(!ctx) throw new Error('请先登录协作账号');
      const snap = await this.store.getSnapshot(ctx.instanceId, ctx.userId, conflict.opId);
      if(!snap) throw new Error('冲突快照不存在');
      const uploads = {};
      for(const [kind, meta] of Object.entries(snap.manifest.artifacts)){
        const upRes = await this.api.createUpload(conflict.workspaceId, kind, meta.sha256, meta.size);
        if(upRes.upload.status !== 'validated'){
          await this.api.putUploadContent(conflict.workspaceId, upRes.upload.id, snap.artifacts[kind]);
        }
        uploads[kind] = upRes.upload.id;
      }
      const res = await this.api.createConflictBranch(conflict.workspaceId, conflict.cardId, {
        baseRevisionId: conflict.baseRevisionId,
        manifest: snap.manifest,
        uploads,
        title: title || (snap.manifest.title + ' (冲突分支)')
      });
      await this.store.removeConflict(ctx.instanceId, ctx.userId, conflict.opId, true);
      this.onChange({ type: 'conflict_resolved', conflict, resolution: 'server_branch', branch: res.conflictBranch });
      return res.conflictBranch;
    }

    _ctx(){
      if(!this._session || !this._session.user) return null;
      return { instanceId: this._session.instanceId, userId: this._session.user.id };
    }

    async queueRevisionSubmission({ workspaceId, cardId = null, localCardId = null, bindingId = null, baseRevisionId = null, bundle }){
      const ctx = this._ctx();
      if(!ctx) throw new Error('请先登录协作账号');
      const opId = randomId();
      const item = {
        opId,
        idempotencyKey: 'rev-' + opId,
        cardCreateKey: cardId ? null : ('card-' + opId),
        workspaceId,
        cardId,
        localCardId,
        bindingId,
        baseRevisionId,
        title: bundle.manifest.title
      };
      const queued = await this.store.enqueueSubmission(ctx.instanceId, ctx.userId, item, bundle);
      this.onChange({ type: 'outbox_updated', item: queued });
      if(this.isOnline()) this.flushOutbox().catch(() => {});
      return queued;
    }

    async flushOutbox(){
      const ctx = this._ctx();
      if(!ctx || !this.isOnline()) return { processed: 0 };
      if(this._flushPromise) return await this._flushPromise;
      const run = this.store.withSyncLock(ctx.instanceId, ctx.userId, async () => {
        const items = await this.store.listOutbox(ctx.instanceId, ctx.userId);
        let processed = 0;
        const now = Date.now();
        for(const item of items){
          if(item.status === 'halted') continue;
          if(item.nextRetryAt && item.nextRetryAt > now) continue;
          const ok = await this._processOutboxItem(ctx, item);
          if(ok) processed++;
        }
        return { processed };
      });
      this._flushPromise = run;
      try{
        return await run;
      }finally{
        if(this._flushPromise === run) this._flushPromise = null;
      }
    }

    async _processOutboxItem(ctx, item){
      const snap = await this.store.getSnapshot(ctx.instanceId, ctx.userId, item.opId);
      if(!snap){
        item.status = 'halted';
        item.lastError = { code: 'SNAPSHOT_MISSING', message: '本地待提交快照已丢失，请重新提交。' };
        await this.store.updateOutbox(item);
        this.onChange({ type: 'outbox_halted', item });
        return false;
      }

      try{
        // 1. 如尚未创建云端卡片，使用独立幂等键创建（断网重试不重复建卡）
        if(!item.cardId){
          item.status = 'uploading';
          await this.store.updateOutbox(item);
          const created = await this.api.createCard(item.workspaceId, item.title, item.cardCreateKey || ('card-' + item.opId));
          item.cardId = created.card.id;
          await this.store.updateOutbox(item);
        }

        // 2. 逐附件获取上传租约并上传字节（复用已有已验证租约，租约失效自动重取）
        item.status = 'uploading';
        await this.store.updateOutbox(item);
        await this._ensureAllUploaded(item, snap, false);

        // 3. 提交版本（原幂等键重试安全；若遇到 UPLOAD_EXPIRED 自动续租并用原幂等键再提交一次）
        item.status = 'committing';
        await this.store.updateOutbox(item);
        let res;
        try{
          res = await this.api.createRevision(
            item.workspaceId,
            item.cardId,
            {
              baseRevisionId: item.baseRevisionId,
              manifest: snap.manifest,
              uploads: item.uploadIds
            },
            item.idempotencyKey
          );
        }catch(err){
          if(err instanceof CollabApiError && err.code === 'UPLOAD_EXPIRED'){
            item.uploadIds = {};
            await this._ensureAllUploaded(item, snap, true);
            res = await this.api.createRevision(
              item.workspaceId,
              item.cardId,
              {
                baseRevisionId: item.baseRevisionId,
                manifest: snap.manifest,
                uploads: item.uploadIds
              },
              item.idempotencyKey
            );
          }else{
            throw err;
          }
        }

        await this.store.completeOutbox(ctx.instanceId, ctx.userId, item, res.revision);
        this.onChange({ type: 'outbox_completed', item, revision: res.revision });
        return true;
      }catch(err){
        if(err instanceof CollabApiError){
          if(err.code === 'HEAD_CONFLICT'){
            const conflict = await this.store.moveOutboxToConflict(
              ctx.instanceId,
              ctx.userId,
              item,
              err.details?.currentHeadRevisionId || null
            );
            this.onChange({ type: 'conflict_detected', conflict });
            return false;
          }
          if([400, 401, 403, 404, 409, 413, 422].includes(err.status)){
            item.status = 'halted';
            item.lastError = { code: err.code, message: err.message, status: err.status, details: err.details };
            await this.store.updateOutbox(item);
            this.onChange({ type: 'outbox_halted', item });
            return false;
          }
        }
        // 网络错误或 5xx：指数退避重试，保留原 opId 与 idempotencyKey
        item.attempts = (item.attempts || 0) + 1;
        const backoff = Math.min(60000, 1500 * Math.pow(2, Math.min(item.attempts - 1, 6)));
        item.status = 'queued';
        item.nextRetryAt = Date.now() + backoff;
        item.lastError = { code: 'NETWORK_ERROR', message: err?.message || '网络连接中断，恢复后将自动续传' };
        await this.store.updateOutbox(item);
        this.onChange({ type: 'outbox_retry_scheduled', item });
        return false;
      }
    }

    async _ensureAllUploaded(item, snap, forceNew){
      item.uploadIds = item.uploadIds || {};
      for(const [kind, meta] of Object.entries(snap.manifest.artifacts)){
        if(!forceNew && item.uploadIds[kind]) continue;
        const bytes = snap.artifacts[kind];
        const upRes = await this.api.createUpload(item.workspaceId, kind, meta.sha256, meta.size);
        const upload = upRes.upload;
        if(upload.status !== 'validated'){
          await this.api.putUploadContent(item.workspaceId, upload.id, bytes);
        }
        item.uploadIds[kind] = upload.id;
        await this.store.updateOutbox(item);
      }
    }

    /* ── 增量同步拉取（支持游标过期自动重拉快照，不丢本地草稿与队列） ── */
    async syncWorkspace(workspaceId){
      const ctx = this._ctx();
      if(!ctx || !workspaceId || !this.isOnline()) return null;
      const proj = await this.store.getWorkspaceProjection(ctx.instanceId, ctx.userId, workspaceId);
      if(!proj){
        const snap = await this.api.getSnapshot(workspaceId);
        const saved = await this.store.saveWorkspaceSnapshot(ctx.instanceId, ctx.userId, snap);
        this.onChange({ type: 'workspace_synced', workspaceId, projection: saved });
        return saved;
      }
      try{
        let cursor = Number(proj.cursor || 0);
        let hasMore = true;
        let updated = proj;
        while(hasMore){
          const res = await this.api.getEvents(workspaceId, cursor, 100);
          updated = await this.store.applyWorkspaceEvents(ctx.instanceId, ctx.userId, workspaceId, res.events || [], res.nextCursor);
          cursor = Number(res.nextCursor || cursor);
          hasMore = !!res.hasMore;
        }
        // 如收到事件，拉一次快照保证标题/resourceLocation/成员角色最新
        if(cursor > Number(proj.cursor || 0)){
          const fresh = await this.api.getSnapshot(workspaceId);
          updated = await this.store.saveWorkspaceSnapshot(ctx.instanceId, ctx.userId, fresh);
        }
        this.onChange({ type: 'workspace_synced', workspaceId, projection: updated });
        return updated;
      }catch(err){
        if(err instanceof CollabApiError && err.code === 'CURSOR_EXPIRED'){
          const fresh = await this.api.getSnapshot(workspaceId);
          const saved = await this.store.saveWorkspaceSnapshot(ctx.instanceId, ctx.userId, fresh);
          this.onChange({ type: 'workspace_resynced', workspaceId, projection: saved });
          return saved;
        }
        throw err;
      }
    }

    /* ── 冲突恢复：转成新卡片或以最新基线重新提交 ─────────────────── */
    async resolveConflictAsNewCard(conflict, newTitle){
      const ctx = this._ctx();
      if(!ctx) throw new Error('请先登录协作账号');
      const snap = await this.store.getSnapshot(ctx.instanceId, ctx.userId, conflict.opId);
      if(!snap) throw new Error('冲突快照不存在');
      const manifest = JSON.parse(JSON.stringify(snap.manifest));
      manifest.title = (newTitle || (manifest.title + ' (冲突副本)')).slice(0, 120);
      manifest.resourceLocation = null; // 避免与原卡片发布资源位置冲突
      const queued = await this.queueRevisionSubmission({
        workspaceId: conflict.workspaceId,
        cardId: null,
        localCardId: conflict.localCardId,
        bindingId: null,
        baseRevisionId: null,
        bundle: { manifest, artifacts: snap.artifacts }
      });
      await this.store.removeConflict(ctx.instanceId, ctx.userId, conflict.opId, true);
      this.onChange({ type: 'conflict_resolved', conflict, resolution: 'new_card', queued });
      return queued;
    }

    async resolveConflictWithNewBase(conflict, newBaseRevisionId, updatedBundle){
      const ctx = this._ctx();
      if(!ctx) throw new Error('请先登录协作账号');
      const snap = updatedBundle || await this.store.getSnapshot(ctx.instanceId, ctx.userId, conflict.opId);
      if(!snap) throw new Error('冲突快照不存在');
      const queued = await this.queueRevisionSubmission({
        workspaceId: conflict.workspaceId,
        cardId: conflict.cardId,
        localCardId: conflict.localCardId,
        bindingId: conflict.bindingId,
        baseRevisionId: newBaseRevisionId,
        bundle: { manifest: snap.manifest, artifacts: snap.artifacts }
      });
      await this.store.removeConflict(ctx.instanceId, ctx.userId, conflict.opId, true);
      this.onChange({ type: 'conflict_resolved', conflict, resolution: 'rebase', queued });
      return queued;
    }

    async exportSnapshotBackup(opId){
      const ctx = this._ctx();
      if(!ctx) throw new Error('请先登录协作账号');
      const snap = await this.store.getSnapshot(ctx.instanceId, ctx.userId, opId);
      if(!snap) throw new Error('本地备份快照不存在');
      const sourceText = new TextDecoder().decode(snap.artifacts.source);
      return {
        format: 'clastar-collab-backup-v1',
        exportedAt: new Date().toISOString(),
        manifest: snap.manifest,
        source: JSON.parse(sourceText),
        pngDataUrl: bytesToDataUrl(snap.artifacts.texture, 'image/png'),
        mcmeta: snap.artifacts.animationMeta ? JSON.parse(new TextDecoder().decode(snap.artifacts.animationMeta)) : null
      };
    }

    /* ── 前台短轮询与恢复焦点立即拉取 ──────────────────────────────── */
    startPolling(){
      this.stopPolling();
      const tick = () => {
        if(!this._ctx() || !this.isOnline()) return;
        if(typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        this.flushOutbox().catch(() => {});
        if(this._activeWorkspaceId) this.syncWorkspace(this._activeWorkspaceId).catch(() => {});
      };
      this._timer = setInterval(tick, this.pollIntervalMs);
      this._onWake = () => {
        if(!this._eventSource) this._connectStream();
        tick();
      };
      if(typeof root.addEventListener === 'function'){
        root.addEventListener('online', this._onWake);
        root.addEventListener('focus', this._onWake);
        root.addEventListener('pw-app-resume', this._onWake);
      }
      if(typeof document !== 'undefined' && document.addEventListener){
        document.addEventListener('visibilitychange', this._onWake);
      }
      this._connectStream();
    }

    stopPolling(){
      this._disconnectStream();
      if(this._timer){ clearInterval(this._timer); this._timer = null; }
      if(this._onWake){
        if(typeof root.removeEventListener === 'function'){
          root.removeEventListener('online', this._onWake);
          root.removeEventListener('focus', this._onWake);
          root.removeEventListener('pw-app-resume', this._onWake);
        }
        if(typeof document !== 'undefined' && document.removeEventListener){
          document.removeEventListener('visibilitychange', this._onWake);
        }
        this._onWake = null;
      }
    }

    async handleLogout(){
      const ctx = this._ctx();
      this.stopPolling();
      this.setSession(null);
      this._activeWorkspaceId = null;
      if(ctx){
        await this.store.clearRemoteCacheForUser(ctx.instanceId, ctx.userId);
      }
      this.onChange({ type: 'logged_out' });
    }
  }

  const exported = {
    API_BASE,
    randomId,
    sha256Hex,
    dataUrlToBytes,
    bytesToDataUrl,
    validateResourceLocation,
    buildSubmissionBundle,
    captureFromTextureEditor,
    CollabApiError,
    CollabApiClient,
    CollabSyncEngine
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.PWCollabSync = exported;
})(typeof window !== 'undefined' ? window : globalThis);

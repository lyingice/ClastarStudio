/* ============================================================
   像素工坊多人协作界面 (PWCollab)
   - 独立侧栏团队工作区入口
   - 登录、工作区与成员邀请管理
   - 从本机工作区复制到团队工作区 / 从编辑器提交审阅
   - 审阅队列、帧级像素坐标留言、新旧版本对照、批准与发布/撤回
   - 单卡固定版本分享与访客隔离页 (#collab-share/{shareId})
   - Agent 授权令牌管理与固定资产引用复制
   - 离线队列状态、冲突恢复与本地备份导出
   ============================================================ */
(function(root){
  'use strict';

  const ROLE_LABEL = {
    owner: '负责人',
    reviewer: '审阅者',
    editor: '编辑者',
    viewer: '浏览者'
  };
  const REVIEW_LABEL = {
    pending: '待审阅',
    approved: '已批准',
    changes_requested: '需修改'
  };

  let store = null;
  let api = null;
  let sync = null;
  let state = {
    available: false,
    desktopInfo: null,
    deviceLoginPending: null,
    instance: null,
    session: null,
    workspaces: [],
    activeWorkspaceId: null,
    projection: null,
    outbox: [],
    conflicts: [],
    grants: [],
    subTab: 'all',          // all | review | released | queue | members | agents
    selectedCardId: null,
    selectedRevisionId: null,
    revisionDetail: null,
    revisionsList: [],
    conflictBranches: [],
    parentRevisionDetail: null,
    compareMode: false,
    previewZoom: 256,
    previewPlaying: false,
    pinFrame: 0,
    pinX: null,
    pinY: null,
    lastCreatedToken: null,
    lastCreatedInvite: null,
    lastCreatedShare: null,
    selectedLanIdx: 0,
    pendingRoomCode: '',
    p2pView: false,
    p2pOfferCode: '',
    p2pAnswerCode: '',
    p2pState: null
  };
  let previewAnimTimer = null;
  let p2pRoom = null;

  function hEsc(s){
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function notify(msg){
    if(typeof root.toast === 'function') root.toast(msg);
  }

  function shellState(){
    return typeof S !== 'undefined' ? S : root.S;
  }

  function shellWorkspaces(){
    return typeof WS !== 'undefined' ? WS : root.WS;
  }

  function shellModWorkspace(){
    return typeof PWModWorkspace !== 'undefined' ? PWModWorkspace : root.PWModWorkspace;
  }

  async function copyText(text, okMsg){
    try{
      if(navigator.clipboard && navigator.clipboard.writeText){
        await navigator.clipboard.writeText(text);
        notify(okMsg || '已复制到剪贴板');
        return true;
      }
    }catch(_){}
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try{ document.execCommand('copy'); notify(okMsg || '已复制到剪贴板'); }catch(_){}
    ta.remove();
    return true;
  }

  function buildAgentPrompt(assetRef){
    return '请读取这个像素工坊已发布资产，给出 Minecraft 模型里的纹理引用，并把交付文件放进我授权的资产暂存区。资产引用为 `' + assetRef + '`。';
  }

  async function refreshSessionAndData(){
    try{
      state.desktopInfo = await api.getDesktopConfig();
    }catch(_){
      state.desktopInfo = null;
    }
    try{
      state.instance = await api.getInstance();
      state.available = true;
    }catch(_){
      state.available = false;
      state.instance = null;
      state.session = null;
      renderSidebar();
      renderOpenCollabTabs();
      return;
    }
    try{
      const sess = await api.getSession();
      state.session = sess;
      sync.setSession(sess);
      if(sess.authenticated){
        await store.requestPersistentStorage();
        const wsRes = await api.listWorkspaces();
        state.workspaces = wsRes.workspaces || [];
        if(!state.activeWorkspaceId || !state.workspaces.some(w => w.id === state.activeWorkspaceId)){
          state.activeWorkspaceId = state.workspaces[0]?.id || null;
        }
        sync.setActiveWorkspace(state.activeWorkspaceId);
        await refreshLocalQueueState();
        if(state.activeWorkspaceId){
          await sync.syncWorkspace(state.activeWorkspaceId).catch(() => {});
          state.projection = await store.getWorkspaceProjection(sess.instanceId, sess.user.id, state.activeWorkspaceId);
        }
        sync.startPolling();
      }else{
        state.workspaces = [];
        state.projection = null;
        state.outbox = [];
        state.conflicts = [];
      }
    }catch(err){
      console.warn('PWCollab refresh failed:', err);
    }
    renderSidebar();
    renderOpenCollabTabs();
  }

  async function refreshLocalQueueState(){
    if(!state.session?.authenticated) return;
    const iid = state.session.instanceId;
    const uid = state.session.user.id;
    state.outbox = await store.listOutbox(iid, uid);
    state.conflicts = await store.listConflicts(iid, uid);
    if(state.activeWorkspaceId){
      state.projection = await store.getWorkspaceProjection(iid, uid, state.activeWorkspaceId);
    }
  }

  function renderSidebar(){
    const box = document.getElementById('collabRailBody');
    const badge = document.getElementById('collabStatusBadge');
    if(!box) return;
    const hostInfo = state.desktopInfo?.host;
    if(!state.available){
      if(state.p2pState?.status === 'connected'){
        if(badge){ badge.textContent = 'P2P已连'; badge.className = 'collab-pill ok'; }
      }else{
        if(badge){ badge.textContent = state.desktopInfo?.desktop ? '未开房' : '免服P2P'; badge.className = 'collab-pill'; }
      }
      box.innerHTML =
        (state.desktopInfo?.desktop
          ? '<button type="button" class="nav sm" id="collabQuickHost">一键开启协作房间</button>'
          : '') +
        '<button type="button" class="nav sm" id="collabQuickP2P">跨网直连 (免服务器)</button>' +
        '<button type="button" class="nav sm" id="collabOpenHub">协作中心 / 云端连接</button>';
      const qh = document.getElementById('collabQuickHost');
      if(qh) qh.onclick = async () => {
        if(typeof root.closeDrawers === 'function') root.closeDrawers();
        await startEmbeddedHostQuick();
      };
      const qp = document.getElementById('collabQuickP2P');
      if(qp) qp.onclick = () => {
        if(typeof root.closeDrawers === 'function') root.closeDrawers();
        state.p2pView = true;
        openCollabTab();
        renderOpenCollabTabs();
      };
      const qo = document.getElementById('collabOpenHub');
      if(qo) qo.onclick = () => {
        if(typeof root.closeDrawers === 'function') root.closeDrawers();
        state.p2pView = false;
        openCollabTab();
      };
      return;
    }
    if(!state.session?.authenticated){
      if(badge){ badge.textContent = '待加入'; badge.className = 'collab-pill warn'; }
      box.innerHTML = '<button type="button" class="nav sm" id="collabLoginBtn">加入房间 / 登录</button>';
      const btn = document.getElementById('collabLoginBtn');
      if(btn) btn.onclick = () => openCollabTab();
      return;
    }
    const pendingCount = state.outbox.length + state.conflicts.length;
    if(badge){
      badge.textContent = hostInfo?.running
        ? ('房主 · ' + hostInfo.roomCode)
        : (pendingCount ? (pendingCount + ' 待处理') : '在线');
      badge.className = 'collab-pill ' + (state.conflicts.length ? 'err' : pendingCount ? 'warn' : 'ok');
    }
    let html = '<div style="font-size:11px;color:var(--txt2);margin-bottom:4px">' + hEsc(state.session.user.displayName) + '</div>';
    for(const ws of state.workspaces){
      const on = ws.id === state.activeWorkspaceId ? ' on' : '';
      html += '<button type="button" class="nav sm' + on + '" data-collab-ws="' + hEsc(ws.id) + '">' +
        hEsc(ws.name) + '<span class="ws-count">' + hEsc(ROLE_LABEL[ws.role] || ws.role) + '</span></button>';
    }
    html += '<button type="button" class="nav sm" id="collabOpenCenter">打开协作中心</button>';
    box.innerHTML = html;
    box.querySelectorAll('[data-collab-ws]').forEach(el => {
      el.onclick = async () => {
        if(typeof root.closeDrawers === 'function') root.closeDrawers();
        state.p2pView = false;
        await selectWorkspace(el.dataset.collabWs);
        openCollabTab();
      };
    });
    const openBtn = document.getElementById('collabOpenCenter');
    if(openBtn) openBtn.onclick = () => {
      if(typeof root.closeDrawers === 'function') root.closeDrawers();
      state.p2pView = false;
      openCollabTab();
    };
  }

  async function startEmbeddedHostQuick(opts = {}){
    try{
      await api.startDesktopHost(opts);
      state.p2pView = false;
      notify('本机协作房间已开启！手机扫码或输入 6 位口令即可加入');
      await refreshSessionAndData();
      openCollabTab();
    }catch(err){
      notify('开启协作房间失败：' + (err.message || err));
    }
  }

  async function selectWorkspace(wsId){
    state.activeWorkspaceId = wsId;
    state.selectedCardId = null;
    state.selectedRevisionId = null;
    state.revisionDetail = null;
    state.revisionsList = [];
    sync.setActiveWorkspace(wsId);
    if(wsId && state.session?.authenticated){
      await sync.syncWorkspace(wsId).catch(() => {});
      await refreshLocalQueueState();
    }
    renderSidebar();
    renderOpenCollabTabs();
  }

  function openCollabTab(){
    const sh = shellState();
    if(!sh || typeof root.newTab !== 'function') return;
    const exist = sh.tabs.find(t => t.kind === 'collab');
    if(exist){
      root.activateTab(exist.id);
      renderOpenCollabTabs();
    }else{
      root.newTab('collab', '团队协作');
    }
  }

  function openShareTab(shareId){
    const sh = shellState();
    if(!sh || typeof root.newTab !== 'function') return;
    const exist = sh.tabs.find(t => t.kind === 'collab-share' && t.payload?.shareId === shareId);
    if(exist) root.activateTab(exist.id);
    else root.newTab('collab-share', '单卡分享', { shareId });
  }

  function renderOpenCollabTabs(){
    const sh = shellState();
    if(!sh) return;
    sh.tabs.filter(t => t.kind === 'collab' && t._collabHost).forEach(t => renderCollabMain(t._collabHost));
  }

  function mount(t, host){
    const pane = document.createElement('div');
    pane.className = 'ed-pane on collab-pane';
    pane.dataset.tab = t.id;
    host.appendChild(pane);
    t._pane = pane;
    t._collabHost = pane;
    renderCollabMain(pane);
  }

  function mountShare(t, host){
    const pane = document.createElement('div');
    pane.className = 'ed-pane on collab-pane';
    pane.dataset.tab = t.id;
    host.appendChild(pane);
    t._pane = pane;
    renderShareView(pane, t.payload?.shareId || '');
  }

  /* ── 协作主界面渲染 ────────────────────────────────────────────── */
  function renderP2PPanel(pane){
    const ps = state.p2pState || { status: 'idle', messages: [], receivedCards: [] };
    let html = '<div class="collab-shell">' +
      '<div class="collab-top">' +
      '<div class="collab-title"><h2>跨网免服务器直连（WebRTC P2P）</h2>' +
      '<small>像 Blockbench / MC 联机一样，点对点加密直传纹理源稿与留言，无需任何服务器或命令行</small></div>' +
      '<div class="collab-actions">' +
      '<button class="btn sm" id="p2pBack">← 返回协作中心</button>' +
      (ps.status !== 'idle' ? '<button class="btn sm" id="p2pClose">断开连接</button>' : '') +
      '</div></div>';

    if(ps.status !== 'connected'){
      html += '<div class="collab-hero-grid">' +
        '<div class="collab-box"><h3>方式 A：我是房主（发起直连）</h3>' +
        '<div class="collab-row"><input class="collab-input" id="p2pHostName" placeholder="你的昵称" value="' + hEsc(ps.myName || '房主') + '">' +
        '<button class="btn pri" id="p2pCreateOffer">1. 生成邀请码</button></div>' +
        (state.p2pOfferCode
          ? '<div style="font-size:11px;color:var(--txt2)">把下面邀请码发给 QQ/微信队友：</div>' +
            '<div class="collab-code">' + hEsc(state.p2pOfferCode) + '</div>' +
            '<div class="collab-row"><button class="btn sm pri" id="p2pCopyOffer">复制邀请码</button></div>' +
            '<div style="font-size:11px;color:var(--txt2);margin-top:4px">2. 粘贴队友发回的回执码（CS2-...）：</div>' +
            '<textarea class="collab-textarea" id="p2pAnswerIn" placeholder="粘贴 CS2-... 回执码"></textarea>' +
            '<div class="collab-row"><button class="btn sm pri" id="p2pAcceptAnswer">完成连接</button></div>'
          : '<div style="font-size:11px;color:var(--txt3)">点击「生成邀请码」后发给队友，再粘贴对方的回执码即可建立加密直连。</div>') +
        '</div>' +
        '<div class="collab-box"><h3>方式 B：我是队友（加入房间）</h3>' +
        '<div class="collab-row"><input class="collab-input" id="p2pGuestName" placeholder="你的昵称" value="美术队友"></div>' +
        '<textarea class="collab-textarea" id="p2pOfferIn" placeholder="粘贴房主发来的邀请码（CS1-...）"></textarea>' +
        '<div class="collab-row"><button class="btn pri" id="p2pJoinOffer">生成回执码</button></div>' +
        (state.p2pAnswerCode
          ? '<div style="font-size:11px;color:var(--txt2)">把下面回执码发回给房主，对方粘贴后立即连通：</div>' +
            '<div class="collab-code">' + hEsc(state.p2pAnswerCode) + '</div>' +
            '<div class="collab-row"><button class="btn sm pri" id="p2pCopyAnswer">复制回执码</button></div>'
          : '') +
        '</div></div>';
    }else{
      html += '<div class="collab-host-banner">' +
        '<div><b>已加密直连队友：' + hEsc(ps.peerName || '队友') + '</b>' +
        '<div style="font-size:11px;color:var(--txt2)">可直接互发纹理卡片（含完整图层与动画帧），不经过第三方服务器。</div></div>' +
        '<div class="collab-actions" style="margin-left:auto">' +
        '<button class="btn pri" id="p2pSendLocalCard">发送我的本机纹理</button></div></div>';

      html += '<div class="collab-review-layout">' +
        '<div class="collab-box"><h3>收到的纹理 (' + ps.receivedCards.length + ')</h3>';
      if(!ps.receivedCards.length){
        html += '<div class="collab-empty">还没有收到纹理。点右上角「发送我的本机纹理」试试看。</div>';
      }else{
        for(const rc of ps.receivedCards){
          html += '<div class="collab-list-item">' +
            '<div class="collab-row"><img class="collab-p2p-card-img" src="' + hEsc(rc.fullDataUrl) + '" alt="">' +
            '<div><b>' + hEsc(rc.title) + '</b><div style="font-size:11px;color:var(--txt3)">来自 ' + hEsc(rc.from) + ' · ' + hEsc(rc.at) + '</div></div></div>' +
            '<div class="collab-row"><button class="btn sm pri" data-p2p-open="' + hEsc(rc.id) + '">在编辑器打开</button></div></div>';
        }
      }
      html += '</div><div class="collab-box"><h3>实时沟通</h3><div class="collab-comments">';
      for(const m of ps.messages){
        html += '<div class="collab-comment">' +
          (m.system
            ? '<div style="color:var(--accent2)">' + hEsc(m.text) + ' <small style="color:var(--txt3)">' + hEsc(m.at) + '</small></div>'
            : '<div class="collab-comment-head"><b>' + hEsc(m.author) + '</b><span>' + hEsc(m.at) + '</span></div><div>' + hEsc(m.text) + '</div>') +
          '</div>';
      }
      html += '</div><div class="collab-row"><input class="collab-input" id="p2pChatIn" style="flex:1" placeholder="发条消息给队友...">' +
        '<button class="btn sm pri" id="p2pChatSend">发送</button></div></div></div>';
    }
    html += '</div>';
    pane.innerHTML = html;

    const back = pane.querySelector('#p2pBack');
    if(back) back.onclick = () => { state.p2pView = false; renderOpenCollabTabs(); };
    const closeBtn = pane.querySelector('#p2pClose');
    if(closeBtn) closeBtn.onclick = () => {
      if(p2pRoom) p2pRoom.close();
      state.p2pOfferCode = '';
      state.p2pAnswerCode = '';
      renderOpenCollabTabs();
    };
    const ensureP2P = () => {
      if(!p2pRoom && typeof root.PWCollabP2P !== 'undefined'){
        p2pRoom = new root.PWCollabP2P.P2PDirectRoom(snap => {
          state.p2pState = snap;
          renderSidebar();
          renderOpenCollabTabs();
        });
      }
      return p2pRoom;
    };
    const cOffer = pane.querySelector('#p2pCreateOffer');
    if(cOffer) cOffer.onclick = async () => {
      try{
        cOffer.disabled = true; cOffer.textContent = '生成中...';
        const name = pane.querySelector('#p2pHostName').value.trim() || '房主';
        state.p2pOfferCode = await ensureP2P().createOfferCode(name);
        notify('邀请码已生成，复制发给队友即可');
        renderOpenCollabTabs();
      }catch(e){ notify('生成邀请码失败：' + (e.message || e)); renderOpenCollabTabs(); }
    };
    const cpOffer = pane.querySelector('#p2pCopyOffer');
    if(cpOffer) cpOffer.onclick = () => copyText(state.p2pOfferCode, '已复制 P2P 邀请码');
    const accAns = pane.querySelector('#p2pAcceptAnswer');
    if(accAns) accAns.onclick = async () => {
      try{
        await ensureP2P().acceptAnswerCode(pane.querySelector('#p2pAnswerIn').value.trim());
        notify('正在建立加密直连...');
      }catch(e){ notify('连接失败：' + (e.message || e)); }
    };
    const joinOff = pane.querySelector('#p2pJoinOffer');
    if(joinOff) joinOff.onclick = async () => {
      try{
        joinOff.disabled = true; joinOff.textContent = '生成中...';
        const name = pane.querySelector('#p2pGuestName').value.trim() || '队友';
        const offer = pane.querySelector('#p2pOfferIn').value.trim();
        state.p2pAnswerCode = await ensureP2P().acceptOfferCode(offer, name);
        notify('回执码已生成，发回给房主即可连通');
        renderOpenCollabTabs();
      }catch(e){ notify('解析邀请码失败：' + (e.message || e)); renderOpenCollabTabs(); }
    };
    const cpAns = pane.querySelector('#p2pCopyAnswer');
    if(cpAns) cpAns.onclick = () => copyText(state.p2pAnswerCode, '已复制回执码');

    const chatSend = pane.querySelector('#p2pChatSend');
    if(chatSend) chatSend.onclick = () => {
      const inp = pane.querySelector('#p2pChatIn');
      if(!inp.value.trim()) return;
      ensureP2P().sendChat(inp.value.trim());
      inp.value = '';
    };
    const sendCardBtn = pane.querySelector('#p2pSendLocalCard');
    if(sendCardBtn) sendCardBtn.onclick = () => {
      const list = collectLocalTextureCards();
      if(!list.length){ notify('本机工作区暂无含原图的纹理卡片'); return; }
      const pick = prompt('输入要发给队友的纹理序号：\n' + list.map((x, i) => `${i + 1}. ${x.card.name} (${x.wsName})`).join('\n'), '1');
      if(!pick) return;
      const chosen = list[Number(pick) - 1];
      if(!chosen){ notify('无效序号'); return; }
      try{
        ensureP2P().sendCard(chosen.card);
        notify('已发送纹理《' + chosen.card.name + '》');
      }catch(e){ notify('发送失败：' + (e.message || e)); }
    };
    pane.querySelectorAll('[data-p2p-open]').forEach(btn => {
      btn.onclick = () => {
        const rc = (state.p2pState?.receivedCards || []).find(x => x.id === btn.dataset.p2pOpen);
        if(!rc) return;
        const tempCard = {
          id: rc.id,
          name: rc.title,
          full: rc.fullDataUrl,
          animDoc: rc.animDoc || undefined,
          texSize: rc.texSize || undefined,
          mcmeta: rc.mcmeta || undefined,
          anim: !!(rc.texSize && rc.texSize.frames > 1),
          _temp: true
        };
        const kind = tempCard.anim ? 'anim' : 'tex';
        root.newTab(kind, rc.title + ' [P2P]', tempCard);
        notify('已在编辑器打开队友发来的纹理（点「保存为新卡片」即可收入工作区）');
      };
    });
  }

  function collectLocalTextureCards(){
    const localCards = [];
    const wsList = shellWorkspaces();
    if(Array.isArray(wsList)){
      for(const w of wsList){
        if(w.assetLibrary) continue;
        for(const cat of (w.cats || [])){
          for(const c of (cat.cards || [])){
            if(c && !c.block && !c.armor && !c.composite && !c.create && c.type !== 'folder' && c.full){
              localCards.push({ wsName: w.name, card: c });
            }
          }
        }
      }
    }
    return localCards;
  }

  function renderCollabMain(pane){
    if(state.p2pView){
      renderP2PPanel(pane);
      return;
    }

    if(!state.available){
      let html = '<div class="collab-shell">' +
        '<div class="collab-top"><div class="collab-title"><h2>像素工坊 · 多人协作</h2>' +
        '<small>零命令行开箱即用：桌面一键开房（手机扫码即入）或跨网免服务器 P2P 直连</small></div></div>' +
        '<div class="collab-hero-grid">';

      if(state.desktopInfo?.desktop){
        html += '<div class="collab-box"><h3>1. 一键开启本机协作房间（推荐）</h3>' +
          '<p style="font-size:12px;color:var(--txt2);margin:0">完全内置在桌面版里，<b>不用装 Python、不用开黑框敲命令</b>。点一下立即生成手机可扫的局域网二维码和 6 位房间口令，安卓/iOS/PC 浏览器打开即传图审阅。</p>' +
          '<div class="collab-row"><input class="collab-input" id="cbHostWsName" placeholder="房间名（如 奇点模组美术房）" value="我的协作房间">' +
          '<input class="collab-input" id="cbHostNick" placeholder="你的称呼" value="房主"></div>' +
          '<div class="collab-row"><button class="btn pri" id="cbStartEmbeddedHost">立即一键开启房间</button></div></div>';
      }

      html += '<div class="collab-box"><h3>' + (state.desktopInfo?.desktop ? '2. ' : '1. ') + '跨网直连（免服务器 P2P 房间）</h3>' +
        '<p style="font-size:12px;color:var(--txt2);margin:0">类似 Blockbench / MC 联机：不需要任何服务器或局域网，互相复制一段邀请码即可通过 WebRTC 加密通道互发像素图、动画源稿和审阅意见。</p>' +
        '<div class="collab-row"><button class="btn pri" id="cbOpenP2P">进入跨网直连房间</button></div></div>';

      html += '</div>';

      if(state.desktopInfo?.desktop){
        const curUrl = state.desktopInfo.config?.baseUrl || '';
        html += '<div class="collab-box"><details class="collab-details"><summary>高级：连接团队自托管云端服务器（HTTPS / OIDC）</summary>' +
          '<div style="margin-top:8px;display:flex;flex-direction:column;gap:8px">' +
          '<div style="font-size:11.5px;color:var(--txt3)">适合已通过 Docker Compose 部署长期公网协作服务的团队；原有本机数据与模组关联不受影响。</div>' +
          '<div class="collab-row">' +
          '<input class="collab-input" id="cbDeskUrl" style="flex:1;min-width:240px" placeholder="https://studio.example.com" value="' + hEsc(curUrl) + '">' +
          '<label style="font-size:11px"><input type="checkbox" id="cbDeskLoopback"> 本地回环测试</label>' +
          '<button class="btn sm pri" id="cbDeskSave">验证并连接</button>' +
          '</div></div></details></div>';
      }else{
        html += '<div class="collab-box"><details class="collab-details"><summary>高级：检测到团队同源服务时自动连接</summary>' +
          '<div class="collab-row" style="margin-top:8px"><button class="btn sm" id="cbRetry">重新检测当前站点协作服务</button></div></details></div>';
      }
      html += '</div>';
      pane.innerHTML = html;

      const startHost = pane.querySelector('#cbStartEmbeddedHost');
      if(startHost) startHost.onclick = async () => {
        startHost.disabled = true; startHost.textContent = '启动中...';
        await startEmbeddedHostQuick({
          workspaceName: pane.querySelector('#cbHostWsName').value.trim(),
          displayName: pane.querySelector('#cbHostNick').value.trim()
        });
      };
      const openP2P = pane.querySelector('#cbOpenP2P');
      if(openP2P) openP2P.onclick = () => { state.p2pView = true; renderOpenCollabTabs(); };
      const retry = pane.querySelector('#cbRetry');
      if(retry) retry.onclick = () => refreshSessionAndData();
      const deskSave = pane.querySelector('#cbDeskSave');
      if(deskSave) deskSave.onclick = async () => {
        try{
          const baseUrl = pane.querySelector('#cbDeskUrl').value.trim();
          const allowInsecureLoopback = !!pane.querySelector('#cbDeskLoopback').checked;
          await api.configureDesktop({ baseUrl, allowInsecureLoopback });
          notify('已校验并连接到团队协作服务');
          await refreshSessionAndData();
        }catch(err){ notify('连接失败：' + (err.message || err)); }
      };
      return;
    }

    if(!state.session?.authenticated){
      const modes = state.session?.authModes || state.instance?.authModes || [];
      let html = '<div class="collab-shell">';
      if(modes.includes('room')){
        html += '<div class="collab-box"><h3>加入协作房间：' + hEsc(state.instance?.workspaceName || '像素工坊房间') + '</h3>' +
          '<div style="font-size:12px;color:var(--txt2)">无需注册账号：输入你的昵称和房主提供的 6 位房间口令即可开始协作。</div>' +
          '<div class="collab-row">' +
          '<input class="collab-input" id="cbRoomNick" placeholder="你的昵称（如 安卓美术）" value="">' +
          '<input class="collab-input" id="cbRoomCode" placeholder="6 位房间口令" style="text-transform:uppercase;letter-spacing:2px;font-weight:700" value="' + hEsc(state.pendingRoomCode || '') + '">' +
          '<button class="btn pri" id="cbRoomJoinBtn">立即加入房间</button>' +
          '</div></div>';
      }
      html += '<div class="collab-box"><h3>登录团队协作</h3>' +
        '<div style="font-size:11px;color:var(--txt3)">实例 ID: <code>' + hEsc(state.instance?.instanceId || '') + '</code>' +
        (state.desktopInfo?.config?.baseUrl ? ' · 服务地址：<code>' + hEsc(state.desktopInfo.config.baseUrl) + '</code>' : '') + '</div>';
      if(state.desktopInfo?.desktop && !modes.includes('room')){
        html += '<div class="collab-row">' +
          '<button class="btn pri" id="cbDeviceStart">系统浏览器设备授权登录</button>' +
          '<button class="btn sm" id="cbDeskReset">更换团队地址</button>' +
          '</div>';
        if(state.deviceLoginPending){
          const d = state.deviceLoginPending;
          const verifyUrl = (state.desktopInfo.config?.baseUrl || '') + d.verificationPath;
          html += '<div class="collab-code">授权码：<b>' + hEsc(d.userCode) + '</b>\n验证地址：' + hEsc(verifyUrl) + '</div>' +
            '<div class="collab-row"><a class="btn sm pri" href="' + hEsc(verifyUrl) + '" target="_blank" rel="noopener">在系统浏览器打开授权页</a>' +
            '<button class="btn sm" id="cbDevicePoll">我已确认授权</button></div>';
        }
      }else if(modes.includes('oidc')){
        html += '<div class="collab-row"><a class="btn pri" href="/api/collab/v1/auth/oidc/login">通过 OIDC 账号登录</a></div>';
      }
      if(modes.includes('dev') && !modes.includes('room')){
        html += '<div style="margin-top:8px;padding-top:10px;border-top:1px solid var(--line)">' +
          '<div style="font-size:12px;margin-bottom:6px;color:var(--txt2)">本地开发快速登录（仅测试实例启用）</div>' +
          '<div class="collab-row">' +
          '<input class="collab-input" id="cbDevEmail" placeholder="邮箱（如 artist@example.com）" value="lead@example.com">' +
          '<input class="collab-input" id="cbDevName" placeholder="显示名称" value="项目负责人">' +
          '<button class="btn pri" id="cbDevLogin">登录</button></div></div>';
      }
      html += '</div></div>';
      pane.innerHTML = html;
      const roomBtn = pane.querySelector('#cbRoomJoinBtn');
      if(roomBtn) roomBtn.onclick = async () => {
        try{
          const nick = pane.querySelector('#cbRoomNick').value.trim() || '协作者';
          const code = pane.querySelector('#cbRoomCode').value.trim().toUpperCase();
          await api.joinRoom(code, nick);
          state.pendingRoomCode = '';
          notify('已加入协作房间！');
          await refreshSessionAndData();
        }catch(err){ notify('加入失败：' + (err.message || err)); }
      };
      const devBtn = pane.querySelector('#cbDevLogin');
      if(devBtn) devBtn.onclick = async () => {
        try{
          const email = pane.querySelector('#cbDevEmail').value.trim();
          const name = pane.querySelector('#cbDevName').value.trim();
          await api.devLogin(email, name);
          notify('登录成功');
          await refreshSessionAndData();
        }catch(err){ notify('登录失败：' + (err.message || err)); }
      };
      const devStart = pane.querySelector('#cbDeviceStart');
      if(devStart) devStart.onclick = async () => {
        try{
          state.deviceLoginPending = await api.startDeviceAuth('Clastar Desktop', 'session');
          renderOpenCollabTabs();
        }catch(err){ notify('发起设备授权失败：' + (err.message || err)); }
      };
      const devPoll = pane.querySelector('#cbDevicePoll');
      if(devPoll && state.deviceLoginPending) devPoll.onclick = async () => {
        try{
          const res = await api.pollDesktopDevice(state.deviceLoginPending.deviceCode);
          if(res.status === 'approved'){
            state.deviceLoginPending = null;
            notify('桌面设备授权成功，凭据已存入系统凭据层');
            await refreshSessionAndData();
          }else{
            notify('尚未完成确认，当前状态：' + res.status);
          }
        }catch(err){ notify('轮询授权失败：' + (err.message || err)); }
      };
      const deskReset = pane.querySelector('#cbDeskReset');
      if(deskReset) deskReset.onclick = async () => {
        await api.disconnectDesktop().catch(() => {});
        state.deviceLoginPending = null;
        await refreshSessionAndData();
      };
      return;
    }

    const activeWs = state.workspaces.find(w => w.id === state.activeWorkspaceId) || null;
    const cards = state.projection?.cards || [];
    const pendingReviewCount = cards.filter(c => c.headRevisionId && c.headReviewStatus === 'pending').length;

    let html = '<div class="collab-shell">';
    const hostInfo = state.desktopInfo?.host;
    if(hostInfo?.running){
      const urls = hostInfo.joinUrls || [];
      const curIdx = Math.min(state.selectedLanIdx || 0, Math.max(0, urls.length - 1));
      const joinUrl = urls[curIdx] || (hostInfo.localBaseUrl + '/#collab-join?code=' + hostInfo.roomCode);
      html += '<div class="collab-host-banner">' +
        '<div class="collab-qr-wrap"><canvas id="cbHostQr" width="136" height="136"></canvas>' +
        '<small style="color:#222;font-size:10px">手机微信/浏览器扫码加入</small></div>' +
        '<div style="flex:1;min-width:220px;display:flex;flex-direction:column;gap:6px">' +
        '<div class="collab-row"><b>本机协作房间运行中</b><span class="collab-pill ok">同局域网免配置直连</span></div>' +
        '<div class="collab-row"><span style="font-size:12px;color:var(--txt2)">6 位房间口令：</span>' +
        '<span class="collab-room-code">' + hEsc(hostInfo.roomCode) + '</span>' +
        '<button type="button" class="btn sm" id="cbRotateCode">刷新口令</button></div>' +
        '<div class="collab-row">' +
        (urls.length > 1
          ? '<select class="collab-select" id="cbLanSel">' + urls.map((u, i) => '<option value="' + i + '"' + (i === curIdx ? ' selected' : '') + '>' + hEsc(u) + '</option>').join('') + '</select>'
          : '<div class="collab-code" style="flex:1">' + hEsc(joinUrl) + '</div>') +
        '<button type="button" class="btn sm pri" id="cbCopyJoinUrl">复制邀请链接</button>' +
        '<button type="button" class="btn sm" id="cbSwitchP2P">跨网直连 P2P</button>' +
        '<button type="button" class="btn sm" id="cbStopHost">关闭房间</button>' +
        '</div></div></div>';
    }
    html += '<div class="collab-top">' +
      '<div class="collab-title"><h2>' + hEsc(activeWs ? activeWs.name : '团队协作') + '</h2>' +
      '<small>账号：' + hEsc(state.session.user.displayName) + ' (' + hEsc(state.session.user.email || state.session.user.subject) + ') · 实例 <code>' + hEsc(state.session.instanceId.slice(0, 8)) + '</code></small></div>' +
      '<div class="collab-actions">' +
      '<button class="btn sm" id="cbNewWs">新建团队工作区</button>' +
      '<button class="btn sm" id="cbAcceptInv">接受邀请</button>' +
      '<button class="btn sm" id="cbApproveDevice">授权设备码</button>' +
      (activeWs ? '<button class="btn sm pri" id="cbCopyLocal">从本机复制到团队</button>' : '') +
      '<button class="btn sm" id="cbImportReceipt">导入暂存收据</button>' +
      (activeWs ? '<button class="btn sm" id="cbSyncNow">立即同步</button>' : '') +
      '<button class="btn sm" id="cbLogout">退出登录</button>' +
      '</div></div>';

    if(!activeWs){
      html += '<div class="collab-empty">你还没有加入任何团队工作区。点击上方「新建团队工作区」或「接受邀请」开始协作。</div></div>';
      pane.innerHTML = html;
      bindTopActions(pane);
      return;
    }

    html += '<div class="collab-tabs">' +
      tabBtn('all', '全部卡片 (' + cards.length + ')') +
      tabBtn('review', '待审阅 (' + pendingReviewCount + ')') +
      tabBtn('released', '已发布 (' + cards.filter(c => c.releasedRevisionId).length + ')') +
      tabBtn('queue', '队列与冲突 (' + (state.outbox.length + state.conflicts.length) + ')') +
      tabBtn('members', '成员与邀请 (' + (state.projection?.members?.length || 0) + ')') +
      tabBtn('agents', 'Agent 授权') +
      '</div>';

    if(state.selectedCardId && state.revisionDetail){
      html += renderRevisionDetailHTML(activeWs);
    }else if(state.subTab === 'queue'){
      html += renderQueueAndConflictsHTML();
    }else if(state.subTab === 'members'){
      html += renderMembersHTML(activeWs);
    }else if(state.subTab === 'agents'){
      html += renderAgentsHTML(activeWs);
    }else{
      const filtered = state.subTab === 'review'
        ? cards.filter(c => c.headRevisionId && c.headReviewStatus === 'pending')
        : state.subTab === 'released'
          ? cards.filter(c => !!c.releasedRevisionId)
          : cards;
      if(!filtered.length){
        html += '<div class="collab-empty">当前列表暂无卡片。可点「从本机复制到团队」或在纹理编辑器顶部点「提交审阅」。</div>';
      }else{
        html += '<div class="collab-grid">';
        for(const c of filtered){
          const statusTxt = c.releasedRevisionId && c.releasedRevisionId === c.headRevisionId
            ? '<span class="collab-pill ok">已发布</span>'
            : c.headReviewStatus === 'approved'
              ? '<span class="collab-pill ok">已批准</span>'
              : c.headReviewStatus === 'changes_requested'
                ? '<span class="collab-pill err">需修改</span>'
                : c.headRevisionId
                  ? '<span class="collab-pill warn">待审阅</span>'
                  : '<span class="collab-pill">空卡</span>';
          html += '<div class="collab-card" data-open-card="' + hEsc(c.id) + '">' +
            '<div class="collab-card-head"><b>' + hEsc(c.title) + '</b>' + statusTxt + '</div>' +
            '<div class="collab-card-meta">' +
            '<span>资源位置：' + hEsc(c.resourceLocation || '通用图件（未指定）') + '</span>' +
            (c.size ? '<span>尺寸：' + c.size.width + '×' + c.size.height + (c.animation ? ' · ' + c.animation.frameCount + ' 帧' : '') + '</span>' : '') +
            '</div>' +
            '<div class="collab-card-foot">' +
            (c.releasedAssetRef ? '<button type="button" class="btn sm" data-copy-ref="' + hEsc(c.releasedAssetRef) + '">复制资产引用</button>' : '') +
            '</div></div>';
        }
        html += '</div>';
      }
    }

    html += '</div>';
    pane.innerHTML = html;
    bindTopActions(pane);
    bindSubViewEvents(pane, activeWs);
  }

  function tabBtn(id, label){
    return '<button type="button" class="collab-tab' + (state.subTab === id && !state.selectedCardId ? ' on' : '') + '" data-cb-tab="' + id + '">' + hEsc(label) + '</button>';
  }

  function renderRevisionDetailHTML(activeWs){
    const rev = state.revisionDetail.revision;
    const comments = state.revisionDetail.comments || [];
    const canReview = ['owner', 'reviewer'].includes(activeWs.role);
    const isOwner = activeWs.role === 'owner';
    const isHead = (state.projection?.cards || []).some(c => c.id === rev.cardId && c.headRevisionId === rev.id);
    const hasParent = !!rev.parentRevisionId;

    let html = '<div class="collab-box">' +
      '<div class="collab-row" style="justify-content:space-between">' +
      '<div class="collab-row"><button type="button" class="btn sm" id="cbBackCards">← 返回卡片列表</button>' +
      '<b>' + hEsc(rev.manifest.title) + '</b>' +
      '<span class="collab-pill ' + (rev.reviewStatus === 'approved' ? 'ok' : rev.reviewStatus === 'changes_requested' ? 'err' : 'warn') + '">' + hEsc(REVIEW_LABEL[rev.reviewStatus] || rev.reviewStatus) + '</span>' +
      (rev.released ? '<span class="collab-pill ok">已发布给工程</span>' : rev.withdrawn ? '<span class="collab-pill err">已撤回</span>' : '') +
      '</div>' +
      '<div class="collab-row">' +
      '<select class="collab-select" id="cbRevPick">';
    for(const item of state.revisionsList){
      html += '<option value="' + hEsc(item.id) + '"' + (item.id === rev.id ? ' selected' : '') + '>' +
        hEsc(item.createdAt.slice(0, 19).replace('T', ' ')) + ' · ' + hEsc(item.authorName) + (item.released ? ' [已发布]' : '') + '</option>';
    }
    html += '</select>' +
      (rev.canDownloadSource ? '<button type="button" class="btn sm pri" id="cbOpenInEditor">在编辑器打开源稿</button>' : '') +
      (hasParent ? '<button type="button" class="btn sm" id="cbToggleCompare">' + (state.compareMode ? '关闭新旧对照' : '对照上一版') + '</button>' : '') +
      '</div></div>';

    html += '<div class="collab-review-layout">';
    // 左侧：画布预览与帧选择（支持缩放、动画播放与点击定位像素留言）
    const zm = state.previewZoom || 256;
    html += '<div class="collab-box" style="margin:0">' +
      '<div class="collab-row" style="justify-content:space-between">' +
      '<h3 style="margin:0">预览与像素定位（点击画布标注坐标）</h3>' +
      '<div class="collab-row">' +
      (rev.manifest.animation ? '<button type="button" class="btn sm" id="cbPlayAnim">' + (state.previewPlaying ? '暂停播放' : '播放动画') + '</button>' : '') +
      '<select class="collab-select" id="cbZoomSel">' +
      [160, 256, 384].map(px => '<option value="' + px + '"' + (zm === px ? ' selected' : '') + '>' + px + 'px</option>').join('') +
      '</select></div></div>' +
      '<div class="collab-stage-wrap">' +
      (state.compareMode && hasParent ? '<div class="collab-canvas-box"><small>上一版本</small><canvas id="cbPrevCanvas" class="collab-canvas" width="' + zm + '" height="' + zm + '"></canvas></div>' : '') +
      '<div class="collab-canvas-box"><small>当前版本 (' + rev.manifest.size.width + '×' + rev.manifest.size.height + ')</small><canvas id="cbCurCanvas" class="collab-canvas" width="' + zm + '" height="' + zm + '"></canvas></div>' +
      '</div>';
    if(rev.manifest.animation){
      html += '<div class="collab-row">' +
        '<label style="font-size:12px">帧：<span id="cbFrameNum">' + state.pinFrame + '</span> / ' + (rev.manifest.animation.frameCount - 1) + '</label>' +
        '<input type="range" id="cbFrameSlider" min="0" max="' + (rev.manifest.animation.frameCount - 1) + '" value="' + state.pinFrame + '">' +
        '</div>';
    }
    html += '<div class="collab-row" style="font-size:11px;color:var(--txt3)">' +
      '<span>资源位置：<code>' + hEsc(rev.manifest.resourceLocation || '（未指定）') + '</code></span>' +
      (rev.suggestedPaths?.texturePath ? '<span>建议路径：<code>' + hEsc(rev.suggestedPaths.texturePath) + '</code></span>' : '') +
      '</div>';

    if(rev.released && rev.assetRef){
      html += '<div style="display:flex;flex-direction:column;gap:6px">' +
        '<div class="collab-row">' +
        '<button type="button" class="btn sm pri" id="cbCopyAssetRef">复制资产引用</button>' +
        '<button type="button" class="btn sm" id="cbCopyAgentPrompt">复制给 Agent 的指令</button>' +
        '</div>' +
        '<div class="collab-code">' + hEsc(rev.assetRef) + '</div></div>';
    }
    html += '</div>';

    // 右侧：审阅指派、审阅决策、冲突分支、外部分享与像素评论线程
    html += '<div style="display:flex;flex-direction:column;gap:10px">';
    const reviewers = (state.projection?.members || []).filter(m => ['owner', 'reviewer'].includes(m.role));
    if(reviewers.length && ['owner', 'reviewer', 'editor'].includes(activeWs.role)){
      html += '<div class="collab-box" style="margin:0"><div class="collab-row" style="justify-content:space-between">' +
        '<span style="font-size:12px;color:var(--txt2)">指派审阅人：</span>' +
        '<select class="collab-select" id="cbAssignee"><option value="">未指派</option>' +
        reviewers.map(r => '<option value="' + hEsc(r.userId) + '"' + (rev.assigneeId === r.userId ? ' selected' : '') + '>' + hEsc(r.displayName) + '</option>').join('') +
        '</select></div></div>';
    }
    if(canReview){
      html += '<div class="collab-box" style="margin:0"><h3>审阅与发布</h3>' +
        '<input class="collab-input" id="cbReviewNote" placeholder="审阅说明（可选）" style="width:100%">' +
        '<div class="collab-row">' +
        '<button type="button" class="btn sm pri" id="cbApprove">批准通过</button>' +
        '<button type="button" class="btn sm" id="cbReqChanges">要求修改</button>' +
        (isHead && rev.reviewStatus === 'approved' && !rev.released ? '<button type="button" class="btn sm pri" id="cbPublish">发布给工程使用</button>' : '') +
        (rev.released ? '<button type="button" class="btn sm" id="cbWithdraw">撤回此发布版本</button>' : '') +
        '</div></div>';
    }
    const openBranches = (state.conflictBranches || []).filter(b => b.status === 'open');
    if(openBranches.length){
      html += '<div class="collab-box" style="margin:0"><h3>服务端冲突分支 (' + openBranches.length + ')</h3>';
      for(const br of openBranches){
        html += '<div class="collab-list-item"><div><b>' + hEsc(br.title) + '</b> <small style="color:var(--txt3)">by ' + hEsc(br.authorName) + '</small></div>' +
          '<div class="collab-row"><button type="button" class="btn sm" data-branch-resolve="' + hEsc(br.id) + '">标记已解决</button></div></div>';
      }
      html += '</div>';
    }
    if(isOwner){
      html += '<div class="collab-box" style="margin:0"><h3>单卡固定版本外部分享</h3>' +
        '<div style="font-size:11px;color:var(--txt3)">仅开放此固定版本的预览与获准产物，不暴露工作区其他卡片与团队内部评论。本机已保存文件仍由持有者控制。</div>' +
        '<div class="collab-row">' +
        '<input class="collab-input" id="cbShareEmail" placeholder="受邀人登录邮箱">' +
        '<label style="font-size:11px"><input type="checkbox" id="cbShareComments" checked> 允许留言</label>' +
        '<label style="font-size:11px"><input type="checkbox" id="cbShareSource"> 允许下载源稿</label>' +
        '<button type="button" class="btn sm" id="cbCreateShare">生成分享链接</button>' +
        '</div>' +
        (state.lastCreatedShare && state.lastCreatedShare.revisionId === rev.id
          ? '<div class="collab-row"><div class="collab-code" style="flex:1">' + hEsc(location.origin + location.pathname + '#collab-share/' + state.lastCreatedShare.id) + '</div>' +
            '<button type="button" class="btn sm pri" id="cbCopyShareUrl">复制分享链接</button></div>'
          : '') +
        '</div>';
    }

    html += '<div class="collab-box" style="margin:0"><h3>团队评审留言 (' + comments.length + ')</h3>' +
      '<div class="collab-comments">';
    if(!comments.length){
      html += '<div style="font-size:11px;color:var(--txt3)">暂无留言。点击左侧画布可附加帧号与像素坐标。</div>';
    }else{
      for(const cm of comments){
        const pin = cm.frameIndex != null || cm.x != null
          ? '<span class="collab-pin-tag">' + (cm.frameIndex != null ? '帧#' + cm.frameIndex + ' ' : '') + (cm.x != null ? '(' + cm.x + ',' + cm.y + ')' : '') + '</span>'
          : '';
        html += '<div class="collab-comment"><div class="collab-comment-head"><b>' + hEsc(cm.authorName) + pin + '</b><span>' + hEsc(cm.createdAt.slice(0, 19).replace('T', ' ')) + '</span></div><div>' + hEsc(cm.body) + '</div></div>';
      }
    }
    html += '</div>' +
      '<div style="font-size:11px;color:var(--txt3)" id="cbPinInfo">' +
      (state.pinX != null ? ('已选像素定位：帧 #' + state.pinFrame + ' (' + state.pinX + ', ' + state.pinY + ')') : '未附加像素坐标（点击画布可选中）') +
      '</div>' +
      '<textarea class="collab-textarea" id="cbCommentBody" placeholder="写下修改建议或审阅反馈..."></textarea>' +
      '<div class="collab-row"><button type="button" class="btn sm pri" id="cbPostComment">发送留言</button>' +
      '<button type="button" class="btn sm" id="cbClearPin">清除坐标</button></div></div>';

    html += '</div></div></div>';
    return html;
  }

  function renderQueueAndConflictsHTML(){
    let html = '<div class="collab-box"><h3>待发送提交队列 (' + state.outbox.length + ')</h3>';
    if(!state.outbox.length){
      html += '<div style="font-size:12px;color:var(--txt3)">当前没有待发送的离线提交。</div>';
    }else{
      html += '<div class="collab-row"><button type="button" class="btn sm pri" id="cbFlushNow">立即重试发送</button></div>';
      for(const item of state.outbox){
        html += '<div class="collab-list-item">' +
          '<div><b>' + hEsc(item.title) + '</b> <span class="collab-pill ' + (item.status === 'halted' ? 'err' : 'warn') + '">' + hEsc(item.status) + '</span>' +
          (item.lastError ? '<div style="font-size:11px;color:#ff9e9e">' + hEsc(item.lastError.code + ': ' + item.lastError.message) + '</div>' : '') +
          '</div>' +
          '<div class="collab-row"><button type="button" class="btn sm" data-backup-op="' + hEsc(item.opId) + '">导出本地备份</button></div></div>';
      }
    }
    html += '</div>';

    html += '<div class="collab-box"><h3>并发冲突稿 (' + state.conflicts.length + ')</h3>';
    if(!state.conflicts.length){
      html += '<div style="font-size:12px;color:var(--txt3)">没有待处理的版本冲突。</div>';
    }else{
      for(const cf of state.conflicts){
        html += '<div class="collab-list-item">' +
          '<div><b>' + hEsc(cf.title) + '</b> <span class="collab-pill err">HEAD 冲突</span>' +
          '<div style="font-size:11px;color:var(--txt3)">你的基线：<code>' + hEsc((cf.baseRevisionId || '无').slice(0, 8)) + '</code> · 团队最新：<code>' + hEsc((cf.currentHeadRevisionId || '').slice(0, 8)) + '</code></div></div>' +
          '<div class="collab-row">' +
          '<button type="button" class="btn sm pri" data-cf-rebase="' + hEsc(cf.opId) + '">以最新基线重提</button>' +
          '<button type="button" class="btn sm" data-cf-branch="' + hEsc(cf.opId) + '">存为服务端冲突分支</button>' +
          '<button type="button" class="btn sm" data-cf-newcard="' + hEsc(cf.opId) + '">另存为新卡片</button>' +
          '<button type="button" class="btn sm" data-backup-op="' + hEsc(cf.opId) + '">导出备份</button>' +
          '</div></div>';
      }
    }
    html += '</div>';
    return html;
  }

  function renderMembersHTML(activeWs){
    const members = state.projection?.members || [];
    const isOwner = activeWs.role === 'owner';
    let html = '<div class="collab-box"><h3>团队成员 (' + members.length + ')</h3>';
    for(const m of members){
      html += '<div class="collab-list-item">' +
        '<div><b>' + hEsc(m.displayName) + '</b> <span style="color:var(--txt3)">' + hEsc(m.email || '') + '</span> ' +
        '<span class="collab-pill">' + hEsc(ROLE_LABEL[m.role] || m.role) + '</span></div>';
      if(isOwner){
        html += '<div class="collab-row">' +
          '<select class="collab-select" data-member-role="' + hEsc(m.userId) + '">' +
          ['owner', 'reviewer', 'editor', 'viewer'].map(r => '<option value="' + r + '"' + (m.role === r ? ' selected' : '') + '>' + ROLE_LABEL[r] + '</option>').join('') +
          '</select>' +
          '<button type="button" class="btn sm" data-member-rm="' + hEsc(m.userId) + '">移除</button></div>';
      }
      html += '</div>';
    }
    html += '</div>';

    if(isOwner){
      html += '<div class="collab-box"><h3>邀请新成员</h3>' +
        '<div class="collab-row">' +
        '<input class="collab-input" id="cbInvEmail" placeholder="成员登录邮箱">' +
        '<select class="collab-select" id="cbInvRole"><option value="editor">编辑者</option><option value="reviewer">审阅者</option><option value="viewer">浏览者</option><option value="owner">负责人</option></select>' +
        '<button type="button" class="btn sm pri" id="cbSendInv">生成邀请 ID</button>' +
        '</div>' +
        (state.lastCreatedInvite ? '<div class="collab-code">邀请 ID（发给对方在「接受邀请」中输入）：' + hEsc(state.lastCreatedInvite.id) + '</div>' : '') +
        '</div>';
    }
    return html;
  }

  function renderAgentsHTML(activeWs){
    let html = '<div class="collab-box"><h3>创建 PC Agent 只读交付授权</h3>' +
      '<div style="font-size:11px;color:var(--txt3)">令牌仅在创建时显示一次，默认有效期 30 天，仅可检索与暂存当前工作区中已发布的工程产物（PNG 与 .mcmeta），绝不暴露可编辑源稿与私人评论。</div>' +
      '<div class="collab-row">' +
      '<input class="collab-input" id="cbAgentLabel" placeholder="备注（如 主力开发机 MCP）" value="PC MCP Agent">' +
      '<button type="button" class="btn sm pri" id="cbCreateGrant">生成 Agent 令牌</button>' +
      '</div>';
    if(state.lastCreatedToken){
      html += '<div class="collab-code">令牌（仅显示这一次，请立即配置）：' + hEsc(state.lastCreatedToken) +
        '\n配置命令：python tools/clastar_collab_client.py configure --instance-id ' + hEsc(state.session.instanceId) +
        ' --base-url ' + hEsc(location.origin) + ' --token ' + hEsc(state.lastCreatedToken) + '</div>' +
        '<div class="collab-row"><button type="button" class="btn sm pri" id="cbCopyToken">复制令牌</button></div>';
    }
    html += '</div>';

    html += '<div class="collab-box"><h3>我的 Agent 授权列表</h3>';
    if(!state.grants.length){
      html += '<div style="font-size:12px;color:var(--txt3)">暂无授权记录。</div>';
    }else{
      for(const g of state.grants){
        html += '<div class="collab-list-item">' +
          '<div><b>' + hEsc(g.label) + '</b> <span class="collab-pill ' + (g.revokedAt ? 'err' : 'ok') + '">' + (g.revokedAt ? '已撤销' : '有效') + '</span>' +
          '<div style="font-size:11px;color:var(--txt3)">范围：' + hEsc(g.scopeType) + ' · 到期：' + hEsc(g.expiresAt.slice(0, 10)) + '</div></div>' +
          (!g.revokedAt ? '<button type="button" class="btn sm" data-revoke-grant="' + hEsc(g.id) + '">立即撤销</button>' : '') +
          '</div>';
      }
    }
    html += '</div>';
    return html;
  }

  /* ── 事件绑定与画布绘制 ────────────────────────────────────────── */
  function bindTopActions(pane){
    const hostInfo = state.desktopInfo?.host;
    if(hostInfo?.running){
      const urls = hostInfo.joinUrls || [];
      const curIdx = Math.min(state.selectedLanIdx || 0, Math.max(0, urls.length - 1));
      const joinUrl = urls[curIdx] || (hostInfo.localBaseUrl + '/#collab-join?code=' + hostInfo.roomCode);
      const qrCanvas = pane.querySelector('#cbHostQr');
      if(qrCanvas && typeof root.PWCollabP2P !== 'undefined'){
        try{ root.PWCollabP2P.renderToCanvas(qrCanvas, joinUrl, 136); }catch(_){}
      }
      const lanSel = pane.querySelector('#cbLanSel');
      if(lanSel) lanSel.onchange = () => { state.selectedLanIdx = Number(lanSel.value) || 0; renderOpenCollabTabs(); };
      const cpUrl = pane.querySelector('#cbCopyJoinUrl');
      if(cpUrl) cpUrl.onclick = () => copyText(joinUrl, '已复制房间邀请链接（含口令）');
      const rotBtn = pane.querySelector('#cbRotateCode');
      if(rotBtn) rotBtn.onclick = async () => {
        try{
          await api.rotateHostCode();
          notify('已生成新的 6 位房间口令');
          await refreshSessionAndData();
        }catch(e){ notify('刷新口令失败：' + (e.message || e)); }
      };
      const swP2P = pane.querySelector('#cbSwitchP2P');
      if(swP2P) swP2P.onclick = () => { state.p2pView = true; renderOpenCollabTabs(); };
      const stopBtn = pane.querySelector('#cbStopHost');
      if(stopBtn) stopBtn.onclick = async () => {
        try{
          await api.stopDesktopHost();
          await sync.handleLogout();
          state.session = null;
          state.workspaces = [];
          state.projection = null;
          notify('本机协作房间已关闭');
          await refreshSessionAndData();
        }catch(e){ notify('关闭房间失败：' + (e.message || e)); }
      };
    }

    const newWs = pane.querySelector('#cbNewWs');
    if(newWs) newWs.onclick = () => {
      const name = prompt('输入新的团队工作区名称：', '我的模组美术协作');
      if(!name || !name.trim()) return;
      api.createWorkspace(name.trim()).then(async res => {
        notify('已创建团队工作区：' + res.workspace.name);
        state.activeWorkspaceId = res.workspace.id;
        await refreshSessionAndData();
      }).catch(e => notify('创建失败：' + (e.message || e)));
    };
    const accInv = pane.querySelector('#cbAcceptInv');
    if(accInv) accInv.onclick = () => {
      const invId = prompt('粘贴团队负责人发给你的邀请 ID：');
      if(!invId || !invId.trim()) return;
      api.acceptInvitation(invId.trim()).then(async res => {
        notify('已加入团队工作区');
        state.activeWorkspaceId = res.membership.workspaceId;
        await refreshSessionAndData();
      }).catch(e => notify('接受邀请失败：' + (e.message || e)));
    };
    const copyLocal = pane.querySelector('#cbCopyLocal');
    if(copyLocal) copyLocal.onclick = () => openMigrateLocalCardDialog();
    const appDev = pane.querySelector('#cbApproveDevice');
    if(appDev) appDev.onclick = () => {
      const code = prompt('输入桌面端或命令行显示的设备授权码（如 ABCD-EFGH）：');
      if(!code || !code.trim()) return;
      api.approveDeviceAuth(code.trim().toUpperCase(), state.activeWorkspaceId || null)
        .then(res => notify('已批准设备授权：' + res.clientName))
        .catch(e => notify('设备授权失败：' + (e.message || e)));
    };
    const impRec = pane.querySelector('#cbImportReceipt');
    if(impRec) impRec.onclick = () => importStagedReceiptToModWorkspace();
    const syncNow = pane.querySelector('#cbSyncNow');
    if(syncNow) syncNow.onclick = async () => {
      await sync.flushOutbox().catch(() => {});
      if(state.activeWorkspaceId) await sync.syncWorkspace(state.activeWorkspaceId).catch(() => {});
      await refreshLocalQueueState();
      renderSidebar();
      renderOpenCollabTabs();
      notify('同步完成');
    };
    const logout = pane.querySelector('#cbLogout');
    if(logout) logout.onclick = async () => {
      await api.logout().catch(() => {});
      await sync.handleLogout();
      state.session = null;
      state.workspaces = [];
      state.projection = null;
      state.selectedCardId = null;
      state.revisionDetail = null;
      closeSharedPreviewTabs();
      renderSidebar();
      renderOpenCollabTabs();
      notify('已退出登录并清理远端缓存');
    };
  }

  function closeSharedPreviewTabs(){
    const sh = shellState();
    if(!sh || typeof root.closeTab !== 'function') return;
    const toClose = sh.tabs.filter(t => t.kind === 'collab-share' || t.payload?._collabPreview).map(t => t.id);
    toClose.forEach(id => root.closeTab(id));
  }

  function bindSubViewEvents(pane, activeWs){
    pane.querySelectorAll('[data-cb-tab]').forEach(btn => {
      btn.onclick = async () => {
        state.subTab = btn.dataset.cbTab;
        state.selectedCardId = null;
        state.revisionDetail = null;
        if(state.subTab === 'agents'){
          const res = await api.listAgentGrants().catch(() => ({ grants: [] }));
          state.grants = res.grants || [];
        }
        await refreshLocalQueueState();
        renderOpenCollabTabs();
      };
    });

    pane.querySelectorAll('[data-copy-ref]').forEach(btn => {
      btn.onclick = (e) => { e.stopPropagation(); copyText(btn.dataset.copyRef, '已复制固定资产引用'); };
    });

    pane.querySelectorAll('[data-open-card]').forEach(el => {
      el.onclick = () => openCloudCardDetail(activeWs.id, el.dataset.openCard);
    });

    // 详情页绑定
    const back = pane.querySelector('#cbBackCards');
    if(back) back.onclick = () => { state.selectedCardId = null; state.revisionDetail = null; renderOpenCollabTabs(); };

    const revPick = pane.querySelector('#cbRevPick');
    if(revPick) revPick.onchange = () => openCloudRevision(activeWs.id, state.selectedCardId, revPick.value);

    const toggleCmp = pane.querySelector('#cbToggleCompare');
    if(toggleCmp) toggleCmp.onclick = () => {
      state.compareMode = !state.compareMode;
      renderOpenCollabTabs();
    };
    const playBtn = pane.querySelector('#cbPlayAnim');
    if(playBtn) playBtn.onclick = () => {
      state.previewPlaying = !state.previewPlaying;
      renderOpenCollabTabs();
    };
    const zoomSel = pane.querySelector('#cbZoomSel');
    if(zoomSel) zoomSel.onchange = () => {
      state.previewZoom = Number(zoomSel.value) || 256;
      renderOpenCollabTabs();
    };
    const assigneeSel = pane.querySelector('#cbAssignee');
    if(assigneeSel) assigneeSel.onchange = async () => {
      const rev = state.revisionDetail.revision;
      try{
        await api.assignReviewer(activeWs.id, rev.cardId, rev.id, assigneeSel.value || null);
        notify('已更新审阅指派人');
        await openCloudRevision(activeWs.id, rev.cardId, rev.id);
      }catch(e){ notify('指派失败：' + (e.message || e)); }
    };
    pane.querySelectorAll('[data-branch-resolve]').forEach(btn => {
      btn.onclick = async () => {
        const rev = state.revisionDetail.revision;
        try{
          await api.updateConflictBranchStatus(activeWs.id, rev.cardId, btn.dataset.branchResolve, 'resolved');
          notify('冲突分支已标记解决');
          await openCloudRevision(activeWs.id, rev.cardId, rev.id);
        }catch(e){ notify('操作失败：' + (e.message || e)); }
      };
    });

    const openEd = pane.querySelector('#cbOpenInEditor');
    if(openEd) openEd.onclick = () => openRevisionInLocalEditor(activeWs.id, state.revisionDetail.revision);

    const copyRef = pane.querySelector('#cbCopyAssetRef');
    if(copyRef) copyRef.onclick = () => copyText(state.revisionDetail.revision.assetRef, '已复制固定资产引用');
    const copyPrompt = pane.querySelector('#cbCopyAgentPrompt');
    if(copyPrompt) copyPrompt.onclick = () => copyText(buildAgentPrompt(state.revisionDetail.revision.assetRef), '已复制 Agent 指令');

    const doReview = async (decision) => {
      const rev = state.revisionDetail.revision;
      const note = pane.querySelector('#cbReviewNote')?.value || '';
      try{
        await api.submitReview(activeWs.id, rev.cardId, rev.id, { decision, expectedStatus: rev.reviewStatus, note });
        notify(decision === 'approve' ? '已批准该版本' : '已标记为需修改');
        await sync.syncWorkspace(activeWs.id).catch(() => {});
        await openCloudRevision(activeWs.id, rev.cardId, rev.id);
      }catch(e){ notify('审阅操作失败：' + (e.message || e)); }
    };
    const appBtn = pane.querySelector('#cbApprove');
    if(appBtn) appBtn.onclick = () => doReview('approve');
    const reqBtn = pane.querySelector('#cbReqChanges');
    if(reqBtn) reqBtn.onclick = () => doReview('changes_requested');

    const pubBtn = pane.querySelector('#cbPublish');
    if(pubBtn) pubBtn.onclick = async () => {
      const rev = state.revisionDetail.revision;
      const card = (state.projection?.cards || []).find(c => c.id === rev.cardId);
      try{
        await api.publishRelease(activeWs.id, rev.cardId, { revisionId: rev.id, expectedReleasedRevisionId: card?.releasedRevisionId || null });
        notify('已发布给工程与 Agent 使用');
        await sync.syncWorkspace(activeWs.id).catch(() => {});
        await openCloudRevision(activeWs.id, rev.cardId, rev.id);
      }catch(e){ notify('发布失败：' + (e.message || e)); }
    };

    const wBtn = pane.querySelector('#cbWithdraw');
    if(wBtn) wBtn.onclick = async () => {
      const rev = state.revisionDetail.revision;
      try{
        await api.withdrawRelease(activeWs.id, rev.cardId, rev.id);
        notify('已撤回该发布版本');
        await sync.syncWorkspace(activeWs.id).catch(() => {});
        await openCloudRevision(activeWs.id, rev.cardId, rev.id);
      }catch(e){ notify('撤回失败：' + (e.message || e)); }
    };

    const shareBtn = pane.querySelector('#cbCreateShare');
    if(shareBtn) shareBtn.onclick = async () => {
      const rev = state.revisionDetail.revision;
      const email = pane.querySelector('#cbShareEmail').value.trim();
      const allowComments = !!pane.querySelector('#cbShareComments').checked;
      const allowSourceDownload = !!pane.querySelector('#cbShareSource').checked;
      try{
        const res = await api.createShare(activeWs.id, rev.cardId, { revisionId: rev.id, email, allowComments, allowSourceDownload });
        state.lastCreatedShare = res.share;
        notify('已创建单卡分享');
        renderOpenCollabTabs();
      }catch(e){ notify('创建分享失败：' + (e.message || e)); }
    };
    const copyShareUrl = pane.querySelector('#cbCopyShareUrl');
    if(copyShareUrl && state.lastCreatedShare){
      copyShareUrl.onclick = () => copyText(location.origin + location.pathname + '#collab-share/' + state.lastCreatedShare.id, '已复制单卡分享链接');
    }

    const postCm = pane.querySelector('#cbPostComment');
    if(postCm) postCm.onclick = async () => {
      const rev = state.revisionDetail.revision;
      const body = pane.querySelector('#cbCommentBody').value.trim();
      if(!body){ notify('留言不能为空'); return; }
      try{
        await api.createComment(activeWs.id, rev.cardId, rev.id, {
          body,
          frameIndex: rev.manifest.animation ? state.pinFrame : null,
          x: state.pinX,
          y: state.pinY
        });
        state.pinX = null; state.pinY = null;
        await openCloudRevision(activeWs.id, rev.cardId, rev.id);
      }catch(e){ notify('发送留言失败：' + (e.message || e)); }
    };
    const clrPin = pane.querySelector('#cbClearPin');
    if(clrPin) clrPin.onclick = () => { state.pinX = null; state.pinY = null; renderOpenCollabTabs(); };

    // 成员管理
    const sendInv = pane.querySelector('#cbSendInv');
    if(sendInv) sendInv.onclick = async () => {
      try{
        const email = pane.querySelector('#cbInvEmail').value.trim();
        const role = pane.querySelector('#cbInvRole').value;
        const res = await api.createInvitation(activeWs.id, { email, role });
        state.lastCreatedInvite = res.invitation;
        notify('已生成邀请 ID');
        renderOpenCollabTabs();
      }catch(e){ notify('邀请失败：' + (e.message || e)); }
    };
    pane.querySelectorAll('[data-member-role]').forEach(sel => {
      sel.onchange = async () => {
        try{
          await api.updateMember(activeWs.id, sel.dataset.memberRole, { role: sel.value });
          await sync.syncWorkspace(activeWs.id);
          notify('成员角色已更新');
        }catch(e){ notify('更新角色失败：' + (e.message || e)); }
      };
    });
    pane.querySelectorAll('[data-member-rm]').forEach(btn => {
      btn.onclick = async () => {
        try{
          await api.removeMember(activeWs.id, btn.dataset.memberRm);
          await sync.syncWorkspace(activeWs.id);
          notify('已移除成员');
        }catch(e){ notify('移除失败：' + (e.message || e)); }
      };
    });

    // Agent 授权
    const crGrant = pane.querySelector('#cbCreateGrant');
    if(crGrant) crGrant.onclick = async () => {
      try{
        const label = pane.querySelector('#cbAgentLabel').value.trim() || 'PC MCP Agent';
        const res = await api.createAgentGrant({ scopeType: 'workspace', workspaceId: activeWs.id, label });
        state.lastCreatedToken = res.token;
        const list = await api.listAgentGrants();
        state.grants = list.grants || [];
        notify('已生成 Agent 令牌（仅展示一次）');
        renderOpenCollabTabs();
      }catch(e){ notify('创建 Agent 授权失败：' + (e.message || e)); }
    };
    const copyTok = pane.querySelector('#cbCopyToken');
    if(copyTok && state.lastCreatedToken) copyTok.onclick = () => copyText(state.lastCreatedToken, '已复制 Agent 令牌');
    pane.querySelectorAll('[data-revoke-grant]').forEach(btn => {
      btn.onclick = async () => {
        try{
          await api.revokeAgentGrant(btn.dataset.revokeGrant);
          const list = await api.listAgentGrants();
          state.grants = list.grants || [];
          notify('已撤销 Agent 授权');
          renderOpenCollabTabs();
        }catch(e){ notify('撤销失败：' + (e.message || e)); }
      };
    });

    // 队列与冲突
    const flushNow = pane.querySelector('#cbFlushNow');
    if(flushNow) flushNow.onclick = async () => {
      for(const it of state.outbox){ it.nextRetryAt = 0; if(it.status === 'halted') it.status = 'queued'; await store.updateOutbox(it); }
      await sync.flushOutbox();
      await refreshLocalQueueState();
      renderOpenCollabTabs();
    };
    pane.querySelectorAll('[data-backup-op]').forEach(btn => {
      btn.onclick = async () => {
        try{
          const data = await sync.exportSnapshotBackup(btn.dataset.backupOp);
          const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = (data.manifest.title || 'collab-backup') + '.pwbackup.json';
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          notify('已导出本地备份');
        }catch(e){ notify('导出失败：' + (e.message || e)); }
      };
    });
    pane.querySelectorAll('[data-cf-newcard]').forEach(btn => {
      btn.onclick = async () => {
        const cf = state.conflicts.find(c => c.opId === btn.dataset.cfNewcard);
        if(!cf) return;
        await sync.resolveConflictAsNewCard(cf);
        await refreshLocalQueueState();
        renderOpenCollabTabs();
        notify('已将冲突稿另存为新卡片并加入提交队列');
      };
    });
    pane.querySelectorAll('[data-cf-branch]').forEach(btn => {
      btn.onclick = async () => {
        const cf = state.conflicts.find(c => c.opId === btn.dataset.cfBranch);
        if(!cf) return;
        try{
          await sync.pushConflictBranchToServer(cf);
          await refreshLocalQueueState();
          renderOpenCollabTabs();
          notify('已保留为服务端冲突分支，团队成员可在卡片详情查看');
        }catch(e){ notify('上传冲突分支失败：' + (e.message || e)); }
      };
    });
    pane.querySelectorAll('[data-cf-rebase]').forEach(btn => {
      btn.onclick = async () => {
        const cf = state.conflicts.find(c => c.opId === btn.dataset.cfRebase);
        if(!cf) return;
        await sync.resolveConflictWithNewBase(cf, cf.currentHeadRevisionId);
        await refreshLocalQueueState();
        renderOpenCollabTabs();
        notify('已以团队最新基线重新加入提交队列');
      };
    });

    // 绘制版本画布（当前版本与可选上一版本对照）
    if(state.selectedCardId && state.revisionDetail){
      drawRevisionPreview(pane, activeWs.id, state.revisionDetail.revision);
    }
  }

  async function drawRevisionPreview(pane, wsId, rev){
    if(previewAnimTimer){ clearInterval(previewAnimTimer); previewAnimTimer = null; }
    const curCv = pane.querySelector('#cbCurCanvas');
    if(!curCv) return;
    const renderPngToCanvas = async (canvas, revisionObj) => {
      try{
        const { bytes } = await api.downloadArtifact(wsId, revisionObj.cardId, revisionObj.id, 'texture');
        const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
        const img = new Image();
        img.onload = () => {
          const fw = revisionObj.manifest.animation ? revisionObj.manifest.animation.frameWidth : revisionObj.manifest.size.width;
          const fh = revisionObj.manifest.animation ? revisionObj.manifest.animation.frameHeight : revisionObj.manifest.size.height;
          const totalFrames = revisionObj.manifest.animation ? revisionObj.manifest.animation.frameCount : 1;
          const ctx = canvas.getContext('2d');
          const paint = (frameIdx) => {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.imageSmoothingEnabled = false;
            ctx.drawImage(img, 0, frameIdx * fh, fw, fh, 0, 0, canvas.width, canvas.height);
            if(canvas === curCv && state.pinX != null && state.pinY != null){
              const sx = canvas.width / fw;
              const sy = canvas.height / fh;
              ctx.strokeStyle = '#ff3b30';
              ctx.lineWidth = 2;
              ctx.strokeRect(state.pinX * sx, state.pinY * sy, sx, sy);
            }
          };
          paint(state.pinFrame || 0);
          const slider = pane.querySelector('#cbFrameSlider');
          if(slider && canvas === curCv){
            slider.oninput = () => {
              state.pinFrame = Number(slider.value) || 0;
              const num = pane.querySelector('#cbFrameNum');
              if(num) num.textContent = String(state.pinFrame);
              paint(state.pinFrame);
            };
          }
          if(canvas === curCv && state.previewPlaying && totalFrames > 1){
            previewAnimTimer = setInterval(() => {
              state.pinFrame = ((state.pinFrame || 0) + 1) % totalFrames;
              if(slider) slider.value = String(state.pinFrame);
              const num = pane.querySelector('#cbFrameNum');
              if(num) num.textContent = String(state.pinFrame);
              paint(state.pinFrame);
            }, 150);
          }
          if(canvas === curCv){
            canvas.onclick = (e) => {
              const r = canvas.getBoundingClientRect();
              state.pinX = Math.max(0, Math.min(fw - 1, Math.floor((e.clientX - r.left) / r.width * fw)));
              state.pinY = Math.max(0, Math.min(fh - 1, Math.floor((e.clientY - r.top) / r.height * fh)));
              const info = pane.querySelector('#cbPinInfo');
              if(info) info.textContent = '已选像素定位：帧 #' + state.pinFrame + ' (' + state.pinX + ', ' + state.pinY + ')';
              paint(state.pinFrame);
            };
          }
          URL.revokeObjectURL(url);
        };
        img.src = url;
      }catch(_){}
    };
    await renderPngToCanvas(curCv, rev);
    if(state.compareMode && rev.parentRevisionId){
      const prevCv = pane.querySelector('#cbPrevCanvas');
      if(prevCv){
        const parentRes = await api.getRevision(wsId, rev.cardId, rev.parentRevisionId).catch(() => null);
        if(parentRes?.revision) await renderPngToCanvas(prevCv, parentRes.revision);
      }
    }
  }

  async function openCloudCardDetail(wsId, cardId){
    try{
      const list = await api.listRevisions(wsId, cardId);
      state.revisionsList = list.revisions || [];
      state.selectedCardId = cardId;
      state.pinFrame = 0; state.pinX = null; state.pinY = null;
      if(!state.revisionsList.length){
        notify('该卡片暂无已提交版本');
        return;
      }
      await openCloudRevision(wsId, cardId, state.revisionsList[0].id);
    }catch(e){ notify('读取卡片失败：' + (e.message || e)); }
  }

  async function openCloudRevision(wsId, cardId, revId){
    try{
      state.selectedCardId = cardId;
      state.selectedRevisionId = revId;
      const [detail, branchesRes] = await Promise.all([
        api.getRevision(wsId, cardId, revId),
        api.listConflictBranches(wsId, cardId).catch(() => ({ conflictBranches: [] }))
      ]);
      state.revisionDetail = detail;
      state.conflictBranches = branchesRes.conflictBranches || [];
      renderOpenCollabTabs();
    }catch(e){ notify('读取版本失败：' + (e.message || e)); }
  }

  /* ── P1：从暂存收据（receipt.json）核验并导入到模组工作区预检 ────── */
  async function importStagedReceiptToModWorkspace(){
    const modWs = shellModWorkspace();
    if(!modWs || typeof modWs.importStagedAsset !== 'function'){
      notify('当前环境未加载模组工作区模块');
      return;
    }
    try{
      if(state.desktopInfo?.desktop){
        const receiptPath = prompt('粘贴暂存区 receipt.json 的绝对路径：');
        if(!receiptPath || !receiptPath.trim()) return;
        const verified = await api.verifyDesktopReceipt(receiptPath.trim());
        const rec = verified.receipt || {};
        const res = await modWs.importStagedAsset({
          pngDataUrl: 'data:image/png;base64,' + verified.pngBase64,
          mcmetaText: verified.mcmetaText || null,
          resourceLocation: rec.resourceLocation || null,
          title: rec.title || ''
        });
        notify('已核验 SHA-256 并导入模组草稿：' + res.path + '（尚未写入磁盘）');
        return;
      }
      // 浏览器端：选择暂存目录中的 receipt.json、texture.png 与可选 texture.png.mcmeta
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.multiple = true;
      inp.accept = '.json,.png,.mcmeta';
      inp.onchange = async () => {
        try{
          const files = [...(inp.files || [])];
          const recFile = files.find(f => f.name === 'receipt.json');
          const pngFile = files.find(f => f.name.endsWith('.png'));
          const metaFile = files.find(f => f.name.endsWith('.mcmeta'));
          if(!recFile || !pngFile) throw new Error('请同时选中暂存目录中的 receipt.json 与 texture.png');
          const receipt = JSON.parse(await recFile.text());
          const pngBytes = new Uint8Array(await pngFile.arrayBuffer());
          const gotPngSha = await root.PWCollabSync.sha256Hex(pngBytes);
          const wantPngSha = receipt.files?.texture?.sha256;
          if(wantPngSha && gotPngSha !== wantPngSha) throw new Error('texture.png SHA-256 与收据不一致，已阻止导入');
          let mcmetaText = null;
          if(receipt.files?.animationMeta){
            if(!metaFile) throw new Error('收据包含动画元数据，请同时选中 texture.png.mcmeta');
            const metaBytes = new Uint8Array(await metaFile.arrayBuffer());
            const gotMetaSha = await root.PWCollabSync.sha256Hex(metaBytes);
            if(gotMetaSha !== receipt.files.animationMeta.sha256) throw new Error('.mcmeta SHA-256 与收据不一致，已阻止导入');
            mcmetaText = new TextDecoder().decode(metaBytes);
          }
          const res = await modWs.importStagedAsset({
            pngDataUrl: root.PWCollabSync.bytesToDataUrl(pngBytes, 'image/png'),
            mcmetaText,
            resourceLocation: receipt.resourceLocation || null,
            title: receipt.title || ''
          });
          notify('已核验 SHA-256 并导入模组草稿：' + res.path + '（尚未写入磁盘）');
        }catch(err){ notify('导入暂存收据失败：' + (err.message || err)); }
      };
      inp.click();
    }catch(e){ notify('导入暂存收据失败：' + (e.message || e)); }
  }

  /* ── 在临时编辑器标签打开共享版本源稿 ──────────────────────────── */
  async function openRevisionInLocalEditor(wsId, rev){
    try{
      const [srcRes, pngRes] = await Promise.all([
        api.downloadArtifact(wsId, rev.cardId, rev.id, 'source'),
        api.downloadArtifact(wsId, rev.cardId, rev.id, 'texture')
      ]);
      const sourceObj = JSON.parse(new TextDecoder().decode(srcRes.bytes));
      const fullDataUrl = root.PWCollabSync.bytesToDataUrl(pngRes.bytes, 'image/png');
      const bindingId = 'bind-' + rev.cardId;
      const cardRow = (state.projection?.cards || []).find(c => c.id === rev.cardId);
      await store.putBinding(state.session.instanceId, state.session.user.id, {
        bindingId,
        localCardId: 'collab-temp-' + rev.cardId,
        workspaceId: wsId,
        cardId: rev.cardId,
        baseRevisionId: rev.id,
        currentHeadRevisionId: cardRow?.headRevisionId || rev.id
      });
      const tempCard = {
        id: 'collab-temp-' + rev.cardId,
        name: rev.manifest.title,
        full: fullDataUrl,
        animDoc: sourceObj.animDoc,
        texSize: sourceObj.texSize,
        mcmeta: sourceObj.mcmeta || undefined,
        anim: sourceObj.texSize.frames > 1,
        resourceLocation: rev.manifest.resourceLocation || null,
        _temp: true,
        _collabPreview: true,
        _collabBinding: {
          bindingId,
          workspaceId: wsId,
          cardId: rev.cardId,
          baseRevisionId: rev.id
        }
      };
      const kind = tempCard.anim ? 'anim' : (tempCard.texSize.w !== 16 || tempCard.texSize.h !== 16 ? 'ctex' : 'tex');
      root.newTab(kind, rev.manifest.title + ' [协作]', tempCard);
      notify('已在临时标签打开源稿；编辑后可点「提交审阅」');
    }catch(e){ notify('打开源稿失败：' + (e.message || e)); }
  }

  /* ── 从打开的纹理编辑器直接提交审阅 ────────────────────────────── */
  async function submitFromEditorTab(t){
    if(!state.available){ notify('协作服务未连接'); return; }
    if(!state.session?.authenticated){ openCollabTab(); notify('请先登录团队工作区'); return; }
    const binding = t.payload?._collabBinding || (t.payload?.id ? await store.findBindingByLocalCard(state.session.instanceId, state.session.user.id, t.payload.id) : null);
    const wsId = binding?.workspaceId || state.activeWorkspaceId;
    if(!wsId){ notify('请先选择或创建一个团队工作区'); openCollabTab(); return; }
    const defaultRl = t.payload?.resourceLocation || '';
    const rlInput = prompt('Minecraft 资源位置（格式 namespace:path，留空表示通用图件）：', defaultRl);
    if(rlInput === null) return;
    const note = prompt('提交说明（可选）：', '') || '';
    try{
      const bundle = await root.PWCollabSync.captureFromTextureEditor(t._frame.contentWindow, t, t.payload, {
        title: t.payload?.name || t.title,
        resourceLocation: rlInput.trim() || null,
        note,
        allowCommitFloat: true
      });
      const queued = await sync.queueRevisionSubmission({
        workspaceId: wsId,
        cardId: binding?.cardId || null,
        localCardId: t.payload?.id || null,
        bindingId: binding?.bindingId || null,
        baseRevisionId: binding?.baseRevisionId || null,
        bundle
      });
      notify(navigator.onLine ? '已加入提交队列并开始上传审阅' : '当前离线：已固化快照至本机队列，联网后自动发送');
      await refreshLocalQueueState();
      renderSidebar();
      renderOpenCollabTabs();
      return queued;
    }catch(e){
      notify('提交审阅失败：' + (e.message || e));
    }
  }

  /* ── 从本机创作工作区迁移单张卡片到团队工作区 ──────────────────── */
  async function openMigrateLocalCardDialog(){
    if(!state.activeWorkspaceId || !state.session?.authenticated) return;
    const localCards = [];
    const wsList = shellWorkspaces();
    if(Array.isArray(wsList)){
      for(const w of wsList){
        if(w.assetLibrary) continue;
        for(const cat of (w.cats || [])){
          for(const c of (cat.cards || [])){
            if(c && !c.block && !c.armor && !c.composite && !c.create && c.type !== 'folder' && c.animDoc && c.full){
              localCards.push({ wsName: w.name, card: c });
            }
          }
        }
      }
    }
    if(!localCards.length){
      notify('本机工作区暂无含可编辑源稿（animDoc）的纹理卡片；请先在编辑器打开并保存一张纹理。');
      return;
    }
    const listText = localCards.map((x, i) => `${i + 1}. ${x.card.name} (${x.wsName})`).join('\n');
    const pick = prompt('输入要复制到团队工作区的本机卡片序号：\n' + listText, '1');
    if(!pick) return;
    const idx = Number(pick) - 1;
    const chosen = localCards[idx];
    if(!chosen){ notify('无效序号'); return; }
    const rl = prompt('资源位置（namespace:path，可留空）：', '') || '';
    try{
      const c = chosen.card;
      const bundle = await root.PWCollabSync.buildSubmissionBundle({
        title: c.name,
        resourceLocation: rl.trim() || null,
        animDoc: c.animDoc,
        fullDataUrl: c.full,
        pngWidth: c.texSize?.w || c.animDoc.w,
        pngHeight: (c.texSize?.h || c.animDoc.h) * (c.texSize?.frames || c.animDoc.frames || 1),
        mcmeta: c.mcmeta || null
      });
      const bindingId = 'local-' + c.id;
      await store.putBinding(state.session.instanceId, state.session.user.id, {
        bindingId,
        localCardId: c.id,
        workspaceId: state.activeWorkspaceId,
        cardId: null,
        baseRevisionId: null,
        currentHeadRevisionId: null
      });
      await sync.queueRevisionSubmission({
        workspaceId: state.activeWorkspaceId,
        cardId: null,
        localCardId: c.id,
        bindingId,
        baseRevisionId: null,
        bundle
      });
      notify('已复制「' + c.name + '」到团队工作区并排队提交');
    }catch(e){ notify('复制失败：' + (e.message || e)); }
  }

  /* ── 单卡分享独立访客页面 ──────────────────────────────────────── */
  async function renderShareView(pane, shareId){
    pane.innerHTML = '<div class="collab-shell"><div class="collab-box"><h3>正在加载单卡分享...</h3></div></div>';
    try{
      const res = await api.getShare(shareId);
      const sh = res.share;
      let html = '<div class="collab-shell"><div class="collab-top">' +
        '<div class="collab-title"><h2>单卡分享：' + hEsc(sh.manifest.title) + '</h2>' +
        '<small>固定版本 <code>' + hEsc(sh.revisionId.slice(0, 8)) + '</code> · 仅展示获准产物与独立分享留言</small></div>' +
        '<div class="collab-actions">' +
        '<button type="button" class="btn sm pri" id="shDlPng">下载 PNG</button>' +
        (sh.manifest.artifacts.animationMeta ? '<button type="button" class="btn sm" id="shDlMeta">下载 .mcmeta</button>' : '') +
        (sh.allowSourceDownload ? '<button type="button" class="btn sm" id="shDlSrc">下载源稿</button>' : '') +
        '</div></div>' +
        '<div class="collab-box"><div class="collab-canvas-box"><canvas id="shCanvas" class="collab-canvas" width="256" height="256"></canvas></div></div>';
      if(sh.allowComments){
        html += '<div class="collab-box"><h3>分享留言 (' + sh.comments.length + ')</h3><div class="collab-comments">';
        for(const cm of sh.comments){
          html += '<div class="collab-comment"><div class="collab-comment-head"><b>' + hEsc(cm.authorName) + '</b><span>' + hEsc(cm.createdAt.slice(0, 19).replace('T', ' ')) + '</span></div><div>' + hEsc(cm.body) + '</div></div>';
        }
        html += '</div><textarea class="collab-textarea" id="shCommentBody" placeholder="在此分享线程留言..."></textarea>' +
          '<div class="collab-row"><button type="button" class="btn sm pri" id="shPostComment">发表留言</button></div></div>';
      }
      html += '</div>';
      pane.innerHTML = html;

      const dl = async (kind, fname) => {
        const { bytes, contentType } = await api.downloadShareArtifact(shareId, kind);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([bytes], { type: contentType || 'application/octet-stream' }));
        a.download = fname;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      };
      pane.querySelector('#shDlPng').onclick = () => dl('texture', (sh.manifest.title || 'texture') + '.png');
      const dlMeta = pane.querySelector('#shDlMeta');
      if(dlMeta) dlMeta.onclick = () => dl('animationMeta', (sh.manifest.title || 'texture') + '.png.mcmeta');
      const dlSrc = pane.querySelector('#shDlSrc');
      if(dlSrc) dlSrc.onclick = () => dl('source', (sh.manifest.title || 'texture') + '.pwtex.json');

      const postBtn = pane.querySelector('#shPostComment');
      if(postBtn) postBtn.onclick = async () => {
        const body = pane.querySelector('#shCommentBody').value.trim();
        if(!body) return;
        await api.createShareComment(shareId, { body });
        renderShareView(pane, shareId);
      };

      // 绘制预览图
      const { bytes } = await api.downloadShareArtifact(shareId, 'texture');
      const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      const img = new Image();
      img.onload = () => {
        const cv = pane.querySelector('#shCanvas');
        if(cv){
          const fw = sh.manifest.animation ? sh.manifest.animation.frameWidth : sh.manifest.size.width;
          const fh = sh.manifest.animation ? sh.manifest.animation.frameHeight : sh.manifest.size.height;
          const ctx = cv.getContext('2d');
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 0, 0, fw, fh, 0, 0, cv.width, cv.height);
        }
        URL.revokeObjectURL(url);
      };
      img.src = url;
    }catch(err){
      pane.innerHTML = '<div class="collab-shell"><div class="collab-box"><h3>无法打开单卡分享</h3>' +
        '<p style="font-size:12px;color:var(--txt2)">' + hEsc(err.message || '请确认你已登录受邀账号，或该分享已被撤销/过期。') + '</p>' +
        '<div class="collab-row"><button type="button" class="btn pri" id="shGoLogin">去登录</button></div></div></div>';
      const btn = pane.querySelector('#shGoLogin');
      if(btn) btn.onclick = () => openCollabTab();
    }
  }

  function checkShareHash(){
    const hash = String(location.hash || '');
    const jm = hash.match(/^#collab-join\?code=([A-Z0-9]{4,12})$/i);
    if(jm){
      state.pendingRoomCode = jm[1].toUpperCase();
      state.p2pView = false;
      openCollabTab();
      renderOpenCollabTabs();
      return;
    }
    const m = hash.match(/^#collab-share\/([0-9a-f-]{36})$/i);
    if(m){ openShareTab(m[1]); return; }
    const dm = hash.match(/^#collab-device\?code=([A-Z0-9-]{4,16})$/i);
    if(dm){
      openCollabTab();
      const code = dm[1].toUpperCase();
      if(state.session?.authenticated && confirm('是否批准设备授权码 ' + code + ' 登录你的协作账号？')){
        api.approveDeviceAuth(code, state.activeWorkspaceId || null)
          .then(res => notify('已批准设备授权：' + res.clientName))
          .catch(e => notify('设备授权失败：' + (e.message || e)));
      }
    }
  }

  function init(){
    if(typeof root.PWCollabStore === 'undefined' || typeof root.PWCollabSync === 'undefined') return;
    store = new root.PWCollabStore.CollabStore();
    api = new root.PWCollabSync.CollabApiClient();
    sync = new root.PWCollabSync.CollabSyncEngine(store, api, {
      onChange: async () => {
        await refreshLocalQueueState();
        renderSidebar();
        renderOpenCollabTabs();
      }
    });
    refreshSessionAndData();
    root.addEventListener('hashchange', checkShareHash);
    setTimeout(checkShareHash, 200);
  }

  root.PWCollab = {
    init,
    mount,
    mountShare,
    openCollabTab,
    openShareTab,
    submitFromEditorTab,
    isAvailable: () => !!state.available,
    isSignedIn: () => !!state.session?.authenticated,
    refresh: refreshSessionAndData
  };
})(typeof window !== 'undefined' ? window : globalThis);

/* ============================================================
   像素工坊多人协作 · 纯前端标准 QR 二维码渲染器 + 免服务器 WebRTC 跨网直连
   - PWCollabQR: 标准 ISO/IEC 18004 Byte 模式 QR (Version 1..6, ECC L)，零外部依赖
   - PWCollabP2P: 基于浏览器 WebRTC DataChannel (含国内 STUN) 的点对点直连房间，
     无需任何公网服务器即可跨网直传纹理源稿、PNG、.mcmeta 与审阅留言
   ============================================================ */
(function(root){
  'use strict';

  /* ── 1. 标准 QR Code (Version 1..6, ECC Level L, Byte Mode) ────── */
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF(){
    let x = 1;
    for(let i = 0; i < 255; i++){
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if(x & 256) x ^= 0x11d;
    }
    for(let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b){
    return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGenerator(degree){
    let poly = [1];
    for(let i = 0; i < degree; i++){
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for(let j = 0; j < poly.length; j++){
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(data, ecCount){
    const gen = rsGenerator(ecCount);
    const rem = new Uint8Array(ecCount);
    for(let i = 0; i < data.length; i++){
      const factor = data[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecCount - 1] = 0;
      for(let j = 0; j < ecCount; j++){
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  // Version 1..6 Level L 参数表: [version, dataCodewords, ecPerBlock, blocks, alignPositions]
  const QR_SPECS = [
    { v: 1, data: 19,  ec: 7,  blocks: 1, align: [] },
    { v: 2, data: 34,  ec: 10, blocks: 1, align: [6, 18] },
    { v: 3, data: 55,  ec: 15, blocks: 1, align: [6, 22] },
    { v: 4, data: 80,  ec: 20, blocks: 1, align: [6, 26] },
    { v: 5, data: 108, ec: 26, blocks: 1, align: [6, 30] },
    { v: 6, data: 136, ec: 18, blocks: 2, align: [6, 34] }
  ];

  function encodeQRMatrix(text){
    const bytes = new TextEncoder().encode(String(text || ''));
    const spec = QR_SPECS.find(s => bytes.length <= s.data - 2);
    if(!spec) throw new Error('QR 内容过长（支持最多 134 字节）');

    const bits = [];
    const pushBits = (val, len) => {
      for(let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for(const b of bytes) pushBits(b, 8);

    const maxBits = spec.data * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    for(let i = 0; i < termLen; i++) bits.push(0);
    while(bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for(let i = 0; i < bits.length; i += 8){
      let b = 0;
      for(let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      dataBytes.push(b);
    }
    const pads = [0xec, 0x11];
    let pi = 0;
    while(dataBytes.length < spec.data){
      dataBytes.push(pads[pi++ & 1]);
    }

    // Split into RS blocks and interleave (for v1..v6 Level L all blocks are equal length)
    const blockSize = spec.data / spec.blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for(let b = 0; b < spec.blocks; b++){
      const slice = Uint8Array.from(dataBytes.slice(b * blockSize, (b + 1) * blockSize));
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ec));
    }
    const codewords = [];
    for(let i = 0; i < blockSize; i++){
      for(let b = 0; b < spec.blocks; b++) codewords.push(dataBlocks[b][i]);
    }
    for(let i = 0; i < spec.ec; i++){
      for(let b = 0; b < spec.blocks; b++) codewords.push(ecBlocks[b][i]);
    }

    const size = spec.v * 4 + 17;
    const mat = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, v) => {
      if(r < 0 || c < 0 || r >= size || c >= size) return;
      mat[r][c] = v ? 1 : 0;
      isFunc[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for(let dr = -1; dr <= 7; dr++){
        for(let dc = -1; dc <= 7; dc++){
          const r = r0 + dr, c = c0 + dc;
          if(r < 0 || c < 0 || r >= size || c >= size) continue;
          const on = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(r, c, on);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for(let i = 8; i < size - 8; i++){
      setFunc(6, i, (i & 1) === 0);
      setFunc(i, 6, (i & 1) === 0);
    }

    for(const r0 of spec.align){
      for(const c0 of spec.align){
        if(isFunc[r0][c0]) continue;
        for(let dr = -2; dr <= 2; dr++){
          for(let dc = -2; dc <= 2; dc++){
            const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(r0 + dr, c0 + dc, on);
          }
        }
      }
    }

    // Reserve format info cells & dark module
    for(let i = 0; i <= 8; i++){
      if(i !== 6){ setFunc(8, i, 0); setFunc(i, 8, 0); }
    }
    for(let i = size - 8; i < size; i++){
      setFunc(8, i, 0);
      setFunc(i, 8, 0);
    }
    setFunc(size - 8, 8, 1);

    // Place data bits (Mask 0: (r + c) % 2 === 0)
    const totalBits = [];
    for(const cw of codewords){
      for(let i = 7; i >= 0; i--) totalBits.push((cw >>> i) & 1);
    }
    let bitIdx = 0;
    let upward = true;
    for(let col = size - 1; col >= 1; col -= 2){
      if(col === 6) col--;
      for(let step = 0; step < size; step++){
        const r = upward ? (size - 1 - step) : step;
        for(let dx = 0; dx < 2; dx++){
          const c = col - dx;
          if(isFunc[r][c]) continue;
          const rawBit = bitIdx < totalBits.length ? totalBits[bitIdx++] : 0;
          const maskBit = ((r + c) & 1) === 0 ? 1 : 0;
          mat[r][c] = rawBit ^ maskBit;
        }
      }
      upward = !upward;
    }

    // Format info for ECC Level L (01) + Mask 0 (000) => 15-bit BCH + XOR 0x5412 = 0x77C4
    const fmt = 0x77c4;
    const fmtBit = i => (fmt >>> i) & 1;
    for(let i = 0; i <= 5; i++) mat[8][i] = fmtBit(14 - i);
    mat[8][7] = fmtBit(8);
    mat[8][8] = fmtBit(7);
    mat[7][8] = fmtBit(6);
    for(let i = 9; i <= 14; i++) mat[14 - i][8] = fmtBit(14 - i);
    for(let i = 0; i <= 7; i++) mat[size - 1 - i][8] = fmtBit(14 - i);
    for(let i = 0; i <= 7; i++) mat[8][size - 8 + i] = fmtBit(7 - i);

    return { size, version: spec.v, matrix: mat };
  }

  function renderToCanvas(canvas, text, pxSize = 180){
    const qr = encodeQRMatrix(text);
    const quiet = 3;
    const cells = qr.size + quiet * 2;
    const scale = Math.max(2, Math.floor(pxSize / cells));
    const realPx = cells * scale;
    canvas.width = realPx;
    canvas.height = realPx;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, realPx, realPx);
    ctx.fillStyle = '#000000';
    for(let r = 0; r < qr.size; r++){
      for(let c = 0; c < qr.size; c++){
        if(qr.matrix[r][c]){
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
      }
    }
    return qr;
  }

  /* ── 2. 免服务器 WebRTC P2P 直连房间 (类似 Blockbench / MC 联机) ── */
  const ICE_SERVERS = [
    { urls: 'stun:stun.qq.com:3478' },
    { urls: 'stun:stun.miwifi.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' }
  ];
  const CHUNK_SIZE = 44 * 1024;

  function encodeSignal(prefix, obj){
    const json = JSON.stringify(obj);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for(let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return prefix + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeSignal(prefix, code){
    const clean = String(code || '').trim();
    if(!clean.startsWith(prefix)) throw new Error('邀请码格式不正确（应以 ' + prefix + ' 开头）');
    const b64 = clean.slice(prefix.length).replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for(let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function waitIceComplete(pc, timeoutMs = 4500){
    return new Promise(resolve => {
      if(pc.iceGatheringState === 'complete'){ resolve(); return; }
      const timer = setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
      const onChange = () => {
        if(pc.iceGatheringState === 'complete'){ cleanup(); resolve(); }
      };
      const cleanup = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
      };
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  class P2PDirectRoom {
    constructor(onUpdate){
      this.onUpdate = typeof onUpdate === 'function' ? onUpdate : () => {};
      this.pc = null;
      this.dc = null;
      this.role = null;
      this.myName = '协作者';
      this.peerName = null;
      this.status = 'idle'; // idle | waiting_answer | connecting | connected | closed
      this.messages = [];
      this.receivedCards = [];
      this._incomingChunks = new Map();
    }

    _emit(){ this.onUpdate(this.snapshot()); }

    snapshot(){
      return {
        status: this.status,
        role: this.role,
        myName: this.myName,
        peerName: this.peerName,
        messages: this.messages.slice(),
        receivedCards: this.receivedCards.slice()
      };
    }

    close(){
      if(this.dc){ try{ this.dc.close(); }catch(_){} this.dc = null; }
      if(this.pc){ try{ this.pc.close(); }catch(_){} this.pc = null; }
      this.status = 'idle';
      this.role = null;
      this.peerName = null;
      this._incomingChunks.clear();
      this._emit();
    }

    _wireChannel(dc){
      this.dc = dc;
      dc.onopen = () => {
        this.status = 'connected';
        this._sendPacket({ type: 'hello', name: this.myName });
        this._emit();
      };
      dc.onclose = () => {
        this.status = 'closed';
        this._emit();
      };
      dc.onmessage = (ev) => {
        try{
          const msg = JSON.parse(String(ev.data || '{}'));
          this._handlePacket(msg);
        }catch(_){}
      };
    }

    _handlePacket(msg){
      if(msg.type === 'hello'){
        this.peerName = msg.name || '队友';
        this.messages.push({ system: true, text: this.peerName + ' 已通过点对点加密通道连入！', at: new Date().toLocaleTimeString() });
        this._emit();
      }else if(msg.type === 'chat'){
        this.messages.push({ author: msg.author || this.peerName || '队友', text: String(msg.text || ''), at: new Date().toLocaleTimeString() });
        this._emit();
      }else if(msg.type === 'chunk'){
        let entry = this._incomingChunks.get(msg.id);
        if(!entry){
          entry = { total: msg.total, parts: new Array(msg.total) };
          this._incomingChunks.set(msg.id, entry);
        }
        entry.parts[msg.index] = msg.data;
        if(entry.parts.filter(x => x !== undefined).length === entry.total){
          this._incomingChunks.delete(msg.id);
          const payload = JSON.parse(entry.parts.join(''));
          this._handlePacket(payload);
        }
      }else if(msg.type === 'card'){
        this.receivedCards.unshift({
          id: 'p2p-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
          from: msg.author || this.peerName || '队友',
          title: msg.title || '未命名纹理',
          resourceLocation: msg.resourceLocation || null,
          fullDataUrl: msg.fullDataUrl,
          animDoc: msg.animDoc || null,
          texSize: msg.texSize || null,
          mcmeta: msg.mcmeta || null,
          at: new Date().toLocaleTimeString()
        });
        this.messages.push({ system: true, text: (msg.author || '队友') + ' 发来纹理：《' + (msg.title || '未命名') + '》', at: new Date().toLocaleTimeString() });
        this._emit();
      }
    }

    _sendPacket(obj){
      if(!this.dc || this.dc.readyState !== 'open') throw new Error('尚未连接到队友');
      const raw = JSON.stringify(obj);
      if(raw.length <= CHUNK_SIZE){
        this.dc.send(raw);
        return;
      }
      const id = Math.random().toString(36).slice(2, 10);
      const total = Math.ceil(raw.length / CHUNK_SIZE);
      for(let i = 0; i < total; i++){
        this.dc.send(JSON.stringify({ type: 'chunk', id, index: i, total, data: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) }));
      }
    }

    async createOfferCode(nickname){
      if(typeof root.RTCPeerConnection !== 'function') throw new Error('当前浏览器不支持 WebRTC 直连');
      this.close();
      this.role = 'host';
      this.myName = (nickname || '房主').trim().slice(0, 30);
      this.status = 'waiting_answer';
      const pc = new root.RTCPeerConnection({ iceServers: ICE_SERVERS });
      this.pc = pc;
      const dc = pc.createDataChannel('clastar-p2p', { ordered: true });
      this._wireChannel(dc);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceComplete(pc);
      this._emit();
      return encodeSignal('CS1-', { n: this.myName, sdp: pc.localDescription.sdp });
    }

    async acceptOfferCode(offerCode, nickname){
      if(typeof root.RTCPeerConnection !== 'function') throw new Error('当前浏览器不支持 WebRTC 直连');
      this.close();
      const data = decodeSignal('CS1-', offerCode);
      this.role = 'guest';
      this.myName = (nickname || '队友').trim().slice(0, 30);
      this.peerName = data.n || '房主';
      this.status = 'connecting';
      const pc = new root.RTCPeerConnection({ iceServers: ICE_SERVERS });
      this.pc = pc;
      pc.ondatachannel = (ev) => this._wireChannel(ev.channel);
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitIceComplete(pc);
      this._emit();
      return encodeSignal('CS2-', { n: this.myName, sdp: pc.localDescription.sdp });
    }

    async acceptAnswerCode(answerCode){
      if(!this.pc || this.role !== 'host') throw new Error('请先点击「创建直连邀请码」');
      const data = decodeSignal('CS2-', answerCode);
      this.peerName = data.n || '队友';
      this.status = 'connecting';
      await this.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      this._emit();
    }

    sendChat(text){
      const clean = String(text || '').trim();
      if(!clean) return;
      this._sendPacket({ type: 'chat', author: this.myName, text: clean });
      this.messages.push({ author: this.myName + ' (我)', text: clean, at: new Date().toLocaleTimeString() });
      this._emit();
    }

    sendCard(card){
      if(!card || !card.full) throw new Error('所选纹理缺少图像数据');
      this._sendPacket({
        type: 'card',
        author: this.myName,
        title: card.name || '未命名纹理',
        resourceLocation: card.resourceLocation || null,
        fullDataUrl: card.full,
        animDoc: card.animDoc || null,
        texSize: card.texSize || null,
        mcmeta: card.mcmeta || null
      });
      this.messages.push({ system: true, text: '已发送纹理《' + (card.name || '未命名') + '》给 ' + (this.peerName || '队友'), at: new Date().toLocaleTimeString() });
      this._emit();
    }
  }

  const exported = {
    encodeQRMatrix,
    renderToCanvas,
    encodeSignal,
    decodeSignal,
    P2PDirectRoom
  };

  if(typeof module !== 'undefined' && module.exports) module.exports = exported;
  root.PWCollabP2P = exported;
})(typeof window !== 'undefined' ? window : globalThis);

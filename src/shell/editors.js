/* ---------------- 内嵌编辑器（真实工具） ---------------- */
const EMBED_ID = { color:'src-color', block:'src-block', composite:'src-composite', entity:'src-entity', ctex:'src-ctex' };
const isTextureEditor = kind => kind === 'tex' || kind === 'ctex' || kind === 'anim';

function b64utf8(b64){
  const bin = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}
const EMBED_DECODED = Object.create(null);
function embedSource(kind){
  const key = isTextureEditor(kind) ? 'ctex' : kind;
  let raw = window.EMBEDDED_SOURCES && window.EMBEDDED_SOURCES[key];
  if(raw == null){
    const el = document.getElementById(EMBED_ID[key]);
    raw = el && el.textContent || '';
  }
  if(EMBED_DECODED[key] === undefined) EMBED_DECODED[key] = raw.trim() ? b64utf8(raw) : '';
  return EMBED_DECODED[key] || null;
}
function themeVars(){
  const cs = getComputedStyle(document.documentElement);
  return {
    a:  (cs.getPropertyValue('--accent').trim()  || '#4c9a2a'),
    a2: (cs.getPropertyValue('--accent2').trim() || '#6fc244'),
    d:  (cs.getPropertyValue('--accentd').trim() || '#2f6b1a')
  };
}
/* 让内嵌工具看起来像外壳的一部分：去掉自己的标题栏，整套控件换成 Ore UI 样式 */
function skinCSS(){
  const v = themeVars();
  return `
    html,body{height:100%!important}
    body>header{display:none!important}

    :root{
      --bg:#1a1a1a; --bg2:#262626; --bg3:#333333; --bg4:#3d3d3d;
      --line:#101010; --line-hi:#5a5a5a; --line-lo:#050505;
      --ore:${v.a}; --ore-hi:${v.a2}; --ore-lo:${v.d};
      --accent:${v.a}; --accent2:${v.a2};
      --fg:#f2f2f2; --fg2:#bdbdbd;
    }

    /* ---------- Ore UI 统一 ---------- */
    body{
      background:#1a1a1a!important;color:#f2f2f2!important;
      font-family:"Segoe UI",system-ui,-apple-system,"Microsoft YaHei","PingFang SC",sans-serif!important;
    }
    *{border-radius:0!important}
    ::-webkit-scrollbar{width:11px;height:11px}
    ::-webkit-scrollbar-track{background:#141414!important}
    ::-webkit-scrollbar-thumb{background:#4a4a4a!important;border:2px solid #141414!important}

    /* 分区 / 面板 */
    aside{background:#2a2a2a!important;border-color:#101010!important}
    .toolbar{background:#1f1f1f!important;border-bottom:2px solid #101010!important}
    .tb-row{background:#262626!important;border:2px solid #101010!important;box-shadow:none!important}
    .panel{background:transparent!important}
    .panel>.ph,.dlg-title{background:#333!important;border-color:#101010!important;box-shadow:none!important}
    .card,.rcard,.warnbox,pre,.todo,.selbar,.opseg{
      background:#3a3a3a!important;border:2px solid #151515!important;box-shadow:none!important}
    .tex-mode .panel.tex-off{display:none!important}
    .box{border:2px solid #101010!important;box-shadow:none!important;background-color:#232323!important;
      background-image:
        linear-gradient(45deg,#2d2d2d 25%,transparent 25%,transparent 75%,#2d2d2d 75%),
        linear-gradient(45deg,#2d2d2d 25%,transparent 25%,transparent 75%,#2d2d2d 75%)!important;
      background-size:16px 16px!important;background-position:0 0,8px 8px!important}
    .box.dark{background-image:none!important;background-color:#131313!important}
    .box.light{background-image:none!important;background-color:#d8dbe0!important}
    .dlg{background:#3f3f3f!important;border:2px solid #101010!important}
    .layers{background:#222!important;border:2px solid #131313!important}

    /* 按钮：灰底 + 2px 黑边 + 底部压边；选中/主要 = 主题色 */
    button{
      background:linear-gradient(180deg,#4d4d4d,#454545)!important;
      border:2px solid #101010!important;color:#eee!important;
      box-shadow:inset 0 -3px 0 #00000038, inset 0 1px 0 #ffffff16!important;
      font-family:inherit!important;
    }
    button:hover{background:linear-gradient(180deg,#5a5a5a,#4f4f4f)!important;color:#fff!important}
    button:active{transform:translateY(1px)!important}
    button.on,button.pri{
      background:${v.a}!important;border-color:#101010!important;color:#fff!important;
      box-shadow:inset 0 -3px 0 ${v.d}, inset 0 1px 0 #ffffff33!important;
    }
    button.on:hover,button.pri:hover{background:${v.a2}!important}
    button:disabled{opacity:.4!important}
    .panel>.ph button{background:none!important;border:none!important;box-shadow:none!important}

    /* 输入控件 */
    input[type=number],input[type=text],textarea,select{
      background:#2b2b2b!important;border:2px solid #101010!important;color:#f0f0f0!important;
      box-shadow:inset 0 2px 0 #00000055!important;font-family:inherit!important;
    }
    input:focus,select:focus,textarea:focus{outline:none!important;border-color:${v.a}!important}
    input[type=checkbox]{accent-color:${v.a}!important}
    input[type=color]{background:#2b2b2b!important;border:2px solid #101010!important}
    input[type=range]{
      height:9px!important;border-radius:0!important;
      background:linear-gradient(180deg,#0b0d11,#191d24)!important;border:1px solid #05060a!important;
    }
    input[type=range]::-webkit-slider-thumb{
      width:13px!important;height:17px!important;border-radius:0!important;
      background:linear-gradient(180deg,#eef0f4,#b6bdc9)!important;border:1px solid #08090c!important;
    }

    /* 列表 / 帧 / 色块 */
    .lrow{background:#333!important;border-color:#1b1b1b!important;color:#dcdcdc!important}
    .lrow.on{background:#474747!important;box-shadow:inset 3px 0 0 ${v.a}!important}
    .fcell{border:2px solid #151515!important;background:#2b2b2b!important}
    .fcell.on{border-color:${v.a}!important;background:#3a3a3a!important;box-shadow:none!important}
    .pal div,.recent div,.cur2 .sw{border:1px solid #000000!important}
    .hint,.mini,.lbl{color:#a9a9a9!important}

    /* 分区标题：和外壳一样，前面一条主色竖块 */
    .grp>h2{position:relative!important;padding-left:10px!important;letter-spacing:1.2px!important}
    .grp>h2::before{content:'';position:absolute;left:0;top:50%;transform:translateY(-50%);
      width:4px;height:12px;background:${v.a}}

    /* 快捷键提示徽标（由外壳 PWShortcuts 注入） */
    .pw-kbd{
      display:inline-grid!important;place-items:center!important;min-width:14px!important;
      height:14px!important;margin-left:5px!important;padding:0 3px!important;
      background:#1d1d1d!important;border:1px solid #0b0b0b!important;
      color:#bdbdbd!important;font:9px/1 ui-monospace,Consolas,monospace!important;
      vertical-align:1px!important;box-shadow:none!important;letter-spacing:0!important;
    }

    /* 白模导入格式/限制提示（由外壳注入实体工坊） */
    .pw-wm-note{flex:0 0 auto;padding:6px 12px;background:#222;border-bottom:2px solid #101010;
      color:#a9a9a9;font-size:11px;line-height:1.55}
    .pw-wm-note .pw-wm-head{color:#e6e6e6;font-weight:600}
    .pw-wm-note .pw-wm-lines{margin-top:1px}
    .pw-wm-note .pw-wm-status{margin-top:3px;padding-left:8px;border-left:3px solid #555;color:#a9a9a9}
    .pw-wm-note .pw-wm-status[data-kind="err"]{border-left-color:#c95b5b;color:#ffb4a8}
    .pw-wm-note .pw-wm-status[data-kind="warn"]{border-left-color:#d6a14b;color:#f0d21b}
    .pw-wm-note .pw-wm-status[data-kind="ok"]{border-left-color:var(--accent2);color:#a8e08a}
    body.preview-mode .pw-wm-note{display:none!important}

    /* 触屏绘画工具竖条里的“应用回…”按钮（ctex 的 #mBar 是窄列） */
    #mBar button.pw-mobile-apply{
      display:flex!important;align-items:center!important;justify-content:center!important;
      text-align:center!important;font-size:10px!important;line-height:1.15!important;
      padding:2px 1px!important;white-space:normal!important;word-break:break-all!important;
      min-height:44px!important;
    }
  `;
}
function rethemeFrame(fr){
  try{
    const st = fr.contentDocument && fr.contentDocument.getElementById('shell-skin');
    if(st) st.textContent = skinCSS();
  }catch(e){}
}
function rethemeFrames(){
  S.tabs.forEach(t => { if(t._frame) rethemeFrame(t._frame); });
}

/* 内嵌编辑器里的原生 <input type="color"> 在部分桌面 / PWA 环境会弹出
   到窗口外。注入一个同源小取色器，所有内嵌工具共用。 */
function embeddedColorPickerBootstrap(){
  if(window.__pwEmbeddedColorPicker) return;
  window.__pwEmbeddedColorPicker = true;
  const recentColors = window.parent.PWRecentColors;
  const clamp = (v,a,b) => Math.max(a, Math.min(b, v));
  const hex2rgb = h => {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim());
    if(!m) return null;
    const n = parseInt(m[1], 16);
    return [(n>>16)&255, (n>>8)&255, n&255];
  };
  const rgb2hex = c => '#' + c.map(v => clamp(Math.round(v),0,255).toString(16).padStart(2,'0')).join('');
  const rgb2hsv = (r,g,b) => {
    r/=255; g/=255; b/=255;
    const max=Math.max(r,g,b), min=Math.min(r,g,b), d=max-min;
    let h=0;
    if(d){
      if(max===r) h=((g-b)/d)%6;
      else if(max===g) h=(b-r)/d+2;
      else h=(r-g)/d+4;
      h*=60; if(h<0) h+=360;
    }
    return {h, s:max?d/max:0, v:max};
  };
  const hsv2rgb = (h,s,v) => {
    h=((h%360)+360)%360; s=clamp(s,0,1); v=clamp(v,0,1);
    const c=v*s, x=c*(1-Math.abs((h/60)%2-1)), m=v-c;
    let r=0,g=0,b=0;
    if(h<60){r=c;g=x;} else if(h<120){r=x;g=c;} else if(h<180){g=c;b=x;}
    else if(h<240){g=x;b=c;} else if(h<300){r=x;b=c;} else {r=c;b=x;}
    return [(r+m)*255,(g+m)*255,(b+m)*255];
  };
  const style = document.createElement('style');
  style.textContent = `
  .epc-pop{position:fixed;z-index:99999;width:232px;padding:8px;background:linear-gradient(180deg,#242424,#191919);
    border:2px solid #0a0a0a;color:#e8e8e8;box-shadow:0 16px 44px #000c,inset 0 1px 0 #ffffff14;
    font:12px/1.2 "Microsoft YaHei",system-ui,sans-serif;user-select:none}
  .epc-head{display:flex;align-items:center;gap:6px;min-height:18px}
  .epc-prev{width:17px;height:17px;border:2px solid #0a0a0a;outline:1px solid #666;box-sizing:border-box}
  .epc-title{flex:1;font-size:11px;font-weight:700;color:#eee}
  .epc-x{width:22px;height:22px;padding:0;display:grid;place-items:center;background:#333;border:2px solid #101010;
    color:#bbb;font:14px/1 inherit;cursor:pointer}
  .epc-x:hover{background:#494949;color:#fff}
  .epc-picker{display:flex;gap:5px;height:122px;margin-top:7px}
  .epc-sv{position:relative;flex:1;min-width:0;border:2px solid #0a0a0a;cursor:crosshair;touch-action:none;background:#f00}
  .epc-sv i{position:absolute;width:11px;height:11px;border:2px solid #fff;outline:1px solid #000;border-radius:50%;
    transform:translate(-50%,-50%);pointer-events:none;box-shadow:0 0 4px #000a}
  .epc-hue{position:relative;width:17px;flex:0 0 auto;border:2px solid #0a0a0a;cursor:ns-resize;touch-action:none;
    background:linear-gradient(to bottom,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)}
  .epc-hue i{position:absolute;left:50%;width:13px;height:4px;background:#fff;border:1px solid #000;
    transform:translate(-50%,-50%);pointer-events:none}
  .epc-hex{display:grid;grid-template-columns:32px minmax(0,1fr);gap:5px;align-items:center;margin-top:6px}
  .epc-hex span{font-size:9.5px;color:#8c8c8c;letter-spacing:.5px}
  .epc-hex input,.epc-rgb input{width:100%;min-width:0;height:24px;padding:1px 4px;background:#2b2b2b;
    border:2px solid #101010;color:#f0f0f0;font:600 10.5px/1 ui-monospace,Consolas,monospace;outline:none;box-sizing:border-box}
  .epc-hex input:focus,.epc-rgb input:focus{border-color:#4c9a2a}
  .epc-rgb{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin-top:4px}
  .epc-rgb label{display:flex;align-items:center;gap:2px;background:#262626;border:2px solid #101010;
    padding:1px 2px;font-size:9px;color:#929292;box-sizing:border-box}
  .epc-rgb input{height:20px;padding:0 1px;border:0;background:transparent;text-align:right}
  .epc-recent{display:flex;align-items:flex-start;gap:5px;margin-top:6px;min-height:17px}
  .epc-recent[hidden]{display:none}
  .epc-recent>span{font-size:9px;color:#858585;padding-top:3px}
  .epc-chips{flex:1;display:flex;flex-wrap:wrap;gap:3px;min-width:0}
  .epc-pop .epc-chip{width:16px;height:16px;padding:0;border:1px solid #0b0b0b;box-shadow:inset 0 0 0 1px #ffffff20;cursor:pointer;background:var(--epc-color)!important}
  .epc-chip:hover{outline:1px solid #fff;outline-offset:1px}`;
  document.head.appendChild(style);

  let live = null;
  document.addEventListener('pw-recent-colors-change', () => {
    if(live){ live.renderChips(); live.place(); }
  });
  function close(){
    if(!live) return;
    const old = live; live = null;
    document.removeEventListener('pointerdown', old.onDown, true);
    document.removeEventListener('keydown', old.onKey, true);
    window.removeEventListener('scroll', old.place, true);
    window.removeEventListener('resize', old.place);
    try{ old.pop.remove(); }catch(_){}
  }
  function inputSelector(inp){
    if(inp.id) return 'input[type="color"]#' + (window.CSS && CSS.escape ? CSS.escape(inp.id) : inp.id);
    if(inp.dataset.gcolor !== undefined) return 'input[type="color"][data-gcolor="' + inp.dataset.gcolor + '"]';
    if(inp.dataset.set) return 'input[type="color"][data-set="' + inp.dataset.set + '"]';
    return null;
  }
  function open(anchor){
    if(!anchor || !anchor.isConnected) return;
    close();
    const sel = inputSelector(anchor);
    let inp = anchor;
    const rgb0 = hex2rgb(inp.value) || [255,255,255];
    let rgb = rgb0.slice();
    let hsv = rgb2hsv(rgb[0], rgb[1], rgb[2]);
    const pop = document.createElement('div');
    pop.className = 'epc-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '选择颜色');
    pop.innerHTML = `
      <div class="epc-head"><span class="epc-prev"></span><b class="epc-title">选择颜色</b><button type="button" class="epc-x" aria-label="关闭">×</button></div>
      <div class="epc-picker"><div class="epc-sv"><i></i></div><div class="epc-hue"><i></i></div></div>
      <div class="epc-hex"><span>HEX</span><input type="text" maxlength="7" spellcheck="false"></div>
      <div class="epc-rgb">
        <label>R<input type="number" min="0" max="255"></label>
        <label>G<input type="number" min="0" max="255"></label>
        <label>B<input type="number" min="0" max="255"></label>
      </div>
      <div class="epc-recent"><span>最近</span><div class="epc-chips"></div></div>`;
    document.body.appendChild(pop);
    const q = s => pop.querySelector(s);
    const sv = q('.epc-sv'), svDot = sv.querySelector('i');
    const hue = q('.epc-hue'), hueDot = hue.querySelector('i');
    const hexIn = q('.epc-hex input');
    const rgs = pop.querySelectorAll('.epc-rgb input');
    const rr = rgs[0], gg = rgs[1], bb = rgs[2];
    const prev = q('.epc-prev');
    const chips = q('.epc-chips');
    if(!rr || !gg || !bb) return;
    function currentInput(){
      if(sel){
        const n = document.querySelector(sel);
        if(n && n.type === 'color'){ inp = n; return n; }
      }
      return inp;
    }
    function apply(hex, commit){
      let target = currentInput();
      if(!target.isConnected || target.disabled) return;
      if(target.value !== hex){
        target.value = hex;
        target.dispatchEvent(new Event('input', {bubbles:true}));
      }
      if(!commit) return;
      target = currentInput();
      if(!target.isConnected || target.disabled) return;
      target.value = hex;
      const remember = !target.hasAttribute('data-pw-no-recent');
      target.dispatchEvent(new Event('change', {bubbles:true}));
      if(remember) recentColors.remember(hex);
    }
    function currentHex(){ return rgb2hex(rgb); }
    function render(){
      const hex = currentHex();
      prev.style.background = hex;
      if(document.activeElement !== hexIn) hexIn.value = hex;
      if(document.activeElement !== rr) rr.value = rgb[0];
      if(document.activeElement !== gg) gg.value = rgb[1];
      if(document.activeElement !== bb) bb.value = rgb[2];
      sv.style.background = 'linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,hsl(' + hsv.h + ',100%,50%))';
      svDot.style.left = (hsv.s*100) + '%';
      svDot.style.top = ((1-hsv.v)*100) + '%';
      hueDot.style.top = (hsv.h/360*100) + '%';
    }
    function renderChips(){
      chips.parentElement.hidden = recentColors.config().mode === 'off';
      const list = recentColors.colors();
      chips.innerHTML = list.map(h => '<button type="button" class="epc-chip" style="--epc-color:' + h + '" title="' + h.toUpperCase() + '" data-h="' + h + '"></button>').join('');
    }
    function setRgb(next, commit){
      rgb = next.map(v => clamp(Math.round(v),0,255));
      const nh = rgb2hsv(rgb[0],rgb[1],rgb[2]);
      if(nh.s > .001 && nh.v > .001) hsv.h = nh.h;
      hsv.s = nh.s; hsv.v = nh.v;
      render(); apply(currentHex(), commit);
    }
    function setHsv(h,s,v){
      hsv.h=((h%360)+360)%360; hsv.s=clamp(s,0,1); hsv.v=clamp(v,0,1);
      rgb = hsv2rgb(hsv.h,hsv.s,hsv.v).map(v => clamp(Math.round(v),0,255));
      render(); apply(currentHex(), false);
    }
    function bindDrag(el, fn){
      let id = null, start;
      el.addEventListener('pointerdown', e => {
        if(e.button !== 0 || !e.isPrimary || id !== null) return;
        e.preventDefault();
        start = {rgb:rgb.slice(), hsv:{...hsv}};
        id = e.pointerId;
        try{ el.setPointerCapture(id); }catch(_){}
        fn(e);
      });
      el.addEventListener('pointermove', e => { if(e.pointerId === id) fn(e); });
      const end = e => {
        if(e.pointerId !== id) return;
        id = null;
        if(e.type === 'pointerup'){
          fn(e);
          apply(currentHex(), true);
        }else{
          ({rgb, hsv} = start);
          render(); apply(currentHex(), false);
        }
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('lostpointercapture', end);
    }
    bindDrag(sv, e => {
      const r = sv.getBoundingClientRect();
      setHsv(hsv.h, (e.clientX-r.left)/r.width, 1-(e.clientY-r.top)/r.height);
    });
    bindDrag(hue, e => {
      const r = hue.getBoundingClientRect();
      setHsv((e.clientY-r.top)/r.height*360, hsv.s, hsv.v);
    });
    hexIn.addEventListener('input', () => {
      let h = hexIn.value.trim().replace(/^#/,'');
      if(/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g,'$&$&');
      const c = hex2rgb(h);
      if(c) setRgb(c);
    });
    hexIn.addEventListener('change', () => {
      let h = hexIn.value.trim().replace(/^#/,'');
      if(/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g,'$&$&');
      const c = hex2rgb(h);
      if(c) setRgb(c, true); else render();
    });
    hexIn.addEventListener('blur', () => { hexIn.value = currentHex(); });
    [[rr,0],[gg,1],[bb,2]].forEach(([el,i]) => {
      el.addEventListener('input', () => setRgb([+rr.value||0,+gg.value||0,+bb.value||0]));
      el.addEventListener('change', () => setRgb([+rr.value||0,+gg.value||0,+bb.value||0], true));
    });
    chips.addEventListener('click', e => {
      const b = e.target.closest('[data-h]');
      if(b){
        const c = hex2rgb(b.dataset.h);
        if(c) setRgb(c, true);
      }
    });
    q('.epc-x').onclick = close;
    function place(){
      if(!live) return;
      let target = currentInput();
      let r;
      try{ r = target.getBoundingClientRect(); }catch(_){ return; }
      if(!target.isConnected && (!r.width || !r.height)) return;
      const pr = pop.getBoundingClientRect();
      const gap=7, pad=8;
      let left=r.left, top=r.bottom+gap;
      if(left+pr.width>innerWidth-pad) left=innerWidth-pr.width-pad;
      if(left<pad) left=pad;
      if(top+pr.height>innerHeight-pad) top=r.top-pr.height-gap;
      if(top<pad) top=Math.max(pad, innerHeight-pr.height-pad);
      pop.style.left=Math.round(left)+'px'; pop.style.top=Math.round(top)+'px';
    }
    const onDown = e => {
      if(pop.contains(e.target)) return;
      if(e.target === inp || (sel && e.target.closest && e.target.closest(sel))) return;
      close();
    };
    const onKey = e => { if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); close(); } };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    live = { pop, onDown, onKey, place, renderChips };
    renderChips(); render();
    pop.style.visibility='hidden';
    place();
    pop.style.visibility='';
  }
  document.addEventListener('pointerdown', e => {
    const inp = e.target && e.target.closest && e.target.closest('input[type="color"]');
    if(!inp) return;
    e.preventDefault(); e.stopPropagation();
    open(inp);
  }, true);
  document.addEventListener('click', e => {
    const inp = e.target && e.target.closest && e.target.closest('input[type="color"]');
    if(inp){ e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener('keydown', e => {
    if(e.key !== 'Enter' && e.key !== ' ') return;
    const inp = e.target && e.target.closest && e.target.closest('input[type="color"]');
    if(!inp) return;
    e.preventDefault(); open(inp);
  }, true);
}
function embeddedColorPickerScript(){
  return '<script>(' + embeddedColorPickerBootstrap.toString() + ')();<\/script>';
}

document.addEventListener('pw-recent-colors-change', () => {
  for(const tab of S.tabs){
    if(!tab._frame || tab._pluginFrame) continue;
    const doc = tab._frame.contentDocument;
    if(doc) doc.dispatchEvent(new Event('pw-recent-colors-change'));
  }
  const select = $('#setRecentColors');
  if(select) select.value = PWRecentColors.config().mode;
});

function blockEditorHTML(html){
  const script = '<script>(' + blockMaterialBridge.toString() + ')();<\/script>';
  return html.replace(
    'uv:f.uv || [0,0,16,16], doubleSided:false',
    'uv:f.uv || [0,0,16,16], doubleSided:!!f.doubleSided'
  ).replace(/<\/body>/i, () => script + '</body>');
}
function blockMaterialBridge(){
  const normalizeElement = normElement;
  const opposite = {north:'south', south:'north', west:'east', east:'west', up:'down', down:'up'};
  const faceAxis = {west:0, east:0, up:1, down:1, north:2, south:2};
  normElement = element => {
    const result = normalizeElement(element);
    if(result.rotation) result.rotation.rescale = element.rotation.rescale === true;
    for(const [direction, face] of Object.entries(result.faces)){
      const angle = Number(element.faces[direction].rotation);
      if(angle === 90 || angle === 180 || angle === 270){
        face.uv ||= [0,0,16,16];
        face.uv.turns = angle / 90;
      }
      const axis = faceAxis[direction];
      face.doubleSided = result.from[axis] === result.to[axis] && !result.faces[opposite[direction]];
    }
    return result;
  };
  const rotatePoint = rotPoint;
  rotPoint = (point, rotation) => {
    const rotated = rotatePoint(point, rotation);
    if(!rotation?.rescale || ![22.5, 45].includes(Math.abs(rotation.angle))) return rotated;
    const axis = {x:0, y:1, z:2}[rotation.axis];
    const scale = 1 / Math.cos(rotation.angle * Math.PI / 180);
    return rotated.map((value, i) => i === axis ? value : rotation.origin[i] + (value - rotation.origin[i]) * scale);
  };
  const buildBlockModel = buildModel;
  const viewBlockPoint = viewPoint;
  const projectBlockPoint = proj;
  let modelCenter = [8, 8, 8];
  let modelScale = 1;
  buildModel = () => {
    buildBlockModel();
    modelCenter = [8, 8, 8];
    modelScale = 1;
    if(!model.custom || !model.elements.length) return;
    const corners = [];
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for(const {from, to, rotation} of model.elements){
      for(const x of [from[0], to[0]]) for(const y of [from[1], to[1]]) for(const z of [from[2], to[2]]){
        const point = rotPoint([x, y, z], rotation);
        corners.push(point);
        point.forEach((v, axis) => {
          min[axis] = Math.min(min[axis], v);
          max[axis] = Math.max(max[axis], v);
        });
      }
    }
    modelCenter = min.map((v, axis) => (v + max[axis]) / 2);
    let radius = 0;
    for(const point of corners){
      radius = Math.max(radius, Math.hypot(...point.map((v, axis) => v - modelCenter[axis])));
    }
    modelScale = Math.min(1, 13.5 / radius);
  };
  viewPoint = point => viewBlockPoint(point.map((v, axis) => v + 8 - modelCenter[axis]));
  proj = point => projectBlockPoint([point[0] * modelScale, point[1] * modelScale, point[2]]);
  const drawTexturedQuad = drawQuad;
  drawQuad = (polygon, image, uv, bright, frame) => {
    const turns = uv.turns || 0;
    let corners = polygon.map((_, i) => polygon[(i + turns) % 4]);
    if(uv[0] > uv[2]) corners = [corners[1], corners[0], corners[3], corners[2]];
    if(uv[1] > uv[3]) corners = [corners[3], corners[2], corners[1], corners[0]];
    drawTexturedQuad(corners, image, uv, bright, frame);
  };
  const previews = parent.PWTexturePreviews;
  const host = window.frameElement;
  let tracking = false;
  function paintMaterial(animation, frame){
    if(animation.frame?.index === frame.index && animation.frame?.mix === frame.mix) return false;
    animation.frame = frame;
    parent.paintTextureFrame(animation.ctx, animation.image, animation.size, frame.index, frame.next, frame.mix);
    return true;
  }
  function refreshMaterialFrames(){
    texShade = {};
    document.querySelectorAll('#matList canvas[data-thumb], #faceStrip canvas[data-thumb]').forEach(canvas => {
      drawSlotThumb(canvas, canvas.dataset.thumb);
    });
    renderTexPreview();
    draw();
  }
  scheduleAnim = () => {
    const shouldPlay = animOn && animList().some(a => a.playable);
    if(shouldPlay === tracking) return;
    tracking = shouldPlay;
    if(!tracking){ previews.untrack(host); return; }
    previews.track(host, now => {
      let next = Infinity, changed = false;
      for(const a of animList()){
        if(!a.playable) continue;
        const frame = parent.textureTimelineFrame(a.timeline, now);
        if(paintMaterial(a, frame)) changed = true;
        next = Math.min(next, frame.deadline);
      }
      if(changed) refreshMaterialFrames();
      return next;
    });
  };
  animInfoText = a => (a.frame.index + 1) + '/' + a.frames + ' 帧';
  const toggle = toggleAnim;
  toggleAnim = () => {
    toggle();
    if(!animOn){
      for(const a of animList()) paintMaterial(a, {index:a.timeline.frames[0].index, mix:0});
      refreshMaterialFrames();
    }
    scheduleAnim();
  };
  $('#btnAnimPlay').onclick = toggleAnim;
  loadTexture = (key, after) => {
    const url = state.textures[key];
    const image = new Image();
    const info = texInfo;
    const current = () => state.textures[key] === url && info === texInfo;
    if(!url){
      delete texImg[key]; delete info[key];
      if(after) after();
      return;
    }
    image.onload = () => {
      if(!current()) return;
      const width = image.naturalWidth, height = image.naturalHeight;
      const card = parent.blockMaterialCard(state, key);
      const size = parent.cardTextureFrameSize(card, width, height);
      texImg[key] = image;
      info[key] = {w:width, h:height, anim:null};
      if(size.frames > 1){
        const canvas = document.createElement('canvas');
        canvas.width = canvas.naturalWidth = size.w;
        canvas.height = canvas.naturalHeight = size.h;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        const timeline = parent.textureFrameTimeline(size, parent.cardTextureMcmeta(card));
        const first = timeline.frames[0].index;
        const animation = {...size, index:0, ctx, image, size, timeline,
          playable:timeline.frames.some(frame => frame.index !== first)};
        paintMaterial(animation, {index:first, mix:0});
        info[key].anim = animation;
        texImg[key] = canvas;
      }
      texShade = {};
      scheduleAnim();
      if(after) after();
    };
    image.onerror = () => {
      if(!current()) return;
      delete texImg[key]; delete info[key];
      if(after) after();
    };
    image.src = url;
  };
  window.addEventListener('pagehide', () => {
    previews.untrack(host);
    tracking = false;
  });
  window.BS.setMaterial = (slot, url, meta) => {
    const key = slot || state.sel || model.slots[0]?.key;
    if(!key) return;
    if(meta) state.mcmeta[key] = meta;
    else delete state.mcmeta[key];
    setTexture(key, url);
  };
  window.BS.materialMeta = slot => state.mcmeta[slot];
  window.BS.materialSize = slot => {
    const info = texInfo[slot];
    return info ? {w:info.w, h:info.h} : null;
  };
  window.BS.currentSlot = () => state.sel || (model.slots[0] && model.slots[0].key) || null;
}
function textureImportBridge(){
  const open = openLoadImgModal;
  const canvas = document.querySelector('#liThumb');
  const addLayer = document.querySelector('#liAddLayer');
  let preview;
  let texture;
  openLoadImgModal = (image, name, url, mcmeta) => {
    open(image, name, url, mcmeta);
    preview?.remove();
    const size = parent.textureFrameSize(image.naturalWidth, image.naturalHeight, mcmeta);
    texture = size.frames > 1 ? {anim:true, texSize:size, mcmeta} : null;
    canvas.hidden = !!texture;
    if(!texture) return;
    const container = parent.document.createElement('div');
    container.innerHTML = parent.texturePreviewHTML(texture, url);
    preview = container.firstElementChild;
    preview.style.cssText = 'display:block;width:46px;height:46px';
    canvas.parentElement.style.overflow = 'hidden';
    canvas.after(preview);
    document.querySelector('#liDim').textContent = parent.texturePreviewLabel(size) + ' · 像素';
  };
  for(const [id, action] of [['liAddToProject','add'], ['liEditNew','edit'], ['liTempEdit','temp']]){
    const button = document.getElementById(id);
    if(!button) continue;
    button.onclick = () => {
      if(!pendingImg) return;
      const {name, dataURL, meta} = pendingImg;
      document.querySelector('#loadImgModal').classList.remove('show');
      parent.postMessage({__pwAnim:1, type:'load-image-action', action, name, dataURL, mcmeta:meta}, '*');
    };
  }
  const staticLayer = addLayer.onclick;
  addLayer.onclick = async () => {
    if(!texture) return staticLayer();
    const {dataURL, name} = pendingImg;
    document.querySelector('#loadImgModal').classList.remove('show');
    try{
      const frame = await parent.texturePoster(dataURL, texture);
      importAsLayer(frame, {fitMode:'scale', name:name.replace(/\.[^.]+$/, '') || '导入图层'});
    }catch(_){ toast('添加图层失败'); }
  };
}
function mountEditor(t, host){
  const texture = isTextureEditor(t.kind);
  const kind = texture ? 'ctex' : t.kind;
  const pane = document.createElement('div');
  pane.className = 'ed-pane on';
  pane.dataset.tab = t.id;
  const src = embedSource(kind);
  if(!src){
    pane.innerHTML = '<div class="embed-missing">内嵌编辑器数据缺失：请重新生成 shell（见 README）。</div>';
    host.appendChild(pane);
    return;
  }
  let html = src.replace(/<\/head>/i, '<style id="shell-skin">' + skinCSS() + '</style></head>');
  if(kind === 'block') html = blockEditorHTML(html);
  const scripts = embeddedColorPickerScript() + (texture ? '<script>(' + textureImportBridge.toString() + ')();<\/script>' : '');
  html = /<\/body>/i.test(html)
    ? html.replace(/<\/body>/i, () => scripts + '</body>')
    : html + scripts;
  const fr = document.createElement('iframe');
  fr.className = 'ed-frame';
  fr.setAttribute('title', t.title);
  fr.srcdoc = html;
  pane.appendChild(fr);
  host.appendChild(pane);
  t._pane = pane; t._frame = fr;
  mountEditorPluginPanels(t, pane, t.kind === 'anim' ? 'anim' : kind);
  fr.addEventListener('load', () => {
    rethemeFrame(fr);
    if(t.kind === 'color') return;   // 色彩拓展：独立工具，不接仓库保存
    try{
      const w = fr.contentWindow;
      if(t.payload?.modWorkspace && typeof w.dirty === 'function'){
        const originalDirty = w.dirty;
        w.dirty = function(){ markDirty(t); return originalDirty.apply(this, arguments); };
      }
      ['pushUndoDoc','pushUndoCell'].forEach(fn => {
        const orig = w[fn];
        if(typeof orig === 'function' && !orig._wrapDirty){
          const wrapped = function(){ markDirty(t); return orig.apply(this, arguments); };
          wrapped._wrapDirty = true;
          w[fn] = wrapped;
        }
      });
    }catch(e){}
    clearDirty(t);
    injectEditorActions(fr, t);
    if(t.kind === 'entity') wireWhiteModelWorkshop(fr, t);
    if(typeof PWExtensions !== 'undefined') PWExtensions.sendToFrame(fr);
    if(typeof PWShortcuts !== 'undefined'){ PWShortcuts.sendToFrame(fr); PWShortcuts.decorateFrame(fr, t); PWShortcuts.bindFrame(fr, t); }
    if(texture) loadTextureEditor(fr, t);
    if(t.kind === 'block'){
      t._tempBlockReady = false;
      try{
        fr.contentWindow.BS.load(t.payload?.block);
        t._tempBlockReady = true;
      }catch(e){ if(t.payload?._temp) toast('临时方块载入失败'); }
    }
    if(t.kind === 'composite'){
      try{ fr.contentWindow.CS.load(t.payload && t.payload.composite); }catch(e){}
    }
    if(t.kind === 'entity'){
      try{
        if(typeof PWEntityProfiles !== 'undefined') fr.contentWindow.ES.setProfiles(PWEntityProfiles.list());
      }catch(e){}
      try{ fr.contentWindow.ES.load(t.payload && t.payload.armor); }catch(e){}
    }

  });
}

/* ---------------- 插件编辑器面板（侧栏） ----------------
   插件用 manifest.editorPanels 声明面板，这里在编辑器 iframe 旁挂一条可收起 / 可拖宽的侧栏。
   没有插件声明时下面全部不介入，编辑器布局与之前完全一致。 */
const PW_PANEL_LS = 'pixelWorkshop_editorPanels_v1';
let pwPanelLayoutCache = null;
let pwPanelStyleReady = false;

function pwPanelLayoutGet(){
  if(pwPanelLayoutCache) return pwPanelLayoutCache;
  let d = null;
  try{ d = JSON.parse(localStorage.getItem(PW_PANEL_LS) || 'null'); }catch(_){ d = null; }
  const w = Math.round(+(d && d.w) || 300);
  pwPanelLayoutCache = { w: Math.max(220, Math.min(640, w || 300)), open: !(d && d.open === false) };
  return pwPanelLayoutCache;
}
function pwPanelLayoutSave(){
  const l = pwPanelLayoutGet();
  try{ localStorage.setItem(PW_PANEL_LS, JSON.stringify({ w:l.w, open:l.open })); }catch(_){}
}
function pwPanelStyle(){
  if(pwPanelStyleReady) return;
  pwPanelStyleReady = true;
  const st = document.createElement('style');
  st.id = 'pw-panel-css';
  st.textContent = `
  .ed-pane.has-pw-panels{position:relative}
  .pw-panel-rail{flex:0 0 300px;min-width:0;display:flex;flex-direction:column;position:relative;
    background:#1c1c1c;border-left:2px solid #101010}
  .pw-panel-rail[data-open="0"]{display:none}
  .pw-panel-head{flex:0 0 30px;display:flex;align-items:center;gap:6px;padding:0 4px 0 8px;
    background:#262626;border-bottom:2px solid #101010;min-width:0}
  .pw-panel-head b{font-size:11px;letter-spacing:.6px;color:#dcdcdc;white-space:nowrap;font-weight:700}
  .pw-panel-tabs{flex:1;min-width:0;display:flex;gap:3px;overflow:hidden}
  .pw-panel-tab{height:20px;max-width:150px;padding:0 7px;background:#333;border:2px solid #101010;
    color:#c9c9c9;font:11px/1 inherit;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pw-panel-tab:hover{background:#454545;color:#fff}
  .pw-panel-tab.on{background:#3f6b26;color:#fff}
  .pw-panel-x{flex:0 0 auto;width:22px;height:20px;padding:0;display:grid;place-items:center;background:#333;
    border:2px solid #101010;color:#bbb;font:12px/1 inherit;cursor:pointer}
  .pw-panel-x:hover{background:#494949;color:#fff}
  .pw-panel-body{flex:1;min-height:0;display:flex;background:#141414}
  .pw-panel-frame{flex:1;width:100%;height:100%;border:0;display:block;background:#1a1a1a}
  .pw-panel-miss{margin:auto;padding:18px;text-align:center;color:#8d8d8d;font-size:12px;line-height:1.9}
  .pw-panel-grip{position:absolute;left:-3px;top:0;bottom:0;width:6px;cursor:col-resize;z-index:3}
  .pw-panel-grip:hover{background:#4c9a2a66}
  .pw-panel-opener{position:absolute;right:10px;bottom:10px;z-index:4;height:26px;padding:0 10px;
    background:#3a3a3a;border:2px solid #101010;color:#dcdcdc;font:11px/1 inherit;cursor:pointer;
    box-shadow:0 2px 8px #0008}
  .pw-panel-opener:hover{background:#4c9a2a;color:#fff}`;
  document.head.appendChild(st);
}
function pwPanelKey(item){ return item.pluginId + '::' + item.panelId; }
function pwPanelList(t, kind){
  if(typeof PWPlugins === 'undefined' || typeof PWPlugins.editorPanels !== 'function') return [];
  const kinds = isTextureEditor(kind) ? ['ctex', t.kind] : [kind];
  try{ return PWPlugins.editorPanels(kinds) || []; }catch(_){ return []; }
}
function pwPanelSig(list){
  return list.map(x => x.pluginId + '::' + x.panelId + '::' + x.title).join('|');
}
/* 只下发元信息，不传像素 */
function pwPanelCtx(t, kind){
  const p = (t && t.payload) || {};
  const size = t && t._textureReady && t._frame.contentWindow.CT.getSize();
  let docW = 0, docH = 0;
  if(size){
    docW = size.w; docH = size.h;
  }else if(p.ctex && (+p.ctex.w || +p.ctex.h)){
    docW = Math.max(1, +p.ctex.w || 16); docH = Math.max(1, +p.ctex.h || 16);
  }else if(p.texSize && (+p.texSize.w || +p.texSize.h)){
    docW = Math.max(1, +p.texSize.w || 16); docH = Math.max(1, +p.texSize.h || 16);
  }else if(isTextureEditor(kind)){
    docW = 16; docH = 16;
  }
  const st = t && t._pwPanel;
  return {
    __pwPanelCtx:1, kind,
    cardName:String((t && t.title) || p.name || ''),
    docW, docH,
    panelId: st && st.activeKey ? String(st.activeKey.split('::')[1] || '') : '',
    pluginId: st && st.activeKey ? String(st.activeKey.split('::')[0] || '') : ''
  };
}
function pwPanelPost(t){
  const st = t && t._pwPanel;
  if(!st || !st.frame) return;
  try{ st.frame.contentWindow.postMessage(pwPanelCtx(t, st.kind), '*'); }catch(_){}
}
/* 切到某个面板：只保留一个面板 iframe，避免多份沙箱同时跑 */
function pwPanelShow(t, key){
  const st = t && t._pwPanel;
  if(!st) return;
  const item = st.list.find(x => pwPanelKey(x) === key) || st.list[0];
  if(!item) return;
  const k = pwPanelKey(item);
  st.activeKey = k;
  [...st.tabs.children].forEach(b => b.classList.toggle('on', b.dataset.pwPanelKey === k));
  if(st.frame && st.frame.parentNode) st.frame.parentNode.removeChild(st.frame);
  st.frame = null;
  const src = (typeof PWPlugins !== 'undefined' && typeof PWPlugins.panelHTML === 'function')
    ? PWPlugins.panelHTML(item.pluginId, item.panelId) : null;
  if(!src){
    st.body.innerHTML = '<div class="pw-panel-miss">扩展「' + esc(item.pluginName) +
      '」的面板不可用：可能已被卸载，或在扩展中心被禁用。</div>';
    return;
  }
  st.body.innerHTML = '';
  const fr = document.createElement('iframe');
  fr.className = 'pw-panel-frame';
  fr.setAttribute('sandbox', 'allow-scripts allow-downloads');
  fr.setAttribute('title', item.pluginName + ' · ' + item.title);
  fr.srcdoc = src.html;
  fr.addEventListener('load', () => { if(t._pwPanel && t._pwPanel.frame === fr) pwPanelPost(t); });
  st.body.appendChild(fr);
  st.frame = fr;
}
function mountEditorPluginPanels(t, pane, kind){
  t._pwPanelKind = kind;                         /* 登记编辑器标签，装/卸插件后要靠它补挂面板 */
  const list = pwPanelList(t, kind);
  if(!list.length) return;                       /* 没有面板声明：零改动 */
  pwPanelStyle();
  const layout = pwPanelLayoutGet();
  pane.classList.add('has-pw-panels');

  const rail = document.createElement('div');
  rail.className = 'pw-panel-rail';
  rail.dataset.open = layout.open ? '1' : '0';
  rail.style.flexBasis = layout.w + 'px';
  rail.innerHTML = '<div class="pw-panel-head"><b>插件面板</b><div class="pw-panel-tabs"></div>' +
    '<button class="pw-panel-x" data-pw-panel-hide title="收起插件面板">›</button></div>' +
    '<div class="pw-panel-body"></div><div class="pw-panel-grip" title="拖动调整宽度"></div>';

  const opener = document.createElement('button');
  opener.className = 'pw-panel-opener';
  opener.textContent = '插件面板';
  opener.title = '展开插件面板';
  opener.hidden = layout.open;

  pane.appendChild(rail);
  pane.appendChild(opener);

  const st = {
    kind, list, rail, opener, frame:null, activeKey:null,
    sig:pwPanelSig(list), body:rail.querySelector('.pw-panel-body'),
    tabs:rail.querySelector('.pw-panel-tabs')
  };
  t._pwPanel = st;

  list.forEach(item => {
    const b = document.createElement('button');
    b.className = 'pw-panel-tab';
    b.dataset.pwPanelKey = pwPanelKey(item);
    b.textContent = item.title || item.panelId;
    b.title = (item.pluginName ? item.pluginName + ' · ' : '') + (item.title || item.panelId);
    b.addEventListener('click', () => pwPanelShow(t, b.dataset.pwPanelKey));
    st.tabs.appendChild(b);
  });

  const setOpen = on => {
    layout.open = !!on;
    rail.dataset.open = on ? '1' : '0';
    opener.hidden = !!on;
    pwPanelLayoutSave();
  };
  rail.querySelector('[data-pw-panel-hide]').addEventListener('click', () => setOpen(false));
  opener.addEventListener('click', () => setOpen(true));

  /* 拖动左边缘改宽 */
  const grip = rail.querySelector('.pw-panel-grip');
  grip.addEventListener('pointerdown', e => {
    if(e.button) return;
    e.preventDefault();
    const startX = e.clientX, startW = rail.offsetWidth || layout.w;
    const move = ev => {
      const w = Math.max(220, Math.min(640, Math.round(startW - (ev.clientX - startX))));
      layout.w = w; rail.style.flexBasis = w + 'px';
    };
    const stop = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', stop);
      grip.removeEventListener('pointercancel', stop);
      pwPanelLayoutSave();
    };
    try{ grip.setPointerCapture(e.pointerId); }catch(_){}
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', stop);
    grip.addEventListener('pointercancel', stop);
  });

  /* 标签页关闭时 pane 被移除：清掉宿主引用，别把已销毁 iframe 挂在 tab 上 */
  try{
    const mo = new MutationObserver(() => {
      if(pane.isConnected) return;
      mo.disconnect();
      if(t._pwPanel === st){ st.frame = null; t._pwPanel = null; }
    });
    mo.observe(pane.parentNode || document.body, { childList:true });
  }catch(_){}

  pwPanelShow(t, list[0] ? pwPanelKey(list[0]) : null);
}
function teardownEditorPluginPanels(t){
  const st = t && t._pwPanel;
  if(!st) return;
  t._pwPanel = null;
  st.frame = null;
  try{ if(st.rail && st.rail.parentNode) st.rail.parentNode.removeChild(st.rail); }catch(_){}
  try{ if(st.opener && st.opener.parentNode) st.opener.parentNode.removeChild(st.opener); }catch(_){}
  const pane = t._pane;
  if(pane && !pane.querySelector('.pw-panel-rail')) pane.classList.remove('has-pw-panels');
}
/* 扩展安装 / 卸载 / 启停后，同步已打开编辑器上的侧栏 */
function refreshEditorPluginPanels(){
  if(typeof S === 'undefined' || !S.tabs) return;
  S.tabs.slice().forEach(t => {
    if(t._pwPanelKind === undefined || !t._pane) return;   /* 不是编辑器标签 */
    const kind = t._pwPanelKind, st = t._pwPanel, activeKey = st ? st.activeKey : null;
    const list = pwPanelList(t, kind);
    if(!list.length){ if(st) teardownEditorPluginPanels(t); return; }
    if(st && pwPanelSig(list) === st.sig) return;
    if(st) teardownEditorPluginPanels(t);
    mountEditorPluginPanels(t, t._pane, kind);
    if(t._pwPanel && activeKey && t._pwPanel.list.some(x => pwPanelKey(x) === activeKey)){
      pwPanelShow(t, activeKey);
    }
  });
}
document.addEventListener('pw-plugins-change', () => { try{ refreshEditorPluginPanels(); }catch(_){} });
/* 面板握手：插件说「我在面板模式」时补发一次上下文（load 时序竞争兜底） */
window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwPanelMode !== 1) return;
  const t = S.tabs.find(x => x._pwPanel && x._pwPanel.frame && x._pwPanel.frame.contentWindow === e.source);
  if(t) pwPanelPost(t);
});

/* ---------------- 编辑器内「加载图像」弹窗动作桥 ---------------- */
window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwAnim !== 1 || d.type !== 'load-image-action') return;
  if(!S.tabs.some(t => isTextureEditor(t.kind) && t._frame?.contentWindow === e.source)) return;
  if(typeof handleEditorLoadImageAction === 'function'){
    handleEditorLoadImageAction(d);
  }
});

/* ---------------- 色彩拓展 ↔ 编辑器 桥 ---------------- */
function colorTabFrame(){
  const t = S.tabs.find(x => x.kind === 'color');
  return t && t._frame;
}
function replyColor(msg){
  const fr = colorTabFrame();
  try{ if(fr && fr.contentWindow) fr.contentWindow.postMessage(Object.assign({__pwShell:1}, msg), '*'); }catch(e){}
}
function bridgeEditor(){
  let t = S.tabs.find(x => x.id === S.lastEditor && x._frame);
  if(!t) t = S.tabs.slice().reverse().find(x => x._frame && (x.kind === 'tex' || x.kind === 'anim' || x.kind === 'ctex'));
  if(!t) return null;
  try{ return t._frame.contentWindow.PW || null; }catch(e){ return null; }
}
window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwColor !== 1) return;
  const pw = bridgeEditor();
  if(d.type === 'brush-get'){
    let hex = null;
    try{ hex = pw ? pw.getBrush() : null; }catch(err){}
    replyColor({type:'brush', hex});
  } else if(d.type === 'brush-set'){
    let ok = false;
    try{ if(pw){ pw.setBrush(d.hex); ok = true; } }catch(err){}
    replyColor(ok ? {type:'brush-set-result', ok:true} : {type:'no-editor', for:'brush'});
  } else if(d.type === 'palette-add'){
    let n = 0;
    try{ if(pw) n = pw.addColors(d.colors) || 0; }catch(err){}
    replyColor(pw ? {type:'palette-added', count:n} : {type:'no-editor', for:'palette'});
  }
});

window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwCtex !== 1) return;
  if(d.type === 'dirty'){
    const ct = S.tabs.find(x => isTextureEditor(x.kind) && x._textureReady && x._frame && x._frame.contentWindow === e.source);
    if(ct){ markDirty(ct); schedulePaintAutoApply(ct); }
  }
});
window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwBlock !== 1) return;
  if(d.type === 'dirty' && d.__pwCtex){
    const ct = S.tabs.find(x => isTextureEditor(x.kind) && x._textureReady && x._frame && x._frame.contentWindow === e.source);
    if(ct){ markDirty(ct); schedulePaintAutoApply(ct); }
    return;
  }
  if(d.type === 'dirty'){
    const t = S.tabs.find(x => x.kind === 'block' && x._frame && x._frame.contentWindow === e.source);
    if(t){ markDirty(t); scheduleEditorAutoSave(t); }
  } else if(d.type === 'paint'){
    const bt = S.tabs.find(x => x.kind === 'block' && x._frame && x._frame.contentWindow === e.source);
    if(bt) openBlockPaint(bt, d);
  } else if(d.type === 'thumb'){
    /* 预览窗口的默认视角大图：直接持久化到卡片，顺手把旧的小图升级掉 */
    if(pvFrame && pvCardId && e.source === pvFrame.contentWindow && d.data){
      const hit = findCardAnywhere(pvCardId);
      if(hit && hit.card){
        hit.card.thumb = d.data;
        saveData();
        if($('#catList')) refreshList();
      }
    }
    const bt = S.tabs.find(x => x.kind === 'block' && x._frame && x._frame.contentWindow === e.source);
    if(bt && bt.payload && d.data){
      const hit = findCardAnywhere(bt.payload.id);
      if(hit && hit.card) hit.card.thumb = d.data;
    }
  }
});
window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwArmor !== 1) return;
  if(d.type === 'dirty'){
    const t = S.tabs.find(x => x.kind === 'entity' && x._frame && x._frame.contentWindow === e.source);
    if(t){ markDirty(t); scheduleEditorAutoSave(t); }
  } else if(d.type === 'paint'){
    const et = S.tabs.find(x => x.kind === 'entity' && x._frame && x._frame.contentWindow === e.source);
    if(et) openArmorPaint(et, d);
  } else if(d.type === 'thumb'){
    if(pvFrame && pvKind === 'entity' && pvCardId && e.source === pvFrame.contentWindow && d.data){
      const hit = findCardAnywhere(pvCardId);
      if(hit && hit.card){
        hit.card.thumb = d.data;
        saveData();
        if($('#catList')) refreshList();
      }
    }
    const et = S.tabs.find(x => x.kind === 'entity' && x._frame && x._frame.contentWindow === e.source);
    if(et && et.payload && d.data){
      const hit = findCardAnywhere(et.payload.id);
      if(hit && hit.card) hit.card.thumb = d.data;
    }
  }
});
document.addEventListener('pw-entity-profiles-change', () => {
  try{
    const list = (typeof PWEntityProfiles !== 'undefined') ? PWEntityProfiles.list() : [];
    S.tabs.filter(t => t.kind === 'entity' && t._frame).forEach(t => {
      try{ t._frame.contentWindow.ES.setProfiles(list); }catch(_){}
    });
    if(pvFrame && pvKind === 'entity'){
      try{ pvFrame.contentWindow.ES.setProfiles(list); }catch(_){}
    }
  }catch(_){}
});

window.addEventListener('message', e => {
  const d = e.data;
  if(!d || d.__pwComposite !== 1) return;
  if(d.type === 'case'){
    if(pvFrame && pvKind === 'composite' && pvCardId && e.source === pvFrame.contentWindow){
      const hit = findCardAnywhere(pvCardId);
      if(hit && hit.card && hit.card.composite){
        const cs = Math.max(1, Math.min(3, +d.case || 1));
        hit.card.composite.caseSize = cs;
        const sub = $('#pvSub');
        if(sub) sub.textContent = '方块 · 复合纹理 · ' + cs + '×' + cs + '×1';
        saveData();
        if($('#catList')) refreshList();
      }
    }
  } else if(d.type === 'dirty'){
    const t = S.tabs.find(x => x.kind === 'composite' && x._frame && x._frame.contentWindow === e.source);
    if(t){ markDirty(t); scheduleEditorAutoSave(t); }
  } else if(d.type === 'paint'){
    const ct = S.tabs.find(x => x.kind === 'composite' && x._frame && x._frame.contentWindow === e.source);
    if(ct) openCompositePaint(ct, d);
  } else if(d.type === 'thumb'){
    if(pvFrame && pvKind === 'composite' && pvCardId && e.source === pvFrame.contentWindow && d.data){
      const hit = findCardAnywhere(pvCardId);
      if(hit && hit.card){
        hit.card.thumb = d.data;
        saveData();
        if($('#catList')) refreshList();
      }
    }
    const ct = S.tabs.find(x => x.kind === 'composite' && x._frame && x._frame.contentWindow === e.source);
    if(ct && ct.payload && d.data){
      const hit = findCardAnywhere(ct.payload.id);
      if(hit && hit.card) hit.card.thumb = d.data;
    }
  }
});

/* 卡片对应的 16×16 图片（导入的用真图，示例卡片现场生成） */
function cardImage(c){
  if(!c) return null;
  if(c.full) return c.full;
  if(c.thumb) return c.thumb;
  if(!c.colors) return null;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 16;
  paintSwatch(cv, c.colors, c.style || 'noise', hash(c.id));
  return cv.toDataURL();
}

/* 把「还原 / 保存回仓库」塞进工具自己工具栏的「文件」那一行（导入 PNG 旁边） */
function shellImageSize(url){
  return new Promise(resolve => {
    const im = new Image();
    im.onload = () => resolve({w:im.naturalWidth, h:im.naturalHeight});
    im.onerror = () => resolve({w:0, h:0});
    im.src = url;
  });
}
async function assetFileInFrame(w, asset){
  const res = await fetch(asset.url);
  const blob = await res.blob();
  const name = (asset.name || 'texture').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) + '.png';
  return new w.File([blob], name, {type:'image/png'});
}
async function applyLibraryAsset(fr, t, asset){
  const w = fr.contentWindow;
  if(!w || !asset || !asset.url) return;
  if(isTextureEditor(t.kind)){
    const f = await assetFileInFrame(w, asset);
    const texture = PWImport.libraryAssetTexture(asset);
    const meta = cardTextureMcmeta(texture);
    if(typeof w.loadImage === 'function') w.loadImage(f, meta);
    return;
  }
  if(t.kind === 'composite'){
    const size = await shellImageSize(asset.url);
    if(size.w === 128 && size.h === 128 && w.CS && w.CS.importWholeData){
      w.CS.importWholeData(asset.url, asset.name);
      return;
    }
    const f = await assetFileInFrame(w, asset);
    if(typeof w.importTexture === 'function') w.importTexture(f);
    return;
  }
  if(t.kind === 'entity'){
    const f = await assetFileInFrame(w, asset);
    if(typeof w.importTexture === 'function') w.importTexture(f);
    return;
  }
  if(t.kind === 'block'){
    const texture = PWImport.libraryAssetTexture(asset);
    const f = await assetFileInFrame(w, asset);
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(f);
    });
    if(fr.isConnected) w.BS.setMaterial(null, url, cardTextureMcmeta(texture)?.animation);
  }
}
function openEditorLibrary(fr, t){
  if(typeof PWImport === 'undefined' || !PWImport.openLibraryPicker){ toast('仓库选择器未加载'); return; }
  PWImport.openLibraryPicker({
    title:'从仓库选择素材',
    onTemporary: (asset, stillCurrent) => {
      if(asset.kind === 'texture' && !asset.card.full && !asset.card.packId && !asset.card.ref?.localURL){
        throw new Error('这项素材只剩缩略图，没有可编辑的原图');
      }
      const texture = PWImport.libraryAssetTexture(asset);
      return openTemporaryTexture({
        name:asset.name, url:asset.url, mcmeta:cardTextureMcmeta(texture),
        texSize:texture.texSize, anim:!!texture.anim,
        stillCurrent:() => stillCurrent() && activeTab() === t && t._frame === fr
      });
    },
    onPick: asset => {
      applyLibraryAsset(fr, t, asset).catch(err => {
        console.error(err);
        toast('导入失败：' + (err && err.message ? err.message : err));
      });
    }
  });
}
function openReferenceLibrary(fr){
  if(typeof PWImport === 'undefined' || !PWImport.openLibraryPicker){ toast('仓库选择器未加载'); return; }
  PWImport.openLibraryPicker({
    title:'从仓库选择参考图',
    onPick: async asset => {
      const w = fr.contentWindow;
      if(!w || !asset.url) return;
      if(typeof w.rpLoadImage !== 'function'){ toast('当前编辑器不支持参考图'); return; }
      try{ w.rpLoadImage(await textureReferenceURL(asset.url, PWImport.libraryAssetTexture(asset))); }
      catch(err){ toast('参考图读取失败：' + err.message); }
    }
  });
}

function editorMobileBar(d){
  if(!d) return null;
  return d.getElementById('mbar') || d.getElementById('mBar');
}
function injectEditorActions(fr, t){
  try{
    const d = fr.contentDocument;
    if(!d) return;
    const imp = d.getElementById('tbImport');
    const row = imp ? imp.parentElement : d.querySelector('.tb');
    if(!row) return;
    if(row.querySelector('[data-shell="save"]')) return;
    const isBlockPaint = !!(t.payload && t.payload.blockPaint);
    const isArmorPaint = !!(t.payload && t.payload.armorPaint);
    const isCompositePaint = !!(t.payload && t.payload.compositePaint);
    const isCreatePaint = !!(t.payload && t.payload.createPaint);
    const isPaint = isBlockPaint || isArmorPaint || isCompositePaint || isCreatePaint;
    const isModTexture = !!t.payload?.modWorkspace;
    const temporary = !!t.payload?._temp;
    const canApplyMod = isModTexture && PWModWorkspace.editorWritable(t);
    const paintLabel = isCreatePaint ? '机械动力' : isCompositePaint ? '复合纹理' : isArmorPaint ? ((t.payload.armorPaint && t.payload.armorPaint.label) || '盔甲') : '方块';
    const paintApplyTitle = isArmorPaint
      ? ('把绘画结果应用回' + paintLabel + '实体草稿（之后还需在实体标签页点「保存回仓库」）')
      : ('把绘画结果应用回' + paintLabel + '材质');
    const hasOriginal = isPaint && typeof paintOriginal === 'function' ? !!paintOriginal(t) : false;
    const applyPaint = tt => {
      if(isCreatePaint) applyPaintToCreate(tt);
      else if(isCompositePaint) applyPaintToComposite(tt);
      else if(isArmorPaint) applyPaintToArmor(tt);
      else applyPaintToBlock(tt);
    };
    const mk = (label, cls, act) => {
      const b = d.createElement('button');
      b.textContent = label;
      if(cls) b.className = cls;
      b.dataset.shell = act;
      b.title = act === 'save' ? (isModTexture ? '保存图层和动画草稿，不修改模组文件' : isPaint ? paintApplyTitle : temporary ? '另存到当前创作工作区，原素材不变' : '把编辑器里的内容写回这张卡')
        : act === 'apply-mod' ? '比较草稿和磁盘文件，确认后才应用到模组'
        : act === 'collab-submit' ? '固定当前画布快照并提交到团队审阅队列'
        : act === 'slice-atlas' ? '把当前画布发送到「大图拆卡」，批量拆成多张纹理或方块卡片'
        : act === 'color' ? '用当前画笔色打开色彩拓展'
        : act === 'library' ? '从仓库里选择一张已有纹理导入当前编辑器'
        : act === 'restore' ? '把画布与材质恢复为导入时的原始纹理（会先确认）'
        : '丢弃修改，重新载入';
      b.addEventListener('click', () => {
        if(act === 'save'){ if(isPaint) applyPaint(t); else saveEditorTab(t); }
        else if(act === 'apply-mod') PWModWorkspace.applyEditor(t);
        else if(act === 'collab-submit'){ if(typeof PWCollab !== 'undefined') PWCollab.submitFromEditorTab(t); }
        else if(act === 'slice-atlas'){
          if(typeof PWSlicer === 'undefined'){ toast('大图拆卡模块未加载'); return; }
          try{
            const cv = fr.contentWindow.CT.buildStripCanvas();
            if(!cv) throw new Error('画布为空');
            PWSlicer.open({ name:t.title || '画布图集', dataUrl:cv.toDataURL('image/png') });
          }catch(err){ toast('发送画布到拆卡失败：' + (err && err.message || err)); }
        }
        else if(act === 'color'){
          if(typeof PWExtensions !== 'undefined' && !PWExtensions.isEnabled('color-studio')){ toast('「色彩拓展」已在设置里关闭'); return; }
          openColorStudio();
        }
        else if(act === 'library') openEditorLibrary(fr, t);
        else if(act === 'restore') restorePaintOriginal(t);
        else revertEditorTab(t);
      });
      return b;
    };
    if(t.kind !== 'color' && (typeof PWExtensions === 'undefined' || PWExtensions.isEnabled('color-studio'))){
      row.appendChild(mk('色彩拓展', '', 'color'));
    }
    if(t.kind !== 'color') row.appendChild(mk('仓库素材', '', 'library'));
    if(isTextureEditor(t.kind) && typeof PWSlicer !== 'undefined' && (typeof PWExtensions === 'undefined' || PWExtensions.isEnabled('atlas-slicer'))){
      row.appendChild(mk('大图拆卡', '', 'slice-atlas'));
    }
    row.appendChild(mk('还原', '', 'revert'));
    if(hasOriginal) row.appendChild(mk('恢复原图', '', 'restore'));
    const saveLabel = isModTexture ? '保存草稿' : isPaint ? '应用回' + paintLabel : temporary ? '保存为新卡片' : '保存回仓库';
    row.appendChild(mk(saveLabel, 'pri', 'save'));
    if(isTextureEditor(t.kind) && typeof PWCollab !== 'undefined' && (PWCollab.isAvailable() || t.payload?._collabBinding)){
      row.appendChild(mk('提交审阅', '', 'collab-submit'));
    }
    if(canApplyMod) row.appendChild(mk('应用到模组', '', 'apply-mod'));
    if(isModTexture || temporary){
      const mb = editorMobileBar(d);
      if(mb){
        const ms = mk(saveLabel, 'pri', 'save');
        if(mb.id === 'mBar') ms.classList.add('pw-mobile-apply');
        mb.appendChild(ms);
        if(canApplyMod){
          const ma = mk('应用到模组', '', 'apply-mod');
          if(mb.id === 'mBar') ma.classList.add('pw-mobile-apply');
          mb.appendChild(ma);
        }
      }
      d.addEventListener('keydown', e => {
        if((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's'){
          e.preventDefault(); e.stopImmediatePropagation();
          saveEditorTab(t);
        }
      }, true);
    }
    /* 手机端：触屏工具栏直接放一个应用按钮（ctex 的工具栏 id 是 mBar） */
    if(isPaint){
      const mb = editorMobileBar(d);
      if(mb && !mb.querySelector('[data-shell="apply-mobile"]')){
        const bm = d.createElement('button');
        bm.textContent = '应用回' + paintLabel;
        bm.className = 'pri';
        bm.dataset.shell = 'apply-mobile';
        bm.title = paintApplyTitle;
        bm.addEventListener('click', () => applyPaint(t));
        if(mb.id === 'mBar') bm.classList.add('pw-mobile-apply');
        mb.appendChild(bm);
      }
    }
    /* 参考对照：从仓库选一张参考图 */
    const ccRefLib = d.getElementById('ccRefLib');
    if(ccRefLib && ccRefLib.dataset.shellBound !== '1'){
      ccRefLib.dataset.shellBound = '1';
      ccRefLib.title = '从仓库选择一张纹理作为参考图';
      ccRefLib.addEventListener('click', () => openReferenceLibrary(fr));
    }
  }catch(e){}
}

/* 在工作区里找卡（跨工作区） */
function findCardAnywhere(id){
  for(const w of WS){
    for(const cat of w.cats){
      const i = cat.cards.findIndex(c => c.id === id);
      if(i >= 0) return { ws:w, cat, card:cat.cards[i], index:i, list:cat.cards };
      for(const f of cat.cards){
        if(f.type === 'folder' && f.cards){
          const j = f.cards.findIndex(c => c.id === id);
          if(j >= 0) return { ws:w, cat, folder:f, card:f.cards[j], index:j, list:f.cards };
        }
      }
    }
  }
  return null;
}

function markDirty(t){
  if(t.payload?.modWorkspace) t._modEditRevision = (t._modEditRevision || 0) + 1;
  t._dirty = true;
  const el = document.querySelector('.tab[data-tab="' + t.id + '"]');
  if(el) el.classList.add('dirty');
}
function clearDirty(t){
  t._dirty = false;
  const el = document.querySelector('.tab[data-tab="' + t.id + '"]');
  if(el) el.classList.remove('dirty');
}
/* ---------------- 自动保存 ----------------
   3D 编辑器（方块 / 复合方块 / 实体）停止改动 0.8s 后写回卡片；
   方块/机械动力的绘画标签停止改动 1.5s 后自动应用回父编辑器。
   这样关闭标签或重新打开时，动画帧与 .mcmeta 参数不会退回默认值。 */
const autoSaveTimers = new WeakMap();
const paintApplyTimers = new WeakMap();
function isPaintTab(t){
  return !!(t && t.payload && (t.payload.blockPaint || t.payload.createPaint ||
    t.payload.compositePaint || t.payload.armorPaint));
}
function isModelEditorTab(t){
  return !!(t?.payload?.id && !t.payload._temp &&
    (t.kind === 'block' || t.kind === 'composite' || t.kind === 'entity'));
}
function scheduleEditorAutoSave(t){
  if(!isModelEditorTab(t)) return;
  clearTimeout(autoSaveTimers.get(t));
  autoSaveTimers.set(t, setTimeout(() => {
    autoSaveTimers.delete(t);
    if(!t._dirty || !t._frame || !t._frame.contentWindow) return;
    try{ saveEditorTab(t, {silent:true}); }catch(e){ console.warn('auto save failed', e); }
  }, 800));
}
function flushEditorAutoSave(t){
  if(!t || !t._dirty || !isModelEditorTab(t)) return false;
  try{ return saveEditorTab(t, {silent:true}) !== false; }
  catch(_){ return false; }
}
function schedulePaintAutoApply(t){
  if(!t || !t._dirty || !isPaintTab(t)) return;
  clearTimeout(paintApplyTimers.get(t));
  paintApplyTimers.set(t, setTimeout(() => {
    paintApplyTimers.delete(t);
    if(!t._dirty || !t._frame) return;
    try{
      const w = t._frame.contentWindow;
      if(w && w.CT && typeof w.CT.isBusy === 'function' && w.CT.isBusy()){
        schedulePaintAutoApply(t);   /* 正在画/有浮动选区：等这次操作结束再落盘 */
        return;
      }
    }catch(_){}
    autoApplyPaint(t, {close:false, silent:true});
  }, 1500));
}
function autoApplyPaint(t, opts){
  if(!t || !t.payload) return false;
  if(t.payload.blockPaint) return applyPaintToBlock(t, opts);
  if(t.payload.createPaint) return applyPaintToCreate(t, opts);
  return false;
}
function flushPaintTab(t){
  if(!t || !t._dirty || !isPaintTab(t)) return false;
  if(!(t.payload.blockPaint || t.payload.createPaint)) return false;
  return autoApplyPaint(t, {close:false, silent:true}) !== false;
}
/* 把某张卡关联的编辑器改动先落盘，供换色等工具读取最新纹理。
   force=true 时即使脏标记还没到（刚改完立刻点换色）也会取一次快照。 */
function flushDirtyCardEditors(cardId, force){
  if(!cardId) return true;
  let ok = true;
  S.tabs.filter(t => t.payload && t.payload.id === cardId && (force || t._dirty)).forEach(t => {
    try{
      if(isTextureEditor(t.kind)){
        if(!t._textureReady || saveEditorTab(t, {silent:true}) === false) ok = false;
      }else if(isModelEditorTab(t)){
        if(saveEditorTab(t, {silent:true}) === false) ok = false;
      }
    }catch(_){ ok = false; }
  });
  return ok;
}
function flushAllDirtyEditors(){
  const ids = [...new Set(S.tabs
    .filter(t => t._dirty && t.payload && t.payload.id && !t.payload._temp && t.kind !== 'recolor')
    .map(t => t.payload.id))];
  let ok = true;
  ids.forEach(id => { if(!flushDirtyCardEditors(id)) ok = false; });
  return ok;
}

/* 把编辑器当前画面（或整条动画）写回仓库里的那张卡 */
/* ---------------- 3D 预览窗口（方块 / 实体） ---------------- */
let pvCardId = null, pvFrame = null, pvKind = null;
function openModelPreview(card, kind){
  if(!card) return;
  const data = kind === 'entity' ? card.armor : kind === 'composite' ? card.composite : card.block;
  if(!data){
    if(kind === 'entity') openEntityEditor(card);
    else if(kind === 'composite') openCompositeEditor(card);
    else openBlockEditor(card);
    return;
  }
  const src = embedSource(kind);
  if(!src){ toast((kind === 'entity' ? '实体' : '方块') + '预览数据缺失，请重新打包'); return; }
  pvCardId = card.id;
  pvKind = kind;
  $('#pvTitle').textContent = card.name;
  const sub = $('#pvSub');
  if(kind === 'composite'){
    const cs = Math.max(1, Math.min(3, +(card.composite && card.composite.caseSize) || 1));
    if(sub) sub.textContent = '方块 · 复合纹理 · ' + cs + '×' + cs + '×1';
  } else if(sub){
    if(kind === 'entity'){
      const arm = card.armor || {};
      let prof = null;
      if(arm.custom && arm.custom.name) prof = arm.custom;
      else if(arm.profile && arm.profile !== 'humanoid' && typeof PWEntityProfiles !== 'undefined') prof = PWEntityProfiles.get(arm.profile);
      sub.textContent = prof ? ('实体 · ' + (prof.name || '自定义') + ' · ' + prof.w + '×' + prof.h) : '实体 · 原版盔甲 · 64×32';
    } else sub.textContent = '方块 · 正常展示';
  }
  const host = $('#pvHost');
  host.innerHTML = '';
  const fr = document.createElement('iframe');
  fr.setAttribute('title', '预览：' + card.name);
  let html = src.replace(/<\/head>/i, '<style id="shell-skin">' + skinCSS() + '</style></head>');
  if(kind === 'block') html = blockEditorHTML(html);
  fr.srcdoc = html;
  host.appendChild(fr);
  pvFrame = fr;
  fr.addEventListener('load', () => {
    try{
      const w = fr.contentWindow;
      if(kind === 'entity'){
        try{ if(typeof PWEntityProfiles !== 'undefined') w.ES.setProfiles(PWEntityProfiles.list()); }catch(e){}
        w.ES.load(card.armor);
        w.ES.setPreview(true);
        w.ES.resetView();
      } else if(kind === 'composite'){
        w.CS.load(card.composite);
        w.CS.setPreview(true);
        w.CS.resetView();
      } else {
        w.BS.load(card.block);
        w.BS.setPreview(true);
        w.BS.resetView();
      }
    }catch(e){}
  });
  $('#pvModal').classList.add('on');
  document.body.classList.add('pv-open');
}
function openBlockPreview(card){ openModelPreview(card, 'block'); }
function openArmorPreview(card){ openModelPreview(card, 'entity'); }
function openCompositePreview(card){ openModelPreview(card, 'composite'); }
function closePreview(){
  const modal = $('#pvModal');
  if(modal) modal.classList.remove('on');
  document.body.classList.remove('pv-open');
  const host = $('#pvHost');
  if(host) host.innerHTML = '';
  pvFrame = null; pvCardId = null; pvKind = null;
}
function closeBlockPreview(){ closePreview(); }
function openBlockEditor(card){
  closePreview();
  if(!card) return;
  const hit = findCardAnywhere(card.id);
  if(hit) card = hit.card;
  const exist = S.tabs.find(t => t.kind === 'block' && t.payload && t.payload.id === card.id);
  if(exist) activateTab(exist.id);
  else newTab('block', card.name, card);
}
function openEntityEditor(card){
  closePreview();
  if(!card) return;
  const hit = findCardAnywhere(card.id);
  if(hit) card = hit.card;
  const exist = S.tabs.find(t => t.kind === 'entity' && t.payload && t.payload.id === card.id);
  if(exist) activateTab(exist.id);
  else newTab('entity', card.name, card);
}
function openCompositeEditor(card){
  closePreview();
  if(!card) return;
  const hit = findCardAnywhere(card.id);
  if(hit) card = hit.card;
  const exist = S.tabs.find(t => t.kind === 'composite' && t.payload && t.payload.id === card.id);
  if(exist) activateTab(exist.id);
  else newTab('composite', card.name, card);
}
function bindBlockPreview(){
  const modal = $('#pvModal');
  if(!modal) return;
  $('#pvClose').onclick = closePreview;
  $('#pvReset').onclick = () => {
    try{
      if(!pvFrame) return;
      if(pvKind === 'entity') pvFrame.contentWindow.ES.resetView();
      else if(pvKind === 'composite') pvFrame.contentWindow.CS.resetView();
      else pvFrame.contentWindow.BS.resetView();
    }catch(e){}
  };
  $('#pvEdit').onclick = () => {
    const hit = pvCardId ? findCardAnywhere(pvCardId) : null;
    if(!hit){ closePreview(); return; }
    if(pvKind === 'entity') openEntityEditor(hit.card);
    else if(pvKind === 'composite') openCompositeEditor(hit.card);
    else openBlockEditor(hit.card);
  };
  modal.addEventListener('click', e => { if(e.target === modal) closePreview(); });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && modal.classList.contains('on')) closePreview();
  });
}

/* ---------------- 方块材质的绘画标签 ---------------- */
async function openTemporaryBlockPaint(bt, d){
  const existing = S.tabs.find(t => t.payload?.blockPaint?.blockTab === bt.id && t.payload.blockPaint.slot === d.slot);
  if(existing){ activateTab(existing.id); return; }
  const fr = bt._frame;
  const name = d.name || d.slot;
  const texture = blockMaterialCard({mcmeta:{[d.slot]:fr.contentWindow.BS.materialMeta(d.slot)}}, d.slot);
  const card = await readTemporaryTexture({
    name, url:d.data, mcmeta:cardTextureMcmeta(texture), anim:texture.anim,
    stillCurrent:() => activeTab() === bt && bt._frame === fr && bt.payload?._temp
  });
  if(!card || activeTab() !== bt || bt._frame !== fr || !bt.payload?._temp) return;
  card.name = '绘画 · ' + card.name;
  card.blockPaint = {blockTab:bt.id, slot:d.slot, name, preserveLayout:true};
  newTab(textureTabKind(card), card.name, card);
}
function openBlockPaint(bt, d){
  if(!bt || !d) return;
  if(bt.payload?._temp){
    openTemporaryBlockPaint(bt, d).catch(err => toast('打开材质失败：' + err.message));
    return;
  }
  const blockEditor = bt._frame.contentWindow.BS;
  const dimensions = blockEditor.materialSize(d.slot);
  const iw = dimensions?.w || +d.width || 16;
  const ih = dimensions?.h || +d.height || 16;
  const hit = findCardAnywhere(bt.payload && bt.payload.id);
  if(hit && d.data && typeof rememberBlockOriginal === 'function'){
    rememberBlockOriginal(hit.card, d.slot, d.data, blockEditor.materialMeta(d.slot), {w:iw, h:ih});
  }
  const block = {mcmeta:{[d.slot]:blockEditor.materialMeta(d.slot)}};
  const texture = blockMaterialCard(block, d.slot);
  const frameSize = cardTextureFrameSize(texture, iw, ih);
  const {frames} = frameSize;
  const isAnim = frames > 1;
  const paintName = d.name || d.slot;
  if(isAnim){
    const existAnim = S.tabs.find(t => t.kind === 'anim' && t.payload && t.payload.blockPaint &&
      t.payload.blockPaint.blockTab === bt.id && t.payload.blockPaint.slot === d.slot);
    if(existAnim){ activateTab(existAnim.id); return; }
    const payload = {
      id:'paint' + Date.now().toString(36),
      name:'绘画 · ' + paintName,
      full:d.data,
      texSize:frameSize, mcmeta:cardTextureMcmeta(texture),
      blockPaint:{blockTab:bt.id, slot:d.slot, name:paintName}
    };
    newTab('anim', payload.name, payload);
    return;
  }
  const exist = S.tabs.find(t => t.kind === 'tex' && t.payload && t.payload.blockPaint &&
    t.payload.blockPaint.blockTab === bt.id && t.payload.blockPaint.slot === d.slot);
  if(exist){ activateTab(exist.id); return; }
  const size = (iw === ih && iw >= 8 && iw <= 256) ? iw : 16;
  const payload = {
    id:'paint' + Date.now().toString(36),
    name:'绘画 · ' + paintName,
    full:d.data,
    blockPaint:{ blockTab:bt.id, slot:d.slot, name:paintName, size }
  };
  newTab('tex', payload.name, payload);
}
function applyPaintToBlock(t, opts){
  const close = !(opts && opts.close === false);
  const silent = !!(opts && opts.silent);
  const fr = t._frame;
  const bp = t.payload && t.payload.blockPaint;
  if(!fr || !bp || !t._textureReady) return false;
  const bt = S.tabs.find(x => x.id === bp.blockTab);
  if(!bt || !bt._frame){
    if(!silent) toast('方块标签已经关闭，贴图没有应用');
    return false;
  }
  try{
    const win = fr.contentWindow;
    if(bp.preserveLayout){
      const {next} = textureEditorOutput(win, t, t.payload);
      bt._frame.contentWindow.BS.setMaterial(bp.slot, next.full, next.mcmeta?.animation);
      Object.assign(t.payload, next, {mcmeta:next.mcmeta || null});
      t._copyCanvasMeta = next.animDoc.mcmeta;
      markDirty(bt);
      scheduleEditorAutoSave(bt);
    }else{
      const {w, h, frames} = win.CT.getSize();
      const cv = h * frames <= 16384 ? win.buildStripCanvas({columns:1}) : win.buildStripCanvas();
      const animation = frames > 1 ? {...win.buildMcmeta().animation, width:w, height:h} : null;
      const url = cv.toDataURL();
      if(url === 'data:,') throw new Error('画布过大，无法生成 PNG');
      bt._frame.contentWindow.BS.setMaterial(bp.slot, url, animation);
    }
    clearDirty(t);
    try{ win.CT.markSaved(); }catch(_){}   /* 重置编辑器的 dirtyFlag，否则之后的改动不会再发脏消息 */
    if(close){
      activateTab(bt.id);
      closeTab(t.id, true);
    }
    if(!silent) toast('已应用回方块：' + bp.name);
    return true;
  }catch(e){
    if(!silent) toast('应用失败：' + (e && e.message || '未知错误'));
    else console.warn('auto apply block paint failed', e);
    return false;
  }
}

/* ---------------- 盔甲材质的绘画标签（64×32，用自定义画布编辑） ---------------- */
function openArmorPaint(et, d){
  if(!et || !d) return;
  const gen = (d.templateGen === undefined || d.templateGen === null) ? null : Number(d.templateGen);
  const entityFrame = et._frame || null;
  const entityWindow = entityFrame ? entityFrame.contentWindow : null;
  const exist = S.tabs.find(t => t.kind === 'ctex' && t.payload && t.payload.armorPaint &&
    t.payload.armorPaint.entityTab === et.id && t.payload.armorPaint.slot === d.slot &&
    t.payload.armorPaint.templateGen === gen &&
    (!t.payload.armorPaint._entityFrame || t.payload.armorPaint._entityFrame === entityFrame));
  if(exist){ activateTab(exist.id); return; }
  const profileId = d.profile || 'humanoid';
  const profile = profileId === 'humanoid' ? null : ((typeof PWEntityProfiles !== 'undefined') ? PWEntityProfiles.get(profileId) : null);
  const custom = d.customProfile || null;
  const armorPreview = profileId === 'humanoid'
    ? { profile:'humanoid', slot:d.slot, textures:d.textures || { [d.slot]: d.data } }
    : (profile ? {
        profile:profile.id, name:profile.name, slot:d.slot,
        w:profile.w, h:profile.h, slots:profile.slots, model:profile.model,
        textures:d.textures || { [d.slot]: d.data }
      } : (custom && custom.model ? {
        profile:profileId, name:custom.name || '导入白模', slot:d.slot,
        w:custom.w, h:custom.h, slots:custom.slots || [], model:custom.model,
        textures:d.textures || { [d.slot]: d.data }
      } : null));
  const isCustom = !!(custom && custom.model && !profile);
  const width = Math.max(1, Math.min(2048, Math.round(+d.width || 64)));
  const height = Math.max(1, Math.min(2048, Math.round(+d.height || 32)));
  const payload = {
    id:'paint' + Date.now().toString(36),
    name:'绘画 · ' + (d.name || d.slot),
    full:d.data,
    ctex:{w:width, h:height},
    guide:d.guide || null,
    armorPaint:{
      entityTab:et.id, entityCardId:(et.payload && et.payload.id) || null,
      slot:d.slot, name:d.name || d.slot, label:isCustom ? '白模' : '盔甲',
      width, height, templateGen:gen,
      _entityFrame:entityFrame, _entityWindow:entityWindow
    },
    armorPreview
  };
  newTab('ctex', payload.name, payload);
}
function applyPaintToArmor(t){
  const fr = t && t._frame;
  const ap = t && t.payload && t.payload.armorPaint;
  if(!fr || !ap) return false;
  const fail = reason => { toast('应用失败：' + reason); return false; };
  try{
    const ct = fr.contentWindow && fr.contentWindow.CT;
    if(!ct) return fail('绘画编辑器未就绪，草稿已保留');
    const size = typeof ct.getSize === 'function' ? ct.getSize() : null;
    if(!size) return fail('无法读取画布尺寸，草稿已保留');
    const frames = Number(size.frames);
    if(frames !== 1) return fail('只支持单帧贴图，当前画布为 ' + (Number.isFinite(frames) ? frames : '?') + ' 帧；草稿已保留');
    const w = Math.round(+size.w || 0), h = Math.round(+size.h || 0);
    if(!ap.width || !ap.height) return fail('缺少原槽位尺寸记录，请重新从实体工坊打开绘画');
    if(w !== ap.width || h !== ap.height){
      return fail('贴图尺寸不匹配：打开时为 ' + ap.width + '×' + ap.height + '，当前画布为 ' + w + '×' + h + '；草稿已保留');
    }
    const et = S.tabs.find(x => x.id === ap.entityTab);
    if(!et || et.kind !== 'entity' || !et._frame) return fail('父实体标签已关闭，草稿已保留');
    if(ap._entityFrame && et._frame !== ap._entityFrame){
      return fail('父实体已重新打开或更换，请从当前实体工坊重新打开绘画；草稿已保留');
    }
    if(ap.entityCardId && et.payload && et.payload.id !== ap.entityCardId){
      return fail('父实体卡片已更换，请从当前实体工坊重新打开绘画；草稿已保留');
    }
    const ew = et._frame.contentWindow;
    if(!ew || (ap._entityWindow && ew !== ap._entityWindow)){
      return fail('父实体页面已重新载入，请从当前实体工坊重新打开绘画；草稿已保留');
    }
    const es = ew.ES;
    if(!es || typeof es.writeArmorPaint !== 'function') return fail('实体工坊校验接口不可用，无法确认写入；草稿已保留');
    if(typeof ct.buildStripCanvas !== 'function') return fail('绘画编辑器未就绪，草稿已保留');
    const cv = ct.buildStripCanvas();
    if(!cv) return fail('画布为空，无法应用');
    const url = cv.toDataURL('image/png');
    if(!url || url === 'data:,') return fail('画布过大，无法生成 PNG；草稿已保留');
    const res = es.writeArmorPaint({
      slot:ap.slot, name:ap.name || ap.slot,
      width:ap.width, height:ap.height,
      templateGen:ap.templateGen,
      data:url
    });
    if(!res || res.ok !== true){
      return fail(((res && res.reason) || '实体拒绝写入') + '；草稿已保留');
    }
    clearDirty(t);
    try{ ct.markSaved(); }catch(_){}
    activateTab(et.id);
    closeTab(t.id, true);
    toast('已应用回' + (ap.label || '盔甲') + '草稿：' + ap.name + '（仅写入实体草稿，请再点「保存回仓库」）');
    return true;
  }catch(e){
    return fail((e && e.message) || '未知错误');
  }
}

/* ---------------- 复合方块来源纹理的绘画标签 ---------------- */
function openCompositePaint(ct, d){
  if(!ct || !d) return;
  const exist = S.tabs.find(t => t.kind === 'tex' && t.payload && t.payload.compositePaint &&
    t.payload.compositePaint.compositeTab === ct.id && t.payload.compositePaint.slot === +d.slot);
  if(exist){ activateTab(exist.id); return; }
  const name = d.name || ('连接纹理 ' + (+d.slot + 1));
  const payload = {
    id:'paint' + Date.now().toString(36),
    name:'绘画 · ' + name,
    full:d.data,
    compositePaint:{ compositeTab:ct.id, slot:+d.slot, name }
  };
  newTab('tex', payload.name, payload);
}
function applyPaintToComposite(t){
  const fr = t._frame;
  const cp = t.payload && t.payload.compositePaint;
  if(!fr || !cp) return;
  const ct = S.tabs.find(x => x.id === cp.compositeTab);
  if(!ct || !ct._frame){ toast('复合方块标签已经关闭，贴图没有应用'); return; }
  try{
    const cv = fr.contentWindow.buildStripCanvas();
    if(!cv) throw new Error('no canvas');
    const url = cv.toDataURL();
    ct._frame.contentWindow.postMessage({__pwComposite:1, type:'set-texture', slot:cp.slot, data:url}, '*');
    clearDirty(t);
    activateTab(ct.id);
    closeTab(t.id, true);
    toast('已应用回复合方块：' + cp.name);
  }catch(e){ toast('应用失败：' + (e && e.message || '未知错误')); }
}

/* ---------------- 机械动力卡片纹理的画布绘画标签 ---------------- */
function openCreatePaint(pt, d){
  if(!pt || !d) return;
  const slotKey = String(d.slotKey || d.path || d.name || '');
  const exist = S.tabs.find(t => t.kind && t.payload && t.payload.createPaint &&
    t.payload.createPaint.pluginTab === pt.id && t.payload.createPaint.slotKey === slotKey);
  if(exist){ activateTab(exist.id); return; }
  const w = Math.max(1, Math.min(2048, +d.width || 16));
  const h = Math.max(1, Math.min(2048, +d.height || 16));
  const mcmeta = parseTextureMcmeta(d.mcmeta);
  const size = textureFrameSize(w, h, mcmeta || {});
  const hit = findCardAnywhere(d.cardId || (pt.payload && pt.payload.cardId));
  if(hit && typeof rememberCreateOriginal === 'function'){
    rememberCreateOriginal(hit.card, slotKey, d.data, mcmeta, {w, h});
  }
  const animated = size.frames > 1;
  const kind = animated ? 'anim' : w !== 16 || h !== 16 ? 'ctex' : 'tex';
  const label = d.name || slotKey || '纹理';
  const payload = {
    id:'paint' + Date.now().toString(36),
    name:'绘画 · ' + label,
    full:d.data,
    createPaint:{pluginTab:pt.id, cardId:d.cardId || null, slotKey, name:label}
  };
  if(animated){
    payload.anim = true;
    payload.texSize = size;
    payload.mcmeta = mcmeta;
  }else if(kind === 'ctex') payload.ctex = {w,h};
  newTab(kind, payload.name, payload);
}
function applyPaintToCreate(t, opts){
  const close = !(opts && opts.close === false);
  const silent = !!(opts && opts.silent);
  const fr = t._frame;
  const cp = t.payload && t.payload.createPaint;
  if(!fr || !cp) return false;
  const pt = S.tabs.find(x => x.id === cp.pluginTab);
  if(!pt || !pt._pluginFrame){
    if(!silent) toast('机械动力标签已经关闭，贴图没有应用');
    return false;
  }
  try{
    const editor = fr.contentWindow.CT;
    const cv = editor.buildStripCanvas();
    const {frames} = editor.getSize();
    const mcmeta = frames > 1 ? editor.snapshot().mcmeta : null;
    const url = cv.toDataURL('image/png');
    if(url === 'data:,') throw new Error('画布过大，无法生成 PNG');
    updateCreateCardTexture(cp.cardId, cp.slotKey, url, mcmeta);
    pt._pluginFrame.contentWindow.postMessage({
      __pwPluginHost:1, type:'create-texture-updated',
      data:{cardId:cp.cardId, slotKey:cp.slotKey, data:url, mcmeta}
    }, '*');
    clearDirty(t);
    try{ editor.markSaved(); }catch(_){}
    if(close){
      activateTab(pt.id);
      closeTab(t.id, true);
    }
    if(!silent) toast('已应用回机械动力：' + cp.name);
    return true;
  }catch(e){
    if(!silent) toast('应用失败：' + (e && e.message || '未知错误'));
    else console.warn('auto apply create paint failed', e);
    return false;
  }
}

function saveEditorTab(t, opts){
  const silent = !!(opts && opts.silent);
  const fr = t._frame;
  if(!fr || !fr.contentWindow){ if(!silent) toast('编辑器还没准备好'); return false; }
  if(isTextureEditor(t.kind)){
    if(!t._textureReady){ if(!silent) toast('编辑器还没准备好'); return false; }
    if(t.payload?.modWorkspace) return saveModTextureEditor(fr, t);
    try{
      if(t.payload?._temp && silent) return false;
      return saveTextureEditor(fr, t);
    }catch(e){ toast('保存失败：' + (e && e.message || '未知错误')); return false; }
  }
  if(t.kind === 'composite'){
    try{
      const snap = fr.contentWindow.CS.snapshot();
      const hit = findCardAnywhere(t.payload && t.payload.id);
      if(!hit){ if(!silent) toast('这张卡已经不在仓库里了'); return false; }
      const c = hit.card;
      c.composite = snap.composite;
      c.thumb = snap.thumb;
      c.badge = '方块';
      c.meta = snap.meta + ' · 刚刚';
      c.anim = false;
      delete c.block; delete c.armor; delete c.full; delete c.colors; delete c.ctex;
      if(!saveData()) return false;
      clearDirty(t);
      if($('#catList')) refreshList();
      if(!silent) toast('已保存回仓库');
      return true;
    }catch(e){ toast('保存失败：' + (e && e.message || '未知错误')); return false; }
  }
  if(t.kind === 'entity'){
    try{
      const snap = fr.contentWindow.ES.snapshot();
      const hit = findCardAnywhere(t.payload && t.payload.id);
      if(!hit){ if(!silent) toast('这张卡已经不在仓库里了'); return false; }
      const c = hit.card;
      c.armor = snap.armor;
      c.thumb = snap.thumb;
      c.badge = '实体';
      c.meta = snap.meta + ' · 刚刚';
      c.anim = false;
      delete c.block; delete c.full; delete c.colors; delete c.ctex;
      if(!saveData()) return false;
      clearDirty(t);
      if($('#catList')) refreshList();
      if(!silent) toast('已保存回仓库');
      return true;
    }catch(e){ toast('保存失败：' + (e && e.message || '未知错误')); return false; }
  }
  if(t.kind === 'block'){
    try{
      if(t.payload?._temp){
        if(silent) return false;
        if(!t._tempBlockReady) throw new Error('方块编辑器还没准备好');
        for(const paint of S.tabs.filter(tab => tab.payload?.blockPaint?.blockTab === t.id && tab._dirty)){
          if(!flushPaintTab(paint)) throw new Error('请先将绘画标签的改动应用回临时方块');
        }
        const snap = fr.contentWindow.BS.snapshot();
        return saveTemporaryCard(t, { block:structuredClone(snap.block), thumb:snap.thumb, badge:'方块', meta:snap.meta + ' · 刚刚' });
      }
      const snap = fr.contentWindow.BS.snapshot();
      const hit = findCardAnywhere(t.payload && t.payload.id);
      if(!hit){ if(!silent) toast('这张卡已经不在仓库里了'); return false; }
      const c = hit.card;
      c.block = snap.block;
      c.thumb = snap.thumb;
      c.badge = '方块';
      c.meta = snap.meta + ' · 刚刚';
      delete c.full; delete c.colors;
      if(!saveData()) return false;
      clearDirty(t);
      if($('#catList')) refreshList();
      if(!silent) toast('已保存回仓库');
      return true;
    }catch(e){ toast('保存失败：' + (e && e.message || '未知错误')); return false; }
  }
  return false;
}

function saveTemporaryCard(t, edited){
  const ws = currentWS();
  if(!ws || ws.assetLibrary) throw new Error('请先选择或新建创作工作区，再保存临时副本');
  const folder = currentFolder();
  const existing = folder?.cat || ws.cats[0];
  const cat = existing || {id:uidWs(), name:'默认', open:true, cards:[]};
  const list = folder?.folder.cards || cat.cards;
  if(!existing) ws.cats.push(cat);
  const card = normCard({...edited, id:t.payload.id, name:t.payload.name});
  list.unshift(card);
  if(!saveData()){
    list.shift();
    if(!existing) ws.cats.pop();
    throw new Error('本地存储不可用，临时副本仍在当前标签页');
  }
  t.payload = card;
  t.title = card.name;
  clearDirty(t);
  touchRecent(card);
  renderWorkspaces();
  renderTabs();
  if($('#catList')) refreshList();
  const doc = t._frame.contentDocument;
  if(doc){
    t._frame.title = card.name;
    doc.querySelectorAll('[data-shell="save"]').forEach(button => {
      button.textContent = '保存回仓库';
      button.title = '把编辑器里的内容写回这张卡';
    });
  }
  renderStatus();
  toast('已保存为新卡片：' + card.name);
  return true;
}

function textureEditorOutput(win, t, sourceCard, project = false){
  const size = win.CT.getSize();
  const {w, h, frames} = size;
  const sourceMeta = cardTextureMcmeta(sourceCard);
  const preserveLayout = project || sourceCard._temp || !!t._copyCanvasMeta;
  const animated = frames > 1 || (preserveLayout && !!sourceMeta?.animation);
  const custom = !animated && (t.kind === 'ctex' || !!sourceCard.ctex);
  const animDoc = win.CT.snapshot();
  if(preserveLayout && !animDoc.columns) throw new Error('动画尺寸过大，无法安全生成 Minecraft 纹理。');
  const cv = preserveLayout ? win.buildStripCanvas({columns:animDoc.columns})
    : h * frames <= 16384 ? win.buildStripCanvas({columns:1}) : win.buildStripCanvas();
  const full = cv.toDataURL('image/png');
  if(full === 'data:,') throw new Error('画布过大，无法生成 PNG');
  const mcmeta = {...sourceMeta};
  const exported = win.buildMcmeta();
  const initial = project ? t._modCanvasMeta : t._copyCanvasMeta;
  const texture = {...mcmeta.texture};
  for(const key of ['blur', 'clamp']){
    if(initial && exported.texture?.[key] === initial.texture?.[key]) continue;
    if(exported.texture?.[key]) texture[key] = true;
    else delete texture[key];
  }
  if(Object.keys(texture).length || (preserveLayout && sourceMeta?.texture)) mcmeta.texture = texture;
  else delete mcmeta.texture;
  if(animated){
    const animation = preserveLayout ? {...sourceMeta?.animation} : {...exported.animation};
    if(preserveLayout){
      for(const key of ['frametime', 'interpolate', 'frames']){
        const value = exported.animation[key];
        const frameCountChanged = key === 'frames' && sourceCard.texSize?.frames !== frames;
        if(sourceMeta?.animation && initial && !frameCountChanged && JSON.stringify(value) === JSON.stringify(initial.animation?.[key])) continue;
        if(value !== undefined) animation[key] = value;
        else delete animation[key];
      }
    }
    const layout = textureFrameSize(cv.width, cv.height, {animation});
    if(!preserveLayout || layout.w !== w || layout.h !== h || layout.frames !== frames){
      animation.width = w;
      animation.height = h;
    }
    mcmeta.animation = animation;
  }else delete mcmeta.animation;
  const thumb = makeThumbInfo(cv, w, h);
  const next = {
    full, thumb:thumb.url, thumbW:thumb.w, thumbH:thumb.h, animDoc,
    texSize:size, anim:animated, badge:animated ? '动画' : '纹理',
    meta:w + '×' + h + (animated ? ' · ' + frames + ' 帧' : custom ? ' · 自定义' : ' · 刚刚')
  };
  if(custom) next.ctex = {...sourceCard.ctex, w, h};
  if(Object.keys(mcmeta).length) next.mcmeta = mcmeta;
  return {cv, next};
}

async function saveModTextureEditor(fr, t){
  if(t._modSaving) return false;
  t._modSaving = true;
  try{
    const win = fr.contentWindow;
    const {next} = textureEditorOutput(win, t, t.payload, true);
    const revision = t._modEditRevision;
    const rendered = next.full;
    // 只有动画参数或图层结构变化时，保留磁盘/上一份草稿的原始 PNG 字节。
    if(rendered === t._modRendered && t.payload.full) next.full = t.payload.full;
    win.CT.markSaved();
    await PWModWorkspace.saveEditor(t, next);
    t._modRendered = rendered;
    t._modCanvasMeta = next.animDoc.mcmeta;
    if(fr === t._frame && revision === t._modEditRevision) clearDirty(t);
    toast('已保存草稿，模组文件未修改。');
    return true;
  }catch(error){
    markDirty(t);
    toast('保存草稿失败：' + (error.message || error));
    return false;
  }finally{ t._modSaving = false; }
}

function saveTextureEditor(fr, t){
  const win = fr.contentWindow;
  if(t.payload?._temp){
    const {next} = textureEditorOutput(win, t, t.payload);
    if(!saveTemporaryCard(t, next)) return false;
    t._copyCanvasMeta = next.animDoc.mcmeta;
    win.CT.markSaved();
    return true;
  }
  const hit = findCardAnywhere(t.payload?.id);
  if(!hit){ toast('这张卡已经不在仓库里了'); return false; }
  const c = hit.card;
  const {cv, next} = textureEditorOutput(win, t, c);
  const previous = {...c};
  delete c.ctex; delete c.mcmeta; delete c.colors; delete c.style;
  Object.assign(c, next);
  if(c.ref) c.ref = {...c.ref, width:cv.width, height:cv.height, mcmeta:next.mcmeta || null};
  if(!saveData()){
    Object.keys(c).forEach(key => { if(!Object.hasOwn(previous, key)) delete c[key]; });
    Object.assign(c, previous);
    throw new Error('本地存储空间不足');
  }
  t.payload = c;
  if(t._copyCanvasMeta) t._copyCanvasMeta = next.animDoc.mcmeta;
  win.CT.markSaved();
  clearDirty(t);
  if($('#catList')) refreshList();
  toast('已保存回仓库');
  return true;
}

function reloadEditorTab(t, active){
  const eds = $('#editors');
  const wasActive = active == null ? S.active === t.id : !!active;
  if(t._pane){ t._pane.remove(); }
  t._pane = null; t._frame = null; t._textureReady = false;
  const hit = findCardAnywhere(t.payload && t.payload.id);
  if(hit) t.payload = hit.card;
  mountEditor(t, eds);
  if(t._pane) t._pane.classList.toggle('on', wasActive);
}
function revertEditorTab(t){
  if(t._modSaving){ toast('草稿正在保存，请稍候。'); return; }
  if(t.payload?.modWorkspace && t._dirty){
    confirmDialog('放弃未保存的修改？', '恢复到最近一次保存的草稿；如果没有草稿，则回到打开画布时的纹理。不会修改模组文件。',
      '放弃未保存的修改', () => reloadEditorTab(t, true));
    return;
  }
  reloadEditorTab(t, true);
}

/* ---------------- 恢复导入时的原图 ----------------
   方块素材库 / 机械动力导入的卡在第一次进入画布时记下当时材质，
   之后无论应用/保存多少次，都可以从这里恢复。 */
function paintOriginal(t){
  if(!t || !t.payload) return null;
  const bp = t.payload.blockPaint;
  if(bp){
    const bt = S.tabs.find(x => x.id === bp.blockTab);
    if(!bt || !bt.payload) return null;
    const hit = findCardAnywhere(bt.payload.id);
    const rec = hit && hit.card && typeof blockOriginalOf === 'function'
      ? blockOriginalOf(hit.card, bp.slot) : null;
    if(!rec || typeof rec.data !== 'string') return null;
    return { kind:'block', rec, card:hit.card, bt, slot:bp.slot, name:bp.name };
  }
  const cp = t.payload.createPaint;
  if(cp){
    const hit = findCardAnywhere(cp.cardId);
    const rec = hit && hit.card && typeof createOriginalOf === 'function'
      ? createOriginalOf(hit.card, cp.slotKey) : null;
    if(!rec || typeof rec.data !== 'string') return null;
    return { kind:'create', rec, card:hit.card, slotKey:cp.slotKey, name:cp.name };
  }
  return null;
}
function resetPaintCanvas(t, orig){
  const fr = t && t._frame;
  if(!fr || !fr.contentWindow) return;
  const rec = orig.rec;
  const mcmeta = orig.kind === 'block'
    ? (rec.meta ? {animation:rec.meta} : null)
    : parseTextureMcmeta(rec.mcmeta);
  const fullW = rec.w || 16;
  const fullH = rec.h || 16;
  const size = textureFrameSize(fullW, fullH, mcmeta || {});
  const temp = {
    id:t.payload.id, name:t.payload.name,
    full:rec.data, mcmeta, texSize:size,
    anim:size.frames > 1,
    ctex:(size.frames === 1 && (size.w !== 16 || size.h !== 16)) ? {w:size.w, h:size.h} : null,
    blockPaint:t.payload.blockPaint, createPaint:t.payload.createPaint
  };
  t.payload.full = rec.data;
  t.payload.mcmeta = mcmeta;
  t.payload.texSize = size;
  t.payload.anim = size.frames > 1;
  if(temp.ctex) t.payload.ctex = temp.ctex; else delete t.payload.ctex;
  t._textureReady = false;
  /* 这里不能用 loadTextureEditor(fr, temp)：它读的是 tab.payload。直接按同样的参数调用 CT.load。 */
  try{
    const mode = size.frames > 1 ? 'anim' : ((size.w !== 16 || size.h !== 16 || t.kind === 'ctex') ? 'ctex' : 'tex');
    fr.contentWindow.CT.load({
      mode, w:size.w, h:size.h, frames:size.frames,
      full:rec.data, mcmeta,
      layerName:t.payload.name || '底图',
      onLoad:() => {
        if(t._frame !== fr) return;
        t._textureReady = true;
        clearDirty(t);
        pwPanelPost(t);
      }
    });
  }catch(e){ toast('恢复画布失败：' + (e && e.message || '未知错误')); }
}
function restorePaintOriginal(t){
  const orig = paintOriginal(t);
  if(!orig){ toast('这张画布没有记录导入时的原图'); return; }
  const target = orig.kind === 'block' ? '方块材质' : '机械动力材质';
  confirmDialog('恢复原图', '把画布和' + target + '恢复为导入时的原始纹理？当前画布内容会被覆盖。', '恢复', () => {
    try{
      if(orig.kind === 'block'){
        if(!orig.bt || !orig.bt._frame){ toast('方块标签已关闭，无法恢复'); return; }
        orig.bt._frame.contentWindow.BS.setMaterial(orig.slot, orig.rec.data, orig.rec.meta || null);
        if(orig.card && orig.card.block){
          orig.card.block.textures = orig.card.block.textures || {};
          orig.card.block.textures[orig.slot] = orig.rec.data;
          if(orig.rec.meta){
            orig.card.block.mcmeta = orig.card.block.mcmeta || {};
            orig.card.block.mcmeta[orig.slot] = orig.rec.meta;
          }else if(orig.card.block.mcmeta){
            delete orig.card.block.mcmeta[orig.slot];
          }
        }
        saveData();
        try{ saveEditorTab(orig.bt, {silent:true}); }catch(_){}
        if($('#catList')) refreshList();
      }else{
        updateCreateCardTexture(orig.card.id, orig.slotKey, orig.rec.data, orig.rec.mcmeta || null);
        const cp = t.payload.createPaint;
        const pt = cp ? S.tabs.find(x => x.id === cp.pluginTab) : null;
        if(pt && pt._pluginFrame){
          pt._pluginFrame.contentWindow.postMessage({
            __pwPluginHost:1, type:'create-texture-updated',
            data:{cardId:orig.card.id, slotKey:orig.slotKey, data:orig.rec.data, mcmeta:orig.rec.mcmeta || null}
          }, '*');
        }
      }
      resetPaintCanvas(t, orig);
      clearDirty(t);
      toast('已恢复导入时的原图');
    }catch(e){ toast('恢复失败：' + (e && e.message || '未知错误')); }
  });
}

function loadTextureEditor(fr, t){
  const card = t.payload || {};
  const mcmeta = cardTextureMcmeta(card);
  const size = card.texSize || card.ctex || {};
  const mode = card.anim || mcmeta?.animation || size.frames > 1 ? 'anim'
    : (card.ctex || t.kind === 'ctex') ? 'ctex' : t.kind === 'anim' && !card.full ? 'anim' : 'tex';
  const paintSize = card.blockPaint && card.blockPaint.size;
  try{
    fr.contentWindow.CT.load({
      mode,
      w: size.w || paintSize,
      h: size.h || paintSize,
      frames: size.frames,
      full: cardImage(card) || '',
      anim: card.animDoc,
      mcmeta,
      guide: card.guide,
      armorPreview: card.armorPreview,
      layerName: card.name || '底图',
      onLoad: () => {
        if(t._frame !== fr) return;
        if(card.modWorkspace || card._temp || card.blockPaint?.preserveLayout || t._copyCanvasMeta){
          const win = fr.contentWindow;
          const size = win.CT.getSize(), expected = card.texSize;
          if(size.w !== expected.w || size.h !== expected.h || size.frames !== expected.frames){
            toast('画布未能按原尺寸加载，已禁用保存。');
            return;
          }
          if(card.modWorkspace){
            const columns = win.sheetColumns();
            t._modRendered = columns ? win.buildStripCanvas({columns}).toDataURL('image/png') : null;
            t._modCanvasMeta = win.buildMcmeta();
          }else{
            t._copyCanvasMeta = win.buildMcmeta();
          }
        }
        t._textureReady = true;
        clearDirty(t);
        pwPanelPost(t);
      }
    });
  }catch(e){ toast('载入失败：' + (e && e.message || '未知错误')); }
}

/* ============================================================
   弹窗：新建 / 重命名
   ============================================================ */
let dlgPick = 'tex', dlgCat = null, dlgOkFn = null, dlgNameTouched = false;

function askName(title, value, onOk){
  $('#dlgTitle').innerHTML = iconSVG('tex', 14) + esc(title);
  $('#dlgBody').innerHTML =
    '<input class="dlg-input" id="dlgName" maxlength="40" spellcheck="false" value="' + esc(value || '') + '">' +
    '<div class="hintline">回车确认 · Esc 取消</div>';
  dlgOkFn = () => {
    const v = (($('#dlgName') && $('#dlgName').value) || '').trim();
    if(!v){ toast('名字不能为空'); return; }
    closeDialog();
    onOk(v);
  };
  $('#dlgOk').textContent = '确定';
  $('#dlgCancel').style.display = '';
  $('#modal').classList.add('on');
  const inp = $('#dlgName');
  inp.focus(); inp.select();
  inp.onkeydown = e => {
    if(e.key === 'Enter'){ e.preventDefault(); dlgOkFn(); }
    if(e.key === 'Escape'){ e.preventDefault(); closeDialog(); }
  };
}

function showLocalPackHelp(kind){
  const create = kind === 'create';
  $('#dlgTitle').innerHTML = iconSVG('box', 14) + (create ? ' 本地 Create 内容包' : ' 本地素材内容包');
  $('#dlgBody').innerHTML =
    '<div class="hintline" style="font-size:11.5px;line-height:1.9;text-align:left;margin:0">' +
    (create
      ? '<b>在扩展中导入</b><br>选择 Create JAR 或资源包 ZIP，成功保存后，下次打开自动恢复最近保存的包。<br><br>'
      : '<b>在素材库中导入</b><br>点击「导入 ZIP / JAR」。纹理和动画元数据会保存为本地内容包，下次打开无需原文件。<br>' +
        '可以从「已保存的内容包」筛选或移除；移除只影响素材库，不会删除原文件或已复制到工作区的卡片。<br><br>') +
    '<b>保存位置</b><br>桌面版写在应用数据目录的 <code>local/imports</code>；网页版保存在当前浏览器。不会修改原文件或上传素材。<br><br>' +
    '<b>兼容旧内容包</b><br>用 <code>准备本地素材.bat</code> 生成的 ' +
    (create ? '<code>local/create-pack.zip</code> 仍能读取。' : '<code>local/vanilla/catalog.json</code> 和原版纹理仍会显示。') +
    '</div>';
  dlgOkFn = () => closeDialog();
  $('#dlgOk').textContent = '知道了';
  $('#dlgCancel').style.display = 'none';
  $('#modal').classList.add('on');
}
function confirmDialog(title, text, okText, onOk){
  $('#dlgTitle').innerHTML = iconSVG('trash', 14) + esc(title);
  $('#dlgBody').innerHTML = '<div class="hintline" style="font-size:12.5px;line-height:1.8;margin:0">' + esc(text) + '</div>';
  dlgOkFn = () => { closeDialog(); onOk(); };
  $('#dlgOk').textContent = okText || '确定';
  $('#dlgCancel').style.display = '';
  $('#modal').classList.add('on');
}

const ENTITY_PRESETS = {
  armor: {profile:'humanoid', label:'人形盔甲', badge:'实体', meta:'人形盔甲 · 64×32 · 2 纹理', kind:'vanilla_armor'}
};

/* 新建内容弹窗的目标解析：显式大类别优先；通用入口（不带分类）优先沿用当前文件夹所属大类；
   其余使用现有默认（第一个大类）；都没有则在真正提交成功时再创建默认大类。 */
let whiteModelDlgCtx = null;
function whiteModelTargetContext(catId){
  const ws = (typeof currentWS === 'function') ? currentWS() : null;
  const cur = (typeof currentFolder === 'function') ? currentFolder() : null;
  let cat = null;
  if(catId){
    cat = (typeof findCat === 'function') ? (findCat(catId) || null) : null;
    if(!cat && typeof cats === 'function') cat = cats()[0] || null;
  }else if(cur && cur.cat){
    cat = cur.cat;
  }else if(typeof cats === 'function'){
    cat = cats()[0] || null;
  }
  const folder = (cat && cur && cur.cat && cur.cat.id === cat.id && cur.folder) ? cur.folder : null;
  return { ws, cat, folder, catId: cat ? cat.id : null };
}
function whiteModelTargetText(ctx){
  const wsPart = ctx && ctx.ws && ctx.ws.name ? ('工作区「' + ctx.ws.name + '」') : '工作区（未选择，请先新建工作区）';
  const catPart = ctx && ctx.cat && ctx.cat.name ? ('大类「' + ctx.cat.name + '」') : '大类「默认分类（创建时新建）」';
  const folderPart = ctx && ctx.folder && ctx.folder.name ? ('文件夹「' + ctx.folder.name + '」') : '文件夹（无 / 大类别根目录）';
  return '目标位置：' + wsPart + ' / ' + catPart + ' / ' + folderPart;
}
function resolveNewDialogInit(catId, opts){
  const options = (opts && typeof opts === 'object') ? opts : (typeof opts === 'string' ? { pick:opts } : {});
  const pick = (typeof options.pick === 'string' && options.pick) ? options.pick : 'tex';
  const ctx = whiteModelTargetContext(catId);
  return { pick, catId: ctx.catId, ctx };
}
function newDialogPrimaryLabel(pick){
  return pick === 'white_model' ? '选择模型文件…' : '创建';
}
function syncNewDialogPrimaryLabel(){
  const ok = $('#dlgOk');
  if(!ok) return;
  if(ok.dataset && ok.dataset.wmBusy === '1') return;
  ok.textContent = newDialogPrimaryLabel(dlgPick);
}
function openWhiteModelImportDialog(catId){
  if(typeof currentWS === 'function' && !currentWS()){
    toast('先新建一个工作区，再导入白模');
    if(typeof newWorkspace === 'function'){
      newWorkspace(() => { if(typeof openNewDialog === 'function') openNewDialog(catId || null, { pick:'white_model' }); });
    }
    return;
  }
  if(typeof openNewDialog === 'function') openNewDialog(catId || null, { pick:'white_model' });
}

function openNewDialog(catId, opts){
  const init = resolveNewDialogInit(catId, opts);
  dlgPick = init.pick; dlgNameTouched = false;
  dlgCat = init.catId;
  whiteModelDlgCtx = init.ctx;
  $('#dlgTitle').innerHTML = iconSVG('plus', 14) + '新建内容';
  const pluginEntityProfiles = (typeof PWEntityProfiles !== 'undefined') ? PWEntityProfiles.list() : [];
  const pluginEntityOptions = pluginEntityProfiles.map(profile =>
    '<div class="subopt" data-pick="ep:' + esc(profile.id) + '"><i class="sub-ico">' + iconSVG('entity', 15) + '</i><b>' +
      esc(profile.name) + '</b><span>' + profile.w + '×' + profile.h + ' · ' + profile.slots.length + ' 材质</span></div>'
  ).join('');
  $('#dlgBody').innerHTML =
    '<input class="dlg-input" id="dlgName" maxlength="40" spellcheck="false" placeholder="名称" value="新建纹理">' +
    '<div class="opt on sub-open" data-pick="tex" data-type="tex"><div class="oi">' + iconSVG('tex',16) + '</div>' +
      '<div class="ot"><b>纹理</b><span>像素贴图</span></div><span class="caret">▾</span></div>' +
    '<div class="subopts on" id="texSub">' +
      '<div class="subopt on" data-pick="tex"><i class="sub-ico">' + iconSVG('tex', 16) + '</i><b>传统纹理</b><span>16×16 贴图</span></div>' +
      '<div class="subopt" data-pick="ctex"><i class="sub-ico">' + iconSVG('grid', 16) + '</i><b>自定义纹理</b><span>自定画布宽高</span></div>' +
      '<div class="shell-res-wrap" id="ctexSize">' +
        '<div class="custom-size"><label>宽 <input type="number" id="ctexW" min="1" max="2048" value="16"></label>' +
        '<label>高 <input type="number" id="ctexH" min="1" max="2048" value="16"></label><span class="hint">像素</span><span class="hq" data-help="自定义纹理的画布宽高，范围 1–2048 像素（支持 16×16 到 1920×1080 等任意尺寸）；创建后在编辑器内也可随时调整大小或旋转翻转。">?</span></div>' +
        '<div class="shell-presets" id="ctexPresets">' +
          '<button type="button" class="shell-pill on" data-w="16" data-h="16">16 × 16</button>' +
          '<button type="button" class="shell-pill" data-w="32" data-h="32">32 × 32</button>' +
          '<button type="button" class="shell-pill" data-w="64" data-h="64">64 × 64</button>' +
          '<button type="button" class="shell-pill" data-w="128" data-h="128">128 × 128</button>' +
          '<button type="button" class="shell-pill" data-w="256" data-h="256">256 × 256</button>' +
          '<button type="button" class="shell-pill" data-w="512" data-h="512">512 × 512</button>' +
          '<button type="button" class="shell-pill" data-w="1920" data-h="1080">1920 × 1080</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="opt" data-pick="anim"><div class="oi">' + iconSVG('anim',16) + '</div>' +
      '<div class="ot"><b>动画</b><span>16 帧（16×256），可改帧数</span></div></div>' +
    '<div class="opt" data-pick="block" data-type="block"><div class="oi">' + iconSVG('box',16) + '</div>' +
      '<div class="ot"><b>方块</b><span>MC 方块模型 · 材质列表 + 3D 预览</span></div><span class="caret">▾</span></div>' +
    '<div class="subopts" id="blockSub">' +
      '<div class="subopt on" data-pick="block"><i class="sub-ico">' + iconSVG('box', 16) + '</i><b>普通方块</b><span>模型 + 材质 + 3D</span></div>' +
      '<div class="subopt" data-pick="composite"><i class="sub-ico">' + iconSVG('grid', 16) + '</i><b>复合纹理方块</b><span>5 张连接纹理 8×8</span></div>' +
    '</div>' +
    '<div class="opt" data-pick="entity" data-type="entity"><div class="oi">' + iconSVG('entity',16) + '</div>' +
      '<div class="ot"><b>实体</b><span>人形盔甲 / 导入白模 / 装备</span></div><span class="caret">▾</span></div>' +
    '<div class="subopts" id="entitySub">' +
      '<div class="subopt on" data-pick="armor"><i class="sub-ico">' + iconSVG('entity', 15) + '</i><b>人形盔甲</b><span>64×32 · 2 张</span></div>' +
      '<div class="subopt" data-pick="white_model"><i class="sub-ico">' + iconSVG('entity', 15) + '</i><b>导入白模</b><span>.bbmodel / .geo.json</span></div>' +
      pluginEntityOptions +
    '</div>' +
    whiteModelDialogHintHTML(init.ctx) +
    '<div class="opt" data-pick="folder"><div class="oi">' + iconSVG('folder',16) + '</div>' +
      '<div class="ot"><b>文件夹</b><span>在大类别里再分一层</span></div></div>' +
    '<div class="opt" data-pick="import"><div class="oi">' + iconSVG('box',16) + '</div>' +
      '<div class="ot"><b>导入 PNG</b><span>按 高÷宽 自动判定帧数</span></div></div>' +
    '<label class="checkline"><input type="checkbox" id="dlgOpen" checked>创建后立即打开</label>';
  const nameInp = $('#dlgName');
  if(nameInp) nameInp.addEventListener('input', () => { dlgNameTouched = true; });
  const setPick = pick => {
    dlgPick = pick;
    const isEntity = !!ENTITY_PRESETS[pick] || pick === 'entity' || pick === 'white_model' || pick.startsWith('ep:');
    const parent = pick === 'ctex' ? 'tex' : isEntity ? 'entity' : pick === 'composite' ? 'block' : pick;
    $$('#dlgBody .opt').forEach(o => {
      const on = o.dataset.pick === pick || o.dataset.pick === parent;
      o.classList.toggle('on', on);
    });
    $$('#dlgBody .subopt').forEach(s => s.classList.toggle('on', s.dataset.pick === pick));
    const cs = $('#ctexSize');
    if(cs) cs.classList.toggle('on', pick === 'ctex');
    const wmHint = $('#wmHint');
    if(wmHint) wmHint.classList.toggle('on', pick === 'white_model');
    if(!dlgNameTouched && nameInp){
      const map = { tex:'新建纹理', ctex:'新建自定义纹理', anim:'新建动画', block:'新建方块',
        composite:'新建复合纹理方块', folder:'新建文件夹' };
      if(ENTITY_PRESETS[pick]) map[pick] = '新建' + ENTITY_PRESETS[pick].label;
      if(pick === 'white_model') map[pick] = '新建白模';
      if(pick.startsWith('ep:')){
        const ep = PWEntityProfiles.get(pick.slice(3));
        if(ep) map[pick] = '新建' + ep.name;
      }
      if(map[pick]) nameInp.value = map[pick];
    }
    syncNewDialogPrimaryLabel();
  };
  $$('#dlgBody .opt').forEach(o => o.onclick = () => {
    if(o.dataset.type){
      const sub = o.dataset.type === 'tex' ? $('#texSub')
        : o.dataset.type === 'block' ? $('#blockSub') : $('#entitySub');
      const open = !sub.classList.contains('on');
      $$('#dlgBody .subopts').forEach(s => s.classList.toggle('on', s === sub && open));
      $$('#dlgBody .opt[data-type]').forEach(x => x.classList.toggle('sub-open', x === o && open));
      if(open){
        if(o.dataset.type === 'tex') setPick(dlgPick === 'ctex' ? 'ctex' : 'tex');
        else if(o.dataset.type === 'block') setPick(dlgPick === 'composite' ? 'composite' : 'block');
        else setPick('armor');
      }
      return;
    }
    $$('#dlgBody .subopts').forEach(s => s.classList.remove('on'));
    $$('#dlgBody .opt[data-type]').forEach(x => x.classList.remove('sub-open'));
    setPick(o.dataset.pick);
  });
  $$('#dlgBody .subopt').forEach(s => s.onclick = e => { e.stopPropagation(); setPick(s.dataset.pick); });
  const syncCtexPills = () => {
    const w = +($('#ctexW') && $('#ctexW').value) || 0, h = +($('#ctexH') && $('#ctexH').value) || 0;
    $$('#ctexPresets .shell-pill').forEach(p => p.classList.toggle('on', +p.dataset.w === w && +p.dataset.h === h));
  };
  $$('#ctexPresets .shell-pill').forEach(p => p.onclick = () => {
    if($('#ctexW')) $('#ctexW').value = p.dataset.w;
    if($('#ctexH')) $('#ctexH').value = p.dataset.h;
    syncCtexPills();
  });
  if($('#ctexW')) $('#ctexW').addEventListener('input', syncCtexPills);
  if($('#ctexH')) $('#ctexH').addEventListener('input', syncCtexPills);
  const expandPick = pick => {
    const isEntity = !!ENTITY_PRESETS[pick] || pick === 'entity' || pick === 'white_model' || pick.startsWith('ep:');
    const type = (pick === 'tex' || pick === 'ctex') ? 'tex' : isEntity ? 'entity'
      : (pick === 'block' || pick === 'composite') ? 'block' : '';
    $$('#dlgBody .subopts').forEach(s => s.classList.toggle('on', !!type && s.id === type + 'Sub'));
    $$('#dlgBody .opt[data-type]').forEach(x => x.classList.toggle('sub-open', !!type && x.dataset.type === type));
  };
  const okBtn = $('#dlgOk');
  if(okBtn){ okBtn.disabled = false; if(okBtn.dataset) delete okBtn.dataset.wmBusy; }
  expandPick(init.pick);
  setPick(init.pick);
  dlgOkFn = doCreate;
  syncNewDialogPrimaryLabel();
  $('#dlgCancel').style.display = '';
  $('#modal').classList.add('on');
  paintIcons($('#modal'));
}
function clearWhiteModelDialogBusy(){
  const ok = $('#dlgOk');
  if(!ok) return;
  if(ok.dataset && ok.dataset.wmBusy === '1'){
    delete ok.dataset.wmBusy;
    ok.disabled = false;
    syncNewDialogPrimaryLabel();
  }
}
function closeDialog(){
  if(whiteModelPickReq){
    whiteModelPickReq.cancelled = true;
    whiteModelPickReq = null;
  }
  whiteModelDlgCtx = null;
  $('#modal').classList.remove('on');
  if($('#dlgOk')) $('#dlgOk').style.display = '';
  if($('#dlgCancel')) $('#dlgCancel').textContent = '取消';
  clearWhiteModelDialogBusy();
}

/* ---------------- 新建内容 → 实体 → 导入白模：直接选择模型文件并建卡 ---------------- */
const WHITE_MODEL_MAX_BYTES = 24 * 1024 * 1024;
const WHITE_MODEL_HINT_TITLE = '仅支持 Blockbench .bbmodel 与 Bedrock .geo.json · 建议优先 .bbmodel';
const WHITE_MODEL_HINT_LINES = '仅静态 rest 姿态（不播放动画）· 仅单图集（1 张贴图）· 文件 ≤ 24 MB · 方块 ≤ 4000 · 贴图 ≤ 2048×2048';
let whiteModelPickReq = null;
function whiteModelDialogHintHTML(targetCtx){
  return '<div id="wmHint" class="wm-hint">' +
    '<b>' + WHITE_MODEL_HINT_TITLE + '</b>' +
    '<span>' + WHITE_MODEL_HINT_LINES + '</span>' +
    '<span id="wmTarget" class="wm-target">' + esc(whiteModelTargetText(targetCtx)) + '</span>' +
    '<span id="wmStatus" class="wm-status" data-kind="info">选择文件后才会创建卡片；取消或失败不会清空输入，可再次点击「选择模型文件…」重试。</span>' +
  '</div>';
}
function whiteModelBaseName(fileName){
  let n = String(fileName || '').replace(/\.geo\.json$/i, '').replace(/\.(bbmodel|json)$/i, '').trim();
  n = n.replace(/[\\/:*?"<>|]/g, '_').slice(0, 28);
  return n || '白模';
}
function setWhiteModelDialogStatus(text, kind){
  const el = $('#wmStatus');
  if(!el) return;
  el.textContent = text || '';
  el.dataset.kind = kind || 'info';
}
function setWhiteModelDialogBusy(busy){
  const ok = $('#dlgOk');
  if(!ok) return;
  if(busy){
    ok.dataset.wmBusy = '1';
    ok.disabled = true;
    ok.style.display = '';
    ok.textContent = '解析中…';
  }else if(ok.dataset && ok.dataset.wmBusy === '1'){
    delete ok.dataset.wmBusy;
    ok.disabled = false;
    syncNewDialogPrimaryLabel();
  }
}
function whiteModelDialogAvailable(){
  const modal = $('#modal');
  return !!(modal && modal.classList.contains('on') && $('#wmStatus'));
}
function pickWhiteModelFile(name, open, ctx){
  let inp = document.getElementById('whiteModelPick');
  if(!inp){
    inp = document.createElement('input');
    inp.type = 'file';
    inp.id = 'whiteModelPick';
    inp.accept = '.bbmodel,.geo.json,.json,application/json';
    inp.hidden = true;
    document.body.appendChild(inp);
  }
  if(whiteModelPickReq) whiteModelPickReq.cancelled = true;
  const c = ctx || {};
  const req = {
    name, open,
    ws:c.ws || null, cat:c.cat || null, folder:c.folder || null,
    catId:c.catId || (c.cat && c.cat.id) || null,
    createdDefaultCat:null, defaultCatList:null, commitTarget:null, cancelled:false
  };
  whiteModelPickReq = req;
  inp.value = '';
  setWhiteModelDialogStatus('请选择 .bbmodel / .geo.json 文件；取消不会建卡，输入会保留，可再次点击「选择模型文件…」重试。', 'info');
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    if(!f || whiteModelPickReq !== req) return;
    await runWhiteModelImport(f, req);
  };
  inp.oncancel = () => {
    if(whiteModelPickReq !== req) return;
    whiteModelPickReq = null;
    if(whiteModelDialogAvailable()){
      setWhiteModelDialogStatus('已取消文件选择：未创建卡片，输入已保留；可再次点击「选择模型文件…」重试。', 'warn');
    }
  };
  inp.click();
}
function resolveWhiteModelCommitTarget(req){
  if(!req || !req.ws) return { ok:false, reason:'原工作区不存在' };
  const ws = req.ws;
  if(typeof WS !== 'undefined' && Array.isArray(WS) && WS.indexOf(ws) < 0){
    return { ok:false, reason:'原工作区已删除或移出' };
  }
  try{
    if(typeof currentWS === 'function' && currentWS() !== ws) return { ok:false, reason:'原工作区已切换' };
  }catch(_){ return { ok:false, reason:'原工作区不可用' }; }
  if(!Array.isArray(ws.cats)) return { ok:false, reason:'原工作区分类不可用' };
  if(req.cat){
    if(ws.cats.indexOf(req.cat) < 0) return { ok:false, reason:'原大类已删除或移动' };
    if(!Array.isArray(req.cat.cards)) return { ok:false, reason:'原大类内容列表不可用' };
    if(req.folder){
      if(req.cat.cards.indexOf(req.folder) < 0 || req.folder.type !== 'folder' || !Array.isArray(req.folder.cards)){
        return { ok:false, reason:'原文件夹已删除或移动' };
      }
      return { ok:true, target:req.folder, createdDefaultCat:null };
    }
    return { ok:true, target:req.cat, createdDefaultCat:null };
  }
  let cat = ws.cats[0] || null;
  let created = null;
  if(!cat){
    cat = { id:uidWs(), name:'默认', open:true, cards:[] };
    ws.cats.push(cat);
    created = cat;
  }
  if(!Array.isArray(cat.cards)) return { ok:false, reason:'默认大类内容列表不可用' };
  return { ok:true, target:cat, createdDefaultCat:created };
}
function rollbackWhiteModelCard(req, card){
  const target = req && req.commitTarget;
  if(target && Array.isArray(target.cards)){
    const i = target.cards.indexOf(card);
    if(i >= 0) target.cards.splice(i, 1);
  }
  const dc = req && req.createdDefaultCat;
  const list = req && req.defaultCatList;
  if(dc && Array.isArray(list)){
    const j = list.indexOf(dc);
    if(j >= 0) list.splice(j, 1);
  }
  if(req){ req.createdDefaultCat = null; req.defaultCatList = null; }
}
async function runWhiteModelImport(file, req){
  if(!req || whiteModelPickReq !== req) return false;
  setWhiteModelDialogBusy(true);
  setWhiteModelDialogStatus('正在解析白模…（失败不会修改已有内容）', 'info');
  const res = await createWhiteModelCard(file, req);
  if(whiteModelPickReq !== req) return false;
  whiteModelPickReq = null;
  setWhiteModelDialogBusy(false);
  if(!whiteModelDialogAvailable()) return false;
  if(res && res.ok){
    closeDialog();
    toast('已导入白模：' + res.card.name + ' · ' + res.card.armor.custom.w + '×' + res.card.armor.custom.h);
    return true;
  }
  if(res && res.cancelled){
    setWhiteModelDialogStatus('已取消导入：未创建卡片，输入已保留；可再次点击「选择模型文件…」重试。', 'warn');
    return false;
  }
  const err = (res && res.error) || '未知错误';
  setWhiteModelDialogStatus('导入失败：' + err + '。未创建卡片，输入已保留；请检查格式/限制后再次点击「选择模型文件…」重试。', 'err');
  toast('导入白模失败：' + err);
  return false;
}
async function createWhiteModelCard(file, req){
  let fr = null;
  try{
    if(!file) throw new Error('没有选择文件');
    if(file.size > WHITE_MODEL_MAX_BYTES) throw new Error('文件超过 24 MB');
    const text = await new Promise((resolve, reject) => {
      const rd = new FileReader();
      rd.onload = () => resolve(String(rd.result || ''));
      rd.onerror = () => reject(new Error('读取文件失败'));
      rd.readAsText(file);
    });
    const src = embedSource('entity');
    if(!src) throw new Error('实体编辑器资源缺失');
    fr = document.createElement('iframe');
    fr.setAttribute('aria-hidden', 'true');
    fr.style.cssText = 'position:fixed;left:-10000px;top:-10000px;width:1024px;height:768px;visibility:hidden;pointer-events:none;border:0';
    fr.srcdoc = src;
    document.body.appendChild(fr);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('白模解析器加载超时')), 10000);
      fr.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once:true });
    });
    const w = fr.contentWindow;
    if(!w || !w.ES || typeof w.ES.importModelText !== 'function') throw new Error('白模解析器未就绪');
    const ok = await w.ES.importModelText(file.name || 'white_model.bbmodel', text);
    if(!ok) return { ok:false, error:'导入被取消', cancelled:true };
    const snap = w.ES.snapshot();
    if(!snap || !snap.armor || !snap.armor.custom) throw new Error('没有生成白模数据');
    if(req.cancelled) return { ok:false, error:'导入已取消', cancelled:true };
    const fallback = whiteModelBaseName(file.name);
    const typed = (req.name || '').trim();
    const cardName = (typed && typed !== '新建白模' && typed !== '新建人形盔甲') ? typed : fallback;
    const card = {
      id:'n' + Date.now().toString(36), name:cardName,
      meta:(snap.meta || '白模') + ' · 刚刚', badge:'实体', type:'item',
      armor:snap.armor, thumb:snap.thumb
    };
    const resolved = resolveWhiteModelCommitTarget(req);
    if(!resolved.ok) throw new Error(resolved.reason);
    const target = resolved.target;
    if(resolved.createdDefaultCat){
      req.createdDefaultCat = resolved.createdDefaultCat;
      req.defaultCatList = Array.isArray(req.ws.cats) ? req.ws.cats : null;
    }
    req.commitTarget = target;
    target.cards.unshift(card);
    if(!saveData()){
      rollbackWhiteModelCard(req, card);
      throw new Error('保存失败（本地存储不可用或空间不足）');
    }
    if(req.open){
      touchRecent(card);
      newTab('entity', card.name, card);
    }else{
      refreshList();
    }
    return { ok:true, card };
  }catch(e){
    return { ok:false, error:String((e && e.message) || e || '未知错误') };
  }finally{
    if(fr) fr.remove();
  }
}
function whiteModelCleanError(msg){
  return String(msg == null ? '' : msg)
    .replace(/^白模导入失败[：:]\s*/, '')
    .replace(/^白模文件/, '文件')
    .replace(/[。；;]+$/, '');
}
function wireWhiteModelWorkshop(fr, t){
  try{
    if(!fr || !t || t.kind !== 'entity') return false;
    const d = fr.contentDocument, w = fr.contentWindow;
    if(!d || !w || !w.ES) return false;
    if(d.getElementById('pwWmNote')) return true;
    if(typeof w.importModelFile !== 'function') return false;
    const note = d.createElement('div');
    note.id = 'pwWmNote';
    note.className = 'pw-wm-note';
    const head = d.createElement('div');
    head.className = 'pw-wm-head';
    head.textContent = '导入白模：' + WHITE_MODEL_HINT_TITLE;
    const lines = d.createElement('div');
    lines.className = 'pw-wm-lines';
    lines.textContent = WHITE_MODEL_HINT_LINES;
    const status = d.createElement('div');
    status.id = 'pwWmStatus';
    status.className = 'pw-wm-status';
    status.dataset.kind = 'info';
    status.textContent = '导入失败或取消不会改变当前模型与草稿；可在「导入白模」按钮或拖入文件重试。';
    note.appendChild(head); note.appendChild(lines); note.appendChild(status);
    const layout = d.querySelector('.layout');
    const tb = d.querySelector('.tb');
    if(layout && layout.parentElement) layout.parentElement.insertBefore(note, layout);
    else if(tb && tb.parentElement) tb.parentElement.insertBefore(note, tb.nextSibling);
    else if(d.body) d.body.insertBefore(note, d.body.children[0] || null);
    else return false;
    const setStatus = (kind, text) => {
      status.dataset.kind = kind || 'info';
      status.textContent = text || '';
    };
    const btn = d.getElementById('btnModelImport');
    if(btn && typeof btn.addEventListener === 'function'){
      btn.addEventListener('click', () => {
        setStatus('info', '请选择 .bbmodel / .geo.json 文件；取消不会改变当前模型与草稿，可再次点击「导入白模」重试。');
      });
    }
    const fileInput = d.getElementById('fileModel');
    if(fileInput && typeof fileInput.addEventListener === 'function'){
      fileInput.addEventListener('change', () => {
        setStatus('info', '正在解析白模…（失败不会改变当前模型与草稿）');
      });
      fileInput.addEventListener('cancel', () => {
        setStatus('warn', '已取消文件选择：当前模型与草稿未改变；可再次点击「导入白模」或拖入文件重试。');
      });
    }
    if(typeof w.ES.setModelImportListener === 'function'){
      w.ES.setModelImportListener(result => {
        try{
          if(result && result.ok){
            setStatus('ok', '已导入白模；当前内容已更新，可继续绘画或再次导入。');
          }else if(result && result.cancelled){
            setStatus('warn', '已取消导入：当前模型与草稿未改变；可再次点击「导入白模」或拖入文件重试。');
          }else{
            const detail = result && (result.error || result.message)
              ? ('：' + whiteModelCleanError(result.error || result.message)) : '';
            setStatus('err', '导入失败' + detail + '；当前模型与草稿未改变，可按原入口重试。');
          }
        }catch(_){}
      });
    }else{
      setStatus('warn', '实体导入结果回调不可用；导入失败不会改变当前模型与草稿。');
    }
    return true;
  }catch(_){ return false; }
}

function doCreate(){
  const name = (($('#dlgName') && $('#dlgName').value.trim()) || '新建内容');
  const open = !!($('#dlgOpen') && $('#dlgOpen').checked);

  if(dlgPick === 'import'){ closeDialog(); $('#filePick').click(); return; }
  if(dlgPick === 'white_model'){
    if(!currentWS()){ closeDialog(); toast('先新建一个工作区'); return; }
    let ctx = whiteModelDlgCtx;
    if(!ctx || !ctx.ws) ctx = whiteModelTargetContext(dlgCat);
    pickWhiteModelFile(name, open, ctx);
    return;
  }

  if(!currentWS()){ closeDialog(); toast('先新建一个工作区'); return; }
  if(!cats().length) cats().push({ id: uidWs(), name: '默认', open: true, cards: [] });

  const cat = findCat(dlgCat) || cats()[0];
  if(!cat){ closeDialog(); toast('先新建一个大类别'); return; }
  const cur = currentFolder();
  if(dlgPick === 'folder' && cur){
    closeDialog();
    toast('文件夹不能嵌套；请先返回大类别再新建');
    return;
  }
  const target = (cur && cur.cat.id === cat.id) ? cur.folder : cat;

  let card;
  if(dlgPick === 'folder'){
    card = { id:'f' + Date.now().toString(36), name, meta:'文件夹 · 0 项', badge:'文件夹', type:'folder', cards:[] };
  } else if(dlgPick === 'ctex'){
    const w = Math.max(1, Math.min(2048, parseInt(($('#ctexW') && $('#ctexW').value) || '16', 10) || 16));
    const h = Math.max(1, Math.min(2048, parseInt(($('#ctexH') && $('#ctexH').value) || '16', 10) || 16));
    card = { id:'n' + Date.now().toString(36), name, meta:w + '×' + h + ' · 自定义',
      badge:'纹理', type:'item', ctex:{w, h} };
  } else {
    const isAnim = dlgPick === 'anim';
    const isBlock = dlgPick === 'block';
    const isComposite = dlgPick === 'composite';
    const preset = ENTITY_PRESETS[dlgPick] || null;
    const pluginProfile = dlgPick.startsWith('ep:') ? PWEntityProfiles.get(dlgPick.slice(3)) : null;
    card = { id:'n' + Date.now().toString(36), name,
      meta:preset ? preset.meta : pluginProfile ? (pluginProfile.name + ' · ' + pluginProfile.w + '×' + pluginProfile.h + ' · ' + pluginProfile.slots.length + ' 材质') : isComposite ? '复合纹理 · 8×8 · 5 源' : '刚刚',
      badge: (isBlock || isComposite) ? '方块' : preset ? preset.badge : pluginProfile ? (pluginProfile.badge || '实体') : isAnim ? '动画' : '纹理',
      anim: isAnim, type:'item' };
    if(isBlock) card.block = {model:'cube_all', textures:{}};
    if(isComposite) card.composite = {kind:'sedna8', size:16, sources:[null,null,null,null,null]};
    if(pluginProfile){
      card.armor = {kind:pluginProfile.kind || 'entity_equipment', profile:pluginProfile.id, textures:{}};
    }else if(preset){
      card.armor = {kind:preset.kind || 'entity_equipment', profile:preset.profile, textures:{}};
      card.badge = preset.profile === 'humanoid' ? '实体' : preset.label;
    }
  }
  target.cards.unshift(card);
  saveData();
  closeDialog();
  if(open && dlgPick !== 'folder'){
    touchRecent(card);
    newTab(card.ctex ? 'ctex' : card.composite ? 'composite' : card.block ? 'block'
      : card.armor ? 'entity' : card.anim ? 'anim' : 'tex', card.name, card);
    return;
  }
  refreshList();
  toast('已创建');
}

/* ---------------- 设置 / 关于 ---------------- */
function themeSectionHTML(){
  return '<div class="set-theme" id="setTheme">' +
    '<div class="set-theme-cur" id="themeCur"><span class="tchips"></span><b></b>' +
      '<span class="mini">主题</span><span class="hq" data-help="主题只改变界面的主色 / 选中色，不会改贴图或方块像素。设置会跟着本地数据一起保存。">?</span><span class="caret">▾</span></div>' +
    '<div class="theme-list" id="themeList"></div></div>';
}
function renderThemePicker(){
  const cur = THEMES.find(t => t.id === S.theme) || THEMES[0];
  const head = $('#themeCur');
  if(head){
    head.querySelector('.tchips').innerHTML = cur.c.map(c => `<i style="background:${c}"></i>`).join('');
    head.querySelector('b').textContent = cur.name;
  }
  const list = $('#themeList');
  if(!list) return;
  list.innerHTML = THEMES.map(t => `<div class="theme-row ${t.id === S.theme ? 'on' : ''}" data-th="${t.id}">
    <span class="tchips">${t.c.map(c => `<i style="background:${c}"></i>`).join('')}</span>
    <span class="tname">${t.name}</span>${t.id === S.theme ? '<span class="tick">✓</span>' : ''}</div>`).join('');
  list.querySelectorAll('[data-th]').forEach(el => el.onclick = () => {
    applyTheme(el.dataset.th);
    renderThemePicker();
    toast('已切换主题：' + THEMES.find(x => x.id === el.dataset.th).name);
  });
}
function installRowHTML(){
  const can = !!window._installPrompt;
  return '<div class="opt" data-set="install"><div class="oi">' + iconSVG('plus',16) + '</div>' +
    '<div class="ot"><b>添加到手机</b><span>' + (can ? '点击安装到主屏幕 / 桌面' : '需 https 或 localhost') + '</span>' +
    '<i class="ost">' + (can ? '浏览器已准备就绪' : 'Edge 菜单 → 添加到手机 / 安装应用') + '</i></div>' +
    '<span class="hq" data-help="安装需要 https 或 localhost，并且浏览器支持 PWA。手机 Edge / Chrome 打开后点菜单里的「添加到手机」或「安装应用」；桌面 Edge 可以用「发送到设备」。">?</span></div>';
}
function openSettings(){
  $('#dlgTitle').innerHTML = iconSVG('gear', 14) + '设置';
  $('#dlgBody').innerHTML = (typeof PWTutorial !== 'undefined' ? PWTutorial.settingsRowHTML() : '') +
    (typeof PWShortcuts !== 'undefined' ? PWShortcuts.settingsRowHTML() : '') +
    (typeof PWPlugins !== 'undefined' ? PWPlugins.settingsRowHTML() : '') +
    (typeof PWUpdates !== 'undefined' ? PWUpdates.rowHTML() : '') +
    '<div class="opt" data-set="external-agent"><div class="oi">' + iconSVG('ai',16) + '</div>' +
      '<div class="ot"><b>外部 Agent / MCP</b><span>配对本机客户端，读取当前纹理并生成候选</span></div></div>' +
    (typeof PWAgent !== 'undefined' && PWExtensions.isEnabled('ai-assistant') ? PWAgent.settingsRowHTML() : '') +
    (typeof PWExtensions !== 'undefined' ? PWExtensions.settingsHTML() : '') +
    themeSectionHTML() + installRowHTML() +
    '<label class="opt set-recent" for="setRecentColors"><span class="oi">' + iconSVG('palette',16) + '</span>' +
      '<span class="ot"><b>最近颜色</b></span>' +
      '<select id="setRecentColors"><option value="persistent">跨重启保留</option>' +
      '<option value="session">仅本次运行保留</option><option value="off">不记录</option></select></label>' +
    (typeof PWDownloads !== 'undefined' ? PWDownloads.settingsRowHTML() : '') +
    '<div class="opt" data-set="export"><div class="oi">' + iconSVG('box',16) + '</div>' +
      '<div class="ot"><b>导出数据</b><span>把所有工作区 / 回收站存成 JSON 备份</span></div></div>' +
    '<div class="opt" data-set="import"><div class="oi">' + iconSVG('folder',16) + '</div>' +
      '<div class="ot"><b>导入数据</b><span>从备份 JSON 恢复（会覆盖当前数据）</span></div></div>' +
    '<div class="opt" data-set="empty"><div class="oi">' + iconSVG('trash',16) + '</div>' +
      '<div class="ot"><b>清空回收站</b><span>彻底删除回收站里的内容</span></div></div>';
  dlgOkFn = null;
  $('#dlgOk').textContent = '关闭';
  $('#dlgCancel').style.display = 'none';
  $('#modal').classList.add('on');
  renderThemePicker();
  if(typeof PWExtensions !== 'undefined') PWExtensions.bindSettings($('#dlgBody'));
  const body = $('#dlgBody');
  if(typeof PWDownloads !== 'undefined') PWDownloads.mount(body);
  const recentMode = body.querySelector('#setRecentColors');
  recentMode.value = PWRecentColors.config().mode;
  recentMode.onchange = () => PWRecentColors.setMode(recentMode.value);
  const tutRow = body.querySelector('[data-set="tutorial"]');
  if(tutRow && typeof PWTutorial !== 'undefined') tutRow.onclick = () => { closeDialog(); PWTutorial.openManual(); };
  const scRow = body.querySelector('[data-set="shortcuts"]');
  if(scRow && typeof PWShortcuts !== 'undefined') scRow.onclick = () => { closeDialog(); PWShortcuts.openShortcutCenter(); };
  const plRow = body.querySelector('[data-set="plugins"]');
  if(plRow && typeof PWPlugins !== 'undefined') plRow.onclick = () => { closeDialog(); PWPlugins.openPluginCenter(); };
  const upRow = body.querySelector('[data-set="update"]');
  if(upRow && typeof PWUpdates !== 'undefined') upRow.onclick = () => PWUpdates.checkAndShow();
  const extAgentRow = body.querySelector('[data-set="external-agent"]');
  extAgentRow.onclick = () => { closeDialog(); PWBridge.openModal(); };
  const agRow = body.querySelector('[data-set="agent"]');
  if(agRow && typeof PWAgent !== 'undefined') agRow.onclick = () => { closeDialog(); PWAgent.openConfig(); };
  body.querySelector('[data-ext-toggle="ai-assistant"]')?.addEventListener('change', () => openSettings());
  $('#themeCur').onclick = () => $('#setTheme').classList.toggle('open');
  body.querySelector('[data-set="export"]').onclick = () => { closeDialog(); exportData(); };
  body.querySelector('[data-set="import"]').onclick = () => { closeDialog(); $('#dataPick').click(); };
  body.querySelector('[data-set="empty"]').onclick = () => {
    closeDialog();
    confirmDialog('清空回收站', '回收站里的 ' + TRASH.length + ' 项会被彻底删除，不能恢复。', '清空', () => {
      TRASH = []; saveData(); renderWorkspaces();
      const t = activeTab();
      if(t && t.kind === 'trash') renderContent();
      renderStatus(); toast('回收站已清空');
    });
  };
  body.querySelector('[data-set="install"]').onclick = async () => {
    if(window._installPrompt){
      try{
        window._installPrompt.prompt();
        const r = await window._installPrompt.userChoice;
        if(r && r.outcome === 'accepted') toast('已添加到手机');
        else toast('已取消安装');
      }catch(e){}
      window._installPrompt = null;
      closeDialog();
    } else {
      closeDialog();
      confirmDialog('添加到手机',
        '用手机 Edge / Chrome 打开本页面（https 或 localhost），点右上菜单 →「添加到手机」或「安装应用」。\n\n桌面 Edge 可以用「发送到设备」把页面发到手机；需要 manifest 和 https 才能出现安装提示。',
        '知道了', () => {});
    }
  };
  paintIcons($('#modal'));
}
function openAbout(){
  $('#dlgTitle').innerHTML = iconSVG('home', 14) + '关于';
  $('#dlgBody').innerHTML =
    '<div class="hintline" style="font-size:12.5px;line-height:1.9;margin:0">' +
    '<b>像素工坊</b> v' + APP_VERSION + '<br>' +
    '纹理 / 动画贴图的收纳与绘制。数据保存在本机浏览器（localStorage），不上传。<br><br>' +
    '常用操作：双击卡片打开编辑器 · 右键重命名 / 删除 · 拖入 PNG 直接导入 · 编辑器顶栏「保存回仓库」<br><br>' +
    '1.0.0：官方扩展「GIF 导出」「MC 方块素材库」· 方块编辑器支持动态纹理逐帧播放 · 原版方块 3D 化导入工作区 · 教程与首次启动引导<br>' +
    '0.18.0：传统纹理 / 自定义纹理 / 动画纹理统一可停靠编辑器布局 · 面板拖拽合并标签组 / 折叠 / 小窗口弹出缩放 · 画布绘画网格配置 · 顶栏 ⋯ 按钮显隐自定义 · 统一中性灰界面 · 桌面端（Tauri）<br>' +
    '0.17.0：AI 助手（接入你的大模型 API key）· 工具化换色 / 材质色阶变种 / 像素绘制 / 资源包导出 · 本地 LLM 代理与同意门控<br>' +
    '0.16.1：修复原生取色器弹窗 · Blockbench / Endesga 默认色板 · 变种工坊 6 色阶与自定义增删 · 一键换色材质色卡<br>' +
    '0.16.0：本地素材内容包（Create / 原版）· Create 多分支与 OBJ/MTL 3D 预览 · 旋转缩放与可拉伸预览 · 一键启动脚本<br>' +
    '0.15.0：彩色渐变叠加支持 2–8 个自定义色标并自动保存 · 设置新增 GitHub 检查更新<br>' +
    '0.14.1：动画播放插帧预览（相邻帧线性混合，跟随 .mcmeta interpolate）<br>' +
    '0.14.0：素材库（原版 / 模组纹理参考、ZIP/JAR 导入、参考图）<br>' +
    '0.13.0：可选插件框架 · 扩展中心 · GitHub / 本地 ZIP 安装 · 机械动力方块扩展<br>' +
    '0.12.0：快捷键注册表 · 独立快捷键中心 · 速查卡 · 编辑器键位徽标实时同步<br>' +
    '0.11.0：工具模块化注册表（内置扩展可启停）· 变种工坊（明度→材质色阶、批量矩阵、ZIP）<br>' +
    '0.10.1：资源包路径清理 · 多选删除边界 · 移动端安全区修正<br>' +
    '0.10.0：多选导出资源包 ZIP · 复合整图导入自动拆 5 面 · 狼铠/马铠/鹦鹉螺铠/恶魂挽具/鞘翅 · 智能 ZIP 导入 · 仓库素材选择器 · 安卓长按与安全区<br>' +
    '0.9.0：编辑器内部面板拖宽/跳转/拖动换栏 · 移除重复绘画右栏<br>' +
    '0.8.0：中央参照画布（并排对比 / 点击取色）· 画布底色改中性灰<br>' +
    '0.6.0：左右侧栏面板组 · 宽度拖拽/复位 · 快捷栏 · 手机面板切换 · Ctrl+B 快捷键<br>' +
    '0.5.0：新增「一键换色」工具（自动配色 / 实时预览 / 色卡 / 聚类 / 撤销 / 导出 PNG）<br>' +
    '0.4.2：修复尺寸切换按钮与设置 / 关于关闭按钮无响应<br>' +
    '0.4.1：复合方块 3D 改为外轮廓连接边框（1×1×1 / 2×2×1 / 3×3×1）<br>' +
    '0.4.0：方块新增复合纹理子类型（Sedna 8×8 拼接 + 3D）<br>' +
    '0.3.1：笔刷自由尺寸 · 纹理编辑器通用色卡<br>' +
    '0.3.0：新增实体内容类 · 原版盔甲（64×32 双层 3D 预览）<br>' +
    '0.2.1：帮助按钮样式统一 · 长说明收进「?」<br>' +
    '0.2.0：主题移入设置 · 颜色/调色板拆分 · 自定义纹理 · 手机安装 · 新内容变体' +
    '</div>' +
    '<div style="display:flex;gap:8px;margin-top:10px">' +
      '<button type="button" class="btn sm pri" id="aboutOpenTut">打开使用教程</button>' +
      '<button type="button" class="btn sm" id="aboutOpenTour">5 步简易引导</button>' +
    '</div>';
  dlgOkFn = null;
  $('#dlgOk').textContent = '知道了';
  $('#dlgCancel').style.display = 'none';
  $('#modal').classList.add('on');
  if($('#aboutOpenTut')) $('#aboutOpenTut').onclick = () => { closeDialog(); if(typeof PWTutorial !== 'undefined') PWTutorial.openManual(); };
  if($('#aboutOpenTour')) $('#aboutOpenTour').onclick = () => { closeDialog(); if(typeof PWTutorial !== 'undefined') PWTutorial.startTour(); };
}
function exportData(){
  try{
    const blob = new Blob([JSON.stringify({
      v:1, at:new Date().toISOString(), ws:WS, wsId:S.wsId, theme:S.theme, trash:TRASH, recent:RECENT
    }, null, 2)], {type:'application/json'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '像素工坊-备份-' + new Date().toISOString().slice(0,10) + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast('已导出备份');
  }catch(e){ toast('导出失败'); }
}
function importData(file){
  const fr = new FileReader();
  fr.onload = () => {
    try{
      const d = JSON.parse(fr.result);
      if(!d || !Array.isArray(d.ws)) throw new Error('格式不对');
      WS = d.ws.map(w => ({
        id: w.id || uidWs(), name: w.name || '未命名工作区',
        cats: Array.isArray(w.cats) ? w.cats.map(c => ({
          id: c.id || uidWs(), name: c.name || '未命名大类别', open: c.open !== false,
          cards: Array.isArray(c.cards) ? c.cards.map(normCard) : []
        })) : []
      }));
      TRASH = Array.isArray(d.trash) ? d.trash : [];
      RECENT = Array.isArray(d.recent) ? d.recent : [];
      S.wsId = (d.wsId && WS.some(w => w.id === d.wsId)) ? d.wsId : (WS[0] ? WS[0].id : null);
      if(d.theme && THEMES.some(t => t.id === d.theme)) applyTheme(d.theme);
      saveData(); renderWorkspaces();
      const t = activeTab();
      if(t && t.kind === 'home') renderContent();
      renderStatus();
      toast('已导入 ' + WS.length + ' 个工作区');
    }catch(e){ toast('导入失败：' + (e.message || '文件格式不对')); }
  };
  fr.readAsText(file);
}

/* ============================================================
   状态栏
   ============================================================ */
function renderStatus(){
  const t = activeTab();
  const ws = currentWS();
  if(typeof PWModWorkspace !== 'undefined' && PWModWorkspace.view(t)){
    PWModWorkspace.syncStatus(t);
    return;
  }
  if(!t){
    $('#sbPath').textContent = ws ? esc(ws.name) : '没有打开的工作区';
    $('#sbSel').textContent = '';
    $('#sbCount').innerHTML = '<b>0</b> 项';
    return;
  }
  if(t.kind === 'home'){
    const curF = currentFolder();
    $('#sbPath').innerHTML = ws
      ? (curF ? `${esc(ws.name)} / <b>${esc(curF.folder.name)}</b>` : `<b>${esc(ws.name)}</b>`)
      : '没有工作区';
    const hit = S.sel ? findCard(S.sel) : null;
    $('#sbSel').textContent = S.selectMode
      ? `多选：${pickCount()} 项`
      : (hit ? `选中：${hit.card.name}` : '未选中');
    $('#sbCount').innerHTML = `<b>${visibleCount()}</b> 项`;
  } else {
    $('#sbPath').innerHTML = `${ws ? esc(ws.name) + ' / ' : ''}<b>${esc(t.title)}</b>`;
    $('#sbSel').textContent = t.kind === 'anim' ? '动画' : (t.kind === 'block' || t.kind === 'composite') ? '方块' : t.kind === 'entity' ? '实体' : t.kind === 'ctex' ? '自定义纹理' : t.kind === 'tutorial' ? '教程' : (t.kind === 'collab' || t.kind === 'collab-share') ? '团队协作' : (t.kind === 'color' || t.kind === 'recolor' || t.kind === 'variant' || t.kind === 'slicer' || t.kind === 'shortcuts' || t.kind === 'assets' || t.kind === 'models' || t.kind === 'plugins' || t.kind === 'plugin' || t.kind === 'agent') ? '工具' : '纹理';
    $('#sbCount').innerHTML = t.kind === 'tutorial' ? '<b>11</b> 个章节' : (t.kind === 'collab' || t.kind === 'collab-share') ? '<b>协作</b>' : (t.kind === 'color' || t.kind === 'recolor' || t.kind === 'variant' || t.kind === 'slicer' || t.kind === 'shortcuts' || t.kind === 'assets' || t.kind === 'models' || t.kind === 'plugins' || t.kind === 'plugin' || t.kind === 'agent') ? '<b>1</b> 个工具' : (t.kind === 'block' || t.kind === 'composite') ? '<b>1</b> 个方块' : t.kind === 'entity' ? '<b>1</b> 个实体' : '<b>1</b> 项';
  }
  if(typeof renderQuickRail === 'function') renderQuickRail();
}

/* ============================================================
   右侧主题
   ============================================================ */
/* 主题选择已收进设置弹窗（renderThemePicker） */

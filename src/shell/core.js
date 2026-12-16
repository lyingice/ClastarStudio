
/* ============================================================
   像素图标（8×8 点阵，SVG 输出，跟着 currentColor 走）
   ============================================================ */
const ICONS = {
  brush:  ["......##",".....##.","....##..","...##...","..##....",".##.....","##......","#......."],
  anim:   [".##.....",".####...",".#####..",".######.",".#####..",".####...",".##.....","........"],
  entity: ["..####..",".#....#.","..####..","...##...","..####..",".#.##.#.","..#..#..","..#..#.."],
  box:    ["..####..",".#....#.","#......#","#......#","#......#","#......#",".#....#.","..####.."],
  grid:   ["##..##..","##..##..","........","##..##..","##..##..","........","##..##..","##..##.."],
  folder: [".###....","#...###.","#......#","#......#","#......#","#......#",".######.","........"],
  plus:   ["...##...","...##...","...##...","########","########","...##...","...##...","........"],
  palette:["..####..",".#....#.","#..##..#","#..##..#","#......#",".#....#.","..####..","........"],
  trash:  ["..####..",".######.","........",".######.",".#.##.#.",".#.##.#.",".######.","........"],
  search: ["..###...",".#...#..",".#...#..",".#...#..","..###...","....##..",".....##.","........"],
  close:  ["#......#",".#....#.","..#..#..","...##...","...##...","..#..#..",".#....#.","#......#"],
  home:   ["...##...","..####..",".######.","########","#..##..#","#..##..#","#......#","........"],
  tex:    ["########","#......#","#.##...#","#.##...#","#......#","#..##..#","#......#","########"],
  eraser: ["....####","...#####","..######",".#######","########","#######.","######..","........"],
  bucket: ["...##...","...##...","..####..",".######.","########","########",".######.","..####.."],
  select: ["##....##","#......#","........","........","........","........","#......#","##....##"],
  shape:  ["..####..",".#....#.","#......#","#......#","#......#","#......#",".#....#.","..####.."],
  eye:    ["..####..",".#....#.","#..##..#","#..##..#","#......#",".#....#.","..####..","........"],
  keyboard:["........","########","#.#.#..#","########","#.#.#..#","########","........","........"],
  ai:["...##...","...##...","..####..","########","########","..####..","...##...","...##..."],
  book:[".######.",".#.##.#.",".#.##.#.",".#.##.#.",".#.##.#.",".#.##.#.",".######.","........"]
};
function iconSVG(name, size){
  const art = ICONS[name] || ICONS.box;
  let r = '';
  art.forEach((row, y) => { [...row].forEach((ch, x) => { if(ch === '#') r += `<rect x="${x}" y="${y}" width="1" height="1"/>`; }); });
  return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">${r}</svg>`;
}
function paintIcons(root){
  (root || document).querySelectorAll('[data-icon]').forEach(el => {
    const n = el.dataset.icon;
    if(el.dataset.done === n) return;
    el.innerHTML = iconSVG(n, +el.dataset.size || 16);
    el.dataset.done = n;
  });
}

/* ============================================================
   数据
   ============================================================ */
const APP_VERSION = '1.2.0';
const THEMES = [
  {id:'grass',    name:'草原绿',  c:['#4c9a2a','#6fc244','#2f6b1a']},
  {id:'diamond',  name:'钻石蓝',  c:['#2fa8c9','#5fd2ee','#186f88']},
  {id:'gold',     name:'黄金',    c:['#c99a1e','#f0cd52','#8a6610']},
  {id:'redstone', name:'红石',    c:['#b63a2f','#e05a4a','#7a221a']},
  {id:'amethyst', name:'紫水晶',  c:['#8b5cf6','#b08bff','#5a34b0']},
  {id:'slate',    name:'青灰',    c:['#5b7f8f','#89b3c4','#33505c']}
];

/* ============================================================
   状态
   ============================================================ */
const S = {
  tabs: [], active: null, seq: 1, lastEditor: null,
  view: 'texture', theme: 'grass', query: '', sel: null,
  sort: 'name', mode: 'grid',
  selectMode: false, picked: new Set()
};

/* ============================================================
   工具
   ============================================================ */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
function hexA(hex, a){
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n>>16)&255},${(n>>8)&255},${n&255},${a})`;
}
let toastT = null;
function toast(msg){
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), 2200);
}
/* 蓝色小提示气泡（Ore UI tooltip） */
const tipEl = $('#tip');
document.addEventListener('mouseover', e => {
  const el = e.target.closest('[data-tip]');
  if(!el){ tipEl.classList.remove('on'); return; }
  tipEl.textContent = el.dataset.tip;
  tipEl.classList.add('on');
  const r = el.getBoundingClientRect();
  const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
  let x = r.left + r.width/2 - tw/2;
  let y = r.bottom + 7;
  if(y + th > innerHeight - 4) y = r.top - th - 7;
  x = Math.max(4, Math.min(innerWidth - tw - 4, x));
  tipEl.style.left = x + 'px';
  tipEl.style.top = y + 'px';
});
document.addEventListener('mouseout', e => { if(e.target.closest('[data-tip]')) tipEl.classList.remove('on'); });

/* ============================================================
   主题
   ============================================================ */
function applyTheme(id){
  const th = THEMES.find(t => t.id === id) || THEMES[0];
  S.theme = th.id;
  const root = document.documentElement.style;
  root.setProperty('--accent',  th.c[0]);
  root.setProperty('--accent2', th.c[1]);
  root.setProperty('--accentd', th.c[2]);
  root.setProperty('--accent-a', hexA(th.c[0], .38));
  if($('#themeList')) renderThemePicker();
  rethemeFrames();
  saveData();
}

/* ============================================================
   标签页
   ============================================================ */
const TAB_ICON = { home:'home', 'mod-workspace':'folder', tex:'tex', anim:'anim', ctex:'tex', block:'box', composite:'box', entity:'entity', color:'palette', recolor:'brush', variant:'shape', shortcuts:'keyboard', assets:'grid', models:'box', plugin:'box', plugins:'grid', recent:'grid', trash:'trash', agent:'ai', tutorial:'book' };
function newTab(kind, title, payload){
  const id = ++S.seq;
  const t = { id, kind, title: title || (kind === 'home' ? '首页' : '未命名'), payload: payload || null };
  S.tabs.push(t);
  activateTab(id);
  return t;
}
function activateTab(id){
  const t = S.tabs.find(x => x.id === id);
  if(!t) return;
  if(S.active !== id && typeof PWMcpTexturePreview !== 'undefined') PWMcpTexturePreview.revoke();
  S.active = id; S.sel = null;
  if(isTextureEditor(t.kind)) S.lastEditor = id;
  syncNav();
  renderTabs(); renderContent(); renderStatus();
  if(t.kind === 'recolor' && typeof recolorRefreshPalettes === 'function') recolorRefreshPalettes(t);
}
function syncNav(){
  $$('#wsList .nav').forEach(x => x.classList.toggle('on', x.dataset.ws === S.wsId));
}
function closeTab(id, force){
  const target = S.tabs.find(t => t.id === id);
  if(target?._modSaving){ toast('草稿正在保存，请稍候。'); return; }
  const linked = target?.kind === 'block' && target.payload?._temp
    ? S.tabs.filter(t => t.payload?.blockPaint?.blockTab === id) : [];
  if(target && !force && (target._dirty || linked.some(t => t._dirty))){
    /* 自动保存：3D 编辑器直接写回卡片，方块/机械动力绘画标签先应用回父编辑器 */
    let flushed = false;
    try{
      if(typeof flushEditorAutoSave === 'function' && flushEditorAutoSave(target)) flushed = true;
      else if(typeof flushPaintTab === 'function' && flushPaintTab(target)) flushed = true;
    }catch(_){}
    if(!flushed){
      confirmDialog('关闭标签页', '「' + target.title + '」还有没保存的修改，关闭后这些修改会丢掉。', '仍然关闭',
        () => closeTab(id, true));
      return;
    }
  }
  const wasActive = S.active === id || linked.some(t => t.id === S.active);
  for(const tab of linked){
    if(tab._pane) tab._pane.remove();
    S.tabs.splice(S.tabs.indexOf(tab), 1);
  }
  const i = S.tabs.findIndex(t => t.id === id);
  if(i < 0) return;
  if(target._pane) target._pane.remove();
  S.tabs.splice(i, 1);
  if(wasActive){
    if(typeof PWMcpTexturePreview !== 'undefined') PWMcpTexturePreview.revoke();
    const next = S.tabs[i] || S.tabs[i-1] || null;
    S.active = next ? next.id : null;
  }
  renderTabs(); renderContent(); renderStatus();
}
function activeTab(){ return S.tabs.find(t => t.id === S.active) || null; }
function goHome(){
  const home = S.tabs.find(t => t.kind === 'home');
  if(home) activateTab(home.id);
  else newTab('home', '首页');
}
function openColorStudio(){
  if(typeof PWExtensions !== 'undefined' && !PWExtensions.isEnabled('color-studio')){
    toast('「色彩拓展」已在设置里关闭');
    return;
  }
  const exist = S.tabs.find(t => t.kind === 'color');
  if(exist) activateTab(exist.id);
  else newTab('color', '色彩拓展');
}
let tabScrollRafQueued = false;
function updateTabScroll(ensureActive){
  const box = $('#tabs');
  if(!box) return;
  const strip = box.closest ? box.closest('.tabstrip') : null;
  const canScroll = Math.max(0, box.scrollWidth - box.clientWidth) > 1;
  if(strip) strip.classList.toggle('can-scroll', canScroll);
  const max = Math.max(0, box.scrollWidth - box.clientWidth);
  if(canScroll && ensureActive !== false){
    const active = box.querySelector ? box.querySelector('.tab.on') : null;
    if(active && active.getBoundingClientRect && box.getBoundingClientRect){
      const br = box.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      const pad = 8;
      const sl = box.scrollLeft || 0;
      const itemLeft = ar.left - br.left + sl;
      const itemRight = itemLeft + ar.width;
      let next = sl;
      if(ar.width > box.clientWidth - pad * 2) next = itemLeft - pad;
      else if(itemLeft < sl + pad) next = itemLeft - pad;
      else if(itemRight > sl + box.clientWidth - pad) next = itemRight - box.clientWidth + pad;
      next = Math.max(0, Math.min(max, next));
      if(next !== sl) box.scrollLeft = next;
    }
  }
  const sl = box.scrollLeft || 0;
  const left = $('#tabScrollLeft');
  const right = $('#tabScrollRight');
  if(left) left.disabled = !canScroll || sl <= 1;
  if(right) right.disabled = !canScroll || sl >= max - 1;
}
function scheduleTabScroll(){
  if(tabScrollRafQueued) return;
  tabScrollRafQueued = true;
  const run = () => { tabScrollRafQueued = false; updateTabScroll(true); };
  if(typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
  else setTimeout(run, 0);
}
function scrollTabs(dir){
  const box = $('#tabs');
  if(!box) return;
  const step = Math.max(120, box.clientWidth * 0.6) * (dir < 0 ? -1 : 1);
  if(typeof box.scrollBy === 'function'){
    box.scrollBy({ left: step, behavior: 'smooth' });
  } else {
    const max = Math.max(0, box.scrollWidth - box.clientWidth);
    box.scrollLeft = Math.max(0, Math.min(max, (box.scrollLeft || 0) + step));
  }
}
function renderTabs(){
  const box = $('#tabs');
  box.innerHTML = S.tabs.map(t => {
    const ic = iconSVG(TAB_ICON[t.kind] || 'box', 13);
    return `<div class="tab ${t.id===S.active?'on':''}" data-tab="${t.id}">
      ${ic}<span class="tab-name">${esc(t.title)}</span>
      <span class="x" data-close="${t.id}">${iconSVG('close', 11)}</span>
    </div>`;
  }).join('');
  updateTabScroll(true);
  scheduleTabScroll();
}
function esc(s){ return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

/* ============================================================
   缩略图：16×16 程序化色块（像贴图预览）
   ============================================================ */
function paintSwatch(cv, colors, style, seed){
  const g = cv.getContext('2d');
  let s = (seed * 2654435761) >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0, s / 4294967296);
  for(let y=0;y<16;y++) for(let x=0;x<16;x++){
    let i;
    if(style === 'grass')      i = y < 5 ? (rnd() < .35 ? 1 : 0) : (rnd() < .3 ? 3 : 2);
    else if(style === 'stripe')i = (x % 4 < 2) ? (rnd() < .25 ? 1 : 0) : (rnd() < .3 ? 3 : 2);
    else if(style === 'checker')i = (((x>>1)+(y>>1)) % 2) ? (rnd() < .2 ? 3 : 2) : (rnd() < .2 ? 1 : 0);
    else                        i = Math.floor(rnd() * colors.length);
    g.fillStyle = colors[i % colors.length];
    g.fillRect(x, y, 1, 1);
  }
  /* 一点暗点，像贴图的噪点 */
  for(let k=0;k<10;k++){
    g.fillStyle = 'rgba(0,0,0,.18)';
    g.fillRect(Math.floor(rnd()*16), Math.floor(rnd()*16), 1, 1);
  }
}
function hydrateThumbs(root){
  (root || document).querySelectorAll('canvas[data-swatch]').forEach(cv => {
    if(cv.dataset.done) return;
    cv.dataset.done = '1';
    if(cv.dataset.src){                      // 导入的真实图片：直接缩到 16×16
      const im = new Image();
      im.onload = () => {
        const g = cv.getContext('2d');
        g.imageSmoothingEnabled = false;
        g.drawImage(im, 0, 0, 16, 16);
      };
      im.src = cv.dataset.src;
      return;
    }
    const c = JSON.parse(cv.dataset.colors || '["#888","#666","#aaa","#444"]');
    paintSwatch(cv, c, cv.dataset.style || 'noise', +cv.dataset.seed || 1);
  });
}

/* ============================================================
   主内容
   ============================================================ */
function renderContent(){
  const t = activeTab();
  const box = $('#content');

  /* 内容区外壳：仓库视图 + 常驻的编辑器容器（切标签不销毁 iframe） */
  if(!$('#repoView')){
    box.innerHTML = '<div class="view-pane" id="repoView"></div><div id="editors"></div>';
  }
  const repo = $('#repoView'), eds = $('#editors');
  const workspace = document.querySelector('.workspace');
  workspace.classList.toggle('mod-workspace-view', t?.kind === 'mod-workspace');
  if(t?.kind === 'mod-workspace'){
    workspace.classList.remove('editing');
    document.body.classList.remove('editing');
    eds.classList.remove('on');
    repo.classList.add('on');
    PWModWorkspace.mount(repo, t);
    return;
  }
  if(typeof PWModWorkspace !== 'undefined'){
    PWModWorkspace.unmount();
    PWModWorkspace.renderRail();
  }

  if(!t){
    document.querySelector('.workspace').classList.remove('editing');
    document.body.classList.remove('editing');
    eds.classList.remove('on');
    repo.classList.add('on');
    repo.innerHTML = `<div class="empty" style="margin:auto;text-align:center">
      没有打开的标签页<br><br>
      <button class="btn pri" onclick="goHome()">回到首页</button></div>`;
    return;
  }

  if(t.kind === 'home' || t.kind === 'recent' || t.kind === 'trash'){
    document.querySelector('.workspace').classList.remove('editing');
    document.body.classList.remove('editing');
    eds.classList.remove('on');
    repo.classList.add('on');
    if(t.kind === 'home'){
      repo.innerHTML = homeHTML();
      bindHome();
      renderWorkspaces();
    } else if(t.kind === 'recent'){
      repo.innerHTML = recentHTML();
      bindLib(t);
    } else {
      repo.innerHTML = trashHTML();
      bindLib(t);
    }
    hydrateThumbs(repo);
    paintIcons(repo);
    return;
  }

  if(t.kind === 'recolor' || t.kind === 'variant' || t.kind === 'slicer' || t.kind === 'shortcuts' || t.kind === 'assets' || t.kind === 'models' || t.kind === 'plugins' || t.kind === 'plugin' || t.kind === 'agent' || t.kind === 'tutorial' || t.kind === 'collab' || t.kind === 'collab-share'){
    document.querySelector('.workspace').classList.add('editing');
    document.body.classList.add('editing');
    repo.classList.remove('on');
    repo.innerHTML = '';
    eds.classList.add('on');
    $$('#editors > .ed-pane').forEach(p => p.classList.toggle('on', +p.dataset.tab === t.id));
    if(!$('#editors > .ed-pane[data-tab="' + t.id + '"]')){
      if(t.kind === 'recolor') mountRecolor(t, eds);
      else if(t.kind === 'variant') mountVariantLab(t, eds);
      else if(t.kind === 'slicer' && typeof PWSlicer !== 'undefined') PWSlicer.mount(t, eds);
      else if(t.kind === 'shortcuts') PWShortcuts.mountCenter(t, eds);
      else if(t.kind === 'assets') PWAssets.mount(t, eds);
      else if(t.kind === 'models') PWModels.mount(t, eds);
      else if(t.kind === 'plugins') PWPlugins.mountCenter(t, eds);
      else if(t.kind === 'agent') PWAgent.mount(t, eds);
      else if(t.kind === 'tutorial' && typeof PWTutorial !== 'undefined') PWTutorial.mountCenter(t, eds);
      else if(t.kind === 'collab' && typeof PWCollab !== 'undefined') PWCollab.mount(t, eds);
      else if(t.kind === 'collab-share' && typeof PWCollab !== 'undefined') PWCollab.mountShare(t, eds);
      else PWPlugins.mount(t, eds);
    }
    return;
  }

  repo.classList.remove('on');
  repo.innerHTML = '';
  eds.classList.add('on');
  document.querySelector('.workspace').classList.add('editing');
  document.body.classList.add('editing');
  $$('#editors > .ed-pane').forEach(p => p.classList.toggle('on', +p.dataset.tab === t.id));
  if(!$('#editors > .ed-pane[data-tab="' + t.id + '"]')) mountEditor(t, eds);
}

/* ============================================================
   工作区（持久化到 localStorage）
   ============================================================ */
const LS_DATA = 'pixelWorkshop_v1';
let WS = [];
let TRASH = [];      // 回收站
let RECENT = [];     // 最近打开
let saveTimer = null;

function uidWs(){ return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function isAssetWorkspace(w){ return !!(w && w.assetLibrary); }
function projectWorkspaces(){ return WS.filter(w => !w.assetLibrary); }
function parseTextureMcmeta(value){
  if(typeof value === 'string'){
    try{ value = JSON.parse(value.replace(/^\uFEFF/, '')); }catch(_){ return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function cardTextureMcmeta(card){
  return parseTextureMcmeta(card.mcmeta) || parseTextureMcmeta(card.ref && card.ref.mcmeta);
}
function textureFrameSize(width, height, mcmeta){
  if(!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return {w:width || '?', h:height || '?', frames:1};
  const animation = mcmeta && mcmeta.animation;
  if(animation && typeof animation === 'object'){
    const w = Math.floor(+animation.width) || (animation.height ? width : Math.min(width, height));
    const h = Math.floor(+animation.height) || (animation.width ? height : Math.min(width, height));
    if(w > 0 && h > 0 && width % w === 0 && height % h === 0){
      return { w, h, frames:(width / w) * (height / h) };
    }
    return { w:width, h:height, frames:1 };
  }
  if(!mcmeta && width > 0 && height > width && height % width === 0){
    return { w:width, h:width, frames:height / width };
  }
  return { w:width, h:height, frames:1 };
}
function isTextureAnimation(card){
  return !!(card && (card.anim || card.texSize?.frames > 1 || cardTextureMcmeta(card)?.animation));
}
function cardTextureFrameSize(card, width, height){
  const meta = cardTextureMcmeta(card);
  const size = card.texSize;
  if(size && Number.isInteger(size.w) && Number.isInteger(size.h) && size.w > 0 && size.h > 0 &&
     width % size.w === 0 && height % size.h === 0){
    const frames = (width / size.w) * (height / size.h);
    if(frames === size.frames) return {w:size.w, h:size.h, frames};
  }
  return textureFrameSize(width, height, meta?.animation ? meta : card.anim ? null : {});
}
function textureFrameTimeline(size, mcmeta){
  const animation = mcmeta?.animation;
  const positiveTicks = value => Number.isSafeInteger(value) && value > 0;
  const frametime = positiveTicks(animation?.frametime) ? animation.frametime : 1;
  let total = 0;
  const frames = [];
  const append = (index, ticks) => {
    if(!Number.isInteger(index) || index < 0 || index >= size.frames) return;
    total += (positiveTicks(ticks) ? ticks : frametime) * 50;
    frames.push({index, end:total});
  };
  if(Array.isArray(animation?.frames)){
    for(const frame of animation.frames){
      if(typeof frame === 'number') append(frame);
      else if(frame) append(frame.index, frame.time);
    }
  }
  if(!frames.length){
    for(let index = 0; index < size.frames; index++) append(index);
  }
  return {frames, total, interpolate:animation?.interpolate === true};
}
function texturePreviewSource(card){
  if(!card) return null;
  if(card.full && !card.armor && !card.block && !card.composite && !card.create){
    const size = card.texSize;
    const max = size ? Math.max(+size.w || 0, +size.h || 0) : 0;
    /* 旧卡片只有 16×16 缩略图：优先用原图，避免 64×64 被压成 16×16 */
    if(!card.thumbW && (!size || max > 16)) return card.full;
  }
  return card.thumb || card.full;
}
function texturePreviewHTML(card, src, opts = {}){
  if(src === undefined) src = texturePreviewSource(card);
  if(isTextureAnimation(card) && (opts.full || card.full || src)){
    const meta = cardTextureMcmeta(card);
    const size = card.texSize;
    return `<pw-texture-preview data-src="${esc(opts.full || card.full || src)}"` +
      (card.anim ? ' data-animated="1"' : '') +
      (size ? ` data-size="${esc(JSON.stringify(size))}"` : '') +
      (meta ? ` data-meta="${esc(JSON.stringify(meta))}"` : '') +
      (opts.alt ? ` role="img" aria-label="${esc(opts.alt)}"` : ' aria-hidden="true"') +
      '></pw-texture-preview>';
  }
  if(!src) return '';
  return `<img src="${esc(src)}" alt="${esc(opts.alt || '')}" draggable="false"${opts.lazy ? ' loading="lazy"' : ''}>`;
}
function drawTextureFrame(ctx, image, size, index, x, y, w, h){
  const columns = image.naturalWidth / size.w;
  ctx.drawImage(image, (index % columns) * size.w, Math.floor(index / columns) * size.h, size.w, size.h, x, y, w, h);
}
async function texturePoster(url, card){
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('图片加载失败'));
    image.src = url;
    if(image.complete){
      if(image.naturalWidth) resolve();
      else reject(new Error('图片加载失败'));
    }
  });
  const size = cardTextureFrameSize(card, image.naturalWidth, image.naturalHeight);
  if(size.frames < 2) return image;
  const {frames} = textureFrameTimeline(size, cardTextureMcmeta(card));
  const canvas = document.createElement('canvas');
  canvas.width = size.w;
  canvas.height = size.h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  drawTextureFrame(ctx, image, size, frames[0].index, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function textureReferenceURL(url, card){
  if(!isTextureAnimation(card)) return url;
  const frame = await texturePoster(url, card);
  return frame instanceof HTMLCanvasElement ? frame.toDataURL() : url;
}
function texturePreviewLabel(size){
  return size.w + '×' + size.h + (size.frames > 1 ? ' · ' + size.frames + ' 帧' : '');
}
function blockMaterialCard(block, slot){
  const meta = parseTextureMcmeta(block.mcmeta?.[slot]);
  return {anim:!meta, mcmeta:meta && (meta.animation ? meta : {animation:meta})};
}

function textureTimelineFrame(timeline, now){
  const {frames, total, interpolate} = timeline;
  const time = now % total;
  let lo = 0, hi = frames.length - 1;
  while(lo < hi){
    const mid = (lo + hi) >> 1;
    if(frames[mid].end <= time) lo = mid + 1;
    else hi = mid;
  }
  const {index, end} = frames[lo];
  const start = lo ? frames[lo - 1].end : 0;
  const next = frames[(lo + 1) % frames.length].index;
  const blend = interpolate && index !== next;
  return {index, next, mix:blend ? (time - start) / (end - start) : 0, deadline:now + (blend ? Math.min(end - time, 50) : end - time)};
}
function paintTextureFrame(ctx, image, size, index, nextIndex = index, mix = 0){
  const {width, height} = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.globalAlpha = 1 - mix;
  drawTextureFrame(ctx, image, size, index, 0, 0, width, height);
  if(mix){
    ctx.globalAlpha = mix;
    ctx.globalCompositeOperation = 'lighter';
    drawTextureFrame(ctx, image, size, nextIndex, 0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';
  }
  ctx.globalAlpha = 1;
}

const PWTexturePreviews = window.PWTexturePreviews = (() => {
  const callbacks = new WeakMap();
  const visible = new Set();
  let timer;
  function schedule(){
    clearTimeout(timer);
    if(document.hidden || !visible.size) return;
    const now = performance.now();
    let next = Infinity;
    for(const target of visible){
      if(!target.isConnected || (target.checkVisibility && !target.checkVisibility({visibilityProperty:true, opacityProperty:true}))) continue;
      next = Math.min(next, callbacks.get(target)?.(now) ?? Infinity);
    }
    if(Number.isFinite(next)) timer = setTimeout(schedule, Math.max(1, Math.ceil(next - performance.now())));
  }
  const observer = new IntersectionObserver(entries => {
    for(const {target, isIntersecting, intersectionRatio} of entries){
      if(target.isConnected && isIntersecting && intersectionRatio > 0 && callbacks.has(target)) visible.add(target);
      else visible.delete(target);
    }
    schedule();
  });
  function track(target, render){
    callbacks.set(target, render);
    observer.observe(target);
  }
  function untrack(target){
    if(!target) return;
    observer.unobserve(target);
    callbacks.delete(target);
    if(visible.delete(target) && !visible.size) clearTimeout(timer);
  }
  document.addEventListener('visibilitychange', schedule);
  customElements.define('pw-texture-preview', class extends HTMLElement {
    connectedCallback(){
      track(this, now => {
        if(this.playable) return this.renderFrame(now);
        this.prepare();
        return Infinity;
      });
    }
    disconnectedCallback(){ untrack(this); }
    async prepare(){
      if(this.image) return;
      const image = this.image = new Image();
      image.src = this.dataset.src;
      try{ await image.decode(); }catch(_){ return; }
      const meta = parseTextureMcmeta(this.dataset.meta);
      const card = {anim:!!this.dataset.animated, texSize:parseTextureMcmeta(this.dataset.size), mcmeta:meta};
      this.size = cardTextureFrameSize(card, image.naturalWidth, image.naturalHeight);
      this.timeline = textureFrameTimeline(this.size, meta);
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 256 / Math.max(this.size.w, this.size.h));
      canvas.width = Math.max(1, Math.round(this.size.w * scale));
      canvas.height = Math.max(1, Math.round(this.size.h * scale));
      this.ctx = canvas.getContext('2d');
      this.ctx.imageSmoothingEnabled = false;
      this.replaceChildren(canvas);
      this.paint(this.timeline.frames[0].index);
      this.playable = this.timeline.frames.some(frame => frame.index !== this.timeline.frames[0].index);
      if(this.playable && visible.has(this)) schedule();
      else if(!this.playable) untrack(this);
    }
    paint(index, nextIndex = index, mix = 0){
      if(this.lastIndex === index && this.lastMix === mix) return;
      this.lastIndex = index;
      this.lastMix = mix;
      paintTextureFrame(this.ctx, this.image, this.size, index, nextIndex, mix);
    }
    renderFrame(now){
      const {index, next, mix, deadline} = textureTimelineFrame(this.timeline, now);
      this.paint(index, next, mix);
      return deadline;
    }
  });
  return {track, untrack, schedule};
})();

function normCard(c){
  const out = {
    id: c.id || ('c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)),
    name: c.name || '未命名',
    meta: c.meta || '',
    badge: c.badge || (c.block || c.composite ? '方块' : c.armor ? '实体' : c.anim ? '动画' : '纹理'),
    type: c.type === 'folder' ? 'folder' : 'item',
    anim: !!c.anim
  };
  if(c.block && typeof c.block === 'object') out.block = c.block;
  if(c.composite && typeof c.composite === 'object') out.composite = c.composite;
  if(c.create && typeof c.create === 'object') out.create = c.create;
  if(c.ref && typeof c.ref === 'object') out.ref = c.ref;
  if(c.pluginData && typeof c.pluginData === 'object') out.pluginData = c.pluginData;
  if(c.armor && typeof c.armor === 'object') out.armor = c.armor;
  /* 导入时的原始材质快照（恢复原图用），必须随卡片持久化 */
  if(c.blockOriginals && typeof c.blockOriginals === 'object') out.blockOriginals = c.blockOriginals;
  if(c.createOriginals && typeof c.createOriginals === 'object') out.createOriginals = c.createOriginals;
  if(c.ctex && typeof c.ctex === 'object') out.ctex = c.ctex;
  if(c.animDoc && typeof c.animDoc === 'object') out.animDoc = c.animDoc;
  if(c.thumb) out.thumb = c.thumb;
  if(c.thumbW) out.thumbW = Math.max(1, Math.round(+c.thumbW || 0));
  if(c.thumbH) out.thumbH = Math.max(1, Math.round(+c.thumbH || 0));
  if(c.full) out.full = c.full;
  if(c.texSize && typeof c.texSize === 'object'){
    out.texSize = {
      w: Math.max(1, +c.texSize.w || 16),
      h: Math.max(1, +c.texSize.h || 16),
      frames: Math.max(1, +c.texSize.frames || 1)
    };
  }
  if(c.packPath) out.packPath = String(c.packPath);
  if(c.packNs) out.packNs = String(c.packNs);
  const mcmeta = parseTextureMcmeta(c.mcmeta);
  if(mcmeta) out.mcmeta = mcmeta;
  if(c.sourcePath) out.sourcePath = String(c.sourcePath);
  if(c.colors) { out.style = c.style || 'noise'; out.colors = c.colors; }
  if(Array.isArray(c.cards)) out.cards = c.cards.map(normCard);
  return out;
}
function loadData(){
  try{
    const raw = localStorage.getItem(LS_DATA);
    if(!raw) return false;
    const d = JSON.parse(raw);
    if(!d || !Array.isArray(d.ws)) return false;
    WS = d.ws.map(w => ({
      id: w.id || uidWs(),
      name: w.name || '未命名工作区',
      assetLibrary: !!w.assetLibrary,
      cats: Array.isArray(w.cats) ? w.cats.map(c => ({
        id: c.id || uidWs(),
        name: c.name || '未命名大类别',
        open: c.open !== false,
        cards: Array.isArray(c.cards) ? c.cards.map(normCard) : []
      })) : []
    }));
    if(WS.length){
      const validWs = (id) => WS.some(w => w.id === id && !w.assetLibrary);
      S.wsId = (d.wsId && validWs(d.wsId)) ? d.wsId : (WS.find(w => !w.assetLibrary) || {}).id || null;
    }
    if(d.theme && THEMES.some(t => t.id === d.theme)) S.theme = d.theme;
    TRASH = Array.isArray(d.trash) ? d.trash : [];
    RECENT = Array.isArray(d.recent) ? d.recent : [];
    return true;
  }catch(e){ return false; }
}
let storageWarned = false;
function saveData(){
  try{
    localStorage.setItem(LS_DATA, JSON.stringify({ v:1, ws:WS, wsId:S.wsId, theme:S.theme, trash:TRASH, recent:RECENT }));
    return true;
  }catch(e){
    if(!storageWarned){
      storageWarned = true;
      try{ toast('本地空间不足，最新改动可能没有保存。请先导出 ZIP 备份。'); }catch(_){}
    }
    return false;
  }
}
function saveSoon(){ clearTimeout(saveTimer); saveTimer = setTimeout(saveData, 200); }


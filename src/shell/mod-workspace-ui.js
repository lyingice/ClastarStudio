/* ============================================================
   模组工作区 UI（独立视图）
   ------------------------------------------------------------
   只负责把 controller 提供的模组资源状态画到传入的 host 中：
   - 资源根标识 / 路径、搜索、手动刷新、网格 / 列表与键盘选择
   - 可见卡片懒加载缩略图（只缓存 thumbnail() 结果，不缓存原图）
   - 右侧工程原图 / 草稿并列预览、sidecar 与六种状态
   - 打开画布 / 应用到模组 / 从创作工作区选稿 / 冲突时 rebase
   - confirm(plan) 提供可访问的写回确认 UI（支持 .mcmeta 文本差异）

   约定：
   - actions.apply(path)、actions.rebase(path)、actions.importDraft(path)
     由 controller 负责真正生成 plan，并在写回前调用
     window.ModWorkspaceUI.confirm(plan)；本 UI 不伪造写回计划。
   - state.detail.original / draft 只保存在当前 DOM 中，不做缓存。
   ============================================================ */
(function(){
  'use strict';

  const STATUS = {
    source:   { key:'source',   label:'工程原图',   cls:'source',   desc:'工程原图，尚未产生草稿。' },
    draft:    { key:'draft',    label:'草稿待应用', cls:'draft',    desc:'草稿待应用。写回前会展示 PNG / .mcmeta 变更并请求确认。' },
    applied:  { key:'applied',  label:'已应用',     cls:'applied',  desc:'草稿已应用到模组磁盘。' },
    conflict: { key:'conflict', label:'磁盘已变化', cls:'conflict', desc:'磁盘上的图片或 sidecar 已变化，草稿仍被保留。' },
    missing:  { key:'missing',  label:'路径丢失',   cls:'missing',  desc:'目标路径已不存在，应用写回已禁用。' },
    readOnly: { key:'readOnly', label:'只读',       cls:'readonly', desc:'资源根当前为只读浏览，不能写回模组。' }
  };

  const OP_LABEL = { create:'新建', update:'更新', unchanged:'不变' };
  const STATUS_ORDER = ['source','draft','applied','conflict','missing','readOnly'];
  const MAX_THUMB_CACHE = 120;
  const SAFE_IMAGE_RE = /^(?:data:image\/(?:png|jpe?g|webp|gif|bmp|avif)(?:;[^,]*)?,|blob:|https?:\/\/|asset:\/\/|tauri:\/\/)/i;

  const LOGO_SVG = '<svg width="18" height="18" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">' +
    '<path d="M4 1 7 2.6 4 4.2 1 2.6Z"/><path d="M1 2.9 4 4.5V7L1 5.4Z" opacity=".72"/><path d="M7 2.9 4 4.5V7l3-1.6Z" opacity=".9"/></svg>';
  const IMG_SVG = '<svg width="26" height="26" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">' +
    '<path d="M1 1h6v6H1Zm1 1v4h4V2Zm.6 3.1 1-1 .8.8.7-.6 1 1V5H2.6Z" opacity=".85"/></svg>';
  const SEARCH_SVG = '<svg width="14" height="14" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">' +
    '<path d="M2 1h3v1H2zM1 2h1v3H1zM5 2h1v3H5zM2 5h3v1H2zM5 5h2v2H5z"/></svg>';
  const LOCK_SVG = '<svg width="11" height="11" viewBox="0 0 8 8" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true">' +
    '<path d="M2 3V2h1V1h2v1h1v1h1v4H1V3Zm1 0h2V2H3Z"/></svg>';

  function el(tag, cls, text){
    const node = document.createElement(tag);
    if(cls) node.className = cls;
    if(text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function statusMeta(status){
    if(status && STATUS[status]) return STATUS[status];
    return { key:'unknown', label:'未知状态', cls:'unknown', desc:'状态未知，请刷新后重试。' };
  }

  function asText(value){
    if(value === undefined || value === null) return '';
    if(typeof value === 'string') return value;
    if(value instanceof Error) return value.message || String(value);
    if(typeof value === 'number' || typeof value === 'boolean') return String(value);
    try{ return JSON.stringify(value, null, 2); }catch(_){ return String(value); }
  }

  function safeImageSrc(value){
    if(typeof value !== 'string') return '';
    const src = value.trim();
    if(!src) return '';
    return SAFE_IMAGE_RE.test(src) ? src : '';
  }

  function cleanUiQuery(value){
    return typeof value === 'string' ? value.slice(0, 200) : '';
  }

  function normalizeUiState(raw){
    if(!raw || typeof raw !== 'object') return null;
    return {
      query:cleanUiQuery(raw.query),
      mode:raw.mode === 'list' ? 'list' : 'grid'
    };
  }

  function joinPath(rootPath, relativePath){
    const root = rootPath === undefined || rootPath === null ? '' : String(rootPath).replace(/[\\/]+$/, '');
    const rel = relativePath === undefined || relativePath === null ? '' : String(relativePath).replace(/^[\\/]+/, '');
    if(!root) return rel;
    if(!rel) return root;
    return root.replace(/[\\/]+/g, '/') + '/' + rel.replace(/[\\/]+/g, '/');
  }

  function baseName(path){
    const text = path === undefined || path === null ? '' : String(path);
    const parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || text;
  }

  function formatWhen(value){
    if(value === undefined || value === null || value === '') return '';
    let stamp = value;
    if(typeof stamp === 'string' && /^\d{10,13}$/.test(stamp.trim())) stamp = Number(stamp);
    let date = new Date(typeof stamp === 'number' && stamp < 1e12 ? stamp * 1000 : stamp);
    if(isNaN(date.getTime())) return String(value);
    try{ return date.toLocaleString('zh-CN', { hour12:false }); }
    catch(_){ return date.toISOString(); }
  }

  function opLabel(op){
    return OP_LABEL[op] || (op ? String(op) : '变更');
  }

  function isAvailable(state){
    return !!(state && state.available === true);
  }

  function normalizeEntry(entry){
    if(!entry || typeof entry !== 'object') return null;
    const path = typeof entry.path === 'string' ? entry.path : '';
    if(!path) return null;
    return {
      raw: entry,
      id: entry.id === undefined || entry.id === null || entry.id === '' ? path : String(entry.id),
      path,
      mcmeta: entry.mcmeta,
      status: typeof entry.status === 'string' ? entry.status : 'source'
    };
  }

  function normalizedAvailable(value){
    if(value === true) return true;
    if(value === false) return false;
    return null;
  }

  function normalizeDetail(detail){
    if(!detail || typeof detail !== 'object') return null;
    return {
      raw: detail,
      path: typeof detail.path === 'string' ? detail.path : '',
      original: typeof detail.original === 'string' ? detail.original : '',
      draft: typeof detail.draft === 'string' ? detail.draft : '',
      status: typeof detail.status === 'string' ? detail.status : 'source',
      appliedAt: detail.appliedAt,
      conflict: detail.conflict,
      error: detail.error,
      loading: !!detail.loading,
      mcmeta: detail.mcmeta
    };
  }

  function normalizeState(raw){
    const src = raw && typeof raw === 'object' ? raw : {};
    let workspace = src.workspace && typeof src.workspace === 'object' ? src.workspace : null;
    if(!workspace && src.root && typeof src.root === 'object'){
      workspace = { name:'', id:'', root:src.root };
    }
    const root = workspace && workspace.root && typeof workspace.root === 'object' ? workspace.root : null;
    const entries = Array.isArray(src.entries) ? src.entries.map(normalizeEntry).filter(Boolean) : [];
    const detail = normalizeDetail(src.detail);
    return {
      raw: src,
      available: normalizedAvailable(src.available),
      workspace,
      root,
      entries,
      selectedPath: typeof src.selectedPath === 'string' ? src.selectedPath : (detail ? detail.path : ''),
      detail,
      loading: !!src.loading,
      busy: !!src.busy,
      error: src.error === undefined || src.error === null ? '' : src.error,
      notice: src.notice === undefined || src.notice === null ? '' : src.notice,
      warnings: Array.isArray(src.warnings) ? src.warnings.filter(item => item !== undefined && item !== null && item !== '') : [],
      needsReconnect: !!src.needsReconnect,
      previewVersion: Number(src.previewVersion) || 0,
      uiState: normalizeUiState(src.uiState)
    };
  }

  function matchesQuery(entry, query){
    const raw = query === undefined || query === null ? '' : String(query).trim().toLowerCase();
    if(!raw) return true;
    const id = String(entry && entry.id || '').toLowerCase();
    const path = String(entry && entry.path || '').toLowerCase();
    return raw.split(/\s+/).every(part => id.indexOf(part) >= 0 || path.indexOf(part) >= 0);
  }

  function entrySignature(entry, previewVersion){
    return [entry.id || '', entry.path || '', entry.status || '', entry.mcmeta ? '1' : '0', previewVersion || 0].join('\u0000');
  }

  function findEntry(state, path){
    if(!path) return null;
    for(const entry of state.entries){
      if(entry.path === path) return entry;
    }
    return null;
  }

  function sidecarValueFor(entry, detail){
    if(detail && detail.mcmeta !== undefined) return detail.mcmeta;
    if(entry && entry.mcmeta !== undefined && entry.mcmeta !== null) return entry.mcmeta;
    return null;
  }

  function sidecarPathFor(entry, detail, path){
    const value = sidecarValueFor(entry, detail);
    if(value === null || value === false || value === '') return '';
    if(typeof value === 'string' && /\.mcmeta$/i.test(value.trim())) return value.trim();
    if(typeof value === 'string' && value.trim().indexOf('/') >= 0 && value.trim().indexOf('{') !== 0) return value.trim();
    return path ? path + '.mcmeta' : '';
  }

  function sidecarContent(value){
    if(value === undefined || value === null || value === false) return '';
    if(typeof value === 'object') return asText(value);
    if(typeof value !== 'string') return '';
    const text = value.trim();
    if(!text || (text[0] !== '{' && text[0] !== '[')) return '';
    try{ return JSON.stringify(JSON.parse(text.replace(/^\uFEFF/, '')), null, 2); }
    catch(_){ return text; }
  }

  function makeIcon(svg){
    const span = document.createElement('span');
    span.className = 'mw-ico';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = svg;
    return span;
  }

  function makeButton(act, label, cls, disabled, title){
    const button = document.createElement('button');
    button.type = 'button';
    button.className = cls || 'btn';
    button.textContent = label;
    if(act) button.dataset.mwAct = act;
    if(disabled) button.disabled = true;
    if(title) button.title = title;
    return button;
  }

  function makeStatus(status, extraClass){
    const meta = statusMeta(status);
    const pill = el('span', 'mw-status st-' + meta.cls + (extraClass ? ' ' + extraClass : ''));
    pill.append(el('i', 'mw-status-dot'), document.createTextNode(meta.label));
    pill.title = meta.desc;
    return pill;
  }

  function makeMetaRow(label, value, opts){
    const row = el('div', 'mw-meta-row');
    row.append(el('span', 'mw-meta-label', label));
    const text = value === undefined || value === null || value === '' ? '—' : String(value);
    const val = (opts && opts.code) ? el('code', 'mw-meta-val mw-mono', text) : el('span', 'mw-meta-val', text);
    val.title = text;
    row.append(val);
    return row;
  }

  function readOnlyOf(state){
    return !!(state && state.root && state.root.readOnly);
  }

  function canOpen(state, actions){
    if(!state || state.loading || typeof actions.open !== 'function') return false;
    const path = state.selectedPath || (state.detail && state.detail.path) || '';
    if(!path) return false;
    const detail = state.detail && state.detail.path === path ? state.detail : null;
    if(detail && detail.loading) return false;
    const entry = findEntry(state, path);
    const missing = (detail && detail.status === 'missing') || (entry && entry.status === 'missing');
    /* 磁盘丢失但本地有草稿时，仍可打开画布继续只读 / 编辑草稿。 */
    if(missing && !(detail && detail.draft)) return false;
    if(!isAvailable(state) && !(detail && detail.draft)) return false;
    return true;
  }

  function canApply(state, actions){
    if(!state || state.loading || !isAvailable(state) || typeof actions.apply !== 'function') return false;
    if(readOnlyOf(state)) return false;
    const detail = state.detail;
    if(!detail || detail.loading || detail.error || !detail.draft) return false;
    if(detail.status === 'conflict' || detail.status === 'missing' || detail.status === 'readOnly' || detail.status === 'applied') return false;
    const entry = findEntry(state, detail.path);
    if(entry && (entry.status === 'conflict' || entry.status === 'missing' || entry.status === 'readOnly')) return false;
    return true;
  }

  function canImportDraft(state, actions){
    if(!state || state.loading || !isAvailable(state) || typeof actions.importDraft !== 'function') return false;
    const path = state.selectedPath || (state.detail && state.detail.path) || '';
    if(!path) return false;
    if(state.detail && (state.detail.loading || state.detail.status === 'missing')) return false;
    return true;
  }

  function canRebase(state, actions){
    if(!state || state.loading || !isAvailable(state) || typeof actions.rebase !== 'function') return false;
    if(readOnlyOf(state)) return false;
    const detail = state.detail;
    if(!detail || detail.loading) return false;
    return detail.status === 'conflict' || !!detail.conflict;
  }

  function confirmTemplate(id){
    return '' +
      '<div class="mw-confirm-box" role="dialog" aria-modal="true" aria-labelledby="' + id + '-title" aria-describedby="' + id + '-desc" tabindex="-1">' +
        '<div class="mw-confirm-head">' +
          '<div class="mw-confirm-heading">' +
            '<div class="mw-eyebrow">WRITE PREVIEW</div>' +
            '<h3 id="' + id + '-title">确认写回模组</h3>' +
            '<p id="' + id + '-desc" class="mw-confirm-sub">请检查实际写入的文件、工程原图与草稿。</p>' +
          '</div>' +
          '<button type="button" class="mw-confirm-x" data-confirm="close" aria-label="关闭确认窗口">×</button>' +
        '</div>' +
        '<div class="mw-confirm-body" data-confirm-ref="body"></div>' +
        '<div class="mw-confirm-foot">' +
          '<span class="mw-confirm-footnote" data-confirm-ref="footnote">确认后才会写入；取消不会改动磁盘。</span>' +
          '<button type="button" class="btn" data-confirm="cancel">取消</button>' +
          '<button type="button" class="btn pri" data-confirm="ok" data-confirm-ref="ok">确认写回</button>' +
        '</div>' +
      '</div>';
  }

  function addTextDiff(container, file){
    const before = file && file.before;
    const after = file && file.after;
    const hasBefore = typeof before === 'string';
    const hasAfter = typeof after === 'string';
    if(!hasBefore && !hasAfter) return false;

    const isMeta = /\.mcmeta$/i.test(String(file.path || ''));
    const details = el('details', 'mw-text-diff');
    details.open = isMeta;
    details.append(el('summary', null, isMeta ? '查看 .mcmeta 文本差异' : '查看文本差异'));

    const grid = el('div', 'mw-diff-grid');
    const beforeBox = el('div', 'mw-diff-pane');
    beforeBox.append(el('div', 'mw-diff-label', '当前磁盘'));
    const beforePre = el('pre', 'mw-diff-pre', hasBefore ? before : '（文件不存在）');
    beforeBox.append(beforePre);

    const afterBox = el('div', 'mw-diff-pane is-after');
    afterBox.append(el('div', 'mw-diff-label', '写入后'));
    const afterPre = el('pre', 'mw-diff-pre', hasAfter ? after : '（无新内容）');
    afterBox.append(afterPre);

    grid.append(beforeBox, afterBox);
    details.append(grid);
    container.append(details);
    return true;
  }

  function fillConfirmBody(body, plan, id){
    const rebase = !!plan.rebase;
    const files = Array.isArray(plan.files) ? plan.files.filter(file => file && typeof file === 'object') : [];
    const rootPath = plan.rootPath === undefined || plan.rootPath === null ? '' : String(plan.rootPath);
    const relPath = plan.path === undefined || plan.path === null ? '' : String(plan.path);
    const textureId = plan.textureId === undefined || plan.textureId === null ? '' : String(plan.textureId);

    const alert = el('div', 'mw-confirm-alert ' + (rebase ? 'is-warn' : 'is-write'));
    alert.append(el('b', null, rebase ? '这不是写回' : '即将写回模组磁盘'));
    alert.append(el('p', null, rebase
      ? '确认后会保留你的草稿，并以最新磁盘内容作为新基线重新预检。此步骤不会覆盖任何文件；重新预检完成后仍需再次确认才会应用。'
      : '确认后才会把下方列出的文件写入资源根。磁盘上未列出的文件不会被改动，也不会静默覆盖最新变化。'));
    body.append(alert);

    const summary = el('div', 'mw-confirm-summary');
    summary.append(makeMetaRow('纹理 ID', textureId || relPath || '—', { code:true }));
    summary.append(makeMetaRow('资源根', rootPath || '—', { code:true }));
    summary.append(makeMetaRow('相对路径', relPath || '—', { code:true }));
    summary.append(makeMetaRow('目标文件', joinPath(rootPath, relPath) || '—', { code:true }));
    body.append(summary);

    const compare = el('div', 'mw-confirm-compare');
    compare.append(
      buildPreviewFigure(rebase ? '最新磁盘' : '工程原图', rebase ? '作为新基线' : '当前磁盘原图', plan.original, '无原图预览', 'original', false),
      buildPreviewFigure('草稿', rebase ? '保留的草稿（不写回）' : '将写入模组', plan.draft, '无草稿预览', 'draft', false)
    );
    body.append(compare);

    const filesHead = el('div', 'mw-confirm-section-head');
    filesHead.append(el('h4', null, rebase ? '预检涉及的文件' : '实际文件变更'));
    filesHead.append(el('span', 'mw-confirm-count', files.length + ' 个'));
    body.append(filesHead);
    body.append(el('p', 'mw-confirm-note', rebase
      ? '以下文件仅参与基线重检，本步骤不会写入；确认前请先核对最新磁盘内容。'
      : '以下为实际将写入的文件；新建 / 更新 / 不变会逐项标出。'));

    if(!files.length){
      body.append(el('div', 'mw-confirm-empty', rebase ? 'plan 未提供重检文件清单。' : 'plan 未提供文件清单，请谨慎确认。'));
    }else{
      const list = el('div', 'mw-file-list');
      for(const file of files){
        const item = el('div', 'mw-file');
        const head = el('div', 'mw-file-head');
        const op = el('span', 'mw-file-op op-' + (file.op || 'unknown'), opLabel(file.op));
        const pathCode = el('code', 'mw-file-path mw-mono', file.path === undefined || file.path === null || file.path === '' ? '（未提供路径）' : String(file.path));
        pathCode.title = file.path === undefined || file.path === null ? '' : String(file.path);
        head.append(op, pathCode);
        item.append(head);
        const kind = /\.png$/i.test(String(file.path || '')) ? 'PNG 图片（内容见上方预览）'
          : /\.mcmeta$/i.test(String(file.path || '')) ? '.mcmeta sidecar'
          : '文件';
        item.append(el('div', 'mw-file-kind', kind));
        addTextDiff(item, file);
        list.append(item);
      }
      body.append(list);
    }

    if(rebase){
      const foot = el('div', 'mw-confirm-rebase-note');
      foot.append(el('b', null, 'rebase 只认领新基线'));
      foot.append(el('p', null, '确认后草稿仍会保留；如果重新预检仍有冲突，必须再次查看并确认，绝不会自动覆盖磁盘。'));
      body.append(foot);
    }
  }

  function confirm(plan){
    return new Promise(resolve => {
      if(typeof document === 'undefined' || !document.body || !plan || typeof plan !== 'object'){
        resolve(false);
        return;
      }
      if(activeConfirm){
        activeConfirm.close(false);
      }

      const previousFocus = document.activeElement;
      const overlay = document.createElement('div');
      const id = 'mw-confirm-' + (++confirmSeq);
      overlay.className = 'mw-confirm' + (plan.rebase ? ' is-rebase' : '');
      overlay.setAttribute('role', 'presentation');
      overlay.innerHTML = confirmTemplate(id);
      const box = overlay.querySelector('.mw-confirm-box');
      const body = overlay.querySelector('[data-confirm-ref="body"]');
      const footnote = overlay.querySelector('[data-confirm-ref="footnote"]');
      const okButton = overlay.querySelector('[data-confirm-ref="ok"]');
      const cancelButton = overlay.querySelector('[data-confirm="cancel"]');

      const rebase = !!plan.rebase;
      overlay.querySelector('#' + id + '-title').textContent = rebase ? '保留草稿并采用新基线？' : '确认写回模组？';
      overlay.querySelector('#' + id + '-desc').textContent = rebase
        ? '这不是写回操作。请先核对最新磁盘、保留的草稿与重检文件。'
        : '可访问的写回确认：请先核对实际 PNG / .mcmeta 变更、工程原图与草稿。';
      okButton.textContent = rebase ? '保留草稿，采用新基线' : '确认写回';
      footnote.textContent = rebase
        ? '确认只保留草稿并认领新基线，不会改动磁盘。'
        : '确认后才会写入；取消不会改动磁盘。';

      fillConfirmBody(body, plan, id);

      let closed = false;
      const previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';

      function focusables(){
        return Array.prototype.slice.call(overlay.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )).filter(node => node.offsetParent !== null || node === document.activeElement);
      }

      function onKey(event){
        if(event.key === 'Escape'){
          event.preventDefault();
          close(false);
          return;
        }
        if(event.key !== 'Tab') return;
        const list = focusables();
        if(!list.length){
          event.preventDefault();
          box.focus();
          return;
        }
        const first = list[0];
        const last = list[list.length - 1];
        if(event.shiftKey && document.activeElement === first){
          event.preventDefault();
          last.focus();
        }else if(!event.shiftKey && document.activeElement === last){
          event.preventDefault();
          first.focus();
        }
      }

      function onClick(event){
        if(event.target === overlay){
          close(false);
          return;
        }
        const action = event.target.closest ? event.target.closest('[data-confirm]') : null;
        if(!action) return;
        const value = action.getAttribute('data-confirm');
        if(value === 'ok') close(true);
        else close(false);
      }

      function close(result){
        if(closed) return;
        closed = true;
        document.removeEventListener('keydown', onKey, true);
        overlay.removeEventListener('click', onClick);
        if(overlay.parentNode) overlay.parentNode.removeChild(overlay);
        try{ document.body.style.overflow = previousOverflow; }catch(_){}
        if(activeConfirm && activeConfirm.overlay === overlay) activeConfirm = null;
        if(result && previousFocus && typeof previousFocus.focus === 'function' && document.contains(previousFocus)){
          try{ previousFocus.focus(); }catch(_){}
        }
        resolve(!!result);
      }

      const active = { overlay, close };
      activeConfirm = active;

      overlay.addEventListener('click', onClick);
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(overlay);
      const focusCancel = () => {
        if(closed) return;
        try{ cancelButton.focus(); }catch(_){ try{ box.focus(); }catch(__){} }
      };
      if(typeof requestAnimationFrame === 'function') requestAnimationFrame(focusCancel);
      else setTimeout(focusCancel, 0);
    });
  }

  let confirmSeq = 0;
  let activeConfirm = null;

  function buildPreviewFigure(label, sublabel, src, emptyText, kind, loading){
    const figure = el('figure', 'mw-preview-pane' + (kind === 'draft' ? ' is-draft' : ''));
    const cap = el('figcaption', 'mw-preview-cap');
    const titleWrap = el('span', 'mw-preview-titlewrap');
    titleWrap.append(el('span', 'mw-preview-title', label));
    if(kind === 'draft') titleWrap.append(el('span', 'mw-preview-tag', 'DRAFT'));
    const dim = el('span', 'mw-preview-dim', '');
    cap.append(titleWrap, dim);
    figure.append(cap);
    figure.append(el('span', 'mw-preview-sub', sublabel || ''));

    const frame = el('div', 'mw-preview checker' + (kind === 'draft' ? ' is-draft' : ''));
    const img = document.createElement('img');
    img.alt = label + '预览';
    img.decoding = 'async';
    img.hidden = true;
    img.draggable = false;

    const empty = el('div', 'mw-preview-empty');
    empty.append(makeIcon(IMG_SVG));
    const emptyLabel = el('span', null, emptyText || '暂无预览');
    empty.append(emptyLabel);
    frame.append(img, empty);

    const safe = safeImageSrc(src);
    if(safe){
      img.addEventListener('load', function(){
        img.hidden = false;
        empty.hidden = true;
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        dim.textContent = w && h ? w + '×' + h : '';
      });
      img.addEventListener('error', function(){
        img.hidden = true;
        img.removeAttribute('src');
        empty.hidden = false;
        emptyLabel.textContent = loading ? '正在读取…' : '图像读取失败';
        dim.textContent = '';
      });
      img.src = safe;
    }else{
      emptyLabel.textContent = src ? '不支持的图像地址' : (loading ? '正在读取…' : (emptyText || '暂无预览'));
      if(src) frame.classList.add('is-invalid');
    }

    figure.append(frame);
    return figure;
  }

  function create(host, actions){
    if(!host || host.nodeType !== 1){
      throw new TypeError('ModWorkspaceUI.create(host, actions): host 必须是 DOM 元素');
    }
    const act = actions && typeof actions === 'object' ? actions : {};
    const addedHostClass = !host.classList.contains('mw-host');
    if(addedHostClass) host.classList.add('mw-host');

    const root = document.createElement('section');
    root.className = 'mw';
    root.setAttribute('data-mod-workspace', '');
    root.setAttribute('aria-label', '模组工作区');
    root.innerHTML = '' +
      '<div class="mw-head">' +
        '<div class="mw-brand">' +
          '<span class="mw-logo" aria-hidden="true">' + LOGO_SVG + '</span>' +
          '<div class="mw-titles">' +
            '<div class="mw-eyebrow">MOD WORKSPACE</div>' +
            '<div class="mw-title">模组工作区</div>' +
          '</div>' +
        '</div>' +
        '<div class="mw-live" data-ref="live" aria-live="polite"></div>' +
        '<div class="mw-head-actions">' +
          '<button type="button" class="btn sm" data-mw-act="rename" data-ref="rename" hidden>重命名</button>' +
          '<button type="button" class="btn sm" data-mw-act="refresh" data-ref="refresh" hidden>重新扫描</button>' +
        '</div>' +
      '</div>' +
      '<div class="mw-progress" data-ref="progress" hidden><i></i></div>' +
      '<div class="mw-banners" data-ref="banners" aria-live="polite"></div>' +
      '<div class="mw-rootbar" data-ref="rootbar"></div>' +
      '<div class="mw-body">' +
        '<section class="mw-browser" aria-label="模组贴图资源">' +
          '<div class="mw-toolbar">' +
            '<label class="search mw-search" title="搜索资源 ID 或相对路径">' +
              SEARCH_SVG +
              '<input type="search" data-ref="search" autocomplete="off" spellcheck="false" placeholder="搜索资源 ID / 相对路径" aria-label="搜索资源 ID 或相对路径">' +
            '</label>' +
            '<button type="button" class="mw-search-clear" data-mw-act="clear-search" data-ref="clear" title="清空搜索" hidden>清空</button>' +
            '<div class="mw-toolbar-spacer"></div>' +
            '<span class="mw-count" data-ref="count">0 项</span>' +
            '<button type="button" class="btn sm mw-mode-btn" data-mw-act="mode" data-ref="mode" title="切换网格 / 列表">列表</button>' +
          '</div>' +
          '<div class="mw-listwrap" data-ref="listwrap">' +
            '<div class="mw-grid" data-ref="grid" role="listbox" aria-label="资源列表"></div>' +
            '<div class="mw-list-state" data-ref="liststate" hidden></div>' +
          '</div>' +
        '</section>' +
        '<aside class="mw-detail" data-ref="detail" aria-label="资源详情"></aside>' +
      '</div>';

    host.appendChild(root);

    const refs = {};
    root.querySelectorAll('[data-ref]').forEach(node => { refs[node.dataset.ref] = node; });

    const ui = {
      state: normalizeState({ available:true, workspace:null, entries:[], detail:null, loading:false }),
      selectedPath: '',
      pendingSelectPath: '',
      selectTimer: 0,
      selectSeq: 0,
      query: '',
      mode: 'grid',
      restoredUiKey: '',
      localBusy: false,
      actionError: '',
      thumbCache: new Map(),
      thumbPending: new Map(),
      thumbFailed: new Map(),
      thumbEpoch: 0,
      visiblePaths: new Set(),
      observer: null,
      destroyed: false,
      addedHostClass
    };

    function currentState(){
      return ui.state;
    }

    function selectedPath(){
      return ui.selectedPath || ui.state.selectedPath || (ui.state.detail && ui.state.detail.path) || '';
    }

    function restoreUiState(state){
      if(!state.uiState) return;
      const key = state.workspace && state.workspace.id ? String(state.workspace.id) : '';
      if(!key || ui.restoredUiKey === key) return;
      ui.query = state.uiState.query;
      ui.mode = state.uiState.mode;
      ui.restoredUiKey = key;
    }

    function persistUi(){
      if(typeof act.ui !== 'function') return;
      try{ act.ui({query:ui.query, mode:ui.mode}); }catch(_){}
    }

    function setLocalBusy(value){
      ui.localBusy = !!value;
      root.classList.toggle('is-busy', !!(ui.localBusy || ui.state.busy));
      root.classList.toggle('is-loading', !!ui.state.loading || ui.localBusy || ui.state.busy);
      root.setAttribute('aria-busy', String(!!(ui.localBusy || ui.state.busy || ui.state.loading)));
      refs.progress.hidden = !(ui.localBusy || ui.state.busy || ui.state.loading);
      syncControls();
      updateLive();
    }

    function setActionError(value){
      ui.actionError = value ? asText(value) : '';
      renderBanners(ui.state);
      syncControls();
      updateLive();
    }

    function teardownThumb(entry){
      if(!entry) return;
      const cached = ui.thumbCache.get(entry);
      if(cached && cached.blob){
        try{ URL.revokeObjectURL(cached.url); }catch(_){}
      }
      ui.thumbCache.delete(entry);
    }

    function clearThumbs(){
      ui.thumbEpoch++;
      ui.thumbPending.clear();
      ui.thumbFailed.clear();
      ui.thumbCache.forEach(cached => {
        if(cached && cached.blob){
          try{ URL.revokeObjectURL(cached.url); }catch(_){}
        }
      });
      ui.thumbCache.clear();
    }

    function trimThumbCache(){
      if(ui.thumbCache.size <= MAX_THUMB_CACHE) return;
      const order = Array.from(ui.thumbCache.entries()).sort((a, b) => a[1].used - b[1].used);
      for(const pair of order){
        if(ui.thumbCache.size <= MAX_THUMB_CACHE) break;
        const path = pair[0];
        if(ui.visiblePaths.has(path)) continue;
        const cached = pair[1];
        if(cached && cached.blob){
          try{ URL.revokeObjectURL(cached.url); }catch(_){}
        }
        ui.thumbCache.delete(path);
      }
    }

    function putThumb(path, signature, url){
      const old = ui.thumbCache.get(path);
      if(old && old.blob && old.url !== url){
        try{ URL.revokeObjectURL(old.url); }catch(_){}
      }
      const cached = {
        url,
        signature,
        blob: /^blob:/i.test(url),
        used: Date.now()
      };
      ui.thumbCache.set(path, cached);
      trimThumbCache();
      return cached;
    }

    function thumbFromCache(path, signature){
      const cached = ui.thumbCache.get(path);
      if(!cached) return null;
      if(cached.signature !== signature){
        if(cached.blob){
          try{ URL.revokeObjectURL(cached.url); }catch(_){}
        }
        ui.thumbCache.delete(path);
        return null;
      }
      cached.used = Date.now();
      return cached;
    }

    function markThumbFailed(thumb, path, signature, message){
      if(!thumb || !thumb.isConnected) return;
      ui.thumbFailed.set(path, signature);
      thumb.classList.remove('is-loading', 'has-thumb');
      thumb.classList.add('is-failed');
      const img = thumb.querySelector('img');
      if(img){
        img.hidden = true;
        img.removeAttribute('src');
      }
      const placeholder = thumb.querySelector('.mw-thumb-ph');
      if(placeholder) placeholder.hidden = true;

      let fail = thumb.querySelector('.mw-thumb-fail');
      if(!fail){
        fail = el('div', 'mw-thumb-fail');
        fail.append(el('span', 'mw-thumb-fail-text', message || '缩略图读取失败'));
        const retry = el('button', 'mw-thumb-retry', '重试');
        retry.type = 'button';
        retry.dataset.mwThumbRetry = path;
        fail.append(retry);
        thumb.append(fail);
      }
    }

    function applyThumbToElement(thumb, cached){
      if(!thumb || !thumb.isConnected || !cached || !cached.url) return;
      const img = thumb.querySelector('img');
      if(!img) return;
      const ph = thumb.querySelector('.mw-thumb-ph');
      const fail = thumb.querySelector('.mw-thumb-fail');
      if(fail) fail.remove();
      thumb.classList.remove('is-failed', 'is-loading');
      thumb.classList.add('has-thumb');
      if(ph) ph.hidden = true;
      img.hidden = false;
      if(img.getAttribute('src') !== cached.url){
        img.addEventListener('error', function once(){
          img.removeEventListener('error', once);
          if(ui.destroyed) return;
          teardownThumb(thumb.dataset.path);
          markThumbFailed(thumb, thumb.dataset.path, thumb.dataset.signature, '图像读取失败');
        });
        img.src = cached.url;
      }
      if(ui.observer){
        try{ ui.observer.unobserve(thumb); }catch(_){}
      }
    }

    function ensureThumb(thumb){
      if(!thumb || !thumb.isConnected || ui.destroyed) return;
      const path = thumb.dataset.path;
      const signature = thumb.dataset.signature;
      if(!path || !signature) return;
      if(thumb.classList.contains('has-thumb') || thumb.classList.contains('is-failed')) return;

      const cached = thumbFromCache(path, signature);
      if(cached){
        applyThumbToElement(thumb, cached);
        return;
      }
      if(ui.thumbFailed.get(path) === signature){
        markThumbFailed(thumb, path, signature);
        return;
      }
      if(typeof act.thumbnail !== 'function'){
        thumb.classList.remove('is-loading');
        const label = thumb.querySelector('.mw-thumb-ph-label');
        if(label) label.textContent = '无预览';
        if(ui.observer){
          try{ ui.observer.unobserve(thumb); }catch(_){}
        }
        return;
      }

      const key = path + '\u0000' + signature;
      let task = ui.thumbPending.get(key);
      if(!task){
        const epoch = ui.thumbEpoch;
        task = { waiters:[], epoch, promise:null };
        task.promise = Promise.resolve()
          .then(() => act.thumbnail(path))
          .then(value => {
            if(ui.destroyed || task.epoch !== ui.thumbEpoch) return null;
            if(value === '' || value === null || value === undefined){
              task.waiters.forEach(node => {
                if(!node || !node.isConnected) return;
                node.classList.remove('is-loading');
                const label = node.querySelector('.mw-thumb-ph-label');
                if(label) label.textContent = '无预览';
              });
              return null;
            }
            const safe = safeImageSrc(value);
            if(!safe) throw new Error('缩略图地址不可用');
            const cached = putThumb(path, signature, safe);
            task.waiters.forEach(node => {
              if(node && node.isConnected) applyThumbToElement(node, cached);
            });
            return cached;
          })
          .catch(error => {
            if(ui.destroyed || task.epoch !== ui.thumbEpoch) return null;
            const message = error && error.message ? error.message : '缩略图读取失败';
            task.waiters.forEach(node => {
              if(node && node.isConnected) markThumbFailed(node, path, signature, message);
            });
            return null;
          })
          .then(result => {
            if(ui.thumbPending.get(key) === task) ui.thumbPending.delete(key);
            return result;
          });
        ui.thumbPending.set(key, task);
      }
      task.waiters.push(thumb);
      thumb.classList.add('is-loading');
    }

    function loadVisibleThumbs(){
      if(ui.destroyed || !refs.grid || refs.grid.hidden) return;
      const box = refs.listwrap.getBoundingClientRect();
      const margin = 180;
      refs.grid.querySelectorAll('.mw-thumb').forEach(thumb => {
        if(thumb.classList.contains('has-thumb') || thumb.classList.contains('is-failed')) return;
        const rect = thumb.getBoundingClientRect();
        if(rect.bottom >= box.top - margin && rect.top <= box.bottom + margin){
          ensureThumb(thumb);
        }
      });
    }

    function setupThumbObserver(){
      if(ui.observer){
        try{ ui.observer.disconnect(); }catch(_){}
        ui.observer = null;
      }
      if(!refs.grid || refs.grid.hidden) return;
      const thumbs = Array.prototype.slice.call(refs.grid.querySelectorAll('.mw-thumb'));
      if(!thumbs.length) return;
      if(typeof IntersectionObserver === 'undefined'){
        loadVisibleThumbs();
        return;
      }
      ui.observer = new IntersectionObserver(entries => {
        entries.forEach(entry => {
          if(entry.isIntersecting){
            ensureThumb(entry.target);
            if(ui.observer){
              try{ ui.observer.unobserve(entry.target); }catch(_){}
            }
          }
        });
      }, { root:refs.listwrap, rootMargin:'180px 0px', threshold:0.01 });
      thumbs.forEach(thumb => {
        if(!thumb.classList.contains('has-thumb') && !thumb.classList.contains('is-failed')){
          ui.observer.observe(thumb);
        }
      });
      /* 初始可见卡同步开始缩略图，IntersectionObserver 只负责后续滚动。 */
      loadVisibleThumbs();
    }

    function renderRoot(state){
      const box = refs.rootbar;
      box.replaceChildren();
      if(!state.workspace){
        box.hidden = true;
        refs.rename.hidden = true;
        return;
      }
      box.hidden = false;
      const root = state.root;
      const readOnly = !!(root && root.readOnly);
      const bar = el('div', 'mw-root' + (root ? '' : ' is-empty') + (readOnly ? ' is-readonly' : '') +
        (state.available === false ? ' is-offline' : state.available === null ? ' is-checking' : ''));
      const badge = el('span', 'mw-root-art');
      badge.append(makeIcon(root ? LOGO_SVG : IMG_SVG));
      bar.append(badge);

      const main = el('div', 'mw-root-main');
      const top = el('div', 'mw-root-line');
      top.append(el('b', 'mw-root-name', root ? '已绑定资源根' : '尚未选择资源根'));
      if(readOnly){
        const lock = el('span', 'mw-root-lock');
        lock.append(makeIcon(LOCK_SVG), document.createTextNode('只读'));
        top.append(lock);
      }
      if(state.available === false){
        top.append(el('span', 'mw-root-offline', '当前不可访问'));
      }else if(state.available === null){
        top.append(el('span', 'mw-root-checking', '正在检查访问'));
      }
      main.append(top);

      const pathLine = el('div', 'mw-root-pathline');
      if(root && root.path){
        const code = el('code', 'mw-root-path mw-mono', String(root.path));
        code.title = String(root.path);
        pathLine.append(code);
      }else{
        pathLine.append(el('span', 'mw-root-prompt', '请选择直接包含 assets 的文件夹，例如 src/main/resources 或 shared/resources。'));
      }
      main.append(pathLine);

      bar.append(main);
      if(root && state.needsReconnect){
        bar.append(makeButton('reconnect', '重新连接', 'btn sm', !!state.busy || ui.localBusy));
        bar.append(makeButton('pick', '重新选择原目录', 'btn sm', !!state.busy || ui.localBusy));
      }
      box.append(bar);
      refs.rename.hidden = !root || typeof act.rename !== 'function';
      refs.refresh.hidden = !root || typeof act.refresh !== 'function';
    }

    function banner(kind, title, message, actionsList){
      const box = el('div', 'mw-banner is-' + kind);
      const art = el('span', 'mw-banner-art', kind === 'ok' ? '✓' : kind === 'warn' ? '!' : kind === 'err' ? '×' : 'i');
      art.setAttribute('aria-hidden', 'true');
      box.append(art);
      const text = el('div', 'mw-banner-text');
      if(title) text.append(el('b', null, title));
      if(message) text.append(el('p', null, message));
      box.append(text);
      if(actionsList && actionsList.length){
        const acts = el('div', 'mw-banner-actions');
        actionsList.forEach(item => acts.append(item));
        box.append(acts);
      }
      return box;
    }

    function renderBanners(state){
      const box = refs.banners;
      box.replaceChildren();
      if(ui.actionError){
        const dismiss = makeButton('dismiss-error', '关闭', 'btn sm');
        box.append(banner('err', '操作未完成', ui.actionError, [dismiss]));
      }
      if(state.error){
        const text = asText(state.error);
        if(text && text !== ui.actionError){
          const retry = makeButton('refresh', '重试', 'btn sm', typeof act.refresh !== 'function');
          box.append(banner('err', '读取模组资源失败', text, [retry]));
        }
      }
      if(state.needsReconnect){
        const reconnect = makeButton('reconnect', '重新授权', 'btn sm', typeof act.reconnect !== 'function');
        box.append(banner('warn', '资源根需要重新连接', '文件访问授权可能已过期。重新连接后可继续浏览；写回仍会逐项确认。', [reconnect]));
      }
      if(state.warnings.length){
        state.warnings.forEach((warning, index) => {
          const text = asText(warning);
          if(text) box.append(banner('warn', index === 0 ? '注意' : '', text));
        });
      }
      if(state.notice){
        const text = asText(state.notice);
        if(text) box.append(banner('ok', '提示', text));
      }
      box.hidden = !box.childNodes.length;
    }

    function renderToolbar(state){
      const search = refs.search;
      if(document.activeElement !== search) search.value = ui.query;
      refs.clear.hidden = !ui.query;
      refs.mode.textContent = ui.mode === 'grid' ? '列表' : '网格';
      refs.mode.title = ui.mode === 'grid' ? '切换到列表视图' : '切换到网格视图';
      refs.mode.disabled = !state.entries.length || state.available !== true;
      refs.search.disabled = !state.workspace || state.available !== true;
      if(state.available === false) refs.search.placeholder = '资源根不可访问';
      else if(state.available === null) refs.search.placeholder = '正在检查文件访问…';
      else if(!state.workspace) refs.search.placeholder = '连接资源根后搜索';
      else refs.search.placeholder = '搜索资源 ID / 相对路径';
    }

    function makeStatePanel(opts){
      const panel = el('div', 'mw-empty is-' + (opts.tone || 'neutral'));
      if(opts.art === 'loading'){
        panel.append(el('div', 'mw-spinner'));
      }else if(opts.art === 'lock'){
        const art = el('div', 'mw-empty-art');
        art.append(makeIcon(LOCK_SVG));
        panel.append(art);
      }else if(opts.art === 'image'){
        const art = el('div', 'mw-empty-art');
        art.append(makeIcon(IMG_SVG));
        panel.append(art);
      }else if(opts.art === 'search'){
        const art = el('div', 'mw-empty-art');
        art.append(makeIcon(SEARCH_SVG));
        panel.append(art);
      }else if(opts.art === 'warn'){
        panel.append(el('div', 'mw-empty-art mw-empty-mark', '!'));
      }else{
        const art = el('div', 'mw-empty-art');
        art.append(makeIcon(LOGO_SVG));
        panel.append(art);
      }
      if(opts.kicker) panel.append(el('div', 'mw-empty-kicker', opts.kicker));
      panel.append(el('h3', 'mw-empty-title', opts.title));
      if(opts.message){
        const p = el('p', 'mw-empty-text');
        p.textContent = opts.message;
        panel.append(p);
      }
      if(opts.codeHint){
        const p = el('p', 'mw-empty-text mw-empty-codehint');
        p.append(document.createTextNode('选择直接包含 '));
        p.append(el('code', 'mw-mono', 'assets'));
        p.append(document.createTextNode(' 的文件夹，例如 '));
        p.append(el('code', 'mw-mono', 'src/main/resources'));
        p.append(document.createTextNode(' 或 '));
        p.append(el('code', 'mw-mono', 'shared/resources'));
        p.append(document.createTextNode('。只读取资源，不写入生成目录或依赖。'));
        panel.append(p);
      }
      if(opts.fine) panel.append(el('p', 'mw-empty-fine', opts.fine));
      if(opts.actions && opts.actions.length){
        const row = el('div', 'mw-empty-actions');
        opts.actions.forEach(button => row.append(button));
        panel.append(row);
      }
      return panel;
    }

    function renderListState(state, reason){
      refs.grid.hidden = true;
      refs.grid.replaceChildren();
      refs.liststate.hidden = false;
      refs.liststate.replaceChildren();
      if(ui.observer){
        try{ ui.observer.disconnect(); }catch(_){}
        ui.observer = null;
      }
      ui.visiblePaths.clear();
      refs.count.textContent = reason === 'no-match' ? '0 / ' + state.entries.length + ' 项' : '0 项';

      let panel;
      if(reason === 'unavailable'){
        const buttons = [];
        if(typeof act.reconnect === 'function') buttons.push(makeButton('reconnect', '重新授权', 'btn pri', !!state.busy || ui.localBusy));
        if(typeof act.pick === 'function') buttons.push(makeButton('pick', '选择资源根', 'btn', !!state.busy || ui.localBusy));
        if(typeof act.refresh === 'function') buttons.push(makeButton('refresh', '重试刷新', 'btn', !!state.busy || ui.localBusy));
        panel = makeStatePanel({
          tone:'err',
          art:'lock',
          kicker:'ACCESS UNAVAILABLE',
          title:'无法访问模组资源根',
          message:'当前没有可用的读取授权，或桌面端没有返回资源根信息。请重新连接，或重新选择直接包含 assets 的文件夹。',
          codeHint:true,
          fine:'只读浏览也不需要写入生成目录或依赖。',
          actions:buttons
        });
      }else if(reason === 'checking'){
        panel = makeStatePanel({
          tone:'loading',
          art:'loading',
          kicker:'CHECKING ACCESS',
          title:'正在检查本地文件访问…',
          message:'正在确认当前运行环境能否直接读取资源根。网页模式仍然可以只读浏览，但不能写回工程目录。',
          fine:'检查完成后会显示资源列表。'
        });
      }else if(reason === 'no-workspace'){
        panel = makeStatePanel({
          tone:'intro',
          art:'image',
          kicker:'MOD WORKSPACE',
          title:'连接一个模组资源根',
          message:'把模组工程里直接包含 assets 的文件夹交给工作区，即可查看工程原图、sidecar 和草稿状态。',
          codeHint:true,
          fine:'只读浏览 · 修改前逐项确认 · 不会自动覆盖磁盘',
          actions:typeof act.pick === 'function' ? [makeButton('pick', '选择资源根', 'btn pri', !!state.busy || ui.localBusy)] : []
        });
      }else if(reason === 'no-root'){
        panel = makeStatePanel({
          tone:'intro',
          art:'image',
          kicker:'ROOT REQUIRED',
          title:'选择模组的资源根',
          message:'直接读取工程里的纹理，不需要先导入 PNG 或资源包。',
          codeHint:true,
          fine:'支持只读浏览；写回前仍需确认实际文件变更。',
          actions:typeof act.pick === 'function' ? [makeButton('pick', '选择资源根', 'btn pri', !!state.busy || ui.localBusy)] : []
        });
      }else if(reason === 'loading'){
        panel = makeStatePanel({
          tone:'loading',
          art:'loading',
          kicker:'READING',
          title:'正在读取模组资源…',
          message:'正在扫描资源根下的贴图与 sidecar。缩略图只会在卡片进入可见区域后加载。',
          fine:'不会缓存全部原图。'
        });
      }else if(reason === 'error'){
        const buttons = [];
        if(typeof act.refresh === 'function') buttons.push(makeButton('refresh', '重新读取', 'btn pri', !!state.busy || ui.localBusy));
        if(typeof act.reconnect === 'function') buttons.push(makeButton('reconnect', '重新授权', 'btn', !!state.busy || ui.localBusy));
        panel = makeStatePanel({
          tone:'err',
          art:'warn',
          kicker:'READ FAILED',
          title:'资源读取失败',
          message:asText(state.error) || 'controller 返回了错误，但没有提供错误详情。',
          fine:'如果资源根刚刚移动或权限变化，请刷新或重新授权。',
          actions:buttons
        });
      }else if(reason === 'no-match'){
        panel = makeStatePanel({
          tone:'neutral',
          art:'search',
          kicker:'NO MATCH',
          title:'没有匹配的资源',
          message:'没有资源 ID 或相对路径匹配「' + ui.query + '」。',
          fine:'搜索会同时匹配资源 ID 与完整相对路径。',
          actions:[makeButton('clear-search', '清空搜索', 'btn pri')]
        });
      }else{
        const buttons = [];
        if(typeof act.refresh === 'function') buttons.push(makeButton('refresh', '刷新资源', 'btn pri', !!state.busy || ui.localBusy));
        if(typeof act.pick === 'function') buttons.push(makeButton('pick', '更换资源根', 'btn', !!state.busy || ui.localBusy));
        panel = makeStatePanel({
          tone:'neutral',
          art:'image',
          kicker:'NO TEXTURES',
          title:'资源根里还没有贴图',
          message:readOnlyOf(state) ? '当前资源根是只读浏览，且没有发现可预览的 PNG 贴图。' : '没有发现可预览的 PNG 贴图。请确认选择的文件夹直接包含 assets。',
          codeHint:true,
          fine:'只读浏览不会写入磁盘。',
          actions:buttons
        });
      }
      refs.liststate.append(panel);
    }

    function buildCard(entry, state, selected){
      const meta = statusMeta(entry.status);
      const sig = entrySignature(entry, state.previewVersion);
      const card = el('div', 'mw-card' + (selected === entry.path ? ' is-selected' : ''));
      card.setAttribute('role', 'option');
      card.setAttribute('aria-selected', selected === entry.path ? 'true' : 'false');
      card.setAttribute('aria-label', entry.id + '，' + meta.label + '，' + entry.path + (entry.mcmeta ? '，包含 sidecar' : ''));
      card.dataset.path = entry.path;
      card.dataset.signature = sig;
      card.title = entry.path;
      card.tabIndex = -1;

      const thumb = el('div', 'mw-thumb');
      thumb.dataset.path = entry.path;
      thumb.dataset.signature = sig;
      const ph = el('div', 'mw-thumb-ph');
      ph.append(makeIcon(IMG_SVG));
      ph.append(el('span', 'mw-thumb-ph-label', 'PNG'));
      thumb.append(ph);

      const img = document.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.loading = 'lazy';
      img.draggable = false;
      img.hidden = true;
      thumb.append(img);
      thumb.append(makeStatus(entry.status, 'mw-thumb-status'));
      card.append(thumb);

      const body = el('div', 'mw-card-body');
      const id = el('div', 'mw-card-id', entry.id);
      id.title = entry.id;
      const path = el('code', 'mw-card-path mw-mono', entry.path);
      path.title = entry.path;
      const metaLine = el('div', 'mw-card-meta');
      metaLine.append(makeStatus(entry.status, 'mw-card-pill'));
      if(entry.mcmeta){
        metaLine.append(el('span', 'mw-mini', 'sidecar'));
        const hasMetaText = typeof entry.mcmeta === 'object' ||
          (typeof entry.mcmeta === 'string' && entry.mcmeta.trim().charAt(0) === '{');
        if(hasMetaText) metaLine.append(el('span', 'mw-mini is-muted', 'mcmeta'));
      }else{
        metaLine.append(el('span', 'mw-mini is-muted', '无 sidecar'));
      }
      body.append(id, path, metaLine);
      card.append(body);

      const cached = thumbFromCache(entry.path, sig);
      if(cached){
        applyThumbToElement(thumb, cached);
      }else if(ui.thumbFailed.get(entry.path) === sig){
        markThumbFailed(thumb, entry.path, sig);
      }
      return card;
    }

    function renderList(state){
      const wrap = refs.listwrap;
      const previousScroll = wrap.scrollTop;
      const active = document.activeElement;
      const activeCard = active && active.closest ? active.closest('.mw-card') : null;
      const restoreFocus = activeCard && refs.grid.contains(activeCard) ? activeCard.dataset.path : '';

      let reason = '';
      if(state.available === false) reason = 'unavailable';
      else if(state.loading && !state.entries.length) reason = 'loading';
      else if(state.available === null) reason = 'checking';
      else if(!state.workspace) reason = 'no-workspace';
      else if(!state.root) reason = 'no-root';
      else if(state.error && !state.entries.length) reason = 'error';

      if(reason){
        renderListState(state, reason);
        if(restoreFocus && document.activeElement === active && typeof refs.search.focus === 'function') refs.search.focus();
        return;
      }

      const filtered = state.entries.filter(entry => matchesQuery(entry, ui.query));
      const selected = selectedPath();
      ui.visiblePaths = new Set(filtered.map(entry => entry.path));

      if(!filtered.length){
        if(state.entries.length && ui.query.trim()) renderListState(state, 'no-match');
        else renderListState(state, 'empty');
        if(restoreFocus && document.activeElement === active && typeof refs.search.focus === 'function') refs.search.focus();
        return;
      }

      if(ui.observer){
        try{ ui.observer.disconnect(); }catch(_){}
        ui.observer = null;
      }
      refs.grid.hidden = false;
      refs.liststate.hidden = true;
      refs.liststate.replaceChildren();
      refs.grid.className = 'mw-grid' + (ui.mode === 'list' ? ' is-list' : '');
      const fragment = document.createDocumentFragment();
      filtered.forEach(entry => fragment.append(buildCard(entry, state, selected)));
      refs.grid.replaceChildren(fragment);

      let roving = null;
      const cards = Array.prototype.slice.call(refs.grid.querySelectorAll('.mw-card'));
      cards.forEach(card => {
        if(card.dataset.path === selected){ roving = card; }
      });
      if(!roving && cards.length) roving = cards[0];
      cards.forEach(card => { card.tabIndex = card === roving ? 0 : -1; });

      refs.count.textContent = ui.query.trim()
        ? filtered.length + ' / ' + state.entries.length + ' 项'
        : filtered.length + ' 项';

      wrap.scrollTop = previousScroll;
      if(restoreFocus){
        const next = cards.find(card => card.dataset.path === restoreFocus);
        if(next){
          try{ next.focus({ preventScroll:true }); }catch(_){ next.focus(); }
        }
      }
      setupThumbObserver();
    }

    function appendActions(container, state, detail, entry, path){
      const actionRow = el('div', 'mw-action-row');
      const openBtn = makeButton('open', '打开画布', 'btn mw-open-btn', !canOpen(state, act) || !!(state.busy || ui.localBusy),
        '只编辑草稿，不会写回模组');
      const applyBtn = makeButton('apply', '应用到模组', 'btn pri mw-apply-btn', !canApply(state, act) || !!(state.busy || ui.localBusy),
        canApply(state, act) ? '写回前会先显示实际 PNG / .mcmeta 变更并请求确认' : '只有存在可应用的草稿时才能写回');
      actionRow.append(openBtn, applyBtn);
      container.append(actionRow);
      container.append(el('p', 'mw-fine', '「打开画布」只编辑草稿；「应用到模组」才会在确认后写回磁盘。'));

      const importBtn = makeButton('import-draft', '从创作工作区选稿', 'btn sm mw-import-btn',
        !canImportDraft(state, act) || !!(state.busy || ui.localBusy),
        typeof act.importDraft === 'function' ? '从创作工作区挑一张作品作为本资源的草稿' : 'controller 未提供 importDraft');
      const importRow = el('div', 'mw-import-row');
      importRow.append(importBtn);
      if(detail?.draft && typeof act.discard === 'function'){
        importRow.append(makeButton('discard', '放弃本地草稿…', 'btn sm', !!(state.busy || ui.localBusy)));
      }
      container.append(importRow);

      if(readOnlyOf(state)){
        container.append(el('p', 'mw-fine is-warn-text', '资源根为只读：可以浏览和打开画布，但「应用到模组」保持禁用。'));
      }
    }

    function renderDetail(state){
      const box = refs.detail;
      const previousScroll = box.scrollTop;
      box.replaceChildren();
      const path = selectedPath();

      if(state.available === false){
        const unavailable = el('div', 'mw-detail-empty is-err');
        const art = el('div', 'mw-detail-empty-art');
        art.append(makeIcon(LOCK_SVG));
        unavailable.append(art);
        unavailable.append(el('div', 'mw-eyebrow', 'ACCESS UNAVAILABLE'));
        unavailable.append(el('strong', null, '资源根不可访问'));
        unavailable.append(el('span', null, '重新授权或选择资源根后，才能读取原图、草稿与 sidecar。'));
        if(typeof act.reconnect === 'function'){
          const row = el('div', 'mw-empty-actions');
          row.append(makeButton('reconnect', '重新授权', 'btn pri', !!(state.busy || ui.localBusy)));
          unavailable.append(row);
        }
        box.append(unavailable);
        box.scrollTop = previousScroll;
        return;
      }

      if(state.available === null){
        const checking = el('div', 'mw-detail-empty');
        const art = el('div', 'mw-detail-empty-art');
        art.append(makeIcon(LOCK_SVG));
        checking.append(art);
        checking.append(el('div', 'mw-eyebrow', 'CHECKING ACCESS'));
        checking.append(el('strong', null, '正在检查文件访问…'));
        checking.append(el('span', null, '检查完成后即可预览原图、草稿与 sidecar。'));
        box.append(checking);
        box.scrollTop = previousScroll;
        return;
      }

      if(!path){
        const empty = el('div', 'mw-detail-empty');
        const art = el('div', 'mw-detail-empty-art');
        art.append(makeIcon(IMG_SVG));
        empty.append(art);
        empty.append(el('div', 'mw-eyebrow', 'RESOURCE PREVIEW'));
        empty.append(el('strong', null, '选择一张资源'));
        empty.append(el('span', null, '查看工程原图 / 草稿并列预览、完整相对路径、sidecar 与写回状态。'));
        const legend = el('div', 'mw-legend');
        STATUS_ORDER.forEach(key => {
          const row = el('span', 'mw-legend-item');
          row.append(makeStatus(key));
          legend.append(row);
        });
        empty.append(legend);
        box.append(empty);
        box.scrollTop = previousScroll;
        return;
      }

      const entry = findEntry(state, path);
      const detail = state.detail && state.detail.path === path ? state.detail : null;
      const pending = ui.pendingSelectPath === path && !detail;
      const status = detail ? detail.status : (entry ? entry.status : 'source');
      const meta = statusMeta(status);
      const wrap = el('div', 'mw-detail-inner');

      const head = el('div', 'mw-detail-head');
      const titleWrap = el('div', 'mw-detail-titlewrap');
      titleWrap.append(el('div', 'mw-eyebrow', 'SELECTED RESOURCE'));
      const title = el('h3', 'mw-detail-title', entry ? entry.id : baseName(path));
      title.title = entry ? entry.id : path;
      titleWrap.append(title);
      const rel = el('code', 'mw-detail-path mw-mono', path);
      rel.title = path;
      titleWrap.append(rel);
      head.append(titleWrap, makeStatus(status));
      wrap.append(head);

      const hint = el('div', 'mw-status-hint hint-' + meta.cls);
      hint.append(el('b', null, meta.label));
      hint.append(el('p', null, meta.desc));
      wrap.append(hint);

      appendActions(wrap, state, detail, entry, path);

      if(pending || (detail && detail.loading)){
        const loading = el('div', 'mw-inline-loading');
        loading.append(el('i', 'mw-inline-spinner'));
        loading.append(el('span', null, '正在读取工程原图与草稿…'));
        wrap.append(loading);
      }

      if(detail && detail.error){
        const error = el('div', 'mw-alert is-err');
        error.append(el('b', null, '资源读取失败'));
        error.append(el('p', null, asText(detail.error)));
        error.append(makeButton('retry-detail', '重新读取', 'btn sm', !!(state.busy || ui.localBusy), '重新请求这一张资源的原图与草稿'));
        wrap.append(error);
      }

      const metaBox = el('div', 'mw-detail-meta');
      metaBox.append(makeMetaRow('资源 ID', entry ? entry.id : baseName(path), { code:true }));
      metaBox.append(makeMetaRow('相对路径', path, { code:true }));
      const sidecarPath = sidecarPathFor(entry, detail, path);
      metaBox.append(makeMetaRow('sidecar', sidecarPath || '无', { code:!!sidecarPath }));
      if(state.root && state.root.path) metaBox.append(makeMetaRow('资源根', state.root.path, { code:true }));
      if(detail && detail.appliedAt) metaBox.append(makeMetaRow('应用时间', formatWhen(detail.appliedAt)));
      wrap.append(metaBox);

      const sidecarText = sidecarContent(sidecarValueFor(entry, detail));
      if(sidecarText){
        const mc = el('details', 'mw-mcmeta');
        mc.append(el('summary', null, '查看 sidecar 内容'));
        mc.append(el('pre', 'mw-mcmeta-pre', sidecarText));
        wrap.append(mc);
      }

      const compare = el('div', 'mw-compare');
      const originalLoading = !!(detail && detail.loading) || pending;
      compare.append(
        buildPreviewFigure('工程原图', '当前磁盘原图', detail ? detail.original : '', detail ? '原图不可用' : (originalLoading ? '正在读取…' : '打开资源后读取'), 'original', originalLoading),
        buildPreviewFigure('草稿', '待应用的本地版本', detail ? detail.draft : '', detail && detail.status === 'source' ? '尚未创建草稿' : (detail ? '无草稿预览' : (originalLoading ? '正在读取…' : '打开资源后读取')), 'draft', originalLoading)
      );
      wrap.append(compare);

      if(detail && detail.conflict || status === 'conflict'){
        const conflict = el('div', 'mw-alert is-warn');
        conflict.append(el('b', null, '磁盘已变化'));
        conflict.append(el('p', null, '草稿仍然保留。请先查看最新磁盘内容，再明确选择以磁盘为新基线重新预检；不会自动覆盖。'));
        const conflictText = detail ? asText(detail.conflict) : '';
        if(conflictText && conflictText !== 'true'){
          const details = el('details', 'mw-conflict-details');
          details.append(el('summary', null, '查看变化详情'));
          details.append(el('pre', 'mw-conflict-pre', conflictText));
          conflict.append(details);
        }
        const rebaseBtn = makeButton('rebase', '保留草稿，采用最新磁盘基线…', 'btn mw-warn-btn',
          !canRebase(state, act) || !!(state.busy || ui.localBusy),
          '不是写回：保留草稿并以最新磁盘内容重新预检');
        conflict.append(rebaseBtn);
        conflict.append(el('p', 'mw-fine', '这不是写回。确认后会先读取最新磁盘并重新预检，只有再次确认才会应用。'));
        wrap.append(conflict);
      }

      if(status === 'missing'){
        const missing = el('div', 'mw-alert is-err');
        missing.append(el('b', null, '路径丢失'));
        missing.append(el('p', null, '磁盘上已经没有这个路径。可以刷新状态或更换资源根；应用写回已禁用。'));
        wrap.append(missing);
      }

      if(status === 'missing' || status === 'readOnly' || readOnlyOf(state)){
        wrap.append(el('div', 'mw-inline-note', '只读或路径丢失状态不会产生写回；如需写入，请重新授权或选择可写的资源根。'));
      }

      box.append(wrap);
      box.scrollTop = previousScroll;
    }

    function syncControls(){
      const state = ui.state;
      const hardBusy = !!(state.busy || ui.localBusy);
      const loading = !!state.loading;
      const blocked = hardBusy || loading;
      refs.refresh.disabled = blocked || !state.workspace || typeof act.refresh !== 'function';
      refs.rename.disabled = blocked || typeof act.rename !== 'function';
      refs.clear.disabled = !ui.query;
      if(refs.mode) refs.mode.disabled = blocked || state.available !== true || !state.entries.length;

      const path = selectedPath();
      const controls = root.querySelectorAll('[data-mw-act]');
      controls.forEach(button => {
        const cmd = button.dataset.mwAct;
        if(cmd === 'apply'){
          button.disabled = blocked || !canApply(state, act);
        }else if(cmd === 'open'){
          button.disabled = blocked || !canOpen(state, act);
        }else if(cmd === 'import-draft'){
          button.disabled = blocked || !canImportDraft(state, act);
        }else if(cmd === 'discard'){
          button.disabled = blocked || !state.detail?.draft || typeof act.discard !== 'function';
        }else if(cmd === 'rebase'){
          button.disabled = blocked || !canRebase(state, act);
        }else if(cmd === 'retry-detail'){
          button.disabled = blocked || !path;
        }else if(cmd === 'reconnect'){
          button.disabled = blocked || typeof act.reconnect !== 'function';
        }else if(cmd === 'refresh'){
          if(button !== refs.refresh) button.disabled = blocked || typeof act.refresh !== 'function';
        }else if(cmd === 'pick'){
          button.disabled = blocked || typeof act.pick !== 'function';
        }
      });
      root.classList.toggle('is-busy', hardBusy);
      root.classList.toggle('is-loading', loading || hardBusy);
      refs.progress.hidden = !(hardBusy || loading);
      root.setAttribute('aria-busy', String(hardBusy || loading));
    }

    function updateLive(){
      const state = ui.state;
      const bits = [];
      if(ui.localBusy || state.busy) bits.push('处理中…');
      else if(state.loading) bits.push('正在读取…');
      if(state.workspace && state.workspace.name) bits.push(String(state.workspace.name));
      if(readOnlyOf(state)) bits.push('只读');
      const path = selectedPath();
      if(path) bits.push(baseName(path));
      if(!bits.length) bits.push('等待资源根');
      refs.live.textContent = bits.join(' · ');
    }

    function render(next){
      if(ui.destroyed) return;
      const state = normalizeState(next);
      ui.state = state;

      const detailPath = state.detail && state.detail.path ? state.detail.path : '';
      if(detailPath) ui.selectedPath = detailPath;
      else if(state.selectedPath) ui.selectedPath = state.selectedPath;
      if(ui.selectedPath && !findEntry(state, ui.selectedPath) && !(state.detail && state.detail.path === ui.selectedPath)){
        ui.selectedPath = '';
      }
      if(ui.selectedPath !== ui.pendingSelectPath && !state.detail) ui.pendingSelectPath = '';
      if(!ui.selectedPath && state.detail && state.detail.path) ui.selectedPath = state.detail.path;
      restoreUiState(state);

      renderRoot(state);
      renderBanners(state);
      renderToolbar(state);
      renderList(state);
      renderDetail(state);
      syncControls();
      updateLive();
      root.classList.toggle('is-busy', !!(state.busy || ui.localBusy));
      root.classList.toggle('is-loading', !!(state.loading || state.busy || ui.localBusy));
      refs.progress.hidden = !(state.loading || state.busy || ui.localBusy);
      root.setAttribute('aria-busy', String(!!(state.loading || state.busy || ui.localBusy)));
    }

    function consumeResult(result, kind){
      if(!result || ui.destroyed) return result;
      if(result && typeof result === 'object' && (result.entries !== undefined || result.workspace !== undefined || result.available !== undefined)){
        render(result);
        return result;
      }
      if(kind === 'select' && result && typeof result === 'object' && typeof result.path === 'string' &&
        (result.original !== undefined || result.draft !== undefined || result.status !== undefined || result.loading !== undefined)){
        ui.state = Object.assign({}, ui.state, { detail:normalizeDetail(result), selectedPath:result.path });
        render(ui.state);
      }
      return result;
    }

    function runAction(kind, invoke, opts){
      const options = opts || {};
      if(ui.destroyed) return Promise.resolve(null);
      if(ui.localBusy && !options.allowConcurrent) return Promise.resolve(null);
      if(!options.silent){
        ui.localBusy = true;
        ui.actionError = '';
        setLocalBusy(true);
        renderBanners(ui.state);
      }
      let result;
      try{
        result = invoke();
      }catch(error){
        if(options.silent){
          setActionError(error && error.message ? error.message : error);
        }else{
          ui.localBusy = false;
          setLocalBusy(false);
          setActionError(error && error.message ? error.message : error);
        }
        return Promise.resolve(null);
      }
      return Promise.resolve(result).then(value => {
        return consumeResult(value, kind);
      }).catch(error => {
        setActionError(error && error.message ? error.message : error);
        return null;
      }).finally(() => {
        if(!options.silent){
          ui.localBusy = false;
          setLocalBusy(false);
        }
      });
    }

    function selectPath(path, opts){
      const options = opts || {};
      if(!path || ui.destroyed) return;
      const entry = findEntry(ui.state, path);
      if(!entry && !(ui.state.detail && ui.state.detail.path === path)) return;
      const changed = selectedPath() !== path;
      ui.selectedPath = path;
      if(options.keyboard) ui.pendingSelectPath = path;
      syncSelection();
      updateLive();
      if(!changed && ui.state.detail && ui.state.detail.path === path && !options.force) return;

      if(options.keyboard){
        if(ui.selectTimer) clearTimeout(ui.selectTimer);
        ui.selectTimer = setTimeout(() => {
          ui.selectTimer = 0;
          if(ui.destroyed || ui.selectedPath !== path) return;
          ui.pendingSelectPath = path;
          runAction('select', () => act.select(path), { silent:true });
          renderDetail(ui.state);
        }, 90);
        return;
      }
      if(ui.selectTimer){ clearTimeout(ui.selectTimer); ui.selectTimer = 0; }
      ui.pendingSelectPath = path;
      ui.actionError = '';
      renderDetail(ui.state);
      runAction('select', () => act.select(path), { silent:true });
    }

    function syncSelection(){
      if(!refs.grid) return;
      const current = selectedPath();
      const cards = Array.prototype.slice.call(refs.grid.querySelectorAll('.mw-card'));
      cards.forEach(card => {
        const on = card.dataset.path === current;
        card.classList.toggle('is-selected', on);
        card.setAttribute('aria-selected', on ? 'true' : 'false');
        card.tabIndex = on ? 0 : -1;
      });
      if(!cards.length) return;
      const currentCard = cards.find(card => card.dataset.path === current);
      if(currentCard) currentCard.tabIndex = 0;
      else if(cards.length) cards[0].tabIndex = 0;
    }

    function moveCardFocus(event){
      const cards = Array.prototype.slice.call(refs.grid.querySelectorAll('.mw-card'));
      if(!cards.length) return;
      const active = document.activeElement;
      let index = cards.indexOf(active && active.closest ? active.closest('.mw-card') : null);
      if(index < 0){
        const current = selectedPath();
        index = cards.findIndex(card => card.dataset.path === current);
      }
      if(index < 0) index = 0;
      let columns = 1;
      const firstTop = cards[0].offsetTop;
      while(columns < cards.length && cards[columns].offsetTop === firstTop) columns++;
      let next = index;
      if(event.key === 'ArrowRight') next = Math.min(cards.length - 1, index + 1);
      else if(event.key === 'ArrowLeft') next = Math.max(0, index - 1);
      else if(event.key === 'ArrowDown') next = Math.min(cards.length - 1, index + columns);
      else if(event.key === 'ArrowUp') next = Math.max(0, index - columns);
      else if(event.key === 'Home') next = 0;
      else if(event.key === 'End') next = cards.length - 1;
      else return;
      event.preventDefault();
      const card = cards[next];
      card.focus();
      try{ card.scrollIntoView({ block:'nearest', inline:'nearest' }); }catch(_){}
      selectPath(card.dataset.path, { keyboard:true });
    }

    function onRootClick(event){
      const retry = event.target.closest ? event.target.closest('[data-mw-thumb-retry]') : null;
      if(retry){
        event.preventDefault();
        event.stopPropagation();
        const path = retry.dataset.mwThumbRetry;
        if(!path) return;
        const card = retry.closest('.mw-card');
        const signature = card ? card.dataset.signature : '';
        ui.thumbFailed.delete(path);
        teardownThumb(path);
        const thumb = retry.closest('.mw-thumb');
        if(thumb && card){
          thumb.classList.remove('is-failed');
          thumb.classList.add('is-loading');
          const fail = thumb.querySelector('.mw-thumb-fail');
          if(fail) fail.remove();
          const ph = thumb.querySelector('.mw-thumb-ph');
          if(ph) ph.hidden = false;
          const label = thumb.querySelector('.mw-thumb-ph-label');
          if(label) label.textContent = 'PNG';
          if(ui.observer){
            try{ ui.observer.observe(thumb); }catch(_){}
          }
          ensureThumb(thumb);
        }
        return;
      }

      const action = event.target.closest ? event.target.closest('[data-mw-act]') : null;
      if(action){
        event.preventDefault();
        const cmd = action.dataset.mwAct;
        handleAction(cmd);
        return;
      }

      const card = event.target.closest ? event.target.closest('.mw-card') : null;
      if(card && refs.grid.contains(card)){
        try{ card.focus({ preventScroll:true }); }catch(_){ try{ card.focus(); }catch(__){} }
        selectPath(card.dataset.path, {});
      }
    }

    function handleAction(cmd){
      const state = currentState();
      const path = selectedPath();
      if((state.busy || ui.localBusy || state.loading) &&
        ['open','apply','import-draft','discard','rebase','retry-detail','reconnect','pick','refresh','rename'].indexOf(cmd) >= 0) return;
      if(cmd === 'dismiss-error'){
        setActionError('');
        return;
      }
      if(cmd === 'clear-search'){
        ui.query = '';
        refs.search.value = '';
        refs.clear.hidden = true;
        persistUi();
        renderToolbar(state);
        renderList(state);
        syncControls();
        updateLive();
        return;
      }
      if(cmd === 'mode'){
        ui.mode = ui.mode === 'grid' ? 'list' : 'grid';
        persistUi();
        renderToolbar(state);
        renderList(state);
        syncControls();
        return;
      }
      if(cmd === 'pick'){
        if(typeof act.pick !== 'function') return;
        runAction('pick', () => act.pick());
        return;
      }
      if(cmd === 'rename'){
        if(typeof act.rename === 'function') act.rename();
        return;
      }
      if(cmd === 'refresh'){
        if(typeof act.refresh !== 'function') return;
        ui.thumbFailed.clear();
        runAction('refresh', () => act.refresh());
        return;
      }
      if(cmd === 'reconnect'){
        if(typeof act.reconnect !== 'function') return;
        runAction('reconnect', () => act.reconnect());
        return;
      }
      if(cmd === 'open'){
        if(!path || typeof act.open !== 'function' || !canOpen(state, act)) return;
        runAction('open', () => act.open(path));
        return;
      }
      if(cmd === 'apply'){
        if(!path || typeof act.apply !== 'function' || !canApply(state, act)) return;
        /* controller 的 apply 需要在写回前调用 ModWorkspaceUI.confirm(plan)。 */
        runAction('apply', () => act.apply(path));
        return;
      }
      if(cmd === 'import-draft'){
        if(!path || typeof act.importDraft !== 'function' || !canImportDraft(state, act)) return;
        /* 已有草稿时的保留 / 替换确认由 controller 负责。 */
        runAction('import-draft', () => act.importDraft(path));
        return;
      }
      if(cmd === 'discard'){
        if(path && state.detail?.draft && typeof act.discard === 'function') runAction('discard', () => act.discard(path));
        return;
      }
      if(cmd === 'rebase'){
        if(!path || typeof act.rebase !== 'function' || !canRebase(state, act)) return;
        /* rebase 产生的 plan 必须经 confirm(plan) 以 rebase 模式确认。 */
        runAction('rebase', () => act.rebase(path));
        return;
      }
      if(cmd === 'retry-detail'){
        if(!path || typeof act.select !== 'function') return;
        runAction('select', () => act.select(path), { silent:true });
        return;
      }
    }

    function onRootKeydown(event){
      if(event.target === refs.search){
        if(event.key === 'Escape' && ui.query){
          event.preventDefault();
          ui.query = '';
          refs.search.value = '';
          persistUi();
          renderToolbar(ui.state);
          renderList(ui.state);
          syncControls();
        }else if(event.key === 'ArrowDown'){
          const first = refs.grid.querySelector('.mw-card');
          if(first){
            event.preventDefault();
            first.focus();
            selectPath(first.dataset.path, { keyboard:true });
          }
        }
        return;
      }
      const card = document.activeElement;
      if(!card || !card.classList || !card.classList.contains('mw-card')) return;
      if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].indexOf(event.key) >= 0){
        moveCardFocus(event);
        return;
      }
      if(event.key === 'Enter' || event.key === ' '){
        event.preventDefault();
        selectPath(card.dataset.path, { force:true });
      }
    }

    function onSearchInput(){
      ui.query = refs.search.value;
      refs.clear.hidden = !ui.query;
      persistUi();
      renderList(ui.state);
      syncControls();
      updateLive();
    }

    refs.search.addEventListener('input', onSearchInput);
    root.addEventListener('click', onRootClick);
    root.addEventListener('keydown', onRootKeydown);

    const initial = normalizeState({
      available:true,
      workspace:null,
      entries:[],
      selectedPath:'',
      detail:null,
      loading:false,
      busy:false,
      error:'',
      notice:'',
      warnings:[],
      needsReconnect:false
    });
    ui.state = initial;
    render(initial);

    return {
      render,
      destroy(){
        if(ui.destroyed) return;
        ui.destroyed = true;
        if(ui.selectTimer) clearTimeout(ui.selectTimer);
        if(ui.observer){
          try{ ui.observer.disconnect(); }catch(_){}
          ui.observer = null;
        }
        refs.search.removeEventListener('input', onSearchInput);
        root.removeEventListener('click', onRootClick);
        root.removeEventListener('keydown', onRootKeydown);
        clearThumbs();
        if(root.parentNode) root.parentNode.removeChild(root);
        if(ui.addedHostClass) host.classList.remove('mw-host');
      }
    };
  }

  function selfTest(){
    const results = [];
    function check(name, fn){
      let ok = false;
      let detail = '';
      try{
        const value = fn();
        ok = value === true;
        if(!ok) detail = 'returned ' + String(value);
      }catch(error){
        detail = error && error.message ? error.message : String(error);
      }
      results.push({ name, ok, detail });
    }

    check('状态、搜索与路径归一化', () => {
      const entry = { id:'demo:block/glow', path:'assets/demo/textures/block/glow.png' };
      return STATUS_ORDER.every(key => STATUS[key] && STATUS[key].label && STATUS[key].cls) &&
        STATUS.source.label === '工程原图' && STATUS.draft.label === '草稿待应用' &&
        STATUS.applied.label === '已应用' && STATUS.conflict.label === '磁盘已变化' &&
        STATUS.missing.label === '路径丢失' && STATUS.readOnly.label === '只读' &&
        statusMeta('__xss__<img>').key === 'unknown' &&
        joinPath('D:/mod/src/main/resources/', '/assets/a.png') === 'D:/mod/src/main/resources/assets/a.png' &&
        joinPath('C:\\mod\\resources', 'assets\\a.png') === 'C:/mod/resources/assets/a.png' &&
        matchesQuery(entry, 'demo block') && !matchesQuery(entry, 'missing') &&
        normalizeState({ available:null, entries:[], warnings:[], previewVersion:3 }).available === null;
    });

    check('轻量 UI 状态归一化', () => {
      const state = normalizeState({ workspace:{ id:'w1' }, uiState:{ query:'x'.repeat(260), mode:'list' } });
      return state.uiState.query.length === 200 && state.uiState.mode === 'list' &&
        normalizeState({ workspace:{ id:'w1' }, uiState:{ query:'ok', mode:'bad' } }).uiState.mode === 'grid' &&
        normalizeState({}).uiState === null;
    });

    check('加载中禁用详情动作', () => {
      const actions = { open(){}, apply(){}, importDraft(){}, rebase(){} };
      const state = normalizeState({
        available:true, loading:true, workspace:{ id:'w1' },
        entries:[{ id:'a', path:'assets/a.png' }], selectedPath:'assets/a.png',
        detail:{ path:'assets/a.png', status:'draft', draft:'data:image/png;base64,AAAA' }
      });
      return !canOpen(state, actions) && !canApply(state, actions) &&
        !canImportDraft(state, actions) && !canRebase(state, actions);
    });

    check('图片、sidecar 与 plan 辅助', () => {
      const meta = { mcmeta:{ animation:{ frametime:2 } } };
      const state = normalizeState({ available:false, entries:[{ path:'assets/a.png', id:'a' }], warnings:['w'], previewVersion:3 });
      return !!safeImageSrc('data:image/png;base64,AAAA') && !!safeImageSrc('blob:http://localhost/abc') &&
        !safeImageSrc('javascript:alert(1)') && !safeImageSrc('data:text/html,<script>alert(1)</script>') &&
        !safeImageSrc('data:image/svg+xml,<svg onload=alert(1)>') &&
        opLabel('create') === '新建' && opLabel('update') === '更新' && opLabel('unchanged') === '不变' &&
        sidecarPathFor(meta, null, 'assets/a/textures/x.png') === 'assets/a/textures/x.png.mcmeta' &&
        sidecarContent('{"animation":{"frametime":2}}').indexOf('"frametime": 2') >= 0 &&
        sidecarContent('assets/a/textures/x.png.mcmeta') === '' &&
        state.available === false && state.entries.length === 1 && state.previewVersion === 3;
    });

    return {
      ok: results.every(item => item.ok),
      results
    };
  }

  if(typeof window !== 'undefined'){
    const API = { create, confirm };
    try{
      Object.defineProperty(API, 'selfTest', { value:selfTest, enumerable:false, configurable:true });
    }catch(_){
      API.selfTest = selfTest;
    }
    window.ModWorkspaceUI = API;

    try{
      if(typeof location !== 'undefined' && /[?&]mwselftest=1(?:&|$)/.test(location.search)){
        const report = selfTest();
        if(typeof console !== 'undefined'){
          console[report.ok ? 'log' : 'error']('[ModWorkspaceUI] self-test', report);
        }
      }
    }catch(_){}
  }
})();

(function(){
  const API = '/api/download-settings';
  const PLACEHOLDER = '留空 = 系统‘下载’文件夹';

  function settingsRowHTML(){
    if(globalThis.__CLASTAR_DESKTOP__ !== true) return '';
    return '<label class="opt set-download" for="setDownloadMode"><span class="oi">' + iconSVG('folder',16) + '</span>' +
      '<span class="ot"><b>下载位置</b><span>桌面版导出文件的保存方式</span></span>' +
      '<select id="setDownloadMode" disabled><option value="auto">自动保存</option>' +
      '<option value="ask">每次询问</option></select></label>' +
      '<div class="set-download-detail"><input type="text" aria-label="下载文件夹" placeholder="' + PLACEHOLDER + '" disabled>' +
      '<button class="btn sm" type="button" disabled>选择文件夹</button>' +
      '<button class="btn sm pri" type="button" disabled>保存</button></div>' +
      '<div class="set-download-hint" role="status">读取中…</div>';
  }

  async function request(url, options){
    const response = await fetch(url, options);
    const data = await response.json().catch(() => null);
    if(!response.ok || !data) throw new Error(data?.error || '请求失败（HTTP ' + response.status + '）');
    return data;
  }

  async function mount(root){
    const mode = root.querySelector('#setDownloadMode');
    if(!mode) return;
    const detail = root.querySelector('.set-download-detail');
    const folder = detail.querySelector('input');
    const [pick, save] = detail.querySelectorAll('button');
    const hint = root.querySelector('.set-download-hint');
    const modal = root.closest('#modal');
    // 关闭弹窗只移除 on，重新打开才会替换设置行。
    const active = () => root.isConnected && mode.isConnected && (!modal || modal.classList.contains('on'));
    let settings = null;
    let busy = false;

    function setBusy(action){
      busy = !!action;
      mode.disabled = folder.disabled = pick.disabled = save.disabled = busy || !settings;
      pick.textContent = action === 'pick' ? '选择中…' : '选择文件夹';
      save.textContent = action === 'save' ? '保存中…' : '保存';
    }

    function apply(data, keepDraft = false){
      settings = data;
      mode.value = data.mode;
      if(!keepDraft) folder.value = data.folder;
      folder.placeholder = PLACEHOLDER;
      const path = data.folder || data.defaultFolder;
      hint.textContent = data.mode === 'ask'
        ? '每次导出会弹出 Windows 保存对话框；默认打开：' + path
        : '自动保存到：' + path + (data.folder ? '' : '（默认）');
    }

    function showError(message, error){
      hint.textContent = message + (error.message ? '：' + error.message : '');
      toast(hint.textContent);
    }

    async function persist(action, modeOnly = false){
      if(busy || !settings || !active()) return;
      setBusy(action);
      let message = action === 'pick' ? '选择文件夹失败' : '保存下载位置失败';
      try{
        if(action === 'pick'){
          const result = await request(API + '/pick-folder', { method: 'POST' });
          if(!active() || result.folder === null) return;
          folder.value = result.folder;
          message = '保存下载位置失败';
          setBusy('save');
        }
        const data = await request(API, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: mode.value, folder: modeOnly ? settings.folder : folder.value.trim() })
        });
        if(!active()) return;
        apply(data, modeOnly);
        toast('下载位置已保存');
      }catch(error){
        if(!active()) return;
        mode.value = settings.mode;
        showError(message, error);
      }finally{
        if(active()) setBusy(null);
      }
    }

    mode.addEventListener('change', () => persist('save', true));
    save.addEventListener('click', () => persist('save'));
    pick.addEventListener('click', () => persist('pick'));
    folder.addEventListener('keydown', event => {
      if(event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      persist('save');
    });

    setBusy('read');
    try{
      const data = await request(API);
      if(active()) apply(data);
    }catch(error){
      if(active()) showError('读取下载位置失败', error);
    }finally{
      if(active()) setBusy(null);
    }
  }

  window.PWDownloads = { settingsRowHTML, mount };
})();

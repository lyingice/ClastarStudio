/* ============================================================
   模组工作区文件系统适配器（ModWorkspaceFS）
   ------------------------------------------------------------
   两种适配器，统一契约：
   - native  : 桌面版内嵌服务 /api/mod-workspace（JSON action），唯一写回通道
   - browser : 浏览器 File System Access，只读（pick 永远返回 readOnly:true）

   约定：
   - root 指向模组资源根（即直接包含 assets 的目录）。
   - list/read/apply 的 path 永远是 assets/<ns>/textures/...png。
   - root.adapter 明确标记 'native' | 'browser'；root.mode 是 'read' | 'readwrite'。
   - root.path 在浏览器里只能是用户所选文件夹的显示名，绝不猜物理路径。
   - 浏览器端 apply 直接抛 read-only，不触碰文件；写入只由原生适配器完成。
   - 权限：被动扫描不 requestPermission；只有 permission() 可由用户点击触发。
   - 原生写入由桌面服务负责冲突检测、校验与补偿；本客户端只做前置校验和错误映射。
   ============================================================ */
(function (G) {
  'use strict';

  const API_BASE = '/api/mod-workspace';
  const HEALTH_TIMEOUT_MS = 2500;
  const ACTION_TIMEOUT_MS = 60000;

  const MAX_PNG_BYTES = 32 * 1024 * 1024;
  const MAX_MCMETA_BYTES = 4 * 1024 * 1024;
  const MAX_TEXTURES = 10000;
  const MAX_PATH_CHARS = 512;
  const MAX_SEGMENT_CHARS = 128;
  const MAX_PATH_DEPTH = 32;
  const MAX_PNG_DIMENSION = 32768;

  const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const NS_PATTERN = /^[a-z0-9_.-]+$/;
  const SEGMENT_PATTERN = /^[a-z0-9_.-]+$/;
  const TEXTURE_ID_PATTERN = /^[a-z0-9_.-]+:[a-z0-9/._-]+$/;
  const BASE64_PATTERN =
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const FINGERPRINT_PREFIX = 'sha256:';
  const FINGERPRINT_CONTEXT = 'clastar.mod-workspace.fingerprint/v1\u0000';

  let cachedAdapter = null;

  class ModWorkspaceError extends Error {
    constructor(code, message, details) {
      super(message);
      this.name = 'ModWorkspaceError';
      this.code = code || 'error';
      if (details && typeof details === 'object') this.details = details;
    }
  }

  function fail(code, message, details) {
    throw new ModWorkspaceError(code, message, details);
  }

  function errorMessage(error) {
    if (!error) return '未知错误';
    if (typeof error === 'string') return error;
    return String(error.message || error.name || error);
  }

  function isNotFoundError(error) {
    const name = error && (error.name || error.code);
    return name === 'NotFoundError' || name === 'ENOENT' || name === 'ENOTDIR';
  }

  function isNotAllowedError(error) {
    const name = error && (error.name || error.code);
    return name === 'NotAllowedError' || name === 'SecurityError' || name === 'EPERM';
  }

  function isTypeMismatchError(error) {
    const name = error && (error.name || error.code);
    return name === 'TypeMismatchError' || name === 'EISDIR' || name === 'ENOTDIR';
  }

  function isAbortError(error) {
    const name = error && (error.name || error.code);
    return name === 'AbortError' || name === 'AbortSignal' || name === 'ERR_CANCELED';
  }

  function normalizeMode(mode) {
    return mode === 'readwrite' || mode === 'write' ? 'readwrite' : 'read';
  }

  function normalizeRoot(input) {
    if (!input || typeof input !== 'object') {
      fail('invalid-root', '工作区根对象无效');
    }
    let adapter = '';
    if (input.adapter === 'native' || input.adapter === 'browser') {
      adapter = input.adapter;
    } else if (input.mode === 'native' || input.mode === 'browser') {
      /* 兼容旧 controller：曾用 root.mode 表示适配器。 */
      adapter = input.mode;
    }
    const id =
      typeof input.id === 'string' && input.id
        ? input.id
        : typeof input.rootId === 'string'
          ? input.rootId
          : '';
    return {
      id,
      name: typeof input.name === 'string' ? input.name : '',
      path: typeof input.path === 'string' ? input.path : '',
      readOnly: input.readOnly === true,
      mode:
        input.mode === 'readwrite' || input.mode === 'write'
          ? 'readwrite'
          : 'read',
      handle:
        input.handle && typeof input.handle === 'object' ? input.handle : null,
      adapter
    };
  }

  function rootAdapter(root) {
    if (root.adapter === 'native' || root.adapter === 'browser') {
      return root.adapter;
    }
    if (root.handle) return 'browser';
    if (cachedAdapter === 'browser') return 'browser';
    return 'native';
  }

  function publicRoot(root) {
    return {
      id: root.id,
      name: root.name,
      path: root.path,
      readOnly: root.readOnly,
      adapter: rootAdapter(root)
    };
  }

  function mergePublicRoot(fallback, value) {
    const source = value && typeof value === 'object' ? value : {};
    const adapter =
      source.adapter === 'native' || source.adapter === 'browser'
        ? source.adapter
        : rootAdapter(fallback);
    return {
      id:
        typeof source.id === 'string' && source.id ? source.id : fallback.id,
      name:
        typeof source.name === 'string' ? source.name : fallback.name,
      path:
        typeof source.path === 'string' ? source.path : fallback.path,
      readOnly:
        typeof source.readOnly === 'boolean'
          ? source.readOnly
          : fallback.readOnly,
      adapter
    };
  }

  function requireNativeId(root) {
    if (!root.id) fail('invalid-root', '原生工作区缺少 rootId');
  }

  function requireBrowserHandle(root) {
    const handle = root.handle;
    if (!handle || typeof handle.getDirectoryHandle !== 'function') {
      fail(
        'invalid-root',
        '浏览器工作区缺少目录句柄，请通过 pick 重新选择，或传入已持久化的 handle'
      );
    }
    return handle;
  }

  function browserAvailable() {
    if (typeof G.showDirectoryPicker !== 'function') return false;
    if (G.isSecureContext === true) return true;
    const location = G.location;
    return !!(location && location.protocol === 'file:');
  }

  function makeBrowserId(name) {
    const stem = String(name || 'workspace')
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'workspace';
    const random = Math.random().toString(36).slice(2, 8);
    return 'browser-' + stem + '-' + Date.now().toString(36) + '-' + random;
  }

  function assertDirectoryHandle(handle) {
    if (!handle || typeof handle.getDirectoryHandle !== 'function') {
      fail('invalid-root', '所选对象不是可用的目录句柄');
    }
    if (handle.kind && handle.kind !== 'directory') {
      fail('invalid-root', '所选对象不是文件夹');
    }
  }

  /* ---------------- 通用 fetch / 响应 ---------------- */

  async function fetchWithTimeout(url, init, timeoutMs) {
    if (typeof G.fetch !== 'function') {
      fail('unsupported', '当前环境不支持 fetch');
    }
    const options = Object.assign({}, init || {});
    let timer = null;
    let controller = null;
    if (typeof G.AbortController === 'function') {
      controller = new G.AbortController();
      options.signal = controller.signal;
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch (_) {
          /* ignore */
        }
      }, timeoutMs);
    }
    try {
      return await G.fetch(url, options);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function responseOk(response) {
    if (!response) return false;
    if (typeof response.ok === 'boolean') return response.ok;
    if (typeof response.status === 'number') {
      return response.status >= 200 && response.status < 300;
    }
    return true;
  }

  async function readResponseJson(response, throwOnInvalid) {
    let text = '';
    if (response && typeof response.text === 'function') {
      text = await response.text();
    } else if (response && typeof response.json === 'function') {
      try {
        return await response.json();
      } catch (error) {
        if (throwOnInvalid) {
          fail('protocol', '服务返回了无法解析的 JSON', {
            cause: errorMessage(error)
          });
        }
        return null;
      }
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      if (throwOnInvalid) {
        fail('protocol', '服务返回了无法解析的 JSON', {
          cause: errorMessage(error)
        });
      }
      return null;
    }
  }

  function messageFromBody(body) {
    if (!body) return '';
    if (typeof body === 'string') return body;
    if (typeof body.error === 'string') return body.error;
    if (body.error && typeof body.error === 'object') {
      if (typeof body.error.message === 'string') return body.error.message;
      if (typeof body.error.code === 'string') return body.error.code;
    }
    if (typeof body.message === 'string') return body.message;
    return '';
  }

  function unwrapResponse(body) {
    if (
      body &&
      typeof body === 'object' &&
      body.ok !== false &&
      Object.prototype.hasOwnProperty.call(body, 'result') &&
      body.result !== undefined
    ) {
      return body.result;
    }
    return body;
  }

  /* ---------------- detect ---------------- */

  async function detect(options) {
    const fresh = !!(options && options.fresh);
    if (!fresh && cachedAdapter) return cachedAdapter;

    let native = false;
    try {
      const response = await fetchWithTimeout(
        API_BASE + '/health',
        {
          method: 'GET',
          cache: 'no-store',
          headers: { Accept: 'application/json' }
        },
        HEALTH_TIMEOUT_MS
      );
      if (responseOk(response)) {
        const body = await readResponseJson(response, false);
        if (body && body.available === true) native = true;
      }
    } catch (_) {
      native = false;
    }

    const result = native
      ? 'native'
      : browserAvailable()
        ? 'browser'
        : null;
    cachedAdapter = result;
    return result;
  }

  /* ---------------- 权限（浏览器只读） ---------------- */

  async function queryReadPermission(handle) {
    if (typeof handle.queryPermission !== 'function') return 'prompt';
    try {
      return await handle.queryPermission({ mode: 'read' });
    } catch (error) {
      fail('permission', '检查工作区目录权限失败', {
        cause: errorMessage(error)
      });
    }
  }

  async function requestReadPermission(handle) {
    if (typeof handle.requestPermission !== 'function') {
      return (await queryReadPermission(handle)) === 'granted';
    }
    try {
      return (await handle.requestPermission({ mode: 'read' })) === 'granted';
    } catch (error) {
      fail('permission', '用户未授权读取工作区目录', {
        cause: errorMessage(error)
      });
    }
  }

  async function permission(rootInput, mode) {
    const root = normalizeRoot(rootInput);
    const wanted = normalizeMode(mode);
    if (wanted === 'readwrite') {
      /* 浏览器永远没有写权限；原生由桌面端在 pick 时获得 OS 授权。 */
      return rootAdapter(root) === 'native' && !root.readOnly;
    }
    if (rootAdapter(root) === 'native') return true;
    const handle = requireBrowserHandle(root);
    return requestReadPermission(handle);
  }

  async function checkPermission(rootInput, mode) {
    const root = normalizeRoot(rootInput);
    const wanted = normalizeMode(mode);
    if (wanted === 'readwrite') {
      return rootAdapter(root) === 'native' && !root.readOnly;
    }
    if (rootAdapter(root) === 'native') return true;
    const handle = root.handle;
    if (!handle) return false;
    const state = await queryReadPermission(handle).catch(() => 'denied');
    return state === 'granted';
  }

  /* ---------------- pick ---------------- */

  async function pick(mode, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    let adapterHint = null;
    let requestedMode = mode;
    if (mode === 'browser' || mode === 'native') {
      adapterHint = mode;
      requestedMode = options.mode;
    }
    const wantedMode = normalizeMode(requestedMode);
    const existingHandle =
      options.handle && typeof options.handle === 'object'
        ? options.handle
        : null;

    let adapter = adapterHint;
    if (existingHandle) {
      adapter = 'browser';
    } else if (!adapter) {
      if (cachedAdapter) adapter = cachedAdapter;
      else if (browserAvailable()) adapter = 'browser';
      else adapter = 'native';
    }

    if (adapter === 'browser') {
      return pickBrowser(wantedMode, options, existingHandle);
    }
    return pickNative(wantedMode, options);
  }

  async function pickBrowser(mode, options, existingHandle) {
    let handle = existingHandle;
    if (handle) {
      assertDirectoryHandle(handle);
      const granted = await requestReadPermission(handle);
      if (!granted) {
        fail('permission', '没有读取所选工作区目录的权限');
      }
    } else {
      if (!browserAvailable()) {
        fail('unsupported', '当前浏览器不支持 File System Access 目录选择');
      }
      /* 必须在用户点击的同步阶段调用；pick 在 await 之前先走到这里。 */
      let picked;
      try {
        picked = G.showDirectoryPicker({ mode: 'read' });
      } catch (error) {
        if (isAbortError(error)) return null;
        fail('picker', '无法打开文件夹选择器：' + errorMessage(error), {
          cause: errorMessage(error)
        });
      }
      try {
        handle = await picked;
      } catch (error) {
        if (isAbortError(error)) return null;
        fail('picker', '无法打开文件夹选择器：' + errorMessage(error), {
          cause: errorMessage(error)
        });
      }
      if (handle == null) return null;
      assertDirectoryHandle(handle);
    }

    /* 资源根必须直接包含 assets，不能靠猜路径。 */
    let assets = null;
    try {
      assets = await handle.getDirectoryHandle('assets', { create: false });
    } catch (error) {
      if (isNotFoundError(error) || isTypeMismatchError(error)) {
        fail('no-assets', '所选文件夹不是模组资源根：缺少直属 assets 文件夹');
      }
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取所选工作区目录的权限');
      }
      fail('no-assets', '无法打开所选文件夹的 assets 目录', {
        cause: errorMessage(error)
      });
    }
    if (assets && assets.kind && assets.kind !== 'directory') {
      fail('no-assets', '所选文件夹的 assets 不是文件夹');
    }

    const name = typeof handle.name === 'string' ? handle.name : '';
    const id =
      typeof options.id === 'string' && options.id.trim()
        ? options.id.trim()
        : makeBrowserId(name);

    return {
      id,
      name,
      /* 浏览器只能拿到所选文件夹名，无法知道物理父路径，如实返回显示名。 */
      path: name,
      readOnly: true,
      /* 浏览器首版只读，有效模式固定为 read。 */
      mode: 'read',
      handle,
      adapter: 'browser'
    };
  }

  async function pickNative(mode, options) {
    const payload = { mode };
    if (typeof options.readOnly === 'boolean') {
      payload.readOnly = options.readOnly;
    }
    const data = unwrapResponse(await postNative('pick', payload));
    if (data == null || data.cancelled === true || data.root === null) return null;
    const candidate = data && data.root ? data.root : data;
    if (!candidate || typeof candidate !== 'object') {
      fail('protocol', '原生 pick 响应缺少 root');
    }
    return normalizeNativeRoot(candidate, mode);
  }

  function normalizeNativeRoot(value, fallbackMode) {
    const id =
      typeof value.id === 'string' && value.id
        ? value.id
        : typeof value.rootId === 'string'
          ? value.rootId
          : '';
    if (!id) fail('protocol', '原生工作区缺少 id');
    return {
      id,
      name: typeof value.name === 'string' ? value.name : '',
      path: typeof value.path === 'string' ? value.path : '',
      readOnly: value.readOnly === true,
      mode:
        value.mode === 'readwrite' || value.mode === 'write'
          ? 'readwrite'
          : fallbackMode,
      handle: null,
      adapter: 'native'
    };
  }

  /* ---------------- 原生 HTTP 客户端 ---------------- */

  async function postNative(action, payload) {
    const body = Object.assign({}, payload, { action });
    let response;
    try {
      response = await fetchWithTimeout(
        API_BASE,
        {
          method: 'POST',
          cache: 'no-store',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify(body)
        },
        ACTION_TIMEOUT_MS
      );
    } catch (error) {
      fail('network', '无法连接桌面工作区服务：' + errorMessage(error), {
        cause: errorMessage(error)
      });
    }

    const ok = responseOk(response);
    const data = await readResponseJson(response, ok);
    if (!ok) throw httpError(response, data, action);
    return data;
  }

  function httpError(response, body, action) {
    const status =
      response && typeof response.status === 'number' ? response.status : 0;
    let code = 'http';
    if (status === 409) {
      code = 'conflict';
    } else if (status === 404) {
      code =
        action === 'read' || action === 'apply' || action === 'list'
          ? 'missing'
          : 'unsupported';
    } else if (status === 401 || status === 403) {
      code = 'permission';
    } else if (status === 413) {
      code = 'too-large';
    } else if (status >= 400 && status < 500) {
      code = 'invalid';
    } else if (status >= 500) {
      code = 'server';
    }
    const message =
      messageFromBody(body) ||
      '桌面工作区请求失败（HTTP ' + String(status || '?') + '）';
    return new ModWorkspaceError(code, message, {
      status,
      action,
      body: body === undefined ? null : body
    });
  }

  /* ---------------- list ---------------- */

  async function list(rootInput) {
    const root = normalizeRoot(rootInput);
    if (rootAdapter(root) === 'native') {
      requireNativeId(root);
      return nativeList(root);
    }
    return browserList(root);
  }

  async function nativeList(root) {
    const data = unwrapResponse(
      await postNative('list', { rootId: root.id })
    );
    const report =
      data && data.report && typeof data.report === 'object'
        ? data.report
        : data;
    if (!report || typeof report !== 'object') {
      fail('protocol', '原生 list 响应无效');
    }
    if (!Array.isArray(report.textures)) {
      fail('protocol', '原生 list 响应缺少 textures 数组');
    }

    const warnings = Array.isArray(report.warnings)
      ? report.warnings.map(String)
      : [];
    const textures = [];
    const seen = new Set();

    for (const entry of report.textures) {
      if (!entry || typeof entry.path !== 'string') {
        warnings.push('跳过缺少 path 的纹理条目');
        continue;
      }
      let parsed;
      try {
        parsed = parseTexturePath(entry.path);
      } catch (error) {
        warnings.push(
          '跳过非法纹理路径：' + entry.path + '（' + errorMessage(error) + '）'
        );
        continue;
      }
      if (seen.has(parsed.path)) {
        warnings.push('跳过重复纹理路径：' + parsed.path);
        continue;
      }
      seen.add(parsed.path);

      let id = parsed.id;
      if (typeof entry.id === 'string' && entry.id) {
        if (TEXTURE_ID_PATTERN.test(entry.id)) {
          id = entry.id;
        } else {
          warnings.push(
            '纹理 id 非法，已使用路径推导值 ' + parsed.id + '：' + entry.id
          );
        }
      }
      textures.push({
        id,
        path: parsed.path,
        mcmeta:
          entry.mcmeta === true ||
          entry.mcmeta === 1 ||
          (typeof entry.mcmeta === 'string' && entry.mcmeta.length > 0)
      });
    }

    textures.sort(compareTextureEntries);
    warnings.sort();
    return {
      root: mergePublicRoot(root, report.root),
      textures,
      warnings
    };
  }

  function compareTextureEntries(left, right) {
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  }

  async function* iterateDirectory(directoryHandle) {
    if (typeof directoryHandle.values === 'function') {
      for await (const entry of directoryHandle.values()) yield entry;
      return;
    }
    if (typeof directoryHandle.entries === 'function') {
      for await (const pair of directoryHandle.entries()) {
        if (Array.isArray(pair)) yield pair[1];
        else yield pair;
      }
      return;
    }
    fail('invalid-root', '目录句柄不支持枚举');
  }

  function validSegment(name, namespace) {
    if (typeof name !== 'string' || !name) return false;
    if (name.length > MAX_SEGMENT_CHARS) return false;
    if (namespace && name.length > 64) return false;
    if (name === '.' || name === '..') return false;
    return (namespace ? NS_PATTERN : SEGMENT_PATTERN).test(name);
  }

  async function browserList(root) {
    const handle = requireBrowserHandle(root);
    await requireReadPermission(root);

    let assets;
    try {
      assets = await handle.getDirectoryHandle('assets', { create: false });
    } catch (error) {
      if (isNotFoundError(error) || isTypeMismatchError(error)) {
        fail('no-assets', '工作区缺少直属 assets 文件夹');
      }
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取工作区目录的权限');
      }
      fail('no-assets', '无法打开工作区的 assets 目录', {
        cause: errorMessage(error)
      });
    }

    const warnings = [];
    const textures = [];
    const namespaces = [];
    let truncated = false;

    try {
      for await (const entry of iterateDirectory(assets)) {
        if (!entry || entry.kind !== 'directory') continue;
        if (!validSegment(entry.name, true)) {
          warnings.push('跳过非法命名空间目录：assets/' + entry.name);
          continue;
        }
        namespaces.push(entry);
      }
    } catch (error) {
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取工作区 assets 目录的权限');
      }
      fail('io', '无法枚举工作区 assets 目录', {
        cause: errorMessage(error)
      });
    }

    namespaces.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0
    );

    for (const namespaceHandle of namespaces) {
      if (truncated) break;
      const namespace = namespaceHandle.name;
      let texturesHandle;
      try {
        texturesHandle = await namespaceHandle.getDirectoryHandle('textures', {
          create: false
        });
      } catch (error) {
        if (isNotFoundError(error) || isTypeMismatchError(error)) continue;
        if (isNotAllowedError(error)) {
          fail('permission', '没有读取 assets/' + namespace + '/textures 的权限');
        }
        warnings.push('无法打开目录：assets/' + namespace + '/textures');
        continue;
      }

      const stack = [{ handle: texturesHandle, rel: '' }];
      while (stack.length > 0 && !truncated) {
        const current = stack.pop();
        const entries = [];
        try {
          for await (const entry of iterateDirectory(current.handle)) {
            if (entry && typeof entry.name === 'string') entries.push(entry);
          }
        } catch (error) {
          if (isNotAllowedError(error)) {
            fail(
              'permission',
              '没有读取纹理目录的权限：assets/' +
                namespace +
                '/textures/' +
                current.rel
            );
          }
          warnings.push(
            '无法枚举纹理目录：assets/' +
              namespace +
              '/textures/' +
              current.rel
          );
          continue;
        }
        entries.sort((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0
        );

        for (const entry of entries) {
          if (truncated) break;
          if (entry.kind === 'directory') {
            if (!validSegment(entry.name, false)) {
              warnings.push(
                '跳过非法纹理目录：assets/' +
                  namespace +
                  '/textures/' +
                  joinRel(current.rel, entry.name)
              );
              continue;
            }
            const rel = joinRel(current.rel, entry.name);
            if (
              rel.length > MAX_PATH_CHARS ||
              rel.split('/').length > MAX_PATH_DEPTH
            ) {
              warnings.push(
                '跳过过长纹理目录：assets/' + namespace + '/textures/' + rel
              );
              continue;
            }
            stack.push({ handle: entry, rel });
            continue;
          }
          if (entry.kind !== 'file') continue;
          if (!entry.name.endsWith('.png')) {
            if (entry.name.toLowerCase().endsWith('.png')) {
              warnings.push(
                '跳过非小写 .png 文件：assets/' +
                  namespace +
                  '/textures/' +
                  joinRel(current.rel, entry.name)
              );
            }
            continue;
          }
          if (!validSegment(entry.name, false)) {
            warnings.push(
              '跳过非法纹理文件：assets/' +
                namespace +
                '/textures/' +
                joinRel(current.rel, entry.name)
            );
            continue;
          }

          const rel = joinRel(current.rel, entry.name);
          const fullPath = 'assets/' + namespace + '/textures/' + rel;
          let parsed;
          try {
            parsed = parseTexturePath(fullPath);
          } catch (error) {
            warnings.push(
              '跳过非法纹理路径：' + fullPath + '（' + errorMessage(error) + '）'
            );
            continue;
          }

          let mcmeta = false;
          try {
            await current.handle.getFileHandle(entry.name + '.mcmeta', {
              create: false
            });
            mcmeta = true;
          } catch (error) {
            if (isNotFoundError(error)) {
              mcmeta = false;
            } else if (isTypeMismatchError(error)) {
              warnings.push('纹理副文件不是普通文件：' + fullPath + '.mcmeta');
            } else if (isNotAllowedError(error)) {
              fail('permission', '没有检查纹理副文件的权限：' + fullPath);
            } else {
              warnings.push('无法检查纹理副文件：' + fullPath + '.mcmeta');
            }
          }

          textures.push({ id: parsed.id, path: fullPath, mcmeta });

          if (textures.length >= MAX_TEXTURES) {
            truncated = true;
            warnings.push('纹理数量超过 ' + MAX_TEXTURES + '，已截断扫描');
          }
        }
      }
    }

    textures.sort(compareTextureEntries);
    warnings.sort();
    return { root: publicRoot(root), textures, warnings };
  }

  function joinRel(prefix, name) {
    return prefix ? prefix + '/' + name : name;
  }

  async function requireReadPermission(root) {
    const ok = await checkPermission(root, 'read');
    if (!ok) {
      fail(
        'permission',
        '尚未获得工作区读取权限，请由用户点击按钮后调用 permission(root, "read")'
      );
    }
  }

  /* ---------------- 路径解析 ---------------- */

  function parseTexturePath(pathValue) {
    if (typeof pathValue !== 'string' || !pathValue) {
      fail('invalid-path', '纹理路径必须是非空字符串');
    }
    if (pathValue.length > MAX_PATH_CHARS) {
      fail('invalid-path', '纹理路径超过 ' + MAX_PATH_CHARS + ' 个字符');
    }
    if (pathValue.includes('\\') || pathValue.includes('\u0000')) {
      fail('invalid-path', '纹理路径不能包含反斜杠或 NUL');
    }
    if (pathValue.startsWith('/')) {
      fail('invalid-path', '纹理路径必须是相对路径');
    }

    const segments = pathValue.split('/');
    if (segments.length < 4) {
      fail('invalid-path', '纹理路径必须形如 assets/<ns>/textures/...png');
    }
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') {
        fail('invalid-path', '纹理路径不能包含空段、"." 或 ".."');
      }
    }
    if (segments[0] !== 'assets' || segments[2] !== 'textures') {
      fail('invalid-path', '纹理路径必须位于 assets/<ns>/textures/ 下');
    }

    const namespace = segments[1];
    if (!validSegment(namespace, true)) {
      fail('invalid-path', '命名空间不合法：' + namespace);
    }

    const relativeSegments = segments.slice(3);
    if (relativeSegments.length > MAX_PATH_DEPTH) {
      fail('invalid-path', '纹理路径层级过深');
    }
    for (const segment of relativeSegments) {
      if (!validSegment(segment, false)) {
        fail('invalid-path', '纹理路径段不合法：' + segment);
      }
    }

    const fileName = relativeSegments[relativeSegments.length - 1];
    if (!fileName.endsWith('.png') || fileName.length <= '.png'.length) {
      fail('invalid-path', '纹理文件必须以小写 .png 结尾');
    }

    const relativePath = relativeSegments.join('/');
    const texturePath = relativePath.slice(0, -'.png'.length);
    if (!texturePath) {
      fail('invalid-path', '纹理资源 ID 不能为空');
    }

    return {
      path: 'assets/' + namespace + '/textures/' + relativePath,
      namespace,
      segments,
      fileName,
      sidecarName: fileName + '.mcmeta',
      relativePath,
      texturePath,
      id: namespace + ':' + texturePath
    };
  }

  /* ---------------- read（浏览器只读） ---------------- */

  async function read(rootInput, pathValue) {
    const root = normalizeRoot(rootInput);
    if (rootAdapter(root) === 'native') {
      requireNativeId(root);
      return nativeRead(root, pathValue);
    }
    return browserRead(root, pathValue);
  }

  async function browserRead(root, pathValue) {
    const parsed = parseTexturePath(pathValue);
    const handle = requireBrowserHandle(root);
    await requireReadPermission(root);

    const location = await resolveTextureLocation(handle, parsed);
    const pngBytes = await readFileBytes(
      location.fileHandle,
      'PNG 文件',
      MAX_PNG_BYTES
    );
    validatePngBytes(pngBytes);

    const sidecar = await readSidecarBytes(location.directoryHandle, parsed);
    const mcmeta = sidecar.exists ? decodeUtf8(sidecar.bytes) : null;
    const fingerprint = await computeFingerprint(
      pngBytes,
      sidecar.exists ? sidecar.bytes : null
    );

    return {
      png: bytesToBase64(pngBytes),
      mcmeta,
      fingerprint
    };
  }

  async function nativeRead(root, pathValue) {
    const parsed = parseTexturePath(pathValue);
    const data = unwrapResponse(
      await postNative('read', { rootId: root.id, path: parsed.path })
    );
    if (!data || typeof data !== 'object') {
      fail('protocol', '原生 read 响应无效');
    }
    if (typeof data.png !== 'string') {
      fail('protocol', '原生 read 响应缺少 png');
    }
    const maxEncoded = Math.ceil((MAX_PNG_BYTES * 4) / 3) + 8;
    if (data.png.length > maxEncoded) {
      fail('too-large', 'PNG 超过 ' + MAX_PNG_BYTES + ' 字节');
    }
    const pngBytes = base64ToBytes(data.png, 'PNG');
    if (pngBytes.length > MAX_PNG_BYTES) {
      fail('too-large', 'PNG 超过 ' + MAX_PNG_BYTES + ' 字节');
    }
    validatePngBytes(pngBytes);

    let mcmeta = null;
    if (data.mcmeta !== null && data.mcmeta !== undefined) {
      if (typeof data.mcmeta !== 'string') {
        fail('protocol', '原生 read 的 mcmeta 必须是原始 JSON 文本或 null');
      }
      if (utf8ByteLength(data.mcmeta) > MAX_MCMETA_BYTES) {
        fail('too-large', 'mcmeta 超过 ' + MAX_MCMETA_BYTES + ' 字节');
      }
      mcmeta = data.mcmeta;
    }

    if (typeof data.fingerprint !== 'string' || !data.fingerprint) {
      fail('protocol', '原生 read 响应缺少 fingerprint');
    }

    return {
      png: bytesToBase64(pngBytes),
      mcmeta,
      fingerprint: data.fingerprint
    };
  }

  async function resolveTextureLocation(rootHandle, parsed) {
    let directory = rootHandle;
    const segments = parsed.segments;
    for (let index = 0; index < segments.length - 1; index += 1) {
      const name = segments[index];
      try {
        directory = await directory.getDirectoryHandle(name, { create: false });
      } catch (error) {
        if (isNotAllowedError(error)) {
          fail(
            'permission',
            '没有读取目录的权限：' + segments.slice(0, index + 1).join('/')
          );
        }
        if (isNotFoundError(error) || isTypeMismatchError(error)) {
          fail('missing', '纹理不存在：' + parsed.path);
        }
        fail('io', '无法打开目录：' + segments.slice(0, index + 1).join('/'), {
          cause: errorMessage(error)
        });
      }
    }
    try {
      const fileHandle = await directory.getFileHandle(parsed.fileName, {
        create: false
      });
      return { fileHandle, directoryHandle: directory };
    } catch (error) {
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取纹理文件的权限：' + parsed.path);
      }
      if (isNotFoundError(error) || isTypeMismatchError(error)) {
        fail('missing', '纹理不存在：' + parsed.path);
      }
      fail('io', '无法打开纹理文件：' + parsed.path, {
        cause: errorMessage(error)
      });
    }
  }

  async function readFileBytes(fileHandle, label, maxBytes) {
    let file;
    try {
      file = await fileHandle.getFile();
    } catch (error) {
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取' + label + '的权限');
      }
      fail('io', '无法读取' + label, { cause: errorMessage(error) });
    }
    if (file && typeof file.size === 'number' && file.size > maxBytes) {
      fail(
        'too-large',
        label + '超过 ' + maxBytes + ' 字节（实际 ' + file.size + ' 字节）'
      );
    }
    let buffer;
    try {
      buffer = await file.arrayBuffer();
    } catch (error) {
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取' + label + '的权限');
      }
      fail('io', '无法读取' + label, { cause: errorMessage(error) });
    }
    const bytes =
      buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length > maxBytes) {
      fail(
        'too-large',
        label + '超过 ' + maxBytes + ' 字节（实际 ' + bytes.length + ' 字节）'
      );
    }
    return bytes;
  }

  async function readSidecarBytes(directoryHandle, parsed) {
    let fileHandle;
    try {
      fileHandle = await directoryHandle.getFileHandle(parsed.sidecarName, {
        create: false
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return { exists: false, bytes: null, handle: null };
      }
      if (isNotAllowedError(error)) {
        fail('permission', '没有读取副文件的权限：' + parsed.path + '.mcmeta');
      }
      if (isTypeMismatchError(error)) {
        fail(
          'invalid-mcmeta',
          '纹理副文件不是普通文件：' + parsed.path + '.mcmeta'
        );
      }
      fail('io', '无法打开纹理副文件：' + parsed.path + '.mcmeta', {
        cause: errorMessage(error)
      });
    }
    const bytes = await readFileBytes(
      fileHandle,
      'mcmeta 副文件',
      MAX_MCMETA_BYTES
    );
    return { exists: true, bytes, handle: fileHandle };
  }

  /* ---------------- apply（只有 native 可写） ---------------- */

  async function apply(rootInput, pathValue, input) {
    const root = normalizeRoot(rootInput);
    if (rootAdapter(root) === 'browser') {
      fail('read-only', '浏览器工作区首版只读，写回仅由桌面原生适配器提供');
    }
    requireNativeId(root);
    return nativeApply(root, pathValue, input);
  }

  async function nativeApply(root, pathValue, input) {
    const parsed = parseTexturePath(pathValue);
    if (!input || typeof input !== 'object') {
      fail('invalid-input', 'apply 参数无效');
    }
    if (root.readOnly) {
      fail('read-only', '该原生工作区为只读');
    }
    if (typeof input.expected !== 'string' || !input.expected) {
      fail('invalid-input', 'apply 缺少 expected 指纹');
    }
    if (typeof input.png !== 'string') {
      fail('invalid-input', 'apply 缺少 base64 PNG');
    }
    const maxEncoded = Math.ceil((MAX_PNG_BYTES * 4) / 3) + 8;
    if (input.png.length > maxEncoded) {
      fail('too-large', 'PNG 超过 ' + MAX_PNG_BYTES + ' 字节');
    }
    const pngBytes = base64ToBytes(input.png, 'PNG');
    if (pngBytes.length > MAX_PNG_BYTES) {
      fail('too-large', 'PNG 超过 ' + MAX_PNG_BYTES + ' 字节');
    }
    validatePngBytes(pngBytes);

    let mcmeta = null;
    if (input.mcmeta !== null && input.mcmeta !== undefined) {
      if (typeof input.mcmeta !== 'string') {
        fail('invalid-mcmeta', 'mcmeta 必须是原始 JSON 文本或 null');
      }
      validateMcmetaText(input.mcmeta);
      mcmeta = input.mcmeta;
    }

    const data = unwrapResponse(
      await postNative('apply', {
        rootId: root.id,
        path: parsed.path,
        expected: input.expected,
        png: bytesToBase64(pngBytes),
        mcmeta
      })
    );
    if (!data || typeof data !== 'object') {
      fail('protocol', '原生 apply 响应无效');
    }
    if (typeof data.changed !== 'boolean') {
      fail('protocol', '原生 apply 响应缺少 changed');
    }
    if (typeof data.fingerprint !== 'string' || !data.fingerprint) {
      fail('protocol', '原生 apply 响应缺少 fingerprint');
    }
    return { fingerprint: data.fingerprint, changed: data.changed };
  }

  /* ---------------- 字节 / PNG / 指纹 ---------------- */

  function validatePngBytes(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 45) {
      fail('invalid-png', 'PNG 数据为空或过短');
    }
    for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
      if (bytes[index] !== PNG_SIGNATURE[index]) {
        fail('invalid-png', 'PNG 签名不正确');
      }
    }

    let offset = 8;
    let first = true;
    let sawIHDR = false;
    let sawIDAT = false;
    let sawIEND = false;

    while (offset < bytes.length) {
      if (offset + 12 > bytes.length) {
        fail('invalid-png', 'PNG 分块数据被截断');
      }
      const length = readUint32(bytes, offset);
      if (length > 0x7fffffff) {
        fail('invalid-png', 'PNG 分块长度非法');
      }
      const typeStart = offset + 4;
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > bytes.length) {
        fail('invalid-png', 'PNG 分块长度超出文件结尾');
      }
      for (let index = 0; index < 4; index += 1) {
        const code = bytes[typeStart + index];
        const isUpper = code >= 0x41 && code <= 0x5a;
        const isLower = code >= 0x61 && code <= 0x7a;
        if (!isUpper && !isLower) {
          fail('invalid-png', 'PNG 分块类型不是 ASCII 字母');
        }
      }
      const type = String.fromCharCode(
        bytes[typeStart],
        bytes[typeStart + 1],
        bytes[typeStart + 2],
        bytes[typeStart + 3]
      );

      if (first) {
        if (type !== 'IHDR' || length !== 13) {
          fail('invalid-png', 'PNG 第一个分块必须是 13 字节的 IHDR');
        }
        const width = readUint32(bytes, dataStart);
        const height = readUint32(bytes, dataStart + 4);
        if (!width || !height) {
          fail('invalid-png', 'PNG 宽高不能为 0');
        }
        if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION) {
          fail(
            'invalid-png',
            'PNG 尺寸超过 ' +
              MAX_PNG_DIMENSION +
              '（' +
              width +
              '×' +
              height +
              '）'
          );
        }
        const bitDepth = bytes[dataStart + 8];
        const colorType = bytes[dataStart + 9];
        if (![1, 2, 4, 8, 16].includes(bitDepth)) {
          fail('invalid-png', 'PNG 位深非法');
        }
        if (![0, 2, 3, 4, 6].includes(colorType)) {
          fail('invalid-png', 'PNG 颜色类型非法');
        }
        if (
          bytes[dataStart + 10] !== 0 ||
          bytes[dataStart + 11] !== 0 ||
          bytes[dataStart + 12] !== 0
        ) {
          fail('invalid-png', 'PNG IHDR 压缩/过滤/隔行字段非法');
        }
        first = false;
        sawIHDR = true;
      } else if (type === 'IHDR') {
        fail('invalid-png', 'PNG 出现重复 IHDR');
      }

      if (type === 'IDAT') sawIDAT = true;
      if (type === 'IEND') {
        if (length !== 0) fail('invalid-png', 'PNG IEND 分块长度必须为 0');
        sawIEND = true;
        offset = dataEnd + 4;
        if (offset !== bytes.length) {
          fail('invalid-png', 'PNG IEND 之后存在额外数据');
        }
        break;
      }
      offset = dataEnd + 4;
    }

    if (!sawIHDR || !sawIDAT || !sawIEND) {
      fail('invalid-png', 'PNG 结构不完整（缺少 IHDR/IDAT/IEND）');
    }
  }

  function readUint32(bytes, offset) {
    return (
      (bytes[offset] * 0x1000000 +
        bytes[offset + 1] * 0x10000 +
        bytes[offset + 2] * 0x100 +
        bytes[offset + 3]) >>>
      0
    );
  }

  function writeUint32(bytes, offset, value) {
    bytes[offset] = (value >>> 24) & 0xff;
    bytes[offset + 1] = (value >>> 16) & 0xff;
    bytes[offset + 2] = (value >>> 8) & 0xff;
    bytes[offset + 3] = value & 0xff;
  }

  function validateMcmetaText(text) {
    if (typeof text !== 'string') {
      fail('invalid-mcmeta', 'mcmeta 必须是原始 JSON 文本');
    }
    if (text.length > MAX_MCMETA_BYTES * 2) {
      fail('too-large', 'mcmeta 超过 ' + MAX_MCMETA_BYTES + ' 字节');
    }
    if (utf8ByteLength(text) > MAX_MCMETA_BYTES) {
      fail('too-large', 'mcmeta 超过 ' + MAX_MCMETA_BYTES + ' 字节');
    }
    let parsed;
    try {
      const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      parsed = JSON.parse(source);
    } catch (error) {
      fail('invalid-mcmeta', 'mcmeta 不是合法 JSON', {
        cause: errorMessage(error)
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('invalid-mcmeta', 'mcmeta 必须是 JSON 对象');
    }
  }

  function decodeUtf8(bytes) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (error) {
      fail('invalid-mcmeta', 'mcmeta 不是合法 UTF-8 文本', {
        cause: errorMessage(error)
      });
    }
  }

  function utf8ByteLength(text) {
    return new TextEncoder().encode(text).length;
  }

  async function computeFingerprint(pngBytes, sidecarBytes) {
    const context = new TextEncoder().encode(FINGERPRINT_CONTEXT);
    const hasSidecar = sidecarBytes !== null && sidecarBytes !== undefined;
    const total =
      context.length +
      4 +
      pngBytes.length +
      1 +
      (hasSidecar ? 4 + sidecarBytes.length : 0);
    const framed = new Uint8Array(total);
    let offset = 0;
    framed.set(context, offset);
    offset += context.length;
    writeUint32(framed, offset, pngBytes.length);
    offset += 4;
    framed.set(pngBytes, offset);
    offset += pngBytes.length;
    framed[offset] = hasSidecar ? 1 : 0;
    offset += 1;
    if (hasSidecar) {
      writeUint32(framed, offset, sidecarBytes.length);
      offset += 4;
      framed.set(sidecarBytes, offset);
    }
    const digest = await sha256Bytes(framed);
    return FINGERPRINT_PREFIX + bytesToHex(digest);
  }

  async function sha256Bytes(bytes) {
    const subtle = G.crypto && G.crypto.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      try {
        const digest = await subtle.digest('SHA-256', bytes);
        return new Uint8Array(digest);
      } catch (_) {
        /* 某些环境不允许跨 realm 的 BufferSource，退回 Node crypto。 */
      }
    }
    if (typeof require === 'function') {
      try {
        const nodeCrypto = require('node:crypto');
        return new Uint8Array(
          nodeCrypto.createHash('sha256').update(bytes).digest()
        );
      } catch (_) {
        /* ignore */
      }
    }
    fail('unsupported', '当前环境无法计算 SHA-256');
  }

  function bytesToHex(bytes) {
    let hex = '';
    for (let index = 0; index < bytes.length; index += 1) {
      hex += bytes[index].toString(16).padStart(2, '0');
    }
    return hex;
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength
      ).toString('base64');
    }
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      const part = bytes.subarray(index, Math.min(index + chunk, bytes.length));
      binary += String.fromCharCode.apply(null, part);
    }
    try {
      return G.btoa(binary);
    } catch (error) {
      fail('unsupported', '当前环境无法编码 base64', {
        cause: errorMessage(error)
      });
    }
  }

  function base64ToBytes(text, label) {
    const value = typeof text === 'string' ? text : '';
    if (!BASE64_PATTERN.test(value) || value.length % 4 !== 0) {
      fail('invalid-base64', label + '不是合法的 base64');
    }
    if (value.length === 0) return new Uint8Array(0);

    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      const buffer = Buffer.from(value, 'base64');
      const out = new Uint8Array(buffer.length);
      out.set(buffer);
      return out;
    }

    let binary;
    try {
      binary = G.atob(value);
    } catch (error) {
      fail('invalid-base64', label + '不是合法的 base64', {
        cause: errorMessage(error)
      });
    }
    const out = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      out[index] = binary.charCodeAt(index);
    }
    return out;
  }

  /* ---------------- exports ---------------- */

  const api = {
    detect,
    pick,
    list,
    read,
    apply,
    permission,
    checkPermission,
    ModWorkspaceError,
    /* 测试辅助：清空 detect 缓存 / 直接指定适配器。 */
    _resetForTests: function () {
      cachedAdapter = null;
    },
    _setAdapterForTests: function (adapter) {
      cachedAdapter =
        adapter === 'native' || adapter === 'browser' ? adapter : null;
    }
  };

  G.ModWorkspaceFS = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);

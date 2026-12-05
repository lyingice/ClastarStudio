#!/usr/bin/env node
/**
 * ModWorkspaceFS 行为测试（纯内存 fake File System Access handles）。
 *
 * 用法：node tools/test_mod_workspace_fs.mjs
 *
 * 不读取、不写入任何真实模组目录；所有 PNG/mcmeta 与目录都在内存里模拟。
 * 浏览器适配器只读，因此 fake 文件句柄刻意不提供 createWritable。
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = require(path.join(ROOT, 'src/shell/mod-workspace-fs.js'));

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const MAX_PNG_BYTES = 32 * 1024 * 1024;

let pass = 0;
let fail = 0;
const failures = [];

/* ------------------------------------------------------------------ */
/* 内存 fake handles                                                   */
/* ------------------------------------------------------------------ */

class FakeFile {
  constructor(name, data, parent) {
    this.kind = 'file';
    this.name = name;
    this.parent = parent;
    this.data = data ? Uint8Array.from(data) : new Uint8Array(0);
    this.getFileCalls = 0;
    this.sizeOverride = null;
  }

  async getFile() {
    this.getFileCalls += 1;
    const data = this.data;
    const size =
      typeof this.sizeOverride === 'number' ? this.sizeOverride : data.length;
    return {
      size,
      async arrayBuffer() {
        return data.slice().buffer;
      },
      async text() {
        return Buffer.from(data).toString('utf8');
      }
    };
  }
}

class FakeDir {
  constructor(name, parent = null) {
    this.kind = 'directory';
    this.name = name;
    this.parent = parent;
    this.children = new Map();
    this.permissionState = 'granted';
    this.requestCalls = [];
    this.queryCalls = [];
  }

  get(name) {
    return this.children.get(name);
  }

  addDir(name) {
    const dir = new FakeDir(name, this);
    this.children.set(name, dir);
    return dir;
  }

  addFile(name, data) {
    const file = new FakeFile(name, data, this);
    this.children.set(name, file);
    return file;
  }

  async getDirectoryHandle(name, options) {
    const entry = this.children.get(name);
    if (entry) {
      if (entry.kind === 'directory') return entry;
      const error = new Error('not a directory');
      error.name = 'TypeMismatchError';
      throw error;
    }
    if (options && options.create) return this.addDir(name);
    const error = new Error('not found');
    error.name = 'NotFoundError';
    throw error;
  }

  async getFileHandle(name, options) {
    const entry = this.children.get(name);
    if (entry) {
      if (entry.kind === 'file') return entry;
      const error = new Error('not a file');
      error.name = 'TypeMismatchError';
      throw error;
    }
    if (options && options.create) return this.addFile(name, new Uint8Array(0));
    const error = new Error('not found');
    error.name = 'NotFoundError';
    throw error;
  }

  async *values() {
    for (const entry of this.children.values()) yield entry;
  }

  async *entries() {
    for (const [name, entry] of this.children.entries()) yield [name, entry];
  }

  async queryPermission(options) {
    this.queryCalls.push(options);
    return this.permissionState;
  }

  async requestPermission(options) {
    this.requestCalls.push(options);
    if (this.permissionState === 'denied') return 'denied';
    if (this.permissionState !== 'granted') this.permissionState = 'granted';
    return this.permissionState;
  }

  isSameEntry(other) {
    return this === other;
  }
}

/* ------------------------------------------------------------------ */
/* PNG 构造（不校验 CRC；模块只做签名/结构基本验证）                   */
/* ------------------------------------------------------------------ */

function writeU32(target, offset, value) {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function pngChunk(type, data) {
  const bytes = data || new Uint8Array(0);
  const out = new Uint8Array(12 + bytes.length);
  writeU32(out, 0, bytes.length);
  for (let index = 0; index < 4; index += 1) {
    out[4 + index] = type.charCodeAt(index);
  }
  out.set(bytes, 8);
  return out;
}

function makePng(width = 1, height = 1, marker = 0) {
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = Uint8Array.of(0x78, 0x9c, 0x63, marker & 0xff, 0, 0, 0, 1, 0, 1);
  return concatBytes([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0))
  ]);
}

function pngBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function makeWorkspace(name = 'resources') {
  const root = new FakeDir(name);
  const assets = root.addDir('assets');
  return { root, assets };
}

function ensureDir(parent, name) {
  const existing = parent.get(name);
  if (existing && existing.kind === 'directory') return existing;
  return parent.addDir(name);
}

function addTexture(root, namespace, relativePath, pngBytes, mcmetaText) {
  const assets = root.get('assets');
  const namespaceDir = ensureDir(assets, namespace);
  const texturesDir = ensureDir(namespaceDir, 'textures');
  const segments = relativePath.split('/');
  const fileName = segments[segments.length - 1] + '.png';
  let dir = texturesDir;
  for (const segment of segments.slice(0, -1)) {
    dir = ensureDir(dir, segment);
  }
  const file = dir.addFile(fileName, pngBytes);
  let sidecar = null;
  if (mcmetaText !== undefined && mcmetaText !== null) {
    sidecar = dir.addFile(
      fileName + '.mcmeta',
      new TextEncoder().encode(mcmetaText)
    );
  }
  return { file, sidecar, dir, namespaceDir, texturesDir };
}

function browserRoot(root, overrides = {}) {
  return Object.assign(
    {
      id: 'test-root',
      name: root.name,
      path: root.name,
      readOnly: true,
      mode: 'read',
      handle: root,
      adapter: 'browser'
    },
    overrides
  );
}

function installPicker(root, options = {}) {
  const state = { calls: 0, lastOptions: null };
  globalThis.showDirectoryPicker = (pickerOptions) => {
    state.calls += 1;
    state.lastOptions = pickerOptions;
    if (options.throwSync) throw options.throwSync;
    return Promise.resolve(root);
  };
  return state;
}

/* ------------------------------------------------------------------ */
/* 测试环境                                                            */
/* ------------------------------------------------------------------ */

const originalFetch = globalThis.fetch;
const originalLocation = globalThis.location;
const originalSecure = globalThis.isSecureContext;
const originalPicker = globalThis.showDirectoryPicker;

function resetEnvironment() {
  api._resetForTests();
  globalThis.isSecureContext = true;
  globalThis.location = { protocol: 'https:' };
  globalThis.showDirectoryPicker = undefined;
  globalThis.fetch = async () => {
    throw new Error('unexpected fetch in fake test');
  };
}

async function test(name, fn) {
  resetEnvironment();
  try {
    await fn();
    pass += 1;
    console.log('ok - ' + name);
  } catch (error) {
    fail += 1;
    failures.push({ name, error });
    console.error('FAIL - ' + name);
    console.error(error && error.stack ? error.stack : error);
  }
}

async function rejectsCode(promise, code) {
  try {
    await promise;
  } catch (error) {
    assert.equal(
      error.code,
      code,
      'expected code ' + code + ', got ' + error.code + ' (' + error.message + ')'
    );
    return error;
  }
  assert.fail('expected rejection with code ' + code);
}

function allFiles(root, output = []) {
  for (const entry of root.children.values()) {
    if (entry.kind === 'file') output.push(entry);
    else allFiles(entry, output);
  }
  return output;
}

function responseJson(body, status = 200) {
  const text = body === undefined || body === null ? '' : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    }
  };
}

const TEXTURE_PATH = 'assets/demo/textures/block/stone.png';
const TEXTURE_ID = 'demo:block/stone';
const MCMETA_TEXT = '{"animation":{"framerate":10}}';

/* ------------------------------------------------------------------ */
/* detect                                                              */
/* ------------------------------------------------------------------ */

await test('detect: health available=true -> native', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return responseJson({ available: true });
  };
  assert.equal(await api.detect(), 'native');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/api/mod-workspace/health'));
  assert.equal(calls[0].init.method, 'GET');
});

await test('detect: health failure + secure picker -> browser', async () => {
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  globalThis.showDirectoryPicker = async () => new FakeDir('x');
  assert.equal(await api.detect(), 'browser');
});

await test('detect: health available=false + picker -> browser', async () => {
  globalThis.fetch = async () => responseJson({ available: false });
  globalThis.showDirectoryPicker = async () => new FakeDir('x');
  assert.equal(await api.detect(), 'browser');
});

await test('detect: no picker and no health -> null', async () => {
  assert.equal(await api.detect(), null);
});

await test('detect: file: protocol with picker -> browser', async () => {
  globalThis.isSecureContext = false;
  globalThis.location = { protocol: 'file:' };
  globalThis.showDirectoryPicker = async () => new FakeDir('x');
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  assert.equal(await api.detect(), 'browser');
});

await test('detect: caches result unless fresh=true', async () => {
  globalThis.fetch = async () => responseJson({ available: true });
  assert.equal(await api.detect(), 'native');
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  globalThis.showDirectoryPicker = async () => new FakeDir('x');
  assert.equal(await api.detect(), 'native');
  assert.equal(await api.detect({ fresh: true }), 'browser');
});

/* ------------------------------------------------------------------ */
/* pick                                                                */
/* ------------------------------------------------------------------ */

await test('pick browser: sync picker, read-only root, adapter field', async () => {
  const { root } = makeWorkspace('resources');
  let pickerCalled = false;
  let pickerOptions = null;
  globalThis.showDirectoryPicker = (options) => {
    pickerCalled = true;
    pickerOptions = options;
    return Promise.resolve(root);
  };

  const promise = api.pick('readwrite');
  assert.equal(pickerCalled, true, 'showDirectoryPicker must be called before await');
  assert.deepEqual(pickerOptions, { mode: 'read' });

  const picked = await promise;
  assert.equal(picked.adapter, 'browser');
  assert.equal(picked.readOnly, true, 'browser first version is read-only');
  assert.equal(picked.mode, 'read', 'browser effective mode is read');
  assert.equal(picked.name, 'resources');
  assert.equal(picked.path, 'resources', 'path must be display name only');
  assert.equal(picked.handle, root);
  assert.ok(picked.id.startsWith('browser-'));
});

await test('pick browser: direct assets child required', async () => {
  const root = new FakeDir('wrong-folder');
  root.addDir('src');
  installPicker(root);
  const error = await rejectsCode(api.pick('read'), 'no-assets');
  assert.match(error.message, /assets/);
});

await test('pick browser: user cancel returns null', async () => {
  const abort = new Error('cancelled');
  abort.name = 'AbortError';
  globalThis.showDirectoryPicker = () => {
    throw abort;
  };
  assert.equal(await api.pick('read'), null);
});

await test('pick browser: restored handle skips picker and rebinds id', async () => {
  const { root } = makeWorkspace('resources');
  const picker = installPicker(root);
  const picked = await api.pick('read', { handle: root, id: 'persisted-id' });
  assert.equal(picker.calls, 0);
  assert.equal(picked.id, 'persisted-id');
  assert.equal(picked.adapter, 'browser');
  assert.equal(picked.readOnly, true);
  assert.equal(await picked.handle.isSameEntry(root), true);
});

await test('pick browser: restored handle requests read permission on click', async () => {
  const { root } = makeWorkspace('resources');
  root.permissionState = 'prompt';
  const picked = await api.pick('read', { handle: root, id: 'resume' });
  assert.equal(picked.id, 'resume');
  assert.equal(root.requestCalls.length, 1);
  assert.deepEqual(root.requestCalls[0], { mode: 'read' });
});

await test('pick: browser adapter hint works even when cached native', async () => {
  api._setAdapterForTests('native');
  const { root } = makeWorkspace('resources');
  const picker = installPicker(root);
  const picked = await api.pick('browser', { mode: 'readwrite' });
  assert.equal(picker.calls, 1);
  assert.equal(picked.adapter, 'browser');
  assert.equal(picked.readOnly, true);
  assert.equal(picked.mode, 'read');
});

/* ------------------------------------------------------------------ */
/* list                                                                */
/* ------------------------------------------------------------------ */

await test('list: only assets/*/textures, no PNG content, mcmeta flag', async () => {
  const { root } = makeWorkspace('resources');
  const stone = addTexture(root, 'demo', 'block/stone', makePng(1, 1, 1), MCMETA_TEXT);
  addTexture(root, 'demo', 'item/apple', makePng(1, 1, 2));
  addTexture(root, 'demo', 'block/nested/deep', makePng(1, 1, 3));

  /* 不应被扫描的目录 */
  const models = stone.namespaceDir.addDir('models');
  models.addFile('oops.png', makePng());
  root.addDir('generated').addFile('x.png', makePng());

  /* 非法 ID / 文件名 */
  const badNamespace = root.get('assets').addDir('Bad_NS');
  badNamespace.addDir('textures').addFile('x.png', makePng());
  stone.dir.addFile('UPPER.png', makePng());
  stone.dir.addFile('weird name.png', makePng());
  stone.dir.addFile('x.PNG', makePng());
  stone.dir.addFile('dirside.png', makePng());
  stone.dir.addDir('dirside.png.mcmeta');

  const report = await api.list(browserRoot(root));
  const paths = report.textures.map((entry) => entry.path);

  assert.deepEqual(paths, [
    'assets/demo/textures/block/dirside.png',
    'assets/demo/textures/block/nested/deep.png',
    'assets/demo/textures/block/stone.png',
    'assets/demo/textures/item/apple.png'
  ]);
  const stoneEntry = report.textures.find((entry) => entry.path === TEXTURE_PATH);
  const appleEntry = report.textures.find((entry) =>
    entry.path.endsWith('item/apple.png')
  );
  assert.equal(stoneEntry.mcmeta, true);
  assert.equal(appleEntry.mcmeta, false);
  assert.equal(stoneEntry.id, TEXTURE_ID);
  assert.equal(appleEntry.id, 'demo:item/apple');
  assert.ok(report.warnings.some((warning) => warning.includes('Bad_NS')));
  assert.ok(report.warnings.some((warning) => warning.includes('UPPER.png')));
  assert.ok(report.warnings.some((warning) => warning.includes('weird name.png')));
  assert.ok(report.warnings.some((warning) => warning.includes('x.PNG')));
  assert.ok(report.warnings.some((warning) => warning.includes('dirside.png.mcmeta')));
  assert.deepEqual(report.root, {
    id: 'test-root',
    name: 'resources',
    path: 'resources',
    readOnly: true,
    adapter: 'browser'
  });

  /* 扫描阶段绝不能读取 PNG 内容。 */
  for (const file of allFiles(root)) {
    assert.equal(file.getFileCalls, 0, 'list must not read content: ' + file.name);
  }
});

await test('list: permission prompt is not requested passively', async () => {
  const { root } = makeWorkspace('resources');
  addTexture(root, 'demo', 'block/stone', makePng());
  root.permissionState = 'prompt';
  await rejectsCode(api.list(browserRoot(root)), 'permission');
  assert.equal(root.requestCalls.length, 0);
  assert.equal(root.queryCalls.length, 1);
  assert.deepEqual(root.queryCalls[0], { mode: 'read' });
});

await test('list: missing assets is reported', async () => {
  const root = new FakeDir('empty');
  await rejectsCode(api.list(browserRoot(root)), 'no-assets');
});

/* ------------------------------------------------------------------ */
/* read                                                                */
/* ------------------------------------------------------------------ */

await test('read: returns base64, raw mcmeta and sha256 fingerprint', async () => {
  const { root } = makeWorkspace('resources');
  const png = makePng(1, 1, 7);
  const { file } = addTexture(root, 'demo', 'block/stone', png, MCMETA_TEXT);

  const result = await api.read(browserRoot(root), TEXTURE_PATH);
  assert.equal(result.png, pngBase64(png));
  assert.equal(result.mcmeta, MCMETA_TEXT);
  assert.match(result.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(file.getFileCalls, 1);
});

await test('read: missing texture -> missing', async () => {
  const { root } = makeWorkspace('resources');
  addTexture(root, 'demo', 'block/stone', makePng());
  await rejectsCode(
    api.read(browserRoot(root), 'assets/demo/textures/block/nope.png'),
    'missing'
  );
});

await test('read: invalid paths rejected before filesystem access', async () => {
  const { root } = makeWorkspace('resources');
  const badPaths = [
    'assets/demo/textures/../secret.png',
    'assets/demo/models/stone.png',
    '/assets/demo/textures/stone.png',
    'assets\\demo\\textures\\stone.png',
    'assets/Demo/textures/stone.png',
    'assets/demo/textures/stone.PNG',
    'assets/demo/textures/stone.png/',
    'assets//textures/stone.png'
  ];
  for (const badPath of badPaths) {
    await rejectsCode(api.read(browserRoot(root), badPath), 'invalid-path');
  }
});

await test('read: invalid PNG signature/structure rejected', async () => {
  const { root } = makeWorkspace('resources');
  addTexture(root, 'demo', 'block/bad', Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
  await rejectsCode(
    api.read(browserRoot(root), 'assets/demo/textures/block/bad.png'),
    'invalid-png'
  );
});

await test('read: oversized PNG rejected before arrayBuffer', async () => {
  const { root } = makeWorkspace('resources');
  const { file } = addTexture(root, 'demo', 'block/huge', makePng());
  file.sizeOverride = MAX_PNG_BYTES + 1;
  await rejectsCode(
    api.read(browserRoot(root), 'assets/demo/textures/block/huge.png'),
    'too-large'
  );
  assert.equal(file.getFileCalls, 1);
});

await test('read: invalid UTF-8 mcmeta rejected', async () => {
  const { root } = makeWorkspace('resources');
  const { dir } = addTexture(root, 'demo', 'block/stone', makePng());
  dir.addFile('stone.png.mcmeta', Uint8Array.of(0xff, 0xfe, 0xfd));
  await rejectsCode(api.read(browserRoot(root), TEXTURE_PATH), 'invalid-mcmeta');
});

await test('read: fingerprint distinguishes missing/empty/actual mcmeta and png', async () => {
  const { root } = makeWorkspace('resources');
  const { dir, file } = addTexture(root, 'demo', 'block/stone', makePng(1, 1, 1));

  const noSidecar = await api.read(browserRoot(root), TEXTURE_PATH);
  dir.addFile('stone.png.mcmeta', new Uint8Array(0));
  const emptySidecar = await api.read(browserRoot(root), TEXTURE_PATH);
  dir.get('stone.png.mcmeta').data = new TextEncoder().encode('{}');
  const objectSidecar = await api.read(browserRoot(root), TEXTURE_PATH);
  file.data = makePng(1, 1, 2);
  const changedPng = await api.read(browserRoot(root), TEXTURE_PATH);

  assert.notEqual(noSidecar.fingerprint, emptySidecar.fingerprint);
  assert.notEqual(emptySidecar.fingerprint, objectSidecar.fingerprint);
  assert.notEqual(objectSidecar.fingerprint, changedPng.fingerprint);
  assert.equal(emptySidecar.mcmeta, '');
  assert.equal(objectSidecar.mcmeta, '{}');
});

/* ------------------------------------------------------------------ */
/* apply: browser read-only / native requests                          */
/* ------------------------------------------------------------------ */

await test('apply: browser throws read-only directly, even with readOnly=false', async () => {
  const { root } = makeWorkspace('resources');
  const { file } = addTexture(root, 'demo', 'block/stone', makePng());
  const writable = browserRoot(root, { readOnly: false, mode: 'readwrite' });

  const error = await rejectsCode(
    api.apply(writable, TEXTURE_PATH, {
      expected: 'sha256:whatever',
      png: pngBase64(makePng(1, 1, 2)),
      mcmeta: MCMETA_TEXT
    }),
    'read-only'
  );
  assert.match(error.message, /只读/);
  assert.equal(file.getFileCalls, 0, 'browser apply must not touch the file');
});

await test('apply: browser read-only wins over invalid path/input', async () => {
  const { root } = makeWorkspace('resources');
  const writable = browserRoot(root, { readOnly: false, mode: 'readwrite' });
  await rejectsCode(
    api.apply(writable, 'assets/demo/models/x.png', {
      expected: 'x',
      png: 'not-base64',
      mcmeta: '[]'
    }),
    'read-only'
  );
});

await test('apply: old controller root.mode=browser is treated as browser', async () => {
  const { root } = makeWorkspace('resources');
  const legacy = {
    id: 'legacy',
    name: 'resources',
    path: 'resources',
    readOnly: false,
    mode: 'browser',
    handle: root
  };
  await rejectsCode(
    api.apply(legacy, TEXTURE_PATH, {
      expected: 'x',
      png: pngBase64(makePng()),
      mcmeta: null
    }),
    'read-only'
  );
});

await test('apply: native input validation happens before network', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return responseJson({ error: 'should not be called' }, 500);
  };

  await rejectsCode(
    api.apply(root, TEXTURE_PATH, {
      expected: 'sha256:abc',
      png: pngBase64(Uint8Array.of(1, 2, 3, 4)),
      mcmeta: null
    }),
    'invalid-png'
  );
  await rejectsCode(
    api.apply(root, TEXTURE_PATH, {
      expected: 'sha256:abc',
      png: pngBase64(makePng()),
      mcmeta: '[]'
    }),
    'invalid-mcmeta'
  );
  await rejectsCode(
    api.apply(root, 'assets/demo/models/x.png', {
      expected: 'sha256:abc',
      png: pngBase64(makePng()),
      mcmeta: null
    }),
    'invalid-path'
  );
  assert.equal(calls.length, 0);
});

/* ------------------------------------------------------------------ */
/* permission                                                          */
/* ------------------------------------------------------------------ */

await test('permission: browser read check is passive, explicit call requests read', async () => {
  const { root } = makeWorkspace('resources');
  const readonly = browserRoot(root);
  root.permissionState = 'prompt';

  assert.equal(await api.checkPermission(readonly, 'read'), false);
  assert.equal(root.requestCalls.length, 0);

  assert.equal(await api.permission(readonly, 'read'), true);
  assert.equal(root.requestCalls.length, 1);
  assert.deepEqual(root.requestCalls[0], { mode: 'read' });
  assert.equal(await api.checkPermission(readonly, 'read'), true);
});

await test('permission: browser write is always false and never requested', async () => {
  const { root } = makeWorkspace('resources');
  root.permissionState = 'prompt';
  const writable = browserRoot(root, { readOnly: false, mode: 'readwrite' });
  assert.equal(await api.checkPermission(writable, 'readwrite'), false);
  assert.equal(await api.permission(writable, 'readwrite'), false);
  assert.equal(await api.permission(writable, 'write'), false);
  assert.equal(root.requestCalls.length, 0);
});

await test('permission: native read/write depends on readOnly', async () => {
  const writable = {
    id: 'n1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  const readonly = Object.assign({}, writable, { readOnly: true, mode: 'read' });
  assert.equal(await api.checkPermission(writable, 'read'), true);
  assert.equal(await api.checkPermission(writable, 'readwrite'), true);
  assert.equal(await api.permission(writable, 'readwrite'), true);
  assert.equal(await api.checkPermission(readonly, 'readwrite'), false);
  assert.equal(await api.permission(readonly, 'readwrite'), false);
});

/* ------------------------------------------------------------------ */
/* native adapter                                                      */
/* ------------------------------------------------------------------ */

function nativeFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { url: String(url), method: init.method, body };
    calls.push(call);
    return handler(call);
  };
  return calls;
}

await test('native: detect, pick action and adapter field', async () => {
  const calls = nativeFetch((call) => {
    if (call.url.endsWith('/health')) return responseJson({ available: true });
    if (call.body.action === 'pick') {
      return responseJson({
        ok: true,
        root: {
          id: 'native-1',
          name: 'MyMod',
          path: 'D:/mods/mymod',
          readOnly: false,
          mode: 'readwrite'
        }
      });
    }
    return responseJson({ error: 'unexpected' }, 500);
  });

  assert.equal(await api.detect({ fresh: true }), 'native');
  const root = await api.pick('readwrite');
  assert.deepEqual(root, {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    handle: null,
    adapter: 'native'
  });
  const pickCall = calls.find((call) => call.body && call.body.action === 'pick');
  assert.ok(pickCall);
  assert.equal(pickCall.method, 'POST');
  assert.equal(pickCall.body.mode, 'readwrite');
});

await test('native: pick cancelled returns null', async () => {
  api._setAdapterForTests('native');
  nativeFetch((call) =>
    responseJson(call.body && call.body.action === 'pick' ? { root:null } : {})
  );
  assert.equal(await api.pick('read'), null);
});

await test('native: list validates paths/ids and keeps warnings', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  const calls = nativeFetch((call) => {
    assert.equal(call.body.action, 'list');
    assert.equal(call.body.rootId, 'native-1');
    return responseJson({
      ok: true,
      root,
      textures: [
        {
          id: TEXTURE_ID,
          path: TEXTURE_PATH,
          mcmeta: true
        },
        {
          id: 'bad id',
          path: 'assets/demo/textures/block/apple.png',
          mcmeta: false
        },
        {
          id: 'demo:models/x',
          path: 'assets/demo/models/x.png',
          mcmeta: false
        }
      ],
      warnings: ['server-warning']
    });
  });

  const report = await api.list(root);
  assert.equal(calls.length, 1);
  assert.deepEqual(report.textures, [
    {
      id: 'demo:block/apple',
      path: 'assets/demo/textures/block/apple.png',
      mcmeta: false
    },
    { id: TEXTURE_ID, path: TEXTURE_PATH, mcmeta: true }
  ]);
  assert.ok(report.warnings.includes('server-warning'));
  assert.ok(report.warnings.some((warning) => warning.includes('id 非法')));
  assert.ok(report.warnings.some((warning) => warning.includes('models/x.png')));
  assert.deepEqual(report.root, {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    adapter: 'native'
  });
});

await test('native: read maps 404 to missing and validates response', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  const png = makePng(1, 1, 3);

  nativeFetch((call) => {
    assert.equal(call.body.action, 'read');
    assert.equal(call.body.path, TEXTURE_PATH);
    return responseJson({
      png: pngBase64(png),
      mcmeta: MCMETA_TEXT,
      fingerprint: 'sha256:abc'
    });
  });
  const result = await api.read(root, TEXTURE_PATH);
  assert.equal(result.png, pngBase64(png));
  assert.equal(result.mcmeta, MCMETA_TEXT);
  assert.equal(result.fingerprint, 'sha256:abc');

  nativeFetch(() => responseJson({ error: 'missing texture' }, 404));
  await rejectsCode(api.read(root, TEXTURE_PATH), 'missing');
});

await test('native: read rejects mcmeta object protocol violation', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  nativeFetch(() =>
    responseJson({
      png: pngBase64(makePng()),
      mcmeta: { animation: {} },
      fingerprint: 'sha256:abc'
    })
  );
  await rejectsCode(api.read(root, TEXTURE_PATH), 'protocol');
});

await test('native: apply sends action payload and maps 409 to conflict', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: false,
    mode: 'readwrite',
    adapter: 'native'
  };
  const png = makePng(1, 1, 4);
  const calls = nativeFetch((call) => {
    assert.equal(call.body.action, 'apply');
    assert.equal(call.body.rootId, 'native-1');
    assert.equal(call.body.path, TEXTURE_PATH);
    assert.equal(call.body.expected, 'sha256:abc');
    assert.equal(call.body.png, pngBase64(png));
    assert.equal(call.body.mcmeta, MCMETA_TEXT);
    return responseJson({ fingerprint: 'sha256:def', changed: true });
  });
  const result = await api.apply(root, TEXTURE_PATH, {
    expected: 'sha256:abc',
    png: pngBase64(png),
    mcmeta: MCMETA_TEXT
  });
  assert.deepEqual(result, { fingerprint: 'sha256:def', changed: true });
  assert.equal(calls.length, 1);

  nativeFetch(() => responseJson({ error: 'conflict' }, 409));
  const error = await rejectsCode(
    api.apply(root, TEXTURE_PATH, {
      expected: 'sha256:abc',
      png: pngBase64(png),
      mcmeta: null
    }),
    'conflict'
  );
  assert.equal(error.details.status, 409);
});

await test('native: read-only apply fails locally without HTTP', async () => {
  api._setAdapterForTests('native');
  const root = {
    id: 'native-1',
    name: 'MyMod',
    path: 'D:/mods/mymod',
    readOnly: true,
    mode: 'read',
    adapter: 'native'
  };
  const calls = nativeFetch(() => responseJson({ error: 'should not be called' }, 500));
  await rejectsCode(
    api.apply(root, TEXTURE_PATH, {
      expected: 'sha256:abc',
      png: pngBase64(makePng()),
      mcmeta: null
    }),
    'read-only'
  );
  assert.equal(calls.length, 0);
});

await test('native: pick adapter hint works with browser cached', async () => {
  api._setAdapterForTests('browser');
  const calls = nativeFetch((call) => {
    if (call.body && call.body.action === 'pick') {
      return responseJson({
        id: 'native-2',
        name: 'Other',
        path: 'D:/mods/other',
        readOnly: false,
        mode: 'readwrite'
      });
    }
    return responseJson({ available: true });
  });
  const root = await api.pick('native', { mode: 'readwrite' });
  assert.equal(root.id, 'native-2');
  assert.equal(root.adapter, 'native');
  assert.equal(calls[0].body.action, 'pick');
});

/* ------------------------------------------------------------------ */
/* 汇总                                                                */
/* ------------------------------------------------------------------ */

globalThis.fetch = originalFetch;
globalThis.location = originalLocation;
globalThis.isSecureContext = originalSecure;
globalThis.showDirectoryPicker = originalPicker;
api._resetForTests();

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail > 0) {
  for (const failure of failures) {
    console.error('- ' + failure.name + ': ' + (failure.error && failure.error.message));
  }
  process.exitCode = 1;
}

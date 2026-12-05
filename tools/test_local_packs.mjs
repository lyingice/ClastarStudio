#!/usr/bin/env node
// node --test tools/test_local_packs.mjs
// 每个测试使用独立 VM 和注入的 fetch，ZIP 只在内存中构建。
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const ROOT = '/api/local-packs';
const loopback = { protocol: 'http:', hostname: '127.0.0.1' };
const firstId = 'a'.repeat(64);
const secondId = 'b'.repeat(64);
const thirdId = 'c'.repeat(64);
const source = name => readFileSync(new URL(`../src/shell/${name}.js`, import.meta.url), 'utf8');
const unexpectedFetch = (url, options) => assert.fail(`Unexpected ${options.method ?? 'GET'} ${url}`);

function load({ health = () => Response.json({ available: true }), api = unexpectedFetch,
  location = loopback, archive = false, desktopWindow = false } = {}) {
  const requests = [];
  const context = vm.createContext({
    Blob, Response, AbortSignal, URLSearchParams, TextEncoder, TextDecoder,
    ArrayBuffer, Uint8Array, crypto: webcrypto, location, __CLASTAR_DESKTOP__: desktopWindow,
    async fetch(url, options) {
      requests.push([options.method ?? 'GET', url]);
      assert.equal(options.cache, 'no-store');
      assert.ok(options.signal instanceof AbortSignal);
      if (url === `${ROOT}/health`) return health();
      return api(new URL(url, 'http://127.0.0.1'), options);
    }
  });
  if (archive) {
    for (const name of ['archive', 'pack-convert']) {
      vm.runInContext(source(name), context, { filename: `${name}.js` });
    }
  }
  const packs = vm.runInContext(`${source('local-packs')}\nPWLocalPacks`, context,
    { filename: 'local-packs.js' });
  return { packs, requests, context };
}

function zip(context) {
  const archive = vm.runInContext('PWArchive', context);
  return archive.create([{ name: 'pack.txt', data: new TextEncoder().encode('local pack') }]);
}

test('desktop health requires a successful response with boolean available: true', async () => {
  const desktop = load();
  assert.deepEqual(await Promise.all([desktop.packs.adapter(), desktop.packs.adapter()]),
    ['desktop', 'desktop']);
  assert.deepEqual(desktop.requests, [['GET', `${ROOT}/health`]]);

  for (const health of [
    () => Response.json({ ok: true }),
    () => Response.json({ available: false }),
    () => Response.json({ available: 'true' }),
    () => Response.json({ available: true }, { status: 503 }),
    () => new Response('not JSON'),
    () => { throw new Error('offline'); }
  ]) {
    const { packs, requests } = load({ health });
    assert.equal(await packs.adapter(), 'browser');
    assert.deepEqual(requests, [['GET', `${ROOT}/health`]]);
  }

  const { packs, requests } = load({ location: { ...loopback, protocol: 'https:' } });
  assert.equal(await packs.adapter(), 'browser');
  assert.deepEqual(requests, []);

  const native = load({desktopWindow: true, health: () => { throw new Error('服务器正忙'); }});
  assert.equal(await native.packs.adapter(), 'desktop');
  assert.deepEqual(native.requests, []);
});

test('desktop PUT uses normalized names and content SHA-256; list, read and DELETE use the same ID', async () => {
  const payload = new Blob(['the same bytes']);
  const id = createHash('sha256').update('the same bytes').digest('hex');
  const longName = '😀'.repeat(100);
  const puts = [];
  const rows = new Map();
  const { packs, requests } = load({
    async api(url, { method = 'GET', headers, body }) {
      if (url.pathname === `${ROOT}/textures` && method === 'GET') {
        return Response.json({ packs: Array.from(rows.values(), row => row.meta) });
      }
      assert.equal(url.pathname, `${ROOT}/textures/${id}`);
      if (method === 'PUT') {
        assert.equal(new Headers(headers).get('content-type'), 'application/zip');
        assert.ok(body instanceof Blob);
        assert.equal(await body.text(), 'the same bytes');
        const name = url.searchParams.get('name');
        puts.push(name);
        const meta = { id, name, size: body.size, updatedAt: puts.length };
        rows.set(id, { meta, body });
        return Response.json(meta);
      }
      assert.equal(url.search, '');
      if (method === 'DELETE') return new Response(null, { status: rows.delete(id) ? 204 : 404 });
      assert.equal(method, 'GET');
      return rows.has(id) ? new Response(rows.get(id).body) : new Response(null, { status: 404 });
    }
  });

  const first = await packs.save('textures', 'C:\\imports/  纹\x00理 & +.zip\x7f  ', payload);
  assert.equal(first.id, id);
  assert.equal(first.name, '纹理 & +.zip');
  const second = await packs.save('textures', `folder/${longName}extra.zip`, new Blob(['the same bytes']));
  assert.equal(second.id, first.id);
  assert.equal(second.name, longName);
  const third = await packs.save('textures', 'folder/ \x1f ', payload);
  assert.equal(third.name, '本地内容包.zip');
  assert.deepEqual(puts, ['纹理 & +.zip', longName, '本地内容包.zip']);
  assert.deepEqual(Array.from(await packs.list('textures')), [third]);
  assert.equal(await (await packs.read('textures', id)).text(), 'the same bytes');
  assert.equal(await packs.remove('textures', id), true);
  assert.equal(await packs.remove('textures', id), false);
  assert.equal(await packs.read('textures', id), null);
  assert.deepEqual(Array.from(await packs.list('textures')), []);
  const item = `${ROOT}/textures/${id}`;
  assert.deepEqual(requests, [
    ['GET', `${ROOT}/health`], ['PUT', item + '?' + new URLSearchParams({ name: puts[0] })],
    ['PUT', item + '?' + new URLSearchParams({ name: puts[1] })],
    ['PUT', item + '?' + new URLSearchParams({ name: puts[2] })], ['GET', `${ROOT}/textures`],
    ['GET', item], ['DELETE', item], ['DELETE', item], ['GET', item], ['GET', `${ROOT}/textures`]
  ]);
});

test('invalid arguments reject before I/O and MAX_BYTES matches the save limit', async () => {
  const { packs, requests } = load();
  assert.equal(packs.MAX_BYTES, 128 * 1024 * 1024);
  const oversized = new Blob(['x']);
  Object.defineProperty(oversized, 'size', { value: packs.MAX_BYTES + 1 });
  for (const input of [new Blob(), oversized, 'not a Blob']) {
    await assert.rejects(packs.save('blocks', 'test.zip', input), /128 MiB/);
  }
  await assert.rejects(packs.list('invalid'), /类型/);
  await assert.rejects(packs.read('blocks', 'bad-id'), /ID/);
  assert.deepEqual(requests, []);
});

test('desktop operations propagate HTTP and transport failures without switching adapters', async () => {
  const offline = new Error('connection closed');
  const { packs } = load({
    api(url, { method }) {
      if (method === 'PUT') return Response.json({ error: 'cannot save' }, { status: 404 });
      if (method === 'DELETE') return new Response('not JSON', { status: 503 });
      if (url.pathname === `${ROOT}/create`) {
        return Response.json({ error: 'cannot list' }, { status: 500 });
      }
      throw offline;
    }
  });
  await assert.rejects(packs.save('create', 'test.zip', new Blob(['x'])), /cannot save/);
  await assert.rejects(packs.remove('create', firstId), /HTTP 503/);
  await assert.rejects(packs.list('create'), /cannot list/);
  await assert.rejects(packs.latest('create'), /cannot list/);
  await assert.rejects(packs.read('create', firstId), error => error === offline);
  assert.equal(await packs.adapter(), 'desktop');
});

test('open reads the desktop payload and passes pack conversion limits to the real ZIP parser', async () => {
  let payload;
  const { packs, context, requests } = load({
    archive: true,
    api(url) {
      return url.pathname === `${ROOT}/blocks/${firstId}`
        ? new Response(payload) : new Response(null, { status: 404 });
    }
  });
  payload = zip(context);
  vm.runInContext(`
    const readArchive = PWArchive.read;
    PWArchive.read = (blob, limits) => {
      globalThis.archiveInput = { blob, limits };
      return readArchive(blob, limits);
    };
  `, context);
  const opened = await packs.open('blocks', firstId);
  assert.equal(opened.blob, context.archiveInput.blob);
  const limits = vm.runInContext('PWPackConvert.LIMITS', context);
  assert.deepEqual({ ...context.archiveInput.limits }, { ...limits, maxEntries: limits.maxSelectedEntries });
  assert.deepEqual(Array.from(opened.entries, entry => entry.name), ['pack.txt']);
  assert.equal(await packs.open('blocks', secondId), null);
  assert.deepEqual(requests, [
    ['GET', `${ROOT}/health`], ['GET', `${ROOT}/blocks/${firstId}`], ['GET', `${ROOT}/blocks/${secondId}`]
  ]);
});

test('latest sorts by recency, falls back past corrupt and missing ZIPs, and surfaces failure if none open', async () => {
  let payload;
  const old = { id: thirdId, name: 'old.zip', size: 0, updatedAt: 1 };
  let rows = [old,
    { id: secondId, name: 'missing.zip', size: 10, updatedAt: 2 },
    { id: firstId, name: 'corrupt.zip', size: 12, updatedAt: 3 }];
  const { packs, context, requests } = load({
    archive: true,
    api(url) {
      const kindPath = `${ROOT}/blocks`;
      if (url.pathname === kindPath) return Response.json({ packs: rows });
      if (url.pathname === `${kindPath}/${firstId}`) return new Response('not a ZIP');
      if (url.pathname === `${kindPath}/${secondId}`) return new Response(null, { status: 404 });
      assert.equal(url.pathname, `${kindPath}/${thirdId}`);
      return new Response(payload);
    }
  });
  payload = zip(context);
  old.size = payload.size;
  const latest = await packs.latest('blocks');
  assert.equal(latest.id, thirdId);
  assert.equal(latest.name, old.name);
  assert.equal(latest.blob.size, payload.size);
  assert.deepEqual(Array.from(latest.entries, entry => entry.name), ['pack.txt']);
  assert.deepEqual(requests, [
    ['GET', `${ROOT}/health`], ['GET', `${ROOT}/blocks`],
    ...[firstId, secondId, thirdId].map(id => ['GET', `${ROOT}/blocks/${id}`])
  ]);
  rows = rows.slice(1);
  await assert.rejects(packs.latest('blocks'), /ZIP/i);
  rows = rows.slice(0, 1);
  assert.equal(await packs.latest('blocks'), null);
  rows = [];
  assert.equal(await packs.latest('blocks'), null);
});

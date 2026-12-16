import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'contracts', 'collab', 'fixtures', 'animated_sea_singularity');

const { CollabStore, MemoryCollabDriver } = require(path.join(ROOT, 'src/shell/collab-store.js'));
const {
  buildSubmissionBundle,
  validateResourceLocation,
  CollabApiError,
  CollabSyncEngine,
} = require(path.join(ROOT, 'src/shell/collab-sync.js'));
const { encodeQRMatrix, encodeSignal, decodeSignal } = require(path.join(ROOT, 'src/shell/collab-p2p.js'));

function loadFixtureInput() {
  const src = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'source.pwtex.json'), 'utf8'));
  const pngBytes = new Uint8Array(fs.readFileSync(path.join(FIXTURE_DIR, 'texture.png')));
  const mcmeta = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'texture.png.mcmeta'), 'utf8'));
  return {
    title: '海蓝奇点',
    resourceLocation: 'examplemod:item/sea_singularity',
    animDoc: src.animDoc,
    pngBytes,
    pngWidth: 16,
    pngHeight: 256,
    mcmeta,
    // Extra forbidden local-only properties to verify allow-list stripping
    sourcePath: 'C:/Users/secret/mod/src/main/resources/assets/examplemod/textures/item/sea_singularity.png',
    modWorkspace: { rootHandle: { secret: true } },
    credentials: 'super-secret-token',
  };
}

test('snapshot adapter strictly allow-lists fields and validates resourceLocation', async () => {
  const bundle = await buildSubmissionBundle(loadFixtureInput());
  const sourceJson = new TextDecoder().decode(bundle.artifacts.source);
  assert.ok(!sourceJson.includes('C:/Users/secret'));
  assert.ok(!sourceJson.includes('super-secret-token'));
  assert.ok(!sourceJson.includes('rootHandle'));
  assert.equal(bundle.manifest.resourceLocation, 'examplemod:item/sea_singularity');
  assert.equal(bundle.manifest.animation.frameCount, 16);
  assert.ok(bundle.manifest.artifacts.animationMeta);

  assert.throws(() => validateResourceLocation('examplemod:item/../bad'));
  assert.throws(() => validateResourceLocation('examplemod:item/foo.png'));
  assert.throws(() => validateResourceLocation('examplemod:item\\bar'));
  assert.equal(validateResourceLocation(''), null);
});

test('offline queue survives cold restart, handles lost response idempotently, and renews expired upload lease', async () => {
  const driver = new MemoryCollabDriver();
  const session = { authenticated: true, instanceId: 'inst-1', csrfToken: 'csrf-1', user: { id: 'user-a' } };
  const bundle = await buildSubmissionBundle(loadFixtureInput());

  let online = false;
  let cardCreates = 0;
  let uploadCalls = 0;
  let commitAttempts = 0;
  let simulatedDropOnce = true;
  let simulatedExpiredOnce = true;
  const committedByKey = new Map();

  const mockApi = {
    setCsrfToken() {},
    async createCard(wsId, title, idemKey) {
      cardCreates++;
      return { card: { id: 'card-1', workspaceId: wsId, title } };
    },
    async createUpload(wsId, kind, sha256, size) {
      uploadCalls++;
      return { upload: { id: `up-${kind}-${uploadCalls}`, status: 'pending', sha256, size } };
    },
    async putUploadContent() {
      return { upload: { status: 'validated' } };
    },
    async createRevision(wsId, cardId, payload, idemKey) {
      commitAttempts++;
      if (simulatedExpiredOnce) {
        simulatedExpiredOnce = false;
        throw new CollabApiError(410, 'UPLOAD_EXPIRED', 'Upload expired');
      }
      if (!committedByKey.has(idemKey)) {
        committedByKey.set(idemKey, { id: 'rev-1', cardId, workspaceId: wsId });
      }
      if (simulatedDropOnce) {
        simulatedDropOnce = false;
        throw new Error('simulated network drop after server commit');
      }
      return { revision: committedByKey.get(idemKey) };
    },
  };

  // Phase 1: Queue while offline
  const store1 = new CollabStore(driver);
  const engine1 = new CollabSyncEngine(store1, mockApi, { isOnline: () => online });
  engine1.setSession(session);
  await store1.putBinding('inst-1', 'user-a', {
    bindingId: 'bind-1',
    localCardId: 'local-1',
    workspaceId: 'ws-1',
    cardId: null,
    baseRevisionId: null,
    currentHeadRevisionId: null,
  });
  await engine1.queueRevisionSubmission({
    workspaceId: 'ws-1',
    cardId: null,
    localCardId: 'local-1',
    bindingId: 'bind-1',
    baseRevisionId: null,
    bundle,
  });
  assert.equal((await store1.listOutbox('inst-1', 'user-a')).length, 1);

  // Single in-flight submission per card enforced
  await assert.rejects(
    () => engine1.queueRevisionSubmission({
      workspaceId: 'ws-1',
      cardId: null,
      localCardId: 'local-1',
      bindingId: 'bind-1',
      baseRevisionId: null,
      bundle,
    }),
    (err) => err.code === 'CARD_SUBMISSION_IN_FLIGHT'
  );

  // Phase 2: Cold restart (new store & engine instance), come online, first flush hits UPLOAD_EXPIRED -> renews -> commits -> drops response
  online = true;
  const store2 = new CollabStore(driver);
  const engine2 = new CollabSyncEngine(store2, mockApi, { isOnline: () => online });
  engine2.setSession(session);
  await engine2.flushOutbox();
  const stillQueued = await store2.listOutbox('inst-1', 'user-a');
  assert.equal(stillQueued.length, 1);
  assert.equal(stillQueued[0].status, 'queued');

  // Force retry window ready and flush again -> reuses same Idempotency-Key and completes with exact 1 server revision
  stillQueued[0].nextRetryAt = 0;
  await store2.updateOutbox(stillQueued[0]);
  const res = await engine2.flushOutbox();
  assert.equal(res.processed, 1);
  assert.equal((await store2.listOutbox('inst-1', 'user-a')).length, 0);
  assert.equal(committedByKey.size, 1);
  const updatedBinding = await store2.getBinding('inst-1', 'user-a', 'bind-1');
  assert.equal(updatedBinding.baseRevisionId, 'rev-1');
  assert.equal(updatedBinding.currentHeadRevisionId, 'rev-1');
});

test('conflict recovery preserves snapshot across restart, supports export backup and new-card resolution', async () => {
  const driver = new MemoryCollabDriver();
  const store = new CollabStore(driver);
  const session = { authenticated: true, instanceId: 'inst-1', csrfToken: 'csrf-1', user: { id: 'user-b' } };
  const bundle = await buildSubmissionBundle(loadFixtureInput());

  let nextCardCalls = 0;
  const mockApi = {
    setCsrfToken() {},
    async createCard(wsId, title) {
      nextCardCalls++;
      return { card: { id: 'card-new-' + nextCardCalls, workspaceId: wsId, title } };
    },
    async createUpload(wsId, kind, sha256, size) {
      return { upload: { id: 'up-' + kind, status: 'validated', sha256, size } };
    },
    async putUploadContent() { return { upload: { status: 'validated' } }; },
    async createRevision(wsId, cardId, payload) {
      if (cardId === 'card-existing') {
        throw new CollabApiError(409, 'HEAD_CONFLICT', 'Stale head', { currentHeadRevisionId: 'rev-remote-2' });
      }
      return { revision: { id: 'rev-new-1', cardId, workspaceId: wsId } };
    },
  };

  const engine = new CollabSyncEngine(store, mockApi, { isOnline: () => true });
  engine.setSession(session);
  await engine.queueRevisionSubmission({
    workspaceId: 'ws-1',
    cardId: 'card-existing',
    localCardId: 'local-2',
    baseRevisionId: 'rev-1',
    bundle,
  });
  await engine.flushOutbox();

  const conflicts = await store.listConflicts('inst-1', 'user-b');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].currentHeadRevisionId, 'rev-remote-2');

  // Local backup export contains full lossless source + PNG + mcmeta
  const backup = await engine.exportSnapshotBackup(conflicts[0].opId);
  assert.equal(backup.format, 'clastar-collab-backup-v1');
  assert.equal(backup.source.texSize.frames, 16);
  assert.ok(backup.pngDataUrl.startsWith('data:image/png;base64,'));
  assert.equal(backup.mcmeta.animation.frametime, 2);

  // Resolve conflict by saving as new card
  await engine.resolveConflictAsNewCard(conflicts[0], '海蓝奇点-个人分支');
  await engine.flushOutbox();
  assert.equal((await store.listConflicts('inst-1', 'user-b')).length, 0);
  assert.equal(nextCardCalls, 1);
});

test('sync keeps baseRevisionId separate from currentHeadRevisionId, handles CURSOR_EXPIRED, logout cleanup, and lease lock', async () => {
  const driver = new MemoryCollabDriver();
  const store = new CollabStore(driver);
  const session = { authenticated: true, instanceId: 'inst-1', csrfToken: 'csrf-1', user: { id: 'user-c' } };
  await store.putBinding('inst-1', 'user-c', {
    bindingId: 'b-1',
    localCardId: 'lc-1',
    workspaceId: 'ws-1',
    cardId: 'card-1',
    baseRevisionId: 'rev-1',
    currentHeadRevisionId: 'rev-1',
  });

  let snapshotCalls = 0;
  let expiredOnce = true;
  const mockApi = {
    setCsrfToken() {},
    async getSnapshot(wsId) {
      snapshotCalls++;
      return {
        workspace: { id: wsId, name: 'Team' },
        cursor: snapshotCalls === 1 ? 2 : 10,
        members: [],
        cards: [{ id: 'card-1', workspaceId: wsId, title: 'T', headRevisionId: snapshotCalls === 1 ? 'rev-1' : 'rev-5' }],
      };
    },
    async getEvents() {
      if (expiredOnce) {
        expiredOnce = false;
        throw new CollabApiError(410, 'CURSOR_EXPIRED', 'Cursor expired');
      }
      return { events: [], nextCursor: 10, hasMore: false };
    },
  };

  const engine = new CollabSyncEngine(store, mockApi, { isOnline: () => true });
  engine.setSession(session);
  await engine.syncWorkspace('ws-1');
  // Second sync hits CURSOR_EXPIRED and recovers via fresh snapshot
  const proj = await engine.syncWorkspace('ws-1');
  assert.equal(proj.cursor, 10);

  // Binding baseRevisionId MUST remain 'rev-1' while currentHeadRevisionId advances to 'rev-5'
  const b = await store.getBinding('inst-1', 'user-c', 'b-1');
  assert.equal(b.baseRevisionId, 'rev-1');
  assert.equal(b.currentHeadRevisionId, 'rev-5');

  // Lease contention skips concurrent sync
  let innerEntered = 0;
  await store.withSyncLock('inst-1', 'user-c', async () => {
    innerEntered++;
    const nested = await store.withSyncLock('inst-1', 'user-c', async () => {
      innerEntered++;
    });
    assert.equal(nested.skipped, true);
  });
  assert.equal(innerEntered, 1);

  // Logout clears remote workspace projection cache while keeping local binding/outbox
  await engine.handleLogout();
  assert.equal(await store.getWorkspaceProjection('inst-1', 'user-c', 'ws-1'), null);
  assert.notEqual(await store.getBinding('inst-1', 'user-c', 'b-1'), null);
});

test('local QR encoder produces valid ISO finder/timing/dark modules and P2P signal codes roundtrip', () => {
  const url = 'http://192.168.1.105:28780/#collab-join?code=K7M3P9';
  const qr = encodeQRMatrix(url);
  assert.equal(qr.size, qr.version * 4 + 17);
  // Top-left finder corners and center 3x3
  assert.equal(qr.matrix[0][0], 1);
  assert.equal(qr.matrix[3][3], 1);
  assert.equal(qr.matrix[1][1], 0);
  // Dark module at (4*version + 9, 8)
  assert.equal(qr.matrix[qr.size - 8][8], 1);
  // Timing pattern alternates
  assert.equal(qr.matrix[6][8], 1);
  assert.equal(qr.matrix[6][9], 0);

  const code = encodeSignal('CS1-', { n: '房主', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' });
  assert.ok(code.startsWith('CS1-'));
  const decoded = decodeSignal('CS1-', code);
  assert.equal(decoded.n, '房主');
  assert.ok(decoded.sdp.includes('v=0'));
  assert.throws(() => decodeSignal('CS2-', code));
});

test('PWCollab.openCollabTab opens tab even when S/WS/PWModWorkspace are top-level lexical bindings', () => {
  const uiCode = fs.readFileSync(path.join(ROOT, 'src', 'shell', 'collab-ui.js'), 'utf8');
  const activated = [];
  const created = [];
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    document: {
      getElementById: () => null,
      createElement: () => ({ className: '', dataset: {}, style: {}, innerHTML: '', querySelector: () => null, querySelectorAll: () => [] }),
    },
    location: { hash: '', origin: 'http://127.0.0.1:8766', pathname: '/' },
    addEventListener: () => {},
    toast: () => {},
    newTab(kind, title, payload) {
      const tab = { id: created.length + 1, kind, title, payload: payload || null };
      created.push(tab);
      vm.runInContext('S.tabs.push(__tab);', sandbox);
      return tab;
    },
    activateTab(id) { activated.push(id); },
    closeTab() {},
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  const sandbox = vm.createContext(ctx);
  vm.runInContext('const S = { tabs: [], active: null }; let WS = []; const PWModWorkspace = { importStagedAsset(){} };', sandbox);
  assert.equal(sandbox.S, undefined, 'lexical const S must not be a property on window');
  vm.runInContext(uiCode, sandbox, { filename: 'collab-ui.js' });

  // Wrap newTab so it pushes into lexical S.tabs cleanly
  vm.runInContext(`
    window.newTab = function(kind, title, payload){
      const tab = { id: S.tabs.length + 1, kind, title, payload: payload || null };
      S.tabs.push(tab);
      return tab;
    };
  `, sandbox);

  sandbox.PWCollab.openCollabTab();
  const count1 = vm.runInContext('S.tabs.filter(t => t.kind === "collab").length', sandbox);
  assert.equal(count1, 1);

  // Calling again activates existing collab tab instead of duplicating
  sandbox.PWCollab.openCollabTab();
  const count2 = vm.runInContext('S.tabs.filter(t => t.kind === "collab").length', sandbox);
  assert.equal(count2, 1);
  assert.deepEqual(activated, [1]);
});

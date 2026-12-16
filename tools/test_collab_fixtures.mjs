import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS = path.join(ROOT, 'contracts', 'collab');
const FIXTURES = path.join(CONTRACTS, 'fixtures');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function decodeCell(cell, pixels) {
  if (typeof cell?.raw === 'string') {
    const buf = Buffer.from(cell.raw, 'base64');
    assert.equal(buf.length, pixels * 4);
    return new Uint8ClampedArray(buf);
  }
  assert.ok(Array.isArray(cell?.pal) && cell.pal.length >= 1 && cell.pal.length <= 256);
  const idx = Buffer.from(cell.idx, 'base64');
  assert.equal(idx.length, pixels);
  const out = new Uint8ClampedArray(pixels * 4);
  const pal = cell.pal.map((hex) => parseInt(hex.slice(1), 16) >>> 0);
  for (let i = 0; i < pixels; i++) {
    const word = pal[idx[i]];
    assert.notEqual(word, undefined, `palette index out of range: ${idx[i]}`);
    out[i * 4] = (word >>> 24) & 255;
    out[i * 4 + 1] = (word >>> 16) & 255;
    out[i * 4 + 2] = (word >>> 8) & 255;
    out[i * 4 + 3] = word & 255;
  }
  return out;
}

function encodeCell(cell) {
  const palette = new Map();
  const indices = new Uint8Array(cell.length / 4);
  for (let i = 0; i < indices.length; i++) {
    const p = i * 4;
    const word = ((cell[p] << 24) | (cell[p + 1] << 16) | (cell[p + 2] << 8) | cell[p + 3]) >>> 0;
    if (!palette.has(word)) {
      if (palette.size === 256) return { raw: Buffer.from(cell).toString('base64') };
      palette.set(word, palette.size);
    }
    indices[i] = palette.get(word);
  }
  return {
    pal: [...palette.keys()].map((w) => '#' + w.toString(16).padStart(8, '0')),
    idx: Buffer.from(indices).toString('base64'),
  };
}

test('contract files exist and parse cleanly', () => {
  const openapi = fs.readFileSync(path.join(CONTRACTS, 'openapi.yaml'), 'utf8');
  assert.match(openapi, /^openapi:\s*3\.1\.0/m);
  for (const route of [
    '/instance:',
    '/session:',
    '/workspaces:',
    '/workspaces/{workspaceId}/snapshot:',
    '/workspaces/{workspaceId}/events:',
    '/workspaces/{workspaceId}/uploads:',
    '/workspaces/{workspaceId}/cards/{cardId}/revisions:',
    '/workspaces/{workspaceId}/cards/{cardId}/release:',
    '/card-shares/{shareId}:',
    '/agent/assets/{workspaceId}/{cardId}/{revisionId}:',
  ]) {
    assert.ok(openapi.includes(route), `missing OpenAPI route: ${route}`);
  }

  const manifestSchema = JSON.parse(fs.readFileSync(path.join(CONTRACTS, 'manifest.schema.json'), 'utf8'));
  assert.equal(manifestSchema.properties.schemaVersion.const, 1);

  const sourceSchema = JSON.parse(fs.readFileSync(path.join(CONTRACTS, 'texture-source.schema.json'), 'utf8'));
  assert.equal(sourceSchema.properties.format.const, 'pw-texture-source-v1');

  const matrix = JSON.parse(fs.readFileSync(path.join(CONTRACTS, 'events-permissions.json'), 'utf8'));
  for (const role of ['owner', 'reviewer', 'editor', 'viewer', 'card_guest', 'agent']) {
    assert.ok(matrix.roles[role], `missing role: ${role}`);
  }
  assert.ok(matrix.errorCodes.includes('HEAD_CONFLICT'));
  assert.ok(matrix.errorCodes.includes('RELEASE_WITHDRAWN'));
});

test('all three fixtures match manifest digests and roundtrip pw-texture-source-v1 losslessly', () => {
  const names = ['static_texture', 'animated_sea_singularity', 'conflict_variant'];
  for (const name of names) {
    const dir = path.join(FIXTURES, name);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const pngBuf = fs.readFileSync(path.join(dir, 'texture.png'));
    const srcBuf = fs.readFileSync(path.join(dir, 'source.pwtex.json'));
    const src = JSON.parse(srcBuf.toString('utf8'));

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.kind, 'minecraft.texture');
    assert.equal(manifest.artifacts.texture.sha256, sha256(pngBuf));
    assert.equal(manifest.artifacts.texture.size, pngBuf.length);
    assert.equal(manifest.artifacts.source.sha256, sha256(srcBuf));
    assert.equal(manifest.artifacts.source.size, srcBuf.length);

    // PNG signature check
    assert.deepEqual([...pngBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    if (manifest.artifacts.animationMeta) {
      const mcmetaBuf = fs.readFileSync(path.join(dir, 'texture.png.mcmeta'));
      assert.equal(manifest.artifacts.animationMeta.sha256, sha256(mcmetaBuf));
      assert.equal(manifest.artifacts.animationMeta.size, mcmetaBuf.length);
      const parsedMeta = JSON.parse(mcmetaBuf.toString('utf8'));
      assert.equal(parsedMeta.animation.frametime, 2);
      assert.equal(parsedMeta.animation.interpolate, true);
      assert.equal(parsedMeta.texture.clamp, true);
      assert.deepEqual(parsedMeta.animation.frames[3], { index: 3, time: 4 });
    }

    // Roundtrip every layer & frame pixel-for-pixel including semi-transparent alpha
    const { w, h, frames } = src.texSize;
    assert.equal(src.animDoc.w, w);
    assert.equal(src.animDoc.h, h);
    assert.equal(src.animDoc.frames, frames);
    assert.ok(src.animDoc.layers.length >= 2, `${name} should have multi-layer source`);

    let sawTranslucent = false;
    for (const layer of src.animDoc.layers) {
      assert.equal(layer.cells.length, frames);
      for (const cell of layer.cells) {
        const pixels = decodeCell(cell, w * h);
        for (let i = 3; i < pixels.length; i += 4) {
          if (pixels[i] > 0 && pixels[i] < 255) sawTranslucent = true;
        }
        const reencoded = encodeCell(pixels);
        const redecoded = decodeCell(reencoded, w * h);
        assert.deepEqual(redecoded, pixels, `lossless roundtrip failed on ${name}/${layer.name}`);
      }
    }
    assert.ok(sawTranslucent, `${name} must retain translucent alpha pixels`);
  }
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('./plugin.html', import.meta.url), 'utf8');
const script = html.split('<script>').at(-1).split('</script>')[0];
const hooks = {};
const functions = ['stateParts', 'matchesState', 'compileParts', 'elementFacePoints', 'faceUVs', 'animationInfo', 'animationFrame', 'customBlock', 'defaultFaceUV'];
const element = { addEventListener() {}, classList: { toggle() {} } };
runInNewContext(script.replace(/\}\)\(\);\s*$/, `Object.assign(hooks, {${functions.join(',')}});\n})();`), {
  hooks,
  window: { addEventListener() {}, parent: { postMessage() {} } },
  document: { addEventListener() {}, querySelector() { return element; } },
});
const { stateParts, matchesState, compileParts, elementFacePoints, faceUVs, animationInfo, animationFrame, customBlock } = hooks;
const plain = value => JSON.parse(JSON.stringify(value));

const local = new URL('../../local/vanilla/', import.meta.url);
const indexFile = new URL('blockmodels-1.21.1.json', local);
const catalogFile = new URL('catalog.json', local);
const hasVanilla = existsSync(indexFile) && existsSync(catalogFile);

test('multipart boolean, grouped and negated conditions match a single state', () => {
  assert.equal(matchesState({ AND: [{ up: 'true' }, { OR: [{ type: 'a|b' }, { type: '!c' }] }] }, { up: 'true', type: 'b' }), true);
  assert.equal(matchesState({ type: '!a|b' }, { type: 'b' }), false);
  assert.equal(matchesState({ AND: {} }, { up: 'true' }), false);
});

test('Minecraft face rotation, mirrored UV and UV lock preserve the sampling rectangle', () => {
  assert.deepEqual(plain(faceUVs({ uv: [8, 2, 4, 9], rot: 90 })), [[8, 9], [8, 2], [4, 2], [4, 9]]);
  assert.deepEqual(plain(faceUVs({ uv: [0, 0, 16, 16] }, 'up', { y: 90, uvlock: true })), [[16, 0], [16, 16], [0, 16], [0, 0]]);
});

test('tiled animation uses declared rectangular frame size, order, duration and interpolation', () => {
  const animation = { width: 4, height: 3, frametime: 2, interpolate: true, frames: [3, { index: 1, time: 4 }, 0] };
  const info = animationInfo({ animation }, 8, 6);
  assert.deepEqual([info.w, info.h, info.columns, info.frames, info.duration], [4, 3, 2, 4, 8]);
  assert.deepEqual([0, 1, 2, 5, 6, 8].map(tick => animationFrame(info, tick).index), [3, 3, 1, 1, 0, 3]);
  assert.equal(animationFrame(info, 1).blend, 0.5);
  const widthOnly = animationInfo({ animation: { width: 4 } }, 12, 6);
  const heightOnly = animationInfo({ animation: { height: 3 } }, 8, 6);
  assert.deepEqual([widthOnly.w, widthOnly.h, widthOnly.frames], [4, 6, 3]);
  assert.deepEqual([heightOnly.w, heightOnly.h, heightOnly.frames], [8, 3, 2]);
});

test('real 1.21.1 block asset index compiles representative states', { skip: !hasVanilla && 'Generate local 1.21.1 catalog and model index first' }, () => {
  const index = JSON.parse(readFileSync(indexFile, 'utf8'));
  const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'));
  assert.equal(index.version, '1.21.1');
  assert.ok(Object.keys(index.states).length >= 1000);
  const textures = new Map(catalog.items.filter(it => it.category === 'block').map(it => [it.path.slice(7, -4).replace('/textures/', ':'), it.path]));
  const cache = new Map();
  let count = 0;
  for (const state of Object.values(index.states)) {
    if (compileParts(stateParts(state), index, textures, cache)) count++;
  }
  assert.ok(count >= 900, `${count} states resolved with available textures`);
  const parts = name => stateParts(index.states[`minecraft:${name}`]);
  const compile = list => compileParts(list, index, textures, cache);

  const doorParts = parts('copper_door');
  assert.equal(doorParts.length, 2);
  assert.equal(doorParts[0].model.y ?? 0, doorParts[1].model.y ?? 0);
  assert.match(doorParts[0].model.model, /bottom_left$/);
  assert.match(doorParts[1].model.model, /top_left$/);
  const door = compile(doorParts);
  const heights = door.els.flatMap(el => elementFacePoints(el, 'south').map(point => point[1]));
  assert.equal(Math.min(...heights), 0);
  assert.equal(Math.max(...heights), 32);
  assert.equal(Object.keys(door.map).length, 2);
  const slots = new Map(Object.keys(door.map).map(slot => [slot, slot.split('/').at(-1)]));
  const importedDoor = customBlock({ name: 'copper_door', modelData: door }, slots);
  assert.deepEqual(plain(importedDoor.elements.map(el => [el.from[1], el.to[1]])), [[0, 16], [16, 32]]);
  assert.equal(Object.keys(importedDoor.textures).length, 2);
  for (const el of importedDoor.elements) {
    for (const face of Object.values(el.faces)) assert.ok(Object.hasOwn(importedDoor.textures, face.texture.slice(1)));
  }

  const lichen = compile(parts('glow_lichen'));
  assert.equal(lichen.els.length, 1);
  assert.deepEqual(Object.keys(lichen.els[0].faces), ['north', 'south']);
  assert.equal(lichen.els[0].from[2], lichen.els[0].to[2]);
  assert.match(parts('pointed_dripstone')[0].model.model, /_up_tip$/);

  const unlit = index.states['minecraft:redstone_torch'].variants['lit=false'];
  const torch = compile([{ model: unlit, y: 0 }]);
  assert.equal(Object.keys(torch.map)[0], 'minecraft:block/redstone_torch_off');
  assert.ok(torch.els.some(el => Object.values(el.faces).some(face => face.uv[2] - face.uv[0] <= 2)));

  const fireParts = parts('soul_fire');
  assert.equal(fireParts.length, 5);
  assert.ok(compile(fireParts).els.length > 2);
  const meta = JSON.parse(readFileSync(new URL('textures/block/soul_fire_0.png.mcmeta', local), 'utf8'));
  const info = animationInfo(meta, 16, 512);
  assert.deepEqual([info.w, info.h, info.frames], [16, 16, 32]);
  assert.deepEqual([0, 15, 16, 31, 32].map(tick => animationFrame(info, tick).index), [16, 31, 0, 15, 16]);
});

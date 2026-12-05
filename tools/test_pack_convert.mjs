#!/usr/bin/env node
/**
 * PWPackConvert / PWArchive 重打包行为测试。
 * 用法：node --test tools/test_pack_convert.mjs
 *
 * 全部使用内存 ZIP；不读取、不写入真实 JAR。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enc = new TextEncoder();
const dec = new TextDecoder();

const sandbox = {
  Blob, Response, DecompressionStream, TextEncoder, TextDecoder,
  Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
  ArrayBuffer, DataView, atob, btoa, console, setTimeout, clearTimeout, URL
};
vm.createContext(sandbox);
const source = fs.readFileSync(path.join(ROOT, 'src/shell/archive.js'), 'utf8') + '\n' +
  fs.readFileSync(path.join(ROOT, 'src/shell/pack-convert.js'), 'utf8') + '\n' +
  'globalThis.__pw = { PWArchive, PWPackConvert };';
vm.runInContext(source, sandbox, {filename:'pw-pack-convert-test-bundle.js'});
const { PWArchive, PWPackConvert } = sandbox.__pw;

const PNG = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
  'base64'
));
const MCMETA = Uint8Array.from(Buffer.from('{"animation":{"frametime":2}}'));
function pngHeader(width, height){
  const out = new Uint8Array(24);
  out.set(PNG.subarray(0, 8), 0);
  out[11] = 13;
  out.set(enc.encode('IHDR'), 12);
  const view = new DataView(out.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for(let n = 0; n < 256; n++){
    let c = n;
    for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes){
  let c = 0xFFFFFFFF;
  for(let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function u16(v){ return Uint8Array.of(v & 255, (v >>> 8) & 255); }
function u32(v){ return Uint8Array.of(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); }
function concat(parts){
  let n = 0;
  for(const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for(const p of parts){ out.set(p, o); o += p.length; }
  return out;
}
function dosTime(d){
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31),
    date: (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31)
  };
}
function bytes(value){
  return typeof value === 'string' ? enc.encode(value) : Uint8Array.from(value);
}
/* 手写 ZIP，支持 Store/Deflate、data descriptor、CRC 覆盖和源时间戳 */
function makeZip(files){
  const locals = [];
  const centrals = [];
  let offset = 0;
  for(const f of files){
    const nameB = enc.encode(String(f.name));
    const raw = bytes(f.data);
    const method = f.method === 8 ? 8 : 0;
    const payload = f.payload
      ? Uint8Array.from(f.payload)
      : (method === 8 ? new Uint8Array(zlib.deflateRawSync(Buffer.from(raw))) : raw);
    const crc = f.crcOverride != null ? (f.crcOverride >>> 0) : crc32(raw);
    const descriptor = !!f.descriptor;
    const flags = 0x0800 | (descriptor ? 0x0008 : 0);
    const dt = f.date || {time:0, date:33};
    const localCrc = descriptor ? 0 : (f.localCrcOverride != null ? (f.localCrcOverride >>> 0) : crc);
    const localCsize = descriptor ? 0 : payload.length;
    const localUsize = descriptor ? 0 : raw.length;
    const localOff = offset;
    const local = concat([
      u32(0x04034b50), u16(20), u16(flags), u16(method), u16(dt.time), u16(dt.date),
      u32(localCrc), u32(localCsize), u32(localUsize), u16(nameB.length), u16(0),
      nameB, payload
    ]);
    const desc = descriptor
      ? concat([u32(0x08074b50), u32(crc), u32(payload.length), u32(raw.length)])
      : new Uint8Array(0);
    locals.push(local, desc);
    centrals.push(concat([
      u32(0x02014b50), u16(20), u16(20), u16(flags), u16(method), u16(dt.time), u16(dt.date),
      u32(crc), u32(payload.length), u32(raw.length), u16(nameB.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(localOff), nameB
    ]));
    offset += local.length + desc.length;
  }
  const cd = concat(centrals);
  return concat([
    ...locals, cd,
    u32(0x06054b50), u16(0), u16(0), u16(centrals.length), u16(centrals.length),
    u32(cd.length), u32(offset), u16(0)
  ]);
}
function ab(bytesValue){
  return bytesValue.buffer.slice(bytesValue.byteOffset, bytesValue.byteOffset + bytesValue.byteLength);
}
function namesOf(entries){
  return Array.from(entries, e => e.name);
}
function plainTextures(textures){
  return Array.from(textures, t => ({name:String(t.name), width:t.width, height:t.height}));
}
function sorted(list){
  return list.slice().sort();
}
async function dataOf(entries, name){
  const hit = entries.find(e => e.name === name);
  assert.ok(hit, '缺少条目 ' + name);
  return await hit.data();
}

test('textures：混合归档只保留各 namespace 的纹理 PNG + 对应 mcmeta', async () => {
  const zip = makeZip([
    {name:'assets/alpha/textures/block/stone.png', data:PNG, method:8},
    {name:'assets/alpha/textures/block/stone.png.mcmeta', data:MCMETA, method:8},
    {name:'assets/beta/textures/item/stick.png', data:PNG, method:0},
    {name:'assets/alpha/textures/block/notes.txt', data:'not a texture'},
    {name:'assets/alpha/textures/block/bad.png', data:'not a png'},
    {name:'assets/alpha/models/block/stone.json', data:'{}'},
    {name:'assets/alpha/blockstates/stone.json', data:'{}'},
    {name:'assets/alpha/lang/en_us.json', data:'{}'},
    {name:'assets/alpha/sounds/a.ogg', data:'ogg'},
    {name:'META-INF/MANIFEST.MF', data:'manifest'},
    {name:'pack.png', data:PNG},
    {name:'__MACOSX/assets/alpha/textures/block/stone.png', data:PNG},
    {name:'._stone.png', data:PNG},
    {name:'assets/alpha/textures/block/._stone.png', data:PNG},
    {name:'../evil.png', data:PNG},
    {name:'/abs.png', data:PNG},
    {name:'C:/drive.png', data:PNG},
    {name:'assets/alpha/textures/../evil2.png', data:PNG},
    {name:'assets/alpha/textures//empty.png', data:PNG},
    {name:'assets/alpha/textures/./dot.png', data:PNG}
  ]);
  const out = await PWPackConvert.convert('textures', ab(zip));
  assert.equal(out.blob.type, 'application/zip');
  const expected = sorted([
    'assets/alpha/textures/block/stone.png',
    'assets/alpha/textures/block/stone.png.mcmeta',
    'assets/beta/textures/item/stick.png'
  ]);
  assert.deepEqual(namesOf(out.entries), expected);
  assert.deepEqual(namesOf(await PWArchive.read(out.blob)), expected);
  assert.deepEqual(plainTextures(out.textures), [
    {name:'assets/alpha/textures/block/stone.png', width:1, height:1},
    {name:'assets/beta/textures/item/stick.png', width:1, height:1}
  ]);
  assert.deepEqual(plainTextures(await PWPackConvert.textureIndex(out.entries)), plainTextures(out.textures));
  for(const name of namesOf(out.entries)){
    assert.ok(!name.startsWith('assets/alpha/models/'), '不应保留 models：' + name);
    assert.ok(!name.startsWith('assets/alpha/blockstates/'), '不应保留 blockstates：' + name);
    assert.ok(!name.startsWith('META-INF/'), '不应保留 META-INF：' + name);
    assert.ok(!name.startsWith('__MACOSX/'), '不应保留 __MACOSX：' + name);
    assert.notEqual(name, 'pack.png');
    assert.ok(!name.includes('..'), '不应保留不安全路径：' + name);
  }
  assert.equal(out.entries.find(e => e.name.endsWith('stone.png')).method, 8);
  assert.equal(out.entries.find(e => e.name.endsWith('stick.png')).method, 0);
});

test('PNG + mcmeta 原始字节保留，Deflate/data descriptor 正常', async () => {
  const zip = makeZip([
    {name:'assets/ns/textures/block/a.png', data:PNG, method:8, descriptor:true},
    {name:'assets/ns/textures/block/a.png.mcmeta', data:MCMETA, method:8}
  ]);
  const srcEntries = await PWArchive.read(ab(zip));
  const out = await PWPackConvert.convert('textures', ab(zip));
  assert.deepEqual(await dataOf(out.entries, 'assets/ns/textures/block/a.png'), PNG);
  assert.deepEqual(await dataOf(out.entries, 'assets/ns/textures/block/a.png.mcmeta'), MCMETA);
  const pngEntry = out.entries.find(e => e.name.endsWith('.png'));
  assert.equal(pngEntry.method, 8);
  assert.equal(pngEntry.crc, crc32(PNG));
  assert.equal(pngEntry.compressedSize, srcEntries.find(e => e.name.endsWith('.png')).compressedSize);
  assert.deepEqual(plainTextures(out.textures), [
    {name:'assets/ns/textures/block/a.png', width:1, height:1}
  ]);
});

test('PNG 头限制最大边 32768 / 总像素 16Mi，长动画条带保留', async () => {
  const longStrip = makeZip([
    {name:'assets/ns/textures/block/long.png', data:pngHeader(16, 20000)},
    {name:'assets/ns/textures/block/long.png.mcmeta', data:MCMETA}
  ]);
  const out = await PWPackConvert.convert('textures', ab(longStrip));
  assert.deepEqual(plainTextures(out.textures), [
    {name:'assets/ns/textures/block/long.png', width:16, height:20000}
  ]);
  assert.deepEqual(namesOf(out.entries), sorted([
    'assets/ns/textures/block/long.png',
    'assets/ns/textures/block/long.png.mcmeta'
  ]));

  const tooWide = makeZip([{name:'assets/ns/textures/block/wide.png', data:pngHeader(32769, 1)}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(tooWide)), /没有找到可用的纹理/);

  const tooManyPixels = makeZip([{name:'assets/ns/textures/block/pixels.png', data:pngHeader(4096, 4097)}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(tooManyPixels)), /没有找到可用的纹理/);

  const maxPixels = makeZip([{name:'assets/ns/textures/block/max.png', data:pngHeader(32768, 512)}]);
  const maxOut = await PWPackConvert.convert('textures', ab(maxPixels));
  assert.deepEqual(plainTextures(maxOut.textures), [
    {name:'assets/ns/textures/block/max.png', width:32768, height:512}
  ]);
});

test('mcmeta 基路径精确配对，仅 .mcmeta 后缀大小写不敏感', async () => {
  const wrongCaseBase = makeZip([
    {name:'assets/ns/textures/block/A.png', data:PNG},
    {name:'assets/ns/textures/block/a.png.mcmeta', data:MCMETA}
  ]);
  const out1 = await PWPackConvert.convert('textures', ab(wrongCaseBase));
  assert.deepEqual(namesOf(out1.entries), ['assets/ns/textures/block/A.png']);

  const wrongCaseBase2 = makeZip([
    {name:'assets/ns/textures/block/a.png', data:PNG},
    {name:'assets/ns/textures/block/A.png.mcmeta', data:MCMETA}
  ]);
  const out2 = await PWPackConvert.convert('textures', ab(wrongCaseBase2));
  assert.deepEqual(namesOf(out2.entries), ['assets/ns/textures/block/a.png']);

  const suffixCase = makeZip([
    {name:'assets/ns/textures/block/a.png', data:PNG},
    {name:'assets/ns/textures/block/a.png.MCMETA', data:MCMETA}
  ]);
  const out3 = await PWPackConvert.convert('textures', ab(suffixCase));
  assert.deepEqual(namesOf(out3.entries), sorted([
    'assets/ns/textures/block/a.png',
    'assets/ns/textures/block/a.png.MCMETA'
  ]));
});

test('重复规范路径明确报错', async () => {
  const duplicatePng = makeZip([
    {name:'assets/ns/textures/block/dup.png', data:PNG},
    {name:'assets/ns/textures/block/dup.png', data:PNG}
  ]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(duplicatePng)), /重复路径/);

  const duplicateMeta = makeZip([
    {name:'assets/ns/textures/block/dup.png', data:PNG},
    {name:'assets/ns/textures/block/dup.png.mcmeta', data:MCMETA},
    {name:'assets/ns/textures/block/dup.png.mcmeta', data:MCMETA}
  ]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(duplicateMeta)), /重复路径/);
});

test('相同内容不同条目顺序/源时间戳 -> 输出字节相同', async () => {
  const files = [
    {name:'assets/ns/textures/block/a.png', data:PNG, method:8},
    {name:'assets/ns/textures/block/a.png.mcmeta', data:MCMETA, method:0},
    {name:'assets/ns/textures/item/b.png', data:PNG, method:0}
  ];
  const date1 = dosTime(new Date(2020, 0, 2, 3, 4, 6));
  const date2 = dosTime(new Date(2023, 10, 12, 13, 14, 16));
  const zip1 = makeZip(files.map(f => ({...f, date:date1})));
  const zip2 = makeZip(files.slice().reverse().map(f => ({...f, date:date2})));
  const out1 = await PWPackConvert.convert('textures', ab(zip1));
  const out2 = await PWPackConvert.convert('textures', ab(zip2));
  assert.deepEqual(new Uint8Array(await out1.blob.arrayBuffer()), new Uint8Array(await out2.blob.arrayBuffer()));
  assert.deepEqual(namesOf(out1.entries), namesOf(out2.entries));
});

test('blocks：保留各 namespace 的纹理、models / blockstates / lang JSON', async () => {
  const zip = makeZip([
    {name:'assets/alpha/textures/block/a.png', data:PNG},
    {name:'assets/alpha/textures/block/a.png.mcmeta', data:MCMETA},
    {name:'assets/alpha/textures/block/b.png', data:PNG},
    {name:'assets/alpha/textures/block/b.png.mcmeta', data:MCMETA},
    {name:'assets/alpha/models/block/a.json', data:'{"parent":"block/parent"}'},
    {name:'assets/alpha/models/block/parent.json', data:'{}'},
    {name:'assets/alpha/models/item/a.json', data:'{}'},
    {name:'assets/alpha/blockstates/a.json', data:'{}'},
    {name:'assets/alpha/lang/en_us.json', data:'{}'},
    {name:'assets/alpha/lang/zh_cn.json', data:'{}'},
    {name:'assets/alpha/sounds/a.ogg', data:'ogg'},
    {name:'assets/beta/textures/block/c.png', data:PNG},
    {name:'assets/beta/models/block/c.json', data:'{}'},
    {name:'assets/beta/blockstates/c.json', data:'{}'},
    {name:'assets/beta/lang/en_us.json', data:'{}'},
    {name:'loose.png', data:PNG},
    {name:'pack.png', data:PNG}
  ]);
  const out = await PWPackConvert.convert('blocks', ab(zip));
  const got = new Set(namesOf(out.entries));
  const expected = [
    'assets/alpha/textures/block/a.png',
    'assets/alpha/textures/block/a.png.mcmeta',
    'assets/alpha/textures/block/b.png',
    'assets/alpha/textures/block/b.png.mcmeta',
    'assets/alpha/models/block/a.json',
    'assets/alpha/models/block/parent.json',
    'assets/alpha/models/item/a.json',
    'assets/alpha/blockstates/a.json',
    'assets/alpha/lang/en_us.json',
    'assets/alpha/lang/zh_cn.json',
    'assets/beta/textures/block/c.png',
    'assets/beta/models/block/c.json',
    'assets/beta/blockstates/c.json',
    'assets/beta/lang/en_us.json'
  ];
  assert.deepEqual(namesOf(out.entries), sorted(expected));
  for(const name of expected) assert.ok(got.has(name), '缺少 ' + name);
  for(const forbidden of ['assets/alpha/sounds/a.ogg', 'loose.png', 'pack.png']){
    assert.ok(!got.has(forbidden), '不应保留 ' + forbidden);
  }
});

test('create：只保留 assets/create 的纹理/模型/blockstate/lang/items/obj+mtl', async () => {
  const zip = makeZip([
    {name:'assets/create/textures/block/gear.png', data:PNG},
    {name:'assets/create/textures/block/gear.png.mcmeta', data:MCMETA},
    {name:'assets/create/textures/item/gear_item.png', data:PNG},
    {name:'assets/create/textures/entity/entity.png', data:PNG},
    {name:'assets/create/models/block/gear.json', data:'{}'},
    {name:'assets/create/models/item/gear.json', data:'{}'},
    {name:'assets/create/models/partial/part.json', data:'{}'},
    {name:'assets/create/models/block/gear.obj', data:'v 0 0 0\n'},
    {name:'assets/create/models/block/gear.mtl', data:'newmtl gear\n'},
    {name:'assets/create/blockstates/gear.json', data:'{}'},
    {name:'assets/create/lang/en_us.json', data:'{}'},
    {name:'assets/create/lang/zh_cn.json', data:'{}'},
    {name:'assets/create/items/gear.json', data:'{}'},
    {name:'assets/create/particles/gear.json', data:'{}'},
    {name:'assets/create/sounds/gear.ogg', data:'ogg'},
    {name:'assets/create/ponder/gear.nbt', data:'nbt'},
    {name:'assets/create/shaders/core/x.json', data:'{}'},
    {name:'assets/other/textures/block/x.png', data:PNG}
  ]);
  const out = await PWPackConvert.convert('create', ab(zip));
  const expected = [
    'assets/create/textures/block/gear.png',
    'assets/create/textures/block/gear.png.mcmeta',
    'assets/create/textures/item/gear_item.png',
    'assets/create/textures/entity/entity.png',
    'assets/create/models/block/gear.json',
    'assets/create/models/item/gear.json',
    'assets/create/models/partial/part.json',
    'assets/create/models/block/gear.obj',
    'assets/create/models/block/gear.mtl',
    'assets/create/blockstates/gear.json',
    'assets/create/lang/en_us.json',
    'assets/create/lang/zh_cn.json',
    'assets/create/items/gear.json'
  ];
  assert.deepEqual(namesOf(out.entries), sorted(expected));
  assert.deepEqual(await dataOf(out.entries, 'assets/create/models/block/gear.obj'), enc.encode('v 0 0 0\n'));
  assert.deepEqual(await dataOf(out.entries, 'assets/create/models/block/gear.mtl'), enc.encode('newmtl gear\n'));
  for(const forbidden of [
    'assets/create/particles/gear.json',
    'assets/create/sounds/gear.ogg',
    'assets/create/ponder/gear.nbt',
    'assets/create/shaders/core/x.json',
    'assets/other/textures/block/x.png'
  ]){
    assert.ok(!out.entries.some(e => e.name === forbidden), '不应保留 ' + forbidden);
  }
});

test('普通 ZIP fallback：无 assets 纹理时保留非 assets PNG+mcmeta，忽略封面/MACOSX', async () => {
  const zip = makeZip([
    {name:'assets/alpha/textures/block/bad.png', data:'not a png'},
    {name:'assets/alpha/models/foo.json', data:'{}'},
    {name:'texture.png', data:PNG},
    {name:'texture.png.mcmeta', data:MCMETA},
    {name:'素材/中文.png', data:PNG},
    {name:'素材/中文.png.mcmeta', data:MCMETA},
    {name:'pack.png', data:PNG},
    {name:'__MACOSX/foo.png', data:PNG},
    {name:'__MACOSX/foo.png.mcmeta', data:MCMETA},
    {name:'._texture.png', data:PNG},
    {name:'素材/._中文.png', data:PNG}
  ]);
  const out = await PWPackConvert.convert('textures', ab(zip));
  assert.deepEqual(namesOf(out.entries), sorted([
    'texture.png',
    'texture.png.mcmeta',
    '素材/中文.png',
    '素材/中文.png.mcmeta'
  ]));
  assert.deepEqual(await dataOf(out.entries, '素材/中文.png'), PNG);
  assert.deepEqual(plainTextures(out.textures), [
    {name:'texture.png', width:1, height:1},
    {name:'素材/中文.png', width:1, height:1}
  ]);
});

test('无匹配、非法输入、路径不安全与限额错误', async () => {
  const noPng = makeZip([{name:'readme.txt', data:'x'}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(noPng)), /没有找到可用的纹理/);
  await assert.rejects(() => PWPackConvert.convert('blocks', ab(noPng)), /没有找到可用的纹理/);
  await assert.rejects(() => PWPackConvert.convert('create', ab(noPng)), /没有找到可用的纹理/);
  await assert.rejects(() => PWPackConvert.convert('nope', ab(noPng)), /不支持的转换类型/);
  await assert.rejects(() => PWPackConvert.convert('textures', 'not a file'), /输入必须是/);
  await assert.rejects(() => PWPackConvert.convert('textures', new Uint8Array([1, 2, 3])), /不是有效的 ZIP/);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(noPng), {maxInputBytes:1}), /输入文件过大/);

  const onePng = makeZip([{name:'assets/ns/textures/block/a.png', data:PNG}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(onePng), {maxEntries:0}), /文件数超过限制/);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(onePng), {maxEntrySize:10}), /解压后超过大小限制/);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(onePng), {maxTotalSize:10}), /总大小超过限制/);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(onePng), {maxCentralDirBytes:1}), /目录超过大小限制/);

  const twoPng = makeZip([
    {name:'assets/ns/textures/block/a.png', data:PNG},
    {name:'assets/ns/textures/block/b.png', data:PNG}
  ]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(twoPng), {maxSelectedEntries:1}), /输出文件数超过限制/);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(twoPng), {maxOutputBytes:10}), /输出 ZIP 超过大小限制/);

  const badLocalCrc = makeZip([{name:'assets/ns/textures/block/a.png', data:PNG, localCrcOverride:1}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(badLocalCrc)), /CRC 不一致/);

  const badCrc = makeZip([{name:'assets/ns/textures/block/a.png', data:PNG, crcOverride:1}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(badCrc), {verifyCRC:true}), /CRC 校验失败/);
  const badCrcEntries = await PWArchive.read(ab(badCrc));
  await assert.rejects(() => badCrcEntries[0].data(1000), /CRC 校验失败/);
  /* repack 内部用 skipCRC 避免与 data(limit) 重复算 CRC */
  assert.deepEqual(await badCrcEntries[0].data(1000, {skipCRC:true}), PNG);

  const badDescriptorCrc = makeZip([{name:'assets/ns/textures/block/a.png', data:PNG, method:8, descriptor:true, crcOverride:1}]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(badDescriptorCrc), {verifyCRC:true}), /CRC 校验失败/);

  const corruptDeflate = makeZip([{
    name:'assets/ns/textures/block/broken.png',
    data:PNG,
    method:8,
    payload:Uint8Array.of(0xFF, 0xFF, 0xFF)
  }]);
  await assert.rejects(() => PWPackConvert.convert('textures', ab(corruptDeflate)), /PNG 读取失败/);
});

test('repack：无 _meta 时回退有限解压 + Store 重组', async () => {
  const fake = {
    name:'loose/fallback.png',
    dir:false,
    size:PNG.length,
    compressedSize:PNG.length,
    crc:crc32(PNG),
    method:0,
    async data(limit){
      if(limit != null && PNG.length > limit) throw new Error('超过限制');
      return PNG;
    }
  };
  const blob = await PWArchive.repack(new ArrayBuffer(0), [fake], {maxEntrySize:1024});
  const entries = await PWArchive.read(blob);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'loose/fallback.png');
  assert.equal(entries[0].method, 0);
  assert.deepEqual(await entries[0].data(), PNG);
});

test('entry.peek 只读前 n 字节，entry.data(limit) 有上限', async () => {
  const zip = makeZip([{name:'assets/ns/textures/block/a.png', data:PNG, method:8}]);
  const entries = await PWArchive.read(ab(zip));
  const entry = entries[0];
  assert.deepEqual(new Uint8Array(await entry.peek(24)), PNG.subarray(0, 24));
  assert.deepEqual(await entry.data(), PNG);
  await assert.rejects(() => entry.data(1), /超过大小限制/);
});

test('index/export 返回小型纹理元数据，PNG 含宽高', async () => {
  assert.equal(PWPackConvert.LIMITS.maxOutputBytes, 128 * 1024 * 1024);
  const zip = makeZip([
    {name:'assets/ns/textures/block/a.png', data:PNG, method:8},
    {name:'assets/ns/textures/block/a.png.mcmeta', data:MCMETA}
  ]);
  const idx = await PWPackConvert.index('textures', ab(zip));
  assert.equal(idx.kind, 'textures');
  assert.deepEqual(namesOf(idx.entries), sorted([
    'assets/ns/textures/block/a.png',
    'assets/ns/textures/block/a.png.mcmeta'
  ]));
  const png = idx.entries.find(e => e.name.endsWith('.png'));
  assert.equal(png.width, 1);
  assert.equal(png.height, 1);
  assert.equal(png.method, 8);
  const meta = idx.entries.find(e => e.name.endsWith('.mcmeta'));
  assert.equal(meta.width, undefined);
  assert.deepEqual(plainTextures(idx.textures), [
    {name:'assets/ns/textures/block/a.png', width:1, height:1}
  ]);
  assert.equal(typeof PWPackConvert.export, 'function');
  const again = await PWPackConvert.export('textures', ab(zip));
  assert.equal(JSON.stringify(again), JSON.stringify(idx));
  const out = await PWPackConvert.convert('textures', ab(zip));
  assert.deepEqual(plainTextures(await PWPackConvert.textureIndex(out.entries)), plainTextures(out.textures));
});

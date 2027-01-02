#!/usr/bin/env node
/**
 * 仓库素材选择器：白模图集读取 / 检索 / 第三方与盔甲兼容行为测试（无 GUI、无网络）。
 * 直接载入当前 src/shell/importer.js 的真实 PWImport 收集与检索逻辑。
 * 用法：node tools/test_white_model_assets.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMPORTER = fs.readFileSync(path.join(ROOT, 'src/shell/importer.js'), 'utf8');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok - ' + name);
  } catch (err) {
    failures.push(name);
    console.error('not ok - ' + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function loadImporter(workspaces) {
  const sandbox = {
    console, WS: workspaces,
    window: { addEventListener() {} },
    document: { addEventListener() {} },
    setTimeout, clearTimeout,
    Image: class {}, FileReader: class {},
    URL: { createObjectURL() { return ''; }, revokeObjectURL() {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(IMPORTER + '\n;globalThis.__PWImport = PWImport;', sandbox, { filename: 'importer.js' });
  return { importer: sandbox.__PWImport, sandbox };
}

const ATLAS_ACTIVE = 'data:image/png;base64,ATLAS_ACTIVE';
const ATLAS_CUSTOM = 'data:image/png;base64,ATLAS_CUSTOM';
const ATLAS_CUSTOM_ONLY = 'data:image/png;base64,ATLAS_CUSTOM_ONLY';
const WHITE_CUSTOM_ATLAS = 'data:image/png;base64,WHITE_CUSTOM_ATLAS';
const PLUGIN_ATLAS = 'data:image/png;base64,PLUGIN_ATLAS';
const THUMB = 'data:image/png;base64,THUMB_ONLY';

function makeWorkspaces() {
  const customModel = { parts: [{ boxes: [{ from: [0, 0, 0], to: [8, 8, 8] }] }] };
  return [{
    id: 'ws1', name: '白模工作区',
    cats: [{
      id: 'cat1', name: '实体', open: true,
      cards: [
        {
          id: 'wm-active', name: '小狐狸', type: 'item', thumb: THUMB,
          armor: {
            kind: 'custom_model', profile: 'imported',
            textures: { atlas: ATLAS_ACTIVE },
            custom: { name: '白模 · 小狐狸', w: 32, h: 32, model: customModel, textures: { atlas: ATLAS_ACTIVE } }
          }
        },
        {
          id: 'wm-humanoid', name: '切回人形保留白模', type: 'item', thumb: THUMB,
          armor: {
            kind: 'vanilla_armor', profile: 'humanoid',
            textures: { layer1: 'data:image/png;base64,L1', layer2: 'data:image/png;base64,L2' },
            custom: { name: '白模 · 保留模型', w: 64, h: 64, model: customModel, textures: { atlas: ATLAS_CUSTOM } }
          }
        },
        {
          id: 'wm-plugin', name: '第三方模板生物', type: 'item', thumb: THUMB,
          armor: {
            kind: 'entity_equipment', profile: 'demo:creature',
            textures: { body: 'data:image/png;base64,BODY', atlas: PLUGIN_ATLAS },
            custom: { name: '白模 · 保留模型', w: 64, h: 64, model: customModel, textures: { atlas: WHITE_CUSTOM_ATLAS } }
          }
        },
        {
          id: 'wm-active-only-custom', name: '只存自定义图集', type: 'item', thumb: THUMB,
          armor: {
            kind: 'custom_model', profile: 'imported',
            textures: {},
            custom: { name: '白模', w: 32, h: 32, model: customModel, textures: { atlas: ATLAS_CUSTOM_ONLY } }
          }
        },
        {
          id: 'wm-active-conflict', name: '当前有效图集优先', type: 'item', thumb: THUMB,
          armor: {
            kind: 'custom_model', profile: 'imported',
            textures: { atlas: ATLAS_ACTIVE },
            custom: { name: '白模', w: 32, h: 32, model: customModel, textures: { atlas: ATLAS_CUSTOM } }
          }
        },
        {
          id: 'wm-no-atlas', name: '只有缩略图的白模', type: 'item', thumb: THUMB,
          armor: {
            kind: 'custom_model', profile: 'imported',
            textures: {},
            custom: { name: '白模', w: 32, h: 32, model: customModel, textures: {} }
          }
        },
        {
          id: 'armor-plain', name: '原版人形盔甲', type: 'item', thumb: THUMB,
          armor: {
            kind: 'vanilla_armor', profile: 'humanoid',
            textures: { layer1: 'data:image/png;base64,A1', layer2: 'data:image/png;base64,A2' }
          }
        },
        {
          id: 'plugin-plain', name: '第三方模板无白模', type: 'item', thumb: THUMB,
          armor: {
            kind: 'entity_equipment', profile: 'demo:creature',
            textures: { body: 'data:image/png;base64,PBODY', atlas: PLUGIN_ATLAS }
          }
        }
      ]
    }]
  }];
}

await test('白模图集读取：当前 imported 用 armor.textures.atlas，切回人形用 custom.textures.atlas', () => {
  const { importer } = loadImporter(makeWorkspaces());
  const all = importer.collectAssets();
  const byCard = id => all.filter(a => a.card.id === id);

  // 激活白模：读取当前有效图集
  const fox = byCard('wm-active');
  assert.equal(fox.length, 1);
  assert.equal(fox[0].url, ATLAS_ACTIVE);
  assert.equal(fox[0].kind, 'armor');
  assert.equal(fox[0].slot, 'atlas');
  assert.equal(fox[0].label, '白模图集');
  assert.equal(fox[0].name, '小狐狸 · 白模图集');
  assert.notEqual(fox[0].url, THUMB, '不得拿缩略图替代图集');

  // 切回人形但保留 custom：原 layer1/layer2 仍在，同时带出 custom 图集
  const human = byCard('wm-humanoid');
  assert.equal(JSON.stringify(human.map(a => a.slot).sort()), JSON.stringify(['atlas', 'layer1', 'layer2']));
  assert.equal(human.find(a => a.slot === 'layer1').url, 'data:image/png;base64,L1');
  assert.equal(human.find(a => a.slot === 'layer2').url, 'data:image/png;base64,L2');
  const hAtlas = human.find(a => a.slot === 'atlas');
  assert.equal(hAtlas.url, ATLAS_CUSTOM);
  assert.equal(hAtlas.label, '白模图集');
  assert.equal(hAtlas.name, '切回人形保留白模 · 白模图集');
  assert.notEqual(hAtlas.url, THUMB);

  // 第三方模板 + 保留白模：白模图集取 custom，不把第三方模板的 atlas 错标成白模
  const plugin = byCard('wm-plugin');
  const pluginAtlas = plugin.filter(a => a.slot === 'atlas');
  assert.equal(pluginAtlas.length, 1);
  assert.equal(pluginAtlas[0].url, WHITE_CUSTOM_ATLAS);
  assert.equal(pluginAtlas[0].label, '白模图集');
  assert.equal(pluginAtlas[0].name, '第三方模板生物 · 白模图集');
  assert.ok(plugin.some(a => a.slot === 'body' && a.url === 'data:image/png;base64,BODY'), '第三方模板原有 body 部件不应回归丢失');
  assert.equal(all.some(a => a.url === PLUGIN_ATLAS && a.card.id === 'wm-plugin' && a.slot === 'atlas'), false,
    '第三方模板自己的 atlas 不得被误标成白模图集');
  assert.equal(importer.armorAtlasUrl(plugin.find(a => a.card.id === 'wm-plugin').card), WHITE_CUSTOM_ATLAS);

  // 激活白模仅 custom 有图集：回退 custom
  const onlyCustom = byCard('wm-active-only-custom');
  assert.equal(onlyCustom.length, 1);
  assert.equal(onlyCustom[0].url, ATLAS_CUSTOM_ONLY);

  // 激活白模两者都有：当前有效 armor.textures.atlas 优先
  const conflict = byCard('wm-active-conflict');
  assert.equal(conflict.length, 1);
  assert.equal(conflict[0].url, ATLAS_ACTIVE);

  // 只有缩略图 / 无图集：不产生白模图集条目，不使用缩略图
  assert.equal(byCard('wm-no-atlas').length, 0);
  assert.equal(all.some(a => a.url === THUMB && a.slot === 'atlas'), false);
});

await test('不回归原盔甲层与第三方部件，纯第三方模板 atlas 不误标白模', () => {
  const { importer } = loadImporter(makeWorkspaces());
  const all = importer.collectAssets();
  const plain = all.filter(a => a.card.id === 'armor-plain');
  assert.equal(JSON.stringify(plain.map(a => a.slot).sort()), JSON.stringify(['layer1', 'layer2']));
  assert.ok(plain.every(a => a.label !== '白模图集'));
  assert.equal(importer.armorAtlasUrl(all.find(a => a.card.id === 'armor-plain').card), null);

  const plugin = all.filter(a => a.card.id === 'plugin-plain');
  assert.equal(JSON.stringify(plugin.map(a => a.slot)), JSON.stringify(['body']));
  assert.equal(plugin[0].url, 'data:image/png;base64,PBODY');
  assert.equal(plugin.some(a => a.slot === 'atlas'), false);
  assert.equal(importer.armorAtlasUrl(plugin[0].card), null, '纯第三方模板 atlas 不应被当作白模图集');
});

await test('白模图集以卡名＋图集检索（含多关键词）且区分类型标签', () => {
  const { importer } = loadImporter(makeWorkspaces());
  const all = importer.collectAssets();
  const foxAtlas = all.find(a => a.card.id === 'wm-active' && a.slot === 'atlas');
  const humanAtlas = all.find(a => a.card.id === 'wm-humanoid' && a.slot === 'atlas');

  assert.equal(importer.assetMatchesQuery(foxAtlas, ''), true);
  assert.equal(importer.assetMatchesQuery(foxAtlas, '小狐狸'), true);
  assert.equal(importer.assetMatchesQuery(foxAtlas, '图集'), true);
  assert.equal(importer.assetMatchesQuery(foxAtlas, '小狐狸 图集'), true, '卡名 + 图集双关键词应可检索');
  assert.equal(importer.assetMatchesQuery(foxAtlas, '白模图集'), true);
  assert.equal(importer.assetMatchesQuery(foxAtlas, 'atlas'), true);
  assert.equal(importer.assetMatchesQuery(humanAtlas, '切回人形 白模图集'), true);
  assert.equal(importer.assetMatchesQuery(foxAtlas, '不存在的关键词'), false);

  assert.equal(importer.assetKindLabel(foxAtlas), '白模图集');
  assert.equal(importer.assetKindLabel(all.find(a => a.card.id === 'armor-plain' && a.slot === 'layer1')), '盔甲层');
  assert.equal(importer.assetKindLabel({ kind: 'block' }), '方块材质');
  assert.equal(importer.assetKindLabel(null), '纹理');
});

if (failures.length) {
  console.error('\nWHITE MODEL ASSETS FAIL (' + failures.length + ' failed, ' + passed + ' passed)');
  process.exit(1);
}
console.log('\nWHITE MODEL ASSETS PASS (' + passed + ' tests)');

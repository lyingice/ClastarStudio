#!/usr/bin/env node
/**
 * 1.2.0 批次三回归测试：
 * - 素材库分支注册表 API（PWAssets.registerBranch / unregisterBranch / branches / openBranch）
 * - 原生「方块卡片」分支转正与 PWBlockAssets.createBlockCardPayload
 * - 旧 block-library 插件下架、去重与 openTool 自动重定向
 * - 第三方扩展通过 manifest.assetBranches 注册/注销实体等扩展分支
 *
 * 用法：node tools/test_asset_branches.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsSrc = fs.readFileSync(path.join(ROOT, 'src/shell/assets.js'), 'utf8');
const blocksSrc = fs.readFileSync(path.join(ROOT, 'src/shell/assets-blocks.js'), 'utf8');
const pluginsSrc = fs.readFileSync(path.join(ROOT, 'src/shell/plugins.js'), 'utf8');
const extSrc = fs.readFileSync(path.join(ROOT, 'src/shell/extensions.js'), 'utf8');
const catalogJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/catalog.json'), 'utf8'));
const blockHtml = fs.readFileSync(path.join(ROOT, 'plugins/block-library/plugin.html'), 'utf8');

let pass = 0;
function check(name, fn) {
  fn();
  pass++;
  console.log('✔ ' + name);
}

function makeSandbox() {
  const ls = Object.create(null);
  const events = [];
  const toasts = [];
  const tabs = [];
  let activeId = null;
  const ctx = {
    console,
    Map, Set, WeakMap, Array, Object, Error, Date, Math, JSON, RegExp, Number, String, Boolean,
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
    HTMLElement: class HTMLElement {},
    customElements: { define() {} },
    localStorage: {
      getItem(k) { return Object.prototype.hasOwnProperty.call(ls, k) ? ls[k] : null; },
      setItem(k, v) { ls[k] = String(v); },
      removeItem(k) { delete ls[k]; }
    },
    document: {
      dispatchEvent(ev) { events.push(ev); },
      addEventListener() {},
      querySelectorAll() { return []; },
      getElementById() { return null; }
    },
    window: { addEventListener() {} },
    WS: [],
    S: { tabs, theme: 'grass' },
    uidWs: () => 'w1',
    activeTab: () => tabs.find(t => t.id === activeId) || null,
    activateTab: id => { activeId = id; },
    newTab: (kind, title, payload) => {
      const t = { id: tabs.length + 1, kind, title, payload };
      tabs.push(t);
      activeId = t.id;
      return t;
    },
    toast: msg => toasts.push(msg),
    esc: s => String(s == null ? '' : s),
    iconSVG: () => '<svg></svg>',
    fetch: () => Promise.resolve({ ok: false }),
    location: { href: 'http://127.0.0.1/' }
  };
  ctx.window.parent = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(assetsSrc + '\nthis.PWAssets = PWAssets;', ctx, { filename: 'src/shell/assets.js' });
  vm.runInContext(blocksSrc + '\nthis.PWBlockAssets = PWBlockAssets;', ctx, { filename: 'src/shell/assets-blocks.js' });
  return { ctx, ls, events, toasts, tabs };
}

check('默认内置平面纹理与方块卡片两个分支按顺序注册', () => {
  const { ctx } = makeSandbox();
  const list = ctx.PWAssets.branches();
  assert.deepEqual(Array.from(list, b => b.id), ['textures', 'blocks']);
  assert.deepEqual(Array.from(list, b => b.name), ['平面纹理', '方块卡片']);
  assert.equal(ctx.PWAssets.activeBranch(), 'textures');
});

check('预留扩展 API：支持动态注册/切换/注销实体等新分支，并保护内置纹理分支', () => {
  const { ctx, events } = makeSandbox();
  assert.throws(() => ctx.PWAssets.registerBranch({ id: 'bad id!', name: '无效', mount() {} }));
  assert.throws(() => ctx.PWAssets.registerBranch({ id: 'entities', name: '实体卡片' }));

  ctx.PWAssets.registerBranch({
    id: 'entities',
    name: '实体卡片',
    icon: 'entity',
    subtitle: '原版 / 模组实体与生物贴图',
    order: 30,
    badge: '扩展',
    mount() { return {}; }
  });
  const ids = Array.from(ctx.PWAssets.branches(), b => b.id);
  assert.deepEqual(ids, ['textures', 'blocks', 'entities']);
  assert.ok(events.some(e => e.type === 'pw-assets-branches-change'));

  assert.equal(ctx.PWAssets.openBranch('entities'), true);
  assert.equal(ctx.PWAssets.activeBranch(), 'entities');

  assert.equal(ctx.PWAssets.unregisterBranch('textures'), false);
  assert.equal(ctx.PWAssets.unregisterBranch('entities'), true);
  assert.equal(ctx.PWAssets.activeBranch(), 'textures');
  assert.deepEqual(Array.from(ctx.PWAssets.branches(), b => b.id), ['textures', 'blocks']);
});

check('PWBlockAssets.createBlockCardPayload 自动推导方块模型并校验输入', () => {
  const { ctx } = makeSandbox();
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const cube = ctx.PWBlockAssets.createBlockCardPayload({ name: '石砖', textures: { all: png } });
  assert.equal(cube.type, 'block');
  assert.equal(cube.block.model, 'cube');
  assert.equal(cube.block.textures.all, png);

  const tbSide = ctx.PWBlockAssets.createBlockCardPayload({
    name: '草方块',
    textures: { top: png, side: png, bottom: png }
  });
  assert.equal(tbSide.block.model, 'tb_side');

  const six = ctx.PWBlockAssets.createBlockCardPayload({
    name: '熔炉',
    textures: { north: png, south: png, east: png, west: png, top: png, bottom: png }
  });
  assert.equal(six.block.model, 'six');

  assert.throws(() => ctx.PWBlockAssets.createBlockCardPayload({ name: '空', textures: {} }));
});

check('旧 block-library 已从官方扩展目录移除，不产生重复工具且自动重定向至素材库方块分支', () => {
  assert.equal(catalogJson.plugins.some(p => p.id === 'block-library'), false);
  const { ctx, ls, toasts } = makeSandbox();
  // 模拟老用户已安装旧版 block-library 插件 + 新版实体扩展声明 assetBranches
  ls['pixelWorkshop_plugins_v1'] = JSON.stringify({
    v: 1,
    installed: {
      'block-library': {
        manifest: { id: 'block-library', name: 'MC 方块素材库', version: '0.2.5', tools: [{ id: 'block-library', name: '方块素材库' }] },
        html: '<html></html>',
        source: 'plugins/block-library/manifest.json',
        enabled: true
      },
      'entity-pack': {
        manifest: {
          id: 'entity-pack', name: '实体素材扩展', version: '1.0.0', permissions: ['library.read'],
          assetBranches: [{ id: 'entities', name: '实体卡片', icon: 'entity', description: '实体模型与纹理', order: 30 }]
        },
        html: '<html></html>',
        source: 'local',
        enabled: true
      }
    }
  });
  vm.runInContext(pluginsSrc + '\nthis.PWPlugins = PWPlugins;', ctx, { filename: 'src/shell/plugins.js' });
  ctx.PWPlugins.init();

  // 旧 block-library 不再出现在左侧插件工具列表中
  assert.equal(ctx.PWPlugins.tools().some(t => t.pluginId === 'block-library'), false);
  // 第三方插件声明的 assetBranches 自动注册为素材库分支
  assert.deepEqual(Array.from(ctx.PWAssets.branches(), b => b.id), ['textures', 'blocks', 'entities']);

  // 调用旧 openTool('block-library') 自动切到素材库方块卡片分支
  ctx.PWPlugins.openTool('block-library', 'block-library');
  assert.equal(ctx.PWAssets.activeBranch(), 'blocks');
  assert.ok(toasts.some(m => m.includes('方块卡片')));

  // 禁用实体插件后，其注册的分支自动注销
  ctx.PWPlugins.setEnabled('entity-pack', false);
  assert.deepEqual(Array.from(ctx.PWAssets.branches(), b => b.id), ['textures', 'blocks']);
});

check('侧栏下拉分支与内嵌方块模式标记存在', () => {
  assert.ok(extSrc.includes('renderAssetBranchTree') && extSrc.includes('data-asset-branch'));
  assert.ok(assetsSrc.includes('id="asBranchSelect"') && assetsSrc.includes('id="asBranchTabs"'));
  assert.ok(blockHtml.includes('embedded-assets') && blockHtml.includes('embeddedInAssets'));
});

console.log(`\nASSET BRANCHES PASS: ${pass} passed, 0 failed`);

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const read = file => readFileSync(new URL('../src/shell/' + file, import.meta.url), 'utf8');
const extensions = read('extensions.js');
const agent = read('agent.js');
const id = 'ai-assistant';
const extKey = 'pixelWorkshop_extensions_v1';
const configKey = 'pixelWorkshop_agent_v1';
const keyBlob = 'pixelWorkshop_agentKey_v1';

function launch(entries = {}){
  const storage = new Map(Object.entries(entries));
  const ctx = vm.createContext({
    window:{}, console, activeTab:() => null,
    document:{getElementById:() => null, querySelectorAll:() => [], addEventListener(){}},
    fetch:async () => ({ok:false}),
    localStorage:{getItem:key => storage.get(key) ?? null, setItem:(key,value) => storage.set(key,value)}
  });
  vm.runInContext(extensions + '\n' + agent + '\nPWExtensions.init(); window.PWAgent.init();', ctx);
  return { extensions:vm.runInContext('PWExtensions', ctx), storage };
}

test('未配置的新用户默认不显示内置助手，可以显式开启并保留开关', () => {
  const {extensions, storage} = launch();
  assert.equal(extensions.isEnabled(id), false);
  assert.equal(extensions.isEnabled('color-studio'), true);
  extensions.setEnabled(id, true);
  assert.equal(extensions.isEnabled(id), true);
  assert.equal(launch(Object.fromEntries(storage)).extensions.isEnabled(id), true);
});

test('已配置的用户保留入口，先前手动关闭的用户不被重新开启', () => {
  const config = JSON.stringify({provider:'ollama', model:'fixture'});
  assert.equal(launch({[configKey]:config}).extensions.isEnabled(id), true);
  assert.equal(launch({[keyBlob]:JSON.stringify({v:1, salt:'AA==', iv:'AA==', ct:'AA=='})}).extensions.isEnabled(id), true);
  const disabled = JSON.stringify({v:1, enabled:{[id]:false}});
  assert.equal(launch({[configKey]:config, [extKey]:disabled}).extensions.isEnabled(id), false);
});

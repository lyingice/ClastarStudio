import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const source = readFileSync(new URL('../src/shell/dsh-bridge.js', import.meta.url), 'utf8');
const script = source.replace(/    actionChannelState: getChannelState,/, `
    connectTexture, disconnectTexture,
    runActionJob, textureState:() => textureConnection,
    actionChannelState: getChannelState,`);
const key = 'a'.repeat(64);
const protocol = 'clastar.dsh.action/v1';
const hello = {ok:true, server:'clastar-dsh-queue', protocol, texturePairing:true, instanceId:'b'.repeat(32)};
const pending = jobs => ({...hello, paired:true, scope:'texture', jobs});
const response = (body, status = 200) => new Response(JSON.stringify(body), {status});

function harness(handler){
  const requests = [], notices = [], calls = [];
  const signal = new EventTarget();
  const document = Object.assign(signal, {readyState:'loading', getElementById(){ return null; }});
  const sandbox = {
    window:{}, document, Event, crypto:webcrypto, AbortController, setTimeout, clearTimeout,
    toast:msg => notices.push(msg),
    localStorage:{getItem(){ return null; },setItem(){ assert.fail('纹理配对不得持久化密钥'); }},
    PWMcpTexturePreview:{
      async context(){ calls.push('context'); return {sourceId:'snapshot-1', colors:['#aabbcc']}; },
      async preview(args){ calls.push(args); return {previewId:'candidate-1', count:1}; },
      revoke(){ calls.push('revoke'); }
    },
    async fetch(url, options){
      const req = {url:new URL(url), options, headers:new Headers(options?.headers)};
      requests.push(req);
      return handler(req);
    }
  };
  vm.runInNewContext(script, sandbox);
  return {bridge:sandbox.window.PWBridge, document, requests, notices, calls};
}
function untilEvent(document, check){
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { document.removeEventListener('pw-mcp-texture-channel-change', onChange); reject(new Error('等待配对状态超时')); }, 1000);
    const onChange = () => {
      if(!check()) return;
      clearTimeout(timeout);
      document.removeEventListener('pw-mcp-texture-channel-change', onChange);
      resolve();
    };
    document.addEventListener('pw-mcp-texture-channel-change', onChange);
  });
}

test('旧自动通道不处理纹理动作，也不会自动发送配对密钥', async () => {
  const {bridge, requests, calls} = harness(() => response({ok:true}));
  await assert.rejects(bridge.dispatchAction('get_texture_context', {}), {code:'E_UNKNOWN_OP'});
  await assert.rejects(bridge.dispatchAction('preview_texture_variants', {}), {code:'E_UNKNOWN_OP'});
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 0);
  assert.equal(JSON.parse(bridge.mcpConfigSnippet()).mcpServers['clastar-studio-assets'].env.CLASTAR_MCP_PAIRING_KEY, undefined);
});

test('显式配对才允许当前纹理和候选，且连接限定为用户输入的回环端口', async () => {
  let batches = 0;
  let receivedReply;
  const ready = new Promise(resolve => { receivedReply = resolve; });
  const variants = [{name:'海蓝', colors:{'#aabbcc':'#123456'}}];
  const {bridge, requests, calls} = harness(({url, options, headers}) => {
    assert.equal(url.origin, 'http://127.0.0.1:18991');
    assert.equal(url.searchParams.has('key'), false);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    if(url.pathname.endsWith('/hello')) return response({...hello, paired:headers.has('X-Clastar-MCP-Key')});
    assert.equal(headers.get('X-Clastar-MCP-Key'), key);
    assert.match(headers.get('X-Clastar-MCP-Client'), /^[a-f0-9]{32}$/);
    if(url.pathname.endsWith('/pending') && !batches++){
      assert.equal(url.searchParams.get('scope'), 'texture');
      return response(pending([
        {id:'wrong-scope', op:'render_block', args:{}},
        {id:'first', op:'get_texture_context', args:{}},
        {id:'second', op:'preview_texture_variants', args:{sourceId:'snapshot-1', variants}}
      ]));
    }
    if(url.pathname.endsWith('/reply')){
      const body = JSON.parse(options.body);
      assert.equal(body.instanceId, hello.instanceId);
      if(body.id === 'first') assert.deepEqual(body.result, {sourceId:'snapshot-1', colors:['#aabbcc']});
      else{
        assert.equal(body.id, 'second');
        assert.deepEqual(body.result, {previewId:'candidate-1', count:1});
        receivedReply();
      }
      return response({ok:true});
    }
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('断开')), {once:true}));
  });
  await bridge.connectTexture('18991', key);
  try{
    await ready;
    assert.equal(requests[0].headers.has('X-Clastar-MCP-Key'), false);
    assert.equal(requests[1].headers.get('X-Clastar-MCP-Key'), key);
    assert.deepEqual(calls, ['context', {sourceId:'snapshot-1', variants}]);
  }finally{ bridge.disconnectTexture(); }
  assert.equal(calls.at(-1), 'revoke');
  assert.equal(bridge.textureState(), null);
  const release = requests.find(req => req.url.searchParams.get('release') === '1');
  assert.equal(release?.headers.get('X-Clastar-MCP-Client'), requests[1].headers.get('X-Clastar-MCP-Client'));
});

test('无效端口、格式错误、旧服务和密钥被拒绝均不进入轮询', async () => {
  let paired = false;
  const {bridge, requests, calls} = harness(({headers}) => headers.has('X-Clastar-MCP-Key')
    ? response({}, 403) : response({...hello, texturePairing:paired}));
  await assert.rejects(bridge.connectTexture('localhost:8765', key), {code:'E_PORT'});
  await assert.rejects(bridge.connectTexture('8765', 'abcd'), {code:'E_KEY'});
  assert.equal(requests.length, 0);
  await bridge.connectTexture('8765', key);
  assert.equal(requests.length, 1, '旧服务不接收配对密钥');
  paired = true;
  await bridge.connectTexture('8765', key);
  assert.equal(requests.length, 3);
  assert.equal(bridge.textureState(), null);
  assert.ok(calls.every(call => call === 'revoke'));
});

test('服务实例更换时断开，不执行新实例任务或转发到其他端口', async () => {
  const {bridge, document, requests, calls} = harness(({url, headers}) => url.pathname.endsWith('/hello')
    ? response({...hello, paired:headers.has('X-Clastar-MCP-Key')})
    : response({...pending([{id:'stale', op:'get_texture_context'}]), instanceId:'c'.repeat(32)}));
  const disconnected = untilEvent(document, () => !bridge.textureState());
  await bridge.connectTexture('18991', key);
  await disconnected;
  assert.equal(requests.length, 3);
  assert.deepEqual(calls, ['revoke']);
});

test('单个任务超时不会断开已配对的窗口', async () => {
  let settled;
  const handled = new Promise(resolve => { settled = resolve; });
  let polled = false;
  const {bridge, calls} = harness(({url, headers, options}) => {
    if(url.pathname.endsWith('/hello')) return response({...hello, paired:headers.has('X-Clastar-MCP-Key')});
    if(url.pathname.endsWith('/reply')) return response({code:'E_JOB_EXPIRED'}, 409);
    if(!polled){
      polled = true;
      return response(pending([{id:'expired', op:'get_texture_context'}]));
    }
    settled();
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('断开')), {once:true}));
  });
  try{
    await bridge.connectTexture('8765', key);
    await handled;
    assert.equal(bridge.textureState()?.ready, true);
    assert.deepEqual(calls, ['context']);
  }finally{ bridge.disconnectTexture(); }
});

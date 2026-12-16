import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const css = read('styles/shell.css');
const html = read('index.html');
const core = read('src/shell/core.js');
const init = read('src/shell/init.js');

/* 1. 静态断言：CSS */
assert.match(css, /\.tabstrip\{[^}]*display:flex[^}]*min-width:0/, '.tabstrip 保持 flex 且 min-width:0');
assert.match(css, /\.tabs\{[^}]*flex:1 1 auto[^}]*min-width:0[^}]*max-width:none/, '.tabs 自适应宽度');
assert.match(css, /\.tabs\{[^}]*overflow-x:auto[^}]*overflow-y:hidden/, '.tabs 可横向滚动并隐藏纵向溢出');
assert.match(css, /\.tab\{[^}]*flex:0 0 auto[^}]*max-width:220px/, '.tab 不被压缩且限制最大宽度');
assert.match(css, /\.tab \.tab-name\{[^}]*min-width:0[^}]*overflow:hidden[^}]*text-overflow:ellipsis[^}]*white-space:nowrap/, '.tab-name 省略号');
assert.match(css, /\.tab \.ico,\.tab \.x\{flex:0 0 auto\}/, '图标和关闭按钮不被压缩');
assert.match(css, /\.tab-scroll\{display:none/, '.tab-scroll 默认隐藏');
assert.match(css, /\.tabstrip\.can-scroll \.tab-scroll\{display:grid\}/, '溢出时显示滚动按钮');
assert.match(css, /\.tab-scroll:disabled\{/, '边界禁用样式');
assert.match(css, /@media \(max-width: 900px\)\{[\s\S]*?\.strip-hint\{display:none\}/, '窄屏隐藏提示');

/* 2. 静态断言：HTML */
const leftIdx = html.indexOf('id="tabScrollLeft"');
const tabsIdx = html.indexOf('id="tabs"');
const rightIdx = html.indexOf('id="tabScrollRight"');
assert.ok(leftIdx > 0 && tabsIdx > 0 && rightIdx > 0, '存在左右滚动按钮和 #tabs');
assert.ok(leftIdx < tabsIdx && tabsIdx < rightIdx, '左右按钮位于 #tabs 两侧');
assert.match(html, /<button[^>]*class="tab-scroll"[^>]*id="tabScrollLeft"[^>]*title="向左滚动标签"[^>]*aria-label="向左滚动标签"[^>]*>‹<\/button>/);
assert.match(html, /<button[^>]*class="tab-scroll"[^>]*id="tabScrollRight"[^>]*title="向右滚动标签"[^>]*aria-label="向右滚动标签"[^>]*>›<\/button>/);
assert.match(html, /id="tabAdd"/);
assert.match(html, /id="stripHint"/);

/* 3. 静态断言：init.js 绑定 */
assert.match(init, /tabLeft\.onclick = \(\) => scrollTabs\(-1\)/);
assert.match(init, /tabRight\.onclick = \(\) => scrollTabs\(1\)/);
assert.match(init, /addEventListener\('scroll', \(\) => updateTabScroll\(false\)/);
assert.match(init, /addEventListener\('wheel', e => \{[\s\S]*?passive: false/);
assert.match(init, /window\.addEventListener\('resize'/);
assert.match(init, /new ResizeObserver/);
assert.match(init, /addEventListener\('click', e => \{[\s\S]*?\[data-close\][\s\S]*?\[data-tab\]/, '保留点击委托');

/* 4. 用最小 DOM mock 加载 core.js，验证 renderTabs / updateTabScroll / scrollTabs */
class FakeClassList {
  constructor(){ this.set = new Set(); }
  add(n){ this.set.add(n); }
  remove(n){ this.set.delete(n); }
  toggle(n, on){
    if(on === undefined) on = !this.set.has(n);
    if(on) this.set.add(n); else this.set.delete(n);
    return on;
  }
  contains(n){ return this.set.has(n); }
}
class FakeEl {
  constructor(){ this.classList = new FakeClassList(); this.innerHTML = ''; this.disabled = false;
    this.listeners = {}; this.scrollLeft = 0; this.clientWidth = 0; this.scrollWidth = 0; this.textContent = ''; }
  addEventListener(t, fn, opts){ (this.listeners[t] ||= []).push({ fn, opts }); }
  querySelector(){ return null; }
  closest(){ return null; }
}
const strip = new FakeEl();
const box = new FakeEl();
const leftBtn = new FakeEl();
const rightBtn = new FakeEl();
const tip = new FakeEl();

const state = { activeLeft: 1100, activeWidth: 220 };
box.clientWidth = 600;
box.scrollWidth = 1400;
box.closest = sel => sel === '.tabstrip' ? strip : null;
box.getBoundingClientRect = () => ({ left: 10, width: box.clientWidth, right: 10 + box.clientWidth });
box.querySelector = sel => sel === '.tab.on' && state.activeLeft != null ? {
  getBoundingClientRect: () => ({
    left: 10 + state.activeLeft - box.scrollLeft,
    width: state.activeWidth,
    right: 10 + state.activeLeft - box.scrollLeft + state.activeWidth
  })
} : null;
const scrollCalls = [];
box.scrollBy = arg => {
  scrollCalls.push(arg);
  const max = Math.max(0, box.scrollWidth - box.clientWidth);
  box.scrollLeft = Math.max(0, Math.min(max, box.scrollLeft + arg.left));
};

const map = new Map([
  ['#tip', tip], ['#tabs', box], ['#tabScrollLeft', leftBtn], ['#tabScrollRight', rightBtn]
]);
const rafQueue = [];
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  performance: { now: () => 0 },
  requestAnimationFrame: cb => { rafQueue.push(cb); return rafQueue.length; },
  document: {
    hidden: false,
    querySelector: sel => map.get(sel) || null,
    querySelectorAll: () => [],
    addEventListener(){},
    createElement(){ return new FakeEl(); }
  },
  window: {},
  navigator: {},
  customElements: { define(){} },
  IntersectionObserver: class { observe(){} unobserve(){} disconnect(){} },
  HTMLElement: class {}
};
sandbox.window = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(core, ctx, { filename: 'src/shell/core.js' });

function run(code){ return vm.runInContext(code, ctx); }
run(`S.tabs = [
  {id:1,kind:'home',title:'首页'},
  {id:2,kind:'tex',title:'很长的标签名称 1'},
  {id:3,kind:'tex',title:'很长的标签名称 2'},
  {id:4,kind:'tex',title:'很长的标签名称 3'},
  {id:5,kind:'tex',title:'很长的标签名称 4'},
  {id:6,kind:'tex',title:'很长的标签名称 5'},
  {id:7,kind:'tex',title:'很长的标签名称 6'},
  {id:8,kind:'tex',title:'很长的标签名称 7'}
]; S.active = 8;`);
box.innerHTML = '';
box.scrollLeft = 0;
run('renderTabs()');

/* 渲染完整 HTML，含激活标签及全部关闭按钮 */
assert.match(box.innerHTML, /class="tab on" data-tab="8"/);
for(let id = 1; id <= 8; id++) assert.match(box.innerHTML, new RegExp(`data-close="${id}"`));

/* 激活的末尾标签被滚入可视区，右侧留 8px */
assert.equal(strip.classList.contains('can-scroll'), true, '溢出时 tabstrip 加 can-scroll');
assert.equal(leftBtn.disabled, false, '未到左边界');
assert.equal(rightBtn.disabled, false, '末尾激活后可继续向右');
// active [1100,1320], viewport width 600, pad 8 => scrollLeft = 1320 - 600 + 8 = 728
assert.equal(box.scrollLeft, 728, '末尾 active 完整可见并留 8px');

/* 调度器 rAF 再次更新（即使 scrollLeft 被重置也能滚回 active） */
box.scrollLeft = 0;
run('scheduleTabScroll()');
assert.equal(rafQueue.length, 1, 'scheduleTabScroll 使用 requestAnimationFrame');
rafQueue.shift()();
assert.equal(box.scrollLeft, 728, 'rAF 回调再次滚入 active');

/* 边界禁用状态 */
box.scrollLeft = 0;
run('updateTabScroll(false)');
assert.equal(leftBtn.disabled, true, '最左端禁用左箭头');
assert.equal(rightBtn.disabled, false);
box.scrollLeft = 800;
run('updateTabScroll(false)');
assert.equal(leftBtn.disabled, false);
assert.equal(rightBtn.disabled, true, '最右端禁用右箭头');

/* 无溢出时隐藏箭头 */
state.activeLeft = 0;
state.activeWidth = 100;
box.scrollWidth = 500;
box.clientWidth = 600;
box.scrollLeft = 0;
strip.classList.add('can-scroll');
run('updateTabScroll(true)');
assert.equal(strip.classList.contains('can-scroll'), false, '无溢出时移除 can-scroll');
assert.equal(leftBtn.disabled, true);
assert.equal(rightBtn.disabled, true);

/* 按钮 scrollBy 步长 */
box.scrollWidth = 1400;
box.clientWidth = 400; // 0.6 => 240 > 120
box.scrollLeft = 300;
run('scrollTabs(-1)');
run('scrollTabs(1)');
assert.deepEqual(JSON.parse(JSON.stringify(scrollCalls)), [
  { left: -240, behavior: 'smooth' },
  { left: 240, behavior: 'smooth' }
]);
assert.equal(box.scrollLeft, 300);

/* 关闭后激活相邻标签：activateTab -> renderTabs 滚入新 active */
state.activeLeft = 0;
state.activeWidth = 180;
box.scrollWidth = 1400;
box.clientWidth = 400;
box.scrollLeft = 700;
run('S.active = 1; renderTabs();');
assert.equal(box.scrollLeft, 0, '切回第一个标签后滚回左端');
assert.equal(leftBtn.disabled, true);

console.log('TAB STRIP PASS');

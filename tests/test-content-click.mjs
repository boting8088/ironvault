// content.js 真实源码驱动测试：用 vm 在隔离沙箱加载 extension/content.js，
// 注入 mock document/chrome，真实触发 submit / click / keydown / pagehide 事件，断言捕获行为。
// 捕获语义（2026-09-11 起）：提交后先暂存，确认「登录成功信号」才发送 CAPTURE；
// 失败场景静默丢弃，不提示保存。三类成功信号：
//  - SPA 路由变化（pushState/replaceState/hashchange/popstate）→ 当场确认发送
//  - 登录视图消失（SPA 成功后重渲染掉表单，轮询 500ms×30）→ 当场确认发送
//  - 整页导航（pagehide）→ 无法当场判断成败（失败后刷新重试很常见），改发
//    CAPTURE_STASH 暂存给 background（加密按 tabId 持有），由目的页
//    pvNavConfirm 报告本页是否仍是登录页决定入队或丢弃。
// 覆盖：
//  1) 原生 submit → pagehide 暂存 CAPTURE_STASH
//  2) JS 页点击"登录"按钮（无 form 包裹）→ 登录视图消失后捕获
//  3) 点击非提交元素（普通链接/无关按钮）→ 不捕获
//  4) 重复提交合并为一次发送
//  5) 无密码框页面 click → 不介入
//  6) type=submit 按钮（即使无文字提示）→ 成功信号后捕获
// 15/16) Enter 提交兜底 + 误报防护
// 17) 登录失败（表单仍在、无导航）→ 不提示保存
// 18) 提交动画短暂隐藏表单 → 不误判为成功
// 19) 导航暂存一次性
// 20) 目的页报告：登录页 true / 非登录页 false / iframe 不报告
//  回归硬编码：捕获只调用 chrome.runtime.sendMessage({type:'CAPTURE'})，
//  绝不调用 fetch / Image / sendBeacon 到 127.0.0.1（旧安全 bug 已移除）。
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const src = readFileSync(resolve(ROOT, 'extension/content.js'), 'utf8');

// ── 极简 DOM 元素（支持 findLoginFields 所需的 querySelectorAll / getAttribute / 可见性）──
class El {
  constructor(tag, opts = {}) {
    this.tagName = (tag || 'div').toUpperCase();
    this.type = opts.type || '';
    this.name = opts.name || '';
    this.id = opts.id || '';
    this.value = opts.value || '';
    this.disabled = !!opts.disabled;
    this._hidden = !!opts.hidden;
    this.textContent = opts.textContent || '';
    this._attrs = opts.attrs || {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this.offsetParent = this._hidden ? null : {};
    this.shadowRoot = null;
    this.__isForm = this.tagName === 'FORM';
  }
  get classList() { return { contains: (c) => (this._attrs.class || '').split(/\s+/).includes(c) }; }
  setAttribute(k, v) { this._attrs[k] = v; }
  getAttribute(k) { return this._attrs[k] ?? null; }
  removeAttribute(k) { delete this._attrs[k]; }
  // 可见性：沙箱无真实布局，一律视为可见（除非显式 hidden）
  checkVisibility() { return !this._hidden; }
  getBoundingClientRect() { return { top: 0, bottom: 0, width: 1, height: 1 }; }
  matches(sel) {
    // content.js 会传逗号分隔的复合选择器（如 '.login, .submit, [data-action*="login" i]'），
    // 只认单个裸 class 会让这些分支恒假 → 排除/命中逻辑被静默跳过
    return String(sel).split(',').map((s) => s.trim()).filter(Boolean).some((one) => {
      const clsM = one.match(/^\.([\w-]+)$/);
      if (clsM) return this.classList.contains(clsM[1]);
      const dataM = one.match(/^\[data-action\*="([\w-]+)"\s+i\]$/);
      if (dataM) return (this._attrs['data-action'] || '').toLowerCase().includes(dataM[1].toLowerCase());
      const btnSubmit = one.match(/^button\[type="submit"\]$/i);
      if (btnSubmit) return this.tagName === 'BUTTON' && (this.type || '').toLowerCase() === 'submit';
      const tagM = one.match(/^([a-z][\w-]*)$/i);
      if (tagM) return this.tagName === tagM[1].toUpperCase();
      return false;
    });
  }
  closest(sel) {
    const sels = sel.split(',').map((s) => s.trim());
    let el = this;
    while (el) {
      for (const s of sels) {
        if (s === 'button' && el.tagName === 'BUTTON') return el;
        if (s === 'a' && el.tagName === 'A') return el;
        if (s === 'form' && el.tagName === 'FORM') return el;
        if ((s === 'div' || s === 'section' || s === 'fieldset') && el.tagName === s.toUpperCase()) return el;
        if (s === 'input[type="button"]' && el.tagName === 'INPUT' && el.type === 'button') return el;
        if (s === 'input[type="submit"]' && el.tagName === 'INPUT' && el.type === 'submit') return el;
        if (s.startsWith('[role="button"]') && el._attrs.role === 'button') return el;
        if (s.startsWith('.') && el.classList.contains(s.slice(1))) return el;
      }
      el = el.parentElement;
    }
    return null;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  focus() {} // setNativeValue 需要（真实浏览器 input.focus 存在）
  contains(node) { let n = node; while (n) { if (n === this) return true; n = n.parentElement; } return false; }
  dispatchEvent(ev) {
    (this.listeners[ev.type] || []).forEach((fn) => fn(ev));
    if (ev.bubbles && this.parentElement) this.parentElement.dispatchEvent(ev);
  }
  appendChild(c) { c.parentElement = this; this.children.push(c); return c; }
  querySelector(sel) { return this._qa(sel)[0] || null; }
  querySelectorAll(sel) { return this._qa(sel); }
  _qa(sel) {
    if (sel.includes(',')) {
      const out = []; const seen = new Set();
      for (const s of sel.split(',').map((x) => x.trim())) {
        for (const e of this._qa(s)) if (!seen.has(e)) { seen.add(e); out.push(e); }
      }
      return out;
    }
    const all = [];
    const walk = (n) => { n.children.forEach((c) => { all.push(c); walk(c); }); };
    walk(this);
    if (sel === 'input') return all.filter((e) => e.tagName === 'INPUT');
    if (sel === '*') return all;
    const tm = sel.match(/^input\[type="(.+)"\]$/);
    if (tm) return all.filter((e) => e.tagName === 'INPUT' && e.type === tm[1]);
    const nm = sel.match(/^input\[name\*="(.+)"\s+i\]$/);
    if (nm) return all.filter((e) => e.tagName === 'INPUT' && (e.name || '').toLowerCase().includes(nm[1].toLowerCase()));
    const am = sel.match(/^input\[autocomplete="(.+)"\]$/);
    if (am) return all.filter((e) => e.tagName === 'INPUT' && e.getAttribute('autocomplete') === am[1]);
    const lm = sel.match(/^(\w+)\[(\w+)\]$/);
    if (lm) return all.filter((e) => e.tagName === lm[1].toUpperCase() && lm[2] in e._attrs);
    return [];
  }
}

function buildDoc(root) {
  return {
    body: root,
    documentElement: root,
    title: 'Login',
    querySelector(sel) { return root.querySelector(sel); },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
    addEventListener(type, fn) { root.addEventListener(type, fn); },
  };
}

// 运行 content.js 于沙箱，返回 { messages, network, onMessage, triggerPagehide, root, postMessageCalls }
// opts.top=true 时把 window.top 指回自身（模拟主 frame，pvNavConfirm 才会运行）
function run(setup, opts = {}) {
  const root = new El('body');
  const doc = buildDoc(root);
  const messages = [];
  // 不重置 network：它按设计是跨场景累积的（任何一轮发生网络调用都应被最终断言抓到）
  const windowListeners = {};
  const chrome = {
    runtime: {
      sendMessage: (m) => messages.push(m),
      getManifest: () => ({ version: 'test' }), // runtimeAlive 存活守卫依赖
      onMessage: { listeners: [], addListener(fn) { this.listeners.push(fn); } },
    },
  };
  const sandbox = {
    document: doc, chrome, console,
    location: { hostname: opts.hostname || 'Example.com', origin: 'https://' + (opts.hostname || 'Example.com') },
    history: {
      pushState() {},
      replaceState() {},
    },
    // 网络 API 间谍：若 content.js 误调用即被记录
    fetch: (...a) => { network.push({ fn: 'fetch', a }); return Promise.resolve({ ok: true }); },
    Image: class { set src(v) { network.push({ fn: 'Image', a: [v] }); } },
    navigator: { sendBeacon: (...a) => { network.push({ fn: 'sendBeacon', a }); } },
    // 定时器 id 必须稳定：用自增序号 + Map，避免 splice 后下标错位
    // 导致 clearTimeout 清掉另一个定时器（旧实现用数组下标当 id）
    setTimeout: (fn, ms) => { const id = ++sandbox.__timerSeq; sandbox.__timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { sandbox.__timers.delete(id); },
    MutationObserver: class { observe() {} disconnect() {} },
    Event: class { constructor(type, opts) { this.type = type; this.bubbles = opts && opts.bubbles; } },
    HTMLFormElement: { [Symbol.hasInstance]: (o) => !!(o && o.__isForm) },
    HTMLElement: { [Symbol.hasInstance]: (o) => o instanceof El },
    HTMLInputElement: { [Symbol.hasInstance]: (o) => o instanceof El && o.tagName === 'INPUT' },
  };
  sandbox.postMessageCalls = [];
  sandbox.__timers = new Map();
  sandbox.__timerSeq = 0;
  sandbox.window = sandbox;
  sandbox.window.addEventListener = (type, fn) => { (windowListeners[type] ||= []).push(fn); };
  sandbox.window.postMessage = (...a) => { sandbox.postMessageCalls.push(a); };
  sandbox.window.parent = sandbox.window;
  if (opts.top) sandbox.window.top = sandbox.window; // 默认无 top：pvNavConfirm 视为 iframe 不运行
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox); // 注册事件监听（DOM 尚空）
  setup(root, doc);
  return {
    messages, network, root, chrome,
    postMessageCalls: sandbox.postMessageCalls,
    flushTimers: (maxPasses = 200) => {
      // maxPasses=1 单步（只跑当前已排队的一批，用于控制轮询进度）；默认跑空整条链
      for (let i = 0; i < maxPasses && sandbox.__timers.size; i++) {
        const ts = [...sandbox.__timers.values()];
        sandbox.__timers.clear();
        for (const t of ts) t.fn();
      }
    },
    // 触发 background -> content 的消息（DISCOVER / FILL / DETECT），返回首个同步响应
    onMessage: (msg) => {
      let resp;
      for (const fn of chrome.runtime.onMessage.listeners) {
        fn(msg, { tab: { id: 1 }, url: 'https://example.com/x', frameId: 0 }, (x) => { resp = x; });
      }
      return resp;
    },
    triggerPagehide() {
      (windowListeners['pagehide'] || []).forEach((fn) => fn());
    },
  };
}

function click(target) {
  target.dispatchEvent({ type: 'click', target, bubbles: true });
}

function keydown(target, key) {
  target.dispatchEvent({ type: 'keydown', key, target, bubbles: true });
}

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 跨场景累积的网络调用记录（断言应为空，证明捕获不再发 127.0.0.1）
let network = [];

// 1) 原生 submit → 整页导航（pagehide）→ 暂存 CAPTURE_STASH（成败由目的页确认）
{
  const { messages, network, triggerPagehide } = run((root) => {
    const form = new El('form');
    const u = new El('input', { type: 'text', name: 'username', value: 'alice' });
    const p = new El('input', { type: 'password', name: 'password', value: 's3cr3t!' });
    form.appendChild(u); form.appendChild(p);
    root.appendChild(form);
    form.dispatchEvent({ type: 'submit', target: form, bubbles: true });
  });
  assert.strictEqual(messages.length, 0, 'submit 后先暂存，不立即发送');
  triggerPagehide(); // 整页导航：暂存给 background，由目的页报告决定入队或丢弃
  assert.strictEqual(messages.length, 1, 'pagehide 发送 CAPTURE_STASH');
  assert.strictEqual(messages[0].type, 'CAPTURE_STASH');
  assert.strictEqual(messages[0].username, 'alice');
  assert.strictEqual(messages[0].password, 's3cr3t!');
  assert.strictEqual(network.length, 0, '绝不调用 fetch/Image/sendBeacon');
  ok('原生 submit → pagehide 暂存 CAPTURE_STASH（无网络请求）');
}

// 2) JS 页：点"登录"按钮（无 form 包裹）→ SPA 成功信号（登录视图消失）后捕获
{
  let wrap, p;
  const { messages, network, flushTimers } = run((root) => {
    wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user', value: 'bob' });
    p = new El('input', { type: 'password', name: 'pass', value: 'pw123' });
    const btn = new El('button', { type: 'button', textContent: '登录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
  });
  assert.strictEqual(messages.length, 0, '提交后先暂存，不立即发送');
  p._hidden = true; // SPA 登录成功：登录视图被重渲染掉
  flushTimers();
  assert.strictEqual(messages.length, 1, '登录视图消失后发送 CAPTURE');
  assert.strictEqual(messages[0].username, 'bob');
  assert.strictEqual(messages[0].password, 'pw123');
  assert.strictEqual(network.length, 0, '绝不调用网络 API');
  ok('JS 页点击"登录"按钮（无 form）→ 成功信号后捕获 → sendMessage');
}

// 3) 点普通链接（不像提交）→ 不捕获
{
  const { messages, network } = run((root) => {
    const wrap = new El('div');
    const p = new El('input', { type: 'password', name: 'pass', value: 'pw' });
    const link = new El('a', { textContent: '忘记密码' });
    wrap.appendChild(p); wrap.appendChild(link);
    root.appendChild(wrap);
    click(link);
  });
  assert.strictEqual(messages.length, 0, '点无关链接不应捕获');
  assert.strictEqual(network.length, 0, '无任何网络调用');
  ok('点非提交元素（无关链接）→ 不捕获，无网络');
}

// 3b) 表单之外、但文字像"登录"的元素 → 不应被视为提交
// （旧实现里 scope 是由密码框反推出来的，`scope.contains(password)` 恒真，
//   等于取消了范围限制；页脚的"登录帮助"会被当成登录按钮）
{
  let p;
  const { messages, flushTimers } = run((root) => {
    const formWrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user', value: 'bob' });
    p = new El('input', { type: 'password', name: 'pass', value: 'pw' });
    formWrap.appendChild(u); formWrap.appendChild(p);
    root.appendChild(formWrap);

    const footer = new El('div');
    const link = new El('a', { textContent: '登录帮助' });
    footer.appendChild(link);
    root.appendChild(footer);

    click(link); // 点的是表单之外的链接
  });
  p._hidden = true; // 若误判为提交，这里会被当成"登录成功信号"
  flushTimers();
  assert.strictEqual(messages.length, 0, '表单外的"登录"字样不应触发捕获');
  ok('表单外的"登录"字样不触发捕获（scope 判断不退化）');
}

// 4) 重复提交合并：连点/改密重试只按最新凭据发送一次
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user', value: 'carol' });
    p = new El('input', { type: 'password', name: 'pass', value: 'pw' });
    const btn = new El('button', { type: 'button', textContent: '登录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
    click(btn);
    click(btn);
  });
  p._hidden = true; // 登录成功信号
  flushTimers();
  assert.strictEqual(messages.length, 1, '多次提交合并为一次发送');
  assert.strictEqual(network.length, 0);
  ok('重复提交（连点）→ 合并为一次发送');
}

// 5) 无密码框页面 click 登录按钮 → 不介入
{
  const { messages, network } = run((root) => {
    const btn = new El('button', { type: 'button', textContent: '登录' });
    root.appendChild(btn);
    click(btn);
  });
  assert.strictEqual(messages.length, 0, '无密码框页面不介入');
  assert.strictEqual(network.length, 0);
  ok('无密码框页面 click → 不介入，无网络');
}

// 6) type=submit 按钮（即使无文字提示）→ 成功信号后捕获
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    p = new El('input', { type: 'password', name: 'pass', value: 'pw' });
    const btn = new El('input', { type: 'submit', value: 'Go' });
    wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
  });
  assert.strictEqual(messages.length, 0, '提交后先暂存');
  p._hidden = true; // 登录成功信号
  flushTimers();
  assert.strictEqual(messages.length, 1, '登录视图消失后发送');
  assert.strictEqual(network.length, 0, '无网络调用');
  ok('type=submit 按钮（无文字提示）→ 成功信号后捕获 → sendMessage');
}

// 7) 回归：整轮测试无任何 127.0.0.1 网络请求
{
  assert.strictEqual(network.length, 0, 'content.js 不应有任何 fetch/Image/sendBeacon 调用');
  ok('回归：捕获链路上彻底无 127.0.0.1 请求（旧安全 bug 已修复）');
}

// 8) 回归：登录按钮为 <div role=null>（OA 类 SPA 非标准按钮）→ click 兜底仍捕获
//    覆盖真实靶场根因：content.js click 兜底在 closest('button,...') 匹配不到时，
//    退而用登录表单容器兜底识别非标准登录按钮（见 project_pv_e2e_target_oa.md）。
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'loginid', value: 'oa-testuser' });
    p = new El('input', { type: 'password', name: 'userpassword', value: 'OaTestPw!2026' });
    // OA 登录按钮：<div>，无 role，文字「登 录」带空格
    const btn = new El('div', { textContent: '登 录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
  });
  assert.strictEqual(messages.length, 0, '提交后先暂存，不立即发送');
  p._hidden = true; // 登录成功信号
  flushTimers();
  assert.strictEqual(messages.length, 1, 'div role=null 登录按钮 + 成功信号应触发捕获');
  assert.strictEqual(messages[0].type, 'CAPTURE');
  assert.strictEqual(messages[0].username, 'oa-testuser');
  assert.strictEqual(messages[0].password, 'OaTestPw!2026');
  assert.strictEqual(network.length, 0, '无网络调用');
  ok('回归：<div role=null> 登录按钮（OA 类 SPA）→ 成功信号后捕获');
}

// 9) 回归：React 受控组件点击瞬间清空/销毁密码框 → lastKnownCreds 预存兜底仍能捕获
//    覆盖真实靶场根因：点登录瞬间 OA 抢先清空密码框 .value，extractCreds 当场失败，
//    须回退 input 事件实时预存的 lastKnownCreds（见 project_pv_e2e_target_oa.md）。
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'loginid', value: 'oa-testuser' });
    p = new El('input', { type: 'password', name: 'userpassword', value: 'OaTestPw!2026' });
    const btn = new El('button', { type: 'button', textContent: '登录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    // 模拟用户敲字：先触发 input 事件，让 content.js 预存 lastKnownCreds
    p.dispatchEvent({ type: 'input', target: p, bubbles: true });
    // 模拟点登录瞬间 OA（React onClick）抢先清空密码框 .value
    p.value = '';
    click(btn);
  });
  assert.strictEqual(messages.length, 0, '提交后先暂存（凭据来自 lastKnownCreds）');
  p._hidden = true; // 登录成功信号
  flushTimers();
  assert.strictEqual(messages.length, 1, '成功信号后仍应靠 lastKnownCreds 捕获');
  assert.strictEqual(messages[0].type, 'CAPTURE');
  assert.strictEqual(messages[0].username, 'oa-testuser');
  assert.strictEqual(messages[0].password, 'OaTestPw!2026', '兜底回退预存密码值');
  assert.strictEqual(network.length, 0, '无网络调用');
  ok('回归：受控组件点登录瞬间清空密码框 → lastKnownCreds 兜底捕获');
}

// 10.5) 多表单页面：填充目标必须落在用户聚焦的那个表单（聚焦优先 + 同表单配对）
{
  const mk = () => run((root) => {
    const formA = new El('form');
    const uA = new El('input', { type: 'text', name: 'user' });
    const pA = new El('input', { type: 'password', name: 'pass' });
    formA.appendChild(uA); formA.appendChild(pA);
    const formB = new El('form');
    const uB = new El('input', { type: 'text', name: 'user' });
    const pB = new El('input', { type: 'password', name: 'pass' });
    formB.appendChild(uB); formB.appendChild(pB);
    // 关联 form（真实 DOM 的 input.form）：用户名必须与密码同表单
    uA.form = formA; pA.form = formA;
    uB.form = formB; pB.form = formB;
    root.appendChild(formA); root.appendChild(formB);
  });
  // a) 未聚焦：沿用文档序第一个（保持既有行为）
  {
    const { onMessage, root } = mk();
    onMessage({ type: 'FILL', domain: 'example.com', username: 'alice', password: 'pw' });
    const p = root.querySelector('input[type="password"]');
    assert.strictEqual(p.value, 'pw', '未聚焦时填文档序第一个密码框');
  }
  // b) 聚焦第二个表单的密码框 → 目标必须是它，且用户名取同表单的那个
  {
    const { onMessage, root } = mk();
    const pwInputs = root.querySelectorAll('input[type="password"]');
    const pB = pwInputs[1];
    pB.dispatchEvent({ type: 'focusin', target: pB, bubbles: true });
    onMessage({ type: 'FILL', domain: 'example.com', username: 'bob', password: 'pw2' });
    assert.strictEqual(pwInputs[0].value, '', '未聚焦的表单不得被填值');
    assert.strictEqual(pB.value, 'pw2', '必须填进用户聚焦的密码框');
    const userInputs = root.querySelectorAll('input[type="text"]');
    assert.strictEqual(userInputs[0].value, '', '用户名必须与密码同表单，不得跨表单配对');
    assert.strictEqual(userInputs[1].value, 'bob', '用户名取同表单的那个');
  }
  ok('多表单：聚焦优先 + 用户名同表单配对');
}

// 10) 安全回归：FILL 必须带匹配域名才落值（fail-closed）
//     跨域 iframe 即使收到凭据消息也必须拒绝填充，防顶级站凭据被投进第三方 frame
{
  const mk = () => run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user' });
    const p = new El('input', { type: 'password', name: 'pass' });
    wrap.appendChild(u); wrap.appendChild(p);
    root.appendChild(wrap);
  });
  // a) 无 domain → 拒绝（fail-closed）
  {
    const { onMessage } = mk();
    const resp = onMessage({ type: 'FILL', username: 'a', password: 'p' });
    assert.strictEqual(resp && resp.success, false, '无 domain 必须拒绝填充');
    assert.strictEqual(resp && resp.reason, 'domain-mismatch');
    ok('安全：FILL 缺 domain → 拒绝填充（fail-closed）');
  }
  // b) 跨域 domain → 拒绝且不落值
  {
    const { onMessage, root } = mk();
    const resp = onMessage({ type: 'FILL', domain: 'evil.com', username: 'a', password: 'p' });
    assert.strictEqual(resp && resp.success, false, '跨域 domain 必须拒绝');
    const p = root.querySelector('input[type="password"]');
    assert.strictEqual(p.value, '', '被拒填充不得写值');
    ok('安全：FILL 跨域 domain（evil.com ≠ example.com）→ 拒绝且不落值');
  }
  // c) 匹配 domain → 正常填充；子域层级（sub.example.com / www.example.com）亦匹配
  {
    const { onMessage, root } = mk();
    const resp = onMessage({ type: 'FILL', domain: 'example.com', username: 'alice', password: 's3cr3t!' });
    assert.strictEqual(resp && resp.success, true, '同域应正常填充');
    const u = root.querySelector('input[type="text"]');
    const p = root.querySelector('input[type="password"]');
    assert.strictEqual(u.value, 'alice');
    assert.strictEqual(p.value, 's3cr3t!');
    ok('安全：FILL 同域 → 正常填充用户名+密码');
  }
  {
    const { onMessage, root } = run((root) => {
      const u = new El('input', { type: 'text', name: 'user' });
      const p = new El('input', { type: 'password', name: 'pass' });
      root.appendChild(u); root.appendChild(p);
    }, { hostname: 'sub.example.com' });
    const resp = onMessage({ type: 'FILL', domain: 'example.com', username: 'a', password: 'p' });
    assert.strictEqual(resp && resp.success, true, '子域页面填父域条目应允许');
    assert.strictEqual(root.querySelector('input[type="password"]').value, 'p');
    ok('安全：FILL 父域条目 → 子域页面允许');
  }
  {
    const { onMessage, root } = run((root) => {
      const u = new El('input', { type: 'text', name: 'user' });
      const p = new El('input', { type: 'password', name: 'pass' });
      root.appendChild(u); root.appendChild(p);
    });
    const resp = onMessage({ type: 'FILL', domain: 'admin.example.com', username: 'a', password: 'p' });
    assert.strictEqual(resp && resp.success, false, '父域页面不得填子域条目');
    assert.strictEqual(resp && resp.reason, 'domain-mismatch');
    assert.strictEqual(root.querySelector('input[type="password"]').value, '', '被拒填充不得写值');
    ok('安全：FILL 子域条目 → 父域页面拒绝');
  }
  // d) 仅密码框页面：填了密码即视为成功（旧实现要求 username 也成功，
  //    background 会按失败退避重试约 9 秒、把密码重复填 6 次）
  {
    const { onMessage, root } = run((root) => {
      const p = new El('input', { type: 'password', name: 'pass' });
      root.appendChild(p);
    });
    const resp = onMessage({ type: 'FILL', domain: 'example.com', username: '', password: 'only-pw' });
    assert.strictEqual(resp && resp.success, true, '仅密码框页面填密码应判成功');
    assert.strictEqual(root.querySelector('input[type="password"]').value, 'only-pw');
    ok('FILL 成功判定：仅密码框页面 → success:true（不再无谓重试）');
  }
}

// 11) 安全回归：DISCOVER 只在「有密码框且域名匹配」时上报 FILL_FRAME（无凭据）
{
  // a) 匹配 → 上报 {type:'FILL_FRAME', fillId, domain}，不含任何凭据字段
  {
    const { messages, onMessage } = run((root) => {
      const p = new El('input', { type: 'password', name: 'pass' });
      root.appendChild(p);
    });
    onMessage({ type: 'DISCOVER', fillId: 'fill-1', domain: 'example.com' });
    assert.strictEqual(messages.length, 1, '匹配 frame 应回报 FILL_FRAME');
    assert.strictEqual(messages[0].type, 'FILL_FRAME');
    assert.strictEqual(messages[0].fillId, 'fill-1');
    assert.strictEqual(messages[0].domain, 'example.com');
    assert.strictEqual(messages[0].password, undefined, '回报绝不含凭据');
    assert.strictEqual(messages[0].username, undefined, '回报绝不含用户名');
    ok('安全：DISCOVER 匹配 → 上报 FILL_FRAME（仅 fillId+domain，无凭据）');
  }
  // b) 域名不匹配 → 不上报
  {
    const { messages, onMessage } = run((root) => {
      const p = new El('input', { type: 'password', name: 'pass' });
      root.appendChild(p);
    });
    onMessage({ type: 'DISCOVER', fillId: 'fill-2', domain: 'evil.com' });
    assert.strictEqual(messages.length, 0, '跨域 frame 不得回报');
    ok('安全：DISCOVER 跨域 → 不上报');
  }
  // c) 无密码框 → 不上报
  {
    const { messages, onMessage } = run((root) => {
      root.appendChild(new El('input', { type: 'text', name: 'user' }));
    });
    onMessage({ type: 'DISCOVER', fillId: 'fill-3', domain: 'example.com' });
    assert.strictEqual(messages.length, 0, '无密码框 frame 不得回报');
    ok('安全：DISCOVER 无密码框 → 不上报');
  }
}

// 12) 安全回归：捕获后 DOM 不残留任何 data-pv-* 属性（旧调试探针泄露用户名+密码前缀，已移除）
//     且全程无 window.postMessage 调用（旧跨 frame 凭据广播，已移除）
{
  const { root, postMessageCalls, messages, triggerPagehide } = run((root) => {
    const form = new El('form');
    const u = new El('input', { type: 'text', name: 'username', value: 'alice' });
    const p = new El('input', { type: 'password', name: 'password', value: 'TOPSECRET' });
    form.appendChild(u); form.appendChild(p);
    root.appendChild(form);
    form.dispatchEvent({ type: 'submit', target: form, bubbles: true });
  });
  triggerPagehide(); // 导航 → 暂存（凭据只走 sendMessage）
  // 全树扫描：旧检查只看 documentElement，而真实的残留更可能落在 form/input 上
  const collectAttrs = (node, out = []) => {
    if (!node) return out;
    for (const [k, v] of Object.entries(node._attrs || {})) out.push([k, String(v)]);
    for (const c of node.children || []) collectAttrs(c, out);
    return out;
  };
  // 破坏态自证：收集器必须能抓到构造出来的残留，否则下面的"没抓到"是假绿
  const dirty = new El('form'); dirty.setAttribute('data-pv-user', 'alice');
  assert.ok(collectAttrs(dirty).some(([k]) => k === 'data-pv-user'), '收集器必须能发现 data-pv-*（破坏态自证）');
  const allAttrs = collectAttrs(root);
  const probeKeys = allAttrs.filter(([k]) => k.startsWith('data-pv-'));
  assert.strictEqual(probeKeys.length, 0, '整棵 DOM 树（含 form/input）都不得残留 data-pv-* 属性');
  assert.ok(!JSON.stringify(allAttrs).includes('TOPSECRET'), '密码明文不得出现在任何元素的 DOM 属性里');
  assert.strictEqual(postMessageCalls.length, 0, 'content.js 不得调用 window.postMessage（跨 frame 凭据广播已移除）');
  assert.strictEqual(messages.length, 1, '捕获仍正常发送');
  ok('安全回归：全树无 data-pv-* 残留、无 postMessage、凭据只走 sendMessage');
}

// 13) 孤儿世界防抖：扩展上下文失效后，捕获静默降级——
//     不发 CAPTURE、不抛 "Extension context invalidated"（真实故障：某内网站点
//     长命标签页历经多次扩展重载，僵尸世界随点击刷未捕获错误）
{
  let b1;
  const h = run((root) => {
    const f1 = new El('form');
    const u = new El('input', { type: 'text', name: 'user', value: 'alice' });
    const p = new El('input', { type: 'password', name: 'pass', value: 'pw-alive' });
    b1 = new El('button', { type: 'button', textContent: '登录' });
    f1.appendChild(u); f1.appendChild(p); f1.appendChild(b1);
    root.appendChild(f1);
  });
  // 模拟扩展重载：本世界的扩展上下文失效
  h.chrome.runtime.getManifest = () => { throw new Error('Extension context invalidated'); };
  let threw = null;
  try {
    click(b1);
    h.triggerPagehide();
  } catch (e) { threw = e; }
  assert.strictEqual(threw, null, '孤儿世界触发捕获不应抛未捕获错误');
  assert.strictEqual(h.messages.length, 0, '孤儿世界不得发送 CAPTURE/CAPTURE_STASH');
  assert.strictEqual(h.network.length, 0, '无任何网络调用');
  ok('孤儿世界防抖：runtime 失效 → 捕获静默降级（无 CAPTURE、无未捕获错误）');
}

// 14) 填充补种：字段被站点清空（SPA 重建认证面板）后自动补填；用户改值不覆盖
{
  const h = run((root) => {
    const w = new El('div');
    const u = new El('input', { type: 'text', name: 'user' });
    const p = new El('input', { type: 'password', name: 'pass' });
    w.appendChild(u); w.appendChild(p);
    root.appendChild(w);
  });
  const resp = h.onMessage({ type: 'FILL', domain: 'example.com', username: 'alice', password: 's3cr3t!' });
  assert.strictEqual(resp && resp.success, true, 'FILL 应成功');
  // 模拟站点重建认证面板清空密码框 + 用户手动改了用户名
  const p = h.root.querySelector('input[type="password"]');
  const u = h.root.querySelector('input[type="text"]');
  p.value = '';
  u.value = 'user-edited';
  h.flushTimers(); // 触发 1.2s/2.8s 补种校验
  assert.strictEqual(p.value, 's3cr3t!', '被清空的密码应被补填');
  assert.strictEqual(u.value, 'user-edited', '用户改过的用户名不得被覆盖');
  ok('填充补种：清空补填 + 用户改值不覆盖');
}

console.log(`\n全部 ${pass} 项 content.js 真实源码驱动测试通过 ✅`);

// 15) Enter 提交兜底：formless SPA（泛微 OA）密码框上按回车 → 成功信号后捕获
//     真实靶场根因：某内网 OA 登录页无 <form>，按 Enter 直接调
//     /api/hrm/login/checkLogin，submit/click 两条路径全部漏触发。
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'loginid', value: 'oa-user' });
    p = new El('input', { type: 'password', name: 'userpassword', value: 'OaPw!2026' });
    wrap.appendChild(u); wrap.appendChild(p);
    root.appendChild(wrap);
    keydown(p, 'Enter');
  });
  assert.strictEqual(messages.length, 0, '提交后先暂存，不立即发送');
  p._hidden = true; // SPA 登录成功：登录视图被重渲染掉
  flushTimers();
  assert.strictEqual(messages.length, 1, '成功信号后发送 CAPTURE');
  assert.strictEqual(messages[0].type, 'CAPTURE');
  assert.strictEqual(messages[0].username, 'oa-user');
  assert.strictEqual(messages[0].password, 'OaPw!2026');
  assert.strictEqual(network.length, 0, '无网络调用');
  ok('Enter 提交兜底：formless SPA 密码框回车 + 登录成功 → 捕获');
}

// 16) Enter 误报防护：非登录字段回车 / 普通键 / 无密码框页面 → 不捕获
{
  // a) 同页面存在密码框，但回车落在其他文本框（如搜索框）→ 不捕获
  {
    const { messages, network } = run((root) => {
      const w1 = new El('div');
      w1.appendChild(new El('input', { type: 'password', name: 'pass' }));
      root.appendChild(w1);
      const search = new El('input', { type: 'text', name: 'q', value: 'x' });
      root.appendChild(search);
      keydown(search, 'Enter');
    });
    assert.strictEqual(messages.length, 0, '非登录字段回车不得捕获');
    assert.strictEqual(network.length, 0);
    ok('Enter 误报防护：搜索框回车（页面另有密码框）→ 不捕获');
  }
  // b) 登录字段上按非 Enter 键 → 不捕获
  {
    const { messages, network } = run((root) => {
      const wrap = new El('div');
      const u = new El('input', { type: 'text', name: 'user', value: 'a' });
      const p = new El('input', { type: 'password', name: 'pass', value: 'b' });
      wrap.appendChild(u); wrap.appendChild(p);
      root.appendChild(wrap);
      keydown(p, 'a');
      keydown(u, 'Tab');
    });
    assert.strictEqual(messages.length, 0, '普通按键不得捕获');
    assert.strictEqual(network.length, 0);
    ok('Enter 误报防护：登录字段按普通键 → 不捕获');
  }
  // c) IME 组合中回车 → 不捕获（对照组：非组合回车正常捕获）
  {
    const okRun = run((root) => {
      const wrap = new El('div');
      const u = new El('input', { type: 'text', name: 'user', value: 'a' });
      const p = new El('input', { type: 'password', name: 'pass', value: 'b' });
      wrap.appendChild(u); wrap.appendChild(p);
      root.appendChild(wrap);
      keydown(p, 'Enter');
      p._hidden = true; // 成功信号
    });
    okRun.flushTimers();
    const h2 = run((root) => {
      const wrap = new El('div');
      const u = new El('input', { type: 'text', name: 'user', value: 'a' });
      const p = new El('input', { type: 'password', name: 'pass', value: 'b' });
      wrap.appendChild(u); wrap.appendChild(p);
      root.appendChild(wrap);
      p.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, target: p, bubbles: true });
      p._hidden = true;
    });
    h2.flushTimers();
    assert.strictEqual(okRun.messages.length, 1, '非组合回车应正常捕获（对照组）');
    assert.strictEqual(h2.messages.length, 0, 'IME 组合中回车不得捕获');
    assert.strictEqual(network.length, 0);
    ok('Enter 误报防护：IME 组合回车 → 不捕获（对照组通过）');
  }
  // d) 无密码框页面回车 → 不介入
  {
    const { messages, network } = run((root) => {
      const u = new El('input', { type: 'text', name: 'user', value: 'a' });
      root.appendChild(u);
      keydown(u, 'Enter');
    });
    assert.strictEqual(messages.length, 0, '无密码框页面回车不介入');
    assert.strictEqual(network.length, 0);
    ok('Enter 误报防护：无密码框页面回车 → 不介入');
  }
}

// 17) 登录失败不提示保存：提交后登录表单一直可见、无任何导航（真实场景：
//     泛微 OA 回车后弹「密码输入错误，还剩4次机会」，表单原地保留）
{
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'loginid', value: 'oa-user' });
    const p = new El('input', { type: 'password', name: 'userpassword', value: 'WrongPw!' });
    wrap.appendChild(u); wrap.appendChild(p);
    root.appendChild(wrap);
    keydown(p, 'Enter');
  });
  flushTimers(); // 跑完 15s 确认窗口：表单始终可见 → 判登录失败丢弃
  assert.strictEqual(messages.length, 0, '登录失败（无成功信号）不得发送 CAPTURE');
  assert.strictEqual(network.length, 0);
  ok('登录失败（表单仍在、无导航）→ 静默丢弃，不提示保存');
}

// 18) 提交动画短暂隐藏表单不误判：隐藏后又恢复可见 → 继续等待，最终判失败丢弃
{
  let p;
  const { messages, network, flushTimers } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user', value: 'a' });
    p = new El('input', { type: 'password', name: 'pass', value: 'b' });
    const btn = new El('button', { type: 'button', textContent: '登录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
  });
  p._hidden = true;
  flushTimers(1); // 单步一轮：仅 gone=1，不足以判成功
  p._hidden = false; // 动画结束，失败提示出现，表单恢复
  flushTimers(); // 跑完确认窗口
  assert.strictEqual(messages.length, 0, '短暂隐藏不得被判为登录成功');
  assert.strictEqual(network.length, 0);
  ok('提交动画短暂隐藏表单 → 不误判为成功');
}

// 19) 导航暂存一次性：pagehide 发 CAPTURE_STASH 后清空暂存，重复 pagehide 不重发
{
  const { messages, network, triggerPagehide } = run((root) => {
    const wrap = new El('div');
    const u = new El('input', { type: 'text', name: 'user', value: 'alice' });
    const p = new El('input', { type: 'password', name: 'pass', value: 'pw' });
    const btn = new El('button', { type: 'button', textContent: '登录' });
    wrap.appendChild(u); wrap.appendChild(p); wrap.appendChild(btn);
    root.appendChild(wrap);
    click(btn);
  });
  triggerPagehide();
  triggerPagehide();
  assert.strictEqual(messages.length, 1, '暂存只发一次');
  assert.strictEqual(messages[0].type, 'CAPTURE_STASH');
  assert.strictEqual(network.length, 0, '无网络调用');
  ok('导航暂存一次性：重复 pagehide 不重发 CAPTURE_STASH');
}

// 20) 目的页报告（pvNavConfirm，仅主 frame 运行）：
//     仍有密码框 → hasPassword:true（background 据此丢弃暂存）；无密码框 → 等满窗口报 false（晋升）；
//     仅邮箱/搜索框不算登录页；iframe（无 window.top）完全不报告
{
  // a) 目的页仍是登录页（失败后刷新重试场景）
  const a = run((root) => {
    const wrap = new El('div');
    wrap.appendChild(new El('input', { type: 'text', name: 'user' }));
    wrap.appendChild(new El('input', { type: 'password', name: 'pass' }));
    root.appendChild(wrap);
  }, { top: true });
  a.flushTimers();
  const navA = a.messages.filter((m) => m.type === 'CAPTURE_NAV_RESULT');
  assert.strictEqual(navA.length, 1, '登录页只报告一次');
  assert.strictEqual(navA[0].hasPassword, true, '登录页应报告 hasPassword:true');
  // b) 目的页非登录页（登录成功的目的地）
  const b = run((root) => {
    root.appendChild(new El('div', { textContent: '欢迎回来' }));
  }, { top: true });
  b.flushTimers();
  const navB = b.messages.filter((m) => m.type === 'CAPTURE_NAV_RESULT');
  assert.strictEqual(navB.length, 1, '非登录页等满窗口报告一次');
  assert.strictEqual(navB[0].hasPassword, false, '非登录页应报告 hasPassword:false');
  // d) 仅邮箱/搜索框（无密码框）不得被当成登录页，否则会丢弃刚捕获的凭据
  const d = run((root) => {
    root.appendChild(new El('input', { type: 'email', name: 'email' }));
  }, { top: true });
  d.flushTimers();
  const navD = d.messages.filter((m) => m.type === 'CAPTURE_NAV_RESULT');
  assert.strictEqual(navD.length, 1);
  assert.strictEqual(navD[0].hasPassword, false, '仅邮箱框应报告 hasPassword:false');
  // c) iframe（window.top 缺失模拟子 frame）不报告
  const c = run((root) => {
    const wrap = new El('div');
    wrap.appendChild(new El('input', { type: 'password', name: 'pass' }));
    root.appendChild(wrap);
  });
  c.flushTimers();
  assert.strictEqual(
    c.messages.filter((m) => m.type === 'CAPTURE_NAV_RESULT').length, 0,
    'iframe 不得报告导航结果'
  );
  assert.strictEqual(a.network.length + b.network.length + c.network.length + d.network.length, 0, '无网络调用');
  ok('目的页报告：有密码框 true / 无密码框 false（含仅邮箱）/ iframe 不报告');
}

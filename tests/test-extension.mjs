// 浏览器扩展逻辑测试（rpc.js + background.js 复刻锁定回归）
// 扩展代码不经 bundler，在 Node 用最小 mock 复刻运行时，断言：
//  A. rpc.js 契约：请求带自增关联 id、响应按 id 回显 resolve/reject；entry 以独立 key 查找
//  B. background.js 捕获模式判定：new/changed/same/unknown，same 静默丢弃，明文绝不落盘
//  C. 消息契约：content 发出的 CAPTURE 字段 == background 期望字段；捕获只走 sendMessage
// 注意：A 部分是「复刻」契约（真实 rpc.js 的重连/超时由 tests/test-rpc.mjs 加载真实源码覆盖）。
import assert from 'node:assert';
import { genSessionKeyRaw, encryptWithKeyRaw } from '../extension/capture-crypto.js';
import { resolveFillTarget, planPopupFill } from '../extension/fill-target.js';

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ════════════════════════════════════════════════════════════════
// A. rpc.js 契约（复刻模块逻辑，验证 id 回显）
// ════════════════════════════════════════════════════════════════
function makeRpcHarness() {
  const pending = new Map();
  let nextId = 1;
  const sent = [];
  const port = {
    postMessage(m) { sent.push(m); },
    onMessage: { listeners: [], addListener(fn) { this.listeners.push(fn); } },
    onDisconnect: { listeners: [], addListener() {} },
    disconnect() {},
  };
  const chrome = { runtime: { connectNative() { return port; }, lastError: null } };

  // 复刻 rpc.js 核心
  // 关键：关联 id 始终用自增序号（不被 params.id 覆盖）；entry 用独立 key 字段查找。
  port.onMessage.addListener((msg) => {
    if (!msg || msg.id === undefined) return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok === false) p.reject(new Error(msg.error || '未知错误'));
    else p.resolve(msg);
  });
  function rpc(type, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try { port.postMessage({ type, ...params, id }); }
      catch (e) { pending.delete(id); reject(e); }
    });
  }
  function deliver(msg) { for (const fn of port.onMessage.listeners) fn(msg); }
  return { pending, get sent() { return sent; }, rpc, deliver, chrome };
}

// A1. match：响应按 id 回显 resolve，且 matches 透传
{
  const h = makeRpcHarness();
  const p = h.rpc('match', { domain: 'example.com' });
  const out = h.sent[0];
  assert.strictEqual(out.id, 1, '首条请求 id=1');
  assert.strictEqual(out.type, 'match');
  assert.strictEqual(out.domain, 'example.com');
  h.deliver({ id: 1, ok: true, matches: [{ id: 'e1', username: 'a', password: 'p' }] });
  const resp = await p;
  assert.strictEqual(resp.ok, true);
  assert.strictEqual(resp.matches[0].username, 'a');
  ok('rpc：match 请求带 id，响应回显解析');
}

// A2. unlock 失败：ok:false → reject(new Error(error))
{
  const h = makeRpcHarness();
  const p = h.rpc('unlock', { password: 'wrong' });
  h.deliver({ id: 1, ok: false, error: '主密码错误' });
  let err = null;
  try { await p; } catch (e) { err = e; }
  assert.ok(err instanceof Error);
  assert.strictEqual(err.message, '主密码错误');
  ok('rpc：unlock 失败按 ok:false reject(Error)');
}

// A3. entry：关联 id 自增，条目 id 走独立 key 字段（防 params.id 覆盖关联 id）
{
  const h = makeRpcHarness();
  const p = h.rpc('entry', { key: 'abc123' });
  const out = h.sent[0];
  assert.strictEqual(out.id, 1, 'entry 关联 id 应为自增序号');
  assert.strictEqual(out.key, 'abc123', '条目查找用独立 key 字段');
  assert.strictEqual(out.type, 'entry');
  h.deliver({ id: 1, ok: true, entry: { id: 'abc123', username: 'a', password: 'p' } });
  const resp = await p;
  assert.strictEqual(resp.entry.password, 'p', '响应 entry 字段含密码');
  ok('rpc：entry 关联 id 自增 + key 独立字段，响应回显 entry');
}

// A4. add：响应含 action（added/updated/skipped）
{
  const h = makeRpcHarness();
  const p = h.rpc('add', { entry: { title: 'T', username: 'u', passwordForEntry: 'p', url: 'https://x', note: '' } });
  h.deliver({ id: 1, ok: true, action: 'added', entry: { id: 'e9', username: 'u', password: 'p' } });
  const resp = await p;
  assert.strictEqual(resp.action, 'added');
  ok('rpc：add 响应含 action');
}

// A4b. 并发与乱序：关联 id 必须自增，响应乱序返回时仍解析到正确的 Promise
{
  const h = makeRpcHarness();
  const p1 = h.rpc('match', { domain: 'a.example' });
  const p2 = h.rpc('match', { domain: 'b.example' });
  assert.deepStrictEqual(h.sent.map((m) => m.id), [1, 2], '关联 id 必须自增');
  h.deliver({ id: 2, ok: true, matches: [{ id: 'e2' }] });
  h.deliver({ id: 1, ok: true, matches: [{ id: 'e1' }] });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.strictEqual(r1.matches[0].id, 'e1', 'id=1 应解析到第一个 Promise');
  assert.strictEqual(r2.matches[0].id, 'e2', 'id=2 应解析到第二个 Promise');
  ok('rpc：并发请求乱序响应按 id 正确归属');
}

// A5. 真实 rpc 的重连/超时契约由 tests/test-rpc.mjs 加载真实源码覆盖

// ════════════════════════════════════════════════════════════════
// B. background.js 捕获模式判定（复刻 handleCapture 核心）
// ════════════════════════════════════════════════════════════════
// 复刻 handleCapture 的入队决策（注入 rpcFn 提供 match 结果）；加密用真实共享模块
// 与 background.js 的 senderHostOf 一致：作用域只从 sender 推导（含端口口径）
function senderHostOf(sender) {
  const raw = sender && (sender.url || sender.origin || '');
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const def = { 'http:': '80', 'https:': '443' }[u.protocol] || '';
    const port = u.port || '';
    return !port || port === def ? host : `${host}:${port}`;
  } catch { return ''; }
}

async function handleCapture(msg, sender, { storage, rpcFn, isUnlocked, keyRaw }) {
  // 复刻真实 handleCapture：消息体里的 msg.domain/msg.url 页面侧可控，一律不作准
  const domain = senderHostOf(sender);
  if (!domain) return { enqueued: false, skipped: 'no-host' };
  if (typeof msg.password !== 'string' || !msg.password) return { enqueued: false, skipped: 'no-password' };
  const pending = storage.pendingCaptures || [];
  let mode = 'unknown';
  if (isUnlocked) {
    try {
      const resp = await rpcFn('match', { domain });
      const matches = resp.matches || [];
      const sameUser = matches.filter((e) => (e.username || '') === (msg.username || ''));
      if (sameUser.length === 0) mode = 'new';
      else if (sameUser.some((e) => e.password === msg.password)) mode = 'same';
      else mode = 'changed';
    } catch {
      // 与 enqueueCaptureNow 的 try/catch 一致：主机离线时保持 unknown，但仍入队
      mode = 'unknown';
    }
  }
  if (mode === 'same') return { enqueued: false, mode };
  const exists = pending.some((c) => c.domain === domain && c.username === msg.username);
  if (exists) return { enqueued: false, mode, dedup: true };
  const encPw = await encryptWithKeyRaw(msg.password, keyRaw);
  pending.push({
    username: msg.username, encPassword: encPw, domain,
    url: (sender && (sender.origin || sender.url)) || '', title: msg.title, mode, ts: Date.now(),
  });
  storage.pendingCaptures = pending;
  return { enqueued: true, mode };
}

const keyRaw = await genSessionKeyRaw();
const noMatch = async () => ({ matches: [] });
const sameUser = async () => ({ matches: [{ username: 'alice', password: 'pw1' }] });

// B1. 已解锁 + 库中无同域名用户 → new，入队，无明文
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'alice', password: 'pw2', domain: 'evil.example', url: 'https://evil.example', title: 'E' },
    { url: 'https://www.Example.com/login', origin: 'https://www.Example.com' },
    { storage, rpcFn: noMatch, isUnlocked: true, keyRaw }
  );
  assert.strictEqual(r.mode, 'new');
  assert.strictEqual(r.enqueued, true);
  const saved = storage.pendingCaptures[0];
  assert.strictEqual(saved.password, undefined);
  assert.strictEqual(saved.domain, 'example.com', '域名必须来自 sender 并归一（去 www/小写），不得采信消息体');
  assert.strictEqual(saved.url, 'https://www.Example.com', 'url 也必须来自 sender.origin');
  assert.ok(!JSON.stringify(storage.pendingCaptures).includes('pw2'), '序列化无明文');
  ok('捕获：已解锁无匹配 → new 入队，明文加密不落盘');
}

// B1b. 非默认端口必须保留进作用域（同主机多套系统不互串）
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'ad', password: 'pw9', domain: 'evil.example', url: 'https://evil.example', title: 'I' },
    { url: 'https://app.example:11443/login.php', origin: 'https://app.example:11443' },
    { storage, rpcFn: noMatch, isUnlocked: true, keyRaw }
  );
  assert.strictEqual(r.enqueued, true);
  assert.strictEqual(storage.pendingCaptures[0].domain, 'app.example:11443', '非默认端口必须保留在作用域里');
  ok('捕获：非默认端口保留（同主机不同端口不互串）');
}

// B2. 已解锁 + 库中有相同 (domain,username,password) → same，静默丢弃不入队
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'alice', password: 'pw1', domain: 'example.com', url: 'https://example.com', title: 'E' },
    { url: 'https://example.com/' },
    { storage, rpcFn: sameUser, isUnlocked: true, keyRaw }
  );
  assert.strictEqual(r.mode, 'same');
  assert.strictEqual(r.enqueued, false);
  assert.strictEqual(storage.pendingCaptures ? storage.pendingCaptures.length : 0, 0);
  ok('捕获：same 幂等，静默丢弃不入队');
}

// B3. 已解锁 + 同用户密码不同 → changed，入队
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'alice', password: 'pw2', domain: 'example.com', url: 'https://example.com', title: 'E' },
    { url: 'https://example.com/' },
    { storage, rpcFn: sameUser, isUnlocked: true, keyRaw }
  );
  assert.strictEqual(r.mode, 'changed');
  assert.strictEqual(r.enqueued, true);
  ok('捕获：密码已改 → changed 入队');
}

// B4. 未解锁 → unknown，仍入队（由用户在 popup 决定）
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'alice', password: 'pw9', domain: 'example.com', url: 'https://example.com', title: 'E' },
    { url: 'https://example.com/' },
    { storage, rpcFn: noMatch, isUnlocked: false, keyRaw }
  );
  assert.strictEqual(r.mode, 'unknown');
  assert.strictEqual(r.enqueued, true);
  ok('捕获：未解锁 → unknown 入队（不写库）');
}

// B5. 同 domain+username 去重
{
  const storage = { pendingCaptures: [] };
  await handleCapture({ type: 'CAPTURE', username: 'bob', password: 'p1', domain: 'd.com', url: 'https://d.com', title: 'D' },
    { url: 'https://d.com/' }, { storage, rpcFn: noMatch, isUnlocked: true, keyRaw });
  const r2 = await handleCapture({ type: 'CAPTURE', username: 'bob', password: 'p2', domain: 'd.com', url: 'https://d.com', title: 'D' },
    { url: 'https://d.com/' }, { storage, rpcFn: noMatch, isUnlocked: true, keyRaw });
  assert.strictEqual(r2.dedup, true);
  assert.strictEqual(storage.pendingCaptures.length, 1);
  ok('捕获：同 domain+username 去重');
}

// B6. sender 无 url/origin → 不捕获（无法确定域名）
{
  const storage = {};
  const r = await handleCapture({ type: 'CAPTURE', username: 'u', password: 'p', title: 't' }, {}, { storage, rpcFn: noMatch, isUnlocked: true, keyRaw });
  assert.strictEqual(r.enqueued, false);
  assert.strictEqual(r.skipped, 'no-host');
  ok('捕获：sender 无来源时不入队');
}

// B7. rpc 抛错（主机离线）→ 保持 unknown 但仍入队
{
  const storage = {};
  const r = await handleCapture(
    { type: 'CAPTURE', username: 'u', password: 'p1', title: 't' },
    { url: 'https://offline.example/' },
    { storage, rpcFn: async () => { throw new Error('host offline'); }, isUnlocked: true, keyRaw }
  );
  assert.strictEqual(r.mode, 'unknown', '主机离线时 mode 必须保持 unknown');
  assert.strictEqual(r.enqueued, true, '主机离线也必须入队（否则用户丢凭据）');
  ok('捕获：rpc 失败仍以 unknown 入队');
}

// B8. 空密码 → 不捕获
{
  const storage = {};
  const r = await handleCapture({ type: 'CAPTURE', username: 'u', password: '', title: 't' }, { url: 'https://x.example/' }, { storage, rpcFn: noMatch, isUnlocked: true, keyRaw });
  assert.strictEqual(r.skipped, 'no-password');
  ok('捕获：空密码不入队');
}

// ════════════════════════════════════════════════════════════════
// C. 消息契约：content CAPTURE 字段 == background 期望字段；捕获只走 sendMessage
// ════════════════════════════════════════════════════════════════
// C1. 复刻 content sendCapture：只调用 chrome.runtime.sendMessage，不发任何网络请求
{
  const messages = [];
  const network = []; // 记录任何 fetch/Image/sendBeacon 调用
  const chrome = {
    runtime: { sendMessage: (m) => messages.push(m) },
  };
  // 复刻 extension/content.js 的 sendCapture（仅 sendMessage）
  function sendCapture(cred) {
    if (!cred) return;
    // 复刻真实 content.js：域名来自 location.hostname（不是作者手写的字面量）
    const location = { hostname: 'WWW.Example.com', origin: 'https://WWW.Example.com' };
    const domain = location.hostname.toLowerCase().replace(/^www\./, '');
    chrome.runtime.sendMessage({
      type: 'CAPTURE',
      username: cred.username, password: cred.password,
      domain, url: location.origin, title: document.title || domain,
    });
  }
  // 复刻 sendCapture 只调用 chrome.runtime.sendMessage；
  // 但只有真的把网络 API 换成间谍，"无网络请求"这条断言才有意义
  const document = { title: 'Example Login' };
  const origFetch = globalThis.fetch;
  const origImage = globalThis.Image;
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.fetch = (...a) => { network.push({ fn: 'fetch', a }); return Promise.resolve({ ok: true }); };
  globalThis.Image = class { set src(v) { network.push({ fn: 'Image', a: [v] }); } };
  Object.defineProperty(globalThis, 'navigator', {
    value: { sendBeacon: (...a) => { network.push({ fn: 'sendBeacon', a }); } },
    configurable: true,
  });
  try {
    sendCapture({ username: 'alice', password: 's3cr3t!' });
  } finally {
    globalThis.fetch = origFetch;
    globalThis.Image = origImage;
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
  }

  assert.strictEqual(messages.length, 1, '只发一条 sendMessage');
  assert.strictEqual(messages[0].type, 'CAPTURE');
  assert.strictEqual(messages[0].domain, 'example.com', 'domain 小写去 www');
  assert.strictEqual(messages[0].username, 'alice');
  assert.strictEqual(messages[0].password, 's3cr3t!');
  assert.strictEqual(messages[0].url, 'https://WWW.Example.com');
  assert.strictEqual(messages[0].title, 'Example Login');
  assert.strictEqual(network.length, 0, '绝不调用 fetch/Image/sendBeacon');
  ok('消息契约：捕获只经 sendMessage（无 127.0.0.1 网络请求）');
}

// ════════════════════════════════════════════════════════════════
// D. FILL_TAB 目标解析：内容脚本必须绑发起 tab 与发起页域名；popup 才用活动页
// ════════════════════════════════════════════════════════════════
{
  // D1 内容脚本发起 + 条目在父域 → 填发起 tab，scope 为条目域
  assert.deepStrictEqual(
    resolveFillTarget({ senderTabId: 3, senderHost: 'sub.example.com', entryHost: 'example.com', activeTabId: 9, activeHost: 'other.com' }),
    { ok: true, tabId: 3, scope: 'example.com' }
  );
  // D2 内容脚本发起 + 条目在更深子域 → 拒绝（不得在父域页面填子域凭据）
  assert.strictEqual(
    resolveFillTarget({ senderTabId: 3, senderHost: 'example.com', entryHost: 'admin.example.com', activeTabId: 9, activeHost: 'example.com' }).ok,
    false
  );
  // D3 内容脚本发起 + 条目无 URL → scope 用发起页域名
  assert.deepStrictEqual(
    resolveFillTarget({ senderTabId: 3, senderHost: 'example.com', entryHost: '', activeTabId: 9, activeHost: 'other.com' }),
    { ok: true, tabId: 3, scope: 'example.com' }
  );
  // D4 popup 发起（无 sender.tab）→ 用活动页
  assert.deepStrictEqual(
    resolveFillTarget({ senderTabId: null, senderHost: '', entryHost: 'example.com', activeTabId: 9, activeHost: 'other.com' }),
    { ok: true, tabId: 9, scope: 'example.com' }
  );
  // D5 popup + 条目无 URL → 用活动页域名
  assert.deepStrictEqual(
    resolveFillTarget({ senderTabId: null, senderHost: '', entryHost: '', activeTabId: 9, activeHost: 'mail.example.com' }),
    { ok: true, tabId: 9, scope: 'mail.example.com' }
  );
  // D6 无任何可用目标 → 拒绝
  assert.strictEqual(
    resolveFillTarget({ senderTabId: null, senderHost: '', entryHost: '', activeTabId: null, activeHost: '' }).ok,
    false
  );
  ok('FILL_TAB 目标解析：内容脚本绑发起 tab/域名，popup 用活动页');
}

// ── popup 填充决策：同站直填，否则导航 ──
{
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'example.com', entryHost: 'example.com', entryUrl: 'https://example.com/login' }),
    { action: 'fill', scope: 'example.com' }
  );
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'login.example.com', entryHost: 'example.com', entryUrl: 'https://example.com/login' }),
    { action: 'fill', scope: 'example.com' }
  );
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'example.com', entryHost: 'admin.example.com', entryUrl: 'https://admin.example.com/' }),
    { action: 'navigate', scope: 'admin.example.com' },
    '父域页面：导航到条目子域'
  );
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'other.com', entryHost: 'example.com', entryUrl: 'https://example.com/login' }),
    { action: 'navigate', scope: 'example.com' }
  );
  assert.deepStrictEqual(
    planPopupFill({ activeHost: '', entryHost: 'example.com', entryUrl: 'https://example.com/login' }),
    { action: 'navigate', scope: 'example.com' }
  );
  for (const bad of ['', 'javascript:alert(1)', 'file:///C:/x', 'example.com/login']) {
    assert.deepStrictEqual(
      planPopupFill({ activeHost: 'other.com', entryHost: 'example.com', entryUrl: bad }),
      { action: 'invalid' },
      '需要导航时非 http(s) 条目网址必须拒绝: ' + bad
    );
  }
  // 同站直填只依赖域名，无 scheme 也能填
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'example.com', entryHost: 'example.com', entryUrl: 'example.com/login' }),
    { action: 'fill', scope: 'example.com' }
  );
  assert.deepStrictEqual(
    planPopupFill({ activeHost: 'other.com', entryHost: '', entryUrl: 'https://example.com/login' }),
    { action: 'invalid' }
  );
  ok('popup 填充决策：同站/子域直填，否则导航；非 http(s) 拒绝');
}

console.log(`\n全部 ${pass} 项扩展逻辑测试通过 ✅`);

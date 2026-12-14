// ============================================================================
// 端到端浏览器扩展测试（ironvault MV3 扩展）—— CDP 全自动
// ============================================================================
//
// 经 Chrome DevTools Protocol 驱动「共享调试 Chrome」（18922 端口）完整跑通：
//   ① 锁定态访问登录页 → 应显示 🔒 徽标（验证 host 锁定态也能经 query 命中明文域名索引）
//   ② 解锁 → 自动填充用户名/密码
//
// 零第三方依赖：Node 内置 WebSocket + CDP。
//
// 关于「共享 profile / 扩展加载」的关键事实（2026-07 复盘 + 2026-07-29 实测修正）：
//   - 扩展 <EXT_ID> 安装在用户的【默认 Chrome profile】
//     （...\User Data\Default）。
//   - 重要修正：本测试用的常驻调试 profile（<工作区>\mcps\chrome-devtools\profile，
//     即 launch-chrome-debug.bat 启动的 18922 共享 Chrome）【也已安装本扩展】——
//     其实测 Local Extension Settings 下存在 <EXT_ID>。
//     因此用 chrome-devtools MCP 连 18922 直接验证捕获逻辑时，扩展会自动注入，
//     【无需 --load-extension、无需另起临时 profile】。
//   - 历史坑（仅对本脚本自起的临时 profile 成立，非 18922 常驻实例）：launch bat 不带
//     --load-extension，且全新 profile 下 Chrome 会忽略该参数（日志：
//     “--load-extension is not allowed in Google Chrome, ignoring”）。本脚本为隔离性
//     仍自起【临时 profile + 独立端口 18999】加载扩展，但该路径算出的扩展 ID 是 fign…
//     （与 allowed_origins 里的 gck… 不同），故 connectNative 会失败；脚本在启动后
//     发现实际 ID，临时加入主机 manifest 的 allowed_origins（随测试结束还原）。
//   - 主机（Native Messaging）读取 config/server.json 的 vaultPath；本脚本通过
//     e2e-setup-testvault.mjs 把它指向测试库 tests/data/test-vault.enc，结束后还原。
//   - 【复用 18922 常驻实例做验证的注意点】若 vaultPath 指向真实库，捕获会写入真实库；
//     验证前应把 vaultPath 切到测试库，或验证后立即用 `node src/cli.js del` 清理条目。
//
// 前置：
//   - 调试 Chrome：本脚本自动拉起一个隔离的临时 profile Chrome（端口 18999，加载扩展）；
//     测试结束关闭。可用环境变量覆盖：IV_DEBUG_PORT / IV_CHROME_PROFILE / IV_CHROME_EXE。
//
// 用法：
//   node tests/e2e-browser.mjs
//   npm run test:e2e
// ============================================================================

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { stripJsonComments } from '../src/jsonc.js';
import { writeFileAtomicSync } from '../src/atomic-write.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// 隔离端口/Profile：不干扰用户 18922 的共享 Chrome
const DEBUG_PORT = Number(process.env.IV_DEBUG_PORT) || 18999;
const CHROME_EXE = process.env.IV_CHROME_EXE || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
// 隔离的临时 profile（默认放 <工作区>/temp，符合工作空间临时文件约定）
const PROFILE_DIR = process.env.IV_CHROME_PROFILE
  || 'E:\\WorkSpace\\temp\\pv-e2e-chrome';
// 扩展目录（经此路径 --load-extension，Chrome 计算出的 ID 见运行时发现）
const EXT_DIR = resolve(ROOT, 'extension');
const HOST_MANIFEST = resolve(ROOT, 'config', 'com.ironvault.host.json');
const SERVER_JSON = resolve(ROOT, 'config', 'server.json');
// E2E 会临时把 vaultPath 指向测试库；先保存原始内容（含 JSONC 注释），结束时原样恢复。
const SERVER_JSON_BACKUP = fs.existsSync(SERVER_JSON) ? fs.readFileSync(SERVER_JSON, 'utf8') : null;

// Quick Unlock 隔离：host 由 Chrome 拉起，拿不到本进程 env，只能临时挪走真实文件。
// 不隔离时测试库解锁会走 allowQuickUnlockSetup → Q.enable 用测试密钥覆盖真实缓存，
// 真实库之后按盐不匹配把缓存删掉（2026-12-12 实测）。子进程（setup CLI）另用 env 隔离。
const Q_POLICY = resolve(ROOT, 'config', 'quick-unlock-policy.json');
const Q_CACHE = resolve(ROOT, 'config', 'quick-unlock-cache.json');
process.env.IV_QUICK_UNLOCK_POLICY_PATH = resolve(PROFILE_DIR, 'e2e-quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = resolve(PROFILE_DIR, 'e2e-quick-unlock-cache.json');
const qStashed = [];
const fileBase = (f) => f.split(/[\\/]/).pop();

function stashQuickUnlock() {
  for (const f of [Q_POLICY, Q_CACHE]) {
    if (!fs.existsSync(f)) continue;
    try { fs.renameSync(f, f + '.e2e-stash'); qStashed.push(f); }
    catch { console.log('[e2e-browser][WARN] Quick Unlock 暂存失败:', f); }
  }
  console.log('[e2e-browser] 已暂存真实 Quick Unlock 文件:', qStashed.length, '个');
}

function restoreQuickUnlock() {
  for (const f of [Q_POLICY, Q_CACHE]) {
    const stash = f + '.e2e-stash';
    if (fs.existsSync(f)) {
      // 测试期间新生成的文件（策略已挪走，正常不会出现）挪到隔离目录保留，不删除
      const aside = resolve(PROFILE_DIR, fileBase(f) + '.e2e-leftover-' + Date.now());
      try { fs.renameSync(f, aside); console.log('[e2e-browser][WARN] 测试生成了 Quick Unlock 文件，已挪到:', aside); }
      catch { /* ignore */ }
    }
    if (fs.existsSync(stash)) {
      try { fs.renameSync(stash, f); } catch { console.log('[e2e-browser][WARN] Quick Unlock 还原失败:', f); }
    }
  }
  if (qStashed.length) console.log('[e2e-browser] 已还原真实 Quick Unlock 文件');
}
const TEST_VAULT = resolve(ROOT, 'tests', 'data', 'test-vault.enc');
const FIXTURE_PORT = 8800;
const LOGIN_URL = `http://127.0.0.1:${FIXTURE_PORT}/pv-test-login.html`;
const PW = 'test1234';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HTTP_TIMEOUT_MS = 5000; // 探测必须超时：半死监听会让轮询永久挂住
async function httpUp(p) { try { return (await fetch('http://127.0.0.1:' + DEBUG_PORT + p, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })).status > 0; } catch { return false; } }
async function getJson(p) { return (await fetch('http://127.0.0.1:' + DEBUG_PORT + p, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })).json(); }

// ── 单条 WebSocket 的极简 CDP 封装 ──
class WsCdp {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    const failAll = (why) => {
      for (const [, p] of this.pending) { try { p.rej(new Error(why)); } catch { /* ignore */ } }
      this.pending.clear();
    };
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
    // 连接断开/出错时把挂起的请求全部 reject，否则调用方会永久等待
    ws.addEventListener('close', () => failAll('CDP 连接已关闭'));
    ws.addEventListener('error', () => failAll('CDP 连接错误'));
  }
  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((res, rej) => {
      const i = ++this.id;
      const timer = setTimeout(() => {
        if (!this.pending.has(i)) return;
        this.pending.delete(i);
        rej(new Error('CDP 超时(' + timeoutMs + 'ms): ' + method));
      }, timeoutMs);
      this.pending.set(i, {
        res: (v) => { clearTimeout(timer); res(v); },
        rej: (e) => { clearTimeout(timer); rej(e); },
      });
      this.ws.send(JSON.stringify({ id: i, method, params }));
    });
  }
  async enablePageRuntime() { await this.send('Page.enable'); await this.send('Runtime.enable'); }
  async evaluate(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('evaluate: ' + JSON.stringify(r.exceptionDetails));
    return r.result && r.result.value;
  }
  async navigate(url) {
    await this.send('Page.enable');
    const r = await this.send('Page.navigate', { url });
    if (r && r.errorText) throw new Error('Page.navigate 失败: ' + r.errorText + ' url=' + url);
    return r;
  }
  // 轮询 document.readyState：不依赖 Page.lifecycleEvent（该事件需显式
  // Page.setLifecycleEventsEnabled 才会下发，旧实现因此永远等不到 load、每次白等 10 秒）
  async waitLoad(timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const st = await this.evaluate('document.readyState');
        if (st === 'complete') return true;
      } catch { /* 导航过程中执行上下文可能重建，重试 */ }
      await sleep(100);
    }
    return false;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// 创建页面：统一以 about:blank 起手，再 Page.navigate（对扩展页也适用，
// 前提是扩展已加载；这是与 chrome-devtools MCP（Puppeteer）等效的可靠路径）。
async function createPage(browser, url) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  let info;
  for (let i = 0; i < 40; i++) {
    const list = await getJson('/json/list');
    info = list.find((t) => t.id === targetId);
    if (info && info.webSocketDebuggerUrl) break;
    await sleep(200);
  }
  if (!info || !info.webSocketDebuggerUrl) throw new Error('找不到页面调试 WebSocket: ' + targetId);
  const pws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((res, rej) => { pws.addEventListener('open', res); pws.addEventListener('error', rej); });
  const page = new WsCdp(pws);
  page.targetId = targetId;
  await page.enablePageRuntime();
  await page.navigate(url);
  if (!(await page.waitLoad())) {
    throw new Error('页面加载超时（readyState 未到 complete）: ' + url);
  }
  return page;
}
async function closePage(browser, page) {
  try { page.close(); } catch { /* ignore */ }
  try { await browser.send('Target.closeTarget', { targetId: page.targetId }); } catch { /* ignore */ }
}

// 发现本扩展实际 ID：优先使用 host manifest 已登记的扩展 ID（用户环境里真实
// 安装/加载的那份，资源可访问），其次才退回 /json/list 里第一个 background.js。
// 背景：Chromium 对 --load-extension 的同一目录可能产生与已安装扩展不同的 ID
// （实测 admcc… 的 popup 页面 ERR_FILE_NOT_FOUND，而 gck… 正常且 manifest.name
// 已是本项目新版），因此不能盲取第一个 service worker。
function preferredExtensionId() {
  if (process.env.IV_EXTENSION_ID) return process.env.IV_EXTENSION_ID;
  try {
    const mf = JSON.parse(fs.readFileSync(HOST_MANIFEST, 'utf8'));
    const origin = (mf.allowed_origins || []).find((o) => o.startsWith('chrome-extension://'));
    return origin ? origin.replace('chrome-extension://', '').replace(/\/$/, '') : '';
  } catch { return ''; }
}

async function discoverExtensionId() {
  const preferred = preferredExtensionId();
  const ids = [];
  for (let i = 0; i < 50; i++) {
    const list = await getJson('/json/list');
    for (const t of list) {
      if (t.url && t.url.startsWith('chrome-extension://') && /(background\.js|service_worker\.js)/.test(t.url)) {
        const m = t.url.match(/chrome-extension:\/\/([^/]+)\//);
        if (m && !ids.includes(m[1])) ids.push(m[1]);
      }
    }
    if (preferred && ids.includes(preferred)) return preferred;
    await sleep(300);
  }
  // 50 轮都没等到首选 ID 才回退：提前 return ids[0] 会挑中别的 unpacked 扩展
  if (ids.length) return ids[0];
  // 调试：把当前所有扩展目标打印出来，便于定位
  try {
    const list = await getJson('/json/list');
    const exts = list.filter((t) => t.url && t.url.startsWith('chrome-extension://')).map((t) => t.url);
    console.log('[e2e-browser][debug] 当前扩展目标:', JSON.stringify(exts));
  } catch { /* ignore */ }
  return null;
}

// 唤醒已加载扩展的 MV3 Service Worker：SW 空闲终止后 /json/list 里只剩扩展页、
// 没有 background.js，直接判定"缺扩展"会接管重启共享 Chrome 并生成幽灵 ID（T-02）。
// 打开一次扩展页即可产生事件唤醒 SW；用完立即关闭该临时页，不留标签。
async function wakeExtensionServiceWorker(id) {
  if (!id) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${id}/popup.html`, { method: 'PUT' });
    const t = await r.json().catch(() => null);
    await sleep(1500); // 等 SW 注册出现在 /json/list
    if (t && t.id) {
      try { await fetch(`http://127.0.0.1:${PORT}/json/close/${t.id}`); } catch { /* ignore */ }
    }
    return true;
  } catch {
    return false;
  }
}

// ── 主机 manifest allowed_origins 临时扩充（测试结束还原）──
function patchHostAllowedOrigins(extId) {
  const origin = 'chrome-extension://' + extId + '/';
  const raw = fs.readFileSync(HOST_MANIFEST, 'utf8');
  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { throw new Error('host manifest 解析失败: ' + e.message); }
  const arr = Array.isArray(cfg.allowed_origins) ? cfg.allowed_origins : [];
  if (arr.includes(origin)) return { changed: false, original: raw };
  cfg.allowed_origins = [...arr, origin];
  writeFileAtomicSync(HOST_MANIFEST, JSON.stringify(cfg, null, 2) + '\n');
  return { changed: true, original: raw };
}

// ── 结果收集 ──
const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${detail ? '  → ' + detail : ''}`);
}

function readBadge(urlPart) {
  return (async () => {
    if (!chrome || !chrome.runtime) return 'NO_RUNTIME';
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url && x.url.startsWith('http://127.0.0.1') && (!urlPart || x.url.includes(urlPart)));
    if (!t) return 'NO_LOGIN_TAB';
    return await chrome.action.getBadgeText({ tabId: t.id });
  })();
}
function readInputs() {
  const ins = Array.from(document.querySelectorAll('input'));
  return JSON.stringify(ins.map((i) => ({ type: i.type, value: i.value })));
}
function unlockExpr(password) {
  return (async (pw) => {
    await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: { autoFill: true } }, (resp) => {
        const err = chrome.runtime.lastError;
        if (err || !resp || resp.ok === false) {
          reject(new Error((err && err.message) || (resp && resp.error) || 'APP_SETTINGS_SET 失败'));
        } else {
          resolve();
        }
      });
    });
    const el = document.querySelector('#password');
    const btn = document.querySelector('#unlock-btn');
    if (!el || !btn) return 'NO_ELEM';
    el.value = pw;
    btn.click();
    return 'UNLOCKED';
  })(password);
}

// ── 主流程 ──
let browserWsRaw = null;
let browser = null;
let chromeLaunchedByUs = false;
let launchedChromeChild = null;
let fixtureChild = null;
let hostPatch = null;
const pages = [];

(async () => {
  try {
    await ensureFixtureServer();
    stashQuickUnlock();             // 挪走真实 Quick Unlock 文件，避免测试库覆盖/删除真实缓存
    await setupTestVault();          // 把 host 指向测试库（写 server.json.vaultPath）
    const extId = await ensureChromeWithExtension(); // 拉起/复用 dev Chrome + 加载扩展 + 调和 allowed_origins

    const ver = await getJson('/json/version');
    browserWsRaw = new WebSocket(ver.webSocketDebuggerUrl);
    await new Promise((res, rej) => { browserWsRaw.addEventListener('open', res); browserWsRaw.addEventListener('error', rej); });
    browser = new WsCdp(browserWsRaw);
    console.log('[e2e-browser] 扩展 ID =', extId);

    // ① 确认扩展已就绪。不要 chrome.runtime.reload()：隔离 profile 里 reload
    // 已注册扩展后，后续 chrome-extension:// 页面会 ERR_BLOCKED_BY_CLIENT（实测）。
    // 扩展在浏览器启动时已从磁盘加载最新代码，host 也已在启动前指向测试库。
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const pageState = await p.evaluate('({ href: location.href, runtime: typeof chrome !== "undefined" && !!chrome.runtime })');
      console.log('[e2e-browser] 扩展页状态:', JSON.stringify(pageState));
      if (!pageState || !pageState.runtime) {
        throw new Error('扩展页不可用（chrome.runtime 缺失）: ' + JSON.stringify(pageState));
      }
      await closePage(browser, p);
    }

    // ② 锁定态：访问登录页（不解锁）
    const loginPage = await createPage(browser, LOGIN_URL);
    pages.push(loginPage);
    console.log('[e2e-browser] 锁定态访问登录页，等待 DETECT + query...');
    await sleep(5000);

    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const lockedBadge = await p.evaluate(`(${readBadge.toString()})('pv-test-login.html')`);
      check('锁定态徽标为 🔒（提示解锁以自动填充）', lockedBadge === '🔒', `badge=${JSON.stringify(lockedBadge)}`);
      await closePage(browser, p);
    }

    // ③ 解锁 + 自动填充
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const unlockRes = await p.evaluate(`(${unlockExpr.toString()})(${JSON.stringify(PW)})`);
      check('popup 解锁调用成功', unlockRes === 'UNLOCKED', `res=${JSON.stringify(unlockRes)}`);
      // 解锁面板切换与列表渲染是异步的（UNLOCK 返回后 loadEntries 才执行）
      for (let i = 0; i < 40; i++) {
        const ready = await p.evaluate(`!document.querySelector('#entries-panel').classList.contains('hidden')`);
        if (ready) break;
        await sleep(250);
      }
      const tabState = await p.evaluate(`(() => {
        const ep = document.querySelector('#entries-panel');
        const vis = (s) => { const el = document.querySelector(s); return el ? getComputedStyle(el).display !== 'none' : null; };
        return {
          hidden: ep.classList.contains('hidden'),
          tab: ep.dataset.tab,
          tabs: ep.querySelectorAll('[role="tab"]').length,
          overview: vis('#overview-panel'),
          vault: vis('#vault-panel'),
          search: !!document.querySelector('#search'),
          entryUrl: (document.querySelector('#entry-list .entry-url') || {}).textContent || '',
        };
      })()`);
      check('解锁后默认停在安全概况（四标签，列表不展开）',
        tabState && !tabState.hidden && tabState.tab === 'overview' && tabState.tabs === 4
          && tabState.overview === true && tabState.vault === false && tabState.search === true,
        JSON.stringify(tabState));
      check('密码库条目显示网址', /127\.0\.0\.1:8800/.test(tabState.entryUrl), `url=${JSON.stringify(tabState.entryUrl)}`);
      const searchState = await p.evaluate(`(() => {
        const s = document.querySelector('#search');
        s.value = 'testuser';
        s.dispatchEvent(new Event('input', { bubbles: true }));
        const ep = document.querySelector('#entries-panel');
        return {
          tab: ep.dataset.tab,
          visible: [...document.querySelectorAll('#entry-list .entry')].filter((e) => getComputedStyle(e).display !== 'none').length,
        };
      })()`);
      check('搜索即跳转密码库并筛选', searchState && searchState.tab === 'vault' && searchState.visible >= 1, JSON.stringify(searchState));
      await closePage(browser, p);
    }
    await sleep(1500);

    // 重新加载登录页触发解锁态 autoFill
    await loginPage.navigate(LOGIN_URL);
    // 固定 sleep 在高负载机器上会让页面/内容脚本未就绪 → 读回空值误判；等导航真正完成
    await loginPage.waitLoad();
    console.log('[e2e-browser] 解锁态重新加载登录页，等待自动填充...');
    await sleep(1500);

    const inputs = await loginPage.evaluate(`(${readInputs.toString()})()`);
    let parsed = [];
    try { parsed = JSON.parse(inputs); } catch { /* ignore */ }
    const user = parsed.find((i) => i.type === 'text');
    const pass = parsed.find((i) => i.type === 'password');
    check('自动填充用户名 = testuser', user && user.value === 'testuser', `value=${user && user.value}`);
    check('自动填充密码 = TestPw!2026', pass && pass.value === 'TestPw!2026', `value=${pass && pass.value}`);
    const overlayState = await loginPage.evaluate(`(async () => {
      const u = document.querySelector('input[name="username"]');
      if (!u) return { exists: false, text: '', items: 0, reason: 'NO_INPUT' };
      // 每轮重新聚焦再查：宿主/扩展刚启动时首次 CONTENT_QUERY 可能失败，
      // 真实用户会重新聚焦，测试也照此重试，避免把瞬时失败当成产品缺陷（T-03）
      for (let i = 0; i < 20; i++) {
        u.blur();
        u.focus();
        await new Promise((r) => setTimeout(r, 250));
        const el = document.querySelector('#pv-acct-overlay');
        if (el) return { exists: true, text: el.textContent, items: el.querySelectorAll('.pv-item').length };
      }
      return { exists: false, text: '', items: 0, reason: 'TIMEOUT' };
    })()`);
    check('浮层仅显示账号名（不含标题）',
      overlayState && overlayState.exists && overlayState.items === 1 && overlayState.text.trim() === 'testuser',
      JSON.stringify(overlayState));
    if (!(overlayState && overlayState.exists)) {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const diag = await p.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('pv-test-login.html'));
        let detect = 'NO_TAB';
        if (t) {
          try { detect = JSON.stringify(await chrome.tabs.sendMessage(t.id, { type: 'DETECT' })); }
          catch (e) { detect = 'SEND_FAIL: ' + e.message; }
        }
        let query = 'NO_QUERY';
        try { query = JSON.stringify(await chrome.runtime.sendMessage({ type: 'CONTENT_QUERY', domain: '127.0.0.1' })); }
        catch (e) { query = 'QUERY_FAIL: ' + e.message; }
        return JSON.stringify({ detect, query });
      })()`);
      console.log('[e2e-browser][overlay-diag]', diag);
      await closePage(browser, p);
    }
    {
      // localhost 与测试条目域名（127.0.0.1）不同，属于“无保存账号”分支
      const noAcctPage = await createPage(browser, `http://localhost:${FIXTURE_PORT}/pv-test-login.html`);
      pages.push(noAcctPage);
      await sleep(1200);
      // 主世界只能观察浮层是否存在：__pvContentLoaded 打在隔离世界，主世界读不到（T-01）
      const noAcctExists = await noAcctPage.evaluate(`(async () => {
        const u = document.querySelector('input[name="username"]');
        if (u) u.focus();
        await new Promise((r) => setTimeout(r, 800));
        return !!document.querySelector('#pv-acct-overlay');
      })()`);
      // 正证：回到扩展上下文，经 chrome.scripting.executeScript 读隔离世界的注入标记
      // （与 background.js 的孤儿自愈探测同款 API，默认就在隔离世界执行）
      const probePage = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(probePage);
      const injected = await probePage.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => x.url && x.url.includes('localhost:${FIXTURE_PORT}/pv-test-login.html'));
        if (!t) return 'NO_TAB';
        try {
          const [r] = await chrome.scripting.executeScript({
            target: { tabId: t.id },
            func: () => (globalThis.__pvContentLoaded === true),
          });
          return r && r.result === true ? 'ALIVE' : 'NEW';
        } catch (e) { return 'ERR:' + e.message; }
      })()`);
      check('无保存账号时不出现浮层提示', injected === 'ALIVE' && noAcctExists === false, JSON.stringify({ injected, exists: noAcctExists }));
      await closePage(browser, probePage);
      await closePage(browser, noAcctPage);
    }

    // ④ 解锁态徽标应为匹配数量 "1"
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const unlockBadge = await p.evaluate(`(${readBadge.toString()})('pv-test-login.html')`);
      check('解锁态徽标为匹配数量 "1"', unlockBadge === '1', `badge=${JSON.stringify(unlockBadge)}`);
      await closePage(browser, p);
    }

    // ⑤ 捕获回归：非标准登录按钮（<div role=null>，文字「登 录」带空格）
    //    建模真实 SPA（宏工OA）登录页，覆盖 content.js click 兜底识别非标准按钮。
    //    见 tests/test-content-click.mjs 用例8 与 project_pv_e2e_target_oa.md。
    //    先清空 pendingCaptures：上一轮测试遗留的同域同账号待存项会触发去重，
    //    导致本轮捕获不进队列、徽标不更新（测试隔离）。
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      // 只在隔离 profile 下清队列：IV_CHROME_PROFILE 可能指向用户真实 profile，清空会毁掉真实待存项
      const isolated = /pv-e2e-chrome|[\\/]temp[\\/]|[\\/]tmp[\\/]/i.test(String(PROFILE_DIR));
      if (isolated) {
        await p.evaluate(`(async () => { await chrome.storage.local.set({ pendingCaptures: [] }); return true; })()`);
      } else {
        console.log('[e2e-browser] 非隔离 profile：跳过清空 pendingCaptures（避免破坏真实队列；若因去重导致捕获失败，属预期告警）');
      }
      await closePage(browser, p);
    }
    {
      // 先关掉前面的登录页，避免 readBadge 命中同域另一 tab（徽标按 127.0.0.1 首个 tab 读取）
      await closePage(browser, loginPage);
      const DIVBTN_URL = `http://127.0.0.1:${FIXTURE_PORT}/pv-test-login-divbtn.html`;
      const capPage = await createPage(browser, DIVBTN_URL);
      pages.push(capPage);
      // createPage 只等 load 事件；content.js 在 document_idle（load 之后）才注册
      // 捕获监听——立刻派发点击会静默丢失（autoFill 是 SW 侧带重试的，徽标 "1" 仍
      // 正常，更具迷惑性）。等 content.js 就绪再填表点击。
      await sleep(1200);
      console.log('[e2e-browser] 非标准按钮页填表并点 <div> 登录按钮，等待捕获...');
      // 模拟用户填表（写入 value + 触发 input 事件，供 content.js 预存 lastKnownCreds）。
      // 密码必须与库中不同：同密码是 mode='same' 幂等丢弃（不弹 ?），改密码才是 mode='changed' 入队。
      await capPage.evaluate(`(() => {
        const u = document.querySelector('input[name="username"]');
        const p = document.querySelector('input[name="password"]');
        const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
        set(u, 'testuser'); set(p, 'TestPw!2026-CHANGED');
        const btn = document.querySelector('.login-btn');
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()`);
      // 捕获经「成功确认 + 消息往返」才置 ?，固定 sleep 在机器繁忙时会误判
      // （真机复现：2026-09-11 高负载下 2s 内未完成 → badge 停在 "1"）。改轮询等待。
      {
        const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
        pages.push(p);
        const capBadge = await p.evaluate(`(async () => {
          for (let i = 0; i < 30; i++) {
            const tabs = await chrome.tabs.query({});
            const t = tabs.find((x) => x.url && x.url.includes('pv-test-login-divbtn'));
            if (t) {
              const r = await chrome.action.getBadgeText({ tabId: t.id });
              const text = typeof r === 'string' ? r : (r && r.text);
              if (text === '?') return '?';
            }
            await new Promise((res) => setTimeout(res, 500));
          }
          return 'TIMEOUT';
        })()`);
        check('非标准按钮页捕获 → 徽标变 ?（待保存）', capBadge === '?', `badge=${JSON.stringify(capBadge)}`);
        if (capBadge !== '?') {
          const diag = await p.evaluate(`(async () => {
            const tabs = await chrome.tabs.query({});
            const t = tabs.find((x) => x.url && x.url.includes('pv-test-login-divbtn'));
            let detect = 'NO_TAB';
            if (t) { try { detect = JSON.stringify(await chrome.tabs.sendMessage(t.id, { type: 'DETECT' })); } catch (e) { detect = 'SEND_FAIL: ' + e.message; } }
            const caps = (await chrome.storage.local.get('pendingCaptures')).pendingCaptures;
            const badge = t ? await chrome.action.getBadgeText({ tabId: t.id }) : '';
            return JSON.stringify({ detect, caps, badge, tabUrl: t && t.url });
          })()`);
          console.log('[e2e-browser][diag] 捕获失败现场:', diag);
        }
        // 重新打开 popup，确认改密捕获在「待保存」区显示“更新”
        await p.navigate(`chrome-extension://${extId}/popup.html`);
        await sleep(600);
        await p.evaluate(`(${unlockExpr.toString()})(${JSON.stringify(PW)})`);
        for (let i = 0; i < 40; i++) {
          const ready = await p.evaluate(`!document.querySelector('#entries-panel').classList.contains('hidden')`);
          if (ready) break;
          await sleep(250);
        }
        const pendingState = await p.evaluate(`(() => {
          const panel = document.querySelector('#pending-panel');
          const list = document.querySelector('#pending-list');
          return {
            visible: !!panel && !panel.classList.contains('hidden'),
            text: list ? list.textContent : '',
            badge: (document.querySelector('#tab-pending-count') || {}).textContent,
          };
        })()`);
        check('改密捕获后在待保存区显示「更新」',
          pendingState && pendingState.visible && /更新/.test(pendingState.text) && /testuser/.test(pendingState.text),
          JSON.stringify(pendingState));
        await closePage(browser, p);
      }
      await closePage(browser, capPage);
    }

    // ⑥ AC-31：无 chrome.sidePanel 的浏览器 → 解锁窗口内不得出现「打开侧边栏」按钮
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      await p.send('Page.addScriptToEvaluateOnNewDocument', {
        source: 'try { delete chrome.sidePanel; } catch (e) {}',
      });
      await p.navigate(`chrome-extension://${extId}/popup.html`);
      await sleep(800);
      const st = await p.evaluate(`(() => {
        const btn = document.querySelector('#open-panel-btn');
        const vis = btn ? getComputedStyle(btn).display !== 'none' && !btn.classList.contains('hidden') : false;
        return JSON.stringify({ hasApi: typeof chrome.sidePanel, btnVisible: vis });
      })()`);
      let s = {};
      try { s = JSON.parse(st); } catch { /* ignore */ }
      check('AC-31 屏蔽 sidePanel：窗口内不显示「打开侧边栏」按钮', s.hasApi === 'undefined' && s.btnVisible === false, JSON.stringify(s));
      await closePage(browser, p);
    }

    // ⑦ AC-39：IFCOS 类镜像页（浏览器级复刻，非真实站点）
    //    可见 text 密码框 + 0×0 password 镜像；开自动填充与自动登录 →
    //    密码填入可见框并同步镜像、用户名不误填、按按钮提交一次
    {
      const p = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p);
      const origJson = await p.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_GET' })))()`);
      let orig = {};
      try { orig = JSON.parse(origJson).values || {}; } catch { /* ignore */ }
      await p.evaluate(`(async () => { await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: { autoFill: true, autoSubmit: true } }); return true; })()`);
      await closePage(browser, p);

      const pg = await createPage(browser, `http://127.0.0.1:${FIXTURE_PORT}/pv-test-login-mirror.html`);
      pages.push(pg);
      await pg.waitLoad();
      await sleep(2500);
      const st = await pg.evaluate(`(() => {
        const u = document.getElementById('loginName');
        const t = document.getElementById('t_password');
        const m = document.getElementById('password');
        return JSON.stringify({
          u: u.value, t: t.value, m: m.value,
          clicks: window.__clicks || 0, submits: window.__submits || 0,
        });
      })()`);
      let s = {};
      try { s = JSON.parse(st); } catch { /* ignore */ }
      check('AC-39 镜像页复刻：密码入可见框并同步镜像、用户名不误填、按按钮提交一次',
        s.u === 'testuser' && s.t === 'TestPw!2026' && s.m === 'TestPw!2026' && s.clicks === 1,
        JSON.stringify(s));
      await closePage(browser, pg);

      // ⑦b AC-39 真机形态：镜像 display:none（旧候选池会漏掉），页面自身不做同步
      const pgHidden = await createPage(browser, `http://127.0.0.1:${FIXTURE_PORT}/pv-test-login-mirror-hidden.html`);
      pages.push(pgHidden);
      await pgHidden.waitLoad();
      await sleep(2500);
      const stHidden = await pgHidden.evaluate(`(() => {
        const u = document.getElementById('loginName');
        const t = document.getElementById('t_password');
        const m = document.getElementById('password');
        return JSON.stringify({
          u: u.value, t: t.value, m: m.value,
          mVisible: m.getClientRects().length > 0,
          clicks: window.__clicks || 0,
        });
      })()`);
      let sHidden = {};
      try { sHidden = JSON.parse(stHidden); } catch { /* ignore */ }
      check('AC-39 display:none 镜像：密码进可见框且镜像同步、按按钮提交一次',
        sHidden.t === 'TestPw!2026' && sHidden.m === 'TestPw!2026' && sHidden.mVisible === false && sHidden.clicks === 1,
        JSON.stringify(sHidden));
      await closePage(browser, pgHidden);

      // ⑧ AC-09：两开关都关（autoFill 关；快速解锁在 e2e 期间已被 stash，等价未启用）
      //    → 匹配页加载不自动动作：不填值、不弹浮层、不新开窗口
      const p2 = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p2);
      await p2.evaluate(`(async () => { await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: { autoFill: false } }); return true; })()`);
      const winBefore = await p2.evaluate(`(async () => (await chrome.windows.getAll({})).length)()`);
      await closePage(browser, p2);

      const pg2 = await createPage(browser, LOGIN_URL);
      pages.push(pg2);
      await pg2.waitLoad();
      await sleep(2500);
      const st2 = await pg2.evaluate(`(() => {
        const u = document.querySelector('input[name="username"]');
        const pw = document.querySelector('input[name="password"]');
        return JSON.stringify({ u: u ? u.value : null, p: pw ? pw.value : null, overlay: !!document.querySelector('#pv-acct-overlay') });
      })()`);
      let s2 = {};
      try { s2 = JSON.parse(st2); } catch { /* ignore */ }
      const p3 = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p3);
      const winAfter = await p3.evaluate(`(async () => (await chrome.windows.getAll({})).length)()`);
      await closePage(browser, p3);
      check('AC-09 两开关都关：不自动填充、不弹浮层、不新开窗口',
        s2.u === '' && s2.p === '' && s2.overlay === false && winAfter === winBefore,
        JSON.stringify({ ...s2, winBefore, winAfter }));
      await closePage(browser, pg2);

      // 还原设置（只动过 autoFill，autoSubmit 已还原在 orig 里同样恢复）
      const p4 = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(p4);
      await p4.evaluate(`(async () => { await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: ${JSON.stringify({
        autoFill: !!orig.autoFill, autoSubmit: !!orig.autoSubmit,
      })} }); return true; })()`);
      await closePage(browser, p4);
      console.log('[e2e-browser] 已还原应用设置', JSON.stringify({ autoFill: !!orig.autoFill, autoSubmit: !!orig.autoSubmit }));
    }

    // ⑨ AC-23（前半）：只开自动填充（快速解锁在 e2e 期间已 stash → 未启用）
    //    锁定态加载匹配页 → 自动开解锁窗口；刷新同一个 tab → 聚焦已有窗口、不新开
    {
      const ctl = await createPage(browser, `chrome-extension://${extId}/popup.html`);
      pages.push(ctl);
      const origJson = await ctl.evaluate(`(async () => JSON.stringify(await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_GET' })))()`);
      let orig = {};
      try { orig = JSON.parse(origJson).values || {}; } catch { /* ignore */ }
      await ctl.evaluate(`(async () => {
        await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: { autoFill: true } });
        const ws = await chrome.windows.getAll({});
        for (const w of ws) if (w.type === 'popup') { try { await chrome.windows.remove(w.id); } catch (e) {} }
        await chrome.runtime.sendMessage({ type: 'LOCK' });
        return true;
      })()`);
      const winIds = async () => ctl.evaluate(`(async () => JSON.stringify((await chrome.windows.getAll({})).filter((w) => w.type === 'popup').map((w) => w.id)))()`);

      const pg = await createPage(browser, LOGIN_URL);
      pages.push(pg);
      await pg.waitLoad();
      await sleep(3500);
      const ids1 = await winIds();
      await pg.navigate(LOGIN_URL);
      await pg.waitLoad();
      await sleep(3500);
      const ids2 = await winIds();
      let a = [], b = [];
      try { a = JSON.parse(ids1); b = JSON.parse(ids2); } catch { /* ignore */ }
      check('AC-23 锁定态加载匹配页自动开解锁窗口，刷新后聚焦同一窗口不新开',
        a.length === 1 && b.length === 1 && a[0] === b[0],
        JSON.stringify({ first: ids1, second: ids2 }));

      // AC-23 后半：在解锁窗口内用「可信点击」点解锁 → 打开侧边栏并关闭解锁窗口
      // （sidePanel.open 需要用户手势；Runtime.evaluate 的 click() 不算手势，必须走 Input 事件）
      {
        const list = await getJson('/json/list');
        const winTarget = list.find((t) => t.url && t.url.includes('popup.html?intent='));
        let closed = false;
        let panelOk = false;
        if (winTarget) {
          const wp = new WsCdp(new WebSocket(winTarget.webSocketDebuggerUrl));
          await new Promise((res, rej) => {
            wp.ws.addEventListener('open', res);
            wp.ws.addEventListener('error', rej);
          });
          await wp.enablePageRuntime();
          const rectJson = await wp.evaluate(`(() => {
            const el = document.querySelector('#password');
            if (el) el.value = ${JSON.stringify(PW)};
            const btn = document.querySelector('#unlock-btn');
            if (!btn) return 'NO_BTN';
            const r = btn.getBoundingClientRect();
            return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
          })()`);
          if (rectJson && rectJson !== 'NO_BTN') {
            let r = null;
            try { r = JSON.parse(rectJson); } catch { /* ignore */ }
            if (r) {
              for (const type of ['mousePressed', 'mouseReleased']) {
                await wp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
              }
            }
          }
          for (let i = 0; i < 30; i++) {
            const ids = JSON.parse(await winIds());
            const nowList = await getJson('/json/list');
            const panelTarget = nowList.find(
              (t) => t.type === 'page' && /popup\.html(\?|$)/.test(t.url || '') && t.id !== winTarget.id && t.id !== ctl.targetId
            );
            closed = ids.length === 0;
            panelOk = !!panelTarget;
            if (closed && panelOk) break;
            await sleep(400);
          }
          try { wp.close(); } catch { /* ignore */ }
        }
        check('AC-23 窗口内解锁后打开侧边栏并关闭解锁窗口', closed && panelOk, JSON.stringify({ closed, panelOk }));
      }
      await closePage(browser, pg);

      // 还原设置并关闭测试窗口
      await ctl.evaluate(`(async () => {
        await chrome.runtime.sendMessage({ type: 'APP_SETTINGS_SET', patch: ${JSON.stringify({ autoFill: !!orig.autoFill })} });
        const ws = await chrome.windows.getAll({});
        for (const w of ws) if (w.type === 'popup') { try { await chrome.windows.remove(w.id); } catch (e) {} }
        return true;
      })()`);
      await closePage(browser, ctl);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\n[e2e-browser] ${results.length - failed.length}/${results.length} 项通过`);
    process.exitCode = failed.length === 0 ? 0 : 1;
  } catch (e) {
    console.error('[e2e-browser] 运行失败:', e.message);
    process.exitCode = 1;
  } finally {
    for (const p of pages) { try { await closePage(browser, p); } catch { /* ignore */ } }
    if (chromeLaunchedByUs) {
      try { if (browser) await browser.send('Browser.close'); } catch { /* ignore */ }
      try { if (launchedChromeChild) launchedChromeChild.kill('SIGKILL'); } catch { /* ignore */ }
      console.log('[e2e-browser] 已关闭自动拉起的调试 Chrome');
    }
    if (browserWsRaw) try { browserWsRaw.close(); } catch { /* ignore */ }
    if (fixtureChild) { try { fixtureChild.kill(); } catch { /* ignore */ } }
    // 还原主机 manifest（移除临时加入的 allowed_origins）
    if (hostPatch && hostPatch.changed) {
      try { writeFileAtomicSync(HOST_MANIFEST, hostPatch.original); console.log('[e2e-browser] 已还原主机 manifest allowed_origins'); } catch { /* ignore */ }
    }
    // 还原 server.json：优先恢复原始内容（保留 JSONC 注释与其他字段）
    try {
      if (SERVER_JSON_BACKUP !== null) {
        writeFileAtomicSync(SERVER_JSON, SERVER_JSON_BACKUP);
        console.log('[e2e-browser] 已恢复 server.json 原始内容');
      } else if (fs.existsSync(SERVER_JSON)) {
        // 测试前就没有 server.json：不能留一个测试新建的配置在仓库里（用户从未有过）
        // 用重命名挪到隔离 profile 目录保留，既不删除也不污染 config/
        const aside = PROFILE_DIR + '\\server-json-e2e-' + Date.now() + '.json';
        try { fs.renameSync(SERVER_JSON, aside); console.log('[e2e-browser] server.json 测试前不存在，已把测试新建的文件挪到:', aside); }
        catch { console.log('[e2e-browser][WARN] server.json 测试前不存在，但挪走失败，请手工检查'); }
      }
      killStaleHosts(); // 摆脱仍在服务测试库的 host，用户下次操作按真实库重拉
      restoreQuickUnlock(); // 还原真实 Quick Unlock 策略/缓存
    } catch { /* ignore */ }
  }
})();

async function probeOk(url) {
  // 服务未起时 fetch 会直接拒绝（ECONNREFUSED），必须捕获视为"未运行"，
  // 否则首探即把主流程炸掉，自启动逻辑永远走不到（真机复现：18722 e2e "fetch failed"）
  try { return (await fetch(url)).status === 200; } catch { return false; }
}

async function ensureFixtureServer() {
  if (await probeOk(LOGIN_URL)) {
    console.log('[e2e-browser] fixture 服务已在 8800 运行，复用');
    return;
  }
  console.log('[e2e-browser] 启动 fixture 服务 (8800)...');
  fixtureChild = spawn(process.execPath, ['tests/serve-fixture.mjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env } });
  for (let i = 0; i < 40; i++) { if (await probeOk(LOGIN_URL)) return; await sleep(300); }
  throw new Error('fixture 服务启动失败');
}

// e2e 改写 server.json 指向测试库，但已运行的 NM host 进程在启动时就读完了配置，
// 会继续服务旧库——真实库里若存在同 domain+username 且密码相同的条目，捕获被判
// 'same' 静默丢弃，徽标永不变 ?（真机复现 2026-09-14）。杀掉过期 host，
// 下次 rpc 用新配置重拉；e2e 结束还原配置后同样清理，避免残留测试库连接。
function killStaleHosts() {
  try {
    const ps = 'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Where-Object { $_.CommandLine -match \'native-host.mjs\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }';
    spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'ignore' });
  } catch { /* 无进程/非 Windows 环境忽略 */ }
}

async function setupTestVault() {
  console.log('[e2e-browser] 准备测试库（e2e-setup-testvault.mjs）...');
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['tests/e2e-setup-testvault.mjs'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env } });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('setup 失败 code=' + code))));
  });
  killStaleHosts();
}

// 拉起（或复用）dev profile Chrome，加载扩展，并调和主机 allowed_origins。
// 返回本扩展的实际 ID。
async function ensureChromeWithExtension() {
  // 处理已有 18922：若已运行但缺扩展，则接管重启
  const launchArgs = [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    `--load-extension=${EXT_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];

  async function launch() {
    const child = spawn(CHROME_EXE, launchArgs, { detached: true, stdio: 'ignore' });
    chromeLaunchedByUs = true;
    launchedChromeChild = child;
    for (let i = 0; i < 50; i++) { if (await httpUp('/json/version')) return; await sleep(300); }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error('调试 Chrome 启动失败（端口 18922 未就绪）');
  }

  // 若已运行：先看扩展是否就绪（已加载且 ID 在 allowed_origins）
  if (await httpUp('/json/version')) {
    let id0 = await discoverExtensionId();
    if (!id0) {
      // SW 可能已空闲终止：先唤醒再重新发现，避免误判缺扩展而接管重启（T-02）
      const expected = preferredExtensionId();
      if (expected) {
        console.log(`[e2e-browser] 未发现 SW target，尝试打开扩展页唤醒（${expected}）…`);
        await wakeExtensionServiceWorker(expected);
        id0 = await discoverExtensionId();
      }
    }
    if (id0) {
      const mf = JSON.parse(fs.readFileSync(HOST_MANIFEST, 'utf8'));
      const ok = Array.isArray(mf.allowed_origins) && mf.allowed_origins.includes('chrome-extension://' + id0 + '/');
      if (ok) { console.log('[e2e-browser] 复用已运行的 18922（扩展已就位）'); return id0; }
    }
    // 运行着但缺扩展/缺授权 → 接管重启
    console.log('[e2e-browser] 18922 已运行但缺扩展或授权，接管重启...');
    try { const b = new WebSocket((await getJson('/json/version')).webSocketDebuggerUrl); await new Promise((r) => b.addEventListener('open', r)); await new Promise((r, rej) => { const c = new WsCdp(b); c.send('Browser.close').then(r, rej); }); } catch { /* ignore */ }
    try { launchedChromeChild && launchedChromeChild.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(1000);
  }

  await launch();
  const id = await discoverExtensionId();
  if (!id) throw new Error('扩展加载失败：未在 /json/list 发现 background.js');

  // 调和 allowed_origins：把实际 ID 临时加入（测试结束还原）。
  // 不需要重启 Chrome：扩展 reload 后新 SW 会重新 connectNative，此时 host manifest
  // 已含该来源即可通过校验。旧实现 kill('SIGKILL') + 二次 launch 在 Windows 下
  // 无法可靠关闭 detached 的 Chrome 进程树，反而会出现 popup 页面 ERR_FILE_NOT_FOUND。
  hostPatch = patchHostAllowedOrigins(id);
  if (hostPatch.changed) {
    console.log('[e2e-browser] 已将实际扩展 ID 临时加入主机 allowed_origins，正在 reload 扩展使新 SW 生效…');
    // 只改 manifest 不 reload 的话，已加载的 SW 仍按旧清单 connectNative（报 Specified native messaging host not found）
    try {
      const list = await getJson('/json/list');
      const t = list.find((x) => (x.url || '').startsWith('chrome-extension://' + id + '/'));
      if (t && t.webSocketDebuggerUrl) {
        const w = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => { w.addEventListener('open', r); w.addEventListener('error', () => j(new Error('ws error'))); });
        const c = new WsCdp(w);
        await c.send('Runtime.evaluate', { expression: 'chrome.runtime.reload()', returnByValue: true }).catch(() => {});
        try { w.close(); } catch { /* ignore */ }
        await sleep(1500); // 等新 SW 注册
      } else {
        console.log('[e2e-browser][WARN] 未找到扩展目标，跳过 reload（若后续 RPC 失败请手工重载扩展）');
      }
    } catch (e) {
      console.log('[e2e-browser][WARN] reload 扩展失败:', e.message);
    }
  }
  return id;
}

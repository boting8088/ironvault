// MV3 service worker：监听页面加载，经 Native Messaging 主机按域名匹配并填充登录表单。
// 后端已改为 Chrome Native Messaging 主机（无 HTTP 服务），本文件不再有任何 fetch 调用。

import { rpc } from './rpc.js';
import { genSessionKeyRaw, encryptWithKeyRaw, decryptWithKeyRaw } from './capture-crypto.js';
import { resolveFillTarget, planPopupFill } from './fill-target.js';
import { decideAutoAction, attemptKey, isQuickUnlockUsable, accountSummaries } from './auto-unlock-policy.js';

// 取当前域名（去掉 www. 前缀以便匹配）。非 http/https 返回空串。
// ── 作用域（与 src/url.js 的方案 B 同一口径）──
// 作用域＝host 或 host:port；http=80 / https=443 视为默认端口省略成 host。
// 这样同主机多套系统（https://host 与 https://host:11443）不会互串；
// 只写主机名的条目仍只匹配默认端口。
const DEFAULT_PORT_BY_PROTOCOL = { 'http:': '80', 'https:': '443' };

function parseUrlLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.hostname) return u;
  } catch { /* 无 scheme */ }
  try {
    const u = new URL('https://' + s);
    if (u.hostname) return u;
  } catch { /* 解析失败 */ }
  return null;
}

// 取当前页作用域。非 http/https 返回空串。
function getDomain(url) {
  const u = parseUrlLoose(url);
  if (!u || !/^https?:$/.test(u.protocol)) return '';
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!host) return '';
  const port = u.port || '';
  const def = DEFAULT_PORT_BY_PROTOCOL[u.protocol] || '';
  return !port || port === def ? host : `${host}:${port}`;
}

// 从 content script 上报的 sender.url 推导作用域。
// 安全校验口径：不信任消息体里的 msg.domain/msg.url（页面可控），只信 sender。
function senderHostOf(sender) {
  const u = sender && (sender.url || sender.origin || '');
  return u ? getDomain(u) : '';
}

// 条目 url → 作用域：兼容无 scheme 的写法（如 "github.com/login" 或 "host:8443/x"）
function entryDomain(url) {
  if (!url) return '';
  const scoped = getDomain(url);
  if (scoped) return scoped;
  const raw = String(url).trim().toLowerCase().split(/[/?#]/)[0];
  const m = /^([^:]+)(?::(\d+))?$/.exec(raw);
  if (!m) return '';
  const host = m[1].replace(/^www\./, '');
  return m[2] ? `${host}:${m[2]}` : host;
}

function splitScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s) return { host: '', port: '' };
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: '' };
  return { host: s.slice(0, i), port: s.slice(i + 1) };
}

// 严格点分层级比较（与后端 engine 一致）：判断 a 是否为 b 的子域，每级完整标签
function isSubdomainOf(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

// 填充方向与 autoFill 保持一致：页面作用域必须是条目作用域本身或其子域，且端口一致。
// 反向（页面是条目的父域/异端口）不投递，避免子域条目的凭据落到父域页面。
function hostWithin(host, scope) {
  const p = splitScope(host);
  const e = splitScope(scope);
  if (!p.host || !e.host) return false;
  if (p.port !== e.port) return false;
  return p.host === e.host || isSubdomainOf(p.host, e.host);
}

// 解锁态：内存变量 + storage.local 标记（绝不存主密码）。
// popup 解锁成功后置 unlocked:true；锁定后移除。两者一致即视为已解锁。
let unlocked = false;
// 初始化是异步的：在它落定前触发的事件（tabs.onUpdated / checkAutoLock 等）
// 会把已解锁误判成未解锁（假 🔒 徽标 + 跳过自动填充）。
// 保留初始化 promise，消费 unlocked 的地方先 await 它。
const unlockedReady = (async () => {
  const { unlocked: flag } = await chrome.storage.local.get('unlocked');
  unlocked = !!flag;
})();

// ─────────────────────────────────────────────────────────────
// frame 定向填充（安全改造）
// 旧实现 chrome.tabs.sendMessage(tabId, {password...}) 不带 frameId，凭据会广播到
// 标签页内所有 frame（all_frames:true + <all_urls>），跨域 iframe 建隐藏密码框即可
// 被动接收并读取顶级站点凭据。新协议：
//   1) background 广播无敏感的 DISCOVER {fillId, domain}
//   2) 含密码框且域名层级匹配的 frame 回报 FILL_FRAME（background 按 sender.frameId/
//      sender.url 二次校验后才收录）
//   3) background 仅向收录的 frame 定向投递 FILL（凭据只进匹配 frame 的隔离世界）
// ─────────────────────────────────────────────────────────────
const pendingDiscovers = new Map(); // fillId -> { tabId, domain, frames:Set, timer }

// 单轮发现+投递：等 400ms 收集匹配 frame，再逐 frame 发 FILL
function fillOnce(tabId, domain, creds) {
  return new Promise((resolve) => {
    // fillId 必须不可猜：顺序计数器会让同源 iframe 猜到 id 后自己订阅到含凭据的 FILL
    const fillId = 'fill-' + crypto.randomUUID();
    const frames = new Set();
    const state = { tabId, domain, frames, timer: null };
    pendingDiscovers.set(fillId, state);
    state.timer = setTimeout(async () => {
      pendingDiscovers.delete(fillId);
      if (!frames.size) return resolve(false); // 本轮无可填 frame（SPA 未就绪，交给外层重试）
      let ok = false;
      for (const frameId of frames) {
        try {
          const resp = await chrome.tabs.sendMessage(tabId, {
            type: 'FILL',
            domain,
            username: creds.username,
            password: creds.password,
            totp: creds.totp,
            // 填充后自动登录开关（默认关闭）；content 侧负责提交与防重复
            autoSubmit: appSettings.autoSubmit === true,
          }, { frameId });
          if (resp && resp.success) ok = true;
        } catch { /* frame 已销毁，跳过 */ }
      }
      resolve(ok);
    }, 400);
    // 发现广播不含凭据；无接收方时 Chrome 置 lastError，吞掉交给外层重试
    try {
      chrome.tabs.sendMessage(tabId, { type: 'DISCOVER', fillId, domain }, () => void chrome.runtime.lastError);
    } catch { pendingDiscovers.delete(fillId); resolve(false); }
  });
}

// SPA 页面 content script 注入时机不稳，按指数退避重试，最多 6 次约 9 秒
async function sendFill(tabId, domain, creds, { maxRetries = 6 } = {}) {
  let delay = 500;
  for (let i = 0; i < maxRetries; i++) {
    const ok = await fillOnce(tabId, domain, creds);
    if (ok) {
      // 成功闪 ✓ 后恢复原徽标（匹配数）而非清空：徽标承担「该站有几条匹配」的提示职责
      let prev = '';
      try {
        // 注意：Chrome 152 实测 getBadgeText 的 promise 直接解析为字符串（非 {text} 对象），
        // 两种形态都兼容，否则 prev 恒为空、恢复定时器会把徽标清掉
        const r = await chrome.action.getBadgeText({ tabId });
        prev = (typeof r === 'string' ? r : r && r.text) || '';
      } catch { /* 忽略 */ }
      chrome.action.setBadgeText({ tabId, text: '✓' });
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#2da44e' });
      setTimeout(async () => {
        try {
          // 2.5s 内可能已发生捕获（?）或锁定（🔒）等状态切换；只有仍停留在 ✓ 时才恢复
          const cur = await chrome.action.getBadgeText({ tabId });
          const text = typeof cur === 'string' ? cur : (cur && cur.text);
          if (text !== '✓') return;
          chrome.action.setBadgeText({ tabId, text: prev });
        } catch { /* 标签页关闭/API 失败：不恢复 */ }
      }, 2500);
      return true;
    }
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.6, 2500);
  }
  console.warn('[iv] fill exhausted retries for tab', tabId);
  return false;
}

// 未解锁状态通知去重（同一标签页 60 秒内不重复弹）
const notifiedUnlockTabs = new Set();
let notifiedUnlockCleanup = null;

// ─────────────────────────────────────────────────────────────
// 锁定态自动解锁（S-02）：去重（tabId+URL）、单飞与快速解锁状态缓存
// ─────────────────────────────────────────────────────────────
const AUTO_ATTEMPTS_KEY = 'ivAutoAttempts';
const AUTO_ATTEMPT_MAX = 500;
const QUICK_UNLOCK_STATUS_TTL = 60 * 1000;
let autoAttemptsCache = null;
let autoUnlockInFlight = false;
let quickUnlockStatusCache = { at: 0, value: null };

// 自动动作去重存放在 storage.session：Service Worker 休眠不丢，浏览器关闭即清
async function loadAutoAttempts() {
  if (!autoAttemptsCache) {
    const r = await chrome.storage.session.get(AUTO_ATTEMPTS_KEY);
    autoAttemptsCache = (r && r[AUTO_ATTEMPTS_KEY]) || {};
  }
  return autoAttemptsCache;
}

async function markAutoAttempt(key) {
  const attempts = await loadAutoAttempts();
  attempts[key] = Date.now();
  // 防止 session 存储无限增长：超量时只保留最近的记录
  const keys = Object.keys(attempts);
  if (keys.length > AUTO_ATTEMPT_MAX) {
    keys.sort((a, b) => attempts[a] - attempts[b]);
    for (const k of keys.slice(0, keys.length - AUTO_ATTEMPT_MAX)) delete attempts[k];
  }
  await chrome.storage.session.set({ [AUTO_ATTEMPTS_KEY]: attempts });
}

async function clearAutoAttemptsForTab(tabId) {
  const attempts = await loadAutoAttempts();
  const prefix = String(tabId) + '\u0000';
  let changed = false;
  for (const key of Object.keys(attempts)) {
    if (key.startsWith(prefix)) { delete attempts[key]; changed = true; }
  }
  if (changed) await chrome.storage.session.set({ [AUTO_ATTEMPTS_KEY]: attempts });
}

function invalidateQuickUnlockStatus() {
  quickUnlockStatusCache = { at: 0, value: null };
}

async function getQuickUnlockStatus() {
  if (quickUnlockStatusCache.value && Date.now() - quickUnlockStatusCache.at < QUICK_UNLOCK_STATUS_TTL) {
    return quickUnlockStatusCache.value;
  }
  let value;
  try {
    value = await rpc('quick-unlock-status');
  } catch {
    value = { policyEnabled: false, cached: false, masterReauthRequired: false, available: 'Error' };
  }
  quickUnlockStatusCache = { at: Date.now(), value };
  return value;
}

function notifyLockedTab(tabId) {
  if (notifiedUnlockTabs.has(tabId)) return;
  notifiedUnlockTabs.add(tabId);
  if (!notifiedUnlockCleanup) {
    notifiedUnlockCleanup = setInterval(() => {
      notifiedUnlockTabs.clear();
    }, 60000);
    notifiedUnlockCleanup.unref?.();
  }
  console.info('[ironvault][notify] 创建解锁通知', tabId);
  chrome.notifications.create('iv-unlock-' + tabId, {
    type: 'basic',
    iconUrl: 'icon48.png',
    title: 'IronVault：检测到登录表单',
    // 锁定态通知只报「有无」不报条数：条数存在跨状态口径差（锁态=相关域名数，
    // 解锁后徽标=匹配条目数），且计数无解锁决策价值——presence-only 是各索引
    // 演进形态（现状明文数组 / roadmap 的 DPAPI 加密索引）下都稳定的最小契约。
    message: `检测到保存的凭据，点击此处解锁以自动填充`,
    priority: 2,
  }).catch(() => {});
}

// content script 注入可能晚于 onUpdated(complete)，按指数退避重试 DETECT（最多 6 次，约 9 秒）
async function detectFormWithRetry(tabId) {
  let detect = null;
  for (let di = 0; di < 6; di++) {
    try {
      detect = await chrome.tabs.sendMessage(tabId, { type: 'DETECT' });
      if (detect && detect.hasForm) break;
    } catch {
      // content script 未就绪，继续重试
    }
    await new Promise((r) => setTimeout(r, 500 * (di + 1)));
  }
  return detect;
}

// 锁定态有匹配时调用：只负责「该不该自动动作」的判定与执行，提示由调用方决定
async function maybeAutoUnlockOnMatch(tabId, url, detect) {
  const key = attemptKey(tabId, url);
  if (!key) return false;
  const attempts = await loadAutoAttempts();
  const alreadyAttempted = !!attempts[key];

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return false;
  const win = await chrome.windows.get(tab.windowId).catch(() => null);

  const { autoFill } = await loadAppSettings();
  // 自动填充关闭时不可能产生自动动作，先短路，避免无谓的 Hello 可用性探测
  if (!autoFill) return false;
  const status = await getQuickUnlockStatus();
  const decision = decideAutoAction({
    url,
    tabActive: !!tab.active,
    windowFocused: !!(win && win.focused),
    hasForm: !!(detect && detect.hasForm),
    locked: true,
    hasMatch: true,
    alreadyAttempted,
    autoFill,
    quickUnlockEnabled: !!(status && status.policyEnabled),
    quickUnlockUsable: isQuickUnlockUsable(status),
    quickUnlockInFlight: autoUnlockInFlight,
  });
  if (decision.markAttempted) await markAutoAttempt(key);
  if (decision.action === 'none') return false;
  if (decision.action === 'open-popup') {
    await runAutoOpenPopup(tabId);
    return true;
  }

  // quick-unlock
  if (autoUnlockInFlight) return false;
  autoUnlockInFlight = true;
  try {
    await runAutoQuickUnlock(tabId, url);
  } finally {
    autoUnlockInFlight = false;
  }
  return true;
}

// 解锁窗口（无手势路径与旧浏览器降级用）：携带意图与目标窗口；已有窗口则聚焦并更新意图。
let unlockWindowId = null;

async function openUnlockWindow({ intent = 'normal', targetWindowId = null, extra = null } = {}) {
  // 目标窗口必须在建窗时就固定：窗口页要凭它在点击手势里调 sidePanel.open，
  // 事后补传会丢手势（实测报 may only be called in response to a user gesture）。
  if (targetWindowId == null) {
    try {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (active && active.windowId != null) targetWindowId = active.windowId;
    } catch { /* 取不到活动标签 */ }
  }
  if (targetWindowId == null) {
    try {
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      if (w && w.id != null) targetWindowId = w.id;
    } catch { /* 无普通窗口 */ }
  }
  if (unlockWindowId != null) {
    try {
      await chrome.windows.update(unlockWindowId, { focused: true });
      try {
        await chrome.runtime.sendMessage({ type: 'WINDOW_INTENT', intent, targetWindowId, extra });
      } catch { /* 窗口页面未就绪 */ }
      return unlockWindowId;
    } catch {
      unlockWindowId = null;
    }
  }
  const query = ['intent=' + encodeURIComponent(intent)];
  if (targetWindowId != null) query.push('target=' + Number(targetWindowId));
  // 附加参数（自动保存的捕获时间戳、填充失败原因与重试标签）只在建窗时给，
  // 已有窗口走上面的 WINDOW_INTENT 补投，避免两套入口各写一份。
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined || v === null || v === '') continue;
      query.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    }
  }
  const url = chrome.runtime.getURL('popup.html') + '?' + query.join('&');
  const w = await chrome.windows.create({ url, type: 'popup', width: 400, height: 640, focused: true });
  unlockWindowId = w.id;
  return unlockWindowId;
}

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === unlockWindowId) unlockWindowId = null;
});

// 侧边栏：打开（可带意图）、按标签关闭窗口、自动上锁时全部关闭。
async function openPanel(windowId, { intent } = {}) {
  if (!chrome.sidePanel || windowId == null) throw new Error('sidePanel unavailable');
  // 标记写入不能 await：sidePanel.open() 必须与用户手势在同一任务内调用，
  // 否则手势失效会被拒（实测图标点击因此回退到解锁窗口）。
  const flag = intent
    ? chrome.storage.session.set({ ivPanelIntent: { tab: intent, at: Date.now() } })
    : chrome.storage.session.remove('ivPanelIntent');
  flag.catch(() => {});
  await chrome.sidePanel.open({ windowId });
  await flag.catch(() => {});
  if (!intent) return;
  // 面板可能刚加载（监听未就绪）或早已打开；重试直到面板确认收到意图
  for (let i = 0; i < 10; i++) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'PANEL_INTENT', tab: intent });
      if (resp && resp.ok) return;
    } catch { /* 无接收方 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function closePanelForTab(tabId) {
  if (!chrome.sidePanel) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.windowId == null) return;
    await chrome.sidePanel.close({ windowId: tab.windowId });
  } catch { /* 面板未打开或已关闭 */ }
}

async function closeAllPanels() {
  if (!chrome.sidePanel) return;
  try {
    const wins = await chrome.windows.getAll({ populate: false });
    for (const w of wins) {
      try { await chrome.sidePanel.close({ windowId: w.id }); } catch { /* 未打开 */ }
    }
  } catch { /* 忽略 */ }
}

// 填充完成后关闭该标签所在窗口的侧边栏；关闭失败不阻断填充。
// keepPanel：解锁窗口解锁后的自动填充不关——那条路径刚把侧边栏作为落点打开。
async function fillAndClosePanel(tabId, domain, creds, opts) {
  const ok = await sendFill(tabId, domain, creds, opts);
  if (!(opts && opts.keepPanel)) await closePanelForTab(tabId);
  return ok;
}

// 图标点击 → 侧边栏：优先用浏览器原生行为（setPanelBehavior），
// 避免「onClicked → 不 await 任何 API → sidePanel.open」对手势的依赖；
// 旧浏览器没有该 API 时退回下面的 onClicked + open()，再失败退解锁窗口。
let panelBehaviorReady = false;
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .then(() => { panelBehaviorReady = true; })
    .catch((e) => console.warn('[ironvault][panel] setPanelBehavior 失败，退回 onClicked：', e && e.message));
}

chrome.action.onClicked.addListener(async (tab) => {
  if (panelBehaviorReady) return; // 浏览器已按 setPanelBehavior 原生打开面板
  // 常见路径必须同步取 windowId，避免在 open() 之前引入 await
  let windowId = tab && tab.windowId != null ? tab.windowId : null;
  if (windowId == null) {
    try {
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      windowId = w ? w.id : null;
    } catch { windowId = null; }
  }
  if (chrome.sidePanel && windowId != null) {
    try {
      await openPanel(windowId);
      return;
    } catch (e) {
      console.warn('[ironvault][panel] 侧边栏打开失败，回退解锁窗口：', e && e.message);
    }
  }
  try {
    await openUnlockWindow();
  } catch (e) {
    console.warn('[ironvault][panel] 解锁窗口打开失败：', e && e.message);
  }
});

// 自动打开扩展：quick unlock 未启用时直接给出主密码入口；打开失败则退回可点击通知。
async function runAutoOpenPopup(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    await openUnlockWindow({ intent: 'normal', targetWindowId: tab ? tab.windowId : null });
    console.info('[ironvault][auto-unlock] 已打开解锁窗口，等待主密码');
    return true;
  } catch (e) {
    console.warn('[ironvault][auto-unlock] 自动打开扩展失败，退回通知：', e && (e.code || e.message));
    notifyLockedTab(tabId);
    return false;
  }
}

// 多号自动浮层：按 frame 定向投递并退避重试。
// 页面可能刚完成 SPA 重渲染、content script 尚未就绪；广播消息在多 frame 场景下
// 只会拿到首个应答，主 frame 无表单时会误判失败，因此逐 frame 发送。
async function sendShowAccounts(tabId, domain, matches, { maxRetries = 6 } = {}) {
  let frames = [];
  try {
    frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
  } catch { /* 取不到 frame 列表时退回主 frame */ }
  if (!frames.length) frames = [{ frameId: 0 }];

  for (let i = 0; i < maxRetries; i++) {
    let shown = false;
    for (const frame of frames) {
      try {
        const resp = await chrome.tabs.sendMessage(
          tabId,
          { type: 'SHOW_ACCOUNTS', domain, matches },
          { frameId: frame.frameId }
        );
        if (resp && resp.shown) shown = true;
      } catch { /* frame 未就绪或已销毁 */ }
    }
    if (shown) return true;
    await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  return false;
}

// 解锁成功后按当前设置决定填充还是弹层：
//   autoFill 开 + 唯一匹配 → 直接填；autoFill 关或匹配多条 → 弹账号浮层
async function afterUnlockForTab(tabId, url) {
  const domain = getDomain(url);
  if (!domain) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || getDomain(tab.url || '') !== domain) return; // 页面已离开
  const r = await rpc('match', { domain });
  const matches = (r && r.matches) || [];
  chrome.action.setBadgeText({ tabId, text: matches.length ? String(matches.length) : '' });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#4a90d9' });
  const { autoFill } = await loadAppSettings();
  if (autoFill && matches.length === 1) {
    await fillAndClosePanel(tabId, domain, matches[0], { maxRetries: 3 });
  } else if (matches.length >= 1) {
    const shown = await sendShowAccounts(tabId, domain, accountSummaries(matches));
    if (!shown) console.warn('[ironvault][unlock] 账号浮层未显示（页面可能仍未就绪）');
  }
  console.info('[ironvault][unlock] 匹配条数=%d', matches.length);
}

async function runAutoQuickUnlock(tabId, url) {
  const domain = getDomain(url);
  if (!domain) return;
  try {
    await rpc('quick-unlock');
    unlocked = true;
    await chrome.storage.local.set({ unlocked: true });
    await chrome.storage.session.remove('quickUnlockFailed');
    invalidateQuickUnlockStatus();
    noteActive().catch(() => {});
    await afterUnlockForTab(tabId, url);
  } catch (e) {
    await chrome.storage.session.set({ quickUnlockFailed: true });
    invalidateQuickUnlockStatus();
    console.warn('[ironvault][auto-unlock] 自动快速解锁失败：', e && (e.code || e.message));
    notifyLockedTab(tabId);
  }
}

// 页面在后台加载时不自动动作；切到前台后补一次
async function handleActivatedTab(tabId) {
  await unlockedReady;
  if (unlocked) return;
  const { autoFill } = await loadAppSettings();
  if (!autoFill) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.url || !tab.active) return;
  const domain = getDomain(tab.url);
  if (!domain) return;
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win || !win.focused) return;
  let detect = null;
  try {
    detect = await chrome.tabs.sendMessage(tabId, { type: 'DETECT' });
  } catch {
    return;
  }
  if (!detect || !detect.hasForm) return;
  let qr = null;
  try {
    qr = await rpc('query', { domain });
  } catch {
    return;
  }
  if (!qr || !qr.locked || !qr.hasMatch) return;
  await maybeAutoUnlockOnMatch(tabId, tab.url, detect).catch(() => {});
}


// ─────────────────────────────────────────────────────────────
// 需求 2：popup 点填充时，异站导航到条目网址，加载完成后再定向填充。
// 待填充记录存 storage.session，避免 SW 在导航期间休眠后丢失。
// ─────────────────────────────────────────────────────────────
const PENDING_FILL_KEY = 'ivPendingFill';
const PENDING_FILL_TTL = 60 * 1000;
let pendingFillCache = null;

async function loadPendingFills() {
  if (!pendingFillCache) {
    const r = await chrome.storage.session.get(PENDING_FILL_KEY);
    pendingFillCache = (r && r[PENDING_FILL_KEY]) || {};
  }
  return pendingFillCache;
}

async function setPendingFill(tabId, value) {
  const map = await loadPendingFills();
  map[String(tabId)] = value;
  await chrome.storage.session.set({ [PENDING_FILL_KEY]: map });
}

async function clearPendingFill(tabId) {
  const map = await loadPendingFills();
  if (map[String(tabId)] === undefined) return;
  delete map[String(tabId)];
  await chrome.storage.session.set({ [PENDING_FILL_KEY]: map });
}

async function entryForFill(key) {
  const r = await rpc('entry', { key });
  const entry = r.entry;
  if (!entry) return null;
  if (entry.totpSecret) {
    try { entry.totp = (await rpc('totp', { secret: entry.totpSecret })).totp; } catch {}
  }
  return entry;
}

// 填充失败：除通知外还要留下重试所需的上下文（条目 key 与目标作用域）。
// 点通知/窗口里的「重试」都靠它重新取条目并定向填充，没有它只能再点一遍条目。
const FILL_FAIL_KEY = 'ivFillFailures';
const FILL_FAIL_TEXT = {
  scope: '打开的页面与条目网址不一致（域名或端口不同）',
  missing: '条目已不存在',
  error: '填充过程出错',
  nofield: '页面上找不到可填充的登录框',
  unknown: '原因未知',
};

function notifyFillFailed(tabId, reason = 'unknown', pending = null) {
  (async () => {
    try {
      const { [FILL_FAIL_KEY]: map = {} } = await chrome.storage.session.get(FILL_FAIL_KEY);
      map[String(tabId)] = {
        tabId,
        reason,
        key: pending && pending.key,
        scope: pending && pending.scope,
        url: pending && pending.url,
        ts: Date.now(),
      };
      await chrome.storage.session.set({ [FILL_FAIL_KEY]: map });
    } catch { /* 会话存储不可用时仍发通知 */ }
    chrome.notifications.create('iv-fill-' + tabId + '-' + Date.now(), {
      type: 'basic',
      iconUrl: 'icon48.png',
      title: 'IronVault：填充失败',
      message: `未能填充：${FILL_FAIL_TEXT[reason] || FILL_FAIL_TEXT.unknown}。点击此处重试`,
      priority: 2,
    }).catch(() => {});
  })();
}

async function readFillFailure(tabId) {
  try {
    const { [FILL_FAIL_KEY]: map = {} } = await chrome.storage.session.get(FILL_FAIL_KEY);
    return map[String(tabId)] || null;
  } catch { return null; }
}

async function tryPendingFill(tabId, url) {
  const map = await loadPendingFills();
  const pending = map[String(tabId)];
  if (!pending) return false;
  if (Date.now() - (pending.createdAt || 0) > PENDING_FILL_TTL) {
    await clearPendingFill(tabId);
    return false;
  }
  const host = getDomain(url);
  const scope = pending.scope || '';
  if (!host || !scope || !(host === scope || isSubdomainOf(host, scope))) {
    await clearPendingFill(tabId);
    notifyFillFailed(tabId, 'scope', pending);
    return true;
  }
  await clearPendingFill(tabId);
  try {
    const entry = await entryForFill(pending.key);
    if (!entry) {
      notifyFillFailed(tabId, 'missing', pending);
      return true;
    }
    try {
      const mr = await rpc('match', { domain: scope });
      const n = (mr.matches || []).length;
      chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' });
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#4a90d9' });
    } catch { /* 徽标仅提示，不影响填充 */ }
    await fillAndClosePanel(tabId, scope, entry, { maxRetries: 6 });
  } catch {
    notifyFillFailed(tabId, 'error', pending);
  }
  return true;
}

// 每标签页只允许一次 handleTab 在跑：SPA 导航会连续触发多次，
// 并发执行会各跑一轮 DETECT 重试、重复填充、徽标抖动。
// 同一标签页的新请求记为「下一轮」，当前这轮结束后再跑。
const tabRuns = new Map(); // tabId -> { promise, pendingUrl }

async function handleTab(tabId, url, opts = {}) {
  const state = tabRuns.get(tabId);
  if (state) {
    state.pending = { url, opts };
    return state.promise;
  }
  const run = { promise: null, pending: null };
  run.promise = (async () => {
    let next = { url, opts };
    for (;;) {
      await doHandleTab(tabId, next.url, next.opts);
      const queued = run.pending;
      if (!queued) break;
      run.pending = null;
      next = queued;
    }
  })().finally(() => { tabRuns.delete(tabId); });
  tabRuns.set(tabId, run);
  return run.promise;
}

async function doHandleTab(tabId, url, opts = {}) {
  await unlockedReady;
  const domain = getDomain(url);
  if (!domain) return;
  // 需求 2：异站导航后的定向填充优先，处理完不再走通用自动流程
  if (await tryPendingFill(tabId, url)) return;

  const { autoFill } = await loadAppSettings();

  // 1) 探测页面是否含登录表单，content script 注入可能晚于 onUpdated(complete)，
  //    按指数退避重试 DETECT（最多 6 次，约 9 秒）
  const detect = await detectFormWithRetry(tabId);
  if (!detect || !detect.hasForm) {
    chrome.action.setBadgeText({ tabId, text: '' });
    return;
  }

  // 2) 无论解锁与否，都先查询该域名是否有保存的凭据。
  //    query 在锁定态也可工作（只读 vault 文件顶层的明文域名索引，不解密），
  //    返回 { hasMatch, count }；解锁态则返回完整 matches。
  let qr = { hasMatch: false, count: 0, locked: true };
  try {
    qr = await rpc('query', { domain });
  } catch {
    return; // 主机离线/错误，不做处理
  }

  if (!qr.hasMatch) {
    chrome.action.setBadgeText({ tabId, text: '' });
    return;
  }

  // 3) 有匹配凭据
  if (!unlocked || qr.locked) {
    // 锁定态：先尝试自动快速解锁（S-02）；未触发时再提示解锁
    chrome.action.setBadgeText({ tabId, text: '🔒' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#e8a33d' });
    const autoHandled = await maybeAutoUnlockOnMatch(tabId, url, detect).catch(() => false);
    if (!autoHandled) notifyLockedTab(tabId);
    return;
  }

  // 4) 已解锁：显示匹配数徽标并按需自动填充
  chrome.action.setBadgeText({ tabId, text: String(qr.count) });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#4a90d9' });
  // 仅当开启 autoFill 且唯一匹配（避免误填）；凭据经 DISCOVER/FILL_FRAME 定向投递。
  // 自动填充范围收紧：只允许「同域」或「当前域是条目域的子域」（存 example.com
  // 时自动填 login.example.com）。反向（条目是 login.example.com、当前是父域
  // example.com）不自动填——子域条目仍可在 popup 手动选择填充，避免越级投递。
  if (autoFill && qr.count === 1 && qr.matches && qr.matches.length === 1) {
    const entryHost = entryDomain(qr.matches[0].url);
    if (hostWithin(domain, entryHost)) {
      await fillAndClosePanel(tabId, domain, qr.matches[0], { keepPanel: !!opts.keepPanel });
    }
  } else if (autoFill && qr.count > 1 && Array.isArray(qr.matches) && qr.matches.length > 1) {
    // 已解锁时刷新/加载多账号页：同样自动弹层，省去再点账号框
    await sendShowAccounts(tabId, domain, accountSummaries(qr.matches));
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    handleTab(tabId, tab.url).catch(() => {});
  }
});

// 后台标签加载时不会自动动作；切到前台后补一次（内部按 tabId+URL 去重）
chrome.tabs.onActivated.addListener(({ tabId }) => {
  handleActivatedTab(tabId).catch(() => {});
});

// SPA 站内导航（hash 路由 / pushState）不整页刷新，tabs.onUpdated 不会触发，
// 自动填充从不运行（真实案例：InforCube 换票据路由）。webNavigation 的两个
// 导航事件补齐：pushState/replaceState → onHistoryStateUpdated；hash 变化 →
// onReferenceFragmentUpdated。仅响应主 frame。
function onSpaNav(details) {
  if (!details || details.frameId !== 0 || !details.url) return;
  handleTab(details.tabId, details.url).catch(() => {});
}
chrome.webNavigation.onHistoryStateUpdated.addListener(onSpaNav);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(onSpaNav);

// ─────────────────────────────────────────────────────────────
// 待保存凭据（MED-001 加固）
// 明文密码不进磁盘：捕获的网页密码用一次性会话密钥 AES-GCM 加密后才写
// chrome.storage.local；会话密钥仅存 chrome.storage.session（MV3 内存态存储，
// service worker 休眠不丢、浏览器关闭即清、永不落磁盘）。
// TTL 缩短至 60 秒，并用 chrome.alarms 每分钟主动清过期项，不再依赖用户打开弹窗。
// 注意：捕获的凭据只加密入队，由用户在 popup 确认后才会经 rpc('add') 写库。
// ─────────────────────────────────────────────────────────────

// 待保存凭据最多保留时长（毫秒）
const CAPTURE_TTL_MS = 60 * 1000;
const CLEAN_ALARM = 'iv-clean-captures';

// 取/建会话密钥 raw base64（AES-GCM 256）。首次生成后存 storage.session，浏览器关闭即清。
// 记忆化在途 promise：并发首次调用会各自生成密钥并互相覆盖（后写者胜，
// 早先加密的暂存再用同一个密钥就解不开了）。
let sessionKeyPromise = null;
function getSessionKeyRaw() {
  if (!sessionKeyPromise) {
    sessionKeyPromise = (async () => {
      const { captureKeyRaw } = await chrome.storage.session.get('captureKeyRaw');
      if (captureKeyRaw) return captureKeyRaw;
      const raw = await genSessionKeyRaw();
      await chrome.storage.session.set({ captureKeyRaw: raw });
      return raw;
    })().catch((e) => {
      sessionKeyPromise = null; // 失败允许下次重试
      throw e;
    });
  }
  return sessionKeyPromise;
}

// storage.session 的读改写必须串行：并发 stash/清理会互相覆盖，
// 静默丢掉待保存的凭据。
let stashQueue = Promise.resolve();
function withStashLock(fn) {
  const run = stashQueue.then(() => fn(), () => fn());
  stashQueue = run.catch(() => {});
  return run;
}

// 用会话密钥加密明文，返回 { iv, ct }（均 base64）
async function encryptCapture(plain) {
  return encryptWithKeyRaw(plain, await getSessionKeyRaw());
}

// 清除过期的待保存凭据（供 alarm + CAPTURE 触发）
async function cleanExpiredCaptures() {
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const now = Date.now();
  const alive = pendingCaptures.filter((c) => now - (c.ts || 0) < CAPTURE_TTL_MS);
  if (alive.length !== pendingCaptures.length) {
    await chrome.storage.local.set({ pendingCaptures: alive });
  }
}

// 确保定时清理 alarm 已挂（每分钟一次，不依赖用户打开弹窗）。
// 同名 create 会替换并重置调度时间：捕获比每分钟更频繁时会一直把 alarm 推后，
// 导致 ivLastActiveAt 不再刷新（首次空闲就上锁）与过期暂存不被清理。
async function ensureCleanAlarm() {
  try {
    const existing = await chrome.alarms.get(CLEAN_ALARM);
    if (!existing) chrome.alarms.create(CLEAN_ALARM, { periodInMinutes: 1 });
  } catch { /* alarms 不可用时忽略 */ }
}
ensureCleanAlarm();
chrome.runtime.onStartup.addListener(ensureCleanAlarm);
chrome.runtime.onInstalled.addListener(ensureCleanAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CLEAN_ALARM) {
    cleanExpiredCaptures().catch(() => {});
    // 复用每分钟的清理 alarm 做自动上锁判定（SW 休眠后 alarm 会唤醒它）
    checkAutoLock().catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────
// 孤儿 content script 自愈：扩展安装/更新/重载后，已打开标签页里旧装载的
// content script 与新实例断开（消息通道失效，填充无反应，刷新页面前不可恢复）。
// onInstalled 时遍历全部加载完成的 http(s) 标签页，重新装载 content.js。
// 存活判据：探针函数运行在「当前实例」隔离世界，检查 content.js 末尾打的
// __ivContentLoaded 标记——孤儿页的标记在旧世界（探针够不到），当前世界无标记
// 即视为未装载。不能调 getManifest 判活：探针所在世界永远是活的，恒返回存活。
// ─────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener((details) => {
  console.log('[ironvault] onInstalled:', details && details.reason, '→ 检查孤儿 content script');
  healOrphanContentScriptsOnce().catch((e) => console.warn('[iv] content script 自愈失败:', e.message));
});

// 触发保证：runtime.reload() 不保证触发 onInstalled，故自愈挂在 SW 顶层、
// 用 storage.session（扩展重载/浏览器重启即清空）做「本实例已扫」标记——
// 每次扩展重载后首个 SW 实例必扫一次；SW 后续休眠唤醒时标记仍在，跳过重扫。
(async () => {
  try {
    const { ivHealDone } = await chrome.storage.session.get('ivHealDone');
    if (!ivHealDone) await healOrphanContentScriptsOnce();
  } catch { /* storage.session 不可用等极端情况不阻塞 SW 启动 */ }
})();

async function healOrphanContentScriptsOnce() {
  const { ivHealDone } = await chrome.storage.session.get('ivHealDone');
  if (ivHealDone) return;
  await chrome.storage.session.set({ ivHealDone: Date.now() });
  const wins = await chrome.windows.getAll({ populate: true });
  const tabs = wins.flatMap((w) => w.tabs || []).filter((t) => /^https?:\/\//.test(t.url || ''));
  let healed = 0;
  const errors = [];
  for (const tab of tabs) {
    // 只处理加载完成的页面：未完成的页面 document_idle 会自行装载，重放会双重注册
    if (tab.status && tab.status !== 'complete') continue;
    try {
      const [probe] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => (globalThis.__ivContentLoaded === true ? 'alive' : 'new'),
      });
      if (probe && probe.result === 'alive') continue;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['content.js'],
      });
      healed++;
    } catch (e) {
      errors.push((tab.url || '').slice(0, 60) + ' → ' + e.message);
    }
  }
  await chrome.storage.session.set({ ivLastHeal: { at: Date.now(), tabs: tabs.length, healed, errors } });
  console.log('[ironvault] 自愈扫描完成：http(s) 标签页', tabs.length, '个，重新装载', healed, '个', errors.length ? ('，失败: ' + errors.join(' | ')) : '');
}

// 通知去重：同 domain+user 在窗口期内不重复弹（避免登录页重复 submit 刷屏）
const NOTIFY_DEDUP_MS = 60 * 1000;
const notifiedAt = new Map(); // key: domain|user -> 上次通知时间戳

// ─────────────────────────────────────────────────────────────
// 自动上锁（空闲超时）：用 chrome.idle 检测浏览器空闲/锁屏，超过设定分钟数后自动 LOCK。
// 阈值存 chrome.storage.local.autoLockMinutes（默认 5，0 表示禁用自动上锁）。
// 仅在已解锁时生效；未解锁态无需再锁。
//
// 计时口径：chrome.idle 的检测间隔上限是 300 秒，不能直接把用户阈值塞给
// setDetectionInterval（旧实现把间隔钳到 1 分钟后又见 idle 即锁，导致所有
// >1 分钟的阈值全部失效）。这里改为：每分钟的 alarm 在浏览器活跃时刷新
// ivLastActiveAt；进入 idle 后按「now - lastActiveAt」比较用户阈值。
// ─────────────────────────────────────────────────────────────
const AUTO_LOCK_DEFAULT_MIN = 5;
const AUTO_LOCK_LAST_ACTIVE_KEY = 'ivLastActiveAt';
let autoLockMinutes = AUTO_LOCK_DEFAULT_MIN;

// 扩展设置以 config/server.json 为唯一真值（经 Native Host 读写）；60s 缓存。
let appSettings = { autoFill: false, autoSubmit: false, autoLockMinutes: AUTO_LOCK_DEFAULT_MIN, defaultExpiryDays: 0 };
let appSettingsAt = 0;
const APP_SETTINGS_TTL = 60 * 1000;

function applyAppSettingsValues(values) {
  appSettings = {
    autoFill: !!values.autoFill,
    autoSubmit: !!values.autoSubmit,
    autoLockMinutes: Number.isFinite(values.autoLockMinutes) ? values.autoLockMinutes : AUTO_LOCK_DEFAULT_MIN,
    defaultExpiryDays: Number.isFinite(values.defaultExpiryDays) ? values.defaultExpiryDays : 0,
  };
  appSettingsAt = Date.now();
  autoLockMinutes = appSettings.autoLockMinutes;
  applyIdleDetection();
  return appSettings;
}

async function loadAppSettings({ force = false } = {}) {
  if (!force && appSettingsAt && Date.now() - appSettingsAt < APP_SETTINGS_TTL) return appSettings;
  try {
    const r = await rpc('app-settings-get');
    return applyAppSettingsValues(r.values || {});
  } catch {
    // 失败也要记时间戳：否则主机不可用时每个标签页加载都要先等满一次 rpc 超时
    // （20 秒），TTL 形同虚设
    appSettingsAt = Date.now();
    return appSettings;
  }
}

// 设定 idle 检测粒度：固定 60 秒（阈值判定由 lastActive 时间差完成）
function applyIdleDetection() {
  if (autoLockMinutes > 0) {
    chrome.idle.setDetectionInterval(60);
  }
}

async function noteActive() {
  await chrome.storage.local.set({ [AUTO_LOCK_LAST_ACTIVE_KEY]: Date.now() });
}

async function lockNow() {
  console.log('[ironvault] 空闲超时，自动上锁');
  try {
    await rpc('lock');
  } catch {}
  unlocked = false;
  await chrome.storage.local.remove('unlocked');
  chrome.action.setBadgeText({ text: '' });
  closeAllPanels().catch(() => {});
  console.log('[ironvault] 已自动上锁');
}

// idle 事件入口：只负责进入空闲后的即时判定；长时间空闲由每分钟的 alarm 继续判定
async function autoLockIfIdle(state) {
  if (state !== 'idle' && state !== 'locked') return;
  if (!unlocked || autoLockMinutes <= 0) return;
  const now = Date.now();
  const { [AUTO_LOCK_LAST_ACTIVE_KEY]: lastRaw } = await chrome.storage.local.get(AUTO_LOCK_LAST_ACTIVE_KEY);
  const last = typeof lastRaw === 'number' ? lastRaw : now;
  if (now - last >= autoLockMinutes * 60000) await lockNow();
}

// 每分钟检查：活跃时刷新 lastActiveAt；idle/locked 时按阈值判定。
// +30s 容差避免 alarm 与 idle 事件边界导致早锁。
async function checkAutoLock() {
  await unlockedReady;
  await loadAppSettings();
  if (!unlocked || autoLockMinutes <= 0) return;
  let state = 'active';
  try {
    state = await chrome.idle.queryState(60);
  } catch {
    return;
  }
  const now = Date.now();
  if (state === 'active') {
    await noteActive();
    return;
  }
  const { [AUTO_LOCK_LAST_ACTIVE_KEY]: lastRaw } = await chrome.storage.local.get(AUTO_LOCK_LAST_ACTIVE_KEY);
  const last = typeof lastRaw === 'number' ? lastRaw : now;
  if (now - last >= autoLockMinutes * 60000 + 30000) await lockNow();
}

chrome.idle.onStateChanged.addListener((state) => {
  if (state === 'active') {
    noteActive().catch(() => {});
    return;
  }
  autoLockIfIdle(state).catch(() => {});
});

// 初始化扩展设置（宿主配置为唯一真值；60s TTL）
loadAppSettings({ force: true }).catch(() => {});

// 收到 content script 捕获的登录凭据草稿，加密密码后存入待确认队列
// 本扩展唯一持有 Native Messaging 连接的组件是 background（MV3 正确模式）。
// popup 不直接 connectNative，而是经 sendMessage 委托以下操作，从而避免
// 「popup 与 background 各拉起一个独立 host 进程、background 进程永远锁定」
// 导致 autoFill 的 match 调用失败的架构 bug。
// 统一错误响应：保留 rpc 层传来的稳定错误码，popup 才能按 code 分支。
// 只传 message 会把 HOST_DISCONNECTED / QUICK_UNLOCK_* 等码丢在半路。
function failResp(e) {
  const payload = { ok: false, error: e && e.message ? e.message : String(e) };
  if (e && typeof e.code === 'string' && e.code) payload.code = e.code;
  return payload;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg && msg.type) {
    case 'CAPTURE': {
      handleCapture(msg, sender).then(() => sendResponse?.({ ok: true })).catch((e) => sendResponse?.(failResp(e)));
      return true; // 保持 SW 活跃直到异步处理完成
    }
    case 'CAPTURE_STASH': {
      // pagehide 暂存：提交后整页导航时无法当场判断成败（失败→刷新重试很常见），
      // 暂存按 tabId 持有，等目的页 CAPTURE_NAV_RESULT 报告后再决定入队或丢弃。
      // 域名/来源按 sender 推导（与 CAPTURE 同一信任口径），密码先加密再落 storage。
      (async () => {
        const domain = senderHostOf(sender);
        if (!domain || !sender.tab || typeof msg.password !== 'string' || !msg.password) {
          return sendResponse?.({ ok: false });
        }
        const encPw = await encryptCapture(msg.password);
        await withStashLock(async () => {
          const { captureStashes = {} } = await chrome.storage.session.get('captureStashes');
          captureStashes[sender.tab.id] = {
            username: typeof msg.username === 'string' ? msg.username : '',
            encPassword: encPw,
            domain,
            url: sender.origin || sender.url || '',
            title: msg.title || '',
            frameId: sender.frameId || 0,
            ts: Date.now(),
          };
          await chrome.storage.session.set({ captureStashes });
        });
        sendResponse?.({ ok: true });
      })().catch((e) => sendResponse?.(failResp(e)));
      return true;
    }
    case 'CAPTURE_NAV_RESULT': {
      // 目的页报告（仅主 frame 发送）：仍是登录页 → 丢弃暂存（刷新重试/失败重渲染）；
      // 非登录页 → 确认是登录成功的目的地，把暂存晋升为待保存凭据（弹徽标+通知）。
      (async () => {
        const tabId = sender.tab && sender.tab.id;
        // 读改写整体在锁内：并发暂存/清理会互相覆盖，丢掉待保存凭据
        const outcome = await withStashLock(async () => {
          const { captureStashes = {} } = await chrome.storage.session.get('captureStashes');
          const stash = tabId != null ? captureStashes[tabId] : null;
          if (!stash) return { kind: 'none' };
          // 报告者资格只绑 tabId：chrome.runtime 消息只能来自本扩展自己的 content
          // script（页面脚本无法伪造），同 tab 任意 frame 的报告都可信；且登录表单
          // 可能在 iframe 里（stash.frameId≠0）而只有主 frame 会报告，按 frameId
          // 校验会把这类合法登录永远拒之门外。
          // 判据只看密码框（hasPassword）：目的页只有邮箱/搜索框时仍属登录成功，
          // 若用 hasForm 会把刚捕获的凭据误丢弃。
          if (msg.hasPassword) {
            delete captureStashes[tabId];
            await chrome.storage.session.set({ captureStashes });
            return { kind: 'dropped' };
          }
          if (Date.now() - stash.ts > CAPTURE_TTL_MS) {
            delete captureStashes[tabId];
            await chrome.storage.session.set({ captureStashes });
            return { kind: 'expired' };
          }
          return { kind: 'promote', stash };
        });
        if (outcome.kind === 'none') return sendResponse?.({ ok: true });
        if (outcome.kind === 'dropped') return sendResponse?.({ ok: true, dropped: true });
        if (outcome.kind === 'expired') return sendResponse?.({ ok: true, expired: true });
        const stash = outcome.stash;
        // 解密失败时暂存保留（等 TTL 清理），不能先把已捕获的凭据删掉再报错。
        const pw = await decryptCapture(stash.encPassword);
        await enqueueCapture({
          username: stash.username,
          password: pw,
          domain: stash.domain,
          url: stash.url,
          title: stash.title,
          tabId,
        });
        await withStashLock(async () => {
          const { captureStashes = {} } = await chrome.storage.session.get('captureStashes');
          delete captureStashes[tabId];
          await chrome.storage.session.set({ captureStashes });
        });
        sendResponse?.({ ok: true, promoted: true });
      })().catch((e) => sendResponse?.(failResp(e)));
      return true;
    }

    case 'FILL_FRAME': {
      // content script 对 DISCOVER 的回报：按 sender 二次校验后才收录 frameId
      const st = msg.fillId && pendingDiscovers.get(msg.fillId);
      const host = senderHostOf(sender);
      if (st && sender.tab && sender.tab.id === st.tabId && hostWithin(host, st.domain)) {
        st.frames.add(sender.frameId);
      }
      sendResponse?.({ ok: true });
      return false;
    }
    case 'FILL_TAB': {
      // popup 委托填充：条目/TOTP 获取与定向填充均在 background 完成，
      // 凭据不再经 popup 直接 sendMessage 广播到全 tab
      (async () => {
        const entry = await entryForFill(msg.key);
        if (!entry) return sendResponse({ ok: false, error: '条目不存在' });
        // 扩展页（含以标签页打开的 popup.html）视为 UI 发起，走活动页路径；
        // 只有网页 content script 才用 sender.tab 绑定发起页。
        const fromExtensionPage = !!(sender && typeof sender.url === 'string' && sender.url.startsWith('chrome-extension://'));
        const senderTabId = sender && sender.tab && !fromExtensionPage ? sender.tab.id : null;

        // 内容脚本发起（网页浮层点选）：只信 sender，填回发起 tab 并校验域名方向
        if (senderTabId != null) {
          const target = resolveFillTarget({
            senderTabId,
            senderHost: senderHostOf(sender),
            entryHost: entryDomain(entry.url),
            activeTabId: null,
            activeHost: '',
          });
          if (!target.ok) return sendResponse({ ok: false, error: target.error });
          const success = await fillAndClosePanel(target.tabId, target.scope, entry, { maxRetries: 3 });
          return sendResponse({ ok: true, success });
        }

        // popup 发起：同站/子域直填；否则导航到条目网址，加载完成后再定向填充
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab) return sendResponse({ ok: false, error: '无活动标签页' });
        const entryHost = entryDomain(entry.url);
        const plan = planPopupFill({
          activeHost: getDomain(activeTab.url || ''),
          entryHost,
          entryUrl: entry.url,
        });
        if (plan.action === 'invalid') {
          return sendResponse({ ok: false, code: 'NO_URL', error: '条目未保存有效网址' });
        }
        if (plan.action === 'fill') {
          const success = await fillAndClosePanel(activeTab.id, plan.scope, entry, { maxRetries: 3 });
          return sendResponse({ ok: true, success });
        }
        await setPendingFill(activeTab.id, { key: msg.key, scope: entryHost, createdAt: Date.now() });
        try {
          await chrome.tabs.update(activeTab.id, { url: entry.url });
          sendResponse({ ok: true, success: false, navigating: true });
        } catch (e) {
          await clearPendingFill(activeTab.id);
          sendResponse({ ok: false, error: '打开条目网址失败：' + (e && e.message) });
        }
      })().catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'UNLOCK': {
      // 后台解锁唯一的 host 进程；成功后置 unlocked 标记并触发当前页 autoFill。
      // 显式跑一次 handleTab（而非依赖 storage.onChanged），避免 storage 已是 true 时
      // 不再触发变更事件、导致解锁后 autoFill 不执行。
      // 解锁窗口会带 windowId：按目标窗口找活动标签（焦点此时在解锁窗口上，
      // currentWindow 会查到窗口里的扩展页）；该路径刚打开侧边栏，填充后不关面板。
      (async () => {
        try {
          const r = await rpc('unlock', { password: msg.password });
          unlocked = true;
          await chrome.storage.local.set({ unlocked: true });
          await chrome.storage.session.remove('quickUnlockFailed');
          invalidateQuickUnlockStatus();
          noteActive().catch(() => {});
          const windowId = Number.isFinite(msg.windowId) && msg.windowId > 0 ? msg.windowId : null;
          const query = windowId != null ? { active: true, windowId } : { active: true, currentWindow: true };
          chrome.tabs.query(query, (tabs) => {
            if (tabs[0] && tabs[0].url) {
              handleTab(tabs[0].id, tabs[0].url, { keepPanel: windowId != null }).catch(() => {});
            }
          });
          sendResponse({ ok: true, entries: r.entries });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'QUICK_UNLOCK': {
      (async () => {
        try {
          const r = await rpc('quick-unlock');
          unlocked = true;
          await chrome.storage.local.set({ unlocked: true });
          await chrome.storage.session.remove('quickUnlockFailed');
          noteActive().catch(() => {});
          const windowId = Number.isFinite(msg.windowId) && msg.windowId > 0 ? msg.windowId : null;
          const query = windowId != null ? { active: true, windowId } : { active: true, currentWindow: true };
          chrome.tabs.query(query, (tabs) => {
            if (tabs[0] && tabs[0].url) {
              handleTab(tabs[0].id, tabs[0].url, { keepPanel: windowId != null }).catch(() => {});
            }
          });
          sendResponse({ ok: true, entries: r.entries });
        } catch (e) {
          await chrome.storage.session.set({ quickUnlockFailed: true });
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'QUICK_UNLOCK_STATUS': {
      (async () => {
        try {
          const [r, s] = await Promise.all([
            rpc('quick-unlock-status'),
            chrome.storage.session.get('quickUnlockFailed'),
          ]);
          sendResponse({ ok: true, ...r, quickUnlockFailed: !!s.quickUnlockFailed });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'QUICK_UNLOCK_ENABLE': {
      (async () => {
        try {
          const r = await rpc('quick-unlock-enable');
          await chrome.storage.session.remove('quickUnlockFailed');
          invalidateQuickUnlockStatus();
          sendResponse({ ok: true, ...r });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'QUICK_UNLOCK_DISABLE': {
      (async () => {
        try {
          const r = await rpc('quick-unlock-disable');
          await chrome.storage.session.remove('quickUnlockFailed');
          invalidateQuickUnlockStatus();
          sendResponse({ ok: true, ...r });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'QUICK_UNLOCK_SET_REAUTH': {
      (async () => {
        try {
          const r = await rpc('quick-unlock-set-reauth', { days: msg.days });
          invalidateQuickUnlockStatus();
          sendResponse({ ok: true, ...r });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'LOCK': {
      // 仅锁定 host（不主动断开端口），以便同一次 SW 会话内可再次 unlock
      console.info('[ironvault][lock] 用户点击上锁按钮，开始锁定保险库');
      rpc('lock')
        .then(() => { unlocked = false; chrome.storage.local.remove('unlocked'); console.info('[ironvault][lock] 保险库已上锁'); sendResponse({ ok: true }); })
        .catch((e) => {
          unlocked = false;
          chrome.storage.local.remove('unlocked');
          console.warn('[ironvault][lock] 上锁失败（host 可能未连接），已清除本地解锁标记');
          // 本地标记清了，但 host 内存里的库可能仍解锁——不能谎报成功
          sendResponse({ ok: false, error: e.message, code: 'LOCK_FAILED', localCleared: true });
        });
      return true;
    }
    case 'LIST': {
      rpc('list')
        .then((r) => sendResponse({ ok: true, entries: r.entries }))
        .catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'RETRY_FILL': {
      // 解锁窗口里的「重试」按钮：按失败上下文重新填充（后台动作，不需要手势）
      (async () => {
        const tabId = Number(msg.tabId);
        const tab = Number.isFinite(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
        if (!tab || !tab.url) return sendResponse({ ok: false, error: '来源标签页已关闭' });
        const info = (await readFillFailure(tabId)) || { tabId };
        const res = await retryFill({ ...info, tabId }, tabId);
        if (res.ok) return sendResponse({ ok: true });
        return sendResponse({
          ok: false,
          error: FILL_FAIL_TEXT[res.reason] || FILL_FAIL_TEXT.unknown,
          reason: res.reason,
        });
      })().catch((e) => sendResponse({ ok: false, error: (e && e.message) || '重试失败' }));
      return true;
    }
    case 'ADD': {
      rpc('add', { entry: msg.entry })
        .then((r) => sendResponse({ ok: true, action: r.action, entry: r.entry }))
        .catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'SET_EXPIRY': {
      // 注意：entryId 避免与 rpc 内部关联 id 冲突（params 展开会覆盖顶层 id）
      rpc('setExpiry', { entryId: msg.id, expiresInDays: msg.expiresInDays })
        .then((r) => sendResponse({ ok: true, id: r.id, expiresAt: r.expiresAt }))
        .catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'AUDIT': {
      // 密码健康概况（纯本地：弱口令/重复/过期），供 popup 概览展示；
      // 泄露命中数由 popup 从条目的 breachedAt（audit --breach 持久化）统计。
      rpc('audit')
        .then((r) => sendResponse({ ok: true, weak: r.weak, duplicated: r.duplicated, expired: r.expired, total: r.total }))
        .catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'CLIP_COPY': {
      // popup 复制的可靠实现：主机从已解锁引擎取凭据，Win32 写入剪贴板并挂
      // 「排除剪贴板历史/云同步」标记（防 Win+V 历史泄露），15 秒哈希比对清空
      rpc('clipcopy', { key: msg.key, kind: msg.kind })
        .then((r) => sendResponse({ ok: true, copied: r.copied === true, kind: r.kind }))
        .catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'APP_SETTINGS_GET': {
      (async () => {
        try {
          const r = await rpc('app-settings-get');
          applyAppSettingsValues(r.values || {});
          sendResponse({ ok: true, values: r.values, sources: r.sources });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'APP_SETTINGS_SET': {
      (async () => {
        try {
          const r = await rpc('app-settings-set', { patch: msg.patch });
          applyAppSettingsValues(r.values || {});
          sendResponse({ ok: true, values: r.values, sources: r.sources });
        } catch (e) {
          sendResponse(failResp(e));
        }
      })();
      return true;
    }
    case 'CONTENT_QUERY': {
      // 供 content script 浮层下拉查询：只返回条目摘要（id/title/username），
      // 明文密码不出 background（用户点选后由 background 经 FILL_TAB 定向填充）。
      // 锁定态以 host 返回的 r.locked 为准：内存 unlocked 标记在浏览器重启后可能
      // 残留 true，而 host 新进程仍处于锁定态（旧实现会误报「暂无保存的账号」）。
      const domain = String(msg.domain || '').toLowerCase();
      rpc('query', { domain })
        .then((r) => {
          if (r.locked) { sendResponse({ locked: true }); return; }
          const matches = (r.matches || []).map(({ id, title, username }) => ({ id, title, username }));
          sendResponse({ locked: false, matches });
        })
        .catch((e) => sendResponse({ locked: true, error: e.message }));
      return true;
    }
    default:
      return false;
  }
});

async function handleCapture(msg, sender) {
  // 以 sender.url 推导域名/来源：消息体里的 msg.domain/msg.url 页面侧可控，不作准。
  // 推导失败（非 http(s)/无法解析的 frame）一律不捕获。
  const domain = senderHostOf(sender);
  if (!domain) return;
  if (typeof msg.password !== 'string' || !msg.password) return;
  const url = (sender && sender.origin) || (sender && sender.url) || '';
  await enqueueCapture({
    username: typeof msg.username === 'string' ? msg.username : '',
    password: msg.password,
    domain,
    url,
    title: msg.title,
    tabId: sender.tab && sender.tab.id,
  });
}

// 凭据入待保存队列（mode 判定/去重/加密/徽标/通知）。
// CAPTURE（当场确认的 SPA 信号）与导航确认晋升（CAPTURE_NAV_RESULT）共用此入口。
// 串行化：pendingCaptures 是 storage.local 的读-改-写，两个标签页同时捕获时
// 并发读旧值会丢条目（后写覆盖先写）。用 promise 链把入队操作串起来。
let captureQueue = Promise.resolve();
function enqueueCapture(params) {
  const run = captureQueue.then(() => enqueueCaptureNow(params), () => enqueueCaptureNow(params));
  captureQueue = run.catch(() => {});
  return run;
}

async function enqueueCaptureNow({ username, password, domain, url, title, tabId }) {
  ensureCleanAlarm();
  await cleanExpiredCaptures();
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');

  // 对比密码库判断 mode：
  //  - 库里无此 domain+username → 'new'（新凭据，建议保存）
  //  - 库里有且密码相同 → 'same'（幂等，静默丢弃，不弹窗不入队）
  //  - 库里有但密码不同 → 'changed'（密码已改，建议更新）
  // 未解锁 → 'unknown'（无法对比，仍入队让用户决定）
  let mode = 'unknown';
  if (unlocked) {
    try {
      const resp = await rpc('match', { domain });
      const matches = resp.matches || [];
      // 严格匹配同 domain+username（一个网站可有多用户，不能只靠 domain 匹配）
      const sameUser = matches.filter((e) => (e.username || '') === (username || ''));
      if (sameUser.length === 0) {
        mode = 'new';
      } else if (sameUser.some((e) => e.password === password)) {
        mode = 'same'; // 密码相同，幂等
      } else {
        mode = 'changed';
      }
    } catch {
      // 主机离线：保持 'unknown'
    }
  }

  // mode='same'：密码与库一致，已是最新，静默忽略，不弹通知不入队
  if (mode === 'same') return;

  // pendingCaptures 去重：同 domain+username 已在队则跳过
  const exists = pendingCaptures.some(
    (c) => c.domain === domain && c.username === username
  );
  if (exists) return;

  // 密码明文绝不落 storage：先用会话密钥加密
  let encPw;
  try {
    encPw = await encryptCapture(password);
  } catch (e) {
    console.warn('[iv] capture encrypt failed:', e.message);
    return;
  }

  pendingCaptures.push({
    username,
    encPassword: encPw,
    domain,
    url,
    title,
    mode, // new / changed / unknown — popup 按此显示"保存"/"更新"
    // 来源标签：点捕获通知要定位到「这条凭据是哪个标签页捕获的」，
    // 只靠 domain+username 在多标签同站时无法唯一确定。
    tabId: tabId == null ? null : tabId,
    ts: Date.now(),
  });
  await chrome.storage.local.set({ pendingCaptures });

  // 图标徽标提示有待保存凭据——必须落在捕获来源/确认所在的标签页上：用户在确认
  // 窗口内切走标签页时，「当前活动标签页」已不是捕获页，按活动页设会把 ? 弹在
  // 错误标签上，用户永远看不到保存提示（e2e 真机复现：popup 先于入队打开即错位）。
  let badgeTabId = tabId;
  if (badgeTabId == null) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    badgeTabId = tabs[0] && tabs[0].id;
  }
  if (badgeTabId != null) {
    chrome.action.setBadgeText({ tabId: badgeTabId, text: '?' });
    chrome.action.setBadgeBackgroundColor({ tabId: badgeTabId, color: '#e8a33d' });
  }

  // 桌面通知（同 domain+user 60 秒去重）
  const dupKey = domain + '|' + username;
  const last = notifiedAt.get(dupKey) || 0;
  if (Date.now() - last > NOTIFY_DEDUP_MS) {
    notifiedAt.set(dupKey, Date.now());
    const t = title || domain;
    const who = username ? `（${username}）` : '';
    let notifyTitle, notifyMsg;
    // 2026-12-15 对齐：点击这条通知本身就等于同意保存，文案必须把这件事写明，
    // 否则误点会静默把凭据写进保险库。
    if (mode === 'changed') {
      notifyTitle = 'IronVault：检测到密码已更改';
      notifyMsg = `${t}${who} — 点击通知即更新保险库中的密码`;
    } else if (mode === 'new') {
      notifyTitle = 'IronVault：检测到登录尝试';
      notifyMsg = `${t}${who} — 点击通知即保存到保险库`;
    } else {
      // unknown：无法对比，中性提示
      notifyTitle = 'IronVault：检测到登录';
      notifyMsg = `${t}${who} — 点击通知即保存到保险库（未能比对是否已存在）`;
    }
    chrome.notifications.create('iv-capture-' + (tabId != null ? tabId : 'x') + '-' + Date.now(), {
      type: 'basic',
      iconUrl: 'icon48.png',
      title: notifyTitle,
      message: notifyMsg,
      priority: 2,
    }).catch(() => {});
  }
}

// 会话密钥解密（encryptCapture 的逆操作），供导航确认晋升暂存时还原明文。
async function decryptCapture({ iv, ct }) {
  return decryptWithKeyRaw({ iv, ct }, await getSessionKeyRaw());
}


// 通知点击路由见下方 handleCaptureNotificationClick / handleFillNotificationClick /
// handleUnlockNotificationClick：旧版本遗留的 pv-* 通知不开窗，只改写成失效说明。

// 宿主冷启动/繁忙时首个 RPC 可能超时；重试一次，避免把瞬时失败当成「快速解锁不可用」
// 而直接回退到解锁窗口（2026-12-13 实测：点通知后先弹窗，再点 Hello 才成功）。
async function rpcWithRetry(fn, tries = 2, delayMs = 600) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      if (i + 1 < tries) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

// 解锁通知点击：锁定态 Hello 直通，不可用/失败才开窗；已解锁只聚焦 + 闪徽标（不开窗）。
async function handleUnlockNotificationClick(notificationId) {
  const id = String(notificationId || '');
  const tabId = Number(id.slice('iv-unlock-'.length));
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.url) {
    console.info('[ironvault][notify] 标签页不存在 → 打开解锁窗口');
    openUnlockWindow({ intent: 'normal' }).catch(() => {});
    return;
  }
  const domain = getDomain(tab.url);
  if (!domain) {
    console.info('[ironvault][notify] 非 http(s) 页面 → 打开解锁窗口');
    openUnlockWindow({ intent: 'normal', targetWindowId: tab.windowId }).catch(() => {});
    return;
  }

  // 以主机真实锁定态为准；只有「明确已解锁」才回退窗口。
  // 查询失败（宿主冷启动/超时）时继续尝试快速解锁——点通知的用户意图就是要解锁。
  let qr = null;
  try { qr = await rpcWithRetry(() => rpc('query', { domain })); } catch { qr = null; }
  if (qr && !qr.locked) {
    // 已解锁：页面早该填过，没有可自动完成的后台动作，只把用户带到来源页并闪徽标
    console.info('[ironvault][notify] 已解锁 → 聚焦标签页 + 闪徽标');
    try {
      await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch { /* 标签页已关闭 */ }
    flashBadge(tabId);
    return;
  }
  if (!qr) console.info('[ironvault][notify] 锁定态查询失败，继续尝试快速解锁');

  // 状态查询加一次重试：宿主冷启动时首个 RPC 会超时，重试后可避免把瞬时失败
  // 当成「快速解锁不可用」而错走解锁窗口（2026-12-13 普通 Chrome 实测主路径正常）。
  const status = await rpcWithRetry(() => getQuickUnlockStatus()).catch(() => null);
  if (status && !isQuickUnlockUsable(status)) {
    console.info('[ironvault][notify] 快速解锁不可用 → 打开解锁窗口');
    openUnlockWindow({ intent: 'normal', targetWindowId: tab.windowId }).catch(() => {});
    return;
  }
  console.info('[ironvault][notify] 开始快速解锁', { tabId });

  // 让目标页与窗口回到前台，确保 Hello 与浮层可见
  try {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* 标签页已关闭，继续尝试解锁 */ }

  try {
    await rpc('quick-unlock');
    unlocked = true;
    await chrome.storage.local.set({ unlocked: true });
    await chrome.storage.session.remove('quickUnlockFailed');
    invalidateQuickUnlockStatus();
    noteActive().catch(() => {});
    await afterUnlockForTab(tabId, tab.url);
  } catch (e) {
    await chrome.storage.session.set({ quickUnlockFailed: true });
    invalidateQuickUnlockStatus();
    console.warn('[ironvault][notify] 快速解锁失败，打开解锁窗口：', e && (e.code || e.message));
    openUnlockWindow({ intent: 'normal', targetWindowId: tab.windowId }).catch(() => {});
  }
}

// ---- 通知点击路由（2026-12-15 对齐）----
// 总原则：通知点击不算用户手势，不能直接开侧边栏；但能在后台做完的就在后台做完，
// 只有「必须由人做决定」时才开解锁窗口。旧版本（2026-12-15 前）的通知 ID 前缀是
// pv-*，升级后点这些残留通知不开窗，只把该条改写成失效说明。
const LEGACY_NOTIFY_PREFIX = 'pv-';

async function rewriteNotification(id, title, message) {
  try { await chrome.notifications.update(id, { title, message }); } catch { /* 通知已消失 */ }
}

// iv-capture-<tabId>-<ts> / iv-fill-<tabId>-<ts> 的第 3 段是标签 ID
function notifyTabId(id) {
  const n = Number(String(id).split('-')[2]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// 徽标闪一下：把用户指到来源标签页去处理，不弹窗
function flashBadge(tabId) {
  if (tabId == null) return;
  try {
    chrome.action.setBadgeText({ tabId, text: '!' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#4a90d9' });
  } catch { /* 标签页已关闭或 API 不可用 */ }
  setTimeout(() => { refreshCaptureBadge(tabId).catch(() => {}); }, 1500);
}

async function refreshCaptureBadge(tabId) {
  try {
    const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
    const mine = pendingCaptures
      .filter((c) => Date.now() - (c.ts || 0) < CAPTURE_TTL_MS)
      .filter((c) => tabId == null || c.tabId === tabId);
    chrome.action.setBadgeText({ tabId, text: mine.length ? '?' : '' });
    if (mine.length) chrome.action.setBadgeBackgroundColor({ tabId, color: '#e8a33d' });
  } catch { /* 徽标仅提示，失败不影响保存结果 */ }
}

// 通知点击时的解锁：已解锁直接放行；否则快速解锁可用就先 Hello，不可用/失败交给窗口。
async function ensureUnlockedFromNotification(tab) {
  if (unlocked) return true;
  const status = await rpcWithRetry(() => getQuickUnlockStatus()).catch(() => null);
  if (!(status && isQuickUnlockUsable(status))) return false;
  if (tab && tab.id != null) {
    try {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch { /* 标签页已关闭 */ }
  }
  try {
    await rpc('quick-unlock');
    unlocked = true;
    await chrome.storage.local.set({ unlocked: true });
    await chrome.storage.session.remove('quickUnlockFailed');
    invalidateQuickUnlockStatus();
    noteActive().catch(() => {});
    return true;
  } catch {
    await chrome.storage.session.set({ quickUnlockFailed: true });
    invalidateQuickUnlockStatus();
    return false;
  }
}

// 捕获通知：点击＝同意保存。已解锁直接写库；锁定态 Hello 直通，失败才开窗
// （窗口带 autosave+capturets，解锁后由窗口自动保存并关窗）。
async function handleCaptureNotificationClick(id) {
  const tabId = notifyTabId(id);
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const alive = pendingCaptures.filter((c) => Date.now() - (c.ts || 0) < CAPTURE_TTL_MS);
  const item = tabId == null ? null : alive.find((c) => c.tabId === tabId);
  if (!item) {
    await rewriteNotification(id, 'IronVault：该通知已失效', '这条待保存凭据已处理或已过期，无需再操作');
    return;
  }
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const targetWindowId = tab && tab.windowId != null ? tab.windowId : null;
  if (!(await ensureUnlockedFromNotification(tab))) {
    await openUnlockWindow({
      intent: 'pending',
      targetWindowId,
      extra: { autosave: '1', capturets: String(item.ts) },
    });
    return;
  }
  const res = await savePendingCapture(item, tabId);
  await rewriteNotification(id, res.ok ? 'IronVault：已保存' : 'IronVault：保存失败', res.message);
}

// 把一条待保存凭据写库（解密→ADD→出队→刷徽标）。失败一律保留待保存条目。
async function savePendingCapture(item, tabId) {
  let password;
  try {
    password = await decryptCapture(item.encPassword);
  } catch {
    return { ok: false, message: '该凭据已失效（会话密钥已清），请在面板里忽略后重新登录捕获' };
  }
  try {
    const days = appSettings.defaultExpiryDays;
    const r = await rpc('add', {
      entry: {
        title: item.title,
        username: item.username,
        passwordForEntry: password,
        url: item.url,
        expiresInDays: Number.isFinite(days) && days > 0 ? days : undefined,
      },
    });
    const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
    await chrome.storage.local.set({ pendingCaptures: pendingCaptures.filter((c) => c.ts !== item.ts) });
    await refreshCaptureBadge(tabId);
    const action = r && r.action;
    return {
      ok: true,
      message: action === 'updated' ? '密码已更新到保险库'
        : action === 'added' ? '已保存到保险库' : '密码未变化，无需保存',
    };
  } catch (e) {
    return { ok: false, message: '写库失败：' + ((e && (e.message || e.code)) || '未知错误') };
  }
}

// 填充失败通知：已解锁→聚焦 + 作用域校验 + 重试；锁定→开窗，解锁后由窗口触发重试。
async function handleFillNotificationClick(id) {
  const tabId = notifyTabId(id);
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab || !tab.url) {
    await rewriteNotification(id, 'IronVault：该通知已失效', '来源标签页已关闭，请重新打开条目网址');
    return;
  }
  const info = await readFillFailure(tabId);
  if (!(await ensureUnlockedFromNotification(tab))) {
    await openUnlockWindow({
      intent: 'normal',
      targetWindowId: tab.windowId,
      extra: { fillfail: (info && info.reason) || 'unknown', retrytab: String(tabId) },
    });
    return;
  }
  try {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch { /* 标签页已关闭 */ }
  // 来源页可能已跳到别的作用域（D-210）：不重试，直接在窗口里说明原因
  const scopeNow = getDomain(tab.url);
  if (info && info.scope && scopeNow && scopeNow !== info.scope) {
    await openUnlockWindow({
      intent: 'normal',
      targetWindowId: tab.windowId,
      extra: { fillfail: 'scope', retrytab: String(tabId) },
    });
    return;
  }
  const res = await retryFill(info, tabId);
  if (res.ok) {
    await rewriteNotification(id, 'IronVault：已重试填充', '已重新填充登录表单');
  } else {
    await openUnlockWindow({
      intent: 'normal',
      targetWindowId: tab.windowId,
      extra: { fillfail: res.reason, retrytab: String(tabId) },
    });
  }
}

async function retryFill(info, tabId) {
  if (!info || !info.key) return { ok: false, reason: 'unknown' };
  try {
    const entry = await entryForFill(info.key);
    if (!entry) return { ok: false, reason: 'missing' };
    const ok = await fillAndClosePanel(tabId, info.scope, entry, { maxRetries: 6 });
    return ok ? { ok: true } : { ok: false, reason: 'nofield' };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

chrome.notifications.onClicked.addListener((notificationId) => {
  const id = String(notificationId || '');
  console.info('[ironvault][notify] click', id);
  const route =
    id.startsWith(LEGACY_NOTIFY_PREFIX) ? 'legacy'
      : id.startsWith('iv-capture-') ? 'capture'
        : id.startsWith('iv-fill-') ? 'fill'
          : id.startsWith('iv-unlock-') ? 'unlock' : 'unknown';
  const run = async () => {
    if (route === 'capture') return handleCaptureNotificationClick(id);
    if (route === 'fill') return handleFillNotificationClick(id);
    if (route === 'unlock') return handleUnlockNotificationClick(id);
    // legacy / unknown：不开窗，只把这条改成失效说明
    await rewriteNotification(id, 'IronVault：该通知已失效', '通知来自旧版本或已处理，请重新操作');
  };
  run().catch((e) => {
    console.warn('[ironvault][notify] 处理失败：', e && (e.code || e.message));
    openUnlockWindow({ intent: 'normal' }).catch(() => {});
  });
});

// 解锁窗口打开侧边栏后的收尾：面板页自己调 sidePanel.open（手势在页面侧才有效），
// background 只负责把意图重投给可能尚未就绪的面板。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'PANEL_INTENT_RETRY') return false;
  (async () => {
    try {
      for (let i = 0; i < 10; i++) {
        const resp = await chrome.runtime.sendMessage({ type: 'PANEL_INTENT', tab: msg.intent }).catch(() => null);
        if (resp && resp.ok) { sendResponse({ ok: true }); return; }
        await new Promise((r) => setTimeout(r, 250));
      }
      sendResponse({ ok: false, error: '面板未就绪' });
    } catch (e) {
      sendResponse({ ok: false, error: e && e.message ? e.message : '意图投递失败' });
    }
  })();
  return true;
});
// 标签页关闭时清理其导航暂存（CAPTURE_STASH 按 tabId 持有，页面已不存在无从确认）
chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearAutoAttemptsForTab(tabId).catch(() => {});
  clearPendingFill(tabId).catch(() => {});
  try {
    await withStashLock(async () => {
      const { captureStashes = {} } = await chrome.storage.session.get('captureStashes');
      if (captureStashes[tabId] !== undefined) {
        delete captureStashes[tabId];
        await chrome.storage.session.set({ captureStashes });
      }
    });
  } catch { /* SW 终止竞态，忽略 */ }
});


// 切到未解锁的标签页时清徽标
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  if (!unlocked) chrome.action.setBadgeText({ tabId, text: '' });
});

// 监听解锁/锁定事件：只同步内存标记（handleTab 由 UNLOCK/LOCK 路径显式触发，
// 避免 storage 变更与显式调用各跑一次 handleTab、同页自动填充两遍）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.unlocked) {
    unlocked = !!changes.unlocked.newValue;
  }
});

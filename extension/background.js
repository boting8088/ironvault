// MV3 service worker：监听页面加载，经 Native Messaging 主机按域名匹配并填充登录表单。
// 后端已改为 Chrome Native Messaging 主机（无 HTTP 服务），本文件不再有任何 fetch 调用。

import { rpc } from './rpc.js';
import { genSessionKeyRaw, encryptWithKeyRaw, decryptWithKeyRaw } from './capture-crypto.js';
import { resolveFillTarget } from './fill-target.js';

// 取当前域名（去掉 www. 前缀以便匹配）。非 http/https 返回空串。
function getDomain(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return '';
    let host = u.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    return host;
  } catch {
    return '';
  }
}

// 从 content script 上报的 sender.url 推导归一化域名。
// 安全校验口径：不信任消息体里的 msg.domain/msg.url（页面可控），只信 sender。
function senderHostOf(sender) {
  const u = sender && (sender.url || sender.origin || '');
  if (!u) return '';
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

// 条目 url → 归一化域名：兼容无 scheme 的写法（如 "github.com/login"）
function entryDomain(url) {
  if (!url) return '';
  try {
    return getDomain(new URL(url).href);
  } catch { /* 无 scheme */ }
  return String(url).trim().toLowerCase().split(/[/?#]/)[0].replace(/^www\./, '');
}

// 严格点分层级比较（与后端 engine 一致）：判断 a 是否为 b 的子域，每级完整标签
function isSubdomainOf(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

// 填充方向与 autoFill 保持一致：frame 域名必须是目标域本身或其子域。
// 反向（frame 是目标的父域）不投递，避免子域条目的凭据落到父域页面。
function hostWithin(host, scope) {
  if (!host || !scope) return false;
  return host === scope || isSubdomainOf(host, scope);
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
  console.warn('[pv] fill exhausted retries for tab', tabId);
  return false;
}

// 未解锁状态通知去重（同一标签页 60 秒内不重复弹）
const notifiedUnlockTabs = new Set();
let notifiedUnlockCleanup = null;

// 每标签页只允许一次 handleTab 在跑：SPA 导航会连续触发多次，
// 并发执行会各跑一轮 DETECT 重试、重复填充、徽标抖动。
// 同一标签页的新请求记为「下一轮」，当前这轮结束后再跑。
const tabRuns = new Map(); // tabId -> { promise, pendingUrl }

async function handleTab(tabId, url) {
  const state = tabRuns.get(tabId);
  if (state) {
    state.pendingUrl = url;
    return state.promise;
  }
  const run = { promise: null, pendingUrl: null };
  run.promise = (async () => {
    let next = url;
    for (;;) {
      await doHandleTab(tabId, next);
      const queued = run.pendingUrl;
      if (!queued) break;
      run.pendingUrl = null;
      next = queued;
    }
  })().finally(() => { tabRuns.delete(tabId); });
  tabRuns.set(tabId, run);
  return run.promise;
}

async function doHandleTab(tabId, url) {
  await unlockedReady;
  const domain = getDomain(url);
  if (!domain) return;

  const { autoFill } = await loadAppSettings();

  // 1) 探测页面是否含登录表单，content script 注入可能晚于 onUpdated(complete)，
  //    按指数退避重试 DETECT（最多 6 次，约 9 秒）
  let detect;
  for (let di = 0; di < 6; di++) {
    try {
      detect = await chrome.tabs.sendMessage(tabId, { type: 'DETECT' });
      if (detect && detect.hasForm) break;
    } catch {
      // content script 未就绪，继续重试
    }
    await new Promise((r) => setTimeout(r, 500 * (di + 1)));
  }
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
    // 锁定态：提示用户解锁以自动填充（具体说明有几条匹配，而非泛泛的「解锁」）
    chrome.action.setBadgeText({ tabId, text: '🔒' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#e8a33d' });
    if (!notifiedUnlockTabs.has(tabId)) {
      notifiedUnlockTabs.add(tabId);
      if (!notifiedUnlockCleanup) {
        notifiedUnlockCleanup = setInterval(() => {
          notifiedUnlockTabs.clear();
        }, 60000);
        notifiedUnlockCleanup.unref?.();
      }
      chrome.notifications.create('pv-unlock-' + tabId, {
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
    if (entryHost === domain || isSubdomainOf(domain, entryHost)) {
      await sendFill(tabId, domain, qr.matches[0]);
    }
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    handleTab(tabId, tab.url).catch(() => {});
  }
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
const CLEAN_ALARM = 'pv-clean-captures';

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
// 导致 pvLastActiveAt 不再刷新（首次空闲就上锁）与过期暂存不被清理。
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
// __pvContentLoaded 标记——孤儿页的标记在旧世界（探针够不到），当前世界无标记
// 即视为未装载。不能调 getManifest 判活：探针所在世界永远是活的，恒返回存活。
// ─────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener((details) => {
  console.log('[ironvault] onInstalled:', details && details.reason, '→ 检查孤儿 content script');
  healOrphanContentScriptsOnce().catch((e) => console.warn('[pv] content script 自愈失败:', e.message));
});

// 触发保证：runtime.reload() 不保证触发 onInstalled，故自愈挂在 SW 顶层、
// 用 storage.session（扩展重载/浏览器重启即清空）做「本实例已扫」标记——
// 每次扩展重载后首个 SW 实例必扫一次；SW 后续休眠唤醒时标记仍在，跳过重扫。
(async () => {
  try {
    const { pvHealDone } = await chrome.storage.session.get('pvHealDone');
    if (!pvHealDone) await healOrphanContentScriptsOnce();
  } catch { /* storage.session 不可用等极端情况不阻塞 SW 启动 */ }
})();

async function healOrphanContentScriptsOnce() {
  const { pvHealDone } = await chrome.storage.session.get('pvHealDone');
  if (pvHealDone) return;
  await chrome.storage.session.set({ pvHealDone: Date.now() });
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
        func: () => (globalThis.__pvContentLoaded === true ? 'alive' : 'new'),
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
  await chrome.storage.session.set({ pvLastHeal: { at: Date.now(), tabs: tabs.length, healed, errors } });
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
// pvLastActiveAt；进入 idle 后按「now - lastActiveAt」比较用户阈值。
// ─────────────────────────────────────────────────────────────
const AUTO_LOCK_DEFAULT_MIN = 5;
const AUTO_LOCK_LAST_ACTIVE_KEY = 'pvLastActiveAt';
let autoLockMinutes = AUTO_LOCK_DEFAULT_MIN;

// 扩展设置以 config/server.json 为唯一真值（经 Native Host 读写）；60s 缓存。
let appSettings = { autoFill: false, autoLockMinutes: AUTO_LOCK_DEFAULT_MIN, defaultExpiryDays: 0 };
let appSettingsAt = 0;
const APP_SETTINGS_TTL = 60 * 1000;

function applyAppSettingsValues(values) {
  appSettings = {
    autoFill: !!values.autoFill,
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
        const r = await rpc('entry', { key: msg.key });
        const entry = r.entry;
        if (!entry) return sendResponse({ ok: false, error: '条目不存在' });
        if (entry.totpSecret) {
          try { entry.totp = (await rpc('totp', { secret: entry.totpSecret })).totp; } catch {}
        }
        // 内容脚本发起：只信 sender，填回发起 tab 并校验域名方向；
        // popup 发起（无 sender.tab）才允许用当前活动页。
        const senderTabId = sender && sender.tab ? sender.tab.id : null;
        const entryHost = entryDomain(entry.url);
        let activeTab = null;
        if (senderTabId == null) {
          [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!activeTab) return sendResponse({ ok: false, error: '无活动标签页' });
        }
        const target = resolveFillTarget({
          senderTabId,
          senderHost: senderHostOf(sender),
          entryHost,
          activeTabId: activeTab ? activeTab.id : null,
          activeHost: activeTab ? getDomain(activeTab.url || '') : '',
        });
        if (!target.ok) return sendResponse({ ok: false, error: target.error });
        const success = await sendFill(target.tabId, target.scope, entry, { maxRetries: 3 });
        sendResponse({ ok: true, success });
      })().catch((e) => sendResponse(failResp(e)));
      return true;
    }
    case 'UNLOCK': {
      // 后台解锁唯一的 host 进程；成功后置 unlocked 标记并触发当前页 autoFill。
      // 显式跑一次 handleTab（而非依赖 storage.onChanged），避免 storage 已是 true 时
      // 不再触发变更事件、导致解锁后 autoFill 不执行。
      (async () => {
        try {
          const r = await rpc('unlock', { password: msg.password });
          unlocked = true;
          await chrome.storage.local.set({ unlocked: true });
          await chrome.storage.session.remove('quickUnlockFailed');
          noteActive().catch(() => {});
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0] && tabs[0].url) handleTab(tabs[0].id, tabs[0].url).catch(() => {});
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
          chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0] && tabs[0].url) handleTab(tabs[0].id, tabs[0].url).catch(() => {});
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
    console.warn('[pv] capture encrypt failed:', e.message);
    return;
  }

  pendingCaptures.push({
    username,
    encPassword: encPw,
    domain,
    url,
    title,
    mode, // new / changed / unknown — popup 按此显示"保存"/"更新"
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
    if (mode === 'changed') {
      notifyTitle = 'IronVault：检测到密码已更改';
      notifyMsg = `${t}${who} — 点击此处更新保险库中的密码`;
    } else if (mode === 'new') {
      notifyTitle = 'IronVault：检测到登录尝试';
      notifyMsg = `${t}${who} — 点击此处保存凭据到保险库`;
    } else {
      // unknown：无法对比，中性提示
      notifyTitle = 'IronVault：检测到登录';
      notifyMsg = `${t}${who} — 点击此处检查是否保存`;
    }
    chrome.notifications.create('pv-capture-' + Date.now(), {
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


// 点通知 → 打开扩展 popup（default_popup 自动开）；无 popup 时退回聚焦窗口
chrome.notifications.onClicked.addListener(() => {
  chrome.action.openPopup?.().catch(() => {});
});
chrome.notifications.onButtonClicked?.addListener(() => {
  chrome.action.openPopup?.().catch(() => {});
});
// 标签页关闭时清理其导航暂存（CAPTURE_STASH 按 tabId 持有，页面已不存在无从确认）
chrome.tabs.onRemoved.addListener(async (tabId) => {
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

// popup 逻辑：解锁 / 列出条目 / 搜索 / 填充 / 锁定。
// 后端改为 Native Messaging 主机，且由 background 作为唯一连接持有者（MV3 正确模式）；
// 本文件不直接 connectNative，统一经 chrome.runtime.sendMessage 委托给 background。

import { decideUnlockView } from './unlock-view.js';
import { decryptWithKeyRaw } from './capture-crypto.js';

// 委托后台（唯一持有 Native Messaging 连接的组件）执行 vault 操作。
// 成功返回响应对象（含 ok:true），失败 reject（连接错误或业务错误）。
function bg(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) return reject(new Error(err.message));
      if (!resp || resp.ok === false) {
        const err = new Error((resp && resp.error) || '后台无响应');
        if (resp && typeof resp.code === 'string' && resp.code) err.code = resp.code;
        return reject(err);
      }
      resolve(resp);
    });
  });
}

const $ = (s) => document.querySelector(s);
const status = $('#status');
const connStatus = $('#conn-status');
const unlockPanel = $('#unlock-panel');
const entriesPanel = $('#entries-panel');
const configBtn = $('#config-btn');
const entryList = $('#entry-list');
const helloBtn = $('#hello-unlock-btn');
const passwordRow = $('#password-row');
const unlockHint = $('#unlock-hint');
const usePasswordBtn = $('#use-password-btn');
const retryHelloBtn = $('#retry-hello-btn');
const unlockNote = $('#unlock-note');
const quickUnlockReauthInput = $('#quick-unlock-reauth');

const tabBar = document.querySelector('#entries-panel .tabs');

function setTab(tab) {
  const root = document.querySelector('#entries-panel');
  if (!root) return;
  root.dataset.tab = tab;
  root.querySelectorAll('[role="tab"]').forEach((btn) => {
    const on = btn.dataset.tab === tab;
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.tabIndex = on ? 0 : -1;
  });
}

tabBar.addEventListener('click', (e) => {
  const tab = e.target.closest('[role="tab"]');
  if (tab) setTab(tab.dataset.tab);
});

// roving tabindex 必须配方向键：只有 aria-selected 的 tab 能被 Tab 到，
// 其余标签只能靠左右方向键切换（ARIA Tabs 模式要求）。
tabBar.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const tabs = [...tabBar.querySelectorAll('[role="tab"]')];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const step = e.key === 'ArrowRight' ? 1 : tabs.length - 1;
  const next = tabs[(i + step) % tabs.length];
  setTab(next.dataset.tab);
  next.focus();
});

// 解锁态：内存变量 + storage.local 标记（不存主密码）
let unlocked = false;

// 面板意图：默认页签为安全概况；待保存意图停在「待保存」。
// 只有侧边栏页面消费意图：解锁窗口与普通标签页同样是 popup.html，不能抢走意图。
let pendingIntent = null;
let isSidePanel = false;
let isUnlockWindow = false;

async function detectSidePanel() {
  try {
    const tab = await chrome.tabs.getCurrent();
    const win = await chrome.windows.getCurrent();
    isSidePanel = !tab && !!win && win.type === 'normal';
    isUnlockWindow = !!win && win.type === 'popup';
  } catch {
    isSidePanel = false;
    isUnlockWindow = false;
  }
  return isSidePanel;
}

// 解锁窗口参数：意图（normal / pending）与目标窗口（面板要打开的浏览器窗口）
const windowParams = new URLSearchParams(location.search);
let windowIntent = windowParams.get('intent') === 'pending' ? 'pending' : 'normal';
let windowTargetId = Number(windowParams.get('target')) || null;
// 通知点击带来的附加意图（2026-12-15 对齐）：
//   capturets  捕获通知「点击即保存」：解锁后按该时间戳自动写库并关窗
//   fillfail   填充失败原因：解锁后显示失败横幅 + 重试按钮
//   retrytab   重试的目标标签页
let autoSaveTs = Number(windowParams.get('capturets')) || null;
let fillFailReason = windowParams.get('fillfail') || '';
let fillRetryTabId = Number(windowParams.get('retrytab')) || null;
document.body.dataset.intent = windowIntent;

const FILL_FAIL_TEXT = {
  scope: '打开的页面与条目网址不一致（域名或端口不同）',
  missing: '条目已不存在',
  error: '填充过程出错',
  nofield: '页面上找不到可填充的登录框',
  unknown: '原因未知',
};

function showFillFailBanner(reason) {
  const box = $('#fill-fail-banner');
  const text = $('#fill-fail-text');
  if (!box || !text) return;
  text.textContent = '上次填充失败：' + (FILL_FAIL_TEXT[reason] || FILL_FAIL_TEXT.unknown);
  box.classList.remove('hidden');
}

function applyPanelIntent(tab) {
  if (!isSidePanel || tab !== 'pending') return;
  if (!unlocked) { pendingIntent = tab; return; } // 解锁后再应用
  setTab('pending');
}

async function consumePanelIntent() {
  if (!isSidePanel) return;
  try {
    const { ivPanelIntent } = await chrome.storage.session.get('ivPanelIntent');
    if (ivPanelIntent && ivPanelIntent.tab) applyPanelIntent(ivPanelIntent.tab);
    await chrome.storage.session.remove('ivPanelIntent');
  } catch { /* 会话存储不可用时忽略 */ }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'PANEL_INTENT') {
    if (!isSidePanel) return false; // 非面板页面不消费、不确认
    applyPanelIntent(msg.tab);
    chrome.storage.session.remove('ivPanelIntent').catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'WINDOW_INTENT') {
    if (!isUnlockWindow) return false;
    if (msg.intent === 'pending' || msg.intent === 'normal') {
      windowIntent = msg.intent;
      document.body.dataset.intent = windowIntent;
    }
    if (Number.isFinite(msg.targetWindowId) && msg.targetWindowId > 0) windowTargetId = msg.targetWindowId;
    if (msg.extra && typeof msg.extra === 'object') {
      if (msg.extra.capturets) autoSaveTs = Number(msg.extra.capturets) || autoSaveTs;
      if (msg.extra.fillfail) fillFailReason = String(msg.extra.fillfail);
      if (msg.extra.retrytab) fillRetryTabId = Number(msg.extra.retrytab) || fillRetryTabId;
    }
    if (unlocked && windowIntent === 'pending') setTab('pending');
    if (unlocked && fillFailReason) showFillFailBanner(fillFailReason);
    if (unlocked && autoSaveTs) {
      const ts = autoSaveTs;
      autoSaveTs = null;
      savePendingByTs(ts).then((r) => {
        setStatus(r.message, !r.ok);
        if (r.ok) setTimeout(() => window.close(), 800);
      }).catch(() => {});
    }
    updatePanelButton();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

// 解锁窗口的「打开侧边栏」按钮：点击是页面内手势，后台据此打开目标窗口的侧边栏。
const openPanelBtn = $('#open-panel-btn');

function updatePanelButton() {
  if (!openPanelBtn) return;
  openPanelBtn.classList.toggle('hidden', !(isUnlockWindow && unlocked && !!chrome.sidePanel));
}

async function requestOpenPanel(intent) {
  if (!chrome.sidePanel) throw new Error('sidePanel 不可用');
  const windowId = Number.isFinite(windowTargetId) && windowTargetId > 0 ? windowTargetId : null;
  if (windowId == null) throw new Error('缺少目标窗口');
  // 意图先写会话；不 await，保证下一步仍在手势的同一任务内
  const flag = intent
    ? chrome.storage.session.set({ ivPanelIntent: { tab: intent, at: Date.now() } })
    : chrome.storage.session.remove('ivPanelIntent');
  flag.catch(() => {});
  // 关键：sidePanel.open 必须由本页面在本任务内同步调用。经 background 转发会丢
  // 用户手势，实测报 “sidePanel.open() may only be called in response to a user gesture”。
  await chrome.sidePanel.open({ windowId });
  await flag.catch(() => {});
  // 面板可能刚加载、监听未就绪：交给 background 只做意图重投，不再由它 open
  if (intent) chrome.runtime.sendMessage({ type: 'PANEL_INTENT_RETRY', intent }).catch(() => {});
  return true;
}

openPanelBtn?.addEventListener('click', async () => {
  try {
    await requestOpenPanel(windowIntent === 'pending' ? 'pending' : undefined);
    window.close();
  } catch (e) {
    setStatus('侧边栏未能打开：' + (e && e.message), true);
  }
});

// 填充失败横幅的「重试」：交给后台按失败上下文重填（后台动作，不需要手势）
$('#fill-retry-btn')?.addEventListener('click', async () => {
  if (!fillRetryTabId) return;
  setStatus('正在重试填充…', false);
  try {
    const r = await bg({ type: 'RETRY_FILL', tabId: fillRetryTabId });
    if (r && r.ok) {
      setStatus('已重新填充 ✓', false);
      const box = $('#fill-fail-banner');
      if (box) box.classList.add('hidden');
      setTimeout(() => window.close(), 800);
    } else {
      setStatus('重试失败：' + ((r && r.error) || '未知原因'), true);
    }
  } catch (e) {
    setStatus('重试失败：' + (e && e.message), true);
  }
});

// 回到锁定界面：用于上锁按钮与自动上锁/外部锁定（storage.unlocked 变化），不残留条目内容。
function resetToLockedView(reason) {
  unlocked = false;
  manualPassword = false;
  setTab('overview');
  entriesPanel.classList.add('hidden');
  unlockPanel.classList.remove('hidden');
  configBtn.classList.add('hidden');
  const pw = $('#password');
  if (pw) pw.value = '';
  const entryList = $('#entry-list');
  if (entryList) entryList.replaceChildren();
  const pendingList = $('#pending-list');
  if (pendingList) pendingList.replaceChildren();
  const audit = $('#audit-summary');
  if (audit) { audit.replaceChildren(); audit.classList.add('hidden'); }
  const pendingCount = $('#tab-pending-count');
  if (pendingCount) pendingCount.classList.add('hidden');
  if (reason) setStatus(reason, false);
  applyConfigLockUI();
  refreshQuickUnlockUI().catch(() => {});
  updatePanelButton();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.unlocked) return;
  if (changes.unlocked.newValue) return; // 解锁由 afterUnlock 处理
  if (!unlocked) return;
  resetToLockedView('保险库已上锁');
});

function setStatus(msg, isError) {
  status.textContent = msg;
  status.className = isError ? 'error' : 'success';
}

// 根据解锁态启用/禁用需要解锁才能修改的配置输入框。
// auto-fill（自动填充开关）始终可用；auto-lock/default-expiry 未解锁时 disabled。
function applyConfigLockUI() {
  const lockable = ['#auto-lock', '#default-expiry', '#quick-unlock', '#quick-unlock-reauth'];
  for (const sel of lockable) {
    const el = $(sel);
    if (el) el.disabled = !unlocked;
  }
}

// 连接状态：头部小圆点（绿=正常），错误时圆点变红并在其下方展示错误详情。
// 「Native Host 已连接」属于开发者信息，正常态不再占一行。
const connDot = $('#conn-dot');
function setConn(okMsg, errMsg) {
  if (!connDot) return;
  if (errMsg) {
    connDot.className = 'dot err';
    connDot.title = errMsg;
    if (connStatus) {
      connStatus.textContent = '⚠ ' + errMsg;
      connStatus.className = 'conn-error';
      connStatus.classList.remove('hidden');
    }
  } else {
    connDot.className = 'dot ok';
    connDot.title = okMsg || 'Native Host 已连接';
    if (connStatus) connStatus.classList.add('hidden');
  }
}
setConn('Native Host 已连接');

// Quick Unlock 状态：缓存只在 Native Host 内存；重启后需主密码解锁一次。
let quickUnlockBusy = false;
let quickUnlockStatus = {};
let manualPassword = false;

function applyUnlockMethodUI() {
  if (unlocked) return;
  const view = decideUnlockView(quickUnlockStatus, { unlocked, manualPassword });
  helloBtn.classList.toggle('hidden', !view.showHello);
  passwordRow.classList.toggle('hidden', !view.showPassword);
  usePasswordBtn.classList.toggle('hidden', !view.showUsePassword);
  retryHelloBtn.classList.toggle('hidden', !view.showRetryHello);
  unlockNote.textContent = view.note;
  unlockNote.classList.toggle('hidden', !view.note);
  unlockHint.textContent = view.showHello
    ? '使用 Windows Hello 解锁本地保险库'
    : '输入主密码以解锁本地保险库';
  if (view.focus === 'hello') helloBtn.focus();
  else if (view.focus === 'password') $('#password').focus();
}

async function refreshQuickUnlockUI() {
  const box = $('#quick-unlock');
  if (!box) return;
  try {
    const s = await bg({ type: 'QUICK_UNLOCK_STATUS' });
    quickUnlockStatus = s;
    const available = s.available === 'Available';
    box.checked = !!s.policyEnabled;
    box.disabled = !unlocked || !available || !s.vaultV2 || quickUnlockBusy;
    box.title = !s.vaultV2
      ? '需先启用第二因素（v2）'
      : (!available
        ? 'Windows Hello 不可用：' + s.available
        : (!s.cached && s.policyEnabled ? '重启后首次用主密码解锁时会要求 Hello 重建缓存' : ''));
    if (quickUnlockReauthInput) {
      const days = Number.isInteger(s.masterReauthDays) ? s.masterReauthDays : 7;
      if (document.activeElement !== quickUnlockReauthInput) quickUnlockReauthInput.value = String(days);
      quickUnlockReauthInput.disabled = !unlocked || !s.vaultV2 || quickUnlockBusy;
    }
  } catch {
    quickUnlockStatus = {};
  }
  applyUnlockMethodUI();
}

// 扩展设置：config/server.json 为唯一真值；首次打开时把旧 chrome.storage 值迁移到 host。
let appSettings = { autoFill: false, autoSubmit: false, autoLockMinutes: 5, defaultExpiryDays: 0 };

async function loadAppSettings() {
  const legacy = await chrome.storage.local.get(['autoFill', 'autoLockMinutes', 'defaultExpiryDays']);
  let res = null;
  try {
    res = await bg({ type: 'APP_SETTINGS_GET' });
  } catch {
    res = null;
  }
  if (!res) {
    appSettings = {
      autoFill: !!legacy.autoFill,
      autoLockMinutes: typeof legacy.autoLockMinutes === 'number' ? legacy.autoLockMinutes : 5,
      defaultExpiryDays: typeof legacy.defaultExpiryDays === 'number' ? legacy.defaultExpiryDays : 0,
    };
  } else {
    const patch = {};
    for (const key of ['autoFill', 'autoLockMinutes', 'defaultExpiryDays']) {
      if (res.sources && res.sources[key] === 'default' && legacy[key] !== undefined
          && JSON.stringify(legacy[key]) !== JSON.stringify(res.values[key])) {
        patch[key] = legacy[key];
      }
    }
    let migrated = true;
    if (Object.keys(patch).length) {
      try {
        res = await bg({ type: 'APP_SETTINGS_SET', patch });
      } catch {
        migrated = false;
      }
    }
    appSettings = { ...appSettings, ...res.values };
    if (migrated) await chrome.storage.local.remove(['autoFill', 'autoLockMinutes', 'defaultExpiryDays']);
  }
  $('#auto-fill').checked = !!appSettings.autoFill;
  $('#auto-submit').checked = !!appSettings.autoSubmit;
  $('#auto-lock').value = typeof appSettings.autoLockMinutes === 'number' ? appSettings.autoLockMinutes : 5;
  $('#default-expiry').value = appSettings.defaultExpiryDays > 0 ? appSettings.defaultExpiryDays : 0;
}

// 初始未解锁：禁用需解锁的配置输入
applyConfigLockUI();

(async () => {
  await detectSidePanel();
  const { unlocked: wasUnlocked } = await chrome.storage.local.get('unlocked');
  await loadAppSettings().catch(() => {});
  // Hello 弹窗可能让 popup 失焦关闭；重开时若宿主仍解锁则恢复列表（LIST 是唯一真值）
  if (wasUnlocked) {
    try {
      const data = await bg({ type: 'LIST' });
      await afterUnlock(data.entries);
    } catch {
      await chrome.storage.local.remove('unlocked');
      // 恢复失败必须显式提示：否则用户只看到解锁面板，头部却仍显示「已连接」，
      // 既不知道为什么被锁，也无从判断主机是否在线
      setConn('', '无法连接本机主机，请运行 node src/cli.js host install 并加载扩展');
      setStatus('未能恢复解锁状态，请重新解锁', true);
    }
  }
  await consumePanelIntent();
  updatePanelButton();
  refreshQuickUnlockUI().catch(() => {});
})();

// 解锁成功后的统一收尾：置解锁态 → 显示配置入口 → 载入条目 → 启用配置输入 →
// 刷新快速解锁 UI → 设置状态与连接提示。三条解锁路径（主密码 / Windows Hello /
// 重开恢复）共用同一个 helper，避免各写一份后逐渐漂移（恢复路径曾漏设连接状态）。
async function afterUnlock(entries) {
  unlocked = true;
  manualPassword = false;
  setStatus('已解锁', false);
  setConn('Native Host 已连接');
  // 通知点击「同意保存」：解锁后先写库并关窗，不再把用户送到待保存页
  if (isUnlockWindow && autoSaveTs) {
    const ts = autoSaveTs;
    autoSaveTs = null;
    const res = await savePendingByTs(ts);
    await loadEntries(entries);
    if (res.ok) {
      setStatus(res.message, false);
      setTimeout(() => window.close(), 800);
      return;
    }
    setStatus(res.message, true);
    setTab('pending');
    return;
  }
  // 解锁窗口只当密码框：解锁这次点击本身就是有效手势，先抢时间把侧边栏作为落点
  // 打开（手势约 5 秒；主密码通常 1 秒内完成，Hello 可能超时），成功即关窗；
  // 失败（手势过期/被拒）退回窗口内界面，保留「打开侧边栏」按钮。
  if (isUnlockWindow && chrome.sidePanel) {
    try {
      await requestOpenPanel(windowIntent === 'pending' ? 'pending' : undefined);
      window.close();
      return;
    } catch {
      if (windowIntent === 'pending') setTab('pending');
      setStatus('侧边栏未能自动打开，可点右上角按钮打开', false);
    }
  }
  configBtn.classList.remove('hidden');
  await loadEntries(entries);
  if (pendingIntent) { applyPanelIntent(pendingIntent); pendingIntent = null; }
  // 填充失败通知带来的窗口：解锁后显示原因 + 重试按钮
  if (isUnlockWindow && fillFailReason) showFillFailBanner(fillFailReason);
  applyConfigLockUI();
  refreshQuickUnlockUI().catch(() => {});
  updatePanelButton();
}

// 解锁：输入主密码 → 委托后台 UNLOCK（后台持有唯一的 Native Messaging 连接）
$('#unlock-btn').addEventListener('click', async () => {
  const pw = $('#password').value;
  if (!pw) return setStatus('请输入主密码', true);
  $('#unlock-btn').disabled = true;
  try {
    setStatus('解锁中...');
    const data = await bg({ type: 'UNLOCK', password: pw, windowId: windowTargetId });
    await afterUnlock(data.entries);
  } catch (e) {
    // 区分「主密码错误」与「本机主机无法连接」
    // 按稳定错误码判断，不再匹配中文文案（文案会随措辞漂移）
    const isConn = e.code === 'HOST_DISCONNECTED';
    if (isConn) {
      setConn('', '无法连接本机主机，请运行 node src/cli.js host install 并加载扩展');
    }
    setStatus(e.message, true);
  }
  $('#unlock-btn').disabled = false;
});

// 回车解锁
$('#password').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#unlock-btn').click();
});

// Windows Hello 快速解锁：默认入口；失败/取消后本轮退回主密码。
async function runQuickUnlock() {
  helloBtn.disabled = true;
  retryHelloBtn.disabled = true;
  try {
    setStatus('Windows Hello 验证中...');
    const data = await bg({ type: 'QUICK_UNLOCK', windowId: windowTargetId });
    await afterUnlock(data.entries);
  } catch (e) {
    manualPassword = true;
    quickUnlockStatus = { ...quickUnlockStatus, quickUnlockFailed: true };
    applyUnlockMethodUI();
    setStatus(e.message, true);
    $('#password').focus();
  }
  helloBtn.disabled = false;
  retryHelloBtn.disabled = false;
}

helloBtn.addEventListener('click', runQuickUnlock);
retryHelloBtn.addEventListener('click', runQuickUnlock);

usePasswordBtn.addEventListener('click', () => {
  manualPassword = true;
  setStatus('', false);
  applyUnlockMethodUI();
  $('#password').focus();
});

// 加载条目列表
async function loadEntries(entries) {
  unlockPanel.classList.add('hidden');
  entriesPanel.classList.remove('hidden');
  $('#search').value = '';
  renderEntries(entries);
  renderAuditSummary(entries);
  await renderPending();
  setTab('overview');
}

// 健康概览：本地审计（弱口令/重复/过期，经 AUDIT → native-host engine.audit）
// + 泄露命中数（条目 breachedAt 由 CLI `vault audit --breach` 持久化，扩展链路不触网）。
// 全部用 DOM API + textContent 构造，不拼 HTML。审计调用失败（主机离线等）时
// 静默隐藏该行，不影响条目列表。
function renderAuditSummary(entries) {
  const box = $('#audit-summary');
  if (!box) return;
  bg({ type: 'AUDIT' })
    .then((a) => {
      const leaked = (entries || []).filter((e) => e.breachedAt).length;
      const expired = a.expired.length;
      const soon = (entries || []).filter((e) => e.soonExpiring && !e.expired).length;
      const problems = leaked + expired + soon;
      const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      };
      box.textContent = '';
      const line = el('p', 'ov-line');
      line.appendChild(el('span', '', '共 '));
      line.appendChild(el('b', '', String(a.total)));
      line.appendChild(el('span', '', ' 条凭据，'));
      line.appendChild(problems > 0
        ? el('b', 'bad', problems + ' 项需要处理')
        : el('b', 'ok', '暂无需要处理的问题'));
      box.appendChild(line);

      const grid = el('div', 'risk-grid');
      const card = (cls, label, n) => {
        const d = el('div', 'risk ' + cls);
        d.dataset.zero = n === 0 ? 'true' : 'false';
        d.appendChild(el('b', '', String(n)));
        d.appendChild(el('span', '', label));
        return d;
      };
      grid.appendChild(card('risk-breach', '已泄露', leaked));
      grid.appendChild(card('risk-expired', '已过期', expired));
      grid.appendChild(card('risk-soon', '即将过期', soon));
      box.appendChild(grid);
      box.classList.remove('hidden');
    })
    .catch(() => box.classList.add('hidden'));
}

// 渲染待保存凭据队列
async function renderPending() {
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const panel = $('#pending-panel');
  const list = $('#pending-list');
  list.innerHTML = '';
  const badge = $('#tab-pending-count');
  badge.textContent = String(pendingCaptures.length);
  badge.classList.toggle('hidden', pendingCaptures.length === 0);
  if (!pendingCaptures.length) {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  for (const c of pendingCaptures) {
    const div = document.createElement('div');
    div.className = 'pending-item';
    // mode='changed' 显示"更新"，其他显示"保存"
    const saveLabel = c.mode === 'changed' ? '更新' : '保存';
    const badge = c.mode === 'changed' ? ' · 密码已更改' : (c.mode === 'new' ? ' · 新凭据' : '');
    div.innerHTML = `
      <div>
        <div class="entry-title">${escapeHtml(c.title || c.domain)}</div>
        <div class="entry-user">${escapeHtml(c.username || '(无用户名)')} · ${escapeHtml(c.domain)}${badge}</div>
      </div>
      <div class="entry-actions">
        <button class="btn-sm" data-action="save" data-domain="${escapeHtml(c.domain)}" data-user="${escapeHtml(c.username)}">${saveLabel}</button>
        <button class="btn-sm" data-action="ignore" data-domain="${escapeHtml(c.domain)}" data-user="${escapeHtml(c.username)}">忽略</button>
      </div>`;
    list.appendChild(div);
  }
}

// 保存一条待保存凭据：解密 → ADD 写库 → 出队 → 刷新列表。
// 列表按钮与「点通知即保存」共用；失败一律保留条目，让用户还能重试或忽略（D-214）。
async function savePendingItem(item) {
  let password;
  try {
    password = await decryptCapture(item.encPassword);
  } catch {
    return { ok: false, message: '该待存凭据已失效（会话密钥已清），请重新登录以再次捕获' };
  }
  try {
    // 后端已持有派生密钥，直接 ADD 写库，无需再传主密码。
    // 契约：entry:{ title, username, passwordForEntry, url, note, expiresInDays }
    let defaultExpiryDays = appSettings.defaultExpiryDays;
    try {
      const app = await bg({ type: 'APP_SETTINGS_GET' });
      defaultExpiryDays = app.values.defaultExpiryDays;
    } catch { /* 用本地缓存 */ }
    const expDays = (typeof defaultExpiryDays === 'number' && defaultExpiryDays > 0) ? defaultExpiryDays : undefined;
    const data = await bg({
      type: 'ADD',
      entry: {
        title: item.title,
        username: item.username,
        passwordForEntry: password,
        url: item.url,
        expiresInDays: expDays,
      },
    });
    const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
    await chrome.storage.local.set({ pendingCaptures: pendingCaptures.filter((c) => c.ts !== item.ts) });
    await renderPending();
    // 刷新条目列表让新条目立即可见
    try {
      const listResp = await bg({ type: 'LIST' });
      renderEntries(listResp.entries || []);
    } catch {}
    const actionMsg = {
      added: '已保存新凭据 ✓',
      updated: '已更新密码 ✓',
      skipped: '密码未变化，无需保存',
    };
    return {
      ok: data.action !== 'skipped',
      message: actionMsg[data.action] || '已保存 ✓',
      action: data.action,
    };
  } catch (err) {
    if (err.code === 'HOST_DISCONNECTED') setConn('', '无法连接本机主机，请运行 node src/cli.js host install 并加载扩展');
    return { ok: false, message: '保存失败: ' + err.message };
  }
}

async function savePendingByTs(ts) {
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const item = pendingCaptures.find((c) => c.ts === ts);
  if (!item) return { ok: false, message: '这条待保存凭据已处理或已过期' };
  return savePendingItem(item);
}

// 待保存凭据操作
$('#pending-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const { domain, user } = btn.dataset;
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const item = pendingCaptures.find((c) => c.domain === domain && c.username === user);
  if (!item) return;

  if (btn.dataset.action === 'ignore') {
    const rest = pendingCaptures.filter((c) => !(c.domain === domain && c.username === user));
    await chrome.storage.local.set({ pendingCaptures: rest });
    await renderPending();
    return;
  }

  // 保存：走共用实现（与「点通知即保存」同一条路径，失败保留条目）
  if (btn.dataset.action === 'save') {
    const r = await savePendingItem(item);
    setStatus(r.message, !r.ok);
  }
});

function renderEntries(entries) {
  entryList.innerHTML = '';
  if (!entries.length) {
    entryList.innerHTML = '<div class="entry-empty"><b>还没有保存的条目</b>在任意网页登录一次，IronVault 会询问是否保存。</div>';
    return;
  }
  for (const e of entries) {
    // 过期提醒：已过期标红加粗，临期（14 天内）标橙
    let expiryHtml = '';
    if (e.expired) {
      const days = Math.abs(e.daysToExpiry || 0);
      expiryHtml = `<div class="expiry-over">⚠ 密码已过期 ${days} 天，请及时修改</div>`;
    } else if (e.soonExpiring && e.daysToExpiry != null) {
      expiryHtml = `<div class="expiry-warn">密码将于 ${e.daysToExpiry} 天后过期，建议尽快修改</div>`;
    }
    // 泄露命中：CLI `vault audit --breach` 检测后持久化的标记（扩展链路不触网）
    let breachHtml = '';
    if (e.breachedAt) {
      const when = new Date(e.breachedAt).toISOString().slice(0, 10);
      breachHtml = `<div class="breach-over">⛔ 该密码命中已知泄露库（${escapeHtml(when)} 检测），请立即修改</div>`;
    }
    const div = document.createElement('div');
    div.className = 'entry';
    // id 来自主机（保险库条目），必须转义：引号/尖括号会破坏标记，
    // 且后续还用它拼 CSS 选择器（畸形 id 会让 querySelector 抛错）
    const safeId = escapeHtml(e.id);
    const safeDays = e.daysToExpiry != null ? escapeHtml(String(e.daysToExpiry)) : '';
    div.innerHTML = `
      <div class="entry-row">
        <div class="entry-main">
          <div class="entry-title">${escapeHtml(e.title)}</div>
          ${e.url ? `<div class="entry-url">${escapeHtml(e.url)}</div>` : ''}
          <div class="entry-user">${escapeHtml(e.username || '')}</div>
          ${breachHtml}
          ${expiryHtml}
        </div>
        <div class="entry-actions">
          <button class="btn-sm" data-action="fill" data-id="${safeId}">填充</button>
          <button class="btn-sm btn-more" data-action="more" data-id="${safeId}" title="更多操作">⋯</button>
        </div>
      </div>
      <div class="entry-drawer hidden" data-drawer="${safeId}">
        <div class="drawer-row">
          <button class="btn-sm" data-action="copy" data-id="${safeId}">复制密码</button>
        </div>
        <div class="expiry-edit">
          <span>过期：</span>
          <input type="number" min="0" class="expiry-input" data-id="${safeId}"
                 placeholder="${safeDays !== '' ? '剩 ' + safeDays + ' 天' : '天数'}" ${unlocked ? '' : 'disabled'} />
          <button class="btn-sm" data-action="set-expiry" data-id="${safeId}" ${unlocked ? '' : 'disabled'}>设过期</button>
          <button class="btn-sm" data-action="clear-expiry" data-id="${safeId}" ${unlocked ? '' : 'disabled'}>清除</button>
        </div>
      </div>`;
    entryList.appendChild(div);
  }
}

// 搜索过滤
$('#search').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  if (q) setTab('vault');
  let shown = 0;
  entryList.querySelectorAll('.entry').forEach((child) => {
    const hit = child.textContent.toLowerCase().includes(q);
    child.style.display = hit ? '' : 'none';
    if (hit) shown += 1;
  });
  const note = document.querySelector('#vault-panel .no-match');
  if (note) note.classList.toggle('hidden', !q || shown > 0);
});

// 条目操作（事件委托）
entryList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  if (action === 'more') {
    // 行内抽屉：展开/收起该条目的过期管理（低频功能不常驻占位）
    // 用 dataset 查找而不是拼 CSS 选择器（id 可能是任意字符串）
    const drawer = [...entryList.querySelectorAll('.entry-drawer')]
      .find((n) => n.dataset.drawer === id);
    if (drawer) drawer.classList.toggle('hidden');
    return;
  }
  if (action === 'set-expiry') {
    if (!unlocked) { setStatus('需先解锁才能修改过期时间', true); return; }
    const input = [...entryList.querySelectorAll('.expiry-input')]
      .find((n) => n.dataset.id === id);
    const days = input ? Number(input.value) : NaN;
    if (!Number.isFinite(days) || days < 0) {
      alert('请输入有效的过期天数（>=0）');
      return;
    }
    console.info('[ironvault][expiry] 用户设置过期：id=%s, days=%d', id, days);
    setStatus('正在设置过期时间...', false);
    try {
      const resp = await bg({ type: 'SET_EXPIRY', id, expiresInDays: days });
      const expDate = new Date(resp.expiresAt).toISOString().slice(0, 10);
      console.info('[ironvault][expiry] 设置成功：id=%s, 将于 %s 过期', id, expDate);
      const listResp = await bg({ type: 'LIST' });
      renderEntries(listResp.entries || []);
      setStatus(`已设置，将于 ${expDate}（${days}天后）过期`, false);
    } catch (e) {
      console.error('[ironvault][expiry] 设置失败：', e.message);
      alert('设置失败：' + e.message);
    }
    return;
  }
  if (action === 'clear-expiry') {
    if (!unlocked) { setStatus('需先解锁才能修改过期时间', true); return; }
    console.info('[ironvault][expiry] 用户清除过期：id=%s', id);
    setStatus('正在清除过期时间...', false);
    try {
      await bg({ type: 'SET_EXPIRY', id, expiresInDays: null });
      console.info('[ironvault][expiry] 清除成功：id=%s，已设为永不过期', id);
      const listResp = await bg({ type: 'LIST' });
      renderEntries(listResp.entries || []);
      setStatus('已清除过期时间（永不过期）', false);
    } catch (e) {
      console.error('[ironvault][expiry] 清除失败：', e.message);
      alert('清除失败：' + e.message);
    }
    return;
  }
  if (action === 'fill') {
    try {
      // 委托 background 完成「取条目 →（可选 TOTP）→ frame 定向填充」全链路：
      // 凭据不再经 popup 直接 sendMessage 广播到全 tab（跨域 iframe 可被动接收）
      const resp = await bg({ type: 'FILL_TAB', key: id });
      // bg() 在 resp.ok===false 时已 reject，这里再判一次是死代码
      if (resp.navigating) setStatus('正在打开条目网址...', false);
      else setStatus(resp.success ? '已填充 ✓' : '未找到输入框', !resp.success);
    } catch (err) {
      setStatus('填充失败: ' + err.message, true);
    }
  }

  if (action === 'copy') {
    try {
      setStatus('复制中...', false);
      // 复制下沉到主机：从已解锁引擎取凭据（密码/TOTP 自动判定），Win32 写入
      // 并挂「排除剪贴板历史/云同步」标记（防 Win+V 历史泄露），15 秒哈希比对
      // 清空——navigator.clipboard.writeText 无排除标记，密码会进历史与云剪贴板
      const resp = await bg({ type: 'CLIP_COPY', key: id, kind: 'auto' });
      setStatus(resp.kind === 'totp' ? 'TOTP 已复制（15 秒后自动清空）' : '密码已复制（15 秒后自动清空）', false);
    } catch (err) {
      setStatus('复制失败: ' + err.message, true);
    }
  }
});

// 锁定：委托后台锁定唯一的 host 进程，清 unlocked 标记，回到解锁面板
$('#lock-btn').addEventListener('click', async () => {
  try { await bg({ type: 'LOCK' }); } catch {}
  await chrome.storage.local.remove('unlocked');
  resetToLockedView('保险库已上锁（详见后台日志 [ironvault][lock]）');
  console.info('[ironvault][popup] 用户点击上锁，已回到解锁面板');
});

// 配置按钮：切到设置标签
$('#config-btn').addEventListener('click', () => setTab('settings'));

// 配置返回按钮（新界面默认隐藏，保留监听仅兼容旧结构）
$('#config-back-btn').addEventListener('click', () => setTab('overview'));

// 自动填充开关
$('#auto-fill').addEventListener('change', async (e) => {
  const want = e.target.checked;
  try {
    const r = await bg({ type: 'APP_SETTINGS_SET', patch: { autoFill: want } });
    appSettings = { ...appSettings, ...r.values };
    setStatus(want ? '已开启自动填充（唯一匹配时自动填）' : '已关闭自动填充', false);
  } catch (err) {
    e.target.checked = !want;
    setStatus(err.message, true);
  }
});

// 填充后自动登录开关（默认关闭；提交行为在 content 侧实现）
$('#auto-submit').addEventListener('change', async (e) => {
  const want = e.target.checked;
  try {
    const r = await bg({ type: 'APP_SETTINGS_SET', patch: { autoSubmit: want } });
    appSettings = { ...appSettings, ...r.values };
    setStatus(want ? '已开启填充后自动登录' : '已关闭填充后自动登录', false);
  } catch (err) {
    e.target.checked = !want;
    setStatus(err.message, true);
  }
});

// Windows Hello 快速解锁开关：启用时必须先解锁（需要内存中的最终密钥）
$('#quick-unlock').addEventListener('change', async (e) => {
  const want = e.target.checked;
  if (!unlocked) {
    e.target.checked = !want;
    setStatus('需先解锁才能修改快速解锁设置', true);
    return;
  }
  quickUnlockBusy = true;
  e.target.disabled = true;
  try {
    if (want) {
      setStatus('正在配置 Windows Hello，请完成系统验证...');
      await bg({ type: 'QUICK_UNLOCK_ENABLE' });
      const { quickUnlockWarned } = await chrome.storage.local.get('quickUnlockWarned');
      if (!quickUnlockWarned) {
        await chrome.storage.local.set({ quickUnlockWarned: true });
        setStatus('已启用；每次快速解锁都会要求 Windows Hello。注意：解锁后的进程内存仍可能被同用户恶意程序读取。', false);
      } else {
        setStatus('已启用 Windows Hello 快速解锁', false);
      }
    } else {
      await bg({ type: 'QUICK_UNLOCK_DISABLE' });
      setStatus('已关闭 Windows Hello 快速解锁，缓存已清除', false);
    }
  } catch (err) {
    e.target.checked = !want;
    setStatus(err.message, true);
  } finally {
    quickUnlockBusy = false;
    await refreshQuickUnlockUI().catch(() => {});
  }
});

// 主密码复验周期：写 Quick Unlock policy，不要求主密码（配置文件本身用户可编辑）
quickUnlockReauthInput.addEventListener('change', async () => {
  if (!unlocked) {
    setStatus('需先解锁才能修改主密码复验周期', true);
    return;
  }
  const days = Number(quickUnlockReauthInput.value);
  if (!Number.isInteger(days) || days < 0 || days > 365) {
    setStatus('主密码复验周期需为 0-365 的整数', true);
    quickUnlockReauthInput.value = String(quickUnlockStatus.masterReauthDays ?? 7);
    return;
  }
  quickUnlockReauthInput.disabled = true;
  try {
    await bg({ type: 'QUICK_UNLOCK_SET_REAUTH', days });
    setStatus(days === 0 ? '已关闭主密码复验' : `主密码复验周期已设为每 ${days} 天`, false);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    quickUnlockReauthInput.blur();
    await refreshQuickUnlockUI().catch(() => {});
  }
});

// 自动上锁阈值设置：写共享配置，必须解锁后才能修改
$('#auto-lock').addEventListener('change', async (e) => {
  const m = Math.max(0, Math.min(240, parseInt(e.target.value, 10) || 0));
  if (!unlocked) {
    $('#auto-lock').value = typeof appSettings.autoLockMinutes === 'number' ? appSettings.autoLockMinutes : 5;
    setStatus('需先解锁才能修改自动上锁配置', true);
    return;
  }
  $('#auto-lock').value = m;
  try {
    const r = await bg({ type: 'APP_SETTINGS_SET', patch: { autoLockMinutes: m } });
    appSettings = { ...appSettings, ...r.values };
    setStatus(m > 0 ? `已设置空闲 ${m} 分钟后自动上锁` : '已禁用自动上锁', false);
  } catch (err) {
    $('#auto-lock').value = typeof appSettings.autoLockMinutes === 'number' ? appSettings.autoLockMinutes : 5;
    setStatus(err.message, true);
  }
});

// 默认密码过期天数：写共享配置，必须解锁后才能修改；仅影响此后新保存的凭据。
$('#default-expiry').addEventListener('change', async (e) => {
  const d = Math.max(0, Math.min(3650, parseInt(e.target.value, 10) || 0));
  if (!unlocked) {
    $('#default-expiry').value = appSettings.defaultExpiryDays > 0 ? appSettings.defaultExpiryDays : 0;
    setStatus('需先解锁才能修改过期时间配置', true);
    return;
  }
  $('#default-expiry').value = d;
  try {
    const r = await bg({ type: 'APP_SETTINGS_SET', patch: { defaultExpiryDays: d } });
    appSettings = { ...appSettings, ...r.values };
    setStatus(d > 0 ? `新保存凭据默认 ${d} 天后过期提醒` : '新保存凭据不设过期', false);
  } catch (err) {
    $('#default-expiry').value = appSettings.defaultExpiryDays > 0 ? appSettings.defaultExpiryDays : 0;
    setStatus(err.message, true);
  }
});

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// 用会话密钥（storage.session 中的 captureKeyRaw）解密待存凭据的密码。
// 加解密实现在 capture-crypto.js（与 background.js 共用）；密钥不存在（浏览器已重启
// 清空 session）或密文损坏时抛错，由调用方处理。
async function decryptCapture(enc) {
  const { captureKeyRaw } = await chrome.storage.session.get('captureKeyRaw');
  return decryptWithKeyRaw(enc, captureKeyRaw);
}

// 打开弹窗时清过期项（TTL 与 background.js 一致，60 秒）；密码字段为 AES-GCM 密文，非明文。
const CAPTURE_TTL_MS = 60 * 1000;
(async () => {
  const { pendingCaptures = [] } = await chrome.storage.local.get('pendingCaptures');
  const now = Date.now();
  const alive = pendingCaptures.filter((c) => now - (c.ts || 0) < CAPTURE_TTL_MS);
  if (alive.length !== pendingCaptures.length) {
    await chrome.storage.local.set({ pendingCaptures: alive });
  }
})();

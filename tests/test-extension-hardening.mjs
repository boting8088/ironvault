// 扩展侧加固守卫（源码契约）：background/popup/content/manifest 的关键不变量。
// 这些文件在 MV3 运行时里依赖 chrome API 与 DOM，无法在 Node 里整体加载，
// 因此按「源码级契约」逐条钉住行为，防止改动后静默失效（与仓库既有
// test-hardening-contracts / test-popup-a11y / test-overlay-width 同款做法）。
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const bg = read('extension/background.js');
const popup = read('extension/popup.js');
const content = read('extension/content.js');
const manifest = JSON.parse(read('extension/manifest.json'));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① fillId 必须不可猜（顺序计数器会让同源 frame 猜到并订阅凭据投递）──
assert.match(bg, /crypto\.randomUUID\(\)/, 'fillId 应用 crypto.randomUUID()');
assert.doesNotMatch(bg, /fillSeq/, '不得再用自增计数器当 fillId');
ok('fillId 使用不可猜的随机 id');

// ── ② storage.session 读改写必须串行 + 会话密钥记忆化 ──
assert.match(bg, /sessionKeyPromise/, '会话密钥必须记忆化在途 promise');
assert.match(bg, /function withStashLock/, '暂存读改写必须走串行锁');
{
  function* unlockedStashReads(src) {
    const re = /captureStashes = \{\} \} = await chrome\.storage\.session\.get\('captureStashes'\)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const before = src.slice(Math.max(0, m.index - 400), m.index);
      if (!/withStashLock\(async/.test(before)) yield m.index;
    }
  }
  const reads = [...unlockedStashReads(bg)];
  assert.strictEqual(reads.length, 0, 'captureStashes 的每次读改写都必须在 withStashLock 内');
  assert.ok((bg.match(/withStashLock\(async/g) || []).length >= 4, '读改写点应覆盖暂存/晋升/删除/标签关闭');
}
ok('storage.session 读改写串行化 + 会话密钥记忆化');

// ── ③ 清理 alarm 不得被同名 create 反复重置 ──
assert.match(bg, /await chrome\.alarms\.get\(CLEAN_ALARM\)/, '创建前必须先查同名 alarm');
ok('清理 alarm 先查后建');

// ── ④ 应用设置读取失败也要进 TTL（否则每个标签页都等满一次 rpc 超时）──
assert.match(
  bg,
  /catch \{[\s\S]{0,160}?appSettingsAt = Date\.now\(\)/,
  'loadAppSettings 失败分支必须记录时间戳'
);
ok('应用设置失败负缓存');

// ── ⑤ 解锁态初始化是异步的：消费前必须 await unlockedReady ──
assert.match(bg, /const unlockedReady = \(async/, '必须保留初始化 promise');
const awaits = (bg.match(/await unlockedReady/g) || []).length;
assert.ok(awaits >= 2, 'handleTab 与 checkAutoLock 都应 await unlockedReady');
ok('解锁初始化竞态已收口');

// ── ⑥ 每个标签页只允许一次 handleTab 在跑 ──
assert.match(bg, /const tabRuns = new Map\(\)/, '需要 per-tab 在途表');
assert.match(bg, /async function doHandleTab/, 'handleTab 需要委托到单轮实现');
ok('handleTab 按标签页合并');

// ── ⑦ popup：bg() 已 reject，resp.ok 的二次判断是死代码 ──
assert.doesNotMatch(popup, /if \(!resp\.ok\) throw/, '不得保留永远不成立的 resp.ok 判断');
ok('popup 死代码已清理');

// ── ⑧ popup：条目 id 必须转义，且不得用拼接选择器查找 ──
assert.match(popup, /const safeId = escapeHtml\(e\.id\)/, 'id 必须转义后写入标记');
assert.doesNotMatch(popup, /data-id="\$\{e\.id\}"/, '不得把未转义的 id 写进属性');
assert.doesNotMatch(popup, /\[data-drawer="\$\{id\}"\]/, '不得用拼接的 CSS 选择器查找');
assert.match(popup, /dataset\.drawer === id/, '抽屉查找应走 dataset');
ok('popup 条目 id 转义 + dataset 查找');

// ── ⑨ popup：解锁成功序列必须走同一个 helper ──
assert.match(popup, /async function afterUnlock\(/, '必须有统一的解锁收尾 helper');
const calls = (popup.match(/afterUnlock\(/g) || []).length;
assert.ok(calls >= 4, '三条解锁路径（主密码/Hello/重开恢复）都应调用 afterUnlock');
ok('popup 解锁成功序列收敛到单一 helper');

// ── ⑩ popup：恢复失败必须显式提示（不能假绿连接状态）──
assert.match(
  popup,
  /未能恢复解锁状态/,
  '恢复失败必须给出可见提示'
);
assert.match(popup, /setConn\('',/, '恢复失败必须把连接状态标为错误');
ok('popup 恢复失败不再假绿');

// ── ⑪ content：fire-and-forget 的 sendMessage 必须吃掉异步拒绝 ──
assert.match(content, /function ivSend\(/, '必须有统一发送 helper');
assert.doesNotMatch(
  content,
  /try \{ chrome\.runtime\.sendMessage\(/,
  '不得再用 try/catch 包裹 sendMessage（抓不到异步拒绝）'
);
ok('content sendMessage 统一走 ivSend');

// ── ⑫ content：填充目标跟随焦点，用户名不得跨表单配对 ──
assert.match(content, /ivLastFocus/, '必须记住最近聚焦的元素');
assert.match(content, /ivClearLastFill/, '捕获到新凭据后必须清掉旧的补种状态');
assert.match(content, /el\.form === scope|scope\.contains\(/, '用户名候选必须限制在同一表单');
ok('content 填充目标跟随焦点 + 同表单配对');

// ── ⑬ manifest：内容脚本注入范围与 host_permissions 对齐（只 http/https）──
{
  const cs = manifest.content_scripts || [];
  assert.ok(cs.length > 0, 'manifest 应有 content_scripts');
  for (const entry of cs) {
    assert.ok(
      !entry.matches.includes('<all_urls>'),
      '内容脚本不得注入 file:// 与 ftp://（与 host_permissions 不一致）'
    );
    for (const m of entry.matches) {
      assert.ok(/^https?:\/\//.test(m), '只允许 http(s) 源：' + m);
    }
  }
  assert.deepStrictEqual(
    cs[0].matches.slice().sort(),
    manifest.host_permissions.slice().sort(),
    'content_scripts.matches 必须与 host_permissions 一致'
  );
  ok('manifest 注入范围与 host_permissions 对齐');
}

// ── ⑭ 侧边栏入口契约（S-11，S-20 修订）：图标点击由浏览器原生打开，onClicked 仅作降级 ──
{
  assert.ok(manifest.permissions.includes('sidePanel'), 'manifest 必须声明 sidePanel 权限');
  assert.ok(
    manifest.side_panel && manifest.side_panel.default_path === 'popup.html',
    'side_panel.default_path 必须指向 popup.html'
  );
  assert.ok(
    !manifest.action || !manifest.action.default_popup,
    '不得保留 action.default_popup（否则 action.onClicked 不派发）'
  );
  assert.match(
    bg,
    /setPanelBehavior\(\{ openPanelOnActionClick: true \}\)/,
    '图标点击应由浏览器原生打开侧边栏（setPanelBehavior）'
  );
  assert.match(bg, /chrome\.action\.onClicked\.addListener/, '旧浏览器降级仍需 onClicked');
  assert.match(bg, /chrome\.sidePanel\.open\(\{ windowId \}\)/, '降级路径必须打开侧边栏');
  assert.doesNotMatch(bg, /chrome\.action\.openPopup/, '不得再调用 action.openPopup');
  assert.match(bg, /openUnlockWindow/, '无手势与降级路径必须走解锁窗口');
  ok('侧边栏入口契约：setPanelBehavior 原生打开 + onClicked 降级、无 default_popup、无 openPopup');
}

// ── ⑮ 面板尺寸自适应契约（S-14 宽度部分）──
{
  const popupHtml = read('extension/popup.html');
  assert.doesNotMatch(popupHtml, /body\{width:380px/, 'body 不得写死 380px 宽度');
  assert.doesNotMatch(popupHtml, /#main-panel\{max-height:398px/, '主面板不得写死 398px 高度');
  assert.match(popupHtml, /body\{width:100%;height:100%/, 'body 必须填满面板宽度并占满高度');
  assert.match(
    popupHtml,
    /#main-panel\{flex:1 1 auto;min-height:0;overflow-y:auto/,
    '主面板必须自适应高度并内部滚动'
  );
  assert.match(popupHtml, /@media \(max-width:340px\)/, '窄面板渐进增强规则必须保留');
  ok('面板尺寸自适应契约：宽高自适应 + 内部滚动 + 窄宽增强');
}

// ── ⑯ 面板关闭时机与意图页签契约（S-14）──
{
  assert.match(bg, /chrome\.sidePanel\.close\(\{ windowId:/, '必须按窗口关闭侧边栏');
  assert.match(bg, /fillAndClosePanel/, '填充完成后必须关闭面板');
  assert.match(bg, /closeAllPanels/, '自动上锁必须关闭面板');
  assert.match(bg, /ivPanelIntent/, '必须通过会话标记传递面板意图');
  assert.match(popup, /PANEL_INTENT/, '面板必须处理意图消息');
  assert.match(popup, /consumePanelIntent/, '面板必须消费会话意图');
  assert.match(popup, /detectSidePanel/, '必须区分侧边栏与解锁窗口/标签页');
  assert.match(popup, /if \(!isSidePanel\) return false/, '非面板页面不得消费意图');
  ok('面板关闭时机与意图页签契约');
}

// ── ⑰ 解锁窗口契约（S-12）：意图、面板按钮、去重、自动上锁刷新 ──
{
  const popupHtml = read('extension/popup.html');
  assert.match(popupHtml, /id="open-panel-btn"/, '解锁窗口必须有「打开侧边栏」按钮');
  assert.match(bg, /openUnlockWindow\(\{ intent/, '解锁窗口必须携带意图');
  assert.match(bg, /WINDOW_INTENT/, '已有窗口必须能更新意图');
  assert.match(bg, /PANEL_INTENT_RETRY/, '后台必须处理面板意图重投请求');
  assert.doesNotMatch(bg, /OPEN_PANEL/, '不得再由后台代页面调 sidePanel.open（消息转发会丢用户手势）');
  {
    // 手势约束：sidePanel.open 必须在页面侧、由点击同一任务调用；经后台转发必挂
    const fn = popup.slice(popup.indexOf('async function requestOpenPanel'), popup.indexOf('openPanelBtn?.addEventListener'));
    assert.match(fn, /chrome\.sidePanel\.open\(\{ windowId \}\)/, 'sidePanel.open 必须在解锁窗口页面内直接调用');
    assert.doesNotMatch(fn, /OPEN_PANEL/, 'requestOpenPanel 不得再转发给后台代开');
  }
  assert.match(popup, /windowIntent/, '窗口页面必须读取意图');
  assert.match(popup, /resetToLockedView/, '锁定时必须回到解锁界面');
  assert.match(popup, /storage\.onChanged\.addListener/, '必须监听上锁以刷新窗口');
  ok('解锁窗口契约：意图、面板按钮、去重、上锁刷新');
}

// ── ⑱ 通知路由契约（S-23，2026-12-15 对齐）：能在后台完成就不开窗 ──
{
  assert.match(bg, /LEGACY_NOTIFY_PREFIX = 'pv-'/, '必须识别旧版本 pv-* 通知并只改文案');
  assert.match(bg, /function notifyTabId\(/, '通知路由必须从 ID 解析标签');
  assert.match(bg, /async function handleCaptureNotificationClick/, '捕获通知点击必须走「点击即保存」');
  assert.match(bg, /async function handleFillNotificationClick/, '填充失败通知点击必须走后台重试');
  assert.match(bg, /async function handleUnlockNotificationClick/, '解锁通知点击必须有独立路由');
  assert.doesNotMatch(bg, /onButtonClicked/, '通知没有按钮，不得保留 onButtonClicked 死监听');
  {
    // 捕获：已解锁直接写库；锁定态开窗但带 autosave；条目已处理则只改文案
    const capFn = bg.slice(bg.indexOf('async function handleCaptureNotificationClick'), bg.indexOf('async function savePendingCapture'));
    assert.match(capFn, /savePendingCapture\(item, tabId\)/, '已解锁时点通知必须直接写库');
    assert.match(capFn, /autosave: '1'/, '锁定态开窗必须带自动保存意图');
    assert.match(capFn, /该通知已失效/, '待保存已处理时不得开窗，只改写文案');
  }
  {
    // 填充失败：作用域校验 + 后台重试 + 失败带原因开窗
    const fillFn = bg.slice(bg.indexOf('async function handleFillNotificationClick'), bg.indexOf('async function retryFill'));
    assert.match(fillFn, /scopeNow !== info\.scope/, '重试前必须校验作用域');
    assert.match(fillFn, /extra: \{ fillfail:/, '失败时必须带原因开窗');
    assert.match(fillFn, /retryFill\(info, tabId\)/, '重试必须复用填充链路');
  }
  assert.match(bg, /case 'RETRY_FILL'/, '后台必须处理窗口里的重试请求');
  assert.match(popup, /savePendingByTs/, '窗口必须支持解锁后自动保存');
  assert.match(read('extension/popup.html'), /id="fill-fail-banner"/, '安全概况必须有填充失败横幅');
  assert.match(popup, /RETRY_FILL/, '窗口重试按钮必须发 RETRY_FILL');
  assert.match(bg, /id\.startsWith\('iv-capture-'\) \? 'capture'/, '捕获通知必须走独立路由');
  assert.match(bg, /'iv-capture-' \+ \(tabId != null \? tabId : 'x'\)/, '捕获通知 ID 必须携带标签 ID');
  // 宿主冷启动时 query 会超时；不重试就会被判成"不可用"而错走解锁窗口（2026-12-13 实测）
  assert.match(bg, /rpcWithRetry\(\(\) => rpc\('query'/, '通知路径的锁定态查询必须重试一次');
  assert.match(bg, /status && !isQuickUnlockUsable\(status\)/, '状态查询失败不得直接判为不可用');
  {
    // 查询必须重试：宿主冷启动首个 RPC 会超时，不重试会错走窗口
    const fn = bg.slice(bg.indexOf('async function handleUnlockNotificationClick'), bg.indexOf('chrome.notifications.onClicked'));
    assert.match(fn, /rpcWithRetry\(\(\) => getQuickUnlockStatus\(\)\)/, '状态查询必须走重试');
  }
  assert.match(bg, /flashBadge\(tabId\)/, '已解锁时必须聚焦+闪徽标而不是开窗');
  ok('通知路由契约：捕获即保存、填充失败重试、解锁 Hello 直通');
}

// ── ⑲ 自动登录设置项契约（S-15）：默认关闭、设置页可开关、后台读取 ──
{
  const popupHtml = read('extension/popup.html');
  assert.match(popupHtml, /id="auto-submit"/, '设置页必须有自动登录开关');
  assert.match(popup, /autoSubmit/, 'popup 必须读写 autoSubmit');
  assert.match(bg, /autoSubmit: !!values\.autoSubmit/, '后台必须读取 autoSubmit');
  ok('自动登录设置项契约');
}

// ── ⑳ 自动登录下发与提交契约（S-16，S-19 修订顺序）──
{
  assert.match(bg, /autoSubmit: appSettings\.autoSubmit === true/, 'FILL 消息必须下发自动登录开关');
  assert.match(content, /ivSubmitAfterFill/, 'content 必须实现填充后提交');
  assert.match(content, /msg\.autoSubmit === true && ok\.username/, '必须两字段都填入才提交');
  assert.match(content, /if \(submitted\) ivClearLastFill\(\)/, '提交后必须停止补种');
  // 提交顺序：按钮优先（站点登录多绑在按钮 click 上），requestSubmit 仅作 POST 表单兜底
  const submitFn = content.slice(content.indexOf('function ivSubmitAfterFill'), content.indexOf('function detectLoginForm'));
  assert.match(submitFn, /ivFindLoginButton\(pEl\)/, '提交必须优先找登录按钮');
  assert.ok(
    submitFn.indexOf('btn.click()') < submitFn.indexOf('form.requestSubmit()'),
    '按钮点击必须排在 requestSubmit 之前'
  );
  assert.match(submitFn, /const isPost = method === 'post'/, '只有 POST 表单才允许 requestSubmit');
  // GET 表单守卫：站点没处理 submit 时由我们阻止原生提交（凭据不得进 URL）
  assert.match(submitFn, /!e\.defaultPrevented.*preventDefault\(\)/, 'GET 表单必须有默认提交守卫');
  assert.match(submitFn, /removeEventListener\('submit', guard/, '守卫必须能移除');
  ok('自动登录下发与提交契约：按钮优先、仅 POST requestSubmit、GET 表单拦原生提交');
}

// ── ㉑ 解锁窗口解锁后回到侧边栏（S-20）──
{
  assert.match(popup, /if \(isUnlockWindow && chrome\.sidePanel\)/, '解锁窗口解锁后必须尝试打开侧边栏');
  assert.match(
    popup,
    /await requestOpenPanel\(windowIntent === 'pending' \? 'pending' : undefined\)/,
    '普通与待保存意图都要用解锁手势开面板'
  );
  assert.match(popup, /type: 'UNLOCK', password: pw, windowId: windowTargetId/, '解锁消息必须带目标窗口');
  assert.match(popup, /type: 'QUICK_UNLOCK', windowId: windowTargetId/, 'Hello 解锁同样要带目标窗口');
  assert.match(bg, /msg\.windowId/, '后台必须按目标窗口定位解锁后的填充标签');
  assert.match(bg, /keepPanel/, '解锁后自动填充不得关闭刚打开的侧边栏');
  ok('解锁窗口回侧边栏契约：手势开面板、解锁带 windowId、填充不关面板');
}

// ── ㉒ 浮层点选只认可信事件（AC-16）：伪造 mousedown 不得触发 FILL_TAB ──
{
  const overlayFn = content.slice(content.indexOf('function ivShowOverlay'), content.indexOf('function ivQueryAccounts'));
  assert.match(overlayFn, /addEventListener\('mousedown'/, '浮层条目必须用 mousedown 选中');
  assert.match(overlayFn, /if \(!ev\.isTrusted\) return;/, '浮层点选必须先校验 isTrusted');
  const trustIdx = overlayFn.indexOf('if (!ev.isTrusted) return;');
  const sendIdx = overlayFn.indexOf("type: 'FILL_TAB'");
  assert.ok(
    trustIdx > -1 && sendIdx > trustIdx,
    'isTrusted 校验必须早于 FILL_TAB 发送（否则页面脚本可伪造点选骗取填充）'
  );
  assert.match(overlayFn, /key: m\.id/, 'FILL_TAB 只带条目 id，不得携带用户名或凭据');
  ok('浮层点选可信性契约：isTrusted 校验前置、FILL_TAB 只带 key');
}

console.log(`\n扩展加固守卫测试 ${pass} 项通过 ✅`);
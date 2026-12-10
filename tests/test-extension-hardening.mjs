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
assert.match(content, /function pvSend\(/, '必须有统一发送 helper');
assert.doesNotMatch(
  content,
  /try \{ chrome\.runtime\.sendMessage\(/,
  '不得再用 try/catch 包裹 sendMessage（抓不到异步拒绝）'
);
ok('content sendMessage 统一走 pvSend');

// ── ⑫ content：填充目标跟随焦点，用户名不得跨表单配对 ──
assert.match(content, /pvLastFocus/, '必须记住最近聚焦的元素');
assert.match(content, /pvClearLastFill/, '捕获到新凭据后必须清掉旧的补种状态');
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

console.log(`\n扩展加固守卫测试 ${pass} 项通过 ✅`);
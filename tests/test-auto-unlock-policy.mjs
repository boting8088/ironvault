// 锁定态自动动作决策：纯函数矩阵测试。
// 覆盖 docs/specs/locked-auto-unlock-and-url-fill.md 的 R-01/R-02/R-05/R-06/R-07/R-08/R-10/R-14。
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { decideAutoAction, attemptKey, isHttpUrl, isQuickUnlockUsable, accountSummaries } from '../extension/auto-unlock-policy.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const base = Object.freeze({
  url: 'https://example.com/login',
  tabActive: true,
  windowFocused: true,
  hasForm: true,
  locked: true,
  hasMatch: true,
  alreadyAttempted: false,
  autoFill: true,
  quickUnlockEnabled: true,
  quickUnlockUsable: true,
  quickUnlockInFlight: false,
  manualActionInFlight: false,
});

const run = (patch = {}) => decideAutoAction({ ...base, ...patch });

// ── URL 与协议 ──
{
  assert.strictEqual(isHttpUrl('https://example.com'), true);
  assert.strictEqual(isHttpUrl('http://example.com/a?b=1#c'), true);
  for (const bad of ['', 'example.com', 'javascript:alert(1)', 'file:///C:/x', 'data:text/html,x', 'chrome://extensions']) {
    assert.strictEqual(isHttpUrl(bad), false, '非 http(s) 必须拒绝: ' + bad);
    const r = run({ url: bad });
    assert.deepStrictEqual(r, { action: 'none', reason: 'bad-url', markAttempted: false });
  }
  ok('仅 http/https 参与自动决策');
}

// ── 前台与页面前置条件 ──
{
  assert.deepStrictEqual(run({ tabActive: false }), { action: 'none', reason: 'not-foreground', markAttempted: false });
  assert.deepStrictEqual(run({ windowFocused: false }), { action: 'none', reason: 'not-foreground', markAttempted: false });
  assert.deepStrictEqual(run({ hasForm: false }), { action: 'none', reason: 'no-form', markAttempted: false });
  assert.deepStrictEqual(run({ locked: false }), { action: 'none', reason: 'unlocked', markAttempted: false });
  assert.deepStrictEqual(run({ hasMatch: false }), { action: 'none', reason: 'no-match', markAttempted: false });
  assert.deepStrictEqual(run({ alreadyAttempted: true }), { action: 'none', reason: 'already-attempted', markAttempted: false });
  assert.deepStrictEqual(run({ manualActionInFlight: true }), { action: 'none', reason: 'manual-priority', markAttempted: false });
  ok('前置不满足时不动作，且不消耗本页自动机会');
}

// ── 设置矩阵 ──
{
  // autoFill 开 + 快速解锁可用 → 自动 Hello
  assert.deepStrictEqual(run(), { action: 'quick-unlock', reason: 'quick-unlock', markAttempted: true });

  // autoFill 开 + 快速解锁未启用 → 每次加载/刷新都自动打开扩展（不去重）
  assert.deepStrictEqual(run({ quickUnlockEnabled: false, quickUnlockUsable: false }),
    { action: 'open-popup', reason: 'open-popup', markAttempted: false });
  assert.deepStrictEqual(run({ quickUnlockEnabled: false, quickUnlockUsable: false, alreadyAttempted: true }),
    { action: 'open-popup', reason: 'open-popup', markAttempted: false }, '刷新时应再次打开扩展');
  // 自动 Hello 仍遵守每页一次
  assert.deepStrictEqual(run({ alreadyAttempted: true }),
    { action: 'none', reason: 'already-attempted', markAttempted: false });

  // autoFill 开 + 已启用但不可用 → 降级通知（不动作），并记为已尝试
  assert.deepStrictEqual(run({ quickUnlockUsable: false }),
    { action: 'none', reason: 'quick-unlock-unavailable', markAttempted: true });

  // autoFill 关：无论快速解锁如何都不自动动作，也不消耗自动机会
  assert.deepStrictEqual(run({ autoFill: false }),
    { action: 'none', reason: 'auto-fill-disabled', markAttempted: false });
  assert.deepStrictEqual(run({ autoFill: false, quickUnlockEnabled: false, quickUnlockUsable: false }),
    { action: 'none', reason: 'auto-fill-disabled', markAttempted: false });
  ok('设置矩阵：双开自动 Hello / 单开自动填充打开扩展 / 不可用降级 / 只开快速解锁不自动');
}

// ── 单飞 ──
{
  assert.deepStrictEqual(run({ quickUnlockInFlight: true }),
    { action: 'none', reason: 'quick-unlock-in-flight', markAttempted: true });
  ok('单飞：自动 Hello 进行中，其余页面放弃并记为已尝试');
}

// ── 去重键 ──
{
  assert.strictEqual(attemptKey(7, 'https://a.test/x'), attemptKey(7, 'https://a.test/x'));
  assert.notStrictEqual(attemptKey(7, 'https://a.test/x'), attemptKey(7, 'https://a.test/x#y'), 'SPA 路由变化应视为新页面');
  assert.notStrictEqual(attemptKey(7, 'https://a.test/x'), attemptKey(8, 'https://a.test/x'), '不同标签页互不影响');
  assert.strictEqual(attemptKey(null, 'https://a.test/x'), null);
  assert.strictEqual(attemptKey(7, ''), null);
  ok('去重键按 tabId + URL 区分');
}

// ── 快速解锁可用性判定 ──
{
  const good = { policyEnabled: true, cached: true, masterReauthRequired: false, available: 'Available' };
  assert.strictEqual(isQuickUnlockUsable(good), true);
  assert.strictEqual(isQuickUnlockUsable(null), false);
  assert.strictEqual(isQuickUnlockUsable({}), false);
  assert.strictEqual(isQuickUnlockUsable({ ...good, policyEnabled: false }), false);
  assert.strictEqual(isQuickUnlockUsable({ ...good, cached: false }), false);
  assert.strictEqual(isQuickUnlockUsable({ ...good, masterReauthRequired: true }), false);
  assert.strictEqual(isQuickUnlockUsable({ ...good, available: 'Error' }), false, '助手缺失不得判定为可用');
  ok('快速解锁可用性：策略/缓存/复验/助手四项缺一不可');
}

// ── 账号摘要：只保留 id/title/username ──
{
  const out = accountSummaries([
    { id: 'a', title: 'T', username: 'u', password: 'SECRET-PW', totpSecret: 'SECRET-TOTP', note: 'n', url: 'https://x' },
    { id: 'b', username: 'v' },
    { password: 'only-password' },
    null,
  ]);
  assert.deepStrictEqual(out, [
    { id: 'a', title: 'T', username: 'u' },
    { id: 'b', title: '', username: 'v' },
  ]);
  assert.ok(!JSON.stringify(out).includes('SECRET'), '摘要不得携带密码/TOTP');
  ok('账号摘要：只保留 id/title/username，丢弃密码与无效项');
}

// ── 纯函数约束：不得引用 chrome API ──
{
  const src = readFileSync(resolve(ROOT, 'extension/auto-unlock-policy.js'), 'utf8');
  assert.doesNotMatch(src, /\bchrome\./, '决策模块不得直接调用 chrome API');
  assert.doesNotMatch(src, /import\s+/, '决策模块不应引入运行时依赖');
  // background 必须通过决策模块决定自动动作，而不是各自散写条件
  const bg = readFileSync(resolve(ROOT, 'extension/background.js'), 'utf8');
  assert.match(bg, /from '\.\/auto-unlock-policy\.js'/, 'background 必须引入决策模块');
  assert.match(bg, /decideAutoAction\(/, 'background 必须调用 decideAutoAction');
  assert.match(bg, /isQuickUnlockUsable\(/, 'background 必须复用可用性判定');
  // 输入被冻结时也能正常决策（无隐式写入）
  const frozen = decideAutoAction(base);
  assert.strictEqual(frozen.action, 'quick-unlock');
  ok('决策模块保持纯函数，不依赖 chrome 运行时');
}

console.log(`\n自动解锁决策测试 ${pass} 项通过`);

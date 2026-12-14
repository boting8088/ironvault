// 锁屏解锁视图决策测试（纯函数，不依赖 DOM/chrome API）
import assert from 'node:assert';
import { decideUnlockView } from '../extension/unlock-view.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  ✓ ' + name);
}

const ready = { available: 'Available', policyEnabled: true, cached: true, vaultV2: true };

check('Quick Unlock 就绪：默认 Hello，密码折叠', () => {
  const v = decideUnlockView(ready);
  assert.strictEqual(v.mode, 'hello');
  assert.strictEqual(v.showHello, true);
  assert.strictEqual(v.showPassword, false);
  assert.strictEqual(v.showUsePassword, true);
  assert.strictEqual(v.showRetryHello, false);
  assert.strictEqual(v.note, '');
  assert.strictEqual(v.focus, 'hello');
});

check('上次 Hello 失败：退回主密码并提示', () => {
  const v = decideUnlockView({ ...ready, quickUnlockFailed: true });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showHello, false);
  assert.strictEqual(v.showPassword, true);
  assert.strictEqual(v.showUsePassword, false);
  assert.strictEqual(v.showRetryHello, true);
  assert.match(v.note, /上次 Windows Hello 解锁未完成/);
  assert.strictEqual(v.focus, 'password');
});

check('用户手动选择主密码：本次不弹 Hello', () => {
  const v = decideUnlockView(ready, { manualPassword: true });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showRetryHello, true);
  assert.strictEqual(v.note, '');
});

check('主密码复验到期：主密码并提示', () => {
  const v = decideUnlockView({ ...ready, masterReauthRequired: true, masterReauthDays: 3 });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showHello, false);
  assert.strictEqual(v.showPassword, true);
  assert.strictEqual(v.showRetryHello, false);
  assert.match(v.note, /主密码复验周期已到/);
  // 用非默认值（3）才能证明真的使用了传入天数，而不是回退到 `|| 7`
  assert.match(v.note, /每 3 天/, '复验天数必须取传入值，不能回退默认 7');
  assert.strictEqual(v.focus, 'password');
});

check('密钥变化（stale）：主密码并提示重建', () => {
  const v = decideUnlockView({ ...ready, cached: false, stale: true });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showRetryHello, false);
  assert.match(v.note, /密钥已变化/);
});

check('宿主重启无缓存：主密码，提示解锁一次后恢复', () => {
  const v = decideUnlockView({ ...ready, cached: false });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showRetryHello, false);
  assert.match(v.note, /宿主重启后需主密码解锁一次/);
});

check('Windows Hello 不可用：主密码并给出原因', () => {
  const v = decideUnlockView({ ...ready, available: 'NotAvailable' });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showRetryHello, false);
  assert.match(v.note, /Windows Hello 不可用：NotAvailable/);
});

check('策略未启用（v2）：主密码，提示去设置启用', () => {
  const v = decideUnlockView({ ...ready, policyEnabled: false });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showRetryHello, false);
  assert.match(v.note, /设置页启用 Windows Hello/);
});

check('v1 保险库：主密码，不显示 Quick Unlock 提示', () => {
  const v = decideUnlockView({ available: 'Available', policyEnabled: true, cached: true, vaultV2: false });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.note, '');
  assert.strictEqual(v.canHello, false);
});

check('已解锁：不显示任何解锁控件', () => {
  const v = decideUnlockView(ready, { unlocked: true });
  assert.strictEqual(v.mode, 'unlocked');
  assert.strictEqual(v.showHello, false);
  assert.strictEqual(v.showPassword, false);
  assert.strictEqual(v.focus, null);
});

check('状态缺失：安全退回主密码', () => {
  const v = decideUnlockView();
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showPassword, true);
  assert.strictEqual(v.note, '');
});

check('Windows Hello 不可用（硬阻塞）优先：不得承诺之后恢复', () => {
  // cached=false 时旧分支顺序会先命中「宿主重启后需主密码解锁一次，之后会恢复
  // Hello 解锁」——但 Hello 已被策略禁用，缓存重建后依然无法用 Hello 解锁
  const v = decideUnlockView({ ...ready, available: 'DisabledByPolicy', cached: false });
  assert.strictEqual(v.mode, 'password');
  assert.strictEqual(v.showPassword, true);
  assert.match(v.note, /Windows Hello 不可用/);
  assert.doesNotMatch(v.note, /之后会?恢复|之后会重建/, 'Hello 不可用时不得承诺恢复：' + v.note);
});

console.log(`\n解锁视图决策测试 ${passed} 项通过 ✅`);

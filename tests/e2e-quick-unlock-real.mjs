// 真实 Windows Hello 端到端验证（会弹出系统验证窗口，仅手动运行）：
//   1) 建 v2 保险库（主密码 + 第二因素）
//   2) 主密码解锁后启用 Quick Unlock（需 2 次 Hello 验证：建凭据 + 签名确定性自检）
//   3) 锁定后用 Hello 快速解锁（需 1 次 Hello 验证）
//   4) 验证解锁后的条目一致
// 用法：node tests/e2e-quick-unlock-real.mjs
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-quick-e2e-'));
const VAULT = path.join(tmp, 'vault.enc');
const SF_PATH = path.join(tmp, 'second-factor.json');
const POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
const CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_SECOND_FACTOR_PATH = SF_PATH;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY_PATH;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE_PATH;
process.env.IV_HELLO_CREDENTIAL_NAME = 'IronVault-QuickUnlock-E2E';
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
const E = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
const SF = await import(pathToFileURL(path.join(ROOT, 'src/second-factor.js')).href);
const Q = await import(pathToFileURL(path.join(ROOT, 'src/quick-unlock.js')).href);
const WH = await import(pathToFileURL(path.join(ROOT, 'src/windows-hello.js')).href);

const PW = 'E2e-Quick-Unlock-Pw-2026';
// 与 src/quick-unlock.js 的 CREDENTIAL_NAME 一致（清理时需要）
const CRED = process.env.IV_HELLO_CREDENTIAL_NAME;

console.log('Windows Hello 可用性:', WH.availability());
assert.strictEqual(WH.availability(), 'Available', 'Windows Hello 不可用');

console.log('\n[1/4] 建立 v2 保险库...');
const eng = E.createEngine();
await V.createVault(PW);
const secret = SF.generateSecret();
const kitPath = path.join(tmp, 'recovery-kit.txt');
SF.writeRecoveryKit(kitPath, secret);
await V.enableSecondFactor(PW, secret);
await SF.saveBoundSecret(secret);
const meta = V.readVaultMeta();
assert.ok(meta && meta.sf, '保险库未升级为 v2');

// 库必须是空的 → 下面「快速解锁后的条目」与「主密码解锁的条目」就是两个空数组，
// deepStrictEqual 恒真。先放一条真实条目进去。
await V.saveEntries(PW, [{
  id: 'e2e-quick-1',
  title: 'E2E-Quick-Unlock',
  username: 'e2e-user',
  password: 'e2e-pw-123',
  url: 'https://example.com',
  note: '',
  created: Date.now(),
}], secret);

let failure = null;
try {
console.log('\n[2/4] 主密码解锁...');
const unlocked = await eng.unlock(PW);
assert.strictEqual(unlocked.ok, true);

console.log('启用 Quick Unlock（需完成 2 次系统验证：建凭据 + 签名确定性自检）...');
await eng.enableQuickUnlock();
assert.ok(Q.cacheInfo().cached, 'Quick Unlock 缓存未建立');
assert.ok(Q.policyEnabled(), 'Quick Unlock 策略未启用');

console.log('\n[3/4] 锁定后用 Hello 快速解锁（需完成 1 次系统验证）...');
eng.lock();
const fast = await eng.quickUnlock();
assert.strictEqual(fast.ok, true);
assert.deepStrictEqual(
  fast.entries.map((e) => e.title),
  unlocked.entries.map((e) => e.title),
  '快速解锁后的条目与主密码解锁不一致'
);
} catch (e) {
  failure = e;
} finally {
  // 清理必须在 finally：任一步断言失败（Hello 不可用/取消）都不能跳过清理，
  // 否则会留下 Quick Unlock 策略与 Hello 凭据；清理失败要显式打印而不是静默
  console.log('\n[4/4] 清理...');
  try { eng.lock(); } catch (e) { console.error('[WARN] 锁定失败:', e.message); }
  try { Q.clear({ revoke: true }); } catch (e) { console.error('[WARN] 清理 Quick Unlock 失败:', e.message); }
  try { WH.deleteCredential(CRED); } catch (e) { console.error('[WARN] 删除 Hello 凭据失败（可能本就未创建）:', e.message); }
}
if (failure) {
  console.error('\n真实端到端验证失败 ❌ :', failure.message);
  process.exit(1);
}
console.log('\n真实端到端验证通过 ✅（v2 保险库 + Hello 签名 PRF 快速解锁）');

// Quick Unlock 测试：Hello 签名缓存、盐变化失效、策略开关、v2-only、engine 自动配置与 CLI。
// 用 fake Hello 替代真实系统弹窗；真实 Hello 创建/签名需人工验证（见 README）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-quick-unlock-test-'));
const VAULT = path.join(tmp, 'vault.enc');
const SF_PATH = path.join(tmp, 'second-factor.json');
const POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
const CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_SECOND_FACTOR_PATH = SF_PATH;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY_PATH;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE_PATH;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
const E = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
const SF = await import(pathToFileURL(path.join(ROOT, 'src/second-factor.js')).href);
const Q = await import(pathToFileURL(path.join(ROOT, 'src/quick-unlock.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = 'quick-unlock-test-pw';

const stableHello = {
  availability: () => 'Available',
  createCredential: () => {},
  signChallenge: () => Buffer.from('stable-hello-signature'),
};

function nondeterministicHello() {
  let n = 0;
  return {
    availability: () => 'Available',
    createCredential: () => {},
    signChallenge: () => Buffer.from('signature-' + (++n)),
  };
}

function runCli(args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      IV_VAULT_PATH: VAULT,
      IV_SECOND_FACTOR_PATH: SF_PATH,
      IV_QUICK_UNLOCK_POLICY_PATH: POLICY_PATH,
      IV_QUICK_UNLOCK_CACHE_PATH: CACHE_PATH,
      IV_LOG_DIR: path.join(tmp, 'logs'),
    },
    encoding: 'utf8',
    timeout: 120000,
  });
}

// ── 准备 v2 库与最终原始密钥 ──
await V.createVault(PW);
const secret = SF.generateSecret();
await V.enableSecondFactor(PW, secret);
const { rawKey, salt } = await V.unlockVaultWithKey(PW, secret);
const saltB64 = salt.toString('base64');

// ── Hello 签名包裹/解包 ──
Q.clear({ revoke: false });
const info = Q.enable(rawKey, saltB64, { hello: stableHello });
assert.strictEqual(info.cached, true);
assert.strictEqual(Q.policyEnabled(), true);
assert.strictEqual(fs.existsSync(CACHE_PATH), true, '密封缓存应落盘');
const cacheDoc = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
assert.strictEqual(cacheDoc.v, 1);
assert.strictEqual(cacheDoc.saltB64, saltB64);
assert.strictEqual(typeof cacheDoc.challengeB64, 'string');
assert.strictEqual(typeof cacheDoc.sealed.ct, 'string');
assert.strictEqual(cacheDoc.rawKey, undefined, '缓存文件不得含明文密钥');
{
  const rawText = fs.readFileSync(CACHE_PATH, 'utf8');
  const rawB64 = Buffer.from(rawKey).toString('base64');
  const rawHex = Buffer.from(rawKey).toString('hex');
  assert.ok(!rawText.includes(rawB64), '缓存文件不得含明文密钥的 base64 形式（可能藏在 sealed/challenge 等字段）');
  assert.ok(!rawText.toLowerCase().includes(rawHex), '缓存文件不得含明文密钥的 hex 形式');
}
assert.deepStrictEqual(Q.open(saltB64, { hello: stableHello }), rawKey, 'Hello 签名应能解包最终密钥');
ok('Hello 签名包裹/解包最终密钥，策略与密封缓存写入');

// ── 盐变化：缓存失效 ──
{
  const staleStatus = Q.status({ saltB64: 'different-salt', hello: stableHello });
  assert.strictEqual(staleStatus.cached, false);
  assert.strictEqual(staleStatus.stale, true);
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, '仅 status 不应删除缓存');
  ok('状态能识别密钥变化的密封缓存');

  assert.throws(() => Q.open('different-salt', { hello: stableHello }), /密钥已变化/);
  assert.strictEqual(Q.cacheInfo().cached, false);
  assert.strictEqual(fs.existsSync(CACHE_PATH), false, '密钥变化应删除密封缓存');
  ok('盐变化后缓存清除、拒绝解锁');
}

// ── 缓存完整性：篡改/截断必须 fail-closed ──
{
  const freshCache = () => { Q.enable(rawKey, saltB64, { hello: stableHello }); return fs.readFileSync(CACHE_PATH, 'utf8'); };
  const flip = (b64) => { const b = Buffer.from(b64, 'base64'); b[0] ^= 0xff; return b.toString('base64'); };
  const cases = [
    { name: 'ct 被翻转', code: 'QUICK_UNLOCK_FAILED', deletes: true, mutate: (d) => { d.sealed.ct = flip(d.sealed.ct); } },
    { name: 'tag 被翻转', code: 'QUICK_UNLOCK_FAILED', deletes: true, mutate: (d) => { d.sealed.tag = flip(d.sealed.tag); } },
    { name: 'iv 被翻转', code: 'QUICK_UNLOCK_FAILED', deletes: true, mutate: (d) => { d.sealed.iv = flip(d.sealed.iv); } },
    { name: 'JSON 被截断', code: 'QUICK_UNLOCK_UNAVAILABLE', deletes: false, raw: true },
  ];
  for (const c of cases) {
    const before = freshCache();
    if (c.raw) fs.writeFileSync(CACHE_PATH, before.slice(0, Math.floor(before.length / 2)));
    else { const doc = JSON.parse(before); c.mutate(doc); fs.writeFileSync(CACHE_PATH, JSON.stringify(doc)); }
    assert.throws(
      () => Q.open(saltB64, { hello: stableHello }),
      (e) => e && e.code === c.code,
      c.name + ' 必须 fail-closed（期望 ' + c.code + '）'
    );
    if (c.deletes) assert.strictEqual(fs.existsSync(CACHE_PATH), false, c.name + ' 后缓存必须被清除');
  }
  Q.enable(rawKey, saltB64, { hello: stableHello }); // 复原供后续用例
  ok('缓存篡改/截断一律 fail-closed，且不返回任何密钥');
}

// ── 策略关闭：拒绝 ──
{
  // 先造出有效密封缓存，否则这里只验证了"没有缓存时的报错"，证明不了策略关闭会拒绝
  Q.enable(rawKey, saltB64, { hello: stableHello });
  assert.strictEqual(fs.existsSync(CACHE_PATH), true);
  Q.setPolicy(false);
  assert.throws(() => Q.open(saltB64, { hello: stableHello }), /已关闭/);
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, '策略关闭不得误删密封缓存');
  ok('有效缓存存在时策略关闭拒绝 Quick Unlock，且不误删缓存');
}

// ── 签名不稳定：拒绝启用 ──
{
  assert.throws(
    () => Q.enable(rawKey, saltB64, { hello: nondeterministicHello() }),
    /签名不稳定/
  );
  assert.strictEqual(Q.policyEnabled(), false);
  assert.strictEqual(Q.cacheInfo().cached, false);
  ok('Hello 签名不确定时拒绝启用且不写策略');
}

// ── engine quickUnlock ──
{
  Q.enable(rawKey, saltB64, { hello: stableHello });
  const eng = E.createEngine();
  const r = await eng.quickUnlock({ hello: stableHello });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(eng.isLocked(), false);
  eng.lock();
  ok('engine quickUnlock 使用密封缓存解锁');
}

// ── 主密码复验周期 ──
{
  const day = 86400000;
  const now = Date.now() + 8 * day;
  const st = Q.status({ saltB64, hello: stableHello, now });
  assert.strictEqual(st.masterReauthRequired, true);
  assert.strictEqual(st.masterReauthDays, 7);
  assert.ok(st.masterReauthDueAt > 0);
  assert.throws(
    () => Q.open(saltB64, { hello: stableHello, now }),
    (e) => e.code === 'QUICK_UNLOCK_REAUTH_REQUIRED'
  );
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, 'reauth 不应删除密封缓存');
  assert.strictEqual(Q.policyEnabled(), true);
  Q.recordMasterUnlock({ saltB64, now });
  assert.deepStrictEqual(Q.open(saltB64, { hello: stableHello, now: now + 1 }), rawKey, '主密码复验恢复后必须解出原始密钥（等长错误内容不算过）');
  ok('主密码复验到期拒绝，主密码解锁后恢复');

  assert.throws(() => Q.setMasterReauthDays(-1), /0-365/);
  assert.throws(() => Q.setMasterReauthDays(366), /0-365/);
  Q.setMasterReauthDays(0);
  const policyDisk = JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
  assert.strictEqual(policyDisk.masterReauthDaysFromFile, undefined, '内部来源标记不得写入 policy 文件');
  const off = Q.status({ saltB64, hello: stableHello, now: now + 10 * day });
  assert.strictEqual(off.masterReauthRequired, false);
  assert.deepStrictEqual(Q.open(saltB64, { hello: stableHello, now: now + 10 * day }), rawKey, '关闭复验后必须解出原始密钥（等长错误内容不算过）');
  ok('主密码复验天数校验与 0 关闭');

  // env 覆盖立即生效，且参与 open 的到期判定
  process.env.IV_QUICK_UNLOCK_REAUTH_DAYS = '3';
  const envDue = Q.status({ saltB64, hello: stableHello, now: now + 10 * day });
  assert.strictEqual(envDue.masterReauthDays, 3);
  assert.strictEqual(envDue.masterReauthDaysSource, 'env IV_QUICK_UNLOCK_REAUTH_DAYS');
  assert.strictEqual(envDue.masterReauthRequired, true);
  assert.throws(
    () => Q.open(saltB64, { hello: stableHello, now: now + 10 * day }),
    (e) => e.code === 'QUICK_UNLOCK_REAUTH_REQUIRED'
  );
  Q.setMasterReauthDays(5); // 文件值设成非 0：否则"回退到文件值"与"回退到硬编码 0"无法区分
  process.env.IV_QUICK_UNLOCK_REAUTH_DAYS = 'abc';
  const envInvalid = Q.status({ saltB64, hello: stableHello, now: now + 10 * day });
  assert.strictEqual(envInvalid.masterReauthDays, 5, '非法 env 必须回退到 policy 文件值 5');
  assert.strictEqual(envInvalid.masterReauthDaysEnvInvalid, true);
  // 回退到 5 天后，距上次主密码解锁已 10 天 → 必然到期（回退到硬编码 0 则会误判为"不需要复验"）
  assert.strictEqual(envInvalid.masterReauthRequired, true, '非法 env 回退到文件值 5 后应判定为已到期');
  delete process.env.IV_QUICK_UNLOCK_REAUTH_DAYS;
  Q.setMasterReauthDays(0); // 恢复本块原语义（0 关闭）
  ok('reauthDays env 覆盖生效并回退非法值');
}

// ── v1 库拒绝 ──
{
  await V.disableSecondFactor(PW, secret);
  Q.clear({ revoke: true });
  const oldFlag = runCli(['quick-unlock', 'enable', '--reauth-days', '3']);
  assert.strictEqual(oldFlag.status, 1);
  assert.match(oldFlag.stderr + oldFlag.stdout, /未知参数/);
  ok('quick-unlock enable 拒绝已移除的 --reauth-days');
  const cliEnable = runCli(['quick-unlock', 'enable']);
  assert.strictEqual(cliEnable.status, 1);
  assert.match(cliEnable.stderr + cliEnable.stdout, /v2/);
  ok('CLI enable 拒绝 v1 库');
  const eng = E.createEngine();
  await assert.rejects(eng.quickUnlock({ hello: stableHello }), (e) => e.code === 'QUICK_UNLOCK_V1');
  ok('v1 库拒绝 Quick Unlock');
}

// ── NM 解锁路径自动建立缓存 ──
{
  const secret2 = SF.generateSecret();
  await V.enableSecondFactor(PW, secret2);
  SF.saveBoundSecret(secret2);
  Q.setPolicy(true);
  Q.clear({ revoke: false });
  const eng = E.createEngine();
  await eng.unlock(PW, { allowQuickUnlockSetup: true, quickUnlockHello: stableHello });
  assert.strictEqual(Q.cacheInfo().cached, true);
  assert.strictEqual(Q.policyEnabled(), true);
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, '自动重建应写入密封缓存');
  {
    // 只验"缓存存在"证明不了它包裹的是换第二因素之后的当前密钥——这正是最易回归的点
    const cur = await V.unlockVaultWithKey(PW, secret2);
    const curSaltB64 = Buffer.from(cur.salt).toString('base64');
    assert.deepStrictEqual(Q.open(curSaltB64, { hello: stableHello }), cur.rawKey, '自动重建的密封缓存必须包裹当前密钥');
  }
  eng.lock();
  ok('NM 解锁路径按策略自动建立 Hello 缓存');
}

// ── CLI status/disable ──
{
  const st = runCli(['status']);
  assert.strictEqual(st.status, 0, st.stderr);
  assert.ok(/Windows Hello/.test(st.stdout), st.stdout);
  assert.ok(/Quick Unlock/.test(st.stdout), st.stdout);
  assert.ok(/已持久化/.test(st.stdout), st.stdout);
  const dis = runCli(['quick-unlock', 'disable']);
  assert.strictEqual(dis.status, 0, dis.stderr);
  assert.strictEqual(Q.policyEnabled(), false);
  assert.strictEqual(fs.existsSync(CACHE_PATH), false, 'CLI disable 应删除密封缓存');
  ok('CLI status/disable');
}

// ── setPolicy 的显式参数优先于 patch 里的 enabled（否则会静默改策略开关）──
{
  Q.setPolicy(true, { enabled: false });
  assert.strictEqual(Q.policyEnabled(), true, 'patch 里的 enabled 不得覆盖显式参数');
  Q.setPolicy(false, { enabled: true });
  assert.strictEqual(Q.policyEnabled(), false, 'patch 里的 enabled 不得覆盖显式参数');
  // recordMasterUnlock 只写时间戳、不碰 enabled（不得复活用户刚撤销的策略）
  Q.setPolicy(false, {});
  const rec = Q.recordMasterUnlock({ saltB64, now: 1700000000000 });
  assert.strictEqual(rec.recorded, false, '策略已撤销时不应记录');
  assert.strictEqual(Q.policyEnabled(), false, 'recordMasterUnlock 不得复活已撤销的策略');
  const src = fs.readFileSync(path.join(ROOT, 'src', 'quick-unlock.js'), 'utf8');
  assert.doesNotMatch(
    src,
    /recordMasterUnlock[\s\S]{0,400}setPolicy\(true/,
    'recordMasterUnlock 不得用 setPolicy(true,...) 强制 enabled'
  );
  Q.setPolicy(true, {});
  ok('setPolicy 显式参数优先；recordMasterUnlock 不复活策略');
}

console.log(`\nQuick Unlock 测试 ${pass} 项通过 ✅`);

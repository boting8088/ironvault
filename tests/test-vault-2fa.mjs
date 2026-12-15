// v2 第二因素测试：DPAPI 绑定、恢复包、v1/v2 兼容、rekey、宿主守卫与 CLI 冒烟。
// 使用临时 vault / 临时绑定文件隔离，绝不碰真实 data/ 与 config/。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-2fa-test-'));
const VAULT_PATH = path.join(tmp, 'vault.enc');
const SF_PATH = path.join(tmp, 'config', 'second-factor.json');
process.env.IV_VAULT_PATH = VAULT_PATH;
process.env.IV_SECOND_FACTOR_PATH = SF_PATH;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
// engine 解锁/换密会读 Quick Unlock 策略并可能清理缓存，必须隔离
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
fs.rmSync(VAULT_PATH, { force: true });
fs.rmSync(SF_PATH, { force: true });
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);
const E = await import(pathToFileURL(path.join(ROOT, 'src/engine.js')).href);
const SF = await import(pathToFileURL(path.join(ROOT, 'src/second-factor.js')).href);
const D = await import(pathToFileURL(path.join(ROOT, 'src/dpapi.js')).href);
const cfg = await import(pathToFileURL(path.join(ROOT, 'src/config.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = '2fa-test-pw';
const PW2 = '2fa-test-pw-2';

function runCli(args, input = '') {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    input,
    env: {
      ...process.env,
      IV_VAULT_PATH: VAULT_PATH,
      IV_SECOND_FACTOR_PATH: SF_PATH,
      IV_LOG_DIR: path.join(tmp, 'logs'),
    },
    encoding: 'utf8',
    timeout: 120000,
  });
}

// ── Base32 与 DPAPI 基础能力 ──
{
  const probe = randomBytes(cfg.SECOND_FACTOR_SECRET_LEN);
  assert.deepStrictEqual(SF.parseSecret(SF.formatSecret(probe)), probe, 'Base32 编解码应可逆');
  const blob = D.protect(probe);
  assert.deepStrictEqual(D.unprotect(blob), probe, 'DPAPI 往返一致');
  const bad = Buffer.from(blob, 'base64');
  bad[0] ^= 0x01;
  assert.throws(() => D.unprotect(bad.toString('base64')), /DPAPI/, '篡改 Blob 应解密失败');
  ok('Base32 可逆 + DPAPI 真实往返/篡改拒绝');
}

// ── 准备 v1 库 ──
await V.createVault(PW);
{
  const eng = E.createEngine();
  await eng.unlock(PW);
  await eng.add({ title: 'github', username: 'me', passwordForEntry: 'p1', url: 'https://github.com' });
  await eng.add({ title: 'gitlab', username: 'me', passwordForEntry: 'p2', url: 'https://gitlab.com/x' });
  eng.lock();
}
assert.strictEqual(V.readVaultMeta().v, 1);
ok('v1 库正常创建（2 条）');

// ── 启用 v2：恢复包、DPAPI 绑定、密文不含秘密 ──
const kit = path.join(tmp, 'kit-1.txt');
const secret = SF.generateSecret();
assert.strictEqual(SF.writeRecoveryKit(kit, secret), path.resolve(kit));
assert.deepStrictEqual(SF.readRecoveryKit(kit), secret, '恢复包应可读回同一秘密');
assert.throws(() => SF.writeRecoveryKit(kit, secret), /EEXIST|exist/i, '恢复包不得覆盖');
// 恢复包含第二因素秘密：必须对落盘文件执行 ACL 收紧（此处用注入点校验收紧对象就是该文件）
{
  const kitSpy = path.join(tmp, 'kit-acl-spy.txt');
  let aclTarget = null;
  SF.writeRecoveryKit(kitSpy, secret, { acl: (p) => { aclTarget = p; } });
  assert.strictEqual(aclTarget, path.resolve(kitSpy), '写恢复包后必须对恢复包文件执行 ACL 收紧');
}
{
  SF.saveBoundSecret(secret);
  const count = await V.enableSecondFactor(PW, secret);
  assert.strictEqual(count, 2);
  const meta = V.readVaultMeta();
  assert.strictEqual(meta.v, 2);
  assert.strictEqual(meta.sf.type, 'device-secret');
  assert.strictEqual(meta.kdf.N, cfg.KDF.N);
  const raw = fs.readFileSync(VAULT_PATH, 'utf8');
  const compact = SF.formatSecret(secret).replace(/-/g, '');
  assert.ok(!raw.includes(compact), 'vault.enc 不得出现 Base32 秘密');
  assert.ok(!raw.includes(secret.toString('base64')), 'vault.enc 不得出现秘密 Base64');
  assert.deepStrictEqual(
    [...JSON.parse(raw).domains].sort(),
    ['github.com', 'gitlab.com'],
    '域名索引应保留'
  );
  // 原子写的临时文件名是 `${file}.${pid}.${rand}.tmp`，只查 `vault.enc.tmp` 永远为真
  const vaultDir = path.dirname(VAULT_PATH);
  const vaultBase = path.basename(VAULT_PATH);
  const tmpLeftovers = fs.readdirSync(vaultDir).filter((f) => f.startsWith(vaultBase + '.') && f.endsWith('.tmp'));
  assert.deepStrictEqual(tmpLeftovers, [], '不得残留原子写临时文件: ' + tmpLeftovers.join(', '));
  ok('启用 v2：格式/秘密不落库/域名索引保留/恢复包拒绝覆盖');
}

// ── v2 解锁边界 ──
{
  await assert.rejects(V.unlockVault(PW), (e) => e.code === 'SECOND_FACTOR_REQUIRED');
  await assert.rejects(V.unlockVault('wrong-pw', secret), /主密码|第二因素/);
  await assert.rejects(V.unlockVault(PW, SF.generateSecret()), /主密码|第二因素/);
  const entries = await V.unlockVault(PW, secret);
  assert.strictEqual(entries.length, 2);
  ok('v2 解锁：缺秘密/错密码/错秘密均拒绝，正确组合可解');
}

// ── engine 走 DPAPI 自动解锁并写回 v2 ──
{
  const eng = E.createEngine();
  const r = await eng.unlock(PW);
  assert.strictEqual(r.ok, true);
  const added = await eng.add({ title: 'example', username: 'u', passwordForEntry: 'p3', url: 'https://example.com' });
  assert.strictEqual(added.action, 'added');
  eng.lock();
  assert.strictEqual(V.readVaultMeta().v, 2, 'engine 写回必须保持 v2');
  assert.strictEqual((await V.unlockVault(PW, secret)).length, 3);
  ok('engine 自动加载本机秘密，写回保持 v2');
}

// ── 换机模拟：绑定缺失 → 恢复包 rebind ──
{
  SF.removeBoundSecret();
  await assert.rejects(E.createEngine().unlock(PW), (e) => e.code === 'SECOND_FACTOR_REQUIRED');
  const count = await V.verifySecondFactor(PW, SF.readRecoveryKit(kit));
  assert.strictEqual(count, 3);
  SF.saveBoundSecret(SF.readRecoveryKit(kit));
  const eng = E.createEngine();
  await eng.unlock(PW);
  eng.lock();
  ok('绑定缺失时拒绝解锁；恢复包可重新绑定');
}

// ── 错误恢复包不得解锁 v2 ──
{
  const otherKit = path.join(tmp, 'kit-other.txt');
  SF.writeRecoveryKit(otherKit, SF.generateSecret());
  const wrong = SF.readRecoveryKit(otherKit);
  await assert.rejects(V.verifySecondFactor(PW, wrong), /主密码|第二因素/);
  ok('错误恢复包不能解锁');
}

// ── v2 下 rekey：保留第二因素，旧宿主写回被拒 ──
{
  const stale = E.createEngine();
  await stale.unlock(PW);
  const count = await V.changeMasterPassword(PW, PW2, secret);
  assert.strictEqual(count, 3);
  const meta = V.readVaultMeta();
  assert.strictEqual(meta.v, 2, 'rekey 后仍为 v2');
  assert.ok(meta.sf, 'rekey 应保留第二因素标记');
  await assert.rejects(V.unlockVault(PW, secret), /主密码|第二因素/);
  assert.strictEqual((await V.unlockVault(PW2, secret)).length, 3);
  await assert.rejects(
    stale.add({ title: 'stale', username: 'x', passwordForEntry: 'p4', url: 'https://stale.example' }),
    /外部更改/
  );
  stale.lock();
  ok('v2 下 rekey：旧密码失效、第二因素保留、旧宿主写回被拒');
}

// ── 关闭第二因素：降回 v1 ──
{
  const count = await V.disableSecondFactor(PW2, secret);
  assert.strictEqual(count, 3);
  const meta = V.readVaultMeta();
  assert.strictEqual(meta.v, 1);
  assert.strictEqual(meta.sf, null);
  assert.strictEqual((await V.unlockVault(PW2)).length, 3);
  // 职责分层：vault 层 disable 只降版本，不清本机绑定（CLI 层负责，cli.js 调 removeBoundSecret）
  assert.strictEqual(fs.existsSync(SF_PATH), true, 'vault 层 disable 不应清绑定（CLI 负责）；若已自动清理需同步改此处与 CLI');
  SF.removeBoundSecret();
  assert.strictEqual(fs.existsSync(SF_PATH), false, 'removeBoundSecret 必须真的删除绑定文件');
  ok('关闭第二因素：降回 v1，仅主密码可解锁');
}

// ── CLI 冒烟：enable 拒绝未确认 / 正常启用 / status / rebind / disable ──
{
  const kit2 = path.join(tmp, 'kit-2.txt');
  const denied = runCli(['2fa', 'enable', kit2], `${PW2}\nNO\n`);
  assert.notStrictEqual(denied.status, 0, '未输入 SAVED 应失败');
  assert.ok(/SAVED/.test(denied.stderr) || /取消/.test(denied.stderr), denied.stderr);
  assert.ok(!fs.existsSync(kit2), '未确认时应删除刚生成的恢复包');
  assert.strictEqual(V.readVaultMeta().v, 1);
  assert.strictEqual(SF.isBound(), false);

  const enabled = runCli(['2fa', 'enable', kit2], `${PW2}\nSAVED\n`);
  assert.strictEqual(enabled.status, 0, enabled.stderr);
  assert.ok(enabled.stdout.includes('第二因素已启用'), enabled.stdout);
  assert.strictEqual(V.readVaultMeta().v, 2);
  assert.strictEqual(SF.isBound(), true);
  assert.ok(fs.existsSync(kit2), '恢复包应写入');
  ok('CLI 2fa enable：未确认回滚 / 确认后升级 v2');

  const status = runCli(['status']);
  assert.strictEqual(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes('v2'), status.stdout);
  assert.ok(status.stdout.includes('已启用'), status.stdout);
  assert.ok(status.stdout.includes('已绑定'), status.stdout);
  ok('CLI status 汇总第二因素（v2/已启用/已绑定）');

  SF.removeBoundSecret();
  const rebind = runCli(['2fa', 'rebind', kit2], `${PW2}\n`);
  assert.strictEqual(rebind.status, 0, rebind.stderr);
  assert.strictEqual(SF.isBound(), true);
  assert.ok(rebind.stdout.includes('绑定已恢复'), rebind.stdout);
  ok('CLI 2fa rebind：恢复包重新绑定');

  const disabled = runCli(['2fa', 'disable'], `${PW2}\n`);
  assert.strictEqual(disabled.status, 0, disabled.stderr);
  assert.strictEqual(V.readVaultMeta().v, 1);
  assert.strictEqual(SF.isBound(), false);
  assert.strictEqual((await V.unlockVault(PW2)).length, 3);
  ok('CLI 2fa disable：降回 v1 并清理本机绑定');
}

// ── CLI --yes 与机器可读 status（安装脚本使用） ──
{
  const statusV1 = runCli(['status', '--json']);
  assert.strictEqual(statusV1.status, 0, statusV1.stderr);
  const j1 = JSON.parse(statusV1.stdout.trim());
  assert.strictEqual(j1.vault.exists, true);
  assert.strictEqual(j1.vault.valid, true);
  assert.strictEqual(j1.secondFactor.enabled, false);
  assert.strictEqual(j1.secondFactor.bound, false);

  const kit3 = path.join(tmp, 'kit-3.txt');
  const auto = runCli(['2fa', 'enable', kit3, '--yes'], `${PW2}\n`);
  assert.strictEqual(auto.status, 0, auto.stderr);
  assert.ok(auto.stdout.includes('--yes'), auto.stdout);
  assert.strictEqual(V.readVaultMeta().v, 2);

  const statusV2 = runCli(['status', '--json']);
  assert.strictEqual(statusV2.status, 0, statusV2.stderr);
  const j2 = JSON.parse(statusV2.stdout.trim());
  assert.strictEqual(j2.vault.valid, true);
  assert.strictEqual(j2.secondFactor.enabled, true);
  assert.strictEqual(j2.secondFactor.bound, true);
  assert.strictEqual(j2.secondFactor.boundOk, true);
  // status --json 会被安装脚本消费：必须断言其中不含任何秘密（第二因素秘密/主密码）
  const rawStatus = statusV2.stdout;
  assert.ok(!rawStatus.includes(secret), 'status --json 不得包含第二因素秘密');
  assert.ok(!rawStatus.includes(PW2), 'status --json 不得包含主密码');

  const disabled = runCli(['2fa', 'disable'], `${PW2}\n`);
  assert.strictEqual(disabled.status, 0, disabled.stderr);
  assert.strictEqual(V.readVaultMeta().v, 1);
  ok('CLI --yes 启用 + status --json（v1/v2 字段正确）');
}

console.log(`\n2FA 测试 ${pass} 项通过 ✅`);

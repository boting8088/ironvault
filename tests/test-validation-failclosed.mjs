// 批B 守卫：加密/第二因素/TOTP/库读取的 fail-closed 校验（#34/#46/#47/#49）。
// 共同判据：非法输入必须显式报错，不得静默降级成「另一个看起来合法」的状态。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// 隔离真实配置/保险库/绑定文件（config.js 在 import 时读 env，必须先设再动态导入）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-valfc-'));
process.env.IV_CONFIG_PATH = path.join(tmp, 'server.json');
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');
process.env.IV_SECOND_FACTOR_PATH = path.join(tmp, 'second-factor.json');
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'cache.json');

const C = await import(pathToFileURL(path.join(ROOT, 'src', 'crypto.js')).href);
const T = await import(pathToFileURL(path.join(ROOT, 'src', 'totp.js')).href);
const SF = await import(pathToFileURL(path.join(ROOT, 'src', 'second-factor.js')).href);
const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const { KDF, SECOND_FACTOR_SECRET_LEN } = await import(pathToFileURL(path.join(ROOT, 'src', 'config.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── #34 空 secret 不得静默退 v1；长度必须严格 32（与 SECOND_FACTOR_SECRET_LEN 一致）──
{
  const salt = randomBytes(16);
  const base = await C.deriveVaultKey('pw', salt, KDF, null);
  await assert.rejects(
    () => C.deriveVaultKey('pw', salt, KDF, ''),
    /第二因素/,
    '空字符串 secret 必须报错，不得静默按 v1 派生'
  );
  await assert.rejects(
    () => C.deriveVaultKey('pw', salt, KDF, Buffer.alloc(0)),
    /第二因素/,
    '空 Buffer secret 必须报错'
  );
  await assert.rejects(
    () => C.deriveVaultKey('pw', salt, KDF, randomBytes(16)),
    /第二因素/,
    '16 字节秘密低于 32 字节强度要求，必须拒绝'
  );
  const good = await C.deriveVaultKey('pw', salt, KDF, randomBytes(SECOND_FACTOR_SECRET_LEN));
  assert.strictEqual(good.length, 32);
  assert.ok(!good.equals(base), '32 字节秘密应派生出不同于 v1 的密钥');
  const again = await C.deriveVaultKey('pw', salt, KDF, null);
  assert.ok(again.equals(base), 'null 仍走 v1（正对照）');
  ok('deriveVaultKey 空/短秘密拒绝，32 字节与 v1 对照正确');
}

// ── #46 sanitizeTotp 不得静默删非法字符（0/1/8/9 与错字会被改成另一个合法秘密）──
{
  assert.throws(() => T.sanitizeTotp('JBSWY3DPEHPK3PXP1'), /非法|无效/, '含数字 1 必须报错');
  assert.throws(() => T.sanitizeTotp('JBSWY3DPEHPK3PX0Q'), /非法|无效/, '含数字 0 必须报错');
  assert.throws(() => T.sanitizeTotp('JBSWY3DPEHPK3PX8Q'), /非法|无效/, '含数字 8 必须报错');
  assert.throws(() => T.generateTOTP('JBSWY3DPEHPK3PXP1'), /非法|无效/, 'generateTOTP 同样拒绝');
  // 归一化保留：小写/空格/连字符分隔仍接受（三种写法必须归一到同一个 secret）
  assert.strictEqual(T.sanitizeTotp('jbsw y3dp ehpk 3pxp'), 'JBSWY3DPEHPK3PXP');
  assert.strictEqual(T.sanitizeTotp('JBSWY-3DPEH-PK3P-XP'), 'JBSWY3DPEHPK3PXP');
  assert.strictEqual(
    T.sanitizeTotp('jbsw y3dp ehpk 3pxp'),
    T.sanitizeTotp('JBSWY-3DPEH-PK3P-XP'),
    '空格/连字符/大小写归一必须一致'
  );
  assert.strictEqual(T.sanitizeTotp(''), null);
  assert.strictEqual(T.sanitizeTotp(null), null);
  ok('sanitizeTotp 拒绝非法字符、保留大小写/分隔归一');
}

// ── #47 DPAPI 解绑失败必须带 rebind 指引（fail-closed，不回退仅主密码）──
{
  // 合法 base64 但非 DPAPI 密文 → Unprotect 真实失败（模拟重装/换账号后的绑定失效）
  const blob = Buffer.from('not-a-real-dpapi-blob', 'utf8').toString('base64');
  fs.writeFileSync(process.env.IV_SECOND_FACTOR_PATH, JSON.stringify({
    v: 1, method: 'device-secret', blob,
  }));
  assert.throws(
    () => SF.loadBoundSecret(),
    (e) => /rebind/.test(e.message) && /DPAPI|绑定/.test(e.message),
    'DPAPI 失败必须提示 iv 2fa rebind <恢复包>'
  );
  ok('DPAPI 失败带 rebind 指引');
}

// ── #49 库读取分类：ENOENT→NOT_FOUND，解析失败→BAD_FILE；保存路径不得裸 parse ──
{
  // 文件不存在：unlockVaultWithRawKey 直接进 readVaultFile
  await assert.rejects(
    () => V.unlockVaultWithRawKey(randomBytes(32)),
    (e) => e.code === 'NOT_FOUND',
    '文件缺失应分类为 NOT_FOUND，而非笼统的损坏'
  );
  // 损坏 JSON：分类 BAD_FILE（正对照）
  fs.writeFileSync(process.env.IV_VAULT_PATH, '{bad json');
  await assert.rejects(
    () => V.unlockVaultWithRawKey(randomBytes(32)),
    (e) => e.code === 'BAD_FILE'
  );
  // saveEntriesAtomic 的再读路径也必须走校验读取器，不得抛裸 SyntaxError
  const aesKey = await C.importAesKey(randomBytes(32));
  await assert.rejects(
    () => V.saveEntriesAtomic(randomBytes(16), aesKey, []),
    (e) => e.code === 'BAD_FILE',
    '保存前再读损坏库应报 BAD_FILE 而非裸 SyntaxError'
  );
  ok('vault 读取 ENOENT/parse 分类且保存路径走校验读取器');
}

console.log(`\n校验 fail-closed 测试 ${pass} 项通过 ✅`);
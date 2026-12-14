// Quick Unlock 韧性：瞬时失败不得销毁用户策略，错误分类必须走错误码而不是文案正则。
// 判据：①解封失败只清缓存、保留策略；②Hello 抛「瞬时错误」只影响本次解锁；
// ③仅当明确判定凭据已不存在（HELLO_CREDENTIAL_MISSING）才关策略；
// ④engine 自动重建失败/取消时同样不得关策略。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-quick-resilience-'));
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
const WH = await import(pathToFileURL(path.join(ROOT, 'src/windows-hello.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = 'resilience-test-pw';

const helloWithSig = (sig) => ({
  availability: () => 'Available',
  createCredential: () => {},
  signChallenge: () => Buffer.from(sig),
});
const throwingHello = (err) => ({
  availability: () => 'Available',
  createCredential: () => {},
  signChallenge: () => { throw err; },
});

await V.createVault(PW);
const secret = SF.generateSecret();
await V.enableSecondFactor(PW, secret);
const { rawKey, salt } = await V.unlockVaultWithKey(PW, secret);
const saltB64 = salt.toString('base64');

// ── ① 解封失败：只清缓存，保留策略 ──
{
  Q.clear({ revoke: true });
  Q.enable(rawKey, saltB64, { hello: helloWithSig('good-signature') });
  assert.strictEqual(Q.policyEnabled(), true);
  assert.throws(
    () => Q.open(saltB64, { hello: helloWithSig('wrong-but-stable-signature') }),
    (e) => e.code === 'QUICK_UNLOCK_FAILED'
  );
  assert.strictEqual(fs.existsSync(CACHE_PATH), false, '坏缓存必须删除');
  assert.strictEqual(Q.policyEnabled(), true, '一次解封失败不得关闭用户策略');
  ok('解封失败只删缓存、策略保留');
}

// ── ② 瞬时错误（消息里恰好含 NotFound，但没有错误码）：不得关策略、不得删缓存 ──
{
  Q.clear({ revoke: true });
  Q.enable(rawKey, saltB64, { hello: helloWithSig('good-signature') });
  const transient = Object.assign(new Error('network NotFound-ish glitch'), {});
  // 锚定到被抛出的就是这条瞬时错误本身：任何其它错误码都不算覆盖本路径
  assert.throws(() => Q.open(saltB64, { hello: throwingHello(transient) }), (e) => e === transient);
  assert.strictEqual(Q.policyEnabled(), true, '文案里出现 NotFound 不足以判定凭据丢失');
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, '瞬时失败不应销毁密封缓存');
  // 瞬时失败不得把缓存写坏：紧接着用正常签名仍应取回同一把密钥
  assert.deepStrictEqual(Q.open(saltB64, { hello: helloWithSig('good-signature') }), rawKey, '瞬时失败后仍应能解出同一密钥');
  ok('消息含 NotFound 的瞬时错误不改变策略与缓存，且缓存仍可用');
}

// ── ③ 明确判定凭据不存在：关策略 + 删缓存 ──
{
  const gone = Object.assign(new Error('凭据打开失败: NotFound'), { code: 'HELLO_CREDENTIAL_MISSING' });
  assert.throws(() => Q.open(saltB64, { hello: throwingHello(gone) }), (e) => e.code === 'HELLO_CREDENTIAL_MISSING');
  assert.strictEqual(Q.policyEnabled(), false, '凭据确实不存在时应关闭策略');
  assert.strictEqual(fs.existsSync(CACHE_PATH), false);
  ok('凭据不存在（错误码）时关闭策略并清缓存');
}

// ── ④ engine 自动重建失败：保留策略 ──
{
  SF.saveBoundSecret(secret);
  Q.setPolicy(true);
  Q.clear({ revoke: false });
  const eng = E.createEngine();
  let availCalls = 0;
  const unavailable = { availability: () => { availCalls++; return 'Unavailable'; }, createCredential: () => {}, signChallenge: () => Buffer.from('x') };
  await eng.unlock(PW, { allowQuickUnlockSetup: true, quickUnlockHello: unavailable });
  assert.strictEqual(eng.isLocked(), false, '主密码解锁本身应成功');
  // 必须证明自动重建路径真的被尝试过：否则"策略仍为 true"可能只是根本没走重建
  assert.ok(availCalls > 0, '自动重建路径必须真的被尝试（availability 至少调用一次）');
  assert.strictEqual(fs.existsSync(CACHE_PATH), false, '自动重建失败时不应留下缓存');
  assert.strictEqual(Q.policyEnabled(), true, '自动重建失败不得关闭用户已启用的策略');
  eng.lock();
  ok('engine 自动重建缓存失败时策略保留');
}

// ── ⑤ engine 快速解锁遇用户取消：保留缓存与策略 ──
{
  Q.clear({ revoke: true });
  Q.enable(rawKey, saltB64, { hello: helloWithSig('good-signature') });

  const cancel = Object.assign(new Error('签名失败: UserCanceled'), { code: 'HELLO_USER_CANCELED' });
  const eng = E.createEngine();
  await assert.rejects(eng.quickUnlock({ hello: throwingHello(cancel) }), (e) => e.code === 'HELLO_USER_CANCELED');
  assert.strictEqual(Q.policyEnabled(), true, '用户取消不得关闭策略');
  assert.strictEqual(fs.existsSync(CACHE_PATH), true, '用户取消不得销毁密封缓存');
  ok('engine 快速解锁遇取消时缓存与策略都保留');
}

// ── ⑥ 助手错误文案到错误码的映射（锚定协议原文，不做宽泛子串匹配）──
{
  assert.strictEqual(WH.signerErrorCode('凭据打开失败: NotFound'), 'HELLO_CREDENTIAL_MISSING');
  assert.strictEqual(WH.signerErrorCode('签名失败: UserCanceled'), 'HELLO_USER_CANCELED');
  assert.strictEqual(WH.signerErrorCode('凭据打开失败: UnknownError'), 'HELLO_SIGNER_FAILED');
  assert.strictEqual(WH.signerErrorCode('some NotFound-ish text'), 'HELLO_SIGNER_FAILED');
  assert.strictEqual(WH.signerErrorCode(''), 'HELLO_SIGNER_FAILED');
  ok('助手错误分类锚定协议原文');
}

console.log(`\nQuick Unlock 韧性测试 ${pass} 项通过 ✅`);

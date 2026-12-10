// 密码保险库测试：加密核心 + 保险库 CRUD + 边界分支（用临时 vault 路径，不污染真实数据）
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// 指向临时 vault，避免动到真实 data/
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-test-'));
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');
const VAULT_FILE = process.env.IV_VAULT_PATH;

const V = await import(pathToFileURL(resolve(ROOT, 'src/vault.js')).href);
const C = await import(pathToFileURL(resolve(ROOT, 'src/crypto.js')).href);
const U = await import(pathToFileURL(resolve(ROOT, 'src/util.js')).href);
const { KDF, AEAD, MAGIC } = await import(pathToFileURL(resolve(ROOT, 'src/config.js')).href);

let pass = 0;
const ok = (name) => { console.log('  ✓', name); pass++; };

// ── 文件存在性 ──
assert.strictEqual(V.vaultExists(), false);
ok('vaultExists 初始为 false');

// ── createVault ──
await V.createVault('test-master-pw');
assert.ok(fs.existsSync(VAULT_FILE));
ok('createVault 写盘');

// ── 重复创建应抛错 ──
let dupThrew = false;
try { await V.createVault('x'); } catch { dupThrew = true; }
assert.ok(dupThrew, '已存在时应抛错');
ok('createVault 重复创建抛错');

// ── 错误密码 unlock 失败 + 错误信息 ──
let threw = false, errMsg = '';
try { await V.unlockVault('wrong-pw'); }
catch (e) { threw = true; errMsg = e.message; }
assert.ok(threw, '错误密码应解锁失败');
assert.ok(errMsg.includes('主密码'), '错误信息应提示主密码错误');
ok('错误主密码被拒（AES-GCM 认证）+ 错误提示');

// ── 正确密码解锁空库 ──
let entries = await V.unlockVault('test-master-pw');
assert.deepStrictEqual(entries, []);
ok('正确密码解锁空库');

// ── 增 / 查 / 改 / 删 往返 ──
entries.push({ id: 'a1', title: 'github', username: 'me', password: 's3cr3t!', url: 'https://github.com', note: 'work' });
await V.saveEntries('test-master-pw', entries);
entries = await V.unlockVault('test-master-pw');
assert.strictEqual(entries.length, 1);
assert.strictEqual(entries[0].password, 's3cr3t!');
ok('新增+保存+读取 往返一致');

// ── findEntry 标题/ID/无/空key/不查username ──
assert.ok(V.findEntry(entries, 'git'));
assert.ok(V.findEntry(entries, 'a1'));
assert.strictEqual(V.findEntry(entries, 'zzz'), null);
assert.strictEqual(V.findEntry(entries, ''), null);
assert.strictEqual(V.findEntry(entries, 'me'), null); // username 不作为查找维度
ok('findEntry 标题/ID 命中、无匹配/空key返回null、不查username');

// ── 编辑后保存 ──
// 以下均为一次性临时测试库的夹具数据（vault 在 tmpdir 生成、用后即焚），非真实凭据
const TEST_ENTRY_PW_1 = 'new-pass-1';
entries[0].password = TEST_ENTRY_PW_1;
await V.saveEntries('test-master-pw', entries);
entries = await V.unlockVault('test-master-pw');
assert.strictEqual(entries[0].password, TEST_ENTRY_PW_1);
ok('编辑并提交');

// ── saveEntries 每次换新 nonce（密文应变化）──
const ctBefore = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')).data;
await V.saveEntries('test-master-pw', entries);
const ctAfter = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8')).data;
assert.notStrictEqual(ctBefore, ctAfter);
ok('saveEntries 换新 nonce（密文变化）');

// ── 删除 ──
entries = entries.filter((e) => e.id !== 'a1');
await V.saveEntries('test-master-pw', entries);
entries = await V.unlockVault('test-master-pw');
assert.strictEqual(entries.length, 0);
ok('删除条目');

// ── crypto.encryptJSON/decryptJSON 往返 ──
const salt = randomBytes(KDF.saltlen);
const nonce = randomBytes(AEAD.nonceLen);
const obj = { hello: 'world', n: 42 };
const ct = await C.encryptJSON(obj, 'pw', salt, nonce);
assert.notStrictEqual(Buffer.from(JSON.stringify(obj)).toString('hex'), ct.toString('hex'));
const back = await C.decryptJSON(ct, 'pw', salt, nonce);
assert.deepStrictEqual(back, obj);
ok('crypto.encryptJSON/decryptJSON 往返');

// ── 篡改密文应失败 ──
let tampered = Buffer.from(ct);
tampered[0] ^= 1;
let t2 = false;
try { await C.decryptJSON(tampered, 'pw', salt, nonce); } catch { t2 = true; }
assert.ok(t2, '篡改密文应解密失败');
ok('密文篡改检测（完整性）');

// ── 确定性：相同 (密码/salt/nonce/对象) 密文一致；换 nonce 才不同 ──
const ctA = await C.encryptJSON(obj, 'pw', salt, nonce);
const ctB = await C.encryptJSON(obj, 'pw', salt, nonce);
assert.strictEqual(ctA.toString('hex'), ctB.toString('hex')); // 输入全相同则密文确定
const ctC = await C.encryptJSON(obj, 'pw', salt, randomBytes(AEAD.nonceLen));
assert.notStrictEqual(ctA.toString('hex'), ctC.toString('hex')); // 换 nonce 则不同
ok('encryptJSON 确定性（同输入同密文，换 nonce 才不同）');

// ── encryptJSONWithKey/decryptJSONWithKey（基于已有 CryptoKey，免重新派生）──
const keyBufK = await C.deriveKey('pw-key', salt);
const aesKeyK = await C.importAesKey(keyBufK);
const objK = { hello: 'world', n: 7, arr: [1, 2, 3] };
const nonceK = randomBytes(AEAD.nonceLen);
const ctK = await C.encryptJSONWithKey(aesKeyK, objK, nonceK);
assert.notStrictEqual(Buffer.from(JSON.stringify(objK)).toString('hex'), ctK.toString('hex'));
const backK = await C.decryptJSONWithKey(aesKeyK, ctK, nonceK);
assert.deepStrictEqual(backK, objK);
ok('encryptJSONWithKey/decryptJSONWithKey 往返');

// ── 篡改密文应失败 ──
let tamperedK = Buffer.from(ctK);
tamperedK[0] ^= 1;
let tk = false;
try { await C.decryptJSONWithKey(aesKeyK, tamperedK, nonceK); } catch { tk = true; }
assert.ok(tk, '篡改密文应解密失败');
ok('encryptJSONWithKey 密文篡改检测');

// ── 非对应密钥解密应失败 ──
const aesKeyOther = await C.importAesKey(await C.deriveKey('other-pw', salt));
let wk = false;
try { await C.decryptJSONWithKey(aesKeyOther, ctK, nonceK); } catch { wk = true; }
assert.ok(wk, '非对应密钥解密应失败');
ok('encryptJSONWithKey 密钥不匹配解密失败');

// ── deriveKey：KDF 正确性 ──
const k1 = await C.deriveKey('pw', salt);
const k2 = await C.deriveKey('pw', salt);
assert.strictEqual(k1.toString('hex'), k2.toString('hex')); // 同密码同salt派生相同
const k3 = await C.deriveKey('pw', randomBytes(KDF.saltlen));
assert.notStrictEqual(k1.toString('hex'), k3.toString('hex')); // 不同salt派生不同
ok('deriveKey：同密码同salt稳定、不同salt有异');

// ── genPassword 复杂度 / 无符号 / 长度 ──
const p = U.genPassword(24);
assert.strictEqual(p.length, 24);
assert.ok(/[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[!@#$%^&*()\-_=+\[\]{};:,.?]/.test(p));
const pNoSym = U.genPassword(24, false);
assert.strictEqual(pNoSym.length, 24);
assert.ok(!/[!@#$%^&*()\-_=+\[\]{};:,.?]/.test(pNoSym), '无符号模式不应含符号');
const pDef = U.genPassword();
assert.strictEqual(pDef.length, 20);
ok('genPassword：复杂度 / 无符号模式 / 默认长度');

// ── unlockVault 文件不存在抛错 ──
fs.rmSync(VAULT_FILE, { force: true });
assert.strictEqual(V.vaultExists(), false);
let noFileThrew = false, noFileMsg = '';
try { await V.unlockVault('x'); } catch (e) { noFileThrew = true; noFileMsg = e.message; }
assert.ok(noFileThrew);
assert.ok(noFileMsg.includes('保险库不存在'));
ok('unlockVault 保险库不存在抛错');

// ── saveEntries 保险库不存在抛错 ──
let saveNoFileThrew = false;
try { await V.saveEntries('x', []); } catch { saveNoFileThrew = true; }
assert.ok(saveNoFileThrew);
ok('saveEntries 保险库不存在抛错');

// ── magic 校验：非法 magic 应解锁失败 ──
const msalt = randomBytes(KDF.saltlen);
const mnonce = randomBytes(AEAD.nonceLen);
const bad = await C.encryptJSON({ magic: 'WRONG', entries: [] }, 'pw-magic', msalt, mnonce);
const badFile = {
  v: 1,
  kdf: { salt: msalt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
  nonce: mnonce.toString('base64'),
  data: bad.toString('base64'),
};
fs.writeFileSync(VAULT_FILE, JSON.stringify(badFile));
let magicThrew = false;
try { await V.unlockVault('pw-magic'); } catch { magicThrew = true; }
assert.ok(magicThrew, 'magic 不匹配应解锁失败');
ok('magic 校验：非法 magic 解锁失败');

// 清理
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n全部 ${pass} 项测试通过 ✅`);

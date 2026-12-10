// 扩展待存凭据加解密测试（MED-001 常驻回归）
// 直接加载真实共享模块 extension/capture-crypto.js（background.js / popup.js 的唯一实现），
// 并静态断言两个调用方确实 import 本模块、没有各自再抄一份 crypto.subtle 加解密。
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  genSessionKeyRaw,
  encryptWithKeyRaw,
  decryptWithKeyRaw,
} from '../extension/capture-crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// 1. 往返一致（ASCII/中文/符号/超长/空/空白）
const keyRaw = await genSessionKeyRaw();
for (const pw of ['s3cr3t!', '密码123!@#', 'A'.repeat(200), '', 'a b\tc\n']) {
  assert.strictEqual(await decryptWithKeyRaw(await encryptWithKeyRaw(pw, keyRaw), keyRaw), pw);
}
ok('加解密往返一致（ASCII/中文/符号/超长/空/空白）');

// 2. 密文非明文
const enc = await encryptWithKeyRaw('plaintext-secret', keyRaw);
assert.ok(!atob(enc.ct).includes('plaintext-secret'));
assert.ok(typeof enc.iv === 'string' && typeof enc.ct === 'string');
ok('密文中不含明文，iv/ct 均为 base64 字符串');

// 3. 每次换新 iv → 相同明文密文不同
const e1 = await encryptWithKeyRaw('same', keyRaw);
const e2 = await encryptWithKeyRaw('same', keyRaw);
assert.notStrictEqual(e1.iv, e2.iv);
assert.notStrictEqual(e1.ct, e2.ct);
ok('每次加密换新 iv，相同明文密文不同');

// 4. 篡改密文 → 解密失败（AEAD 完整性）
const tampered = {
  iv: enc.iv,
  ct: btoa(String.fromCharCode(...Uint8Array.from(atob(enc.ct), (c) => c.charCodeAt(0)).map((b, i) => (i === 0 ? b ^ 1 : b)))),
};
let tThrew = false;
try { await decryptWithKeyRaw(tampered, keyRaw); } catch { tThrew = true; }
assert.ok(tThrew);
ok('篡改密文解密失败（AES-GCM 认证）');

// 5. 换密钥（模拟浏览器重启后密钥更换）→ 解密失败
let kThrew = false;
try { await decryptWithKeyRaw(enc, await genSessionKeyRaw()); } catch { kThrew = true; }
assert.ok(kThrew);
ok('用不同会话密钥解密失败（旧密文自然失效）');

// 6. 无密钥（session 已清）→ 解密失败并提示
let nThrew = false, nMsg = '';
try { await decryptWithKeyRaw(enc, null); } catch (e) { nThrew = true; nMsg = e.message; }
assert.ok(nThrew && nMsg.includes('会话密钥'));
ok('会话密钥不存在时解密失败并提示');

// 6b. 密文结构损坏 → 拒绝
for (const bad of [null, {}, { iv: enc.iv }, { ct: enc.ct }]) {
  let bThrew = false, bMsg = '';
  try { await decryptWithKeyRaw(bad, keyRaw); } catch (e) { bThrew = true; bMsg = e.message; }
  assert.ok(bThrew && bMsg.includes('无效密文'), `应拒绝密文 ${JSON.stringify(bad)}`);
}
ok('密文缺 iv/ct 时解密失败并提示');

// 7. 调用方契约：background.js / popup.js 必须复用共享模块，不得内联加解密实现
{
  const callers = {
    'extension/background.js': read('extension/background.js'),
    'extension/popup.js': read('extension/popup.js'),
  };
  for (const [name, src] of Object.entries(callers)) {
    assert.ok(
      /from\s+['"]\.\/capture-crypto\.js['"]/.test(src),
      `${name} 必须从 ./capture-crypto.js 导入`
    );
    assert.ok(
      !/crypto\.subtle\.(encrypt|decrypt|importKey|generateKey|exportKey)\(/.test(src),
      `${name} 不得再内联 crypto.subtle 加解密实现`
    );
  }
  const shared = read('extension/capture-crypto.js');
  assert.ok(/crypto\.subtle\.encrypt\(/.test(shared) && /crypto\.subtle\.decrypt\(/.test(shared));
}
ok('调用方契约：background.js / popup.js 复用共享模块，无内联实现');

console.log(`\n全部 ${pass} 项扩展加解密测试通过 ✅`);

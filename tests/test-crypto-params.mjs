// KDF 参数必须校验：参数来自 vault 文件，被篡改的 N 可让 scrypt 申请巨量内存（DoS）。
// 允许范围按当前用法留足余量：N ∈ [2^14, 2^20] 且为 2 的幂，r ∈ [1,32]，p ∈ [1,16]。
import assert from 'node:assert';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const C = await import(pathToFileURL(path.join(ROOT, 'src', 'crypto.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const salt = randomBytes(16);

// ① 恶意 N 必须被立刻拒绝（不能等到分配内存）
assert.throws(
  () => C.deriveKey('pw', salt, { N: 2 ** 30, r: 8, p: 1 }),
  (e) => e.code === 'BAD_KDF_PARAMS',
  '超大 N 应被拒绝'
);

// ② 其他越界参数
for (const bad of [
  { N: 2 ** 15, r: 0, p: 1 },
  { N: 2 ** 15, r: 8, p: 0 },
  { N: 12345, r: 8, p: 1 },          // 不是 2 的幂
  { N: 2 ** 15, r: 8, p: 1, keylen: 8 },
]) {
  assert.throws(() => C.deriveKey('pw', salt, bad), (e) => e.code === 'BAD_KDF_PARAMS');
}
ok('越界 KDF 参数（N/r/p/keylen）被拒绝');

// ③ 正常参数仍可派生
{
  const key = await C.deriveKey('pw', salt, { N: 2 ** 14, r: 8, p: 1 });
  assert.strictEqual(key.length, 32);
}
ok('合法参数（2^14）仍能派生 32 字节密钥');

console.log(`\nKDF 参数校验测试 ${pass} 项通过 ✅`);

// 加密核心：scrypt 派生密钥 + WebCrypto AES-256-GCM 加解密
// 零外部依赖，全部使用 Node 内置能力
import { scrypt, randomBytes, hkdfSync } from 'node:crypto';
import { webcrypto } from 'node:crypto';
import { KDF, AEAD, SECOND_FACTOR_KDF_INFO, SECOND_FACTOR_SECRET_LEN } from './config.js';

const subtle = webcrypto.subtle;

// KDF 参数来自 vault 文件，必须校验后才用：被篡改的 N 会让 scrypt 申请巨量内存。
// 范围按当前用法（N=2^15/r=8/p=1）留足余量。
function validateKdfParams({ N, r, p, keylen }) {
  const pow2 = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
  const bad =
    !pow2(N) || N < 2 ** 14 || N > 2 ** 20 ||
    !Number.isInteger(r) || r < 1 || r > 32 ||
    !Number.isInteger(p) || p < 1 || p > 16 ||
    !Number.isInteger(keylen) || keylen < 16 || keylen > 64;
  if (bad) {
    const e = new Error('保险库的 KDF 参数超出允许范围（文件可能被篡改）');
    e.code = 'BAD_KDF_PARAMS';
    throw e;
  }
}

// 主密码 + salt -> 32 字节对称密钥（scrypt KDF）
// params 可覆盖默认 KDF 参数：解锁旧库时必须传 vault 文件内记录的 N/r/p，
// 否则一旦全局参数上调，旧库会被静默解成「主密码错误」（文件里存的参数不能是摆设）
export function deriveKey(password, salt, params = KDF) {
  const N = params.N ?? KDF.N;
  const r = params.r ?? KDF.r;
  const p = params.p ?? KDF.p;
  const keylen = params.keylen ?? KDF.keylen;
  validateKdfParams({ N, r, p, keylen });
  // maxmem 随 N*r 放大，避免未来调大参数后触发 scrypt 内存上限报错
  const maxmem = Math.max(KDF.maxmem, 128 * N * r * 2);
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      keylen,
      { N, r, p, maxmem },
      (err, key) => (err ? reject(err) : resolve(key))
    );
  });
}

// 保险库最终密钥：v1 直接用 scrypt 结果；v2 再与第二秘密做 HKDF-SHA256。
// 第二秘密不参与 scrypt（它本身是 32 字节高熵随机值），HKDF 只做域分离与组合。
export async function deriveVaultKey(password, salt, params = KDF, secret = null) {
  const base = await deriveKey(password, salt, params);
  // 只有「明确没有第二因素」才走 v1；空串/空 Buffer 是无效输入，必须报错，
  // 否则会静默退化成仅主密码派生（等于第二因素形同虚设）
  if (secret === null || secret === undefined) return base;
  if (!Buffer.isBuffer(secret) || secret.length !== SECOND_FACTOR_SECRET_LEN) {
    const e = new Error('第二因素秘密非法（需为 ' + SECOND_FACTOR_SECRET_LEN + ' 字节）');
    e.code = 'BAD_SECOND_FACTOR';
    throw e;
  }
  const info = Buffer.from(SECOND_FACTOR_KDF_INFO, 'utf8');
  // secret 作为 HKDF salt 参与 extract，缺少或错误的 secret 会得到不同密钥
  return Buffer.from(hkdfSync('sha256', base, secret, info, 32));
}

// 把原始密钥导入为 WebCrypto AES-GCM CryptoKey（供 engine 持有并以密钥基方式加解密）
export async function importAesKey(rawKey) {
  return subtle.importKey('raw', rawKey, { name: AEAD.name }, false, [
    'encrypt',
    'decrypt',
  ]);
}

// 加密任意 JS 对象为 Buffer（nonce 随机，调用方负责保存）
export async function encryptJSON(obj, password, salt, nonce, params = KDF) {
  const keyBuf = await deriveKey(password, salt, params);
  const aesKey = await importAesKey(keyBuf);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const ct = await subtle.encrypt(
    { name: AEAD.name, iv: nonce },
    aesKey,
    plaintext
  );
  return Buffer.from(ct);
}

// 解密 Buffer 为 JS 对象。密码错误或文件损坏会抛异常（GCM 认证失败）
export async function decryptJSON(ciphertext, password, salt, nonce, params = KDF) {
  const keyBuf = await deriveKey(password, salt, params);
  const aesKey = await importAesKey(keyBuf);
  const pt = await subtle.decrypt(
    { name: AEAD.name, iv: nonce },
    aesKey,
    new Uint8Array(ciphertext)
  );
  return JSON.parse(Buffer.from(pt).toString('utf8'));
}

// 用已持有的 AES-GCM CryptoKey 直接加密对象为 Buffer（免去重新派生，引擎解锁后复用 aesKey）
export async function encryptJSONWithKey(aesKey, obj, nonce) {
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const ct = await subtle.encrypt(
    { name: AEAD.name, iv: nonce },
    aesKey,
    plaintext
  );
  return Buffer.from(ct);
}

// 用已持有的 AES-GCM CryptoKey 直接解密 Buffer 为对象（nonce 随机，调用方负责保存）
export async function decryptJSONWithKey(aesKey, buf, nonce) {
  const pt = await subtle.decrypt(
    { name: AEAD.name, iv: nonce },
    aesKey,
    new Uint8Array(buf)
  );
  return JSON.parse(Buffer.from(pt).toString('utf8'));
}

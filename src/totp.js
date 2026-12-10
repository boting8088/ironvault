// TOTP 生成（RFC 6238）：从 engine 抽出的纯函数模块。
// engine（NM 主机 / popup 复制路径）与 CLI（type 序列 {TOTP}）共用同一实现，
// 避免两端口径漂移。零依赖（node:crypto）。
import { createHmac } from 'node:crypto';

// 清洗 TOTP secret：归一化大小写、去掉空格/连字符分隔；
// 非法字符（0/1/8/9 与错字）必须报错，不得静默删除——否则会把用户输错的
// secret 悄悄变成另一个「看起来合法」的 secret，最终生成错误验证码而无人察觉。
export function sanitizeTotp(secret) {
  if (!secret || typeof secret !== 'string') return null;
  const compact = secret.toUpperCase().replace(/[\s-]+/g, '');
  const bad = [...new Set(compact.replace(/[A-Z2-7]/g, ''))];
  if (bad.length) throw new Error('TOTP secret 含非法字符: ' + bad.join(' '));
  return compact.length >= 16 ? compact : null;
}

// RFC 4648 base32 解码（无填充标准字母表 A-Z 2-7），用于把 TOTP secret 还原为原始字节
export function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of input) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue; // 跳过非字母表字符（理论上 sanitizeTotp 已过滤）
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

// RFC 4648 base32 编码（无填充），用于把第二秘密写成可抄写的恢复包
export function base32Encode(buf) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

// 标准 TOTP (RFC 6238)：HMAC-SHA1，30s 步长，6 位十进制码。零依赖（node:crypto）。
export function generateTOTP(secret, at = Date.now()) {
  const key = sanitizeTotp(secret);
  if (!key) throw new Error('无效的 TOTP secret');
  const counter = Math.floor(at / 30000);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const keyBytes = base32Decode(key);
  // RFC 6238 规定 TOTP 使用 HMAC-SHA1（所有标准验证器 App 的默认算法），
  // 此处 SHA1 是协议强制要求而非弱点；改用 SHA256 将无法兼容主流站点的 TOTP secret
  const hmac = createHmac('sha1', keyBytes);
  const digest = hmac.update(buf).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const bin = ((digest[offset] & 0x7f) << 24) | ((digest[offset + 1] & 0xff) << 16) | ((digest[offset + 2] & 0xff) << 8) | (digest[offset + 3] & 0xff);
  const code = (bin % 1000000).toString().padStart(6, '0');
  return code;
}

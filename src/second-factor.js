// 第二因素：32 字节随机秘密的本机绑定（DPAPI）与离线恢复包。
// 秘密不写入保险库；v2 解密需要「主密码 + 本机绑定秘密」。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { SECOND_FACTOR_PATH, SECOND_FACTOR_SECRET_LEN } from './config.js';
import { base32Encode, base32Decode } from './totp.js';
import * as D from './dpapi.js';
import { writeFileAtomicSync } from './atomic-write.js';
import { enforceFileAcl } from './win-acl.js';

export const RECOVERY_KIT_VERSION = 1;

export function generateSecret() {
  return randomBytes(SECOND_FACTOR_SECRET_LEN);
}

export function formatSecret(secret) {
  const encoded = base32Encode(secret);
  return encoded.match(/.{1,5}/g).join('-');
}

export function parseSecret(text) {
  const compact = String(text).toUpperCase().replace(/[^A-Z2-7]/g, '');
  if (compact.length < 16) throw new Error('第二秘密格式非法');
  const buf = base32Decode(compact);
  if (buf.length !== SECOND_FACTOR_SECRET_LEN) {
    throw new Error('第二秘密长度非法（应为 ' + SECOND_FACTOR_SECRET_LEN + ' 字节）');
  }
  return buf;
}

// 恢复包为明文（1Password Emergency Kit 同型）；调用方负责离线保管提示。
// 排他创建（拒绝覆盖已存在文件）+ fsync 落盘；写失败必须删掉半截文件，
// 否则每次重试都报「恢复包已存在」，用户被永久卡住。
// 写完立即收紧 ACL：恢复包等同第二因素明文秘密。
export function writeRecoveryKit(filePath, secret, { fsImpl = fs, acl = enforceFileAcl } = {}) {
  const abs = path.resolve(filePath);
  const content = `IronVault 恢复包（v${RECOVERY_KIT_VERSION}）
生成时间: ${new Date().toISOString()}

用途: 换机或重装系统后，先执行:
  node src/cli.js 2fa rebind "<本文件路径>"
然后输入主密码完成本机重新绑定。

警告:
- 本文件等同第二因素，拿到它 + 主密码即可解锁保险库，请离线保管。
- 不要将本文件与 vault.enc 备份放在一起。
- 本文件不含主密码；主密码仍需自行牢记。
- 丢失本文件且本机 DPAPI 绑定失效，保险库将永久无法解锁。

---
version: ${RECOVERY_KIT_VERSION}
secret: ${formatSecret(secret)}
`;
  fsImpl.mkdirSync(path.dirname(abs), { recursive: true });
  let fd;
  try {
    fd = fsImpl.openSync(abs, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') {
      const err = new Error('恢复包已存在，拒绝覆盖（EEXIST）: ' + abs);
      err.code = 'EEXIST';
      throw err;
    }
    throw e;
  }
  try {
    fsImpl.writeFileSync(fd, content, { encoding: 'utf8' });
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
  } catch (e) {
    try { fsImpl.closeSync(fd); } catch { /* 忽略清理失败 */ }
    try { fsImpl.unlinkSync(abs); } catch { /* 忽略清理失败 */ }
    throw e;
  }
  acl(abs);
  return abs;
}

export function readRecoveryKit(filePath) {
  const text = fs.readFileSync(path.resolve(filePath), 'utf8');
  const version = text.match(/^version:\s*(\d+)\s*$/m);
  if (!version || Number(version[1]) !== RECOVERY_KIT_VERSION) {
    throw new Error('恢复包版本不支持（需要 v' + RECOVERY_KIT_VERSION + '）');
  }
  const secret = text.match(/^secret:\s*([A-Z2-7\s-]+)$/m);
  if (!secret) throw new Error('恢复包格式非法（缺少 secret 行）');
  return parseSecret(secret[1]);
}

export function isBound() {
  return fs.existsSync(SECOND_FACTOR_PATH);
}

// 本机绑定缺失时给出明确可执行的错误，绝不回退到「仅主密码」。
export function loadBoundSecret() {
  if (!fs.existsSync(SECOND_FACTOR_PATH)) {
    throw new Error('保险库已启用第二因素，但本机绑定不可用；请运行 node src/cli.js 2fa rebind <恢复包>');
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(SECOND_FACTOR_PATH, 'utf8'));
  } catch {
    throw new Error('本机第二因素绑定文件损坏');
  }
  if (!doc || doc.v !== 1 || doc.method !== 'device-secret' || !doc.blob) {
    throw new Error('本机第二因素绑定文件格式非法');
  }
  let secret;
  try {
    secret = D.unprotect(doc.blob);
  } catch (e) {
    // DPAPI 失败最常见的真实成因是重装系统/换 Windows 账号/换机，
    // 必须给出可执行的 rebind 指引（不回退到仅主密码，保持 fail-closed）
    const err = new Error(
      '本机第二因素绑定无法解密（DPAPI 失败，可能是重装系统或换了 Windows 账号）；' +
      '请运行 node src/cli.js 2fa rebind <恢复包> 重新绑定'
    );
    err.code = 'SECOND_FACTOR_UNAVAILABLE';
    err.cause = e;
    throw err;
  }
  if (secret.length !== SECOND_FACTOR_SECRET_LEN) {
    throw new Error('本机第二因素绑定长度非法');
  }
  return secret;
}

export function saveBoundSecret(secret) {
  if (!Buffer.isBuffer(secret) || secret.length !== SECOND_FACTOR_SECRET_LEN) {
    throw new Error('第二秘密长度非法');
  }
  const blob = D.protect(secret);
  const doc = { v: 1, method: 'device-secret', boundAt: Date.now(), blob };
  fs.mkdirSync(path.dirname(SECOND_FACTOR_PATH), { recursive: true });
  writeFileAtomicSync(SECOND_FACTOR_PATH, JSON.stringify(doc, null, 2));
  enforceFileAcl(SECOND_FACTOR_PATH);
}

export function removeBoundSecret() {
  fs.rmSync(SECOND_FACTOR_PATH, { force: true });
}

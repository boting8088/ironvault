// 保险库读写与条目 CRUD
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { VAULT_PATH, KDF, AEAD, MAGIC, SECOND_FACTOR_SECRET_LEN } from './config.js';
import { scopeFromUrl } from './url.js';
import * as C from './crypto.js';
import { writeFileAtomicSync } from './atomic-write.js';
import { audit } from './audit-log.js';

export function vaultExists() {
  return fs.existsSync(VAULT_PATH);
}

// 乐观锁版本号：老库没有该字段时视为 0
function revOf(file) {
  return Number.isInteger(file && file.rev) && file.rev >= 0 ? file.rev : 0;
}

function revConflictError() {
  const e = new Error('保险库已被其他进程修改，请锁定后重新解锁（本次修改未写入）');
  e.code = 'REV_CONFLICT';
  return e;
}

// 写盘前复检：read→加密之间可能过了几百毫秒（scrypt），别的进程可能已经写完。
function assertExpectedRev(expectedRev) {
  if (expectedRev === undefined) return;
  let diskRev;
  try {
    diskRev = revOf(JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8')));
  } catch (e) {
    const err = new Error('保险库文件读取失败，已拒绝写入: ' + e.message);
    err.code = 'VAULT_NOT_FOUND';
    throw err;
  }
  if (diskRev !== expectedRev) throw revConflictError();
}

// 从 entries 计算「明文域名索引」：归一化后的去重作用域数组（不含用户名/密码）。
// 作用域＝host 或 host:port（默认端口省略）；写入 vault 文件顶层，
// 供锁定时查询「该域名是否有保存的凭据」而无需解密。
export function domainsOf(entries) {
  const set = new Set();
  for (const e of entries || []) {
    const d = scopeFromUrl(e.url);
    if (d) set.add(d);
  }
  return [...set];
}

// 读 vault 文件顶层的明文域名索引（不解密）。文件不存在/无该字段返回 []。
export function readDomains() {
  if (!vaultExists()) return [];
  try {
    const file = JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'));
    return Array.isArray(file.domains) ? file.domains : [];
  } catch {
    return [];
  }
}

// 仅写明文域名索引到 vault 文件（不动加密 data）。
// 注意：优先由 saveEntriesAtomic / saveEntries 在写盘时一并更新 domains，
// 本函数仅作防御性补充；为避免与原子写路径竞争同一文件，这里也走临时文件 + rename。

// 新建空保险库（带密码）
export async function createVault(password) {
  if (vaultExists()) throw new Error('保险库已存在，先 backup 或删除该文件后再 init');
  const salt = randomBytes(KDF.saltlen);
  const nonce = randomBytes(AEAD.nonceLen);
  const payload = { magic: MAGIC, entries: [] };
  const ct = await C.encryptJSON(payload, password, salt, nonce);
  const out = {
    v: 1,
    rev: 1,
    kdf: { salt: salt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
    nonce: nonce.toString('base64'),
    data: ct.toString('base64'),
    domains: [],
  };
  // 原子写：先写临时文件、fsync 落盘再 rename，避免断电留下残缺或全零的库
  writeFileAtomicSync(VAULT_PATH, JSON.stringify(out, null, 2));
  audit('vault.write', { fn: 'createVault', revFrom: 0, revTo: 1, ok: true });
  return out;
}

function readVaultFile() {
  let raw;
  try {
    raw = fs.readFileSync(VAULT_PATH, 'utf8');
  } catch (e) {
    // 文件缺失与文件损坏必须分开：缺失是 NOT_FOUND（可引导用户初始化），
    // 损坏才是 BAD_FILE；混为一谈会让用户以为库坏了而盲目重建
    const err = new Error(
      e.code === 'ENOENT' ? '保险库文件不存在' : '保险库文件读取失败: ' + e.message
    );
    err.code = e.code === 'ENOENT' ? 'NOT_FOUND' : 'BAD_FILE';
    throw err;
  }
  let file;
  try {
    file = JSON.parse(raw);
  } catch {
    const e = new Error('保险库文件损坏（JSON 解析失败）');
    e.code = 'BAD_FILE';
    throw e;
  }
  if (!file || !file.kdf || !file.kdf.salt || !file.nonce || !file.data) {
    const e = new Error('保险库文件损坏（缺少必要字段）');
    e.code = 'BAD_FILE';
    throw e;
  }
  if (file.sf && file.sf.type !== 'device-secret') {
    const e = new Error('保险库使用了不支持的第二因素类型');
    e.code = 'BAD_FILE';
    throw e;
  }
  return file;
}

function needsSecondFactor(file) {
  return !!(file && file.sf && file.sf.type === 'device-secret');
}

function writeVaultFile(out) {
  writeFileAtomicSync(VAULT_PATH, JSON.stringify(out, null, 2));
}

// 读取保险库公开元数据（不解密）：格式版本、第二因素标记、KDF 参数。
export function readVaultMeta() {
  if (!vaultExists()) return null;
  try {
    const file = JSON.parse(fs.readFileSync(VAULT_PATH, 'utf8'));
    return {
      v: Number(file.v) || 1,
      rev: revOf(file),
      sf: file.sf || null,
      kdf: file.kdf || null,
      hasData: !!file.data,
    };
  } catch {
    return null;
  }
}

// 解锁并返回可复用的密钥基（engine 用）；CLI 只需 entries 时用 unlockVault。
export async function unlockVaultWithKey(password, secret = null) {
  if (!vaultExists()) {
    const e = new Error('保险库不存在，请先运行 init');
    e.code = 'NOT_FOUND';
    throw e;
  }
  const file = readVaultFile();
  const withSf = needsSecondFactor(file);
  if (withSf && !secret) {
    const e = new Error('保险库已启用第二因素，请先在本机完成绑定：node src/cli.js 2fa rebind <恢复包>');
    e.code = 'SECOND_FACTOR_REQUIRED';
    throw e;
  }
  const kdfParams = file.kdf;
  const salt = Buffer.from(file.kdf.salt, 'base64');
  const nonce = Buffer.from(file.nonce, 'base64');
  let rawKey;
  let aesKey;
  let payload;
  try {
    rawKey = await C.deriveVaultKey(password, salt, kdfParams, withSf ? secret : null);
    aesKey = await C.importAesKey(rawKey);
    payload = await C.decryptJSONWithKey(aesKey, Buffer.from(file.data, 'base64'), nonce);
  } catch {
    const e = new Error(withSf ? '主密码错误、第二因素不匹配或保险库损坏' : '主密码错误或保险库损坏');
    e.code = 'BAD_PASSWORD';
    throw e;
  }
  if (payload.magic !== MAGIC) {
    const e = new Error('保险库文件损坏（magic 不匹配）');
    e.code = 'BAD_FILE';
    throw e;
  }
  return { entries: payload.entries || [], rawKey, aesKey, salt, kdf: kdfParams, rev: revOf(file), file };
}

// 解锁：返回 entries 数组；密码/第二因素错误抛错
export async function unlockVault(password, secret = null) {
  const { entries } = await unlockVaultWithKey(password, secret);
  return entries;
}

// 用已缓存的最终原始密钥解锁（Quick Unlock 专用；密钥来自 Hello 签名解包的密封缓存）。
export async function unlockVaultWithRawKey(rawKey) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length !== 32) {
    const e = new Error('快速解锁密钥长度非法');
    e.code = 'BAD_QUICK_UNLOCK_KEY';
    throw e;
  }
  const file = readVaultFile();
  const salt = Buffer.from(file.kdf.salt, 'base64');
  const nonce = Buffer.from(file.nonce, 'base64');
  let aesKey;
  let payload;
  try {
    aesKey = await C.importAesKey(rawKey);
    payload = await C.decryptJSONWithKey(aesKey, Buffer.from(file.data, 'base64'), nonce);
  } catch {
    const e = new Error('快速解锁密钥与保险库不匹配');
    e.code = 'BAD_QUICK_UNLOCK_KEY';
    throw e;
  }
  if (payload.magic !== MAGIC) {
    const e = new Error('保险库文件损坏（magic 不匹配）');
    e.code = 'BAD_FILE';
    throw e;
  }
  return { entries: payload.entries || [], rawKey, aesKey, salt, kdf: file.kdf, rev: revOf(file), file };
}

// 重新加密并保存 entries：v1 仅主密码，v2 必须同时提供第二秘密。
// expectedRev 传入时做乐观锁校验：磁盘 rev 与之不一致说明别的进程先写过，拒绝覆盖。
export async function saveEntries(password, entries, secret = null, expectedRev) {
  if (!vaultExists()) throw new Error('保险库不存在');
  const file = readVaultFile();
  const withSf = needsSecondFactor(file);
  if (withSf && !secret) {
    throw new Error('保险库已启用第二因素，保存需要本机绑定秘密');
  }
  const diskRev = revOf(file);
  if (expectedRev !== undefined && diskRev !== expectedRev) throw revConflictError();
  const salt = Buffer.from(file.kdf.salt, 'base64');
  const nonce = randomBytes(AEAD.nonceLen);
  const rawKey = await C.deriveVaultKey(password, salt, file.kdf || {}, withSf ? secret : null);
  const aesKey = await C.importAesKey(rawKey);
  const ct = await C.encryptJSONWithKey(aesKey, { magic: MAGIC, entries }, nonce);
  file.nonce = nonce.toString('base64');
  file.data = ct.toString('base64');
  file.domains = domainsOf(entries);
  file.rev = diskRev + 1;
  assertExpectedRev(expectedRev);
  writeVaultFile(file);
  audit('vault.write', { fn: 'saveEntries', revFrom: diskRev, revTo: file.rev, ok: true });
  return file.rev;
}

// 更换主密码：旧密码验证 → 新 salt/nonce → 按当前全局 KDF 参数整体重加密 → 原子写回。
// v2 库保留第二因素标记与同一秘密；返回条目数。验证失败时在写盘前抛错。
export async function changeMasterPassword(oldPassword, newPassword, secret = null, expectedRev) {
  if (!newPassword) throw new Error('新主密码不能为空');
  const file = readVaultFile();
  const withSf = needsSecondFactor(file);
  if (withSf && !secret) throw new Error('保险库已启用第二因素，换密需要本机绑定秘密');
  const { entries } = await unlockVaultWithKey(oldPassword, secret);
  const salt = randomBytes(KDF.saltlen);
  const nonce = randomBytes(AEAD.nonceLen);
  const rawKey = await C.deriveVaultKey(newPassword, salt, KDF, withSf ? secret : null);
  const aesKey = await C.importAesKey(rawKey);
  const ct = await C.encryptJSONWithKey(aesKey, { magic: MAGIC, entries }, nonce);
  const out = {
    v: withSf ? 2 : 1,
    rev: revOf(file) + 1,
    kdf: { salt: salt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
    nonce: nonce.toString('base64'),
    data: ct.toString('base64'),
    domains: domainsOf(entries),
  };
  if (withSf) out.sf = file.sf;
  assertExpectedRev(expectedRev);
  writeVaultFile(out);
  audit('vault.write', { fn: 'changeMasterPassword', revFrom: revOf(file), revTo: out.rev, ok: true });
  return entries.length;
}

// 启用第二因素：v1 → v2，重建 salt/nonce，密钥改为 HKDF(scrypt(密码), 秘密)。
export async function enableSecondFactor(password, secret, expectedRev) {
  if (!Buffer.isBuffer(secret) || secret.length !== SECOND_FACTOR_SECRET_LEN) {
    throw new Error('第二秘密长度非法');
  }
  const file = readVaultFile();
  if (needsSecondFactor(file)) throw new Error('第二因素已启用');
  const entries = await unlockVault(password);
  const salt = randomBytes(KDF.saltlen);
  const nonce = randomBytes(AEAD.nonceLen);
  const rawKey = await C.deriveVaultKey(password, salt, KDF, secret);
  const aesKey = await C.importAesKey(rawKey);
  const ct = await C.encryptJSONWithKey(aesKey, { magic: MAGIC, entries }, nonce);
  const revFrom = revOf(file);
  assertExpectedRev(expectedRev);
  writeVaultFile({
    v: 2,
    rev: revFrom + 1,
    sf: { type: 'device-secret', v: 1, created: Date.now() },
    kdf: { salt: salt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
    nonce: nonce.toString('base64'),
    data: ct.toString('base64'),
    domains: domainsOf(entries),
  });
  audit('vault.write', { fn: 'enableSecondFactor', revFrom, revTo: revFrom + 1, ok: true });
  return entries.length;
}

// 关闭第二因素：v2 → v1，重建 salt/nonce，密钥退回纯 scrypt。
export async function disableSecondFactor(password, secret, expectedRev) {
  const file = readVaultFile();
  if (!needsSecondFactor(file)) throw new Error('第二因素未启用');
  if (!secret) throw new Error('关闭第二因素需要本机绑定秘密');
  const entries = await unlockVault(password, secret);
  const salt = randomBytes(KDF.saltlen);
  const nonce = randomBytes(AEAD.nonceLen);
  const rawKey = await C.deriveVaultKey(password, salt, KDF, null);
  const aesKey = await C.importAesKey(rawKey);
  const ct = await C.encryptJSONWithKey(aesKey, { magic: MAGIC, entries }, nonce);
  const revFrom = revOf(file);
  assertExpectedRev(expectedRev);
  writeVaultFile({
    v: 1,
    rev: revFrom + 1,
    kdf: { salt: salt.toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p },
    nonce: nonce.toString('base64'),
    data: ct.toString('base64'),
    domains: domainsOf(entries),
  });
  audit('vault.write', { fn: 'disableSecondFactor', revFrom, revTo: revFrom + 1, ok: true });
  return entries.length;
}

// 用恢复包秘密验证 v2 库能否解密（rebind 时用，不写库）。
export async function verifySecondFactor(password, secret) {
  const { entries } = await unlockVaultWithKey(password, secret);
  return entries.length;
}

// 解锁后「密钥基」原子写：用已持有的 aesKey 重写 vault.enc（不重新派生，不要求主密码）。
// 先写临时文件再 rename 覆盖，避免写一半进程崩溃导致 vault.enc 损坏。
// expectedRev 传入时做乐观锁校验：与磁盘 rev 不符说明别的进程先写过，拒绝覆盖。
export async function saveEntriesAtomic(salt, aesKey, entries, expectedRev) {
  const nonce = randomBytes(AEAD.nonceLen);
  const payload = { magic: MAGIC, entries };
  const ct = await C.encryptJSONWithKey(aesKey, payload, nonce);
  if (!fs.existsSync(VAULT_PATH)) {
    // 保存不是创建入口（createVault 才是）：库文件在解锁期间被删/被移走时
    // 绝不能凭内存态重建一个 v1 文件，否则 v2 密钥会被错标成 v1、之后主密码全解不开。
    const e = new Error('保险库文件不存在（可能被删除或移动），已拒绝重建；请恢复文件后重新解锁');
    e.code = 'VAULT_NOT_FOUND';
    throw e;
  }
  const file = readVaultFile();
  // 内存 salt 与磁盘不一致 = 主密码已被外部更改（如 CLI passwd）。
  // 继续用旧密钥写回会把库静默恢复成旧密码的加密状态，必须拒绝。
  const diskSalt = file?.kdf?.salt || '';
  const memSalt = Buffer.from(salt).toString('base64');
  if (diskSalt && diskSalt !== memSalt) {
    throw new Error('保险库主密码已在外部更改，请锁定后重新解锁');
  }
  file.kdf.salt = memSalt;
  const diskRev = revOf(file);
  if (expectedRev !== undefined && diskRev !== expectedRev) throw revConflictError();
  file.nonce = nonce.toString('base64');
  file.data = ct.toString('base64');
  file.domains = domainsOf(entries);
  file.rev = diskRev + 1;
  writeFileAtomicSync(VAULT_PATH, JSON.stringify(file, null, 2));
  audit('vault.write', { fn: 'saveEntriesAtomic', revFrom: diskRev, revTo: file.rev, ok: true });
  return file.rev;
}


// 按 id 或标题子串查找条目
export function findEntry(entries, key) {
  if (!key) return null;
  const k = String(key).toLowerCase();
  return (
    entries.find((e) => e.id === key) ||
    entries.find((e) => (e.title || '').toLowerCase().includes(k)) ||
    null
  );
}

// ── 密码历史（GPM 式改密留痕，供回滚）──
export const HISTORY_MAX = 10;

// 改密路径调用：把旧密码压入条目历史（旧→新），超上限 FIFO 截断。
// 连续相同的旧密码不重复记录；空密码不入史。
export function pushPasswordHistory(entry, oldPassword) {
  if (!oldPassword) return;
  const hist = Array.isArray(entry.history) ? entry.history : [];
  const last = hist[hist.length - 1];
  if (last && last.password === oldPassword) return;
  hist.push({ password: oldPassword, changedAt: Date.now() });
  entry.history = hist.slice(-HISTORY_MAX);
}

export function newId() {
  return randomBytes(8).toString('hex');
}

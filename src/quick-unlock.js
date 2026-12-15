// Quick Unlock（v2）：Hello 签名 → SHA-256 PRF → AES-GCM 包裹最终保险库密钥。
// 密封缓存持久化到 config/quick-unlock-cache.json（只含密文），任何宿主进程可加载；
// 每次解锁仍必须由 Hello 对固定挑战签名解封，明文最终密钥从不落盘。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { QUICK_UNLOCK_CACHE_PATH, QUICK_UNLOCK_POLICY_PATH } from './config.js';
import * as WH from './windows-hello.js';
import { enforceFileAcl } from './win-acl.js';
import { writeFileAtomicSync } from './atomic-write.js';

const CREDENTIAL_NAME = process.env.IV_HELLO_CREDENTIAL_NAME || 'IronVault-QuickUnlock-v1';
const KEY_LEN = 32;
const CHALLENGE_LEN = 32;
const IV_LEN = 12;
const CACHE_VERSION = 1;
const DEFAULT_MASTER_REAUTH_DAYS = 7;
const REAUTH_DAYS_ENV = 'IV_QUICK_UNLOCK_REAUTH_DAYS';
const DAY_MS = 24 * 60 * 60 * 1000;

// env 覆盖 policy 文件；格式/范围非法时忽略并回退文件值
function envReauthDays() {
  const raw = process.env[REAUTH_DAYS_ENV];
  if (raw === undefined || raw === '') return { present: false, valid: false };
  const n = Number(raw);
  const valid = Number.isInteger(n) && n >= 0 && n <= 365;
  return { present: true, valid, days: valid ? n : undefined };
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest();
}

function seal(rawKey, prfKey) {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', prfKey, iv);
  const ct = Buffer.concat([cipher.update(rawKey), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

function unseal(sealed, prfKey) {
  const decipher = createDecipheriv('aes-256-gcm', prfKey, Buffer.from(sealed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()]);
}

function defaultPolicy() {
  return {
    v: 1,
    enabled: false,
    masterReauthDays: DEFAULT_MASTER_REAUTH_DAYS,
    masterReauthDaysFromFile: false,
    lastMasterUnlockAt: 0,
    updatedAt: 0,
  };
}

function readPolicyDoc() {
  try {
    const doc = JSON.parse(fs.readFileSync(QUICK_UNLOCK_POLICY_PATH, 'utf8'));
    if (!doc || typeof doc !== 'object') return defaultPolicy();
    const hasDays = Number.isInteger(doc.masterReauthDays) && doc.masterReauthDays >= 0 && doc.masterReauthDays <= 365;
    const days = hasDays ? doc.masterReauthDays : DEFAULT_MASTER_REAUTH_DAYS;
    const last = typeof doc.lastMasterUnlockAt === 'number' && doc.lastMasterUnlockAt > 0
      ? doc.lastMasterUnlockAt
      : 0;
    return {
      v: 1,
      enabled: doc.enabled === true,
      masterReauthDays: days,
      masterReauthDaysFromFile: hasDays,
      lastMasterUnlockAt: last,
      updatedAt: typeof doc.updatedAt === 'number' ? doc.updatedAt : 0,
    };
  } catch {
    return defaultPolicy();
  }
}

function writePolicyDoc(doc) {
  fs.mkdirSync(path.dirname(QUICK_UNLOCK_POLICY_PATH), { recursive: true });
  writeFileAtomicSync(QUICK_UNLOCK_POLICY_PATH, JSON.stringify(doc, null, 2));
  enforceFileAcl(QUICK_UNLOCK_POLICY_PATH);
}

export function policyEnabled() {
  return readPolicyDoc().enabled;
}

// 写策略补丁：读当前文档后合并（不写 enabled 时保留原值）
function patchPolicy(patch) {
  const prev = readPolicyDoc();
  delete prev.masterReauthDaysFromFile;
  writePolicyDoc({
    ...prev,
    ...patch,
    v: 1,
    updatedAt: Date.now(),
  });
}

export function setPolicy(enabled, patch = {}) {
  // patch 里的 enabled 不得覆盖显式参数（否则调用方会静默改变策略开关）
  const { enabled: _ignored, ...rest } = patch;
  patchPolicy({ ...rest, enabled: !!enabled });
}

export function reauthInfo({ now = Date.now() } = {}) {
  const doc = readPolicyDoc();
  const env = envReauthDays();
  const c = readCache();
  const effectiveFrom = doc.lastMasterUnlockAt || (c && c.createdAt) || 0;
  const days = env.valid ? env.days : doc.masterReauthDays;
  const daysSource = env.valid
    ? 'env ' + REAUTH_DAYS_ENV
    : (doc.masterReauthDaysFromFile ? 'config/quick-unlock-policy.json' : 'default');
  const dueAt = doc.enabled && days > 0 && effectiveFrom > 0 ? effectiveFrom + days * DAY_MS : 0;
  return {
    policyEnabled: doc.enabled,
    masterReauthDays: days,
    masterReauthDaysSource: daysSource,
    masterReauthDaysEnvInvalid: env.present && !env.valid,
    lastMasterUnlockAt: doc.lastMasterUnlockAt,
    masterReauthEffectiveFrom: effectiveFrom,
    masterReauthDueAt: dueAt,
    masterReauthRequired: !!(dueAt > 0 && now >= dueAt),
  };
}

export function setMasterReauthDays(days) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 0 || n > 365) {
    throw fail('BAD_REAUTH_DAYS', '主密码复验周期需为 0-365 的整数');
  }
  const doc = readPolicyDoc();
  setPolicy(doc.enabled, { masterReauthDays: n });
  return reauthInfo();
}

export function recordMasterUnlock({ saltB64, now = Date.now() } = {}) {
  const doc = readPolicyDoc();
  if (!doc.enabled) return { recorded: false, lastMasterUnlockAt: doc.lastMasterUnlockAt };
  const c = readCache();
  // 只对当前密封缓存所属的保险库记录；测试/其他库不会误写真实 policy
  if (!c || (saltB64 && c.saltB64 !== saltB64)) {
    return { recorded: false, lastMasterUnlockAt: doc.lastMasterUnlockAt, reason: 'cache-salt-mismatch' };
  }
  // 只写时间戳、不碰 enabled：否则别的进程刚撤销的策略会被这次写入复活
  patchPolicy({ lastMasterUnlockAt: now });
  return { recorded: true, lastMasterUnlockAt: now };
}

function readCache() {
  try {
    const doc = JSON.parse(fs.readFileSync(QUICK_UNLOCK_CACHE_PATH, 'utf8'));
    if (!doc || doc.v !== CACHE_VERSION) return null;
    if (typeof doc.saltB64 !== 'string' || typeof doc.challengeB64 !== 'string') return null;
    if (typeof doc.createdAt !== 'number') return null;
    if (!doc.sealed || typeof doc.sealed.iv !== 'string' || typeof doc.sealed.tag !== 'string' || typeof doc.sealed.ct !== 'string') return null;
    return {
      v: doc.v,
      saltB64: doc.saltB64,
      challengeB64: doc.challengeB64,
      sealed: doc.sealed,
      createdAt: doc.createdAt,
    };
  } catch {
    return null;
  }
}

function writeCache(cache) {
  const dir = path.dirname(QUICK_UNLOCK_CACHE_PATH);
  fs.mkdirSync(dir, { recursive: true });
  const doc = {
    v: CACHE_VERSION,
    saltB64: cache.saltB64,
    challengeB64: cache.challenge.toString('base64'),
    sealed: cache.sealed,
    createdAt: cache.createdAt,
  };
  writeFileAtomicSync(QUICK_UNLOCK_CACHE_PATH, JSON.stringify(doc, null, 2), { mode: 0o600 });
  enforceFileAcl(QUICK_UNLOCK_CACHE_PATH);
}

function deleteCache() {
  try {
    fs.unlinkSync(QUICK_UNLOCK_CACHE_PATH);
  } catch {
    /* ENOENT 或权限问题：缓存文件不存在/无法删除都不影响后续流程 */
  }
}

export function cacheInfo({ saltB64 } = {}) {
  if (!readPolicyDoc().enabled) return { cached: false, createdAt: null, persisted: false };
  const c = readCache();
  if (!c) return { cached: false, createdAt: null, persisted: false };
  if (saltB64 && c.saltB64 !== saltB64) {
    return { cached: false, createdAt: null, persisted: true, stale: true };
  }
  return { cached: true, createdAt: c.createdAt, persisted: true };
}

export function clear({ revoke = true } = {}) {
  deleteCache();
  if (revoke) setPolicy(false);
}

export function status({ hello = WH, saltB64, now = Date.now() } = {}) {
  let available = 'Unknown';
  try {
    available = hello.availability();
  } catch {
    available = 'Error';
  }
  return {
    available,
    ...cacheInfo({ saltB64 }),
    ...reauthInfo({ now }),
  };
}

// 启用：要求 v2 已解锁；连续两次 Hello 签名一致才接受；密封缓存原子落盘。
export function enable(rawKey, saltB64, { hello = WH } = {}) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length !== KEY_LEN) {
    throw fail('BAD_KEY', '保险库密钥长度非法');
  }
  const available = hello.availability();
  if (available !== 'Available') {
    throw fail('HELLO_UNAVAILABLE', 'Windows Hello 不可用：' + available);
  }
  const challenge = randomBytes(CHALLENGE_LEN);
  hello.createCredential(CREDENTIAL_NAME);
  const sig1 = hello.signChallenge(CREDENTIAL_NAME, challenge);
  const sig2 = hello.signChallenge(CREDENTIAL_NAME, challenge);
  const prf1 = sha256(sig1);
  const prf2 = sha256(sig2);
  if (!prf1.equals(prf2)) {
    throw fail('HELLO_NOT_DETERMINISTIC', 'Windows Hello 签名不稳定，已拒绝启用 Quick Unlock');
  }
  writeCache({
    saltB64,
    challenge,
    sealed: seal(rawKey, prf1),
    createdAt: Date.now(),
  });
  try {
    setPolicy(true, { lastMasterUnlockAt: Date.now() });
  } catch (e) {
    deleteCache();
    throw e;
  }
  return cacheInfo({ saltB64 });
}

// 解锁：每次都需要 Hello 签名；缓存从磁盘读取，绝不回退到主密码。
export function open(currentSaltB64, { hello = WH, now = Date.now() } = {}) {
  if (!policyEnabled()) {
    throw fail('QUICK_UNLOCK_DISABLED', 'Quick Unlock 已关闭，请用主密码解锁');
  }
  const cache = readCache();
  if (!cache) {
    throw fail('QUICK_UNLOCK_UNAVAILABLE', '没有可用的快速解锁缓存（需主密码解锁一次以重建）');
  }
  if (cache.saltB64 !== currentSaltB64) {
    deleteCache();
    throw fail('QUICK_UNLOCK_STALE', '保险库密钥已变化，请用主密码解锁');
  }
  const reauth = reauthInfo({ now });
  if (reauth.masterReauthRequired) {
    throw fail('QUICK_UNLOCK_REAUTH_REQUIRED', `主密码复验周期已到（每 ${reauth.masterReauthDays} 天），请用主密码解锁一次`);
  }
  let sig;
  try {
    sig = hello.signChallenge(CREDENTIAL_NAME, Buffer.from(cache.challengeB64, 'base64'));
  } catch (e) {
    // 只有助手明确报告「凭据不存在」才判定策略彻底失效。用户取消、超时、UnknownError
    // 都是瞬时失败：保持策略与缓存不动，让用户下次还能重试。
    if (e.code === 'HELLO_CREDENTIAL_MISSING') {
      deleteCache();
      setPolicy(false);
    }
    throw e;
  }
  try {
    return unseal(cache.sealed, sha256(sig));
  } catch {
    // 缓存本身解不开（密钥/挑战不匹配）：删缓存，但不动用户策略
    deleteCache();
    throw fail('QUICK_UNLOCK_FAILED', '快速解锁密钥校验失败，请用主密码解锁');
  }
}

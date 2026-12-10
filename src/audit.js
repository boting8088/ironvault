// 密码健康审计（纯本地、零网络）：弱口令 / 重复密码 / 过期条目。
// 纯函数模块：engine.audit 与 CLI `vault audit` 共用同一口径，避免双端口径漂移。
// 弱口令判定为启发式（长度 / 字符种类 / 包含用户名 / 命中常见弱密码词典），
// 词典仅用于「检测」而非存储/生成凭据。

// 常见弱密码词典（节选自历年被泄露最多的公共弱口令，大小写不敏感匹配）
// 用途：仅作为审计检测的比对样本，不参与任何凭据的生成或存储。
export const COMMON_PASSWORDS = new Set([
  '123456', 'password', '123456789', '12345678', '12345', 'qwerty', '1234567890',
  '1234567', '111111', '123123', 'abc123', 'password1', '1234', '1234567891',
  'qwerty123', '000000', 'iloveyou', '1q2w3e4r', 'qwertyuiop', 'monkey',
  'dragon', '666666', '123qwe', '654321', '!@#$%^&*', 'admin', 'admin123',
  'root', 'toor', 'pass123', 'passw0rd', 'p@ssw0rd', '88888888', 'superman',
  'asdfghjkl', 'asdfgh', 'zxcvbnm', '123456a', 'a123456', 'qwe123', '1qaz2wsx',
]);

// 弱口令长度阈值：不足 12 位判弱（与 engine 历史口径一致）
export const WEAK_MIN_LEN = 12;

// 常见弱口令判定（单一事实来源）：audit 与 password-policy 共用，
// 避免两处各查一份词典导致规则漂移。
export function isCommonPassword(password) {
  const pw = String(password || '');
  return !!pw && COMMON_PASSWORDS.has(pw.toLowerCase());
}

// 单条密码的弱口令原因列表。空数组 = 未命中任何弱口令规则。
// 原因标识（供测试与 UI 翻译）：too-short / low-variety / contains-username / common-password
export function weakReasons(password, username = '') {
  const pw = String(password || '');
  const reasons = [];
  if (pw.length < WEAK_MIN_LEN) reasons.push('too-short');
  if (!(/[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw) && /[^a-zA-Z0-9]/.test(pw))) {
    reasons.push('low-variety');
  }
  const user = String(username || '').trim().toLowerCase();
  if (user.length >= 3 && pw.toLowerCase().includes(user)) reasons.push('contains-username');
  if (isCommonPassword(pw)) reasons.push('common-password');
  return reasons;
}

// 审计一组条目（不解密、不触网）。now 可注入便于测试过期分支。
// 返回：{ weak:[{id,title,username,reasons}], duplicated:[{count,ids}], expired:[{id,title,username}], total }
export function auditEntries(entries, { now = Date.now() } = {}) {
  const weak = [];
  const seen = new Map(); // password -> [id]
  const expired = [];
  for (const e of entries || []) {
    const pw = e.password || '';
    const reasons = weakReasons(pw, e.username);
    if (reasons.length) weak.push({ id: e.id, title: e.title, username: e.username, reasons });
    if (!seen.has(pw)) seen.set(pw, []);
    seen.get(pw).push(e.id);
    if (typeof e.expiresAt === 'number' && e.expiresAt <= now) {
      expired.push({ id: e.id, title: e.title, username: e.username });
    }
  }
  const duplicated = [];
  for (const [pw, ids] of seen) {
    if (pw && ids.length > 1) duplicated.push({ count: ids.length, ids });
  }
  return { weak, duplicated, expired, total: (entries || []).length };
}

// 把泄露库查询结果写入条目的 breachedAt 标记（纯函数，便于测试）。
// leakCounts: Map<password, count>，仅包含查询成功的密码；
// failedPasswords: Set<password>，查询失败的密码——必须跳过，不能按 0 处理，
// 否则一次网络故障就会把历史「已泄露」标记误清（违背「失败未改动」语义）。
// 返回是否发生修改（调用方据此决定是否落盘）。
export function applyBreachMarks(entries, leakCounts, failedPasswords = new Set(), now = Date.now()) {
  let dirty = false;
  for (const e of entries || []) {
    const pw = String(e.password || '');
    if (failedPasswords.has(pw)) continue;
    const n = leakCounts.get(pw) || 0;
    if (n > 0 && !e.breachedAt) { e.breachedAt = now; dirty = true; }
    else if (n === 0 && e.breachedAt) { delete e.breachedAt; dirty = true; }
  }
  return dirty;
}

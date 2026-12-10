// 主密码/备份口令强度策略（CLI 层）：纯函数，便于测试与统一文案。
// 主密码允许 8 位起，兼顾频繁解锁；备份文件没有第二因素，要求 12 位。
import { isCommonPassword } from './audit.js';

export const MASTER_MIN_LEN = 8;
export const MASTER_WARN_LEN = 12;
export const BACKUP_MIN_LEN = 12;

function allSameChar(password) {
  return password.length > 0 && [...password].every((ch) => ch === password[0]);
}

// 周期重复：abababab / 12341234 / 四位以内的重复单元
function repeatedPattern(password) {
  return /^(.{1,4})\1+$/.test(password);
}

function assess(password, minLen) {
  const pw = String(password || '');
  const reasons = [];
  if (pw.length < minLen) reasons.push('too-short');
  if (isCommonPassword(pw)) reasons.push('common-password');
  if (pw && (allSameChar(pw) || repeatedPattern(pw))) reasons.push('repeated-pattern');
  return reasons;
}

export function assessMasterPassword(password) {
  const reasons = assess(password, MASTER_MIN_LEN);
  return {
    ok: reasons.length === 0,
    reasons,
    warning: reasons.length === 0 && String(password).length < MASTER_WARN_LEN,
    minLen: MASTER_MIN_LEN,
    warnLen: MASTER_WARN_LEN,
  };
}

export function assessBackupPassword(password) {
  const reasons = assess(password, BACKUP_MIN_LEN);
  return { ok: reasons.length === 0, reasons, minLen: BACKUP_MIN_LEN };
}

export function describePolicyReasons(reasons) {
  const labels = {
    'too-short': '长度不足',
    'common-password': '命中常见弱密码',
    'repeated-pattern': '字符重复或周期性过强',
  };
  return reasons.map((r) => labels[r] || r).join('、');
}

// Windows 文件 ACL：移除继承的 ACE 并授予当前用户完全控制。
// 注意：不清除文件上已有的「显式」ACE（例如管理员组），/inheritance:r 只处理继承项。
// 原子写（tmp+rename）后必须重新调用。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { log } from './logger.js';

let principalCache;

function runWhoamiDefault() {
  const r = spawnSync('whoami', [], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return r.status === 0 ? String(r.stdout || '').trim() : '';
}

export function currentUserPrincipal({ runWhoami = runWhoamiDefault, platform = process.platform } = {}) {
  if (principalCache !== undefined) return principalCache;
  if (platform !== 'win32') {
    principalCache = '';
    return principalCache;
  }
  // runWhoami 自身也可能抛（spawnSync 参数/OS 级错误、注入实现抛错）：
  // 不能让它逃逸，否则每个调用方都要自己兜；按「拿不到主体」处理且不缓存
  let name = '';
  try { name = runWhoami(); } catch { name = ''; }
  // 只在成功拿到用户名时缓存：whoami 超时/PATH 异常时缓存空串会让同进程后续
  // 所有 ACL 收紧静默跳过（假绿），必须让下次调用重试。
  if (name) principalCache = name;
  return name;
}

function runIcaclsDefault(file, principal) {
  return spawnSync('icacls', [file, '/inheritance:r', '/grant:r', principal + ':F'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
}

// 收紧 ACL。返回 skipped 只用于「良性跳过」（非 Windows / 文件不存在）；
// 「无法确定主体」「icacls 调用失败」都是真实收紧失败，必须留下告警，
// 否则敏感文件会带着继承权限留在盘上而没人知道。
export function restrictFileAcl(file, { principal, runIcacls = runIcaclsDefault, platform = process.platform } = {}) {
  if (platform !== 'win32') return { file, ok: false, skipped: true, error: '非 Windows，跳过 ACL' };
  if (!fs.existsSync(file)) return { file, ok: false, skipped: true, error: '文件不存在' };
  const who = principal !== undefined ? principal : currentUserPrincipal();
  if (!who) {
    return { file, ok: false, skipped: false, error: '无法确定当前用户（whoami 失败），ACL 未收紧' };
  }
  const r = runIcacls(file, who) || {};
  if (r.error) {
    const detail = [r.error.code, r.error.message].filter(Boolean).join(' ');
    return { file, ok: false, skipped: false, error: 'icacls 调用失败: ' + (detail || '未知原因') };
  }
  const text = ((r.stderr || '') + (r.stdout || '')).trim();
  return {
    file,
    ok: r.status === 0,
    skipped: false,
    error: r.status === 0 ? '' : (text || ('icacls 退出码 ' + r.status)),
  };
}

// 批量收紧：主体只解析一次再逐文件收紧。
// whoami 每次最多等 15 秒，逐文件解析在 5 个文件时最坏会卡 75 秒。
export function restrictFilesAcl(files, { runWhoami, runIcacls = runIcaclsDefault, platform = process.platform } = {}) {
  const out = [];
  const existing = files.filter((f) => fs.existsSync(f));
  if (!existing.length) return out;
  const principal = currentUserPrincipal({ runWhoami, platform });
  for (const file of existing) {
    out.push(restrictFileAcl(file, { principal, runIcacls, platform }));
  }
  return out;
}

// 收紧 ACL 并在真失败时留痕（skipped 不算失败，不产生噪音）。
// 调用方原本直接忽略返回值，ACL 没生效也没人知道——这是典型的静默降级。
export function enforceFileAcl(file, { acl = restrictFileAcl, logger = log } = {}) {
  const r = acl(file);
  if (!r.ok && !r.skipped) {
    logger.warn('ACL 收紧失败', { file, error: r.error });
  }
  return r;
}

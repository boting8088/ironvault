// 泄露库检查（HIBP Pwned Passwords，k-匿名 range API）：
// 把 SHA-1(password) 的前 5 个十六进制字符发给服务端，服务端返回所有同前缀哈希的
// 后缀与出现次数，后缀比对在本地完成——密码本体与完整哈希都不出本机（k-匿名设计）。
// 网络为显式 opt-in：仅 CLI `vault audit --breach` 调用；扩展链路（NM 主机）永不触网，
// 保持项目「扩展零网络」的安全卖点。
import { createHash } from 'node:crypto';

const RANGE_API = 'https://api.pwnedpasswords.com/range/';

// SHA-1 在此并非安全原语：HIBP range API 的 k-匿名协议本身就以 SHA-1 为查询键
// （协议强制，见 https://haveibeenpwned.com/API/v3#PwnedPasswords），密码存储仍由
// 主 vault 的 scrypt + AES-256-GCM 负责，两者不相关。
export function sha1Hex(text) {
  return createHash('sha1').update(String(text), 'utf8').digest('hex').toUpperCase();
}

// 解析 range 响应体（每行 "SUFFIX:COUNT"），返回匹配 suffix 的出现次数；未命中返回 0。
// 单独导出便于对固定样本做单元测试。
export function parseRangeResponse(body, suffix) {
  const want = String(suffix || '').toUpperCase();
  if (!want) return 0;
  for (const line of String(body || '').split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    if (line.slice(0, idx).trim().toUpperCase() === want) {
      const n = parseInt(line.slice(idx + 1).trim(), 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
  }
  return 0;
}

// 查询单个密码在泄露库中的出现次数（>=0）。网络/HTTP/超时失败抛错，由调用方决定呈现。
// fetchImpl 可注入（测试用 mock），timeoutMs 默认 10s。
export async function checkBreachCount(password, { fetchImpl = fetch, timeoutMs = 10000, apiBase = RANGE_API } = {}) {
  const pw = String(password || '');
  if (!pw) return 0;
  const hash = sha1Hex(pw);
  const prefix = hash.slice(0, 5);
  const suffix = hash.slice(5);
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  let res;
  let body;
  try {
    res = await fetchImpl(apiBase + prefix, {
      headers: { 'User-Agent': 'ironvault-audit (+https://github.com/boting8088/ironvault)' },
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) throw new Error('泄露库响应异常 HTTP ' + res.status);
    // 读取响应体必须在同一个 abort 约束内：fetch 在响应头到达时就 resolve，
    // 若此时清掉定时器，body 卡住会让本调用无限期挂起
    body = await res.text();
  } finally {
    if (timer) clearTimeout(timer);
  }
  return parseRangeResponse(body, suffix);
}

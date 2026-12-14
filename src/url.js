// 域名归一化（engine 与 vault 共用，保证「明文域名索引」与「解锁后 match」口径一致）
// 仅做归一化，不涉及加解密。

// 归一化域名：去 www. 前缀 + 小写
export function normalizeDomain(domain) {
  if (!domain) return '';
  let d = String(domain).trim().toLowerCase();
  d = d.replace(/^www\./, '');
  return d;
}

// 从 URL 取出 host 并归一化；兼容无 scheme 的裸域名/带路径写法。
// 旧实现的两个坑：`github.com/login` 解析失败后原样返回（域名索引被污染成
// "github.com/login"，永远匹配不上）；`example.com:8443/path` 被 new URL 当成
// "example.com:" 协议、hostname 为空（条目彻底失联）。现在统一补 https:// 再解析。
export function domainFromUrl(url) {
  if (!url) return '';
  const raw = String(url).trim();
  try {
    const u = new URL(raw);
    if (u.hostname) return normalizeDomain(u.hostname);
  } catch { /* 无 scheme，继续尝试 */ }
  try {
    return normalizeDomain(new URL('https://' + raw).hostname);
  } catch { /* 仍失败：按裸域名粗解析 */ }
  const host = raw.split(/[/?#]/)[0].split(':')[0];
  return normalizeDomain(host);
}

// ─────────────────────────────────────────────────────────────
// 端口作用域（方案 B）
// 条目与页面统一归一化成「host」或「host:port」：
//   · 默认端口（http=80 / https=443；无 scheme 按 https 处理）省略成 host；
//   · 显式非默认端口保留成 host:port。
// 目的：同主机跑多套系统（如 https://host 与 https://host:11443）不再互串；
// 只写主机名的历史条目行为不变（仍只匹配默认端口）。
// ─────────────────────────────────────────────────────────────
const DEFAULT_PORT_BY_PROTOCOL = { 'http:': '80', 'https:': '443' };

function parseUrlLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.hostname) return u;
  } catch { /* 无 scheme */ }
  try {
    const u = new URL('https://' + s);
    if (u.hostname) return u;
  } catch { /* 解析失败 */ }
  return null;
}

// 取 URL 的作用域：host 或 host:port（默认端口省略）
export function scopeFromUrl(url) {
  const u = parseUrlLoose(url);
  if (u) {
    const host = normalizeDomain(u.hostname);
    if (!host) return '';
    const port = u.port || '';
    const def = DEFAULT_PORT_BY_PROTOCOL[u.protocol] || '';
    return !port || port === def ? host : `${host}:${port}`;
  }
  // 兜底：裸 host[:port] 写法
  const raw = String(url || '').trim().toLowerCase().split(/[/?#]/)[0];
  const m = /^([^:]+)(?::(\d+))?$/.exec(raw);
  if (!m) return '';
  const host = normalizeDomain(m[1]);
  return m[2] ? `${host}:${m[2]}` : host;
}

// 把已是 host[:port] 的串归一化（扩展/engine 传进来的作用域字符串）
export function normalizeScope(scope) {
  if (!scope) return '';
  const s = String(scope).trim().toLowerCase();
  const m = /^([a-z0-9._-]+)(?::(\d+))?$/.exec(s);
  if (!m) return scopeFromUrl(s);
  const host = normalizeDomain(m[1]);
  return m[2] ? `${host}:${m[2]}` : host;
}

export function splitScope(scope) {
  const s = normalizeScope(scope);
  if (!s) return { host: '', port: '' };
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: '' };
  return { host: s.slice(0, i), port: s.slice(i + 1) };
}

// 严格点分层级比较：a 是否为 b 的子域（每级完整标签）
export function isSubdomainHost(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

// 页面作用域是否落在条目作用域内（方向与 engine 一致：页面必须是条目本身或子域）。
// lenientPort：锁定态「明文域名索引」的历史条目只有 host，缺端口视为通配（仅作提示计数）。
export function scopeWithin(pageScope, entryScope, { lenientPort = false } = {}) {
  const p = splitScope(pageScope);
  const e = splitScope(entryScope);
  if (!p.host || !e.host) return false;
  const portOk = lenientPort ? (!e.port || p.port === e.port) : p.port === e.port;
  if (!portOk) return false;
  return p.host === e.host || isSubdomainHost(p.host, e.host);
}

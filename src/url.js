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

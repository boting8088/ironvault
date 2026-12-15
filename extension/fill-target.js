// FILL_TAB 目标解析（纯函数，background 与测试共用）。
// 内容脚本发起时只信 sender：必须填回发起 tab，且发起页必须是条目作用域的本身或子域；
// popup 发起时才允许退到“当前活动页”。反向不匹配——避免父域页面拿到子域凭据。
// 作用域＝host 或 host:port（默认端口省略，与 src/url.js 方案 B 同一口径）。

function isSubdomainOf(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

function splitScope(scope) {
  const s = String(scope || '').trim().toLowerCase();
  if (!s) return { host: '', port: '' };
  const i = s.lastIndexOf(':');
  if (i < 0) return { host: s, port: '' };
  return { host: s.slice(0, i), port: s.slice(i + 1) };
}

// 发起页/当前页是否落在条目作用域内（方向：页必须是条目本身或子域，且端口一致）
function scopeWithin(pageScope, entryScope) {
  const p = splitScope(pageScope);
  const e = splitScope(entryScope);
  if (!p.host || !e.host) return false;
  if (p.port !== e.port) return false;
  return p.host === e.host || isSubdomainOf(p.host, e.host);
}

export function resolveFillTarget({ senderTabId, senderHost, entryHost, activeTabId, activeHost }) {
  if (senderTabId != null) {
    if (!senderHost) return { ok: false, error: '无法确定发起页域名，拒绝填充' };
    if (entryHost && !scopeWithin(senderHost, entryHost)) {
      return { ok: false, error: '条目域名与发起页不匹配，拒绝填充' };
    }
    return { ok: true, tabId: senderTabId, scope: entryHost || senderHost };
  }
  if (activeTabId == null) return { ok: false, error: '无活动标签页' };
  const scope = entryHost || activeHost;
  if (!scope) return { ok: false, error: '条目无可用域名，无法安全填充' };
  return { ok: true, tabId: activeTabId, scope };
}

// popup 点「填充」时的目标决策：同站/子域直接填，否则导航到条目网址再填。
// 同站判断只依赖作用域（兼容无 scheme 的条目网址）；导航才要求 http(s)。
export function planPopupFill({ activeHost, entryHost, entryUrl }) {
  if (!entryHost) return { action: 'invalid' };
  if (activeHost && scopeWithin(activeHost, entryHost)) {
    return { action: 'fill', scope: entryHost };
  }
  let u;
  try {
    u = new URL(String(entryUrl || ''));
  } catch {
    return { action: 'invalid' };
  }
  if (!/^https?:$/.test(u.protocol)) return { action: 'invalid' };
  return { action: 'navigate', scope: entryHost };
}

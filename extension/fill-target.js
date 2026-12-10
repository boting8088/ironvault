// FILL_TAB 目标解析（纯函数，background 与测试共用）。
// 内容脚本发起时只信 sender：必须填回发起 tab，且发起页必须是条目域的本身或子域；
// popup 发起时才允许退到“当前活动页”。反向不匹配——避免父域页面拿到子域凭据。

function isSubdomainOf(a, b) {
  const sa = String(a).split('.');
  const sb = String(b).split('.');
  if (sa.length <= sb.length) return false;
  const tail = sa.slice(sa.length - sb.length);
  return tail.every((seg, i) => seg === sb[i]);
}

export function resolveFillTarget({ senderTabId, senderHost, entryHost, activeTabId, activeHost }) {
  if (senderTabId != null) {
    if (!senderHost) return { ok: false, error: '无法确定发起页域名，拒绝填充' };
    if (entryHost && senderHost !== entryHost && !isSubdomainOf(senderHost, entryHost)) {
      return { ok: false, error: '条目域名与发起页不匹配，拒绝填充' };
    }
    return { ok: true, tabId: senderTabId, scope: entryHost || senderHost };
  }
  if (activeTabId == null) return { ok: false, error: '无活动标签页' };
  const scope = entryHost || activeHost;
  if (!scope) return { ok: false, error: '条目无可用域名，无法安全填充' };
  return { ok: true, tabId: activeTabId, scope };
}

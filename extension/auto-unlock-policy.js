// 锁定态自动动作决策（纯函数，background 与 Node 测试共用）。
// 只回答「这一刻该不该自动动作」，不触碰 chrome API、不改任何状态；
// 去重记录与单飞标志由调用方维护，并作为输入传入。
//
// 行为矩阵（对齐 docs/specs/locked-auto-unlock-and-url-fill.md）：
//   autoFill 开 + 快速解锁已启用且可用 → 自动 Hello
//   autoFill 开 + 快速解锁未启用       → 自动打开扩展
//   autoFill 开 + 已启用但不可用       → 不动作（由现有锁形徽标 + 通知兜底）
//   autoFill 关                        → 不动作（通知点击属手动路径）

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

export function isHttpUrl(url) {
  try {
    return HTTP_PROTOCOLS.has(new URL(String(url)).protocol);
  } catch {
    return false;
  }
}

// 自动动作去重键：同一标签页的同一 URL 只自动尝试一次；
// URL 变化（含 SPA 路由变化）视为新页面。
export function attemptKey(tabId, url) {
  if (tabId === null || tabId === undefined || !url) return null;
  return String(tabId) + '\u0000' + String(url);
}

// 快速解锁是否真的可用：策略开启、密封缓存可用且盐匹配、复验未到期、助手可用。
// 策略开启但任一条件不满足时，自动流程应降级为通知而不是反复弹 Hello。
export function isQuickUnlockUsable(status) {
  return !!status
    && status.policyEnabled === true
    && status.cached === true
    && status.masterReauthRequired !== true
    && status.available === 'Available';
}

// 账号摘要素材（浮层展示用）：只保留 id/title/username，绝不携带密码或 TOTP。
export function accountSummaries(matches) {
  return (Array.isArray(matches) ? matches : [])
    .filter((m) => m && m.id)
    .map((m) => ({ id: String(m.id), title: String(m.title || ''), username: String(m.username || '') }));
}

export function decideAutoAction(input = {}) {
  const {
    url,
    tabActive = false,
    windowFocused = false,
    hasForm = false,
    locked = true,
    hasMatch = false,
    alreadyAttempted = false,
    autoFill = false,
    quickUnlockEnabled = false,
    quickUnlockUsable = false,
    quickUnlockInFlight = false,
    manualActionInFlight = false,
  } = input;

  const none = (reason, markAttempted = false) => ({ action: 'none', reason, markAttempted });

  // R-01：页面、前台、表单、锁定态、匹配、去重
  if (!isHttpUrl(url)) return none('bad-url');
  if (!tabActive || !windowFocused) return none('not-foreground');
  if (!hasForm) return none('no-form');
  if (!locked) return none('unlocked');
  if (!hasMatch) return none('no-match');
  // R-14：手动动作优先，不消耗本页自动机会
  if (manualActionInFlight) return none('manual-priority');

  // R-07/R-08：自动填充关闭时不自动动作
  if (!autoFill) return none('auto-fill-disabled');

  // R-06：未启用快速解锁 → 每次加载/刷新都自动打开扩展（不做去重）
  if (!quickUnlockEnabled) return { action: 'open-popup', reason: 'open-popup', markAttempted: false };

  // 以下自动 Hello 路径遵守每页一次
  if (alreadyAttempted) return none('already-attempted');

  // R-05：策略已启用但当前不可用（复验到期/缓存缺失/助手缺失）→ 降级通知，不再自动重试
  if (!quickUnlockUsable) return none('quick-unlock-unavailable', true);

  // R-02：单飞，其余页面放弃并记为已尝试
  if (quickUnlockInFlight) return none('quick-unlock-in-flight', true);

  return { action: 'quick-unlock', reason: 'quick-unlock', markAttempted: true };
}

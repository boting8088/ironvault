# S-09 真机验证记录：无手势 Hello 与 openPopup

- 日期：2026-12-10
- 环境：Chrome 158.0.8127.108（共享调试实例 `127.0.0.1:18722`）
- 扩展 ID：`<extension-id>`
- 保险库：真实库 `data/vault.enc`（v2、已启用第二因素）
- 快速解锁：策略 `enabled:true`、密封缓存存在且盐匹配、复验到期 2026-12-17、Hello 可用性 `Available`
- 方法：CDP 连接扩展 Service Worker / `popup.html` 扩展页，`Runtime.evaluate` 不传 `userGesture`；Hello 由用户在系统弹窗中手动完成或取消

## 结果

| 用例 | 操作 | 结果 | 证据 |
|---|---|---|---|
| V-01 前台判定 | 从 SW 读取 `chrome.windows.getAll({populate:true})` | Chrome 窗口 `focused:false`（当时前台是其他应用） | 读数 `focusedWindowId:null`、`activeTabUrl:null` |
| V-02 openPopup（未聚焦） | 无手势直接 `chrome.action.openPopup()` | 失败，错误原文：`Cannot show popup for an inactive window. To show the popup for this window, first call chrome.windows.update with focused set to true.` | 未出现 popup 目标 |
| V-03 openPopup（聚焦后） | 无手势 `chrome.windows.update({focused:true})` 后 `openPopup` | 聚焦 48ms、打开 104ms；出现 `popup.html` 目标 | 目标 ID `8C51A9BE…`，随后关闭 |
| V-04 Hello 成功 | 锁库后无手势发送 `QUICK_UNLOCK` | 7558ms 返回成功，解锁 27 条；用户确认 Hello 弹窗出现并完成验证 | 返回 `{ok:true}`；后续已恢复锁定 |
| V-05 Hello 取消 | 锁库后无手势发送 `QUICK_UNLOCK`，用户在弹窗点取消 | 4939ms 返回失败，`code=HELLO_USER_CANCELED`，错误「签名失败: UserCanceled」 | `quickUnlockFailed=true`、`vaultStillLocked=true` |
| V-06 取消后状态 | 读取策略/缓存/库文件 | `enabled:true`、缓存存在、盐匹配、`lastMasterUnlockAt` 未变 | 未误删策略或缓存 |

## 结论

1. `chrome.action.openPopup()` 在 Chrome 158 上**不需要用户手势**，但**要求目标窗口已聚焦**；未聚焦时明确拒绝。R-01 的前台门槛与 R-06 的通知兜底成立。
2. 无手势触发 Windows Hello **可行**：由扩展页消息链路拉起助手进程，系统弹窗正常出现，用户完成即可解锁。S-02 的前置条件满足。
3. 用户取消返回稳定错误码 `HELLO_USER_CANCELED`，库保持锁定，失败标记置位，策略与缓存不被破坏，主机未卡死。R-05 的取消分支成立。
4. 测试结束后真实库已恢复为锁定态；策略与缓存未变化。

## 未覆盖（留给实现后验证）

- 页面加载/标签激活事件到自动 RPC 的集成（S-02、S-04）。
- 后台标签或浏览器窗口失焦时自动动作确实被抑制（将由 R-01 的判定代码保证，并在 S-02 验收）。
- 自动填充、多号浮层、通知点击触发解锁（S-03、S-05）。
- 需求 2 的导航填充（S-07）。

## 测试脚本

临时脚本位于 `<TEMP>/ironvault-s09/`：

- `probe-openpopup.mjs`（未聚焦尝试）
- `probe-openpopup-focused.mjs`（聚焦后打开）
- `probe-hello.mjs`（成功解锁）
- `probe-hello-cancel.mjs` / `probe-hello-cancel2.mjs`（取消分支）

# 项目与任务说明（IronVault）

> **单一来源分工**：行为与验收定义见 `docs/specs/*.md`；状态与剩余工作见 `docs/S-LEDGER.md`；使用说明见 `README.md`；停点与运营见 `docs/HANDOFF.md`。本文只交代**范围、边界与验证条件**，不复述它们的正文。

## 目标与使用者

- 使用者：密码库持有者本人（单机、多站点、多账号），浏览器为 Chrome 与 Edge。
- 当前状态：0.6.0（2026-12-14）已收口侧边栏、解锁窗口、通知逐类、自动登录与端口作用域，真机验收积压清零；继续叠功能前先跑全量回归。
- 期待的可观察结果：锁定态登录页 → Hello 解锁 → 面板/浮层按规格出现并填充；`npm test` 全绿且既有行为不回归；版本与 CHANGELOG 同步到可发布状态。

## 范围与边界

- 本轮包含：以 `docs/S-LEDGER.md` 的「未开始」与「已实现待验证」两行为准（当前为 S-18、S-20／S-21 等真机项），本文不重复列举。
- 本轮不做（已登记为已知限制）：合成事件可能被站点忽略、Edge 切回标签面板不自动显示、AutoType 焦点漂移与高权限限制、CSV 有损导出。
- 允许修改：`extension/`、`docs/`、`README.md`、`CHANGELOG.md`、`package.json`。
- 必须保留：`data/vault.enc`（真实库）与 `config/` 的本机状态（第二因素 Blob、Quick Unlock 缓存、自动登录设置），不得为测试而清空。
- 不改判据：`AC-xx` 的含义不因实现便利而调整；确需调整先在 `docs/specs/` 改并留痕。

## 工程不变量（改动时勿破，细节见 README 与 specs）

- `vault.enc` 文件格式与 KDF 参数；v2 `sf` 标记与恢复包语义。
- Quick Unlock 缓存结构（Hello PRF 包裹的密文，明文密钥不落盘）。
- Native Messaging stdio 帧协议（4 字节小端长度前缀 + UTF-8 JSON）。
- 域名匹配为点分层级（防 `notevil.com` 误匹配 `evil.com`），且端口参与作用域：
  默认端口（80/443）省略，非默认端口（如 `host:11443`）只匹配同端口条目。

## 验证条件

- 已有命令：`npm test`（65 套件，vm 契约）；真机调试用 `127.0.0.1:18722` 共享调试 Chrome + 普通 Chrome。
- 受控样例：真实库 `data/vault.enc`（v2、已启用第二因素）；IFCOS 类登录页作镜像页用例。
- 不把任何凭据写进文档或提交；测试数据与真实口令分离。

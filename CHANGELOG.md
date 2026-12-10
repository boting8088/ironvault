# 更新日志

## 0.5.0 — 2026-11-07 ~ 2026-12-10

- 新增 `iv passwd`：旧密码验证 → 新 salt/新 nonce → 按当前全局 KDF 参数整体重加密 → 原子写回，条目、密码历史与明文域名索引原样保留。`saveEntriesAtomic` 校验内存 salt 与磁盘 `kdf.salt`，CLI 换密后仍持旧密钥的 Native Host 保存会被拒绝，防止新库被静默写回旧密码状态。
- 新增可选第二因素（v2）：`2fa enable/rebind/disable`；密钥派生升级为 `HKDF-SHA256(scrypt(主密码), 第二秘密)`，第二秘密经 DPAPI（CurrentUser + 应用 entropy）绑定本机、不写入保险库；新增明文恢复包与 rebind 流程，恢复包拒绝覆盖。v1 库保持兼容，`passwd` 在 v2 下保留第二因素。
- 部署：`install/update` 检测到 v1 保险库时自动启用第二因素，失败返回非零并中止；恢复包固定写入 `<当前用户文档>\IronVault\ironvault-recovery-kit.txt`，已存在时中止；`status --json`、`2fa enable --yes` 供脚本使用；v2 但本机绑定缺失/损坏时明确提示 `2fa rebind`；Uninstall 保留第二因素绑定与恢复包。
- 新增主密码强度策略：`init` / `passwd` 至少 8 位，拒绝常见弱密码与纯重复/周期字符；8-11 位警告；备份口令至少 12 位。
- 新增 Windows Hello Quick Unlock（仅 v2）：Hello 签名 → SHA-256 PRF → AES-GCM 包裹最终密钥；密封缓存持久化（Hello PRF 加密，宿主重启/扩展重载后仍可用）；扩展设置页开关；锁屏默认显示 Hello 主按钮，密码折叠在「使用主密码」后，失败/取消/缓存失效时自动退回主密码并在当前浏览器会话内记住失败状态；注册时连续两次签名哈希一致才启用；新增 `quick-unlock enable/disable` CLI（enable 用主密码解锁 + Hello 验证并写入密封缓存；状态看 `iv status`）。Windows Hello 能力改由 Rust 单文件助手实现（`tools/hello-signer/`，`windows` crate 直调 WinRT `KeyCredentialManager`，PowerShell 5.1 无法投影 `IAsyncOperation<IBuffer>`）；源码入库，`bin/ironvault-hello-signer.exe` 需本机 `npm run build:hello` 构建。
- 新增主密码复验（reauth）：默认每 7 天（0=关闭），按上次成功主密码解锁计时；到期后 Quick Unlock 拒绝、回主密码一次后恢复 Hello；扩展设置页增加周期输入，CLI 用 `iv config set quickUnlock.reauthDays N` 修改。
- 新增 `iv config list/set` 配置器：管理 `config/server.json` 与 Quick Unlock policy；显示有效值/来源/重启项；`server.json` 原子重写+`server.json.bak`；JSONC 注释会丢失；写后 ACL 收紧当前用户；变更写 CLI 日志；`vaultPath` 需确认/`--yes`。
- 扩展设置迁移：`autoFill` / `autoLockMinutes` / `defaultExpiryDays` 从 `chrome.storage.local` 迁到 `config/server.json`；扩展经 host `app-settings-get/set` 读写，首次打开 popup 自动迁移旧值并删除旧键；CLI 用 `iv config set` 管理。
- CLI 过期支持：`add` 默认套用 `defaultExpiryDays`（`--expires-days N` / `--no-expiry` 覆盖）、`edit` 设置/清除、`list` 增加过期列、`get` 显示过期状态；`audit` 继续检测已过期。
- 新增测试：`tests/test-vault-rekey.mjs`（8 项）、`tests/test-vault-2fa.mjs`（14 项，含真实 DPAPI 往返）、`tests/test-password-policy.mjs`（5 项）、`tests/test-quick-unlock.mjs`（14 项，含 reauth 与 CLI enable 拒绝 v1；fake Hello）、`tests/test-unlock-view.mjs`（11 项）、`tests/test-config-store.mjs`（12 项，含真实 ACL）、`tests/test-cli-expiry.mjs`（8 项）；真实 Hello 探针 `tests/probe-windows-hello.mjs` 与真实端到端 `tests/e2e-quick-unlock-real.mjs` 需手动运行（e2e 使用独立 Hello 凭据名，不影响生产 Quick Unlock 凭据）。
- 桌面键入（AutoType）重做：SendInput + `KEYEVENTF_UNICODE` 逐码元注入，不经 Shift/键盘布局/输入法；激活纪律与每键前台复查，焦点漂移即中止并提示内容可能不完整；目标以更高完整性级别运行时在**注入前直接拒绝**（消除 UIPI 假成功），需以相同权限运行；`--backend paste` 改为按住 Ctrl 的 Chord 发送 V；新增 `iv windows` 与 `iv type --target-hwnd N`（激活指定窗口并可预演标题匹配）。已知限制：焦点落在同窗口非编辑控件仍会报成功（与 KeePass 等同类工具一致）。
- 全局热键：新增 `iv hotkeys list/set/remove/prune/autostart`；仓库内置 AutoHotkey v1.1.37.02 便携运行时与 `assets/hotkey.ahk`；`iv add` 默认按标题分配 `Ctrl+Alt+<字母/数字>`（需 `windowTitle`），组合冲突拒绝、失效映射用 `prune` 清理；登录自启动接入 HKCU Run。
- 两层审计日志：CLI 与 Native Host 分文件（`logs/cli-*.log`、`logs/host-*.log`），记录 `vault.write` / `vault.op` / `host.*` 等事件且只记不可逆短哈希；**审计事件不受 `logLevel` 过滤**（验收修复：调高日志级别降噪时溯源证据不再丢失）。
- 安全与可靠性加固：原子写（临时文件 + fsync + rename）、`server.json` 排他锁与陈旧锁接管、配置值全链路校验与 fail-closed、Windows ACL 收紧、错误码端到端透传、日志同步落盘与脱敏、扩展侧 17 项加固（暴露面/并发/可访问性）。
- CLI 细节：`iv edit` 支持用 `-` 清除用户名/网址/备注（与键入序列/窗口标题/过期同口径）；空密码新增时明确提示已生成随机密码；`iv export` 导出 CSV 时明确提示仅五列、完整备份请用 `--json`。
- 部署：Update 迁移原库、卸载保留清单明确；`-RemoveBackup` 的后果（重装后自定义设置回落默认）写入文档。
- 测试与验收：套件扩至 63 个；真机 E2E 12 项；完成一轮 13 切片验收并修复 5 项缺陷（`iv edit` 的 `-` 清除、审计级别穿透、无账号浮层正证、E2E 休眠误判、浮层查询无重试），另登记 L-01（CSV 有损为有意设计）与测试健壮性修复。
- 版本号统一为 **0.5.0**。本版为**首次对外发布**，涵盖 2026-11-07 的内部 0.5.0–0.8.0 合并与 2026-11-08 ~ 2026-12-10 的全部改动；`package.json`、`extension/manifest.json`、`package-lock.json` 同步。
- 仓库维护（2026-12-10）：公开仓库改为单根提交，只分发源码与可复用的 AutoHotkey 运行时；内部验收/术语文档与本地开发配置不进入公开树；`bin/ironvault-hello-signer.exe` 不再入库，使用 Quick Unlock 前先运行 `npm run build:hello`（需 Rust + VS C++ 工具链）。

## 0.4.0 — 2026-11-07

- 版本号升至 **0.4.0**（`package.json`、`extension/manifest.json`、`package-lock.json` 同步）。
- 部署脚本更名：`deploy.ps1` → `install.ps1`，`undeploy.ps1` → `uninstall.ps1`。
- 新增 `bin\ironvault-setup.cmd` 交互菜单（Install / Update / Uninstall / Exit）；Install 集成保险库初始化与扩展页打开。命令行子命令 `install` / `update` / `uninstall` 与菜单一一对应（`install` 自动带 `-Init`）。
- Native Messaging 入口整理：`ironvault-host.cmd` → `native-host.cmd`，`host-launch.mjs` → `native-host.mjs`。
- `install.ps1` 新增 `-Init` / `-NoBrowser`；Chrome 156 忽略命令行 `chrome://` URL，改为唯一标题窗口 + 地址栏键入，失败时打印手动地址。
- 纳入 v0.3.0 之后的改动：品牌/标识统一与全量审查修复、一键部署/卸载脚本、铸铁四标签 UI。
- 真机验证：自动上锁（1 分钟阈值，空闲 65.6 秒后 17 秒锁定）；Jpom 改密捕获（成功 `pushState` 后约 0.7 秒发出 CAPTURE；旧密码场景出现 `?` 与「更新」）。

## 0.3.0 — 2026-09-29

- 新增审计三件套（弱口令 / 重复 / 过期）与 HIBP k-匿名泄露检查。
- 新增密码历史（最近 10 版）、CSV 明文导出与口令加密备份、AutoType 序列与窗口标题校验。

## 0.2.x — 2026-09-11 ~ 2026-09-14

- 浏览器扩展自动填充、登录捕获（成功确认制）与多账号浮层。
- TOTP 两步验证、条目过期提醒、自动上锁、状态徽标与桌面通知。
- 扩展孤儿 content script 自愈；剪贴板安全写入与自动清空。

## 0.1.x — 初始版本

- CLI 密码库（init / add / get / list / edit / del / copy / gen）与 AES-256-GCM 加密存储。
- Chrome Native Messaging 主机与基础浏览器填充链路。

# 更新日志

## 0.6.1 — 2026-12-15

- **通知点击（行为变更）**：捕获通知「点击即保存」——已解锁直接写库，锁定态先用 Windows Hello 直通、不可用/失败才开窗并在解锁后自动保存；成功后该条通知改写为「已保存 / 已更新 / 密码未变化」。填充失败通知：已解锁时聚焦来源页、校验作用域后后台重试，成功不开窗；仍失败才开窗并在安全概况顶部显示失败横幅 + 重试按钮。解锁通知在已解锁时不再开窗，改为聚焦来源标签页并闪徽标。旧版本遗留的通知（`pv-*`）与指向已关闭标签/已处理待保存的通知，一律只改写为「该通知已失效」，不再弹窗。通知不带内联按钮，删除无按钮的 `onButtonClicked` 监听。
- **命名（无行为变化）**：全仓 `pv` 前缀统一为 `iv`——通知 ID（`pv-unlock-` → `iv-unlock-` 等）、浮层 DOM/CSS 类名、`ivPanelIntent` 等 storage key、`iv-clean-captures` 等 alarm、fixture 文件与测试临时目录前缀、文档与 README 索引。备份格式标识 `pv-export` 与魔数 `PV-EXPORT-1`、解锁校验魔数 `PV1-OK` 保持不变；`0.6.0` 及更早的 CHANGELOG 条目保留旧名以如实记录当时行为。
- **测试**：`test-extension-hardening` ⑱ 改为按新路由守卫（捕获即保存 / 填充失败重试 / 解锁聚焦+徽标 / 无 `onButtonClicked`），套件数仍为 65。
- 版本号统一为 **0.6.1**；`package.json`、`extension/manifest.json`、`package-lock.json` 同步。

## 0.6.0 — 2026-12-14

- **侧边栏**：点击工具栏图标由浏览器原生打开右侧面板（`setPanelBehavior`）；锁定时面板内直接解锁，解锁后同一面板显示密码库；面板按意图停在「安全概况」或「待保存」；填充完成与自动上锁时关闭面板；宽度随面板自适应。
- **解锁窗口与通知**：无手势路径与无 `sidePanel` 浏览器降级为独立解锁窗口（携带意图与目标窗口、已有窗口聚焦不新开，「打开侧边栏」按钮由页面侧调用以保手势）；通知点击按类型分流——`pv-unlock` 直弹 Windows Hello 且不开面板，`pv-capture`／`pv-fill` 打开解锁窗口；宿主冷启动时锁定态查询带一次重试，避免误判为不可用。
- **自动登录（`autoSubmit`）**：默认关闭；开启后按「登录按钮 → Enter → 仅 POST 表单 `requestSubmit`」顺序提交，GET／未声明方法的表单拦原生提交、凭据不进 URL；仅用户名与密码都填入且值未被页面改写时提交一次，提交后停止补种。
- **隐藏镜像密码框**：兼容「可见 text 密码框 + 隐藏 password 镜像」的登录页（含镜像为 `display:none` 的真实站点），密码同步写入镜像，站点校验可直接读取。
- **端口作用域**：域名匹配改为 `host` 或 `host:port`——默认端口（80／443）省略，条目写了非默认端口就只匹配同端口；同主机多套系统不再互相串号（锁定态仅作「有无」提示，口径可略宽）。
- **安全**：浮层点选只认 `isTrusted` 的真实点击（页面脚本伪造点击不再触发填充）；凭据仍只定向投递到作用域匹配的 frame；`test-no-secrets-in-repo` 持续守卫受控文件不含内网地址与真实口令。
- **测试**：套件 64 → 65（新增端口作用域）；Quick Unlock 路径隔离补齐并加 fail-closed 守卫，全量跑不再改写真实策略与缓存；浏览器级 E2E 扩到 18 项（AC-09／AC-23／AC-31／AC-39 与镜像 `display:none` 形态）。
- **已知限制**：共享调试 Chrome（自定义 `--user-data-dir`）下系统通知点击不会投递到扩展，通知类验收请在普通 Chrome 中执行；需要验证码或二次校验的站点提交后仍可能停在登录页。
- 版本号统一为 **0.6.0**；`package.json`、`extension/manifest.json`、`package-lock.json` 同步。

## 0.5.2 — 2026-12-11

- 锁定态自动快速解锁：前台登录页在开启自动填充与快速解锁时自动拉起 Windows Hello；单账号解锁后直接填充，多账号解锁后自动弹账号浮层；已解锁刷新多号页面同样自动弹层。自动 Hello 按 `tabId+URL` 去重并全局单飞，失败/不可用时退回锁形徽标与通知。
- 快速解锁未启用时自动打开扩展输入主密码；同一页面每次加载/刷新都尝试。锁定通知点击可直接触发快速解锁，成功后按设置填充或弹层；失败/不可用/已解锁时退回打开扩展。
- 锁定态不再显示「请先解锁」网页浮层，解锁入口只保留通知与自动打开扩展。
- 密码库填充支持按需导航：当前页不是条目站点时，先导航到条目网址，加载后定向填充该条；同站/子域直接填；条目无有效网址明确提示；导航填充失败弹一次通知。
- 测试：套件扩至 64 个（自动解锁决策、多号浮层、锁定态不弹层、填充目标决策）；修复 CLI 测试隔离缺失导致真实快速解锁缓存被误删的问题。
- 版本号统一为 **0.5.2**；`package.json`、`extension/manifest.json`、`package-lock.json` 同步。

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

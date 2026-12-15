# IronVault

> 本地加密密码保险库：**CLI 管理** + **Chrome Native Messaging 主机** + **MV3 浏览器自动填充**。零运行时依赖、零网络端口、无 token；主密码经 scrypt 派生密钥后以 AES-256-GCM 加密存储，凭据始终只在本机。

<!-- Badge Row 1: Core Info -->
[![GitHub](https://img.shields.io/badge/GitHub-ironvault-181717?logo=github&logoColor=white)](https://github.com/boting8088/ironvault)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.6.1-orange)](https://github.com/boting8088/ironvault)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339D35?logo=node.js)](https://nodejs.org)

<!-- Badge Row 2: Runtime -->
[![Native Messaging](https://img.shields.io/badge/transport-Native%20Messaging%20stdio-orange)](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
[![Chrome](https://img.shields.io/badge/Chrome-MV3-4285F4?logo=google-chrome&logoColor=white)](https://www.google.com/chrome/)
[![Edge](https://img.shields.io/badge/Edge-MV3-0078D7?logo=microsoft-edge&logoColor=white)](https://www.microsoft.com/edge)

<!-- Badge Row 3: Platform -->
[![Windows](https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA4OCA4OCI+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgzOXYzOUgweiIvPjxwYXRoIGZpbGw9IiNmZmYiIGQ9Ik00OSAwaDM5djM5SDQ5eiIvPjxwYXRoIGZpbGw9IiNmZmYiIGQ9Ik0wIDQ5aDM5djM5SDB6Ii8+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTQ5IDQ5aDM5djM5SDQ5eiIvPjwvc3ZnPg==)](https://github.com/boting8088/ironvault)

> 架构、消息契约、威胁模型、已知坑点、安装细节与测试清单见 [GitHub Wiki](https://github.com/boting8088/ironvault/wiki)。更新历史见 [CHANGELOG.md](CHANGELOG.md)。

---

## 目录

- [快速开始](#快速开始)
- [特性](#特性)
- [CLI 速查](#cli-速查)
- [配置](#配置)
- [安全模型](#安全模型)
- [故障排查](#故障排查)
- [测试](#测试)
- [文档](#文档)
- [许可证](#许可证)

---

## 快速开始

> 目标：干净的 Windows 10/11 x64，从零到浏览器自动填充；全程不需要管理员权限。下文 `iv` 指 `bin\iv.cmd`。

1. 安装 **Node.js LTS**（推荐 26 LTS，22/24 亦可；最低 20），确认 `node --version`。
2. 部署：双击 `bin\ironvault-setup.cmd` → **Install**，或执行
   `powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1 -Init`。
   验证：结尾打印 `自检通过：Native Host 已注册` 与「预期扩展 ID」。
3. 在 `chrome://extensions`（Edge 为 `edge://extensions`）开启开发者模式 → 「加载已解压的扩展程序」→ 选择 `extension/` 目录；扩展 ID 应与上一步一致（不一致时用 `-ExtensionId <实际ID>` 重跑安装器）。
4. 若未初始化保险库，运行 `iv init` 设置主密码（至少 8 位，丢失无法恢复）；`iv status` 确认库存在。
5. 点击工具栏图标解锁，登录页自动填充；同站多账号时聚焦账号框弹出浮层选择。

> 安装参数、执行策略、升级/卸载、换机迁移与扩展加载细节见 [安装与部署](https://github.com/boting8088/ironvault/wiki/installation)。

---

## 特性

- **本地加密**：scrypt(N=32768, r=8, p=1) 派生 32 字节密钥 + WebCrypto AES-256-GCM；密码错误或文件损坏即认证失败；旧库按文件内 KDF 参数解锁。
- **零依赖 / 零端口**：无运行时 npm 依赖；Native Messaging stdio 帧协议（4 字节小端长度前缀 + UTF-8 JSON），连接即鉴权，无端口、无 token。AutoHotkey 运行时随仓库分发；Hello 助手只分发源码，本机 `npm run build:hello` 构建。
- **可选第二因素（v2）**：`2fa enable` 生成 32 字节秘密，经 DPAPI 绑定本机并输出离线恢复包；库升级为 `HKDF-SHA256(scrypt(主密码), 秘密)`，拷走 `vault.enc` 仅凭主密码无法离线破解；`2fa rebind` 换机恢复，`2fa disable` 降回 v1。
- **Windows Hello 快速解锁（v2）**：Hello 签名 → SHA-256 PRF → AES-GCM 包裹最终密钥，密文缓存到 `config/quick-unlock-cache.json`；每次解锁仍需 Hello 解封，明文密钥不落盘；支持主密码复验周期（默认 7 天）。开启自动填充后，锁定态前台登录页可自动拉起 Hello 并填充；多账号解锁后自动弹账号浮层。
- **浏览器自动填充**：按作用域严格匹配（点分层级，防 `notevil.com` 误匹配 `evil.com`；**端口参与匹配**——条目写了非默认端口就只匹配 `host:port`，只写主机名则只匹配默认端口 80/443，同主机多套系统不互串），凭据定向投递到含密码框的 frame；SPA 路由变化后自动补填，只补空字段；开启开关时仅唯一匹配才自动填。
- **密码库填充**：点填充时同站/子域直接填；当前页不是该站点时，自动导航到条目网址并在加载后填入该条；条目无有效网址会明确提示。
- **登录捕获（成功确认制）**：只在确认登录成功后提示保存；SPA 路由变化 / 登录视图消失 / 跳转到非登录页三类成功信号；失败场景静默丢弃；待保存凭据会话密钥加密（TTL 60 秒）。
- **AutoType 与全局热键**：`iv type` 用 SendInput + `KEYEVENTF_UNICODE` 逐码元注入，支持 `{USER}/{PASSWORD}/{TOTP}/{TAB}/{ENTER}` 序列与窗口标题校验；`iv hotkeys` 管理 AHK 映射与登录自启动。
- **TOTP / 密码历史 / 过期**：RFC 6238 动态码；改密自动留最近 10 版；条目可设过期天数，临期 14 天与已过期在 popup 红橙提醒。
- **密码健康审计**：`iv audit` 纯本地检查弱口令 / 重复 / 过期；`--breach` 追加 HIBP k-匿名泄露检查（只上传 SHA-1 前 5 位，显式 opt-in）。
- **导出与导入**：CSV 明文（需 `yes` 确认，仅五列）或 `--json` 口令加密备份；`import` 自动识别并整库恢复。
- **扩展体验**：解锁后四标签（密码库 / 待保存 / 安全概况 / 设置）、搜索常驻、多账号浮层、自动上锁、状态徽标、孤儿 content script 自愈。
- **日志脱敏**：只记 `maskId`（SHA-256 前 10 位）等不可逆标识，不落明文密码 / 域名 / URL；审计事件不受 `logLevel` 过滤。

---

## CLI 速查

| 命令 | 说明 |
| --- | --- |
| `iv init` / `iv passwd` | 创建保险库 / 更换主密码（整体重加密，扩展需重新解锁） |
| `iv 2fa enable [恢复包] [--yes]` | 启用第二因素：生成恢复包 + DPAPI 绑定，升级为 v2 |
| `iv 2fa rebind <恢复包> [--force]` / `2fa disable` | 换机重新绑定 / 关闭第二因素降回 v1 |
| `iv quick-unlock enable\|disable` | 启用（主密码 + Hello 验证）/ 撤销快速解锁 |
| `iv config list [--json]` / `config set <key> <value> [--yes]` | 查看有效配置与来源 / 修改配置（原子写 + 备份 + ACL） |
| `iv hotkeys [list\|set\|remove\|prune\|autostart]` | 管理全局热键映射与 HKCU Run 登录自启动 |
| `iv add [标题] [--expires-days N] [--no-expiry] [--window-title T] [--hotkey C] [--no-hotkey]` | 交互式新增；默认按标题分配热键（需 `windowTitle`） |
| `iv list` / `iv get <key> [--history]` / `iv del <key>` | 列表（含过期状态）/ 查看明文（含密码历史）/ 删除 |
| `iv copy <key>` | 复制密码（Windows 下 15 秒后自动清空，期间复制其他内容则跳过） |
| `iv edit <key>` | 编辑字段；回车保留，`-` 清除可选字段；改密自动留史 |
| `iv gen [长度] [--no-symbols]` | 生成随机密码（默认 20 位） |
| `iv type <key> [--dry-run] [--target-hwnd N] [--seq 序列] [--backend keys\|paste]` | 键入前台或指定窗口；`--dry-run` 预演 |
| `iv windows [过滤词] [--json]` | 列出可见顶层窗口（HWND/PID/进程/标题） |
| `iv audit [--breach] [--json]` | 密码健康审计；`--breach` 显式联网查泄露库 |
| `iv export <file> [--json] [--force]` / `iv import <文件>` | 导出 CSV 或加密备份 / 导入 CSV 或整库恢复 |
| `iv host install [--ext-id <ID>]` / `uninstall` / `iv status [--json]` / `iv help` | 注册/注销 NM 主机、状态汇总、帮助 |

> `key` 可用条目 id 或标题子串匹配；完整参数见 `iv help` 与 [Wiki · 安装与部署](https://github.com/boting8088/ironvault/wiki/installation)。

---

## 配置

优先级：**环境变量 > `config/server.json` > 硬编码默认值**；JSONC 支持 `//` 与 `/* */` 注释。

```bash
cp config/server.example.json config/server.json
```

| 变量 / 键 | 说明 | 默认 |
| --- | --- | --- |
| `IV_VAULT_PATH` / `vaultPath` | 保险库路径 | `data/vault.enc` |
| `IV_CLIPBOARD_CLEAR_MS` / `clipboardClearMs` | 剪贴板自动清空延时（仅 Windows 实际清空） | `15000` |
| `IV_AUTO_FILL` / `autoFill` | 扩展自动填充开关 | `false` |
| `IV_AUTO_LOCK_MINUTES` / `autoLockMinutes` | 自动上锁空闲分钟（0=禁用） | `5` |
| `IV_DEFAULT_EXPIRY_DAYS` / `defaultExpiryDays` | 新条目默认过期天数（0=不过期） | `0` |
| `IV_QUICK_UNLOCK_REAUTH_DAYS` / `quickUnlock.reauthDays` | 主密码复验周期（0=关闭） | `7` |
| `IV_LOG_LEVEL` / `logLevel`、`IV_LOG_MAX_FILES` / `logMaxFiles`、`IV_LOG_DIR` / `logDir` | 日志级别、保留文件数、目录 | `info` / `30` / `logs` |
| `IV_EXTENSION_ID` / `extensionId` | 扩展 ID（`host install --ext-id` 首次传入后自动持久化） | 空 |

> 扩展三项 env 由 Native Host 继承自 Chrome 启动环境，修改后需重启 Chrome；`quickUnlock.reauthDays` 立即生效。可写键统一用 `iv config set`；`iv config list` 显示来源与生效方式。配置链、日志与锁语义见 [Wiki · 模式与约定](https://github.com/boting8088/ironvault/wiki/patterns)。

---

## 安全模型

- **主密码不落盘**：解锁后只在内存持有派生密钥（`aesKey` / `rawKey`），绝不保存主密码明文。
- **第二因素与 Quick Unlock 分离**：v2 秘密只以 DPAPI Blob 存 `config/second-factor.json`，库内仅 `sf` 标记；Quick Unlock 缓存只含 Hello PRF 包裹的密文。恢复包是明文敏感文件，必须离线且与库备份分开保管。
- **锁定态可探测是已知权衡**：vault 顶层明文域名数组只含归一化域名（无用户名/URL），供锁定态 🔒 预检；拿到文件的离线攻击者可列出站点，但泄露面严格小于 Chrome Login Data。完整威胁模型与演进路线见 [威胁模型](https://github.com/boting8088/ironvault/wiki/threat-model)。
- **捕获与剪贴板防护**：待保存凭据用一次性会话密钥 AES-GCM 加密（浏览器关闭即清）；复制下沉到宿主经 Win32 写入，带「排除剪贴板历史 / 云同步」标记，15 秒哈希比对清空。
- **换密防回退**：`passwd` 重建 salt 并整体重加密；已解锁宿主保存前校验 `kdf.salt`，不一致拒绝写入。
- **已知暴露面**：DPAPI、AutoType、敏感剪贴板写入经 `powershell.exe` 子进程完成；秘密走 stdin/环境变量而非命令行，但在启用脚本块日志、转录或 EDR 审计的受管机器上仍可能被记录。

---

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `禁止运行脚本`（`UnauthorizedAccess`） | PowerShell 执行策略为 `Restricted`。命令前加 `-ExecutionPolicy Bypass`，或当前窗口 `Set-ExecutionPolicy -Scope Process Bypass`；域 GPO 限制需联系 IT。 |
| `iv status` 显示主机未注册 | 运行 `bin\install.ps1` 或 `bin\ironvault-setup.cmd` → Install/Update；确认 `config/com.ironvault.host.json` 的 `path` 指向 `bin\native-host.cmd`。 |
| 安装后浏览器没打开扩展页 | Chrome 156 起忽略命令行 `chrome://` URL；按脚本打印的地址手动打开 `chrome://extensions`，并确认未加 `-NoBrowser`。 |
| 改了扩展源码但行为没变 | 在 `chrome://extensions` 点「重新加载」；旧标签页的 content script 已失效，刷新页面。 |
| 登录后没有「更新」提示 | 确认登录成功；待保存 TTL 60 秒；库内密码与本次一致时按设计静默丢弃；旧 content script 失效需刷新并重载扩展。 |
| 自动填充不触发 / 剪贴板没清空 | 检查自动填充开关、域名严格匹配、页面是否有密码框；多账号需在浮层选择。清空仅 Windows、默认 15 秒、期间复制其他内容会跳过。 |

> 更多真机 E2E、CDP 取证与架构陷阱见 [Wiki · 已知坑点](https://github.com/boting8088/ironvault/wiki/gotchas)。

---

## 测试

日常回归 `npm test`（65 个套件）；真实 Hello 签名与真机浏览器断言需手动运行。覆盖范围、环境注意事项与断言规范见 [Wiki · 测试与验证](https://github.com/boting8088/ironvault/wiki/testing)。

<details>
<summary>全部测试命令</summary>

```bash
npm test                    # 运行全部 65 个套件（单元 + 扩展 + 捕获加密 + TOTP + 守卫 + 选择器 E2E）

# 加密与库
npm run test:core           # 加密核心
npm run test:crypto-params  # KDF 参数校验（防被篡改的 N 造成 scrypt DoS）
npm run test:url-scope      # 端口作用域（默认端口省略 / 非默认端口不互串）
npm run test:config-corrupt # 配置损坏时 fail-closed（不回退默认库）
npm run test:engine         # 核心引擎
npm run test:rev            # vault rev 乐观锁（并发写入 fail-closed、老库兼容）
npm run test:rekey          # 更换主密码（含宿主旧密钥守卫与 CLI 冒烟）
npm run test:2fa            # 第二因素（真实 DPAPI、恢复包 rebind、v1/v2 兼容）
npm run test:policy         # 主密码/备份口令强度策略
npm run test:audit          # 密码健康审计（弱口令 / 重复 / 过期）
npm run test:csv            # CSV 解析边界（引号内 \r 保真、空字段、裸引号、null 行）

# Quick Unlock、输入与审计
npm run test:quick          # Quick Unlock（fake Hello）
npm run test:quick-resilience # 失败不销毁策略、错误码分类
npm run test:auto-unlock    # 锁定态自动动作决策矩阵（纯函数）
npm run test:unlock-view    # 解锁视图决策
npm run test:masked-input   # 掩码输入的字符流解析（粘贴 / 退格 / Ctrl+C）
npm run test:echo           # 条目密码不回显
npm run test:audit-log      # 审计日志事件、rev 链与敏感字段脱敏
npm run test:cli-audit-redaction # 命令审计与配置变更日志脱敏
npm run test:clipboard      # 剪贴板自动清空判定（非文本内容不清）

# 写盘、配置与可靠性
npm run test:atomic         # 原子写（顺序 / 失败清理 / 唯一临时名 / mode）
npm run test:config-writes  # 守卫：配置写盘必须走原子写
npm run test:config-validation # 配置 schema 与边界校验
npm run test:fail-closed    # 非法配置 fail-closed
npm run test:durability     # 持久化与恢复守卫
npm run test:config-concurrency # 配置并发写不丢更新
npm run test:logger-fallback # 默认 logger 回退 stderr（不污染 NM 协议）
npm run test:logger-exit    # 进程退出前日志刷盘
npm run test:logger-audit   # 审计事件不受 logLevel 过滤（warn/error 下仍落盘）
npm run test:hardening      # 源码契约：type 超时、install.ps1 不混流
npm run test:config         # config list/set、JSONC、备份、ACL
npm run test:win-acl        # whoami 失败不缓存
npm run test:launcher-env   # 启动器 env/config 保险库路径决策
npm run test:cli-expiry     # CLI 过期支持
npm run test:edit-clear     # iv edit 可选字段 `-` 清除（用户名/网址/备注）
npm run test:cli-exit       # CLI 退出码契约
npm run test:fatal-visible  # 致命错误对用户可见
npm run test:export-guard   # export 防覆盖（已存在需 --force）+ 原子写
npm run test:export-boundary # export・CSV 仅五列提示；完整备份用 --json

# 自动键入
npm run test:type-target    # iv type --target-hwnd（解锁后重激活目标窗口）
npm run test:autotype-guards # AutoType 序列与窗口校验守卫
npm run test:autotype-activation # AutoType 热键激活
npm run test:autotype-sendinput # Windows SendInput 键入后端
npm run test:windows        # 顶层窗口枚举与过滤

# 扩展与传输
npm run test:hotkeys        # iv hotkeys（AHK 解析 / 运行中脚本 / 运行时契约）
npm run test:hotkey-map     # 热键映射读写 / 组合规范化 / 默认分配 / prune
npm run test:ahk-control    # AHK 重启范围 / 失败恢复 / HKCU Run 自启动
npm run test:hotkeys-cli    # iv hotkeys 子命令与 iv add/del 热键集成
npm run test:nm             # Native Messaging 主机
npm run test:nm-frame       # Native Messaging 帧长度与大小上限
npm run test:host           # host 注册表安装/卸载事务性
npm run test:rpc            # RPC 契约（断线重连 / 请求超时 / 关联 id）
npm run test:capture        # 捕获凭据会话加密
npm run test:extension      # 扩展逻辑
npm run test:extension-hardening # 扩展安全加固契约
npm run test:content        # 内容脚本点击捕获
npm run test:overlay-width  # 浮层宽度 CSS 变量契约
npm run test:popup-a11y     # popup 标签页 ARIA 契约（独立 tabpanel / 方向键 / 无死样式）
npm run test:totp-rpc       # TOTP 生成与 RPC 契约
npm run test:fixture-guard  # 测试夹具服务器端口守卫
npm run test:selector       # 选择器 E2E（e2e-extension-browser.mjs）
npm run test:e2e            # 主 E2E 驱动（e2e-browser.mjs，自启 Chrome）
IV_DEBUG_PORT=18722 npm run test:e2e   # 复用共享调试 Chrome（扩展已加载时推荐）

# 仓库与文档守卫
npm run test:no-secrets     # 受控文件里不得出现内网地址
npm run test:repo-guards    # 仓库发布卫生与工具函数守卫
npm run test:doc-command-index # README 命令索引与 package.json 一致性

# 手动 / 构建
npm run probe:hello         # 手动：弹 Windows Hello，验证签名确定性
npm run e2e:quick           # 手动：v2 保险库 + Hello 快速解锁真实端到端
npm run build:hello         # 构建 Rust Hello 助手（需 Rust + VS Build Tools C++ 负载）
```

</details>

---

## 文档

- 安装、升级、卸载与换机：[Wiki · 安装与部署](https://github.com/boting8088/ironvault/wiki/installation)
- 测试套件与真机注意事项：[Wiki · 测试与验证](https://github.com/boting8088/ironvault/wiki/testing)
- 架构、加解密、消息契约：[Wiki · architecture](https://github.com/boting8088/ironvault/wiki/architecture)
- 零依赖、配置链、日志脱敏、SPA 重试：[Wiki · patterns](https://github.com/boting8088/ironvault/wiki/patterns)
- 威胁模型与锁定态预检：[Wiki · threat-model](https://github.com/boting8088/ironvault/wiki/threat-model)
- 已知坑点（Windows 路径、MV3 SW、扩展唯一连接等）：[Wiki · gotchas](https://github.com/boting8088/ironvault/wiki/gotchas)
- 内置模块与随仓库运行时：[Wiki · dependencies](https://github.com/boting8088/ironvault/wiki/dependencies)
- 扩展自动填充与捕获链路：[Wiki · extension-autofill](https://github.com/boting8088/ironvault/wiki/extension-autofill)
- 更新历史：[CHANGELOG.md](CHANGELOG.md)
- 测试断言规范：[tests/README.md](tests/README.md)

---

## 许可证

本项目以 **MIT License** 发布，全文见 [LICENSE](LICENSE)。

仓库内捆绑了可选的第三方程序 **AutoHotkey v1.1.37.02**（`bin/autohotkey-v1/`，GPLv2，随附许可证与源码归档）：它以独立进程运行并加载 `assets/hotkey.ahk`，不与本项目代码链接；分发包含它的副本时需一并保留其许可证与源码。完整说明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

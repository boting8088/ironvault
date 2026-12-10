# IronVault

> 本地加密密码保险库：**CLI 管理** + **Chrome Native Messaging 主机** + **MV3 浏览器自动填充**。零运行时依赖、零网络端口、无 token；主密码经 scrypt 派生密钥后以 AES-256-GCM 加密存储，凭据始终只在本机。

<!-- Badge Row 1: Core Info -->
[![GitHub](https://img.shields.io/badge/GitHub-ironvault-181717?logo=github&logoColor=white)](https://github.com/boting8088/ironvault)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.5.0-orange)](https://github.com/boting8088/ironvault)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339D35?logo=node.js)](https://nodejs.org)

<!-- Badge Row 2: Runtime -->
[![Native Messaging](https://img.shields.io/badge/transport-Native%20Messaging%20stdio-orange)](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
[![Chrome](https://img.shields.io/badge/Chrome-MV3-4285F4?logo=google-chrome&logoColor=white)](https://www.google.com/chrome/)
[![Edge](https://img.shields.io/badge/Edge-MV3-0078D7?logo=microsoft-edge&logoColor=white)](https://www.microsoft.com/edge)

<!-- Badge Row 3: Platform -->
[![Windows](https://img.shields.io/badge/Windows-10%2F11-0078D6?logo=data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA4OCA4OCI+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTAgMGgzOXYzOUgweiIvPjxwYXRoIGZpbGw9IiNmZmYiIGQ9Ik00OSAwaDM5djM5SDQ5eiIvPjxwYXRoIGZpbGw9IiNmZmYiIGQ9Ik0wIDQ5aDM5djM5SDB6Ii8+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTQ5IDQ5aDM5djM5SDQ5eiIvPjwvc3ZnPg==)](https://github.com/boting8088/ironvault)

> 详细架构、加解密模型、消息契约、威胁模型与踩坑记录见 [GitHub Wiki](https://github.com/boting8088/ironvault/wiki)。

---

## 目录

- [快速开始](#快速开始)
- [特性](#特性)
- [架构概览](#架构概览)
- [目录结构](#目录结构)
- [环境要求](#环境要求)
- [安装与部署](#安装与部署)
  - [交互式安装](#交互式安装)
  - [命令行安装](#命令行安装)
  - [执行策略说明](#执行策略说明)
  - [升级](#升级)
  - [卸载](#卸载)
- [使用](#使用)
  - [1. 初始化保险库](#1-初始化保险库)
  - [2. CLI 命令](#2-cli-命令)
  - [3. 浏览器扩展](#3-浏览器扩展)
  - [4. 保险库文件与跨设备迁移](#4-保险库文件与跨设备迁移)
- [配置](#配置)
- [安全模型要点](#安全模型要点)
- [故障排查](#故障排查)
- [测试](#测试)
- [更新日志](#更新日志)
- [文档](#文档)
- [许可证](#许可证)

---

## 快速开始

> 目标：干净的 Windows 10/11 x64，从零到浏览器自动填充；全程不需要管理员权限。

> 下文命令中的 `iv` 指项目内的 `bin\iv.cmd`；把 `bin` 加入 PATH（或执行 `npm link`）后可直接使用 `iv`，否则运行 `bin\iv.cmd ...`。

1. 安装 **Node.js LTS**（推荐 26 LTS，22/24 亦可；最低 20），确认：`node --version`。
2. 运行安装器：双击 `bin\ironvault-setup.cmd` → **Install**，或执行 `powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1 -Init`。
   验证：结尾打印 `自检通过：Native Host 已注册` 和 `预期扩展 ID：...`。
3. 在 `chrome://extensions`（Edge 为 `edge://extensions`）打开开发者模式 → 「加载已解压的扩展程序」→ 选择 `extension/` 目录。
   验证：扩展卡片上的 ID 与第 2 步打印的「预期扩展 ID」一致；不一致时用 `-ExtensionId <实际ID>` 重跑安装器。
4. 若第 2 步未初始化保险库，运行 `iv init` 设置主密码。
   验证：`iv status` 的「保险库」段「存在」为 `true`。
5. 点击工具栏 IronVault 图标解锁；登录页将按域名自动填充，同一网站多账号时聚焦账号框可弹出浮层选择。

---

## 特性

- **零 npm 依赖**：仅使用 Node.js 内置模块（`node:crypto`、`node:fs` 等），运行时无第三方 npm 包；`package.json` 无 `dependencies`，仅有 `devDependencies`（`@commitlint/*`、`husky`，仅用于 git 提交校验，不参与运行）。外部二进制中仅 AutoHotkey v1.1.37.02 便携运行时 `bin/autohotkey-v1/AutoHotkeyU64.exe` 随仓库入库（GPLv2，许可证与对应源码同目录，服务于可选全局热键）；Windows Hello 助手是构建产物，公开仓库只分发源码 `tools/hello-signer/`，需要 Quick Unlock 时本机执行 `npm run build:hello`。
- **本地加密**：scrypt(N=32768, r=8, p=1) 派生 32 字节密钥 + WebCrypto AES-256-GCM；密码错误或文件损坏即 GCM 认证失败（旧库按文件内记录的 KDF 参数解锁，不受全局上调影响）。
- **可选第二因素（v2）**：`iv 2fa enable` 生成 32 字节第二秘密，用 Windows DPAPI（CurrentUser + 应用 entropy）绑定本机，并输出离线恢复包；保险库升级为 `HKDF-SHA256(scrypt(主密码), 秘密)`，拷走 `vault.enc` 后仅凭主密码无法离线破解。换机/重装用 `2fa rebind` 恢复绑定；`2fa disable` 降回 v1。
- **主密码强度策略**：`init` / `passwd` 要求主密码至少 8 位，拒绝常见弱密码与纯重复/周期字符；8-11 位会打印警告。`export --json` 的备份口令至少 12 位（备份没有第二因素，强度独立要求）。旧库解锁不受影响，只在下次创建/改密/导出时生效。
- **Windows Hello 快速解锁（v2）**：扩展设置页启用后，首次完整解锁会创建 Hello 凭据，并把 Hello PRF 加密后的最终密钥密封缓存到 `config/quick-unlock-cache.json`；自动上锁后用 Hello 解锁，每次都要签名验证；锁屏默认显示 Hello 主按钮，Hello 不可用、失败或取消时自动退回主密码，失败状态在当前浏览器会话内记住。密封缓存跨宿主进程/扩展重载/Chrome 重启存活，但每次解锁仍必须 Hello 解封；明文最终密钥不落盘。支持主密码复验周期（默认 7 天，0=关闭；按上次成功主密码解锁计时，到期回主密码一次后恢复 Hello），可在扩展设置页或 `iv config set quickUnlock.reauthDays N` 修改。注册时连续两次签名哈希不一致会拒绝启用。CLI 提供 `quick-unlock enable/disable`（enable 需主密码 + Hello 验证）；只读命令（`list`/`get`/`copy`/`type`/`export`，以及不带 `--breach` 的 `audit`）会优先用 Quick Unlock，失败或到期时回退主密码；设置 `IV_NO_QUICK_UNLOCK=1` 可强制走主密码（脚本用）；写命令（`add`/`edit`/`del`/`import`/`audit --breach`）、`passwd` 与 2FA 管理仍要求主密码。Hello 能力由 Rust 单文件助手 `bin/ironvault-hello-signer.exe` 提供（源码见 `tools/hello-signer/`，用 `windows` crate 直调 WinRT `KeyCredentialManager`——PowerShell 5.1 无法投影 `IAsyncOperation<IBuffer>`，这是唯一的可行路径；公开仓库只含源码，需本机 `npm run build:hello` 构建）。
- **传输无关引擎**：核心逻辑（`src/engine.js`）不绑定任何传输层，CLI、Native Messaging 主机、测试均复用同一引擎。
- **零端口 / 无 token**：通过 Chrome Native Messaging 的 stdio 帧协议（4 字节小端长度前缀 + UTF-8 JSON）通信，连接即鉴权。
- **浏览器自动填充**：MV3 扩展监听登录页，按域名匹配并填充；凭据经 DISCOVER/FILL_FRAME 协议**定向投递到含密码框的 frame**（回报时二次校验来源，域名层级不匹配拒填）；SPA 路由变化后自动补填并做填充补种（只补空字段，不覆盖用户输入）；开启自动填充开关时仅**唯一匹配**才自动填。
- **桌面软件键入（AutoType）**：`type` 命令把凭据键入当前前台窗口（Windows 默认 SendInput + KEYEVENTF_UNICODE 逐码元注入，不经 Shift/键盘布局/输入法；密码经子进程环境变量传给 PowerShell，不进命令行）；条目可配 `autotype` 序列模板（`{USER} {PASSWORD} {TOTP} {TAB} {ENTER}`）一键键入完整登录表单，配 `windowTitle` 后键入前校验前台窗口标题包含该子串，不匹配拒绝键入（防焦点漂移误打进别的窗口），键入过程中每字符复查前台与标题、漂移即中止并提示内容可能不完整；焦点不在目标窗口内、或目标以更高完整性级别运行（UIPI 会静默丢弃注入，键入前比对令牌完整性级别后直接拒绝）时同样拒绝，后者需以相同权限运行 `iv`；`--backend paste` 是普通权限目标上 SendInput 失败时的显式回退（剪贴板整段粘贴，短暂占用剪贴板，随后按哈希比对自动清空；高权限目标上 Ctrl+V 同样被 UIPI 拦截，故不作为其回退）；`--dry-run` 可预演。已知限制：键盘注入无法判断焦点是否落在可编辑控件，若焦点在同窗口的非编辑控件上仍会报成功（与 KeePass 等同类工具一致）。`windowTitle` 请配**稳定子串**（如 `Notepad`），**别配整串标题**——文档改动后标题会加 `*`，导致键入中途失配中止；用 `iv windows` 查当前窗口标题，`iv type --dry-run --target-hwnd N` 可预演目标窗口标题与匹配情况。热键脚本见 `assets/hotkey.ahk`；仓库自带便携运行时，`bin\autohotkey.cmd` 加载该脚本，安装默认启用登录自启动。`iv add` 默认生成热键映射，`iv hotkeys list/set/remove/prune/autostart` 管理映射与自启动。
- **登录捕获（成功确认制）**：捕获网页新登录，且只在**确认登录成功后**才提示保存（SPA 路由变化 / 登录视图消失 / 跳转到非登录页三类成功信号；输错密码、失败后刷新等失败场景静默丢弃）；待保存凭据以一次性会话密钥加密暂存（TTL 60 秒），用户确认后才写库；同账号密码已更改时引导「更新」而非重复新增。
- **扩展界面（铸铁方案）**：解锁后进入「密码库 / 待保存 / 安全概况 / 设置」四标签，默认停在安全概况；搜索框常驻标签栏下方，任意标签输入即跳回密码库并筛选；密码库条目显示标题、网址与用户名；网页账号浮层只显示账号名，不显示条目标题。
- **TOTP 两步验证**：条目可存 TOTP 密钥，按 RFC 6238（HMAC-SHA1，30 秒步长）生成动态码；popup 复制按钮优先复制当前验证码，自动填充时可填入 `autocomplete=one-time-code` 输入框。
- **条目过期管理**：可为条目设置过期天数（含全局默认值），popup 对临期（14 天内）/已过期条目做红橙提醒。
- **密码健康审计（audit）**：`iv audit` 一键体检——弱口令（长度 / 字符种类 / 包含用户名 / 常见弱密码词典）、重复密码、过期条目；popup 的「安全概况」页显示一句摘要与**已泄露 / 已过期 / 即将过期**三档风险数字（弱口令与重复组合仍由 CLI `audit` 查看）。`--breach` 追加泄露库检查（HIBP k-匿名：只上传密码 SHA-1 的前 5 位，密码本体与完整哈希不出本机；显式 opt-in，是本项目唯一的联网动作），命中标记持久化并在条目上红字告警。
- **密码历史**：改密自动留史（CLI 编辑与网页捕获更新两条路径），`get <key> --history` 查看旧密码，保留最近 10 版供回滚。
- **导出（export）**：`iv export <file>` 导出 CSV（明文，需输入 `yes` 高摩擦确认，UTF-8 BOM 兼容 Excel）；`--json` 产出独立口令加密的备份文件，`import` 自动识别并整库恢复。**CSV 仅含 `title/username/password/url/note` 五列，不含 TOTP、过期时间、密码历史、自动键入序列与窗口标题，且导入时条目 ID 会重新生成**；需要完整备份（含上述全部字段、可整库还原）请用 `--json`。
- **自动上锁**：空闲或锁屏超过阈值（默认 5 分钟，可配 0-240，0 为禁用）自动锁定保险库；按系统空闲时间（`chrome.idle`）判定，后台标签页不会误锁。
- **多账号选择**：同域名存多个账号时，聚焦账号框弹出浮层下拉；浮层只显示账号名，点选即填。
- **状态徽标与通知**：解锁后显示匹配数；锁定但有匹配时橙色锁徽标 + 桌面通知（同站 60 秒去重）；填充成功短暂显示 ✓。系统通知是否可见受操作系统通知开关/勿扰模式影响，扩展图标角标不受影响。
- **孤儿自愈**：扩展重载后自动探测失效的 content script 并重新装载，无需手动刷新页面。
- **日志脱敏**：日志只记录 `maskId`（SHA-256 前 10 位）等不可逆标识，绝不落盘明文密码 / 域名 / URL。

---

## 架构概览

```
用户 / 浏览器扩展
   │
   ├── CLI (src/cli.js) ─────────► engine.js ──► crypto.js / vault.js ──► data/vault.enc
   │
   └── MV3 扩展 (extension/)
         └── background.js (service worker)
               └── rpc.js (Native Messaging)
                     └── native-host.cmd → native-host.mjs → src/native-host.js
                           └── engine.js
```

- **CLI**：直接调用 `engine` 完成 `init / passwd / 2fa / add / get / list / edit / del / copy / gen / type / import / export / audit`（另有 `host` 管理 NM 注册、`status` 查看保险库状态）。
- **Native Messaging 主机**（`src/native-host.js`）：由 Chrome/Edge 通过 `bin/native-host.cmd` 拉起，按请求类型调用同一 `engine`，并用串行队列保证解锁 / 锁定 / 写入的原子性。
- **扩展**（`extension/`）：`background.js` 是**唯一**持有 Native Messaging 连接的组件（MV3 正确模式），`popup.js` 与 `content.js` 均经 `background` 委托，避免多 host 进程导致状态分裂。

---

## 目录结构

```
ironvault/
├── src/                 # 核心逻辑（运行时零第三方依赖）
│   ├── cli.js           # 命令行入口
│   ├── engine.js        # 传输无关核心引擎（解锁/锁定/list/match/add）
│   ├── crypto.js        # scrypt/HKDF 派生 + AES-256-GCM
│   ├── dpapi.js         # Windows DPAPI（CurrentUser + 应用 entropy，经 PowerShell）
│   ├── second-factor.js # v2 第二秘密、恢复包与本机绑定
│   ├── windows-hello.js # Windows Hello KeyCredentialManager 签名（经 Rust 助手）
│   ├── quick-unlock.js  # Quick Unlock 密封缓存（Hello PRF，落盘）
│   ├── password-policy.js # 主密码/备份口令强度策略
│   ├── vault.js         # 保险库读写与条目 CRUD（v1/v2）
│   ├── atomic-write.js  # 临时文件 + fsync + rename 原子写
│   ├── native-host.js   # Chrome Native Messaging 主机（stdio 帧协议）
│   ├── nm-frame.js      # Native Messaging 4 字节长度帧协议
│   ├── host.js          # NM 主机注册（写 manifest + 注册表 HKCU）
│   ├── win-acl.js       # Windows 文件 ACL 收紧（whoami/icacls）
│   ├── config.js        # 配置链：env > config/server.json > 默认值
│   ├── config-store.js  # config list/set 存储层（schema/原子写/ACL/锁）
│   ├── jsonc.js         # JSONC 注释剥离（字符串与转义保持不变）
│   ├── url.js           # 域名归一化与提取
│   ├── util.js          # 交互输入、剪贴板、密码生成、前台窗口键入
│   ├── launcher-env.js  # 启动器 env/config 保险库路径决策
│   ├── hotkeys.js       # AutoHotkey 热键解析与运行中脚本查询
│   ├── hotkey-map.js    # config/hotkeys.txt 映射读写 / 组合规范化 / 默认分配
│   ├── ahk-control.js   # AHK 实例重启与 HKCU Run 自启动
│   ├── totp.js          # TOTP 生成（RFC 6238，engine 与 CLI 共用）
│   ├── audit.js         # 密码健康审计口径（弱口令/重复/过期，engine 与 CLI 共用）
│   ├── audit-log.js     # engine/vault 共享审计钩子（失败不影响主流程）
│   ├── breach.js        # HIBP k-匿名泄露检查（仅 CLI audit --breach 触网）
│   ├── autotype.js      # AutoType 序列模板构建（纯函数）
│   ├── csv.js           # CSV 读写（import/export 共用；保证 CSV 文本层往返恒等，条目字段不全会丢）
│   └── logger.js        # 按日滚动、脱敏日志
├── extension/           # MV3 浏览器扩展
│   ├── manifest.json
│   ├── background.js    # service worker（唯一 NM 连接持有者）
│   ├── popup.js / popup.html  # 四标签界面（380px，默认安全概况）
│   ├── content.js       # 表单检测与填充、登录捕获
│   ├── overlay.css      # 多账号浮层样式（扩展注入，不受页面 CSP 限制）
│   └── rpc.js           # Native Messaging RPC 封装（断线自动重连 + 请求超时）
├── bin/                 # 部署与 Native Messaging 入口
│   ├── ironvault-setup.cmd  # 交互菜单（Install / Update / Uninstall / Exit）
│   ├── iv.cmd               # CLI 主命令入口（iv）
│   ├── install.ps1          # 部署、配置与 Native Host 注册
│   ├── uninstall.ps1        # 注销 Native Host、清理配置
│   ├── native-host.cmd      # Native Messaging 启动器（注册到 Chrome/Edge）
│   ├── native-host.mjs      # Native Host 入口，由 native-host.cmd 调用
│   ├── autohotkey.cmd       # 启动仓库内 AHK 运行时加载 assets/hotkey.ahk
│   ├── autohotkey-v1/       # AutoHotkey v1.1.37.02 便携运行时（GPLv2，含源码）
│   │   ├── AutoHotkeyU64.exe
│   │   ├── license.txt
│   │   ├── SOURCE.md
│   │   └── AutoHotkey_1.1.37.02_Source.zip
├── tools/               # 构建工具链（源码入库；cargo 中间产物与 exe 不入库）
│   └── hello-signer/    # Rust 单文件 Hello 签名助手（windows crate 直调 WinRT）
│       ├── Cargo.toml / src/main.rs
│       ├── build.cmd    # 在 MSVC 环境下 cargo build --release 并复制到 bin/
│       └── .cargo/config.toml  # 静态 CRT（目标机无需装 VC++ 运行库）
├── assets/              # 辅助脚本示例（AutoHotkey 全局热键键入）
├── config/              # 配置模板（*.example.json 入库，*.json 不入库）
├── data/                # 加密保险库 vault.enc（不入库）
├── tests/               # 单元 / E2E 测试
└── package.json
```

---

## 环境要求

- **Node.js >= 20**（ESM 模块，`package.json` 已声明 `"type": "module"`）。
- **Chrome / Edge**（支持 Native Messaging 与 Manifest V3）。
- **Windows 10 / 11**：Native Messaging 主机通过注册表 `HKCU` 注册，无需管理员权限；剪贴板排除标记与前台窗口键入按 Windows 实现。CLI 的加密与库管理为纯 Node 逻辑，其他平台可部分使用，但完整功能以 Windows 为准。
- **（可选）Rust 工具链 + VS Build Tools C++ 负载**：仅在使用 Windows Hello Quick Unlock 时需要，先运行 `npm run build:hello` 生成 `bin/ironvault-hello-signer.exe`。公开仓库只分发源码、不附带该二进制；未构建时 Quick Unlock 不可用，其余功能不受影响。
- **（可选）AutoHotkey 全局热键**：无需单独安装 AutoHotkey；仓库自带 `bin\autohotkey-v1\AutoHotkeyU64.exe`，运行 `bin\autohotkey.cmd` 即加载 `assets/hotkey.ahk`。安装/更新默认启用 HKCU Run 登录自启动，可用 `iv hotkeys autostart disable` 关闭；AHK 运行时缺失时只影响全局热键，其余功能不受影响。

---

## 安装与部署

### 交互式安装

双击 `bin\ironvault-setup.cmd`（或在终端运行）进入菜单：

```
  1. Install    (setup + init + enable 2FA + open extensions page)
  2. Update     (setup + enable 2FA, keep vault, open extensions page)
  3. Uninstall
  4. Exit
```

- **Install**：写配置 + 注册 Native Host + 自检；若 `data/vault.enc` 不存在，进入 `node src\cli.js init` 设置主密码；随后若库仍是 v1，自动运行 `2fa enable` 升级为 v2（会再次要求输入主密码），恢复包固定写入 `<当前用户文档>\IronVault\ironvault-recovery-kit.txt`；完成后尝试打开 Chrome/Edge 扩展页。
- **Update**：重新部署；菜单可输入原保险库路径，默认复制到新项目 `data\vault.enc`，并连带迁移 `second-factor.json`、Quick Unlock 策略/缓存与旧 `server.json` 的非路径设置（目标已存在时逐项询问）；迁移完成后旧项目目录可删除。直接回车则保留当前配置。自动迁移旧 config 仅适用于标准布局 `<旧根>\data\vault.enc`，自定义路径需手动处理。若库仍是 v1，同样自动启用第二因素；已启用 v2 则跳过；完成后打开扩展页。
- **Uninstall**：注销 Native Host、备份并删除 `config/server.json`（保险库永不删除；`config/second-factor.json`、Quick Unlock 策略/密封缓存与恢复包也保留，重装后仍可解锁或 rebind）。
- 每个动作执行前都会先问 Y/N；执行完暂停显示结果再回菜单。

> 自动启用第二因素失败（含恢复包已存在、本机 DPAPI 绑定失败）会使安装/更新返回非零并中止；CLI 会回滚，保险库保持 v1。恢复包已存在时不会覆盖，请先移走旧包再重试。

菜单自动带 `-ExecutionPolicy Bypass`，也可用命令行子命令（不进入菜单、不暂停，退出码原样传播）。子命令与菜单一一对应：

```powershell
bin\ironvault-setup.cmd install -DryRun     # 等价菜单 Install（自动带 -Init，库不存在时初始化）
bin\ironvault-setup.cmd install
bin\ironvault-setup.cmd update -DryRun      # 等价菜单 Update（保留库，v1 时自动启用 2FA）
bin\ironvault-setup.cmd update
bin\ironvault-setup.cmd uninstall -DryRun   # 等价菜单 Uninstall
bin\ironvault-setup.cmd uninstall
```

### 命令行安装

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1 -DryRun   # 预演：只打印将执行的操作
powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1 -Init      # 部署 + 库不存在时初始化
powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1            # 仅部署
# 可选参数：-VaultPath <path>  -ExtensionId <id>  -RunTests  -NoBrowser
```

`install.ps1` 会备份并更新 `config/server.json`、按 `extension/` 目录自动计算扩展 ID、注册 Chrome/Edge 的 Native Messaging 主机，并运行 `status` 自检。它**不会**创建保险库（除非显式加 `-Init`，主密码仍由你亲自输入），也不会执行任何 git 操作。Install/Update 检测到 v1 库时会自动启用第二因素；恢复包固定写入 `<当前用户文档>\IronVault\ironvault-recovery-kit.txt`，已存在则中止且不覆盖。

部署成功后会**自动打开 Chrome/Edge 的扩展页**；自动化或无桌面环境可加 `-NoBrowser` 关闭该行为。首次部署可加 `-Init`：保险库不存在时，在打开扩展页之前进入 `iv init`。

> **Chrome 156 及以上的行为变化**：Chrome 会忽略命令行传入的 `chrome://` URL，脚本改为打开一个带唯一标题的临时窗口并在地址栏键入目标地址；若系统禁止模拟按键/自动聚焦失败，会打印需要手动打开的地址。Edge 的 `edge://` URL 同样会被忽略。

### 执行策略说明

Windows 客户端默认的 PowerShell 执行策略是 `Restricted`，漏掉 `-ExecutionPolicy Bypass` 会报「在此系统上禁止运行脚本」（`UnauthorizedAccess`）。`-ExecutionPolicy Bypass` 只对本次 `powershell` 进程生效，不修改系统策略，也不需要管理员权限。

- 不想每次写长命令：先执行 `Set-ExecutionPolicy -Scope Process Bypass`，再运行 `.\bin\install.ps1`；窗口关闭即失效。
- 从 GitHub 下载 zip（Code → Download ZIP）解压后，文件可能带「来自 Internet」标记；若改用 `RemoteSigned` 策略，需要先执行 `Get-ChildItem . -Recurse -File | Unblock-File`。
- 域环境若由组策略（GPO）强制限制，命令行 Bypass 会被覆盖，需联系 IT 放开，或手工执行等价步骤：修改 `config/server.json`（`vaultPath`、`extensionId`），再运行 `iv host install --ext-id <扩展ID>` 与 `iv status`。
- 卸载脚本同样受执行策略限制，需带 `-ExecutionPolicy Bypass`。

### 升级

1. 用新版本覆盖项目目录（保留 `data/vault.enc` 与 `config/server.json`）。
2. 运行 `bin\ironvault-setup.cmd` → **Update**，或 `powershell -NoProfile -ExecutionPolicy Bypass -File bin\install.ps1`。
3. 在 `chrome://extensions` 点击 IronVault 的「重新加载」，使新的 `content.js` / `background.js` / `overlay.css` 生效。
4. 若扩展页未自动打开，手动访问 `chrome://extensions` 或 `edge://extensions`。

### 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File bin\uninstall.ps1 -DryRun   # 预演
powershell -NoProfile -ExecutionPolicy Bypass -File bin\uninstall.ps1            # 注销 Native Host，备份并删除 server.json
# 可选参数：-KeepConfig 保留配置  -RemoveBackup 连备份一起清理
```

卸载脚本会注销 Chrome/Edge 的 Native Messaging 主机、备份 `config/server.json` 为 `server.json.bak` 后删除配置；**保险库 `data/vault.enc` 永远不会被删除**。`config/second-factor.json`、Quick Unlock 策略/密封缓存与恢复包也会保留并在结束时列出，供重装后解锁或 rebind；如确认不需要，需自行删除。浏览器扩展无法脚本化移除，请在 `chrome://extensions` 手动移除。

---

## 使用

### 1. 初始化保险库

```bash
iv init
# 按提示设置主密码（至少 8 位，务必牢记，丢失无法恢复）
```

### 2. CLI 命令

| 命令 | 说明 |
| --- | --- |
| `iv init` | 创建加密保险库（首次使用） |
| `iv passwd` | 更换主密码（整体重加密，扩展需锁定后重新解锁） |
| `iv 2fa enable [恢复包] [--yes]` | 启用第二因素：生成恢复包 + 本机 DPAPI 绑定，保险库升级为 v2（`--yes` 跳过 SAVED 确认） |
| `iv 2fa rebind <恢复包> [--force]` | 换机/重装后重新绑定本机 |
| `iv 2fa disable` | 关闭第二因素并降回 v1（恢复包随即失效） |
| `iv quick-unlock enable` | 用主密码解锁并创建/验证 Hello，写入密封缓存（需完成系统验证） |
| `iv quick-unlock disable` | 撤销快速解锁策略并删除密封缓存 |
| `iv config list [--json]` | 列出有效配置与来源（env/config/default/policy） |
| `iv config set <key> <value> [--yes]` | 修改配置：server.json 原子重写+备份；`quickUnlock.reauthDays` 写 policy；写后 ACL 收紧当前用户 |
| `iv hotkeys [list\|set\|remove\|prune\|autostart]` | 管理全局热键映射与登录自启动；`list` 默认不解锁，`set/remove/prune` 维护 `config/hotkeys.txt`，`autostart` 管理 HKCU Run |
| `iv add [标题] [--expires-days N] [--no-expiry] [--window-title T] [--hotkey C] [--no-hotkey]` | 交互式新增条目；标题可省略，默认按标题分配全局热键（需 `windowTitle`），`--no-hotkey` 关闭 |
| `iv list` | 列出全部条目（含过期状态，去敏表格） |
| `iv get <key> [--history]` | 查看某条目明文（按 id 或标题匹配；`--history` 查看密码历史；含过期状态） |
| `iv copy <key>` | 复制密码到剪贴板（Windows 下延时自动清空，期间复制过其他内容则跳过） |
| `iv edit <key>` | 编辑条目字段（回车保留原值，`-` 清除可选字段：用户名/网址/备注/自动键入序列/窗口标题/过期；密码变更自动留史） |
| `iv del <key>` | 删除条目（需确认） |
| `iv gen [长度] [--no-symbols]` | 生成随机密码（默认 20 位） |
| `iv type <key> [--dry-run] [--target-hwnd N] [--seq 序列] [--backend keys\|paste]` | 键入前台窗口；`--target-hwnd` 解锁后激活目标窗口，`--backend paste` 显式改用剪贴板整段粘贴 |
| `iv windows [过滤词] [--json]` | 列出可见且有标题的顶层窗口（HWND/PID/进程/标题），用于填写 `windowTitle` |
| `iv audit [--breach] [--json]` | 密码健康审计（弱口令/重复/过期纯本地；`--breach` 加泄露库检查，显式联网） |
| `iv export <file> [--json] [--force]` | 导出：CSV 明文（需输入 `yes` 确认）/ `--json` 加密备份；`--force` 允许覆盖已有文件。**CSV 仅 5 列，完整备份请用 `--json`** |
| `iv import <文件>` | 批量导入 CSV（中英表头均可识别）；识别加密备份则整库恢复 |
| `iv host install [--ext-id <ID>]` | 注册 Native Messaging 主机 |
| `iv host uninstall` | 注销 Native Messaging 主机 |
| `iv status [--json]` | 汇总显示保险库、第二因素、Quick Unlock 与 Native Host 注册状态 |
| `iv help` | 显示 CLI 帮助（等同于无参数运行） |

> `key` 可用条目 id 或标题子串匹配。命令详情见 `src/cli.js`。
>
> `passwd` 会更换 salt 并按当前全局 KDF 参数整体重加密。若浏览器扩展此时处于解锁状态，请完成换密后立即锁定并重新解锁——宿主保存前会校验内存 salt 与磁盘是否一致，不一致将拒绝写入并提示重新解锁，防止旧密钥把库静默写回旧密码。
>
> `2fa enable` 生成的恢复包是**明文敏感文件**（等价第二因素），必须在离线位置保存，且不要与 `vault.enc` 备份放在一起；换机/重装后先 `2fa rebind` 再解锁。恢复包不含主密码，主密码仍需自行牢记。
>
> 安装/更新默认启用第二因素，固定恢复包路径为 `<当前用户文档>\IronVault\ironvault-recovery-kit.txt`；该文件已存在时安装会中止而不是覆盖。若保险库已是 v2 但本机绑定缺失/损坏，安装会失败并提示先执行 `2fa rebind`。
>
> Quick Unlock 在扩展「设置」页或 CLI 启用（需 v2 且已解锁）；CLI 提供 `quick-unlock enable/disable`，状态看 `iv status`；最终密钥以 Hello PRF 密封在 `config/quick-unlock-cache.json`，解封后只存在进程内存。主密码至少 8 位；备份口令至少 12 位。
>
> 全局热键使用仓库自带的 AutoHotkey v1.1.37.02：`bin\autohotkey.cmd` 加载 `assets/hotkey.ahk`；安装/更新默认写入 HKCU Run 登录自启动（`iv hotkeys autostart disable` 可关）。热键映射存于 `config/hotkeys.txt`（组合<TAB>条目 ID，不入库）；`iv add` 默认按标题首字母分配 `Ctrl+Alt+<字母/数字>`，要求条目有 `windowTitle`，否则跳过。`iv hotkeys set/remove/prune` 修改映射后会重启本库 AHK 实例；`list` 默认不解锁。旧静态 `^!g/^!m` 仍作 legacy 兼容，迁移命令：`iv edit github` 补 `windowTitle` 后 `iv hotkeys set github Ctrl+Alt+G`（gmail 同理）。

### 3. 浏览器扩展

```bash
# 注册 Native Messaging 主机（install.ps1 已自动完成；手工安装时使用）
iv host install --ext-id <扩展ID>

# 查看注册状态（含 2FA / Quick Unlock 汇总）
iv status

# 卸载
iv host uninstall
```

然后在浏览器加载 `extension/` 目录为「已解压的扩展程序」，点击工具栏图标，输入主密码解锁即可在登录页自动填充。解锁后默认进入「安全概况」，顶部为**密码库 / 待保存 / 安全概况 / 设置**四标签；搜索框常驻标签栏下方，任意标签输入都会跳回密码库筛选。

修改扩展源码后，需要在 `chrome://extensions` 点击该扩展的「重新加载」才会应用新的 `content.js` / `background.js` / `overlay.css`（`popup.html` 由扩展页实时读取，但建议一并重载）。

### 4. 保险库文件与跨设备迁移

- **保险库文件永不入库**：`data/vault.enc`（明文/密文均）在 `.gitignore` 中，项目源码仓库只保存代码，不保存任何凭据数据。
- **跨设备迁移**：自行经可信通道拷贝加密后的 `vault.enc` 到目标机器（放回相同路径，或用 `config/server.json` 的 `vaultPath` 指向新位置）；主密码与 KDF 参数都记录在文件内，拷贝后可直接解锁。
- 项目源码本身用常规 git 工作流管理（提交前确认没有敏感文件被跟踪即可，`.gitignore` 已覆盖保险库、配置、日志与恢复包）。

**换机器要做什么（除拷贝 `vault.enc` 外）**：

| 事项 | 必须？ | 怎么做 |
|---|---|---|
| 第二因素重新绑定 | **必须**（v2 库） | 第二因素的 DPAPI 绑定是本机的，新机器必然失效。`iv 2fa rebind "<恢复包路径>"` |
| Hello 凭据重建 | 用了 Quick Unlock 就需要 | Hello 凭据（TPM 内的密钥）是本机生成的，新机器上不存在，首次使用会返回 `NotFound` 并自动关闭策略——在扩展设置里**重新启用一次** Quick Unlock 即可；密封缓存随凭据失效，换机后不要拷贝 |
| Windows Hello 助手 exe | 用了 Quick Unlock 就需要 | 公开仓库不附带二进制；首次部署先运行 `npm run build:hello`（需 Rust + VS C++ 工具链）。产物只依赖 Windows 自带 DLL（静态 CRT），构建后可跨机器拷贝使用 |
| Rust 工具链 | 构建 Hello 助手时需要 | 仅用于 `npm run build:hello`；不启用 Quick Unlock 可不装 |
| 移动项目目录 / 换安装路径 | 会破坏 Native Messaging 注册 | 扩展 ID 按 `extension/` 的绝对路径计算，目录一变 ID 就变。重跑 `bin\install.ps1` 重新注册，并在 `chrome://extensions` 重新加载扩展；若浏览器里已是新 ID，用 `-ExtensionId <实际ID>` 指定 |

---

## 配置

优先级：**环境变量 > `config/server.json` > 硬编码默认值**。

`config/server.json` 支持 `//` 行注释与 `/* */` 块注释（与 `src/config.js` 的读取口径一致），便于记录本机路径/扩展 ID 的说明。

```bash
cp config/server.example.json config/server.json
```

常用配置项（详见 `config/server.example.json`）：

| 变量 / 键 | 说明 | 默认 |
| --- | --- | --- |
| `IV_VAULT_PATH` / `vaultPath` | 保险库路径 | `data/vault.enc` |
| `IV_CLIPBOARD_CLEAR_MS` / `clipboardClearMs` | `copy` 后剪贴板自动清空延时（仅 Windows 实际清空） | `15000` |
| `IV_AUTO_FILL` / `autoFill` | 扩展自动填充开关（`true/false/1/0`） | `false` |
| `IV_AUTO_LOCK_MINUTES` / `autoLockMinutes` | 自动上锁空闲分钟（0=禁用） | `5` |
| `IV_DEFAULT_EXPIRY_DAYS` / `defaultExpiryDays` | 新保存凭据的默认过期天数（0=不过期） | `0` |
| `IV_QUICK_UNLOCK_REAUTH_DAYS` / `quickUnlock.reauthDays` | 主密码复验周期（0=关闭；存 policy 文件） | `7` |
| `IV_LOG_LEVEL` / `logLevel` | 日志级别 `debug\|info\|warn\|error` | `info` |
| `IV_LOG_MAX_FILES` / `logMaxFiles` | 每个日志前缀保留最近 N 个按日文件（日常约 N 天；审计事件与普通日志同文件，追溯窗口即此值，可调至 365） | `30` |
| `IV_LOG_DIR` / `logDir` | 日志目录 | `logs` |
| `IV_EXTENSION_ID` / `extensionId` | 浏览器扩展 ID（`host install --ext-id` 首次传入后自动持久化） | 空 |

> 所有可写键均支持环境变量覆盖，优先级：env > 文件 > 默认。扩展三项（autoFill/autoLockMinutes/defaultExpiryDays）的 env 由 Native Host 继承自 Chrome 启动环境，修改后需重启 Chrome / 重载扩展；`quickUnlock.reauthDays` 的 env 覆盖 policy 文件，立即生效。env 值格式非法时按未设置处理并回退文件/默认值（`iv config list` 会提示）。
>
> 旧 HTTP 服务方案的域名/端口相关环境变量已随方案移除，当前代码不存在这些键。

### 配置器（iv config）

`iv config` 管理 `config/server.json` 与 Quick Unlock policy，优先级仍是环境变量 > 文件 > 默认。

- `iv config list [--json]`：字段说明、有效值、来源（env/config/default/policy）与“生效方式”。
- `iv config set <key> <value> [--yes]`；读取用 `iv config list`（或 `--json`）。
- 可写键：`vaultPath`、`logLevel`、`logDir`、`logMaxFiles`、`clipboardClearMs`、`autoFill`、`autoLockMinutes`、`defaultExpiryDays`、`quickUnlock.reauthDays`。只读状态不进 `iv config`：保险库/2FA/Quick Unlock/主机注册统一看 `iv status`（`--json` 供脚本解析）。
- 扩展三项（`autoFill`/`autoLockMinutes`/`defaultExpiryDays`）原存 `chrome.storage.local`；首次打开 popup 会自动迁移到 `config/server.json`，之后扩展经 host 读写。auto-fill/auto-lock 最多约 1 分钟生效，default-expiry 下次 popup 生效。
- `config set` 不要求主密码；`server.json` 原子重写，写前备份 `server.json.bak`；**JSONC 注释会丢失**（要保留注释请手改模板/文件）。
- 写后把运行时 config 文件 ACL 收紧到当前用户，并在 CLI 日志记录键/旧值/新值；`vaultPath` 修改需确认（脚本加 `--yes`），改后下一条 `iv` 命令生效，扩展侧需重载扩展（宿主重启时读取新值）。
- `quickUnlock.reauthDays` 的唯一 setter 是 `iv config set quickUnlock.reauthDays N`。
- 配置不加密：能写用户文件就能改 policy；reauth 是应用层策略，不是密码学边界。

`config/` 下的 `*.json`（含本机路径 / 扩展 ID 等环境信息）已加入 `.gitignore`，仅 `*.example.json` 模板入库。

---

## 安全模型要点

- **主密码不落盘**：解锁后仅在内存持有派生出的 `aesKey` / `rawKey`（用于 HMAC 域名索引），绝不保存主密码明文。
- **第二因素不落库**：v2 的第二秘密只以 DPAPI Blob 存于 `config/second-factor.json`（gitignore），保险库文件仅含 `sf` 类型标记；缺少本机绑定即拒绝解锁，不回退到仅主密码。恢复包为明文敏感文件，必须离线且与库备份分开保管；同 Windows 用户恶意软件仍可解包（威胁模型边界）。
- **Quick Unlock 的 Hello 签名**：密封缓存持久化在 `config/quick-unlock-cache.json`（Hello 签名经 SHA-256 派生 PRF 后 AES-GCM 包裹的最终密钥；没有 TPM/Hello 凭据无法解封；宿主重启/扩展重载后仍可用）。明文最终密钥不落盘。注册时连续两次签名哈希必须一致，否则拒绝启用；解锁后的进程内存仍可能被同用户恶意程序读取（便利解锁的边界）。
- **主密码复验（reauth）是应用层策略**：`masterReauthDays` / `lastMasterUnlockAt` 明文存于 `config/quick-unlock-policy.json`；到期后 `Q.open` 拒绝 Quick Unlock 并要求主密码，主密码解锁成功后恢复 Hello。配置文件和 ACL 只防同机其他账号/误改，不防同用户；能写用户文件或改代码的对手可以绕过。不要把它当密码学边界。
- **外部换密防回退**：`passwd` 更换主密码时重建 salt 并整体重加密；已解锁宿主保存前校验 `kdf.salt`，与内存不一致即拒绝写入并要求重新解锁，避免旧密钥覆盖新库。
- **锁定态可探测（存在性预检）**：`query` 仅读取保险库文件顶层的明文域名数组（不解密、不含用户名/密码），用于判断某域名是否有保存凭据，支撑锁定态的 🔒 徽标与解锁提醒；解锁后的精确匹配才走内存中的 HMAC 域名索引（`HMAC-SHA256(密钥, 域名)`，不落盘）。**权衡声明**：明文域名数组是「锁定态先查后解锁」体验换来的已知泄露面——拿到 vault.enc 的离线攻击者无需主密码即可列出保存过凭据的站点（仅归一化域名，无用户名/URL/路径，泄露面严格小于 Chrome Login Data 的明文 URL+用户名）；本机同用户态恶意软件不在威胁模型内（与 Bitwarden/1Password/Chrome 的口径一致）。锁定态通知只报「有无」不报条数。若未来需对离线攻击者也隐藏站点列表，唯一有效演进路径是 OS 绑定密钥加密索引（DPAPI/Keychain，见 roadmap）——HMAC/bloom 化域名数组防不住低熵域名的离线枚举，不采用。调研与决策记录见 wiki 威胁模型页。
- **待保存凭据加密**：扩展捕获的网页密码用一次性会话密钥（AES-GCM，存于 `chrome.storage.session`，浏览器关闭即清）加密后才入队，绝不存明文；且只有确认「登录成功」后才提示保存——失败场景（表单原地保留、失败后刷新重试）静默丢弃，整页导航场景凭据先加密暂存、由目的页报告是否仍是登录页来决定入队或丢弃。
- **域名严格匹配**：归一化后按点分层级比较，防止 `notevil.com` 误匹配 `evil.com`。
- **剪贴板防护**：popup 复制下沉到 NM 主机经 Win32 写入，携带「排除剪贴板历史 / 排除云同步」标记——密码不进 Win+V 历史与云剪贴板；清空在主机/CLI 进程侧执行（15 秒哈希比对，中途复制其他内容不误清）。
- **日志脱敏**：所有日志只记 `maskId` 等不可逆标识，绝不记明文密码 / 域名 / URL。
- **零知识（Zero-Knowledge）**：主密码永不离开本地设备，仅用于本地 scrypt 派生密钥；所有凭据在落盘前已用 AES-256-GCM 加密，**任何远端 / 浏览器扩展侧 / Native Messaging 传输过程都不可见明文**。本工具无网络端口、无 token、无远端服务端，不存在「服务器可接触明文」的信任假设——这与隐私优先的自托管密码库（如 AliasVault 的端到端加密 + 零知识架构）设计目标一致，但本工具更进一步：连自托管后端都不需要。
- **已知暴露面（PowerShell 子进程）**：DPAPI 绑定/解绑、AutoType 键入、敏感剪贴板写入目前都通过 `powershell.exe` 子进程完成；秘密经 stdin 或子进程环境变量传递，不进入命令行参数，但在开启 PowerShell 脚本块日志、转录或 EDR 进程审计的受管机器上仍可能被记录。个人机器可按默认使用；公司/受管机器请先评估该风险。

---

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `无法加载文件 ... 在此系统上禁止运行脚本` | PowerShell 执行策略为 `Restricted`。命令前加 `-ExecutionPolicy Bypass`，或当前窗口执行 `Set-ExecutionPolicy -Scope Process Bypass`。域 GPO 限制时需联系 IT。 |
| `iv status` 的「主机」段显示未注册 | 运行 `bin\install.ps1` 或 `bin\ironvault-setup.cmd` → Install/Update；确认 `config/com.ironvault.host.json` 存在且 `path` 指向 `bin\native-host.cmd`。 |
| 安装后浏览器没有打开扩展页 | Chrome 156 起忽略命令行 `chrome://` URL；脚本会尝试用地址栏键入，若失败会打印手动地址。手动访问 `chrome://extensions` 或 `edge://extensions`，并确认 `-NoBrowser` 没有被加上。 |
| 改了扩展源码但行为没变 | 在 `chrome://extensions` 点击 IronVault 的「重新加载」；`content.js` / `overlay.css` 不会自动热更新。旧标签页可能仍是失效的 content script，刷新页面即可。 |
| 登录后没有「更新」提示 | ①确认登录确实成功（失败/刷新会静默丢弃）；②待保存 TTL 为 60 秒，过期后需重新登录；③若保险库内密码与本次登录一致，`mode=same` 会按设计静默丢弃（无提示是正确行为）；④旧标签页的 content script 可能已失效，刷新页面并重载扩展。 |
| 自动填充不触发 | 检查 popup 的自动填充开关、域名是否严格匹配、页面是否有密码框；多账号时不会自动填充，需在浮层中选择。 |
| 复制密码后剪贴板没有清空 | 自动清空仅 Windows；默认 15 秒；期间复制过其他内容会跳过清空；Native Host 需保持可用（扩展重新唤醒后会重新拉起）。 |
| E2E 后真实库路径不对 | E2E 会临时把 `config/server.json.vaultPath` 指向 `tests/data/test-vault.enc`；正常结束会恢复，异常中断需手动核对并改回 `data/vault.enc`。 |
| 隔离 Chromium 报 `ERR_FILE_NOT_FOUND` / 幽灵扩展 ID | 部分 Chrome 版本对 `--load-extension` 产生 `admcc…` 幽灵 ID；改用共享调试 Chrome（端口 18722）运行 E2E。 |
| Node 版本过低 | `node --version` 需 >= 20；低于 20 会在 ESM / WebCrypto 相关路径失败。 |

---

## 测试

```bash
npm test                    # 运行全部 63 个套件（单元 + 扩展 + 捕获加密 + TOTP + 守卫 + 选择器 E2E）

# 加密与库
npm run test:core           # 加密核心
npm run test:crypto-params  # KDF 参数校验（防被篡改的 N 造成 scrypt DoS）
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
npm run test:doc-command-index # README 目录/命令索引与 package.json 一致性

# 手动 / 构建
npm run probe:hello         # 手动：弹 Windows Hello，验证签名确定性
npm run e2e:quick           # 手动：v2 保险库 + Hello 快速解锁真实端到端
npm run build:hello         # 构建 Rust Hello 助手（需 Rust + VS Build Tools C++ 负载）
```

测试覆盖加密、引擎 CRUD、Native Messaging 帧协议、扩展匹配与填充、内容脚本提交捕获（submit / click / Enter 三类触发 + 登录成功确认制 + 导航暂存确认）、TOTP 生成与过期派生字段、v2 第二因素（真实 DPAPI 往返 / 恢复包 / v1-v2 兼容）、主密码策略与 Quick Unlock（fake Hello）。此外还覆盖：CSV 解析往返（含引号内 `\r`）、vault `rev` 乐观锁的并发拒绝、原子写与配置写盘守卫、掩码输入逐字符解析、仓库涉密守卫（受控文件不得含内网地址）。Quick Unlock 的真实 Windows Hello 创建/签名需手动运行 `npm run probe:hello` 并在系统弹窗中完成验证；`npm run e2e:quick` 进一步跑通「v2 保险库 → 启用 Quick Unlock → 锁定 → Hello 快速解锁 → 条目一致」全链路（同样需人工在弹窗中完成验证）。`e2e-browser.mjs` 另有 12 项真机断言，覆盖锁定徽标、解锁、四标签默认安全概况、密码库网址显示、搜索跳转、自动填充、浮层仅账号名、无账号不出现浮层、匹配徽标、改密捕获 `?` 徽标与待保存「更新」。

> 隔离 Chromium（默认 18999）在部分 Chrome 版本会为 `--load-extension` 产生幽灵扩展 ID（popup `ERR_FILE_NOT_FOUND`）；本机推荐先启动共享调试 Chrome（端口 18722），确认 `chrome-extension://dfeb…/background.js` 已出现后再用 `IV_DEBUG_PORT=18722` 运行。E2E 会临时把 `config/server.json.vaultPath` 指向测试库，结束后务必核对已恢复真实库路径。

更多测试细节与断言规范见 [`tests/README.md`](tests/README.md)。

---

## 更新日志

### 0.5.0 — 2026-11-07 ~ 2026-12-10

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

### 0.4.0 — 2026-11-07

- 版本号升至 **0.4.0**（`package.json`、`extension/manifest.json`、`package-lock.json` 同步）。
- 部署脚本更名：`deploy.ps1` → `install.ps1`，`undeploy.ps1` → `uninstall.ps1`。
- 新增 `bin\ironvault-setup.cmd` 交互菜单（Install / Update / Uninstall / Exit）；Install 集成保险库初始化与扩展页打开。命令行子命令 `install` / `update` / `uninstall` 与菜单一一对应（`install` 自动带 `-Init`）。
- Native Messaging 入口整理：`ironvault-host.cmd` → `native-host.cmd`，`host-launch.mjs` → `native-host.mjs`。
- `install.ps1` 新增 `-Init` / `-NoBrowser`；Chrome 156 忽略命令行 `chrome://` URL，改为唯一标题窗口 + 地址栏键入，失败时打印手动地址。
- 纳入 v0.3.0 之后的改动：品牌/标识统一与全量审查修复、一键部署/卸载脚本、铸铁四标签 UI。
- 真机验证：自动上锁（1 分钟阈值，空闲 65.6 秒后 17 秒锁定）；Jpom 改密捕获（成功 `pushState` 后约 0.7 秒发出 CAPTURE；旧密码场景出现 `?` 与「更新」）。

### 0.3.0 — 2026-09-29

- 新增审计三件套（弱口令 / 重复 / 过期）与 HIBP k-匿名泄露检查。
- 新增密码历史（最近 10 版）、CSV 明文导出与口令加密备份、AutoType 序列与窗口标题校验。

### 0.2.x — 2026-09-11 ~ 2026-09-14

- 浏览器扩展自动填充、登录捕获（成功确认制）与多账号浮层。
- TOTP 两步验证、条目过期提醒、自动上锁、状态徽标与桌面通知。
- 扩展孤儿 content script 自愈；剪贴板安全写入与自动清空。

### 0.1.x — 初始版本

- CLI 密码库（init / add / get / list / edit / del / copy / gen）与 AES-256-GCM 加密存储。
- Chrome Native Messaging 主机与基础浏览器填充链路。

---

## 文档

- 架构、消息契约、域名匹配、去重语义：[GitHub Wiki · architecture](https://github.com/boting8088/ironvault/wiki/architecture)
- 零依赖约定、配置链、日志脱敏、SPA 重试、威胁模型：[GitHub Wiki · patterns](https://github.com/boting8088/ironvault/wiki/patterns)
- 已知坑点（Windows 路径、MV3 SW、扩展唯一连接等）：[GitHub Wiki · gotchas](https://github.com/boting8088/ironvault/wiki/gotchas)
- 零依赖硬约束与内置模块清单：[GitHub Wiki · dependencies](https://github.com/boting8088/ironvault/wiki/dependencies)
- 扩展自动填充链路与待保存凭据加密：[GitHub Wiki · extension-autofill](https://github.com/boting8088/ironvault/wiki/extension-autofill)
- 测试说明与断言规范：[tests/README.md](tests/README.md)

---

## 许可证

本项目以 **MIT License** 发布，全文见 [LICENSE](LICENSE)。

仓库内捆绑了可选的第三方程序 **AutoHotkey v1.1.37.02**（`bin/autohotkey-v1/`，GPLv2，随附许可证与源码归档）：它以独立进程运行并加载 `assets/hotkey.ahk`，不与本项目代码链接；分发包含它的副本时需一并保留其许可证与源码。完整说明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

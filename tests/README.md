# 浏览器扩展端到端测试（ironvault MV3）

本目录下的 `e2e-*` / `*-test-*.mjs` 文件用于验证浏览器扩展（自动填充 / 捕获）在真实 Chrome 中的行为。**项目已从 HTTP 服务方案迁移到 Chrome Native Messaging 零端口方案**，本说明已对齐当前架构：测试不再起 `serve` 端口服务，而是经 `connectNative` 连接本机 `native-host`。

## 文件

- `e2e-browser.mjs` —— 主 E2E 驱动：优先复用已加载扩展的共享调试 Chrome（`IV_DEBUG_PORT=18722`），也支持以 `--load-extension` 自起隔离 Chromium（部分 Chrome 版本会产生幽灵扩展 ID `admcc…`，popup 报 `ERR_FILE_NOT_FOUND`）；经 Native Messaging 连接主机，运行时发现扩展 ID 并临时加入主机 `allowed_origins`，随后验证自动填充 / 捕获整链，以及四标签、默认安全概况、网址显示、搜索跳转、浮层仅账号名、无账号不弹浮层、改密待保存“更新”等 12 项 UI 断言。
- `e2e-setup-testvault.mjs` —— 测试库准备器：创建独立隔离测试库 `tests/data/test-vault.enc`（密码 `test1234`），并把该路径写入 `config/server.json` 的 `vaultPath`，使 NM 主机指向测试库而非真实库（`tests/e2e-setup-testvault.mjs:25-39`）。
- `serve-fixture.mjs` —— 仅提供登录测试页 `fixtures/pv-test-login.html`（标准 autocomplete 表单），走 `http://127.0.0.1:8800`（**这是测试页静态服务，不是保险库服务**）。
- `fixtures/pv-test-login.html` —— 登录测试页（标准 autocomplete 表单），由 `serve-fixture.mjs` 提供。**盲区**：该 fixture 是标准可提交表单，未建模真实 SPA 登录页的非标准行为（如登录按钮为 `<div role=null>` 而非 `<button>`、React 受控组件在点击瞬间清空/销毁密码框）。捕获用例除 submit 路径外，必须补充「点非标准按钮（div 无 role）登录」子用例，并在真实内网 OA 类靶场上回归（详见下方「捕获断言规范」与 `project_pv_e2e_target_oa.md`）。
- 其余 `test-*.js` / `test-*.mjs` —— 单元 / 集成测试（加密、引擎、NM 主机、扩展逻辑、内容脚本点击等），由 `npm test` 各子脚本调用。
- `probe-windows-hello.mjs` —— **手动** Windows Hello 探针：创建/覆盖 Hello 凭据并连续签名两次，验证 Quick Unlock 依赖的签名确定性；会弹出系统 Hello 验证窗口。跑完自动删除探针凭据。
- `e2e-quick-unlock-real.mjs` —— **手动** Quick Unlock 真实端到端：建 v2 保险库 → 主密码解锁 → 启用 Quick Unlock（2 次 Hello 验证）→ 锁定 → Hello 快速解锁（1 次验证）→ 校验条目一致。需先有 `bin/ironvault-hello-signer.exe`（`npm run build:hello`）。

## 运行方式（三步）

### 1) 准备测试库（终端）

```bash
# 创建/重置测试库（默认 tests/data/test-vault.enc，密码 test1234）
IV_VAULT_PATH="<工作区>/Projects/ironvault/tests/data/test-vault.enc" \
  IV_TEST_PW=test1234 node tests/e2e-setup-testvault.mjs
# 脚本会把该路径写入 config/server.json 的 vaultPath，使主机指向测试库
```

### 2) 起登录测试页静态服务（另一终端，可选）

```bash
cp tests/fixtures/pv-test-login.html tests/data/  # 或按脚本提示
IV_VAULT_PATH=".../tests/data/test-vault.enc" IV_FIXTURE_PORT=8800 node tests/serve-fixture.mjs
```

### 3) 浏览器（推荐共享调试 Chrome）

- 先启动 `<工作区>\MCP\start-shared-debug-chrome.bat`（端口 18722），在 `chrome://extensions` 确认 IronVault 扩展已加载；改了扩展源码要在该页点一次“重新加载”，否则 `content.js` / `overlay.css` 仍是旧缓存。
- 运行 `IV_DEBUG_PORT=18722 node tests/e2e-browser.mjs`。脚本会复用已运行的共享 Chrome，发现 `dfeb…` 扩展 ID，并在结束时恢复 `allowed_origins` 与 `config/server.json`。
- 只有共享 Chrome 不可用时才用默认隔离 Chromium（端口 18999）。注意：部分 Chrome 版本下 `--load-extension` 会产生幽灵扩展 ID `admcc…`，popup 打不开；看到 `ERR_FILE_NOT_FOUND` 时应改用共享 Chrome。
- 验证范围（12 项）：锁定徽标 🔒、popup 解锁、四标签默认安全概况、密码库网址显示、搜索跳回密码库、自动填充用户名、自动填充密码、浮层仅账号名、无账号不出现浮层、匹配徽标 `1`、改密捕获 `?` 徽标、待保存区显示“更新”。
- 捕获链路：在页面填表并提交 → 图标出现 `?` → 打开 popup 的「安全概况 / 待保存」区点“更新” → background 日志应出现 `扩展保存条目 {"action":"updated",...}`。

## 隔离性

- 测试库：`IV_VAULT_PATH` / `config/server.json.vaultPath` 指向 `tests/data/test-vault.enc`，与真实 `data/vault.enc` 完全隔离。
- 测试端口：仅 `8800` 用于静态测试页，不监听任何保险库端口（零端口 Native Messaging 方案）。
- 测试密码：`test1234`（仅测试库，非真实主密码）。

## 已验证结论（2026-11-04，共享调试 Chrome 18722 + 扩展 dfeb…）

- ✅ 扩展能被 Chrome 成功加载（manifest 合法，无加载错误），扩展页 `chrome.runtime` 正常。
- ✅ content.js 选择器逻辑真实 DOM 正确（标准页 + Angular Material aria 修复路径）。
- ✅ 端到端自动填充：navigate 登录页 → background match → content fill → `input.value` 真实填入（testuser / TestPw!2026）。
- ✅ 四标签界面：解锁后默认安全概况、密码库条目显示网址、搜索跳回密码库并筛选。
- ✅ 网页浮层：仅显示账号名；网站没有保存账号时不创建浮层。
- ✅ 改密捕获：提交新密码 → 图标 `?` → popup 待保存区显示“更新”。
- ✅ 端到端捕获→保存整链：submit → content CAPTURE → background 收 → `match`（NM 请求）→ 写 `pendingCaptures` → popup 显示待存项 → 点“保存/更新” → `add`（NM 请求）→ 库更新（background 日志铁证：`扩展保存条目 {"action":"updated",...}`）。
- ✅ 测试库隔离：独立 `test-vault.enc`，不碰真实库；E2E 结束后脚本恢复 `server.json`，仍需人工核对 `vaultPath` 已回到真实库。

## 捕获断言规范（避免假阳性）

> **2026-09-21 更新**：早期规范以 content.js 埋点 `data-pv-*` DOM 属性（`data-pv-oncapture` / `data-pv-cred` / `data-pv-no-cred` 等）为断言真值，该方案已在安全整改中**整体移除**——页面脚本可读一切 `data-*` 属性，调试探针会把用户名/密码前缀泄露给页面（见 `content.js` `captureSubmit` 内注释）。**旧探针规范作废，勿再按 `data-pv-*` 写断言**（`querySelector('[data-pv-...]')` 将恒为 null）。

现行断言以三个**不落在页面 DOM** 的信号为准：

- **徽标 `?`**：捕获经「成功确认制 + 消息往返」后才置 `?`，须**轮询等待**（上限 15s），勿用固定 sleep——机器繁忙时确认窗口 + 消息往返可能超过 2s。徽标查询的 tabId 是 `chrome.tabs` 体系的小整数，与 CDP targetId 不同，按 URL 匹配标签页再读。
- **popup 待保存项**：`chrome.storage.local.pendingCaptures` 出现密文条目。`e2e-browser.mjs` 会直接打开扩展页（`chrome-extension://<id>/popup.html`）读取 `#pending-panel` / `#pending-list` DOM 与角标；手工排查时也可经 background 日志或 diag 脚本侧证。
- **background 日志（铁证）**：确认保存后应出现 `扩展保存条目 {"action":"added"|"updated"|"skipped"}`。这是唯一能区分三种写入结果的信号（mode 判定见 `background.js` `enqueueCapture`：`new`/`changed`/`same`/`unknown`）。

仍然有效的旧经验：

- 受控组件在点击瞬间清空/销毁密码框时，凭据靠 `lastKnownCreds` 输入预存兜底（`content.js` `captureSubmit`）。
- 同一 `domain+username` 且密码未变时捕获判 `same` **静默丢弃，徽标不变 `?`**——测试必须用变化的密码，否则表现为"捕获坏了"的假象（真机踩坑记录见项目 wiki gotchas「真机 E2E 与 CDP 取证」）。

## 注意 / 已知限制

- **MV3 service worker 空闲终止**：SW ~30s 空闲后 Chrome 终止，content script 的 `chrome.runtime.sendMessage` 在 SW 未运行时会被丢弃；若扩展刚重载、旧 content script 上下文失效，sendMessage 会报 "Extension context invalidated"。对策：测试前在 `chrome://extensions` 重载扩展，30 秒内完成提交。
- **isolated world 限制**：content script 运行在隔离世界，MCP（Puppeteer 主世界）读不到扩展内部状态（如 `chrome.storage.local`）；捕获验证依赖 background 日志而非主世界查询。
- **扩展 ID 发现**：`e2e-browser.mjs` 在运行时动态发现扩展 ID 并临时加入主机 `allowed_origins`；手动流程则需在 `iv host install --ext-id <id>` 时显式传入（见项目 README 的「连接浏览器扩展」章节）。
- **共享 Chrome 复用前置**：运行前先在 `http://127.0.0.1:18722/json/list` 确认存在 `service_worker chrome-extension://dfeb…/background.js`。若 SW 尚未唤醒，脚本可能误判“缺扩展”并接管关闭共享 Chrome；重新启动 `start-shared-debug-chrome.bat` 后再跑。
- **测试后恢复**：E2E 会临时把 `config/server.json` 的 `vaultPath` 指向测试库，并在 finally 中恢复；若异常中断，请手动核对 `vaultPath` 已回到真实 `data/vault.enc`，否则扩展会继续操作测试库。

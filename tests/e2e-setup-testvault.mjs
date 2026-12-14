// 端到端浏览器测试 —— 测试库准备器（可反复运行，幂等）
//
// 用途：为 chrome-devtools-mcp 驱动的「扩展自动填充/捕获」端到端测试，
//       准备一个独立、隔离的测试密码库 + 测试服务端，
//       绝不触碰真实 vault.enc（默认 data/vault.enc）。
//
// 隔离方式：通过环境变量覆盖
//   IV_VAULT_PATH  -> 测试库文件路径（默认 tests/data/test-vault.enc，已被 .gitignore 忽略）
//   IV_TEST_PW     -> 测试主密码（默认 test1234）
//
// 用法：
//   node tests/e2e-setup-testvault.mjs
//   IV_VAULT_PATH=".../test-vault.enc" IV_TEST_PW=test1234 node tests/e2e-setup-testvault.mjs
//
// 之后另起测试服务端（与真实 8800/7700 并存，用不同端口即可）：
//   IV_VAULT_PATH=".../test-vault.enc" IV_FIXTURE_PORT=8800 node tests/serve-fixture.mjs
//
// 浏览器端由 chrome-devtools-mcp 驱动（见 tests/e2e-extension-browser.mjs 顶部说明）。
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import fs from 'node:fs';
import { stripJsonComments } from '../src/jsonc.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VAULT = process.env.IV_VAULT_PATH || resolve(ROOT, 'tests', 'data', 'test-vault.enc');
process.env.IV_VAULT_PATH = VAULT; // vault.js 在模块加载时读取

// 关键：让 Native Messaging 主机（被 Chrome 拉起，继承不到本脚本的环境变量）
// 也使用本测试库。主机按「env > config/server.json 的 vaultPath > 默认 data/vault.enc」取路径，
// 故把测试库绝对路径写入 config/server.json 的 vaultPath。
// 该文件已被 .gitignore 忽略，不会入库；E2E 重载扩展后主机会用新配置重启并读到它。
function pointHostAtTestVault() {
  const cfgPath = resolve(ROOT, 'config', 'server.json');
  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, 'utf8')));
    } catch (e) {
      console.error('[e2e] config/server.json 解析失败，已中止（避免覆盖现有配置）: ' + e.message);
      process.exit(1);
    }
  }
  if (cfg.vaultPath === VAULT) return;
  const prevPath = cfg.vaultPath || '(未设置，默认 data/vault.enc)';
  cfg.vaultPath = VAULT;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  console.log('[e2e] !! 已将 host 指向测试库 (config/server.json.vaultPath)');
  console.log('[e2e] !! 原值: ' + prevPath);
  console.log('[e2e] !! 本脚本不会自动还原：收尾请运行 `node tests/e2e-browser.mjs`（它在 finally 还原），');
  console.log('[e2e] !! 或手工把 config/server.json 的 vaultPath 改回原值。否则 CLI/扩展会连到测试库，');
  console.log('[e2e] !! 症状是真实主密码报「主密码错误或保险库损坏」。');
}
pointHostAtTestVault();

const V = await import(pathToFileURL(resolve(ROOT, 'src', 'vault.js')).href);
const { createVault, vaultExists, unlockVault, saveEntries, newId } = V;

const PW = process.env.IV_TEST_PW || 'test1234';
// 条目口令抽成单一常量：原来两个分支各硬编码一份，改一处漏一处会造成两分支不一致
const ENTRY_PW = process.env.IV_TEST_PW_ENTRY || 'TestPw!2026';

console.log('[e2e] 测试库路径:', VAULT);
console.log('[e2e] 测试主密码: 已设置（来源: ' + (process.env.IV_TEST_PW ? '环境变量 IV_TEST_PW' : '内置默认值') + '，值不打印）');

if (vaultExists()) {
  console.log('[e2e] 测试库已存在，重置条目...');
} else {
  // 目录按 VAULT 的实际父目录创建：IV_VAULT_PATH 指到别处时，写死 tests/data 会导致原子写 ENOENT
  fs.mkdirSync(dirname(VAULT), { recursive: true });
  await createVault(PW);
  console.log('[e2e] 测试库已创建');
}

const entries = await unlockVault(PW);
console.log('[e2e] 解锁成功，现有条目数:', entries.length);

// 匹配域名 127.0.0.1（登录测试页跑在 http://127.0.0.1:8800）
const TEST_URL = 'http://127.0.0.1:8800/pv-test-login.html';
const existing = entries.find((e) => e.url === TEST_URL);
if (existing) {
  // 幂等：已存在则更新凭据，保证测试可反复跑
  existing.username = 'testuser';
  existing.password = ENTRY_PW;
  existing.title = '本地测试登录页';
  console.log('[e2e] 测试条目已存在，已更新凭据');
} else {
  entries.push({
    id: newId(),
    title: '本地测试登录页',
    username: 'testuser',
    password: ENTRY_PW,
    url: TEST_URL,
    note: 'extension e2e test',
    created: Date.now(),
  });
  console.log('[e2e] 已添加测试条目: testuser（口令已由 IV_TEST_PW_ENTRY 或默认值写入，值不打印）');
}

await saveEntries(PW, entries);
console.log('[e2e] 保存完成 ✅');
console.log('[e2e] 下一步: IV_VAULT_PATH="' + VAULT + '" node tests/serve-fixture.mjs');

// 后端冒烟测试：不依赖 Chrome，验证测试库可解锁 + match 命中登录域。
// 零依赖（仅 Node 内置模块），可在仓库内直接跑。
//
// 测试库路径：优先 IV_VAULT_PATH 环境变量；缺省用 tests/data/test-vault.enc
// （已被 .gitignore 忽略，不会入库）。可用 tests/e2e-setup-testvault.mjs 生成。
//
// 用法：
//   node tests/validate-backend.mjs                 # 默认主密码 test1234
//   IV_BACKEND_PW=<主密码> IV_VAULT_PATH=... node tests/validate-backend.mjs
// 口令只从环境变量读：命令行参数会进进程列表/命令历史/EDR 日志。
import assert from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const VAULT = process.env.IV_VAULT_PATH || resolve(ROOT, 'tests', 'data', 'test-vault.enc');

// engine 在模块加载时读取 IV_VAULT_PATH，故必须在 import 之前设置
process.env.IV_VAULT_PATH = VAULT;

const { createEngine } = await import(pathToFileURL(resolve(ROOT, 'src', 'engine.js')).href);

const engine = createEngine();
const PW = process.env.IV_BACKEND_PW || 'test1234';

console.log('[validate-backend] 测试库:', VAULT);
try {
  const u = await engine.unlock(PW);
  assert.ok(Array.isArray(u.entries), 'unlock 应返回 entries 数组');
  console.log('[validate-backend] UNLOCK ok, entries=', u.entries.length);
  // 只输出数量与 id：title/username/url 属于"明文域名与账号不落日志"的约束范围
  console.log('[validate-backend] LIST ids:', JSON.stringify(u.entries.map((e) => e.id)));
  // 登录页作用域（background.getDomain 发送的值）：端口口径与条目一致才应命中
  // （方案 B：条目在 8899，页面作用域也必须带 8899，默认端口不能再跨端口命中）
  const m = engine.match('127.0.0.1:8899');
  console.log('[validate-backend] MATCH scope ->', m.matches.length, 'hit(s)');
  assert.ok(m.matches.length >= 1, 'match 应命中 127.0.0.1 的测试条目');
  console.log('[validate-backend] MATCH ids:', JSON.stringify(m.matches.map((x) => x.id)));
  const byId = engine.getEntry(m.matches[0].id);
  assert.ok(byId && byId.password, 'getEntry 应返回含密码的条目');
  console.log('[validate-backend] GETENTRY password present:', !!byId.password);
  engine.lock();
  assert.strictEqual(engine.isLocked(), true, 'lock 后应处于锁定态');
  console.log('[validate-backend] LOCK ok, isLocked=', engine.isLocked());
  console.log('[validate-backend] ✅ 后端冒烟测试通过');
} catch (e) {
  console.error('[validate-backend] FAIL:', e.message, '(code=', e.code, ')');
  process.exit(1);
}

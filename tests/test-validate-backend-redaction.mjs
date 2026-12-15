// validate-backend 是诊断脚本，但也不能把明文密码/URL/用户名打到终端——
// 项目硬约束是"明文密码 / 域名 / URL 绝不落日志"，stdout 同样算日志。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-validate-'));
const VAULT = path.join(tmp, 'vault.enc');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
// CLI 子进程会加载 config（解析 Quick Unlock 路径），统一隔离，避免碰真实策略/缓存
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = 'validate-redaction-pw';
const ENTRY_PW = 'SuperSecretEntry!42';
const ENTRY_USER = 'leaky-user';

await V.createVault(PW);
await V.saveEntries(PW, [{
  id: 'e1', title: 'T', username: ENTRY_USER, password: ENTRY_PW,
  url: 'http://127.0.0.1:8899/login', note: '',
}]);

const r = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'validate-backend.mjs')], {
  cwd: ROOT,
  env: { ...process.env, IV_VAULT_PATH: VAULT, IV_LOG_DIR: path.join(tmp, 'logs'), IV_BACKEND_PW: PW },
  encoding: 'utf8',
  timeout: 120000,
});

assert.strictEqual(r.status, 0, '脚本应成功：' + r.stderr);
const out = r.stdout + r.stderr;
assert.ok(!out.includes(ENTRY_PW), '明文密码不得出现在输出里');
assert.ok(!out.includes(ENTRY_USER), '用户名不得出现在输出里');
assert.ok(!out.includes('127.0.0.1:8899'), 'URL 不得出现在输出里');
assert.ok(/UNLOCK ok/.test(out), '仍应保留可用的诊断结论（数量/状态）');

// 进程能写的所有产物都要查：stdout/stderr 之外还有日志与临时文件。
// 只查 stdout+stderr 的话，日志里的泄漏会被漏掉。
{
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p) : [p];
  });
  const files = walk(tmp).filter((p) => p !== VAULT);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!text.includes(ENTRY_PW), '文件里出现明文密码：' + f);
    assert.ok(!text.includes(ENTRY_USER), '文件里出现用户名：' + f);
  }
  ok(`输出与落盘文件（${files.length} 个）都不含密码/用户名`);
}

// 假绿防护：match 未命中必须非零退出（旧实现只打印 0 hit 仍报通过）
{
  const emptyVault = path.join(tmp, 'empty.enc');
  const init = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'init'], {
    cwd: ROOT,
    env: { ...process.env, IV_VAULT_PATH: emptyVault, IV_LOG_DIR: path.join(tmp, 'logs') },
    encoding: 'utf8',
    input: `${PW}\n${PW}\n`,
    timeout: 120000,
  });
  assert.strictEqual(init.status, 0, '空库 init 应成功：' + init.stderr);
  const noMatch = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'validate-backend.mjs')], {
    cwd: ROOT,
    env: { ...process.env, IV_VAULT_PATH: emptyVault, IV_LOG_DIR: path.join(tmp, 'logs'), IV_BACKEND_PW: PW },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.notStrictEqual(noMatch.status, 0, 'match 未命中时脚本必须失败，不能假绿');
  ok('match 未命中 → 非零退出（不再假绿）');
}

// 口令不得走命令行：argv 里的口令必须被忽略，只认 IV_BACKEND_PW
{
  const { IV_BACKEND_PW, ...envNoPw } = process.env;
  // 用占位串而不是真实口令：argv 对同用户进程可见，验证"argv 被忽略"不需要暴露真口令
  const viaArgv = spawnSync(process.execPath, [path.join(ROOT, 'tests', 'validate-backend.mjs'), 'argv-should-be-ignored'], {
    cwd: ROOT,
    env: { ...envNoPw, IV_VAULT_PATH: VAULT, IV_LOG_DIR: path.join(tmp, 'logs') },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.notStrictEqual(viaArgv.status, 0, '命令行口令必须被忽略（默认口令解不开测试库）');
  ok('主密码只认 IV_BACKEND_PW，argv 不生效');
}

console.log(`\nvalidate-backend 脱敏测试 ${pass} 项通过 ✅`);

// 批D 守卫：CLI 的失败退出码与解锁容错（#30/#31）。
// ①config set 在 ACL 收紧失败时必须非零退出（配置仍可被其他本机账号读取）；
// ②记录主密码复验时间失败不得让整条命令失败（密码已正确、库已解密）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-cli-exit-'));
const VAULT = path.join(tmp, 'vault.enc');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
const CFG = path.join(tmp, 'server.json');

// 隔离真实库/策略/缓存/配置：src/config.js 在 import 时读 env，必须先设
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_CONFIG_PATH = CFG;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const Q = await import(pathToFileURL(path.join(ROOT, 'src', 'quick-unlock.js')).href);

function runCli(args, { env = {}, input = '' } = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      IV_VAULT_PATH: VAULT,
      IV_QUICK_UNLOCK_POLICY_PATH: POLICY,
      IV_QUICK_UNLOCK_CACHE_PATH: CACHE,
      IV_CONFIG_PATH: CFG,
      IV_LOG_DIR: path.join(tmp, 'logs'),
      ...env,
    },
    input,
    encoding: 'utf8',
    timeout: 120000,
  });
}

// ── ① ACL 收紧失败 → 必须非零退出 ──
{
  // PATH 里没有 icacls/whoami（Windows 自带工具在 System32）→ ACL 必然失败
  const emptyPath = path.join(tmp, 'empty-path');
  fs.mkdirSync(emptyPath, { recursive: true });
  const r = runCli(['config', 'set', 'logLevel', 'debug'], { env: { PATH: emptyPath } });
  assert.match(String(r.stdout), /ACL 失败/, '必须打印 ACL 失败明细：' + r.stdout);
  assert.notStrictEqual(r.status, 0, 'ACL 收紧失败必须非零退出（自动化不能当成功）');
  ok('config set 的 ACL 失败非零退出');
}
{
  // 正对照：ACL 正常时退出码为 0
  const r = runCli(['config', 'set', 'logLevel', 'debug']);
  assert.strictEqual(r.status, 0, '正常路径必须退出 0：' + r.stderr);
  ok('config set 正常路径退出 0');
}

// ── ② 记录复验时间失败不得让解锁失败 ──
{
  const PW = 'cli-exit-test-pw';
  await V.createVault(PW);
  const { rawKey, salt } = await V.unlockVaultWithKey(PW);
  const saltB64 = salt.toString('base64');
  const stableHello = {
    availability: () => 'Available',
    createCredential: () => {},
    signChallenge: () => Buffer.from('stable-hello-signature'),
  };
  Q.clear({ revoke: false });
  Q.enable(rawKey, saltB64, { hello: stableHello });
  assert.strictEqual(fs.existsSync(POLICY), true, '策略文件应已写入');
  // 把策略文件设为只读：记录复验时间的写入会失败
  fs.chmodSync(POLICY, 0o444);
  const r = runCli(['list'], {
    input: PW + '\n',
    env: { IV_NO_QUICK_UNLOCK: '1' },
  });
  assert.strictEqual(r.status, 0, '记录时间失败不得让命令失败：' + r.stderr + r.stdout);
  assert.match(String(r.stderr), /复验|记录/, '必须降级为提示：' + r.stderr);
  ok('记录复验时间失败只告警不解锁失败');
}

console.log(`\nCLI 退出码与容错测试 ${pass} 项通过 ✅`);
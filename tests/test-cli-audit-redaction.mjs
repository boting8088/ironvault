// 命令审计日志不得包含参数（路径、标题、配置值都可能涉密）。
// 真跑一次 `iv config set`，断言日志里只有「config set」，没有键名与值。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-audit-log-'));
process.env.IV_CONFIG_PATH = path.join(tmp, 'server.json');
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');
// 其余运行期配置文件也要隔离，否则 config set 后的 ACL 收紧会碰到真实文件
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'quick-unlock-policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'quick-unlock-cache.json');
process.env.IV_SECOND_FACTOR_PATH = path.join(tmp, 'second-factor.json');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'config', 'set', 'logLevel', 'debug'], {
  cwd: ROOT,
  env: process.env,
  encoding: 'utf8',
  timeout: 60000,
});
assert.strictEqual(r.status, 0, 'config set 应成功：' + r.stderr);

const logDir = path.join(tmp, 'logs');
const logFile = fs.readdirSync(logDir).find((f) => f.endsWith('.log'));
assert.ok(logFile, '应生成 CLI 日志');
const text = fs.readFileSync(path.join(logDir, logFile), 'utf8');

// 只针对「执行命令」这一行：另一行「配置变更」按设计会记录键与旧/新值
const cmdLines = text.split(/\r?\n/).filter((l) => l.includes('执行命令'));
assert.strictEqual(cmdLines.length, 1, '应恰好记录一条命令事件');
const line = cmdLines[0];
assert.match(line, /config set/, '应保留命令与子命令');
assert.doesNotMatch(line, /logLevel/, '命令审计不得包含配置键名');
assert.doesNotMatch(line, /debug/, '命令审计不得包含配置值');

console.log('  ✓ 命令审计只记 command + subcommand，不记参数');

// ── ② 配置变更日志：vaultPath 的值不得落盘 ──
{
  const secretDir = 'secret-vault-dir';
  const secretPath = path.join(tmp, secretDir, 'my-vault.enc');
  const r2 = spawnSync(process.execPath, [
    path.join(ROOT, 'src', 'cli.js'), 'config', 'set', 'vaultPath', secretPath, '--yes',
  ], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r2.status, 0, 'config set vaultPath 应成功：' + r2.stderr);

  const text2 = fs.readFileSync(path.join(logDir, logFile), 'utf8');
  assert.match(text2, /vaultPath/, '应记录变更的是哪个键');
  assert.doesNotMatch(text2, new RegExp(secretDir), '配置变更日志不得包含 vaultPath 的值');
  assert.doesNotMatch(text2, /my-vault\.enc/, '配置变更日志不得包含路径片段');
  console.log('  ✓ 配置变更日志对 vaultPath 脱敏');
}

console.log('\n命令审计脱敏测试 2 项通过 ✅');

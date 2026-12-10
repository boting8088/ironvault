// CLI 过期支持：add 默认/参数、edit 设置/清除、list 过期列、get 过期状态、audit 检测
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-cli-expiry-'));
const VAULT = path.join(tmp, 'vault.enc');
const CONFIG = path.join(tmp, 'server.json');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
const SF = path.join(tmp, 'second-factor.json');
const LOGS = path.join(tmp, 'logs');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_CONFIG_PATH = CONFIG;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_SECOND_FACTOR_PATH = SF;
process.env.IV_LOG_DIR = LOGS;
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const PW = 'cli-expiry-test-pw';
await V.createVault(PW);
fs.writeFileSync(CONFIG, JSON.stringify({ defaultExpiryDays: 30 }, null, 2));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

function runCli(args, input) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    env: { ...process.env },
    encoding: 'utf8',
    input,
    timeout: 120000,
  });
  // spawn 失败/被信号杀掉时 status 为 null，不显式抛错会让后续断言读到 undefined 而误判
  if (r.error) throw new Error('启动 CLI 失败: ' + r.error.message);
  if (r.signal) throw new Error('CLI 被信号终止: ' + r.signal);
  return r;
}

const addInput = (user) => `${PW}\n${user}\npass-${user}\nhttps://example.com\nnote-${user}\n`;
const blankLines = (n) => '\n'.repeat(n);

const addA = runCli(['add', 'EntryA', '--expires-days', '10'], addInput('a'));
assert.strictEqual(addA.status, 0, addA.stderr + addA.stdout);
const getA = runCli(['get', 'EntryA'], `${PW}\n`);
assert.strictEqual(getA.status, 0, getA.stderr);
assert.match(getA.stdout, /10 天后/);
ok('add --expires-days 写入并 get 显示');

const addB = runCli(['add', 'EntryB'], addInput('b'));
assert.strictEqual(addB.status, 0, addB.stderr + addB.stdout);
const getB = runCli(['get', 'EntryB'], `${PW}\n`);
assert.match(getB.stdout, /30 天后/);
ok('add 默认套用 defaultExpiryDays');

const addC = runCli(['add', 'EntryC', '--no-expiry'], addInput('c'));
assert.strictEqual(addC.status, 0, addC.stderr + addC.stdout);
const getC = runCli(['get', 'EntryC'], `${PW}\n`);
assert.match(getC.stdout, /永不过期/);
ok('add --no-expiry 覆盖默认');

const list1 = runCli(['list'], `${PW}\n`);
assert.strictEqual(list1.status, 0, list1.stderr);
assert.match(list1.stdout, /过期/);
assert.match(list1.stdout, /EntryA/);
assert.match(list1.stdout, /10 天/);
assert.match(list1.stdout, /EntryB/);
assert.match(list1.stdout, /30 天/);
assert.match(list1.stdout, /EntryC/);
ok('list 显示过期列');

// edit：8 个提示（标题/用户名/密码/网址/备注/AutoType/窗口/过期）
const editA = runCli(['edit', 'EntryA'], `${PW}\n${blankLines(7)}20\n`);
assert.strictEqual(editA.status, 0, editA.stderr + editA.stdout);
const getA2 = runCli(['get', 'EntryA'], `${PW}\n`);
assert.match(getA2.stdout, /20 天后/);
ok('edit 设置过期天数');

const editB = runCli(['edit', 'EntryB'], `${PW}\n${blankLines(7)}-\n`);
assert.strictEqual(editB.status, 0, editB.stderr + editB.stdout);
const getB2 = runCli(['get', 'EntryB'], `${PW}\n`);
assert.match(getB2.stdout, /永不过期/);
ok('edit 清除过期');

const addD = runCli(['add', 'EntryD', '--expires-days', '0'], addInput('d'));
assert.strictEqual(addD.status, 0, addD.stderr + addD.stdout);
const list2 = runCli(['list'], `${PW}\n`);
assert.match(list2.stdout, /EntryD/);
assert.match(list2.stdout, /已过期/);
const audit = runCli(['audit'], `${PW}\n`);
assert.strictEqual(audit.status, 0, audit.stderr);
assert.match(audit.stdout, /已过期\s+1 条/);
ok('audit 检测已过期');

// Quick Unlock 策略已启用但无密封缓存：只读命令应回退主密码并可正常执行
fs.writeFileSync(POLICY, JSON.stringify({
  v: 1, enabled: true, masterReauthDays: 7, lastMasterUnlockAt: 0, updatedAt: Date.now(),
}, null, 2));
const fallback = runCli(['list'], `${PW}\n`);
assert.strictEqual(fallback.status, 0, fallback.stderr + fallback.stdout);
assert.match(fallback.stderr, /快速解锁不可用/);
assert.match(fallback.stdout, /EntryA/);
const prevNoQuick = process.env.IV_NO_QUICK_UNLOCK;
process.env.IV_NO_QUICK_UNLOCK = '1';
const forced = runCli(['list'], `${PW}\n`);
if (prevNoQuick === undefined) delete process.env.IV_NO_QUICK_UNLOCK; else process.env.IV_NO_QUICK_UNLOCK = prevNoQuick;
assert.strictEqual(forced.status, 0, forced.stderr + forced.stdout);
assert.doesNotMatch(forced.stderr, /快速解锁不可用/);
fs.rmSync(POLICY, { force: true });
ok('Quick Unlock 无缓存时回退主密码，IV_NO_QUICK_UNLOCK 可强制主密码');

console.log(`\nCLI 过期支持测试 ${pass} 项通过 ✅`);

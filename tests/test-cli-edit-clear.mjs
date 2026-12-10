// iv edit：可选字段用 `-` 清除（D-01 回归）
// README 承诺「回车保留原值，`-` 清除可选字段」。本测试锁定：
// 用户名 / 网址 / 备注 这三个可选文本字段必须支持 `-` 清除（此前会被写成字面量 "-"），
// 同时回车仍保留原值，标题与密码不受 `-` 影响。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-cli-edit-clear-'));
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
process.env.IV_NO_QUICK_UNLOCK = '1';
process.env.IV_AHK_NO_RESTART = '1';
process.env.IV_HOTKEY_MAP_PATH = path.join(tmp, 'hotkeys.txt');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const PW = 'cli-edit-clear-test-pw';
await V.createVault(PW);
fs.writeFileSync(CONFIG, JSON.stringify({}, null, 2));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

function runCli(args, input) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    env: { ...process.env },
    encoding: 'utf8',
    input,
    timeout: 120000,
  });
  if (r.error) throw new Error('启动 CLI 失败: ' + r.error.message);
  if (r.signal) throw new Error('CLI 被信号终止: ' + r.signal);
  return r;
}

const field = (stdout, name) => {
  // 静默密码提示（"主密码: "）无换行，会与第一行输出同处一行，先剥掉再按行匹配
  const clean = stdout.replace(/^主密码: /, '');
  const m = clean.match(new RegExp('^' + name + ': (.*)$', 'm'));
  return m ? m[1].trim() : null;
};

// 预置条目：用户名/网址/备注 均有值
const added = runCli(['add', '条目L', '--no-hotkey', '--no-expiry'],
  `${PW}\nu1\nPw1!2026\nhttps://a.example.com\nnote-1\n`);
assert.strictEqual(added.status, 0, 'add 应成功: ' + added.stderr);

const base = runCli(['get', '条目L'], `${PW}\n`);
assert.strictEqual(field(base.stdout, '用户名'), 'u1');
assert.strictEqual(field(base.stdout, '网址'), 'https://a.example.com');
assert.strictEqual(field(base.stdout, '备注'), 'note-1');
ok('预置条目三个可选字段均有值');

// ① 全部回车：保留原值
// edit 提示顺序：主密码 / 标题 / 用户名 / 密码 / 网址 / 备注 / autotype / 窗口标题 / 过期
const e1 = runCli(['edit', '条目L'], `${PW}\n${'\n'.repeat(8)}`);
assert.strictEqual(e1.status, 0, 'edit(回车) 应成功: ' + e1.stderr);
const afterKeep = runCli(['get', '条目L'], `${PW}\n`);
assert.strictEqual(field(afterKeep.stdout, '用户名'), 'u1', '回车应保留用户名');
assert.strictEqual(field(afterKeep.stdout, '网址'), 'https://a.example.com', '回车应保留网址');
assert.strictEqual(field(afterKeep.stdout, '备注'), 'note-1', '回车应保留备注');
ok('回车保留原值（用户名/网址/备注）');

// ② 用户名/网址/备注 输入 `-`：清除为空
const e2 = runCli(['edit', '条目L'], `${PW}\n\n-\n\n-\n-\n\n\n\n`);
assert.strictEqual(e2.status, 0, 'edit(-) 应成功: ' + e2.stderr);
const afterClear = runCli(['get', '条目L'], `${PW}\n`);
assert.strictEqual(field(afterClear.stdout, '用户名'), '(空)', '`-` 应清除用户名');
assert.strictEqual(field(afterClear.stdout, '网址'), '(空)', '`-` 应清除网址');
assert.strictEqual(field(afterClear.stdout, '备注'), '(空)', '`-` 应清除备注');
ok('`-` 清除用户名/网址/备注');

// ③ 清除后不得写成字面量 "-"（回归点）
const dumped = runCli(['get', '条目L'], `${PW}\n`).stdout;
assert.ok(!/^用户名: -$/m.test(dumped), '用户名不得被写成字面量 "-"');
assert.ok(!/^网址: -$/m.test(dumped), '网址不得被写成字面量 "-"');
assert.ok(!/^备注: -$/m.test(dumped), '备注不得被写成字面量 "-"');
ok('清除结果不是字面量 "-"');

// ④ 标题与密码不受 `-` 影响
const e3 = runCli(['edit', '条目L'], `${PW}\n\n\n\n\n\n\n\n\n`);
assert.strictEqual(e3.status, 0);
const afterNoop = runCli(['get', '条目L'], `${PW}\n`);
assert.strictEqual(field(afterNoop.stdout, '标题'), '条目L', '标题应保持');
assert.strictEqual(field(afterNoop.stdout, '密码'), 'Pw1!2026', '密码应保持');
ok('标题与密码不受影响');

// ⑤ 清除后再用 `-` 幂等（仍是空）
const e4 = runCli(['edit', '条目L'], `${PW}\n\n-\n\n-\n-\n\n\n\n`);
assert.strictEqual(e4.status, 0);
const afterTwice = runCli(['get', '条目L'], `${PW}\n`);
assert.strictEqual(field(afterTwice.stdout, '备注'), '(空)');
ok('重复 `-` 幂等');

console.log(`\niv edit 可选字段清除测试 ${pass} 项通过 ✅`);

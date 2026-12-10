// iv hotkeys 子命令与 iv add/del 热键集成（隔离测试库，不重启真实 AHK）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-hotkeys-cli-'));
const VAULT = path.join(tmp, 'vault.enc');
const MAP = path.join(tmp, 'hotkeys.txt');
const EMPTY_AHK = path.join(tmp, 'empty.ahk');
fs.writeFileSync(EMPTY_AHK, '; no legacy hotkeys\n', 'utf8');
const ENV = {
  ...process.env,
  IV_VAULT_PATH: VAULT,
  IV_HOTKEY_MAP_PATH: MAP,
  IV_CONFIG_PATH: path.join(tmp, 'server.json'),
  IV_LOG_DIR: path.join(tmp, 'logs'),
  IV_NO_QUICK_UNLOCK: '1',
  IV_AHK_NO_RESTART: '1',
  IV_AHK_SCRIPT_PATH: EMPTY_AHK,
  IV_SECOND_FACTOR_PATH: path.join(tmp, 'sf.json'),
  IV_QUICK_UNLOCK_POLICY_PATH: path.join(tmp, 'policy.json'),
  IV_QUICK_UNLOCK_CACHE_PATH: path.join(tmp, 'cache.json'),
};
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_HOTKEY_MAP_PATH = MAP;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const PW = 'hotkeys-cli-pw';
await V.createVault(PW);
await V.saveEntries(PW, [
  { id: 'e-with-title', title: 'WithTitle', username: 'u', password: 'p', url: 'https://example.com', note: '', windowTitle: 'Example', created: Date.now() },
  { id: 'e-no-title', title: 'NoTitle', username: 'u', password: 'p', url: 'https://example.org', note: '', created: Date.now() },
]);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const run = (args, input = '') => spawnSync(process.execPath, [CLI, ...args], {
  cwd: ROOT, env: ENV, encoding: 'utf8', input, timeout: 30000,
});
const readMap = () => fs.existsSync(MAP)
  ? fs.readFileSync(MAP, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'))
  : [];

// ① list 默认不解锁，空映射
{
  const r = run(['hotkeys', 'list', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepStrictEqual(j.rows, []);
  ok('list 空映射不解锁');
}

// ② set 有 windowTitle 的条目
{
  const r = run(['hotkeys', 'set', 'WithTitle', 'Ctrl+Alt+G'], `${PW}\n`);
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  assert.deepStrictEqual(readMap(), [['^!g', 'e-with-title']]);
  const list = JSON.parse(run(['hotkeys', 'list', '--json']).stdout);
  assert.strictEqual(list.rows[0].entryId, 'e-with-title');
  assert.strictEqual(list.rows[0].human, 'Ctrl+Alt+G');
  ok('set 写入映射并可查询');
}

// ③ set 缺 windowTitle 拒绝
{
  const r = run(['hotkeys', 'set', 'NoTitle', 'Ctrl+Alt+N'], `${PW}\n`);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /windowTitle/);
  ok('缺 windowTitle 拒绝绑定');
}

// ④ 组合冲突拒绝
{
  const r = run(['hotkeys', 'set', 'NoTitle', 'Ctrl+Alt+G'], `${PW}\n`);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /占用|windowTitle/);
  ok('冲突/缺标题拒绝');
}

// ⑤ remove --combo 不解锁
{
  const r = run(['hotkeys', 'remove', '--combo', 'Ctrl+Alt+G']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(readMap(), []);
  ok('remove --combo 删除映射');
}

// ⑥ iv add 默认生成热键
{
  const r = run(
    ['add', 'AddedEntry', '--window-title', 'AddedWindow', '--hotkey', 'Ctrl+Alt+T', '--no-expiry'],
    `${PW}\nuser\npass\nhttps://added.example\nnote\n`
  );
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  const rows = readMap();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][0], '^!t');
  ok('iv add 生成热键映射');
}

// ⑦ iv del 同步删除映射
{
  const r = run(['del', 'AddedEntry'], `${PW}\ny\n`);
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  assert.deepStrictEqual(readMap(), []);
  ok('iv del 同步删除映射');
}

// ⑧ prune 清理失效 ID
{
  fs.writeFileSync(MAP, '# test\n^!x\tghost-id\n', 'utf8');
  const r = run(['hotkeys', 'prune'], `${PW}\n`);
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  assert.deepStrictEqual(readMap(), []);
  ok('prune 清理失效映射');
}

// ⑨ autostart status 只读
{
  const r = run(['hotkeys', 'autostart', 'status', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(typeof j.enabled === 'boolean');
  ok('autostart status 只读');
}

console.log(`\nhotkeys CLI 测试 ${pass} 项通过 ✅`);

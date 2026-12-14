// iv config 配置存储测试：有效值/来源、JSONC 重写、备份、只读、reauthDays、ACL、CLI 契约
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-config-store-'));
const SERVER = path.join(tmp, 'server.json');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
const SF = path.join(tmp, 'second-factor.json');
const LOGS = path.join(tmp, 'logs');
const VAULT = path.join(tmp, 'vault.enc');
process.env.IV_CONFIG_PATH = SERVER;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_SECOND_FACTOR_PATH = SF;
process.env.IV_LOG_DIR = LOGS;
process.env.IV_VAULT_PATH = VAULT;
for (const k of ['IV_LOG_LEVEL', 'IV_LOG_MAX_FILES', 'IV_CLIPBOARD_CLEAR_MS', 'IV_EXTENSION_ID', 'IV_AUTO_FILL', 'IV_AUTO_SUBMIT', 'IV_AUTO_LOCK_MINUTES', 'IV_DEFAULT_EXPIRY_DAYS', 'IV_QUICK_UNLOCK_REAUTH_DAYS']) delete process.env[k];
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const CS = await import(pathToFileURL(path.join(ROOT, 'src', 'config-store.js')).href);
const Q = await import(pathToFileURL(path.join(ROOT, 'src', 'quick-unlock.js')).href);
const U = await import(pathToFileURL(path.join(ROOT, 'src', 'util.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

const rows = CS.listConfig();
const map = Object.fromEntries(rows.map((r) => [r.key, r]));
assert.strictEqual(map.logLevel.value, 'info');
assert.strictEqual(map.logLevel.source, 'default');
assert.strictEqual(map.logMaxFiles.value, 30);
assert.strictEqual(map.clipboardClearMs.value, 15000);
assert.strictEqual(map.autoFill.value, false);
assert.strictEqual(map.autoSubmit.value, false);
assert.strictEqual(map.autoSubmit.source, 'default');
assert.strictEqual(map.vaultPath.effect, '下一条 iv 命令 / 扩展重载后');
assert.strictEqual(map.logLevel.effect, '下一条 iv 命令 / 扩展重载后');
assert.strictEqual(map.autoFill.effect, '≤1 分钟（扩展后台自动刷新）');
assert.strictEqual(map.autoLockMinutes.value, 5);
assert.strictEqual(map.autoLockMinutes.effect, '≤1 分钟（扩展后台自动刷新）');
assert.strictEqual(map.defaultExpiryDays.value, 0);
assert.strictEqual(map.defaultExpiryDays.effect, '下次 iv add / popup 新建或保存');
assert.strictEqual(map['quickUnlock.reauthDays'].value, 7);
assert.strictEqual(map['quickUnlock.reauthDays'].effect, '立即（每次解锁/状态查询现读）');
assert.strictEqual(map['quickUnlock.reauthDays'].source, 'default');
assert.strictEqual(map['quickUnlock.enabled'], undefined);
assert.strictEqual(map.extensionId, undefined);
for (const r of rows) assert.ok(r.description, r.key + ' 缺少字段说明');
assert.strictEqual(map.vaultPath.description, '保险库文件路径');
assert.strictEqual(map['quickUnlock.reauthDays'].description, '主密码复验周期（天，0=关闭）');
ok('list 默认值与来源');

// env 覆盖：三项扩展设置与非法值回退
process.env.IV_AUTO_FILL = '1';
process.env.IV_AUTO_LOCK_MINUTES = '20';
process.env.IV_DEFAULT_EXPIRY_DAYS = '45';
{
  const envRows = Object.fromEntries(CS.listConfig().map((r) => [r.key, r]));
  assert.strictEqual(envRows.autoFill.value, true);
  assert.strictEqual(envRows.autoFill.source, 'env IV_AUTO_FILL');
  assert.strictEqual(envRows.autoLockMinutes.value, 20);
  assert.strictEqual(envRows.autoLockMinutes.source, 'env IV_AUTO_LOCK_MINUTES');
  assert.strictEqual(envRows.defaultExpiryDays.value, 45);
  assert.strictEqual(envRows.defaultExpiryDays.source, 'env IV_DEFAULT_EXPIRY_DAYS');
  const appEnv = CS.getAppSettings();
  assert.strictEqual(appEnv.values.autoFill, true);
  assert.strictEqual(appEnv.values.autoLockMinutes, 20);
  assert.strictEqual(appEnv.values.defaultExpiryDays, 45);

  process.env.IV_AUTO_FILL = 'yes';
  const invalid = CS.getConfig('autoFill');
  assert.strictEqual(invalid.value, false);
  assert.strictEqual(invalid.source, 'default');
  assert.match(invalid.note, /IV_AUTO_FILL 值非法/);
}
delete process.env.IV_AUTO_FILL;
delete process.env.IV_AUTO_LOCK_MINUTES;
delete process.env.IV_DEFAULT_EXPIRY_DAYS;
ok('扩展三项 env 覆盖与非法值回退');

const first = CS.setConfig('logLevel', 'debug');
assert.strictEqual(first.oldValue, 'info');
assert.strictEqual(first.newValue, 'debug');
assert.strictEqual(first.backupPath, '');
assert.strictEqual(CS.getConfig('logLevel').value, 'debug');
assert.strictEqual(CS.getConfig('logLevel').source, 'config/server.json');
assert.ok(fs.existsSync(SERVER));
ok('set server 键并创建 server.json');

const second = CS.setConfig('logMaxFiles', '14');
assert.strictEqual(second.newValue, 14);
assert.strictEqual(second.backupPath, SERVER + '.bak');
assert.ok(fs.existsSync(SERVER + '.bak'));
assert.ok(fs.readFileSync(SERVER + '.bak', 'utf8').includes('"logLevel": "debug"'));
ok('写前备份 server.json.bak');

assert.throws(() => CS.setConfig('logLevel', 'verbose'), /仅支持/);
assert.throws(() => CS.setConfig('quickUnlock.enabled', 'true'), /未知配置键/);
assert.throws(() => CS.setConfig('extensionId', 'abc'), /未知配置键/);
assert.throws(() => CS.setConfig('nope', '1'), /未知配置键/);
ok('非法值与未知键拒绝');

const reauth = CS.setConfig('quickUnlock.reauthDays', '30');
assert.strictEqual(reauth.oldValue, 7);
assert.strictEqual(reauth.newValue, 30);
assert.strictEqual(reauth.file, POLICY);
assert.strictEqual(Q.reauthInfo().masterReauthDays, 30);
assert.strictEqual(CS.getConfig('quickUnlock.reauthDays').source, 'config/quick-unlock-policy.json');
assert.throws(() => CS.setConfig('quickUnlock.reauthDays', '-1'), /最小为 0/);
assert.throws(() => CS.setConfig('quickUnlock.reauthDays', '366'), /最大为 365/);
ok('reauthDays 写 policy 并校验范围');

// reauthDays env 覆盖：list/get 与写入提示，删除 env 后回落到文件值
process.env.IV_QUICK_UNLOCK_REAUTH_DAYS = '3';
{
  const envReauth = CS.getConfig('quickUnlock.reauthDays');
  assert.strictEqual(envReauth.value, 3);
  assert.strictEqual(envReauth.source, 'env IV_QUICK_UNLOCK_REAUTH_DAYS');
  assert.strictEqual(Q.reauthInfo().masterReauthDays, 3);
  const envSet = CS.setConfig('quickUnlock.reauthDays', '40');
  assert.strictEqual(envSet.envOverride, 'IV_QUICK_UNLOCK_REAUTH_DAYS');
  assert.strictEqual(envSet.oldValue, 3);
  assert.strictEqual(envSet.newValue, 40);
  assert.strictEqual(CS.getConfig('quickUnlock.reauthDays').value, 3, 'env 应继续覆盖文件值');

  process.env.IV_QUICK_UNLOCK_REAUTH_DAYS = 'abc';
  const invalidEnv = CS.getConfig('quickUnlock.reauthDays');
  assert.strictEqual(invalidEnv.value, 40);
  assert.strictEqual(invalidEnv.source, 'config/quick-unlock-policy.json');
  assert.match(invalidEnv.note, /IV_QUICK_UNLOCK_REAUTH_DAYS 值非法/);
}
delete process.env.IV_QUICK_UNLOCK_REAUTH_DAYS;
assert.strictEqual(CS.getConfig('quickUnlock.reauthDays').value, 40);
CS.setConfig('quickUnlock.reauthDays', '30');
ok('reauthDays env 覆盖与非法值回退');

assert.throws(() => CS.setConfig('autoFill', 'yes'), /true\/false/);
assert.throws(() => CS.setConfig('autoLockMinutes', '241'), /最大为 240/);
assert.throws(() => CS.setConfig('defaultExpiryDays', '3651'), /最大为 3650/);
const app = CS.setAppSettings({ autoFill: true, autoLockMinutes: 10, defaultExpiryDays: 30 });
assert.strictEqual(app.values.autoFill, true);
assert.strictEqual(app.values.autoLockMinutes, 10);
assert.strictEqual(app.values.defaultExpiryDays, 30);
assert.strictEqual(app.sources.autoFill, 'config/server.json');
assert.ok(fs.existsSync(SERVER + '.bak'));
assert.strictEqual(CS.getConfig('autoFill').value, true);
ok('扩展设置写入共享配置');

const app2 = CS.setAppSettings({ autoSubmit: true });
assert.strictEqual(app2.values.autoSubmit, true);
assert.strictEqual(CS.getConfig('autoSubmit').value, true);
assert.throws(() => CS.setConfig('autoSubmit', 'yes'), /true\/false/);
ok('填充后自动登录开关：默认关闭、可写、非法值拒绝');

fs.writeFileSync(VAULT, JSON.stringify({ kdf: { salt: 'AAAA' }, nonce: 'AAAA', data: 'AAAA' }));
const vaultSet = CS.setConfig('vaultPath', VAULT);
assert.strictEqual(vaultSet.envOverride, 'IV_VAULT_PATH');
assert.strictEqual(vaultSet.warning, '');
assert.strictEqual(CS.getConfig('vaultPath').value, path.resolve(VAULT));
assert.ok(fs.readFileSync(SERVER, 'utf8').includes(vaultSet.newValue.replace(/\\/g, '/').split('/').pop()));
ok('vaultPath 校验与 env 覆盖提示');

if (process.platform === 'win32') {
  assert.ok(vaultSet.acl.length > 0);
  // 全 skipped 意味着 ACL 收紧被静默跳过（如 principal 解析失败），那样等于没生效
  assert.ok(vaultSet.acl.some((a) => a.ok), '至少应有一条 ACL 真的收紧（全 skipped 视为未生效）: ' + JSON.stringify(vaultSet.acl));
  const skippedAcl = vaultSet.acl.filter((a) => a.skipped);
  if (skippedAcl.length) console.log('  · 有 ' + skippedAcl.length + ' 条 ACL 被跳过:', JSON.stringify(skippedAcl.slice(0, 3)));
  ok('ACL 收紧在当前用户（Windows，至少一条已生效）');
} else {
  assert.ok(vaultSet.acl.every((a) => a.skipped));
  ok('非 Windows 跳过 ACL');
}

const env = { ...process.env };
const cli = path.join(ROOT, 'src', 'cli.js');
const list = spawnSync(process.execPath, [cli, 'config', 'list', '--json'], { cwd: ROOT, env, encoding: 'utf8' });
assert.strictEqual(list.status, 0, list.stderr);
const listJson = JSON.parse(list.stdout);
assert.ok(listJson.some((r) => r.key === 'quickUnlock.reauthDays' && r.value === 30));
assert.ok(listJson.some((r) => r.key === 'autoFill' && r.value === true));
assert.ok(listJson.every((r) => typeof r.description === 'string' && r.description.length > 0));

const set = spawnSync(process.execPath, [cli, 'config', 'set', 'clipboardClearMs', '20000'], { cwd: ROOT, env, encoding: 'utf8' });
assert.strictEqual(set.status, 0, set.stderr);
assert.match(set.stdout, /clipboardClearMs: 15000 -> 20000/);

const getRemoved = spawnSync(process.execPath, [cli, 'config', 'get', 'clipboardClearMs'], { cwd: ROOT, env, encoding: 'utf8' });
assert.notStrictEqual(getRemoved.status, 0, 'config get 已移除，应失败');
assert.match(getRemoved.stderr + getRemoved.stdout, /用法: iv config/);

const ro = spawnSync(process.execPath, [cli, 'config', 'set', 'extensionId', 'abc'], { cwd: ROOT, env, encoding: 'utf8' });
assert.strictEqual(ro.status, 1);
assert.match(ro.stderr + ro.stdout, /未知配置键/);

const help = spawnSync(process.execPath, [cli, 'help'], { cwd: ROOT, env, encoding: 'utf8' });
assert.strictEqual(help.status, 0, help.stderr);
for (const group of ['保险库', '条目', '导入导出', '安全解锁', '状态与配置']) {
  assert.match(help.stdout, new RegExp(group));
}
assert.doesNotMatch(help.stdout, /rekey/);
assert.doesNotMatch(help.stdout, /--reauth-days/);
assert.doesNotMatch(help.stdout, /2fa status|quick-unlock status|host status/);
assert.doesNotMatch(help.stdout, /<[^>\n]*\|[^>\n]*>/, '子命令不应合并成一行');
assert.match(help.stdout, /--history: 追加显示密码历史/);
assert.match(help.stdout, /--expires-days N: N 天后过期/);
assert.match(help.stdout, /--breach: 追加 HIBP/);
assert.match(help.stdout, /\[标题\]: 可省略/);
assert.doesNotMatch(help.stdout, /^  help\s/m, 'help 命令不应出现在帮助列表');
const helpRows = help.stdout
  .split(/\r?\n/)
  .map((line) => line.match(/^(  \S.*?)\s{2,}(\S.*)$/))
  .filter(Boolean);
assert.strictEqual(helpRows.length, 25, '帮助命令行数');
const columns = helpRows.map((m) => U.displayWidth(m[0].slice(0, m[0].length - m[2].length)));
assert.ok(columns.every((w) => w === columns[0]), '帮助列未对齐: ' + JSON.stringify(columns));
const descCol = columns[0];
const paramLines = help.stdout.split(/\r?\n/).filter((line) => {
  const m = line.match(/^( +)\S/);
  return m && m[1].length === descCol;
});
assert.ok(paramLines.length >= 20, '参数行数不足或未放在说明列: ' + paramLines.length);
ok('CLI 帮助分组且按显示宽度对齐');

const logFiles = fs.readdirSync(LOGS).filter((f) => f.startsWith('cli-'));
const logText = logFiles.map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('\n');
assert.match(logText, /配置变更/);
assert.match(logText, /clipboardClearMs/);
ok('config set 变更日志落盘');

console.log(`\nconfig-store 测试 ${pass} 项通过 ✅`);

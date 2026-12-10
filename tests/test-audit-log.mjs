// 审计日志测试（grill 七项决策：档2 / 落点A / 保留30天 / 注入B / 两层C / start-exit / 共享钩子C）。
// 判据：①钩子未设置 no-op；②vault 6 个写函数各产生 vault.write（rev 链正确）；
// ③engine 产生 unlock/unlock-fail/lock/vault.op；④明文密码/用户名/标题/域名绝不入日志；
// ⑤CLI 真实子进程 → logs/cli-*.log 有 vault.write + vault.op；
// ⑥宿主真实子进程 → logs/host-*.log 有 host.start/vault.unlock/vault.write/vault.op/host.exit；
// ⑦接线契约（宿主/CLI/启动器都设了钩子）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const href = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

// 隔离真实库/配置/日志（config.js 在 import 时读 env，必须先设）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-audit-'));
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');
process.env.IV_CONFIG_PATH = path.join(tmp, 'server.json');
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.env.IV_QUICK_UNLOCK_POLICY_PATH = path.join(tmp, 'policy.json');
process.env.IV_QUICK_UNLOCK_CACHE_PATH = path.join(tmp, 'cache.json');
process.env.IV_SECOND_FACTOR_PATH = path.join(tmp, 'second-factor.json');
process.env.IV_HOTKEY_MAP_PATH = path.join(tmp, 'hotkeys.txt');
process.env.IV_NO_QUICK_UNLOCK = '1';
process.env.IV_AHK_NO_RESTART = '1';

const A = await import(href('src/audit-log.js'));
const V = await import(href('src/vault.js'));
const E = await import(href('src/engine.js'));

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
let events = [];
const allEvents = [];
const collect = (e) => { events.push(e); allEvents.push(e); };

// ── ① 钩子基础：未设置 no-op；设置后带 event/proc/pid ──
{
  A.setAudit(null);
  assert.strictEqual(A.hasAudit(), false);
  A.audit('vault.write', { fn: 'x' }); // 不得抛错
  A.setAudit(collect, 'test');
  assert.strictEqual(A.hasAudit(), true);
  A.audit('probe', { a: 1 });
  const e = events.pop();
  assert.strictEqual(e.event, 'probe');
  assert.strictEqual(e.proc, 'test');
  assert.strictEqual(e.pid, process.pid);
  assert.strictEqual(e.a, 1);
  ok('钩子未设置 no-op，设置后带 event/proc/pid');
}

// ── ② vault 6 个写函数各产生 vault.write，rev 链正确 ──
const PW = 'audit-test-pw-1';
const PW2 = 'audit-test-pw-2';
{
  events = [];
  A.setAudit(collect, 'test');
  await V.createVault(PW);
  const u = await V.unlockVaultWithKey(PW);
  const entries = [{ id: V.newId(), title: '审计测试站点', username: 'audituser', password: 'AuditPw!2026', url: 'https://audit.example.com', note: 'n', created: Date.now() }];
  await V.saveEntries(PW, entries);
  await V.saveEntriesAtomic(u.salt, u.aesKey, entries);
  await V.changeMasterPassword(PW, PW2);
  const secret = randomBytes(32);
  await V.enableSecondFactor(PW2, secret);
  await V.disableSecondFactor(PW2, secret);
  const writes = events.filter((e) => e.event === 'vault.write');
  const fns = writes.map((e) => e.fn);
  for (const fn of ['createVault', 'saveEntries', 'saveEntriesAtomic', 'changeMasterPassword', 'enableSecondFactor', 'disableSecondFactor']) {
    assert.ok(fns.includes(fn), `缺少 ${fn} 的 vault.write 审计行`);
  }
  assert.strictEqual(writes.length, 6, '六个写函数应各产生一行，实际 ' + writes.length);
  const revs = writes.map((e) => e.revTo);
  assert.deepStrictEqual(revs, [1, 2, 3, 4, 5, 6], 'rev 链应为 1..6，实际 ' + JSON.stringify(revs));
  for (const w of writes) {
    assert.strictEqual(w.ok, true);
    assert.strictEqual(typeof w.pid, 'number');
    assert.strictEqual(w.proc, 'test');
  }
  ok('vault 六个写函数全覆盖且 rev 链正确');
}

// ── ③ engine：unlock / unlock-fail / lock / vault.op ──
{
  events = [];
  const eng = E.createEngine({ audit: collect, proc: 'test' });
  await eng.unlock(PW2);
  assert.ok(events.some((e) => e.event === 'vault.unlock' && e.ok === true), '解锁成功应有 vault.unlock ok:true');
  const added = await eng.add({ title: '引擎站点', username: 'enguser', passwordForEntry: 'EngPw!2026', url: 'https://engine.example.com' });
  assert.ok(events.some((e) => e.event === 'vault.op' && e.action === 'added' && e.entryId === added.entry.id), 'add 应有 vault.op action=added');
  await eng.add({ title: '引擎站点', username: 'enguser', passwordForEntry: 'EngPw!2027', url: 'https://engine.example.com' });
  assert.ok(events.some((e) => e.event === 'vault.op' && e.action === 'updated'), '改密应有 vault.op action=updated');
  await eng.setExpiry({ id: added.entry.id, expiresInDays: 30 });
  assert.ok(events.some((e) => e.event === 'vault.op' && e.action === 'set-expiry'), 'setExpiry 应有 vault.op');
  eng.lock();
  assert.ok(events.some((e) => e.event === 'vault.lock'), 'lock 应有 vault.lock');
  const engBad = E.createEngine({ audit: collect, proc: 'test' });
  await assert.rejects(() => engBad.unlock('wrong-password'));
  assert.ok(events.some((e) => e.event === 'vault.unlock' && e.ok === false), '解锁失败应有 vault.unlock ok:false');
  ok('engine 产生 unlock/unlock-fail/lock/vault.op');
}

// ── ④ 明文绝不入日志（扫全部阶段的事件，不只 engine 阶段）──
{
  assert.ok(allEvents.length >= 12, '样本量不足，隐私断言会假绿：' + allEvents.length);
  const blob = JSON.stringify(allEvents);
  for (const secret of ['AuditPw!2026', 'EngPw!2026', 'EngPw!2027', 'audituser', 'enguser', '审计测试站点', '引擎站点', 'audit.example.com', 'engine.example.com', PW, PW2]) {
    assert.ok(!blob.includes(secret), `审计事件不得含明文「${secret}」`);
  }
  ok('审计事件不含明文密码/用户名/标题/域名');
}

// ── ⑤ CLI 真实子进程：logs/cli-*.log 有 vault.write + vault.op ──
function cliEnv(dir) {
  return {
    ...process.env,
    IV_VAULT_PATH: path.join(dir, 'vault.enc'),
    IV_CONFIG_PATH: path.join(dir, 'server.json'),
    IV_LOG_DIR: path.join(dir, 'logs'),
    IV_QUICK_UNLOCK_POLICY_PATH: path.join(dir, 'policy.json'),
    IV_QUICK_UNLOCK_CACHE_PATH: path.join(dir, 'cache.json'),
    IV_SECOND_FACTOR_PATH: path.join(dir, 'second-factor.json'),
    IV_HOTKEY_MAP_PATH: path.join(dir, 'hotkeys.txt'),
    IV_NO_QUICK_UNLOCK: '1',
    IV_AHK_NO_RESTART: '1',
  };
}
function readLogs(dir, prefix) {
  const logDir = path.join(dir, 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).filter((f) => f.startsWith(prefix) && f.endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n');
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-audit-cli-'));
  const env = cliEnv(dir);
  const CPW = 'cli-audit-pw-1';
  const init = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'init'], { cwd: ROOT, env, input: `${CPW}\n${CPW}\n`, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(init.status, 0, 'init 失败: ' + (init.stderr || init.stdout).slice(0, 200));
  const add = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'add', 'cli审计站点', '--no-hotkey'], { cwd: ROOT, env, input: `${CPW}\ncliuser\nCliPw!2026\nhttps://cli.example.com\n\n`, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(add.status, 0, 'add 失败: ' + (add.stderr || add.stdout).slice(0, 200));
  const text = readLogs(dir, 'cli-');
  assert.match(text, /vault\.write/, 'cli 日志应有 vault.write');
  assert.match(text, /vault\.op/, 'cli 日志应有 vault.op');
  assert.match(text, /"action":"add"/, 'cli 日志应记录 add 动作');
  assert.ok(!text.includes('CliPw!2026') && !text.includes('cliuser') && !text.includes('cli审计站点'), 'cli 日志不得含明文');
  ok('CLI 真实子进程写入 cli-*.log（write+op，无明文）');
}

// ── ⑥ 宿主真实子进程：logs/host-*.log 有 start/unlock/write/op/exit ──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-audit-host-'));
  const env = cliEnv(dir);
  const HPW = 'host-audit-pw-1';
  // 预建库（宿主 unlock 需要已存在的库）
  const setup = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'init'], { cwd: ROOT, env, input: `${HPW}\n${HPW}\n`, encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(setup.status, 0, '宿主测试建库失败');
  const frame = (o) => { const b = Buffer.from(JSON.stringify(o), 'utf8'); const h = Buffer.alloc(4); h.writeUInt32LE(b.length, 0); return Buffer.concat([h, b]); };
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'native-host.js')], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = Buffer.alloc(0); const queue = []; let waiter = null;
  child.stdout.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const m = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
      buf = buf.subarray(4 + len);
      if (waiter) { const w = waiter; waiter = null; w(m); } else queue.push(m);
    }
  });
  const readMsg = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((res) => { waiter = res; });
  const exited = new Promise((res) => child.on('exit', res));
  child.stdin.write(frame({ id: 1, type: 'unlock', password: HPW }));
  const r1 = await readMsg();
  assert.strictEqual(r1.ok, true, '宿主 unlock 失败: ' + JSON.stringify(r1).slice(0, 200));
  child.stdin.write(frame({ id: 2, type: 'add', entry: { title: 'host审计站点', username: 'hostuser', passwordForEntry: 'HostPw!2026', url: 'https://host.example.com', note: '' } }));
  const r2 = await readMsg();
  assert.strictEqual(r2.ok, true, '宿主 add 失败: ' + JSON.stringify(r2).slice(0, 200));
  child.stdin.end();
  await exited;
  const text = readLogs(dir, 'host-');
  for (const needle of ['host.start', 'vault.unlock', 'vault.write', 'vault.op', 'host.exit']) {
    assert.ok(text.includes(needle), `host 日志缺少 ${needle}`);
  }
  assert.ok(!text.includes('HostPw!2026') && !text.includes('hostuser') && !text.includes('host审计站点'), 'host 日志不得含明文');
  ok('宿主真实子进程写入 host-*.log（start/unlock/write/op/exit，无明文）');
}

// ── ⑦ 接线契约：宿主/CLI/启动器都设了钩子 ──
{
  const host = fs.readFileSync(path.join(ROOT, 'src', 'native-host.js'), 'utf8');
  const cli = fs.readFileSync(path.join(ROOT, 'src', 'cli.js'), 'utf8');
  const launcher = fs.readFileSync(path.join(ROOT, 'bin', 'native-host.mjs'), 'utf8');
  assert.match(host, /createLogger\('host'/, '宿主应建 host 前缀 logger');
  assert.match(host, /setAudit\(/, '宿主应设置审计钩子');
  assert.match(host, /host\.start/, '宿主应记 host.start');
  assert.match(host, /host\.exit/, '宿主应记 host.exit');
  assert.match(cli, /setAudit\(/, 'CLI 应设置审计钩子');
  assert.match(launcher, /host\.launch/, '启动器应记 host.launch');
  ok('宿主/CLI/启动器接线齐全');
}

console.log(`\n审计日志测试 ${pass} 项通过 ✅`);

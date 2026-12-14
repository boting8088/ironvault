// 批C 守卫：配置读改写并发与 env 覆盖反馈（#28/#29）。
// ①锁被他人持有：必须 fail-closed（不写入），不能静默覆盖别人的修改；
// ②陈旧锁（持锁进程已死）：必须接管，否则用户永远改不了配置；
// ③正常路径：写入成功且锁文件清理；
// ④setAppSettings 必须回报 env 覆盖：扩展改文件收到 ok:true，
//   但实际生效值仍是 env 时属于静默无效。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-cfglock-'));
const cfgPath = path.join(tmp, 'server.json');
const lockPath = cfgPath + '.lock';

// config.js 在 import 时读 env：先设隔离路径再动态导入
process.env.IV_CONFIG_PATH = cfgPath;
process.env.IV_CONFIG_LOCK_TIMEOUT_MS = '300';
process.env.IV_VAULT_PATH = path.join(tmp, 'vault.enc');

const CS = await import(pathToFileURL(path.join(ROOT, 'src', 'config-store.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 锁被占用：fail-closed，不得写入 ──
{
  fs.writeFileSync(cfgPath, JSON.stringify({ autoFill: false }));
  // 持锁者就是本进程（视为"别人正在写"）：进程活着且未超时 → 不可接管
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
  let err = null;
  try { CS.setConfig('autoFill', 'true'); } catch (e) { err = e; }
  assert.ok(err, '锁被占用时必须报错，不能静默覆盖');
  assert.strictEqual(err.code, 'CONFIG_LOCK_TIMEOUT');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(cfgPath, 'utf8')).autoFill,
    false,
    '未拿到锁时不得写入配置'
  );
  ok('配置锁被占用时 fail-closed 不写入');
}

// ── ② 陈旧锁（持锁进程已死）：必须接管 ──
{
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: Date.now() }));
  CS.setConfig('autoFill', 'true');
  assert.strictEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).autoFill, true);
  assert.strictEqual(fs.existsSync(lockPath), false, '锁文件必须在结束后清理');
  ok('陈旧锁可接管且结束后清理');
}

// ── ③ 正常路径（正对照）──
{
  CS.setConfig('defaultExpiryDays', '30');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(cfgPath, 'utf8')).defaultExpiryDays,
    30
  );
  assert.strictEqual(fs.existsSync(lockPath), false, '正常路径不得残留锁文件');
  ok('正常配置写入成功且不留锁');
}

// ── ④ setAppSettings 必须回报 env 覆盖 ──
{
  process.env.IV_AUTO_LOCK_MINUTES = '20';
  const r = CS.setAppSettings({ autoLockMinutes: 10 });
  assert.ok(
    r.envOverrides && r.envOverrides.includes('IV_AUTO_LOCK_MINUTES'),
    '必须回报 env 覆盖的键'
  );
  assert.ok(
    r.warnings && r.warnings.some((w) => /IV_AUTO_LOCK_MINUTES/.test(w)),
    '必须给出 env 覆盖提示（否则是静默无效）'
  );
  assert.strictEqual(r.values.autoLockMinutes, 20, '实际生效值仍以 env 为准');
  delete process.env.IV_AUTO_LOCK_MINUTES;
  ok('setAppSettings 回报 env 覆盖与提示');
}

console.log(`\n配置并发与 env 覆盖测试 ${pass} 项通过 ✅`);
// 并发写冲突（rev 乐观锁）必须对用户可见：
// 顶层 main().catch 当前只写日志、不打印 —— 用户只看到退出码 1（真机并发实测）。
// 正对照：普通 fail() 路径（库路径指向目录）本来就会打印，用它证明本测试能测出「有没有打印」。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-fatal-'));
const PW = 'fatal-pw-1';

// ── 正对照：fail() 路径的错误本来就可见 ──
{
  const dirAsVault = path.join(tmp, 'vault-is-a-dir');
  fs.mkdirSync(dirAsVault);
  const r = spawnSync(process.execPath, [CLI, 'list'], {
    cwd: ROOT,
    env: { ...process.env, IV_VAULT_PATH: dirAsVault, IV_LOG_DIR: path.join(tmp, 'logs0'), IV_NO_QUICK_UNLOCK: '1', IV_QUICK_UNLOCK_POLICY_PATH: path.join(tmp, 'p0.json'), IV_QUICK_UNLOCK_CACHE_PATH: path.join(tmp, 'c0.json'), IV_SECOND_FACTOR_PATH: path.join(tmp, 's0.json') },
    input: 'x\n', encoding: 'utf8', timeout: 60000,
  });
  assert.notStrictEqual(r.status, 0, '读库失败必须非零退出');
  assert.ok(String(r.stderr || '').trim().length > 0, 'fail() 路径必须打印到 stderr');
  ok('正对照：fail() 路径错误可见');
}

// ── 被测：并发写冲突（走顶层 catch）必须打印到 stderr ──
{
  const D = path.join(tmp, 'conc');
  fs.mkdirSync(D, { recursive: true });
  const vaultPath = path.join(D, 'vault.enc');
  // 用子进程建库：vault.js 在 import 时即固化 vault 路径，进程内改 env 不生效
  const mk = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const V = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href)});
    await V.createVault(${JSON.stringify(PW)});
  `], { env: { ...process.env, IV_VAULT_PATH: vaultPath }, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(mk.status, 0, '建库失败: ' + String(mk.stderr || '').slice(0, 200));
  const env = {
    ...process.env,
    IV_VAULT_PATH: vaultPath, IV_LOG_DIR: path.join(D, 'logs'),
    IV_NO_QUICK_UNLOCK: '1',
    IV_QUICK_UNLOCK_POLICY_PATH: path.join(D, 'p.json'), IV_QUICK_UNLOCK_CACHE_PATH: path.join(D, 'c.json'),
    IV_SECOND_FACTOR_PATH: path.join(D, 's.json'), IV_HOTKEY_MAP_PATH: path.join(D, 'h.txt'), IV_AHK_NO_RESTART: '1',
  };
  const one = (i) => new Promise((res) => {
    const p = spawn(process.execPath, [CLI, 'add', 'conc-' + i, '--no-hotkey'], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.stdin.end(`${PW}\nu\npw-${i}\n\n\n`);
    p.on('exit', (code) => res({ i, code, out, err }));
  });

  let loser = null;
  for (let attempt = 0; attempt < 3 && !loser; attempt++) {
    const rs = await Promise.all([one(attempt * 2), one(attempt * 2 + 1)]);
    const bad = rs.find((r) => r.code !== 0);
    if (bad) loser = bad;
  }
  if (!loser) { console.log('  - 三轮都未产生并发冲突（INVALID：本轮测不到，不计通过）'); process.exit(2); }
  assert.notStrictEqual(loser.code, 0);
  // 注意：失败方的 stdout 里本来就有提示语（「主密码:」等），只断言「非空」会假绿——
  // 必须断言出现冲突语义的文案。
  const visible = String(loser.err || '') + String(loser.out || '');
  assert.match(
    visible,
    /已被其他进程修改|冲突|重新解锁/,
    '并发冲突必须把冲突原因打印给用户（当前只在日志里，控制台只有提示语）'
  );
  ok('并发写冲突在控制台可见');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n致命错误可见性测试 ${pass} 项通过 ✅`);

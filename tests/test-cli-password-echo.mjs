// 条目密码输入不得回显到终端（主密码一直是掩码的，条目密码也必须一致）。
// 判据：非 TTY（管道）下 silent 读取只打印提示语，不回显输入值；
// 正对照：同一批输入里的「标题」是非静默提示，必须仍然回显——确保测试本身有区分力。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-cli-echo-'));
const VAULT = path.join(tmp, 'vault.enc');
const LOGS = path.join(tmp, 'logs');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_LOG_DIR = LOGS;
process.env.IV_SECOND_FACTOR_PATH = path.join(tmp, 'second-factor.json');
// CLI 只读/交互命令会先尝试快速解锁；不隔离策略与缓存会命中真实文件，
// 盐不匹配时 Q.open 会删除真实缓存（曾导致用户快速解锁被静默清掉）
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const PW = 'echo-test-master-pw';

const ENTRY_PW = 'EntrySecretABC123!';
const TITLE = 'EchoTestSite';

function runCli(args, input) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      IV_VAULT_PATH: VAULT,
      IV_LOG_DIR: LOGS,
      IV_SECOND_FACTOR_PATH: path.join(tmp, 'second-factor.json'),
      IV_QUICK_UNLOCK_POLICY_PATH: POLICY,
      IV_QUICK_UNLOCK_CACHE_PATH: CACHE,
    },
    input,
    encoding: 'utf8',
    timeout: 120000,
  });
}

await V.createVault(PW);

// ── iv add：条目密码不得回显 ──
{
  const r = runCli(['add'], [
    PW,          // 主密码（掩码）
    TITLE,       // 标题（非静默，正对照）
    'alice',     // 用户名
    ENTRY_PW,    // 密码 ← 本测试的主角
    'https://example.com',
    'note',
  ].join('\n') + '\n');

  assert.strictEqual(r.status, 0, 'add 应成功：' + r.stderr);
  assert.ok(r.stdout.includes(TITLE), '正对照失败：非静默提示应当回显标题，测试无区分力');
  // 反证要覆盖 stderr：错误分支/调试输出同样可能把密码写到终端
  assert.ok(
    !(r.stdout + r.stderr).includes(ENTRY_PW),
    '条目密码被回显（stdout 或 stderr，应改用 U.promptPassword 掩码读取）'
  );
  // 正证：密码确实被读取并落库——否则"没回显"可能只是因为压根没读到
  const back = runCli(['get', TITLE], PW + '\n');
  assert.strictEqual(back.status, 0, 'get 应成功：' + back.stderr);
  assert.ok(back.stdout.includes(ENTRY_PW), '读回正证失败：库中密码与输入不一致（可能被空值兜底成随机密码）');
  ok('iv add 的条目密码不回显（stdout+stderr），且确实落库');
}

// ── iv edit：改密码时同样不得回显 ──
{
  const NEW_PW = 'EditedSecretXYZ789!';
  const r = runCli(['edit', TITLE], [
    PW,      // 主密码
    '',      // 标题（回车保留）
    '',      // 用户名
    NEW_PW,  // 新密码 ← 主角
    '',      // 网址
    '',      // 备注
    '',      // 自动键入序列
    '',      // 窗口标题
    '',      // 过期
  ].join('\n') + '\n');

  assert.strictEqual(r.status, 0, 'edit 应成功：' + r.stderr);
  assert.ok(
    !(r.stdout + r.stderr).includes(NEW_PW),
    'iv edit 的新密码被回显（stdout 或 stderr，应改用 U.promptPassword 掩码读取）'
  );
  // 正证：新密码确实写进去了
  const back2 = runCli(['get', TITLE], PW + '\n');
  assert.ok(back2.stdout.includes(NEW_PW), '读回正证失败：edit 后的密码与输入不一致');
  ok('iv edit 的新密码不回显（stdout+stderr），且确实落库');
}

// ── 空密码必须明确告知"已生成随机密码"（否则用户以为存了空密码）──
{
  const GEN_TITLE = 'gen-notice-' + Date.now();
  // 提示顺序：主密码 → 用户名 → 密码(空) → 网址 → 备注
  const r2 = runCli(['add', GEN_TITLE, '--no-hotkey'], [PW, '', '', '', ''].join('\n') + '\n');
  assert.strictEqual(r2.status, 0, '空密码 add 应成功：' + r2.stderr);
  assert.match(r2.stdout, /已生成 20 位随机密码/, '空密码时应明确提示已生成随机密码');
  const back3 = runCli(['get', GEN_TITLE], PW + '\n');
  const m = back3.stdout.match(/(?:^|\n)密码:[ \t]*(\S+)/);
  assert.ok(m && m[1].length === 20, '生成的密码应为 20 位: ' + JSON.stringify(m && m[1]));
  ok('iv add 空密码 → 明确提示已生成 20 位随机密码');
}

console.log(`\n条目密码回显测试 ${pass} 项通过 ✅`);

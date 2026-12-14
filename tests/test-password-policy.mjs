// 主密码/备份口令强度策略测试：规则边界 + CLI init/passwd/export 冒烟。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-policy-test-'));
const VAULT = path.join(tmp, 'vault.enc');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_LOG_DIR = path.join(tmp, 'logs');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const P = await import(pathToFileURL(path.join(ROOT, 'src/password-policy.js')).href);
const V = await import(pathToFileURL(path.join(ROOT, 'src/vault.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

function runCli(args, input) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), ...args], {
    cwd: ROOT,
    input,
    env: { ...process.env, IV_VAULT_PATH: VAULT, IV_LOG_DIR: path.join(tmp, 'logs') },
    encoding: 'utf8',
    timeout: 120000,
  });
}

// ── 规则边界 ──
{
  assert.ok(P.assessMasterPassword('short').reasons.includes('too-short'));
  assert.ok(P.assessMasterPassword('password1').reasons.includes('common-password'));
  assert.ok(P.assessMasterPassword('aaaaaaaa').reasons.includes('repeated-pattern'));
  assert.ok(P.assessMasterPassword('12341234').reasons.includes('repeated-pattern'));
  const eight = P.assessMasterPassword('abcdefgh');
  assert.strictEqual(eight.ok, true);
  assert.strictEqual(eight.warning, true, '8 位应允许但警告');
  const twelve = P.assessMasterPassword('abcdefghijkl');
  assert.strictEqual(twelve.ok, true);
  assert.strictEqual(twelve.warning, false, '12 位不再警告');
  const phrase = P.assessMasterPassword('correct horse battery staple');
  assert.strictEqual(phrase.ok, true, '长口令短语应允许');
  ok('主密码规则：长度/黑名单/重复/8 位警告/长短语');
}

{
  assert.ok(P.assessBackupPassword('short').reasons.includes('too-short'));
  assert.ok(P.assessBackupPassword('password1').reasons.includes('common-password'));
  assert.ok(P.assessBackupPassword('aaaaaaaaaaaa').reasons.includes('repeated-pattern'));
  assert.strictEqual(P.assessBackupPassword('backup-pass-1234').ok, true);
  ok('备份口令规则：≥12 位 + 黑名单/重复');
}

// ── CLI init ──
{
  const weak = runCli(['init'], 'short\nshort\n');
  // 单独排除"启动失败/超时"（status 为 null）——否则它们也会满足 notStrictEqual(status, 0)
  assert.ok(!weak.error && !weak.signal, '子进程异常: ' + (weak.error ? weak.error.message : weak.signal));
  assert.strictEqual(weak.status, 1, '弱主密码应以退出码 1 被拒绝');
  assert.ok(/强度不足|长度不足/.test(weak.stderr), weak.stderr);
  assert.strictEqual(fs.existsSync(VAULT), false, '拒绝后不得创建库');

  const eight = runCli(['init'], 'abcdefgh\nabcdefgh\n');
  assert.strictEqual(eight.status, 0, eight.stderr);
  assert.ok(/警告.*建议至少 12 位/.test(eight.stderr), '8 位应打印警告: ' + eight.stderr);
  assert.strictEqual(fs.existsSync(VAULT), true);
  ok('CLI init：弱密码拒绝、8 位允许并警告');
}

// ── CLI passwd ──
{
  const weak = runCli(['passwd'], 'abcdefgh\npassword1\npassword1\n');
  assert.notStrictEqual(weak.status, 0, '弱新主密码应被拒绝');
  assert.ok(/强度不足|常见弱密码/.test(weak.stderr), weak.stderr);
  assert.strictEqual((await V.unlockVault('abcdefgh')).length, 0, '失败后旧密码仍有效');

  const good = runCli(['passwd'], 'abcdefgh\nnew-master-pass-1\nnew-master-pass-1\n');
  assert.strictEqual(good.status, 0, good.stderr);
  assert.strictEqual((await V.unlockVault('new-master-pass-1')).length, 0);
  ok('CLI passwd：弱新密码拒绝、强新密码生效');
}

// ── CLI export --json 备份口令 ──
{
  const out = path.join(tmp, 'backup.json');
  const weak = runCli(['export', out, '--json'], 'new-master-pass-1\npassword1\npassword1\n');
  assert.notStrictEqual(weak.status, 0, '弱备份口令应被拒绝');
  assert.ok(/备份口令强度不足|常见弱密码/.test(weak.stderr), weak.stderr);
  assert.strictEqual(fs.existsSync(out), false, '拒绝后不得生成备份');

  const good = runCli(['export', out, '--json'], 'new-master-pass-1\nbackup-pass-1234\nbackup-pass-1234\n');
  assert.strictEqual(good.status, 0, good.stderr);
  assert.strictEqual(fs.existsSync(out), true, '强备份口令应生成备份');
  ok('CLI export --json：弱备份口令拒绝、强口令生成备份');
}

// ── 弱口令判定必须是单一事实来源（#40）──
{
  const A = await import(pathToFileURL(path.join(ROOT, 'src', 'audit.js')).href);
  assert.strictEqual(typeof A.isCommonPassword, 'function', 'audit.js 应导出 isCommonPassword');
  assert.strictEqual(A.isCommonPassword('password'), true);
  assert.strictEqual(A.isCommonPassword('PASSWORD'), true, '判定必须大小写不敏感');
  assert.strictEqual(A.isCommonPassword('  password '), false, '不得擅自 trim（与 weakReasons 口径一致）');
  assert.strictEqual(A.isCommonPassword('zq7-unique-pass'), false);
  // 两处模块必须共用同一个判定（否则规则会漂移）
  const policySrc = fs.readFileSync(path.join(ROOT, 'src', 'password-policy.js'), 'utf8');
  const auditSrc = fs.readFileSync(path.join(ROOT, 'src', 'audit.js'), 'utf8');
  assert.match(policySrc, /isCommonPassword/, 'password-policy.js 必须调用共享判定');
  assert.doesNotMatch(policySrc, /COMMON_PASSWORDS/, 'password-policy.js 不得直接查集合（会与 audit 漂移）');
  assert.match(auditSrc, /export function isCommonPassword/, 'audit.js 必须导出共享判定');
  ok('弱口令判定单一来源');
}

console.log(`\n密码策略测试 ${pass} 项通过 ✅`);

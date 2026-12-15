// export 边界（L-01 回归）：CSV 只含五列，导出时必须明确提示字段缺失；
// JSON 加密备份不受此提示影响，是完整备份路径。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iv-export-boundary-'));
const VAULT = path.join(tmp, 'vault.enc');
const CONFIG = path.join(tmp, 'server.json');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
const SF = path.join(tmp, 'second-factor.json');
const LOGS = path.join(tmp, 'logs');
const HOTKEYS = path.join(tmp, 'hotkeys.txt');
const CSV = path.join(tmp, 'out.csv');
const JSON_BACKUP = path.join(tmp, 'out.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_CONFIG_PATH = CONFIG;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_SECOND_FACTOR_PATH = SF;
process.env.IV_LOG_DIR = LOGS;
process.env.IV_HOTKEY_MAP_PATH = HOTKEYS;
process.env.IV_NO_QUICK_UNLOCK = '1';
process.env.IV_AHK_NO_RESTART = '1';
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const PW = 'export-boundary-master-pw';
await V.createVault(PW);
// 条目带全部扩展字段，用于确认 CSV 表头仍只有五列（字段不在 CSV 中）
await V.saveEntries(PW, [{
  id: 'boundary-1',
  title: '边界条目',
  username: 'u1',
  password: 'Pw1!2026',
  url: 'https://boundary.example.com',
  note: 'n1',
  created: Date.now(),
  expiresAt: Date.now() + 86400000,
  autotype: '{USER}{TAB}{PASSWORD}{ENTER}',
  windowTitle: 'Notepad',
  totpSecret: 'JBSWY3DPEHPK3PXP',
  history: [{ password: 'old-pw', changedAt: Date.now() - 1000 }],
  breachedAt: Date.now() - 5000,
}]);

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

// ① CSV 导出：明确提示字段缺失
{
  const r = runCli(['export', CSV], `${PW}\nyes\n`);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /CSV 仅含 title\/username\/password\/url\/note 五列/, 'CSV 导出应提示只含五列');
  assert.match(r.stdout, /不含 TOTP/, 'CSV 导出应提示不含 TOTP');
  assert.match(r.stdout, /--json/, 'CSV 导出应指引完整备份用 --json');
  const text = fs.readFileSync(CSV, 'utf8').replace(/^\uFEFF/, '');
  const header = text.split(/\r?\n/)[0];
  assert.strictEqual(header, 'title,username,password,url,note', 'CSV 表头应恰好五列');
  ok('CSV 导出提示字段缺失且表头恰好五列');
}

// ② CSV 不含扩展字段（TOTP 种子、过期等不应出现在文件里）
{
  const text = fs.readFileSync(CSV, 'utf8');
  assert.ok(!text.includes('JBSWY3DPEHPK3PXP'), 'CSV 不应含 TOTP secret');
  assert.ok(!text.includes('{USER}{TAB}{PASSWORD}{ENTER}'), 'CSV 不应含 autotype 序列');
  ok('CSV 文件不含 TOTP / autotype 等扩展字段');
}

// ③ JSON 加密备份：不应出现 CSV 专属提示
{
  const r = runCli(['export', JSON_BACKUP, '--json'], `${PW}\nbackup-pw-123456\nbackup-pw-123456\n`);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.ok(!/CSV 仅含/.test(r.stdout), 'JSON 备份不应提示 CSV 五列限制');
  const doc = JSON.parse(fs.readFileSync(JSON_BACKUP, 'utf8'));
  assert.strictEqual(doc.format, 'pv-export');
  ok('JSON 备份不受 CSV 提示影响');
}

console.log(`\nexport 边界提示测试 ${pass} 项通过 ✅`);

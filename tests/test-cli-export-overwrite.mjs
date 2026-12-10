// export 防覆盖 + 原子写：目标已存在且无 --force 必须拒绝，且失败不得留下半截文件。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-export-guard-'));
const VAULT = path.join(tmp, 'vault.enc');
const CONFIG = path.join(tmp, 'server.json');
const POLICY = path.join(tmp, 'quick-unlock-policy.json');
const CACHE = path.join(tmp, 'quick-unlock-cache.json');
const SF = path.join(tmp, 'second-factor.json');
const LOGS = path.join(tmp, 'logs');
const TARGET = path.join(tmp, 'export.json');
process.env.IV_VAULT_PATH = VAULT;
process.env.IV_CONFIG_PATH = CONFIG;
process.env.IV_QUICK_UNLOCK_POLICY_PATH = POLICY;
process.env.IV_QUICK_UNLOCK_CACHE_PATH = CACHE;
process.env.IV_SECOND_FACTOR_PATH = SF;
process.env.IV_LOG_DIR = LOGS;
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

const V = await import(pathToFileURL(path.join(ROOT, 'src', 'vault.js')).href);
const PW = 'export-guard-master-pw';
await V.createVault(PW);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };
const SENTINEL = 'SENTINEL-DO-NOT-OVERWRITE';
const INPUT = `${PW}\nexport-backup-pw\nexport-backup-pw\n`;

function runExport(args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'export', ...args], {
    cwd: ROOT,
    env: { ...process.env },
    encoding: 'utf8',
    input: INPUT,
    timeout: 120000,
  });
}

fs.writeFileSync(TARGET, SENTINEL);

// ① 目标已存在且无 --force → 非零退出，文件原样保留
{
  const r = runExport([TARGET, '--json']);
  assert.notStrictEqual(r.status, 0, '目标已存在时必须失败:\n' + r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /已存在/, '应提示目标已存在');
  assert.strictEqual(fs.readFileSync(TARGET, 'utf8'), SENTINEL, '失败时不得改动目标文件');
  ok('export 目标已存在且无 --force → 拒绝覆盖');
}

// ② --force 覆盖成功，且 --json 不被当成路径
{
  const r = runExport(['--json', TARGET, '--force']);
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  const doc = JSON.parse(fs.readFileSync(TARGET, 'utf8'));
  assert.strictEqual(doc.format, 'pv-export', '应写入加密备份格式');
  assert.ok(doc.data && doc.kdf && doc.nonce, '备份应含 kdf/nonce/data');
  assert.strictEqual(fs.existsSync(path.join(ROOT, '--json')), false, '--json 不得被当成文件名');
  ok('export --force 覆盖并原子写入');
}

console.log(`\nexport 防覆盖测试 ${pass} 项通过 ✅`);

// 配置损坏必须 fail-closed：不能静默回退默认值。
// 否则自定义 vaultPath 的用户会在配置坏掉后，被指向默认 data/vault.enc——
// 此时 `iv init` 会新建一个空库，用户会以为自己的保险库丢了。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-bad-config-'));
const SERVER = path.join(tmp, 'server.json');
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

fs.writeFileSync(SERVER, '{ 这不是合法 JSON ');

const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.js'), 'status'], {
  cwd: ROOT,
  env: {
    ...process.env,
    IV_CONFIG_PATH: SERVER,
    IV_LOG_DIR: path.join(tmp, 'logs'),
    IV_VAULT_PATH: path.join(tmp, 'vault.enc'),
    IV_QUICK_UNLOCK_POLICY_PATH: path.join(tmp, 'p.json'),
    IV_QUICK_UNLOCK_CACHE_PATH: path.join(tmp, 'c.json'),
    IV_SECOND_FACTOR_PATH: path.join(tmp, 's.json'),
  },
  encoding: 'utf8',
  timeout: 60000,
});

assert.notStrictEqual(r.status, 0, '配置损坏时命令应非零退出，而不是静默用默认值');
assert.match(r.stderr + r.stdout, /解析失败/, '应明确指出配置解析失败');
assert.match(r.stderr + r.stdout, /server\.json/, '应指出是哪个文件');

console.log('  ✓ 配置损坏时 fail-closed，并指出具体文件');
console.log('\n配置损坏 fail-closed 测试 1 项通过 ✅');

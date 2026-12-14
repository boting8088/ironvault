// 批D 守卫：启动器的保险库路径决策与诊断（#59/#60）。
// 规则（用户已拍 A 条件覆盖）：仅当父进程 IV_VAULT_PATH 为空、或其指向的文件
// 不存在时，才用 config/server.json 的 vaultPath 覆盖；覆盖显式有效值要提示；
// vaultPath 必须是非空字符串；配置文件读失败要写 stderr（ENOENT 除外）。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const L = await import(pathToFileURL(path.join(ROOT, 'src', 'launcher-env.js')).href);

let pass = 0;
const ok = (n) => { console.log('  ✓', n); pass++; };

// ── ① 父进程 env 为空 → 采用 server.json 的 vaultPath ──
{
  const r = L.resolveLauncherVaultPath({ envValue: '', cfgVaultPath: 'D:\\vault.enc' });
  assert.strictEqual(r.action, 'use-config');
  assert.strictEqual(r.value, 'D:\\vault.enc');
  ok('env 为空时采用 server.json 的 vaultPath');
}

// ── ② 父进程 env 指向不存在的文件 → 覆盖（Chrome 继承的过期值）──
{
  const r = L.resolveLauncherVaultPath({
    envValue: 'D:\\stale\\vault.enc',
    cfgVaultPath: 'D:\\real\\vault.enc',
    fileExists: () => false,
  });
  assert.strictEqual(r.action, 'use-config');
  assert.strictEqual(r.value, 'D:\\real\\vault.enc');
  assert.match(r.notice, /不存在/);
  ok('env 指向不存在文件时覆盖并提示');
}

// ── ③ 父进程 env 有效 → 保留 env（env > config 优先级），并提示 ──
{
  const r = L.resolveLauncherVaultPath({
    envValue: 'D:\\mine\\vault.enc',
    cfgVaultPath: 'D:\\real\\vault.enc',
    fileExists: () => true,
  });
  assert.strictEqual(r.action, 'keep-env');
  assert.ok(r.notice.length > 0, '保留 env 时也必须给一行提示（两套运行面可能指向不同库）');
  ok('env 有效时保留并提示');
}

// ── ④ vaultPath 非字符串 → 忽略并提示（不得隐式变成 [object Object]）──
{
  const r = L.resolveLauncherVaultPath({ envValue: '', cfgVaultPath: { a: 1 } });
  assert.strictEqual(r.action, 'ignore');
  assert.match(r.notice, /字符串/);
  const r2 = L.resolveLauncherVaultPath({ envValue: '', cfgVaultPath: 123 });
  assert.strictEqual(r2.action, 'ignore');
  ok('vaultPath 类型非法被忽略并提示');
}

// ── ⑤ e2e：启动器在 stderr 给出对应提示 ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-launcher-'));
  const cfgPath = path.join(tmp, 'server.json');
  const realVault = path.join(tmp, 'real-vault.enc');
  fs.writeFileSync(realVault, 'x');
  fs.writeFileSync(cfgPath, JSON.stringify({ vaultPath: realVault }));
  const run = (envVault) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'native-host.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      IV_CONFIG_PATH: cfgPath,
      ...(envVault === undefined ? {} : { IV_VAULT_PATH: envVault }),
    },
    encoding: 'utf8',
    timeout: 60000,
    input: '',
  });
  const stale = run(path.join(tmp, 'missing-vault.enc'));
  assert.match(String(stale.stderr), /不存在/, '过期 env 必须有 stderr 提示：' + stale.stderr);
  const valid = run(realVault);
  assert.match(String(valid.stderr), /IV_VAULT_PATH/, '有效 env 也应有 stderr 提示：' + valid.stderr);
  ok('启动器 stderr 提示到位');
}

console.log(`\n启动器环境决策测试 ${pass} 项通过 ✅`);